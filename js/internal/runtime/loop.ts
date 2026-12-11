/**
 * internal:runtime/loop — global event loop singleton.
 *
 * Ordinary realms on one OS thread attach to a thread `LoopBackend`.
 * Process-pool workloads instead send scalar registrations to the main
 * TypeScript orchestration realm, which owns the process backend. Each task
 * captures its realm owner in scalar user data via `packTaskToken()`. Native
 * routing returns readiness to that owner, then this module resolves the
 * realm-local promise and leaves actual reads, writes, and buffer ownership
 * in the workload's TypeScript.
 *
 * ## API
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * await loop.readable(fd);   // resolves when fd is readable
 * await loop.writable(fd);   // resolves when fd is writable
 * await loop.timeout(500);   // resolves after 500 ms
 * ```
 *
 * ## Backend release contract
 *
 * - macOS uses `KqueueBackend`, including `proc()` and `vnode()` support.
 *   Generic `submit()` completions are not available there.
 * - Linux selects `IoUringBackend` and falls back to `PollBackend` when
 *   `io_uring_setup(2)` is denied by the kernel or sandbox.
 *
 * Platform-only APIs fail explicitly when their backend cannot provide them:
 * `proc()` and `vnode()` are macOS-only, while `submit()` requires a completion
 * backend.
 *
 * @internal
 */
import { drainMicrotasks, hasPendingV8Tasks, offload as hostOffload } from 'internal:async-context';
import { MinHeap, type MinHeapIndexHooks } from 'internal:collections/min-heap';
import { elapsedMillis } from 'internal:runtime/clock';
import type { VirtualTimerQueue } from 'internal:runtime/virtual-timers';
import * as backend from 'internal:runtime/loop-backend';
import { KeyedWaiters, type Reject, type Resolve } from './keyed-waiters.ts';
import {
  EV_ADD_ENABLE_CLEAR,
  EV_ADD_ENABLE_ONESHOT,
  EV_DELETE,
  EVFILT_READ,
  EVFILT_TIMER,
  EVFILT_WRITE,
  hasTaskForLocalId,
  packTaskToken,
  unpackTaskLocalId,
  unpackTaskOwner,
  type LoopBackend,
  type LoopEvent,
} from './loop-contract.ts';
import { ReadinessRouter } from './readiness-routing.ts';
import {
  ignoreWithdrawn,
  readinessOrAbort,
  ReadinessWithdrawnError,
  withdrawnError,
  type ReadinessWatch,
} from './watch-abort.ts';
import { currentWorkloadOwner, usesProcessReadiness } from 'internal:scheduler-native';

export { ignoreWithdrawn, ReadinessWithdrawnError };
export type { ReadinessWatch };

/** Options accepted by `spin()` and `run()`. */
interface SpinOptions {
  signal?: AbortSignal;
}

/**
 * A `Promise<void>` returned by `timeout()` that carries lifecycle controls
 * for tearing down the pending timer or excluding it from loop liveness.
 *
 * @internal
 */
export interface CancelablePromise extends Promise<void> {
  /** Remove the pending timer from the loop without settling the promise. */
  cancel(): void;
  /** Stop this pending timer from keeping the Realm alive without cancelling it. */
  unref(): this;
  /** Restore this pending timer as a source of Realm liveness. */
  ref(): this;
  /** Report whether this pending timer currently contributes to Realm liveness. */
  hasRef(): boolean;
}

// EVFILT_PROC and EVFILT_VNODE are kqueue-only (macOS).
// EVFILT_COMPLETION is Linux-only (io_uring / poll).
// EVFILT_SIGNAL is available on both platforms.
const EVFILT_PROC = backend.EVFILT_PROC ?? null;
const EVFILT_COMPLETION = backend.EVFILT_COMPLETION ?? null;
const EVFILT_VNODE = backend.EVFILT_VNODE ?? null;
const EVFILT_SIGNAL = backend.EVFILT_SIGNAL ?? null;

// ---------------------------------------------------------------------------
// Singleton state — one local backend, omitted for delegated readiness
// ---------------------------------------------------------------------------
const _processReadiness = usesProcessReadiness();
const _workloadOwner = currentWorkloadOwner();
const _router = new ReadinessRouter(_workloadOwner);

let _raw: LoopBackend | undefined = _processReadiness ? undefined : backend.create();
let _testBackend: LoopBackend | null = null;
function rawBackend(): LoopBackend {
  if (_testBackend !== null) return _testBackend;
  return (_raw ??= backend.create());
}

