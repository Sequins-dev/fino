/**
 * `GradScaler` from `fino:tensor/optim`: scaling a loss, unscaling the
 * gradients exactly before clipping, skipping a step whose gradients
 * overflowed or went NaN and backing the scale off, growing it after a run
 * of clean steps, keeping it a normal finite `f32`, matching unscaled
 * training bit for bit when nothing overflows, refusing misuse, and
 * round-tripping its state with atomic, `StateDictError`-reporting loads.
 */
import { describe, it } from 'fino:test/test';
import { realize, tensor, type Tensor } from 'fino:tensor';
import { Parameter, StateDictError } from 'fino:tensor/nn';
import { AdamW, GradScaler, SGD, clipGradNorm, type GradScalerStateDict } from 'fino:tensor/optim';

const values = async (t: Tensor) => Array.from(await t.data(), Number);

/** A parameter and the gradient a loss of `x * factor` summed gives it: `factor` everywhere. */
function parameter(initial: number[] = [1, 2]): Parameter {
  return new Parameter(tensor(initial, { dtype: 'f32' }));
}

/** Backpropagate `scaler.scale(sum(p * factor))`, so `p`'s gradient is `factor * scale`. */
function backward(scaler: GradScaler, p: Parameter, factor: number): void {
  using loss = p.value.mul(factor).sum();
  using scaled = scaler.scale(loss);
  scaled.backward();
}

describe('GradScaler: scaling and unscaling', () => {
  it('scales a loss, and unscales its gradients exactly', async (t) => {
    const p = parameter();
    using optimizer = new SGD([p], { lr: 0.5 });
    const scaler = new GradScaler({ initScale: 1024 });
    t.equal(scaler.lossScale, 1024);
    using loss = p.value.mul(3).sum();
    using scaled = scaler.scale(loss);
    t.equal(await scaled.item(), 9 * 1024);
    scaled.backward();
    t.deepEqual(await values(p.grad!), [3072, 3072]);
    t.equal(await scaler.unscale(optimizer), true);
    t.ok(p.grad!.realized, 'the unscaled gradient is realized');
    t.deepEqual(await values(p.grad!), [3, 3]);
  });

  it('widens a half-precision loss, and refuses non-float or non-tensor losses', (t) => {
    const scaler = new GradScaler();
    t.equal(scaler.scale(tensor([1], { dtype: 'f16' })).dtype, 'f32');
    t.equal(scaler.scale(tensor([1], { dtype: 'bf16' })).dtype, 'f32');
    t.equal(scaler.scale(tensor([1], { dtype: 'f64' })).dtype, 'f64');
    t.throws(() => scaler.scale(tensor([1], { dtype: 'i32' })), /needs a float loss, not i32/);
    t.throws(() => scaler.scale(1 as never), /takes a loss tensor, not 1/);
    const gone = tensor([1], { dtype: 'f32' });
    gone.dispose();
    t.throws(() => scaler.scale(gone), /was disposed/);
  });

  it('lets clipGradNorm see true magnitudes after unscaling', async (t) => {
    const p = parameter();
    using optimizer = new SGD([p], { lr: 1 });
    const scaler = new GradScaler({ initScale: 2 ** 20 });
    backward(scaler, p, 3);
    await scaler.unscale(optimizer);
    t.equal(await clipGradNorm([p], 100), Math.hypot(3, 3));
  });

  it('unscales a gradient tensor two parameters share once, and both keep it', async (t) => {
    const p = parameter([1, 2]);
    const q = parameter([5, 6]);
    using optimizer = new SGD([p, q], { lr: 1 });
    const scaler = new GradScaler({ initScale: 4 });
    backward(scaler, p, 1);
    const shared = p.grad!;
    q.grad = shared;
    t.equal(q.grad, p.grad, 'the very same tensor');
    t.equal(await scaler.unscale(optimizer), true);
    t.ok(p.grad !== null && q.grad !== null && !p.grad.disposed && !q.grad.disposed);
    t.deepEqual(await values(p.grad!), [1, 1], 'divided once, not twice');
    t.deepEqual(await values(q.grad!), [1, 1], 'the other holder sees the quotient too');
    t.equal(await scaler.step(optimizer), true);
    scaler.update();
    t.deepEqual(await values(p.value), [0, 1]);
    t.deepEqual(await values(q.value), [4, 5], 'both parameters stepped');
  });

  it('leaves every holder of a shared gradient alone when unscaling fails', async (t) => {
    const p = parameter();
    const q = parameter();
    const r = parameter();
    using optimizer = new SGD([p, q, r], { lr: 1 });
    const scaler = new GradScaler({ initScale: 4 });
    backward(scaler, p, 1);
    backward(scaler, r, 1);
    const shared = p.grad!;
    q.grad = shared;
    const pending = scaler.unscale(optimizer);
    // Replacing another parameter's gradient mid-flight fails the unscale.
    r.grad = tensor([9, 9], { dtype: 'f32' });
    await t.rejects(() => pending, /replaced while it was unscaled/);
    t.equal(p.grad, shared, 'the first holder kept its gradient');
    t.equal(q.grad, shared, 'and so did the second');
    t.ok(!shared.disposed, 'and it is still usable');
    t.deepEqual(await values(q.grad!), [4, 4]);
    t.equal(await scaler.unscale(optimizer), true, 'a retry unscales all three');
    t.deepEqual(await Promise.all([p, q, r].map((x) => values(x.grad!))), [
      [1, 1],
      [1, 1],
      [2.25, 2.25],
    ]);
  });

  it('resolves true with nothing to unscale', async (t) => {
    const p = parameter();
    using optimizer = new SGD([p], { lr: 1 });
    const scaler = new GradScaler();
    t.equal(await scaler.unscale(optimizer), true);
    t.equal(await scaler.step(optimizer), true);
    scaler.update();
  });
});

