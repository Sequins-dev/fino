/**
 * internal:bootstrap/child — child Realm entry execution, call-mode dispatch,
 * watch-mode reloading, and shutdown/coverage teardown.
 *
 * Invoked by `internal:bootstrap` when `getEntryPath()` reports an entry
 * module. Dynamic entry imports are delegated through the caller-provided
 * `importEntry` callback so V8 observes `internal:bootstrap` as the referrer
 * and preserves the loader's creator-authority check.
 *
 * @internal
 */
import { JSONParse } from 'internal:primordials';
import { EnvelopeKind, type Envelope, type EnvelopeKindValue } from 'internal:realm/envelope';
import { postControl, type RealmPort } from 'internal:realm/transport-port';
import { runtimeTracingTopic } from 'internal:diagnostics';
import * as realmBridge from 'internal:realm-bridge';
import {
  getLoadedFsPaths,
  getWatchMode,
  isTerminated,
  requestReload,
  setEntryError,
} from 'internal:realm-bridge';
import { runShutdownHooks } from 'internal:shutdown';
import { finishRealmCoverage, startRealmCoverage } from 'internal:coverage';
import { env } from '../../process.ts';

type CoverageRealmContext = Parameters<typeof startRealmCoverage>[0];

/** Runtime bootstrap metadata delivered out-of-band by the Realm host. @internal */
export interface RuntimeBootstrapData {
  cliOtel?: {
    endpoint?: string;
    script?: string;
    debug?: boolean;
  };
  sandbox?: unknown;
  coverage?: CoverageRealmContext;
  deterministic?: import('../runtime/deterministic-effects.ts').DeterministicEffectsConfig;
}

/** Deferred queue for control frames that arrive before an async handler is installed. @internal */
export interface ControlFrameQueue {
  readonly attached: boolean;
  attach(onFrame: (envelope: Envelope, value: unknown) => void): void;
}

/** Dependencies passed from `internal:bootstrap` to start a child entry Realm. @internal */
export interface ChildBootstrapOptions {
  entry: string;
  port: RealmPort | undefined;
  bootstrapData: RuntimeBootstrapData | undefined;
  driveLoop(isDone: () => boolean, onDone: () => void, finishWhenDone?: () => boolean): void;
  bufferControlFrames(port: RealmPort, kind: EnvelopeKindValue): ControlFrameQueue;
  importEntry(specifier: string): Promise<{ default?: unknown }>;
  reportConsoleError(message: string, err: unknown): void;
}

/**
 * Bootstrap a child Realm that executes an entry module, optional call-mode
 * handler, optional watch-mode reloader, and shutdown/coverage teardown.
 *
 * @internal
 */
