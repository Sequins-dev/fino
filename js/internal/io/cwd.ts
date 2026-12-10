/**
 * internal:io/cwd — direct working-directory observation and validation.
 *
 * Simulations replace this module with a fixed virtual root; see
 * `internal:io/denied`.
 *
 * @internal
 */
import { dlopen } from 'fino:ffi';
import { LIBC } from 'internal:io/platform';

/** Working-directory libc symbols. @internal */
export const lib = dlopen(LIBC, {
  getcwd: {
    parameters: ['buffer', 'usize'],
    result: 'pointer',
  },
  realpath: {
    parameters: ['buffer', 'buffer'],
    result: 'pointer',
  },
  opendir: {
    parameters: ['buffer'],
    result: 'pointer',
  },
  closedir: {
    parameters: ['pointer'],
    result: 'i32',
  },
});
