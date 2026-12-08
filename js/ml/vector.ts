/**
 * fino:ml/vector — an exact nearest-neighbour index over fixed-width vectors,
 * with optional persistence in any `fino:store`.
 *
 * Reach for `VectorIndex` when something needs "the stored items most similar
 * to this vector": semantic caches, agent memory, retrieval over embedded
 * documents, deduplication. Every consumer in Fino that searches embeddings
 * (`fino:ai/cache` semantic lookup, `fino:ai/memory`) uses this one index, so
 * scores mean the same thing everywhere.
 *
 * ## Design
 *
 * The index keeps every vector in memory as a `Float32Array` with its norm
 * precomputed, and answers `search()` with an exact scan: no approximation,
 * no training, deterministic results (ties break by ascending id). That suits
 * the working sets of caches and agent memories — tens of thousands of
 * vectors — without a native dependency. It does not shard, quantize, or
 * build an approximate graph; reach for a dedicated vector database for
 * millions of vectors.
 *
 * Three metrics share one "higher is more similar" `score`:
 *
 * | Metric     | `score`                                   |
 * | ---------- | ----------------------------------------- |
 * | `'cosine'` | cosine similarity in `[-1, 1]`; `0` when either vector is all zeros |
 * | `'dot'`    | the dot product                           |
 * | `'l2'`     | the negated Euclidean distance (`0` is identical) |
 *
 * ## Persistence
 *
 * `VectorIndex.open({ store })` loads every entry from a `fino:store`
 * namespace and writes each `add()`/`remove()` through to it, in call order.
 * Vectors are stored as base64 little-endian float32 bytes, so any provider
 * that stores plain data (memory, SQLite, a remote store) round-trips them
 * exactly. The in-memory view is loaded once: several indexes over one store
 * do not observe each other's later writes, so give each store one writer.
 * An index created with `new VectorIndex()` is memory-only.
 *
 * ## Example
 *
 * ```ts no_run
 * import { VectorIndex } from 'fino:ml/vector';
 * import { sqliteStore } from 'fino:store';
 *
 * const index = await VectorIndex.open<{ title: string }>({
 *   dimensions: 3,
 *   store: sqliteStore({ path: './vectors.db' }),
 * });
 * await index.add('a', [1, 0, 0], { title: 'first' });
 * await index.add('b', [0, 1, 0], { title: 'second' });
 * const [best] = index.search([0.9, 0.1, 0], { limit: 1 });
 * console.log(best.id, best.score, best.metadata.title);
 * ```
 */
import { decodeBase64, encodeBase64 } from 'fino:bytes';
import type { Store } from 'fino:store';
import { SerialExecutor } from 'internal:serial-executor';

/** Similarity metric used to score a stored vector against a query. */
export type VectorMetric = 'cosine' | 'dot' | 'l2';

/** Options for a memory-only `new VectorIndex()`. */
export interface VectorIndexOptions {
  /** Width every vector must have; a positive integer. */
  dimensions: number;
  /** Scoring metric. Default `'cosine'`. */
  metric?: VectorMetric | undefined;
}

/** Options for `VectorIndex.open()`. */
export interface OpenVectorIndexOptions extends VectorIndexOptions {
  /**
   * Store holding the entries, one key per id. Use a dedicated namespace; every
   * key in it is read as an entry.
   */
  store: Store;
}

/** Options for `VectorIndex.search()`. */
export interface VectorSearchOptions<M> {
  /** Maximum matches returned. Default `10`; `0` returns none. */
  limit?: number | undefined;
  /** Drop matches scoring below this value. */
  minScore?: number | undefined;
  /** Keep only entries for which this returns `true`, checked before scoring. */
  filter?: ((id: string, metadata: M) => boolean) | undefined;
}

/** One search hit. */
export interface VectorMatch<M> {
  /** Entry id. */
  id: string;
  /** Similarity under the index metric; higher is more similar. */
  score: number;
  /** Metadata stored with the entry. */
  metadata: M;
}

/** A stored entry as returned by `VectorIndex.get()`. */
export interface VectorEntry<M> {
  /** A copy of the stored vector. */
  vector: Float32Array;
  /** Metadata stored with the entry. */
  metadata: M;
}

interface Slot<M> {
  vector: Float32Array;
  norm: number;
  metadata: M;
}

interface StoredEntry {
  v: string;
  m?: unknown;
}

/**
 * Score `a` against `b` under `metric` — the same score `VectorIndex.search()`
 * reports. Throws `RangeError` when the lengths differ.
 *
 * ```ts no_run
 * import { vectorScore } from 'fino:ml/vector';
 *
 * vectorScore('cosine', [1, 0], [1, 1]); // ≈ 0.7071
 * vectorScore('l2', [0, 0], [3, 4]); // -5
 * ```
 */
export function vectorScore(
  metric: VectorMetric,
  a: ArrayLike<number>,
  b: ArrayLike<number>,
): number {
  if (a.length !== b.length)
    throw new RangeError(`vector lengths differ: ${a.length} and ${b.length}`);
  return score(metric, a, norm(a), b, norm(b));
}

function norm(vector: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < vector.length; i++) sum += vector[i]! * vector[i]!;
  return Math.sqrt(sum);
}

function score(
  metric: VectorMetric,
  a: ArrayLike<number>,
  normA: number,
  b: ArrayLike<number>,
  normB: number,
): number {
  if (metric === 'l2') {
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
      const d = a[i]! - b[i]!;
      sum += d * d;
    }
    return sum === 0 ? 0 : -Math.sqrt(sum);
  }
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  if (metric === 'dot') return dot;
  return normA > 0 && normB > 0 ? dot / (normA * normB) : 0;
}

