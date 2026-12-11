/**
 * internal:ffi-native — Rust-backed low-level FFI primitives.
 *
 * Exposes the native C ABI operations (`dlopen`, `ffiFunction`, `Pointer`,
 * `FfiCallback`, `FfiResource`) wrapped and re-exported by `fino:ffi`.
 *
 * @internal
 */
declare module 'internal:ffi-native' {
  import type {
    DynamicLibrary,
    FfiCallbackHandle,
    FfiOwnedPointer,
    NativePointer,
    NativeSymbolMap,
    NativeSymbolSpec,
    PointerApi,
  } from 'fino:ffi';
  export const Pointer: PointerApi;
  export const FfiResource: {
    new (
      pointer: ArrayBuffer,
      release: ArrayBuffer,
      pins?: ArrayBuffer | ArrayBufferView | readonly (ArrayBuffer | ArrayBufferView)[],
    ): FfiOwnedPointer;
  };
  export const FfiCallback: {
    new (
      spec: Pick<NativeSymbolSpec, 'parameters' | 'result'>,
      callback: (...args: any[]) => unknown,
    ): FfiCallbackHandle;
  };
  export function dlopen<TSymbols extends NativeSymbolMap = NativeSymbolMap>(
    path: string | null,
    symbols: TSymbols,
  ): DynamicLibrary<TSymbols>;
  export function ffiFunction(
    pointer: NativePointer | bigint,
    definition: NativeSymbolSpec,
  ): (...args: any[]) => any;
}

/**
 * fino:profiler — Rust-backed CPU profiler controls.
 *
 * The profiler module starts and stops V8 CPU profile capture from JS code.
 * `stopProfiling()` returns the serialized profile bytes; callers choose where
 * to store or upload them.
 */
declare module 'fino:profiler' {
  /**
   * Start collecting a named CPU profile.
   */
  export function startProfiling(name?: string): void;
  /**
   * Stop collecting a named CPU profile and return its serialized bytes.
   */
  export function stopProfiling(name?: string): Uint8Array;
}

/**
 * internal:process-profiler — process-wide Realm CPU profile coordination.
 *
 * @internal
 */
declare module 'internal:process-profiler' {
  /** Begin a process profile and register the calling Realm. */
  export function beginProcessProfiling(): void;
  /** Register the calling Realm when a process profile is active. */
  export function registerRealmProfiling(): void;
  /** Finalize the calling Realm and encode the completed process profile. */
  export function finishProcessProfiling(): Uint8Array;
}

/**
 * internal:process — Rust-backed process snapshot.
 *
 * @internal
 */
declare module 'internal:process' {
  /**
   * Operating-system identifier selected by the Rust host.
   */
  export const os: string;
  /**
   * CPU architecture identifier selected by the Rust host.
   */
  export const arch: string;
  /**
   * Runtime argv values.
   */
  export const args: string[];
  /**
   * Environment variables captured for the current process.
   */
  export const env: Record<string, string | undefined>;
  /**
   * Absolute path to the current Fino executable.
   */
  export const execPath: string;
  /**
   * Fino runtime version embedded at build time.
   */
  export const version: string;
  /**
   * Watch POSIX signal `signo` process-wide. Returns the read end of a
   * non-blocking, close-on-exec pipe that receives one byte per delivery,
   * whichever thread the kernel delivered the signal to.
   */
  export function watchSignal(signo: number): number;
  /**
   * Close a watch returned by `watchSignal`. When nothing else claims the
   * signal, it gets back the disposition it had before Fino first claimed it.
   */
  export function unwatchSignal(fd: number): void;
  /**
   * Discard `signo`'s deliveries, instead of running its current action,
   * until a watch exists; the last watch or hold to leave restores it.
   */
  export function suppressSignal(signo: number): void;
  /**
   * Claim `signo` for a backend that receives it by other means (kqueue's
   * `EVFILT_SIGNAL`), stopping its current action. Holds are counted.
   */
  export function holdSignal(signo: number): void;
  /**
   * Drop one `holdSignal` claim. When nothing else claims the signal, it
   * gets back the disposition it had before Fino first claimed it.
   */
  export function releaseSignal(signo: number): void;
}

