/**
 * internal:runtime/poll — portable `poll(2)` fallback event-loop backend.
 *
 * Exposes `PollBackend`, implementing `LoopBackend` from
 * `internal:runtime/loop-contract` over `poll(2)`. Used on Linux when
 * `io_uring_setup(2)` is blocked by seccomp or kernel policy, and testable
 * directly on macOS as well.
 *
 * Reference: [poll(2)](https://man7.org/linux/man-pages/man2/poll.2.html).
 *
 * @internal
 */
import { dlopen } from 'fino:ffi';
import { MinHeap, type MinHeapIndexHooks } from 'internal:collections/min-heap';
import { errnoFn, LIBC, readErrno } from 'internal:io/platform';
import { suppressSignal, unwatchSignal, watchSignal } from 'internal:process';
import { elapsedMillis } from 'internal:runtime/clock';
import {
  EVFILT_COMPLETION,
  EVFILT_READ,
  EVFILT_SIGNAL,
  EVFILT_TIMER,
  EVFILT_WRITE,
  type LoopBackend,
  type LoopEvent,
} from './loop-contract.ts';

interface PollWatch {
  fd: number;
  userData: number;
}

interface PollTimer {
  id: number;
  deadline: number;
  sequence: number;
  heapIndex: number;
}

const POLL_TIMER_HOOKS: MinHeapIndexHooks<PollTimer> = {
  getIndex: (timer) => timer.heapIndex,
  setIndex: (timer, index) => {
    timer.heapIndex = index;
  },
};

function comparePollTimers(a: PollTimer, b: PollTimer): number {
  return a.deadline - b.deadline || a.sequence - b.sequence;
}

function openLib() {
  return dlopen(LIBC, {
    poll: { parameters: ['buffer', 'usize', 'i32'], result: 'i32' },
    open: { parameters: ['buffer', 'i32', 'i32'], result: 'i32' },
    read: { parameters: ['i32', 'buffer', 'usize'], result: 'isize' },
    close: { parameters: ['i32'], result: 'i32' },
    [errnoFn]: { parameters: [], result: 'pointer' },
  });
}

type PollLib = ReturnType<typeof openLib>;

/** Optional syscall hooks for deterministic `PollBackend` tests. @internal */
export interface PollBackendDeps {
  poll(fds: ArrayBuffer, nfds: number, timeoutMs: number): number | bigint;
  open(path: ArrayBuffer, flags: number, mode: number): number | bigint;
  read(fd: number, buf: ArrayBuffer, len: number): number | bigint;
  close(fd: number): number | bigint;
  errno(): number;
}

let _lib: PollLib | null = null;
function getLib(): PollLib {
  return (_lib ??= openLib());
}

function defaultDeps(): PollBackendDeps {
  const lib = getLib();
  return {
    poll: (fds, nfds, timeoutMs) => lib.symbols.poll(fds, nfds, timeoutMs),
    open: (path, flags, mode) => lib.symbols.open(path, flags, mode),
    read: (fd, buf, len) => lib.symbols.read(fd, buf, len),
    close: (fd) => lib.symbols.close(fd),
    errno: () => readErrno(lib),
  };
}

const EINTR = 4;
const MAX_POLL_TIMEOUT_MS = 0x7fffffff;
const POLLIN = 1;
const POLLOUT = 4;
const POLLERR = 8;
const POLLHUP = 16;
const POLLNVAL = 32;
const SIGNAL_DRAIN_SIZE = 128;

function readPollEvent(view: DataView, index: number): { fd: number; revents: number } {
  const base = index * 8;
  return {
    fd: view.getInt32(base, true),
    revents: view.getInt16(base + 6, true),
  };
}

/**
 * `poll(2)`-backed implementation of `LoopBackend`.
 *
 * Readiness watches preserve both kernel `fd` (emitted as `ident`) and opaque
 * `userData` (emitted as `udata`). One-shot watches are consumed on firing,
 * persistent reads survive, timers track monotonic deadlines via
 * `elapsedMillis()`, and `asyncOpen`/`asyncRead`/`asyncClose` run inline and
 * queue `EVFILT_COMPLETION` events.
 *
 * @internal
 */
