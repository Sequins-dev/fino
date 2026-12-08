/**
 * Child realm fixture: an offloaded call that blocks until its Realm is
 * force-terminated. `flags[0]` announces that the call is running.
 */
import { offload } from 'internal:runtime/loop';

export default function (shared: SharedArrayBuffer): Promise<string> {
  const flags = new Int32Array(shared);
  return offload(() => {
    Atomics.store(flags, 0, 1);
    return Atomics.wait(flags, 1, 0, 30_000);
  });
}
