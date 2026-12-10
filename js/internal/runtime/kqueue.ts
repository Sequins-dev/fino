/**
 * internal:runtime/kqueue — low-level kqueue backend for macOS/BSD.
 *
 * Wraps `kqueue(2)` and `kevent(2)` via FFI (`fino:ffi`) and exposes
 * `KqueueBackend`, implementing `LoopBackend` from
 * `internal:runtime/loop-contract`. Loaded as `internal:runtime/loop-backend`
 * on macOS.
 *
 * Reference: [kevent(2)](https://man.freebsd.org/cgi/man.cgi?query=kevent&sektion=2),
 * including `EV_RECEIPT` for registration without consuming ready events.
 *
 * ## struct kevent layout (macOS 64-bit, 32 bytes)
 *
 * - offset  0: `ident`  (`uint64`) — fd, timer id, pid, or signal number
 * - offset  8: `filter` (`int16`)  — `EVFILT_*`
 * - offset 10: `flags`  (`uint16`) — `EV_ADD` / `EV_DELETE` / `EV_ONESHOT` / etc.
 * - offset 12: `fflags` (`uint32`) — filter-specific flags (`NOTE_EXIT`, `NOTE_*`)
 * - offset 16: `data`   (`int64`)  — bytes available, timer ms, or receipt errno
 * - offset 24: `udata`  (`uint64`) — caller-supplied opaque token
 *
 * @internal
 */
import { dlopen, Pointer } from 'fino:ffi';
import type { DynamicLibrary } from 'fino:ffi';
import { timespecParts } from 'internal:runtime/clock';
import { readErrno } from 'internal:io/platform';
import { holdSignal, releaseSignal, suppressSignal } from 'internal:process';
import {
  EV_ADD_ENABLE_CLEAR,
  EV_ADD_ENABLE_ONESHOT,
  EV_DELETE,
  EV_EOF,
  EV_ERROR,
  EV_RECEIPT,
  EVFILT_PROC,
  EVFILT_READ,
  EVFILT_SIGNAL,
  EVFILT_TIMER,
  EVFILT_VNODE,
  EVFILT_WRITE,
  type LoopBackend,
  type LoopEvent,
} from './loop-contract.ts';

type KqueueLib = DynamicLibrary<{
  kqueue: { parameters: []; result: 'i32' };
  kevent: { parameters: ['i32', 'usize', 'i32', 'usize', 'i32', 'usize']; result: 'i32' };
  close: { parameters: ['i32']; result: 'i32' };
  __error: { parameters: []; result: 'pointer' };
}>;

let _lib: KqueueLib | null = null;
function getLib(): KqueueLib {
  return (_lib ??= dlopen('/usr/lib/libSystem.B.dylib', {
    kqueue: { parameters: [], result: 'i32' },
    kevent: { parameters: ['i32', 'usize', 'i32', 'usize', 'i32', 'usize'], result: 'i32' },
    close: { parameters: ['i32'], result: 'i32' },
    __error: { parameters: [], result: 'pointer' },
  }));
}

// POSIX errno values
const EINTR = 4;
const ENOENT = 2;
const EBADF = 9;

// EVFILT_PROC fflags
const NOTE_EXIT = 2147483648;

/** Vnode flag emitted when the watched file or directory is deleted. @internal */
export const NOTE_DELETE = 1;
/** Vnode flag emitted when file data or directory entries change. @internal */
export const NOTE_WRITE = 2;
/** Vnode flag emitted when file size increases. @internal */
export const NOTE_EXTEND = 4;
/** Vnode flag emitted when metadata changes. @internal */
export const NOTE_ATTRIB = 8;
/** Vnode flag emitted when link count changes. @internal */
export const NOTE_LINK = 16;
/** Vnode flag emitted when the watched path is renamed. @internal */
export const NOTE_RENAME = 32;
/** Vnode flag emitted when access is revoked, such as unmount. @internal */
export const NOTE_REVOKE = 64;

const KEVENT_SIZE = 32;
const MAX_EVENTS = 256;
const MAX_PENDING = 64;
const U32_FACTOR = 4294967296;

