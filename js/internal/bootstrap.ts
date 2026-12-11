/**
 * internal:bootstrap — shared realm bootstrap.
 *
 * Evaluated in every Realm context — root and child alike — before any user
 * code runs. Uniform bootstrap is deliberate: a child realm sees exactly the
 * same environment as the root, and only its configuration (entry path, port,
 * watch/REPL flags read from `internal:realm-bridge`) differs.
 *
 * Evaluating this module has several side effects:
 *
 * - Installs the WHATWG globals on `globalThis`: events, streams, `URL`,
 *   `fetch`, `Blob`/`File`, encoders, timers, `console`, `crypto`,
 *   `WebSocket`, `WebTransport`, message ports, and friends. All are
 *   writable and configurable but non-enumerable (except `fetch`, which the
 *   spec requires to be enumerable). `performance` is installed as a
 *   replaceable accessor, and `self`, `navigator`, and `reportError` are
 *   defined.
 * - Wraps `Atomics.waitAsync` so pending async futex waits keep the event
 *   loop alive — V8's `has_pending_background_tasks()` does not cover futex
 *   waiters, so without the shim the loop could exit before a notify fires.
 * - Installs `Error.prepareStackTrace` so stack traces map through source
 *   maps (via `internal:loader-hooks`) back to original TypeScript positions.
 * - Imports `internal:loader` to register module-resolution and
 *   `import.meta` hooks, and registers the async-runtime wake pipe with the
 *   event loop backend so background FFI threads can interrupt a sleeping
 *   poll.
 *
 * The module exports `driveLoop`, which registers a step/onDone callback pair
 * with the Rust host loop, and `bufferControlFrames`, which queues early
 * runtime control frames until an asynchronous handler attaches. Child-entry
 * execution delegates to `internal:bootstrap/child`, and REPL Realms delegate
 * to `internal:bootstrap/repl`.
 *
 * ## Example
 *
 * ```ts no_run
 * import { driveLoop } from 'internal:bootstrap';
 *
 * let finished = false;
 * queueMicrotask(() => { finished = true; });
 *
 * driveLoop(
 *   () => finished,
 *   () => {
 *     // Host loop has drained pending runtime work.
 *   },
 * );
 * ```
 *
 * @internal
 */
