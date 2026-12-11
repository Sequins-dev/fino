/**
 * internal:net/raw-socket — POSIX socket syscall wrappers, sockaddr/msghdr
 * marshaling, UDP batch send/recv, and the `RawSocket` fd value wrapper.
 *
 * This module owns all `fino:ffi` / `internal:io/socket` descriptor primitives
 * so `fino:net/socket` stays focused on the high-level `Socket` / `Server` /
 * `connectTcp` abstractions while re-exporting the procedural syscall helpers
 * for backwards compatibility.
 *
 * @internal
 */
import { Pointer } from 'fino:ffi';
import { cstr, readCStr, writeBufferPtr } from 'internal:ffi/marshal';
import { lib as socketLib } from 'internal:io/socket';
import { readErrno } from 'internal:io/platform';
import { os } from 'internal:process';
import { encodeUtf8, decodeUtf8 } from 'internal:encoding';
import { formatIPv6, parseIpv6 } from './address.ts';
import * as loop from '../runtime/loop.ts';
// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
/**
 * IPv4 socket address.
 *
 * Used with TCP and UDP helpers. `ip` must be a numeric IPv4 literal accepted
 * by `inet_pton`; hostnames are not resolved here.
 *
 * ```ts no_run
 * const addr: IPv4Address = { family: 'ipv4', ip: '127.0.0.1', port: 8080 };
 * ```
 */
export interface IPv4Address {
  /** Literal IPv4 family tag.
   *
   * ```ts no_run
   * if (addr.family === 'ipv4') console.log(addr.ip);
   * ```
   */
  family: 'ipv4';
  /** Numeric IPv4 address string.
   *
   * ```ts no_run
   * const addr = { family: 'ipv4', ip: '0.0.0.0', port: 3000 } as const;
   * ```
   */
  ip: string;
  /** TCP or UDP port number; encoded as an unsigned 16-bit network-order field.
   *
   * ```ts no_run
   * console.log(addr.port);
   * ```
   */
  port: number;
}
/**
 * IPv6 socket address.
 *
 * `ip` must be a numeric IPv6 literal. Scope IDs are not represented in this
 * public shape through optional `scopeId`.
 *
 * ```ts no_run
 * const addr: IPv6Address = { family: 'ipv6', ip: '::1', port: 8080 };
 * ```
 */
export interface IPv6Address {
  /** Literal IPv6 family tag.
   *
   * ```ts no_run
   * if (addr.family === 'ipv6') console.log(addr.ip);
   * ```
   */
  family: 'ipv6';
  /** Numeric IPv6 address string.
   *
   * ```ts no_run
   * const loopback = { family: 'ipv6', ip: '::1', port: 3000 } as const;
   * ```
   */
  ip: string;
  /** TCP or UDP port number.
   *
   * ```ts no_run
   * console.log(addr.port);
   * ```
   */
  port: number;
  /** IPv6 scope ID for link-local and interface-scoped addresses.
   *
   * ```ts no_run
   * const addr: IPv6Address = { family: 'ipv6', ip: 'fe80::1', port: 5353, scopeId: 4 };
   * ```
   */
  scopeId?: number;
}
/**
 * Unix domain socket address.
 *
 * Paths must fit the platform `sockaddr_un` limit after UTF-8 encoding and a
 * trailing NUL byte. `Socket.listen()` unlinks stale paths before binding.
 *
 * ```ts no_run
 * const addr: UnixAddress = { family: 'unix', path: '/tmp/fino.sock' };
 * ```
 */
export interface UnixAddress {
  /** Literal Unix-domain family tag.
   *
   * ```ts no_run
   * if (addr.family === 'unix') console.log(addr.path);
   * ```
   */
  family: 'unix';
  /** Filesystem path for the socket node.
   *
   * ```ts no_run
   * const addr = { family: 'unix', path: '/tmp/app.sock' } as const;
   * ```
   */
  path: string;
}
/**
 * Supported socket address shapes accepted by high-level and low-level APIs.
 *
 * ```ts no_run
 * const addr: Address = { family: 'ipv4', ip: '127.0.0.1', port: 80 };
 * ```
 */
export type Address = IPv4Address | IPv6Address | UnixAddress;
/**
 * Address returned when the native family is not recognized by this module.
 *
 * This can appear when decoding a kernel-filled sockaddr with an address family
 * this module does not support.
 *
 * ```ts no_run
 * const decoded = decodeAddr(raw);
 * if (decoded.family.startsWith('unknown')) console.log(decoded.family);
 * ```
 */
export interface UnknownAddress {
  /** String form such as `unknown(123)`.
   *
   * ```ts no_run
   * console.log(addr.family);
   * ```
   */
  family: string;
}
/**
 * Network interface metadata returned by `networkInterfaces()`.
 *
 * The `index` value is the kernel interface index used by IPv6 scoped
 * multicast APIs and link-local socket addresses.
 *
 * ```ts no_run
 * const interfaces = networkInterfaces();
 * console.log(interfaces[0]?.index, interfaces[0]?.name);
 * ```
 */
export interface NetworkInterface {
  /** Kernel interface index. */
  index: number;
  /** Interface name such as `lo0` or `en0`. */
  name: string;
  /** Native interface flags, when supplied by callers or future platform helpers. */
  flags?: number;
  /** Whether the interface is marked up, when flags are available. */
  up?: boolean;
  /** Whether the interface is marked loopback, when flags are available. */
  loopback?: boolean;
  /** Whether the interface supports multicast, when flags are available. */
  multicast?: boolean;
  /** IPv4 and IPv6 addresses assigned to the interface, when supplied. */
  addresses?: Address[];
  /** Netmasks corresponding to `addresses`, when supplied. */
  netmasks?: Address[];
}
const isDarwin = os === 'darwin';
const isLinux = os === 'linux';
type SocketSyscall = (...args: any[]) => any;
interface SocketLib {
  symbols: {
    socket: SocketSyscall;
    bind: SocketSyscall;
    getsockname: SocketSyscall;
    connect: SocketSyscall;
    listen: SocketSyscall;
    accept: SocketSyscall;
    accept4?: SocketSyscall;
    send: SocketSyscall;
    recv: SocketSyscall;
    sendto: SocketSyscall;
    recvfrom: SocketSyscall;
    sendmsg: SocketSyscall;
    recvmsg: SocketSyscall;
    sendmmsg?: SocketSyscall;
    recvmmsg?: SocketSyscall;
    sendmsg_x?: SocketSyscall;
    recvmsg_x?: SocketSyscall;
    setsockopt: SocketSyscall;
    getsockopt: SocketSyscall;
    shutdown: SocketSyscall;
    close: SocketSyscall;
    fcntl: SocketSyscall;
    unlink: SocketSyscall;
    inet_pton: SocketSyscall;
    inet_ntop: SocketSyscall;
    if_nametoindex: SocketSyscall;
    if_nameindex: SocketSyscall;
    if_freenameindex: SocketSyscall;
    getifaddrs?: SocketSyscall;
    freeifaddrs?: SocketSyscall;
    [name: string]: SocketSyscall | undefined;
  };
}
const lib = socketLib as unknown as SocketLib;
function getErrno(): number {
  return readErrno(lib);
}
// Native datagram ancillary-data layouts on supported 64-bit platforms.
const IOVEC_SIZE = 16;
const IOVEC_BASE = 0;
const IOVEC_LEN = 8;
const MSGHDR_SIZE = isDarwin ? 48 : 56;
const MSG_NAME = 0;
const MSG_NAMELEN = 8;
const MSG_IOV = 16;
const MSG_IOVLEN = 24;
const MSG_CONTROL = 32;
const MSG_CONTROLLEN = 40;
const MSG_FLAGS = isDarwin ? 44 : 48;
const CMSG_LEN = 0;
const CMSG_LEVEL = isDarwin ? 4 : 8;
const CMSG_TYPE = isDarwin ? 8 : 12;
const CMSG_DATA = isDarwin ? 12 : 16;
const CMSG_SPACE = 32;
const CMSG_SPACE_PACKET_INFO = 128;
const CMSG_DATA_LEN = 4;
const MSGHDR_X_SIZE = 56;
const MSGHDR_X_DATALEN = 48;
const MMSGHDR_SIZE = 64;
const MMSG_HDR = 0;
const MMSG_LEN = MSGHDR_SIZE;
function writePtrValue(
  view: DataView,
  offset: number,
  value: ArrayBuffer | ArrayBufferView | bigint | null,
): void {
  writeBufferPtr(view, offset, value);
}
function writeSize(view: DataView, offset: number, value: number): void {
  if (isDarwin) view.setUint32(offset, value, true);
  else view.setBigUint64(offset, BigInt(value), true);
}
function readSize(view: DataView, offset: number): number {
  return isDarwin ? view.getUint32(offset, true) : Number(view.getBigUint64(offset, true));
}
// ---------------------------------------------------------------------------
// Constants — platform-specific where they differ
// ---------------------------------------------------------------------------
/** IPv4 address family constant.
 *
 * ```ts no_run
 * const fd = socket(AF_INET, SOCK_STREAM, 0);
 * ```
 */
export const AF_INET = 2;
/** IPv6 address family constant.
 *
 * ```ts no_run
 * const fd = socket(AF_INET6, SOCK_STREAM, 0);
 * ```
 */
export const AF_INET6 = isDarwin ? 30 : 10;
/** Unix domain socket address family constant.
 *
 * ```ts no_run
 * const fd = socket(AF_UNIX, SOCK_STREAM, 0);
 * ```
 */
export const AF_UNIX = 1;
/** Stream socket type, typically TCP.
 *
 * ```ts no_run
 * const fd = socket(AF_INET, SOCK_STREAM, 0);
 * ```
 */
export const SOCK_STREAM = 1;
/** Datagram socket type, typically UDP.
 *
 * ```ts no_run
 * const fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
 * ```
 */
export const SOCK_DGRAM = 2;
// Linux-only: OR into socket type to set non-blocking at creation time
/** Linux socket type flag for atomic non-blocking creation; zero elsewhere.
 *
 * ```ts no_run
 * const type = SOCK_STREAM | SOCK_NONBLOCK;
 * ```
 */
export const SOCK_NONBLOCK = isLinux ? 2048 : 0;
// Linux SOCK_CLOEXEC. Accepted sockets must not leak into spawned processes.
const SOCK_CLOEXEC = 524288;
/** TCP protocol number.
 *
 * ```ts no_run
 * const fd = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
 * ```
 */
export const IPPROTO_TCP = 6;
/** IPv4 option level used with setsockopt. */
export const IPPROTO_IP = 0;
/** IPv6 option level used with setsockopt. */
export const IPPROTO_IPV6 = isDarwin ? 41 : 41;
/** UDP protocol number.
 *
 * ```ts no_run
 * const fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
 * ```
 */
export const IPPROTO_UDP = 17;
/** Socket option level for `setsockopt` and `getsockopt`.
 *
 * ```ts no_run
 * setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, true);
 * ```
 */
export const SOL_SOCKET = isDarwin ? 65535 : 1;
/** Allow reusing a recently-bound local address.
 *
 * ```ts no_run
 * setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, true);
 * ```
 */
export const SO_REUSEADDR = isDarwin ? 4 : 2;
/** Allow multiple listeners to share a local address where supported.
 *
 * ```ts no_run
 * setsockopt(fd, SOL_SOCKET, SO_REUSEPORT, true);
 * ```
 */
