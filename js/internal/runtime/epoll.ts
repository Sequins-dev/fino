/**
 * internal:runtime/epoll — Linux `epoll(7)` event-loop backend.
 *
 * Exposes `EpollBackend`, implementing `LoopBackend` from
 * `internal:runtime/loop-contract` directly over `epoll_create1(2)`,
 * `epoll_ctl(2)`, and `epoll_wait(2)`.
 *
 * ## ABI note (`struct epoll_event`)
 *
 * Linux defines `struct epoll_event` with `__attribute__((__packed__))` on
 * `x86_64` (12 bytes: `uint32_t events` at offset 0, `uint64_t data` at
 * offset 4) and naturally aligned on `aarch64` / `arm64` (16 bytes:
 * `uint32_t events` at offset 0, 4-byte pad, `uint64_t data` at offset 8).
 * `epollEventLayout()` selects the matching layout for the target CPU
 * architecture and can be overridden in tests to verify both layouts on any
 * host platform.
 *
 * Reference: [epoll(7)](https://man7.org/linux/man-pages/man7/epoll.7.html).
 *
 * @internal
 */
import { dlopen } from 'fino:ffi';
import { LIBC, errnoFn, readErrno } from 'internal:io/platform';
import { arch, suppressSignal, unwatchSignal, watchSignal } from 'internal:process';
import { elapsedMillis } from 'internal:runtime/clock';
import {
  EV_EOF,
  EVFILT_COMPLETION,
  EVFILT_READ,
  EVFILT_SIGNAL,
  EVFILT_TIMER,
  EVFILT_WRITE,
  type LoopBackend,
  type LoopEvent,
} from './loop-contract.ts';

/** `epoll_create1(2)` close-on-exec flag (`O_CLOEXEC` on Linux). @internal */
export const EPOLL_CLOEXEC = 0x80000;

/** `epoll_ctl(2)` operation: register a descriptor. @internal */
export const EPOLL_CTL_ADD = 1;
/** `epoll_ctl(2)` operation: remove a descriptor. @internal */
export const EPOLL_CTL_DEL = 2;
/** `epoll_ctl(2)` operation: update a descriptor's interest mask. @internal */
export const EPOLL_CTL_MOD = 3;

/** Readable readiness mask. @internal */
export const EPOLLIN = 0x001;
/** Urgent/out-of-band data mask. @internal */
export const EPOLLPRI = 0x002;
/** Writable readiness mask. @internal */
export const EPOLLOUT = 0x004;
/** Error condition mask (always reported implicitly by epoll). @internal */
export const EPOLLERR = 0x008;
/** Hangup condition mask (always reported implicitly by epoll). @internal */
export const EPOLLHUP = 0x010;
/** Peer stream-socket half-close mask. @internal */
export const EPOLLRDHUP = 0x2000;
/** One-shot epoll flag. @internal */
export const EPOLLONESHOT = 0x40000000;
/** Edge-triggered epoll flag. @internal */
export const EPOLLET = 0x80000000;

/** Maximum signed 32-bit timeout accepted by `epoll_wait(2)`. @internal */
export const MAX_EPOLL_TIMEOUT_MS = 0x7fffffff;

// Linux errno values (identical on x86_64 and aarch64).
const EPERM = 1;
const ENOENT = 2;
const EINTR = 4;
const EBADF = 9;
const EEXIST = 17;

const DEFAULT_MAX_EVENTS = 256;
// 128 bytes matches both sizeof(struct signalfd_siginfo) and the drain buffer
// used by PollBackend / IoUringBackend for the watchSignal pipe.
const SIGNAL_DRAIN_SIZE = 128;
const U32_FACTOR = 4294967296;

/** Byte layout of Linux `struct epoll_event` for a specific CPU architecture. @internal */
export interface EpollEventLayout {
  readonly size: number;
  readonly eventsOffset: number;
  readonly dataOffset: number;
}

const LAYOUT_PACKED_12: EpollEventLayout = {
  size: 12,
  eventsOffset: 0,
  dataOffset: 4,
};

const LAYOUT_ALIGNED_16: EpollEventLayout = {
  size: 16,
  eventsOffset: 0,
  dataOffset: 8,
};

/**
 * Return the `struct epoll_event` layout for `targetArch` (defaults to the
 * host architecture reported by `internal:process`).
 *
 * @internal
 */
