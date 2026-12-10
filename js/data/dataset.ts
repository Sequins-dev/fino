/**
 * fino:data/dataset - deterministic datasets and pull-driven data loading.
 *
 * `Dataset` owns finite, deterministic random-access values.
 * `IterableDataset` is the single lazy composition path for finite and
 * streaming inputs, and `DataLoader` adds batching plus collation without
 * introducing a second scheduler. Every transform is an `AsyncIterable`, so
 * consumers control demand: the pipeline reads one item only when the next
 * item or batch is requested. Early return and cancellation close upstream
 * iterators.
 *
 * Randomness is explicit. Buffered shuffle derives its stream from `seed`,
 * `epoch`, and `workerId`, which makes repeated evaluation and realm-worker
 * execution reproducible. Loader iterators expose serializable checkpoints,
 * and `DataLoader.restore()` resumes at the next unseen batch by replaying the
 * deterministic source without re-running collators for skipped batches.
 *
 * Built-in adapters cover CSV, JSON Lines, Arrow IPC, Parquet, SQLite, HTTP,
 * and hub-style HTTP repositories. Tabular binary sources yield Arrow
 * `RecordBatch` objects; row sources can use `arrowCollator` at the loader
 * boundary.
 *
 * ```ts no_run
 * import { DataLoader, csvDataset, arrowCollator } from 'fino:data/dataset';
 *
 * const rows = csvDataset('id,text\n1,hello\n2,world\n', {
 *   header: true,
 *   cast: true,
 * });
 * const batches = new DataLoader(rows, {
 *   batchSize: 128,
 *   shuffle: { bufferSize: 2048 },
 *   seed: 7,
 *   collate: arrowCollator,
 * });
 *
 * for await (const batch of batches.forEpoch(0)) {
 *   console.log(batch.numRows);
 * }
 * ```
 */
import { collectBytes } from 'fino:bytes';
import { NdjsonParseError, parseStream as parseNdjsonStream } from 'fino:format/ndjson';
import { parseStream, type CsvParseOptions } from 'fino:format/csv';
import { ArrowFile, RecordBatch, RecordBatchReader, Table } from 'fino:data/arrow';
import { ParquetFile, readParquet } from 'fino:data/parquet';
import { DiskFileSystem } from 'fino:file';
import {
  isRandomAccessSource,
  openFileSource,
  type RandomAccessSource,
} from 'fino:bytes/random-access';
import {
  HUGGING_FACE_ENDPOINT,
  HubClient,
  type HubClientOptions,
  type TransferProgress,
} from 'fino:model/hub';
import type { Database, SqlValue } from 'fino:database/sqlite';
import { Realm, type RealmOptions } from 'fino:realm';

/**
 * Value returned directly or through a promise by transform and collator callbacks.
 */
export type MaybePromise<T> = T | Promise<T>;

/**
 * Synchronous or asynchronous iterable accepted by dataset composition APIs.
 */
export type DatasetSource<T> = Iterable<T> | AsyncIterable<T>;

/**
 * Reproducibility and cancellation inputs for one dataset traversal.
 *
 * `epoch` and `workerId` default to zero. `seed` also defaults to zero unless
 * an operation, such as `shuffle`, supplies its own seed. A canceled signal
 * rejects the next pull and closes the active upstream iterator.
 */
export interface DatasetIterationOptions {
  /** Epoch number mixed into seeded transforms. Defaults to `0`. */
  epoch?: number;
  /** Worker number mixed into seeded transforms. Defaults to `0`. */
  workerId?: number;
  /** Base seed used when a transform does not provide one. Defaults to `0`. */
  seed?: number;
  /** Optional cancellation signal checked before every upstream pull. */
  signal?: AbortSignal;
}

/**
 * Fully normalized context received by dataset factories.
 *
 * Numeric values are always present and validated; only `signal` is optional.
 */
export interface DatasetIterationContext {
  /** Epoch number for this traversal. */
  epoch: number;
  /** Worker number for this traversal. */
  workerId: number;
  /** Base random seed for this traversal. */
  seed: number;
  /** Optional cancellation signal. */
  signal?: AbortSignal;
}

/**
 * Context passed to `map` and `filter` callbacks.
 *
 * `index` is the zero-based position in that traversal, before the current
 * transform removes or changes any item.
 */
export interface DatasetTransformContext extends DatasetIterationContext {
  /** Zero-based source position for the current traversal. */
  index: number;
}

/**
 * Factory used by `IterableDataset`.
 *
 * A factory should create a fresh iterable for each traversal. It receives the
 * normalized epoch, worker, seed, and cancellation context.
 */
export type DatasetFactory<T> = (context: DatasetIterationContext) => DatasetSource<T>;

/**
 * Options for bounded-memory streaming shuffle.
 */
export interface ShuffleOptions {
  /**
   * Maximum number of items retained for random selection.
   *
   * Must be a positive integer. Larger values approach a full random
   * permutation while using proportionally more memory.
   */
  bufferSize: number;
  /** Seed for this shuffle. Defaults to the traversal's seed. */
  seed?: number;
}

/**
 * Options for deterministic dataset partitioning.
 */
export interface SplitOptions {
  /** Seed controlling membership. Defaults to `0`. */
  seed?: number;
}

/**
 * Options for grouping adjacent items.
 */
export interface BatchOptions {
  /** Omit the final group when it contains fewer than `size` items. */
  dropLast?: boolean;
}

function integer(value: number, name: string, minimum = 0): number {
  if (!Number.isSafeInteger(value) || value < minimum)
    throw new RangeError(`${name} must be an integer >= ${minimum}`);
  return value;
}

