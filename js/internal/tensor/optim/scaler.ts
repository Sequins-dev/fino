/**
 * internal:tensor/optim/scaler — dynamic loss scaling for mixed-precision
 * training.
 *
 * Under `autocast`, gradients flow back through half-precision values, and
 * `f16` flushes anything below about 6e-8 to zero, which looks like a model
 * that stopped learning rather than like a bug. A {@link GradScaler}
 * multiplies the loss by a large factor before `backward()`, so the whole
 * backward pass moves into range, then divides the `f32` master gradients
 * by the same factor before the optimizer sees them. The factor adapts: a
 * step whose gradients overflowed is skipped and the factor backs off, and
 * after a run of clean steps it grows again.
 *
 * One iteration is `scale(loss).backward()`, then `unscale(optimizer)` (only
 * needed before reading or clipping the gradients), then `step(optimizer)`
 * for each optimizer, then `update()` once.
 *
 * @internal
 */
import { noGrad } from 'internal:tensor/autograd';
import { isFloat } from 'internal:tensor/dtype';
import { StateDictError, type StateDictProblem } from 'internal:tensor/nn/module';
import { Parameter } from 'internal:tensor/nn/parameter';
import { Optimizer, type StepOptions } from 'internal:tensor/optim/optimizer';
import { Tensor, keep, realize, tidy } from 'internal:tensor/tensor';

/**
 * Any optimizer, whatever its hyperparameters: the scaler uses only what
 * every `Optimizer` shares.
 */
export type AnyOptimizer = Pick<Optimizer, 'parameters' | 'step' | 'zeroGrad' | 'disposed'>;

/** The largest finite `f32`, which a loss scale must not exceed. */
const F32_MAX = 3.4028234663852886e38;
/** The smallest normal `f32`, below which backing off stops. */
const F32_MIN_NORMAL = 2 ** -126;

/** Options for a {@link GradScaler}. */
export interface GradScalerOptions {
  /** The first loss scale, a normal finite `f32` value (at least 2^-126). Defaults to `65536` (2^16). */
  initScale?: number | undefined;
  /** What the scale is multiplied by after {@link growthInterval} clean steps; above 1. Defaults to 2. */
  growthFactor?: number | undefined;
  /** What the scale is multiplied by after a step with non-finite gradients; between 0 and 1. Defaults to 0.5. */
  backoffFactor?: number | undefined;
  /** Clean steps in a row before the scale grows; a whole number of at least 1. Defaults to 2000. */
  growthInterval?: number | undefined;
}

/** A {@link GradScaler}'s checkpointable state, as plain data. */
export interface GradScalerStateDict {
  /** The current loss scale. */
  readonly scale: number;
  readonly growthFactor: number;
  readonly backoffFactor: number;
  readonly growthInterval: number;
  /** Clean steps since the scale last changed. */
  readonly growthTracker: number;
}

interface Rule {
  readonly test: (value: unknown) => boolean;
  readonly describe: string;
}

const RULES: Readonly<Record<keyof GradScalerStateDict, Rule>> = {
  scale: {
    // A subnormal scale would make 1 / scale overflow f32 when unscaling.
    test: (v) => typeof v === 'number' && v >= F32_MIN_NORMAL && v <= F32_MAX,
    describe: 'a normal, finite f32 number (2^-126 up to the largest f32)',
  },
  growthFactor: {
    test: (v) => typeof v === 'number' && v > 1 && Number.isFinite(v),
    describe: 'a finite number above 1',
  },
  backoffFactor: {
    test: (v) => typeof v === 'number' && v > 0 && v < 1,
    describe: 'a number between 0 and 1',
  },
  growthInterval: {
    test: (v) => Number.isSafeInteger(v) && (v as number) >= 1,
    describe: 'a whole number of at least 1',
  },
  growthTracker: {
    test: (v) => Number.isSafeInteger(v) && (v as number) >= 0,
    describe: 'a whole number of at least 0',
  },
};

/**
 * Dynamic loss scaling: scales a loss up before `backward()`, unscales the
 * gradients before an optimizer uses them, skips steps whose gradients are
 * not finite, and adapts the scale.
 *
 * Each optimizer is unscaled and stepped at most once per iteration, and
 * {@link update} ends the iteration. Unscaling divides each gradient by the
 * scale and checks every element is finite; that check reads one value
 * back per device, so it is a synchronisation point, as `clipGradNorm` is.
 */
