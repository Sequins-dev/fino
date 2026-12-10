/**
 * internal:runtime/watch-abort — withdrawal errors and abortable readiness
 * watch wrappers shared by `internal:runtime/loop`.
 *
 * @internal
 */
import type { Reject, Resolve } from './keyed-waiters.ts';

/**
 * The rejection of a `readable()`, `writable()` or `proc()` watch withdrawn by
 * `removeRead()`, `removeWrite()` or `removeProc()` before it fired.
 *
 * Its `name` is `'AbortError'`. A waiter that sees it should treat its
 * descriptor as gone, not retry it.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * try {
 *   await loop.readable(fd);
 * } catch (error) {
 *   if (error instanceof loop.ReadinessWithdrawnError) return null; // closed
 *   throw error;
 * }
 * ```
 *
 * @internal
 */
export class ReadinessWithdrawnError extends Error {
  override name = 'AbortError';
  constructor() {
    super('readiness watch withdrawn');
  }
}

/**
 * Create a fresh `ReadinessWithdrawnError` instance for waiter rejection.
 *
 * @internal
 */
export function withdrawnError(): ReadinessWithdrawnError {
  return new ReadinessWithdrawnError();
}

/**
 * Swallow a `ReadinessWithdrawnError`, rethrowing anything else: the rejection
 * handler for a watch its own caller may withdraw.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * void loop.readable(fd).then(onReady).catch(loop.ignoreWithdrawn);
 * ```
 *
 * @internal
 */
export function ignoreWithdrawn(error: unknown): void {
  if (!(error instanceof ReadinessWithdrawnError)) throw error;
}

/**
 * A readiness wait from `readableOrAbort()` or `writableOrAbort()`.
 *
 * Both methods affect only this wait, never another waiter on the same
 * descriptor, and are no-ops once it has settled. `cancel()` leaves the
 * promise unsettled; `withdraw()` rejects it with `ReadinessWithdrawnError`.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * const ready = loop.writableOrAbort(fd, signal);
 * const timer = loop.timeout(100);
 * await Promise.race([ready, timer]);
 * ready.cancel();
 * timer.cancel();
 * ```
 *
 * @internal
 */
export interface ReadinessWatch<T> extends Promise<T> {
  /** Remove this waiter and detach the abort listener, leaving it unsettled. */
  cancel(): void;
  /** Remove this waiter and reject it with `ReadinessWithdrawnError`. */
  withdraw(): void;
}

/**
 * Race one readiness waiter against `signal`, withdrawing only that waiter.
 *
 * On abort the waiter is removed, so it can never wake on a descriptor number
 * the kernel has since reused, and the returned promise rejects with
 * `signal.reason`. Other waiters on the same descriptor keep their watch; the
 * backend registration goes only when the last of them does.
 *
 * @internal
 */
export function readinessOrAbort<T>(
  arm: (resolve: Resolve<T>, reject: Reject) => void,
  disarm: (resolve: Resolve<T>) => void,
  signal: AbortSignal | undefined,
): ReadinessWatch<T> {
  if (signal?.aborted === true) {
    return Object.assign(Promise.reject(signal.reason) as Promise<T>, {
      cancel() {},
      withdraw() {},
    });
  }
  let pending = true;
  let settle!: Resolve<T>;
  let fail!: Reject;
  const promise = new Promise<T>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  // This function's identity is the waiter's, so stop() removes it alone.
  const waiter: Resolve<T> = (value) => {
    if (!pending) return;
    pending = false;
    signal?.removeEventListener('abort', onAbort);
    settle(value);
  };
  const stop = (): boolean => {
    if (!pending) return false;
    pending = false;
    signal?.removeEventListener('abort', onAbort);
    disarm(waiter);
    return true;
  };
  const onAbort = () => {
    if (stop()) fail(signal!.reason);
  };
  arm(waiter, (error: unknown) => {
    if (!pending) return;
    pending = false;
    signal?.removeEventListener('abort', onAbort);
    fail(error);
  });
  signal?.addEventListener('abort', onAbort, { once: true });
  return Object.assign(promise, {
    cancel() {
      stop();
    },
    withdraw() {
      if (stop()) fail(new ReadinessWithdrawnError());
    },
  });
}