/**
 * Exact nearest-neighbour index of id → (vector, metadata).
 *
 * `search()` is synchronous and never touches the store; mutations update the
 * in-memory view immediately and resolve once the store write (if any)
 * completes.
 */
export class VectorIndex<M = unknown> {
  #dimensions: number;
  #metric: VectorMetric;
  #slots = new Map<string, Slot<M>>();
  #store: Store | null;
  #writes = new SerialExecutor();

  /**
   * Create a memory-only index. Throws `RangeError` for a non-positive
   * `dimensions` or an unknown `metric`.
   */
  constructor(options: VectorIndexOptions) {
    this.#dimensions = options.dimensions;
    this.#metric = options.metric ?? 'cosine';
    if (!Number.isInteger(this.#dimensions) || this.#dimensions <= 0) {
      throw new RangeError('dimensions must be a positive integer');
    }
    if (this.#metric !== 'cosine' && this.#metric !== 'dot' && this.#metric !== 'l2') {
      throw new RangeError(`unknown vector metric: ${String(this.#metric)}`);
    }
    this.#store = null;
  }

  /**
   * Open an index persisted in `store`, loading every existing entry.
   *
   * Rejects with `RangeError` when a stored vector's width differs from
   * `dimensions`, and with `TypeError` when a stored value is not an entry.
   */
  static async open<M = unknown>(options: OpenVectorIndexOptions): Promise<VectorIndex<M>> {
    const index = new VectorIndex<M>(options);
    for (const { key, value } of await options.store.list<StoredEntry>()) {
      if (!value || typeof value.v !== 'string') {
        throw new TypeError(`store entry ${key} is not a vector index entry`);
      }
      const bytes = decodeBase64(value.v);
      const vector = new Float32Array(bytes.byteLength / 4);
      new Uint8Array(vector.buffer).set(bytes);
      index.#insert(key, vector, value.m as M);
    }
    index.#store = options.store;
    return index;
  }

  /** Vector width. */
  get dimensions(): number {
    return this.#dimensions;
  }

  /** Scoring metric. */
  get metric(): VectorMetric {
    return this.#metric;
  }

  /** Number of stored entries. */
  get size(): number {
    return this.#slots.size;
  }

  /** Whether `id` is stored. */
  has(id: string): boolean {
    return this.#slots.has(id);
  }

  /** Return a copy of `id`'s vector and its metadata, or `null`. */
  get(id: string): VectorEntry<M> | null {
    const slot = this.#slots.get(id);
    return slot ? { vector: slot.vector.slice(), metadata: slot.metadata } : null;
  }

  /** Stored ids in ascending order. */
  ids(): string[] {
    return [...this.#slots.keys()].sort();
  }

  /**
   * Insert or replace `id`. The vector is copied.
   *
   * Throws `RangeError` when its width differs from `dimensions` or it holds a
   * non-finite value, and `TypeError` for an empty id.
   */
  add(id: string, vector: ArrayLike<number>, metadata?: M): Promise<void> {
    if (typeof id !== 'string' || id === '')
      throw new TypeError('vector id must be a non-empty string');
    const copy = Float32Array.from(vector);
    this.#insert(id, copy, metadata as M);
    const store = this.#store;
    if (store === null) return Promise.resolve();
    const entry: StoredEntry = {
      v: encodeBase64(new Uint8Array(copy.buffer, copy.byteOffset, copy.byteLength)),
      ...(metadata !== undefined ? { m: metadata } : {}),
    };
    return this.#writes.run(() => store.set(id, entry));
  }

  /** Remove `id`, resolving to whether it was stored. */
  remove(id: string): Promise<boolean> {
    const existed = this.#slots.delete(id);
    const store = this.#store;
    if (store === null || !existed) return Promise.resolve(existed);
    return this.#writes.run(async () => {
      await store.delete(id);
      return true;
    });
  }

  /** Remove every entry. */
  clear(): Promise<void> {
    const ids = [...this.#slots.keys()];
    this.#slots.clear();
    const store = this.#store;
    if (store === null) return Promise.resolve();
    return this.#writes.run(async () => {
      for (const id of ids) await store.delete(id);
    });
  }

  /**
   * Return the best matches for `query`, highest score first, ties by
   * ascending id. Throws `RangeError` when the query width differs.
   */
  search(query: ArrayLike<number>, options: VectorSearchOptions<M> = {}): VectorMatch<M>[] {
    if (query.length !== this.#dimensions) {
      throw new RangeError(`query has ${query.length} values; index expects ${this.#dimensions}`);
    }
    const limit = options.limit ?? 10;
    if (limit <= 0) return [];
    const queryNorm = norm(query);
    const { filter, minScore } = options;
    const matches: VectorMatch<M>[] = [];
    for (const [id, slot] of this.#slots) {
      if (filter !== undefined && !filter(id, slot.metadata)) continue;
      const value = score(this.#metric, query, queryNorm, slot.vector, slot.norm);
      if (minScore !== undefined && value < minScore) continue;
      matches.push({ id, score: value, metadata: slot.metadata });
    }
    matches.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (matches.length > limit) matches.length = limit;
    return matches;
  }

  #insert(id: string, vector: Float32Array, metadata: M): void {
    if (vector.length !== this.#dimensions) {
      throw new RangeError(
        `vector ${id} has ${vector.length} values; index expects ${this.#dimensions}`,
      );
    }
    for (let i = 0; i < vector.length; i++) {
      if (!Number.isFinite(vector[i]!))
        throw new RangeError(`vector ${id} has a non-finite value at ${i}`);
    }
    this.#slots.set(id, { vector, norm: norm(vector), metadata });
  }
}
