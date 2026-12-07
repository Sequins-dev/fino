/**
 * internal:gpu/held — a native handle released once it is closed and no
 * submission still uses it.
 *
 * Closing stops new uses; each in-flight submission holds one use from
 * before it starts until it settles. The release runs exactly once, at the
 * later of the close and the last `done()`. Both the driver contract and the
 * Vulkan layer defer their native releases this way.
 *
 * @internal
 */

/** What a submission holds on each handle it uses. */
export interface Use {
  use(): void;
  done(): void;
}

/** A native handle with deferred, exactly-once release. */
export class Held<H> implements Use {
  #handle: H;
  #release: (handle: H) => void;
  #users = 0;
  #closed = false;
  #released = false;

  constructor(handle: H, release: (handle: H) => void) {
    this.#handle = handle;
    this.#release = release;
  }

  /** Whether {@link close} has been called. */
  get closed(): boolean {
    return this.#closed;
  }

  /** Whether the release has run. */
  get released(): boolean {
    return this.#released;
  }

  /** The native handle, valid until released. */
  get handle(): H {
    return this.#handle;
  }

  /** Hold the handle for one submission. */
  use(): void {
    this.#users++;
  }

  /** Drop one submission's hold, releasing the handle if it is closed and unused. */
  done(): void {
    this.#users--;
    this.#settle();
  }

  /** Stop new uses; returns false when already closed. */
  close(): boolean {
    if (this.#closed) return false;
    this.#closed = true;
    this.#settle();
    return true;
  }

  #settle(): void {
    if (!this.#closed || this.#users > 0 || this.#released) return;
    this.#released = true;
    this.#release(this.#handle);
  }
}
