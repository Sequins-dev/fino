/**
 * internal:io/socket — direct socket operations and host interface enumeration.
 *
 * Calls borrow the caller's buffers and run on its current reactor.
 * Simulations replace this module; see `internal:io/denied`.
 *
 * @internal
 */
import { dlopen, type NativeSymbolMap } from 'fino:ffi';
import { os } from 'internal:process';
import { LIBC, errnoFn } from 'internal:io/platform';

const isDarwin = os === 'darwin';
const isLinux = os === 'linux';
const _defs: NativeSymbolMap = {
  socket: {
    parameters: ['i32', 'i32', 'i32'],
    result: 'i32',
  },
  bind: {
    parameters: ['i32', 'buffer', 'u32'],
    result: 'i32',
  },
  getsockname: {
    parameters: ['i32', 'buffer', 'buffer'],
    result: 'i32',
  },
  connect: {
    parameters: ['i32', 'buffer', 'u32'],
    result: 'i32',
  },
  listen: {
    parameters: ['i32', 'i32'],
    result: 'i32',
  },
  accept: {
    parameters: ['i32', 'buffer', 'buffer'],
    result: 'i32',
  },
  send: {
    parameters: ['i32', 'buffer', 'usize', 'i32'],
    result: 'isize',
  },
  recv: {
    parameters: ['i32', 'buffer', 'usize', 'i32'],
    result: 'isize',
  },
  sendto: {
    parameters: ['i32', 'buffer', 'usize', 'i32', 'buffer', 'u32'],
    result: 'isize',
  },
  recvfrom: {
    parameters: ['i32', 'buffer', 'usize', 'i32', 'buffer', 'buffer'],
    result: 'isize',
  },
  sendmsg: {
    parameters: ['i32', 'buffer', 'i32'],
    result: 'isize',
  },
  recvmsg: {
    parameters: ['i32', 'buffer', 'i32'],
    result: 'isize',
  },
  setsockopt: {
    parameters: ['i32', 'i32', 'i32', 'buffer', 'u32'],
    result: 'i32',
  },
  getsockopt: {
    parameters: ['i32', 'i32', 'i32', 'buffer', 'buffer'],
    result: 'i32',
  },
  shutdown: {
    parameters: ['i32', 'i32'],
    result: 'i32',
  },
  close: {
    parameters: ['i32'],
    result: 'i32',
  },
  unlink: {
    parameters: ['buffer'],
    result: 'i32',
  },
  fcntl: {
    parameters: ['i32', 'i32', 'i32'],
    result: 'i32',
    variadic: 2,
  },
  inet_pton: {
    parameters: ['i32', 'buffer', 'buffer'],
    result: 'i32',
  },
  inet_ntop: {
    parameters: ['i32', 'buffer', 'buffer', 'u32'],
    result: 'pointer',
  },
  if_nameindex: {
    parameters: [],
    result: 'pointer',
  },
  if_freenameindex: {
    parameters: ['pointer'],
    result: 'void',
  },
  if_nametoindex: {
    parameters: ['buffer'],
    result: 'u32',
  },
  getifaddrs: {
    parameters: ['buffer'],
    result: 'i32',
  },
  freeifaddrs: {
    parameters: ['pointer'],
    result: 'void',
  },
  [errnoFn]: {
    parameters: [],
    result: 'pointer',
  },
};
// accept4 is Linux-only (sets SOCK_NONBLOCK atomically on the accepted socket)
if (isLinux) {
  _defs.accept4 = {
    parameters: ['i32', 'buffer', 'buffer', 'i32'],
    result: 'i32',
  };
  _defs.sendmmsg = {
    parameters: ['i32', 'buffer', 'u32', 'i32'],
    result: 'i32',
  };
  _defs.recvmmsg = {
    parameters: ['i32', 'buffer', 'u32', 'i32', 'buffer'],
    result: 'i32',
  };
}
if (isDarwin) {
  _defs.sendmsg_x = {
    parameters: ['i32', 'buffer', 'u32', 'i32'],
    result: 'i32',
  };
  _defs.recvmsg_x = {
    parameters: ['i32', 'buffer', 'u32', 'i32'],
    result: 'i32',
  };
}
/** Socket libc symbols; failures report through errno. @internal */
export const lib = dlopen(LIBC, _defs);
