/**
 * Share one in-progress operation between concurrent callers asking for the
 * same key.
 *
 * Each caller may bring its own abort signal. A caller's abort rejects only
 * its own wait; the shared operation is aborted, and forgotten, once every
 * caller with a signal waiting on it has aborted. A caller without a signal
 * keeps the operation alive until it settles. A forgotten flight is never
 * joined again, so the next caller for that key starts a fresh operation
 * instead of inheriting an abort it did not ask for.
 *
 * @module
 */

interface Flight<V> {
  promise: Promise<V>;
  controller: AbortController;
  waiters: number;
}

/** In-progress operations keyed by what they produce. */
export class SharedFlights<V> {
  #flights = new Map<string, Flight<V>>();

  /** The number of operations in progress. */
  get size(): number {
    return this.#flights.size;
  }

  /**
   * Join the operation for `key`, starting it with `start` when none is in
   * progress. `start` receives a signal that aborts once every waiter has
   * aborted. An already-aborted `signal` rejects without starting or joining
   * anything.
   */
  run(key: string, start: (signal: AbortSignal) => Promise<V>, signal?: AbortSignal): Promise<V> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    let flight = this.#flights.get(key);
    if (flight === undefined) {
      const controller = new AbortController();
      const created: Flight<V> = {
        promise: Promise.resolve()
          .then(() => start(controller.signal))
          .finally(() => this.#forget(key, created)),
        controller,
        waiters: 0,
      };
      // Every waiter may have aborted before it settles; nobody else observes it.
      created.promise.catch(() => {});
      this.#flights.set(key, created);
      flight = created;
    }
    return this.#join(key, flight, signal);
  }

  #join(key: string, flight: Flight<V>, signal: AbortSignal | undefined): Promise<V> {
    flight.waiters++;
    if (signal === undefined) return flight.promise;
    return new Promise<V>((resolve, reject) => {
      const onAbort = () => {
        flight.waiters--;
        if (flight.waiters === 0) {
          this.#forget(key, flight);
          flight.controller.abort(signal.reason);
        }
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      flight.promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort);
          resolve(value);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
  }

  #forget(key: string, flight: Flight<V>): void {
    if (this.#flights.get(key) === flight) this.#flights.delete(key);
  }
}
