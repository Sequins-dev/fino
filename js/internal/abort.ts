/**
 * internal:abort — disposable cancellation subscriptions, waits, and deadlines.
 *
 * This is the one place runtime code turns signals and timeouts into waits:
 * `onAbort()` subscribes, `withAbort()` races an operation against a signal,
 * `abortScope()` owns a linked signal with an optional deadline, and
 * `withDeadline()` composes the two, and `idleDeadline()` restarts one inactivity
 * deadline across a sequence of waits, and `SharedOperation` lets many waiters
 * share one operation that is aborted only when they all give up. Expiry defaults to `timeoutError()`, a
 * `TimeoutError` DOMException, and timers come from the Realm (`setTimeout`),
 * so a simulated Realm drives them on virtual time. Use `sleep()` from
 * `fino:retry` for an abortable delay.
 *
 * These Realm-local mechanisms retain AbortSignal's reason and compose with
 * caller-owned resource policy. Rejecting a wait does not stop its operation;
 * callers must cancel or close underlying work themselves. Disposal removes
 * subscriptions and timers without aborting the signal or operation.
 *
 * @internal
 */

/** Minimal structural signal contract shared by runtime and native signal adapters. */
export interface AbortSource {
  readonly aborted: boolean;
  readonly reason: unknown;
  addEventListener(type: string, callback: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: string, callback: () => void): void;
}

/**
 * Subscribe once, removing the listener before invoking `callback`.
 * Already-aborted signals invoke it immediately. Missing signals do nothing.
 * The returned disposer is idempotent; callback exceptions propagate normally.
 */
export function onAbort(
  signal: AbortSource | null | undefined,
  callback: (reason: unknown) => void,
): () => void {
  if (!signal) return () => {};
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    signal.removeEventListener('abort', abort);
  };
  const abort = () => {
    if (disposed) return;
    dispose();
    callback(signal.reason);
  };
  if (signal.aborted) {
    disposed = true;
    callback(signal.reason);
  } else {
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
  }
  return dispose;
}

/**
 * Invoke `operation` unless already aborted and wait for its result or abort.
 * Both late fulfillment and rejection are observed after cancellation, avoiding
 * unhandled rejection. All settlement paths remove the abort subscription.
 * The operation starts synchronously; active cancellation is caller-owned.
 */
export function withAbort<T>(
  operation: () => T | PromiseLike<T>,
  signal?: AbortSource | null,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let dispose = () => {};
    const settle = (success: boolean, value: unknown) => {
      if (settled) return;
      settled = true;
      dispose();
      if (success) resolve(value as T);
      else reject(value);
    };
    dispose = onAbort(signal, (reason) => settle(false, reason));
    if (settled) {
      dispose();
      return;
    }
    try {
      Promise.resolve(operation()).then(
        (value) => settle(true, value),
        (reason) => settle(false, reason),
      );
    } catch (error) {
      settle(false, error);
    }
  });
}

/** Deadline configuration. The default scheduler uses Realm-owned timers. */
export interface AbortScopeOptions {
  /** Parent signal whose cancellation is forwarded with its exact reason. */
  signal?: AbortSource | null | undefined;
  /** Optional finite non-negative delay in milliseconds. */
  timeoutMs?: number | undefined;
  /** Reason for expiry; defaults to a TimeoutError DOMException. */
  timeoutReason?: unknown;
  /** Schedule an asynchronous callback and return its idempotent cancellation. */
  schedule?: (callback: () => void, delayMs: number) => () => void;
}

/** Owned signal plus cleanup; neither this object nor its resources cross Realms. */
export interface AbortScope {
  /** Signal aborted by the parent, deadline, or explicit abort. */
  signal: AbortSignal;
  /** Abort with `reason` and release all owned subscriptions and timers. */
  abort(reason?: unknown): void;
  /** Release resources without aborting. Repeated calls are safe. */
  dispose(): void;
}

/**
 * Create an owned cancellation scope linked to an optional parent and deadline.
 * The first abort reason wins. Expiry, parent cancellation, explicit abort, and
 * disposal release the timer and parent subscription. A pre-aborted parent
 * prevents scheduling the timer. Disposed signals can still be aborted explicitly.
 */
export function abortScope(options: AbortScopeOptions = {}): AbortScope {
  const delay = options.timeoutMs;
  if (delay !== undefined && (!Number.isFinite(delay) || delay < 0))
    throw new RangeError('timeoutMs must be finite and non-negative');
  const controller = new AbortController();
  let disposed = false;
  let parent = () => {};
  let timer = () => {};
  let own = () => {};
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    own();
    parent();
    timer();
  };
  own = onAbort(controller.signal, dispose);
  parent = onAbort(options.signal, (reason) => controller.abort(reason));
  if (disposed) parent();
  if (!disposed && delay !== undefined) {
    const schedule =
      options.schedule ??
      ((callback: () => void, ms: number) => {
        const handle = setTimeout(callback, ms);
        return () => clearTimeout(handle);
      });
    try {
      timer = schedule(
        () =>
          controller.abort(
            options.timeoutReason === undefined ? timeoutError() : options.timeoutReason,
          ),
        delay,
      );
      if (disposed) timer();
    } catch (error) {
      dispose();
      throw error;
    }
  }
  return { signal: controller.signal, abort: (reason) => controller.abort(reason), dispose };
}

