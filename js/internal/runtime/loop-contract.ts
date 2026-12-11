/**
 * internal:runtime/loop-contract — shared event-loop backend interface,
 * filter constants, and owner-tagged task token packing.
 *
 * Every platform event-loop backend (`KqueueBackend`, `EpollBackend`,
 * `IoUringBackend`, `PollBackend`) implements `LoopBackend` and normalizes
 * kernel notifications onto one kqueue-flavored `EVFILT_*` vocabulary so
 * `internal:runtime/loop` and `internal:scheduler/reactor` stay
 * platform-agnostic.
 *
 * Task tokens pack a workload owner identifier into the upper bits and a
 * 32-bit local identifier (descriptor, timer id, pid, or signal number) into
 * the lower 32 bits. Main-realm tokens (`owner === 0`) remain equal to the
 * bare local id so single-realm loops pay no encoding overhead.
 *
 * @internal
 */

/**
 * Filter tag for read-readiness events, matching kqueue's `EVFILT_READ`.
 *
 * @internal
 */
export const EVFILT_READ = -1;

/**
 * Filter tag for write-readiness events, matching kqueue's `EVFILT_WRITE`.
 *
 * @internal
 */
export const EVFILT_WRITE = -2;

/**
 * Filter tag for vnode filesystem events, matching kqueue's `EVFILT_VNODE`.
 *
 * @internal
 */
export const EVFILT_VNODE = -4;

/**
 * Filter tag for process-exit events, matching kqueue's `EVFILT_PROC`.
 *
 * @internal
 */
export const EVFILT_PROC = -5;

/**
 * Filter tag for delivered POSIX signals, matching kqueue's `EVFILT_SIGNAL`.
 *
 * @internal
 */
export const EVFILT_SIGNAL = -6;

/**
 * Filter tag for expired timers, matching kqueue's `EVFILT_TIMER`.
 *
 * @internal
 */
export const EVFILT_TIMER = -7;

/**
 * Filter tag for async file-operation completions (Linux backends only).
 *
 * @internal
 */
export const EVFILT_COMPLETION = -10;

/** Add a watch filter. @internal */
export const EV_ADD = 1;
/** Remove a watch filter. @internal */
export const EV_DELETE = 2;
/** Enable a watch filter. @internal */
export const EV_ENABLE = 4;
/** Auto-remove a watch after its first delivery. @internal */
export const EV_ONESHOT = 16;
/** Edge-reset a persistent watch after delivery. @internal */
export const EV_CLEAR = 32;
/** Request per-change error receipts without consuming ready events. @internal */
export const EV_RECEIPT = 64;
/** Returned-event flag indicating a registration error in `data`. @internal */
export const EV_ERROR = 16384;
/** Returned-event flag indicating EOF on the descriptor. @internal */
export const EV_EOF = 32768;

/** Combined flags for one-shot readiness and timer registrations. @internal */
export const EV_ADD_ENABLE_ONESHOT = EV_ADD | EV_ENABLE | EV_ONESHOT;
/** Combined flags for persistent edge-reset registrations. @internal */
export const EV_ADD_ENABLE_CLEAR = EV_ADD | EV_ENABLE | EV_CLEAR;

/**
 * Multiplier separating the workload owner id from the 32-bit local id inside
 * a JavaScript safe-integer task token (`2 ** 32`).
 *
 * @internal
 */
export const TASK_TOKEN_BASE = 4294967296;

/**
 * Pack a workload `owner` and signed 32-bit `localId` into a single safe
 * integer token. Owner `0` (the main realm) passes `localId` through
 * unchanged.
 *
 * @internal
 */
export function packTaskToken(owner: number, localId: number): number {
  return owner === 0 ? localId : owner * TASK_TOKEN_BASE + (localId >>> 0);
}

/**
 * Extract the workload owner id from an encoded task `token`.
 *
 * @internal
 */
export function unpackTaskOwner(token: number): number {
  return Math.floor(token / TASK_TOKEN_BASE);
}

/**
 * Extract the signed 32-bit local id from an encoded task `token`.
 *
 * @internal
 */
export function unpackTaskLocalId(token: number): number {
  const unsigned = token % TASK_TOKEN_BASE;
  return unsigned > 2147483647 ? unsigned - TASK_TOKEN_BASE : unsigned;
}

/**
 * Report whether any encoded token in `tasks` targets `localId`.
 *
 * @internal
 */
export function hasTaskForLocalId(tasks: Iterable<number>, localId: number): boolean {
  for (const token of tasks) {
    if (unpackTaskLocalId(token) === localId) return true;
  }
  return false;
}

/**
 * Backend implementation discriminator.
 *
 * @internal
 */
export type LoopBackendKind = 'kqueue' | 'epoll' | 'io_uring' | 'poll';

/**
 * Normalized event produced by a `LoopBackend` or routed from the process
 * readiness controller.
 *
 * @internal
 */
export interface LoopEvent {
  ident: number;
  filter: number;
  flags: number;
  fflags?: number;
  data?: number;
  res?: number;
  udata?: number;
  routed?: boolean;
  installed?: boolean;
  traceId?: number;
}

/**
 * Common contract implemented by platform event-loop backends
 * (`KqueueBackend`, `EpollBackend`, `IoUringBackend`, and `PollBackend`).
 *
 * Required methods cover readiness watches, timers, polling/waiting, and
 * teardown. Optional methods represent platform-specific capabilities (process
 * exit watches, vnode watches, signals, async file completions, and waitable
 * backend descriptors) so callers can check capability presence directly on
 * the backend instance without untyped function casts.
 *
 * @internal
 */
export interface LoopBackend {
  readonly kind: LoopBackendKind;
  addRead(fd: number, userData?: number): void;
  addPersistentRead?(fd: number, userData?: number): void;
  addWrite(fd: number, userData?: number): void;
  removeRead(fd: number): void;
  removeWrite(fd: number): void;
  addTimer(id: number, ms: number): void;
  removeTimer?(id: number): void;
  addProc?(pid: number, userData?: number): boolean;
  removeProc?(pid: number): void;
  addVnode?(fd: number, fflags: number, userData?: number): void;
  removeVnode?(fd: number): void;
  addSignal?(signo: number, userData?: number): void;
  removeSignal?(signo: number): void;
  asyncOpen?(pathBuf: ArrayBuffer, flags: number, mode: number, userData: number): void;
  asyncRead?(fd: number, buf: ArrayBuffer, len: number, userData: number): void;
  asyncClose?(fd: number, userData: number): void;
  poll(): LoopEvent[];
  wait(timeoutMs?: number | null): LoopEvent[];
  flush?(): number;
  pollFd?(): number;
  destroy(): void;
}
