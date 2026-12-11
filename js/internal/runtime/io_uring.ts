/**
 * internal:runtime/io_uring — low-level io_uring backend via raw Linux syscalls.
 *
 * Exposes `IoUringBackend`, implementing `LoopBackend` from
 * `internal:runtime/loop-contract` directly over `io_uring_setup(2)`,
 * `io_uring_enter(2)`, and `mmap(2)` without depending on `liburing`.
 *
 * Reference: [io_uring(7)](https://man7.org/linux/man-pages/man7/io_uring.7.html).
 *
 * @internal
 */
import { dlopen, Pointer } from 'fino:ffi';
import { ptrAddress } from 'internal:ffi/marshal';
import { timespecParts } from 'internal:runtime/clock';
import { LIBC, errnoFn, readErrno } from 'internal:io/platform';
import { suppressSignal, unwatchSignal, watchSignal } from 'internal:process';
import {
  EVFILT_COMPLETION,
  EVFILT_READ,
  EVFILT_SIGNAL,
  EVFILT_TIMER,
  EVFILT_WRITE,
  type LoopBackend,
  type LoopEvent,
} from './loop-contract.ts';

interface SqRingOffsets {
  head: number;
  tail: number;
  ring_mask: number;
  ring_entries: number;
  array: number;
}

interface CqRingOffsets {
  head: number;
  tail: number;
  ring_mask: number;
  cqes: number;
}

interface CqeEvent extends LoopEvent {
  res: number;
}

function openLib() {
  return dlopen(LIBC, {
    syscall: {
      parameters: ['i64', 'i64', 'i64', 'i64', 'i64', 'i64', 'i64'],
      result: 'i64',
    },
    [errnoFn]: { parameters: [], result: 'pointer' },
    mmap: { parameters: ['pointer', 'usize', 'i32', 'i32', 'i32', 'i64'], result: 'pointer' },
    munmap: { parameters: ['pointer', 'usize'], result: 'i32' },
    close: { parameters: ['i32'], result: 'i32' },
    read: { parameters: ['i32', 'buffer', 'usize'], result: 'isize' },
  });
}

export type IoUringLib = ReturnType<typeof openLib>;

let _lib: IoUringLib | null = null;
function getLib(): IoUringLib {
  return (_lib ??= openLib());
}

const USER_DATA_SHIFT = 48n;
const USER_DATA_MASK = (1n << USER_DATA_SHIFT) - 1n;
const USER_DATA_READ = 1n;
const USER_DATA_WRITE = 2n;
const USER_DATA_TIMER = 3n;
const USER_DATA_FILE = 4n;
const USER_DATA_SIGNAL = 5n;
const USER_DATA_TIMER_CANCEL = 6n;
const USER_DATA_WAIT_TIMER = 7n;
const USER_DATA_POLL_CANCEL = 8n;
const USER_DATA_WAIT_TIMER_CANCEL = 9n;
const FIRST_POLL_ID = 4294967296;
const MAX_POLL_ID = Number(USER_DATA_MASK);
const MAP_FAILED = 0xffffffffffffffffn;

// Syscall numbers (identical on x86_64 and arm64 Linux)
const SYS_IO_URING_SETUP = 425n;
const SYS_IO_URING_ENTER = 426n;

// io_uring_enter flags
const IORING_ENTER_GETEVENTS = 1;

// mmap constants
const PROT_READ = 1;
const PROT_WRITE = 2;
const MAP_SHARED = 1;
const MAP_POPULATE = 32768;

// io_uring mmap offsets
const IORING_OFF_SQ_RING = 0n;
const IORING_OFF_CQ_RING = 134217728n;
const IORING_OFF_SQES = 268435456n;

// io_uring SQE opcodes
const IORING_OP_POLL_ADD = 6;
const IORING_OP_POLL_REMOVE = 7;
const IORING_OP_TIMEOUT = 11;
const IORING_OP_TIMEOUT_REMOVE = 12;
const IORING_OP_OPENAT = 18;
const IORING_OP_CLOSE = 19;
const IORING_OP_READ = 22;