export const SO_REUSEPORT = isDarwin ? 512 : 15;
/** Enable TCP keepalive probes.
 *
 * ```ts no_run
 * setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, true);
 * ```
 */
export const SO_KEEPALIVE = isDarwin ? 8 : 9;
/** Receive buffer size socket option. */
export const SO_RCVBUF = isDarwin ? 4098 : 8;
/** Send buffer size socket option. */
export const SO_SNDBUF = isDarwin ? 4097 : 7;
/** Socket option used to read pending connection errors.
 *
 * ```ts no_run
 * const errno = new DataView(getsockopt(fd, SOL_SOCKET, SO_ERROR)).getInt32(0, true);
 * ```
 */
export const SO_ERROR = isDarwin ? 4103 : 4;
/** TCP option level used with `setsockopt`.
 *
 * ```ts no_run
 * setsockopt(fd, IPPROTO_TCP_LEVEL, TCP_NODELAY, true);
 * ```
 */
export const IPPROTO_TCP_LEVEL = 6;
/** Disable Nagle's algorithm for TCP sockets.
 *
 * ```ts no_run
 * setsockopt(fd, IPPROTO_TCP_LEVEL, TCP_NODELAY, true);
 * ```
 */
export const TCP_NODELAY = 1;
/** IPv4 unicast TTL option. */
export const IP_TTL = isDarwin ? 4 : 2;
/** Join an IPv4 multicast group with `setsockopt(IPPROTO_IP, IP_ADD_MEMBERSHIP, ...)`. */
export const IP_ADD_MEMBERSHIP = isDarwin ? 12 : 35;
/** Leave an IPv4 multicast group. */
export const IP_DROP_MEMBERSHIP = isDarwin ? 13 : 36;
/** Select the IPv4 multicast outbound interface. */
export const IP_MULTICAST_IF = isDarwin ? 9 : 32;
/** Set IPv4 multicast packet TTL. */
export const IP_MULTICAST_TTL = isDarwin ? 10 : 33;
/** Enable or disable IPv4 multicast loopback. */
export const IP_MULTICAST_LOOP = isDarwin ? 11 : 34;
/** IPv4 type-of-service / traffic-class option. */
export const IP_TOS = isDarwin ? 3 : 1;
/** IPv4 receive type-of-service ancillary-data option. */
export const IP_RECVTOS = isDarwin ? 27 : 13;
/** IPv4 receive packet-info ancillary-data option. */
export const IP_PKTINFO = isDarwin ? 26 : 8;
/** IPv4 receive packet-info socket option. */
export const IP_RECVPKTINFO = isDarwin ? IP_PKTINFO : IP_PKTINFO;
/** IPv6-only bind option. */
export const IPV6_V6ONLY = isDarwin ? 27 : 26;
/** IPv6 unicast hop-limit option. */
export const IPV6_UNICAST_HOPS = isDarwin ? 4 : 16;
/** Join an IPv6 multicast group. */
export const IPV6_JOIN_GROUP = isDarwin ? 12 : 20;
/** Leave an IPv6 multicast group. */
export const IPV6_LEAVE_GROUP = isDarwin ? 13 : 21;
/** Select the IPv6 multicast outbound interface by index. */
export const IPV6_MULTICAST_IF = isDarwin ? 9 : 17;
/** Set IPv6 multicast hop limit. */
export const IPV6_MULTICAST_HOPS = isDarwin ? 10 : 18;
/** Enable or disable IPv6 multicast loopback. */
export const IPV6_MULTICAST_LOOP = isDarwin ? 11 : 19;
/** IPv6 receive traffic-class ancillary-data option. */
export const IPV6_RECVTCLASS = isDarwin ? 35 : 66;
/** IPv6 traffic-class option. */
export const IPV6_TCLASS = isDarwin ? 36 : 67;
/** IPv6 receive packet-info socket option. */
export const IPV6_RECVPKTINFO = isDarwin ? 61 : 49;
/** IPv6 packet-info ancillary-data type. */
export const IPV6_PKTINFO = isDarwin ? 46 : 50;
/** Shut down the read side of a socket.
 *
 * ```ts no_run
 * shutdown(fd, SHUT_RD);
 * ```
 */
export const SHUT_RD = 0;
/** Shut down the write side of a socket.
 *
 * ```ts no_run
 * shutdown(fd, SHUT_WR);
 * ```
 */
export const SHUT_WR = 1;
/** Shut down both sides of a socket.
 *
 * ```ts no_run
 * shutdown(fd, SHUT_RDWR);
 * ```
 */
export const SHUT_RDWR = 2;
// fcntl constants
const F_GETFL = 3;
const F_SETFL = 4;
const O_NONBLOCK = isDarwin ? 4 : 2048;
// Sockaddr sizes
const SOCKADDR_IN_SIZE = 16;
const SOCKADDR_IN6_SIZE = 28;
// macOS adds a 1-byte sun_len prefix; Linux does not
const SOCKADDR_UN_SIZE = isDarwin ? 106 : 110;
const INET_ADDRSTRLEN = 16;
const INET6_ADDRSTRLEN = 46;
const IF_NAMEINDEX_SIZE = 16;
const IF_NAMEINDEX_INDEX = 0;
const IF_NAMEINDEX_NAME = 8;
// 64-bit struct ifaddrs layout (macOS arm64/x86_64 and Linux x86_64/arm64):
//   0: struct ifaddrs *ifa_next
//   8: char *ifa_name
//  16: unsigned int ifa_flags (+ 4 bytes alignment padding)
//  24: struct sockaddr *ifa_addr
//  32: struct sockaddr *ifa_netmask
const IFADDRS_NEXT = 0;
const IFADDRS_NAME = 8;
const IFADDRS_FLAGS = 16;
const IFADDRS_ADDR = 24;
const IFADDRS_NETMASK = 32;
const IFF_UP = 0x1;
const IFF_LOOPBACK = 0x8;
const IFF_MULTICAST = isDarwin ? 0x8000 : 0x1000;
// ---------------------------------------------------------------------------
// Address struct helpers
// ---------------------------------------------------------------------------
/**
 * Encode a JS address object into an ArrayBuffer suitable for passing to
 * bind() / connect() / sendto().
 *
 * @param {{ family: 'ipv4'|'ipv6'|'unix', ip?: string, port?: number, path?: string }} addr
 * @returns {{ buf: ArrayBuffer, len: number }}
 */
/**
 * Write the address-family field into a sockaddr buffer.
 *
 * macOS:  byte 0 = sa_len (uint8), byte 1 = sa_family (uint8)
 * Linux:  bytes 0-1 = sa_family (uint16 LE)
 */
function writeFamily(view: DataView, family: number, structSize: number): void {
  if (isDarwin) {
    view.setUint8(0, structSize);
    view.setUint8(1, family);
  } else {
    view.setUint16(0, family, true);
  }
}
/**
 * Read the address-family from a kernel-filled sockaddr buffer.
 *
 * macOS:  sa_family is uint8 at byte 1 (byte 0 is sa_len)
 * Linux:  sa_family is uint16 LE at bytes 0-1
 */
function readFamily(view: DataView): number {
  return isDarwin ? view.getUint8(1) : view.getUint16(0, true);
}
/**
 * Parse a strict dotted-quad IPv4 literal (no leading zeros, octets 0..255,
 * matching POSIX `inet_pton(AF_INET)`) directly into `out[offset..offset+3]`.
 */
function writeStrictIpv4Bytes(ip: string, out: Uint8Array, offset: number): boolean {
  const len = ip.length;
  if (len < 7 || len > 15) return false;
  let pos = 0;
  for (let part = 0; part < 4; part++) {
    if (pos >= len) return false;
    const c0 = ip.charCodeAt(pos) - 48;
    if (c0 < 0 || c0 > 9) return false;
    let val = c0;
    let digits = 1;
    pos++;
    while (pos < len) {
      const ch = ip.charCodeAt(pos);
      if (ch === 46) break;
      const d = ch - 48;
      if (d < 0 || d > 9) return false;
      if (digits === 1 && val === 0) return false; // reject leading zeros
      val = val * 10 + d;
      digits++;
      if (digits > 3 || val > 255) return false;
      pos++;
    }
    out[offset + part] = val;
    if (part < 3) {
      if (pos >= len || ip.charCodeAt(pos) !== 46) return false;
      pos++;
    } else if (pos !== len) {
      return false;
    }
  }
  return true;
}

/**
 * Encode a JS socket address into a native `sockaddr` buffer and byte length.
 *
 * Uses pure-TS IPv4/IPv6 encoding (matching `inet_pton` syntax rules without
 * per-call libc FFI). Throws when IP literals are invalid, Unix socket paths
 * exceed the native limit, or the address family is unknown.
 *
 * ```ts no_run
 * const { buf, len } = encodeAddr({ family: 'ipv4', ip: '127.0.0.1', port: 80 });
 * ```
 */
export function encodeAddr(addr: Address): {
  buf: ArrayBuffer;
  len: number;
} {
  if (addr.family === 'ipv4') {
    const buf = new ArrayBuffer(SOCKADDR_IN_SIZE);
    const view = new DataView(buf);
    writeFamily(view, AF_INET, SOCKADDR_IN_SIZE);
    // port is big-endian at offset 2
    view.setUint16(2, addr.port & 65535, false);
    // parse IP into the 4-byte in_addr field at offset 4
    if (!writeStrictIpv4Bytes(addr.ip, new Uint8Array(buf), 4)) {
      throw new Error(`invalid IPv4 address: '${addr.ip}'`);
    }
    return {
      buf,
      len: SOCKADDR_IN_SIZE,
    };
  } else if (addr.family === 'ipv6') {
    const buf = new ArrayBuffer(SOCKADDR_IN6_SIZE);
    const view = new DataView(buf);
    writeFamily(view, AF_INET6, SOCKADDR_IN6_SIZE);
    view.setUint16(2, addr.port & 65535, false);
    // flowinfo at offset 4 (4 bytes, zeroed)
    // sin6_addr at offset 8 (16 bytes)
    if (addr.ip.includes('[') || addr.ip.includes(']') || addr.ip.includes('%')) {
      throw new Error(`invalid IPv6 address: '${addr.ip}'`);
    }
    const parsed = parseIpv6(addr.ip);
    if (parsed === null) throw new Error(`invalid IPv6 address: '${addr.ip}'`);
    new Uint8Array(buf, 8, 16).set(parsed);
    view.setUint32(24, addr.scopeId ?? 0, true);
    return {
      buf,
      len: SOCKADDR_IN6_SIZE,
    };
  } else if (addr.family === 'unix') {
    const pathBytes = encodeUtf8(addr.path);
    // header = 2 bytes (len+family on macOS, uint16 family on Linux)
    const maxPath = SOCKADDR_UN_SIZE - 2;
    if (pathBytes.length + 1 > maxPath) {
      throw new Error(`Unix socket path too long (max ${maxPath - 1} bytes)`);
    }
    const structLen = 2 + pathBytes.length + 1;
    const buf = new ArrayBuffer(SOCKADDR_UN_SIZE);
    const view = new DataView(buf);
    if (isDarwin) {
      view.setUint8(0, structLen);
      view.setUint8(1, AF_UNIX);
    } else {
      view.setUint16(0, AF_UNIX, true);
    }
    new Uint8Array(buf, 2, pathBytes.length).set(pathBytes);
    // NUL terminator already present (ArrayBuffer is zeroed)
    return {
      buf,
      len: structLen,
    };
  }
  const unknownFamily = (
    addr as never as {
      family: string;
    }
  ).family;
  throw new Error(`Unknown address family: ${unknownFamily}`);
}
/**
 * Decode a sockaddr ArrayBuffer into a JS address object.
 *
 * Unknown native address families return `{ family: 'unknown(n)' }` instead of
 * throwing. IPv4 and IPv6 addresses are formatted in pure TypeScript without
 * per-packet `inet_ntop` FFI.
 *
 * ```ts no_run
 * const addr = decodeAddr(sockaddrBuffer);
 * console.log(addr.family);
 * ```
 */