/**
 * internal:async-context — Rust-backed async context hooks.
 *
 * @internal
 */
declare module 'internal:async-context' {
  /**
   * Drain V8 microtasks synchronously.
   */
  export function drainMicrotasks(): void;
  /**
   * Return true when V8 has pending tasks.
   */
  export function hasPendingV8Tasks(): boolean;
  /**
   * Drive the runtime loop until the callback reports completion.
   */
  export function runLoop(step: () => boolean, onDone: () => void): void;
  /**
   * Schedule a synchronous callback on the runtime loop.
   */
  export function scheduleSync(fn: () => void): void;
  /**
   * Run `fn` with an empty JS stack, off any shared reactor thread, and settle
   * the returned Promise with its outcome. The Realm runs nothing else until
   * `fn` returns. Use `offload()` from `internal:runtime/loop`, which keeps
   * the Realm alive while calls are queued.
   */
  export function offload<T>(fn: () => T): Promise<T>;
  /**
   * Read the current continuation-preserved embedder data value.
   */
  export function getCPED(): unknown;
  /**
   * Set the current continuation-preserved embedder data value.
   */
  export function setCPED(value: unknown): void;
}

/**
 * internal:loader-hooks — Rust-backed module loader callbacks.
 *
 * @internal
 */
declare module 'internal:loader-hooks' {
  /**
   * Original source-map position.
   */
  export interface OriginalPosition {
    source: string;
    line: number;
    column: number;
  }
  /**
   * Look up an original source position for generated code.
   */
  export function lookupOriginalPosition(
    source: string,
    line: number,
    column: number,
  ): OriginalPosition | null;
  /**
   * Return the cached source map JSON string for a compiled resource, or `null`.
   */
  export function getSourceMap(resource: string): string | null;
  /**
   * Register the JavaScript resolver used by the Rust loader.
   */
  export function registerResolve(
    fn: (
      specifier: string,
      referrerDir: string | null,
      root: string,
      from: string | null,
    ) => string,
  ): void;
  /**
   * The kind of the effective import rule matching `target` when imported from
   * `from` (`'block'`, `'inherit'`, `'remap'`, `'source'`, `'facade'`, or
   * `'installed'`), or `null` when none matches. File URLs and paths are one
   * target. `ignoreCase` matches names on a case-insensitive volume. Every
   * ancestor Realm's inherited rule layer must also allow.
   *
   * With `subtree`, `target` is a directory spelled with a trailing `/`,
   * and the result is `'block'` when every path beneath it is blocked, else
   * `'open'`.
   */
  export function importDirective(
    from: string | null,
    target: string,
    ignoreCase: boolean,
    subtree: boolean,
  ): 'block' | 'open' | 'inherit' | 'remap' | 'source' | 'facade' | 'installed' | null;
  /**
   * Register the import.meta initializer used by the Rust loader.
   */
  export function registerInitMeta(
    fn: (
      meta: ImportMeta & { resolve?: (specifier: string) => string },
      filename: string,
      root: string,
    ) => void,
  ): void;
  /**
   * Register the TypeScript transpiler used for local source modules.
   */
  export function registerTranspile(
    fn: (path: string, source: string) => { code: string; map?: string },
  ): void;
  /**
   * Return the current package-map JSON, if one was supplied by the host.
   */
  export function getPackageMap(): string | null;
  /**
   * Allow internal module imports for test execution.
   */
  export function allowInternalForTests(): void;
  /**
   * List the source builtins compiled into this binary as `[specifier, path]`
   * pairs, where `path` is the virtual source path without an extension.
   */
  export function builtinSources(): Array<[specifier: string, path: string]>;
  /**
   * Return the embedded source map JSON of a source builtin, whose
   * `sourcesContent` holds the original TypeScript, or `null` for an unknown
   * or synthetic specifier.
   */
  export function builtinSourceMap(specifier: string): string | null;
  /**
   * List the non-module files embedded for documentation — the Markdown guides
   * under `js/` and `runtime-builtins.d.ts` — as `[path, text]` pairs relative
   * to the repository root.
   */
  export function builtinAssets(): Array<[path: string, text: string]>;
  /**
   * Return a digest of every embedded builtin source and asset, which changes
   * whenever any of them does.
   */
  export function builtinDigest(): string;
  /**
   * Synchronously load and evaluate a synchronous builtin module on behalf of
   * `internal:loader`, returning its namespace object.
   */
  export function loadBuiltinSync(specifier: string): Record<string, unknown>;
}