/** Install a test backend for unit testing; pass `null` to restore. @internal */
export function _setTestBackend(next: LoopBackend | null): void {
  _testBackend = next;
}

// Pending one-shot readiness waiters by token.
const _reads = new KeyedWaiters<number>();
const _writes = new KeyedWaiters<void>();
// Per-localId active token counts so unregisterRead/unregisterWrite are O(1).
const _readLocalCounts = new Map<number, number>();
const _writeLocalCounts = new Map<number, number>();
const _wakeLocalCounts = new Map<number, number>();
// Tokens re-armed while earlier waiters were still pending. See withdrawWatches().
const _rearmedReads = new Set<number>();
const _rearmedWrites = new Set<number>();
const _procRejects = new Map<number, (reason: unknown) => void>();
const _unreferencedReads = new Set<number>();
// Backend-backed timers (used only when a custom _testBackend is installed).
const _timers = new Map<number, () => void>();
const _unreferencedTimers = new Set<number>();
// User-space MinHeap timers for production main & scheduled loops.
interface UserTimer {
  deadline: number;
  sequence: number;
  resolve: () => void;
  heapIndex: number;
}
const USER_TIMER_HOOKS: MinHeapIndexHooks<UserTimer> = {
  getIndex: (timer) => timer.heapIndex,
  setIndex: (timer, index) => {
    timer.heapIndex = index;
  },
};
function compareUserTimers(a: UserTimer, b: UserTimer): number {
  return a.deadline - b.deadline || a.sequence - b.sequence;
}
const _timerHeap = new MinHeap<UserTimer>(compareUserTimers, USER_TIMER_HOOKS);
let _nextUserTimerSeq = 0;
let _armedProcessTimerId = 0;
let _armedProcessTimerToken = 0;
let _armedProcessTimerDeadline = Infinity;

const _procs = new Map<number, () => void>();
const _completions = new Map<number, (result: { res: number }) => void>();
const _vnodes = new Map<number, (event: { fflags: number }) => void>();
const _signals = new Map<number, () => void>();
// Wake sources: persistent-read fds that interrupt sleep without keeping the loop alive.
const _wakeSources = new Set<number>();
const _wakeSourceCallbacks = new Map<number, () => void>();

interface TurnCallback {
  callback: () => void;
  keepAlive: boolean;
  cancelled: boolean;
  done: boolean;
}

let _nextTimerId = 1;
let _nextCompletionId = 1;
let _atomicsWaiters = 0;
let _offloads = 0;
let _offloadTotal = 0;
let _virtualTimers: VirtualTimerQueue | null = null;
let _virtualTimeBlocked: (() => boolean) | null = null;
let _turnStartCallbacks: TurnCallback[] = [];
let _activeTurnCallbacks = 0;
let _pendingImmediates = 0;

function incLocalCount(map: Map<number, number>, localId: number): void {
  map.set(localId, (map.get(localId) ?? 0) + 1);
}

function decLocalCount(map: Map<number, number>, localId: number): void {
  const next = (map.get(localId) ?? 0) - 1;
  if (next <= 0) map.delete(localId);
  else map.set(localId, next);
}

function _syncProcessTimer(now: number): void {
  if (!_processReadiness || _testBackend !== null) return;
  const earliest = _timerHeap.peek();
  if (earliest === undefined) {
    if (_armedProcessTimerId !== 0) {
      const oldId = _armedProcessTimerId;
      const oldToken = _armedProcessTimerToken;
      _armedProcessTimerId = 0;
      _armedProcessTimerToken = 0;
      _armedProcessTimerDeadline = Infinity;
      _router.register(oldId, EVFILT_TIMER, EV_DELETE, 0, 0, oldToken);
    }
    return;
  }
  if (earliest.deadline <= now) return;
  if (_armedProcessTimerId !== 0 && earliest.deadline === _armedProcessTimerDeadline) {
    return;
  }
  if (_armedProcessTimerId !== 0) {
    const oldId = _armedProcessTimerId;
    const oldToken = _armedProcessTimerToken;
    _armedProcessTimerId = 0;
    _armedProcessTimerToken = 0;
    _armedProcessTimerDeadline = Infinity;
    _router.register(oldId, EVFILT_TIMER, EV_DELETE, 0, 0, oldToken);
  }
  const wakeId = _nextTimerId++;
  const wakeToken = taskToken(wakeId);
  const delayMs = Math.max(1, Math.ceil(earliest.deadline - now));
  _armedProcessTimerId = wakeId;
  _armedProcessTimerToken = wakeToken;
  _armedProcessTimerDeadline = earliest.deadline;
  _router.register(wakeId, EVFILT_TIMER, EV_ADD_ENABLE_ONESHOT, 0, delayMs, wakeToken);
}