export function epollEventLayout(targetArch: string = arch): EpollEventLayout {
  if (targetArch === 'x86_64' || targetArch === 'x64' || targetArch === 'x86') {
    return LAYOUT_PACKED_12;
  }
  return LAYOUT_ALIGNED_16;
}

/**
 * Encode one `struct epoll_event` entry at `index` inside `view` using `layout`.
 *
 * @internal
 */
export function writeEpollEvent(
  view: DataView,
  index: number,
  layout: EpollEventLayout,
  events: number,
  data: number,
): void {
  const base = index * layout.size;
  view.setUint32(base + layout.eventsOffset, events >>> 0, true);
  if (layout.dataOffset === 8) {
    view.setUint32(base + 4, 0, true);
  }
  const lo = data >>> 0;
  const hi = Math.floor(data / U32_FACTOR) >>> 0;
  view.setUint32(base + layout.dataOffset, lo, true);
  view.setUint32(base + layout.dataOffset + 4, hi, true);
}

/**
 * Decode one `struct epoll_event` entry at `index` inside `view` using `layout`.
 *
 * @internal
 */
export function readEpollEvent(
  view: DataView,
  index: number,
  layout: EpollEventLayout,
): { events: number; data: number } {
  const base = index * layout.size;
  const events = view.getUint32(base + layout.eventsOffset, true);
  const lo = view.getUint32(base + layout.dataOffset, true);
  const hi = view.getUint32(base + layout.dataOffset + 4, true);
  return { events, data: hi * U32_FACTOR + lo };
}

/**
 * Clamp a non-negative millisecond duration into the signed 32-bit range
 * `[0, 0x7fffffff]` accepted by `epoll_wait(2)`.
 *
 * @internal
 */
export function clampEpollTimeoutMs(ms: number): number {
  if (!Number.isFinite(ms)) return ms === Infinity ? MAX_EPOLL_TIMEOUT_MS : 0;
  if (ms <= 0) return 0;
  const ceiled = Math.ceil(ms);
  return ceiled > MAX_EPOLL_TIMEOUT_MS ? MAX_EPOLL_TIMEOUT_MS : ceiled;
}

/**
 * Injectable syscall interface used by `EpollBackend`.
 *
 * Production binds Linux `libc.so.6` lazily; cross-platform tests inject a
 * deterministic mock so both `x86_64` (12B) and `aarch64` (16B) event layouts,
 * state transitions, error paths, and retry loops are verified on macOS too.
 *
 * @internal
 */
export interface EpollSyscalls {
  epollCreate1(flags: number): number;
  epollCtl(epfd: number, op: number, fd: number, eventBuf: ArrayBuffer | null): number;
  epollWait(epfd: number, eventsBuf: ArrayBuffer, maxEvents: number, timeoutMs: number): number;
  close(fd: number): number;
  read(fd: number, buf: ArrayBuffer, len: number): number;
  open(pathBuf: ArrayBuffer, flags: number, mode: number): number;
  errno(): number;
  watchSignal?(signo: number): number;
  unwatchSignal?(fd: number): void;
  nowMillis?(): number;
}

/** Construction options for `EpollBackend`. @internal */
export interface EpollBackendOptions {
  /** Override CPU architecture for `struct epoll_event` ABI layout. */
  arch?: string;
  /** Injectable syscall layer for deterministic cross-platform tests. */
  syscalls?: EpollSyscalls;
  /** Maximum events returned per `epoll_wait(2)` call (defaults to 256). */
  maxEvents?: number;
}

function openLib() {
  return dlopen(LIBC, {
    epoll_create1: { parameters: ['i32'], result: 'i32' },
    epoll_ctl: { parameters: ['i32', 'i32', 'i32', 'buffer'], result: 'i32' },
    epoll_wait: { parameters: ['i32', 'buffer', 'i32', 'i32'], result: 'i32' },
    open: { parameters: ['buffer', 'i32', 'i32'], result: 'i32', variadic: 2 },
    read: { parameters: ['i32', 'buffer', 'usize'], result: 'isize' },
    close: { parameters: ['i32'], result: 'i32' },
    [errnoFn]: { parameters: [], result: 'pointer' },
  });
}

type EpollLib = ReturnType<typeof openLib>;

let _lib: EpollLib | null = null;
function getLib(): EpollLib {
  return (_lib ??= openLib());
}