/**
 * Create the runtime's standard expiry reason: a `TimeoutError` DOMException.
 *
 * It is an `Error` whose `name` is `'TimeoutError'`, matching
 * `AbortSignal.timeout()` and `abortScope()` defaults. Pass `message` to keep a
 * subsystem's established wording.
 */
export function timeoutError(message = 'The operation timed out.'): DOMException {
  return new DOMException(message, 'TimeoutError');
}

/** Options for `withDeadline()`. */
export interface DeadlineOptions<T> extends AbortScopeOptions {
  /**
   * Receive a value fulfilled after the deadline or parent cancellation won,
   * so the caller can release a resource (such as a socket) nobody awaits.
   */
  onLate?: ((value: T) => void) | undefined;
}

/**
 * Run `operation` under an owned `abortScope()` and wait for it, the parent
 * signal, or the deadline, whichever settles first.
 *
 * `operation` receives the scope's signal so it can cancel actively or attach
 * expiry side effects with `onAbort()`; it is not started when the parent is
 * already aborted. Expiry rejects with `timeoutReason`, defaulting to
 * `timeoutError()`. The scope's timer and parent subscription are released on
 * every settlement path. Invalid `timeoutMs` rejects with `RangeError`.
 */
export function withDeadline<T>(
  operation: (signal: AbortSignal) => T | PromiseLike<T>,
  options: DeadlineOptions<T> = {},
): Promise<T> {
  let scope: AbortScope;
  try {
    scope = abortScope(options);
  } catch (error) {
    return Promise.reject(error);
  }
  const onLate = options.onLate;
  return withAbort(() => {
    const result = operation(scope.signal);
    if (onLate !== undefined) {
      Promise.resolve(result).then(
        (value) => {
          if (scope.signal.aborted) onLate(value);
        },
        () => {},
      );
    }
    return result;
  }, scope.signal).finally(scope.dispose);
}

/** Options for `idleDeadline()`. */
export interface IdleDeadlineOptions {
  /** Reason for expiry; defaults to a TimeoutError DOMException. */
  timeoutReason?: unknown;
  /** Schedule an asynchronous callback and return its idempotent cancellation. */
  schedule?: ((callback: () => void, delayMs: number) => () => void) | undefined;
}

/** A restartable inactivity deadline shared by a sequence of waits. */
export interface IdleDeadline {
  /**
   * Wait for `promise`, rejecting if it does not settle within the idle
   * window. The window restarts for every wait and does not run between waits,
   * so time a consumer spends between reads never counts. Once expired, every
   * later wait rejects with the same reason.
   */
  race<T>(promise: PromiseLike<T>): Promise<T>;
  /** Cancel a pending timer. Repeated calls are safe. */
  dispose(): void;
}

/**
 * Create an inactivity deadline for a sequence of waits, such as the gaps
 * between response-body chunks.
 *
 * One expiry promise and one timer slot serve the whole sequence, so a
 * per-wait deadline costs a timer reset rather than a fresh scope, signal,
 * listener, and timer. Expiry rejects the pending wait with `timeoutReason`,
 * defaulting to `timeoutError()`. Rejecting does not stop the awaited
 * operation; the caller owns cancelling it. Invalid `timeoutMs` throws
 * `RangeError`.
 */
export function idleDeadline(timeoutMs: number, options: IdleDeadlineOptions = {}): IdleDeadline {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0)
    throw new RangeError('timeoutMs must be finite and non-negative');
  const schedule =
    options.schedule ??
    ((callback: () => void, ms: number) => {
      const handle = setTimeout(callback, ms);
      return () => clearTimeout(handle);
    });
  let rejectExpired!: (reason: unknown) => void;
  const expired = new Promise<never>((_, reject) => {
    rejectExpired = reject;
  });
  expired.catch(() => {});
  let expiredReason: { value: unknown } | null = null;
  let cancel: (() => void) | null = null;
  const fire = () => {
    cancel = null;
    expiredReason = {
      value: options.timeoutReason === undefined ? timeoutError() : options.timeoutReason,
    };
    rejectExpired(expiredReason.value);
  };
  const disarm = () => {
    const pending = cancel;
    cancel = null;
    pending?.();
  };
  return {
    race<T>(promise: PromiseLike<T>): Promise<T> {
      if (expiredReason !== null) return Promise.reject(expiredReason.value);
      disarm();
      cancel = schedule(fire, timeoutMs);
      return Promise.race([promise, expired]).then(
        (value) => {
          disarm();
          return value;
        },
        (error: unknown) => {
          disarm();
          throw error;
        },
      );
    },
    dispose: disarm,
  };
}