/**
 * internal:docgen — Rust-backed documentation parser bridge.
 *
 * @internal
 */
declare module 'internal:docgen' {
  /**
   * Extract documentation JSON for a source module.
   */
  export function extractModule(path: string): string;
}

/**
 * internal:runtime/loop-backend — platform event-loop backend factory.
 *
 * @internal
 */
declare module 'internal:runtime/loop-backend' {
  import type { LoopBackend } from 'internal:runtime/loop-contract';
  /** Read readiness filter constant. */
  export const EVFILT_READ: number;
  /** Write readiness filter constant. */
  export const EVFILT_WRITE: number;
  /** Timer readiness filter constant. */
  export const EVFILT_TIMER: number;
  /** Process readiness filter constant, or `undefined` when unsupported. */
  export const EVFILT_PROC: number | undefined;
  /** Completion readiness filter constant, or `undefined` when unsupported. */
  export const EVFILT_COMPLETION: number | undefined;
  /** Vnode readiness filter constant, or `undefined` when unsupported. */
  export const EVFILT_VNODE: number | undefined;
  /** Signal readiness filter constant, or `undefined` when unsupported. */
  export const EVFILT_SIGNAL: number | undefined;
  /** Create a platform `LoopBackend` instance. */
  export function create(): LoopBackend;
  /** Suppress a signal's default disposition process-wide before arming a watch. */
  export const suppressSignalDefault: ((signo: number) => void) | undefined;
}

/**
 * internal:format/typescript — Rust-backed OXC parser bridge.
 *
 * @internal
 */
declare module 'internal:format/typescript' {
  /**
   * Parse JavaScript or TypeScript source with OXC.
   */
  export function parse(source: string, options?: Record<string, unknown>): unknown;
  /**
   * Transpile JavaScript or TypeScript source with OXC.
   */
  export function transpile(source: string, options?: Record<string, unknown>): unknown;
  /**
   * Format JavaScript or TypeScript source with OXC.
   */
  export function format(source: string, options?: Record<string, unknown>): unknown;
  /**
   * Lint JavaScript or TypeScript source with OXC.
   */
  export function lint(source: string, options?: Record<string, unknown>): unknown;
}

/**
 * internal:async-runtime — Rust-backed wake fd helpers.
 *
 * @internal
 */
declare module 'internal:async-runtime' {
  /**
   * File descriptor used to wake the runtime loop.
   */
  export const wakeFd: number;
  /**
   * Drain pending wake notifications.
   */
  export function drainWakes(): number;
}

/**
 * internal:inspector — Rust-backed V8 inspector bridge.
 *
 * @internal
 */
declare module 'internal:inspector' {
  /**
   * Dispatch a Chrome DevTools Protocol message to V8.
   */
  export function dispatch(message: string): void;
  /**
   * Register the inspector outbound message callback.
   */
  export function onMessage(callback: (message: string) => void): void;
  /**
   * Allocate the next inspector request id.
   */
  export function nextId(): number;
  /**
   * Evaluate JavaScript through the inspector session.
   */
  export function evaluate(expression: string): unknown;
}

/**
 * internal:encoding-native — Rust-backed V8 SIMD UTF-8 primitives.
 *
 * @internal
 */
declare module 'internal:encoding-native' {
  /**
   * Encode a JS string to UTF-8 bytes in one allocation using V8's `write_utf8_v2`.
   * When `nullTerminate` is true, appends a trailing `0x00` byte.
   */
  export function encodeUtf8(str: string, nullTerminate?: boolean): Uint8Array;
  /**
   * Decode UTF-8 bytes to a JS string using V8's SIMD `new_from_utf8`.
   */
  export function decodeUtf8(
    bytes: ArrayBuffer | SharedArrayBuffer | ArrayBufferView,
    fatal?: boolean,
    skipBom?: boolean,
  ): string;
  /**
   * Encode as many complete UTF-8 sequences from `str` into `dest` as fit,
   * writing `[read, written]` into `out`.
   */
  export function encodeUtf8Into(str: string, dest: Uint8Array, out: Uint32Array): void;
}

