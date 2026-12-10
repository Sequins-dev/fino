/**
 * internal:runtime/loop — global event loop singleton.
 *
 * Ordinary realms on one OS thread attach to a thread backend. Process-pool
 * workloads instead send scalar registrations to the main TypeScript
 * orchestration realm, which owns the process backend. Each task captures its
 * realm owner in scalar user data. Native routing returns readiness to that
 * owner, then this module resolves the realm-local promise and leaves actual
 * reads, writes, and buffer ownership in the workload's TypeScript.
 *
 *
 * ## API
 *
 * ```ts no_run
 *   import * as loop from 'internal:runtime/loop';
 *
 *   await loop.readable(fd);   // resolves when fd is readable
 *   await loop.writable(fd);   // resolves when fd is writable
 *   await loop.timeout(500);   // resolves after 500 ms
 * ```
 *
 *
 * ## Synchronous spinning — spin() and run()
 *
 * `spin(promise)` blocks the current call stack, polling the loop until the
 * promise settles:
 *
 * ```ts no_run
 *   const result = loop.spin(someAsyncFn());
 * ```
 *
 * `run(fn)` is a convenience that calls `fn`, and if it returns a promise,
 * spins to completion:
 *
 * ```ts no_run
 *   const result = loop.run(async () => {
 *     return await fetch('https://example.com');
 *   });
 * ```
 *
 *
 * ## Backend release contract
 *
 * The common contract across supported backends is readiness watches,
 * timers, wake sources, signal delivery where available, and synchronous
 * `spin()` / `run()` driving. The selected backend is intentionally internal:
 *
 * - macOS uses kqueue, including `proc()` and `vnode()` support. Generic
 *   `submit()` completions are not available there.
 * - Linux first tries io_uring for readiness, timers, signals, and completion
 *   events. If `io_uring_setup(2)` is denied by the kernel or sandbox, the
 *   selector falls back to poll(2).
 * - The Linux poll fallback preserves the loop contract for readiness, timers,
 *   signals, and completion events, but file completions are queued
 *   synchronously rather than performed by kernel async I/O.
 *
 * Platform-only APIs fail explicitly when their backend cannot provide them:
 * `proc()` and `vnode()` are macOS-only, while `submit()` requires a completion
 * backend.
 *
 *
 * ## AbortSignal support
 *
 * `spin(promise, { signal })` and `run(fn, { signal })` both accept an
 * AbortSignal. If the signal fires, the spin exits early with the signal's
 * abort reason as the thrown value.
 *
 * @internal
 */
