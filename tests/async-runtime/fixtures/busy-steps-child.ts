/**
 * Child realm fixture: CPU-bound work split into short event-loop steps.
 *
 * Each step busy-waits about a millisecond, counts itself in `stats[0]`, then
 * yields to a timer so the reactor sees a step boundary. It runs until the
 * parent sets `stats[1]`.
 */
export default async function (shared: SharedArrayBuffer): Promise<number> {
  const stats = new Int32Array(shared);
  let steps = 0;
  while (Atomics.load(stats, 1) === 0) {
    const until = performance.now() + 1;
    while (performance.now() < until) {
      // Busy: this realm holds its worker for the whole step.
    }
    steps++;
    Atomics.add(stats, 0, 1);
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return steps;
}
