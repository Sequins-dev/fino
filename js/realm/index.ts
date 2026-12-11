/**
 * fino:realm — Realm construction and management.
 *
 * A Realm is an isolated V8 Context with its own global object, module graph,
 * microtask queue, and event loop. The parent's import rule list governs every
 * module resolution in the child; the child can layer overrides on top with
 * last-match-wins semantics.
 *
 * Ordinary Realms in the current process run as movable isolates on the shared
 * reactor thread pool (`scheduled`). Linux sandbox Realms (`sandbox`) own a
 * fixed thread governed by cgroup v2 threaded controllers, Landlock, and
 * seccomp. Process Realms (`process: true`) add hard OS crash isolation over a
 * Unix socketpair. Remote Realms (`remote: true`) run on another node's reactor
 * pool over `fino:cluster` WebTransport and require an active cluster before
 * construction.
 *
 * CLI OpenTelemetry bootstrap metadata follows Realm construction separately
 * from user `data`: children inherit a `fino run --otlp-endpoint` endpoint by
 * default, `otlpEndpoint` overrides it for one subtree, and `false` disables
 * it.
 *
 * ```ts no_run
 * import { Realm, ImportMap } from 'fino:realm';
 *
 * const realm = new Realm({
 *   entry: './worker.ts',
 *   overrides: ImportMap.inherit([
 *     { pattern: 'fino:process', directive: 'block' },
 *   ]),
 * });
 * const result = await realm.call('job-1');
 * realm.terminate();
 * ```
 */
import {
  authorizeRealm,
  getGrantStdioPolicy,
  releaseEntryToken,
  releaseRealmGrant,
} from 'internal:realm-native';
import {
  ArrayIsArray,
  JSONParse,
  JSONStringify,
  ObjectCreate,
  ObjectHasOwn,
  ObjectKeys,
  StringCtor,
  clonePlainData,
  defineIndex,
} from 'internal:primordials';
import { getRealmBootstrapData } from 'internal:realm-bridge';
import { normaliseRules, type WireRule } from 'internal:realm/entry-authority';
import type { DeterministicEffectsConfig } from 'internal:runtime/deterministic-effects';
import { MessagePort } from '../globals/messaging.ts';
import type { RealmPort } from 'internal:realm/transport-port';
import type { ClusterPort } from 'fino:cluster';
import {
  runtimeEvent as otelRuntimeEvent,
  runtimeTopic,
  runtimeTracingTopic,
} from '../internal/diagnostics.ts';
import type { TraceCarriers, TracingScope } from '../context/topic.ts';
import { transpile as transpileTypeScript } from '../format/typescript.ts';
import { createChildCoverageContext } from 'internal:coverage';
import {
  ImportMap,
  snapshotImportRules,
  type ImportDirectiveSer,
  type ImportRule,
} from 'internal:realm/import-map';
import { Facade, FacadeHandle } from 'internal:realm/facade';
import {
  assertRulesWithinCeiling,
  inheritableWireRules,
  mergeEffectiveWireRules,
  type RealmBootstrapData,
  type RealmDriver,
  type RealmDriverHooks,
  type RealmKind,
} from 'internal:realm/drivers/contract';
import { ScheduledRealmDriver } from 'internal:realm/drivers/scheduled';
import {
  SandboxRealmDriver,
  validateSandboxRealmOptions,
  type RealmSandboxOptions,
} from 'internal:realm/drivers/sandbox';
import { ProcessPort, ProcessRealmDriver } from 'internal:realm/drivers/process';
import { RemoteRealmDriver } from 'internal:realm/drivers/remote';

export { ImportMap } from 'internal:realm/import-map';
export type { ImportDirectiveSer, ImportRule } from 'internal:realm/import-map';
export { Facade } from 'internal:realm/facade';
export { FacadeHandle } from 'internal:realm/rpc';
export type { RealmSandboxOptions } from 'internal:realm/drivers/sandbox';
export { ProcessPort } from 'internal:realm/drivers/process';

// ---------------------------------------------------------------------------
// Telemetry topics (zero-cost when unobserved)
// ---------------------------------------------------------------------------
const _topicRealmSpawn = runtimeTopic('realm', 'spawn', 'start');
const _topicRealmTerminate = runtimeTopic('realm', 'terminate', 'start');