describe('GradScaler: overflow, skip, backoff, and growth', () => {
  it('follows the documented sequence step by step', async (t) => {
    // A gradient of 2^28 times the scale overflows f32 (above about 2^128)
    // exactly when the scale is 2^100 or more.
    const p = parameter([1, 2]);
    using optimizer = new SGD([p], { lr: 2 ** -28 });
    const scaler = new GradScaler({
      initScale: 2 ** 101,
      growthFactor: 2,
      backoffFactor: 0.5,
      growthInterval: 2,
    });
    const trace: string[] = [];
    let expected = [1, 2];
    for (let i = 0; i < 6; i++) {
      const before = await values(p.value);
      backward(scaler, p, 2 ** 28);
      const stepped = await scaler.step(optimizer);
      t.equal(p.grad, null, 'a step, taken or skipped, consumes the gradients');
      if (stepped) expected = expected.map((v) => v - 1);
      t.deepEqual(await values(p.value), stepped ? expected : before);
      scaler.update();
      trace.push(`${stepped ? 'step' : 'skip'} -> 2^${Math.log2(scaler.lossScale)}`);
    }
    t.deepEqual(trace, [
      'skip -> 2^100',
      'skip -> 2^99',
      'step -> 2^99',
      'step -> 2^100',
      'skip -> 2^99',
      'step -> 2^99',
    ]);
    t.equal(scaler.skippedSteps, 3);
    t.equal(optimizer.steps, 3, 'skipped steps never reach the optimizer');
  });

  it('skips a step whose gradients are NaN', async (t) => {
    const p = parameter([-1, 4]);
    using optimizer = new SGD([p], { lr: 1 });
    const scaler = new GradScaler({ initScale: 8 });
    using loss = p.value.sqrt().sum();
    using scaled = scaler.scale(loss);
    scaled.backward();
    t.equal(await scaler.unscale(optimizer), false);
    t.equal(await scaler.step(optimizer, { with: [loss] }), false);
    t.ok(loss.realized, "a skipped step still realizes the step's companions");
    t.deepEqual(await values(p.value), [-1, 4]);
    scaler.update();
    t.equal(scaler.lossScale, 4);
  });

  it('backs off only while any optimizer overflowed in the iteration', async (t) => {
    const clean = parameter();
    const broken = parameter();
    using first = new SGD([clean], { lr: 1 });
    using second = new SGD([broken], { lr: 1 });
    const scaler = new GradScaler({ initScale: 2 ** 101, growthInterval: 1 });
    backward(scaler, clean, 1);
    backward(scaler, broken, 2 ** 28);
    t.equal(await scaler.step(first), true);
    t.equal(await scaler.step(second), false);
    scaler.update();
    t.equal(scaler.lossScale, 2 ** 100, 'one overflow backs the whole scale off');
  });

  it('keeps the scale a normal, finite f32', async (t) => {
    const p = parameter();
    using optimizer = new SGD([p], { lr: 0 });
    const top = new GradScaler({ initScale: 2 ** 127, growthInterval: 1 });
    await top.step(optimizer);
    top.update();
    t.equal(top.lossScale, 2 ** 127, 'growth past f32 range leaves the scale');
    const bottom = new GradScaler({ initScale: 2 ** -126 });
    backward(bottom, p, Number.POSITIVE_INFINITY);
    t.equal(await bottom.step(optimizer), false);
    bottom.update();
    t.equal(bottom.lossScale, 2 ** -126, 'backoff below the smallest normal leaves the scale');
  });
});