function _drainDueTimers(now: number): number {
  if (_timerHeap.size === 0 || _timerHeap.peek()!.deadline > now) return 0;
  let fired = 0;
  while (_timerHeap.size > 0 && _timerHeap.peek()!.deadline <= now) {
    const timer = _timerHeap.pop()!;
    fired++;
    timer.resolve();
  }
  return fired;
}

function taskToken(localId: number): number {
  return packTaskToken(_workloadOwner, localId);
}

// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------
function _dispatch(ev: LoopEvent): void {
  const token = ev.udata ?? ev.ident;
  const localId = unpackTaskOwner(token) === 0 ? ev.ident : unpackTaskLocalId(token);

  if (_router.beforeDispatch(ev, token)) return;

  if (ev.filter === EVFILT_READ) {
    if (_reads.has(token)) decLocalCount(_readLocalCounts, unpackTaskLocalId(token));
    const pending = _reads.resolve(token, ev.data ?? 0);
    _router.traceEvent(ev, pending ? 'resolved' : 'discarded-resolver-missing');
    if (!pending && _wakeSources.has(token)) {
      _wakeSourceCallbacks.get(token)?.();
      if (ev.routed) {
        rawBackend().addPersistentRead?.(localId, token);
      }
    }
  } else if (ev.filter === EVFILT_WRITE) {
    if (_writes.has(token)) decLocalCount(_writeLocalCounts, unpackTaskLocalId(token));
    const pending = _writes.resolve(token, undefined);
    _router.traceEvent(ev, pending ? 'resolved' : 'discarded-resolver-missing');
  } else if (ev.filter === EVFILT_TIMER) {
    if (_armedProcessTimerId !== 0 && token === _armedProcessTimerToken) {
      _armedProcessTimerId = 0;
      _armedProcessTimerToken = 0;
      _armedProcessTimerDeadline = Infinity;
      _router.traceEvent(ev, 'resolved');
    } else {
      const resolve = _timers.get(token);
      _router.traceEvent(ev, resolve ? 'resolved' : 'discarded-resolver-missing');
      if (resolve) {
        _timers.delete(token);
        _unreferencedTimers.delete(token);
        resolve();
      }
    }
  } else if (EVFILT_PROC !== null && ev.filter === EVFILT_PROC) {
    const resolve = _procs.get(token);
    _router.traceEvent(ev, resolve ? 'resolved' : 'discarded-resolver-missing');
    if (resolve) {
      _procs.delete(token);
      _procRejects.delete(token);
      resolve();
    }
  } else if (EVFILT_COMPLETION !== null && ev.filter === EVFILT_COMPLETION) {
    const resolve = _completions.get(token);
    _router.traceEvent(ev, resolve ? 'resolved' : 'discarded-resolver-missing');
    if (resolve) {
      _completions.delete(token);
      resolve({ res: ev.res ?? 0 });
    }
  } else if (EVFILT_VNODE !== null && ev.filter === EVFILT_VNODE) {
    const cb = _vnodes.get(token);
    _router.traceEvent(ev, cb ? 'callback-invoked' : 'discarded-resolver-missing');
    if (cb) cb({ fflags: ev.fflags ?? 0 });
  } else if (EVFILT_SIGNAL !== null && ev.filter === EVFILT_SIGNAL) {
    const cb = _signals.get(token);
    _router.traceEvent(ev, cb ? 'callback-invoked' : 'discarded-resolver-missing');
    if (cb) cb();
  }
}

// ---------------------------------------------------------------------------
// Runtime hooks — exported for internal/main.ts to drive the event loop
// ---------------------------------------------------------------------------
/**
 * Submit queued backend changes without consuming readiness events.
 *
 * @internal
 */
export function flush(): void {
  if (!_processReadiness) rawBackend().flush?.();
}

/**
 * Run `callback` synchronously at the start of the next `tick()`, before it
 * dispatches any event. Returns a cancel function. When `keepAlive` is `true`,
 * the pending callback keeps `alive()` true until it fires or is cancelled.
 *
 * @internal
 */