interface RealmCallMessage extends TraceCarriers {
  domain: 'realm';
  operation: 'call';
  kind: string;
  durationMs?: number;
  error?: unknown;
}

interface RealmLifetimeMessage {
  kind: string;
  entry?: string;
  terminated?: boolean;
  forced?: boolean;
  error?: unknown;
}

const _realmCallOp = runtimeTracingTopic<RealmCallMessage>('realm', 'call');
const _realmLifetimeOp = runtimeTracingTopic<RealmLifetimeMessage>('realm', 'lifetime');

// ---------------------------------------------------------------------------
// Public options and function types
// ---------------------------------------------------------------------------
/** Settings for deterministic ambient effects in one Realm. */
export interface DeterministicRealmOptions {
  /** Seed for `Math.random()`, Web Crypto random bytes, and runtime entropy. */
  seed: number | string;
  /** Initial virtual Unix time in milliseconds. Defaults to `1700000000000`. */
  startTime?: number;
  /**
   * Inclusive virtual-millisecond range charged to each Facade response.
   *
   * Scalar and sink results draw once; read-stream chunks draw independently
   * and remain ordered while the terminal frame adds no extra delay.
   */
  responseLatency?: [number, number];
}

/**
 * Options for constructing and running a child realm.
 *
 * Realms normally run as movable isolates on the process-wide reactor pool.
 * `sandbox` selects a fixed Linux thread with strict OS governance,
 * `process: true` selects a separate process, and `remote: true` routes the
 * realm to another cluster node.
 *
 * ```ts no_run
 * import { Realm, type RealmOptions } from 'fino:realm';
 *
 * const options: RealmOptions = { entry: './worker.ts' };
 * const realm = new Realm(options);
 * ```
 */
export interface RealmOptions {
  /** Path or virtual specifier of the entry module to evaluate in the child realm. */
  entry: string;
  /**
   * Single-use native recipe token for runtime-authored private entrypoints.
   *
   * @internal
   */
  entryToken?: string;
  /** Filesystem root for module resolution; defaults to the parent's root. */
  root?: string;
  /** Child-specific import rules appended after the parent's rules (last-match-wins). */
  overrides?: ImportMap | ImportRule[];
  /** Make ambient time, randomness, and optional Facade response latency reproducible. */
  deterministic?: DeterministicRealmOptions;
  /** Run on a dedicated Linux thread with strict cgroup v2, Landlock, and seccomp controls. */
  sandbox?: RealmSandboxOptions;
  /** Run as a separate OS process for hard crash isolation (mutually exclusive with `remote`). */
  process?: boolean;
  /** Spawn on a remote `fino:cluster` node (requires `startCluster()` or `joinCluster()`). */
  remote?: boolean;
  /** Automatically reload the child when imported files change on disk. */
  watch?: boolean;
  /** Run in REPL mode listening for `EnvelopeKind.ReplEval` control frames. */
  repl?: boolean;
  /** JSON-serializable user configuration exposed via `internal:realm-bridge.getRealmData()`. */
  data?: unknown;
  /** OTLP/HTTP collector endpoint override, or `false` to disable CLI OTel inheritance. */
  otlpEndpoint?: string | false;
}

/**
 * Options for creating a Realm from in-memory entrypoint source via `Realm.fromSource()`.
 *
 * `watch` is intentionally unavailable because there is no entry file on disk.
 */
export interface RealmSourceOptions extends Omit<RealmOptions, 'entry' | 'watch'> {
  /** Module specifier assigned to the source entry (defaults to a unique `realm:source/...`). */
  specifier?: string;
  /** Optional source map JSON for the provided source text. */
  sourceMap?: string;
}

/**
 * Function shape default-exported by an entry module invoked through `Realm.call()`.
 */
export type RealmFn = (...args: any[]) => any;

// ---------------------------------------------------------------------------
// Option snapshotting & bootstrap helpers
// ---------------------------------------------------------------------------
let _nextSourceRealmId = 0;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && value === value && value !== Infinity && value !== -Infinity;
}

