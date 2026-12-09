/**
 * internal:llm/sampling - choose the next token from a model's logits.
 *
 * The chain matches llama.cpp's default order: repetition, presence, and
 * frequency penalties over the recent tokens; then top-k; top-p; min-p;
 * temperature; and a draw from the resulting distribution. A temperature of
 * zero or below takes the highest logit instead, after the penalties.
 *
 * Draws are reproducible. The generator is Philox4x32-10 keyed by the 64-bit
 * seed, and the counter is the number of tokens this sampler has drawn, so
 * the same seed, logits, and history give the same tokens on every run and
 * every device. Without a seed one comes from `crypto.getRandomValues`, which
 * a simulated Realm makes deterministic too.
 *
 * Logits are read as `f32` and every step computes in `f32` where llama.cpp
 * does, so a top-p or min-p cutoff falls on the same token when the logits
 * agree.
 *
 * @internal
 */
import { philox4x32 } from '../runtime/philox.ts';

/** Sampling parameters. Unset fields take llama.cpp's common defaults. */
export interface SamplingOptions {
  /** Divides the logits before the draw; `0` or below picks the highest logit. Default `0.8`. */
  temperature?: number;
  /** Keep only the `topK` highest logits; `0` keeps all. Default `40`. */
  topK?: number;
  /** Keep the smallest set of tokens whose probability reaches `topP`. Default `0.95`. */
  topP?: number;
  /** Drop tokens less likely than `minP` times the likeliest. Default `0.05`. */
  minP?: number;
  /** Divides positive (multiplies negative) logits of recent tokens. `1` disables. Default `1`. */
  repeatPenalty?: number;
  /** Subtracted once from the logit of every recent token. Default `0`. */
  presencePenalty?: number;
  /** Subtracted from a recent token's logit per occurrence. Default `0`. */
  frequencyPenalty?: number;
  /** How many recent tokens the penalties consider; `0` disables them. Default `64`. */
  penaltyLastN?: number;
  /** A 64-bit seed. Default: random, from `crypto.getRandomValues`. */
  seed?: number | bigint;
}

/** The parameters a {@link Sampler} resolved, with every default applied. */
export interface ResolvedSampling {
  readonly temperature: number;
  readonly topK: number;
  readonly topP: number;
  readonly minP: number;
  readonly repeatPenalty: number;
  readonly presencePenalty: number;
  readonly frequencyPenalty: number;
  readonly penaltyLastN: number;
  readonly seed: bigint;
}

const U64_MAX = (1n << 64n) - 1n;

function finite(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value))
    throw new RangeError(`${name} must be a finite number; got ${value}`);
  return value;
}

function count(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0)
    throw new RangeError(`${name} must be a non-negative integer; got ${value}`);
  return value;
}

function unit(name: string, value: number | undefined, fallback: number, lowOpen: boolean): number {
  const v = finite(name, value, fallback);
  if (v > 1 || v < 0 || (lowOpen && v === 0)) {
    throw new RangeError(`${name} must be in ${lowOpen ? '(0, 1]' : '[0, 1]'}; got ${v}`);
  }
  return v;
}

function resolveSeed(seed: number | bigint | undefined): bigint {
  if (seed === undefined) {
    const words = crypto.getRandomValues(new Uint32Array(2));
    return (BigInt(words[1]!) << 32n) | BigInt(words[0]!);
  }
  if (typeof seed === 'number' && !Number.isSafeInteger(seed))
    throw new RangeError(`seed must be an integer; got ${seed}`);
  const value = BigInt(seed);
  if (value < 0n || value > U64_MAX)
    throw new RangeError(`seed must fit in 64 unsigned bits; got ${seed}`);
  return value;
}

/** Resolve and validate sampling options. */
export function resolveSampling(options: SamplingOptions = {}): ResolvedSampling {
  const repeatPenalty = finite('repeatPenalty', options.repeatPenalty, 1);
  if (repeatPenalty <= 0)
    throw new RangeError(`repeatPenalty must be positive; got ${repeatPenalty}`);
  return Object.freeze({
    temperature: finite('temperature', options.temperature, 0.8),
    topK: count('topK', options.topK, 40),
    topP: unit('topP', options.topP, 0.95, true),
    minP: unit('minP', options.minP, 0.05, false),
    repeatPenalty,
    presencePenalty: finite('presencePenalty', options.presencePenalty, 0),
    frequencyPenalty: finite('frequencyPenalty', options.frequencyPenalty, 0),
    penaltyLastN: count('penaltyLastN', options.penaltyLastN, 64),
    seed: resolveSeed(options.seed),
  });
}

