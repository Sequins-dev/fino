/**
 * internal:test/core — test registration, `TestRunSession` execution engine,
 * and internal worker hooks.
 *
 * Owns the shared test tree (`TestRegistry`), the collocated `TestRunSession`
 * runner (replacing procedural `RunContext` helpers and module-global `_emit`
 * threading), `TestContext`, `TestTimeoutError`, and the five internal worker
 * entry points (`_prepareRun`, `_appendEntryOutput`, `_runPreparedEntry`,
 * `_runPrepared`, `_runActive`) that stay off the public `fino:test` surface.
 *
 * @internal
 */
import console, { _pushConsoleCapture, type ConsoleCaptureRecord } from '../../globals/console.ts';
import { Assert, type AssertCallbacks } from '../../test/assert.ts';
import { formatDurationMs } from 'internal:duration';
import { scheduleSync as _scheduleSync } from 'internal:async-context';
import { snapshotAll as _snapshotAll } from '../../context/index.ts';
import { timeout as _loopTimeout } from 'internal:runtime/loop';
import { writeLine as _writeLine } from 'internal:runtime/libc';
import { env as _traceEnv } from '../../process.ts';
import { readinessTraceSnapshot as _traceSnapshot } from 'internal:scheduler-native';
import {
  TapReporter,
  formatErrorLines,
  tapName,
  type FailureDiagnostic,
  type PreparedTestDiagnostic,
  type ShowOutputMode,
  type TestOutputRecord,
} from './reporter.ts';

export type { FailureDiagnostic, PreparedTestDiagnostic, ShowOutputMode, TestOutputRecord };

const _traceTimeouts = _traceEnv['FINO_TRACE_READINESS'] === '1';

// ---------------------------------------------------------------------------
// Data types
// ---------------------------------------------------------------------------

export interface LeafNode {
  name: string;
  fn: TestFn;
  children: null;
  skip: string | null;
  exclusive: boolean;
  /** Per-test deadline in ms; null uses the run default. */
  timeout: number | null;
}

export interface GroupNode {
  name: string;
  kind: 'suite' | 'describe';
  children: TestNode[];
  before: HookFn | null;
  beforeEach: HookFn | null;
  after: HookFn | null;
  afterEach: HookFn | null;
  skip: string | null;
  exclusive: boolean;
}

export type TestNode = LeafNode | GroupNode;
export type RunStatus = 'pass' | 'fail' | 'skip';

export interface RunResult {
  passed: number;
  failed: number;
  skipped: number;
  diagnostics: FailureDiagnostic[];
}

export interface LeafRunResult {
  status: RunStatus;
  diagnostic: FailureDiagnostic | null;
}

/**
 * Outcome of one test (`it()` or `test()`) within a prepared top-level entry.
 *
 * @internal
 */
export interface TestCaseResult {
  /** `describe` path and test name, outermost first. */
  readonly path: string[];
  readonly status: RunStatus;
  /** Present for a skipped test; `''` when no reason was given. */
  readonly skipReason?: string;
  /** Values from `TestContext#meta()` and `--durations`. */
  readonly metadata?: TestMetadata;
}

/**
 * Primitive value accepted by `TestContext#meta()`.
 */
export type TestMetadataValue = string | number | boolean | bigint | null | undefined;

/**
 * Metadata object accepted by `TestContext#meta()`.
 *
 * Keys must match `[A-Za-z_][A-Za-z0-9_.:-]*`. Repeated calls merge keys, and
 * later values overwrite earlier values.
 */
export type TestMetadata = Record<string, TestMetadataValue>;

type MetadataCallback = (values: TestMetadata) => void;

/**
 * Options passed to `run()` when executing registered tests manually.
 *
 * `filter` keeps only matching `describe()` paths and their ancestors. The CLI
 * passes this from `fino test --filter`.
 *
 * `showOutput` controls test console output. `failures` captures output and
 * prints it only in final failure diagnostics, `always` writes output as tests
 * run, and `never` keeps captured output hidden. The CLI passes this from
 * `fino test --show-output`.
 *
 * `durations` appends runner-owned `duration=<time>` metadata to every TAP
 * result line. The CLI passes this from `fino test --durations`.
 */
export interface RunOptions {
  filter?: string;
  showOutput?: ShowOutputMode;
  durations?: boolean;
  /**
   * Default per-test deadline in milliseconds; `0` waits indefinitely.
   *
   * A hung test otherwise costs the whole CI job timeout and reports nothing
   * about itself, so the run fails the test that hung and carries on.
   */
  timeoutMs?: number;
  /** @deprecated Use `timeoutMs`; `timeoutMs` wins when both are set. */
  timeout?: number;
  /**
   * Receive each line of the TAP report instead of `console.log`. The CLI's
   * `--json` mode uses this so stdout carries only the result object. A run
   * started without `write`, including one nested inside a test, prints
   * through `console.log` as usual.
   */
  write?: (line: string) => void;
}

/**
 * Opaque snapshot of registered tests created by `_prepareRun()`.
 *
 * The test command uses the `count` before execution to compose a root TAP
 * plan. Prepared runs retain their test closures in the Realm where they were
 * registered and can be consumed exactly once by `_runPrepared()`.
 *
 * @internal
 */
export interface PreparedTestRun {
  /** Number of top-level TAP entries selected by the run options. */
  readonly count: number;
  /** Whether each root entry must run without another admitted test group. */
  readonly exclusive: readonly boolean[];
  /** Each root entry's registered name. */
  readonly names: readonly string[];
}

