/**
 * fino:ml/sampling — reproducible next-token sampling from logit vectors.
 *
 * Chooses the next discrete token from a vocabulary-sized logit array using
 * llama.cpp's standard sampling chain: repetition, presence, and frequency
 * penalties over recent token history; then top-k truncation; nucleus (top-p)
 * truncation; min-p truncation; temperature scaling; and a categorical draw
 * from the resulting softmax distribution. A temperature of `0` or below
 * selects the highest penalized logit deterministically (`argmax`).
 *
 * Use this module in autoregressive model loops, evaluation harnesses, or any
 * categorical sampling pipeline that needs deterministic, device-independent
 * draws over `ArrayLike<number>` logits with zero tensor or native runtime
 * dependencies.
 *
 * ## Reproducibility and precision
 *
 * Draws use the counter-based Philox4x32-10 PRNG keyed by a 64-bit `seed`,
 * advancing its counter once per `sample()` call. Given the same seed,
 * options, accepted token history, and logits, two samplers produce the exact
 * same token sequence across runs and devices. When `seed` is omitted, 64 bits
 * are drawn from `crypto.getRandomValues`, which simulated Realms also make
 * deterministic.
 *
 * Logits are read into an internal `Float32Array` scratch buffer and every
 * cutoff step computes in `f32` where llama.cpp does, so top-p and min-p
 * boundaries fall on the same token when logits agree. `NaN` logits or an
 * all-`-Infinity` vector throw `RangeError`.
 *
 * ## Example
 *
 * ```ts no_run
 * import { Sampler, argmax } from 'fino:ml/sampling';
 *
 * const sampler = new Sampler(4, { temperature: 0.7, topK: 3, topP: 0.9, seed: 42n });
 * const logits = new Float32Array([0.1, 2.5, 1.8, -0.4]);
 * const token = sampler.sample(logits);
 * sampler.accept(token);
 * console.log('sampled:', token, 'greedy:', argmax(logits));
 * ```
 */
import { philox4x32 } from 'internal:runtime/philox';

/**
 * Configuration for {@link Sampler} and {@link resolveSampling}.
 *
 * Unset fields take llama.cpp's common defaults.
 */
export interface SamplingOptions {
  /** Divides logits before softmax; `0` or below selects greedily via `argmax`. Defaults to `0.8`. */
  temperature?: number;
  /** Keep only the `topK` highest logits; `0` keeps the full vocabulary. Defaults to `40`. */
  topK?: number;
  /** Keep the smallest prefix of sorted tokens whose cumulative probability reaches `topP`, in `(0, 1]`. Defaults to `0.95`. */
  topP?: number;
  /** Drop tokens less likely than `minP` times the likeliest token, in `[0, 1]`. Defaults to `0.05`. */
  minP?: number;
  /** Divides positive (multiplies negative) logits of recent tokens; must be `> 0`; `1` disables. Defaults to `1`. */
  repeatPenalty?: number;
  /** Subtracted once from the logit of each distinct recent token. Defaults to `0`. */
  presencePenalty?: number;
  /** Subtracted from a recent token's logit per occurrence in the penalty window. Defaults to `0`. */
  frequencyPenalty?: number;
  /** Number of recent accepted tokens tracked for penalties; `0` disables penalties. Defaults to `64`. */
  penaltyLastN?: number;
  /** Unsigned 64-bit PRNG seed. Defaults to 64 random bits from `crypto.getRandomValues`. */
  seed?: number | bigint;
}

/** Validated, frozen sampling parameters with all defaults applied. */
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
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${name} must be a finite number; got ${value}`);
  }
  return value;
}

function count(name: string, value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative integer; got ${value}`);
  }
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
  if (typeof seed === 'number' && !Number.isSafeInteger(seed)) {
    throw new RangeError(`seed must be an integer; got ${seed}`);
  }
  const value = BigInt(seed);
  if (value < 0n || value > U64_MAX) {
    throw new RangeError(`seed must fit in 64 unsigned bits; got ${seed}`);
  }
  return value;
}

