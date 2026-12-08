/**
 * internal:map-concurrent — bounded concurrent map with ordered results.
 *
 * `mapConcurrent()` replaces hand-rolled worker pools: it runs an async
 * function over a list with at most `concurrency` calls in flight and resolves
 * with results in input order, independent of completion order. Items start in
 * index order, so a deterministic function gives a reproducible start sequence.
 *
 * Failure is fail-fast but not abandonment: after the first rejection (or a
 * caller abort) no new item starts, the per-call signal handed to `fn` aborts
 * so cooperative work can stop, calls already running settle, and only then
 * does the returned promise reject with that first reason. No work is left
 * running behind a rejected promise. Callers that want
 * per-item outcomes should catch inside `fn` and return a result value.
 *
 * Use `ConcurrentTaskChannel` instead when items arrive over time, need
 * readiness dependencies, or should stream out as they complete.
 *
 * ```ts no_run
 * import { mapConcurrent } from 'internal:map-concurrent';
 *
 * const sizes = await mapConcurrent(urls, 4, async (url) => {
 *   const response = await fetch(url);
 *   return (await response.arrayBuffer()).byteLength;
 * });
 * ```
 *
 * @internal
 */

/** Options for `mapConcurrent()`. @internal */
export interface MapConcurrentOptions {
  /** Stops admitting new items; the call rejects with the signal's reason once running calls settle. */
  signal?: AbortSignal | null | undefined;
}

/**
 * Map `items` through `fn` with at most `concurrency` calls in flight.
 *
 * `fn` receives each item, its index, and a signal that aborts when the caller's
 * `options.signal` aborts or another call fails, so long-running work can stop
 * early instead of running to completion behind a rejected map. Resolves with
 * an array of results in input order. `concurrency` must be a positive integer
 * or `Infinity` (`RangeError` otherwise). See the module documentation for
 * failure and abort semantics.
 *
 * @internal
 */
export async function mapConcurrent<T, R>(
  items: Iterable<T>,
  concurrency: number,
  fn: (item: T, index: number, signal: AbortSignal) => R | PromiseLike<R>,
  options: MapConcurrentOptions = {},
): Promise<R[]> {
  if (concurrency !== Infinity && (!Number.isSafeInteger(concurrency) || concurrency < 1))
    throw new RangeError('concurrency must be a positive integer or Infinity');
  const list = Array.from(items);
  const results = new Array<R>(list.length);
  const callerSignal = options.signal ?? null;
  const failed = new AbortController();
  const signal =
    callerSignal === null ? failed.signal : AbortSignal.any([callerSignal, failed.signal]);
  let next = 0;
  let failure: { reason: unknown } | null = null;
  const worker = async (): Promise<void> => {
    while (failure === null && next < list.length) {
      if (callerSignal?.aborted) {
        failure = { reason: callerSignal.reason };
        return;
      }
      const index = next++;
      try {
        results[index] = await fn(list[index]!, index, signal);
      } catch (reason) {
        if (failure === null) {
          failure = { reason };
          failed.abort(reason);
        }
      }
    }
  };
  const workers = Math.min(concurrency, list.length);
  await Promise.all(Array.from({ length: workers }, worker));
  if (failure !== null) throw (failure as { reason: unknown }).reason;
  return results;
}
