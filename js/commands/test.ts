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
 * as given. Each matched module is dynamically imported — `describe()` and
 * `it()` calls at module top level register tests as a side effect — and
 * then execution is delegated to `run()` from `fino:test/test`, which emits
 * TAP output. With `--parallel`, each file runs in an isolated Realm and
 * returns a structured result whose top-level entries are merged into the
 * ordinary root TAP document. Top-level group execution defaults to ten
 * groups per configured reactor thread. `FINO_TEST_CONCURRENCY` changes that
 * per-reactor multiplier. At most one group executes per file Realm. A
 * completed file admits the next file Realm into the bounded live window.
 *
 * Parallel output remains TAP 13 and is ordered exactly like serial
 * execution: each top-level group emits atomically in registration order
 * (files in discovery order, groups in declaration order), so test point
 * numbers, nested subtests, and the plan match a serial run. Execution stays
 * concurrent; a group that finishes before an earlier one is buffered until
 * its predecessors have been reported, and a comment names the group being
 * waited on while later results are held back.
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
import { Realm } from 'fino:realm';
import { allowInternalForTests } from 'internal:loader-hooks';
import { startCoverage } from 'internal:coverage';
import { formatDurationMs } from 'internal:duration';
import { ConcurrentTaskChannel } from 'internal:concurrent-task-channel';
import { captureProcessOutput } from 'internal:runtime/output-capture';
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

