/**
 * internal:shared-flight — keyed single-flight coalescing built on `SharedOperation`.
 *
 * Shares one in-progress operation between concurrent callers asking for the
 * same key. Each caller may bring its own abort signal: one caller's abort
 * rejects only its own wait, while the shared operation is aborted and
 * forgotten once every waiter has aborted. A caller without a signal pins the
 * operation until it settles. By default settled flights are forgotten so
 * later callers start fresh work; pass `{ cache: true }` to retain successful
 * values per key while still retrying failures and abandoned runs.
 *
 * @internal
 */
import { SharedOperation, type AbortSource, type SharedOperationOptions } from './abort.ts';

export { SharedOperation, type SharedOperationOptions };

/** Options for `SharedFlights`. */
export interface SharedFlightsOptions {
  /** Keep successful results per key for later `run()` calls. Defaults to `false`. */
  cache?: boolean;
}

/** In-progress (and optionally cached) operations keyed by what they produce. */
export class SharedFlights<V, K = string> {
  readonly #cache: boolean;
  #flights = new Map<K, SharedOperation<V>>();

  constructor(options: SharedFlightsOptions = {}) {
    this.#cache = options.cache ?? false;
  }

  /** Number of active (in-flight or cached) operations currently tracked. */
  get size(): number {
    return this.#flights.size;
  }

  /**
   * Join the operation for `key`, starting it with `start` when none is in
   * progress (or cached, when `cache: true`). `start` receives a signal that
   * aborts once every waiter has aborted. An already-aborted `signal` rejects
   * without starting or joining anything.
   */
  run(key: K, start: (signal: AbortSignal) => Promise<V>, signal?: AbortSource | null): Promise<V> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    let op = this.#flights.get(key);
    if (op === undefined) {
      const created = new SharedOperation<V>({
        cache: this.#cache,
        onIdle: () => {
          if (this.#flights.get(key) === created) this.#flights.delete(key);
        },
      });
      this.#flights.set(key, created);
      op = created;
    }
    return op.join(signal, start);
  }
}