/**
 * internal:serializer — Rust-backed V8 value serialization.
 *
 * @internal
 */
declare module 'internal:serializer' {
  /**
   * Serialize a value and optional transferred `ArrayBuffer`s.
   */
  export function serialize(
    value: unknown,
    transferList?: ArrayBuffer[],
    sabOut?: SharedArrayBuffer[],
  ): Uint8Array[];
  /**
   * Deserialize bytes produced by `serialize`.
   */
  export function deserialize(
    data: Uint8Array,
    transferStore?: Uint8Array[],
    sabStores?: SharedArrayBuffer[],
  ): unknown;
  /**
   * Clone a value (with optional transferred `ArrayBuffer`s) in a single
   * native call without allocating intermediate `Uint8Array`s.
   */
  export function clone(value: unknown, transferList?: ArrayBuffer[]): unknown;
  /**
   * Detach an `ArrayBuffer`.
   */
  export function detachArrayBuffer(buffer: ArrayBuffer): void;
}

/**
 * internal:broadcast — Rust-backed cross-realm byte broadcast.
 *
 * @internal
 */
declare module 'internal:broadcast' {
  /**
   * Subscribe to a named broadcast channel.
   */
  export function subscribe(name: string): number;
  /**
   * Publish bytes to a named broadcast channel.
   */
  export function publish(name: string, data: Uint8Array): void;
  /**
   * Receive the next queued broadcast payload for a subscriber.
   */
  export function receive(subscriber: number): Uint8Array | null;
  /**
   * Remove a broadcast subscriber.
   */
  export function unsubscribe(subscriber: number): void;
  /**
   * Wake a broadcast subscriber.
   */
  export function wakeSubscriber(subscriber: number): void;
}

/**
 * internal:thread-port — Rust-backed parent/child thread port.
 *
 * @internal
 */
declare module 'internal:thread-port' {
  /**
   * Send bytes to the paired thread port.
   */
  export function nativeSend(data: Uint8Array): void;
  /**
   * Serialize and send a value directly to the paired thread port.
   */
  export function nativeSendDirect(
    header: Uint8Array,
    value: unknown,
    transferABs?: ArrayBuffer[],
    ports?: [number, number][],
  ): void;
  /**
   * Receive bytes from the paired thread port.
   */
  export function nativeRecv(): Uint8Array | null;
  /**
   * Receive and deserialize queued messages directly from the paired thread port.
   */
  export function nativeRecvDecoded(): Array<[boolean, unknown, [number, number][], Uint8Array?]>;
  /**
   * Return the wake fd for the paired thread port.
   */
  export function getWakeReadFd(): number;
}

/**
 * internal:transit-port — Rust-backed transferable port channel.
 *
 * @internal
 */
declare module 'internal:transit-port' {
  /**
   * Create a paired transit channel.
   */
  export function createTransitChannel(): unknown;
  /**
   * Send bytes through a transit port.
   */
  export function transitSend(port: unknown, data: Uint8Array): void;
  /**
   * Receive bytes from a transit port.
   */
  export function transitRecv(port: unknown): Uint8Array | null;
}

/**
 * internal:realm-bridge — Rust-backed current realm state.
 *
 * @internal
 */
declare module 'internal:realm-bridge' {
  /**
   * Return the entry path for the current realm.
   */
  export function getEntryPath(): string | null;
  /**
   * Return true when the current realm is terminating.
   */
  export function isTerminated(): boolean;
  /**
   * Return the current realm port object.
   */
  export function getPort(): unknown;
  /**
   * Record an entrypoint failure for the host.
   */
  export function setEntryError(error: unknown): void;
  /**
   * Return filesystem paths loaded by the current realm.
   */
  export function getLoadedFsPaths(): string[];
  /**
   * Request a watch-mode reload.
   */
  export function requestReload(): void;
  /**
   * Return true when the current realm is running in watch mode.
   */
  export function getWatchMode(): boolean;
  /**
   * Return true when the current realm is running the REPL.
   */
  export function getReplMode(): boolean;
}