// First, so every builtin shares intrinsics captured before user code runs.
import {
  JSONParse,
  ObjectDefineProperty,
  ObjectGetOwnPropertyDescriptor,
  ObjectKeys,
} from 'internal:primordials';
import {
  tick,
  alive,
  hasPendingTurnWork,
  registerWakeSource,
  _advanceVirtualTime,
  _trackAtomicsWaiter,
  _untrackAtomicsWaiter,
  _schedulerPollingRequired,
  _activeHandleCounts,
} from './runtime/loop.ts';
import { drainMicrotasks, runLoop } from 'internal:async-context';
import {
  setSchedulerPollingRequired,
  usesProcessReadiness,
  recordRealmState,
} from 'internal:scheduler-native';
import type { Envelope, EnvelopeKindValue } from 'internal:realm/envelope';
import { wakeFd } from 'internal:async-runtime';
import { registerRealmProfiling } from 'internal:process-profiler';
import { env } from '../process.ts';
// A no-op unless the main Realm opened a process profile. Registration starts
// this Realm's isolate-local recording before its entry module is imported.
registerRealmProfiling();
// Register the async-runtime wake pipe with kqueue so background FFI threads
// can interrupt the event loop sleep immediately. Does not affect alive().
registerWakeSource(wakeFd);
import './loader.ts';
import { lookupOriginalPosition } from 'internal:loader-hooks';
import { getEntryPath, getReplMode, getRealmBootstrapData } from 'internal:realm-bridge';
import {
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  setImmediate,
  clearImmediate,
  queueMicrotask,
  Performance,
  performance,
} from '../globals/time.ts';
import {
  Event,
  CustomEvent,
  EventTarget,
  CountQueuingStrategy,
  ByteLengthQueuingStrategy,
  ReadableStreamDefaultController,
  ReadableByteStreamController,
  ReadableStreamBYOBRequest,
  ReadableStream,
  ReadableStreamDefaultReader,
  ReadableStreamBYOBReader,
  WritableStreamDefaultController,
  WritableStream,
  WritableStreamDefaultWriter,
  TransformStreamDefaultController,
  TransformStream,
  AbortController,
  AbortSignal,
  Blob,
  File,
  FileList,
  FileReader,
  DOMException,
  QuotaExceededError,
  TextEncoder,
  TextDecoder,
  TextEncoderStream,
  TextDecoderStream,
  atob,
  btoa,
  structuredClone,
  FormData,
  URL,
  URLSearchParams,
  URLPattern,
  console,
  Crypto,
  SubtleCrypto,
  CryptoKey,
  crypto,
  cryptoAvailable,
  fetch,
  Headers,
  Request,
  Response,
  CompressionStream,
  DecompressionStream,
  EventSource,
  WebSocket,
  WebTransport,
  WebTransportBidirectionalStream,
  WebTransportDatagramDuplexStream,
  WebTransportError,
  WebTransportReceiveStream,
  WebTransportSendStream,
  CloseEvent,
  ErrorEvent,
  MessageEvent,
  MessagePort,
  MessageChannel,
  _flushPorts,
  BroadcastChannel,
} from '../globals/global.ts';
import { FileReaderSync } from '../globals/blob.ts';
import { _registerStreamConstructors } from '../globals/encoding.ts';
import { isTlsAvailable } from './openssl/ssl.ts';
import {
  addControlHandler,
  createParentPort,
  createPublicPortFacade,
  type RealmPort,
} from 'internal:realm/transport-port';
import { attachParentRpcPort } from 'internal:parent-rpc';
import { getWakeReadFd } from 'internal:thread-port';
import {
  startChildRealm,
  type ControlFrameQueue,
  type RuntimeBootstrapData,
} from './bootstrap/child.ts';
import { startReplRealm } from './bootstrap/repl.ts';

interface StackFrame {
  getFileName?(): string | null;
  getScriptNameOrSourceURL?(): string | null;
  getLineNumber?(): number | null;
  getColumnNumber?(): number | null;
  getFunctionName?(): string | null;
  getMethodName?(): string | null;
}

type RuntimeGlobalThis = typeof globalThis & {
  reportError: (err: unknown) => void;
};
type RuntimeErrorConstructor = ErrorConstructor & {
  prepareStackTrace?: (err: Error, callSites: StackFrame[]) => string;
};

const runtimeGlobalThis = globalThis as RuntimeGlobalThis;
setSchedulerPollingRequired(_schedulerPollingRequired);
const runtimeError = Error as RuntimeErrorConstructor;

// Wrap Atomics.waitAsync so alive() can track pending async waits and keep
// the event loop alive until they settle. V8 resolves waitAsync via foreground
// tasks (drained by drainMicrotasks/pump_message_loop), but
// has_pending_background_tasks() does not cover futex waiters, so without this
// shim the loop could exit before the notify fires.
if (typeof Atomics !== 'undefined' && typeof Atomics.waitAsync === 'function') {
  const _origWaitAsync = Atomics.waitAsync.bind(Atomics);
  ObjectDefineProperty(Atomics, 'waitAsync', {
    value: function waitAsync(
      typedArray: Parameters<typeof Atomics.waitAsync>[0],
      index: number,
      value: Parameters<typeof Atomics.waitAsync>[2],
      timeout?: number,
    ): ReturnType<typeof Atomics.waitAsync> {
      const result = _origWaitAsync(typedArray, index, value, timeout);
      if (result.async) {
        _trackAtomicsWaiter();
        result.value.then(
          () => {
            _untrackAtomicsWaiter();
          },
          () => {
            _untrackAtomicsWaiter();
          },
        );
      }
      return result;
    },
    writable: true,
    configurable: true,
  });
}

const globalEventTarget = new EventTarget();
_registerStreamConstructors({
  ReadableStream: ReadableStream as unknown as typeof globalThis.ReadableStream,
  WritableStream: WritableStream as unknown as typeof globalThis.WritableStream,
  TransformStream: TransformStream as unknown as typeof globalThis.TransformStream,
});
function defineGlobal(name: string, value: unknown, enumerable = false): void {
  ObjectDefineProperty(globalThis, name, {
    value,
    writable: true,
    enumerable,
    configurable: true,
  });
}