export function decodeAddr(buf: ArrayBuffer): Address | UnknownAddress {
  const view = new DataView(buf);
  const family = readFamily(view);
  if (family === AF_INET) {
    const port = view.getUint16(2, false);
    const u8 = new Uint8Array(buf);
    const ip = `${u8[4]}.${u8[5]}.${u8[6]}.${u8[7]}`;
    return {
      family: 'ipv4',
      ip,
      port,
    };
  } else if (family === AF_INET6) {
    const port = view.getUint16(2, false);
    const ip = formatIPv6(new Uint8Array(buf, 8, 16));
    return {
      family: 'ipv6',
      ip,
      port,
      scopeId: view.getUint32(24, true),
    };
  } else if (family === AF_UNIX) {
    const offset = isDarwin ? 2 : 2;
    const bytes = new Uint8Array(buf, offset);
    const end = bytes.indexOf(0);
    const path = decodeUtf8(end >= 0 ? bytes.subarray(0, end) : bytes);
    return {
      family: 'unix',
      path,
    };
  } else {
    return { family: `unknown(${family})` };
  }
}
/** Type guard narrowing a decoded address to a recognized `Address`. @internal */
export function isKnownAddress(addr: Address | UnknownAddress): addr is Address {
  return addr.family === 'ipv4' || addr.family === 'ipv6' || addr.family === 'unix';
}
function nativeCString(ptr: ArrayBuffer | null, maxBytes = 64): string {
  return readCStr(ptr, 0, maxBytes);
}
function decodeSockaddrPtr(ptr: ArrayBuffer | null): IPv4Address | IPv6Address | null {
  if (ptr === null) return null;
  let family: number;
  let copyLen: number;
  if (isDarwin) {
    const saLen = Pointer.readU8(ptr, 0) as number;
    if (saLen < 2) return null;
    family = Pointer.readU8(ptr, 1) as number;
    if (family !== AF_INET && family !== AF_INET6) return null;
    const fullSize = family === AF_INET ? SOCKADDR_IN_SIZE : SOCKADDR_IN6_SIZE;
    // BSD/macOS getifaddrs() netmasks may use compact sa_len values whose
    // omitted trailing octets are implicitly zero.
    copyLen = Math.min(saLen, fullSize);
  } else {
    family = Pointer.readU16(ptr, 0) as number;
    if (family !== AF_INET && family !== AF_INET6) return null;
    copyLen = family === AF_INET ? SOCKADDR_IN_SIZE : SOCKADDR_IN6_SIZE;
  }
  const fullSize = family === AF_INET ? SOCKADDR_IN_SIZE : SOCKADDR_IN6_SIZE;
  const buf = new ArrayBuffer(fullSize);
  Pointer.copyFromInto(new Uint8Array(buf, 0, copyLen), ptr, copyLen);
  if (isDarwin) {
    const view = new DataView(buf);
    view.setUint8(0, fullSize);
    view.setUint8(1, family);
  }
  const decoded = decodeAddr(buf);
  if (decoded.family === 'ipv4' && 'ip' in decoded) {
    return { family: 'ipv4', ip: decoded.ip, port: 0 };
  }
  if (decoded.family === 'ipv6' && 'ip' in decoded) {
    return { family: 'ipv6', ip: decoded.ip, port: 0, scopeId: decoded.scopeId ?? 0 };
  }
  return null;
}
function readInterfacesFromNameIndex(): NetworkInterface[] {
  const ptr = lib.symbols.if_nameindex() as ArrayBuffer | null;
  if (ptr === null) throw new Error(`if_nameindex() failed: errno=${getErrno()}`);
  try {
    const out: NetworkInterface[] = [];
    for (let offset = 0; offset < IF_NAMEINDEX_SIZE * 4096; offset += IF_NAMEINDEX_SIZE) {
      const entry = Pointer.offset(ptr, offset) as ArrayBuffer | null;
      if (entry === null) break;
      const index = Pointer.readU32(entry, IF_NAMEINDEX_INDEX) as number;
      const namePtr = Pointer.readPointer(entry, IF_NAMEINDEX_NAME) as ArrayBuffer | null;
      if (index === 0 && namePtr === null) break;
      if (index === 0) continue;
      out.push({ index, name: nativeCString(namePtr) });
    }
    return out;
  } finally {
    lib.symbols.if_freenameindex(ptr);
  }
}
// ---------------------------------------------------------------------------
// Core API
// ---------------------------------------------------------------------------
/**
 * Create a socket.
 *
 * Returns a raw file descriptor on success and throws when `socket(2)` fails.
 * Low-level callers should set non-blocking mode before integrating with the
 * event loop.
 *
 * ```ts no_run
 * const fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP);
 * close(fd);
 * ```
 */
export function socket(
  family: number = AF_INET,
  type: number = SOCK_STREAM,
  protocol: number = 0,
): number {
  const fd = lib.symbols.socket(family, type, protocol);
  if (fd < 0) throw new Error(`socket() failed: errno=${getErrno()}`);
  return fd;
}
/**
 * Set a socket to non-blocking mode via fcntl(F_SETFL, O_NONBLOCK).
 *
 * Throws if either `fcntl` call fails. High-level `Socket.connect()` and
 * `Socket.listen()` call this automatically.
 *
 * ```ts no_run
 * const fd = socket();
 * setNonblocking(fd);
 * ```
 */
export function setNonblocking(fd: number): void {
  const flags = lib.symbols.fcntl(fd, F_GETFL, 0);
  if (flags < 0) throw new Error(`fcntl(F_GETFL) failed: errno=${getErrno()}`);
  const rc = lib.symbols.fcntl(fd, F_SETFL, flags | O_NONBLOCK);
  if (rc < 0) throw new Error(`fcntl(F_SETFL, O_NONBLOCK) failed: errno=${getErrno()}`);
}
/**
 * Set socket option. Value can be a boolean/number (written as 4-byte int)
 * or an ArrayBuffer for raw option data.
 *
 * Throws when `setsockopt(2)` fails. Boolean and number values are encoded as
 * little-endian 32-bit integers for common POSIX socket options.
 *
 * ```ts no_run
 * setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, true);
 * ```
 */
export function setsockopt(
  fd: number,
  level: number,
  optname: number,
  value: boolean | number | ArrayBuffer,
): void {
  let buf;
  if (typeof value === 'boolean' || typeof value === 'number') {
    buf = new ArrayBuffer(4);
    new DataView(buf).setInt32(0, typeof value === 'boolean' ? (value ? 1 : 0) : value | 0, true);
  } else {
    buf = value;
  }
  const rc = lib.symbols.setsockopt(fd, level, optname, buf, buf.byteLength);
  if (rc < 0) throw new Error(`setsockopt() failed: errno=${getErrno()}`);
}
/**
 * Get socket option. Returns the raw ArrayBuffer (4 bytes for int options).
 *
 * Throws when `getsockopt(2)` fails. Interpret integer options with a
 * little-endian `DataView`.
 *
 * ```ts no_run
 * const buf = getsockopt(fd, SOL_SOCKET, SO_ERROR);
 * const errno = new DataView(buf).getInt32(0, true);
 * ```
 */
export function getsockopt(
  fd: number,
  level: number,
  optname: number,
  bufSize: number = 4,
): ArrayBuffer {
  const buf = new ArrayBuffer(bufSize);
  const lenBuf = new ArrayBuffer(4);
  new DataView(lenBuf).setUint32(0, bufSize, true);
  const rc = lib.symbols.getsockopt(fd, level, optname, buf, lenBuf);
  if (rc < 0) throw new Error(`getsockopt() failed: errno=${getErrno()}`);
  return buf;
}
function inetPtonBytes(family: number, ip: string, length: number): Uint8Array {
  const buf = new ArrayBuffer(length);
  const rc = lib.symbols.inet_pton(family, cstr(ip), buf);
  if (rc !== 1) throw new Error(`invalid ${family === AF_INET ? 'IPv4' : 'IPv6'} address: '${ip}'`);
  return new Uint8Array(buf);
}
function ipv4MembershipBuffer(group: string, interfaceAddress?: string): ArrayBuffer {
  const buf = new ArrayBuffer(8);
  const bytes = new Uint8Array(buf);
  bytes.set(inetPtonBytes(AF_INET, group, 4), 0);
  bytes.set(inetPtonBytes(AF_INET, interfaceAddress ?? '0.0.0.0', 4), 4);
  return buf;
}
function ipv6MembershipBuffer(group: string, interfaceIndex?: number): ArrayBuffer {
  const buf = new ArrayBuffer(20);
  const bytes = new Uint8Array(buf);
  bytes.set(inetPtonBytes(AF_INET6, group, 16), 0);
  new DataView(buf).setUint32(16, interfaceIndex ?? 0, true);
  return buf;
}
/** Join an IPv4 or IPv6 multicast group on a datagram socket.
 *
 * IPv4 membership uses `interfaceAddress` when provided. IPv6 membership uses
 * `interfaceIndex`, which is required for many link-local multicast cases.
 *
 * ```ts no_run
 * joinMulticastGroup(fd, { group: '224.0.0.251' });
 * ```
 */
export function joinMulticastGroup(
  fd: number,
  options: {
    group: string;
    interfaceAddress?: string;
    interfaceIndex?: number;
  },
): void {
  if (options.group.includes(':')) {
    setsockopt(
      fd,
      IPPROTO_IPV6,
      IPV6_JOIN_GROUP,
      ipv6MembershipBuffer(options.group, options.interfaceIndex),
    );
  } else {
    setsockopt(
      fd,
      IPPROTO_IP,
      IP_ADD_MEMBERSHIP,
      ipv4MembershipBuffer(options.group, options.interfaceAddress),
    );
  }
}
/** Leave an IPv4 or IPv6 multicast group previously joined on a socket. */
export function leaveMulticastGroup(
  fd: number,
  options: {
    group: string;
    interfaceAddress?: string;
    interfaceIndex?: number;
  },
): void {
  if (options.group.includes(':')) {
    setsockopt(
      fd,
      IPPROTO_IPV6,
      IPV6_LEAVE_GROUP,
      ipv6MembershipBuffer(options.group, options.interfaceIndex),
    );
  } else {
    setsockopt(
      fd,
      IPPROTO_IP,
      IP_DROP_MEMBERSHIP,
      ipv4MembershipBuffer(options.group, options.interfaceAddress),
    );
  }
}
/** Set common multicast send options on a datagram socket.
 *
 * `ttl` maps to IPv4 TTL or IPv6 hop limit. `loopback` controls whether local
 * multicast sends are looped back to local receivers. Interface selection uses
 * IPv4 `interfaceAddress` or IPv6 `interfaceIndex`.
 */
