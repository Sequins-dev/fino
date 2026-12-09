/**
 * fino:commands/test — reusable `fino test` command task.
 *
 * Builds the `fino test` command as a `Task` from `fino:task`, so the same
 * command definition backs the root Fino CLI and can be mounted by any other
 * interface (a custom CLI, a tool surface) that speaks the Task protocol.
 *
 * Positional arguments may be direct files, directories, or glob patterns.
 * Directories expand to every `.test.ts` file beneath them, globs are
 * resolved from the current working directory, and direct files are taken
 * as given. Each matched file runs in its own test Realm, which imports it --
 * `describe()` and `it()` calls at module top level register tests as a
 * side effect -- and returns structured results that are merged into one root
 * TAP document. Without `--parallel` one file Realm runs at a time. With it,
 * top-level group execution defaults to ten groups per configured reactor
 * thread; `FINO_TEST_CONCURRENCY` changes that per-reactor multiplier. At most
 * one group executes per file Realm, and a completed file admits the next file
 * Realm into the bounded live window.
 *
 * Both modes write the same bytes: each top-level group emits atomically in
 * registration order (files in discovery order, groups in declaration order),
 * a file that fails to load is one point at its place in that order, and the
 * `1..N` plan follows the last point. Only the summary's `# time` (and
 * `--durations` metadata) depend on timing. Under `--parallel` a group that
 * finishes before an earlier one is buffered until its predecessors have been
 * reported. Ordering only decides when buffered output is written: it never
 * delays admission or execution.
 *
 * Each test Realm has virtual standard output (`internal:runtime/virtual-stdio`):
 * whatever it writes to stdout or stderr is buffered with the group that wrote
 * it and written, on the same descriptor, when that group is reported. Output
 * a file writes after its last group is written once that file's Realm has
 * completed, before any later file's groups. Writes that bypass every test
 * Realm's virtual output -- process Realms, which inherit the host descriptors,
 * or Realms a test creates -- are caught at the process boundary and written
 * after the last group, marked as unattributed.
 *
 * Before importing anything the command calls `allowInternalForTests()`,
 * lifting the loader's `internal:*` import restriction so test files can
 * exercise internal modules directly.
 *
 * ```ts no_run
 * import testCommand from 'fino:commands/test';
 *
 * // Run every test under tests/net whose describe path mentions "socket".
 * await testCommand.parse(['--filter', 'socket', 'tests/net']);
 * ```
 */
import { cwd, env, exit as processExit } from '../process.ts';
import { Task } from '../task.ts';
import { DiskFileSystem } from 'fino:file';
import { ImportMap, Realm } from 'fino:realm';
import { JsonArrayStream } from 'internal:json-array-stream';
import { allowInternalForTests } from 'internal:loader-hooks';
import { startCoverage } from 'internal:coverage';
import { formatDurationMs } from 'internal:duration';
import { ConcurrentTaskChannel } from 'internal:concurrent-task-channel';
import {
  captureProcessOutput,
  type CapturedOutputStream,
  type ProcessOutputCapture,
} from 'internal:runtime/output-capture';
import { writeLine } from 'internal:runtime/libc';
import { virtualStdioRules } from 'internal:runtime/virtual-stdio';
import {
  _activeHandleCounts as activeHandleCounts,
  alive as loopAlive,
  timeout as loopTimeout,
} from 'internal:runtime/loop';
import { configuredReactorThreadCount } from 'internal:scheduler/readiness';
import type runTestFile from '../internal/test-worker.ts';
import { _runActive as testRunActive } from '../test/test.ts';
import { reactorPoolStats, readinessTraceSnapshot } from 'internal:scheduler-native';
import { analyzeReadiness } from 'internal:scheduler/readiness-analysis';
import { startStallWatchdog, type BlockedOutput, type HeldGroup } from 'internal:test-ordering';
import type {
  TestFileCompletion,
  TestFileCompletionAck,
  TestFileRegistration,
  TestGroupCompletion,
  TestGroupProgress,
  TestGroupResult,
  TestGroupStart,
} from '../internal/test-worker.ts';

type PreparedTestDiagnostic = TestGroupResult['diagnostics'][number];
type ParallelShowOutputMode = NonNullable<Parameters<typeof runTestFile>[1]['showOutput']>;
type ParallelLineWriter = (line?: string) => void;
type TestOutputRecord = TestGroupResult['output'][number];

/** Where a parallel run writes: the TAP stream, and stderr for fd-2 output. */
interface ParallelWriters {
  stdout: ParallelLineWriter;
  stderr: ParallelLineWriter;
}

const DEFAULT_PARALLEL_GROUPS_PER_REACTOR = 10;
const PARALLEL_REALM_EXIT_DIAGNOSTIC_MS = 5_000;
/**
 * Floor for how long the parallel coordinator tolerates no progress at all.
 *
 * The effective threshold is always above the per-test deadline — see
 * `stallThresholdMs`. A single slow test legitimately blocks progress for its
 * whole deadline, so a fixed threshold below that reports a stall for a run
 * that is merely loaded, which is exactly the false alarm this watchdog exists
 * to avoid producing.
 */
const PARALLEL_STALL_FLOOR_MS = 120_000;
/**
 * How long to tolerate no progress, given the run's per-test deadline.
 *
 * A hung test fails itself at its own deadline, so exceeding that plus slack
 * means the coordinator is stuck on something no test owns.
 */
function stallThresholdMs(options: Parameters<typeof runTestFile>[1]): number {
  const perTest = options.timeout;
  if (perTest === 0) return 0;
  const base =
    typeof perTest === 'number' && Number.isFinite(perTest) && perTest > 0 ? perTest : 60_000;
  return Math.max(PARALLEL_STALL_FLOOR_MS, base + 60_000);
}

/**
 * Calculate the parallel test admission limit from the configured reactor pool
 * and an optional per-reactor override. There is intentionally no
 * system-independent cap.
 *
 */
function parallelTestConcurrency(reactorThreadCount: number): number {
  const configured = env.FINO_TEST_CONCURRENCY;
  const perReactor =
    configured === undefined ? DEFAULT_PARALLEL_GROUPS_PER_REACTOR : Number(configured);
  if (!Number.isSafeInteger(perReactor) || perReactor < 1) {
    throw new Error('FINO_TEST_CONCURRENCY must be a positive per-reactor integer');
  }
  const concurrency = reactorThreadCount * perReactor;
  if (!Number.isSafeInteger(concurrency)) {
    throw new Error('total parallel test concurrency exceeds the safe integer range');
  }
  return concurrency;
}

interface ParallelTestFile {
  display: string;
  specifier: string;
}

interface ParallelTestResult {
  file: ParallelTestFile;
  result: TestGroupResult;
}

interface ParallelFileCompletion extends TestFileCompletion {
  callError?: string;
  realmError?: string;
}