/**
 * How a coordinator governs the console output a prepared entry captures.
 *
 * @internal
 */
export interface PreparedOutputPolicy {
  /** Whether one captured console line fits the entry's output budget. */
  admit(text: string): boolean;
  /**
   * Whether the current write belongs to work started by an earlier entry —
   * a timer it left behind, say — rather than the entry now running. Such
   * output is not captured as the running entry's; it is written to the
   * Realm's standard output, where the coordinator attributes it.
   */
  foreign(): boolean;
}

/** Structured result from one top-level entry in a prepared run. @internal */
export interface PreparedTestEntryResult {
  /** Buffered TAP records, without a root plan, summary, or failure details. */
  readonly output: TestOutputRecord[];
  /** Structured failure details for aggregate formatting after the root summary. */
  readonly diagnostics: PreparedTestDiagnostic[];
  /** One when the entry passed, otherwise zero. */
  readonly passed: number;
  /** One when the entry failed, otherwise zero. */
  readonly failed: number;
  /** One when the entry was skipped, otherwise zero. */
  readonly skipped: number;
  /** The entry's registered name. */
  readonly name: string;
  /** Every test the entry ran, in run order. */
  readonly cases: TestCaseResult[];
}

/**
 * Value accepted by the `skip` registration option.
 *
 * `true` skips without a reason, and a string is printed as the TAP skip
 * reason.
 */
export type SkipOption = boolean | string;

/**
 * Options accepted by `test()`, `suite()`, `describe()`, and `it()`.
 */
export type RegisterOptions = {
  /** Skip this test or group, optionally with a TAP reason. */
  skip?: SkipOption;
  /**
   * Run the containing root group alone when the CLI uses `--parallel`.
   *
   * Use this for process-global state or strict scheduling assertions that
   * cannot overlap unrelated Realm work. Nested entries make their containing
   * top-level group exclusive because root groups are the admission unit.
   */
  exclusive?: boolean;
  /**
   * Fail this test if it has not settled within this many milliseconds.
   *
   * Overrides the run default. Use `0` to wait indefinitely, which should be
   * rare: a test that can hang is a test that can stall CI for the job's whole
   * timeout instead of naming itself.
   */
  timeoutMs?: number;
  /** @deprecated Use `timeoutMs`; `timeoutMs` wins when both are set. */
  timeout?: number;
};

/**
 * Callback used by `test()` and `it()`.
 *
 * The assertion helper collects failures for TAP output. Returning a promise
 * lets the runner await async test work.
 */
export type TestFn = (t: TestContext) => void | Promise<void>;

/**
 * Registration callback used by `suite()` and `describe()`.
 */
export type GroupFn = () => void;

/**
 * Lifecycle hook callback used by `before()`, `after()`, `beforeEach()`, and
 * `afterEach()`.
 */
export type HookFn = () => void | Promise<void>;

// ---------------------------------------------------------------------------
// Public classes: TestContext & TestTimeoutError
// ---------------------------------------------------------------------------

/**
 * Assertion context passed to `test()` and `it()` callbacks.
 *
 * `TestContext` extends `Assert`, so existing assertion calls such as
 * `t.equal(actual, expected)` continue to work. The additional `meta()` method
 * attaches primitive key/value metadata to the leaf test's TAP result line.
 * Repeated calls merge keys and later values overwrite earlier ones.
 *
 * Metadata keys must match `[A-Za-z_][A-Za-z0-9_.:-]*`. Values may be strings,
 * numbers, booleans, bigints, `null`, or `undefined`.
 *
 * ```ts no_run
 * import { test } from 'fino:test/test';
 *
 * test('parses empty input', (t) => {
 *   t.meta({ case: 'empty', rows: 0 });
 *   t.equal(parse(''), []);
 * });
 * ```
 */
export class TestContext extends Assert {
  #onMeta: MetadataCallback;
  /** Full test name, including enclosing `describe()` groups. */
  readonly name: string;

  /**
   * Create a test context.
   *
   * The runner supplies assertion callbacks and a metadata sink for the current
   * leaf test. Application code normally receives instances from `test()` or
   * `it()` callbacks rather than constructing this class directly.
   *
   * @internal
   */
  constructor(
    callbacks: AssertCallbacks & {
      name?: string;
      onMeta?: MetadataCallback;
    } = {},
  ) {
    const { name, onMeta, ...assertCallbacks } = callbacks;
    super(assertCallbacks);
    this.name = name ?? '';
    this.#onMeta = onMeta ?? (() => {});
  }

  /**
   * Attach primitive metadata to this test's final TAP result line.
   *
   * Later calls merge with previous metadata and overwrite duplicate keys.
   * Invalid keys or unsupported value types throw `TypeError`, which fails the
   * current test like any other thrown error.
   */
  meta(values: TestMetadata): void {
    if (values === null || typeof values !== 'object' || Array.isArray(values)) {
      throw new TypeError('test metadata must be an object');
    }
    for (const [key, value] of Object.entries(values)) {
      if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(key)) {
        throw new TypeError(`Invalid test metadata key "${key}"`);
      }
      const type = typeof value;
      if (
        value !== null &&
        value !== undefined &&
        type !== 'string' &&
        type !== 'number' &&
        type !== 'boolean' &&
        type !== 'bigint'
      ) {
        throw new TypeError(`Invalid test metadata value for "${key}"`);
      }
    }
    this.#onMeta(values);
  }
}

/**
 * Error thrown when a test body outlives its deadline.
 *
 * Named so a reader of a TAP failure can tell "this hung" from "this threw",
 * because the two want completely different investigations.
 */