/**
 * internal:realm-native — Rust-backed realm lifecycle operations.
 *
 * @internal
 */
declare module 'internal:realm-native' {
  /**
   * Create an embedded child realm context.
   */
  export function createContext(config: unknown): unknown;
  /**
   * Step an embedded child realm context.
   */
  export function stepContext(context: unknown): unknown;
  /**
   * Terminate a child realm.
   */
  export function terminateChild(context: unknown): void;
  /**
   * Create a thread child realm context.
   */
  export function createThreadContext(config: unknown): unknown;
  /**
   * Step a thread child realm context.
   */
  export function stepThreadContext(context: unknown): unknown;
  /**
   * Send bytes to a thread child port.
   */
  export function threadPortSend(context: unknown, data: Uint8Array): void;
  /**
   * Receive bytes from a thread child port.
   */
  export function threadPortRecv(context: unknown): Uint8Array | null;
  /**
   * Return a thread child wake fd.
   */
  export function getThreadPortWakeReadFd(context: unknown): number;
  /**
   * Create a process child realm context.
   */
  export function createProcessContext(...args: unknown[]): unknown;
  /**
   * Step a process child realm context.
   */
  export function stepProcessContext(context: unknown): unknown;
  /**
   * Return the completion pipe fd for a process child realm.
   */
  export function getProcessCompletionFd(context: unknown): number;
  /**
   * Force-kill a process child realm with `SIGKILL`.
   */
  export function killProcessContext(context: unknown): void;
  /**
   * Create a dedicated-thread Linux sandbox child realm context.
   */
  export function createSandboxContext(...args: unknown[]): unknown;
  /**
   * Step a sandbox child realm context.
   */
  export function stepSandboxContext(context: unknown): unknown;
  /**
   * Force-terminate V8 execution on a sandbox child realm.
   */
  export function forceSandboxContext(context: unknown): void;
  /**
   * Send bytes to a sandbox child port.
   */
  export function sandboxPortSend(
    handle: number,
    header: Uint8Array,
    data: Uint8Array,
    stores?: Uint8Array[],
    ports?: [number, number][],
    sabs?: SharedArrayBuffer[],
  ): void;
  /**
   * Serialize and send a value directly to a sandbox child port.
   */
  export function sandboxPortSendDirect(
    handle: number,
    header: Uint8Array,
    value: unknown,
    transferABs?: ArrayBuffer[],
    ports?: [number, number][],
  ): void;
  /**
   * Receive bytes from a sandbox child port.
   */
  export function sandboxPortRecv(
    handle: number,
  ): Array<[Uint8Array[], [number, number][], Uint8Array?, SharedArrayBuffer[]?]>;
  /**
   * Receive and deserialize queued messages directly from a sandbox child port.
   */
  export function sandboxPortRecvDecoded(
    handle: number,
  ): Array<[boolean, unknown, [number, number][], Uint8Array?]>;
  /**
   * Return the port wake fd for a sandbox child realm.
   */
  export function getSandboxPortWakeReadFd(context: unknown): number;
  /**
   * Return the completion pipe fd for a sandbox child realm.
   */
  export function getSandboxCompletionFd(context: unknown): number;
  /**
   * Send bytes to a process child port.
   */
  export function processPortSend(context: unknown, data: Uint8Array): void;
  /**
   * Receive bytes from a process child port.
   */
  export function processPortRecv(context: unknown): Uint8Array | null;
  /**
   * Return the process child socket fd.
   */
  export function getProcessSocketFd(context: unknown): number;
  /**
   * Select a runtime recipe for one child Realm creation and return its
   * single-use token. Rust builds the recipe's entry and leading rules:
   * `'test-worker'` starts `internal:test-worker` with virtual standard
   * output; `'wasm-pool-worker'` starts `internal:wasm/pool-worker` under the
   * creator's rules; `'sim-guest'` starts
   * `internal:sim/guest` for the simulation `entry` behind the fail-closed
   * I/O remaps; `'denied-host'` starts the caller-authorized `entry` behind
   * fail-closed host I/O, broadcast, process/sandbox Realm, and untrusted-libc
   * remaps; `'test-rules'` (test runner only) authorizes `rules` as a
   * leading rule prefix for `entry`.
   */
  export function mintEntryToken(
    kind: 'test-worker' | 'wasm-pool-worker' | 'sim-guest' | 'denied-host' | 'test-rules',
    entry?: string,
    rules?: readonly object[],
  ): string;
  /** Discard an unspent entry token. */
  export function releaseEntryToken(token: string): void;
  /**
   * Validate a child Realm's entry and import rules for the calling module
   * and return an opaque grant for the Realm creation natives. Rules are read
   * by own data properties only. A reusable grant recreates the Realm on
   * watch reloads.
   */
  export function authorizeRealm(
    entry: string | undefined,
    rules: readonly object[],
    entryToken?: string,
    reusable?: boolean,
  ): string;
  /** Discard a grant that will not be used again. */
  /**
   * Return the stdio forwarding policy for an unspent grant: 0 (ignore),
   * 1 (forward verbatim), or 2 (sanitize control sequences before forwarding).
   */
  export function getGrantStdioPolicy(grant: string): 0 | 1 | 2;
  export function releaseRealmGrant(grant: string): void;
  /**
   * Dynamically import `specifier` with user authority and no referrer.
   */
  export function importAsUser(specifier: string): Promise<Record<string, unknown>>;
}

