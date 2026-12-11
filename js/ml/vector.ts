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
 * A persisted mutation reaches the in-memory view only after its store write
 * succeeds, so a failed write leaves the index and the store in agreement.
 * Vectors are stored as base64 little-endian float32 bytes, so any provider
 * that stores plain data (memory, SQLite, a remote store) round-trips them
 * exactly. Stored entries that are malformed, the wrong width, or non-finite
 * reject `open()`, or are deleted and reported when `onInvalid` is given
 * (the right choice for caches).
 *
 * The in-memory view is loaded once. Several indexes over one store do not
 * observe each other's later writes, so a store must have a single writer
 * (one index in one process); other readers see new entries only after they
 * re-open. An index created with `new VectorIndex()` is memory-only;
 * `snapshot()` and `VectorIndex.fromSnapshot()` move it through any
 * structured-clone-safe medium as one value.
 *
 * Memory use is about `dimensions × 4` bytes per entry plus its metadata
 * (a 1536-wide embedding is 6 KiB), all resident for the index's lifetime.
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
  /**
   * Called for each stored entry that cannot be loaded. When given, the entry
   * is skipped and deleted from the store instead of rejecting `open()`.
   */
  onInvalid?: ((key: string, error: Error) => void) | undefined;
}

/** A structured-clone-safe copy of an index, from `VectorIndex.snapshot()`. */
export interface VectorIndexSnapshot {
  /** Vector width. */
  dimensions: number;
  /** Scoring metric. */
  metric: VectorMetric;
  /** Entries as id, base64 little-endian float32 vector, and metadata. */
  entries: Array<[id: string, vector: string, metadata?: unknown]>;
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

function encodeVector(vector: Float32Array): string {
  return encodeBase64(new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength));
}