export function setMulticastOptions(
  fd: number,
  options: {
    family?: 'ipv4' | 'ipv6';
    ttl?: number;
    loopback?: boolean;
    interfaceAddress?: string;
    interfaceIndex?: number;
  },
): void {
  const family = options.family ?? (options.interfaceIndex !== undefined ? 'ipv6' : 'ipv4');
  if (family === 'ipv6') {
    if (options.ttl !== undefined) setsockopt(fd, IPPROTO_IPV6, IPV6_MULTICAST_HOPS, options.ttl);
    if (options.loopback !== undefined)
      setsockopt(fd, IPPROTO_IPV6, IPV6_MULTICAST_LOOP, options.loopback);
    if (options.interfaceIndex !== undefined)
      setsockopt(fd, IPPROTO_IPV6, IPV6_MULTICAST_IF, options.interfaceIndex);
  } else {
    if (options.ttl !== undefined) setsockopt(fd, IPPROTO_IP, IP_MULTICAST_TTL, options.ttl);
    if (options.loopback !== undefined)
      setsockopt(fd, IPPROTO_IP, IP_MULTICAST_LOOP, options.loopback);
    if (options.interfaceAddress !== undefined)
      setsockopt(
        fd,
        IPPROTO_IP,
        IP_MULTICAST_IF,
        inetPtonBytes(AF_INET, options.interfaceAddress, 4).buffer as ArrayBuffer,
      );
  }
}
/**
 * Return kernel network interfaces that have an interface index.
 *
 * Uses `getifaddrs(3)` via `internal:io/socket` to collect interface flags,
 * IPv4/IPv6 addresses, and netmasks, falling back to `if_nameindex(3)` only if
 * `getifaddrs` is unavailable or returns an OS error. Denied-Realm errors from
 * `internal:io/socket` are never swallowed. Use `interfaceIndex()` when
 * resolving a known interface name.
 *
 * ```ts no_run
 * for (const iface of networkInterfaces()) console.log(iface.index, iface.name);
 * ```
 */
export function networkInterfaces(): NetworkInterface[] {
  const getifaddrs = lib.symbols.getifaddrs;
  const freeifaddrs = lib.symbols.freeifaddrs;
  const ifNameToIndex = lib.symbols.if_nametoindex;
  if (typeof getifaddrs !== 'function' || typeof freeifaddrs !== 'function') {
    return readInterfacesFromNameIndex();
  }
  const headBuf = new ArrayBuffer(8);
  const rc = getifaddrs(headBuf) as number;
  if (rc !== 0) {
    return readInterfacesFromNameIndex();
  }
  const head = Pointer.readPointer(Pointer.of(headBuf) as ArrayBuffer, 0) as ArrayBuffer | null;
  if (head === null) return [];
  try {
    const byName = new Map<string, NetworkInterface>();
    let current: ArrayBuffer | null = head;
    while (current !== null) {
      const namePtr = Pointer.readPointer(current, IFADDRS_NAME) as ArrayBuffer | null;
      if (namePtr !== null) {
        const name = nativeCString(namePtr);
        const flags = Pointer.readU32(current, IFADDRS_FLAGS) as number;
        let entry = byName.get(name);
        if (entry === undefined) {
          const index = ifNameToIndex!(cstr(name)) as number;
          entry = {
            index,
            name,
            flags,
            up: (flags & IFF_UP) !== 0,
            loopback: (flags & IFF_LOOPBACK) !== 0,
            multicast: (flags & IFF_MULTICAST) !== 0,
            addresses: [],
            netmasks: [],
          };
          byName.set(name, entry);
        } else {
          entry.flags = flags;
          entry.up = (flags & IFF_UP) !== 0;
          entry.loopback = (flags & IFF_LOOPBACK) !== 0;
          entry.multicast = (flags & IFF_MULTICAST) !== 0;
        }
        const addr = decodeSockaddrPtr(
          Pointer.readPointer(current, IFADDRS_ADDR) as ArrayBuffer | null,
        );
        if (addr !== null) {
          entry.addresses!.push(addr);
          const mask = decodeSockaddrPtr(
            Pointer.readPointer(current, IFADDRS_NETMASK) as ArrayBuffer | null,
          );
          if (mask !== null) entry.netmasks!.push(mask);
        }
      }
      current = Pointer.readPointer(current, IFADDRS_NEXT) as ArrayBuffer | null;
    }
    const out: NetworkInterface[] = [];
    for (const iface of byName.values()) {
      if (iface.index > 0) out.push(iface);
    }
    out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return out;
  } finally {
    freeifaddrs(head);
  }
}
/**
 * Return the kernel interface index for an interface name.
 *
 * ```ts no_run
 * const en0 = interfaceIndex('en0');
 * ```
 */
export function interfaceIndex(name: string): number {
  const index = lib.symbols.if_nametoindex(cstr(name)) as number;
  if (index === 0) throw new Error(`if_nametoindex() failed for '${name}': errno=${getErrno()}`);
  return index;
}
/**
 * Return network interface indexes, omitting names for allocation-light callers.
 *
 * ```ts no_run
 * const indexes = networkInterfaceIndices();
 * ```
 */
export function networkInterfaceIndices(): number[] {
  return networkInterfaces().map((iface) => iface.index);
}
/**
 * Return the local address currently bound to a socket fd.
 *
 * This is useful after binding port `0` to discover the assigned port. Unknown
 * address families are represented with `UnknownAddress`.
 *
 * ```ts no_run
 * const addr = getsockname(fd);
 * console.log(addr);
 * ```
 */
export function getsockname(fd: number): Address | UnknownAddress {
  const addrBuf = new ArrayBuffer(128);
  const lenBuf = new ArrayBuffer(4);
  new DataView(lenBuf).setUint32(0, addrBuf.byteLength, true);
  const rc = lib.symbols.getsockname(fd, addrBuf, lenBuf);
  if (rc < 0) throw new Error(`getsockname() failed: errno=${getErrno()}`);
  const addrLen = new DataView(lenBuf).getUint32(0, true);
  return decodeAddr(addrBuf.slice(0, addrLen));
}
/**
 * Bind a socket to an address.
 *
 * Throws on native bind errors. When the address is already in use, the error
 * message includes the port when available. The error carries the positive
 * native error number in `errno`, allowing callers to classify failures without
 * parsing the message.
 *
 * ```ts no_run
 * bind(fd, { family: 'ipv4', ip: '127.0.0.1', port: 3000 });
 * ```
 */
export function bind(fd: number, addr: Address): void {
  const { buf, len } = encodeAddr(addr);
  const rc = lib.symbols.bind(fd, buf, len);
  if (rc < 0) {
    const errno = getErrno();
    const addrInUse = isDarwin ? 48 : 98;
    const msg =
      errno === addrInUse
        ? `bind() failed: address already in use${(addr as any).port !== undefined ? ` (port ${(addr as any).port})` : ''}`
        : `bind() failed: errno=${errno}`;
    throw Object.assign(new Error(msg), { errno });
  }
}
/**
 * Mark a socket as passive (server socket).
 *
 * `backlog` defaults to 128. The socket must already be bound. Throws when
 * `listen(2)` fails.
 *
 * ```ts no_run
 * listen(fd, 128);
 * ```
 */
export function listen(fd: number, backlog: number = 128): void {
  const rc = lib.symbols.listen(fd, backlog);
  if (rc < 0) throw new Error(`listen() failed: errno=${getErrno()}`);
}
/**
 * Accept a pending connection. Returns `{ fd, addr }`.
 * If the socket is non-blocking and no connection is pending, returns null.
 *
 * On Linux, the accepted socket is made non-blocking and close-on-exec
 * atomically via [accept4(2)](https://man7.org/linux/man-pages/man2/accept4.2.html).
 *
 * Throws for accept errors other than EAGAIN/EWOULDBLOCK.
 *
 * ```ts no_run
 * const accepted = accept(serverFd);
 * if (accepted !== null) close(accepted.fd);
 * ```
 */
export function accept(
  serverFd: number,
  setNonblock: boolean = true,
): {
  fd: number;
  addr: Address | UnknownAddress;
} | null {
  const addrBuf = new ArrayBuffer(128);
  const lenBuf = new ArrayBuffer(4);
  new DataView(lenBuf).setUint32(0, 128, true);
  let clientFd;
  if (isLinux && setNonblock) {
    clientFd = lib.symbols.accept4!(serverFd, addrBuf, lenBuf, SOCK_NONBLOCK | SOCK_CLOEXEC);
  } else {
    clientFd = lib.symbols.accept(serverFd, addrBuf, lenBuf);
  }
  // EAGAIN / EWOULDBLOCK — no pending connection
  if (clientFd < 0) {
    const errno = getErrno();
    if (errno === 11 || errno === 35) return null;
    throw new Error(`accept() failed: errno=${errno}`);
  }
  if (setNonblock && !isLinux) {
    try {
      setNonblocking(clientFd);
    } catch (err) {
      lib.symbols.close(clientFd);
      throw err;
    }
  }
  const addrLen = new DataView(lenBuf).getUint32(0, true);
  const addr = decodeAddr(addrBuf.slice(0, addrLen));
  return {
    fd: clientFd,
    addr,
  };
}
/**
 * Initiate a connection to a remote address.
 * For non-blocking sockets, returns -115 (EINPROGRESS) on Linux or
 * -36 (EINPROGRESS) on macOS — use fino:loop addWrite() to wait for
 * completion, then check SO_ERROR via getsockopt().
 *
 * ```ts no_run
 * const rc = connect(fd, { family: 'ipv4', ip: '127.0.0.1', port: 80 });
 * if (rc === EINPROGRESS) await loop.writable(fd);
 * ```
 */
export function connect(fd: number, addr: Address): number {
  const { buf, len } = encodeAddr(addr);
  const rc = lib.symbols.connect(fd, buf, len);
  return rc < 0 ? -getErrno() : rc;
}
/**
 * Send data on a connected socket.
 *
 * Returns bytes sent or a negative errno. Short writes are possible and must be
 * handled by low-level callers.
 *
 * ```ts no_run
 * const n = send(fd, new TextEncoder().encode('GET / HTTP/1.1\\r\\n\\r\\n'));
 * ```
 */
export function send(fd: number, data: Uint8Array | ArrayBuffer, flags: number = 0): number {
  const buf = data instanceof ArrayBuffer ? data : data.buffer;
  const len = data instanceof ArrayBuffer ? data.byteLength : data.byteLength;
  const rc = Number(lib.symbols.send(fd, buf, len, flags));
  return rc < 0 ? -getErrno() : rc;
}
/**
 * Receive data from a connected socket.
 *
 * Returns `Uint8Array` bytes, `null` on EOF, or a negative errno on error. For
 * non-blocking fds, EAGAIN is returned as the platform-specific negative errno.
 *
 * ```ts no_run
 * const chunk = recv(fd);
 * if (chunk === null) console.log('peer closed');
 * ```
 */