/**
 * Resolve with the abort reason once `signal` aborts, immediately when it
 * already has. The single listener is removed when it fires; a signal that
 * never aborts keeps it, so use this only for waits that last until
 * cancellation, such as a server command serving until it is stopped.
 */
export function whenAborted(signal: AbortSource): Promise<unknown> {
  return new Promise((resolve) => {
    onAbort(signal, resolve);
  });
}

interface SharedFlight<T> {
  readonly promise: Promise<T>;
  readonly abort: (reason: unknown) => void;
  // Callers still waiting; a caller without a signal pins the flight.
  waiters: number;
  pinned: boolean;
}

/** Options for a `SharedOperation`. */
export interface SharedOperationOptions {
  /** Keep a successful result for later joins instead of running again. Default true. */
  cache?: boolean;
  /** Invoked when an active operation settles without caching, is abandoned, or is aborted. */
  onIdle?: () => void;
}

/**
 * One in-flight operation shared by many abortable waiters.
 *
 * `join(signal, start)` starts the operation on first use with a signal it
 * owns, then lets each caller wait with its own signal. One caller's abort ends
 * only that caller's wait; the operation is aborted once every waiter has
 * aborted, unless a caller joined without a signal, which pins it. A failed or
 * abandoned operation is forgotten so the next join starts it again; with
 * `cache` (the default) a success is kept and served to later joins.
 */
export class SharedOperation<T> {
  readonly #cache: boolean;
  readonly #onIdle: (() => void) | null;
  #flight: SharedFlight<T> | null = null;
  #value: Promise<T> | null = null;

  constructor(options: SharedOperationOptions = {}) {
    this.#cache = options.cache ?? true;
    this.#onIdle = options.onIdle ?? null;
  }

  /** Whether an operation is in flight or a cached result is available. */
  get active(): boolean {
    return this.#flight !== null || this.#value !== null;
  }

  /**
   * Wait for the shared operation, starting it with `start` when none is in
   * flight and no result is cached.
   */
  join(
    signal: AbortSource | null | undefined,
    start: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    // A cached result is already settled, so there is nothing to wait for.
    if (this.#value !== null) return this.#value;
    let flight = this.#flight;
    if (flight === null) {
      const controller = new AbortController();
      flight = this.#install(
        withAbort(() => start(controller.signal)),
        (reason) => controller.abort(reason),
      );
    }
    return this.#wait(flight, signal);
  }

  /**
   * Share an operation that is already running. `abort` is called once every
   * waiter that joins it has aborted. Replaces any operation in flight.
   */
  adopt(promise: Promise<T>, abort: (reason: unknown) => void): void {
    this.#value = null;
    this.#install(promise, abort);
  }

  /** Serve `value` to later joins without running the operation. */
  resolve(value: T): void {
    this.#flight = null;
    this.#value = Promise.resolve(value);
  }

  /** Abort the operation in flight, if any, and forget any cached result. */
  abort(reason: unknown): void {
    const wasActive = this.active;
    const flight = this.#flight;
    this.#flight = null;
    this.#value = null;
    if (wasActive) this.#onIdle?.();
    flight?.abort(reason);
  }

  #install(promise: Promise<T>, abort: (reason: unknown) => void): SharedFlight<T> {
    const flight: SharedFlight<T> = { promise, abort, waiters: 0, pinned: false };
    this.#flight = flight;
    promise.then(
      (value) => {
        if (this.#flight !== flight) return;
        this.#flight = null;
        if (this.#cache) this.#value = Promise.resolve(value);
        else this.#onIdle?.();
      },
      () => {
        if (this.#flight !== flight) return;
        this.#flight = null;
        this.#onIdle?.();
      },
    );
    return flight;
  }

  #wait(flight: SharedFlight<T>, signal: AbortSource | null | undefined): Promise<T> {
    flight.waiters++;
    if (signal == null) {
      flight.pinned = true;
      return flight.promise;
    }
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const dispose = onAbort(signal, (reason) => {
        if (settled) return;
        settled = true;
        flight.waiters--;
        if (flight.waiters === 0 && !flight.pinned && this.#flight === flight) {
          this.#flight = null;
          this.#onIdle?.();
          flight.abort(reason);
        }
        reject(reason);
      });
      if (settled) return;
      flight.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          dispose();
          resolve(value);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          dispose();
          reject(error);
        },
      );
    });
  }
}