export function onNextTurn(callback: () => void, keepAlive: boolean = false): () => void {
  const entry: TurnCallback = {
    callback,
    keepAlive,
    cancelled: false,
    done: false,
  };
  _activeTurnCallbacks++;
  if (keepAlive) _pendingImmediates++;
  _turnStartCallbacks.push(entry);
  return function cancelTurnCallback() {
    if (entry.cancelled || entry.done) return;
    entry.cancelled = true;
    _activeTurnCallbacks--;
    if (entry.keepAlive) _pendingImmediates--;
  };
}

/**
 * Report whether user-space turn-start callbacks or already-due timers are
 * waiting to run on the next turn without blocking on the kernel backend.
 *
 * @internal
 */
export function hasPendingTurnWork(): boolean {
  if (_activeTurnCallbacks > 0) return true;
  if (_timerHeap.size === 0) return false;
  return _timerHeap.peek()!.deadline <= elapsedMillis();
}

function runTurnStartCallbacks(): number {
  if (_turnStartCallbacks.length === 0) return 0;
  const callbacks = _turnStartCallbacks;
  _turnStartCallbacks = [];
  let ran = 0;
  for (let i = 0; i < callbacks.length; i++) {
    const entry = callbacks[i]!;
    if (entry.cancelled) continue;
    entry.done = true;
    _activeTurnCallbacks--;
    if (entry.keepAlive) _pendingImmediates--;
    ran++;
    try {
      entry.callback();
    } catch (error) {
      (globalThis as { reportError?: (error: unknown) => void }).reportError?.(error);
    }
  }
  return ran;
}

/**
 * Poll the backend for ready events, dispatch each to its registered resolver,
 * and return the number of events processed.
 */
export function tick(timeoutMs: number | null): number {
  const ranTurn = runTurnStartCallbacks();
  const firedBefore = _timerHeap.size > 0 ? _drainDueTimers(elapsedMillis()) : 0;
  const routed = _router.drainRouted(_dispatch);
  if (_processReadiness) {
    const firedAfter = _timerHeap.size > 0 ? _drainDueTimers(elapsedMillis()) : 0;
    if (_timerHeap.size > 0 || _armedProcessTimerId !== 0) {
      _syncProcessTimer(elapsedMillis());
    }
    return ranTurn + firedBefore + routed + firedAfter;
  }
  let waitTimeout: number | null;
  if (ranTurn > 0 || firedBefore > 0 || routed > 0 || _activeTurnCallbacks > 0) {
    waitTimeout = 0;
  } else if (_timerHeap.size > 0) {
    const nextMs = Math.max(0, Math.ceil(_timerHeap.peek()!.deadline - elapsedMillis()));
    waitTimeout = timeoutMs === null ? nextMs : Math.min(timeoutMs, nextMs);
  } else {
    waitTimeout = timeoutMs;
  }
  const events = rawBackend().wait(waitTimeout);
  for (const ev of events) _dispatch(ev);
  const firedAfter = _timerHeap.size > 0 ? _drainDueTimers(elapsedMillis()) : 0;
  return ranTurn + firedBefore + routed + events.length + firedAfter;
}

/**
 * The pollable fd of this loop's backend, or `-1` when the backend has none.
 *
 * @internal
 */
export function loopFd(): number {
  return _raw === undefined ? -1 : (_raw.pollFd?.() ?? -1);
}

/**
 * Reports whether the loop still has live work that should keep the Realm alive.
 */
export function alive(): boolean {
  return (
    (_virtualTimers !== null && _virtualTimers.referencedSize() > 0) ||
    _pendingImmediates > 0 ||
    _reads.size > _pendingUnreferencedReads() ||
    _writes.size > 0 ||
    _timerHeap.referencedCount > 0 ||
    _timers.size > _unreferencedTimers.size ||
    _procs.size > 0 ||
    _completions.size > 0 ||
    _vnodes.size > 0 ||
    _router.pendingInstalls > 0 ||
    hasPendingV8Tasks() ||
    _atomicsWaiters > 0 ||
    _offloads > 0
  );
}

/**
 * Run synchronous work that would otherwise hold a shared thread hostage.
 *
 * @internal
 */
export function offload<T>(fn: () => T): Promise<T> {
  const settled = hostOffload(fn);
  _offloads++;
  _offloadTotal++;
  return settled.finally(() => {
    _offloads--;
  });
}

/**
 * How many `offload()` calls this Realm has made so far, settled or not.
 *
 * @internal
 */
export function _offloadsStarted(): number {
  return _offloadTotal;
}

/**
 * Route timers through `queue`, or restore platform timers with `null`.
 *
 * @internal
 */
export function _setVirtualTimerQueue(
  queue: VirtualTimerQueue | null,
  isBlocked: () => boolean = () => false,
): void {
  _virtualTimers = queue;
  _virtualTimeBlocked = queue === null ? null : isBlocked;
}