// poll(2) event masks
const POLLIN = 1;
const POLLOUT = 4;

// AT_FDCWD: relative to current working directory
const AT_FDCWD = -100;
// Use current file position for IORING_OP_READ (equivalent to read(2) with no offset)
const IORING_READ_AT_CURPOS = 18446744073709551615n;

// Signals arrive as bytes on a process-wide watch pipe (internal:process watchSignal)
const SIGNAL_DRAIN_SIZE = 128;

const EINTR = 4;
const ECANCELED = 125;

function isMapFailed(ptr: ArrayBuffer | null): boolean {
  return ptr === null || ptrAddress(ptr) === MAP_FAILED;
}

function bufPtr(ab: ArrayBuffer): bigint {
  return Pointer.addr(ab);
}

function packUserData(kind: bigint, ident: number): bigint {
  return (kind << USER_DATA_SHIFT) | (BigInt(ident) & USER_DATA_MASK);
}

function unpackUserData(raw: bigint): { kind: bigint; ident: number } {
  return {
    kind: raw >> USER_DATA_SHIFT,
    ident: Number(raw & USER_DATA_MASK),
  };
}

/**
 * Linux `io_uring` implementation of `LoopBackend`.
 *
 * Owns the ring file descriptor, mmap'd submission/completion rings, SQE array,
 * and buffer-lifetime maps that retain async operands until their CQEs arrive.
 *
 * @internal
 */
export class IoUringBackend implements LoopBackend {
  readonly kind = 'io_uring' as const;
  readonly #lib: IoUringLib;
  readonly #ringFd: number;
  readonly #sqRing: object;
  readonly #sqRingSize: number;
  readonly #sqWords: Uint32Array;
  readonly #sqMask: number;
  readonly #sqHeadIdx: number;
  readonly #sqTailIdx: number;
  readonly #sqArrayIdx: number;
  readonly #cqRing: object;
  readonly #cqRingSize: number;
  readonly #cqWords: Uint32Array;
  readonly #cqI32: Int32Array;
  readonly #cqU64: BigUint64Array | null;
  readonly #cqView: DataView;
  readonly #cqMask: number;
  readonly #cqHeadIdx: number;
  readonly #cqTailIdx: number;
  readonly #cqesOff: number;
  readonly #sqes: object;
  readonly #sqesSize: number;
  readonly #sqeU32: Uint32Array;
  readonly #sqeU64: BigUint64Array;
  readonly #sqEntries: number;
  readonly #signalDrainBuf = new ArrayBuffer(SIGNAL_DRAIN_SIZE);
  #pendingSubmissions = 0;
  readonly #timerBufs = new Map<number, ArrayBuffer>();
  readonly #waitTimerBufs = new Map<number, ArrayBuffer>();
  readonly #canceledTimers = new Set<number>();
  #nextWaitTimerId = 1;
  readonly #fileBufs = new Map<number, ArrayBuffer[]>();
  #nextPollId = FIRST_POLL_ID;
  readonly #readPolls = new Map<number, { fd: number; userData: number }>();
  readonly #currentReadPolls = new Map<number, number>();
  readonly #writePolls = new Map<number, { fd: number; userData: number }>();
  readonly #currentWritePolls = new Map<number, number>();
  readonly #persistentReads = new Map<number, number>();
  readonly #persistentReadByFd = new Map<number, number>();
  readonly #signalFds = new Map<number, number>();
  readonly #signalFdToSig = new Map<number, number>();
  readonly #signalFdToToken = new Map<number, number>();
  #destroyed = false;