describe('GradScaler: training', () => {
  it('matches unscaled training bit for bit when nothing overflows', async (t) => {
    const run = async (scaler: GradScaler | null) => {
      const w = parameter([0.3, -1.7, 2.2]);
      using optimizer = new AdamW([w], { lr: 0.05 });
      const target = tensor([1, 2, 3], { dtype: 'f32' });
      for (let i = 0; i < 5; i++) {
        using loss = w.value.sub(target).mul(w.value.sub(target)).mean();
        if (scaler) {
          using scaled = scaler.scale(loss);
          scaled.backward();
          await scaler.unscale(optimizer);
          await clipGradNorm([w], 1);
          await scaler.step(optimizer, { with: [loss] });
          scaler.update();
        } else {
          loss.backward();
          await clipGradNorm([w], 1);
          await optimizer.step({ with: [loss] });
        }
      }
      return values(w.value);
    };
    t.deepEqual(await run(new GradScaler({ initScale: 2 ** 12 })), await run(null));
  });
});

describe('GradScaler: misuse', () => {
  it('refuses options out of range', (t) => {
    t.throws(() => new GradScaler({ initScale: 0 }), /initScale must be a normal, finite f32/);
    // 1 / 1e-40 overflows f32, so every unscale would fail.
    t.throws(() => new GradScaler({ initScale: 1e-40 }), /initScale must be a normal, finite f32/);
    t.equal(new GradScaler({ initScale: 2 ** -126 }).lossScale, 2 ** -126);
    t.throws(() => new GradScaler({ initScale: 2 ** 128 }), /initScale must be/);
    t.throws(
      () => new GradScaler({ growthFactor: 1 }),
      /growthFactor must be a finite number above 1/,
    );
    t.throws(
      () => new GradScaler({ backoffFactor: 1 }),
      /backoffFactor must be a number between 0 and 1/,
    );
    t.throws(
      () => new GradScaler({ growthInterval: 0.5 }),
      /growthInterval must be a whole number/,
    );
    t.throws(() => new GradScaler(null as never), /takes an options object/);
  });

  it('unscales and steps each optimizer once per iteration, and updates after', async (t) => {
    const p = parameter();
    using optimizer = new SGD([p], { lr: 1 });
    const scaler = new GradScaler({ initScale: 2 });
    t.throws(() => scaler.update(), /needs an unscale\(\) or step\(\)/);
    backward(scaler, p, 1);
    const pending = scaler.unscale(optimizer);
    t.throws(() => scaler.unscale(optimizer), /already unscaled/);
    t.throws(() => scaler.update(), /while an unscale or step was running/);
    await pending;
    t.throws(() => scaler.unscale(optimizer), /already unscaled/);
    const stepping = scaler.step(optimizer);
    t.throws(() => scaler.step(optimizer), /already stepped/);
    await stepping;
    t.throws(() => scaler.step(optimizer), /already stepped/);
    scaler.update();
    t.equal(scaler.lossScale, 2);
  });

  it('refuses half-precision gradients and disposed optimizers', (t) => {
    const half = new Parameter(tensor([1, 2], { dtype: 'f16' }));
    using optimizer = new SGD([half], { lr: 1 });
    const scaler = new GradScaler();
    half.grad = tensor([1, 1], { dtype: 'f16' });
    t.throws(
      () => scaler.unscale(optimizer),
      /f16 gradient; loss scaling needs f32 master weights/,
    );
    const other = new SGD([parameter()], { lr: 1 });
    other.dispose();
    t.throws(() => scaler.unscale(other), /was disposed/);
    t.throws(() => scaler.step({} as never), /expected an optimizer/);
  });

  it('rejects, changing nothing, when a gradient is replaced while it unscales', async (t) => {
    const p = parameter();
    using optimizer = new SGD([p], { lr: 1 });
    const scaler = new GradScaler({ initScale: 4 });
    backward(scaler, p, 1);
    const pending = scaler.unscale(optimizer);
    const replacement = tensor([7, 7], { dtype: 'f32' });
    p.grad = replacement;
    await t.rejects(() => pending, /replaced while it was unscaled/);
    t.equal(p.grad, replacement);
    t.equal(await scaler.unscale(optimizer), true, 'it can be unscaled again');
    t.deepEqual(await values(p.grad!), [1.75, 1.75]);
  });
});