export function recv(
  fd: number,
  maxBytes: number = 65536,
  flags: number = 0,
): Uint8Array | number | null {
  const buf = new ArrayBuffer(maxBytes);
  const n = Number(lib.symbols.recv(fd, buf, maxBytes, flags));
  if (n === 0) return null;
  if (n < 0) return -getErrno();
  return new Uint8Array(buf, 0, n);
}
/**
 * Send a datagram to a specific address (UDP).
 *
 * Returns bytes sent or a negative errno. The socket does not need to be
 * connected.
 *
 * ```ts no_run
 * sendto(fd, packet, { family: 'ipv4', ip: '8.8.8.8', port: 53 });
 * ```
 */
export function sendto(
  fd: number,
  data: Uint8Array | ArrayBuffer,
  destAddr: Address,
  flags: number = 0,
): number {
  const { buf: addrBuf, len: addrLen } = encodeAddr(destAddr);
  const dataBuf = data instanceof ArrayBuffer ? data : data.buffer;
  const dataLen = data instanceof ArrayBuffer ? data.byteLength : data.byteLength;
  const rc = Number(lib.symbols.sendto(fd, dataBuf, dataLen, flags, addrBuf, addrLen));
  return rc < 0 ? -getErrno() : rc;
}
/**
 * Send one UDP datagram with ECN traffic-class ancillary data.
 *
 * The ECN value is masked to its low two bits. IPv4 sends `IP_TOS`; IPv6 sends
 * `IPV6_TCLASS`. Returns bytes sent or a negative errno.
 *
 * ```ts no_run
 * sendmsgEcn(fd, packet, { family: 'ipv4', ip: '127.0.0.1', port: 4433 }, 2);
 * ```
 */
export function sendmsgEcn(
  fd: number,
  data: Uint8Array | ArrayBuffer,
  destAddr: Address,
  ecn: number,
  flags: number = 0,
): number {
  const { buf: addrBuf, len: addrLen } = encodeAddr(destAddr);
  const dataView = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  const controlBuf = new ArrayBuffer(CMSG_SPACE);
  const iovBuf = new ArrayBuffer(IOVEC_SIZE);
  const msgBuf = new ArrayBuffer(MSGHDR_SIZE);
  const control = new DataView(controlBuf);
  const iov = new DataView(iovBuf);
  const msg = new DataView(msgBuf);
  const cmsgLen = CMSG_DATA + CMSG_DATA_LEN;
  const family = destAddr.family === 'ipv6' ? IPPROTO_IPV6 : IPPROTO_IP;
  const type = destAddr.family === 'ipv6' ? IPV6_TCLASS : IP_TOS;
  const value = ecn & 3;
  writeSize(control, CMSG_LEN, cmsgLen);
  control.setInt32(CMSG_LEVEL, family, true);
  control.setInt32(CMSG_TYPE, type, true);
  control.setInt32(CMSG_DATA, value, true);
  writePtrValue(iov, IOVEC_BASE, dataView);
  iov.setBigUint64(IOVEC_LEN, BigInt(dataView.byteLength), true);
  writePtrValue(msg, MSG_NAME, addrBuf);
  msg.setUint32(MSG_NAMELEN, addrLen, true);
  writePtrValue(msg, MSG_IOV, iovBuf);
  writeSize(msg, MSG_IOVLEN, 1);
  writePtrValue(msg, MSG_CONTROL, controlBuf);
  writeSize(msg, MSG_CONTROLLEN, CMSG_SPACE);
  msg.setInt32(MSG_FLAGS, 0, true);
  const rc = Number(lib.symbols.sendmsg(fd, msgBuf, flags));
  return rc < 0 ? -getErrno() : rc;
}
export type SendmsgBatchPacket = {
  data: Uint8Array | ArrayBuffer;
  dest: Address;
  ecn?: number;
};
/**
 * Datagram packet returned by a reusable batch receive helper.
 *
 * `data` and `addrBuffer` are views over helper-owned storage and remain valid
 * only until the next receive call on the same helper.
 *
 * @internal
 */
export type RecvmsgBatchPacket = {
  /** Received datagram bytes. */
  data: Uint8Array;
  /** Peer address reported by the platform socket API. */
  addr: Address | UnknownAddress;
  /** Raw sockaddr storage reported by the platform socket API. */
  addrBuffer: ArrayBuffer;
  /** Number of valid bytes in `addrBuffer`. */
  addrLen: number;
  /** Optional ECN bits when ancillary data was present. */
  ecn?: number;
};
/**
 * Datagram packet returned by raw reusable batch receive helpers.
 *
 * The packet carries raw sockaddr storage but intentionally does not decode it
 * to an address object. This lets protocol hot paths avoid formatting peer
 * addresses when routing already identified the packet.
 *
 * @internal
 */
export type RecvmsgBatchRawPacket = {
  /** Received datagram bytes. */
  data: Uint8Array;
  /** Raw sockaddr storage reported by the platform socket API. */
  addrBuffer: ArrayBuffer;
  /** Number of valid bytes in `addrBuffer`. */
  addrLen: number;
  /** Optional ECN bits when ancillary data was present. */
  ecn?: number;
};
/**
 * Callback invoked for each datagram from raw reusable batch receive helpers.
 *
 * @internal
 */
export type RecvmsgBatchRawCallback = (
  data: Uint8Array,
  addrBuffer: ArrayBuffer,
  addrLen: number,
  ecn?: number,
) => void;
/**
 * Reusable datagram receive batch for hot UDP loops.
 *
 * Packet byte and address views are valid until the next `recv()` call on this
 * batch.
 *
 * @internal
 */
export interface DatagramRecvBatch {
  recv(fd: number, flags?: number): RecvmsgBatchPacket[] | number;
  recvRaw(fd: number, flags?: number): RecvmsgBatchRawPacket[] | number;
  recvRawEach(fd: number, callback: RecvmsgBatchRawCallback, flags?: number): number;
}
/**
 * Reusable batch UDP datagram sender.
 *
 * Pre-allocates the native `mmsghdr`/`msghdr_x` vector, `iovec` table, control
 * buffers, and a bounded encoded-`sockaddr` cache so steady-state UDP TX
 * batches (such as QUIC packet bursts) perform zero per-packet struct or
 * sockaddr allocations.
 *
 * @internal
 */
export interface DatagramSendBatch {
  send(
    fd: number,
    packets: SendmsgBatchPacket[],
    flags?: number,
  ): { sent: number; errno: number | null } | null;
}

interface CachedSockaddr {
  buf: ArrayBuffer;
  addr: bigint;
  len: number;
}

const MAX_SEND_ADDR_CACHE = 32;

class ReusableDatagramSendBatch implements DatagramSendBatch {
  #capacity: number;
  #stride: number;
  #hdrOffset: number;
  #msgvec!: ArrayBuffer;
  #msgView!: DataView;
  #iovBuf!: ArrayBuffer;
  #iovView!: DataView;
  #iovBaseAddr!: bigint;
  #controlBuf!: ArrayBuffer;
  #controlView!: DataView;
  #controlBaseAddr!: bigint;
  #addrCache = new Map<string, CachedSockaddr>();
  #lastFamily: string = '';
  #lastIp: string = '';
  #lastPort: number = -1;
  #lastScopeId: number = -1;
  #lastPath: string = '';
  #lastCached: CachedSockaddr | null = null;
  readonly #isDarwin: boolean;

  constructor(initialCapacity: number, darwinMode: boolean) {
    this.#isDarwin = darwinMode;
    this.#stride = darwinMode ? MSGHDR_X_SIZE : MMSGHDR_SIZE;
    this.#hdrOffset = darwinMode ? 0 : MMSG_HDR;
    this.#capacity = 0;
    this.#grow(Math.max(16, initialCapacity));
  }

  #grow(minCapacity: number): void {
    if (minCapacity <= this.#capacity) return;
    let nextCap = Math.max(16, this.#capacity);
    while (nextCap < minCapacity) nextCap *= 2;
    this.#capacity = nextCap;
    this.#msgvec = new ArrayBuffer(this.#stride * nextCap);
    this.#msgView = new DataView(this.#msgvec);
    this.#iovBuf = new ArrayBuffer(IOVEC_SIZE * nextCap);
    this.#iovView = new DataView(this.#iovBuf);
    this.#iovBaseAddr = Pointer.addr(this.#iovBuf) as bigint;
    this.#controlBuf = new ArrayBuffer(CMSG_SPACE * nextCap);
    this.#controlView = new DataView(this.#controlBuf);
    this.#controlBaseAddr = Pointer.addr(this.#controlBuf) as bigint;
    for (let i = 0; i < nextCap; i++) {
      const base = i * this.#stride + this.#hdrOffset;
      const iovAddr = this.#iovBaseAddr + BigInt(i * IOVEC_SIZE);
      this.#msgView.setBigUint64(base + MSG_IOV, iovAddr, true);
      writeSize(this.#msgView, base + MSG_IOVLEN, 1);
      this.#msgView.setInt32(base + MSG_FLAGS, 0, true);
    }
  }

  #resolveSockaddr(dest: Address): CachedSockaddr {
    if (dest.family === 'ipv4') {
      if (
        this.#lastCached !== null &&
        this.#lastFamily === 'ipv4' &&
        this.#lastPort === dest.port &&
        this.#lastIp === dest.ip
      ) {
        return this.#lastCached;
      }
      const key = `4:${dest.ip}:${dest.port}`;
      let entry = this.#addrCache.get(key);
      if (entry === undefined) {
        const { buf, len } = encodeAddr(dest);
        entry = { buf, addr: Pointer.addr(buf) as bigint, len };
        this.#cacheAddr(key, entry);
      }
      this.#lastFamily = 'ipv4';
      this.#lastIp = dest.ip;
      this.#lastPort = dest.port;
      this.#lastCached = entry;
      return entry;
    }
    if (dest.family === 'ipv6') {
      const scopeId = dest.scopeId ?? 0;
      if (
        this.#lastCached !== null &&
        this.#lastFamily === 'ipv6' &&
        this.#lastPort === dest.port &&
        this.#lastScopeId === scopeId &&
        this.#lastIp === dest.ip
      ) {
        return this.#lastCached;
      }
      const key = `6:${dest.ip}:${dest.port}:${scopeId}`;
      let entry = this.#addrCache.get(key);
      if (entry === undefined) {
        const { buf, len } = encodeAddr(dest);
        entry = { buf, addr: Pointer.addr(buf) as bigint, len };
        this.#cacheAddr(key, entry);
      }
      this.#lastFamily = 'ipv6';
      this.#lastIp = dest.ip;
      this.#lastPort = dest.port;
      this.#lastScopeId = scopeId;
      this.#lastCached = entry;
      return entry;
    }
    if (this.#lastCached !== null && this.#lastFamily === 'unix' && this.#lastPath === dest.path) {
      return this.#lastCached;
    }
    const key = `u:${dest.path}`;
    let entry = this.#addrCache.get(key);
    if (entry === undefined) {
      const { buf, len } = encodeAddr(dest);
      entry = { buf, addr: Pointer.addr(buf) as bigint, len };
      this.#cacheAddr(key, entry);
    }
    this.#lastFamily = 'unix';
    this.#lastPath = dest.path;
    this.#lastCached = entry;
    return entry;
  }

  #cacheAddr(key: string, entry: CachedSockaddr): void {
    if (this.#addrCache.size >= MAX_SEND_ADDR_CACHE) {
      const oldest = this.#addrCache.keys().next().value;
      if (oldest !== undefined) this.#addrCache.delete(oldest);
    }
    this.#addrCache.set(key, entry);
  }