/** Advance the installed virtual queue when external work does not block it. @internal */
export function _advanceVirtualTime(): number {
  if (_virtualTimers === null || _virtualTimers.size() === 0) return 0;
  if (_virtualTimeBlocked?.()) return 0;
  return _virtualTimers.advance();
}

/**
 * Report whether a scheduled realm needs occasional foreground-task polling.
 *
 * @internal
 */
export function _schedulerPollingRequired(): boolean {
  return hasPendingV8Tasks() || _atomicsWaiters > 0;
}

/**
 * Return a snapshot of the loop's live handle counts for diagnostics and tests.
 *
 * @internal
 */
export function _activeHandleCounts(): {
  reads: number;
  referencedReads: number;
  writes: number;
  timers: number;
  referencedTimers: number;
  unreferencedTimers: number;
  procs: number;
  completions: number;
  vnodes: number;
  pendingInstalls: number;
  atomicsWaiters: number;
  offloads: number;
  pendingV8Tasks: boolean;
} {
  const heapTotal = _timerHeap.size;
  const heapRef = _timerHeap.referencedCount;
  const backendTotal = _timers.size;
  const backendUnref = _unreferencedTimers.size;
  return {
    reads: _reads.size,
    referencedReads: _reads.size - _pendingUnreferencedReads(),
    writes: _writes.size,
    timers: heapTotal + backendTotal,
    referencedTimers: heapRef + (backendTotal - backendUnref),
    unreferencedTimers: heapTotal - heapRef + backendUnref,
    procs: _procs.size,
    completions: _completions.size,
    vnodes: _vnodes.size,
    pendingInstalls: _router.pendingInstalls,
    atomicsWaiters: _atomicsWaiters,
    offloads: _offloads,
    pendingV8Tasks: hasPendingV8Tasks(),
  };
}

/** Track one pending `Atomics.waitAsync` waiter. @internal */
export function _trackAtomicsWaiter(): void {
  _atomicsWaiters++;
}

/** Stop tracking one pending `Atomics.waitAsync` waiter. @internal */
export function _untrackAtomicsWaiter(): void {
  _atomicsWaiters--;
}

// ---------------------------------------------------------------------------
// Public I/O API
// ---------------------------------------------------------------------------
function withdraw(rejects: Map<number, (reason: unknown) => void>, token: number): void {
  const reject = rejects.get(token);
  if (reject === undefined) return;
  rejects.delete(token);
  reject(new ReadinessWithdrawnError());
}

/** Resolve the next time `fd` becomes readable, with estimated bytes available. */
export function readable(fd: number, forToken?: number): Promise<number> {
  return new Promise(function onReadable(resolve, reject) {
    armRead(fd, forToken ?? taskToken(fd), resolve, reject);
  });
}

/** Resolve the next time `fd` becomes writable. */
export function writable(fd: number, forToken?: number): Promise<void> {
  return new Promise(function onWritable(resolve, reject) {
    armWrite(fd, forToken ?? taskToken(fd), resolve, reject);
  });
}

function armRead(fd: number, token: number, resolve: Resolve<number>, reject: Reject): void {
  if (_reads.add(token, resolve, reject)) {
    incLocalCount(_readLocalCounts, unpackTaskLocalId(token));
  } else {
    _rearmedReads.add(token);
  }
  if (_processReadiness) {
    _router.register(fd, EVFILT_READ, EV_ADD_ENABLE_ONESHOT, 0, 0, token);
  } else {
    rawBackend().addRead(fd, token);
  }
}

function armWrite(fd: number, token: number, resolve: Resolve<void>, reject: Reject): void {
  if (_writes.add(token, resolve, reject)) {
    incLocalCount(_writeLocalCounts, unpackTaskLocalId(token));
  } else {
    _rearmedWrites.add(token);
  }
  if (_processReadiness) {
    _router.register(fd, EVFILT_WRITE, EV_ADD_ENABLE_ONESHOT, 0, 0, token);
  } else {
    rawBackend().addWrite(fd, token);
  }
}

/** `readable(fd)` that settles on abort without affecting sibling waiters. */
export function readableOrAbort(fd: number, signal?: AbortSignal): ReadinessWatch<number> {
  const token = taskToken(fd);
  return readinessOrAbort<number>(
    (resolve, reject) => armRead(fd, token, resolve, reject),
    (resolve) => {
      if (_reads.remove(token, resolve)) {
        decLocalCount(_readLocalCounts, unpackTaskLocalId(token));
        unregisterRead(fd, token);
      }
    },
    signal,
  );
}

