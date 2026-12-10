/**
 * internal:io/file — direct filesystem descriptor and path operations.
 *
 * Production binds libc on the calling reactor. Simulations replace this
 * module so inherited filesystem modules cannot reach the host. See
 * `internal:io/denied`.
 *
 * @internal
 */
import { dlopen } from 'fino:ffi';
import { LIBC, errnoFn } from 'internal:io/platform';

/** Filesystem libc symbols; failures report through errno. @internal */
export const lib = dlopen(LIBC, {
  open: {
    parameters: ['buffer', 'i32', 'i32'],
    result: 'i32',
  },
  close: {
    parameters: ['i32'],
    result: 'i32',
  },
  stat: {
    parameters: ['buffer', 'buffer'],
    result: 'i32',
  },
  lstat: {
    parameters: ['buffer', 'buffer'],
    result: 'i32',
  },
  fstat: {
    parameters: ['i32', 'buffer'],
    result: 'i32',
  },
  opendir: {
    parameters: ['buffer'],
    result: 'pointer',
  },
  readdir: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  closedir: {
    parameters: ['pointer'],
    result: 'i32',
  },
  mkdir: {
    parameters: ['buffer', 'u32'],
    result: 'i32',
  },
  rmdir: {
    parameters: ['buffer'],
    result: 'i32',
  },
  unlink: {
    parameters: ['buffer'],
    result: 'i32',
  },
  rename: {
    parameters: ['buffer', 'buffer'],
    result: 'i32',
  },
  readlink: {
    parameters: ['buffer', 'buffer', 'usize'],
    result: 'isize',
  },
  symlink: {
    parameters: ['buffer', 'buffer'],
    result: 'i32',
  },
  realpath: {
    parameters: ['buffer', 'buffer'],
    result: 'pointer',
  },
  fchmod: {
    parameters: ['i32', 'u32'],
    result: 'i32',
  },
  read: {
    parameters: ['i32', 'buffer', 'usize'],
    result: 'isize',
  },
  write: {
    parameters: ['i32', 'buffer', 'usize'],
    result: 'isize',
  },
  lseek: {
    parameters: ['i32', 'i64', 'i32'],
    result: 'i64',
  },
  pread: {
    parameters: ['i32', 'buffer', 'usize', 'i64'],
    result: 'isize',
  },
  pwrite: {
    parameters: ['i32', 'buffer', 'usize', 'i64'],
    result: 'isize',
  },
  fsync: {
    parameters: ['i32'],
    result: 'i32',
  },
  ftruncate: {
    parameters: ['i32', 'i64'],
    result: 'i32',
  },
  flock: {
    parameters: ['i32', 'i32'],
    result: 'i32',
  },
  [errnoFn]: {
    parameters: [],
    result: 'pointer',
  },
  chmod: {
    parameters: ['buffer', 'u32'],
    result: 'i32',
  },
  chown: {
    parameters: ['buffer', 'i32', 'i32'],
    result: 'i32',
  },
  lchown: {
    parameters: ['buffer', 'i32', 'i32'],
    result: 'i32',
  },
  utimes: {
    parameters: ['buffer', 'buffer'],
    result: 'i32',
  },
  truncate: {
    parameters: ['buffer', 'i64'],
    result: 'i32',
  },
  link: {
    parameters: ['buffer', 'buffer'],
    result: 'i32',
  },
  access: {
    parameters: ['buffer', 'i32'],
    result: 'i32',
  },
  // Directory-relative calls; openat's mode is variadic after three fixed arguments.
  openat: {
    parameters: ['i32', 'buffer', 'i32', 'u32'],
    result: 'i32',
    variadic: 3,
  },
  mkdirat: {
    parameters: ['i32', 'buffer', 'u32'],
    result: 'i32',
  },
  unlinkat: {
    parameters: ['i32', 'buffer', 'i32'],
    result: 'i32',
  },
  fstatat: {
    parameters: ['i32', 'buffer', 'buffer', 'i32'],
    result: 'i32',
  },
  readlinkat: {
    parameters: ['i32', 'buffer', 'buffer', 'usize'],
    result: 'isize',
  },
  renameat: {
    parameters: ['i32', 'buffer', 'i32', 'buffer'],
    result: 'i32',
  },
  symlinkat: {
    parameters: ['buffer', 'i32', 'buffer'],
    result: 'i32',
  },
  fdopendir: {
    parameters: ['i32'],
    result: 'pointer',
  },
});
