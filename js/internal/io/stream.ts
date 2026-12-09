/**
 * internal:io/stream — direct descriptor byte transfer for stream endpoints.
 *
 * Calls borrow the caller's buffer and run on its current reactor. Simulations
 * replace this module; see `internal:io/denied`.
 *
 * @internal
 */
import { dlopen } from 'fino:ffi';
import { LIBC, errnoFn } from 'internal:io/platform';

/** Stream descriptor libc symbols; failures report through errno. @internal */
export const lib = dlopen(LIBC, {
  fstat: { parameters: ['i32', 'buffer'], result: 'i32' },
  read: {
    parameters: ['i32', 'buffer', 'i32'],
    result: 'i32',
  },
  write: {
    parameters: ['i32', 'buffer', 'i32'],
    result: 'i32',
  },
  writev: {
    parameters: ['i32', 'buffer', 'i32'],
    result: 'i32',
  },
  fcntl: {
    parameters: ['i32', 'i32', 'i32'],
    result: 'i32',
  },
  [errnoFn]: {
    parameters: [],
    result: 'pointer',
  },
});
