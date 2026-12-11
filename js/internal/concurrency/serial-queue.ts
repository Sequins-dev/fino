/**
 * internal:concurrency/serial-queue — FIFO async/sync operation serializer.
 *
 * Executes uncontended operations inline without spawning a background loop,
 * channel, or wrapper Promise. Contended operations are queued in a lazily
 * allocated `RingQueue` and drained in strict FIFO order with error isolation,
 * per-operation `AbortSignal` cancellation, and close-drain semantics.
 *
 * @internal
 */

import { RingQueue } from 'internal:collections/ring-queue';

/** Options for one queued operation. @internal */
export interface SerialQueueRunOptions {
  /** Abort signal that withdraws a queued operation before it starts. */
  signal?: AbortSignal | null;
}

interface QueuedTask {
  run(): unknown;
  resolve(value: unknown): void;
  reject(reason: unknown): void;
  signal: AbortSignal | null;
  onAbort: (() => void) | null;
  cancelled: boolean;
}

const RESOLVED: Promise<void> = Promise.resolve();

function isThenable<T>(value: unknown): value is PromiseLike<T> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as PromiseLike<T>).then === 'function'
  );
}

/**
 * Lightweight FIFO serializer for synchronous and asynchronous operations.
 *
 * When idle, `run()` invokes the operation inline: synchronous `undefined`
 * returns share a single pre-resolved Promise (zero allocation), and Promise
 * returns attach a reusable release callback without creating a wrapper
 * Promise. When busy, subsequent operations wait in a lazily allocated
 * `RingQueue` and run strictly one at a time.
 *
 * @internal
 */
export class SerialQueue {
  #busy = false;
  #closed = false;
  #closePromise: Promise<void> | null = null;
  #waiters: RingQueue<QueuedTask> | null = null;
  #release = (): void => {
    this.#busy = false;
    this.#drain();
  };

  /** Whether an operation is currently executing. */
  get busy(): boolean {
    return this.#busy;
  }

  /** Number of operations currently running or waiting in the queue. */
  get pending(): number {
    return (this.#busy ? 1 : 0) + (this.#waiters?.length ?? 0);
  }

  /** Whether `close()` has been called. */
  get closed(): boolean {
    return this.#closed;
  }

  /**
   * Schedule `operation` to run after every earlier admitted operation.
   *
   * Rejects immediately if the queue is closed or `options.signal` is already
   * aborted. If `options.signal` aborts while the operation is waiting behind
   * an earlier task, the operation is withdrawn without executing and its
   * promise rejects with `signal.reason`. Failures in one operation never stall
   * or reject subsequent operations.
   */
  run<T>(operation: () => T | PromiseLike<T>, options?: SerialQueueRunOptions): Promise<T> {
    if (this.#closed) return Promise.reject(new Error('SerialQueue is closed'));
    const signal = options?.signal ?? null;
    if (signal?.aborted) return Promise.reject(signal.reason);
    return this.#enqueue(operation, signal);
  }

  /**
   * Stop admitting new operations, wait for every previously admitted operation
   * to settle in FIFO order, and then invoke optional `onClose`.
   *
   * Idempotent: repeated calls return the same close promise.
   */
  close(onClose?: () => void | PromiseLike<void>): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    this.#closed = true;
    if (onClose === undefined) {
      if (!this.#busy && (this.#waiters === null || this.#waiters.length === 0)) {
        this.#closePromise = RESOLVED;
        return RESOLVED;
      }
      this.#closePromise = this.#enqueue(() => undefined, null);
      return this.#closePromise;
    }
    this.#closePromise = this.#enqueue(onClose, null);
    return this.#closePromise;
  }

  #enqueue<T>(operation: () => T | PromiseLike<T>, signal: AbortSignal | null): Promise<T> {
    if (!this.#busy) {
      this.#busy = true;
      let result: T | PromiseLike<T>;
      try {
        result = operation();
      } catch (error) {
        this.#busy = false;
        this.#drain();
        return Promise.reject(error);
      }
      if (isThenable<T>(result)) {
        const promise = result instanceof Promise ? result : Promise.resolve(result);
        promise.then(this.#release, this.#release);
        return promise;
      }
      this.#busy = false;
      this.#drain();
      if (result === undefined) return RESOLVED as Promise<T>;
      return Promise.resolve(result);
    }

    const waiters = (this.#waiters ??= new RingQueue<QueuedTask>());
    return new Promise<T>((resolve, reject) => {
      const task: QueuedTask = {
        run: operation,
        resolve: resolve as (value: unknown) => void,
        reject,
        signal,
        onAbort: null,
        cancelled: false,
      };
      if (signal !== null) {
        const onAbort = (): void => {
          task.cancelled = true;
          task.onAbort = null;
          waiters.remove(task);
          reject(signal.reason);
        };
        task.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      waiters.push(task);
    });
  }

  #drain(): void {
    const waiters = this.#waiters;
    while (!this.#busy && waiters !== null && waiters.length > 0) {
      const task = waiters.shift()!;
      if (task.cancelled) continue;
      if (task.onAbort !== null) {
        task.signal!.removeEventListener('abort', task.onAbort);
        task.onAbort = null;
      }
      if (task.signal?.aborted) {
        task.reject(task.signal.reason);
        continue;
      }
      this.#busy = true;
      let result: unknown;
      try {
        result = task.run();
      } catch (error) {
        this.#busy = false;
        task.reject(error);
        continue;
      }
      if (isThenable(result)) {
        const promise = result instanceof Promise ? result : Promise.resolve(result);
        promise.then(
          (value) => {
            this.#busy = false;
            task.resolve(value);
            this.#drain();
          },
          (error) => {
            this.#busy = false;
            task.reject(error);
            this.#drain();
          },
        );
        return;
      }
      this.#busy = false;
      task.resolve(result);
    }
  }
}