import { drainMicrotasks, hasPendingV8Tasks, offload as hostOffload } from 'internal:async-context';
import type { VirtualTimerQueue } from 'internal:runtime/virtual-timers';
import * as backend from 'internal:runtime/loop-backend';
import { KeyedWaiters, type Reject, type Resolve } from 'internal:runtime/keyed-waiters';
import {
  currentWorkloadOwner,
  recordReadinessTrace,
  registerProcessReadiness as registerNativeReadiness,
  takeSharedLoopEvents,
  usesProcessReadiness,
} from 'internal:scheduler-native';
// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
/** kqueue/io_uring event shape dispatched to the loop. */
interface LoopEvent {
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
/** Options accepted by spin() and run(). */
interface SpinOptions {
  signal?: AbortSignal;
}
/**
 * A `Promise<void>` returned by `timeout()` that carries lifecycle controls
 * for tearing down the pending timer or excluding it from loop liveness.
 *
 * The promise resolves once the timer elapses. Calling `cancel()` first removes
 * the timer from the loop — so it no longer keeps the process alive via
 * `alive()` — and, on backends that support timer removal, cancels the
 * underlying kernel event. Calling `unref()` leaves the timer armed but stops
 * it from keeping the Realm alive by itself; it still resolves if other work
 * keeps the loop running long enough. A cancelled timer is deliberately left
 * pending forever: it never resolves and never rejects. Code that races a
 * timeout against other work should unref the deadline guard, then cancel it
 * when the protected work settles.
 *
 * ```ts no_run
 * import { timeout } from 'internal:runtime/loop';
 *
 * const timer = timeout(1000);
 * timer.unref();
 * // ...another operation completed first...
 * timer.cancel();
 * ```
 *
 * @internal
 */
export interface CancelablePromise extends Promise<void> {
  /**
   * Remove the pending timer from the loop without settling the promise.
   *
   * Safe to call more than once and safe to call after the timer has already
   * fired; redundant calls are no-ops. Once cancelled, the promise stays
   * unsettled for the lifetime of the process.
   *
   * ```ts no_run
   * import { timeout } from 'internal:runtime/loop';
   *
   * const timer = timeout(1000);
   * timer.cancel();
   * ```
   */
  cancel(): void;
  /**
   * Stop this pending timer from keeping the Realm alive without cancelling it.
   *
   * The timer still resolves if another referenced handle keeps the loop
   * running until its deadline. Returns this promise so calls may be chained.
   */
  unref(): this;
  /** Restore this pending timer as a source of Realm liveness. Returns this promise. */
  ref(): this;
  /** Report whether this pending timer currently contributes to Realm liveness. */
  hasRef(): boolean;
}
const { EVFILT_READ, EVFILT_WRITE, EVFILT_TIMER } = backend;
// EVFILT_PROC is kqueue-only (macOS). EVFILT_COMPLETION is io_uring-only (Linux).
// EVFILT_VNODE is kqueue-only (macOS) — used for file/directory watching.
// EVFILT_SIGNAL is available on both platforms (kqueue native, io_uring via signalfd).
const EVFILT_PROC = backend.EVFILT_PROC ?? null;
const EVFILT_COMPLETION = backend.EVFILT_COMPLETION ?? null;
const EVFILT_VNODE = backend.EVFILT_VNODE ?? null;
const EVFILT_SIGNAL = backend.EVFILT_SIGNAL ?? null;
const _addRead = backend.addRead as (raw: object, fd: number, ident?: number) => void;
const _addWrite = backend.addWrite as (raw: object, fd: number, ident?: number) => void;
const _addTimer = backend.addTimer as (raw: object, id: number, ms: number) => void;
const _removeTimer = backend.removeTimer as ((raw: object, id: number) => void) | undefined;
const _addProc = backend.addProc as
  | ((raw: object, pid: number, ident?: number) => boolean)
  | undefined;
const _removeProc = backend.removeProc as ((raw: object, pid: number) => void) | undefined;
const _addVnode = backend.addVnode as
  | ((raw: object, fd: number, fflags: number, ident?: number) => void)
  | undefined;
const _addSignal = backend.addSignal as
  | ((raw: object, signo: number, ident?: number) => void)
  | undefined;
const _suppressSignalDefault = backend.suppressSignalDefault as
  | ((signo: number) => void)
  | undefined;
const _addPersistentRead = backend.addPersistentRead as
  | ((raw: object, fd: number, ident?: number) => void)
  | undefined;
const _wait = backend.wait as (raw: object, timeoutMs: number | null) => LoopEvent[];
const _pollFd = backend.pollFd as ((raw: object) => number) | undefined;
// ---------------------------------------------------------------------------
// Singleton state — one local backend, omitted for delegated readiness
// ---------------------------------------------------------------------------
const _processReadiness = usesProcessReadiness();
let _raw: object | undefined = _processReadiness ? undefined : (backend.create() as object);
function rawBackend(): object {
  return (_raw ??= backend.create() as object);
}
// Pending one-shot readiness waiters by token. Every waiter on a token shares
// one backend registration: readiness settles them all, and withdrawing the
// watch rejects them all.
const _reads = new KeyedWaiters<number>();
const _writes = new KeyedWaiters<void>();
// Tokens re-armed while earlier waiters were still pending. If the first
// registration had already fired, that re-add installs a second one, and the
// completion then resolves every waiter while the new registration stays
// behind with none: on io_uring and on the process controller it holds a
// reference (or a borrowed dup) to the descriptor, so closing the socket would
// not release it and the peer would never see EOF. withdrawWatches() must
// therefore unregister these even with no waiter pending. Only joining an
// already-pending key marks it, so the single-waiter path pays nothing.
const _rearmedReads: Set<number> = new Set();
const _rearmedWrites: Set<number> = new Set();
// Rejecters for pending proc watches, so withdrawing one settles its waiter
// instead of stranding it.
const _procRejects: Map<number, (reason: unknown) => void> = new Map();
// Read tokens whose pending watches do not count toward `alive()`. Keyed by
// descriptor rather than by watch, so each re-armed read inherits it; the
// descriptor owner clears it before closing so a reused number starts fresh.
const _unreferencedReads: Set<number> = new Set();
const _timers: Map<number, () => void> = new Map();
const _unreferencedTimers: Set<number> = new Set();
const _procs: Map<number, () => void> = new Map();
const _completions: Map<number, (result: { res: number }) => void> = new Map();
const _vnodes: Map<number, (event: { fflags: number }) => void> = new Map();
const _signals: Map<number, () => void> = new Map();
// Resolvers for persistent watches whose installation on the process backend
// has been requested but not yet confirmed, keyed by `${filter}:${token}`.
// Vnode and signal idents live in different namespaces (a descriptor and a
// signal number) and can collide, so the filter has to be part of the key.
const _installs: Map<string, () => void> = new Map();
// Wake sources: persistent-read fds that fire when written to, used to
// interrupt the kqueue sleep without counting as live I/O for alive().
const _wakeSources: Set<number> = new Set();
const _wakeSourceCallbacks: Map<number, () => void> = new Map();
let _nextTimerId = 1;
let _nextCompletionId = 1;
let _atomicsWaiters = 0;
let _virtualTimers: VirtualTimerQueue | null = null;
let _virtualTimeBlocked: (() => boolean) | null = null;
const TASK_TOKEN_BASE = 4294967296;
/**
 * Scalars per routed readiness completion, matching the native layout:
 * ident, filter, flags, fflags, data, udata, installed, traceId.
 */
const COMPLETION_SLOTS = 8;
const _workloadOwner = currentWorkloadOwner();
const EV_ADD_ENABLE_ONESHOT = 1 | 4 | 16;
const EV_ADD_ENABLE_CLEAR = 1 | 4 | 32;
const EV_DELETE = 2;
// Diagnostic generations do not participate in delivery. They expose stale
// completions that would otherwise look like successful fd/token delivery.
const _readinessOperations = new Map<string, number>();
function registerProcessReadiness(
  ident: number,
  filter: number,
  flags: number,
  fflags: number,
  data: number,
  token: number,
): void {
  const operation = registerNativeReadiness(ident, filter, flags, fflags, data, token);
  if (!operation) return;
  const key = `${filter}:${token}`;
  const previous = _readinessOperations.get(key);
  if (previous)
    recordReadinessTrace(
      previous,
      _workloadOwner,
      (flags & EV_DELETE) !== 0 ? 'cancelled' : 'replaced',
      ident,
      filter,
      token,
    );
  if ((flags & EV_DELETE) !== 0) _readinessOperations.delete(key);
  else _readinessOperations.set(key, operation);
}
/**
 * Register interest in a persistent watch's installation acknowledgement.
 *
 * The main realm confirms installation as an ordinary routed completion, so
 * this is an ordinary promise resolution like every other readiness signal —
 * the calling realm parks instead of blocking its reactor thread.
 */
function _awaitInstall(filter: number, token: number): Promise<void> {
  return new Promise<void>((resolve) => _installs.set(`${filter}:${token}`, resolve));
}
/**
 * Settle a pending install acknowledgement that is never going to arrive.
 *
 * Removing a watch before the main realm confirms it means the arming its
 * caller is waiting on will never happen. Resolving is the honest answer to
 * "am I still waiting?" — the wait is over, and the watch being asked about no
 * longer exists. Leaving the promise pending instead strands whoever awaited
 * `vnode()` or `signal()` forever, and `alive()` counts the abandoned entry as
 * outstanding work, so the realm cannot exit either.
 */
function _cancelInstall(filter: number, token: number): void {
  const key = `${filter}:${token}`;
  const install = _installs.get(key);
  if (install === undefined) return;
  _installs.delete(key);
  install();
}
function taskToken(fd: number): number {
  return _workloadOwner === 0 ? fd : _workloadOwner * TASK_TOKEN_BASE + (fd >>> 0);
}
function taskOwner(token: number): number {
  return Math.floor(token / TASK_TOKEN_BASE);
}
function taskLocalId(token: number): number {
  const unsigned = token % TASK_TOKEN_BASE;
  return unsigned > 2147483647 ? unsigned - TASK_TOKEN_BASE : unsigned;
}
function hasTaskForLocalId(tasks: Iterable<number>, localId: number): boolean {
  for (const token of tasks) {
    if (taskLocalId(token) === localId) return true;
  }
  return false;
}
// ---------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------
function traceEvent(ev: LoopEvent, stage: string): void {
  if (ev.traceId)
    recordReadinessTrace(
      ev.traceId,
      _workloadOwner,
      stage,
      ev.ident,
      ev.filter,
      ev.udata ?? ev.ident,
    );
}
function _dispatch(ev: LoopEvent): void {
  // Resolvers are keyed by the token the watch was registered with, never by
  // the bare descriptor. The main realm installs watches on behalf of every
  // workload realm, so two owners routinely wait on the same descriptor number;
  // keying by fd would let one registration silently replace the other and
  // strand the loser forever.
  const token = ev.udata ?? ev.ident;
  const localId = taskOwner(token) === 0 ? ev.ident : taskLocalId(token);
  const operationKey = ev.traceId ? `${ev.filter}:${token}` : '';
  const expectedOperation = ev.traceId ? _readinessOperations.get(operationKey) : undefined;

  if (ev.traceId && expectedOperation !== ev.traceId) {
    traceEvent(
      ev,
      expectedOperation === undefined
        ? 'operation-no-longer-pending'
        : 'resolver-generation-mismatch',
    );
  }
  if (
    ev.traceId &&
    ev.installed !== true &&
    ev.filter !== EVFILT_VNODE &&
    ev.filter !== EVFILT_SIGNAL
  ) {
    _readinessOperations.delete(operationKey);
  }
  if (ev.installed === true) {
    const key = `${ev.filter}:${token}`;
    const installed = _installs.get(key);
    if (installed) {
      _installs.delete(key);
      installed();
      traceEvent(ev, 'installation-resolved');
    } else {
      traceEvent(ev, 'discarded-install-resolver-missing');
    }
    return;
  }
  if (ev.filter === EVFILT_READ) {
    // Check _reads first: a specific waiter takes priority over a generic
    // wake source even if the fd numbers happen to collide (e.g. due to OS
    // fd recycling between tests). EV_ONESHOT: the kernel already removed the
    // filter after delivery. Every waiter gets ev.data (bytes available on
    // kqueue; 0 on io_uring).
    const pending = _reads.resolve(token, ev.data ?? 0);
    traceEvent(ev, pending ? 'resolved' : 'discarded-resolver-missing');
    if (!pending && _wakeSources.has(token)) {
      // Pure wake source — fires to interrupt the kqueue sleep so the Rust
      // layer can drain async completions on the next pump_and_checkpoint.
      _wakeSourceCallbacks.get(token)?.();
      if (ev.routed && _addPersistentRead) {
        _addPersistentRead(rawBackend(), localId, token);
      }
      return;
    }
  } else if (ev.filter === EVFILT_WRITE) {
    // EV_ONESHOT: kernel already removed the filter after delivery.
    const pending = _writes.resolve(token, undefined);
    traceEvent(ev, pending ? 'resolved' : 'discarded-resolver-missing');
  } else if (ev.filter === EVFILT_TIMER) {
    const resolve = _timers.get(token);
    traceEvent(ev, resolve ? 'resolved' : 'discarded-resolver-missing');
    if (resolve) {
      _timers.delete(token);
      _unreferencedTimers.delete(token);
      resolve();
    }
  } else if (EVFILT_PROC !== null && ev.filter === EVFILT_PROC) {
    const resolve = _procs.get(token);
    traceEvent(ev, resolve ? 'resolved' : 'discarded-resolver-missing');
    if (resolve) {
      _procs.delete(token);
      _procRejects.delete(token);
      resolve();
    }
  } else if (EVFILT_COMPLETION !== null && ev.filter === EVFILT_COMPLETION) {
    const resolve = _completions.get(token);
    traceEvent(ev, resolve ? 'resolved' : 'discarded-resolver-missing');
    if (resolve) {
      _completions.delete(token);
      resolve({ res: ev.res ?? 0 });
    }
  } else if (EVFILT_VNODE !== null && ev.filter === EVFILT_VNODE) {
    const cb = _vnodes.get(token);
    traceEvent(ev, cb ? 'callback-invoked' : 'discarded-resolver-missing');
    if (cb) {
      // Do NOT delete — vnode watches are persistent (EV_CLEAR re-arms them).
      cb({ fflags: ev.fflags ?? 0 });
    }
  } else if (EVFILT_SIGNAL !== null && ev.filter === EVFILT_SIGNAL) {
    const cb = _signals.get(token);
    traceEvent(ev, cb ? 'callback-invoked' : 'discarded-resolver-missing');
    if (cb) {
      // Do NOT delete — signal watches are persistent until removeSignal() is called.
      cb();
    }
  }
}
// ---------------------------------------------------------------------------
// Runtime hooks — exported for internal/main.ts to drive the event loop
// ---------------------------------------------------------------------------
/**
 * Submit queued backend changes without consuming readiness events.
 * The process controller uses this before releasing borrowed descriptors, so
 * a queued deletion cannot target a later reuse of the same descriptor number.
 *
 * @internal
 */
export function flush(): void {
  if (!_processReadiness) backend.flush?.(rawBackend());
}
/** Callbacks for the start of the next turn; see {@link onNextTurn}. */
let _turnStartCallbacks: (() => void)[] = [];
/**
 * Run `callback` synchronously at the start of the next `tick()`, before it
 * dispatches any event.
 *
 * That is the loop's quiescent point: every reaction from the previous turn
 * has run, and nothing new has fired. Inside a turn a timer that just fired
 * has already left the handle counts while the reaction that re-arms it (a
 * `setInterval`, say) may still be queued, so a handle count taken from a
 * promise continuation can miss a handle that is alive. A count taken here
 * cannot. Registering does not itself cause a turn; pair it with a pending
 * handle (a `timeout(0)`, for instance) when nothing else will wake the loop.
 *
 * Callbacks run synchronously; promise reactions they queue run in that turn's
 * microtask checkpoint, after it has dispatched its events. A callback that
 * throws is reported with `reportError()` and does not stop the others.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * let timers = 0;
 * loop.onNextTurn(() => {
 *   timers = loop._activeHandleCounts().referencedTimers;
 * });
 * await loop.timeout(0);
 * ```
 *
 * @internal
 */
export function onNextTurn(callback: () => void): void {
  _turnStartCallbacks.push(callback);
}
function runTurnStartCallbacks(): void {
  if (_turnStartCallbacks.length === 0) return;
  const callbacks = _turnStartCallbacks;
  _turnStartCallbacks = [];
  for (const callback of callbacks) {
    try {
      callback();
    } catch (error) {
      (globalThis as { reportError?: (error: unknown) => void }).reportError?.(error);
    }
  }
}
/**
 * Poll the backend for ready events, dispatch each to its registered resolver,
 * and return the number of events processed.
 *
 * `internal/main.ts` calls this on every iteration of the outer run loop.
 * `timeoutMs` is the maximum time, in milliseconds, to block waiting for
 * events; pass `0` for a non-blocking poll of whatever is currently ready.
 * Read, write, timer, proc, and completion resolvers are one-shot and removed
 * as they fire, while vnode and signal watches persist and may be dispatched
 * repeatedly until explicitly removed.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * // Drain whatever is ready right now without blocking.
 * const dispatched = loop.tick(0);
 * ```
 */
export function tick(timeoutMs: number | null): number {
  runTurnStartCallbacks();
  // Routed completions arrive as one flat Float64Array — `COMPLETION_SLOTS`
  // scalars per event — rather than a structured clone per event.
  const batch = takeSharedLoopEvents(_workloadOwner);
  const routed = batch.length / COMPLETION_SLOTS;
  for (let index = 0; index < routed; index++) {
    const base = index * COMPLETION_SLOTS;
    _dispatch({
      ident: batch[base]!,
      filter: batch[base + 1]!,
      flags: batch[base + 2]!,
      fflags: batch[base + 3]!,
      data: batch[base + 4]!,
      udata: batch[base + 5]!,
      routed: true,
      installed: batch[base + 6] === 1,
      traceId: batch[base + 7]!,
    });
  }
  const events = _processReadiness ? [] : _wait(rawBackend(), routed > 0 ? 0 : timeoutMs);
  for (const ev of events) _dispatch(ev);
  return routed + events.length;
}
/**
 * The pollable fd of this loop's backend, or `-1` when the backend has none.
 *
 * A kqueue fd (macOS) or io_uring ring fd (Linux) polls readable when the
 * loop has pending events, so a parent realm can watch this fd to wake
 * immediately on an embedded child's I/O and timer activity.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * const fd = loop.loopFd();
 * if (fd !== -1) await loop.readable(fd);
 * ```
 *
 * @internal
 */
export function loopFd(): number {
  return _raw === undefined ? -1 : (_pollFd?.(_raw) ?? -1);
}
/**
 * Reports whether the loop still has work that could settle, so the outer run
 * loop knows to keep iterating.
 *
 * Returns true while any referenced read, write, referenced timer, proc,
 * completion, or vnode watch is registered, while V8 has pending background
 * tasks, or while an `Atomics.waitAsync` waiter is outstanding. Reads on
 * descriptors passed to `unrefReads()`, unreferenced timers, signal watches,
 * and registered wake sources deliberately do NOT count as live work: they can
 * keep firing but should never on their own prevent the process from exiting.
 * `internal/main.ts` uses this to decide when to leave the run loop.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * while (loop.alive()) loop.tick(50);
 * ```
 */
export function alive(): boolean {
  return (
    (_virtualTimers !== null && _virtualTimers.referencedSize() > 0) ||
    _reads.size > _pendingUnreferencedReads() ||
    _writes.size > 0 ||
    _timers.size > _unreferencedTimers.size ||
    _procs.size > 0 ||
    _completions.size > 0 ||
    _vnodes.size > 0 ||
    // A persistent watch that has been requested but not yet confirmed is
    // outstanding work: the realm must not exit between asking for it and the
    // main realm arming it, or the awaiting caller would never settle.
    _installs.size > 0 ||
    hasPendingV8Tasks() ||
    _atomicsWaiters > 0 ||
    _offloads > 0
  );
}

/** Calls queued by `offload()` that have not settled yet. */
let _offloads = 0;
/** Every call ever queued by `offload()` in this Realm. */
let _offloadTotal = 0;

/**
 * Run synchronous work that would otherwise hold a shared thread hostage.
 *
 * `fn` runs with an empty JS stack at the Realm's next loop boundary. A
 * reactor-scheduled Realm first leaves the reactor and runs it on a
 * blocking-pool thread, so a synchronous native call that calls back into JS,
 * such as SQLite stepping through its JS VFS, runs every callback inline on
 * that thread instead of hopping back to a reactor thread for each one. A Realm
 * with its own thread runs it there. Either way the Realm runs nothing else
 * until `fn` returns, so keep each call to one bounded unit of native work.
 * Queued calls run in order; the Realm stays alive until they settle.
 *
 * ```ts no_run
 * import { offload } from 'internal:runtime/loop';
 *
 * const answer = await offload(() => 6 * 7);
 * ```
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
 * Tests use the difference across an operation to count its native round
 * trips.
 *
 * ```ts no_run
 * import { _offloadsStarted } from 'internal:runtime/loop';
 *
 * const before = _offloadsStarted();
 * console.log(_offloadsStarted() - before);
 * ```
 *
 * @internal
 */
export function _offloadsStarted(): number {
  return _offloadTotal;
}
/**
 * Route timers through `queue`, or restore platform timers with `null`.
 *
 * `isBlocked` prevents virtual time from overtaking an external operation
 * whose completion is already pending.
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
 * Readiness-backed handles wake their owner through the process reactor.
 * V8 background tasks and `Atomics.waitAsync` have no pollable descriptor, so
 * a reactor thread uses this bit to timed-wait and re-pump the same entered
 * isolate without making unrelated I/O realms spin.
 *
 * @internal
 */
export function _schedulerPollingRequired(): boolean {
  return hasPendingV8Tasks() || _atomicsWaiters > 0;
}
/**
 * Return a snapshot of the loop's live handle counts for diagnostics and tests.
 *
 * Unlike `alive()`, which collapses everything into a single boolean, this
 * breaks out each registered-resolver map size individually and reports the
 * V8 background-task flag separately from native handles. Timer counts include
 * both the total registrations and their referenced/unreferenced liveness
 * split, so diagnostics can distinguish a leaked liveness source from harmless
 * best-effort maintenance work. Cleanup and resource-leak tests use the total
 * to prove owned timers were cancelled and the referenced count to prove a
 * subsystem cannot keep the Realm alive.
 *
 * `reads` and `writes` count watched descriptors (registrations), not
 * waiters: several concurrent waiters on one descriptor count once, so a leak
 * check sees a held descriptor rather than how many callers wait on it.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * const before = loop._activeHandleCounts();
 * if (before.timers !== 0) throw new Error('leaked timer');
 * ```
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
  return {
    reads: _reads.size,
    referencedReads: _reads.size - _pendingUnreferencedReads(),
    writes: _writes.size,
    timers: _timers.size,
    referencedTimers: _timers.size - _unreferencedTimers.size,
    unreferencedTimers: _unreferencedTimers.size,
    procs: _procs.size,
    completions: _completions.size,
    vnodes: _vnodes.size,
    pendingInstalls: _installs.size,
    atomicsWaiters: _atomicsWaiters,
    offloads: _offloads,
    pendingV8Tasks: hasPendingV8Tasks(),
  };
}
/**
 * Track one pending `Atomics.waitAsync` waiter.
 *
 * `Atomics.waitAsync` settles from another thread rather than through the
 * backend, so it registers no read/write/timer handle of its own. Tracking a
 * waiter keeps `alive()` true so the run loop does not exit while the waiter
 * can still be woken. Every call must be paired with a later
 * `_untrackAtomicsWaiter()` once the waiter settles or is abandoned.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * loop._trackAtomicsWaiter();
 * try {
 *   await somethingBackedByAtomicsWaitAsync();
 * } finally {
 *   loop._untrackAtomicsWaiter();
 * }
 * ```
 *
 * @internal
 */
export function _trackAtomicsWaiter(): void {
  _atomicsWaiters++;
}
/**
 * Stop tracking one pending `Atomics.waitAsync` waiter previously registered
 * with `_trackAtomicsWaiter()`.
 *
 * Decrements the waiter count so the loop can once again exit if nothing else
 * is live. Each call must correspond to exactly one prior
 * `_trackAtomicsWaiter()`; over-calling would let the loop exit while a waiter
 * is still outstanding.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * loop._trackAtomicsWaiter();
 * // ...waiter settled...
 * loop._untrackAtomicsWaiter();
 * ```
 *
 * @internal
 */
export function _untrackAtomicsWaiter(): void {
  _atomicsWaiters--;
}
// ---------------------------------------------------------------------------
// Public I/O API
// ---------------------------------------------------------------------------
/**
 * The rejection of a `readable()`, `writable()` or `proc()` watch withdrawn by
 * `removeRead()`, `removeWrite()` or `removeProc()` before it fired.
 *
 * Its `name` is `'AbortError'`. A waiter that sees it should treat its
 * descriptor as gone, not retry it.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * try {
 *   await loop.readable(fd);
 * } catch (error) {
 *   if (error instanceof loop.ReadinessWithdrawnError) return null; // closed
 *   throw error;
 * }
 * ```
 */
export class ReadinessWithdrawnError extends Error {
  override name = 'AbortError';
  constructor() {
    super('readiness watch withdrawn');
  }
}
function withdrawnError(): ReadinessWithdrawnError {
  return new ReadinessWithdrawnError();
}
function withdraw(rejects: Map<number, (reason: unknown) => void>, token: number): void {
  const reject = rejects.get(token);
  if (reject === undefined) return;
  rejects.delete(token);
  reject(new ReadinessWithdrawnError());
}
/**
 * Swallow a `ReadinessWithdrawnError`, rethrowing anything else: the rejection
 * handler for a watch its own caller may withdraw.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * void loop.readable(fd).then(onReady).catch(loop.ignoreWithdrawn);
 * ```
 */
export function ignoreWithdrawn(error: unknown): void {
  if (!(error instanceof ReadinessWithdrawnError)) throw error;
}
/**
 * Resolve the next time `fd` becomes readable, with the number of bytes
 * estimated to be available.
 *
 * The watch is one-shot: call `readable()` again for each read. Any number of
 * callers may wait on the same descriptor at once — a reader and a TLS writer
 * that needs the peer's handshake bytes, or two concurrent `accept()`s — and
 * readiness resolves every one of them, each of which then retries its own
 * operation (a loser sees `EAGAIN` and waits again). `removeRead()` rejects
 * them all with a `ReadinessWithdrawnError`; a caller that should withdraw
 * only its own wait uses `readableOrAbort()` instead.
 *
 * Withdraw a descriptor's watches before closing it (`removeRead()`, or
 * `close()` from `fino:net/socket`, which does so). A watch left behind on a
 * closed descriptor would otherwise wake when the kernel hands that number to
 * something else. The thread reactor receives only the descriptor, interest,
 * owner, and promise token. The subsequent read and all buffer ownership
 * remain in this realm.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * const available = await loop.readable(fd);
 * // read up to `available` bytes from fd here
 * ```
 */
export function readable(fd: number, forToken?: number): Promise<number> {
  return new Promise(function onReadable(resolve, reject) {
    armRead(fd, forToken ?? taskToken(fd), resolve, reject);
  });
}
/**
 * Resolve the next time `fd` becomes writable.
 *
 * Like `readable()`, the watch is one-shot, every concurrent waiter on the
 * descriptor is resolved together, and `removeWrite()` rejects them all.
 * Scheduler-hosted isolates delegate only this readiness wait; they still
 * retry and perform the write themselves. It is typically used to wait out
 * `EAGAIN`/`EWOULDBLOCK` on a non-blocking socket.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * await loop.writable(fd); // fd now has room in its send buffer
 * ```
 */
export function writable(fd: number, forToken?: number): Promise<void> {
  return new Promise(function onWritable(resolve, reject) {
    armWrite(fd, forToken ?? taskToken(fd), resolve, reject);
  });
}
// Every waiter re-registers: one-shot registration is idempotent per
// descriptor, and re-arming is what lets a new owner of a recycled descriptor
// number wake even if a closed predecessor's registration was dropped.
function armRead(fd: number, token: number, resolve: Resolve<number>, reject: Reject): void {
  if (!_reads.add(token, resolve, reject)) _rearmedReads.add(token);
  if (_processReadiness) {
    registerProcessReadiness(fd, EVFILT_READ, EV_ADD_ENABLE_ONESHOT, 0, 0, token);
  } else {
    _addRead(rawBackend(), fd, token);
  }
}
function armWrite(fd: number, token: number, resolve: Resolve<void>, reject: Reject): void {
  if (!_writes.add(token, resolve, reject)) _rearmedWrites.add(token);
  if (_processReadiness) {
    registerProcessReadiness(fd, EVFILT_WRITE, EV_ADD_ENABLE_ONESHOT, 0, 0, token);
  } else {
    _addWrite(rawBackend(), fd, token);
  }
}
/**
 * Race one readiness waiter against `signal`, withdrawing only that waiter.
 *
 * On abort the waiter is removed, so it can never wake on a descriptor number
 * the kernel has since reused, and the returned promise rejects with
 * `signal.reason`. Other waiters on the same descriptor keep their watch; the
 * backend registration goes only when the last of them does.
 *
 * `cancel()` is for a caller that stops waiting for another reason (a timer
 * won a race): it removes the waiter and detaches the abort listener without
 * settling the promise, so a later abort of a long-lived signal cannot touch
 * a wait the descriptor's next operation registered. `withdraw()` removes the
 * waiter too but rejects with `ReadinessWithdrawnError`, for one half of a
 * shared descriptor that is closing. A watch withdrawn by anyone else (the
 * descriptor's owner closing it) rejects with `ReadinessWithdrawnError`.
 */
function readinessOrAbort<T>(
  arm: (resolve: Resolve<T>, reject: Reject) => void,
  disarm: (resolve: Resolve<T>) => void,
  signal: AbortSignal | undefined,
): ReadinessWatch<T> {
  if (signal?.aborted === true) {
    return Object.assign(Promise.reject(signal.reason) as Promise<T>, {
      cancel() {},
      withdraw() {},
    });
  }
  let pending = true;
  let settle!: Resolve<T>;
  let fail!: Reject;
  const promise = new Promise<T>((resolve, reject) => {
    settle = resolve;
    fail = reject;
  });
  // This function's identity is the waiter's, so stop() removes it alone.
  const waiter: Resolve<T> = (value) => {
    if (!pending) return;
    pending = false;
    signal?.removeEventListener('abort', onAbort);
    settle(value);
  };
  const stop = (): boolean => {
    if (!pending) return false;
    pending = false;
    signal?.removeEventListener('abort', onAbort);
    disarm(waiter);
    return true;
  };
  const onAbort = () => {
    if (stop()) fail(signal!.reason);
  };
  arm(waiter, (error: unknown) => {
    if (!pending) return;
    pending = false;
    signal?.removeEventListener('abort', onAbort);
    fail(error);
  });
  signal?.addEventListener('abort', onAbort, { once: true });
  return Object.assign(promise, {
    cancel() {
      stop();
    },
    withdraw() {
      if (stop()) fail(new ReadinessWithdrawnError());
    },
  });
}
/**
 * A readiness wait from `readableOrAbort()` or `writableOrAbort()`.
 *
 * Both methods affect only this wait, never another waiter on the same
 * descriptor, and are no-ops once it has settled. `cancel()` leaves the
 * promise unsettled; `withdraw()` rejects it with `ReadinessWithdrawnError`.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * const ready = loop.writableOrAbort(fd, signal);
 * const timer = loop.timeout(100);
 * await Promise.race([ready, timer]);
 * ready.cancel();
 * timer.cancel();
 * ```
 */
export interface ReadinessWatch<T> extends Promise<T> {
  /** Remove this waiter and detach the abort listener, leaving it unsettled. */
  cancel(): void;
  /** Remove this waiter and reject it with `ReadinessWithdrawnError`. */
  withdraw(): void;
}
/**
 * `readable(fd)` that settles on abort: only this waiter is withdrawn and the
 * promise rejects with `signal.reason` instead of staying pending.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * await loop.readableOrAbort(fd, AbortSignal.timeout(5_000));
 * ```
 */
export function readableOrAbort(fd: number, signal?: AbortSignal): ReadinessWatch<number> {
  const token = taskToken(fd);
  return readinessOrAbort<number>(
    (resolve, reject) => armRead(fd, token, resolve, reject),
    (resolve) => {
      if (_reads.remove(token, resolve)) unregisterRead(fd, token);
    },
    signal,
  );
}
/**
 * `writable(fd)` that settles on abort: only this waiter is withdrawn and the
 * promise rejects with `signal.reason` instead of staying pending.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * await loop.writableOrAbort(fd, AbortSignal.timeout(5_000));
 * ```
 */
export function writableOrAbort(fd: number, signal?: AbortSignal): ReadinessWatch<void> {
  const token = taskToken(fd);
  return readinessOrAbort<void>(
    (resolve, reject) => armWrite(fd, token, resolve, reject),
    (resolve) => {
      if (_writes.remove(token, resolve)) unregisterWrite(fd, token);
    },
    signal,
  );
}
/**
 * Resolve after at least `ms` milliseconds, returning a `CancelablePromise`.
 *
 * Each call allocates a fresh timer id, so timeouts are independent and may
 * overlap freely. The returned promise carries `cancel()`, `unref()`, and
 * `ref()` lifecycle controls. Cancelling before the timer fires removes it
 * from the loop and cancels the underlying kernel event when supported.
 * Unreferencing leaves it armed but excludes it from `alive()`, so a deadline
 * guard cannot keep a Realm alive after its real work is gone. A cancelled
 * timer is left unsettled forever. The delay is a floor, not a guarantee: a
 * busy loop or a blocking `tick()` can push actual delivery later.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * const timer = loop.timeout(50);
 * await timer;         // resolves after ~50ms
 *
 * const other = loop.timeout(1000);
 * other.unref();       // may fire, but does not keep the Realm alive
 * other.cancel();      // never fires, never settles
 * ```
 */
export function timeout(ms: number): CancelablePromise {
  if (_virtualTimers !== null) return _virtualTimers.schedule(ms) as CancelablePromise;
  const id = _nextTimerId++;
  const token = taskToken(id);
  const p = new Promise<void>(function onTimeout(resolve) {
    _timers.set(token, resolve);
    if (_processReadiness) {
      registerProcessReadiness(id, EVFILT_TIMER, EV_ADD_ENABLE_ONESHOT, 0, ms, token);
    } else {
      _addTimer(rawBackend(), token, ms);
    }
  }) as CancelablePromise;
  p.cancel = function cancelTimeout() {
    if (!_timers.has(token)) return;
    _timers.delete(token);
    _unreferencedTimers.delete(token);
    if (_processReadiness) {
      registerProcessReadiness(id, EVFILT_TIMER, EV_DELETE, 0, 0, token);
    } else if (_removeTimer) {
      _removeTimer(rawBackend(), token);
    }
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
/**
 * Resolve when the process `pid` exits (macOS only, via `EVFILT_PROC`).
 *
 * This is a kqueue-only capability. On Linux there is no `EVFILT_PROC`; obtain
 * a pidfd with `pidfd_open(2)` and wait on it with `readable()` instead. The
 * watch is one-shot and does not reap the zombie — the caller still has to
 * call `waitpid()`/`wait4()` afterwards.
 *
 * The exit-before-registration race is handled: if the process has already
 * exited by the time the filter is added, the backend rejects it and this
 * resolves immediately, so the caller can proceed straight to reaping.
 *
 * Throws if called on a platform without `EVFILT_PROC` support.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * await loop.proc(pid); // returns once the child has exited
 * // now reap it with waitpid(pid, ...)
 * ```
 */
export function proc(pid: number, forToken?: number): Promise<void> {
  if (_addProc === undefined) throw new Error('proc() is not supported on this platform');
  const token = forToken ?? taskToken(pid);
  return new Promise(function onProc(resolve, reject) {
    // Register before calling addProc so the event can never be missed.
    _procs.set(token, resolve);
    _procRejects.set(token, reject);
    if (_processReadiness) {
      registerProcessReadiness(pid, EVFILT_PROC!, EV_ADD_ENABLE_ONESHOT, 0, 0, token);
      return;
    }
    const registered = _addProc(rawBackend(), pid, token);
    if (registered === false) {
      // Process already exited — kevent rejected the filter.
      // Resolve immediately so the caller can reap the zombie with waitpid.
      _procs.delete(token);
      _procRejects.delete(token);
      resolve();
    }
  });
}
/**
 * Cancel a pending process-exit watch. Its promise rejects with a
 * `ReadinessWithdrawnError`, like a withdrawn `readable()` watch.
 */
export function removeProc(pid: number, forToken?: number): void {
  const token = forToken ?? taskToken(pid);
  if (!_procs.has(token)) return;
  _procs.delete(token);
  withdraw(_procRejects, token);
  if (_processReadiness) {
    registerProcessReadiness(pid, EVFILT_PROC!, EV_DELETE, 0, 0, token);
  } else if (_removeProc && !hasTaskForLocalId(_procs.keys(), pid)) {
    _removeProc(rawBackend(), pid);
  }
}
/**
 * Submit a generic io_uring async operation and resolve when it completes
 * (Linux io_uring only).
 *
 * The loop allocates a fresh completion id and invokes `submitter(raw, id)`
 * synchronously; the submitter is responsible for building the SQE against the
 * opaque backend handle `raw` and tagging it with `id`. The returned promise
 * resolves with `{ res }` when the matching CQE fires, where `res` is the raw
 * syscall return value — negative values are `-errno`, so callers must check
 * for errors themselves.
 *
 * Throws if called on a platform without a completion backend (for example
 * macOS kqueue, or Linux when io_uring is unavailable and the loop fell back
 * to poll). Guard with a capability check when writing cross-platform code.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 * import * as uring from 'internal:runtime/io_uring';
 *
 * const { res } = await loop.submit((raw, id) => uring.asyncRead(raw, fd, buf, len, id));
 * if (res < 0) throw new Error(`read failed: errno ${-res}`);
 * ```
 */
export function submit(submitter: (raw: object, id: number) => void): Promise<{
  res: number;
}> {
  if (_processReadiness) {
    throw new Error('submit() is unavailable when the process reactor owns readiness');
  }
  if (EVFILT_COMPLETION === null) throw new Error('submit() is not supported on this platform');
  const id = _nextCompletionId++;
  const token = taskToken(id);
  return new Promise(function onSubmit(resolve) {
    _completions.set(token, resolve);
    submitter(rawBackend(), token);
  });
}
/**
 * Register `fd` as a persistent wake source. When background threads write to
 * `fd`, kqueue fires and interrupts any sleeping `tick()` call. The fd does NOT
 * count toward `alive()` — the loop can exit while a wake source is registered.
 * On platforms that don't support persistent reads the call is a no-op; the
 * Rust layer falls back to the per-iteration drain path with ≤50ms latency.
 *
 * A wake source is a persistent read watch that, unlike `readable()`, never
 * settles a promise and never counts toward `alive()` — its only job is to
 * break a blocking `tick()`/`spin()` sleep when a background thread signals
 * that async completions are ready to drain.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * // `fd` is the read end of a self-pipe written by a background thread.
 * loop.registerWakeSource(fd, drainCompletions);
 * ```
 */
export function registerWakeSource(fd: number, onWake?: () => void): void {
  // The scheduler already watches this isolate's async-runtime wake fd and
  // re-pumps the isolate when it fires. Registering it locally would create an
  // unused second backend inside the parked isolate.
  if (_processReadiness) return;
  const token = taskToken(fd);
  _wakeSources.add(token);
  if (onWake) _wakeSourceCallbacks.set(token, onWake);
  else _wakeSourceCallbacks.delete(token);
  if (_addPersistentRead) {
    _addPersistentRead(rawBackend(), fd, token);
  }
}
/**
 * Stop treating `fd` as a non-live persistent wake source.
 *
 * Removes both its optional callback and its backend read watch. Calls are
 * idempotent, including when the realm delegates readiness and registration
 * was therefore a no-op.
 *
 * @internal
 */
export function unregisterWakeSource(fd: number): void {
  const token = taskToken(fd);
  _wakeSources.delete(token);
  _wakeSourceCallbacks.delete(token);
  if (_processReadiness || _raw === undefined) return;
  backend.removeRead(rawBackend(), fd);
}
function _pendingUnreferencedReads(): number {
  let count = 0;
  for (const token of _unreferencedReads) if (_reads.has(token)) count++;
  return count;
}
/**
 * Stop read watches on `fd` from keeping the Realm alive.
 *
 * Applies to the pending watch and every later `readable()` on the same
 * descriptor until `refReads()`: the watches still fire, but `alive()` ignores
 * them. Use it for connections parked idle in a pool, whose background reader
 * waits only to notice the peer closing. The descriptor's owner must call
 * `refReads()` before closing it, so a reused descriptor number does not
 * inherit the flag.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * loop.unrefReads(fd); // idle: the pending read may fire but not hold the Realm
 * loop.refReads(fd);   // busy again, or about to close
 * ```
 */
export function unrefReads(fd: number): void {
  _unreferencedReads.add(taskToken(fd));
}
/** Undo `unrefReads()`: read watches on `fd` count toward `alive()` again. */
export function refReads(fd: number): void {
  _unreferencedReads.delete(taskToken(fd));
}
/**
 * Abandon every pending `readable()` watch for `fd`.
 *
 * Drops the registered waiters and unregisters the read filter from the
 * backend. Each pending promise rejects with a `ReadinessWithdrawnError`, so a
 * reader parked on a descriptor that is being closed wakes and can finish
 * (typically by reporting end of stream) instead of hanging; it never
 * resolves, so no caller mistakes the withdrawal for readiness and touches a
 * descriptor number the kernel may have reused. This is for teardown paths
 * (closing an fd, cancelling a read) rather than normal completion; a caller
 * that withdraws its own watch handles that rejection. Safe to call when no
 * watch is pending.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * loop.removeRead(fd); // stop watching before closing fd
 * ```
 */
export function removeRead(fd: number, forToken?: number): void {
  const token = forToken ?? taskToken(fd);
  _reads.reject(token, withdrawnError);
  unregisterRead(fd, token);
}
function unregisterRead(fd: number, token: number): void {
  _rearmedReads.delete(token);
  if (_processReadiness) {
    registerProcessReadiness(fd, EVFILT_READ, EV_DELETE, 0, 0, token);
  } else if (
    !hasTaskForLocalId(_reads.keys(), fd) &&
    !hasTaskForLocalId(_wakeSources.values(), fd)
  ) {
    // Controller registrations are owner-tagged, but the backend removes by
    // bare descriptor. A retired Realm's delayed cleanup must not cancel a
    // successor's watch after the OS recycles that descriptor.
    backend.removeRead(rawBackend(), fd);
  }
}
/**
 * Abandon every pending `writable()` watch for `fd`.
 *
 * Mirror of `removeRead()` for the write side: drops the waiters, unregisters
 * the write filter, and rejects each pending promise with a
 * `ReadinessWithdrawnError`. Safe to call when no watch is pending.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * loop.removeWrite(fd);
 * ```
 */
export function removeWrite(fd: number, forToken?: number): void {
  const token = forToken ?? taskToken(fd);
  _writes.reject(token, withdrawnError);
  unregisterWrite(fd, token);
}
function unregisterWrite(fd: number, token: number): void {
  _rearmedWrites.delete(token);
  if (_processReadiness) {
    registerProcessReadiness(fd, EVFILT_WRITE, EV_DELETE, 0, 0, token);
  } else if (!hasTaskForLocalId(_writes.keys(), fd)) {
    backend.removeWrite(rawBackend(), fd);
  }
}
/**
 * Withdraw this Realm's pending read and write watches on `fd`, if any, as
 * `removeRead()` and `removeWrite()` do: call it just before closing `fd`.
 *
 * It also unregisters a registration a concurrent re-arm may have left behind
 * after its waiters were resolved, which would otherwise keep the descriptor
 * open after `close()`. It costs a few lookups when nothing is pending, so a
 * close path can call it unconditionally. Only this Realm's own watches are touched — pooled Realms
 * address theirs by owner-tagged token and others use a private backend — so
 * a sibling that already holds the same descriptor number is unaffected.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * loop.withdrawWatches(fd);
 * close(fd);
 * ```
 */
export function withdrawWatches(fd: number): void {
  const token = taskToken(fd);
  if (_reads.has(token) || _rearmedReads.has(token)) removeRead(fd, token);
  if (_writes.has(token) || _rearmedWrites.has(token)) removeWrite(fd, token);
}
/**
 * Close `fd` with `close` after withdrawing this Realm's watches on it.
 *
 * Waiters on a descriptor are not replaced by later ones, so a watch left on
 * a closed descriptor would wake for whatever the kernel numbers `fd` next
 * and touch that descriptor. Descriptor closers route through here so a new
 * one cannot forget the withdrawal. `close` is the caller's own (its I/O
 * family's) close, so simulated families keep their effect boundary.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * loop.closeWatched(fd, (n) => lib.symbols.close(n));
 * ```
 */
export function closeWatched<R>(fd: number, close: (fd: number) => R): R {
  withdrawWatches(fd);
  return close(fd);
}
/**
 * Register a persistent file/directory watch on `fd` (macOS only, via
 * `EVFILT_VNODE`).
 *
 * `fflags` is a bitmask of `NOTE_*` constants (`NOTE_DELETE`, `NOTE_WRITE`,
 * `NOTE_RENAME`, ...) selecting which filesystem changes to observe. The
 * callback receives `{ fflags }` describing which of those notes fired, and —
 * unlike `readable()`/`writable()` — the watch is persistent: it re-arms after
 * every delivery and keeps invoking the callback until `removeVnode()` is
 * called. Registering a second watch for the same fd replaces the callback.
 *
 * Returns a promise that resolves once the watch is actually armed on the
 * process backend. Await it when events between the call and the installation
 * would matter; the watch itself is registered synchronously either way.
 *
 * Throws if vnode watching is not supported on this platform (any non-kqueue
 * backend, i.e. Linux).
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * const NOTE_WRITE = 0x0002;
 * loop.vnode(fd, NOTE_WRITE, (event) => {
 *   if (event.fflags & NOTE_WRITE) console.log('file changed');
 * });
 * ```
 */
export function vnode(
  fd: number,
  fflags: number,
  callback: (event: { fflags: number }) => void,
  forToken?: number,
): Promise<void> {
  if (_addVnode === undefined) throw new Error('vnode() is not supported on this platform');
  const token = forToken ?? taskToken(fd);
  _vnodes.set(token, callback);
  if (_processReadiness && EVFILT_VNODE !== null) {
    const installed = _awaitInstall(EVFILT_VNODE, token);
    registerProcessReadiness(fd, EVFILT_VNODE, EV_ADD_ENABLE_CLEAR, fflags, 0, token);
    return installed;
  }
  _addVnode(rawBackend(), fd, fflags, token);
  return Promise.resolve();
}
/**
 * Remove a persistent vnode watch previously registered with `vnode()`.
 *
 * Drops the callback and unregisters the filter from the backend. A no-op if
 * no watch is registered for `fd`, so it is safe to call unconditionally on a
 * teardown path.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * loop.removeVnode(fd);
 * ```
 */
export function removeVnode(fd: number, forToken?: number): void {
  const token = forToken ?? taskToken(fd);
  if (!_vnodes.has(token)) return;
  _vnodes.delete(token);
  if (_processReadiness && EVFILT_VNODE !== null) {
    _cancelInstall(EVFILT_VNODE, token);
    registerProcessReadiness(fd, EVFILT_VNODE, EV_DELETE, 0, 0, token);
  } else if (backend.removeVnode && !hasTaskForLocalId(_vnodes.keys(), fd)) {
    backend.removeVnode(rawBackend(), fd);
  }
}
/**
 * Register a persistent watch for OS signal `signo` (kqueue native on macOS,
 * signalfd-backed on Linux).
 *
 * The callback is invoked with no arguments each time the signal is delivered
 * and, unlike `readable()`/`writable()`, the watch persists until
 * `removeSignal()` is called. Registering a signal also suppresses its default
 * OS disposition — so watching `SIGTERM` or `SIGINT` prevents the signal from
 * terminating the process, leaving the callback fully responsible for the
 * response. Registering a second watch for the same `signo` replaces the
 * callback. Signal watches do NOT keep the loop alive on their own (they are
 * excluded from `alive()`).
 *
 * Returns a promise that resolves once the watch is armed on the process
 * backend. Await it when a signal delivered between the call and the
 * installation would matter.
 *
 * Throws if signal watching is not supported on this platform.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * const SIGTERM = 15;
 * loop.signal(SIGTERM, () => {
 *   // graceful shutdown; the process is not killed automatically
 * });
 * ```
 */
export function signal(signo: number, callback: () => void, forToken?: number): Promise<void> {
  if (_addSignal === undefined) throw new Error('signal() is not supported on this platform');
  const token = forToken ?? taskToken(signo);
  _signals.set(token, callback);
  if (_processReadiness && EVFILT_SIGNAL !== null) {
    // Stop the default action here, synchronously, before handing the watch to
    // the main realm. Arming is asynchronous, and a signal that arrives in the
    // gap would otherwise run its default disposition and kill the process.
    _suppressSignalDefault?.(signo);
    const installed = _awaitInstall(EVFILT_SIGNAL, token);
    registerProcessReadiness(signo, EVFILT_SIGNAL, EV_ADD_ENABLE_CLEAR, 0, 0, token);
    return installed;
  }
  _addSignal(rawBackend(), signo, token);
  return Promise.resolve();
}
/**
 * Remove a signal watch previously registered with `signal()` and restore the
 * signal's previous OS disposition.
 *
 * Once no other watch claims the signal, it once again takes the action it had
 * before Fino watched it: terminating the process on `SIGTERM`, say, or
 * nothing for `SIGPIPE`, which Fino ignores. A no-op when no watch is
 * registered for `signo`, so it is safe to call unconditionally.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * const SIGTERM = 15;
 * loop.removeSignal(SIGTERM); // default termination behavior restored
 * ```
 */
export function removeSignal(signo: number, forToken?: number): void {
  const token = forToken ?? taskToken(signo);
  if (!_signals.has(token)) return;
  _signals.delete(token);
  if (_processReadiness && EVFILT_SIGNAL !== null) {
    _cancelInstall(EVFILT_SIGNAL, token);
    registerProcessReadiness(signo, EVFILT_SIGNAL, EV_DELETE, 0, 0, token);
  } else if (backend.removeSignal && !hasTaskForLocalId(_signals.keys(), signo)) {
    backend.removeSignal(rawBackend(), signo);
  }
}
// ---------------------------------------------------------------------------
// Synchronous spinning
// ---------------------------------------------------------------------------
/**
 * Synchronously drive the event loop until `promise` settles, then return its
 * resolved value or re-throw its rejection reason.
 *
 * This is the bridge from a synchronous call stack into async work: it blocks
 * the caller and pumps the loop in place instead of yielding to the outer run
 * loop. Each iteration drains all pending microtasks, polls I/O, then drains
 * microtasks again so resolutions produced by dispatch are observed. Polling is
 * non-blocking while events keep arriving; after three consecutive idle ticks
 * it blocks for up to 50 ms (10 ms when an abort signal is attached, so the
 * signal is noticed promptly) to avoid busy-spinning.
 *
 * Pass `options.signal` to make the spin abortable: if the `AbortSignal` fires
 * (or is already aborted on entry), the spin stops and throws the signal's
 * abort reason instead of the promise's value. Note that aborting only stops
 * the spinning — it does not cancel the underlying `promise`.
 *
 * Throws the promise's rejection reason if it rejects, or the signal's reason
 * if aborted.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * // Block until an async read finishes, from synchronous code.
 * const bytes = loop.spin(readChunk(fd));
 *
 * // With a deadline:
 * const value = loop.spin(fetchThing(), { signal: AbortSignal.timeout(1000) });
 * ```
 */
export function spin<T>(promise: Promise<T>, options?: SpinOptions): T {
  const signal = options?.signal;
  if (signal?.aborted) throw signal.reason;
  let settled = false;
  let result: T | undefined, error: unknown;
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
      // 1. Drain all microtasks.
      drainMicrotasks();
      if (settled) break;
      // 2. Poll I/O. Block up to 50 ms when idle to avoid busy-spinning;
      //    10 ms when an abort signal could fire.
      const timeout = emptyTicks >= 3 ? (signal ? 10 : 50) : 0;
      const count = tick(timeout);
      // 3. Drain microtasks produced by I/O dispatch.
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
/**
 * Invoke `fn` and, if it returns a Promise, `spin()` the loop until that
 * promise settles; otherwise return the plain value directly.
 *
 * A convenience wrapper for entry points that may be written either
 * synchronously or asynchronously. A synchronous `fn` returns without ever
 * touching the loop, so there is no spinning cost when it isn't needed. When
 * `fn` returns a thenable, `options` (including an abort `signal`) is forwarded
 * to `spin()`, and the rejection reason or abort reason propagates the same way.
 *
 * Throws whatever `fn()` throws synchronously, the rejection reason of a
 * returned promise, or the signal's abort reason.
 *
 * ```ts no_run
 * import * as loop from 'internal:runtime/loop';
 *
 * // Works whether the callback is sync or async.
 * const a = loop.run(() => 41 + 1);
 * const b = loop.run(async () => await fetchThing());
 * ```
 */
export function run<T>(fn: () => T | Promise<T>, options?: SpinOptions): T {
  const ret = fn();
  if (ret && typeof (ret as any).then === 'function') {
    return spin(ret as Promise<T>, options);
  }
  return ret as T;
}