function toNullProto<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (ArrayIsArray(value)) {
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      defineIndex(out, i, ObjectHasOwn(value, i) ? toNullProto(value[i]) : undefined);
    }
    return out as unknown as T;
  }
  const out = ObjectCreate(null) as Record<string, unknown>;
  const keys = ObjectKeys(value as object);
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i]!;
    out[key] = toNullProto((value as Record<string, unknown>)[key]);
  }
  return out as T;
}

function serializeRealmData(data: unknown): string | undefined {
  if (data === undefined) return undefined;
  const json = JSONStringify(data);
  if (json === undefined) {
    throw new Error('fino:realm — data must be JSON-serializable');
  }
  return json;
}

function deterministicEffectsConfig(
  options: DeterministicRealmOptions,
): DeterministicEffectsConfig {
  const seed = ObjectHasOwn(options, 'seed') ? options.seed : undefined;
  const startTime = ObjectHasOwn(options, 'startTime') ? options.startTime : undefined;
  const responseLatency = ObjectHasOwn(options, 'responseLatency')
    ? options.responseLatency
    : undefined;
  if (!isFiniteNumber(seed) && typeof seed !== 'string') {
    throw new TypeError('fino:realm — deterministic.seed must be a finite number or string');
  }
  if (startTime !== undefined && !isFiniteNumber(startTime)) {
    throw new TypeError('fino:realm — deterministic.startTime must be a finite number');
  }
  if (
    responseLatency !== undefined &&
    (!ArrayIsArray(responseLatency) ||
      responseLatency.length !== 2 ||
      !isFiniteNumber(responseLatency[0]) ||
      !isFiniteNumber(responseLatency[1]) ||
      responseLatency[0] < 0 ||
      responseLatency[1] < responseLatency[0])
  ) {
    throw new TypeError(
      'fino:realm — deterministic.responseLatency must be a finite [minimum, maximum] range',
    );
  }
  const config = ObjectCreate(null) as DeterministicEffectsConfig;
  config.seed = seed;
  config.startTime = startTime ?? 1_700_000_000_000;
  if (responseLatency !== undefined) {
    config.responseLatency = [responseLatency[0], responseLatency[1]];
  }
  return config;
}

function currentRealmBootstrapData(): RealmBootstrapData | undefined {
  const raw = (getRealmBootstrapData as () => string | undefined)();
  if (raw === undefined) return undefined;
  try {
    const parsed = JSONParse(raw);
    return parsed && typeof parsed === 'object'
      ? (toNullProto(parsed) as RealmBootstrapData)
      : undefined;
  } catch {
    return undefined;
  }
}

function realmKind(opts: RealmOptions): RealmKind {
  if (opts.remote) return 'remote';
  if (opts.sandbox !== undefined) return 'sandbox';
  if (opts.process) return 'process';
  return 'scheduled';
}

function realmBootstrapData(
  opts: RealmOptions,
  effectiveRules?: readonly WireRule[],
): RealmBootstrapData | undefined {
  const data = ObjectCreate(null) as RealmBootstrapData;
  const kind = realmKind(opts);
  if (opts.sandbox !== undefined) data.sandbox = opts.sandbox;
  if (kind !== 'remote') {
    const coverage = createChildCoverageContext(kind, opts.entry ?? null);
    if (coverage !== undefined) data.coverage = toNullProto(coverage);
    if (effectiveRules !== undefined) {
      const inherited = inheritableWireRules(effectiveRules);
      if (inherited.length > 0) data.inheritedRules = inherited;
    }
  }
  if (opts.deterministic !== undefined) {
    data.deterministic = deterministicEffectsConfig(opts.deterministic);
  }
  const endpointOption = opts.otlpEndpoint;
  if (endpointOption === false) return ObjectKeys(data).length === 0 ? undefined : data;
  if (opts.sandbox !== undefined && endpointOption === undefined) return data;
  let endpoint = '';
  if (typeof endpointOption === 'string') {
    endpoint = endpointOption.trim();
    if (!endpoint) throw new Error('fino:realm — otlpEndpoint must be a non-empty string or false');
  }
  if (!endpoint) {
    const inherited = currentRealmBootstrapData()?.cliOtel?.endpoint;
    endpoint = typeof inherited === 'string' ? inherited.trim() : '';
  }
  if (endpoint) {
    const cliOtel = ObjectCreate(null) as { endpoint: string };
    cliOtel.endpoint = endpoint;
    data.cliOtel = cliOtel;
  }
  return ObjectKeys(data).length === 0 ? undefined : data;
}