// Pre-allocated scratch buffers for synchronous single-call syscalls.
const _changeBuf = new ArrayBuffer(KEVENT_SIZE);
const _changeView = new DataView(_changeBuf);
const _changePtr = Pointer.addr(_changeBuf);
const _eventBuf = new ArrayBuffer(KEVENT_SIZE * MAX_EVENTS);
const _eventView = new DataView(_eventBuf);
const _eventPtr = Pointer.addr(_eventBuf);
const _zeroTs = new ArrayBuffer(16);
const _zeroTsPtr = Pointer.addr(_zeroTs);
const _tsBuf = new ArrayBuffer(16);
const _tsView = new DataView(_tsBuf);
const _tsPtr = Pointer.addr(_tsBuf);
// Keep every backing ArrayBuffer strongly reachable from live instances so V8
// cannot collect a buffer whose raw address was cached in a `*_Ptr` bigint.
const _scratchBuffers = [_changeBuf, _eventBuf, _zeroTs, _tsBuf] as const;

interface Kevent extends LoopEvent {
  fflags: number;
  data: number;
  udata: number;
}

function writeU64(view: DataView, offset: number, value: number): void {
  const lo = value >>> 0;
  const hi = Math.floor(value / U32_FACTOR) >>> 0;
  view.setUint32(offset, lo, true);
  view.setUint32(offset + 4, hi, true);
}

function writeI64(view: DataView, offset: number, value: number): void {
  const lo = value >>> 0;
  const hi = Math.floor(value / U32_FACTOR);
  view.setUint32(offset, lo, true);
  view.setInt32(offset + 4, hi, true);
}

function readU64(view: DataView, offset: number): number {
  const lo = view.getUint32(offset, true);
  const hi = view.getUint32(offset + 4, true);
  return hi * U32_FACTOR + lo;
}

function readI64(view: DataView, offset: number): number {
  const lo = view.getUint32(offset, true);
  const hi = view.getInt32(offset + 4, true);
  return hi * U32_FACTOR + lo;
}

function writeKevent(
  view: DataView,
  index: number,
  ident: number,
  filter: number,
  flags: number,
  fflags: number,
  data: number,
  udata: number,
): void {
  const base = index * KEVENT_SIZE;
  writeU64(view, base + 0, ident);
  view.setInt16(base + 8, filter, true);
  view.setUint16(base + 10, flags, true);
  view.setUint32(base + 12, fflags, true);
  writeI64(view, base + 16, data);
  writeU64(view, base + 24, udata);
}

function readKevent(view: DataView, index: number): Kevent {
  const base = index * KEVENT_SIZE;
  return {
    ident: readU64(view, base + 0),
    filter: view.getInt16(base + 8, true),
    flags: view.getUint16(base + 10, true),
    fflags: view.getUint32(base + 12, true),
    data: readI64(view, base + 16),
    udata: readU64(view, base + 24),
  };
}

function makeTimespecPtr(ms: number | null): bigint {
  if (ms === null) return 0n;
  if (ms === 0) return _zeroTsPtr;
  const [sec, nsec] = timespecParts(ms);
  writeI64(_tsView, 0, sec);
  writeI64(_tsView, 8, nsec);
  return _tsPtr;
}

/**
 * macOS/BSD kqueue implementation of `LoopBackend`.
 *
 * Each instance owns its kqueue descriptor, per-instance pending changelist
 * buffer, and held signal set. Pending readiness and timer changes are batched
 * and flushed automatically on `wait()`, `flush()`, or when the batch fills.
 *
 * @internal
 */
export class KqueueBackend implements LoopBackend {
  readonly kind = 'kqueue' as const;
  readonly fd: number;
  readonly #lib: KqueueLib;
  readonly #scratch = _scratchBuffers;
  readonly #signals = new Set<number>();
  readonly #pendingBuf = new ArrayBuffer(KEVENT_SIZE * MAX_PENDING);
  readonly #pendingView = new DataView(this.#pendingBuf);
  readonly #pendingPtr = Pointer.addr(this.#pendingBuf);
  #pendingCount = 0;

  constructor() {
    const lib = getLib();
    const fd = lib.symbols.kqueue();
    if (fd < 0) throw new Error(`kqueue() failed: ${fd}`);
    this.#lib = lib;
    this.fd = fd;
  }

  #errno(): number {
    return readErrno(this.#lib);
  }

