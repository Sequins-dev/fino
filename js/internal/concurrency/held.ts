/**
 * internal:concurrency/held — a handle released once it is closed and no
 * in-flight operation still uses it.
 *
 * Closing stops new uses; each in-flight operation holds one use from before
 * it starts until it settles (`use()` / `done()`). The release callback runs
 * exactly once, at the later of `close()` and the last `done()`. Callers that
 * need to await deferred or asynchronous release can call `whenReleased()`.
 *
 * Used by GPU drivers (`internal:gpu/driver`, `internal:vulkan`) and local
 * native model contexts (`fino:ai/model/local`) so native handles are never
 * freed while an asynchronous FFI call or device submission is still using
 * them.
 *
 * @internal
 */

/** What an in-flight operation holds on each handle it uses. */
export interface Use {
  use(): void;
  done(): void;
}

/** A handle with deferred, exactly-once release. */
export class Held<H> implements Use {
  #handle: H;
  #release: (handle: H) => unknown;
  #users = 0;
  #closed = false;
  #released = false;
  #onReleased: PromiseWithResolvers<void> | null = null;
  #releaseResult: Promise<void> | null = null;

  constructor(handle: H, release: (handle: H) => unknown) {
    this.#handle = handle;
    this.#release = release;
  }

  /** Whether {@link close} has been called. */
  get closed(): boolean {
    return this.#closed;
  }

  /** Whether the release callback has been invoked. */
  get released(): boolean {
    return this.#released;
  }

  /** Number of active in-flight uses currently holding the handle. */
  get users(): number {
    return this.#users;
  }

  /** The underlying handle, valid until released. */
  get handle(): H {
    return this.#handle;
  }

  /** Hold the handle for one in-flight operation. */
  use(): void {
    this.#users++;
  }

  /** Drop one operation's hold, releasing the handle if it is closed and unused. */
  done(): void {
    if (this.#users <= 0) {
      throw new RangeError('Held.done() called without a matching use()');
    }
    this.#users--;
    this.#settle();
  }

  /** Stop new uses; returns `false` when already closed. */
  close(): boolean {
    if (this.#closed) return false;
    this.#closed = true;
    this.#settle();
    return true;
  }

  /**
   * Resolve once the handle has been closed, all active uses have completed,
   * and the release callback (sync or async) has settled. Rejects if the
   * release callback throws or rejects.
   */
  whenReleased(): Promise<void> {
    if (this.#releaseResult !== null) return this.#releaseResult;
    this.#onReleased ??= Promise.withResolvers<void>();
    return this.#onReleased.promise;
  }

  #settle(): void {
    if (!this.#closed || this.#users > 0 || this.#released) return;
    this.#released = true;
    try {
      const result = this.#release(this.#handle);
      if (
        result !== null &&
        typeof result === 'object' &&
        typeof (result as PromiseLike<unknown>).then === 'function'
      ) {
        const promise = Promise.resolve(result as PromiseLike<unknown>).then(() => undefined);
        this.#releaseResult = promise;
        if (this.#onReleased) {
          promise.then(this.#onReleased.resolve, this.#onReleased.reject);
        } else {
          // Avoid an unhandled rejection when closed synchronously without awaiting whenReleased().
          promise.catch(() => {});
        }
      } else {
        this.#releaseResult = Promise.resolve();
        this.#onReleased?.resolve();
      }
    } catch (error) {
      const failed = Promise.reject(error);
      failed.catch(() => {});
      this.#releaseResult = failed;
      if (this.#onReleased) {
        this.#onReleased.reject(error);
      } else {
        throw error;
      }
    }
  }
}