export class TestTimeoutError extends Error {
  /** Deadline the test exceeded, in milliseconds. */
  readonly timeoutMs: number;

  constructor(name: string, timeoutMs: number) {
    super(`test "${name}" exceeded its ${timeoutMs}ms timeout`);
    this.name = 'TestTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

// ---------------------------------------------------------------------------
// Registration state: TestRegistry
// ---------------------------------------------------------------------------

/**
 * Default per-test deadline.
 *
 * Long enough that no honest test trips it — the slowest suites here spawn
 * child processes and drive real terminals — and short enough that a hang
 * names itself long before a CI job is cancelled for running over.
 */
export const DEFAULT_TEST_TIMEOUT_MS = 60_000;

function parseArgs<TFn extends (...args: any[]) => any>(
  optsOrFn: TFn | RegisterOptions | null | undefined,
  maybeFn?: TFn,
): { opts: RegisterOptions | null; fn: TFn } {
  if (typeof optsOrFn === 'function') {
    return { opts: null, fn: optsOrFn };
  }
  return { opts: optsOrFn ?? null, fn: maybeFn as TFn };
}

function skipReasonOf(opts: RegisterOptions | null): string | null {
  if (!opts || !opts.skip) return null;
  return typeof opts.skip === 'string' ? opts.skip : '';
}

function runTimeoutOf(options: RunOptions): number {
  const value = options.timeoutMs ?? options.timeout;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return DEFAULT_TEST_TIMEOUT_MS;
  }
  return value;
}

function timeoutOptionOf(opts: RegisterOptions | null): number | null {
  const value = opts?.timeoutMs ?? opts?.timeout;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

export function filterEntries(
  entries: TestNode[],
  filter: string,
  path: string[] = [],
): TestNode[] {
  const filtered: TestNode[] = [];
  for (const entry of entries) {
    const nextPath =
      entry.children === null || entry.kind === 'describe' ? [...path, entry.name] : path;
    const fullPath = nextPath.join(' ');
    if (entry.children === null) {
      if (fullPath.includes(filter)) filtered.push(entry);
      continue;
    }
    if (entry.kind === 'suite') {
      const children = filterEntries(entry.children, filter, path);
      if (children.length > 0) filtered.push({ ...entry, children });
      continue;
    }
    if (fullPath.includes(filter)) {
      filtered.push(entry);
      continue;
    }
    const children = filterEntries(entry.children, filter, nextPath);
    if (children.length > 0) filtered.push({ ...entry, children });
  }
  return filtered;
}

/**
 * Owns a tree of registered tests/groups and the currently active group during
 * synchronous `suite()`/`describe()` registration.
 */
export class TestRegistry {
  #roots: TestNode[] = [];
  #current: GroupNode | null = null;

  #requireOutside(kind: 'suite' | 'describe', callerName: string): void {
    if (this.#current !== null && this.#current.kind !== kind) {
      const other = kind === 'suite' ? 'describe' : 'suite';
      throw new Error(`${callerName}() cannot be used inside ${other}()`);
    }
  }

  #requireInside(kind: 'suite' | 'describe', callerName: string): GroupNode {
    if (this.#current === null || this.#current.kind !== kind) {
      const where = this.#current === null ? 'top level' : `${this.#current.kind}()`;
      throw new Error(
        `${callerName}() must be called inside ${kind === 'describe' ? 'describe()' : 'suite()'}, not at ${where}`,
      );
    }
    return this.#current;
  }

  #push(node: TestNode): void {
    if (this.#current === null) {
      this.#roots.push(node);
    } else {
      this.#current.children.push(node);
    }
  }

  test(name: string, optsOrFn: TestFn | RegisterOptions, maybeFn?: TestFn): void {
    const { opts, fn } = parseArgs(optsOrFn, maybeFn);
    this.#requireOutside('suite', 'test');
    this.#push({
      name,
      fn,
      children: null,
      skip: skipReasonOf(opts),
      exclusive: opts?.exclusive === true,
      timeout: timeoutOptionOf(opts),
    });
  }

  suite(name: string, optsOrFn: GroupFn | RegisterOptions, maybeFn?: GroupFn): void {
    const { opts, fn } = parseArgs(optsOrFn, maybeFn);
    this.#requireOutside('suite', 'suite');
    const node: GroupNode = {
      name,
      kind: 'suite',
      children: [],
      before: null,
      beforeEach: null,
      after: null,
      afterEach: null,
      skip: skipReasonOf(opts),
      exclusive: opts?.exclusive === true,
    };
    const prev = this.#current;
    this.#current = node;
    try {
      fn();
    } finally {
      this.#current = prev;
    }
    this.#push(node);
  }

  describe(name: string, optsOrFn: GroupFn | RegisterOptions, maybeFn?: GroupFn): void {
    const { opts, fn } = parseArgs(optsOrFn, maybeFn);
    this.#requireOutside('describe', 'describe');
    const node: GroupNode = {
      name,
      kind: 'describe',
      children: [],
      before: null,
      beforeEach: null,
      after: null,
      afterEach: null,
      skip: skipReasonOf(opts),
      exclusive: opts?.exclusive === true,
    };
    const prev = this.#current;
    this.#current = node;
    try {
      fn();
    } finally {
      this.#current = prev;
    }
    this.#push(node);
  }

  it(name: string, optsOrFn: TestFn | RegisterOptions, maybeFn?: TestFn): void {
    const { opts, fn } = parseArgs(optsOrFn, maybeFn);
    this.#requireInside('describe', 'it');
    this.#push({
      name,
      fn,
      children: null,
      skip: skipReasonOf(opts),
      exclusive: opts?.exclusive === true,
      timeout: timeoutOptionOf(opts),
    });
  }

  before(fn: HookFn): void {
    this.#requireInside('describe', 'before').before = fn;
  }

  after(fn: HookFn): void {
    this.#requireInside('describe', 'after').after = fn;
  }

  beforeEach(fn: HookFn): void {
    this.#requireInside('describe', 'beforeEach').beforeEach = fn;
  }

  afterEach(fn: HookFn): void {
    this.#requireInside('describe', 'afterEach').afterEach = fn;
  }

  /** Detach all currently registered root entries (applying `filter` if given). */
  take(filter?: string): TestNode[] {
    const registered = this.#roots.splice(0, this.#roots.length);
    return filter ? filterEntries(registered, filter) : registered;
  }
}