function normalizeContext(options: DatasetIterationOptions = {}): DatasetIterationContext {
  return {
    epoch: integer(options.epoch ?? 0, 'epoch'),
    workerId: integer(options.workerId ?? 0, 'workerId'),
    seed: integer(options.seed ?? 0, 'seed'),
    ...(options.signal ? { signal: options.signal } : {}),
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new Error('dataset iteration aborted');
}

function asyncIterator<T>(source: DatasetSource<T>): AsyncIterator<T> {
  if (Symbol.asyncIterator in source) return (source as AsyncIterable<T>)[Symbol.asyncIterator]();
  const iterator = (source as Iterable<T>)[Symbol.iterator]();
  const result: AsyncIterator<T> = {
    next: async () => iterator.next(),
  };
  if (iterator.return) result.return = async () => iterator.return!();
  if (iterator.throw) result.throw = async (error?: unknown) => iterator.throw!(error);
  return result;
}

async function* guard<T>(
  source: DatasetSource<T>,
  signal: AbortSignal | undefined,
): AsyncIterableIterator<T> {
  const iterator = asyncIterator(source);
  let completed = false;
  try {
    while (true) {
      throwIfAborted(signal);
      const next = await iterator.next();
      if (next.done) {
        completed = true;
        return;
      }
      yield next.value;
    }
  } finally {
    if (!completed) await iterator.return?.();
  }
}

function mixSeed(seed: number, epoch: number, workerId: number): number {
  let value = (seed ^ 0x9e3779b9) >>> 0;
  value = Math.imul(value ^ epoch, 0x85ebca6b) >>> 0;
  value = Math.imul(value ^ workerId, 0xc2b2ae35) >>> 0;
  value ^= value >>> 16;
  return value >>> 0;
}

function random(seed: number): () => number {
  let state = seed || 0x6d2b79f5;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

function hashIndex(index: number, seed: number): number {
  let value = (index ^ seed) >>> 0;
  value = Math.imul(value ^ (value >>> 16), 0x7feb352d);
  value = Math.imul(value ^ (value >>> 15), 0x846ca68b);
  return (value ^ (value >>> 16)) >>> 0;
}

/**
 * Lazy, repeatable dataset backed by a synchronous or asynchronous factory.
 *
 * Transform methods return another `IterableDataset` and do no work until it
 * is iterated. Use `iterate(options)` when an epoch, worker id, seed, or
 * cancellation signal matters; ordinary `for await` uses all-zero defaults.
 *
 * ```ts no_run
 * import { IterableDataset } from 'fino:data/dataset';
 *
 * const values = IterableDataset.from([1, 2, 3, 4])
 *   .filter((value) => value % 2 === 0)
 *   .map((value) => value * 10);
 * console.log(await Array.fromAsync(values)); // [20, 40]
 * ```
 */
export class IterableDataset<T> implements AsyncIterable<T> {
  readonly #factory: DatasetFactory<T>;

  /**
   * Create a lazy dataset from a factory.
   *
   * The factory runs once for each traversal and should return a fresh
   * iterable when repeatability is required.
   */
  constructor(factory: DatasetFactory<T>) {
    if (typeof factory !== 'function')
      throw new TypeError('IterableDataset requires a factory function');
    this.#factory = factory;
  }

  /**
   * Wrap an existing iterable.
   *
   * Arrays, sets, and normal iterable containers can be traversed repeatedly.
   * A self-returning one-shot iterator remains one-shot; use the constructor
   * with a factory when the source must be reopened.
   */
  static from<T>(source: DatasetSource<T>): IterableDataset<T> {
    return new IterableDataset(() => source);
  }

  /**
   * Start a traversal with explicit reproducibility and cancellation inputs.
   */
  iterate(options: DatasetIterationOptions = {}): AsyncIterableIterator<T> {
    const context = normalizeContext(options);
    return guard(this.#factory(context), context.signal);
  }

  /** Iterate with epoch, worker, and seed all set to zero. */
  [Symbol.asyncIterator](): AsyncIterableIterator<T> {
    return this.iterate();
  }

  /**
   * Lazily transform every item.
   *
   * The mapper may be synchronous or asynchronous. Results preserve source
   * order.
   */
  map<U>(
    mapper: (value: T, context: DatasetTransformContext) => MaybePromise<U>,
  ): IterableDataset<U> {
    const source = this;
    return new IterableDataset<U>(async function* (context) {
      let index = 0;
      for await (const value of source.iterate(context)) {
        throwIfAborted(context.signal);
        yield await mapper(value, { ...context, index: index++ });
      }
    });
  }

  /**
   * Lazily retain items accepted by `predicate`.
   *
   * The predicate may be synchronous or asynchronous. Its index refers to the
   * input position, not the number of accepted rows.
   */
  filter(
    predicate: (value: T, context: DatasetTransformContext) => MaybePromise<boolean>,
  ): IterableDataset<T> {
    const source = this;
    return new IterableDataset<T>(async function* (context) {
      let index = 0;
      for await (const value of source.iterate(context)) {
        throwIfAborted(context.signal);
        if (await predicate(value, { ...context, index })) yield value;
        index++;
      }
    });
  }

  /**
   * Shuffle with bounded memory.
   *
   * The first `bufferSize` items fill a reservoir. Each later item replaces a
   * randomly selected slot whose previous value is emitted; the remaining
   * slots are drained randomly at the end. The same seed, epoch, worker id,
   * and input yield the same order.
   */
  shuffle(options: ShuffleOptions): IterableDataset<T> {
    const bufferSize = integer(options.bufferSize, 'bufferSize', 1);
    const source = this;
    return new IterableDataset<T>(async function* (context) {
      const rng = random(mixSeed(options.seed ?? context.seed, context.epoch, context.workerId));
      const buffer: T[] = [];
      for await (const value of source.iterate(context)) {
        if (buffer.length < bufferSize) {
          buffer.push(value);
          continue;
        }
        const index = Math.floor(rng() * buffer.length);
        const selected = buffer[index]!;
        buffer[index] = value;
        yield selected;
      }
      while (buffer.length > 0) {
        const index = Math.floor(rng() * buffer.length);
        yield buffer[index]!;
        buffer[index] = buffer[buffer.length - 1]!;
        buffer.pop();
      }
    });
  }

  /**
   * Group adjacent items.
   *
   * At most `size` source values are retained. The final partial batch is
   * emitted unless `dropLast` is true.
   */
  batch(size: number, options: BatchOptions = {}): IterableDataset<T[]> {
    integer(size, 'size', 1);
    const source = this;
    return new IterableDataset<T[]>(async function* (context) {
      let values: T[] = [];
      for await (const value of source.iterate(context)) {
        values.push(value);
        if (values.length === size) {
          yield values;
          values = [];
        }
      }
      if (values.length > 0 && !options.dropLast) yield values;
    });
  }

  /**
   * Yield at most `count` items and then close the source iterator.
   */
  take(count: number): IterableDataset<T> {
    integer(count, 'count');
    const source = this;
    return new IterableDataset<T>(async function* (context) {
      if (count === 0) return;
      let emitted = 0;
      for await (const value of source.iterate(context)) {
        yield value;
        emitted++;
        if (emitted === count) return;
      }
    });
  }

  /**
   * Partition a stream deterministically according to positive weights.
   *
   * Membership is a stable hash of source position and `seed`; it does not
   * change with epoch or worker id. Each returned dataset traverses the source
   * independently, so use a replayable source when consuming several splits.
   */
  split(weights: readonly number[], options: SplitOptions = {}): IterableDataset<T>[] {
    if (weights.length === 0) throw new RangeError('split requires at least one weight');
    let total = 0;
    const boundaries = weights.map((weight) => {
      if (!Number.isFinite(weight) || weight <= 0)
        throw new RangeError('split weights must be finite and positive');
      total += weight;
      return total;
    });
    const seed = integer(options.seed ?? 0, 'seed');
    return weights.map((_, partition) =>
      this.filter((__, context) => {
        const point = (hashIndex(context.index, seed) / 0x1_0000_0000) * total;
        const selected = boundaries.findIndex((boundary) => point < boundary);
        return selected === partition;
      }),
    );
  }

  /**
   * Round-robin this dataset with another source.
   *
   * When one source finishes, the remaining source continues alone. Both
   * iterators are closed if the consumer stops early.
   */
  interleave<U>(other: DatasetSource<U>): IterableDataset<T | U> {
    const source = this;
    return new IterableDataset<T | U>(async function* (context) {
      const iterators: AsyncIterator<T | U>[] = [
        source.iterate(context),
        other instanceof IterableDataset ? other.iterate(context) : asyncIterator(other),
      ];
      const active = [true, true];
      try {
        while (active[0] || active[1]) {
          for (let index = 0; index < iterators.length; index++) {
            if (!active[index]) continue;
            throwIfAborted(context.signal);
            const next = await iterators[index]!.next();
            if (next.done) active[index] = false;
            else yield next.value;
          }
        }
      } finally {
        await Promise.all(
          iterators.map(async (iterator, index) => {
            if (active[index]) await iterator.return?.();
          }),
        );
      }
    });
  }
}

/**
 * Finite dataset with deterministic asynchronous random access.
 *
 * `Dataset.from` snapshots its input array, so later mutations of the caller's
 * array cannot change indexing or iteration. `get` is always asynchronous to
 * keep consumer code compatible with future random-access storage sources.
 *
 * ```ts no_run
 * import { Dataset } from 'fino:data/dataset';
 *
 * const rows = Dataset.from([{ id: 1 }, { id: 2 }]);
 * console.log(await rows.get(1)); // { id: 2 }
 * ```
 */
export class Dataset<T> extends IterableDataset<T> {
  readonly #values: readonly T[];

  /** Number of indexed values. */
  readonly length: number;

  private constructor(values: readonly T[]) {
    const snapshot = [...values];
    super(() => snapshot);
    this.#values = snapshot;
    this.length = snapshot.length;
  }

  /** Snapshot an array-like sequence as a deterministic indexed dataset. */
  static from<T>(values: readonly T[]): Dataset<T> {
    return new Dataset(values);
  }

  /**
   * Read one position.
   *
   * Throws `RangeError` for indices outside `[0, length)`.
   */
  async get(index: number): Promise<T> {
    integer(index, 'index');
    if (index >= this.length) throw new RangeError('dataset index is out of range');
    return this.#values[index]!;
  }

  /** Copy all indexed values into a plain array. */
  toArray(): T[] {
    return [...this.#values];
  }
}

/**
 * Context passed to a DataLoader collator.
 */
export interface CollateContext {
  /** Zero-based batch position within this loader traversal. */
  batchIndex: number;
  /** Epoch selected for this traversal. */
  epoch: number;
  /** Worker id selected for this traversal. */
  workerId: number;
  /** Cancellation signal, when supplied. */
  signal?: AbortSignal;
}

/**
 * Convert one item group into the value yielded by `DataLoader`.
 */
export type CollateFunction<T, B> = (
  values: readonly T[],
  context: CollateContext,
) => MaybePromise<B>;

/**
 * Serializable position for a deterministic `DataLoader` traversal.
 *
 * The checkpoint records the next batch to yield, not prefetched work. Restore
 * replays and skips source batches, so the source and transforms must be
 * replayable and deterministic for the recorded seed context.
 */
export interface DataLoaderState {
  /** Checkpoint format version. */
  version: 1;
  /** Epoch used by the traversal. */
  epoch: number;
  /** Dataset worker partition used by the traversal. */
  workerId: number;
  /** Seed used by the traversal. */
  seed: number;
  /** Number of batches already yielded to the consumer. */
  batchesYielded: number;
  /** Configuration that affects deterministic source grouping and order. */
  loader: {
    batchSize: number;
    dropLast: boolean;
    shuffle: {
      bufferSize: number;
      seed: number;
    } | null;
  };
}

/**
 * DataLoader iterator with a durable checkpoint for its next unseen batch.
 */
export interface DataLoaderIterator<B> extends AsyncIterableIterator<B> {
  /** Snapshot the committed traversal position as plain JSON-compatible data. */
  state(): DataLoaderState;
}

/**
 * Shared slab offered to a realm worker for direct batch writes.
 */
export interface SharedBatchWriter {
  /** Shared backing store retained by the loader's slab ring. */
  buffer: SharedArrayBuffer;
  /** Start of this slot in `buffer`. */
  byteOffset: number;
  /** Writable capacity of this slot. */
  byteCapacity: number;
  /** Slot number within the ring. */
  slot: number;
  /** Source batch number for this write. */
  sequence: number;
}

/**
 * Optional item boundary inside a shared batch.
 */
export interface SharedBatchItem {
  /** Offset relative to the batch descriptor's `byteOffset`. */
  byteOffset: number;
  /** Item length in bytes. */
  byteLength: number;
}

/**
 * Metadata returned by a realm worker after writing a shared slab.
 */
export interface SharedBatchWrite {
  /** Number of initialized bytes, no greater than the offered capacity. */
  byteLength: number;
  /** Optional zero-copy item boundaries within the initialized region. */
  items?: readonly SharedBatchItem[];
}

/**
 * Metadata passed to a realm-worker collator.
 *
 * Realm workers do not receive an `AbortSignal` because cancellation
 * terminates the active Realm. When shared-memory collation is enabled,
 * `shared` identifies the writable slab for this source batch.
 */
export interface DataLoaderWorkerContext extends Omit<CollateContext, 'signal'> {
  /** Writable shared slab offered for this batch, when configured. */
  shared?: SharedBatchWriter;
}

/**
 * Default export shape for a `DataLoader` realm-worker module.
 */
export type DataLoaderWorkerFunction<T, B> = (
  values: readonly T[],
  context: DataLoaderWorkerContext,
) => MaybePromise<B | SharedBatchWrite>;

/**
 * Consumer-facing view of one collated shared-memory batch.
 *
 * The ring retains the `SharedArrayBuffer` until the traversal and outstanding
 * descriptors are released. Device integrations can enqueue an H2D transfer
 * directly from this region, then call `release()` when the transfer no longer
 * reads host memory.
 */
export interface SharedBatchDescriptor extends SharedBatchWriter {
  /** Number of initialized bytes in this slot. */
  byteLength: number;
  /** Optional item boundaries returned by the worker. */
  items: readonly SharedBatchItem[];
  /** Return this slot to the bounded ring. Idempotent. */
  release(): void;
}

/**
 * Reactor-pooled collator module used by `DataLoader`.
 *
 * Each submitted batch gets a fresh movable Realm isolate scheduled by Fino's
 * existing reactor pool. `size` bounds concurrent calls; it does not create a
 * second thread scheduler.
 */
export interface DataLoaderWorkerOptions {
  /** Module whose default export implements `DataLoaderWorkerFunction`. */
  entry: string;
  /** Maximum concurrent realm calls. Defaults to `1`. */
  size?: number;
  /** Realm loader/import configuration applied to every worker call. */
  realm?: Omit<
    RealmOptions,
    'entry' | 'process' | 'remote' | 'watch' | 'repl' | 'input' | 'output'
  >;
}

/**
 * Shared host-memory ring used for direct realm-worker collation.
 */
export interface DataLoaderSharedMemoryOptions {
  /** Number of reusable slots. Defaults to the effective prefetch capacity. */
  slots?: number;
  /** Writable bytes in each slot. */
  slotBytes: number;
}

/**
 * DataLoader construction options.
 */
export interface DataLoaderOptions<T, B = T[]> {
  /** Number of source items per yielded value. Defaults to `1`. */
  batchSize?: number;
  /** Omit the final incomplete group. Defaults to `false`. */
  dropLast?: boolean;
  /**
   * Enable deterministic buffered shuffle.
   *
   * The buffer bound is explicit so memory use cannot grow to the full source
   * by accident.
   */
  shuffle?: ShuffleOptions;
  /** Loader seed mixed with traversal epoch and worker id. Defaults to `0`. */
  seed?: number;
  /** Convert an item group into the yielded batch value. Defaults to a new array. */
  collate?: CollateFunction<T, B>;
  /**
   * Maximum number of batches processed ahead of the consumer.
   *
   * Defaults to the realm worker size when `worker` is present and `1`
   * otherwise. Results still yield in source order.
   */
  prefetch?: number;
  /**
   * Run collation in fresh movable Realm isolates on the existing reactor pool.
   *
   * The worker module replaces `collate`; specifying both is an error.
   */
  worker?: DataLoaderWorkerOptions;
  /**
   * Offer SharedArrayBuffer slots to realm workers for direct writes.
   *
   * Requires `worker`. The worker returns `SharedBatchWrite`; the loader yields
   * `SharedBatchDescriptor` values whose slots must be released by consumers.
   */
  sharedMemory?: DataLoaderSharedMemoryOptions;
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('data loader traversal aborted');
}

function sameStateConfiguration(
  state: DataLoaderState,
  batchSize: number,
  dropLast: boolean,
  shuffle: ShuffleOptions | undefined,
): boolean {
  if (
    typeof state.loader !== 'object' ||
    state.loader === null ||
    !Number.isSafeInteger(state.loader.batchSize) ||
    typeof state.loader.dropLast !== 'boolean' ||
    (state.loader.shuffle !== null &&
      (typeof state.loader.shuffle !== 'object' ||
        !Number.isSafeInteger(state.loader.shuffle.bufferSize) ||
        !Number.isSafeInteger(state.loader.shuffle.seed)))
  ) {
    return false;
  }
  const expectedShuffle = shuffle
    ? {
        bufferSize: shuffle.bufferSize,
        seed: shuffle.seed ?? state.seed,
      }
    : null;
  const actualShuffle = state.loader.shuffle;
  return (
    state.loader.batchSize === batchSize &&
    state.loader.dropLast === dropLast &&
    (expectedShuffle === null
      ? actualShuffle === null
      : actualShuffle !== null &&
        actualShuffle.bufferSize === expectedShuffle.bufferSize &&
        actualShuffle.seed === expectedShuffle.seed)
  );
}

class SharedSlabRing {
  readonly #buffer: SharedArrayBuffer;
  readonly #slotBytes: number;
  readonly #free: number[];
  readonly #waiters: Array<{
    resolve: (slot: number) => void;
    reject: (error: Error) => void;
    signal?: AbortSignal;
    onAbort?: () => void;
  }> = [];

  constructor(slots: number, slotBytes: number) {
    this.#slotBytes = integer(slotBytes, 'sharedMemory.slotBytes', 1);
    const count = integer(slots, 'sharedMemory.slots', 1);
    this.#buffer = new SharedArrayBuffer(count * this.#slotBytes);
    this.#free = Array.from({ length: count }, (_, index) => index);
  }

  async acquire(sequence: number, signal?: AbortSignal): Promise<SharedBatchWriter> {
    if (signal?.aborted) throw abortError(signal);
    const immediate = this.#free.shift();
    const slot =
      immediate ??
      (await new Promise<number>((resolve, reject) => {
        const waiter: {
          resolve: (slot: number) => void;
          reject: (error: Error) => void;
          signal?: AbortSignal;
          onAbort?: () => void;
        } = { resolve, reject, ...(signal ? { signal } : {}) };
        if (signal) {
          waiter.onAbort = () => {
            const index = this.#waiters.indexOf(waiter);
            if (index >= 0) this.#waiters.splice(index, 1);
            reject(abortError(signal));
          };
          signal.addEventListener('abort', waiter.onAbort, { once: true });
        }
        this.#waiters.push(waiter);
      }));
    return {
      buffer: this.#buffer,
      byteOffset: slot * this.#slotBytes,
      byteCapacity: this.#slotBytes,
      slot,
      sequence,
    };
  }

  release(slot: number): void {
    const waiter = this.#waiters.shift();
    if (!waiter) {
      this.#free.push(slot);
      return;
    }
    if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener('abort', waiter.onAbort);
    waiter.resolve(slot);
  }

  descriptor(writer: SharedBatchWriter, write: SharedBatchWrite): SharedBatchDescriptor {
    const byteLength = integer(write.byteLength, 'worker byteLength');
    if (byteLength > writer.byteCapacity)
      throw new RangeError('worker byteLength exceeds the shared slab capacity');
    const items = [...(write.items ?? [])];
    for (const item of items) {
      integer(item.byteOffset, 'shared batch item byteOffset');
      integer(item.byteLength, 'shared batch item byteLength');
      if (item.byteOffset + item.byteLength > byteLength)
        throw new RangeError('shared batch item exceeds the initialized batch region');
    }
    let released = false;
    return {
      ...writer,
      byteLength,
      items,
      release: () => {
        if (released) return;
        released = true;
        this.release(writer.slot);
      },
    };
  }
}

/**
 * Pull-driven batching and collation over an `IterableDataset`.
 *
 * Local collation remains one-batch-at-a-time by default. `prefetch` opts into
 * a bounded ordered window, and `worker` runs those calls in movable Realm
 * isolates owned by the runtime's reactor scheduler. A shared-memory ring can
 * provide strongly retained shared host slabs for zero-copy descriptors and
 * explicit H2D handoff backpressure.
 *
 * ```ts no_run
 * import { DataLoader, Dataset } from 'fino:data/dataset';
 *
 * const loader = new DataLoader(Dataset.from([1, 2, 3]), {
 *   batchSize: 2,
 *   collate: (values) => new Uint32Array(values),
 * });
 * for await (const values of loader) console.log(values);
 * ```
 */
export class DataLoader<T, B = T[]> implements AsyncIterable<B> {
  readonly #source: IterableDataset<T>;
  readonly #batchSize: number;
  readonly #dropLast: boolean;
  readonly #shuffle: ShuffleOptions | undefined;
  readonly #seed: number;
  readonly #collate: CollateFunction<T, B>;
  readonly #prefetch: number;
  readonly #worker: DataLoaderWorkerOptions | undefined;
  readonly #sharedMemory: DataLoaderSharedMemoryOptions | undefined;

  /** Create a reusable loader over a dataset or arbitrary iterable. */
  constructor(
    source: IterableDataset<T> | DatasetSource<T>,
    options: DataLoaderOptions<T, B> = {},
  ) {
    this.#source = source instanceof IterableDataset ? source : IterableDataset.from(source);
    this.#batchSize = integer(options.batchSize ?? 1, 'batchSize', 1);
    this.#dropLast = options.dropLast ?? false;
    this.#shuffle = options.shuffle;
    this.#seed = integer(options.seed ?? 0, 'seed');
    if (options.worker && options.collate)
      throw new TypeError('DataLoader worker and collate options are mutually exclusive');
    if (options.sharedMemory && !options.worker)
      throw new TypeError('DataLoader sharedMemory requires a realm worker');
    const workerSize = integer(options.worker?.size ?? 1, 'worker.size', 1);
    this.#prefetch = integer(options.prefetch ?? workerSize, 'prefetch', 1);
    this.#worker = options.worker
      ? {
          ...options.worker,
          size: workerSize,
        }
      : undefined;
    this.#sharedMemory = options.sharedMemory;
    if (this.#sharedMemory) {
      integer(this.#sharedMemory.slotBytes, 'sharedMemory.slotBytes', 1);
      integer(this.#sharedMemory.slots ?? this.#prefetch, 'sharedMemory.slots', 1);
    }
    this.#collate = options.collate ?? ((values) => [...values] as B);
  }

  /**
   * Traverse and collate with explicit epoch, worker, and cancellation inputs.
   */
  iterate(options: DatasetIterationOptions = {}): DataLoaderIterator<B> {
    const context = normalizeContext({
      ...options,
      seed: options.seed ?? this.#seed,
    });
    return this.#iterate(context, 0);
  }

  /**
   * Resume a serialized traversal checkpoint.
   *
   * Restore rejects checkpoints from incompatible batching/shuffle
   * configuration. It replays the source to the saved batch boundary without
   * invoking local or realm collators for skipped batches.
   */
  restore(
    state: DataLoaderState,
    options: Pick<DatasetIterationOptions, 'signal'> = {},
  ): DataLoaderIterator<B> {
    if (
      typeof state !== 'object' ||
      state === null ||
      state.version !== 1 ||
      !Number.isSafeInteger(state.epoch) ||
      !Number.isSafeInteger(state.workerId) ||
      !Number.isSafeInteger(state.seed) ||
      !Number.isSafeInteger(state.batchesYielded) ||
      state.batchesYielded < 0
    ) {
      throw new TypeError('invalid DataLoader checkpoint');
    }
    if (!sameStateConfiguration(state, this.#batchSize, this.#dropLast, this.#shuffle))
      throw new Error('DataLoader checkpoint does not match this loader configuration');
    return this.#iterate(
      normalizeContext({
        epoch: state.epoch,
        workerId: state.workerId,
        seed: state.seed,
        ...(options.signal ? { signal: options.signal } : {}),
      }),
      state.batchesYielded,
    );
  }

  /** @internal */
  #iterate(context: DatasetIterationContext, resumeBatches: number): DataLoaderIterator<B> {
    let source = this.#source;
    if (this.#shuffle)
      source = source.shuffle({
        ...this.#shuffle,
        seed: this.#shuffle.seed ?? context.seed,
      });
    const groups = source.batch(this.#batchSize, { dropLast: this.#dropLast });
    const collate = this.#collate;
    const worker = this.#worker;
    const capacity = worker ? Math.min(this.#prefetch, worker.size!) : this.#prefetch;
    const sharedRing = this.#sharedMemory
      ? new SharedSlabRing(this.#sharedMemory.slots ?? capacity, this.#sharedMemory.slotBytes)
      : null;
    const workController = new AbortController();
    const forwardAbort = () =>
      workController.abort(
        context.signal?.reason instanceof Error
          ? context.signal.reason
          : new Error('data loader traversal aborted'),
      );
    if (context.signal) {
      if (context.signal.aborted) forwardAbort();
      else context.signal.addEventListener('abort', forwardAbort, { once: true });
    }
    const activeRealms = new Set<Realm>();
    let committedBatches = resumeBatches;
    const makeState = (): DataLoaderState => ({
      version: 1,
      epoch: context.epoch,
      workerId: context.workerId,
      seed: context.seed,
      batchesYielded: committedBatches,
      loader: {
        batchSize: this.#batchSize,
        dropLast: this.#dropLast,
        shuffle: this.#shuffle
          ? {
              bufferSize: this.#shuffle.bufferSize,
              seed: this.#shuffle.seed ?? context.seed,
            }
          : null,
      },
    });
    const processBatch = async (values: T[], batchIndex: number): Promise<B> => {
      throwIfAborted(workController.signal);
      if (!worker) {
        return await collate(values, {
          batchIndex,
          epoch: context.epoch,
          workerId: context.workerId,
          ...(context.signal ? { signal: context.signal } : {}),
        });
      }
      let writer: SharedBatchWriter | undefined;
      let descriptorCommitted = false;
      if (sharedRing) writer = await sharedRing.acquire(batchIndex, workController.signal);
      const realm = new Realm<DataLoaderWorkerFunction<T, B>>({
        ...(worker.realm ?? {}),
        entry: worker.entry,
      });
      activeRealms.add(realm);
      const workerContext = {
        batchIndex,
        epoch: context.epoch,
        workerId: context.workerId,
        ...(writer ? { shared: writer } : {}),
      };
      let onAbort: (() => void) | undefined;
      try {
        const call = realm.call(values, workerContext);
        const result = await Promise.race([
          call,
          new Promise<never>((_, reject) => {
            onAbort = () => {
              realm.terminate();
              reject(abortError(workController.signal));
            };
            workController.signal.addEventListener('abort', onAbort, { once: true });
          }),
        ]);
        if (!sharedRing || !writer) return result as B;
        if (
          typeof result !== 'object' ||
          result === null ||
          !('byteLength' in result) ||
          typeof result.byteLength !== 'number'
        ) {
          throw new TypeError('shared-memory realm worker must return SharedBatchWrite metadata');
        }
        const descriptor = sharedRing.descriptor(writer, result as SharedBatchWrite);
        descriptorCommitted = true;
        return descriptor as B;
      } finally {
        if (onAbort) workController.signal.removeEventListener('abort', onAbort);
        realm.terminate();
        activeRealms.delete(realm);
        if (writer && !descriptorCommitted) sharedRing!.release(writer.slot);
      }
    };
    const run = async function* (): AsyncIterableIterator<B> {
      const iterator = groups.iterate(context);
      const pending: Array<Promise<{ ok: true; value: B } | { ok: false; error: unknown }>> = [];
      let sourceBatchIndex = 0;
      let sourceDone = false;
      const fill = async () => {
        while (!sourceDone && pending.length < capacity) {
          throwIfAborted(workController.signal);
          const next = await iterator.next();
          if (next.done) {
            if (sourceBatchIndex < resumeBatches)
              throw new Error('DataLoader checkpoint is past the end of this source');
            sourceDone = true;
            return;
          }
          const batchIndex = sourceBatchIndex++;
          if (batchIndex < resumeBatches) continue;
          pending.push(
            processBatch(next.value, batchIndex).then(
              (value) => ({ ok: true, value }),
              (error: unknown) => ({ ok: false, error }),
            ),
          );
        }
      };
      try {
        await fill();
        while (pending.length > 0) {
          const result = await pending.shift()!;
          if (!result.ok) throw result.error;
          committedBatches++;
          yield result.value;
          await fill();
        }
      } finally {
        workController.abort(new Error('data loader traversal closed'));
        for (const realm of activeRealms) realm.terminate();
        await iterator.return?.();
        await Promise.allSettled(pending);
        if (context.signal) context.signal.removeEventListener('abort', forwardAbort);
      }
    };
    const iterator = run() as DataLoaderIterator<B>;
    Object.defineProperty(iterator, 'state', {
      value: makeState,
      enumerable: false,
    });
    return iterator;
  }

  /** Traverse epoch zero with the loader's configured seed. */
  [Symbol.asyncIterator](): DataLoaderIterator<B> {
    return this.iterate();
  }

  /**
   * Return an iterable view for one epoch.
   *
   * Calling this repeatedly with the same epoch reproduces the same shuffle
   * and batch order.
   */
  forEpoch(
    epoch: number,
    options: Omit<DatasetIterationOptions, 'epoch'> = {},
  ): IterableDataset<B> {
    integer(epoch, 'epoch');
    const loader = this;
    return new IterableDataset(() => loader.iterate({ ...options, epoch }));
  }
}

/**
 * Collate plain object rows into one Arrow `RecordBatch`.
 *
 * Column order follows first appearance across the rows; missing values become
 * null. Type inference uses `RecordBatch.from`, so provide a custom collator
 * when an explicit schema is required or a column contains only nulls.
 */
export function arrowCollator(rows: readonly Record<string, unknown>[]): RecordBatch {
  if (rows.length === 0) throw new RangeError('arrowCollator requires at least one row');
  const names: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    for (const name of Object.keys(row)) {
      if (seen.has(name)) continue;
      seen.add(name);
      names.push(name);
    }
  }
  const columns: Record<string, unknown[]> = {};
  for (const name of names) columns[name] = rows.map((row) => row[name] ?? null);
  return RecordBatch.from(columns);
}

/**
 * Text, bytes, or chunked bytes accepted by row-oriented source adapters.
 *
 * Strings are interpreted as content, not filesystem paths. Use a
 * `DiskFileSystem` reader as the async iterable for bounded file input.
 */
export type ByteSource =
  | string
  | Uint8Array
  | ArrayBuffer
  | Iterable<Uint8Array>
  | AsyncIterable<Uint8Array>;

async function* bytes(
  source: ByteSource,
  context?: DatasetIterationContext,
): AsyncIterableIterator<Uint8Array> {
  if (typeof source === 'string') {
    yield new TextEncoder().encode(source);
    return;
  }
  if (source instanceof Uint8Array) {
    yield source;
    return;
  }
  if (source instanceof ArrayBuffer) {
    yield new Uint8Array(source);
    return;
  }
  const chunks = context && source instanceof IterableDataset ? source.iterate(context) : source;
  for await (const chunk of chunks) yield chunk;
}

/**
 * Stream CSV content as positional arrays or header-keyed records.
 *
 * Parsing delegates to `fino:format/csv`, including dialect, header, casting,
 * and column-count behavior. Chunked sources retain only the current logical
 * row.
 */
export function csvDataset(
  source: ByteSource,
  options?: CsvParseOptions & {
    header?: false;
    columns?: undefined;
  },
): IterableDataset<string[]>;
export function csvDataset(
  source: ByteSource,
  options: CsvParseOptions & {
    header: true;
  },
): IterableDataset<Record<string, unknown>>;
export function csvDataset(
  source: ByteSource,
  options: CsvParseOptions & {
    columns: string[];
  },
): IterableDataset<Record<string, unknown>>;
export function csvDataset(
  source: ByteSource,
  options?: CsvParseOptions,
): IterableDataset<Record<string, unknown> | string[]>;
export function csvDataset(
  source: ByteSource,
  options: CsvParseOptions = {},
): IterableDataset<Record<string, unknown> | string[]> {
  return new IterableDataset(
    (context) =>
      parseStream(bytes(source, context), options) as AsyncIterable<
        Record<string, unknown> | string[]
      >,
  );
}

/** Default `maxLineLength` for `jsonlDataset`: 64 Mi UTF-16 code units. */
const DEFAULT_JSONL_MAX_LINE_LENGTH = 64 * 1024 * 1024;

/**
 * JSON Lines parsing options.
 */
export interface JsonlDatasetOptions {
  /** Optional `JSON.parse` reviver. */
  reviver?: (this: unknown, key: string, value: unknown) => unknown;
  /** Ignore blank or whitespace-only lines. Defaults to `true`. */
  skipEmptyLines?: boolean;
  /**
   * Maximum length of one line in UTF-16 code units, excluding its terminator.
   *
   * Defaults to 64 Mi. A longer line (including a source that never emits a
   * newline) fails the traversal with `RangeError` instead of buffering
   * without bound. Pass `Infinity` to disable the limit for trusted input.
   */
  maxLineLength?: number;
}

/**
 * Stream newline-delimited JSON values across arbitrary UTF-8 chunk boundaries.
 *
 * Lines are framed by the shared `readLines` transform from `fino:stream`:
 * LF or CRLF terminate a line, a final line does not require a trailing
 * newline, and the unfinished line is bounded by `maxLineLength`. Each
 * non-empty line is parsed independently; a malformed line throws
 * `SyntaxError` naming its 1-based line number, with the `JSON.parse` error as
 * `cause`. Early return closes the underlying byte source.
 *
 * ```ts no_run
 * import { jsonlDataset } from 'fino:data/dataset';
 *
 * for await (const row of jsonlDataset('{"id":1}\n{"id":2}\n')) console.log(row);
 * ```
 */
export function jsonlDataset<T = unknown>(
  source: ByteSource,
  options: JsonlDatasetOptions = {},
): IterableDataset<T> {
  const skipEmptyLines = options.skipEmptyLines ?? true;
  const maxLineLength = options.maxLineLength ?? DEFAULT_JSONL_MAX_LINE_LENGTH;
  return new IterableDataset<T>(async function* (context) {
    try {
      yield* parseNdjsonStream<T>(bytes(source, context), {
        reviver: options.reviver,
        skipEmptyLines,
        maxLineLength,
      });
    } catch (error) {
      if (error instanceof NdjsonParseError) {
        const cause = error.cause instanceof Error ? error.cause : error;
        throw new SyntaxError(`JSONL line ${error.line}: ${cause.message}`, { cause });
      }
      throw error;
    }
  });
}

/**
 * Arrow values accepted by `arrowDataset`.
 */
export type ArrowDatasetSource =
  | RandomAccessSource
  | RecordBatch
  | Table
  | Uint8Array
  | ArrayBuffer
  | Iterable<Uint8Array>
  | AsyncIterable<Uint8Array>;

/**
 * Expose Arrow tables, batches, or IPC input as a record-batch stream.
 *
 * Existing `RecordBatch` and `Table` objects are yielded without copying.
 * A `RandomAccessSource` (`fino:bytes/random-access`) must hold an IPC *file*
 * and is read lazily with `ArrowFile`: the footer first, then one batch per
 * step, so early termination skips the remaining batches. The dataset does not
 * close a source it was given. Other IPC byte inputs use `RecordBatchReader`,
 * whose streaming helper buffers bytes before decode.
 */
export function arrowDataset(source: ArrowDatasetSource): IterableDataset<RecordBatch> {
  return new IterableDataset<RecordBatch>(async function* (context) {
    if (isRandomAccessSource(source)) {
      const signal = context.signal ? { signal: context.signal } : {};
      await using file = await ArrowFile.open(source, { closeSource: false, ...signal });
      yield* file.batches(signal);
      return;
    }
    if (source instanceof RecordBatch) {
      yield source;
      return;
    }
    if (source instanceof Table) {
      yield* source.batches;
      return;
    }
    const reader =
      source instanceof Uint8Array || source instanceof ArrayBuffer
        ? RecordBatchReader.from(source)
        : await RecordBatchReader.fromAsync(bytes(source, context));
    yield* reader.batches;
  });
}

/**
 * Decode a Parquet file as Arrow record batches, one per row group.
 *
 * Pass a `RandomAccessSource` (`fino:bytes/random-access`: files, HTTP range
 * requests, S3 objects) to read lazily with `ParquetFile`: only the footer and
 * then one row group at a time are fetched, so memory is bounded by a row
 * group and early termination skips the rest. The dataset does not close a
 * source it was given. Byte and chunked `ByteSource` inputs must be collected
 * whole first, because Parquet's footer sits at the end of the file.
 */
export function parquetDataset(
  source: ByteSource | RandomAccessSource,
): IterableDataset<RecordBatch> {
  return new IterableDataset<RecordBatch>(async function* (context) {
    if (isRandomAccessSource(source)) {
      const signal = context.signal ? { signal: context.signal } : {};
      await using file = await ParquetFile.open(source, { closeSource: false, ...signal });
      yield* file.batches(signal);
      return;
    }
    const table = readParquet(await collectBytes(bytes(source, context)));
    yield* table.batches;
  });
}

/**
 * Stream rows from a SQLite query.
 *
 * The statement is prepared lazily for every traversal, resets on early
 * return through `Statement.iterate`, and is finalized when traversal ends.
 */
export function sqliteDataset(
  database: Database,
  query: string,
  parameters: readonly SqlValue[] = [],
): IterableDataset<Record<string, SqlValue>> {
  return new IterableDataset<Record<string, SqlValue>>(async function* () {
    const statement = database.prepare(query);
    try {
      yield* statement.iterate(...parameters);
    } finally {
      statement.finalize();
    }
  });
}

/**
 * Wire formats decoded by `httpDataset` and `hubDataset`.
 */
export type HttpDatasetFormat = 'json' | 'jsonl' | 'csv' | 'arrow' | 'parquet';

/**
 * HTTP-backed dataset options.
 */
export interface HttpDatasetOptions<F extends HttpDatasetFormat = HttpDatasetFormat> {
  /** Response wire format. */
  format: F;
  /** Request headers merged into `request`. */
  headers?: HeadersInit;
  /** CSV dialect and row-shape options for `format: 'csv'`. */
  csv?: CsvParseOptions;
  /** JSON Lines options for `format: 'jsonl'`. */
  jsonl?: JsonlDatasetOptions;
  /** Other request settings. Traversal cancellation overrides its signal. */
  request?: RequestInit;
  /** Injectable Fetch-compatible implementation for testing or custom transports. */
  fetch?: (request: Request) => Promise<Response>;
}

async function* responseBytes(response: Response): AsyncIterableIterator<Uint8Array> {
  if (!response.body) {
    yield new Uint8Array(await response.arrayBuffer());
    return;
  }
  const reader = response.body.getReader();
  let completed = false;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) {
        completed = true;
        return;
      }
      yield next.value;
    }
  } finally {
    if (!completed) {
      try {
        await reader.cancel();
      } catch {
        // Preserve the consumer's return or original error.
      }
    }
    reader.releaseLock();
  }
}

/**
 * Fetch and decode a dataset lazily.
 *
 * No request is sent until iteration starts. JSON arrays yield one item per
 * element; a non-array JSON document yields once. JSONL and CSV consume the
 * response stream incrementally. Arrow IPC and Parquet follow their underlying
 * whole-buffer reader constraints and yield `RecordBatch` values.
 */
export function httpDataset<T = unknown>(
  input: string | URL | Request,
  options: HttpDatasetOptions<'json' | 'jsonl'>,
): IterableDataset<T>;
export function httpDataset(
  input: string | URL | Request,
  options: HttpDatasetOptions<'csv'>,
): IterableDataset<Record<string, unknown> | string[]>;
export function httpDataset(
  input: string | URL | Request,
  options: HttpDatasetOptions<'arrow' | 'parquet'>,
): IterableDataset<RecordBatch>;
export function httpDataset<T = unknown>(
  input: string | URL | Request,
  options: HttpDatasetOptions,
): IterableDataset<T>;
export function httpDataset<T = unknown>(
  input: string | URL | Request,
  options: HttpDatasetOptions,
): IterableDataset<T> {
  return new IterableDataset<T>(async function* (context) {
    const headers = new Headers(options.request?.headers);
    if (options.headers) {
      for (const [name, value] of new Headers(options.headers)) headers.set(name, value);
    }
    const request = new Request(input, {
      ...options.request,
      headers,
      ...(context.signal ? { signal: context.signal } : {}),
    });
    const response = await (options.fetch ?? fetch)(request);
    if (!response.ok)
      throw new Error(`dataset request failed: ${response.status} ${response.statusText}`);
    if (options.format === 'json') {
      const value = await response.json();
      if (Array.isArray(value)) yield* value as T[];
      else yield value as T;
      return;
    }
    const body = responseBytes(response);
    if (options.format === 'jsonl') {
      yield* jsonlDataset<T>(body, options.jsonl).iterate(context);
      return;
    }
    if (options.format === 'csv') {
      yield* csvDataset(body, options.csv).iterate(context) as AsyncIterable<T>;
      return;
    }
    if (options.format === 'arrow') {
      yield* arrowDataset(body).iterate(context) as AsyncIterable<T>;
      return;
    }
    yield* parquetDataset(body).iterate(context) as AsyncIterable<T>;
  });
}

const DATASET_FILE_CHUNK_BYTES = 256 * 1024;

async function* fileChunks(
  fs: DiskFileSystem,
  path: string,
  signal?: AbortSignal,
): AsyncIterableIterator<Uint8Array> {
  const handle = await fs.open(path, 'r');
  try {
    const total = Number(await handle.size());
    let offset = 0;
    while (offset < total) {
      signal?.throwIfAborted();
      const chunk = await handle.pread(offset, Math.min(DATASET_FILE_CHUNK_BYTES, total - offset));
      if (chunk.byteLength === 0) break;
      yield chunk;
      offset += chunk.byteLength;
    }
  } finally {
    await handle.close();
  }
}

function hubEndpoint(baseUrl?: string | URL, endpoint?: string | URL): string {
  if (endpoint !== undefined) return String(endpoint).replace(/\/+$/, '');
  if (baseUrl === undefined) return HUGGING_FACE_ENDPOINT;
  const normalized = String(baseUrl).replace(/\/+$/, '');
  return normalized.endsWith('/datasets') ? normalized.slice(0, -'/datasets'.length) : normalized;
}

function hubFetchAdapter(
  options: Pick<HubDatasetOptions, 'fetch' | 'headers' | 'request'>,
): HubClientOptions['fetch'] {
  if (!options.fetch && !options.headers && !options.request) return undefined;
  const doFetch = options.fetch;
  return (input, init) => {
    const headers = new Headers(options.request?.headers);
    if (options.headers) {
      for (const [name, value] of new Headers(options.headers)) headers.set(name, value);
    }
    if (init?.headers) {
      for (const [name, value] of new Headers(init.headers)) {
        if (name.toLowerCase() === 'authorization' && headers.has('authorization')) continue;
        headers.set(name, value);
      }
    }
    const request = new Request(input, {
      ...options.request,
      ...init,
      headers,
    });
    return doFetch ? doFetch(request) : fetch(request);
  };
}

/**
 * Options for a revision-addressed hub dataset repository.
 */
export interface HubDatasetOptions<
  F extends HttpDatasetFormat = HttpDatasetFormat,
> extends HttpDatasetOptions<F> {
  /**
   * Hub root. Accepts either a hub origin (`https://huggingface.co`) or a
   * dataset-prefixed root (`https://huggingface.co/datasets`). Defaults to
   * `https://huggingface.co`.
   */
  baseUrl?: string | URL;
  /** Explicit hub origin passed to `HubClient`. Takes precedence over `baseUrl`. */
  endpoint?: string | URL;
  /** Repository revision (branch, tag, or commit). Defaults to `"main"`. */
  revision?: string;
  /**
   * Optional bearer token added unless `authorization` is already set.
   *
   * When omitted, `HubClient` reads `HF_TOKEN` or `HUGGING_FACE_HUB_TOKEN`
   * from the environment; pass `null` to disable environment token lookup.
   */
  token?: string | null;
  /**
   * Preconfigured `HubClient` used to resolve, cache, and verify the dataset
   * file. Overrides `baseUrl`, `endpoint`, `token`, `cacheDir`, `lockfile`,
   * `offline`, and `fetch`.
   */
  hub?: HubClient;
  /** Cache root for downloaded dataset files. Defaults to the shared `fino:model/hub` cache. */
  cacheDir?: string;
  /** Lockfile path for pinning commits and digests, or `null` to run unpinned (the default). */
  lockfile?: string | null;
  /** Never touch the network; serve only files already present in the cache. */
  offline?: boolean;
  /** Re-resolve the revision even when pinned in the lockfile. */
  update?: boolean;
  /** Transfer progress callback forwarded to `HubClient.download()`. */
  onProgress?: (progress: TransferProgress & { path: string }) => void;
}

/**
 * Read a file from a revision-addressed dataset repository through `HubClient`.
 *
 * Resolves `repository` and `revision` (default `"main"`) as a `type: 'dataset'`
 * repository via `fino:model/hub`, gaining content-addressed caching, sha256
 * verification, resumable transfers, offline fallback, and `HF_TOKEN` /
 * `HUGGING_FACE_HUB_TOKEN` authentication. No network or disk I/O runs until
 * iteration starts.
 *
 * Pass `hub` to reuse an existing `HubClient`, or configure `baseUrl` /
 * `endpoint`, `cacheDir`, `lockfile`, `offline`, `token`, and an injectable
 * `fetch` directly.
 */
export function hubDataset<T = unknown>(
  repository: string,
  path: string,
  options: HubDatasetOptions<'json' | 'jsonl'>,
): IterableDataset<T>;
export function hubDataset(
  repository: string,
  path: string,
  options: HubDatasetOptions<'csv'>,
): IterableDataset<Record<string, unknown> | string[]>;
export function hubDataset(
  repository: string,
  path: string,
  options: HubDatasetOptions<'arrow' | 'parquet'>,
): IterableDataset<RecordBatch>;
export function hubDataset<T = unknown>(
  repository: string,
  path: string,
  options: HubDatasetOptions,
): IterableDataset<T>;
export function hubDataset<T = unknown>(
  repository: string,
  path: string,
  options: HubDatasetOptions,
): IterableDataset<T> {
  const {
    baseUrl,
    endpoint,
    revision = 'main',
    token,
    hub: providedHub,
    cacheDir,
    lockfile = null,
    offline,
    update,
    onProgress,
    ...httpOptions
  } = options;
  let client = providedHub;
  const fs = new DiskFileSystem();
  const getClient = (): HubClient => {
    if (client !== undefined) return client;
    const hubOptions: HubClientOptions = {
      endpoint: hubEndpoint(baseUrl, endpoint),
      lockfile,
    };
    if (token !== undefined) hubOptions.token = token;
    if (cacheDir !== undefined) hubOptions.cacheDir = cacheDir;
    if (offline !== undefined) hubOptions.offline = offline;
    const adaptedFetch = hubFetchAdapter(httpOptions);
    if (adaptedFetch !== undefined) hubOptions.fetch = adaptedFetch;
    client = new HubClient(hubOptions);
    return client;
  };
  return new IterableDataset<T>(async function* (context) {
    context.signal?.throwIfAborted();
    const file = await getClient().download({ type: 'dataset', repo: repository, revision }, path, {
      ...(update !== undefined ? { update } : {}),
      ...(onProgress !== undefined ? { onProgress } : {}),
      ...(context.signal ? { signal: context.signal } : {}),
    });
    if (httpOptions.format === 'json') {
      const value = JSON.parse(new TextDecoder().decode(await fs.readFile(file.path)));
      if (Array.isArray(value)) yield* value as T[];
      else yield value as T;
      return;
    }
    if (httpOptions.format === 'jsonl') {
      yield* jsonlDataset<T>(fileChunks(fs, file.path, context.signal), httpOptions.jsonl).iterate(
        context,
      );
      return;
    }
    if (httpOptions.format === 'csv') {
      yield* csvDataset(fileChunks(fs, file.path, context.signal), httpOptions.csv).iterate(
        context,
      ) as AsyncIterable<T>;
      return;
    }
    if (httpOptions.format === 'arrow') {
      yield* arrowDataset(fileChunks(fs, file.path, context.signal)).iterate(
        context,
      ) as AsyncIterable<T>;
      return;
    }
    await using source = await openFileSource(fs, file.path);
    yield* parquetDataset(source).iterate(context) as AsyncIterable<T>;
  });
}