// ---------------------------------------------------------------------------
// Realm class
// ---------------------------------------------------------------------------
/**
 * Isolated child realm with its own module graph and communication port.
 *
 * A realm runs as a movable isolate on the shared reactor pool, on a dedicated
 * Linux sandbox thread, in a separate process, or on a remote cluster node.
 * Use `run()` for entry modules with side effects and `call()` for entry
 * modules that default-export a function.
 *
 * ```ts no_run
 * import { Realm } from 'fino:realm';
 *
 * const realm = new Realm<(name: string) => string>({ entry: './worker.ts' });
 * const message = await realm.call('Ana');
 * realm.terminate();
 * ```
 */
export class Realm<F extends RealmFn = RealmFn> {
  readonly #driver: RealmDriver;
  #grant: string | null = null;
  #lifetime: TracingScope<RealmLifetimeMessage> | null = null;
  #lifetimeMessage: RealmLifetimeMessage | null = null;
  #terminateRequested = false;
  #activeCalls = 0;
  #callReturned = false;

  /**
   * Parent-side port for general communication with the child realm.
   *
   * Reactor-pooled and sandbox realms expose a `RealmPort`, process realms
   * expose a `ProcessPort`, and remote realms expose a `ClusterPort`. Start the
   * port before listening for messages.
   */
  get port(): MessagePort | RealmPort | ProcessPort | ClusterPort {
    return this.#driver.port;
  }