/** The index of the largest value; the first on ties. NaN is an error. */
export function argmax(values: ArrayLike<number>): number {
  let best = -1;
  let max = -Infinity;
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (v !== v) throw new RangeError(`logit ${i} is NaN`);
    if (v > max || best === -1) {
      max = v;
      best = i;
    }
  }
  if (best === -1) throw new RangeError('cannot sample from empty logits');
  return best;
}

const KEY_BITS = new Uint32Array(1);
const KEY_FLOAT = new Float32Array(KEY_BITS.buffer);
const INDEX_LIMIT = 1 << 21;

/**
 * Write every index into `indices`, ordered by descending logit with ties in
 * index order. Each logit's bits are mapped to an unsigned key that orders
 * like the float, inverted for descending order, and packed with the index
 * into one exactly representable double (32 + 21 bits), so a comparator-free
 * typed-array sort does the work.
 */
function sortDescending(logits: Float32Array, indices: Int32Array): void {
  const n = logits.length;
  if (n > INDEX_LIMIT) {
    for (let i = 0; i < n; i++) indices[i] = i;
    indices.sort((a, b) => logits[b]! - logits[a]! || a - b);
    return;
  }
  const keys = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    // Adding zero turns -0 into +0: they compare equal, so they must tie.
    KEY_FLOAT[0] = logits[i]! + 0;
    const bits = KEY_BITS[0]!;
    // Negative floats order by inverted bits; positive ones above them.
    const ordered = bits & 0x80000000 ? ~bits >>> 0 : (bits | 0x80000000) >>> 0;
    keys[i] = (0xffffffff - ordered) * INDEX_LIMIT + i;
  }
  keys.sort();
  for (let i = 0; i < n; i++) indices[i] = keys[i]! % INDEX_LIMIT;
}

/**
 * A stateful sampler for one generation: it remembers recent tokens for the
 * penalties and counts draws for the generator. Use one per sequence.
 */
export class Sampler {
  readonly options: ResolvedSampling;
  readonly vocabSize: number;
  readonly #history: number[] = [];
  readonly #scratch: Float32Array;
  readonly #indices: Int32Array;
  readonly #probs: Float32Array;
  readonly #k0: number;
  readonly #k1: number;
  readonly #words = new Uint32Array(4);
  #draws = 0;

  constructor(vocabSize: number, options: SamplingOptions = {}) {
    if (!Number.isSafeInteger(vocabSize) || vocabSize <= 0)
      throw new RangeError(`vocabSize must be a positive integer; got ${vocabSize}`);
    this.vocabSize = vocabSize;
    this.options = resolveSampling(options);
    this.#scratch = new Float32Array(vocabSize);
    this.#indices = new Int32Array(vocabSize);
    this.#probs = new Float32Array(vocabSize);
    this.#k0 = Number(this.options.seed & 0xffffffffn);
    this.#k1 = Number(this.options.seed >> 32n);
  }

  /** How many tokens this sampler has drawn; the generator's next counter. */
  get draws(): number {
    return this.#draws;
  }

  /**
   * Record a token in the penalty window. Accept prompt tokens as well as
   * generated ones to penalize repeats of the prompt, as llama.cpp does.
   */
  accept(token: number): void {
    if (!Number.isInteger(token) || token < 0 || token >= this.vocabSize) {
      throw new RangeError(`token ${token} is outside the ${this.vocabSize}-token vocabulary`);
    }
    const window = this.options.penaltyLastN;
    if (window === 0) return;
    this.#history.push(token);
    if (this.#history.length > window) this.#history.shift();
  }

  /** Choose the next token. Does not {@link accept} it. */
  sample(logits: ArrayLike<number>): number {
    if (logits.length !== this.vocabSize) {
      throw new RangeError(`expected ${this.vocabSize} logits; got ${logits.length}`);
    }
    const o = this.options;
    const scratch = this.#scratch;
    for (let i = 0; i < scratch.length; i++) scratch[i] = logits[i]!;
    this.#penalize(scratch);
    const counter = this.#draws++;
    if (o.temperature <= 0) return argmax(scratch);

    let n = this.#topK(scratch, o.topK);
    n = this.#topP(n, o.topP);
    n = this.#minP(n, o.minP);
    const indices = this.#indices;
    const probs = this.#probs;
    // Temperature, then the softmax the draw uses.
    const inverse = Math.fround(1 / o.temperature);
    const max = Math.fround(scratch[indices[0]!]! * inverse);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const p = Math.fround(Math.exp(Math.fround(scratch[indices[i]!]! * inverse) - max));
      probs[i] = p;
      sum += p;
    }
    const target = this.#uniform(counter) * sum;
    let cumulative = 0;
    for (let i = 0; i < n; i++) {
      cumulative += probs[i]!;
      if (target < cumulative) return indices[i]!;
    }
    return indices[n - 1]!;
  }