/** `writable(fd)` that settles on abort without affecting sibling waiters. */
export function writableOrAbort(fd: number, signal?: AbortSignal): ReadinessWatch<void> {
  const token = taskToken(fd);
  return readinessOrAbort<void>(
    (resolve, reject) => armWrite(fd, token, resolve, reject),
    (resolve) => {
      if (_writes.remove(token, resolve)) {
        decLocalCount(_writeLocalCounts, unpackTaskLocalId(token));
        unregisterWrite(fd, token);
      }
    },
    signal,
  );
}

/** Resolve after at least `ms` milliseconds, returning a `CancelablePromise`. */
export function timeout(ms: number): CancelablePromise {
  if (_virtualTimers !== null) return _virtualTimers.schedule(ms) as CancelablePromise;
  if (_testBackend !== null) {
    const id = _nextTimerId++;
    const token = taskToken(id);
    const p = new Promise<void>(function onTimeout(resolve) {
      _timers.set(token, resolve);
      try {
        rawBackend().addTimer(token, ms);
      } catch (err) {
        _timers.delete(token);
        _unreferencedTimers.delete(token);
        throw err;
      }
    }) as CancelablePromise;
    p.cancel = function cancelTimeout() {
      if (!_timers.has(token)) return;
      _timers.delete(token);
      _unreferencedTimers.delete(token);
      rawBackend().removeTimer?.(token);
    };
    p.unref = function unrefTimeout() {
      if (_timers.has(token)) _unreferencedTimers.add(token);
      return p;
    };
    p.ref = function refTimeout() {
      _unreferencedTimers.delete(token);
      return p;
    };
    p.hasRef = function hasTimeoutRef() {
      return _timers.has(token) && !_unreferencedTimers.has(token);
    };
    return p;
  }

  const now = elapsedMillis();
  const delay = Number.isFinite(ms) && ms > 0 ? ms : 0;
  let timer!: UserTimer;
  const p = new Promise<void>(function onTimeout(resolve) {
    timer = {
      deadline: now + delay,
      sequence: _nextUserTimerSeq++,
      resolve,
      heapIndex: -1,
    };
    _timerHeap.push(timer, true);
  }) as CancelablePromise;
  if (_processReadiness) _syncProcessTimer(now);
  p.cancel = function cancelTimeout() {
    if (_timerHeap.delete(timer) && _processReadiness) {
      _syncProcessTimer(elapsedMillis());
    }
  };
  p.unref = function unrefTimeout() {
    _timerHeap.setReferenced(timer, false);
    return p;
  };
  p.ref = function refTimeout() {
    _timerHeap.setReferenced(timer, true);
    return p;
  };
  p.hasRef = function hasTimeoutRef() {
    return _timerHeap.isReferenced(timer);
  };
  return p;
}

/** Resolve when the process `pid` exits (macOS only, via `EVFILT_PROC`). */
export function proc(pid: number, forToken?: number): Promise<void> {
  if (EVFILT_PROC === null) throw new Error('proc() is not supported on this platform');
  const token = forToken ?? taskToken(pid);
  return new Promise(function onProc(resolve, reject) {
    _procs.set(token, resolve);
    _procRejects.set(token, reject);
    try {
      if (_processReadiness && _testBackend === null) {
        _router.register(pid, EVFILT_PROC, EV_ADD_ENABLE_ONESHOT, 0, 0, token);
        return;
      }
      const raw = rawBackend();
      if (!raw.addProc) throw new Error('proc() is not supported on this platform');
      const registered = raw.addProc(pid, token);
      if (registered === false) {
        _procs.delete(token);
        _procRejects.delete(token);
        resolve();
      }
    } catch (err) {
      _procs.delete(token);
      _procRejects.delete(token);
      throw err;
    }
  });
}

/** Cancel a pending process-exit watch, rejecting its waiter with `ReadinessWithdrawnError`. */
export function removeProc(pid: number, forToken?: number): void {
  const token = forToken ?? taskToken(pid);
  if (!_procs.has(token)) return;
  _procs.delete(token);
  withdraw(_procRejects, token);
  if (_processReadiness && EVFILT_PROC !== null) {
    _router.register(pid, EVFILT_PROC, EV_DELETE, 0, 0, token);
  } else if (!hasTaskForLocalId(_procs.keys(), pid)) {
    rawBackend().removeProc?.(pid);
  }
}