interface PreparedParallelTest {
  file: ParallelTestFile;
  registeredTests: TestFileRegistration['tests'];
  execute(
    index: number,
    note?: (stage: string, deadline?: number) => void,
  ): Promise<ParallelTestResult>;
  completion: Promise<ParallelFileCompletion>;
  completionReported: Promise<TestFileCompletion>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

function tapName(name: string): string {
  return name
    .replace(/\\/g, '\\\\')
    .replace(/#/g, '\\#')
    .replace(/[\r\n]/g, ' ');
}

async function prepareParallelFile(
  file: ParallelTestFile,
  options: Parameters<typeof runTestFile>[1],
  signal: AbortSignal,
): Promise<PreparedParallelTest> {
  const realm = new Realm<typeof runTestFile>({
    entry: 'internal:test-worker',
    // Everything the test Realm writes to stdout or stderr comes back through
    // the worker, so it can be written in serial order rather than live.
    overrides: ImportMap.inherit(virtualStdioRules()),
  });
  const completion = realm.run();
  const abort = () => realm.terminate({ force: true });
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const call = realm.call(file.specifier, options);
  const completionOutcome = completion.then(
    () => undefined,
    (error) => errorText(error),
  );
  const callOutcome = call.then(
    (result) => ({ result }),
    (error) => ({ error: errorText(error) }),
  );

  let registered = false;
  let canStart = true;
  let startFailure: string | undefined;
  let workerCompletion: TestFileCompletion | undefined;
  const { promise: completionReported, resolve: resolveCompletionReported } =
    Promise.withResolvers<TestFileCompletion>();
  const { promise: registration, resolve: resolveRegistration } =
    Promise.withResolvers<TestFileRegistration['tests']>();
  const finishRegistration = (tests: TestFileRegistration['tests'], startable: boolean) => {
    if (registered) return;
    registered = true;
    canStart = startable;
    resolveRegistration(tests);
  };
  const progressWaiters = new Map<number, (progress: TestGroupProgress) => void>();
  const resultWaiters = new Map<number, (result: TestGroupResult) => void>();
  const failPending = (error: string) => {
    for (const resolve of resultWaiters.values()) {
      resolve({
        output: [],
        diagnostics: [],
        tests: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        error,
      });
    }
    resultWaiters.clear();
  };
  const onMessage = (event: Event) => {
    const message = (event as MessageEvent).data as
      | TestFileRegistration
      | TestGroupCompletion
      | TestGroupProgress
      | TestFileCompletion
      | undefined;
    if (message?.kind === 'fino:test:registered') {
      finishRegistration(message.tests, true);
      return;
    }
    if (message?.kind === 'fino:test:complete') {
      workerCompletion = message;
      resolveCompletionReported(message);
      realm.port.postMessage({ kind: 'fino:test:complete-ack' } satisfies TestFileCompletionAck);
      return;
    }
    if (message?.kind === 'fino:test:progress') {
      progressWaiters.get(message.index)?.(message);
      return;
    }
    if (message?.kind !== 'fino:test:result') return;
    const resolve = resultWaiters.get(message.index);
    if (resolve === undefined) return;
    resultWaiters.delete(message.index);
    resolve(message.result);
  };
  realm.port.addEventListener('message', onMessage);
  realm.port.start();
  void callOutcome.then((outcome) => {
    if ('error' in outcome) {
      startFailure ??= outcome.error;
      finishRegistration([{ exclusive: false }], false);
      failPending(outcome.error);
    }
  });
  void completionOutcome.then((error) => {
    if (error !== undefined) {
      startFailure ??= error;
      finishRegistration([{ exclusive: false }], false);
      failPending(error);
    }
  });
  // A Realm that neither registers, fails, nor exits would hold the file loop
  // here for the life of the job. Terminating it turns that into one reported
  // failure; the outcome handlers above then supply the text.
  const registrationDeadline = workerResultDeadlineMs(options);
  if (registrationDeadline > 0) {
    const expiry = loopTimeout(registrationDeadline);
    expiry.unref();
    const arrived = await Promise.race([registration.then(() => true), expiry.then(() => false)]);
    if (!arrived) {
      startFailure ??= `${file.display} test Realm did not register within ${registrationDeadline}ms`;
      realm.terminate({ force: true });
      finishRegistration([{ exclusive: false }], false);
      failPending(startFailure);
    } else {
      expiry.cancel();
    }
  }
  const registeredTests = await registration;
  const fileCompletion = Promise.all([callOutcome, completionOutcome]).then(
    ([callResult, realmError]): ParallelFileCompletion => {
      signal.removeEventListener('abort', abort);
      realm.port.removeEventListener('message', onMessage);
      if (workerCompletion !== undefined) {
        return {
          ...workerCompletion,
          ...(realmError === undefined ? {} : { realmError }),
        };
      }
      return {
        ...('result' in callResult ? callResult.result : { callError: callResult.error }),
        ...(realmError === undefined ? {} : { realmError }),
      };
    },
  );

  return {
    file,
    registeredTests,
    completion: fileCompletion,
    completionReported,
    async execute(
      index: number,
      note?: (stage: string, deadline?: number) => void,
    ): Promise<ParallelTestResult> {
      note?.('start');
      if (!canStart) {
        // `canStart` only goes false from a handler that has already recorded
        // why. Awaiting the call and Realm outcomes here to re-derive the text
        // would block on a Realm that failed to load but has not exited, which
        // holds an admission slot and deadlocks any exclusive group behind it.
        const error = startFailure ?? `${file.display} stopped before test execution`;
        return {
          file,
          result: {
            output: [],
            diagnostics: [],
            tests: 0,
            passed: 0,
            failed: 0,
            skipped: 0,
            error,
          },
        };
      }
      const result = new Promise<TestGroupResult>((resolve) => {
        resultWaiters.set(index, resolve);
      });
      note?.('posted');
      realm.port.postMessage({ kind: 'fino:test:start', index } satisfies TestGroupStart);
      // The worker enforces each test's own deadline, but only while it is
      // running one. A Realm that wedges outside a test body — or a reply that
      // never arrives — would otherwise leave this await pending for the life
      // of the job, which is a stall with no test to blame it on.
      let deadline = workerResultDeadlineMs(options);
      let lastProgress = 'awaiting worker progress';
      let expiry: ReturnType<typeof loopTimeout> | undefined;
      let generation = 0;
      const { promise: expired, resolve: resolveExpired } = Promise.withResolvers<null>();
      const expire = (): void => resolveExpired(null);
      const arm = (stage: string, nextDeadline: number): void => {
        deadline = nextDeadline;
        lastProgress = stage;
        const token = ++generation;
        expiry?.cancel();
        expiry = undefined;
        note?.(stage, deadline);
        if (deadline <= 0) return;
        expiry = loopTimeout(deadline);
        expiry.unref();
        void expiry.then(() => {
          if (generation === token) expire();
        });
      };
      // Only actual test/hook transitions renew the lease. An unrelated timer
      // or console output cannot keep a hung test alive. Each operation carries
      // its own timeout, including a per-test override or explicit zero.
      progressWaiters.set(index, (progress) => {
        arm(progress.name, workerResultDeadlineMs({ timeout: progress.timeout }));
      });
      arm('awaiting worker progress', deadline);
      const settled = await Promise.race([result.then((value) => ({ value })), expired]);
      progressWaiters.delete(index);
      generation++;
      expiry?.cancel();
      if (settled === null) {
        resultWaiters.delete(index);
        // Groups within a file are chained, so a Realm that has stopped
        // responding would otherwise cost the full deadline once per remaining
        // group -- twelve groups is eighteen minutes of dead run. One missed
        // reply is enough to call the Realm lost: stop it and fail the rest
        // immediately.
        // Include the pool's own view. A Realm that stopped making progress is
        // either parked with nothing queued to wake it, or queued behind work
        // that never drains; `parkedWithNothingQueued` separates the two, and
        // nothing visible from TypeScript otherwise can.
        const pool = reactorPoolStats();
        const error =
          `${file.display} test Realm did not report progress for group ${index} within ${deadline}ms (last: ${lastProgress})` +
          (pool === null ? '' : `; reactor pool ${JSON.stringify(pool)}`);
        startFailure ??= error;
        canStart = false;
        failPending(error);
        realm.terminate({ force: true });
        return {
          file,
          result: {
            output: [],
            diagnostics: [],
            tests: 0,
            passed: 0,
            failed: 0,
            skipped: 0,
            error,
          },
        };
      }
      return { file, result: settled.value };
    },
  };
}

function printSyntheticFailure(
  write: ParallelLineWriter,
  index: number,
  name: string,
  label: string,
): void {
  write(`not ok ${index} - ${tapName(name)} ${label}`);
}

function isTapLine(line: string): boolean {
  // Whitespace-only lines are the indented separators after nested subtests;
  // commenting them out would make parallel TAP differ from serial TAP.
  return (
    /^\s*$/.test(line) || /^\s*(?:#|1\.\.|(?:not )?ok \d+)/.test(line) || /^\s*Bail out!/.test(line)
  );
}

/**
 * Write one buffered output record on its own descriptor. stderr is written as
 * it was produced. On stdout, a raw line is written as a TAP comment, so a test
 * that prints something shaped like TAP cannot corrupt the stream; the
 * runner's own records keep TAP lines, renumbering root points by `offset`.
 */
function writeOutputRecord(
  record: TestOutputRecord,
  offset: number,
  writers: ParallelWriters,
): void {
  if (record.fd === 2) {
    writers.stderr(record.text);
    return;
  }
  if (record.raw === true) {
    writers.stdout(/^\s*$/.test(record.text) ? record.text : `# ${record.text}`);
    return;
  }
  const match = /^(not )?ok (\d+)(\s+-\s.*)$/.exec(record.text);
  if (match === null) {
    writers.stdout(isTapLine(record.text) ? record.text : `# ${record.text}`);
    return;
  }
  writers.stdout(`${match[1] ?? ''}ok ${offset + Number(match[2])}${match[3]}`);
}

function printParallelResult(
  result: ParallelTestResult,
  offset: number,
  diagnostics: PreparedTestDiagnostic[],
  writers: ParallelWriters,
): number {
  const write = writers.stdout;
  for (const record of result.result.output) writeOutputRecord(record, offset, writers);
  let synthetic = 0;
  if (result.result.error !== undefined) {
    synthetic++;
    const label = 'failed to load or run';
    printSyntheticFailure(
      write,
      offset + result.result.tests + synthetic,
      result.file.display,
      label,
    );
    // Also emit the reason inline. The end-of-run failure details are the only
    // other place it appears, and a run that bails out never reaches them --
    // which is exactly the run whose reason matters most.
    for (const line of result.result.error.split('\n')) write(`# ${line}`);
    diagnostics.push({
      title: `${result.file.display} ${label}`,
      errors: [result.result.error.split('\n')],
      output: [],
    });
  }
  diagnostics.push(...result.result.diagnostics);
  return synthetic;
}

function printParallelFailureDetails(
  diagnostics: PreparedTestDiagnostic[],
  showOutput: ParallelShowOutputMode,
  write: ParallelLineWriter,
): void {
  if (diagnostics.length === 0) return;
  write('# Failure details');
  for (let index = 0; index < diagnostics.length; index++) {
    const diagnostic = diagnostics[index]!;
    write(`# ${index + 1}) ${diagnostic.title}`);
    if (diagnostic.errors.length > 0) {
      write('# Error:');
      for (const error of diagnostic.errors) {
        for (const line of error) write(`#   ${line}`);
      }
    }
    if (showOutput === 'failures') {
      const stdout = diagnostic.output.filter((entry) => entry.fd === 1);
      const stderr = diagnostic.output.filter((entry) => entry.fd === 2);
      if (stdout.length > 0) {
        write('# Captured stdout:');
        for (const entry of stdout) write(`#   ${entry.text}`);
      }
      if (stderr.length > 0) {
        write('# Captured stderr:');
        for (const entry of stderr) write(`#   ${entry.text}`);
      }
    }
    if (index < diagnostics.length - 1) write('#');
  }
}

/** A settled group's TAP name: its root point, or the load failure it reports. */
function parallelGroupName(result: ParallelTestResult): string {
  for (let index = result.result.output.length - 1; index >= 0; index--) {
    const match = /^(?:not )?ok \d+ - (.*)$/.exec(result.result.output[index]!.text);
    if (match !== null) return match[1]!.replace(/\s+# duration=.*$/, '');
  }
  return 'failed to load or run';
}

function parallelResultFailed(result: ParallelTestResult): boolean {
  return result.result.failed > 0 || result.result.error !== undefined;
}

function parallelResultPointCount(result: ParallelTestResult): number {
  return result.result.tests + (result.result.error === undefined ? 0 : 1);
}
/**
 * How long the coordinator tolerates no test/hook progress from a worker.
 *
 * Derived from the per-test deadline so a legitimately slow test is never cut
 * off by it, plus slack for the Realm's own setup and teardown. A run that
 * disables test deadlines disables this too — the caller has said it wants to
 * wait forever, and that should mean everywhere.
 */
/**
 * How often the stall watchdog wakes.
 *
 * It has to be short enough that a group past its deadline is abandoned before
 * the stall threshold is reached, or the run bails out on a condition it was
 * about to recover from on its own.
 */
function watchdogTickMs(options: Parameters<typeof runTestFile>[1]): number {
  const threshold = stallThresholdMs(options);
  const deadline = workerResultDeadlineMs(options);
  const bound = deadline > 0 ? Math.min(threshold, deadline) : threshold;
  return Math.max(1_000, Math.floor(bound / 8));
}
function workerResultDeadlineMs(options: Parameters<typeof runTestFile>[1]): number {
  const perTest = options.timeout;
  if (perTest === 0) return 0;
  const base =
    typeof perTest === 'number' && Number.isFinite(perTest) && perTest > 0 ? perTest : 60_000;
  return base + 30_000;
}
/**
 * Output a file's Realm wrote after its last group, delivered with the worker's
 * completion. A Realm that exits or fails without completing has none. The
 * wait is bounded by the worker deadline so one hung shutdown cannot hold back
 * every later file's output; that file's trailing output is then reported
 * missing rather than written late.
 */
async function trailingOutput(
  test: PreparedParallelTest,
  options: Parameters<typeof runTestFile>[1],
  writers: ParallelWriters,
): Promise<TestOutputRecord[]> {
  const deadlineMs = workerResultDeadlineMs(options);
  const expiry = deadlineMs > 0 ? loopTimeout(deadlineMs) : undefined;
  expiry?.unref();
  try {
    const output = await Promise.race([
      test.completionReported.then((completion) => completion.output ?? []),
      test.completion.then((): TestOutputRecord[] => []),
      ...(expiry === undefined ? [] : [expiry.then(() => null)]),
    ]);
    if (output !== null) return output;
    writers.stdout(
      `# ${tapName(test.file.display)} output after its last group was not collected: its Realm did not complete within ${deadlineMs}ms`,
    );
    return [];
  } finally {
    expiry?.cancel();
  }
}

/**
 * Write what reached the process's own stdout and stderr during a parallel
 * run: bytes that bypassed every test Realm's virtual output, such as output
 * from process Realms (which inherit the host descriptors) or from Realms a
 * test created. Its origin is unknown, so it follows the last group, on the
 * descriptor it was written to, under a header naming it unattributed.
 */
function writeUnattributedOutput(
  captured: { stdout: CapturedOutputStream; stderr: CapturedOutputStream },
  writers: ParallelWriters,
): void {
  for (const [name, stream, write] of [
    ['stdout', captured.stdout, writers.stdout],
    ['stderr', captured.stderr, writers.stderr],
  ] as const) {
    if (stream.text === '' && !stream.truncated) continue;
    write(
      `# ${name} not attributed to a test file (process Realms, Realms created by tests, or native writes):`,
    );
    const lines = stream.text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    for (const line of lines) {
      write(name === 'stderr' || /^\s*$/.test(line) ? line : `# ${line}`);
    }
    if (stream.truncated) write(`# ${name} not attributed to a test file was truncated`);
  }
}

/**
 * Version of the `fino test --json` stream's shape, carried by its summary
 * element. Version 1 was a single result object holding the TAP report as text.
 */
const TEST_JSON_SCHEMA_VERSION = 2;

/** The `--json` reporter: its array stream and the command's own summary fields. */
interface JsonReport {
  stream: JsonArrayStream;
  /** Inputs and effective options, copied into the summary element. */
  fields: Record<string, unknown>;
}

/** Run-level state the summary element reports. */
interface JsonRunState {
  ok: boolean;
  bailOut: boolean;
  error?: string;
  tests: number;
  passed: number;
  failed: number;
  skipped: number;
  loadFailures: { file: string; error: string }[];
  lifecycleErrors: string[];
  diagnostics: string[];
  durationMs: number;
}

function jsonSummary(report: JsonReport, state: JsonRunState): Record<string, unknown> {
  return {
    type: 'summary',
    schemaVersion: TEST_JSON_SCHEMA_VERSION,
    ...report.fields,
    ...state,
    error: state.error ?? null,
  };
}

/** A buffered output record as the --json reporter writes it. */
function jsonOutputRecord(record: { fd: number; text: string }): { fd: number; text: string } {
  return { fd: record.fd, text: record.text };
}

/**
 * Write one top-level group as a `group` element numbered after every point
 * already reported, and return how many synthetic failures it added (one for
 * a file that failed to load or run), as `printParallelResult` does for TAP.
 */
function writeJsonGroup(
  stream: JsonArrayStream,
  entry: ParallelTestResult,
  offset: number,
  showOutput: ParallelShowOutputMode,
): number {
  const { result } = entry;
  const failed = parallelResultFailed(entry);
  const diagnostics = result.diagnostics.map((diagnostic) => ({
    title: diagnostic.title,
    errors: diagnostic.errors,
    output: showOutput === 'never' ? [] : diagnostic.output.map(jsonOutputRecord),
  }));
  if (result.error !== undefined) {
    diagnostics.push({
      title: `${entry.file.display} failed to load or run`,
      errors: [result.error.split('\n')],
      output: [],
    });
  }
  stream.write({
    type: 'group',
    number: offset + 1,
    file: entry.file.display,
    name: parallelGroupName(entry),
    status: failed ? 'fail' : result.skipped > 0 && result.passed === 0 ? 'skip' : 'pass',
    tests: result.tests,
    passed: result.passed,
    failed: result.failed,
    skipped: result.skipped,
    cases: result.cases ?? [],
    diagnostics,
    output: result.output.filter((record) => record.tap !== true).map(jsonOutputRecord),
    error: result.error ?? null,
  });
  return result.error === undefined ? 0 : 1;
}

/** The --json counterpart of {@link writeUnattributedOutput}. */
function writeJsonUnattributedOutput(
  stream: JsonArrayStream,
  captured: { stdout: CapturedOutputStream; stderr: CapturedOutputStream },
): void {
  const output: { fd: number; text: string }[] = [];
  for (const [fd, { text }] of [
    [1, captured.stdout],
    [2, captured.stderr],
  ] as const) {
    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    for (const line of lines) output.push({ fd, text: line });
  }
  if (output.length === 0 && !captured.stdout.truncated && !captured.stderr.truncated) return;
  stream.write({
    type: 'output',
    file: null,
    output,
    truncated: captured.stdout.truncated || captured.stderr.truncated,
  });
}

/**
 * When a finished file's buffered output is written. `serial` holds it until
 * every earlier file has been written, so output does not depend on timing;
 * `completion` writes each file as one block as soon as its Realm completes.
 */
export type ReportOrder = 'serial' | 'completion';

/** One settled top-level group and the output position it claimed. */
interface ClaimedResult {
  claim: number;
  result: ParallelTestResult;
}

/** How {@link runFileRealms} admits work and where it writes. */
interface FileRealmRunOptions {
  /** Top-level groups that may execute at once; `1` is a serial run. */
  concurrency: number;
  /** When each file's output is written; never affects admission. */
  reportOrder: ReportOrder;
  /** Streams JSON elements instead of TAP (the `--json` reporter). */
  json?: JsonReport;
  /**
   * Whether this run owns the process's stdout and stderr. Only then does it
   * capture them at the process boundary; a run nested inside a test writes
   * through its Realm's own, possibly virtual, standard output instead.
   */
  ownsProcess: boolean;
}

/** stdout/stderr access for a run that does not capture the process descriptors. */
function uncapturedOutput(): ProcessOutputCapture {
  const empty = { text: '', truncated: false };
  return {
    writeStdoutLine: (line = '') => writeLine(1, line),
    writeStderrLine: (line = '') => writeLine(2, line),
    finish: () => Promise.resolve({ stdout: empty, stderr: empty }),
  };
}

/**
 * Run every file in its own test Realm and write one TAP stream. Serial and
 * parallel runs both use this, differing only in `concurrency`, so for the
 * same files and `reportOrder: 'serial'` they write the same output. Under
 * `reportOrder: 'completion'` each file is written as one contiguous block
 * when its Realm completes, with root points numbered in the order written.
 */
async function runFileRealms(
  files: ParallelTestFile[],
  options: Parameters<typeof runTestFile>[1],
  signal: AbortSignal,
  run: FileRealmRunOptions,
): Promise<void> {
  const { concurrency, json, reportOrder } = run;
  const showOutput = options.showOutput ?? 'failures';
  const holdsOutput = reportOrder === 'serial';
  const started = performance.now();
  const capture = run.ownsProcess ? captureProcessOutput() : uncapturedOutput();
  // Under --json, stdout carries only the JSON array; the runner's own lines
  // (stall reports, readiness traces, exit diagnostics) go into its summary.
  const runnerLines: string[] = [];
  const write =
    json === undefined ? capture.writeStdoutLine : (line: string) => void runnerLines.push(line);
  json?.stream.redirect(capture.writeStdoutLine);
  const loadFailures: { file: string; error: string }[] = [];
  const lifecycleErrors: string[] = [];
  const totals = {
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    diagnostics: [] as PreparedTestDiagnostic[],
  };
  // The run-level element that ends the --json array, on every exit path.
  const summary = (state: { ok: boolean; bailOut: boolean; error?: string }) =>
    jsonSummary(json!, {
      ...state,
      tests: totals.total,
      passed: totals.passed,
      failed: totals.failed,
      skipped: totals.skipped,
      loadFailures,
      lifecycleErrors,
      diagnostics: runnerLines,
      durationMs: performance.now() - started,
    });
  // Test output written to stderr stays on stderr, so stdout carries exactly
  // the serial TAP stream (and, under --json, exactly one JSON object).
  const writers: ParallelWriters = { stdout: write, stderr: capture.writeStderrLine };
  // Set once the watchdog exists; the finally block runs it on every exit path
  // so nothing is reported after a Bail out! or a thrown failure.
  let stopTimers = (): void => {};
  let traceReported = false;
  const reportReadinessTrace = (context: string): void => {
    if (traceReported) return;
    const trace = readinessTraceSnapshot();
    const snapshot = JSON.parse(trace);
    if (!snapshot.enabled) return;
    traceReported = true;
    write(`# readiness trace context: ${tapName(context)}`);
    write(`# readiness analysis: ${JSON.stringify(analyzeReadiness(snapshot))}`);
    write(`# readiness trace: ${trace}`);
  };
  try {
    // Claim order is serial order: files are claimed in discovery order and
    // each file's groups in registration order. Reporting in that order keeps
    // stdout line-for-line comparable with a serial run. The channel releases a
    // group's capacity when it settles, not when it is reported, so a held
    // result never delays admission, and the output order chosen here is the
    // only difference between the two report orders.
    const channel = new ConcurrentTaskChannel<ClaimedResult>(concurrency, {
      outputOrder: holdsOutput ? 'claim' : 'completion',
    });
    if (json === undefined) write('TAP version 13');
    // Which admitted groups are executing right now, when each was admitted,
    // and how to fail one from outside. A stalled run is one task that never
    // settles; naming it is the difference between "the run hung" and a file
    // to go look at.
    interface InFlightGroup {
      label: string;
      stage: string;
      startedAt: number;
      deadline: number;
      force: (result: ParallelTestResult) => void;
    }
    const inFlight = new Map<number, InFlightGroup>();
    // Every claimed group's label by claim index, and the groups that have
    // settled but are held behind an earlier unreported one.
    const claimedLabels: string[] = [];
    const buffered = new Map<number, HeldGroup>();
    let reported = 0;
    const blockedOutput = (): BlockedOutput | null => {
      if (!holdsOutput || buffered.size === 0 || reported >= claimedLabels.length) return null;
      const head = inFlight.get(reported);
      return {
        head: tapName(head === undefined ? claimedLabels[reported]! : head.label),
        stage: head === undefined ? 'awaiting admission' : tapName(head.stage),
        held: [...buffered.values()],
      };
    };
    const groupDeadline = workerResultDeadlineMs(options);
    // `execute()` arms its own deadline, but a deadline is only as good as the
    // timer behind it. Enforcing it a second time from the watchdog -- whose
    // timer is the one thing a stalled run proves still fires -- means a single
    // wedged group can no longer hold an exclusive barrier, and everything
    // queued behind it, for the life of the job.
    const sweepOverdueGroups = (): boolean => {
      let abandoned = false;
      const now = performance.now();
      for (const [index, group] of inFlight) {
        const waited = now - group.startedAt;
        const groupDeadline = group.deadline;
        // The operation is still inside its explicit lease (possibly infinite).
        // Do not let the global no-progress watchdog override that contract.
        if (groupDeadline <= 0 || waited < groupDeadline) watchdog.progress();
        if (groupDeadline <= 0) continue;
        if (waited < groupDeadline) continue;
        inFlight.delete(index);
        abandoned = true;
        write(
          `# abandoning ${group.label} after ${Math.round(waited)}ms in ${group.stage}; its own deadline did not fire`,
        );
        const pool = reactorPoolStats();
        if (pool !== null) write(`# reactor pool: ${JSON.stringify(pool)}`);
        reportReadinessTrace(group.label);
        group.force({
          file: { display: group.label, specifier: group.label },
          result: {
            output: [],
            diagnostics: [],
            tests: 0,
            passed: 0,
            failed: 0,
            skipped: 0,
            error: `${group.label} did not report within ${groupDeadline}ms (stage ${group.stage})`,
          },
        });
      }
      return abandoned;
    };
    const watchdog = startStallWatchdog({
      write,
      pending: () => [...pendingFiles.keys()],
      admission: () => channel.stats(),
      inFlight: () => [...inFlight.values()].map((group) => `${group.label} [${group.stage}]`),
      sweep: sweepOverdueGroups,
      blocked: blockedOutput,
      activeHandles: activeHandleCounts,
      bail: async () => {
        stopTimers();
        // Restoring the descriptors is synchronous; the JSON result written
        // next must reach the real stdout rather than the capture pipe.
        void capture.finish();
        try {
          json?.stream.close(summary({ ok: false, bailOut: true }));
        } finally {
          processExit(1);
        }
      },
      tickMs: watchdogTickMs(options),
      thresholdMs: stallThresholdMs(options),
    });
    const progress = watchdog.progress;
    const stopStallWatchdog = watchdog.stop;
    stopTimers = stopStallWatchdog;
    // Each file in discovery order, with the claim index of its last group, and
    // the file each claim belongs to. A file's trailing output is written after
    // its last group and before any later file's, once its Realm completes.
    interface FileOutput {
      test: PreparedParallelTest;
      lastClaim: number;
      /** Under completion order, the file's settled groups until it is written. */
      results: ParallelTestResult[];
    }
    const fileOutputs: FileOutput[] = [];
    const claimFiles: number[] = [];
    let trailingWritten = 0;
    // Output a file wrote outside any group: after its last group, or before
    // its first when nothing followed it.
    const writeFileOutput = (file: string, records: TestOutputRecord[]): void => {
      if (json === undefined) {
        for (const record of records) writeOutputRecord(record, 0, writers);
      } else if (records.length > 0) {
        json.stream.write({ type: 'output', file, output: records.map(jsonOutputRecord) });
      }
    };
    const writeTrailingThrough = async (fileIndex: number): Promise<void> => {
      while (trailingWritten <= fileIndex && trailingWritten < fileOutputs.length) {
        const { test } = fileOutputs[trailingWritten]!;
        trailingWritten++;
        writeFileOutput(test.file.display, await trailingOutput(test, options, writers));
        progress();
      }
    };
    // Write one top-level group, numbering its root point after every point
    // already written.
    const writeGroup = (entry: ParallelTestResult): void => {
      const points = parallelResultPointCount(entry);
      if (points !== 1) {
        write(
          `Bail out! ${tapName(entry.file.display)} emitted ${points} points for one admitted test group`,
        );
        throw new Error(`${entry.file.display} emitted an invalid top-level test result`);
      }
      if (parallelResultFailed(entry)) {
        reportReadinessTrace(entry.file.display);
      }
      const synthetic =
        json === undefined
          ? printParallelResult(entry, totals.total, totals.diagnostics, writers)
          : writeJsonGroup(json.stream, entry, totals.total, showOutput);
      if (entry.result.error !== undefined) {
        loadFailures.push({ file: entry.file.display, error: entry.result.error });
      }
      totals.total += entry.result.tests + synthetic;
      totals.passed += entry.result.passed;
      totals.failed += entry.result.failed + synthetic;
      totals.skipped += entry.result.skipped;
    };
    const reportInSerialOrder = async (): Promise<void> => {
      for await (const { claim, result } of channel) {
        const fileIndex = claimFiles[claim]!;
        await writeTrailingThrough(fileIndex - 1);
        buffered.delete(claim);
        reported++;
        writeGroup(result);
        if (fileOutputs[fileIndex]!.lastClaim === claim) await writeTrailingThrough(fileIndex);
      }
      await writeTrailingThrough(fileOutputs.length - 1);
    };
    const reportInCompletionOrder = async (): Promise<void> => {
      // A file's groups run one after another, so its results arrive in claim
      // order and its last claim settles last. The file is written once its
      // Realm completes and its trailing output is known; `written` keeps each
      // file's block contiguous when several complete together.
      let written = Promise.resolve();
      const files: Promise<void>[] = [];
      for await (const { claim, result } of channel) {
        reported++;
        const file = fileOutputs[claimFiles[claim]!]!;
        file.results.push(result);
        if (file.lastClaim !== claim) continue;
        files.push(
          trailingOutput(file.test, options, writers).then((trailing) => {
            written = written.then(() => {
              for (const entry of file.results.splice(0)) writeGroup(entry);
              writeFileOutput(file.test.file.display, trailing);
              progress();
            });
            return written;
          }),
        );
      }
      await Promise.all(files);
    };
    const output = (holdsOutput ? reportInSerialOrder() : reportInCompletionOrder()).then(
      () => totals,
    );

    const activeFiles = new Set<Promise<void>>();
    const pendingFiles = new Map<string, PreparedParallelTest>();
    const fileCompletions: Promise<void>[] = [];
    const taskCompletions: Promise<void>[] = [];
    let registeredTests = 0;
    for (const file of files) {
      while (activeFiles.size >= concurrency) await Promise.race(activeFiles);
      const test = await prepareParallelFile(file, options, signal);
      registeredTests += test.registeredTests.length;
      const fileIndex = fileOutputs.length;
      const fileOutput: FileOutput = { test, lastClaim: -1, results: [] };
      fileOutputs.push(fileOutput);
      let fileCompletion!: Promise<void>;
      fileCompletion = test.completion
        .then((completion) => {
          if (completion.shutdownError !== undefined) {
            lifecycleErrors.push(`${file.display} shutdown failed: ${completion.shutdownError}`);
          }
          if (completion.callError !== undefined) {
            lifecycleErrors.push(`${file.display} worker failed: ${completion.callError}`);
          }
          if (completion.realmError !== undefined) {
            lifecycleErrors.push(`${file.display} Realm shutdown failed: ${completion.realmError}`);
          }
        })
        .finally(() => activeFiles.delete(fileCompletion));
      activeFiles.add(fileCompletion);
      pendingFiles.set(file.display, test);
      void fileCompletion.finally(() => pendingFiles.delete(file.display));
      void test.completionReported.then((reported) => {
        // This timer also keeps the coordinator Realm alive until the worker's
        // final exit signal is delivered. A pending Promise alone does not keep
        // the event loop referenced, and the acknowledgement clears the
        // worker's own fallback timer before Realm.run() necessarily settles.
        const exitDiagnostic = loopTimeout(PARALLEL_REALM_EXIT_DIAGNOSTIC_MS);
        void exitDiagnostic.then(() => {
          if (!pendingFiles.has(file.display)) return;
          write(
            `# Waiting for ${tapName(file.display)} test Realm to exit; active handles at worker completion: ${reported.activeHandles ?? 'unavailable'}`,
          );
        });
        void fileCompletion.finally(() => exitDiagnostic.cancel());
      });
      fileCompletions.push(fileCompletion);

      let previous: Promise<void> | undefined;
      for (let index = 0; index < test.registeredTests.length; index++) {
        const { exclusive } = test.registeredTests[index]!;
        const { promise: settled, resolve: release } = Promise.withResolvers<void>();
        const ready = previous;
        previous = settled;
        const resolver = channel.claim();
        claimFiles[resolver.index] = fileIndex;
        fileOutput.lastClaim = resolver.index;
        const groupLabel = `${file.display} group ${index}${exclusive ? ' (exclusive)' : ''}`;
        claimedLabels[resolver.index] = groupLabel;
        const settle = (result: ParallelTestResult): void => {
          if (holdsOutput && resolver.index > reported) {
            buffered.set(resolver.index, {
              label: `${tapName(file.display)} > ${parallelGroupName(result)}`,
              failed: parallelResultFailed(result),
            });
          }
          resolver.resolve({ claim: resolver.index, result });
        };
        const task = (async () => {
          await resolver.schedule({ exclusive, ready });
          const { promise: forced, resolve: forceGroup } =
            Promise.withResolvers<ParallelTestResult>();
          const tracked: InFlightGroup = {
            label: groupLabel,
            stage: 'scheduled',
            startedAt: performance.now(),
            deadline: groupDeadline,
            force: forceGroup,
          };
          inFlight.set(resolver.index, tracked);
          try {
            settle(
              await Promise.race([
                test.execute(index, (stage, deadline) => {
                  tracked.stage = stage;
                  if (deadline !== undefined) {
                    tracked.startedAt = performance.now();
                    tracked.deadline = deadline;
                    watchdog.progress();
                  }
                }),
                forced,
              ]),
            );
          } catch (error) {
            settle({
              file: test.file,
              result: {
                output: [],
                diagnostics: [],
                tests: 0,
                passed: 0,
                failed: 0,
                skipped: 0,
                error: errorText(error),
              },
            });
          } finally {
            inFlight.delete(resolver.index);
            progress();
            release();
          }
        })();
        taskCompletions.push(task);
      }
    }
    channel.close();
    await Promise.all(taskCompletions);
    await output;
    // Past this point there is no test progress left to watch, and the wait
    // below has its own deadline. Leaving the watchdog armed would let it race
    // that deadline and report a legitimate slow shutdown as a stall.
    stopStallWatchdog();
    // Every group has reported by here; what is left is each worker Realm
    // shutting down. A Realm that never exits would otherwise hold the run
    // open forever with nothing left to report — the original shape of this
    // failure in CI, where the log ends after the last group and the job is
    // cancelled at its own timeout with an orphaned child behind it.
    const shutdownDeadline = stallThresholdMs(options);
    if (shutdownDeadline > 0) {
      const expiry = loopTimeout(shutdownDeadline);
      expiry.unref();
      const finished = await Promise.race([
        Promise.all(fileCompletions).then(() => true),
        expiry.then(() => false),
      ]);
      if (!finished) {
        for (const name of pendingFiles.keys()) {
          lifecycleErrors.push(`${name} test Realm did not exit within ${shutdownDeadline}ms`);
        }
      } else {
        expiry.cancel();
      }
    } else {
      await Promise.all(fileCompletions);
    }
    if (json === undefined) writeUnattributedOutput(await capture.finish(), writers);
    else writeJsonUnattributedOutput(json.stream, await capture.finish());
    stopStallWatchdog();
    if (json !== undefined) {
      const countChanged = totals.total !== registeredTests;
      if (countChanged) {
        write(`Bail out! registered ${registeredTests} test groups but emitted ${totals.total}`);
      }
      if (totals.failed > 0 || lifecycleErrors.length > 0) {
        reportReadinessTrace('parallel test completion');
      }
      const lifecycleFailed = lifecycleErrors.length > 0;
      json.stream.close(
        summary({
          ok: !countChanged && !lifecycleFailed && totals.failed === 0,
          bailOut: countChanged || lifecycleFailed,
        }),
      );
      if (countChanged)
        throw new Error('parallel test registration count changed during execution');
      if (lifecycleFailed) throw new Error('parallel test Realm lifecycle failed');
      if (totals.failed > 0) throw new Error(`${totals.failed} test(s) failed`);
      return;
    }
    if (totals.total !== registeredTests) {
      write(`Bail out! registered ${registeredTests} test groups but emitted ${totals.total}`);
      throw new Error('parallel test registration count changed during execution');
    }
    write(`1..${registeredTests}`);
    write('');
    write(`# tests ${totals.total}`);
    write(`# pass  ${totals.passed}`);
    if (totals.skipped > 0) write(`# skip  ${totals.skipped}`);
    write(`# time  ${formatDurationMs(performance.now() - started)}`);
    if (totals.failed > 0 || lifecycleErrors.length > 0) {
      reportReadinessTrace('parallel test completion');
    }
    if (totals.failed > 0) {
      write(`# fail  ${totals.failed}`);
      printParallelFailureDetails(totals.diagnostics, options.showOutput ?? 'failures', write);
    }
    if (lifecycleErrors.length > 0) {
      write('# Realm lifecycle errors');
      for (const error of lifecycleErrors) {
        for (const line of error.split('\n')) write(`# ${line}`);
      }
      write('Bail out! parallel test Realm lifecycle failed');
      throw new Error('parallel test Realm lifecycle failed');
    }
    if (totals.failed > 0) {
      throw new Error(`${totals.failed} test(s) failed`);
    }
  } catch (error) {
    // A fatal error still ends the --json array with a summary; a summary the
    // run already wrote makes this a no-op.
    json?.stream.close(summary({ ok: false, bailOut: false, error: errorText(error) }));
    throw error;
  } finally {
    stopTimers();
    await capture.finish();
  }
}
/**
 * Convert an expanded test file path into an importable module specifier.
 *
 * Absolute and cwd-relative paths become `file://` URLs; anything already
 * carrying a scheme (`file://`, `fino:`, `internal:`) passes through
 * unchanged so built-in modules can be named directly on the command line.
 */
function normalizeModuleSpecifier(path: string): string {
  if (path.startsWith('file://')) return path;
  if (path.startsWith('/')) return `file://${path}`;
  if (path.startsWith('./') || path.startsWith('../')) return `file://${cwd()}/${path}`;
  if (path.includes(':')) return path;
  return `file://${cwd()}/./${path}`;
}
/**
 * Whether a path follows the `*.test.ts` naming convention for test modules.
 *
 * Used after expansion to prefer test modules over helper files that happen
 * to live alongside them.
 */
function isTestModuleFile(path: string): boolean {
  return path.endsWith('.test.ts');
}

/**
 * Expand a single CLI argument into a sorted list of file paths to import.
 *
 * - If the argument contains `*`, `?`, or `{` it is treated as a glob
 *   pattern resolved against the current working directory.
 * - If the argument ends with `/` or has no file extension it is treated as
 *   a directory and expanded to every `.test.ts` file beneath it.
 * - Otherwise it is returned as-is, a single direct file path.
 *
 * Glob and directory expansions are sorted so run order is deterministic; a
 * pattern that matches nothing yields an empty list rather than throwing —
 * the command reports the error after all arguments are expanded.
 */
async function expandArg(arg: string): Promise<string[]> {
  const isGlob = arg.includes('*') || arg.includes('?') || arg.includes('{');
  const isDir = arg.endsWith('/') || !/\.[^/]+$/.test(arg);
  if (!isGlob && !isDir) {
    return [arg];
  }
  const fs = new DiskFileSystem();
  const pattern = isGlob ? arg : arg.replace(/\/$/, '') + '/**/*.test.ts';
  const base = cwd();
  const results: string[] = [];
  for await (const entry of fs.glob(pattern, {
    cwd: base,
    onlyFiles: true,
  })) {
    results.push(entry.path.toString());
  }
  results.sort();
  return results;
}
/**
 * The `test` subcommand mounted by the root Fino CLI.
 *
 * The command requires at least one positional path. Each argument is
 * expanded (directories to their `.test.ts` files, globs from the current
 * working directory, direct files as given); when the expanded set contains
 * any `.test.ts` module, non-test helper files that also matched are dropped
 * so directory and glob inputs only import real test modules. Every surviving
 * file is imported for its registration side effects, then the run is handed
 * to `run()` from `fino:test/test`.
 *
 * Options map straight onto the runner: `--filter` keeps only `describe()`
 * groups whose full path contains the given substring, `--show-output`
 * controls when captured console output is printed (`failures` — the
 * default — `always`, or `never`), and `--durations` appends
 * `duration=<time>` metadata to every TAP result line. Every file runs in its
 * own test Realm; `--parallel` runs those Realms concurrently with up to ten
 * executing top-level groups per reactor thread by default and one active group
 * per Realm. `FINO_TEST_CONCURRENCY` changes the number of groups admitted per
 * reactor. A settled group releases its slot immediately and emits as one
 * atomic TAP block once every earlier registered group has been reported, so
 * stdout and stderr are byte-for-byte those of a run without `--parallel`
 * apart from timings. `--report-order=completion` instead writes each file as
 * one contiguous block as soon as its Realm completes, numbering root points in
 * the order written; admission and execution are the same in both orders, and
 * the output is deliberately not byte-identical to a serial run.
 * `--ordered` is a deprecated alias for `--report-order=serial`.
 * `--coverage` enables native V8 precise coverage and writes
 * `coverage/coverage.json`; use the unambiguous inline form
 * `--coverage=<path>` for another artifact location.
 *
 * Output is TAP text streamed to stdout by default. Under `--json` (a `json`
 * writer) stdout is instead one JSON array streamed through
 * `internal:json-array-stream`: a `group` element per top-level group as it
 * is reported, in `--report-order`; `output` elements for output outside any
 * group; and a final `summary` element with `ok`, totals, inputs, effective
 * options, load failures, lifecycle errors, and the runner's own diagnostics.
 * Every exit path, including a stall bail-out and a fatal error before any test
 * runs, closes the array with a summary, so stdout always parses as JSON. The
 * shape is `TEST_JSON_SCHEMA_VERSION`; see the `fino test` guide.
 *
 * Throws if no files are supplied, if expansion matches no files, if
 * `--show-output` or `--report-order` is given an unrecognized value, or if
 * `--ordered` is combined with `--report-order=completion`. A failing run also throws,
 * so the CLI exits nonzero; in JSON mode the result object is written first,
 * with `ok: false`, so callers still receive the failure details.
 *
 * ```ts no_run
 * import test from 'fino:commands/test';
 *
 * // Everything under tests/, with per-test durations.
 * await test.parse(['--durations', 'tests/']);
 *
 * // Multiplex isolated test files across the process reactor pool.
 * await test.parse(['--parallel', 'tests/']);
 *
 * // Just the socket suites, showing console output even on success.
 * await test.parse(['--filter', 'socket', '--show-output', 'always', 'tests/net']);
 *
 * // Collect original-source coverage while running the same tests.
 * await test.parse(['--coverage=artifacts/socket.json', 'tests/net']);
 * ```
 */
/**
 * How long the runner waits, after every test has reported, for the Realm to
 * fall idle before it treats the remainder as a leak.
 */
const SHUTDOWN_GRACE_MS = 5_000;
/** How often the runner re-checks for idleness during that grace period. */
const SHUTDOWN_IDLE_CHECK_MS = 10;
/**
 * Fail the run if the Realm is still held open once the results are in.
 *
 * A test that leaks a descriptor watch, a timer, or a child process does not
 * fail — it finishes, reports `ok`, and then keeps the loop alive so the
 * process never exits. CI sees no failure at all, just a job cancelled at its
 * own timeout with nothing in the log after the last group. This turns that
 * into a diagnosis: which handle kinds are still registered, printed against
 * the run that leaked them.
 *
 * The watchdog timer is unreferenced, so it can only fire while something else
 * is holding the Realm open — exactly the condition worth reporting.
 *
 * Only applies when this command owns the process. `fino test` also runs
 * in-process, nested inside another run's tests, and there the live handles
 * belong to the caller — reporting them would be wrong and exiting would take
 * the caller down with us.
 */
async function reportLeakedHandles(
  ownsProcess: boolean,
  log: (line: string) => void,
): Promise<boolean> {
  if (!ownsProcess || !loopAlive()) return false;
  // The command is driven until it settles, so an unreferenced timer still
  // fires after every other handle has closed. Re-check liveness often: a run
  // whose last Realm is still tearing down when the results arrive should exit
  // as soon as it falls idle, not after the whole grace period.
  const deadline = performance.now() + SHUTDOWN_GRACE_MS;
  while (loopAlive()) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    const step = loopTimeout(Math.min(SHUTDOWN_IDLE_CHECK_MS, remaining));
    step.unref();
    await step;
  }
  if (!loopAlive()) return false;
  const counts = activeHandleCounts();
  const held = Object.entries(counts)
    .filter(([, value]) => (typeof value === 'number' ? value > 0 : value === true))
    .map(([name, value]) => `${name}=${String(value)}`);
  // console goes to the same stdout `exit()` flushes synchronously; a task
  // writer buffers separately and would lose the diagnostic on the way out.
  log(`# leaked handles: still alive ${SHUTDOWN_GRACE_MS}ms after the last test reported`);
  log(`# ${held.length > 0 ? held.join(' ') : 'no counted handles; V8 tasks or a wake source'}`);
  log('# exiting rather than hanging; find the test that did not clean up');
  return true;
}
const command = new Task({
  name: 'test',
  description: 'Run test files',
  outputMode: 'both',
  run: async function runTestCommand(
    input: {
      files?: unknown[];
      filter?: unknown;
      'show-output'?: unknown;
      durations?: unknown;
      parallel?: unknown;
      ordered?: unknown;
      'report-order'?: unknown;
      coverage?: unknown;
      timeout?: unknown;
    },
    ctx,
  ) {
    // `fino test` can be invoked from inside a test — the CLI's own suite does
    // it — and a nested run must not judge the outer run's handles as its own
    // leak, nor exit the process out from under it. A live loop is not the
    // signal: a bare script already has a wake-pipe read registered.
    // Under --json, stdout is one JSON array on every path: groups stream into
    // it as they are reported, and a summary element closes it, including
    // when the command fails before any test runs.
    const stream =
      ctx.writer.mode === 'json' ? new JsonArrayStream((line) => writeLine(1, line)) : undefined;
    try {
      const ownsProcess = !testRunActive();
      const testFiles = Array.isArray(input.files) ? input.files : [];
      const filter = typeof input.filter === 'string' ? input.filter : undefined;
      const showOutput =
        typeof input['show-output'] === 'string' ? input['show-output'] : 'failures';
      const durations = input.durations === true;
      const parallel = input.parallel === true;
      const requestedOrder = input['report-order'] ?? 'serial';
      if (requestedOrder !== 'serial' && requestedOrder !== 'completion') {
        throw new Error(
          `Invalid --report-order value "${String(requestedOrder)}" (expected serial or completion)`,
        );
      }
      if (input.ordered === true && requestedOrder !== 'serial') {
        throw new Error('--ordered is a deprecated alias for --report-order=serial');
      }
      const coveragePath = typeof input.coverage === 'string' ? input.coverage : undefined;
      const timeout = typeof input.timeout === 'number' ? input.timeout : undefined;
      if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 0)) {
        throw new Error(`Invalid --timeout value "${String(input.timeout)}" (expected ms >= 0)`);
      }
      if (showOutput !== 'failures' && showOutput !== 'always' && showOutput !== 'never') {
        throw new Error(
          `Invalid --show-output value "${showOutput}" (expected failures, always, or never)`,
        );
      }
      if (testFiles.length === 0) {
        throw new Error('fino test: no test files specified');
      }
      if (coveragePath !== undefined) await startCoverage(coveragePath);
      allowInternalForTests();
      const expandedFiles: string[] = [];
      for (const raw of testFiles) {
        const expanded = await expandArg(String(raw));
        expandedFiles.push(...expanded);
      }
      const importFiles = expandedFiles.some(isTestModuleFile)
        ? expandedFiles.filter(isTestModuleFile)
        : expandedFiles;
      if (importFiles.length === 0) {
        throw new Error(`fino test: no test files matched ${testFiles.map(String).join(', ')}`);
      }
      const runOptions =
        filter === undefined
          ? {
              showOutput,
              durations,
              timeout,
            }
          : {
              filter,
              showOutput,
              durations,
              timeout,
            };
      let output: unknown;
      const testFileList: ParallelTestFile[] = [];
      const seen = new Set<string>();
      for (const file of importFiles) {
        const specifier = normalizeModuleSpecifier(file);
        if (seen.has(specifier)) continue;
        seen.add(specifier);
        testFileList.push({
          display: file,
          specifier,
        });
      }
      // A failing run throws, and the leak check has to happen anyway: a test
      // that both fails and leaks would otherwise print its failure and then
      // hang forever on the leaked handle, since nothing after this point runs.
      const reportOrder: ReportOrder = requestedOrder;
      const json: JsonReport | undefined =
        stream === undefined
          ? undefined
          : {
              stream,
              fields: {
                command: 'test',
                files: testFiles.map(String),
                imported: importFiles,
                filter: filter ?? null,
                showOutput,
                durations,
                timeout: timeout ?? null,
                parallel,
                reportOrder,
                coverage: coveragePath ?? null,
              },
            };
      let runFailed = false;
      let runFailure: unknown;
      try {
        // A serial run is a parallel run with room for one group: the same
        // Realms, output buffering, and reporting points, so both modes write
        // identical output for the same files.
        const concurrency = parallel ? parallelTestConcurrency(configuredReactorThreadCount()) : 1;
        output = await runFileRealms(testFileList, runOptions, ctx.signal, {
          concurrency,
          reportOrder,
          ownsProcess,
          ...(json === undefined ? {} : { json }),
        });
      } catch (error) {
        runFailed = true;
        runFailure = error;
      }
      // Under --json the array is already closed; anything more goes to stderr.
      const log = json === undefined ? console.log : console.error;
      if (await reportLeakedHandles(ownsProcess, log)) {
        // Throwing would not help: whatever leaked still holds the loop open, so
        // the process would report the failure and then hang anyway. Exiting is
        // the only way to turn the leak into a result CI can see. Print why the
        // run failed first, because exiting skips the CLI's own error reporting.
        if (runFailed) log(`# ${errorText(runFailure)}`);
        processExit(1);
      }
      if (runFailed) throw runFailure;
      return output;
    } catch (error) {
      stream?.close({
        type: 'summary',
        schemaVersion: TEST_JSON_SCHEMA_VERSION,
        command: 'test',
        ok: false,
        bailOut: false,
        error: errorText(error),
        tests: 0,
        passed: 0,
        failed: 0,
        skipped: 0,
        loadFailures: [],
        lifecycleErrors: [],
        diagnostics: [],
      });
      throw error;
    }
  },
  cli: {
    options: [
      {
        flags: '--filter',
        type: 'string',
        description: 'Run only describe groups whose full path contains the filter text',
      },
      {
        flags: '--show-output',
        type: 'string',
        description: 'Show captured console output: failures, always, or never',
      },
      {
        flags: '--durations',
        type: 'boolean',
        description: 'Annotate TAP result lines with duration metadata',
      },
      {
        flags: '--parallel',
        type: 'boolean',
        description: 'Run test files in isolated concurrent Realms',
      },
      {
        flags: '--report-order',
        type: 'string',
        description:
          'When finished files are written: serial (default, identical in every mode) or completion',
      },
      {
        flags: '--ordered',
        type: 'boolean',
        description: 'Deprecated alias for --report-order=serial',
      },
      {
        flags: '--timeout',
        type: 'number',
        description: 'Per-test deadline in ms (default 60000; 0 waits forever)',
      },
      {
        flags: '--coverage',
        type: 'string',
        implicitValue: 'coverage/coverage.json',
        description: 'Collect native V8 coverage; use --coverage=<path> for a custom JSON artifact',
      },
    ],
    positionals: [
      {
        name: 'files',
        type: 'string',
        multiple: true,
        required: true,
        description: 'Test files to import and run',
      },
    ],
  },
});
export { command as default };