function createLibcSyscalls(dummyEventBuf: ArrayBuffer): EpollSyscalls {
  const lib = getLib();
  return {
    epollCreate1(flags: number): number {
      return Number(lib.symbols.epoll_create1(flags));
    },
    epollCtl(epfd: number, op: number, fd: number, eventBuf: ArrayBuffer | null): number {
      // Passing a valid scratch buffer for EPOLL_CTL_DEL is safe across all
      // Linux kernels and avoids raw pointer casts through FFI.
      return Number(lib.symbols.epoll_ctl(epfd, op, fd, eventBuf ?? dummyEventBuf));
    },
    epollWait(epfd: number, eventsBuf: ArrayBuffer, maxEvents: number, timeoutMs: number): number {
      return Number(lib.symbols.epoll_wait(epfd, eventsBuf, maxEvents, timeoutMs));
    },
    close(fd: number): number {
      return Number(lib.symbols.close(fd));
    },
    read(fd: number, buf: ArrayBuffer, len: number): number {
      return Number(lib.symbols.read(fd, buf, len));
    },
    open(pathBuf: ArrayBuffer, flags: number, mode: number): number {
      return Number(lib.symbols.open(pathBuf, flags, mode));
    },
    errno(): number {
      return readErrno(lib);
    },
  };
}

interface FdWatchState {
  oneShotRead: number | undefined;
  persistentRead: number | undefined;
  oneShotWrite: number | undefined;
  signal: { signo: number; userData: number } | undefined;
  /** Currently installed kernel epoll interest mask (`0` when not registered). */
  installedMask: number;
  /** True when `epoll_ctl` rejected the fd with `EPERM` (e.g. regular file). */
  alwaysReady: boolean;
}

function desiredMask(state: FdWatchState): number {
  let mask = 0;
  if (state.oneShotRead !== undefined || state.persistentRead !== undefined) {
    mask |= EPOLLIN | EPOLLRDHUP;
  } else if (state.signal !== undefined) {
    mask |= EPOLLIN;
  }
  if (state.oneShotWrite !== undefined) {
    mask |= EPOLLOUT;
  }
  return mask;
}

/**
 * Linux `epoll(7)` implementation of `LoopBackend`.
 *
 * Tracks one-shot read, persistent read, one-shot write, and signal watches
 * independently per descriptor so one-shot and persistent reads never mask
 * each other and simultaneous read+write watches share a single kernel
 * registration (`EPOLL_CTL_ADD` / `EPOLL_CTL_MOD` / `EPOLL_CTL_DEL`).
 *
 * Regular files and other descriptors rejected by `epoll_ctl(2)` with `EPERM`
 * fall back to immediate readiness (matching `poll(2)` semantics). Timers use
 * the monotonic runtime clock (`elapsedMillis()`), signals use the process-wide
 * `watchSignal()` pipe registered on the epoll fd, and `asyncOpen`/`asyncRead`/
 * `asyncClose` execute inline and queue `EVFILT_COMPLETION` events with
 * negative errno on failure.
 *
 * @internal
 */
export class EpollBackend implements LoopBackend {
  readonly kind = 'epoll' as const;
  readonly #layout: EpollEventLayout;
  readonly #maxEvents: number;
  readonly #ctlBuf: ArrayBuffer;
  readonly #ctlView: DataView;
  readonly #eventsBuf: ArrayBuffer;
  readonly #eventsView: DataView;
  readonly #signalDrainBuf = new ArrayBuffer(SIGNAL_DRAIN_SIZE);
  readonly #syscalls: EpollSyscalls;
  readonly #watchSignal: (signo: number) => number;
  readonly #unwatchSignal: (fd: number) => void;
  readonly #now: () => number;
  readonly #epfd: number;
  readonly #watches = new Map<number, FdWatchState>();
  readonly #alwaysReadyFds = new Set<number>();
  readonly #timers = new Map<number, number>();
  readonly #signalFds = new Map<number, number>();
  readonly #completions: LoopEvent[] = [];
  #destroyed = false;