  constructor(entries: number = 256, lib: IoUringLib = getLib()) {
    this.#lib = lib;
    // Allocate io_uring_params (120 bytes, zero-filled)
    const params = new ArrayBuffer(120);
    const ringFd = Number(this.#syscall(SYS_IO_URING_SETUP, BigInt(entries), bufPtr(params)));
    if (ringFd < 0) throw new Error(`io_uring_setup failed: ${ringFd}`);
    const pView = new DataView(params);
    const sqEntries = pView.getUint32(0, true);
    const cqEntries = pView.getUint32(4, true);
    const sqOff: SqRingOffsets = {
      head: pView.getUint32(40 + 0, true),
      tail: pView.getUint32(40 + 4, true),
      ring_mask: pView.getUint32(40 + 8, true),
      ring_entries: pView.getUint32(40 + 12, true),
      array: pView.getUint32(40 + 24, true),
    };
    const cqOff: CqRingOffsets = {
      head: pView.getUint32(80 + 0, true),
      tail: pView.getUint32(80 + 4, true),
      ring_mask: pView.getUint32(80 + 8, true),
      cqes: pView.getUint32(80 + 20, true),
    };
    const sqRingSize = sqOff.array + sqEntries * 4;
    const cqRingSize = cqOff.cqes + cqEntries * 16;
    const sqesSize = sqEntries * 64;
    let sqRing: ArrayBuffer | null = null;
    let cqRing: ArrayBuffer | null = null;
    let sqes: ArrayBuffer | null = null;
    let sqWords: Uint32Array | null = null;
    let cqWords: Uint32Array | null = null;
    let sqeU32: Uint32Array | null = null;
    let sqeU64: BigUint64Array | null = null;
    let cqBuf: ArrayBuffer | null = null;
    try {
      sqRing = lib.symbols.mmap(
        Pointer.null(),
        sqRingSize,
        PROT_READ | PROT_WRITE,
        MAP_SHARED | MAP_POPULATE,
        ringFd,
        IORING_OFF_SQ_RING,
      );
      if (isMapFailed(sqRing)) {
        sqRing = null;
        throw new Error('io_uring mmap failed');
      }
      cqRing = lib.symbols.mmap(
        Pointer.null(),
        cqRingSize,
        PROT_READ | PROT_WRITE,
        MAP_SHARED | MAP_POPULATE,
        ringFd,
        IORING_OFF_CQ_RING,
      );
      if (isMapFailed(cqRing)) {
        cqRing = null;
        throw new Error('io_uring mmap failed');
      }
      sqes = lib.symbols.mmap(
        Pointer.null(),
        sqesSize,
        PROT_READ | PROT_WRITE,
        MAP_SHARED | MAP_POPULATE,
        ringFd,
        IORING_OFF_SQES,
      );
      if (isMapFailed(sqes)) {
        sqes = null;
        throw new Error('io_uring mmap failed');
      }
      sqWords = new Uint32Array(Pointer.view(sqRing!, sqRingSize));
      cqBuf = Pointer.view(cqRing!, cqRingSize);
      cqWords = new Uint32Array(cqBuf);
      const sqesBuf = Pointer.view(sqes!, sqesSize);
      sqeU32 = new Uint32Array(sqesBuf);
      sqeU64 = new BigUint64Array(sqesBuf);
    } catch (err) {
      if (sqWords !== null) (sqWords.buffer as ArrayBuffer).transfer(0);
      if (cqWords !== null) (cqWords.buffer as ArrayBuffer).transfer(0);
      if (sqeU32 !== null) (sqeU32.buffer as ArrayBuffer).transfer(0);
      if (sqes !== null) lib.symbols.munmap(sqes, sqesSize);
      if (cqRing !== null) lib.symbols.munmap(cqRing, cqRingSize);
      if (sqRing !== null) lib.symbols.munmap(sqRing, sqRingSize);
      lib.symbols.close(ringFd);
      throw err;
    }
    this.#ringFd = ringFd;
    this.#sqRing = sqRing!;
    this.#sqRingSize = sqRingSize;
    this.#sqWords = sqWords;
    this.#sqMask = sqWords[sqOff.ring_mask >>> 2]!;
    this.#sqHeadIdx = sqOff.head >>> 2;
    this.#sqTailIdx = sqOff.tail >>> 2;
    this.#sqArrayIdx = sqOff.array >>> 2;
    this.#cqRing = cqRing!;
    this.#cqRingSize = cqRingSize;
    this.#cqWords = cqWords;
    this.#cqI32 = new Int32Array(cqBuf!);
    this.#cqU64 =
      (cqOff.cqes & 7) === 0 && (cqRingSize & 7) === 0 ? new BigUint64Array(cqBuf!) : null;
    this.#cqView = new DataView(cqBuf!);
    this.#cqMask = cqWords[cqOff.ring_mask >>> 2]!;
    this.#cqHeadIdx = cqOff.head >>> 2;
    this.#cqTailIdx = cqOff.tail >>> 2;
    this.#cqesOff = cqOff.cqes;
    this.#sqes = sqes!;
    this.#sqesSize = sqesSize;
    this.#sqeU32 = sqeU32!;
    this.#sqeU64 = sqeU64!;
    this.#sqEntries = sqEntries;
  }

  #syscall(
    nr: bigint,
    a1: bigint | number = 0n,
    a2: bigint | number = 0n,
    a3: bigint | number = 0n,
    a4: bigint | number = 0n,
    a5: bigint | number = 0n,
    a6: bigint | number = 0n,
  ): bigint {
    return this.#lib.symbols.syscall(
      nr,
      BigInt(a1),
      BigInt(a2),
      BigInt(a3),
      BigInt(a4),
      BigInt(a5),
      BigInt(a6),
    );
  }

  #errno(): number {
    return readErrno(this.#lib);
  }

  #enter(toSubmit: number, minComplete: number, flags: number): number {
    let result: number;
    do {
      result = Number(
        this.#syscall(
          SYS_IO_URING_ENTER,
          BigInt(this.#ringFd),
          BigInt(toSubmit),
          BigInt(minComplete),
          BigInt(flags),
        ),
      );
    } while (result < 0 && this.#errno() === EINTR);
    return result;
  }

  #submitSqe(
    opcode: number,
    fd: number,
    addr: number | bigint,
    len: number,
    off: number | bigint,
    userData: bigint,
    pollEvents: number,
  ): void {
    let tail = Atomics.load(this.#sqWords, this.#sqTailIdx);
    let head = Atomics.load(this.#sqWords, this.#sqHeadIdx);
    if ((tail - head) >>> 0 >= this.#sqEntries) {
      this.#submitPending();
      tail = Atomics.load(this.#sqWords, this.#sqTailIdx);
      head = Atomics.load(this.#sqWords, this.#sqHeadIdx);
      if ((tail - head) >>> 0 >= this.#sqEntries) {
        const ret = this.#enter(0, 1, IORING_ENTER_GETEVENTS);
        if (ret < 0) throw new Error(`io_uring_enter (capacity wait) failed: ${ret}`);
        tail = Atomics.load(this.#sqWords, this.#sqTailIdx);
      }
    }
    const index = tail & this.#sqMask;
    const u64Base = index << 3;
    const u32Base = index << 4;
    const sqeU64 = this.#sqeU64;
    const sqeU32 = this.#sqeU32;
    sqeU64[u64Base] = 0n;
    sqeU64[u64Base + 1] = BigInt(off);
    sqeU64[u64Base + 2] = BigInt(addr);
    sqeU64[u64Base + 3] = 0n;
    sqeU64[u64Base + 4] = userData;
    sqeU64[u64Base + 5] = 0n;
    sqeU64[u64Base + 6] = 0n;
    sqeU64[u64Base + 7] = 0n;
    sqeU32[u32Base] = opcode & 0xff;
    sqeU32[u32Base + 1] = fd | 0;
    sqeU32[u32Base + 6] = len >>> 0;
    sqeU32[u32Base + 7] = pollEvents >>> 0;
    this.#sqWords[this.#sqArrayIdx + index] = index;
    // Release the initialized SQE and array slot before publishing the tail.
    Atomics.store(this.#sqWords, this.#sqTailIdx, (tail + 1) >>> 0);
    this.#pendingSubmissions++;
  }

  #submitPending(): void {
    let toSubmit = this.#pendingSubmissions;
    while (toSubmit > 0) {
      const ret = this.#enter(toSubmit, 0, 0);
      if (ret < 0) throw new Error(`io_uring_enter (submit) failed: ${ret}`);
      if (ret === 0) throw new Error('io_uring_enter (submit) made no progress');
      this.#pendingSubmissions -= ret;
      toSubmit -= ret;
    }
  }

  #cancelPoll(kind: bigint, id: number): void {
    this.#submitSqe(
      IORING_OP_POLL_REMOVE,
      -1,
      packUserData(kind, id),
      0,
      0,
      packUserData(USER_DATA_POLL_CANCEL, id),
      0,
    );
  }

  #allocPollId(): number {
    const id = this.#nextPollId++;
    if (this.#nextPollId > MAX_POLL_ID) this.#nextPollId = FIRST_POLL_ID;
    return id;
  }

  #drainCqes(): CqeEvent[] {
    const events: CqeEvent[] = [];
    const rearmPersistentReads: Array<{ fd: number; userData: number }> = [];
    const rearmSignals: number[] = [];
    let head = Atomics.load(this.#cqWords, this.#cqHeadIdx);
    const tail = Atomics.load(this.#cqWords, this.#cqTailIdx);
    const mask = this.#cqMask;
    const cqesOff = this.#cqesOff;
    const cqU64 = this.#cqU64;
    const cqI32 = this.#cqI32;
    const cqView = this.#cqView;
    for (; head !== tail; head = (head + 1) >>> 0) {
      const cqeBase = cqesOff + ((head & mask) << 4);
      const rawUserData =
        cqU64 !== null ? cqU64[cqeBase >>> 3]! : cqView.getBigUint64(cqeBase, true);
      const userData = unpackUserData(rawUserData);
      const res = cqI32[(cqeBase >>> 2) + 2]!;
      let filter: number;
      let ident = userData.ident;
      if (userData.kind === USER_DATA_TIMER) {
        this.#timerBufs.delete(ident);
        if (this.#canceledTimers.delete(ident)) continue;
        filter = EVFILT_TIMER;
      } else if (userData.kind === USER_DATA_TIMER_CANCEL) {
        if (!this.#timerBufs.has(ident)) this.#canceledTimers.delete(ident);
        continue;
      } else if (
        userData.kind === USER_DATA_POLL_CANCEL ||
        userData.kind === USER_DATA_WAIT_TIMER_CANCEL
      ) {
        continue;
      } else if (userData.kind === USER_DATA_WAIT_TIMER) {
        this.#waitTimerBufs.delete(ident);
        continue;
      } else if (userData.kind === USER_DATA_FILE) {
        this.#fileBufs.delete(ident);
        filter = EVFILT_COMPLETION;
      } else if (userData.kind === USER_DATA_SIGNAL && this.#signalFdToSig.has(ident)) {
        const signo = this.#signalFdToSig.get(ident);
        if (signo === undefined) continue;
        this.#lib.symbols.read(ident, this.#signalDrainBuf, SIGNAL_DRAIN_SIZE);
        if (this.#signalFdToSig.has(ident)) {
          rearmSignals.push(ident);
        }
        filter = EVFILT_SIGNAL;
        ident = this.#signalFdToToken.get(ident) ?? signo;
      } else if (userData.kind === USER_DATA_READ) {
        const poll = this.#readPolls.get(ident);
        if (poll !== undefined) {
          this.#readPolls.delete(ident);
          if (this.#currentReadPolls.get(poll.fd) !== ident) continue;
          this.#currentReadPolls.delete(poll.fd);
          ident = poll.userData;
        } else if (this.#persistentReads.has(ident)) {
          if (res === -ECANCELED) continue;
          const fd = this.#persistentReads.get(ident)!;
          rearmPersistentReads.push({ fd, userData: ident });
        } else {
          continue;
        }
        filter = EVFILT_READ;
      } else if (userData.kind === USER_DATA_WRITE) {
        const poll = this.#writePolls.get(ident);
        if (poll === undefined) continue;
        this.#writePolls.delete(ident);
        if (this.#currentWritePolls.get(poll.fd) !== ident) continue;
        this.#currentWritePolls.delete(poll.fd);
        ident = poll.userData;
        filter = EVFILT_WRITE;
      } else {
        filter = res & POLLIN ? EVFILT_READ : EVFILT_WRITE;
      }
      events.push({ ident, filter, flags: 0, res });
    }
    Atomics.store(this.#cqWords, this.#cqHeadIdx, head);
    for (const { fd, userData } of rearmPersistentReads) {
      this.#submitSqe(
        IORING_OP_POLL_ADD,
        fd,
        0,
        0,
        0,
        packUserData(USER_DATA_READ, userData),
        POLLIN,
      );
    }
    for (const sigFd of rearmSignals) {
      this.#submitSqe(
        IORING_OP_POLL_ADD,
        sigFd,
        0,
        0,
        0,
        packUserData(USER_DATA_SIGNAL, sigFd),
        POLLIN,
      );
    }
    if (rearmPersistentReads.length > 0 || rearmSignals.length > 0) this.#submitPending();
    return events;
  }

  /** Return this backend's pollable io_uring ring descriptor. */
  pollFd(): number {
    return this.#ringFd;
  }

  /** Submit a one-shot poll for read readiness. */
  addRead(fd: number, userData: number = fd): void {
    if (this.#currentReadPolls.has(fd)) this.removeRead(fd);
    const pollId = this.#allocPollId();
    this.#readPolls.set(pollId, { fd, userData });
    this.#currentReadPolls.set(fd, pollId);
    this.#submitSqe(IORING_OP_POLL_ADD, fd, 0, 0, 0, packUserData(USER_DATA_READ, pollId), POLLIN);
  }

  /** Submit a persistent read readiness watch that re-arms after each delivery. */
  addPersistentRead(fd: number, userData: number = fd): void {
    const prevUserData = this.#persistentReadByFd.get(fd);
    if (prevUserData !== undefined && prevUserData !== userData) {
      this.#persistentReads.delete(prevUserData);
      this.#cancelPoll(USER_DATA_READ, prevUserData);
    }
    this.#persistentReads.set(userData, fd);
    this.#persistentReadByFd.set(fd, userData);
    this.#submitSqe(
      IORING_OP_POLL_ADD,
      fd,
      0,
      0,
      0,
      packUserData(USER_DATA_READ, userData),
      POLLIN,
    );
    this.#submitPending();
  }

  /** Submit a one-shot poll for write readiness. */
  addWrite(fd: number, userData: number = fd): void {
    if (this.#currentWritePolls.has(fd)) this.removeWrite(fd);
    const pollId = this.#allocPollId();
    this.#writePolls.set(pollId, { fd, userData });
    this.#currentWritePolls.set(fd, pollId);
    this.#submitSqe(
      IORING_OP_POLL_ADD,
      fd,
      0,
      0,
      0,
      packUserData(USER_DATA_WRITE, pollId),
      POLLOUT,
    );
  }

  /** Cancel a read watch and release the kernel poll reference. */
  removeRead(fd: number): void {
    const pollId = this.#currentReadPolls.get(fd);
    if (pollId !== undefined) {
      this.#currentReadPolls.delete(fd);
      this.#readPolls.delete(pollId);
      this.#cancelPoll(USER_DATA_READ, pollId);
    }
    const persistentUserData = this.#persistentReadByFd.get(fd);
    if (persistentUserData !== undefined) {
      this.#persistentReadByFd.delete(fd);
      this.#persistentReads.delete(persistentUserData);
      this.#cancelPoll(USER_DATA_READ, persistentUserData);
    }
  }

  /** Cancel a write watch and release the kernel poll reference. */
  removeWrite(fd: number): void {
    const pollId = this.#currentWritePolls.get(fd);
    if (pollId !== undefined) {
      this.#currentWritePolls.delete(fd);
      this.#writePolls.delete(pollId);
      this.#cancelPoll(USER_DATA_WRITE, pollId);
    }
  }

  /** Watch `signo` persistently via the process-wide signal watch pipe. */
  addSignal(signo: number, userData: number = signo): void {
    if (this.#signalFds.has(signo)) return;
    const fd = watchSignal(signo);
    this.#signalFds.set(signo, fd);
    this.#signalFdToSig.set(fd, signo);
    this.#signalFdToToken.set(fd, userData);
    this.#submitSqe(IORING_OP_POLL_ADD, fd, 0, 0, 0, packUserData(USER_DATA_SIGNAL, fd), POLLIN);
  }

  /** Stop watching `signo` and close its signal watch. */
  removeSignal(signo: number): void {
    const fd = this.#signalFds.get(signo);
    if (fd === undefined) return;
    this.#signalFds.delete(signo);
    this.#signalFdToSig.delete(fd);
    this.#signalFdToToken.delete(fd);
    unwatchSignal(fd);
  }

  /** Arm a one-shot timer firing after `ms` milliseconds. */
  addTimer(id: number, ms: number): void {
    const buf = new ArrayBuffer(16);
    const view = new DataView(buf);
    const [sec, nsec] = timespecParts(ms);
    view.setBigInt64(0, BigInt(sec), true);
    view.setBigInt64(8, BigInt(nsec), true);
    this.#timerBufs.set(id, buf);
    this.#submitSqe(IORING_OP_TIMEOUT, -1, bufPtr(buf), 1, 0, packUserData(USER_DATA_TIMER, id), 0);
  }

  /** Cancel a pending one-shot timer. */
  removeTimer(id: number): void {
    if (!this.#timerBufs.has(id)) return;
    this.#canceledTimers.add(id);
    this.#submitSqe(
      IORING_OP_TIMEOUT_REMOVE,
      -1,
      packUserData(USER_DATA_TIMER, id),
      0,
      0,
      packUserData(USER_DATA_TIMER_CANCEL, id),
      0,
    );
  }

  /** Submit queued SQEs and drain any immediately ready completions. */
  poll(): CqeEvent[] {
    this.#submitPending();
    return this.#drainCqes();
  }

  /** Submit queued SQEs without harvesting completions. */
  flush(): number {
    const submissions = this.#pendingSubmissions;
    this.#submitPending();
    return submissions;
  }

  /** Number of currently active `wait()` timeout buffers (for diagnostics/tests). @internal */
  get _pendingWaitTimers(): number {
    return this.#waitTimerBufs.size;
  }

  /** Block until at least one completion is ready or `timeoutMs` elapses. */
  wait(timeoutMs: number | null = null): CqeEvent[] {
    if (timeoutMs !== null && timeoutMs <= 0) return this.poll();
    let waitTimerId: number | null = null;
    if (timeoutMs !== null) {
      waitTimerId = this.#nextWaitTimerId++;
      if (this.#nextWaitTimerId > MAX_POLL_ID) this.#nextWaitTimerId = 1;
      const buf = new ArrayBuffer(16);
      const view = new DataView(buf);
      const [sec, nsec] = timespecParts(timeoutMs);
      view.setBigInt64(0, BigInt(sec), true);
      view.setBigInt64(8, BigInt(nsec), true);
      this.#waitTimerBufs.set(waitTimerId, buf);
      this.#submitSqe(
        IORING_OP_TIMEOUT,
        -1,
        bufPtr(buf),
        1,
        0,
        packUserData(USER_DATA_WAIT_TIMER, waitTimerId),
        0,
      );
    }
    // Submit queued SQEs and wait for at least one CQE in a single enter syscall.
    const pending = this.#pendingSubmissions;
    const ret = this.#enter(pending, 1, IORING_ENTER_GETEVENTS);
    if (ret < 0) throw new Error(`io_uring_enter (wait) failed: ${ret}`);
    if (pending > 0) {
      this.#pendingSubmissions = Math.max(0, pending - ret);
      if (this.#pendingSubmissions > 0) this.#submitPending();
    }
    const events = this.#drainCqes();
    if (waitTimerId !== null && this.#waitTimerBufs.has(waitTimerId)) {
      this.#submitSqe(
        IORING_OP_TIMEOUT_REMOVE,
        -1,
        packUserData(USER_DATA_WAIT_TIMER, waitTimerId),
        0,
        0,
        packUserData(USER_DATA_WAIT_TIMER_CANCEL, waitTimerId),
        0,
      );
      this.#submitPending();
      for (const extra of this.#drainCqes()) events.push(extra);
    }
    return events;
  }

  /** Submit an async `openat(2)` relative to cwd via `IORING_OP_OPENAT`. */
  asyncOpen(pathBuf: ArrayBuffer, flags: number, mode: number, userData: number): void {
    this.#fileBufs.set(userData, [pathBuf]);
    this.#submitSqe(
      IORING_OP_OPENAT,
      AT_FDCWD,
      bufPtr(pathBuf),
      mode,
      0,
      packUserData(USER_DATA_FILE, userData),
      flags,
    );
  }

  /** Submit an async `read(2)` at the file's current position via `IORING_OP_READ`. */
  asyncRead(fd: number, buf: ArrayBuffer, len: number, userData: number): void {
    this.#fileBufs.set(userData, [buf]);
    this.#submitSqe(
      IORING_OP_READ,
      fd,
      bufPtr(buf),
      len,
      IORING_READ_AT_CURPOS,
      packUserData(USER_DATA_FILE, userData),
      0,
    );
  }

  /** Submit an async `close(2)` via `IORING_OP_CLOSE`. */
  asyncClose(fd: number, userData: number): void {
    this.#fileBufs.set(userData, []);
    this.#submitSqe(IORING_OP_CLOSE, fd, 0, 0, 0, packUserData(USER_DATA_FILE, userData), 0);
  }

  /** Close signal watches, unmap the rings, and close the ring descriptor. */
  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;
    for (const fd of this.#signalFds.values()) unwatchSignal(fd);
    this.#signalFds.clear();
    this.#signalFdToSig.clear();
    this.#signalFdToToken.clear();
    // Detach the aliases before unmapping their native storage.
    (this.#sqWords.buffer as ArrayBuffer).transfer(0);
    (this.#cqWords.buffer as ArrayBuffer).transfer(0);
    (this.#sqeU32.buffer as ArrayBuffer).transfer(0);
    this.#lib.symbols.munmap(this.#sqRing, this.#sqRingSize);
    this.#lib.symbols.munmap(this.#cqRing, this.#cqRingSize);
    this.#lib.symbols.munmap(this.#sqes, this.#sqesSize);
    this.#lib.symbols.close(this.#ringFd);
  }
}

/**
 * Create a new `IoUringBackend` instance sized for at least `entries` SQEs.
 *
 * @internal
 */
export function create(entries: number = 256): IoUringBackend {
  return new IoUringBackend(entries);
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