/**
 * Submit a generic completion-backed async operation (Linux only).
 *
 * Invokes `submitter(raw, id)` synchronously with this loop's `LoopBackend`
 * and resolves with `{ res }` when the matching `EVFILT_COMPLETION` arrives.
 */
export function submit(submitter: (raw: LoopBackend, id: number) => void): Promise<{
  res: number;
}> {
  if (_processReadiness && _testBackend === null) {
    throw new Error('submit() is unavailable when the process reactor owns readiness');
  }
  if (EVFILT_COMPLETION === null) throw new Error('submit() is not supported on this platform');
  const id = _nextCompletionId++;
  const token = taskToken(id);
  return new Promise(function onSubmit(resolve) {
    _completions.set(token, resolve);
    try {
      submitter(rawBackend(), token);
    } catch (err) {
      _completions.delete(token);
      throw err;
    }
  });
}

/** Register `fd` as a persistent non-live wake source. */
export function registerWakeSource(fd: number, onWake?: () => void): void {
  if (_processReadiness) return;
  const token = taskToken(fd);
  if (!_wakeSources.has(token)) {
    _wakeSources.add(token);
    incLocalCount(_wakeLocalCounts, unpackTaskLocalId(token));
  }
  if (onWake) _wakeSourceCallbacks.set(token, onWake);
  else _wakeSourceCallbacks.delete(token);
  rawBackend().addPersistentRead?.(fd, token);
}

/** Stop treating `fd` as a persistent wake source. @internal */
export function unregisterWakeSource(fd: number): void {
  const token = taskToken(fd);
  if (_wakeSources.delete(token)) {
    decLocalCount(_wakeLocalCounts, unpackTaskLocalId(token));
  }
  _wakeSourceCallbacks.delete(token);
  if (_processReadiness || _raw === undefined) return;
  _raw.removeRead(fd);
}

function _pendingUnreferencedReads(): number {
  let count = 0;
  for (const token of _unreferencedReads) if (_reads.has(token)) count++;
  return count;
}

/** Stop read watches on `fd` from keeping the Realm alive. */
export function unrefReads(fd: number): void {
  _unreferencedReads.add(taskToken(fd));
}

/** Undo `unrefReads()`: read watches on `fd` count toward `alive()` again. */
export function refReads(fd: number): void {
  _unreferencedReads.delete(taskToken(fd));
}

/** Abandon every pending `readable()` watch for `fd`. */
export function removeRead(fd: number, forToken?: number): void {
  const token = forToken ?? taskToken(fd);
  if (_reads.has(token)) decLocalCount(_readLocalCounts, unpackTaskLocalId(token));
  _reads.reject(token, withdrawnError);
  unregisterRead(fd, token);
}

function unregisterRead(fd: number, token: number): void {
  _rearmedReads.delete(token);
  if (_processReadiness) {
    _router.register(fd, EVFILT_READ, EV_DELETE, 0, 0, token);
  } else if (!_readLocalCounts.has(fd) && !_wakeLocalCounts.has(fd)) {
    rawBackend().removeRead(fd);
  }
}

/** Abandon every pending `writable()` watch for `fd`. */
export function removeWrite(fd: number, forToken?: number): void {
  const token = forToken ?? taskToken(fd);
  if (_writes.has(token)) decLocalCount(_writeLocalCounts, unpackTaskLocalId(token));
  _writes.reject(token, withdrawnError);
  unregisterWrite(fd, token);
}

function unregisterWrite(fd: number, token: number): void {
  _rearmedWrites.delete(token);
  if (_processReadiness) {
    _router.register(fd, EVFILT_WRITE, EV_DELETE, 0, 0, token);
  } else if (!_writeLocalCounts.has(fd)) {
    rawBackend().removeWrite(fd);
  }
}

/** Withdraw this Realm's pending read and write watches on `fd`. */
export function withdrawWatches(fd: number): void {
  const token = taskToken(fd);
  if (_reads.has(token) || _rearmedReads.has(token)) removeRead(fd, token);
  if (_writes.has(token) || _rearmedWrites.has(token)) removeWrite(fd, token);
}

/** Close `fd` with `close` after withdrawing this Realm's watches on it. */
export function closeWatched<R>(fd: number, close: (fd: number) => R): R {
  withdrawWatches(fd);
  return close(fd);
}