export function startChildRealm(options: ChildBootstrapOptions): void {
  const { entry, port, bootstrapData, driveLoop, bufferControlFrames, importEntry } = options;
  startRealmCoverage(bootstrapData?.coverage);
  let childDone = false;
  let entryFailed = false;
  // Set when the parent sends EnvelopeKind.Terminate via the port. Used in
  // watch mode (where childDone is not checked) so terminate() unblocks
  // isDone() the same way requestReload() does.
  let externalTerminate = false;
  let callQueue: ControlFrameQueue | undefined;
  if (port !== undefined) {
    port.start();
    port._addControlHandler((envelope) => {
      if (envelope.kind !== EnvelopeKind.Terminate) return false;
      childDone = true;
      externalTerminate = true;
      return true;
    });
    callQueue = bufferControlFrames(port, EnvelopeKind.Call);
  }

  // CLI OTel providers are context-scoped, so the spawner cannot install them
  // across the realm boundary - the child must wrap its own entry import.
  // Runtime bootstrap metadata carries the endpoint without using user data.
  async function loadChildEntry(): Promise<{ default?: unknown }> {
    const sandboxPolicy = bootstrapData?.sandbox;
    let cliOtel = bootstrapData?.cliOtel;
    const deterministic = bootstrapData?.deterministic;
    if (deterministic !== undefined) {
      const { installDeterministicEffects } =
        await import('internal:runtime/deterministic-effects');
      installDeterministicEffects(deterministic);
    }
    if (sandboxPolicy !== undefined) {
      const { installSandboxRealmPolicy } = await import('internal:security/sandbox/realm');
      installSandboxRealmPolicy(
        sandboxPolicy as import('../security/sandbox/plan.ts').SandboxPolicy,
      );
    }
    const getRealmData = (realmBridge as { getRealmData?: () => string | undefined }).getRealmData;
    const raw = getRealmData?.();
    if (sandboxPolicy === undefined && cliOtel === undefined && raw !== undefined) {
      try {
        cliOtel = (JSONParse(raw) as { cliOtel?: typeof cliOtel }).cliOtel;
      } catch {}
    }
    if (cliOtel && typeof cliOtel.endpoint === 'string' && cliOtel.endpoint) {
      const { createCliOtelRuntime } = await import('internal:opentelemetry/bootstrap');
      const { runWithTracerProvider, runWithLoggerProvider, runWithMeterProvider } =
        await import('fino:opentelemetry');
      const debug =
        cliOtel.debug === true ||
        (typeof env.FINO_OTEL_DEBUG === 'string' && env.FINO_OTEL_DEBUG.trim() === '1');
      const rt = await createCliOtelRuntime(cliOtel.endpoint, cliOtel.script ?? entry, debug);
      return runWithTracerProvider(rt.tracerProvider, () =>
        runWithLoggerProvider(rt.loggerProvider, () =>
          runWithMeterProvider(rt.meterProvider, () => importEntry(entry)),
        ),
      );
    }
    return importEntry(entry);
  }

  loadChildEntry().then(
    function onChildEntryDone(mod: { default?: unknown }) {
      // A default-exported Task (branded via Symbol.for('fino.task')) exposes
      // its worker dispatcher as the Realm.call() target.
      let entryCallable: ((...args: unknown[]) => unknown) | undefined;
      if (typeof mod.default === 'function') {
        entryCallable = mod.default as (...args: unknown[]) => unknown;
      } else if (
        mod.default !== null &&
        typeof mod.default === 'object' &&
        (mod.default as Record<PropertyKey, unknown>)[Symbol.for('fino.task')] === true
      ) {
        entryCallable = (
          mod.default as {
            worker(): (...args: unknown[]) => unknown;
          }
        ).worker();
      }
      if (port !== undefined && callQueue !== undefined && entryCallable !== undefined) {
        // Call mode: answer a Call frame by invoking the default export once and
        // replying with its result. childDone is set after the function
        // returns; do NOT set it here.
        const fn = entryCallable;
        const serveOp = runtimeTracingTopic<{ parent?: Record<string, string> }>('realm', 'serve');
        const invoke = (frame: { args?: unknown[]; trace?: Record<string, string> }): void => {
          const args = frame.args ?? [];
          const run = () => fn(...args);
          new Promise<unknown>((res) =>
            res(
              serveOp.hasSubscribers
                ? serveOp.trace(frame.trace ? { parent: frame.trace } : {}, run)
                : run(),
            ),
          ).then(
            function callOk(result: unknown) {
              postControl(port, EnvelopeKind.CallResult, 0, result);
              childDone = true;
            },
            function callErr(err: unknown) {
              postControl(port, EnvelopeKind.CallError, 0, {
                message: String(err),
                name: err instanceof Error ? err.name : undefined,
                stack: err instanceof Error ? err.stack : undefined,
              });
              childDone = true;
            },
          );
        };
        callQueue.attach((_envelope, value) => {
          invoke((value ?? {}) as { args?: unknown[]; trace?: Record<string, string> });
        });
      } else {
        // Normal completion: entry module's top-level code (and any TLA) finished.
        // If an entry module wants to stay alive for multi-event messaging, it
        // must use a top-level `await` that doesn't resolve until done.
        childDone = true;
      }
    },
    function onChildEntryError(err: unknown) {
      entryFailed = true;
      try {
        const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
        (setEntryError as (m: string) => void)(msg);
      } catch (e) {
        options.reportConsoleError('[_onChildEntryError] setEntryError threw:', e);
      }
      childDone = true;
    },
  );

  const watchMode = (getWatchMode as () => boolean)();
  let watcherRef: { close(): void } | null = null;
  let watchPollRef: ReturnType<typeof setInterval> | null = null;
  let portClosed = false;
  let shutdownStarted = false;
  let shutdownDone = false;

  function startChildShutdown(): void {
    if (shutdownStarted) return;
    shutdownStarted = true;
    void (async function finishChildRealm() {
      try {
        await runShutdownHooks();
      } catch (err) {
        if (!entryFailed) {
          try {
            const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
            (setEntryError as (m: string) => void)(msg);
          } catch {}
        }
      }
      try {
        await finishRealmCoverage(
          port === undefined
            ? undefined
            : (shard: unknown) => postControl(port, EnvelopeKind.Coverage, 0, shard),
        );
      } catch (err) {
        if (!entryFailed) {
          try {
            const msg = err instanceof Error ? (err.stack ?? err.message) : String(err);
            (setEntryError as (m: string) => void)(msg);
          } catch {}
        }
      }
      shutdownDone = true;
    })();
  }

  driveLoop(
    function childIsDone() {
      const entryDone = watchMode
        ? externalTerminate || (isTerminated() as boolean)
        : childDone || (isTerminated() as boolean);
      if (entryDone && !shutdownStarted) startChildShutdown();
      const done = entryDone && shutdownDone;
      if (done) {
        if (watchPollRef !== null) {
          clearInterval(watchPollRef);
          watchPollRef = null;
        }
        if (watcherRef !== null) {
          watcherRef.close();
          watcherRef = null;
        }
        if (!portClosed && port !== undefined) {
          portClosed = true;
          port.close();
        }
      }
      return done;
    },
    function childOnDone() {},
    // A call-mode Realm is a one-shot execution container. Once its call,
    // shutdown hooks, and coverage have completed, ambient handles cannot own
    // the container indefinitely; disposing the isolate releases them. Script
    // Realms retain ordinary event-loop liveness until explicitly terminated;
    // an explicit terminate() request ends them the same way once shutdown
    // hooks have run, even while timers or other handles are still pending.
    () => (callQueue?.attached ?? false) || externalTerminate,
  );

  // Watch mode — file-change reload loop.
  if (watchMode) {
    void (async function watchLoop() {
      const { Watcher } = (await import('fino:file/watch')) as {
        Watcher: new () => {
          watch(p: string): Promise<void>;
          close(): void;
          [Symbol.asyncIterator](): AsyncIterator<{
            path: string;
            type: string;
          }>;
        };
      };
      const watcher = new Watcher();
      const watched = new Set<string>();
      function refreshWatchPaths() {
        for (const p of (getLoadedFsPaths as () => string[])()) {
          if (!watched.has(p)) {
            watched.add(p);
            void watcher.watch(p);
          }
        }
      }
      refreshWatchPaths();
      const poll = setInterval(refreshWatchPaths, 200);
      watcherRef = watcher;
      watchPollRef = poll;
      let pending: ReturnType<typeof setTimeout> | null = null;
      for await (const ev of watcher) {
        if (!watched.has(ev.path)) continue;
        if (pending !== null) clearTimeout(pending);
        pending = setTimeout(function doReload() {
          pending = null;
          watchPollRef = null;
          clearInterval(poll);
          watcherRef = null;
          watcher.close();
          (requestReload as () => void)();
        }, 50);
      }
    })();
  }
}