/**
 * internal:realm-authority — Rust-backed child Realm authorization without
 * process or sandbox Realm creation bindings.
 *
 * @internal
 */
declare module 'internal:realm-authority' {
  export function mintEntryToken(
    kind: 'test-worker' | 'wasm-pool-worker' | 'sim-guest' | 'denied-host' | 'test-rules',
    entry?: string,
    rules?: readonly object[],
  ): string;
  export function releaseEntryToken(token: string): void;
  export function authorizeRealm(
    entry: string | undefined,
    rules: readonly object[],
    entryToken?: string,
    reusable?: boolean,
  ): string;
  export function getGrantStdioPolicy(grant: string): 0 | 1 | 2;
  export function releaseRealmGrant(grant: string): void;
  export function importAsUser(specifier: string): Promise<Record<string, unknown>>;
}

/**
 * internal:synthetic-install — Rust-backed synthetic module installer.
 *
 * @internal
 */
declare module 'internal:synthetic-install' {
  /**
   * Install a synthetic module into the current realm.
   */
  export function _installSyntheticModule(spec: unknown): void;
  /**
   * Uninstall a synthetic module from the current realm.
   */
  export function _uninstallSyntheticModule(specifier: string): void;
}

declare global {
  interface ImportMeta {
    filename?: string;
    dirname?: string;
  }

  interface ErrorConstructor {
    prepareStackTrace?: (err: Error, callSites: unknown[]) => string;
  }

  var cryptoAvailable: boolean | undefined;
  var tlsAvailable: boolean | undefined;

  // Atomics.waitAsync — not yet in TypeScript's lib.esnext.atomics but supported in V8.
  interface Atomics {
    waitAsync(
      typedArray: Int32Array | BigInt64Array,
      index: number,
      value: number | bigint,
      timeout?: number,
    ):
      | { async: false; value: 'ok' | 'not-equal' | 'timed-out' }
      | { async: true; value: Promise<'ok' | 'timed-out'> };
  }
}

/**
 * internal:scheduler-native — irreducible V8/thread/mailbox primitives.
 *
 * TypeScript owns all scheduling and readiness policy. These functions only
 * create and transfer isolates, command worker threads, and carry scalar
 * readiness metadata between realms.
 *
 * @internal
 */