/** Register a persistent file/directory watch on `fd` (macOS only, via `EVFILT_VNODE`). */
export function vnode(
  fd: number,
  fflags: number,
  callback: (event: { fflags: number }) => void,
  forToken?: number,
): Promise<void> {
  if (EVFILT_VNODE === null) throw new Error('vnode() is not supported on this platform');
  const token = forToken ?? taskToken(fd);
  _vnodes.set(token, callback);
  try {
    if (_processReadiness && _testBackend === null) {
      const installed = _router.awaitInstall(EVFILT_VNODE, token);
      try {
        _router.register(fd, EVFILT_VNODE, EV_ADD_ENABLE_CLEAR, fflags, 0, token);
      } catch (err) {
        _router.cancelInstall(EVFILT_VNODE, token);
        throw err;
      }
      return installed;
    }
    const raw = rawBackend();
    if (!raw.addVnode) throw new Error('vnode() is not supported on this platform');
    raw.addVnode(fd, fflags, token);
    return Promise.resolve();
  } catch (err) {
    _vnodes.delete(token);
    throw err;
  }
}

/** Remove a persistent vnode watch previously registered with `vnode()`. */
export function removeVnode(fd: number, forToken?: number): void {
  const token = forToken ?? taskToken(fd);
  if (!_vnodes.has(token)) return;
  _vnodes.delete(token);
  if (_processReadiness && EVFILT_VNODE !== null) {
    _router.cancelInstall(EVFILT_VNODE, token);
    _router.register(fd, EVFILT_VNODE, EV_DELETE, 0, 0, token);
  } else if (!hasTaskForLocalId(_vnodes.keys(), fd)) {
    rawBackend().removeVnode?.(fd);
  }
}

/** Register a persistent watch for OS signal `signo`. */
export function signal(signo: number, callback: () => void, forToken?: number): Promise<void> {
  if (EVFILT_SIGNAL === null) throw new Error('signal() is not supported on this platform');
  const token = forToken ?? taskToken(signo);
  _signals.set(token, callback);
  if (_processReadiness) {
    backend.suppressSignalDefault?.(signo);
    const installed = _router.awaitInstall(EVFILT_SIGNAL, token);
    _router.register(signo, EVFILT_SIGNAL, EV_ADD_ENABLE_CLEAR, 0, 0, token);
    return installed;
  }
  const raw = rawBackend();
  if (!raw.addSignal) throw new Error('signal() is not supported on this platform');
  raw.addSignal(signo, token);
  return Promise.resolve();
}

/** Remove a signal watch previously registered with `signal()`. */
export function removeSignal(signo: number, forToken?: number): void {
  const token = forToken ?? taskToken(signo);
  if (!_signals.has(token)) return;
  _signals.delete(token);
  if (_processReadiness && EVFILT_SIGNAL !== null) {
    _router.cancelInstall(EVFILT_SIGNAL, token);
    _router.register(signo, EVFILT_SIGNAL, EV_DELETE, 0, 0, token);
  } else if (!hasTaskForLocalId(_signals.keys(), signo)) {
    rawBackend().removeSignal?.(signo);
  }
}

// ---------------------------------------------------------------------------
// Synchronous spinning
// ---------------------------------------------------------------------------
/** Synchronously drive the event loop until `promise` settles. */
export function spin<T>(promise: Promise<T>, options?: SpinOptions): T {
  const signal = options?.signal;
  if (signal?.aborted) throw signal.reason;
  let settled = false;
  let result: T | undefined;
  let error: unknown;
  let hasError = false;
  promise.then(
    function onSpinResolved(v) {
      result = v;
      settled = true;
    },
    function onSpinRejected(e) {
      error = e;
      hasError = true;
      settled = true;
    },
  );
  let onAbort: (() => void) | undefined;
  if (signal) {
    onAbort = function onSpinAborted() {
      error = signal.reason;
      hasError = true;
      settled = true;
    };
    signal.addEventListener('abort', onAbort);
  }
  try {
    let emptyTicks = 0;
    while (!settled) {
      drainMicrotasks();
      if (settled) break;
      const timeout = emptyTicks >= 3 ? (signal ? 10 : 50) : 0;
      const count = tick(timeout);
      drainMicrotasks();
      if (settled) break;
      emptyTicks = count === 0 ? emptyTicks + 1 : 0;
    }
  } finally {
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
  }
  if (hasError) throw error;
  return result as T;
}

/** Invoke `fn` and `spin()` the loop if it returns a Promise. */
export function run<T>(fn: () => T | Promise<T>, options?: SpinOptions): T {
  const ret = fn();
  if (ret && typeof (ret as { then?: unknown }).then === 'function') {
    return spin(ret as Promise<T>, options);
  }
  return ret as T;
}