const _globalBindings: Record<string, unknown> = {
  Event,
  CustomEvent,
  EventTarget,
  addEventListener: globalEventTarget.addEventListener.bind(globalEventTarget),
  removeEventListener: globalEventTarget.removeEventListener.bind(globalEventTarget),
  dispatchEvent: globalEventTarget.dispatchEvent.bind(globalEventTarget),
  CountQueuingStrategy,
  ByteLengthQueuingStrategy,
  ReadableStreamDefaultController,
  ReadableByteStreamController,
  ReadableStreamBYOBRequest,
  ReadableStream,
  ReadableStreamDefaultReader,
  ReadableStreamBYOBReader,
  WritableStreamDefaultController,
  WritableStream,
  WritableStreamDefaultWriter,
  TransformStreamDefaultController,
  TransformStream,
  AbortController,
  AbortSignal,
  Blob,
  File,
  FileList,
  FileReader,
  DOMException,
  QuotaExceededError,
  TextEncoder,
  TextDecoder,
  TextEncoderStream,
  TextDecoderStream,
  atob,
  btoa,
  structuredClone,
  FormData,
  URL,
  URLSearchParams,
  URLPattern,
  console,
  Crypto,
  SubtleCrypto,
  CryptoKey,
  cryptoAvailable,
  fetch,
  Headers,
  Request,
  Response,
  CompressionStream,
  DecompressionStream,
  EventSource,
  WebSocket,
  WebTransport,
  WebTransportBidirectionalStream,
  WebTransportDatagramDuplexStream,
  WebTransportError,
  WebTransportReceiveStream,
  WebTransportSendStream,
  CloseEvent,
  ErrorEvent,
  MessageEvent,
  MessagePort,
  MessageChannel,
  BroadcastChannel,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  setImmediate,
  clearImmediate,
  queueMicrotask,
  Performance,
};

const _globalBindingNames = ObjectKeys(_globalBindings);
for (let i = 0; i < _globalBindingNames.length; i++) {
  const name = _globalBindingNames[i]!;
  defineGlobal(name, _globalBindings[name], name === 'fetch');
}