export class PollBackend implements LoopBackend {
  readonly kind = 'poll' as const;
  readonly #deps: PollBackendDeps;
  readonly #reads = new Map<number, PollWatch>();
  readonly #writes = new Map<number, PollWatch>();
  readonly #persistentReads = new Map<number, PollWatch>();
  readonly #timerHeap = new MinHeap<PollTimer>(comparePollTimers, POLL_TIMER_HOOKS);
  readonly #timerById = new Map<number, PollTimer>();
  #nextTimerSeq = 0;
  readonly #completions: LoopEvent[] = [];
  readonly #signalFds = new Map<number, number>();
  readonly #signalFdToSig = new Map<number, number>();
  readonly #signalFdToToken = new Map<number, number>();
  #pollCap = 16;
  #pollBuf = new ArrayBuffer(16 * 8);
  #pollView = new DataView(this.#pollBuf);
  readonly #pollIndexByFd = new Map<number, number>();
  readonly #signalDrainBuf = new ArrayBuffer(SIGNAL_DRAIN_SIZE);

  constructor(deps: PollBackendDeps = defaultDeps()) {
    this.#deps = deps;
  }

  /** Register a one-shot watch for read readiness on `fd`. */
  addRead(fd: number, userData: number = fd): void {
    this.#reads.set(fd, { fd, userData });
  }

  /** Register a persistent read readiness watch on `fd`. */
  addPersistentRead(fd: number, userData: number = fd): void {
    this.#persistentReads.set(fd, { fd, userData });
  }

  /** Register a one-shot watch for write readiness on `fd`. */
  addWrite(fd: number, userData: number = fd): void {
    this.#writes.set(fd, { fd, userData });
  }

  /** Cancel any read watch (one-shot or persistent) on `fd`. */
  removeRead(fd: number): void {
    this.#reads.delete(fd);
    this.#persistentReads.delete(fd);
  }

  /** Cancel any write watch on `fd`. */
  removeWrite(fd: number): void {
    this.#writes.delete(fd);
  }

  /** Arm a one-shot monotonic timer firing after `ms` milliseconds. */
  addTimer(id: number, ms: number): void {
    const deadline = elapsedMillis() + Math.max(0, ms);
    const existing = this.#timerById.get(id);
    if (existing !== undefined) {
      existing.deadline = deadline;
      existing.sequence = this.#nextTimerSeq++;
      this.#timerHeap.update(existing);
      return;
    }
    const timer: PollTimer = {
      id,
      deadline,
      sequence: this.#nextTimerSeq++,
      heapIndex: -1,
    };
    this.#timerById.set(id, timer);
    this.#timerHeap.push(timer);
  }

  /** Cancel a pending timer before it fires. */
  removeTimer(id: number): void {
    const timer = this.#timerById.get(id);
    if (timer === undefined) return;
    this.#timerById.delete(id);
    this.#timerHeap.delete(timer);
  }

  /** Watch Unix signal `signo` via the process-wide signal watch pipe. */
  addSignal(signo: number, userData: number = signo): void {
    if (this.#signalFds.has(signo)) return;
    const fd = watchSignal(signo);
    this.#signalFds.set(signo, fd);
    this.#signalFdToSig.set(fd, signo);
    this.#signalFdToToken.set(fd, userData);
    this.#persistentReads.set(fd, { fd, userData });
  }

  /** Stop watching signal `signo` and close its signal watch. */
  removeSignal(signo: number): void {
    const fd = this.#signalFds.get(signo);
    if (fd === undefined) return;
    this.#signalFds.delete(signo);
    this.#signalFdToSig.delete(fd);
    this.#signalFdToToken.delete(fd);
    this.#persistentReads.delete(fd);
    unwatchSignal(fd);
  }

  #drainDueTimers(now: number, events: LoopEvent[]): void {
    while (this.#timerHeap.size > 0 && this.#timerHeap.peek()!.deadline <= now) {
      const timer = this.#timerHeap.pop()!;
      this.#timerById.delete(timer.id);
      events.push({ ident: timer.id, filter: EVFILT_TIMER, flags: 0, res: 0 });
    }
  }

