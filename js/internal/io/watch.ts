/**
 * internal:io/watch — direct inotify operations for Linux file watching.
 *
 * `lib` is `null` on macOS, where file watching uses kqueue vnode readiness.
 * Simulations replace this module; see `internal:io/denied`.
 *
 * @internal
 */
import { dlopen } from 'fino:ffi';
import { LIBC, errnoFn } from 'internal:io/platform';
import { os } from 'internal:process';

function bind() {
  return dlopen(LIBC, {
    inotify_init1: {
      parameters: ['i32'],
      result: 'i32',
    },
    inotify_add_watch: {
      parameters: ['i32', 'buffer', 'u32'],
      result: 'i32',
    },
    inotify_rm_watch: {
      parameters: ['i32', 'i32'],
      result: 'i32',
    },
    read: {
      parameters: ['i32', 'buffer', 'usize'],
      result: 'isize',
    },
    close: {
      parameters: ['i32'],
      result: 'i32',
    },
    [errnoFn]: {
      parameters: [],
      result: 'pointer',
    },
  });
}

/** inotify libc symbols, or `null` where the platform does not use inotify. @internal */
export const lib = os === 'darwin' ? null : bind();
