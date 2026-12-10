/**
 * internal:runtime/keyed-waiters — one-shot waiter sets grouped by key.
 *
 * Each key holds any number of pending waiters, each a resolve/reject pair.
 * Settling a key settles all of its waiters at once, and a single waiter can
 * be removed by its resolver without disturbing the others. The common case
 * of one waiter per key stores its two functions in flat maps and allocates
 * nothing beyond the map entries; only a second waiter on the same key
 * allocates an overflow array.
 *
 * The table holds no policy: callers decide what a key means, when to settle
 * it, and what to do once a key has no waiters left. A key is forgotten before
 * its waiters run, so a waiter may add to the same key again; one that throws
 * is reported through `globalThis.reportError` and the rest still settle.
 *
 * @internal
 */

/** Settles one waiter with a value. @internal */
export type Resolve<T> = (value: T) => void;
/** Settles one waiter with a failure. @internal */
export type Reject = (reason: unknown) => void;

/** Pending one-shot waiters, any number per numeric key. @internal */
export class KeyedWaiters<T> {
  // The first waiter of each key. A key is pending exactly when it is here.
  #resolves = new Map<number, Resolve<T>>();
  #rejects = new Map<number, Reject>();
  // Later waiters of the same key, as flat [resolve, reject, ...] pairs.
  #overflow = new Map<number, Array<Resolve<T> | Reject>>();

  /** Number of keys with at least one pending waiter. */
  get size(): number {
    return this.#resolves.size;
  }

  /** Whether `key` has a pending waiter. */
  has(key: number): boolean {
    return this.#resolves.has(key);
  }

  /** Keys with at least one pending waiter. */
  keys(): IterableIterator<number> {
    return this.#resolves.keys();
  }

  /** Number of pending waiters on `key`. */
  count(key: number): number {
    if (!this.#resolves.has(key)) return 0;
    const extra = this.#overflow.get(key);
    return extra === undefined ? 1 : 1 + extra.length / 2;
  }

  /** Add a waiter to `key`; returns true when it is the key's first. */
  add(key: number, resolve: Resolve<T>, reject: Reject): boolean {
    if (!this.#resolves.has(key)) {
      this.#resolves.set(key, resolve);
      this.#rejects.set(key, reject);
      return true;
    }
    const extra = this.#overflow.get(key);
    if (extra === undefined) this.#overflow.set(key, [resolve, reject]);
    else extra.push(resolve, reject);
    return false;
  }

  /**
   * Resolve every waiter on `key` with `value`, in the order they were added,
   * and forget the key. Returns false when the key had no waiter.
   */
  resolve(key: number, value: T): boolean {
    const first = this.#resolves.get(key);
    if (first === undefined) return false;
    const extra = this.#take(key);
    settle(first, value);
    if (extra !== undefined) {
      for (let i = 0; i < extra.length; i += 2) settle(extra[i] as Resolve<T>, value);
    }
    return true;
  }

  /**
   * Reject every waiter on `key`, each with a fresh reason from `reason()`,
   * and forget the key. Returns false when the key had no waiter.
   */
  reject(key: number, reason: () => unknown): boolean {
    const first = this.#rejects.get(key);
    if (first === undefined) return false;
    const extra = this.#take(key);
    settle(first, reason());
    if (extra !== undefined) {
      for (let i = 1; i < extra.length; i += 2) settle(extra[i] as Reject, reason());
    }
    return true;
  }

  /**
   * Remove the one waiter whose resolver is `resolve`, leaving it unsettled.
   * Returns true when that left `key` with no waiters, false when other
   * waiters remain or `resolve` was not pending on `key`.
   */
  remove(key: number, resolve: Resolve<T>): boolean {
    const first = this.#resolves.get(key);
    if (first === undefined) return false;
    const extra = this.#overflow.get(key);
    if (first === resolve) {
      if (extra === undefined) {
        this.#resolves.delete(key);
        this.#rejects.delete(key);
        return true;
      }
      // Promote the next waiter so the flat maps keep the key's first.
      this.#resolves.set(key, extra[0] as Resolve<T>);
      this.#rejects.set(key, extra[1] as Reject);
      extra.splice(0, 2);
      if (extra.length === 0) this.#overflow.delete(key);
      return false;
    }
    if (extra === undefined) return false;
    for (let i = 0; i < extra.length; i += 2) {
      if (extra[i] !== resolve) continue;
      extra.splice(i, 2);
      if (extra.length === 0) this.#overflow.delete(key);
      return false;
    }
    return false;
  }

  /** Forget `key` and return its overflow waiters, if any. */
  #take(key: number): Array<Resolve<T> | Reject> | undefined {
    this.#resolves.delete(key);
    this.#rejects.delete(key);
    const extra = this.#overflow.get(key);
    if (extra !== undefined) this.#overflow.delete(key);
    return extra;
  }
}

/** Run one waiter, reporting a throw instead of stranding the waiters after it. */
function settle<V>(waiter: (value: V) => void, value: V): void {
  try {
    waiter(value);
  } catch (error) {
    (globalThis as { reportError?: (error: unknown) => void }).reportError?.(error);
  }
}