  /**
   * Create a Realm whose entrypoint is in-memory module source.
   *
   * The source is transpiled and installed as an import-rule-backed entry
   * module, preserving caller import rules and execution mode options. `watch`
   * is rejected because there is no entry file to monitor.
   *
   * ```ts
   * import { Realm } from 'fino:realm';
   *
   * const realm = Realm.fromSource(`
   *   await Promise.resolve();
   *   globalThis.value = 42;
   * `);
   * await realm.run();
   * ```
   */
  static fromSource<F extends RealmFn = RealmFn>(
    source: string,
    options: RealmSourceOptions = {},
  ): Realm<F> {
    const watch = ObjectHasOwn(options, 'watch')
      ? (options as RealmSourceOptions & { watch?: boolean }).watch
      : undefined;
    const requested = ObjectHasOwn(options, 'specifier') ? options.specifier : undefined;
    const sourceMap = ObjectHasOwn(options, 'sourceMap') ? options.sourceMap : undefined;
    const overrides = ObjectHasOwn(options, 'overrides') ? options.overrides : undefined;
    if (watch !== undefined) {
      throw new Error('fino:realm — watch is not supported for source entrypoints');
    }
    const specifier =
      requested === undefined ? `realm:source/${_nextSourceRealmId++}.ts` : StringCtor(requested);
    const transpiled = transpileTypeScript(source, {
      filename: specifier,
      sourceType: 'ts',
    });
    if (!transpiled.ok) {
      throw new Error(
        transpiled.errors.map((error) => error.message).join('\n') ||
          'Unable to transpile Realm source',
      );
    }
    const baseRules =
      overrides instanceof ImportMap
        ? overrides.toRules()
        : overrides === undefined
          ? []
          : ArrayIsArray(overrides)
            ? overrides
            : [...overrides];
    const rules: ImportRule[] = [];
    for (let i = 0; i < baseRules.length; i++) {
      defineIndex(rules, i, baseRules[i]!);
    }
    defineIndex(rules, rules.length, {
      pattern: specifier,
      directive: {
        type: 'source',
        code: transpiled.code,
        source_map: sourceMap ?? transpiled.map ?? '',
      },
    });
    const realmOpts = ObjectCreate(null) as RealmOptions;
    const keys = ObjectKeys(options);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      if (key === 'watch' || key === 'specifier' || key === 'sourceMap' || key === 'overrides') {
        continue;
      }
      (realmOpts as unknown as Record<string, unknown>)[key] = (
        options as unknown as Record<string, unknown>
      )[key];
    }
    realmOpts.entry = specifier;
    realmOpts.overrides = rules;
    return new Realm<F>(realmOpts);
  }

  /**
   * Create a child realm and its parent-side communication port.
   *
   * Validates mode combinations, authorizes the entry and import rules against
   * the calling module's authority, starts the selected `RealmDriver`, and
   * binds any `Facade` overrides on `this.port`.
   */
  constructor(options: RealmOptions) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('fino:realm — options must be an object');
    }
    const entryToken = ObjectHasOwn(options, 'entryToken') ? options.entryToken : undefined;
    if (entryToken !== undefined && typeof entryToken !== 'string') {
      throw new TypeError('fino:realm — entryToken must be a string');
    }
    let grant: string | undefined;
    try {
      const opts = ObjectCreate(null) as RealmOptions;
      const optionKeys = ObjectKeys(options);
      for (let i = 0; i < optionKeys.length; i++) {
        const key = optionKeys[i]!;
        if (key === 'entryToken') continue;
        (opts as unknown as Record<string, unknown>)[key] = (
          options as unknown as Record<string, unknown>
        )[key];
      }
      if (opts.entry !== undefined) opts.entry = StringCtor(opts.entry);
      if (opts.root !== undefined) opts.root = StringCtor(opts.root);
      if (opts.sandbox !== undefined) opts.sandbox = clonePlainData(opts.sandbox);
      if (opts.deterministic !== undefined) {
        opts.deterministic = clonePlainData(opts.deterministic);
      }

      const isolatedModes =
        (opts.sandbox !== undefined ? 1 : 0) + (opts.process ? 1 : 0) + (opts.remote ? 1 : 0);
      if (isolatedModes > 1) {
        throw new Error(
          'fino:realm — sandbox, process, and remote execution are mutually exclusive',
        );
      }
      validateSandboxRealmOptions(opts);
      if (opts.watch && opts.remote) {
        throw new Error('fino:realm — watch: true is not supported with remote: true');
      }
      if (opts.deterministic !== undefined && opts.remote) {
        throw new Error('fino:realm — deterministic effects are not supported with remote: true');
      }
      const watch = opts.watch ?? false;
      const repl = opts.repl ?? false;
      if (repl && opts.sandbox) {
        throw new Error('fino:realm — repl: true is not supported with sandbox');
      }
      if (repl && (opts.process || opts.remote || opts.watch)) {
        throw new Error('fino:realm — repl: true is not supported with process, remote, or watch');
      }
      if (entryToken !== undefined && (opts.watch || opts.remote)) {
        throw new Error('fino:realm — entryToken is single-use and cannot watch or run remotely');
      }

      const rules = snapshotImportRules(opts.overrides, repl);
      const wireRules = normaliseRules(rules);
      const serializedData = serializeRealmData(opts.data);
      if (opts.remote && serializedData !== undefined) {
        throw new Error('fino:realm — data is not supported with remote: true');
      }

      // Authorize synchronously here while the caller's frames are on the stack,
      // including for remote Realms so capability narrowing is enforced before
      // any remote spawn request leaves this node.
      let stdioPolicy: 0 | 1 | 2 = 0;
      grant = authorizeRealm(opts.entry, wireRules, entryToken, watch);
      const parentInherited = currentRealmBootstrapData()?.inheritedRules ?? [];
      const effectiveWireRules = mergeEffectiveWireRules(parentInherited, wireRules);
      if (opts.remote) {
        releaseRealmGrant(grant);
        grant = undefined;
        assertRulesWithinCeiling(parentInherited, opts.entry, wireRules);
      } else {
        this.#grant = grant;
        stdioPolicy = getGrantStdioPolicy(grant);
      }
      const bootstrapData = realmBootstrapData(opts, effectiveWireRules);

      const hooks: RealmDriverHooks = {
        shouldForceShutdown: (watching) =>
          !this.#terminateRequested && this.#activeCalls === 0 && (!this.#callReturned || watching),
        forceTerminate: () => this.terminate({ force: true }),
        onExit: (error?: unknown) => {
          if (error !== undefined) this.#lifetime?.fail(error);
          else this.#lifetime?.end();
        },
        onCallResult: () => {
          this.#callReturned = true;
        },
      };

      const root = opts.root ?? '';
      if (opts.remote) {
        this.#driver = new RemoteRealmDriver({
          entry: opts.entry,
          root,
          wireRules: effectiveWireRules,
          bootstrapData,
          hooks,
        });
      } else if (opts.sandbox !== undefined) {
        this.#driver = new SandboxRealmDriver({
          entry: opts.entry,
          root,
          grant: grant!,
          serializedData,
          bootstrapData,
          stdioPolicy,
          hooks,
        });
      } else if (opts.process) {
        this.#driver = new ProcessRealmDriver({
          entry: opts.entry,
          root,
          watch,
          grant: grant!,
          serializedData,
          bootstrapData,
          stdioPolicy,
          hooks,
        });
      } else {
        this.#driver = new ScheduledRealmDriver({
          entry: opts.entry,
          root,
          watch,
          repl,
          grant: grant!,
          serializedData,
          bootstrapData,
          rules,
          stdioPolicy,
          hooks,
        });
      }

      // Bind any Facade overrides so the parent-side RPC dispatcher is wired up.
      for (const rule of rules) {
        if (rule.directive instanceof Facade) {
          rule.directive._bind(this.#driver.port);
        }
      }

      if (_topicRealmSpawn.hasSubscribers) {
        _topicRealmSpawn.publish(
          otelRuntimeEvent('realm', 'spawn', 'start', {
            kind: this.#driver.kind,
            entry: opts.entry,
          }),
        );
      }
      if (_realmLifetimeOp.hasSubscribers) {
        this.#lifetimeMessage = {
          kind: this.#driver.kind,
          ...(opts.entry !== undefined ? { entry: String(opts.entry) } : {}),
        };
        this.#lifetime = _realmLifetimeOp.open(this.#lifetimeMessage);
        if (this.#driver.kind !== 'scheduled') this.#lifetime.endWhenCollected(this);
      }
    } catch (error) {
      if (entryToken !== undefined) releaseEntryToken(entryToken);
      if (grant !== undefined) releaseRealmGrant(grant);
      this.#grant = null;
      throw error;
    }
  }

  /**
   * Run the child realm to completion.
   *
   * Resolves when the child exits cleanly and rejects on runtime error.
   * Watch-mode realms remain pending across reloads until `terminate()` is called.
   */
  run(): Promise<void> {
    return this.#driver.run();
  }

  /**
   * Call the child Realm's default-exported function with `args`.
   *
   * Sends a `Call` control frame and resolves with the returned value, or
   * rejects if the child throws or exits before replying.
   */
  call(...args: Parameters<F>): Promise<Awaited<ReturnType<F>>> {
    const callStart = performance.now();
    const kind = this.#driver.kind;
    const message: RealmCallMessage | null = _realmCallOp.hasSubscribers
      ? { domain: 'realm', operation: 'call', kind, carrier: {} }
      : null;
    const dispatch = (carrier: Record<string, string> | undefined) => {
      this.#activeCalls++;
      return this.#driver.call<Awaited<ReturnType<F>>>(args, carrier).finally(() => {
        this.#activeCalls--;
        this.#callReturned = true;
      });
    };
    if (message === null) return dispatch(undefined);
    return _realmCallOp.trace(message, () =>
      dispatch(message.carrier).finally(() => {
        message.durationMs = performance.now() - callStart;
      }),
    );
  }

  /**
   * Signal the child realm to stop.
   *
   * Sends a cooperative `Terminate` control frame by default; pass
   * `{ force: true }` to interrupt synchronous V8 execution or send `SIGKILL`
   * to a process Realm.
   */
  terminate(options: { force?: boolean } = {}): void {
    this.#terminateRequested = true;
    if (this.#grant !== null) {
      releaseRealmGrant(this.#grant);
      this.#grant = null;
    }
    if (_topicRealmTerminate.hasSubscribers) {
      _topicRealmTerminate.publish({ kind: this.#driver.kind, force: options.force === true });
    }
    if (this.#lifetimeMessage !== null) {
      this.#lifetimeMessage.terminated = true;
      this.#lifetimeMessage.forced = options.force === true;
      if (this.#driver.kind !== 'scheduled') this.#lifetime?.end();
    }
    this.#driver.terminate(options);
  }

  /** Explicit resource management hook: calls `terminate()`. */
  [Symbol.dispose](): void {
    this.terminate();
  }

  /** Async dispose hook: delegates to `[Symbol.dispose]()`. */
  async [Symbol.asyncDispose](): Promise<void> {
    this[Symbol.dispose]();
  }
}