function printParallelResult(
  result: ParallelTestResult,
  offset: number,
  diagnostics: PreparedTestDiagnostic[],
  write: ParallelLineWriter,
): number {
  for (const record of result.result.output) {
    const match = /^(not )?ok (\d+)(\s+-\s.*)$/.exec(record.text);
    if (match === null) {
      write(isTapLine(record.text) ? record.text : `# ${record.text}`);
      continue;
    }
    write(`${match[1] ?? ''}ok ${offset + Number(match[2])}${match[3]}`);
  }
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

function parallelResultFailed(result: ParallelTestResult): boolean {
  return result.result.failed > 0 || result.result.error !== undefined;
}

/** The earliest unreported group and the settled results held behind it. */
interface BlockedOutput {
  head: string;
  stage: string;
  waiting: string[];
}

/** Longest gap between reports while ordered output is blocked. */
const BLOCKED_OUTPUT_REPORT_MAX_MS = 10_000;
/** Shortest gap, so a tiny `--timeout` cannot turn this into a flood. */
const BLOCKED_OUTPUT_REPORT_MIN_MS = 250;

/**
 * How long ordered output may stay blocked before the run says why.
 *
 * A quarter of the per-test deadline means a hung head group is named several
 * times before it fails on that deadline, rather than the run going quiet.
 */
function blockedOutputReportMs(options: Parameters<typeof runTestFile>[1]): number {
  const perTest = options.timeout;
  if (perTest === 0) return BLOCKED_OUTPUT_REPORT_MAX_MS;
  const base =
    typeof perTest === 'number' && Number.isFinite(perTest) && perTest > 0 ? perTest : 60_000;
  return Math.min(
    BLOCKED_OUTPUT_REPORT_MAX_MS,
    Math.max(BLOCKED_OUTPUT_REPORT_MIN_MS, Math.floor(base / 4)),
  );
}

/**
 * Name the group holding back ordered output while later results wait.
 *
 * Reporting in serial order buffers every group that finishes before an
 * earlier one. Without this, a slow or hung first group makes a run that has
 * already produced failures look idle until that group's deadline. Reports are
 * TAP comments, so they never affect the point numbering or plan. The timer is
 * unreferenced and cannot keep the Realm alive by itself.
 */
function startBlockedOutputReporter(
  write: ParallelLineWriter,
  blocked: () => BlockedOutput | null,
  reportedCount: () => number,
  intervalMs: number,
): () => void {
  let stopped = false;
  let armed: ReturnType<typeof loopTimeout> | null = null;
  let head = reportedCount();
  let headSince = performance.now();
  const arm = (): void => {
    if (stopped) return;
    const timer = loopTimeout(intervalMs);
    timer.unref();
    armed = timer;
    void timer.then(() => {
      if (stopped) return;
      const now = performance.now();
      if (reportedCount() !== head) {
        head = reportedCount();
        headSince = now;
      }
      const held = blocked();
      if (held !== null && now - headSince >= intervalMs) {
        const failing = held.waiting.filter((entry) => entry.startsWith('not ok')).length;
        write(
          `# waiting ${formatDurationMs(now - headSince)} for ${tapName(held.head)} [${held.stage}] before reporting ${held.waiting.length} finished group(s)${failing > 0 ? `, ${failing} failing` : ''}`,
        );
      }
      arm();
    });
  };
  arm();
  return (): void => {
    stopped = true;
    armed?.cancel();
    armed = null;
  };
}

function parallelResultPointCount(result: ParallelTestResult): number {
  return result.result.tests + (result.result.error === undefined ? 0 : 1);
}

/**
 * Fail the run if the parallel coordinator makes no progress.
 *
 * A hung test fails itself against its own deadline, so a coordinator that
 * stops advancing is stuck on something no test owns — most often a worker
 * Realm whose loop never drains, which leaves an orphaned child and a CI job
 * that gets cancelled at its own timeout with nothing after the last group.
 *
 * The watchdog timer is unreferenced, so it cannot keep the Realm alive by
 * itself; it only fires while something else is holding the run open.
 */
function startStallWatchdog(
  write: (text: string) => void,
  pending: () => string[],
  admission: () => unknown,
  inFlight: () => string[],
  sweep: () => boolean,
  tickMs: number,
  thresholdMs: number,
  blocked: () => BlockedOutput | null = () => null,
): { progress: () => void; stop: () => void } {
  if (thresholdMs <= 0) return { progress: () => {}, stop: () => {} };
  let last = performance.now();
  let stopped = false;
  let armed: ReturnType<typeof loopTimeout> | null = null;
  const arm = (): void => {
    if (stopped) return;
    const timer = loopTimeout(tickMs);
    timer.unref();
    armed = timer;
    void timer.then(() => {
      if (stopped) return;
      // Abandoning a group is progress: it releases an admission slot and
      // unblocks whatever was queued behind it. Bailing out in the same tick
      // would report a stall the run was about to recover from on its own.
      if (sweep()) {
        last = performance.now();
        arm();
        return;
      }
      if (performance.now() - last < thresholdMs) {
        arm();
        return;
      }
      const waiting = pending();
      write(
        `Bail out! no test progress for ${Math.round(thresholdMs / 1000)}s; the run is stalled`,
      );
      write(`# still pending: ${waiting.length > 0 ? waiting.join(', ') : '(none reported)'}`);
      const executing = inFlight();
      write(`# in flight: ${executing.length > 0 ? executing.join(', ') : '(none)'}`);
      write(`# admission: ${JSON.stringify(admission())}`);
      // Bailing out skips everything still buffered behind the head, so name
      // it here or a failure that already finished would never surface.
      const held = blocked();
      if (held !== null) {
        write(`# reporting blocked on: ${tapName(held.head)} [${held.stage}]`);
        write(`# finished but unreported: ${held.waiting.map(tapName).join(', ')}`);
      }
      write(`# active handles: ${JSON.stringify(activeHandleCounts())}`);
      processExit(1);
    });
  };
  arm();
  return {
    progress: (): void => {
      last = performance.now();
    },
    stop: (): void => {
      stopped = true;
      armed?.cancel();
      armed = null;
    },
  };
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
async function runParallelTests(
  files: ParallelTestFile[],
  options: Parameters<typeof runTestFile>[1],
  signal: AbortSignal,
  sink?: (line: string) => void,
): Promise<void> {
  const started = performance.now();
  const capture = captureProcessOutput();
  const write = sink ?? capture.writeStdoutLine;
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
    const concurrency = parallelTestConcurrency(configuredReactorThreadCount());
    // Claim order is serial order: files are claimed in discovery order and
    // each file's groups in registration order. Reporting in that order is what
    // keeps the merged stream byte-for-byte comparable with a serial run.
    const channel = new ConcurrentTaskChannel<ParallelTestResult>(concurrency, {
      outputOrder: 'claim',
    });
    write('TAP version 13');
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
    const buffered = new Map<number, ParallelTestResult>();
    let reported = 0;
    const blockedOutput = (): BlockedOutput | null => {
      if (buffered.size === 0 || reported >= claimedLabels.length) return null;
      const head = inFlight.get(reported);
      return {
        head: head === undefined ? claimedLabels[reported]! : head.label,
        stage: head === undefined ? 'awaiting admission' : head.stage,
        waiting: [...buffered.values()].map(
          (entry) => `${parallelResultFailed(entry) ? 'not ok' : 'ok'} ${entry.file.display}`,
        ),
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
    const watchdog = startStallWatchdog(
      write,
      () => [...pendingFiles.keys()],
      () => channel.stats(),
      () => [...inFlight.values()].map((group) => `${group.label} [${group.stage}]`),
      sweepOverdueGroups,
      watchdogTickMs(options),
      stallThresholdMs(options),
      blockedOutput,
    );
    const stopWaitReporter = startBlockedOutputReporter(
      write,
      blockedOutput,
      () => reported,
      blockedOutputReportMs(options),
    );
    const progress = watchdog.progress;
    const stopStallWatchdog = watchdog.stop;
    const output = (async () => {
      let total = 0;
      let passed = 0;
      let failed = 0;
      let skipped = 0;
      const diagnostics: PreparedTestDiagnostic[] = [];
      for await (const entry of channel) {
        const points = parallelResultPointCount(entry);
        if (points !== 1) {
          write(
            `Bail out! ${tapName(entry.file.display)} emitted ${points} points for one admitted test group`,
          );
          throw new Error(`${entry.file.display} emitted an invalid top-level test result`);
        }
        buffered.delete(reported);
        reported++;
        if (parallelResultFailed(entry)) {
          reportReadinessTrace(entry.file.display);
        }
        const synthetic = printParallelResult(entry, total, diagnostics, write);
        total += entry.result.tests + synthetic;
        passed += entry.result.passed;
        failed += entry.result.failed + synthetic;
        skipped += entry.result.skipped;
      }
      return { total, passed, failed, skipped, diagnostics };
    })();

    const activeFiles = new Set<Promise<void>>();
    const pendingFiles = new Map<string, PreparedParallelTest>();
    const fileCompletions: Promise<void>[] = [];
    const taskCompletions: Promise<void>[] = [];
    const lifecycleErrors: string[] = [];
    let registeredTests = 0;
    for (const file of files) {
      while (activeFiles.size >= concurrency) await Promise.race(activeFiles);
      const test = await prepareParallelFile(file, options, signal);
      registeredTests += test.registeredTests.length;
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
        const groupLabel = `${file.display} group ${index}${exclusive ? ' (exclusive)' : ''}`;
        claimedLabels[resolver.index] = groupLabel;
        const settle = (result: ParallelTestResult): void => {
          if (resolver.index > reported) buffered.set(resolver.index, result);
          resolver.resolve(result);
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
    const totals = await output;
    stopWaitReporter();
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
    await capture.finish();
    stopStallWatchdog();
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
  } finally {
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
 * `duration=<time>` metadata to every TAP result line. `--parallel` runs one
 * isolated Realm per file with up to ten executing top-level groups per reactor
 * thread by default and one active group per Realm. `FINO_TEST_CONCURRENCY`
 * changes the number of groups admitted per reactor. A settled group releases its slot
 * immediately and emits as one atomic TAP block once every earlier registered
 * group has been reported, so the TAP stream is in the same order as a serial
 * run. `--ordered` is accepted for compatibility and changes nothing.
 * `--coverage` enables native V8 precise coverage and writes
 * `coverage/coverage.json`; use the unambiguous inline form
 * `--coverage=<path>` for another artifact location.
 *
 * Output is TAP text streamed to stdout by default. When invoked with a `json`
 * writer (for example `fino test --json ...`) the TAP report is collected
 * instead, so stdout carries exactly one JSON object describing the run: the
 * raw inputs, the imported files, the effective options, `ok`, and the
 * complete TAP report as `output`.
 *
 * Throws if no files are supplied, if expansion matches no files, or if
 * `--show-output` is given an unrecognized value. A failing run also throws,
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
 * *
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
/**
 * Import one test module under a deadline.
 *
 * A module whose top level never settles would otherwise hold a serial run
 * open for the life of the job with no test to blame it on. The import cannot
 * be cancelled, so the only useful outcome is to name the file and exit; the
 * message goes to `console.log` because `exit()` flushes stdout while the
 * command writer buffers separately.
 */
async function importWithin(specifier: string, display: string, deadlineMs: number): Promise<void> {
  if (deadlineMs <= 0) {
    await import(specifier);
    return;
  }
  const expiry = loopTimeout(deadlineMs);
  expiry.unref();
  let loaded: boolean;
  try {
    loaded = await Promise.race([import(specifier).then(() => true), expiry.then(() => false)]);
  } finally {
    expiry.cancel();
  }
  if (!loaded) {
    console.log(`Bail out! ${tapName(display)} did not finish loading within ${deadlineMs}ms`);
    console.log(`# active handles: ${JSON.stringify(activeHandleCounts())}`);
    processExit(1);
  }
}

/**
 * Import every file for a serial run, recording a file that fails to load as a
 * failed root test named exactly as the parallel runner names it.
 *
 * One broken file must neither stop its siblings from running nor vanish from
 * the report, and both modes must produce the same plan and counts. `throw
 * undefined` is legal, so the failure is kept apart from its value.
 */
async function importSerialFiles(files: readonly string[], deadlineMs: number): Promise<void> {
  const { test } = await import('fino:test/test');
  for (const file of files) {
    let failed = false;
    let reason: unknown;
    try {
      await importWithin(normalizeModuleSpecifier(file), file, deadlineMs);
    } catch (error) {
      failed = true;
      reason = error;
    }
    if (!failed) continue;
    test(`${file} failed to load or run`, () => {
      throw reason ?? new Error(`${file} failed without an error value`);
    });
  }
}
async function reportLeakedHandles(ownsProcess: boolean): Promise<boolean> {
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
  console.log(`# leaked handles: still alive ${SHUTDOWN_GRACE_MS}ms after the last test reported`);
  console.log(
    `# ${held.length > 0 ? held.join(' ') : 'no counted handles; V8 tasks or a wake source'}`,
  );
  console.log('# exiting rather than hanging; find the test that did not clean up');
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
      coverage?: unknown;
      timeout?: unknown;
    },
    ctx,
  ) {
    // `fino test` can be invoked from inside a test — the CLI's own suite does
    // it — and a nested run must not judge the outer run's handles as its own
    // leak, nor exit the process out from under it. A live loop is not the
    // signal: a bare script already has a wake-pipe read registered.
    const ownsProcess = !testRunActive();
    const testFiles = Array.isArray(input.files) ? input.files : [];
    const filter = typeof input.filter === 'string' ? input.filter : undefined;
    const showOutput = typeof input['show-output'] === 'string' ? input['show-output'] : 'failures';
    const durations = input.durations === true;
    const parallel = input.parallel === true;
    // Parallel output is always in serial order. `--ordered` is still accepted
    // so existing invocations keep working; it no longer changes anything.
    const ordered = parallel;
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
    const parallelFiles: ParallelTestFile[] = [];
    if (parallel) {
      const seen = new Set<string>();
      for (const file of importFiles) {
        const specifier = normalizeModuleSpecifier(file);
        if (seen.has(specifier)) continue;
        seen.add(specifier);
        parallelFiles.push({
          display: file,
          specifier,
        });
      }
    }
    // A failing run throws, and the leak check has to happen anyway: a test
    // that both fails and leaks would otherwise print its failure and then
    // hang forever on the leaked handle, since nothing after this point runs.
    // In JSON mode stdout belongs to the single result object, so the TAP
    // report is collected here and returned as `output` instead of printed.
    const json = ctx.writer.mode === 'json';
    const lines: string[] = [];
    const sink = json ? (line: string) => void lines.push(line) : undefined;
    let runFailed = false;
    let runFailure: unknown;
    try {
      if (parallel) {
        output = await runParallelTests(parallelFiles, runOptions, ctx.signal, sink);
      } else {
        await importSerialFiles(importFiles, workerResultDeadlineMs(runOptions));
        const { run } = await import('fino:test/test');
        output = await run(sink ? { ...runOptions, write: sink } : runOptions);
      }
    } catch (error) {
      runFailed = true;
      runFailure = error;
    }
    if (await reportLeakedHandles(ownsProcess)) {
      // Throwing would not help: whatever leaked still holds the loop open, so
      // the process would report the failure and then hang anyway. Exiting is
      // the only way to turn the leak into a result CI can see. Print why the
      // run failed first, because exiting skips the CLI's own error reporting.
      if (runFailed) console.log(`# ${errorText(runFailure)}`);
      processExit(1);
    }
    if (json) {
      const result = {
        command: 'test',
        ok: !runFailed,
        files: testFiles.map(String),
        imported: importFiles,
        filter,
        showOutput,
        durations,
        timeout,
        parallel,
        ordered,
        coverage: coveragePath,
        output: lines.join('\n'),
      };
      // Write the result before failing, so callers see the report and the CLI
      // still exits nonzero.
      await ctx.writer.writeJson(result);
      if (runFailed) throw runFailure;
      return result;
    }
    if (runFailed) throw runFailure;
    return output;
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
        flags: '--ordered',
        type: 'boolean',
        description: 'Accepted for compatibility; parallel output is always in serial order',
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