export class GradScaler {
  #scale: number;
  #growthFactor: number;
  #backoffFactor: number;
  #growthInterval: number;
  #growthTracker = 0;
  #skipped = 0;
  // This iteration: each optimizer unscaled, and whether its gradients were not finite.
  #found = new Map<AnyOptimizer, boolean>();
  #stepped = new Set<AnyOptimizer>();
  #inFlight = new Set<AnyOptimizer>();
  #stepping = new Set<AnyOptimizer>();
  // Optimizers whose `optimizer.step` rejected this iteration and was not retried successfully.
  #failed = new Set<AnyOptimizer>();

  /** Throws a `RangeError` naming any option outside its range. */
  constructor(options: GradScalerOptions = {}) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError(`GradScaler takes an options object, not ${describeValue(options)}`);
    }
    const take = (name: keyof GradScalerOptions, fallback: number): number => {
      const value = options[name] ?? fallback;
      const rule = RULES[name === 'initScale' ? 'scale' : name];
      if (!rule.test(value)) {
        throw new RangeError(`${name} must be ${rule.describe}, not ${describeValue(value)}`);
      }
      return value;
    };
    this.#scale = take('initScale', 2 ** 16);
    this.#growthFactor = take('growthFactor', 2);
    this.#backoffFactor = take('backoffFactor', 0.5);
    this.#growthInterval = take('growthInterval', 2000);
  }

  /** The current loss scale. */
  get lossScale(): number {
    return this.#scale;
  }

  /** Steps {@link step} skipped because their gradients were not finite. */
  get skippedSteps(): number {
    return this.#skipped;
  }

  /**
   * `loss` multiplied by the current scale, to call `backward()` on. A
   * half-precision loss is widened to `f32` first, since the scaled value
   * would overflow it. Throws a `TypeError` for a disposed or non-float
   * tensor.
   */
  scale(loss: Tensor): Tensor {
    if (!(loss instanceof Tensor)) {
      throw new TypeError(`scale takes a loss tensor, not ${describeValue(loss)}`);
    }
    Tensor.check(loss);
    if (!isFloat(loss.dtype)) throw new TypeError(`scale needs a float loss, not ${loss.dtype}`);
    const wide = loss.dtype === 'f16' || loss.dtype === 'bf16' ? loss.cast('f32') : loss;
    return wide.mul(this.#scale);
  }

  /**
   * Divide the gradients of `optimizer`'s parameters by the scale, and
   * resolve to whether every element of them is finite.
   *
   * Call it before reading or clipping gradients; {@link step} calls it
   * when it has not been. Each gradient is replaced with its realized
   * quotient, so `clipGradNorm` afterwards sees true magnitudes. Parameters
   * that hold the same gradient tensor are divided once, and each receives
   * its own realized handle on the quotient.
   *
   * Throws synchronously when `optimizer` is not an optimizer or was
   * disposed, when it was already unscaled since the last {@link update},
   * and when a gradient is `f16` or `bf16`: loss scaling expects `f32`
   * master weights, and a scaled half-precision gradient has already
   * overflowed. The promise rejects, changing nothing, if realizing fails
   * or a gradient is replaced while it runs.
   */
  unscale(optimizer: AnyOptimizer): Promise<boolean> {
    this.#checkOptimizer(optimizer);
    if (this.#found.has(optimizer) || this.#inFlight.has(optimizer)) {
      throw new Error('this optimizer was already unscaled since the last update()');
    }
    // One entry per gradient tensor, with every parameter holding it.
    const byGrad = new Map<Tensor, Parameter[]>();
    for (const parameter of optimizer.parameters()) {
      if (parameter.disposed) throw new Error(`${parameter} was disposed`);
      const grad = parameter.grad;
      if (grad === null) continue;
      if (grad.dtype === 'f16' || grad.dtype === 'bf16') {
        throw new TypeError(
          `${parameter} has a ${grad.dtype} gradient; loss scaling needs f32 master weights, with autocast doing the half-precision work`,
        );
      }
      const holders = byGrad.get(grad);
      if (holders) holders.push(parameter);
      else byGrad.set(grad, [parameter]);
    }
    const measured = [...byGrad].map(([grad, holders]) => ({ grad, holders }));
    this.#inFlight.add(optimizer);
    return this.#unscale(optimizer, measured).finally(() => this.#inFlight.delete(optimizer));
  }

  async #unscale(
    optimizer: AnyOptimizer,
    measured: readonly { grad: Tensor; holders: readonly Parameter[] }[],
  ): Promise<boolean> {
    const inverse = 1 / this.#scale;
    // One `bool` per device: whether every unscaled element on it is finite.
    // `x - x` is 0 exactly when `x` is finite; infinity and NaN give NaN.
    // Each further holder of a shared gradient gets a detached handle on the
    // quotient, realized with it, so disposing one holder's gradient (as a
    // step does) leaves the others' intact.
    const { unscaled, copies, flags } = noGrad(() =>
      tidy(() => {
        const unscaled = measured.map(({ grad }) => keep(grad.mul(inverse)));
        const copies = measured.map(({ holders }, i) =>
          holders.slice(1).map(() => keep(unscaled[i]!.detach())),
        );
        const byDevice = new Map<string, Tensor>();
        for (const value of unscaled) {
          const finite = value.sub(value).eq(0).all();
          const key = `${value.device.type}:${value.device.index}`;
          const previous = byDevice.get(key);
          byDevice.set(key, previous ? previous.logicalAnd(finite) : finite);
        }
        return { unscaled, copies, flags: [...byDevice.values()].map(keep) };
      }),
    );
    const made = [...unscaled, ...copies.flat()];
    let finite = true;
    try {
      await realize(...made, ...flags);
      for (const flag of flags) if ((await flag.item()) === 0) finite = false;
      const unchanged = measured.every(({ grad, holders }) =>
        holders.every((parameter) => !parameter.disposed && parameter.grad === grad),
      );
      if (!unchanged) {
        throw new Error('a gradient was replaced while it was unscaled; nothing was unscaled');
      }
    } catch (error) {
      for (const tensor of made) tensor.dispose();
      throw error;
    } finally {
      for (const flag of flags) flag.dispose();
    }
    // Every quotient is realized and every check has passed, so the
    // assignments below cannot fail part way. Replacing a holder's gradient
    // disposes the shared source, which no holder reads any longer.
    measured.forEach(({ holders }, i) => {
      holders.forEach((parameter, k) => {
        parameter.grad = k === 0 ? unscaled[i]! : copies[i]![k - 1]!;
      });
    });
    this.#found.set(optimizer, !finite);
    return finite;
  }

  /**
   * Step `optimizer` unless its unscaled gradients are not finite, and
   * resolve to whether it stepped. It unscales first when {@link unscale}
   * has not run since the last {@link update}.
   *
   * A skipped step clears the gradients, as `zeroGrad()` does, leaves every
   * parameter and the optimizer's state as they were, and still realizes
   * the tensors in `options.with`. Otherwise it is `optimizer.step(options)`.
   * When that rejects, this rejects with its error and the optimizer may be
   * stepped again; until a retry succeeds, {@link update} does not count the
   * iteration as a clean step. Throws synchronously when `optimizer` was
   * already stepped since the last update.
   */
  step(optimizer: AnyOptimizer, options: StepOptions = {}): Promise<boolean> {
    this.#checkOptimizer(optimizer);
    if (this.#stepped.has(optimizer) || this.#stepping.has(optimizer)) {
      throw new Error('this optimizer was already stepped since the last update()');
    }
    this.#stepping.add(optimizer);
    return this.#step(optimizer, options).finally(() => this.#stepping.delete(optimizer));
  }

  async #step(optimizer: AnyOptimizer, options: StepOptions): Promise<boolean> {
    if (!this.#found.has(optimizer)) await this.unscale(optimizer);
    if (this.#found.get(optimizer)) {
      optimizer.zeroGrad();
      await realize(...(options.with ?? []));
      this.#stepped.add(optimizer);
      this.#skipped++;
      return false;
    }
    try {
      await optimizer.step(options);
    } catch (error) {
      this.#failed.add(optimizer);
      throw error;
    }
    this.#failed.delete(optimizer);
    this.#stepped.add(optimizer);
    return true;
  }

  /**
   * End the iteration and adapt the scale: multiply it by the backoff
   * factor if any optimizer unscaled since the last update had non-finite
   * gradients, otherwise count a clean step and multiply it by the growth
   * factor once the count reaches the growth interval. An iteration in which
   * an optimizer's step rejected (and was not retried successfully) did not
   * overflow and did not train, so it leaves the scale and the count alone.
   * The scale stays a
   * normal, finite `f32` value: growth that would overflow it, or backoff
   * that would take it below the smallest normal, leaves it as it is.
   *
   * Throws when nothing was unscaled since the last update, or an unscale
   * is still running.
   */
  update(): void {
    if (this.#inFlight.size > 0 || this.#stepping.size > 0) {
      throw new Error('update() ran while an unscale or step was running');
    }
    if (this.#found.size === 0) {
      throw new Error('update() needs an unscale() or step() since the last update');
    }
    const overflowed = [...this.#found.values()].some(Boolean);
    const failed = this.#failed.size > 0;
    this.#found.clear();
    this.#stepped.clear();
    this.#failed.clear();
    if (overflowed) {
      const next = this.#scale * this.#backoffFactor;
      if (next >= F32_MIN_NORMAL) this.#scale = next;
      this.#growthTracker = 0;
      return;
    }
    if (failed) return;
    this.#growthTracker++;
    if (this.#growthTracker < this.#growthInterval) return;
    this.#growthTracker = 0;
    const next = this.#scale * this.#growthFactor;
    if (next <= F32_MAX) this.#scale = next;
  }

  /** The scaler's state as plain data, for a checkpoint. */
  stateDict(): GradScalerStateDict {
    return {
      scale: this.#scale,
      growthFactor: this.#growthFactor,
      backoffFactor: this.#backoffFactor,
      growthInterval: this.#growthInterval,
      growthTracker: this.#growthTracker,
    };
  }

  /**
   * Replace the scaler's state with `state`, all of it or none.
   *
   * Every field is checked first, and one `StateDictError` (from
   * `fino:tensor/nn`) lists every missing, unexpected, or out-of-range
   * field; nothing changes then. There are no tensors to realize, so it
   * completes synchronously. Throws when an iteration is in progress (an
   * unscale or step since the last {@link update}), since its overflow
   * check was made against the scale being replaced.
   */
  loadStateDict(state: GradScalerStateDict): void {
    if (this.#found.size > 0 || this.#inFlight.size > 0 || this.#stepping.size > 0) {
      throw new Error('loadStateDict() ran in the middle of an iteration; call update() first');
    }
    if (state === null || typeof state !== 'object') {
      throw new StateDictError(
        [{ key: '', kind: 'value', actual: describeValue(state), expected: 'an object' }],
        'grad scaler',
      );
    }
    const record = state as unknown as Record<string, unknown>;
    const problems: StateDictProblem[] = [];
    for (const [key, rule] of Object.entries(RULES)) {
      if (!Object.hasOwn(record, key)) problems.push({ key, kind: 'missing' });
      else if (!rule.test(record[key])) {
        problems.push({
          key,
          kind: 'value',
          actual: describeValue(record[key]),
          expected: rule.describe,
        });
      }
    }
    for (const key of Object.keys(record)) {
      if (!Object.hasOwn(RULES, key)) problems.push({ key, kind: 'unexpected' });
    }
    if (problems.length > 0) throw new StateDictError(problems, 'grad scaler');
    this.#scale = state.scale;
    this.#growthFactor = state.growthFactor;
    this.#backoffFactor = state.backoffFactor;
    this.#growthInterval = state.growthInterval;
    this.#growthTracker = state.growthTracker;
  }

  #checkOptimizer(optimizer: AnyOptimizer): void {
    if (!(optimizer instanceof Optimizer)) {
      throw new TypeError(`expected an optimizer, not ${describeValue(optimizer)}`);
    }
    if (optimizer.disposed) throw new Error('the optimizer was disposed');
  }
}

function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  if (value instanceof Tensor) return `a tensor ${value}`;
  if (typeof value === 'number') return String(value);
  return typeof value;
}