const performanceGlobalDescriptor = ObjectGetOwnPropertyDescriptor(
  {
    get performance() {
      if (this !== globalThis && this !== undefined) throw new TypeError('Illegal invocation');
      return performance;
    },
    set performance(value: unknown) {
      if (this !== globalThis && this !== undefined) throw new TypeError('Illegal invocation');
      ObjectDefineProperty(globalThis, 'performance', {
        value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    },
  },
  'performance',
)!;
ObjectDefineProperty(globalThis, 'tlsAvailable', {
  get() {
    return isTlsAvailable();
  },
  set(value: unknown) {
    ObjectDefineProperty(globalThis, 'tlsAvailable', {
      value,
      writable: true,
      enumerable: false,
      configurable: true,
    });
  },
  enumerable: false,
  configurable: true,
});
ObjectDefineProperty(globalThis, 'performance', {
  ...performanceGlobalDescriptor,
  enumerable: true,
  configurable: true,
});
const cryptoGlobalDescriptor = ObjectGetOwnPropertyDescriptor(
  {
    get crypto() {
      if (this !== globalThis && this !== undefined) throw new TypeError('Illegal invocation');
      return crypto;
    },
  },
  'crypto',
)!;
ObjectDefineProperty(globalThis, 'crypto', {
  ...cryptoGlobalDescriptor,
  enumerable: true,
  configurable: true,
});
ObjectDefineProperty(globalThis, Symbol.for('fino.internal.FileReaderSync'), {
  value: FileReaderSync,
  writable: false,
  enumerable: false,
  configurable: false,
});
ObjectDefineProperty(globalThis, 'self', {
  value: globalThis,
  writable: true,
  configurable: true,
});
ObjectDefineProperty(globalThis, 'navigator', {
  value: { userAgent: 'Fino/0.1' },
  writable: true,
  configurable: true,
});
defineGlobal('reportError', function reportError(err: unknown) {
  runtimeGlobalThis.console?.error('Unhandled error:', err);
});

function formatCallSite(callSite: StackFrame): string {
  let source = callSite.getFileName?.() ?? callSite.getScriptNameOrSourceURL?.() ?? null;
  let line = callSite.getLineNumber?.() ?? null;
  let column = callSite.getColumnNumber?.() ?? null;
  if (typeof source === 'string' && typeof line === 'number' && typeof column === 'number') {
    const mapped = lookupOriginalPosition(source, line, column);
    if (mapped !== null) {
      source = mapped.source;
      line = mapped.line;
      column = mapped.column;
    }
  }
  const functionName = callSite.getFunctionName?.() ?? callSite.getMethodName?.() ?? null;
  const location = source && line && column ? `${source}:${line}:${column}` : '<anonymous>';
  return functionName ? `    at ${functionName} (${location})` : `    at ${location}`;
}

runtimeError.prepareStackTrace = function prepareStackTrace(
  err: Error,
  callSites: StackFrame[],
): string {
  const header = `${err.name}: ${err.message}`;
  if (!Array.isArray(callSites) || callSites.length === 0) return header;
  return header + '\n' + callSites.map(formatCallSite).join('\n');
};

/**
 * Queue incoming control frames of `kind` until `attach(onFrame)` installs the
 * real handler, then replay buffered frames in arrival order via a microtask
 * and switch to direct dispatch.
 *
 * @internal
 */
export function bufferControlFrames(port: RealmPort, kind: EnvelopeKindValue): ControlFrameQueue {
  const queued: Array<{ envelope: Envelope; value: unknown }> = [];
  let handler: ((envelope: Envelope, value: unknown) => void) | null = null;
  addControlHandler(port, (envelope, value) => {
    if (envelope.kind !== kind) return false;
    if (handler === null) {
      queued.push({ envelope, value });
    } else {
      handler(envelope, value);
    }
    return true;
  });
  return {
    get attached(): boolean {
      return handler !== null;
    },
    attach(onFrame) {
      handler = onFrame;
      if (queued.length === 0) return;
      const pending = queued.splice(0);
      Promise.resolve().then(() => {
        for (const frame of pending) onFrame(frame.envelope, frame.value);
      });
    },
  };
}

/**
 * Registers a step/onDone callback pair with the Rust host loop.
 *
 * The host loop calls the registered step function once per iteration until it
 * reports that the realm is finished, then calls `onDone` (e.g. to surface
 * errors or clean up). Each step drains already-ready reactor completions
 * without blocking, flushes inter-realm message ports, and drains the microtask
 * queue.
 *
 * The step returns a **progress count**, which is the contract the reactor
 * scheduler runs on:
 *
 * - `-1` — the realm is finished and the host loop should stop.
 * - `0` — the realm is alive but had nothing to do this turn. Every source that
 *   can enqueue new microtasks is counted below, and a microtask checkpoint
 *   drains the queue to completion, so a zero-progress turn means the realm is
 *   genuinely quiescent and the reactor can park it until a readiness
 *   completion signals it again.
 * - `> 0` — the realm did work and should be stepped again.
 *
 * `isDone` reports whether the caller's own work is complete. By default the
 * loop still waits for live handles (pending timers, sockets, watchers, and
 * Atomics waiters). `finishWhenDone` may declare that the completed operation
 * owns the whole container, allowing isolate disposal to release ambient
 * handles instead of letting them retain a one-shot execution indefinitely.
 *
 * ```ts no_run
 * import { driveLoop } from 'internal:bootstrap';
 *
 * let complete = false;
 * Promise.resolve().then(() => { complete = true; });
 * driveLoop(
 *   () => complete,
 *   () => {
 *     // loop finished
 *   },
 * );
 * ```
 *
 * @internal
 */
export function driveLoop(
  isDone: () => boolean,
  onDone: () => void,
  finishWhenDone: () => boolean = () => false,
): void {
  const processScheduled = usesProcessReadiness();
  let emptyTicks = 0;
  const tracing = env['FINO_TRACE_READINESS'] === '1';
  let lastDiagnostic = '';
  function report(done: boolean): void {
    if (!tracing) return;
    const state = JSON.stringify({ entry: getEntryPath(), done, handles: _activeHandleCounts() });
    if (state === lastDiagnostic) return;
    lastDiagnostic = state;
    recordRealmState('loop', state);
  }
  function step(): number {
    const initiallyDone = isDone();
    report(initiallyDone);
    if (initiallyDone && (finishWhenDone() || !alive())) return -1;
    // A reactor-scheduled realm never blocks here: its readiness completions
    // are delivered by the main thread, which owns the only backend.
    const count = tick(processScheduled || emptyTicks < 3 ? 0 : 25);
    const delivered = _flushPorts();
    drainMicrotasks();
    let advanced = 0;
    if (count + delivered === 0) {
      advanced = _advanceVirtualTime();
      if (advanced > 0) drainMicrotasks();
    }
    if (count === 0) emptyTicks++;
    else emptyTicks = 0;
    // Re-check completion before reporting quiescence. `isDone` is not a pure
    // predicate — a realm's implementation starts its asynchronous shutdown the
    // first time it observes that the entry finished — and the drain above can
    // run that shutdown to completion. Without this second check a realm could
    // finish during a turn that dispatched no events and be parked forever,
    // because nothing would ever step it again to notice.
    let done = isDone();
    if (!done && count + delivered + advanced === 0) {
      // This completion check can start asynchronous shutdown after the
      // checkpoint above. Drain that cleanup and observe its result before
      // reporting quiescence: the host cannot count microtasks alone as
      // progress, and a finished Realm has no future I/O to wake it again.
      drainMicrotasks();
      done = isDone();
    }
    report(done);
    if (done && (finishWhenDone() || !alive())) return -1;
    return count + delivered + advanced + (hasPendingTurnWork() ? 1 : 0);
  }
  runLoop(step, onDone);
}

// ---------------------------------------------------------------------------
// Child & REPL Realm handoff
// ---------------------------------------------------------------------------
const _childEntry = getEntryPath() as string | undefined;
const _runtimeBootstrapData = (() => {
  const raw = (getRealmBootstrapData as () => string | undefined)();
  if (raw === undefined) return undefined;
  try {
    return JSONParse(raw) as RuntimeBootstrapData;
  } catch {
    return undefined;
  }
})();

// A realm reached over a wake pipe (every reactor-pooled and process realm)
// talks to its parent through a realm port. A root realm has none.
const _threadWakeReadFd = getWakeReadFd() as number;
const _childPort: RealmPort | undefined =
  _threadWakeReadFd >= 0 ? createParentPort(_threadWakeReadFd) : undefined;
if (_childPort !== undefined) {
  attachParentRpcPort(_childPort);
}
// Expose a restricted public facade as `realmPort` on globalThis so entry
// modules can exchange application messages without accessing or intercepting
// the underlying runtime control channel.
(globalThis as Record<string, unknown>).realmPort =
  _childPort !== undefined ? createPublicPortFacade(_childPort) : undefined;

function reportConsoleError(message: string, err: unknown): void {
  runtimeGlobalThis.console?.error(message, err);
}

if (_childEntry) {
  startChildRealm({
    entry: _childEntry,
    port: _childPort,
    bootstrapData: _runtimeBootstrapData,
    driveLoop,
    bufferControlFrames,
    // Keep the dynamic `import()` inside `internal:bootstrap` so the Rust
    // loader identifies this module as the referrer for creator-authority checks.
    importEntry: (specifier) => import(specifier),
    reportConsoleError,
  });
}

if ((getReplMode as () => boolean)()) {
  startReplRealm({
    port: _childPort,
    driveLoop,
    bufferControlFrames,
    // Keep the dynamic `import('internal:repl-handler')` inside
    // `internal:bootstrap` so the Rust loader clears `bootstrapping`.
    importReplHandler: () => import('internal:repl-handler'),
    reportConsoleError,
  });
}
