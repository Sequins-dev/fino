/**
 * internal:batch-queue — generic bounded asynchronous batching and timer-flush queue.
 *
 * Buffers items of any type up to `maxQueueSize` (dropping excess items and
 * counting them in `droppedCount`), optionally schedules a deferred flush via
 * `scheduledDelayMillis`, and drains queued items to an async batch exporter
 * in chunks of `maxExportBatchSize`.
 *
 * ## Design
 *
 * `BatchQueue<T>` owns only queueing, capacity enforcement, chunking, timer
 * scheduling, concurrent flush serialization, and exporter error isolation.
 * Domain-specific item shaping (such as OpenTelemetry span or log limits)
 * stays in thin callers like `BatchSpanProcessor` and
 * `BatchLogRecordProcessor`.
 *
 * Concurrent `forceFlush()` calls serialize cleanly: a second caller waits for
 * the in-flight drain to finish and then drains any items enqueued in the
 * meantime. Errors thrown or rejected by the batch exporter are caught per
 * chunk and forwarded to `onError` (if provided) without aborting subsequent
 * chunks or leaving timers/promises stuck.
 *
 * ## Defaults & limits
 *
 * - `maxQueueSize`: defaults to `2048`. Items enqueued when full are dropped.
 * - `maxExportBatchSize`: defaults to `512`.
 * - `scheduledDelayMillis`: defaults to `0` (timer disabled; flush manually via
 *   `forceFlush()` or `shutdown()`).
 *
 * ```ts no_run
 * import { BatchQueue } from 'internal:batch-queue';
 *
 * const queue = new BatchQueue<string>(async (batch) => {
 *   await send(batch);
 * }, { maxQueueSize: 1024, maxExportBatchSize: 128, scheduledDelayMillis: 500 });
 *
 * queue.enqueue('event-1');
 * await queue.shutdown();
 * ```
 *
 * @internal
 */

/** Configuration options for `BatchQueue`. @internal */
export interface BatchQueueOptions {
  /** Maximum buffered items before new enqueues are dropped. Defaults to `2048`. */
  maxQueueSize?: number;
  /** Maximum items passed to each exporter call. Defaults to `512`. */
  maxExportBatchSize?: number;
  /** Milliseconds to wait after an enqueue before auto-flushing; `0` disables the timer. */
  scheduledDelayMillis?: number;
  /** Optional callback invoked when the batch exporter throws or rejects. */
  onError?: (error: unknown) => void;
}

/**
 * Bounded async batching queue with optional timer-triggered flushing.
 *
 * Items added with `enqueue()` are buffered until either the scheduled timer
 * fires or `forceFlush()`/`shutdown()` is called. Each flush drains the queue
 * in slices of at most `maxExportBatchSize`, isolating exporter errors so one
 * failed chunk never blocks subsequent chunks or triggers unhandled timer
 * rejections.
 *
 * @internal
 */
export class BatchQueue<T> {
  readonly #exporter: (batch: T[]) => Promise<unknown>;
  readonly #maxQueueSize: number;
  readonly #maxExportBatchSize: number;
  readonly #scheduledDelayMillis: number;
  readonly #onError: ((error: unknown) => void) | null;
  #queue: T[] = [];
  #timer: ReturnType<typeof setTimeout> | null = null;
  #flushing: Promise<void> | null = null;
  #droppedCount = 0;
  #closed = false;

  /**
   * Create a bounded batch queue backed by `exporter`.
   *
   * Non-positive `maxQueueSize` or `maxExportBatchSize` values fall back to
   * their defaults (`2048` and `512`); negative `scheduledDelayMillis` is
   * clamped to `0`.
   */
  constructor(exporter: (batch: T[]) => Promise<unknown>, options: BatchQueueOptions = {}) {
    this.#exporter = exporter;
    this.#maxQueueSize =
      options.maxQueueSize && options.maxQueueSize > 0 ? options.maxQueueSize : 2048;
    this.#maxExportBatchSize =
      options.maxExportBatchSize && options.maxExportBatchSize > 0
        ? options.maxExportBatchSize
        : 512;
    this.#scheduledDelayMillis =
      options.scheduledDelayMillis && options.scheduledDelayMillis > 0
        ? options.scheduledDelayMillis
        : 0;
    this.#onError = typeof options.onError === 'function' ? options.onError : null;
  }

  /** Number of items currently waiting in the queue. */
  get size(): number {
    return this.#queue.length;
  }

  /** Total number of items dropped because the queue was at `maxQueueSize`. */
  get droppedCount(): number {
    return this.#droppedCount;
  }

  /**
   * Enqueue `item`, returning `true` if accepted or `false` if dropped because
   * the queue is at capacity.
   *
   * When `scheduledDelayMillis > 0` and no flush timer is currently armed,
   * this arms the timer to invoke `forceFlush()` after the configured delay.
   */
  enqueue(item: T): boolean {
    if (this.#closed) return false;
    if (this.#queue.length >= this.#maxQueueSize) {
      this.#droppedCount++;
      return false;
    }
    this.#queue.push(item);
    if (this.#scheduledDelayMillis > 0 && this.#timer === null) {
      this.#timer = setTimeout(() => {
        this.#timer = null;
        void this.forceFlush();
      }, this.#scheduledDelayMillis);
    }
    return true;
  }

  #clearTimer(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }

  async #drain(): Promise<void> {
    while (this.#queue.length > 0) {
      this.#clearTimer();
      const batch = this.#queue.splice(0, this.#maxExportBatchSize);
      try {
        await this.#exporter(batch);
      } catch (error) {
        try {
          this.#onError?.(error);
        } catch {
          // Never allow an error observer to break subsequent batch draining.
        }
      }
    }
  }

  /**
   * Cancel any pending timer and export all currently buffered items in chunks
   * of at most `maxExportBatchSize`.
   *
   * Concurrent callers wait for any in-flight flush to finish before draining
   * newly queued items. Exporter failures are isolated per chunk and reported
   * via `onError`.
   */
  async forceFlush(): Promise<void> {
    this.#clearTimer();
    while (this.#flushing !== null) {
      await this.#flushing;
    }
    if (this.#queue.length === 0) return;
    const run = this.#drain();
    this.#flushing = run;
    try {
      await run;
    } finally {
      if (this.#flushing === run) this.#flushing = null;
    }
  }

  /** Cancel any pending timer, stop accepting new items, and flush remaining buffered items. */
  async shutdown(): Promise<void> {
    this.#closed = true;
    this.#clearTimer();
    await this.forceFlush();
  }

  /** Dispose asynchronously: equivalent to `shutdown()`, for `await using`. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.shutdown();
  }
}