function decodeVector(text: string): Float32Array {
  const bytes = decodeBase64(text);
  if (bytes.byteLength % 4 !== 0) throw new RangeError('vector bytes are not float32 values');
  const vector = new Float32Array(bytes.byteLength / 4);
  new Uint8Array(vector.buffer).set(bytes);
  return vector;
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

function encodeSlice(slab: Float32Array, offset: number, length: number): string {
  const bytes = new Uint8Array(slab.buffer, slab.byteOffset + offset * 4, length * 4);
  return encodeBase64(bytes);
}

function dotUnrolled(
  query: Float64Array,
  slab: Float32Array,
  offset: number,
  dimensions: number,
): number {
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  const limit = dimensions & ~3;
  let i = 0;
  for (; i < limit; i += 4) {
    const p = offset + i;
    s0 += query[i]! * slab[p]!;
    s1 += query[i + 1]! * slab[p + 1]!;
    s2 += query[i + 2]! * slab[p + 2]!;
    s3 += query[i + 3]! * slab[p + 3]!;
  }
  let dot = s0 + s1 + (s2 + s3);
  for (; i < dimensions; i++) dot += query[i]! * slab[offset + i]!;
  return dot;
}

function l2Unrolled(
  query: Float64Array,
  slab: Float32Array,
  offset: number,
  dimensions: number,
): number {
  let s0 = 0;
  let s1 = 0;
  let s2 = 0;
  let s3 = 0;
  const limit = dimensions & ~3;
  let i = 0;
  for (; i < limit; i += 4) {
    const p = offset + i;
    const d0 = query[i]! - slab[p]!;
    const d1 = query[i + 1]! - slab[p + 1]!;
    const d2 = query[i + 2]! - slab[p + 2]!;
    const d3 = query[i + 3]! - slab[p + 3]!;
    s0 += d0 * d0;
    s1 += d1 * d1;
    s2 += d2 * d2;
    s3 += d3 * d3;
  }
  let sum = s0 + s1 + (s2 + s3);
  for (; i < dimensions; i++) {
    const d = query[i]! - slab[offset + i]!;
    sum += d * d;
  }
  return sum === 0 ? 0 : -Math.sqrt(sum);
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
  #slots = new Map<string, number>();
  #ids: (string | undefined)[] = [];
  #metas: (M | undefined)[] = [];
  #norms = new Float64Array(0);
  #slab = new Float32Array(0);
  #normSlab: Float32Array | null = null;
  #capacity = 0;
  #highWater = 0;
  #freeSlots: number[] = [];
  #queryBuf: Float64Array;
  #queryNormBuf: Float64Array | null;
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
    this.#queryBuf = new Float64Array(this.#dimensions);
    this.#queryNormBuf = this.#metric === 'cosine' ? new Float64Array(this.#dimensions) : null;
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
    const { onInvalid, store } = options;
    for (const { key, value } of await store.list<StoredEntry>()) {
      try {
        if (!value || typeof value.v !== 'string') {
          throw new TypeError(`store entry ${key} is not a vector index entry`);
        }
        index.#insert(key, decodeVector(value.v), value.m as M);
      } catch (error) {
        if (!onInvalid) throw error;
        await store.delete(key);
        onInvalid(key, error as Error);
      }
    }
    index.#store = store;
    return index;
  }

  /**
   * Rebuild a memory-only index from `snapshot()` output. Throws like
   * `new VectorIndex()` and `add()` for an invalid snapshot.
   */
  static fromSnapshot<M = unknown>(snapshot: VectorIndexSnapshot): VectorIndex<M> {
    const index = new VectorIndex<M>(snapshot);
    if (!Array.isArray(snapshot.entries)) throw new TypeError('snapshot entries must be an array');
    for (const [id, vector, metadata] of snapshot.entries) {
      index.#insert(id, decodeVector(vector), metadata as M);
    }
    return index;
  }

  /** A structured-clone-safe copy of every entry, for `fromSnapshot()`. */
  snapshot(): VectorIndexSnapshot {
    const d = this.#dimensions;
    const entries: VectorIndexSnapshot['entries'] = [];
    for (const [id, slot] of this.#slots) {
      const metadata = this.#metas[slot];
      const encoded = encodeSlice(this.#slab, slot * d, d);
      entries.push(metadata === undefined ? [id, encoded] : [id, encoded, metadata]);
    }
    return { dimensions: d, metric: this.#metric, entries };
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
    if (slot === undefined) return null;
    const d = this.#dimensions;
    const off = slot * d;
    return { vector: this.#slab.slice(off, off + d), metadata: this.#metas[slot] as M };
  }

  /** Stored ids in ascending order. */
  ids(): string[] {
    return [...this.#slots.keys()].sort();
  }

  /** Every entry's id and metadata, in insertion order, without copying vectors. */
  list(): Array<{ id: string; metadata: M }> {
    const out: Array<{ id: string; metadata: M }> = [];
    for (const [id, slot] of this.#slots) {
      out.push({ id, metadata: this.#metas[slot] as M });
    }
    return out;
  }

  /**
   * Insert or replace `id`. The vector is copied.
   *
   * Rejects with `RangeError` when its width differs from `dimensions` or it
   * holds a non-finite value, and `TypeError` for an empty id. A memory-only
   * index updates immediately; a persisted one updates once the store write
   * succeeds and is unchanged when it fails.
   */
  add(id: string, vector: ArrayLike<number>, metadata?: M): Promise<void> {
    let copied: Float32Array;
    let vectorNorm: number;
    try {
      if (typeof id !== 'string' || id === '') {
        throw new TypeError('vector id must be a non-empty string');
      }
      copied = Float32Array.from(vector);
      vectorNorm = this.#validateVector(id, copied);
    } catch (error) {
      return Promise.reject(error);
    }
    const store = this.#store;
    if (store === null) {
      this.#put(id, copied, vectorNorm, metadata as M);
      return Promise.resolve();
    }
    const entry: StoredEntry = {
      v: encodeVector(copied),
      ...(metadata !== undefined ? { m: metadata } : {}),
    };
    return this.#writes.run(async () => {
      await store.set(id, entry);
      this.#put(id, copied, vectorNorm, metadata as M);
    });
  }

  /**
   * Remove `id`, resolving to whether it was stored. A persisted index keeps
   * the entry when the store delete fails.
   */
  remove(id: string): Promise<boolean> {
    const store = this.#store;
    if (store === null) return Promise.resolve(this.#deleteSlot(id));
    return this.#writes.run(async () => {
      if (!this.#slots.has(id)) return false;
      await store.delete(id);
      return this.#deleteSlot(id);
    });
  }

  /** Remove every entry. */
  clear(): Promise<void> {
    const store = this.#store;
    if (store === null) {
      this.#resetMemory();
      return Promise.resolve();
    }
    return this.#writes.run(async () => {
      for (const id of [...this.#slots.keys()]) {
        await store.delete(id);
        this.#deleteSlot(id);
      }
    });
  }

  /**
   * Return the best matches for `query`, highest score first, ties by
   * ascending id. Throws `RangeError` when the query width differs or it holds
   * a non-finite value. Scores are always finite: an entry whose score
   * overflows is skipped.
   */
  search(query: ArrayLike<number>, options: VectorSearchOptions<M> = {}): VectorMatch<M>[] {
    const d = this.#dimensions;
    if (query.length !== d) {
      throw new RangeError(`query has ${query.length} values; index expects ${d}`);
    }
    const qBuf = this.#queryBuf;
    let qSumSq = 0;
    for (let i = 0; i < d; i++) {
      const v = query[i]!;
      if (!Number.isFinite(v)) throw new RangeError(`query has a non-finite value at ${i}`);
      qBuf[i] = v;
      qSumSq += v * v;
    }
    const limit = options.limit ?? 10;
    const total = this.#slots.size;
    if (limit <= 0 || total === 0) return [];

    const cap = limit < total ? limit : total;
    const { filter, minScore } = options;
    const metric = this.#metric;
    const queryNorm = Math.sqrt(qSumSq);
    const usePreNormalized =
      metric === 'cosine' && queryNorm > 0 && Number.isFinite(queryNorm) && this.#normSlab !== null;
    const qNormBuf = this.#queryNormBuf;
    if (usePreNormalized && qNormBuf !== null) {
      const invNorm = 1 / queryNorm;
      for (let i = 0; i < d; i++) qNormBuf[i] = qBuf[i]! * invNorm;
    }

    // Fixed-size min-heap of the top `cap` matches, rooted at the worst among them.
    // Higher score is better; on equal score, lexicographically smaller id is better.
    const heapScores = new Float64Array(cap);
    const heapSlots = new Int32Array(cap);
    const heapIds = new Array<string>(cap);
    let heapSize = 0;

    const ids = this.#ids;
    const metas = this.#metas;
    const norms = this.#norms;
    const slab = this.#slab;
    const normSlab = this.#normSlab;
    const highWater = this.#highWater;

    for (let slot = 0; slot < highWater; slot++) {
      const id = ids[slot];
      if (id === undefined) continue;
      const meta = metas[slot] as M;
      if (filter !== undefined && !filter(id, meta)) continue;

      const off = slot * d;
      let value: number;
      if (metric === 'cosine') {
        const slotNorm = norms[slot]!;
        if (queryNorm === 0 || slotNorm === 0) {
          value = 0;
        } else if (usePreNormalized) {
          const dot = dotUnrolled(qNormBuf!, normSlab!, off, d);
          value = dot > 1 ? 1 : dot < -1 ? -1 : dot;
        } else {
          value = dotUnrolled(qBuf, slab, off, d) / (queryNorm * slotNorm);
        }
      } else if (metric === 'dot') {
        value = dotUnrolled(qBuf, slab, off, d);
      } else {
        value = l2Unrolled(qBuf, slab, off, d);
      }

      if (!Number.isFinite(value)) continue;
      if (minScore !== undefined && value < minScore) continue;

      if (heapSize < cap) {
        let at = heapSize++;
        while (at > 0) {
          const parent = (at - 1) >> 1;
          const ps = heapScores[parent]!;
          const pid = heapIds[parent]!;
          // Move worse element up toward root: parent is better than candidate.
          if (ps > value || (ps === value && pid < id)) {
            heapScores[at] = ps;
            heapSlots[at] = heapSlots[parent]!;
            heapIds[at] = pid;
            at = parent;
          } else {
            break;
          }
        }
        heapScores[at] = value;
        heapSlots[at] = slot;
        heapIds[at] = id;
      } else {
        const rootScore = heapScores[0]!;
        const rootId = heapIds[0]!;
        if (value > rootScore || (value === rootScore && id < rootId)) {
          let at = 0;
          for (;;) {
            const left = (at << 1) + 1;
            if (left >= heapSize) break;
            const right = left + 1;
            let worst = left;
            let ws = heapScores[left]!;
            let wid = heapIds[left]!;
            if (right < heapSize) {
              const rs = heapScores[right]!;
              const rid = heapIds[right]!;
              if (rs < ws || (rs === ws && rid > wid)) {
                worst = right;
                ws = rs;
                wid = rid;
              }
            }
            // If the candidate is strictly better than the worst child, push the worst child up.
            if (value > ws || (value === ws && id < wid)) {
              heapScores[at] = ws;
              heapSlots[at] = heapSlots[worst]!;
              heapIds[at] = wid;
              at = worst;
            } else {
              break;
            }
          }
          heapScores[at] = value;
          heapSlots[at] = slot;
          heapIds[at] = id;
        }
      }
    }

    const matches = new Array<VectorMatch<M>>(heapSize);
    for (let i = 0; i < heapSize; i++) {
      const slot = heapSlots[i]!;
      matches[i] = {
        id: heapIds[i]!,
        score: heapScores[i]!,
        metadata: metas[slot] as M,
      };
    }
    matches.sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return matches;
  }

  #insert(id: string, vector: Float32Array, metadata: M): void {
    const vectorNorm = this.#validateVector(id, vector);
    this.#put(id, vector, vectorNorm, metadata);
  }

  #validateVector(id: string, vector: Float32Array): number {
    if (vector.length !== this.#dimensions) {
      throw new RangeError(
        `vector ${id} has ${vector.length} values; index expects ${this.#dimensions}`,
      );
    }
    let sumSq = 0;
    for (let i = 0; i < vector.length; i++) {
      const v = vector[i]!;
      if (!Number.isFinite(v)) {
        throw new RangeError(`vector ${id} has a non-finite value at ${i}`);
      }
      sumSq += v * v;
    }
    return Math.sqrt(sumSq);
  }

  #ensureCapacity(needed: number): void {
    if (needed <= this.#capacity) return;
    const nextCap = Math.max(16, this.#capacity * 2, needed);
    const d = this.#dimensions;
    const nextSlab = new Float32Array(nextCap * d);
    nextSlab.set(this.#slab);
    this.#slab = nextSlab;
    const nextNorms = new Float64Array(nextCap);
    nextNorms.set(this.#norms);
    this.#norms = nextNorms;
    if (this.#metric === 'cosine') {
      const nextNormSlab = new Float32Array(nextCap * d);
      if (this.#normSlab !== null) nextNormSlab.set(this.#normSlab);
      this.#normSlab = nextNormSlab;
    }
    this.#capacity = nextCap;
  }

  #put(id: string, vector: Float32Array, vectorNorm: number, metadata: M): void {
    const d = this.#dimensions;
    let slot = this.#slots.get(id);
    if (slot === undefined) {
      slot = this.#freeSlots.length > 0 ? this.#freeSlots.pop()! : this.#highWater++;
      this.#ensureCapacity(this.#highWater);
      this.#slots.set(id, slot);
    }
    this.#ids[slot] = id;
    this.#metas[slot] = metadata;
    this.#norms[slot] = vectorNorm;
    const off = slot * d;
    this.#slab.set(vector, off);
    if (this.#normSlab !== null) {
      if (vectorNorm > 0 && Number.isFinite(vectorNorm)) {
        const inv = 1 / vectorNorm;
        for (let i = 0; i < d; i++) this.#normSlab[off + i] = vector[i]! * inv;
      } else {
        this.#normSlab.fill(0, off, off + d);
      }
    }
  }

  #deleteSlot(id: string): boolean {
    const slot = this.#slots.get(id);
    if (slot === undefined) return false;
    this.#slots.delete(id);
    this.#ids[slot] = undefined;
    this.#metas[slot] = undefined;
    this.#freeSlots.push(slot);
    return true;
  }

  #resetMemory(): void {
    this.#slots.clear();
    this.#ids.length = 0;
    this.#metas.length = 0;
    this.#freeSlots.length = 0;
    this.#highWater = 0;
  }
}
