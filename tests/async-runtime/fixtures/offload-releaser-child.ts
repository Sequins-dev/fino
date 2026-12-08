/**
 * Child realm fixture: waits on timers, which only a reactor thread can run,
 * until a sibling's offloaded call is running, then releases it.
 */
export default async function (shared: SharedArrayBuffer): Promise<string> {
  const flags = new Int32Array(shared);
  while (Atomics.load(flags, 1) === 0) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  Atomics.store(flags, 0, 1);
  Atomics.notify(flags, 0);
  return 'released';
}