  #penalize(logits: Float32Array): void {
    const o = this.options;
    if (this.#history.length === 0) return;
    if (o.repeatPenalty === 1 && o.presencePenalty === 0 && o.frequencyPenalty === 0) return;
    const counts = new Map<number, number>();
    for (const token of this.#history) counts.set(token, (counts.get(token) ?? 0) + 1);
    for (const [token, n] of counts) {
      let logit = logits[token]!;
      // Dividing a negative logit would raise its probability, so it is multiplied instead.
      logit = logit <= 0 ? logit * o.repeatPenalty : logit / o.repeatPenalty;
      logits[token] = logit - n * o.frequencyPenalty - o.presencePenalty;
    }
  }

  /** Fill `#indices` with the `k` best tokens, best first; ties keep the lower id. */
  #topK(logits: Float32Array, k: number): number {
    const n = logits.length;
    const indices = this.#indices;
    const keep = k <= 0 || k >= n ? n : k;
    for (let i = 0; i < n; i++) {
      if (logits[i] !== logits[i]) throw new RangeError(`logit ${i} is NaN`);
    }
    const better = (a: number, b: number) =>
      logits[a]! > logits[b]! || (logits[a] === logits[b] && a < b);
    if (keep === n) {
      sortDescending(logits, indices);
    } else {
      // A min-heap of the best `keep` seen so far, rooted at the worst of them.
      let size = 0;
      const siftDown = (at: number) => {
        for (;;) {
          const l = 2 * at + 1;
          const r = l + 1;
          let worst = at;
          if (l < size && better(indices[worst]!, indices[l]!)) worst = l;
          if (r < size && better(indices[worst]!, indices[r]!)) worst = r;
          if (worst === at) return;
          [indices[at], indices[worst]] = [indices[worst]!, indices[at]!];
          at = worst;
        }
      };
      for (let i = 0; i < n; i++) {
        if (size < keep) {
          let at = size++;
          indices[at] = i;
          while (at > 0) {
            const parent = (at - 1) >> 1;
            if (!better(indices[parent]!, indices[at]!)) break;
            [indices[at], indices[parent]] = [indices[parent]!, indices[at]!];
            at = parent;
          }
        } else if (better(i, indices[0]!)) {
          indices[0] = i;
          siftDown(0);
        }
      }
      indices.subarray(0, keep).sort((a, b) => logits[b]! - logits[a]! || a - b);
    }
    if (logits[indices[0]!] === -Infinity) throw new RangeError('every logit is -Infinity');
    return keep;
  }

  /** The softmax of the kept candidates, in `#probs`. */
  #softmax(n: number): void {
    const logits = this.#scratch;
    const indices = this.#indices;
    const probs = this.#probs;
    const max = logits[indices[0]!]!;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const p = Math.fround(Math.exp(logits[indices[i]!]! - max));
      probs[i] = p;
      sum = Math.fround(sum + p);
    }
    for (let i = 0; i < n; i++) probs[i] = Math.fround(probs[i]! / sum);
  }

  #topP(n: number, p: number): number {
    if (p >= 1) return n;
    this.#softmax(n);
    let cumulative = 0;
    for (let i = 0; i < n; i++) {
      cumulative = Math.fround(cumulative + this.#probs[i]!);
      if (cumulative >= p) return i + 1;
    }
    return n;
  }

  #minP(n: number, p: number): number {
    if (p <= 0 || n <= 1) return n;
    const logits = this.#scratch;
    const floor = Math.fround(logits[this.#indices[0]!]! + Math.fround(Math.log(p)));
    let kept = 1;
    while (kept < n && logits[this.#indices[kept]!]! >= floor) kept++;
    return kept;
  }

  /** A uniform double in [0, 1) from the generator at `counter`. */
  #uniform(counter: number): number {
    const words = this.#words;
    philox4x32(
      counter >>> 0,
      Math.floor(counter / 0x100000000) >>> 0,
      0,
      0,
      this.#k0,
      this.#k1,
      words,
    );
    return ((words[0]! >>> 5) * 67108864 + (words[1]! >>> 6)) / 9007199254740992;
  }
}
