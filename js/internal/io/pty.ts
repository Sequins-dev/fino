/**
 * internal:io/pty — pseudo-terminal allocation for the terminal test driver.
 *
 * Simulations replace this module; see `internal:io/denied`.
 *
 * @internal
 */
import { dlopen } from 'fino:ffi';
import { LIBC, errnoFn } from 'internal:io/platform';

/** Pseudo-terminal libc symbols; failures report through errno. @internal */
export const lib = dlopen(LIBC, {
  posix_openpt: { parameters: ['i32'], result: 'i32' },
  tcdrain: { parameters: ['i32'], result: 'i32', async: true },
  grantpt: { parameters: ['i32'], result: 'i32' },
  unlockpt: { parameters: ['i32'], result: 'i32' },
  ptsname_r: { parameters: ['i32', 'buffer', 'usize'], result: 'i32' },
  open: { parameters: ['buffer', 'i32', 'i32'], result: 'i32', variadic: 2 },
  // ioctl is variadic; the trailing argument must use the variadic ABI.
  ioctl: { parameters: ['i32', 'u64', 'buffer'], result: 'i32', variadic: 2 },
  poll: { parameters: ['buffer', 'usize', 'i32'], result: 'i32' },
  [errnoFn]: { parameters: [], result: 'pointer' },
});