declare module 'internal:scheduler-native' {
  export function currentWorkloadOwner(): number;
  export function usesProcessReadiness(): boolean;
  export function setSchedulerPollingRequired(callback: () => boolean): void;
  export function createWorkload(entryPath: string): {
    owner: number;
    wakeFd: number;
  };
  export function createScheduledRealm(
    root: string,
    entryPath: string,
    grant: string,
    watch: boolean,
    realmData: string | undefined,
    bootstrapData: unknown,
    repl: boolean,
  ): {
    handle: number;
    owner: number;
    wakeFd: number;
    portWakeFd: number;
    completionFd: number;
  };
  export function scheduledRealmSend(
    handle: number,
    header: Uint8Array,
    data: Uint8Array,
    stores?: Uint8Array[],
    ports?: [number, number][],
    sabs?: SharedArrayBuffer[],
  ): void;
  export function scheduledRealmSendDirect(
    handle: number,
    header: Uint8Array,
    value: unknown,
    transferABs?: ArrayBuffer[],
    ports?: [number, number][],
  ): void;
  export function scheduledRealmRecv(
    handle: number,
  ): Array<[Uint8Array[], [number, number][], Uint8Array?, SharedArrayBuffer[]?]>;
  export function scheduledRealmRecvDecoded(
    handle: number,
  ): Array<[boolean, unknown, [number, number][], Uint8Array?]>;
  export function takeScheduledRealmStatus(handle: number): {
    kind: 'pending' | 'done' | 'reload' | 'error';
    error?: string;
  };
  export function closeScheduledRealm(handle: number): void;
  export function forceScheduledRealm(handle: number): boolean;

  export function startReactorPool(): number;
  export function createReactorThread(): number;
  export function closeReactorThread(thread: number): void;
  /** Signal an active owner, returning false once that owner has retired. */
  export function signalReactorOwner(owner: number): boolean;
  /**
   * Read-only snapshot of the reactor pool's scheduling state, or `null` when the
   * process reactor is not running.
   *
   * `parkedWithNothingQueued` is the diagnostic that matters: those realms cannot
   * be claimed by any worker no matter how long it waits.
   */
  /** Publish the readiness controller's registration count for diagnostics. */
  export function setReadinessHeartbeat(registrations: number): void;
  export function reactorPoolStats(): {
    parked: number;
    residents: number;
    ready: number;
    /** Owners admitted ahead of `ready` because a native thread is blocked on them. */
    urgent: number;
    waitingWorkers: number;
    workers: number;
    queuedEvents: number;
    pendingSignals: number;
    parkedWithNothingQueued: number;
    controllerRegistrations: number;
    controllerRouted: number;
    signalsDropped: number;
    framesSent: number;
    framesDrained: number;
    mailboxChanges: number;
    readinessBorrowedFds: number;
    mailboxOwnersWithEvents: number;
    mailboxEvents: number;
  } | null;
  export function takeReactorEvents(): Array<{
    kind: 'activated' | 'settled' | 'error';
    worker: number;
    owner: number;
    error?: string;
  }>;
  export function stopReactorPool(): void;

  export function processReadinessControlFd(): number;
  export function registerProcessReadiness(
    ident: number,
    filter: number,
    flags: number,
    fflags: number,
    data: number,
    udata: number,
  ): number;
  export function registerReactorWake(owner: number, fd: number): void;
  export function takeSharedReadinessChanges(): Float64Array;
  /** Release a controller-owned descriptor after removing its kernel watch. */
  export function releaseSharedReadinessFd(fd: number): void;
  /** Release a batch of controller-owned descriptors in one native call. */
  export function releaseSharedReadinessFds(fds: Int32Array, count?: number): void;
  export function routeProcessReadiness(
    owner: number,
    ident: number,
    filter: number,
    flags: number,
    fflags: number,
    data: number,
    udata: number,
    installed: number,
    notifyPool?: boolean,
    traceId?: number,
  ): void;
  export function takeSharedLoopEvents(owner: number): Float64Array;

  /** Append one scalar readiness transition to the opt-in process ledger. */
  export function recordReadinessTrace(
    operation: number,
    owner: number,
    stage: string,
    ident: number,
    filter: number,
    token: number,
  ): void;
  /** Non-destructive bounded snapshot; FINO_TRACE_READINESS=1 enables collection. */
  export function readinessTraceSnapshot(owner?: number): string;

  /** Publish the current Realm loop state to the opt-in native diagnostic reader. */
  export function recordRealmState(name: string, state: string): void;
}