describe('GradScaler: state', () => {
  it('round-trips its state and continues identically', async (t) => {
    const options = { initScale: 2 ** 101, growthInterval: 3 };
    const reference = new GradScaler(options);
    const p = parameter();
    using optimizer = new SGD([p], { lr: 0 });
    const iterate = async (scaler: GradScaler, factor: number) => {
      backward(scaler, p, factor);
      await scaler.step(optimizer);
      scaler.update();
    };
    await iterate(reference, 2 ** 28);
    await iterate(reference, 1);
    const saved = structuredClone(reference.stateDict());
    t.deepEqual(saved, {
      scale: 2 ** 100,
      growthFactor: 2,
      backoffFactor: 0.5,
      growthInterval: 3,
      growthTracker: 1,
    });
    const restored = new GradScaler();
    restored.loadStateDict(saved);
    t.deepEqual(restored.stateDict(), saved);
    for (const factor of [1, 1, 2 ** 28, 1]) {
      await iterate(reference, factor);
      await iterate(restored, factor);
      t.deepEqual(restored.stateDict(), reference.stateDict());
    }
  });

  it('loads all or nothing, listing every problem', (t) => {
    const scaler = new GradScaler({ initScale: 8 });
    const before = scaler.stateDict();
    let error: unknown;
    try {
      scaler.loadStateDict({
        scale: -1,
        growthFactor: 2,
        backoffFactor: 2,
        growthTracker: 0.5,
        extra: true,
      } as unknown as GradScalerStateDict);
    } catch (caught) {
      error = caught;
    }
    t.ok(error instanceof StateDictError);
    t.deepEqual(
      (error as StateDictError).problems.map((p) => `${p.key}:${p.kind}`),
      [
        'scale:value',
        'backoffFactor:value',
        'growthInterval:missing',
        'growthTracker:value',
        'extra:unexpected',
      ],
    );
    t.match((error as Error).message, /does not fit the grad scaler; nothing was loaded/);
    t.deepEqual(scaler.stateDict(), before, 'nothing changed');
    t.throws(() => scaler.loadStateDict(null as never), StateDictError);
  });

  it('refuses a subnormal scale and prototype-named fields on load', (t) => {
    const scaler = new GradScaler({ initScale: 8 });
    const problems = (state: unknown) => {
      try {
        scaler.loadStateDict(state as GradScalerStateDict);
      } catch (error) {
        return (error as StateDictError).problems.map((p) => `${p.key}:${p.kind}`);
      }
      return [];
    };
    const valid = scaler.stateDict();
    t.deepEqual(problems({ ...valid, scale: 1e-40 }), ['scale:value']);
    t.deepEqual(problems({ ...valid, toString: 1 }), ['toString:unexpected']);
    t.deepEqual(problems({ ...valid, constructor: 1 }), ['constructor:unexpected']);
    // A field inherited rather than owned is missing.
    const { scale: _scale, ...owned } = valid;
    const inherited = Object.assign(Object.create({ scale: 8 }) as object, owned);
    t.deepEqual(problems(inherited), ['scale:missing']);
    t.equal(scaler.lossScale, 8, 'nothing was loaded');
  });

  it('does not count an iteration whose optimizer step rejected as clean', async (t) => {
    const p = parameter();
    using optimizer = new SGD([p], { lr: 1 });
    const scaler = new GradScaler({ initScale: 4, growthInterval: 1 });
    backward(scaler, p, 1);
    await scaler.unscale(optimizer);
    // Stand in for a step that fails while realizing, such as a lost device.
    const original = optimizer.step.bind(optimizer);
    optimizer.step = () => Promise.reject(new Error('device lost'));
    await t.rejects(() => scaler.step(optimizer), /device lost/);
    scaler.update();
    t.equal(scaler.lossScale, 4, 'no growth');
    t.equal(scaler.stateDict().growthTracker, 0, 'and no clean step counted');

    // A retry that succeeds counts as usual.
    backward(scaler, p, 1);
    await scaler.unscale(optimizer);
    await t.rejects(() => scaler.step(optimizer), /device lost/);
    optimizer.step = original;
    t.equal(await scaler.step(optimizer), true, 'the step may be retried');
    scaler.update();
    t.equal(scaler.lossScale, 8, 'a successful retry is a clean step');
  });

  it('refuses a load in the middle of an iteration', async (t) => {
    const p = parameter();
    using optimizer = new SGD([p], { lr: 1 });
    const scaler = new GradScaler();
    const state = scaler.stateDict();
    backward(scaler, p, 1);
    await scaler.unscale(optimizer);
    t.throws(() => scaler.loadStateDict(state), /in the middle of an iteration/);
    await scaler.step(optimizer);
    scaler.update();
    scaler.loadStateDict(state);
    await realize(p.value);
  });
});