  #nextTimerDelay(timeoutMs: number | null): number {
    let delay = timeoutMs === null ? -1 : Math.max(0, timeoutMs);
    const earliest = this.#timerHeap.peek();
    if (earliest !== undefined) {
      const timerDelay = Math.max(0, Math.ceil(earliest.deadline - elapsedMillis()));
      delay = delay < 0 ? timerDelay : Math.min(delay, timerDelay);
    }
    return delay < 0 ? -1 : Math.min(MAX_POLL_TIMEOUT_MS, Math.max(0, Math.ceil(delay)));
  }

  #ensurePollCapacity(needed: number): void {
    if (needed <= this.#pollCap) return;
    let nextCap = this.#pollCap;
    while (nextCap < needed) nextCap <<= 1;
    this.#pollCap = nextCap;
    this.#pollBuf = new ArrayBuffer(nextCap * 8);
    this.#pollView = new DataView(this.#pollBuf);
  }

  #fillPollBuffer(): number {
    const indexByFd = this.#pollIndexByFd;
    indexByFd.clear();
    const maxEntries = this.#reads.size + this.#persistentReads.size + this.#writes.size;
    if (maxEntries === 0) return 0;
    this.#ensurePollCapacity(maxEntries);
    const view = this.#pollView;
    let count = 0;

    for (const fd of this.#reads.keys()) {
      const base = count * 8;
      view.setInt32(base, fd, true);
      view.setInt16(base + 4, POLLIN, true);
      view.setInt16(base + 6, 0, true);
      indexByFd.set(fd, count++);
    }
    for (const fd of this.#persistentReads.keys()) {
      if (!indexByFd.has(fd)) {
        const base = count * 8;
        view.setInt32(base, fd, true);
        view.setInt16(base + 4, POLLIN, true);
        view.setInt16(base + 6, 0, true);
        indexByFd.set(fd, count++);
      }
    }
    for (const fd of this.#writes.keys()) {
      const existing = indexByFd.get(fd);
      if (existing !== undefined) {
        view.setInt16(existing * 8 + 4, POLLIN | POLLOUT, true);
      } else {
        const base = count * 8;
        view.setInt32(base, fd, true);
        view.setInt16(base + 4, POLLOUT, true);
        view.setInt16(base + 6, 0, true);
        indexByFd.set(fd, count++);
      }
    }
    return count;
  }

  /** Block until backend events are ready or `timeoutMs` elapses. */
  wait(timeoutMs: number | null = null): LoopEvent[] {
    const events = this.#completions.splice(0);
    this.#drainDueTimers(elapsedMillis(), events);
    if (events.length > 0) return events;
    const nfds = this.#fillPollBuffer();
    const pollTimeout = this.#nextTimerDelay(timeoutMs);
    const buf = this.#pollBuf;
    const view = this.#pollView;
    const deadline = pollTimeout > 0 ? elapsedMillis() + pollTimeout : null;
    let currentTimeout = pollTimeout;
    let rc: number;
    while (true) {
      rc = Number(this.#deps.poll(buf, nfds, currentTimeout));
      if (rc >= 0 || this.#deps.errno() !== EINTR) break;
      if (deadline !== null) {
        currentTimeout = Math.min(
          MAX_POLL_TIMEOUT_MS,
          Math.max(0, Math.ceil(deadline - elapsedMillis())),
        );
      }
    }
    if (rc < 0) return events;
    this.#drainDueTimers(elapsedMillis(), events);
    if (rc === 0) return events;
    for (let i = 0; i < nfds; i++) {
      const { fd, revents } = readPollEvent(view, i);
      if (revents === 0) continue;
      const readiness = revents | (revents & (POLLERR | POLLHUP | POLLNVAL) ? POLLIN | POLLOUT : 0);
      const signo = this.#signalFdToSig.get(fd);
      if (signo !== undefined && readiness & POLLIN) {
        this.#deps.read(fd, this.#signalDrainBuf, SIGNAL_DRAIN_SIZE);
        events.push({
          ident: signo,
          udata: this.#signalFdToToken.get(fd) ?? signo,
          filter: EVFILT_SIGNAL,
          flags: 0,
          res: readiness,
        });
        continue;
      }
      if (readiness & POLLIN) {
        const oneShot = this.#reads.get(fd);
        if (oneShot !== undefined) {
          this.#reads.delete(fd);
          events.push({
            ident: oneShot.fd,
            udata: oneShot.userData,
            filter: EVFILT_READ,
            flags: 0,
            data: 0,
            res: readiness,
          });
        }
        const persistent = this.#persistentReads.get(fd);
        if (persistent !== undefined) {
          events.push({
            ident: persistent.fd,
            udata: persistent.userData,
            filter: EVFILT_READ,
            flags: 0,
            data: 0,
            res: readiness,
          });
        }
      }
      if (readiness & POLLOUT) {
        const writeWatch = this.#writes.get(fd);
        if (writeWatch !== undefined) {
          this.#writes.delete(fd);
          events.push({
            ident: writeWatch.fd,
            udata: writeWatch.userData,
            filter: EVFILT_WRITE,
            flags: 0,
            res: readiness,
          });
        }
      }
    }
    return events;
  }

  /** Collect ready events without blocking. */
  poll(): LoopEvent[] {
    return this.wait(0);
  }

  /** No-op flush: poll keeps registrations in memory. */
  flush(): number {
    return 0;
  }

  /** Poll has no single aggregate descriptor and always reports `-1`. */
  pollFd(): number {
    return -1;
  }

  /** Perform `open(2)` inline and queue an `EVFILT_COMPLETION` event. */
  asyncOpen(pathBuf: ArrayBuffer, flags: number, mode: number, userData: number): void {
    const fd = Number(this.#deps.open(pathBuf, flags, mode));
    this.#completions.push({ ident: userData, filter: EVFILT_COMPLETION, flags: 0, res: fd });
  }

  /** Perform `read(2)` inline and queue an `EVFILT_COMPLETION` event. */
  asyncRead(fd: number, buf: ArrayBuffer, len: number, userData: number): void {
    const n = Number(this.#deps.read(fd, buf, len));
    this.#completions.push({ ident: userData, filter: EVFILT_COMPLETION, flags: 0, res: n });
  }

  /** Perform `close(2)` inline and queue an `EVFILT_COMPLETION` event. */
  asyncClose(fd: number, userData: number): void {
    const rc = Number(this.#deps.close(fd));
    this.#completions.push({ ident: userData, filter: EVFILT_COMPLETION, flags: 0, res: rc });
  }

  /** Close all signal watches and clear in-memory watch tables. */
  destroy(): void {
    for (const fd of this.#signalFds.values()) unwatchSignal(fd);
    this.#reads.clear();
    this.#writes.clear();
    this.#persistentReads.clear();
    this.#timerHeap.clear();
    this.#timerById.clear();
    this.#pollIndexByFd.clear();
    this.#completions.length = 0;
    this.#signalFds.clear();
    this.#signalFdToSig.clear();
    this.#signalFdToToken.clear();
  }
}

/**
 * Create a fresh `PollBackend` instance.
 *
 * @internal
 */
export function create(): PollBackend {
  return new PollBackend();
}

/**
 * Suppress `signo`'s default disposition process-wide without registering a watch.
 *
 * @internal
 */
export function suppressSignalDefault(signo: number): void {
  suppressSignal(signo);
}

export { EVFILT_COMPLETION, EVFILT_READ, EVFILT_SIGNAL, EVFILT_TIMER, EVFILT_WRITE };