  #kevent(
    changeBuf: ArrayBuffer | null,
    changePtr: bigint,
    nChanges: number,
    timeoutPtr: bigint,
  ): Kevent[] {
    let n: number;
    do {
      n = this.#lib.symbols.kevent(this.fd, changePtr, nChanges, _eventPtr, MAX_EVENTS, timeoutPtr);
    } while (n < 0 && this.#errno() === EINTR);
    if (n < 0) {
      throw new Error(`kevent failed: errno=${this.#errno()}`);
    }
    const events: Kevent[] = [];
    for (let i = 0; i < n; i++) {
      const ev = readKevent(_eventView, i);
      if (ev.flags & EV_ERROR) {
        if (ev.data === ENOENT || ev.data === EBADF) continue;
        const relatedChanges: Kevent[] = [];
        if (changeBuf !== null) {
          const view = new DataView(changeBuf);
          for (let index = 0; index < nChanges; index++) {
            const change = readKevent(view, index);
            if (change.ident === ev.ident && change.filter === ev.filter) {
              relatedChanges.push(change);
            }
          }
        }
        throw new Error(
          `kevent change error: errno=${ev.data} ident=${ev.ident} filter=${ev.filter} flags=${ev.flags} udata=${ev.udata} kqueue=${this.fd} changes=${JSON.stringify(relatedChanges)}`,
        );
      }
      events.push(ev);
    }
    return events;
  }

  #registerChanges(view: DataView, changePtr: bigint, nChanges: number): void {
    // Without receipt space, a benign failed cancellation stops the syscall
    // before later changes are installed. Give every change its own receipt;
    // EV_RECEIPT also prevents this flush from consuming ready one-shot events.
    for (let index = 0; index < nChanges; index++) {
      const offset = index * KEVENT_SIZE + 10;
      view.setUint16(offset, view.getUint16(offset, true) | EV_RECEIPT, true);
    }
    let n: number;
    do {
      n = this.#lib.symbols.kevent(this.fd, changePtr, nChanges, _eventPtr, nChanges, _zeroTsPtr);
    } while (n < 0 && this.#errno() === EINTR);
    if (n < 0) {
      throw new Error(`kevent register failed: errno=${this.#errno()}`);
    }
    for (let index = 0; index < n; index++) {
      const receipt = readKevent(_eventView, index);
      if (receipt.data !== 0 && receipt.data !== ENOENT && receipt.data !== EBADF) {
        throw new Error(
          `kevent register failed: errno=${receipt.data} ident=${receipt.ident} filter=${receipt.filter} flags=${receipt.flags} udata=${receipt.udata} kqueue=${this.fd}`,
        );
      }
    }
  }

  #queueChange(
    ident: number,
    filter: number,
    flags: number,
    fflags: number,
    data: number,
    udata: number,
  ): void {
    // Only the final state of an ident/filter pair can be observed after this
    // batch is submitted. In particular, do not install an already-cancelled
    // watch: its descriptor may have been closed and reused before the flush.
    for (let index = this.#pendingCount - 1; index >= 0; index--) {
      const offset = index * KEVENT_SIZE;
      if (
        readU64(this.#pendingView, offset) === ident &&
        this.#pendingView.getInt16(offset + 8, true) === filter
      ) {
        writeKevent(this.#pendingView, index, ident, filter, flags, fflags, data, udata);
        return;
      }
    }
    if (this.#pendingCount >= MAX_PENDING) {
      this.#registerChanges(this.#pendingView, this.#pendingPtr, this.#pendingCount);
      this.#pendingCount = 0;
    }
    writeKevent(this.#pendingView, this.#pendingCount++, ident, filter, flags, fflags, data, udata);
  }

  /** Return this backend's pollable kqueue descriptor. */
  pollFd(): number {
    return this.fd;
  }

  /** Watch `fd` for one-shot read readiness. */
  addRead(fd: number, userData: number = fd): void {
    this.#queueChange(fd, EVFILT_READ, EV_ADD_ENABLE_ONESHOT, 0, 0, userData);
  }

  /** Watch `fd` for one-shot write readiness. */
  addWrite(fd: number, userData: number = fd): void {
    this.#queueChange(fd, EVFILT_WRITE, EV_ADD_ENABLE_ONESHOT, 0, 0, userData);
  }

  /** Watch `fd` persistently for read readiness (`EV_CLEAR`). */
  addPersistentRead(fd: number, userData: number = fd): void {
    this.#queueChange(fd, EVFILT_READ, EV_ADD_ENABLE_CLEAR, 0, 0, userData);
  }

  /** Cancel any read watch on `fd`. */
  removeRead(fd: number): void {
    this.#queueChange(fd, EVFILT_READ, EV_DELETE, 0, 0, 0);
  }

  /** Cancel any write watch on `fd`. */
  removeWrite(fd: number): void {
    this.#queueChange(fd, EVFILT_WRITE, EV_DELETE, 0, 0, 0);
  }

  /** Arm a one-shot timer firing after `ms` milliseconds. */
  addTimer(id: number, ms: number): void {
    this.#queueChange(id, EVFILT_TIMER, EV_ADD_ENABLE_ONESHOT, 0, ms, id);
  }

  /** Cancel a pending timer. */
  removeTimer(id: number): void {
    this.#queueChange(id, EVFILT_TIMER, EV_DELETE, 0, 0, 0);
  }

  /** Watch `pid` for exit; returns `false` if the process already exited. */
  addProc(pid: number, userData: number = pid): boolean {
    writeKevent(_changeView, 0, pid, EVFILT_PROC, EV_ADD_ENABLE_ONESHOT, NOTE_EXIT, 0, userData);
    const n = this.#lib.symbols.kevent(this.fd, _changePtr, 1, 0n, 0, _zeroTsPtr);
    return n >= 0;
  }

  /** Remove a process-exit watch for `pid`. */
  removeProc(pid: number): void {
    writeKevent(_changeView, 0, pid, EVFILT_PROC, EV_DELETE, 0, 0, 0);
    this.#registerChanges(_changeView, _changePtr, 1);
  }

  /** Non-blocking poll for ready events without flushing queued changes. */
  poll(): Kevent[] {
    return this.#kevent(null, 0n, 0, _zeroTsPtr);
  }

  /** Submit queued changes with `EV_RECEIPT` without consuming ready events. */
  flush(): number {
    const changes = this.#pendingCount;
    if (changes === 0) return 0;
    this.#pendingCount = 0;
    this.#registerChanges(this.#pendingView, this.#pendingPtr, changes);
    return changes;
  }

  /** Flush queued changes and block until events arrive or `timeoutMs` elapses. */
  wait(timeoutMs: number | null = null): Kevent[] {
    const changes = this.#pendingCount;
    const changeBuf = changes > 0 ? this.#pendingBuf : null;
    const changePtr = changes > 0 ? this.#pendingPtr : 0n;
    this.#pendingCount = 0;
    return this.#kevent(changeBuf, changePtr, changes, makeTimespecPtr(timeoutMs));
  }

  /** Watch `fd` persistently for vnode filesystem events (`EVFILT_VNODE`). */
  addVnode(fd: number, fflags: number, userData: number = fd): void {
    writeKevent(_changeView, 0, fd, EVFILT_VNODE, EV_ADD_ENABLE_CLEAR, fflags, 0, userData);
    this.#registerChanges(_changeView, _changePtr, 1);
  }

  /** Remove a vnode watch for `fd`. */
  removeVnode(fd: number): void {
    writeKevent(_changeView, 0, fd, EVFILT_VNODE, EV_DELETE, 0, 0, 0);
    this.#lib.symbols.kevent(this.fd, _changePtr, 1, 0n, 0, _zeroTsPtr);
  }

  /** Watch `signo` persistently via `EVFILT_SIGNAL`. */
  addSignal(signo: number, userData: number = signo): void {
    if (!this.#signals.has(signo)) {
      holdSignal(signo);
      this.#signals.add(signo);
    }
    writeKevent(_changeView, 0, signo, EVFILT_SIGNAL, EV_ADD_ENABLE_CLEAR, 0, 0, userData);
    this.#registerChanges(_changeView, _changePtr, 1);
  }

  /** Stop watching `signo` and release this backend's hold on it. */
  removeSignal(signo: number): void {
    writeKevent(_changeView, 0, signo, EVFILT_SIGNAL, EV_DELETE, 0, 0, 0);
    this.#lib.symbols.kevent(this.fd, _changePtr, 1, 0n, 0, _zeroTsPtr);
    if (this.#signals.delete(signo)) releaseSignal(signo);
  }

  /** Release all signal holds and close the kqueue descriptor. */
  destroy(): void {
    for (const signo of this.#signals) releaseSignal(signo);
    this.#signals.clear();
    this.#pendingCount = 0;
    this.#lib.symbols.close(this.fd);
  }
}

/**
 * Create a new `KqueueBackend` event-loop instance.
 *
 * @internal
 */
export function create(): KqueueBackend {
  return new KqueueBackend();
}

/**
 * Suppress `signo`'s current disposition process-wide without registering a watch.
 *
 * @internal
 */
export function suppressSignalDefault(signo: number): void {
  suppressSignal(signo);
}

export {
  EV_EOF,
  EV_ERROR,
  EVFILT_PROC,
  EVFILT_READ,
  EVFILT_SIGNAL,
  EVFILT_TIMER,
  EVFILT_VNODE,
  EVFILT_WRITE,
};
