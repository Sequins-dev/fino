/**
 * Child realm fixture: an offloaded call that blocks until a sibling Realm
 * releases it. `flags[1]` announces that the call is running; the sibling sets
 * `flags[0]` in reply. Returns what `Atomics.wait` reported.
 */
import { offload } from 'internal:runtime/loop';

export default function (shared: SharedArrayBuffer): Promise<string> {
  const flags = new Int32Array(shared);
  return offload(() => {
    Atomics.store(flags, 1, 1);
    return Atomics.wait(flags, 0, 0, 10_000);
  });
}