// ---------------------------------------------------------------------------
// Timed-out body tracker & TestRunSession execution engine
// ---------------------------------------------------------------------------

interface TimedOutBody {
  name: string;
  timeoutMs: number;
  settled: Promise<void>;
  done: boolean;
  waited: boolean;
}

/**
 * Tracks the most recent timed-out body across entries running in one Realm.
 *
 * A timed-out body cannot be cancelled, so it keeps running with the same
 * globals, working directory, and fixtures as later hooks and tests.
 */
export class TimedOutBodyTracker {
  #current: TimedOutBody | null = null;

  track(name: string, timeoutMs: number, work: Promise<unknown>): void {
    const body: TimedOutBody = {
      name,
      timeoutMs,
      settled: Promise.resolve(),
      done: false,
      waited: false,
    };
    const markDone = () => {
      body.done = true;
    };
    body.settled = work.then(markDone, markDone);
    this.#current = body;
  }

  async settle(onProgress?: (name: string, timeout: number) => void): Promise<void> {
    const body = this.#current;
    if (body === null || body.waited || body.done) return;
    body.waited = true;
    onProgress?.('timed-out body: ' + body.name, body.timeoutMs);
    const grace = _loopTimeout(body.timeoutMs);
    try {
      await Promise.race([body.settled, grace]);
    } finally {
      grace.cancel();
    }
  }

  runningName(): string | null {
    const body = this.#current;
    return body !== null && !body.done ? body.name : null;
  }
}

export interface TestRunSessionOptions {
  showOutput?: ShowOutputMode;
  durations?: boolean;
  timeout?: number;
  emit?: (line: string) => void;
  onProgress?: (name: string, timeout: number) => void;
  outputPolicy?: PreparedOutputPolicy;
  collectCases?: boolean;
  timedOutTracker?: TimedOutBodyTracker;
  now?: () => number;
}

const defaultNowMs = (): number =>
  typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now();

const consoleEmit = (line: string): void => console.log(line);

function indent(depth: number): string {
  return '    '.repeat(depth);
}

