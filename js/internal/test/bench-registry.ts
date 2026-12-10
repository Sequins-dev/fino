/**
 * internal:test/bench-registry — internal benchmark suite registry and reset hook.
 *
 * Holds the process-local benchmark registrations used by `fino:bench`
 * (`js/test/bench.ts`) so unit tests can reset registrations via an `internal:*`
 * module without exposing `_resetBenchmarksForTest` on the public benchmark API.
 *
 * @internal
 */

export interface RegisteredBenchmark<TGroup = unknown> {
  name: string;
  fn: (group: TGroup) => void;
}

const benches: RegisteredBenchmark<any>[] = [];

/** Append a benchmark suite to the Realm-local registry. */
export function registerBenchmark<TGroup>(name: string, fn: (group: TGroup) => void): void {
  benches.push({ name, fn });
}

/** Return the currently registered benchmark suites in registration order. */
export function registeredBenchmarks<TGroup>(): readonly RegisteredBenchmark<TGroup>[] {
  return benches as readonly RegisteredBenchmark<TGroup>[];
}

/** Clear the Realm-local benchmark registry for isolated unit tests. */
export function resetBenchmarksForTest(): void {
  benches.length = 0;
}