  constructor(options?: EpollBackendOptions) {
    const layout = epollEventLayout(options?.arch);
    const maxEvents = Math.max(1, Math.trunc(options?.maxEvents ?? DEFAULT_MAX_EVENTS));
    const ctlBuf = new ArrayBuffer(layout.size);
    const eventsBuf = new ArrayBuffer(layout.size * maxEvents);
    const syscalls = options?.syscalls ?? createLibcSyscalls(ctlBuf);

    const epfd = syscalls.epollCreate1(EPOLL_CLOEXEC);
    if (epfd < 0) {
      const err = syscalls.errno();
      throw new Error(`epoll_create1 failed: ${epfd} (errno=${err})`);
    }

    this.#layout = layout;
    this.#maxEvents = maxEvents;
    this.#ctlBuf = ctlBuf;
    this.#ctlView = new DataView(ctlBuf);
    this.#eventsBuf = eventsBuf;
    this.#eventsView = new DataView(eventsBuf);
    this.#syscalls = syscalls;
    this.#watchSignal = syscalls.watchSignal ?? watchSignal;
    this.#unwatchSignal = syscalls.unwatchSignal ?? unwatchSignal;
    this.#now = syscalls.nowMillis ?? elapsedMillis;
    this.#epfd = epfd;
  }

  /** Return the byte layout of `struct epoll_event` used by this instance. */
  get layout(): EpollEventLayout {
    return this.#layout;
  }

  /** Return this backend's pollable epoll descriptor, or `-1` once destroyed. */
  pollFd(): number {
    return this.#destroyed ? -1 : this.#epfd;
  }

  /** No-op flush: `epoll_ctl(2)` applies watch updates immediately. */
  flush(): number {
    return 0;
  }