/**
 * Validate `options` and fill every omitted field with its default, returning
 * a frozen {@link ResolvedSampling}. Throws `RangeError` for out-of-range,
 * non-finite, or malformed values.
 */
export function resolveSampling(options: SamplingOptions = {}): ResolvedSampling {
  const repeatPenalty = finite('repeatPenalty', options.repeatPenalty, 1);
  if (repeatPenalty <= 0) {
    throw new RangeError(`repeatPenalty must be positive; got ${repeatPenalty}`);
  }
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

/**
 * Return the index of the largest value in `values`, choosing the lowest index
 * on ties. Throws `RangeError` if `values` is empty or contains `NaN`.
 */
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
function sortDescending(
  logits: Float32Array,
  indices: Int32Array,
  keys: Float64Array | null,
): void {
  const n = logits.length;
  if (n > INDEX_LIMIT || keys === null) {
    for (let i = 0; i < n; i++) {
      const v = logits[i]!;
      if (v !== v) throw new RangeError(`logit ${i} is NaN`);
      indices[i] = i;
    }
    indices.sort((a, b) => logits[b]! - logits[a]! || a - b);
    return;
  }
  for (let i = 0; i < n; i++) {
    const v = logits[i]!;
    if (v !== v) throw new RangeError(`logit ${i} is NaN`);
    // Adding zero turns -0 into +0: they compare equal, so they must tie.
    KEY_FLOAT[0] = v + 0;
    const bits = KEY_BITS[0]!;
    // Negative floats order by inverted bits; positive ones above them.
    const ordered = bits & 0x80000000 ? ~bits >>> 0 : (bits | 0x80000000) >>> 0;
    keys[i] = (0xffffffff - ordered) * INDEX_LIMIT + i;
  }
  keys.sort();
  for (let i = 0; i < n; i++) indices[i] = keys[i]! % INDEX_LIMIT;
}

/**
 * Stateful next-token sampler for one sequence.
 *
 * Tracks the sliding window of recent tokens for repetition/presence/frequency
 * penalties and advances a Philox4x32-10 draw counter on each `sample()` call.
 * Create one `Sampler` per independent sequence.
 */
export class Sampler {
  /** Resolved, immutable sampling parameters. */
  readonly options: ResolvedSampling;
  /** Number of tokens in the vocabulary. */
  readonly vocabSize: number;
  readonly #history: Int32Array | null;
  readonly #counts: Map<number, number> | null;
  #historyHead = 0;
  #historyLen = 0;
  readonly #scratch: Float32Array;
  readonly #indices: Int32Array;
  readonly #probs: Float32Array;
  #keys: Float64Array | null = null;
  readonly #k0: number;
  readonly #k1: number;
  readonly #words = new Uint32Array(4);
  #draws = 0;

  /**
   * Create a sampler for a vocabulary of `vocabSize` tokens (a positive safe
   * integer) with validated `options`.
   */
  constructor(vocabSize: number, options: SamplingOptions = {}) {
    if (!Number.isSafeInteger(vocabSize) || vocabSize <= 0) {
      throw new RangeError(`vocabSize must be a positive integer; got ${vocabSize}`);
    }
    this.vocabSize = vocabSize;
    this.options = resolveSampling(options);
    const window = this.options.penaltyLastN;
    this.#history = window > 0 ? new Int32Array(window) : null;
    this.#counts = window > 0 ? new Map<number, number>() : null;
    this.#scratch = new Float32Array(vocabSize);
    this.#indices = new Int32Array(vocabSize);
    this.#probs = new Float32Array(vocabSize);
    this.#k0 = Number(this.options.seed & 0xffffffffn);
    this.#k1 = Number(this.options.seed >> 32n);
  }

  /** Number of tokens this sampler has drawn so far (the next PRNG counter). */
  get draws(): number {
    return this.#draws;
  }

  /**
   * Record `token` in the recent-token penalty window. Call this for prompt
   * tokens as well as generated tokens when penalizing prompt repetitions.
   * Throws `RangeError` if `token` is outside `[0, vocabSize)`.
   */
  accept(token: number): void {
    if (!Number.isInteger(token) || token < 0 || token >= this.vocabSize) {
      throw new RangeError(`token ${token} is outside the ${this.vocabSize}-token vocabulary`);
    }
    const history = this.#history;
    if (history === null) return;
    const counts = this.#counts!;
    const window = history.length;
    if (this.#historyLen === window) {
      const evicted = history[this.#historyHead]!;
      const prev = counts.get(evicted)!;
      if (prev <= 1) counts.delete(evicted);
      else counts.set(evicted, prev - 1);
    } else {
      this.#historyLen++;
    }
    history[this.#historyHead] = token;
    this.#historyHead = this.#historyHead + 1 === window ? 0 : this.#historyHead + 1;
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }

  /**
   * Draw the next token id from `logits` (length must equal `vocabSize`).
   * Does not mutate `logits` and does not automatically call {@link accept}.
   * Throws `RangeError` on length mismatch, `NaN` logits, or when every logit
   * is `-Infinity`.
   */
  sample(logits: ArrayLike<number>): number {
    if (logits.length !== this.vocabSize) {
      throw new RangeError(`expected ${this.vocabSize} logits; got ${logits.length}`);
    }
    const o = this.options;
    const scratch = this.#scratch;
    if (logits instanceof Float32Array) {
      scratch.set(logits);
    } else {
      for (let i = 0; i < scratch.length; i++) scratch[i] = logits[i]!;
    }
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
    if (this.#historyLen === 0 || this.#counts === null) return;
    if (o.repeatPenalty === 1 && o.presencePenalty === 0 && o.frequencyPenalty === 0) return;
    for (const [token, n] of this.#counts) {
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
    if (keep === n) {
      if (n <= INDEX_LIMIT && this.#keys === null) this.#keys = new Float64Array(n);
      sortDescending(logits, indices, this.#keys);
    } else {
      // A min-heap of the best `keep` seen so far, rooted at the worst of them.
      let size = 0;
      for (let i = 0; i < n; i++) {
        const vi = logits[i]!;
        if (vi !== vi) throw new RangeError(`logit ${i} is NaN`);
        if (size < keep) {
          let at = size++;
          indices[at] = i;
          while (at > 0) {
            const parent = (at - 1) >> 1;
            const pIdx = indices[parent]!;
            const vp = logits[pIdx]!;
            if (vp > vi || (vp === vi && pIdx < i)) {
              indices[at] = pIdx;
              indices[parent] = i;
              at = parent;
            } else {
              break;
            }
          }
        } else {
          const root = indices[0]!;
          const vr = logits[root]!;
          if (vi > vr || (vi === vr && i < root)) {
            indices[0] = i;
            let at = 0;
            for (;;) {
              const l = (at << 1) + 1;
              if (l >= size) break;
              const r = l + 1;
              let worst = at;
              let worstIdx = indices[at]!;
              let worstVal = logits[worstIdx]!;
              const lIdx = indices[l]!;
              const lVal = logits[lIdx]!;
              if (worstVal > lVal || (worstVal === lVal && worstIdx < lIdx)) {
                worst = l;
                worstIdx = lIdx;
                worstVal = lVal;
              }
              if (r < size) {
                const rIdx = indices[r]!;
                const rVal = logits[rIdx]!;
                if (worstVal > rVal || (worstVal === rVal && worstIdx < rIdx)) {
                  worst = r;
                  worstIdx = rIdx;
                }
              }
              if (worst === at) break;
              const tmp = indices[at]!;
              indices[at] = worstIdx;
              indices[worst] = tmp;
              at = worst;
            }
          }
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