function formatMetadataValue(value: TestMetadataValue): string {
  if (typeof value === 'string') {
    if (!/[\s,"#]/.test(value)) return value;
    return JSON.stringify(value);
  }
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  return String(value);
}

function formatMetadata(metadata: TestMetadata): string {
  const parts = Object.entries(metadata).map(
    ([key, value]) => `${key}=${formatMetadataValue(value)}`,
  );
  return parts.length === 0 ? '' : ' # ' + parts.join(', ');
}

function makeCaseResult(
  path: string[],
  status: RunStatus,
  metadata: TestMetadata,
  skipReason?: string,
): TestCaseResult {
  return {
    path,
    status,
    ...(skipReason === undefined ? {} : { skipReason }),
    ...(Object.keys(metadata).length === 0 ? {} : { metadata: { ...metadata } }),
  };
}

function formatResultLine(
  status: 'ok' | 'not ok',
  num: number,
  name: string,
  directive = '',
  metadata: TestMetadata = {},
): string {
  return status + ' ' + num + ' - ' + tapName(name) + directive + formatMetadata(metadata);
}

function timedOutBodyNote(name: string): Error {
  return new Error(
    `test "${name}" timed out and was still running while this test ran; ` +
      'this failure may be a side effect of it',
  );
}

/**
 * Self-contained execution session for a test run.
 *
 * Collocates output emission, console capture policy, per-test deadlines,
 * lifecycle hook execution, and TAP reporting — replacing the procedural
 * `RunContext` helper functions and module-global `_emit` mutation.
 */
export class TestRunSession {
  readonly showOutput: ShowOutputMode;
  readonly durations: boolean;
  readonly timeout: number;
  readonly cases: TestCaseResult[] | undefined;
  readonly #emit: (line: string) => void;
  readonly #onProgress: ((name: string, timeout: number) => void) | undefined;
  readonly #outputPolicy: PreparedOutputPolicy | undefined;
  readonly #timedOutTracker: TimedOutBodyTracker;
  readonly #now: () => number;

  constructor(options: TestRunSessionOptions = {}) {
    this.showOutput = options.showOutput ?? 'failures';
    this.durations = options.durations === true;
    this.timeout = options.timeout ?? DEFAULT_TEST_TIMEOUT_MS;
    this.#emit = options.emit ?? consoleEmit;
    this.#onProgress = options.onProgress;
    this.#outputPolicy = options.outputPolicy;
    this.cases = options.collectCases ? [] : undefined;
    this.#timedOutTracker = options.timedOutTracker ?? new TimedOutBodyTracker();
    this.#now = options.now ?? defaultNowMs;
  }

  emit(line: string): void {
    this.#emit(line);
  }

  log(depth: number, msg: string): void {
    this.#emit(indent(depth) + msg);
  }

  durationMeta(startMs: number): TestMetadata {
    if (!this.durations) return {};
    return { duration: formatDurationMs(this.#now() - startMs) };
  }

  /**
   * Keep one console record for the running entry, unless a coordinator's
   * policy says it belongs to earlier work or exceeds the entry's budget.
   */
  captureRecord(output: ConsoleCaptureRecord[], record: ConsoleCaptureRecord): void {
    if (this.#outputPolicy?.foreign() === true) {
      _writeLine(record.fd, record.text);
      return;
    }
    if (this.#outputPolicy !== undefined && !this.#outputPolicy.admit(record.text)) return;
    output.push(record);
  }

  async captureConsole<T>(output: ConsoleCaptureRecord[], fn: () => T | Promise<T>): Promise<T> {
    if (this.showOutput === 'always') {
      return await fn();
    }
    const release = _pushConsoleCapture((record) => this.captureRecord(output, record));
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async #withTimeout<T>(timeoutMs: number, name: string, work: Promise<T>): Promise<T> {
    if (timeoutMs <= 0) return work;
    const deadline = _loopTimeout(timeoutMs);
    deadline.unref();
    try {
      return await Promise.race([
        work,
        deadline.then((): never => {
          if (_traceTimeouts) console.error('readiness timeout trace: ' + _traceSnapshot());
          throw new TestTimeoutError(name, timeoutMs);
        }),
      ]);
    } finally {
      deadline.cancel();
    }
  }

  async runHook(name: string, fn: HookFn): Promise<void> {
    const work: Promise<unknown> = Promise.resolve().then(fn);
    try {
      await this.#withTimeout(this.timeout, name, work);
    } catch (e) {
      if (e instanceof TestTimeoutError) this.#timedOutTracker.track(name, this.timeout, work);
      throw e;
    }
  }

  async runLeaf(
    path: string[],
    entry: LeafNode,
    num: number,
    depth: number,
    hooks: GroupNode | null,
    inheritedSkip: string | null = null,
  ): Promise<LeafRunResult> {
    await this.#timedOutTracker.settle(this.#onProgress);
    this.#onProgress?.(entry.name, entry.timeout ?? this.timeout);
    const startMs = this.#now();
    const skipReason = inheritedSkip ?? entry.skip;
    if (skipReason !== null) {
      const suffix = skipReason !== '' ? ' # SKIP ' + tapName(skipReason) : ' # SKIP';
      const skipMetadata = this.durationMeta(startMs);
      this.log(depth, formatResultLine('ok', num, entry.name, suffix, skipMetadata));
      this.cases?.push(makeCaseResult([...path, entry.name], 'skip', skipMetadata, skipReason));
      return { status: 'skip', diagnostic: null };
    }
    const overlapped = this.#timedOutTracker.runningName();
    const failures: unknown[] = [];
    const metadata: TestMetadata = {};
    const fullName = [...path, entry.name].join(' > ');
    const t = new TestContext({
      name: fullName,
      onFail(err) {
        failures.push(err);
      },
      onMeta(values) {
        Object.assign(metadata, values);
      },
    });
    const output: ConsoleCaptureRecord[] = [];
    try {
      await this.captureConsole(output, async () => {
        let beforeError = null;
        if (hooks?.beforeEach) {
          try {
            this.#onProgress?.('beforeEach: ' + entry.name, this.timeout);
            await this.runHook('beforeEach: ' + fullName, hooks.beforeEach);
          } catch (e) {
            beforeError = e;
          }
        }
        let bodyError = null;
        if (beforeError === null) {
          try {
            if (hooks?.beforeEach) this.#onProgress?.(entry.name, entry.timeout ?? this.timeout);
            const timeoutMs = entry.timeout ?? this.timeout;
            const frame = _snapshotAll();
            const work: Promise<unknown> = Promise.resolve(
              _scheduleSync(() => frame.runWithValue(() => entry.fn(t))),
            );
            try {
              await this.#withTimeout(timeoutMs, entry.name, work);
            } catch (e) {
              if (e instanceof TestTimeoutError)
                this.#timedOutTracker.track(fullName, timeoutMs, work);
              throw e;
            }
          } catch (e) {
            bodyError = e;
          }
        }
        if (hooks?.afterEach && beforeError === null) {
          try {
            await this.#timedOutTracker.settle(this.#onProgress);
            this.#onProgress?.('afterEach: ' + entry.name, this.timeout);
            await this.runHook('afterEach: ' + fullName, hooks.afterEach);
          } catch (e) {
            failures.push(e);
          }
        }
        const firstError = beforeError ?? bodyError;
        if (firstError) throw firstError;
        if (failures.length > 0)
          throw new AggregateError(failures, failures.length + ' assertion(s) failed');
      });
      const lineMetadata = { ...metadata, ...this.durationMeta(startMs) };
      this.log(depth, formatResultLine('ok', num, entry.name, '', lineMetadata));
      this.cases?.push(makeCaseResult([...path, entry.name], 'pass', lineMetadata));
      return { status: 'pass', diagnostic: null };
    } catch (err) {
      const lineMetadata = { ...metadata, ...this.durationMeta(startMs) };
      this.log(depth, formatResultLine('not ok', num, entry.name, '', lineMetadata));
      this.cases?.push(makeCaseResult([...path, entry.name], 'fail', lineMetadata));
      return {
        status: 'fail',
        diagnostic: {
          title: fullName,
          errors: overlapped === null ? [err] : [err, timedOutBodyNote(overlapped)],
          output,
        },
      };
    }
  }

  async runEntries(
    entries: TestNode[],
    depth: number,
    parentNode: GroupNode | null,
    inheritedSkip: string | null = null,
    path: string[] = [],
  ): Promise<RunResult> {
    const runStartMs = this.#now();
    this.log(depth, '1..' + entries.length);
    const groupSkip = inheritedSkip ?? parentNode?.skip ?? null;
    const hooks = parentNode?.kind === 'describe' ? parentNode : null;
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    const diagnostics: FailureDiagnostic[] = [];
    let beforeDiagnostic: FailureDiagnostic | null = null;
    let afterDiagnostic: FailureDiagnostic | null = null;
    let beforeFailed = false;
    if (!groupSkip && hooks?.before) {
      const output: ConsoleCaptureRecord[] = [];
      try {
        await this.#timedOutTracker.settle(this.#onProgress);
        this.#onProgress?.('before: ' + path.join(' > '), this.timeout);
        await this.captureConsole(output, () =>
          this.runHook('before: ' + path.join(' > '), hooks.before!),
        );
        if (output.length > 0) {
          beforeDiagnostic = {
            title: 'before hook: ' + path.join(' > '),
            errors: [],
            output,
          };
        }
      } catch (err) {
        for (let i = 0; i < entries.length; i++) {
          const failedEntry = entries[i];
          if (failedEntry === undefined) continue;
          const failedMetadata = this.durationMeta(runStartMs);
          this.log(depth, formatResultLine('not ok', i + 1, failedEntry.name, '', failedMetadata));
          this.cases?.push(makeCaseResult([...path, failedEntry.name], 'fail', failedMetadata));
          failed++;
        }
        diagnostics.push({
          title: 'before hook: ' + path.join(' > '),
          errors: [err],
          output,
        });
        beforeFailed = true;
      }
    }
    if (!beforeFailed) {
      try {
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (entry === undefined) continue;
          const num = i + 1;
          if (entry.children === null) {
            const result = await this.runLeaf(path, entry, num, depth, hooks, groupSkip);
            if (result.status === 'pass') passed++;
            else if (result.status === 'fail') {
              failed++;
              if (result.diagnostic !== null) diagnostics.push(result.diagnostic);
            } else skipped++;
          } else {
            const groupStartMs = this.#now();
            this.log(depth, '# Subtest: ' + tapName(entry.name));
            const childSkip = groupSkip ?? entry.skip ?? null;
            const childPath = entry.kind === 'describe' ? [...path, entry.name] : path;
            const {
              passed: gp,
              failed: gf,
              skipped: gs,
              diagnostics: gd,
            } = await this.runEntries(
              entry.children,
              depth + 1,
              entry,
              childSkip !== entry.skip ? childSkip : null,
              childPath,
            );
            this.log(depth, '');
            const groupMetadata = this.durationMeta(groupStartMs);
            if (gf === 0 && gp === 0 && gs > 0) {
              const suffix =
                childSkip !== null && childSkip !== ''
                  ? ' # SKIP ' + tapName(childSkip)
                  : ' # SKIP';
              this.log(depth, formatResultLine('ok', num, entry.name, suffix, groupMetadata));
              skipped++;
            } else if (gf === 0) {
              this.log(depth, formatResultLine('ok', num, entry.name, '', groupMetadata));
              passed++;
            } else {
              this.log(depth, formatResultLine('not ok', num, entry.name, '', groupMetadata));
              failed++;
              diagnostics.push(...gd);
            }
          }
        }
      } finally {
        if (!groupSkip && hooks?.after) {
          const output: ConsoleCaptureRecord[] = [];
          try {
            await this.#timedOutTracker.settle(this.#onProgress);
            this.#onProgress?.('after: ' + path.join(' > '), this.timeout);
            await this.captureConsole(output, () =>
              this.runHook('after: ' + path.join(' > '), hooks.after!),
            );
            if (output.length > 0) {
              afterDiagnostic = {
                title: 'after hook: ' + path.join(' > '),
                errors: [],
                output,
              };
            }
          } catch (err) {
            afterDiagnostic = {
              title: 'after hook: ' + path.join(' > '),
              errors: [err],
              output,
            };
            failed++;
          }
        }
      }
    }
    if (failed > 0) {
      if (beforeDiagnostic !== null) diagnostics.unshift(beforeDiagnostic);
      if (afterDiagnostic !== null) diagnostics.push(afterDiagnostic);
    }
    return { passed, failed, skipped, diagnostics };
  }

  /** Execute a standalone TAP-13 document for `entries`. */
  async runStandalone(entries: TestNode[]): Promise<RunResult> {
    const runStartMs = this.#now();
    const reporter = new TapReporter({
      stdout: (line = '') => this.#emit(line),
      stderr: (line = '') => this.#emit(line),
    });
    reporter.writeHeader();
    const result = await this.runEntries(entries, 0, null);
    const total = result.passed + result.failed + result.skipped;
    reporter.writeSummary({
      total,
      passed: result.passed,
      failed: result.failed,
      skipped: result.skipped,
      durationMs: this.#now() - runStartMs,
    });
    if (result.failed > 0) {
      reporter.writeFailureDetails(result.diagnostics, this.showOutput);
      throw new Error(result.failed + ' test(s) failed');
    }
    return result;
  }
}

// ---------------------------------------------------------------------------
// Default Realm registry & internal worker hooks
// ---------------------------------------------------------------------------

const defaultRegistry = new TestRegistry();
const defaultTimedOutTracker = new TimedOutBodyTracker();

interface PreparedTestRunState {
  entries: TestNode[];
  consumed: boolean[];
}

const preparedRuns = new WeakMap<PreparedTestRun, PreparedTestRunState>();
let activeRuns = 0;
let entryOutput: TestOutputRecord[] | null = null;

/**
 * Register a test case. Can be top-level or inside `suite()`.
 * Throws inside `describe()`.
 *
 * The callback receives an `Assert` instance that collects all assertion
 * failures before the runner reports the test result. Pass `{ skip: true }` or
 * `{ skip: 'reason' }` as the middle argument to mark the test skipped.
 *
 * ```ts no_run
 * import { test } from 'fino:test/test';
 *
 * test('adds numbers', (t) => {
 *   t.equal(1 + 1, 2);
 * });
 * ```
 */
export function test(name: string, optsOrFn: TestFn | RegisterOptions, maybeFn?: TestFn): void {
  defaultRegistry.test(name, optsOrFn, maybeFn);
}

/**
 * Register a group of tests. Can be nested inside other `suite()` calls.
 * Throws inside `describe()`.
 *
 * Suites are grouping-only; they do not support lifecycle hooks. Use
 * `describe()` when tests need `before`, `after`, `beforeEach`, or
 * `afterEach`.
 *
 * ```ts no_run
 * import { suite, test } from 'fino:test/test';
 *
 * suite('math', () => {
 *   test('adds', (t) => t.equal(1 + 1, 2));
 * });
 * ```
 */
export function suite(name: string, optsOrFn: GroupFn | RegisterOptions, maybeFn?: GroupFn): void {
  defaultRegistry.suite(name, optsOrFn, maybeFn);
}

/**
 * Register a BDD-style test group with optional lifecycle hooks.
 * Can be nested inside other `describe()` calls.
 * Throws inside `suite()`.
 *
 * The registration callback runs immediately and should only register tests and
 * hooks. Runtime work belongs inside `it()` callbacks or lifecycle hooks.
 *
 * ```ts no_run
 * import { describe, it } from 'fino:test/test';
 *
 * describe('api', () => {
 *   it('responds', (t) => t.ok(true));
 * });
 * ```
 */
export function describe(
  name: string,
  optsOrFn: GroupFn | RegisterOptions,
  maybeFn?: GroupFn,
): void {
  defaultRegistry.describe(name, optsOrFn, maybeFn);
}

/**
 * Register a test case inside `describe()`. Throws outside `describe()`.
 *
 * The callback may be synchronous or async and receives the same assertion
 * helper used by `test()`. A parent `describe({ skip })` propagates to all
 * child `it()` calls.
 *
 * ```ts no_run
 * import { describe, it } from 'fino:test/test';
 *
 * describe('user lookup', () => {
 *   it('returns a user', async (t) => {
 *     t.ok(await Promise.resolve({ id: 1 }));
 *   });
 * });
 * ```
 */
export function it(name: string, optsOrFn: TestFn | RegisterOptions, maybeFn?: TestFn): void {
  defaultRegistry.it(name, optsOrFn, maybeFn);
}

/**
 * Run `fn` once before the first `it` in this `describe` block.
 * Throws outside `describe()`.
 *
 * A failing `before()` marks each entry in the group failed. Use it for shared
 * setup that every test in the block requires.
 *
 * ```ts no_run
 * import { before, describe, it } from 'fino:test/test';
 *
 * describe('database', () => {
 *   before(async () => {
 *     // connect
 *   });
 *   it('queries', (t) => t.ok(true));
 * });
 * ```
 */
export function before(fn: HookFn): void {
  defaultRegistry.before(fn);
}

/**
 * Run `fn` once after the last `it` in this `describe` block.
 * Always runs even if tests fail. Throws outside `describe()`.
 *
 * Errors thrown by `after()` are reported as failures with captured output,
 * while still running after earlier test or hook failures.
 *
 * ```ts no_run
 * import { after, describe, it } from 'fino:test/test';
 *
 * describe('server', () => {
 *   after(async () => {
 *     // close server
 *   });
 *   it('starts', (t) => t.ok(true));
 * });
 * ```
 */
export function after(fn: HookFn): void {
  defaultRegistry.after(fn);
}

/**
 * Run `fn` before each `it` in this `describe` block.
 * Throws outside `describe()`.
 *
 * If `beforeEach()` fails, the test body is skipped and the entry is reported
 * failed. Use it for per-test state that must be fresh.
 *
 * ```ts no_run
 * import { beforeEach, describe, it } from 'fino:test/test';
 *
 * describe('counter', () => {
 *   let value = 0;
 *   beforeEach(() => { value = 0; });
 *   it('increments', (t) => t.equal(++value, 1));
 * });
 * ```
 */
export function beforeEach(fn: HookFn): void {
  defaultRegistry.beforeEach(fn);
}

/**
 * Run `fn` after each `it` in this `describe` block.
 * Always runs even if the test fails. Throws outside `describe()`.
 *
 * Failures from `afterEach()` are collected with assertion failures from the
 * same test. Use it for cleanup that should be visible when it fails.
 *
 * ```ts no_run
 * import { afterEach, describe, it } from 'fino:test/test';
 *
 * describe('temp files', () => {
 *   afterEach(async () => {
 *     // remove temp files
 *   });
 *   it('writes', (t) => t.ok(true));
 * });
 * ```
 */
export function afterEach(fn: HookFn): void {
  defaultRegistry.afterEach(fn);
}

/**
 * Detach the currently registered tests without executing their closures.
 *
 * Filtering occurs while the snapshot is created, so `count` is the exact
 * number of top-level TAP entries `_runPrepared()` will emit. The returned
 * handle belongs to this Realm and can be consumed once.
 *
 * @internal
 */
export function _prepareRun(options: RunOptions = {}): PreparedTestRun {
  const entries = defaultRegistry.take(options.filter);
  const isExclusive = (entry: TestNode): boolean =>
    entry.exclusive || (entry.children?.some(isExclusive) ?? false);
  const prepared: PreparedTestRun = {
    count: entries.length,
    exclusive: entries.map(isExclusive),
    names: entries.map((entry) => entry.name),
  };
  preparedRuns.set(prepared, {
    entries,
    consumed: entries.map(() => false),
  });
  return prepared;
}

/**
 * Append uncaptured output to the prepared entry now running, in program order
 * with its TAP and console records. Returns `false` when no entry is running,
 * so the caller keeps the record itself.
 *
 * @internal
 */
export function _appendEntryOutput(record: TestOutputRecord): boolean {
  if (entryOutput === null) return false;
  entryOutput.push(record);
  return true;
}

/**
 * Execute one top-level entry from a prepared registration snapshot.
 *
 * @internal
 */
export async function _runPreparedEntry(
  prepared: PreparedTestRun,
  index: number,
  options: RunOptions = {},
  onProgress?: (name: string, timeout: number) => void,
  outputPolicy?: PreparedOutputPolicy,
): Promise<PreparedTestEntryResult> {
  activeRuns += 1;
  try {
    const state = preparedRuns.get(prepared);
    if (state === undefined) throw new Error('Prepared test run has already been consumed');
    if (!Number.isSafeInteger(index) || index < 0 || index >= state.entries.length) {
      throw new RangeError(`Prepared test entry index ${index} is out of range`);
    }
    if (state.consumed[index])
      throw new Error(`Prepared test entry ${index} has already been consumed`);
    state.consumed[index] = true;
    if (state.consumed.every(Boolean)) preparedRuns.delete(prepared);
    const entry = state.entries[index]!;
    const output: TestOutputRecord[] = [];
    const session = new TestRunSession({
      showOutput: options.showOutput ?? 'failures',
      durations: options.durations === true,
      timeout: runTimeoutOf(options),
      emit: (text) => void output.push({ fd: 1, text, tap: true }),
      ...(onProgress === undefined ? {} : { onProgress }),
      ...(outputPolicy === undefined ? {} : { outputPolicy }),
      collectCases: true,
      timedOutTracker: defaultTimedOutTracker,
    });
    const release = _pushConsoleCapture((record) => session.captureRecord(output, record));
    const previousEntryOutput = entryOutput;
    entryOutput = output;
    let result: RunResult;
    try {
      result = await session.runEntries([entry], 0, null);
    } finally {
      entryOutput = previousEntryOutput;
      release();
    }
    const plan = output.findIndex((record) => record.tap === true && record.text === '1..1');
    if (plan >= 0) output.splice(plan, 1);
    return {
      output,
      diagnostics: result.diagnostics.map((diagnostic) => ({
        title: diagnostic.title,
        errors: diagnostic.errors.map(formatErrorLines),
        output: diagnostic.output,
      })),
      passed: result.passed,
      failed: result.failed,
      skipped: result.skipped,
      name: entry.name,
      cases: session.cases ?? [],
    };
  } finally {
    activeRuns -= 1;
  }
}

/**
 * Execute a prepared registration snapshot and print its standalone TAP
 * document. The handle is consumed before execution begins and cannot be run
 * again, including after a test failure.
 *
 * @internal
 */
export async function _runPrepared(
  prepared: PreparedTestRun,
  options: RunOptions = {},
): Promise<void> {
  const state = preparedRuns.get(prepared);
  if (state === undefined || state.consumed.some(Boolean)) {
    throw new Error('Prepared test run has already been consumed');
  }
  preparedRuns.delete(prepared);
  activeRuns += 1;
  try {
    const session = new TestRunSession({
      showOutput: options.showOutput ?? 'failures',
      durations: options.durations === true,
      timeout: runTimeoutOf(options),
      emit: options.write ?? consoleEmit,
      timedOutTracker: defaultTimedOutTracker,
    });
    await session.runStandalone(state.entries);
  } finally {
    activeRuns -= 1;
  }
}

/**
 * Run all registered tests and print TAP-13 output.
 *
 * Called automatically by the `fino test` command. User test files
 * only need to call `test()` / `suite()` / `describe()` — never `run()`.
 * A run consumes the currently registered entries, so another file can
 * register and run a fresh tree afterwards in the same Realm.
 *
 * @throws {Error} If any test fails (causes the process to exit with code 1).
 *
 * ```ts no_run
 * import { run, test } from 'fino:test/test';
 *
 * test('manual runner', (t) => t.ok(true));
 * await run({ filter: 'manual' });
 * ```
 */
export async function run(options: RunOptions = {}): Promise<void> {
  await _runPrepared(_prepareRun(options), options);
}

/**
 * Whether a run is currently executing in this Realm.
 *
 * `fino test` can be invoked from inside a test — the CLI's own suite does it —
 * and a nested run must not treat the outer run's live handles as its own leak,
 * nor exit the process out from under it.
 *
 * @internal
 */
export function _runActive(): boolean {
  return activeRuns > 0;
}