  #getOrCreateWatch(fd: number): FdWatchState {
    let state = this.#watches.get(fd);
    if (state === undefined) {
      state = {
        oneShotRead: undefined,
        persistentRead: undefined,
        oneShotWrite: undefined,
        signal: undefined,
        installedMask: 0,
        alwaysReady: false,
      };
      this.#watches.set(fd, state);
    }
    return state;
  }

  #ctlAdd(fd: number, state: FdWatchState, mask: number): void {
    writeEpollEvent(this.#ctlView, 0, this.#layout, mask, fd);
    const rc = this.#syscalls.epollCtl(this.#epfd, EPOLL_CTL_ADD, fd, this.#ctlBuf);
    if (rc === 0) {
      state.installedMask = mask;
      state.alwaysReady = false;
      this.#alwaysReadyFds.delete(fd);
      return;
    }
    const err = this.#syscalls.errno();
    if (err === EEXIST) {
      const modRc = this.#syscalls.epollCtl(this.#epfd, EPOLL_CTL_MOD, fd, this.#ctlBuf);
      if (modRc === 0) {
        state.installedMask = mask;
        state.alwaysReady = false;
        this.#alwaysReadyFds.delete(fd);
        return;
      }
      const modErr = this.#syscalls.errno();
      if (modErr === ENOENT || modErr === EBADF) {
        this.#dropWatch(fd);
        return;
      }
      throw new Error(`epoll_ctl(MOD after EEXIST, fd=${fd}) failed: errno=${modErr}`);
    }
    if (err === EPERM) {
      state.installedMask = 0;
      state.alwaysReady = true;
      this.#alwaysReadyFds.add(fd);
      return;
    }
    if (err === EBADF || err === ENOENT) {
      this.#dropWatch(fd);
      return;
    }
    this.#dropWatch(fd);
    throw new Error(`epoll_ctl(ADD, fd=${fd}) failed: errno=${err}`);
  }

  #ctlMod(fd: number, state: FdWatchState, mask: number): void {
    writeEpollEvent(this.#ctlView, 0, this.#layout, mask, fd);
    const rc = this.#syscalls.epollCtl(this.#epfd, EPOLL_CTL_MOD, fd, this.#ctlBuf);
    if (rc === 0) {
      state.installedMask = mask;
      return;
    }
    const err = this.#syscalls.errno();
    if (err === ENOENT) {
      // Descriptor was closed and reopened with the same number; re-add it.
      state.installedMask = 0;
      this.#ctlAdd(fd, state, mask);
      return;
    }
    if (err === EPERM) {
      state.installedMask = 0;
      state.alwaysReady = true;
      this.#alwaysReadyFds.add(fd);
      return;
    }
    if (err === EBADF) {
      this.#dropWatch(fd);
      return;
    }
    throw new Error(`epoll_ctl(MOD, fd=${fd}) failed: errno=${err}`);
  }

  #ctlDel(fd: number, state: FdWatchState): void {
    if (state.installedMask !== 0 && !state.alwaysReady) {
      const rc = this.#syscalls.epollCtl(this.#epfd, EPOLL_CTL_DEL, fd, null);
      if (rc < 0) {
        const err = this.#syscalls.errno();
        if (err !== ENOENT && err !== EBADF) {
          throw new Error(`epoll_ctl(DEL, fd=${fd}) failed: errno=${err}`);
        }
      }
    }
    this.#dropWatch(fd);
  }

  #dropWatch(fd: number): void {
    this.#watches.delete(fd);
    this.#alwaysReadyFds.delete(fd);
  }

  #syncFd(fd: number, state: FdWatchState): void {
    const want = desiredMask(state);
    if (want === 0) {
      this.#ctlDel(fd, state);
      return;
    }
    if (state.alwaysReady) {
      this.#alwaysReadyFds.add(fd);
      return;
    }
    if (want === state.installedMask) return;
    if (state.installedMask === 0) {
      this.#ctlAdd(fd, state, want);
    } else {
      this.#ctlMod(fd, state, want);
    }
  }

  /** Register a one-shot watch for read readiness on `fd`. */
  addRead(fd: number, userData: number = fd): void {
    if (this.#destroyed) return;
    const state = this.#getOrCreateWatch(fd);
    state.oneShotRead = userData;
    this.#syncFd(fd, state);
  }

  /** Register a persistent watch for read readiness on `fd`. */
  addPersistentRead(fd: number, userData: number = fd): void {
    if (this.#destroyed) return;
    const state = this.#getOrCreateWatch(fd);
    state.persistentRead = userData;
    this.#syncFd(fd, state);
  }

  /** Register a one-shot watch for write readiness on `fd`. */
  addWrite(fd: number, userData: number = fd): void {
    if (this.#destroyed) return;
    const state = this.#getOrCreateWatch(fd);
    state.oneShotWrite = userData;
    this.#syncFd(fd, state);
  }

  /** Cancel any read watch (one-shot or persistent) on `fd`. */
  removeRead(fd: number): void {
    if (this.#destroyed) return;
    const state = this.#watches.get(fd);
    if (state === undefined) return;
    state.oneShotRead = undefined;
    state.persistentRead = undefined;
    this.#syncFd(fd, state);
  }

  /** Cancel any write watch on `fd`. */
  removeWrite(fd: number): void {
    if (this.#destroyed) return;
    const state = this.#watches.get(fd);
    if (state === undefined) return;
    state.oneShotWrite = undefined;
    this.#syncFd(fd, state);
  }

  /** Arm a one-shot monotonic timer firing after `ms` milliseconds. */
  addTimer(id: number, ms: number): void {
    if (this.#destroyed) return;
    const duration = Number.isNaN(ms) ? 0 : Math.max(0, ms);
    this.#timers.set(id, this.#now() + duration);
  }

  /** Cancel a pending timer before it fires. */
  removeTimer(id: number): void {
    this.#timers.delete(id);
  }

  /** Watch POSIX signal `signo` via the process-wide signal watch pipe. */
  addSignal(signo: number, userData: number = signo): void {
    if (this.#destroyed) return;
    const existingFd = this.#signalFds.get(signo);
    if (existingFd !== undefined) {
      const existing = this.#watches.get(existingFd);
      if (existing?.signal !== undefined) existing.signal.userData = userData;
      return;
    }
    const fd = this.#watchSignal(signo);
    this.#signalFds.set(signo, fd);
    const state = this.#getOrCreateWatch(fd);
    state.signal = { signo, userData };
    try {
      this.#syncFd(fd, state);
    } catch (error) {
      this.#signalFds.delete(signo);
      state.signal = undefined;
      this.#dropWatch(fd);
      this.#unwatchSignal(fd);
      throw error;
    }
  }

  /** Stop watching signal `signo` and close its signal watch descriptor. */
  removeSignal(signo: number): void {
    const fd = this.#signalFds.get(signo);
    if (fd === undefined) return;
    this.#signalFds.delete(signo);
    if (!this.#destroyed) {
      const state = this.#watches.get(fd);
      if (state !== undefined) {
        state.signal = undefined;
        this.#syncFd(fd, state);
      }
    }
    this.#unwatchSignal(fd);
  }

  #drainDueTimers(now: number, events: LoopEvent[]): void {
    for (const [id, deadline] of this.#timers) {
      if (deadline <= now) {
        this.#timers.delete(id);
        events.push({ ident: id, udata: id, filter: EVFILT_TIMER, flags: 0, res: 0 });
      }
    }
  }

  #earliestTimerDeadline(): number {
    let earliest = Infinity;
    for (const deadline of this.#timers.values()) {
      if (deadline < earliest) earliest = deadline;
    }
    return earliest;
  }

  #drainAlwaysReady(events: LoopEvent[]): void {
    if (this.#alwaysReadyFds.size === 0) return;
    for (const fd of [...this.#alwaysReadyFds]) {
      const state = this.#watches.get(fd);
      if (state === undefined) {
        this.#alwaysReadyFds.delete(fd);
        continue;
      }
      if (state.oneShotRead !== undefined) {
        const token = state.oneShotRead;
        state.oneShotRead = undefined;
        events.push({
          ident: fd,
          udata: token,
          filter: EVFILT_READ,
          flags: 0,
          data: 0,
          res: EPOLLIN,
        });
      }
      if (state.persistentRead !== undefined) {
        events.push({
          ident: fd,
          udata: state.persistentRead,
          filter: EVFILT_READ,
          flags: 0,
          data: 0,
          res: EPOLLIN,
        });
      }
      if (state.oneShotWrite !== undefined) {
        const token = state.oneShotWrite;
        state.oneShotWrite = undefined;
        events.push({
          ident: fd,
          udata: token,
          filter: EVFILT_WRITE,
          flags: 0,
          res: EPOLLOUT,
        });
      }
      if (desiredMask(state) === 0) {
        this.#dropWatch(fd);
      }
    }
  }

  #epollWait(targetDeadline: number, nonBlocking: boolean): number {
    for (;;) {
      let waitMs: number;
      if (nonBlocking) {
        waitMs = 0;
      } else if (targetDeadline === Infinity) {
        waitMs = -1;
      } else {
        waitMs = clampEpollTimeoutMs(targetDeadline - this.#now());
      }
      const n = this.#syscalls.epollWait(this.#epfd, this.#eventsBuf, this.#maxEvents, waitMs);
      if (n >= 0) return n;
      const err = this.#syscalls.errno();
      if (err === EINTR) {
        if (!nonBlocking && targetDeadline !== Infinity && this.#now() >= targetDeadline) {
          return 0;
        }
        continue;
      }
      throw new Error(`epoll_wait failed: errno=${err}`);
    }
  }

  #harvestEvents(count: number, events: LoopEvent[]): void {
    for (let i = 0; i < count; i++) {
      const { events: revents, data: fd } = readEpollEvent(this.#eventsView, i, this.#layout);
      const state = this.#watches.get(fd);
      if (state === undefined) continue;

      const isReadable = (revents & (EPOLLIN | EPOLLPRI | EPOLLHUP | EPOLLRDHUP | EPOLLERR)) !== 0;
      const isWritable = (revents & (EPOLLOUT | EPOLLHUP | EPOLLERR)) !== 0;
      const readFlags = (revents & (EPOLLHUP | EPOLLRDHUP | EPOLLERR)) !== 0 ? EV_EOF : 0;
      const writeFlags = (revents & (EPOLLHUP | EPOLLERR)) !== 0 ? EV_EOF : 0;

      let stateChanged = false;

      if (isReadable) {
        if (state.signal !== undefined && (revents & EPOLLIN) !== 0) {
          // Drain the signal watch fd so level-triggered epoll does not spin.
          this.#syscalls.read(fd, this.#signalDrainBuf, SIGNAL_DRAIN_SIZE);
          events.push({
            ident: state.signal.signo,
            udata: state.signal.userData,
            filter: EVFILT_SIGNAL,
            flags: 0,
            res: revents,
          });
        }
        if (state.oneShotRead !== undefined) {
          const token = state.oneShotRead;
          state.oneShotRead = undefined;
          stateChanged = true;
          events.push({
            ident: fd,
            udata: token,
            filter: EVFILT_READ,
            flags: readFlags,
            data: 0,
            res: revents,
          });
        }
        if (state.persistentRead !== undefined) {
          events.push({
            ident: fd,
            udata: state.persistentRead,
            filter: EVFILT_READ,
            flags: readFlags,
            data: 0,
            res: revents,
          });
        }
      }

      if (isWritable && state.oneShotWrite !== undefined) {
        const token = state.oneShotWrite;
        state.oneShotWrite = undefined;
        stateChanged = true;
        events.push({
          ident: fd,
          udata: token,
          filter: EVFILT_WRITE,
          flags: writeFlags,
          res: revents,
        });
      }

      if (stateChanged) {
        this.#syncFd(fd, state);
      }
    }
  }

  /**
   * Wait until backend events are ready or `timeoutMs` elapses.
   *
   * `wait(0)` (and `poll()`) still executes a non-blocking `epoll_wait(..., 0)`
   * so already-ready descriptors are harvested alongside due timers and queued
   * completions.
   */
  wait(timeoutMs: number | null = null): LoopEvent[] {
    if (this.#destroyed) return [];
    const events = this.#completions.splice(0);
    const startNow = this.#now();
    this.#drainDueTimers(startNow, events);
    this.#drainAlwaysReady(events);

    const callerNonBlocking = timeoutMs !== null && (Number.isNaN(timeoutMs) || timeoutMs <= 0);
    const nonBlocking = events.length > 0 || callerNonBlocking;

    let targetDeadline = Infinity;
    if (!nonBlocking) {
      const callerDeadline = timeoutMs === null ? Infinity : startNow + timeoutMs;
      targetDeadline = Math.min(callerDeadline, this.#earliestTimerDeadline());
    }

    const readyCount = this.#epollWait(targetDeadline, nonBlocking);
    if (readyCount > 0) {
      this.#harvestEvents(readyCount, events);
    }
    this.#drainDueTimers(this.#now(), events);
    return events;
  }

  /** Collect ready events without blocking. */
  poll(): LoopEvent[] {
    return this.wait(0);
  }

  /** Perform `open(2)` inline and queue an `EVFILT_COMPLETION` event (`-errno` on failure). */
  asyncOpen(pathBuf: ArrayBuffer, flags: number, mode: number, userData: number): void {
    if (this.#destroyed) return;
    const fd = this.#syscalls.open(pathBuf, flags, mode);
    const res = fd < 0 ? -(this.#syscalls.errno() || 1) : fd;
    this.#completions.push({ ident: userData, filter: EVFILT_COMPLETION, flags: 0, res });
  }

  /** Perform `read(2)` inline and queue an `EVFILT_COMPLETION` event (`-errno` on failure). */
  asyncRead(fd: number, buf: ArrayBuffer, len: number, userData: number): void {
    if (this.#destroyed) return;
    const n = this.#syscalls.read(fd, buf, len);
    const res = n < 0 ? -(this.#syscalls.errno() || 1) : n;
    this.#completions.push({ ident: userData, filter: EVFILT_COMPLETION, flags: 0, res });
  }

  /** Perform `close(2)` inline and queue an `EVFILT_COMPLETION` event (`-errno` on failure). */
  asyncClose(fd: number, userData: number): void {
    if (this.#destroyed) return;
    const rc = this.#syscalls.close(fd);
    const res = rc < 0 ? -(this.#syscalls.errno() || 1) : rc;
    this.#completions.push({ ident: userData, filter: EVFILT_COMPLETION, flags: 0, res });
  }

  /** Idempotently release all signal watches and close the epoll descriptor. */
  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    for (const fd of this.#signalFds.values()) {
      this.#unwatchSignal(fd);
    }
    this.#signalFds.clear();
    this.#watches.clear();
    this.#alwaysReadyFds.clear();
    this.#timers.clear();
    this.#completions.length = 0;
    this.#syscalls.close(this.#epfd);
  }
}

/**
 * Create a fresh `EpollBackend` instance.
 *
 * @internal
 */
export function create(options?: EpollBackendOptions): EpollBackend {
  return new EpollBackend(options);
}

/**
 * Suppress `signo`'s default disposition process-wide without registering a watch.
 *
 * @internal
 */
export function suppressSignalDefault(signo: number): void {
  suppressSignal(signo);
}

export { EV_EOF, EVFILT_COMPLETION, EVFILT_READ, EVFILT_SIGNAL, EVFILT_TIMER, EVFILT_WRITE };