  send(
    fd: number,
    packets: SendmsgBatchPacket[],
    flags: number = 0,
  ): { sent: number; errno: number | null } | null {
    const count = packets.length;
    if (count === 0) return { sent: 0, errno: null };
    const fn = this.#isDarwin ? (lib.symbols as any).sendmsg_x : (lib.symbols as any).sendmmsg;
    if (typeof fn !== 'function') return null;
    this.#grow(count);
    const msg = this.#msgView;
    const iov = this.#iovView;
    const control = this.#controlView;
    const stride = this.#stride;
    const hdrOffset = this.#hdrOffset;
    const darwin = this.#isDarwin;
    for (let i = 0; i < count; i++) {
      const packet = packets[i]!;
      const data = packet.data;
      const byteLen = data.byteLength;
      const cachedAddr = this.#resolveSockaddr(packet.dest);
      const iovOff = i * IOVEC_SIZE;
      iov.setBigUint64(iovOff + IOVEC_BASE, Pointer.addr(data) as bigint, true);
      iov.setBigUint64(iovOff + IOVEC_LEN, BigInt(byteLen), true);
      const base = i * stride + hdrOffset;
      msg.setBigUint64(base + MSG_NAME, cachedAddr.addr, true);
      msg.setUint32(base + MSG_NAMELEN, cachedAddr.len, true);
      if (darwin) {
        msg.setBigUint64(base + MSGHDR_X_DATALEN, BigInt(byteLen), true);
      }
      if (packet.ecn !== undefined) {
        const cOff = i * CMSG_SPACE;
        const family = packet.dest.family === 'ipv6' ? IPPROTO_IPV6 : IPPROTO_IP;
        const type = packet.dest.family === 'ipv6' ? IPV6_TCLASS : IP_TOS;
        writeSize(control, cOff + CMSG_LEN, CMSG_DATA + CMSG_DATA_LEN);
        control.setInt32(cOff + CMSG_LEVEL, family, true);
        control.setInt32(cOff + CMSG_TYPE, type, true);
        control.setInt32(cOff + CMSG_DATA, packet.ecn & 3, true);
        msg.setBigUint64(base + MSG_CONTROL, this.#controlBaseAddr + BigInt(cOff), true);
        writeSize(msg, base + MSG_CONTROLLEN, CMSG_SPACE);
      } else {
        msg.setBigUint64(base + MSG_CONTROL, 0n, true);
        writeSize(msg, base + MSG_CONTROLLEN, 0);
      }
    }
    const rc = Number(fn(fd, this.#msgvec, count, flags));
    if (rc < 0) return { sent: 0, errno: -getErrno() };
    return { sent: rc, errno: null };
  }
}

/**
 * Create a reusable batch UDP sender for the current platform, or `null` when
 * the platform has no batch-send primitive.
 *
 * @internal
 */
export function createDatagramSendBatch(maxPackets: number = 64): DatagramSendBatch | null {
  if (isDarwin && typeof (lib.symbols as any).sendmsg_x === 'function') {
    return new ReusableDatagramSendBatch(maxPackets, true);
  }
  if (isLinux && typeof (lib.symbols as any).sendmmsg === 'function') {
    return new ReusableDatagramSendBatch(maxPackets, false);
  }
  return null;
}

let _defaultSendBatch: DatagramSendBatch | null | undefined = undefined;

/**
 * Send a batch of UDP datagrams with the platform batch-send primitive.
 *
 * Linux uses `sendmmsg(2)`. macOS uses Darwin `sendmsg_x`. Returns `null` on
 * platforms without a batch primitive, otherwise returns the number of messages
 * accepted by the kernel or a negative errno when none were sent. Per-message
 * ECN values are carried as ancillary traffic-class data.
 */
export function sendmmsgBatch(
  fd: number,
  packets: SendmsgBatchPacket[],
  flags: number = 0,
): {
  sent: number;
  errno: number | null;
} | null {
  if (packets.length === 0) {
    return isLinux || isDarwin ? { sent: 0, errno: null } : null;
  }
  if (_defaultSendBatch === undefined) {
    _defaultSendBatch = createDatagramSendBatch(64);
  }
  if (_defaultSendBatch === null) return null;
  return _defaultSendBatch.send(fd, packets, flags);
}
/**
 * Receive a datagram (UDP). Returns `{ data, addr }` or null on EAGAIN.
 *
 * This implementation returns a negative errno for receive errors, including
 * EAGAIN, rather than `null`. Successful results include the sender address.
 *
 * ```ts no_run
 * const packet = recvfrom(fd, 4096);
 * if (typeof packet !== 'number') console.log(packet.addr, packet.data);
 * ```
 */
export function recvfrom(
  fd: number,
  maxBytes: number = 65536,
  flags: number = 0,
):
  | {
      data: Uint8Array;
      addr: Address | UnknownAddress;
    }
  | number {
  const dataBuf = new ArrayBuffer(maxBytes);
  const addrBuf = new ArrayBuffer(128);
  const lenBuf = new ArrayBuffer(4);
  new DataView(lenBuf).setUint32(0, 128, true);
  const n = Number(lib.symbols.recvfrom(fd, dataBuf, maxBytes, flags, addrBuf, lenBuf));
  if (n < 0) return -getErrno();
  const addrLen = new DataView(lenBuf).getUint32(0, true);
  return {
    data: new Uint8Array(dataBuf, 0, n),
    addr: decodeAddr(addrBuf.slice(0, addrLen)),
  };
}
/**
 * Receive one UDP datagram and parse ECN traffic-class ancillary data.
 *
 * The socket must have `IP_RECVTOS` or `IPV6_RECVTCLASS` enabled first. The
 * returned `ecn` value is masked to the two ECN bits when present; kernels may
 * omit ancillary data for packets that arrived without a traffic-class mark.
 *
 * ```ts no_run
 * setsockopt(fd, IPPROTO_IP, IP_RECVTOS, true);
 * const packet = recvmsgEcn(fd, 4096);
 * ```
 */
export function recvmsgEcn(
  fd: number,
  maxBytes: number = 65536,
  flags: number = 0,
):
  | {
      data: Uint8Array;
      addr: Address | UnknownAddress;
      ecn?: number;
    }
  | number {
  const dataBuf = new ArrayBuffer(maxBytes);
  const addrBuf = new ArrayBuffer(128);
  const controlBuf = new ArrayBuffer(CMSG_SPACE);
  const iovBuf = new ArrayBuffer(IOVEC_SIZE);
  const msgBuf = new ArrayBuffer(MSGHDR_SIZE);
  const iov = new DataView(iovBuf);
  const msg = new DataView(msgBuf);
  writePtrValue(iov, IOVEC_BASE, dataBuf);
  iov.setBigUint64(IOVEC_LEN, BigInt(maxBytes), true);
  writePtrValue(msg, MSG_NAME, addrBuf);
  msg.setUint32(MSG_NAMELEN, addrBuf.byteLength, true);
  writePtrValue(msg, MSG_IOV, iovBuf);
  writeSize(msg, MSG_IOVLEN, 1);
  writePtrValue(msg, MSG_CONTROL, controlBuf);
  writeSize(msg, MSG_CONTROLLEN, controlBuf.byteLength);
  msg.setInt32(MSG_FLAGS, flags, true);
  const n = Number(lib.symbols.recvmsg(fd, msgBuf, flags));
  if (n < 0) return -getErrno();
  const addrLen = msg.getUint32(MSG_NAMELEN, true);
  const controlLen = readSize(msg, MSG_CONTROLLEN);
  const ecn = readCmsgEcn(controlBuf, controlLen);
  return {
    data: new Uint8Array(dataBuf, 0, n),
    addr: decodeAddr(addrBuf.slice(0, addrLen)),
    ...(ecn === undefined ? {} : { ecn }),
  };
}
/**
 * Receive one UDP datagram and parse packet-info ancillary data.
 *
 * Enable `IP_RECVPKTINFO` for IPv4 or `IPV6_RECVPKTINFO` for IPv6 before
 * calling this helper. Kernels may omit packet-info metadata for some local
 * paths; in that case `destination` and `interfaceIndex` are absent while the
 * datagram payload and source address are still returned.
 *
 * ```ts no_run
 * setsockopt(fd, IPPROTO_IP, IP_RECVPKTINFO, true);
 * const packet = recvmsgPacketInfo(fd, 4096);
 * ```
 */
export function recvmsgPacketInfo(
  fd: number,
  maxBytes: number = 65536,
  flags: number = 0,
):
  | {
      data: Uint8Array;
      addr: Address | UnknownAddress;
      destination?: Address;
      interfaceIndex?: number;
    }
  | number {
  const dataBuf = new ArrayBuffer(maxBytes);
  const addrBuf = new ArrayBuffer(128);
  const controlBuf = new ArrayBuffer(CMSG_SPACE_PACKET_INFO);
  const iovBuf = new ArrayBuffer(IOVEC_SIZE);
  const msgBuf = new ArrayBuffer(MSGHDR_SIZE);
  const iov = new DataView(iovBuf);
  const msg = new DataView(msgBuf);
  writePtrValue(iov, IOVEC_BASE, dataBuf);
  iov.setBigUint64(IOVEC_LEN, BigInt(maxBytes), true);
  writePtrValue(msg, MSG_NAME, addrBuf);
  msg.setUint32(MSG_NAMELEN, addrBuf.byteLength, true);
  writePtrValue(msg, MSG_IOV, iovBuf);
  writeSize(msg, MSG_IOVLEN, 1);
  writePtrValue(msg, MSG_CONTROL, controlBuf);
  writeSize(msg, MSG_CONTROLLEN, controlBuf.byteLength);
  msg.setInt32(MSG_FLAGS, flags, true);
  const n = Number(lib.symbols.recvmsg(fd, msgBuf, flags));
  if (n < 0) return -getErrno();
  const addrLen = msg.getUint32(MSG_NAMELEN, true);
  const controlLen = readSize(msg, MSG_CONTROLLEN);
  let destination: Address | undefined;
  let interfaceIndex: number | undefined;
  forEachCmsg(controlBuf, controlLen, (control, base, cmsgLen, level, type) => {
    if (level === IPPROTO_IP && type === IP_PKTINFO && cmsgLen >= CMSG_DATA + 12) {
      interfaceIndex = control.getUint32(base + CMSG_DATA, true);
      destination = addressFromBytes('ipv4', new Uint8Array(controlBuf, base + CMSG_DATA + 8, 4));
    } else if (level === IPPROTO_IPV6 && type === IPV6_PKTINFO && cmsgLen >= CMSG_DATA + 20) {
      destination = addressFromBytes('ipv6', new Uint8Array(controlBuf, base + CMSG_DATA, 16));
      interfaceIndex = control.getUint32(base + CMSG_DATA + 16, true);
    }
  });
  return {
    data: new Uint8Array(dataBuf, 0, n),
    addr: decodeAddr(addrBuf.slice(0, addrLen)),
    ...(destination === undefined ? {} : { destination }),
    ...(interfaceIndex === undefined ? {} : { interfaceIndex }),
  };
}
function readCmsgEcn(controlBuf: ArrayBuffer, controlLen: number): number | undefined {
  let ecn: number | undefined;
  forEachCmsg(controlBuf, controlLen, (control, base, cmsgLen, level, type) => {
    if (
      (level !== IPPROTO_IP || type !== IP_TOS) &&
      (level !== IPPROTO_IPV6 || type !== IPV6_TCLASS)
    )
      return;
    ecn =
      (cmsgLen >= CMSG_DATA + CMSG_DATA_LEN
        ? control.getInt32(base + CMSG_DATA, true)
        : control.getUint8(base + CMSG_DATA)) & 3;
  });
  return ecn;
}
function cmsgAlign(length: number): number {
  return (length + 7) & ~7;
}
function forEachCmsg(
  controlBuf: ArrayBuffer,
  controlLen: number,
  cb: (control: DataView, base: number, cmsgLen: number, level: number, type: number) => void,
): void {
  const control = new DataView(controlBuf);
  for (let base = 0; base + CMSG_DATA <= controlLen; ) {
    const cmsgLen = readSize(control, base + CMSG_LEN);
    if (cmsgLen < CMSG_DATA || base + cmsgLen > controlLen) break;
    const level = control.getInt32(base + CMSG_LEVEL, true);
    const type = control.getInt32(base + CMSG_TYPE, true);
    cb(control, base, cmsgLen, level, type);
    const next = base + cmsgAlign(cmsgLen);
    if (next <= base) break;
    base = next;
  }
}
function addressFromBytes(family: 'ipv4' | 'ipv6', bytes: Uint8Array): Address {
  if (family === 'ipv4') {
    const buf = new ArrayBuffer(SOCKADDR_IN_SIZE);
    const view = new DataView(buf);
    writeFamily(view, AF_INET, SOCKADDR_IN_SIZE);
    new Uint8Array(buf, 4, 4).set(bytes.subarray(0, 4));
    return decodeAddr(buf) as Address;
  }
  const buf = new ArrayBuffer(SOCKADDR_IN6_SIZE);
  const view = new DataView(buf);
  writeFamily(view, AF_INET6, SOCKADDR_IN6_SIZE);
  new Uint8Array(buf, 8, 16).set(bytes.subarray(0, 16));
  return decodeAddr(buf) as Address;
}
/**
 * Receive multiple UDP datagrams with Linux `recvmmsg(2)`.
 *
 * Returns `null` on platforms without `recvmmsg`, a negative errno when no
 * packet was received, or an array of datagrams with optional ECN metadata.
 */
export function recvmmsgBatch(
  fd: number,
  maxPackets: number,
  maxBytes: number = 65536,
  flags: number = 0,
): RecvmsgBatchPacket[] | number | null {
  const batch = createDatagramRecvBatch(maxPackets, maxBytes);
  return batch === null ? null : batch.recv(fd, flags);
}
class LinuxDatagramRecvBatch implements DatagramRecvBatch {
  #maxPackets: number;
  #msgvec: ArrayBuffer;
  #msg: DataView;
  #dataBufs: ArrayBuffer[] = [];
  #addrBufs: ArrayBuffer[] = [];
  #controlBufs: ArrayBuffer[] = [];
  #iovBufs: ArrayBuffer[] = [];
  #timeoutBuf = new ArrayBuffer(16);
  #timeout = new DataView(this.#timeoutBuf);
  constructor(maxPackets: number, maxBytes: number) {
    this.#maxPackets = maxPackets;
    this.#msgvec = new ArrayBuffer(MMSGHDR_SIZE * maxPackets);
    this.#msg = new DataView(this.#msgvec);
    for (let i = 0; i < maxPackets; i++) {
      const dataBuf = new ArrayBuffer(maxBytes);
      const addrBuf = new ArrayBuffer(128);
      const controlBuf = new ArrayBuffer(CMSG_SPACE);
      const iovBuf = new ArrayBuffer(IOVEC_SIZE);
      const iov = new DataView(iovBuf);
      const base = i * MMSGHDR_SIZE + MMSG_HDR;
      this.#dataBufs.push(dataBuf);
      this.#addrBufs.push(addrBuf);
      this.#controlBufs.push(controlBuf);
      this.#iovBufs.push(iovBuf);
      writePtrValue(iov, IOVEC_BASE, dataBuf);
      iov.setBigUint64(IOVEC_LEN, BigInt(maxBytes), true);
      writePtrValue(this.#msg, base + MSG_NAME, addrBuf);
      writePtrValue(this.#msg, base + MSG_IOV, iovBuf);
      writeSize(this.#msg, base + MSG_IOVLEN, 1);
      writePtrValue(this.#msg, base + MSG_CONTROL, controlBuf);
    }
  }
  recv(fd: number, flags: number = 0): RecvmsgBatchPacket[] | number {
    const packets: RecvmsgBatchPacket[] = [];
    const rc = this.#recvEach(fd, flags, (data, addrBuffer, addrLen, ecn) => {
      packets.push({
        data,
        addr: decodeAddr(addrBuffer.slice(0, addrLen)),
        addrBuffer,
        addrLen,
        ...(ecn === undefined ? {} : { ecn }),
      });
    });
    return rc < 0 ? rc : packets;
  }
  recvRaw(fd: number, flags: number = 0): RecvmsgBatchRawPacket[] | number {
    const packets: RecvmsgBatchRawPacket[] = [];
    const rc = this.#recvEach(fd, flags, (data, addrBuffer, addrLen, ecn) => {
      packets.push({
        data,
        addrBuffer,
        addrLen,
        ...(ecn === undefined ? {} : { ecn }),
      });
    });
    return rc < 0 ? rc : packets;
  }
  recvRawEach(fd: number, callback: RecvmsgBatchRawCallback, flags: number = 0): number {
    return this.#recvEach(fd, flags, callback);
  }
  #recvEach(fd: number, flags: number, callback: RecvmsgBatchRawCallback): number {
    const fn = (lib.symbols as any).recvmmsg;
    const msg = this.#msg;
    for (let i = 0; i < this.#maxPackets; i++) {
      const base = i * MMSGHDR_SIZE + MMSG_HDR;
      msg.setUint32(base + MSG_NAMELEN, 128, true);
      writeSize(msg, base + MSG_CONTROLLEN, CMSG_SPACE);
      msg.setInt32(base + MSG_FLAGS, 0, true);
    }
    this.#timeout.setBigUint64(0, 0n, true);
    this.#timeout.setBigUint64(8, 0n, true);
    const rc = Number(fn(fd, this.#msgvec, this.#maxPackets, flags, this.#timeoutBuf));
    if (rc < 0) return -getErrno();
    for (let i = 0; i < rc; i++) {
      const base = i * MMSGHDR_SIZE + MMSG_HDR;
      const n = msg.getUint32(i * MMSGHDR_SIZE + MMSG_LEN, true);
      const addrLen = msg.getUint32(base + MSG_NAMELEN, true);
      const controlLen = readSize(msg, base + MSG_CONTROLLEN);
      const ecn = readCmsgEcn(this.#controlBufs[i]!, controlLen);
      const addrBuffer = this.#addrBufs[i]!;
      callback(new Uint8Array(this.#dataBufs[i]!, 0, n), addrBuffer, addrLen, ecn);
    }
    return rc;
  }
}
class DarwinDatagramRecvBatch implements DatagramRecvBatch {
  #maxPackets: number;
  #msgvec: ArrayBuffer;
  #msg: DataView;
  #dataBufs: ArrayBuffer[] = [];
  #addrBufs: ArrayBuffer[] = [];
  #controlBufs: ArrayBuffer[] = [];
  #iovBufs: ArrayBuffer[] = [];
  constructor(maxPackets: number, maxBytes: number) {
    this.#maxPackets = maxPackets;
    this.#msgvec = new ArrayBuffer(MSGHDR_X_SIZE * maxPackets);
    this.#msg = new DataView(this.#msgvec);
    for (let i = 0; i < maxPackets; i++) {
      const dataBuf = new ArrayBuffer(maxBytes);
      const addrBuf = new ArrayBuffer(128);
      const controlBuf = new ArrayBuffer(CMSG_SPACE);
      const iovBuf = new ArrayBuffer(IOVEC_SIZE);
      const iov = new DataView(iovBuf);
      const base = i * MSGHDR_X_SIZE;
      this.#dataBufs.push(dataBuf);
      this.#addrBufs.push(addrBuf);
      this.#controlBufs.push(controlBuf);
      this.#iovBufs.push(iovBuf);
      writePtrValue(iov, IOVEC_BASE, dataBuf);
      iov.setBigUint64(IOVEC_LEN, BigInt(maxBytes), true);
      writePtrValue(this.#msg, base + MSG_NAME, addrBuf);
      writePtrValue(this.#msg, base + MSG_IOV, iovBuf);
      writeSize(this.#msg, base + MSG_IOVLEN, 1);
      writePtrValue(this.#msg, base + MSG_CONTROL, controlBuf);
    }
  }
  recv(fd: number, flags: number = 0): RecvmsgBatchPacket[] | number {
    const packets: RecvmsgBatchPacket[] = [];
    const rc = this.#recvEach(fd, flags, (data, addrBuffer, addrLen, ecn) => {
      packets.push({
        data,
        addr: decodeAddr(addrBuffer.slice(0, addrLen)),
        addrBuffer,
        addrLen,
        ...(ecn === undefined ? {} : { ecn }),
      });
    });
    return rc < 0 ? rc : packets;
  }
  recvRaw(fd: number, flags: number = 0): RecvmsgBatchRawPacket[] | number {
    const packets: RecvmsgBatchRawPacket[] = [];
    const rc = this.#recvEach(fd, flags, (data, addrBuffer, addrLen, ecn) => {
      packets.push({
        data,
        addrBuffer,
        addrLen,
        ...(ecn === undefined ? {} : { ecn }),
      });
    });
    return rc < 0 ? rc : packets;
  }
  recvRawEach(fd: number, callback: RecvmsgBatchRawCallback, flags: number = 0): number {
    return this.#recvEach(fd, flags, callback);
  }
  #recvEach(fd: number, flags: number, callback: RecvmsgBatchRawCallback): number {
    const fn = (lib.symbols as any).recvmsg_x;
    const msg = this.#msg;
    for (let i = 0; i < this.#maxPackets; i++) {
      const base = i * MSGHDR_X_SIZE;
      msg.setUint32(base + MSG_NAMELEN, 128, true);
      writeSize(msg, base + MSG_CONTROLLEN, CMSG_SPACE);
      msg.setInt32(base + MSG_FLAGS, 0, true);
      msg.setBigUint64(base + MSGHDR_X_DATALEN, 0n, true);
    }
    const rc = Number(fn(fd, this.#msgvec, this.#maxPackets, flags));
    if (rc < 0) return -getErrno();
    for (let i = 0; i < rc; i++) {
      const base = i * MSGHDR_X_SIZE;
      const n = Number(msg.getBigUint64(base + MSGHDR_X_DATALEN, true));
      const addrLen = msg.getUint32(base + MSG_NAMELEN, true);
      const controlLen = readSize(msg, base + MSG_CONTROLLEN);
      const ecn = readCmsgEcn(this.#controlBufs[i]!, controlLen);
      const addrBuffer = this.#addrBufs[i]!;
      callback(new Uint8Array(this.#dataBufs[i]!, 0, n), addrBuffer, addrLen, ecn);
    }
    return rc;
  }
}
/**
 * Create a reusable batch datagram receiver for hot UDP loops.
 *
 * Returned packet byte and address views are overwritten by the next `recv()`
 * call.
 *
 * @internal
 */
export function createDatagramRecvBatch(
  maxPackets: number,
  maxBytes: number = 65536,
): DatagramRecvBatch | null {
  if (maxPackets <= 0)
    return {
      recv() {
        return [];
      },
      recvRaw() {
        return [];
      },
      recvRawEach() {
        return 0;
      },
    };
  if (isDarwin)
    return typeof (lib.symbols as any).recvmsg_x === 'function'
      ? new DarwinDatagramRecvBatch(maxPackets, maxBytes)
      : null;
  if (isLinux)
    return typeof (lib.symbols as any).recvmmsg === 'function'
      ? new LinuxDatagramRecvBatch(maxPackets, maxBytes)
      : null;
  return null;
}
/**
 * Shut down part or all of a socket connection.
 *
 * Errors from `shutdown(2)` are ignored to keep close paths idempotent. Use
 * `SHUT_RD`, `SHUT_WR`, or `SHUT_RDWR`.
 *
 * ```ts no_run
 * shutdown(fd, SHUT_WR);
 * ```
 */
export function shutdown(fd: number, how: number = SHUT_RDWR): void {
  lib.symbols.shutdown(fd, how);
}
/**
 * Close a socket.
 *
 * Any of this Realm's readiness watches still pending on `fd` are withdrawn
 * first: their waiters reject with `ReadinessWithdrawnError` instead of
 * waking later on whatever the kernel next numbers `fd`. Errors from
 * `close(2)` are ignored. After calling this, the fd must not be reused by
 * user code.
 *
 * ```ts no_run
 * close(fd);
 * ```
 */
export function close(fd: number): void {
  loop.closeWatched(fd, closeSocketFd);
}
function closeSocketFd(fd: number): void {
  lib.symbols.close(fd);
}
// ---------------------------------------------------------------------------
// Convenience: errno constants (returned as negative values by the above)
// ---------------------------------------------------------------------------
/** Negative errno returned when a non-blocking operation would block.
 *
 * ```ts no_run
 * if (recv(fd) === EAGAIN) await loop.readable(fd);
 * ```
 */
export const EAGAIN = isDarwin ? -35 : -11;
/** Negative errno returned while a non-blocking connect is in progress.
 *
 * ```ts no_run
 * if (connect(fd, addr) === EINPROGRESS) await loop.writable(fd);
 * ```
 */
export const EINPROGRESS = isDarwin ? -36 : -115;
/** Negative errno returned when a peer resets the connection.
 *
 * ```ts no_run
 * if (err === ECONNRESET) console.log('peer reset');
 * ```
 */
export const ECONNRESET = isDarwin ? -54 : -104;
/** Negative errno returned when writing to a closed pipe/socket.
 *
 * ```ts no_run
 * if (send(fd, bytes) === EPIPE) console.log('closed');
 * ```
 */
export const EPIPE = isDarwin ? -32 : -32;
/** Negative errno returned when a local address is already in use.
 *
 * ```ts no_run
 * if (rc === EADDRINUSE) console.log('address busy');
 * ```
 */
export const EADDRINUSE = isDarwin ? -48 : -98;
/** Negative errno returned when a remote endpoint refuses a connection.
 *
 * ```ts no_run
 * if (rc === ECONNREFUSED) console.log('refused');
 * ```
 */
export const ECONNREFUSED = isDarwin ? -61 : -111;
// POSIX EINTR is 4 on both Darwin and Linux; per POSIX connect(2), an
// interrupted connect continues asynchronously like EINPROGRESS.
/** Negative `EINTR` return code from non-blocking `connect()`. @internal */
export const EINTR = -4;

/** Unlink a stale Unix-domain socket path before binding. Best-effort. @internal */
export function unlinkSocketPath(path: string): void {
  const pathBuf = cstr(path);
  lib.symbols.unlink(pathBuf);
}

// ---------------------------------------------------------------------------
// RawSocket — cohesive value wrapper over a raw POSIX socket fd
// ---------------------------------------------------------------------------
/**
 * Disposable wrapper around a raw POSIX socket file descriptor.
 *
 * Groups the descriptor-level syscall operations (`setNonblocking`,
 * `setsockopt`, `getsockopt`, `bind`, `listen`, `accept`, `connect`, `send`,
 * `recv`, `sendto`, `recvfrom`, ECN/packet-info/batch datagram helpers,
 * `shutdown`, `close`) onto one object with idempotent `close()` and
 * `[Symbol.dispose]()` support.
 *
 * @internal
 */
export class RawSocket {
  #fd: number;
  #closed = false;

  constructor(fd: number) {
    if (!Number.isInteger(fd) || fd < 0) {
      throw new RangeError(`RawSocket: invalid file descriptor ${fd}`);
    }
    this.#fd = fd;
  }

  /** Create and wrap a new POSIX socket descriptor. */
  static open(
    family: number = AF_INET,
    type: number = SOCK_STREAM,
    protocol: number = 0,
  ): RawSocket {
    return new RawSocket(socket(family, type, protocol));
  }

  /** Wrap an existing open file descriptor without duplicating it. */
  static fromFd(fd: number): RawSocket {
    return new RawSocket(fd);
  }

  /** Underlying POSIX file descriptor number. */
  get fd(): number {
    return this.#fd;
  }

  /** Whether `close()` has already closed this descriptor. */
  get closed(): boolean {
    return this.#closed;
  }

  /** Enable `O_NONBLOCK` via `fcntl(2)`. Returns `this` for chaining. */
  setNonblocking(): this {
    setNonblocking(this.#fd);
    return this;
  }

  /** Set a socket option via `setsockopt(2)`. Returns `this` for chaining. */
  setsockopt(level: number, optname: number, value: boolean | number | ArrayBuffer): this {
    setsockopt(this.#fd, level, optname, value);
    return this;
  }

  /** Read a socket option buffer via `getsockopt(2)`. */
  getsockopt(level: number, optname: number, bufSize: number = 4): ArrayBuffer {
    return getsockopt(this.#fd, level, optname, bufSize);
  }

  /** Join an IPv4 or IPv6 multicast group. Returns `this` for chaining. */
  joinMulticastGroup(options: {
    group: string;
    interfaceAddress?: string;
    interfaceIndex?: number;
  }): this {
    joinMulticastGroup(this.#fd, options);
    return this;
  }

  /** Leave an IPv4 or IPv6 multicast group. Returns `this` for chaining. */
  leaveMulticastGroup(options: {
    group: string;
    interfaceAddress?: string;
    interfaceIndex?: number;
  }): this {
    leaveMulticastGroup(this.#fd, options);
    return this;
  }

  /** Configure multicast outbound interface, TTL/hops, and loopback. Returns `this`. */
  setMulticastOptions(options: {
    family?: 'ipv4' | 'ipv6';
    interfaceAddress?: string;
    interfaceIndex?: number;
    ttl?: number;
    loopback?: boolean;
  }): this {
    setMulticastOptions(this.#fd, options);
    return this;
  }

  /** Query the locally bound socket address via `getsockname(2)`. */
  getsockname(): Address | UnknownAddress {
    return getsockname(this.#fd);
  }

  /** Bind the descriptor to `addr`. Returns `this` for chaining. */
  bind(addr: Address): this {
    bind(this.#fd, addr);
    return this;
  }

  /** Mark the socket as listening via `listen(2)`. Returns `this` for chaining. */
  listen(backlog: number = 128): this {
    listen(this.#fd, backlog);
    return this;
  }

  /** Accept one pending non-blocking connection, or `null` on `EAGAIN`. */
  accept(): { fd: number; addr: Address | UnknownAddress } | null {
    return accept(this.#fd);
  }

  /** Initiate a connection to `addr` (`0` on immediate connect, negative errno otherwise). */
  connect(addr: Address): number {
    return connect(this.#fd, addr);
  }

  /** Send bytes on a connected socket (`EAGAIN` negative errno if would block). */
  send(data: Uint8Array | ArrayBuffer, flags: number = 0): number {
    return send(this.#fd, data, flags);
  }

  /** Receive bytes from a connected socket, `null` on EOF, or negative errno on `EAGAIN`. */
  recv(maxBytes: number = 65536, flags: number = 0): Uint8Array | null | number {
    return recv(this.#fd, maxBytes, flags);
  }

  /** Send a datagram to `addr`. */
  sendto(data: Uint8Array | ArrayBuffer, addr: Address, flags: number = 0): number {
    return sendto(this.#fd, data, addr, flags);
  }

  /** Send a datagram to `addr` with an explicit ECN codepoint. */
  sendmsgEcn(
    data: Uint8Array | ArrayBuffer,
    addr: Address,
    ecn: number,
    flags: number = 0,
  ): number {
    return sendmsgEcn(this.#fd, data, addr, ecn, flags);
  }

  /** Send a batch of datagrams via `sendmmsg`/`sendmsg_x`. */
  sendmmsgBatch(
    packets: SendmsgBatchPacket[],
    flags: number = 0,
  ): { sent: number; errno: number | null } | null {
    return sendmmsgBatch(this.#fd, packets, flags);
  }

  /** Receive a datagram with peer address, or negative errno on `EAGAIN`. */
  recvfrom(
    maxBytes: number = 65536,
    flags: number = 0,
  ): { data: Uint8Array; addr: Address | UnknownAddress } | number {
    return recvfrom(this.#fd, maxBytes, flags);
  }

  /** Receive a datagram with peer address and optional ECN markings. */
  recvmsgEcn(
    maxBytes: number = 65536,
    flags: number = 0,
  ): { data: Uint8Array; addr: Address | UnknownAddress; ecn?: number } | number {
    return recvmsgEcn(this.#fd, maxBytes, flags);
  }

  /** Receive a datagram with peer address and local packet info (destination/interface). */
  recvmsgPacketInfo(
    maxBytes: number = 65536,
    flags: number = 0,
  ):
    | {
        data: Uint8Array;
        addr: Address | UnknownAddress;
        destination?: Address;
        interfaceIndex?: number;
      }
    | number {
    return recvmsgPacketInfo(this.#fd, maxBytes, flags);
  }

  /** Receive a batch of datagrams via `recvmmsg`/`recvmsg_x`. */
  recvmmsgBatch(
    maxPackets: number,
    maxBytes: number = 65536,
    flags: number = 0,
  ): RecvmsgBatchPacket[] | number | null {
    return recvmmsgBatch(this.#fd, maxPackets, maxBytes, flags);
  }

  /** Shut down one or both halves of the socket. */
  shutdown(how: number = SHUT_RDWR): void {
    shutdown(this.#fd, how);
  }

  /** Close the descriptor. Idempotent. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    close(this.#fd);
  }

  /** Detach ownership of the fd without closing it and return the raw fd. */
  intoFd(): number {
    if (this.#closed) throw new Error('RawSocket: descriptor already closed');
    this.#closed = true;
    return this.#fd;
  }

  /** Close the descriptor when leaving a `using` block. */
  [Symbol.dispose](): void {
    this.close();
  }
}
