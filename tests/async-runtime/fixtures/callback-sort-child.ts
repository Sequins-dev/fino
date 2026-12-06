/**
 * Child realm fixture: an async `qsort` whose comparator is a JS callback.
 *
 * The sort runs on a blocking-pool thread, so every comparison blocks that
 * thread until this realm is scheduled to answer it. Returns the number of
 * comparisons and the busy steps other realms ran meanwhile.
 */
import { dlopen, FfiCallback, Pointer } from 'fino:ffi';
import { os } from 'fino:process';

const libc = dlopen(os === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
  qsort: { parameters: ['pointer', 'usize', 'usize', 'pointer'], result: 'void', async: true },
});

export default async function (
  shared: SharedArrayBuffer,
): Promise<{ comparisons: number; busySteps: number }> {
  const stats = new Int32Array(shared);
  let comparisons = 0;
  using compare = new FfiCallback(
    { parameters: ['pointer', 'pointer'], result: 'i32' },
    (a: ArrayBuffer, b: ArrayBuffer) => {
      comparisons++;
      return Pointer.readI32(a) - Pointer.readI32(b);
    },
  );
  // A fixed, shuffled input keeps the comparison count identical across runs.
  const values = new Int32Array(64);
  for (let i = 0; i < values.length; i++) values[i] = (i * 37) % values.length;
  const before = Atomics.load(stats, 0);
  await libc.symbols.qsort(
    Pointer.of(values.buffer),
    BigInt(values.length),
    4n,
    compare.pointer,
  );
  const busySteps = Atomics.load(stats, 0) - before;
  for (let i = 0; i < values.length; i++) {
    if (values[i] !== i) throw new Error('qsort did not sort');
  }
  return { comparisons, busySteps };
}
