/**
 * internal:io/process — the current process's identity, metadata, and pipes.
 *
 * `info` carries the launch arguments, environment, and executable path that
 * `fino:process` exposes. Simulations replace this module with fixed virtual
 * values and fail-closed operations; see `internal:io/denied`.
 *
 * @internal
 */
import { dlopen } from 'fino:ffi';
import { os, arch, args, env, execPath } from 'internal:process';
import { LIBC } from 'internal:io/platform';

/** Launch metadata observed by `fino:process`. @internal */
export const info = { os, arch, args, env, execPath };

/** Process identity, exit, pipe, and resource-usage symbols. @internal */
export const lib = dlopen(LIBC, {
  getpid: {
    parameters: [],
    result: 'i32',
  },
  getppid: {
    parameters: [],
    result: 'i32',
  },
  _exit: {
    parameters: ['i32'],
    result: 'void',
  },
  pipe: {
    parameters: ['buffer'],
    result: 'i32',
  },
  fcntl: {
    parameters: ['i32', 'i32', 'i32'],
    result: 'i32',
  },
  getrusage: {
    parameters: ['i32', 'buffer'],
    result: 'i32',
  },
});
/** Linux `pipe2`, or `null` where it is unavailable. @internal */
export const pipe2Lib =
  os === 'linux'
    ? dlopen(LIBC, {
        pipe2: {
          parameters: ['buffer', 'i32'],
          result: 'i32',
        },
      })
    : null;
