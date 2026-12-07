/**
 * internal:tensor/random — seeded, counter-based random tensors.
 *
 * All randomness flows through an explicit {@link Generator}; there is no
 * global one. A generator holds a 64-bit seed and a 64-bit offset. Its
 * Philox key is the seed mixed by SplitMix64, and {@link Generator.split}
 * draws independent children from the same SplitMix64 sequence.
 *
 * Sampling is counter-based, not sequential. Composing a random tensor of
 * `n` elements takes the counter base `c` from the offset and advances it by
 * `ceil(n / 4)`; element `i` comes from lane `i & 3` of
 * `philox4x32_10(key, c + (i >> 2))`. Every element is therefore computable
 * on its own, so a device kernel can produce the same stream as this
 * reference, element for element, and a tensor's attributes (its key and
 * counter) are all it takes to reproduce it.
 *
 * From a word `x`:
 *
 * - uniform `[0, 1)` takes the top `p` bits, `(x >>> (32 - p)) * 2**-p`,
 *   where `p` is 24, or the significand width of `f16` (11) or `bf16` (8),
 *   so the value is exact in its dtype and never rounds up to 1;
 * - normal is Box–Muller over the lane pairs (0, 1) and (2, 3) of a block,
 *   the first uniform clamped to at least `2**-24`, the even lane taking the
 *   cosine and the odd lane the sine;
 * - an integer in `[low, low + span)` is `low` plus the high word of
 *   `x * span`, which has no modulo bias.
 *
 * Scaling and shifting happen in `f64`, rounded once to the dtype.
 *
 * @internal
 */
import { mulhi32, philox4x32 } from 'internal:runtime/philox';
import { splitMix64 } from 'internal:runtime/random';
import { fromBytes as uploadBytes } from 'internal:tensor/array';
import { encode } from 'internal:tensor/codec';
import { backendFor, type CreateOptions } from 'internal:tensor/create';
import { checkDType, checkScalar, isFloat, type DType } from 'internal:tensor/dtype';
import { defineOp, type Node } from 'internal:tensor/graph';
import { checkShape, numel } from 'internal:tensor/shape';
import { Tensor, leaf } from 'internal:tensor/tensor';
import type { DeviceSpec } from 'internal:tensor/registry';

const MASK_64 = (1n << 64n) - 1n;
const WORD = 2 ** 32;
// The furthest a Box–Muller sample can land from 0: sqrt(-2 ln 2**-24).
const NORMAL_REACH = Math.sqrt(48 * Math.LN2);

/** A generator's complete state, enough to rebuild it with {@link Generator.fromState}. */
export interface GeneratorState {
  /** The SplitMix64 state the Philox key is mixed from. */
  readonly seed: bigint;
  /** The counter the next random tensor starts at, in blocks of four elements. */
  readonly offset: bigint;
}

/** Options for {@link Generator.uniform}. */
export interface UniformOptions extends CreateOptions {
  /** The lowest value, included. Defaults to 0. */
  low?: number | undefined;
  /** The bound above every value. Defaults to 1. */
  high?: number | undefined;
}

/** Options for {@link Generator.normal}. */
export interface NormalOptions extends CreateOptions {
  /** The mean. Defaults to 0. */
  mean?: number | undefined;
  /** The standard deviation, at least 0. Defaults to 1. */
  std?: number | undefined;
}

/** Options for {@link Generator.bernoulli} with a scalar probability. */
export interface BernoulliOptions {
  /** The device, as for creation functions. */
  device?: DeviceSpec | undefined;
}

type Distribution = 'uniform' | 'normal' | 'randint';

/**
 * A seeded source of random tensors. Equal states compose equal tensors on
 * every device, and composing never depends on what has been realized.
 */
export class Generator {
  #seed: bigint;
  #offset = 0n;
  #key: [number, number];

  /** A generator seeded with `seed`, an integer in `[0, 2**64)`. */
  constructor(seed: number | bigint) {
    this.#seed = checkWord64('seed', seed);
    this.#key = keyOf(this.#seed);
  }

  /** A generator in `state`, as {@link state} returned it. */
  static fromState(state: GeneratorState): Generator {
    const generator = new Generator(state.seed);
    generator.#offset = checkWord64('offset', state.offset);
    return generator;
  }

  /** The current state; a generator rebuilt from it composes the same tensors from here on. */
  get state(): GeneratorState {
    return Object.freeze({ seed: this.#seed, offset: this.#offset });
  }

  /**
   * `count` independent generators, for streams that must not depend on
   * how many values each other draws, such as one per worker or per layer.
   * Each split advances this generator's seed, so splitting again gives
   * different children.
   */
  split(count: number): Generator[] {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new RangeError(`split count must be a non-negative integer, not ${String(count)}`);
    }
    const children: Generator[] = [];
    for (let k = 0; k < count; k++) {
      const step = splitMix64(this.#seed);
      this.#seed = step.next;
      children.push(new Generator(step.value));
    }
    this.#key = keyOf(this.#seed);
    return children;
  }

  /**
   * Values drawn uniformly from `[low, high)`, by default `[0, 1)`, in a float
   * dtype (`f32` by default). Scaled values are rounded once to the dtype,
   * which can round one up to `high` when the dtype is too coarse to tell
   * them apart.
   */
  uniform(shape: readonly number[], options: UniformOptions = {}): Tensor {
    const low = options.low ?? 0;
    const high = options.high ?? 1;
    if (!Number.isFinite(low) || !Number.isFinite(high) || !(low < high)) {
      throw new RangeError(`uniform needs finite low < high, not [${low}, ${high})`);
    }
    const dtype = floatDType('uniform', options.dtype);
    checkFits('uniform', dtype, [low, high]);
    return this.#draw('uniform', shape, dtype, options, low, high - low);
  }

  /** Values drawn from a normal distribution, in a float dtype (`f32` by default). */
  normal(shape: readonly number[], options: NormalOptions = {}): Tensor {
    const mean = options.mean ?? 0;
    const std = options.std ?? 1;
    if (!Number.isFinite(mean) || !Number.isFinite(std) || std < 0) {
      throw new RangeError(
        `normal needs a finite mean and a finite std of at least 0, not ${mean} and ${std}`,
      );
    }
    const dtype = floatDType('normal', options.dtype);
    checkFits('normal', dtype, [mean - NORMAL_REACH * std, mean + NORMAL_REACH * std]);
    return this.#draw('normal', shape, dtype, options, mean, std);
  }

  /**
   * Integers drawn uniformly from `[low, high)`, `i32` unless `options.dtype`
   * says otherwise. The range may span at most `2**32` values.
   */
  randint(
    low: number,
    high: number,
    shape: readonly number[],
    options: CreateOptions = {},
  ): Tensor {
    if (!Number.isSafeInteger(low) || !Number.isSafeInteger(high) || !(low < high)) {
      throw new RangeError(`randint needs integers low < high, not [${low}, ${high})`);
    }
    if (high - low > WORD) {
      throw new RangeError(`randint draws from at most 2**32 values, not ${high - low}`);
    }
    const dtype = options.dtype === undefined ? 'i32' : checkDType(options.dtype);
    if (dtype === 'bool') throw new TypeError('randint cannot make bool; use bernoulli');
    checkFits('randint', dtype, [low, high - 1]);
    return this.#draw('randint', shape, dtype, options, low, high - low);
  }

  /**
   * A `bool` tensor, true where a uniform draw falls below the probability:
   * one per element of `probabilities`, on its device, or of `shape` with
   * the scalar probability `p`.
   */
  bernoulli(probabilities: Tensor): Tensor;
  bernoulli(p: number, shape: readonly number[], options?: BernoulliOptions): Tensor;
  bernoulli(p: number | Tensor, shape?: readonly number[], options: BernoulliOptions = {}): Tensor {
    if (p instanceof Tensor) {
      Tensor.check(p);
      if (!isFloat(p.dtype)) {
        throw new TypeError(`bernoulli needs float probabilities, not ${p.dtype}`);
      }
      return this.uniform(p.shape, { dtype: p.dtype, device: p.device }).lt(p);
    }
    if (typeof p !== 'number' || !(p >= 0 && p <= 1)) {
      throw new RangeError(`bernoulli needs a probability in [0, 1], not ${String(p)}`);
    }
    if (shape === undefined)
      throw new TypeError('bernoulli with a scalar probability needs a shape');
    return this.uniform(shape, { device: options.device }).lt(p);
  }

  #draw(
    distribution: Distribution,
    shape: readonly number[],
    dtype: DType,
    options: CreateOptions,
    a: number,
    b: number,
  ): Tensor {
    const backend = backendFor(options.device);
    const checked = checkShape(shape);
    const blocks = BigInt(Math.ceil(numel(checked) / 4));
    if (this.#offset + blocks > MASK_64) {
      throw new RangeError('this generator has used every counter; split it or seed a new one');
    }
    const counter = this.#offset;
    const tensor = leaf('random', backend, checked, dtype, {
      distribution,
      key: [...this.#key],
      counter: [Number(counter & 0xffffffffn), Number(counter >> 32n)],
      a,
      b,
    });
    if (options.requiresGrad) tensor.setRequiresGrad();
    // Only a draw that succeeded takes its counters.
    this.#offset += blocks;
    return tensor;
  }
}

/** `value` as an unsigned 64-bit integer, or a RangeError naming it. */
function checkWord64(name: string, value: number | bigint): bigint {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'bigint' && value >= 0n && value <= MASK_64) return value;
  throw new RangeError(
    `a generator ${name} must be an integer in [0, 2**64), not ${String(value)}`,
  );
}

/** The Philox key of a seed: its SplitMix64 mix, low word first. */
function keyOf(seed: bigint): [number, number] {
  const mixed = splitMix64(seed).value;
  return [Number(mixed & 0xffffffffn), Number(mixed >> 32n)];
}

function floatDType(op: string, dtype: DType | undefined): DType {
  const checked = dtype === undefined ? 'f32' : checkDType(dtype);
  if (!isFloat(checked)) throw new TypeError(`${op} makes floats, not ${checked}; use randint`);
  return checked;
}

function checkFits(op: string, dtype: DType, values: readonly number[]): void {
  for (const value of values) {
    try {
      checkScalar(dtype, isFloat(dtype) ? value : Math.trunc(value));
    } catch (cause) {
      throw new RangeError(`${op}: ${(cause as Error).message}`, { cause });
    }
  }
}

/** The significand bits a uniform draw in `dtype` keeps, so it is exact there. */
function uniformBits(dtype: DType): number {
  return dtype === 'f16' ? 11 : dtype === 'bf16' ? 8 : 24;
}

/** Every element of the random leaf `node`, as `f64` before rounding to its dtype. */
export function sample(node: Node): number[] {
  const count = node.shape.reduce((product, size) => product * size, 1);
  const [k0, k1] = node.attrs.key as [number, number];
  const [base0, base1] = node.attrs.counter as [number, number];
  const distribution = node.attrs.distribution as Distribution;
  const a = node.attrs.a as number;
  const b = node.attrs.b as number;
  const bits = uniformBits(node.dtype);
  const scale = 2 ** -bits;
  const words = new Uint32Array(4);
  const values = new Array<number>(count);
  for (let block = 0; block * 4 < count; block++) {
    const low = base0 + block;
    philox4x32(low >>> 0, (base1 + Math.floor(low / WORD)) >>> 0, 0, 0, k0, k1, words);
    for (let lane = 0; lane < 4 && block * 4 + lane < count; lane++) {
      const x = words[lane]!;
      let value: number;
      if (distribution === 'uniform') {
        value = a + b * ((x >>> (32 - bits)) * scale);
      } else if (distribution === 'randint') {
        value = a + (b === WORD ? x : mulhi32(x, b));
      } else {
        const pair = lane & ~1;
        const u1 = Math.max((words[pair]! >>> 8) * 2 ** -24, 2 ** -24);
        const u2 = (words[pair + 1]! >>> 8) * 2 ** -24;
        const radius = Math.sqrt(-2 * Math.log(u1));
        const angle = 2 * Math.PI * u2;
        value = a + b * radius * (lane & 1 ? Math.sin(angle) : Math.cos(angle));
      }
      values[block * 4 + lane] = value;
    }
  }
  return values;
}

defineOp('random', {
  infer: () => {
    throw new TypeError('random is a creation operation; use a Generator');
  },
  run: (node) =>
    uploadBytes(node.backend, encode(node.dtype, sample(node)), node.shape, node.dtype),
});
