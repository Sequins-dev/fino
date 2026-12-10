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
 * completed, before any later file's groups. Realms a test creates inherit
 * its virtual output and forward their writes to it, so they are attributed
 * too. Only native writes that bypass the standard-output family (an FFI
 * `write(1, ...)`) are caught at the process boundary and written after the
 * last group, marked as unattributed.
 *
 * Every wait is bounded by a deadline derived from the per-test timeout --
 * hooks, shutdown hooks and the child Realms they wait for, completion
 * acknowledgement, the leak grace, file teardown, Realm exit, and output
 * capture -- and a missed deadline forces cleanup and fails the file rather
 * than hanging the run. Handles a file leaves open are reported and fail the
 * run in both modes. Under `--json` the array is closed on every path,
 * including SIGINT, SIGTERM, and invalid options.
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
import { pathToFileUrl } from '../file/path.ts';
import { Task } from '../task.ts';
import { DiskFileSystem } from 'fino:file';
import { Realm } from 'fino:realm';
import { JsonArrayStream } from 'internal:json-array-stream';
import { allowInternalForTests } from 'internal:loader-hooks';
import { mintEntryToken } from 'internal:realm-native';
import { startCoverage } from 'internal:coverage';
import { formatDurationMs } from 'internal:duration';
import { ConcurrentTaskChannel } from 'internal:concurrent-task-channel';
import {
  captureProcessOutput,
  type CapturedOutputStream,
  type ProcessOutputCapture,
} from 'internal:runtime/output-capture';
import { writeLine } from 'internal:runtime/libc';
import {
  _activeHandleCounts as activeHandleCounts,
  alive as loopAlive,
  removeSignal as loopRemoveSignal,
  signal as loopSignal,
  timeout as loopTimeout,
} from 'internal:runtime/loop';
import { configuredReactorThreadCount } from 'internal:scheduler/readiness';
import type runTestFile from '../internal/test-worker.ts';
import { COMPLETION_ACK_TIMEOUT_MS, leakGraceMs } from 'internal:test-worker';
import { _runActive as testRunActive } from '../test/test.ts';
import { reactorPoolStats, readinessTraceSnapshot } from 'internal:scheduler-native';
import { analyzeReadiness } from 'internal:scheduler/readiness-analysis';
import {
  startStallWatchdog,
  tapComment,
  tapName,
  type BlockedOutput,
  type HeldGroup,
} from 'internal:test-ordering';
import type {
  TestFileCompletion,
  TestFileCompletionAck,
  TestFileFinalOutput,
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
  /** The Realm's exit, with whatever its worker reported. */
  completion: Promise<ParallelFileCompletion>;
  completionReported: Promise<TestFileCompletion>;
  /**
   * Everything the worker wrote after its last group, and any handles it
   * leaked, once it has finished; `null` when it stopped without reporting.
   */
  finished: Promise<FileFinish | null>;
  /** Settles when the worker has returned or its Realm has exited. */
  settled: Promise<void>;
  /** Mark the file's Realm lost, fail remaining groups, and stop it now. */
  abandon(error: string): void;
  /** Stop the file's Realm now. */
  terminate(): void;
}

interface FileFinish {
  output: TestOutputRecord[];
  leakedHandles?: string[];
}

function errorText(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

async function prepareParallelFile(
  file: ParallelTestFile,
  options: Parameters<typeof runTestFile>[1],
  signal: AbortSignal,
): Promise<PreparedParallelTest> {
  const realm = new Realm<typeof runTestFile>({
    entry: 'internal:test-worker',
    // The test-worker recipe also gives the Realm virtual standard output
    // (`virtualStdioRules()`, built in Rust): everything it writes to stdout
    // or stderr comes back through the worker, so it can be written in serial
    // order rather than live.
    entryToken: mintEntryToken('test-worker'),
  });
  const completion = realm.run();
  const abort = () => realm.terminate({ force: true });
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const call = realm.call(file.specifier, options, file.display);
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
  const { promise: finished, resolve: resolveFinished } =
    Promise.withResolvers<FileFinish | null>();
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
      | TestFileFinalOutput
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
    if (message?.kind === 'fino:test:output') {
      if (message.shutdownError !== undefined) {
        workerCompletion = {
          ...(workerCompletion ?? { kind: 'fino:test:complete' }),
          shutdownError:
            workerCompletion?.shutdownError === undefined
              ? message.shutdownError
              : `${workerCompletion.shutdownError}\n${message.shutdownError}`,
        };
      }
      resolveFinished({
        output: [...(workerCompletion?.output ?? []), ...message.output],
        ...(message.leakedHandles === undefined ? {} : { leakedHandles: message.leakedHandles }),
      });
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
  // A worker that returns or a Realm that exits without the final output
  // message has nothing more to say; the final message, when sent, precedes
  // the call result on the same port.
  void callOutcome.then(() => resolveFinished(null));
  void completionOutcome.then(() => resolveFinished(null));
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

  const abandon = (error: string): void => {
    startFailure ??= error;
    canStart = false;
    failPending(error);
    realm.terminate({ force: true });
  };

  return {
    file,
    registeredTests,
    completion: fileCompletion,
    completionReported,
    finished,
    settled: Promise.race([callOutcome, completionOutcome]).then(() => undefined),
    abandon,
    terminate: () => realm.terminate({ force: true }),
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
        abandon(error);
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

/**
 * Write one buffered output record on its own descriptor. stderr is written as
 * it was produced. On stdout only the runner's own TAP records (`tap: true`)
 * are written as TAP, renumbering root points by `offset`; everything a test
 * wrote -- console output included -- becomes a TAP comment, so output shaped
 * like `not ok`, a plan, or `Bail out!` cannot corrupt the stream.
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
  if (record.tap !== true) {
    if (/^\s*$/.test(record.text)) writers.stdout(record.text);
    else for (const line of tapComment('# ', record.text)) writers.stdout(line);
    return;
  }
  const match = /^(not )?ok (\d+)(\s+-\s.*)$/.exec(record.text);
  if (match === null) {
    writers.stdout(record.text);
    return;
  }
  writers.stdout(`${match[1] ?? ''}ok ${offset + Number(match[2])}${match[3]}`);
}

/**
 * Write a run of buffered output records. Records a test wrote after its own
 * group finished -- from a timer or a promise it left behind -- carry that
 * group's name as `origin`; each run of them is introduced, on its own
 * descriptor, by a comment naming it, so late output is attributed without
 * moving it out of order or adding anything to the other descriptor.
 */
function writeOutputRecords(
  records: readonly TestOutputRecord[],
  offset: number,
  writers: ParallelWriters,
): void {
  const origins: Record<number, string | undefined> = {};
  for (const record of records) {
    if (record.origin !== origins[record.fd]) {
      origins[record.fd] = record.origin;
      if (record.origin !== undefined) {
        const write = record.fd === 2 ? writers.stderr : writers.stdout;
        write(`# output from ${tapName(record.origin)} after it finished:`);
      }
    }
    writeOutputRecord(record, offset, writers);
  }
}

function printParallelResult(
  result: ParallelTestResult,
  offset: number,
  diagnostics: PreparedTestDiagnostic[],
  writers: ParallelWriters,
): number {
  const write = writers.stdout;
  writeOutputRecords(result.result.output, offset, writers);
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
    for (const line of tapComment('# ', result.result.error)) write(line);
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
    write(`# ${index + 1}) ${tapName(diagnostic.title)}`);
    if (diagnostic.errors.length > 0) {
      write('# Error:');
      for (const error of diagnostic.errors) {
        for (const text of error) for (const line of tapComment('#   ', text)) write(line);
      }
    }
    if (showOutput === 'failures') {
      const stdout = diagnostic.output.filter((entry) => entry.fd === 1);
      const stderr = diagnostic.output.filter((entry) => entry.fd === 2);
      if (stdout.length > 0) {
        write('# Captured stdout:');
        for (const entry of stdout) for (const line of tapComment('#   ', entry.text)) write(line);
      }
      if (stderr.length > 0) {
        write('# Captured stderr:');
        for (const entry of stderr) for (const line of tapComment('#   ', entry.text)) write(line);
      }
    }
    if (index < diagnostics.length - 1) write('#');
  }
}

/** A settled group's TAP name: its root point, or the load failure it reports. */
function parallelGroupName(result: ParallelTestResult): string {
  return result.result.name ?? 'failed to load or run';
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
/**
 * How long a file's teardown -- shutdown hooks, completion acknowledgement, and
 * the leak check -- may take after its last group before its Realm is stopped.
 */
function fileTeardownDeadlineMs(options: Parameters<typeof runTestFile>[1]): number {
  const result = workerResultDeadlineMs(options);
  return result === 0 ? 0 : result + COMPLETION_ACK_TIMEOUT_MS + leakGraceMs();
}
function workerResultDeadlineMs(options: Parameters<typeof runTestFile>[1]): number {
  const perTest = options.timeout;
  if (perTest === 0) return 0;
  const base =
    typeof perTest === 'number' && Number.isFinite(perTest) && perTest > 0 ? perTest : 60_000;
  return base + 30_000;
}
/** What a file's Realm wrote after its last group, and how its teardown went. */
interface FileTeardown {
  records: TestOutputRecord[];
  /** Live handles the file left open; its Realm has been stopped. */
  leakedHandles?: string[];
  /** Lifecycle error when teardown missed its deadline and had to be forced. */
  teardownError?: string;
}

/** A runner comment inside a file's output, written verbatim. */
function runnerComment(text: string): TestOutputRecord {
  return { fd: 1, text: `# ${text}`, tap: true };
}

/**
 * Wait for a file's worker to finish: its output after the last group
 * (including shutdown hooks and anything written while completion was being
 * acknowledged) and its leak check. A Realm that exits without finishing has
 * none. The wait is bounded by the worker's own deadlines plus slack; past it
 * the Realm is stopped and its trailing output reported missing, so one hung
 * teardown cannot hold back every later file. Leaked handles are reported in
 * the file's output and its Realm is stopped rather than waited on.
 */
async function fileTeardown(
  test: PreparedParallelTest,
  options: Parameters<typeof runTestFile>[1],
): Promise<FileTeardown> {
  const deadlineMs = fileTeardownDeadlineMs(options);
  const expiry = deadlineMs > 0 ? loopTimeout(deadlineMs) : undefined;
  try {
    const finish = await Promise.race([
      test.finished,
      ...(expiry === undefined ? [] : [expiry.then(() => undefined)]),
    ]);
    if (finish === undefined) {
      test.terminate();
      return {
        records: [
          runnerComment(
            `${tapName(test.file.display)} output after its last group was not collected: its Realm did not finish within ${deadlineMs}ms and was stopped`,
          ),
        ],
        teardownError: `${test.file.display} test Realm did not finish teardown within ${deadlineMs}ms; stopped it`,
      };
    }
    if (finish === null) return { records: [] };
    if (finish.leakedHandles === undefined) return { records: finish.output };
    test.terminate();
    return {
      records: [
        ...finish.output,
        runnerComment(
          `leaked handles: still alive ${leakGraceMs()}ms after the last test reported`,
        ),
        runnerComment(finish.leakedHandles.join(' ')),
        runnerComment('stopped its Realm rather than waiting; find the test that did not clean up'),
      ],
      leakedHandles: finish.leakedHandles,
    };
  } finally {
    expiry?.cancel();
  }
}

/**
 * The lines reporting what reached the process's own stdout or stderr during a
 * run: bytes that bypassed every test Realm's virtual output, such as native
 * FFI writes to descriptors 1 and 2. Its origin is unknown, so it is written
 * under a header naming it unattributed, on the descriptor it was written to:
 * stdout's after the last group, stderr's as one block after the whole report.
 */
function unattributedLines(name: 'stdout' | 'stderr', stream: CapturedOutputStream): string[] {
  if (stream.text === '' && !stream.truncated) return [];
  const out = [
    `# ${name} not attributed to a test file (native writes that bypassed virtual output):`,
  ];
  const lines = stream.text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    out.push(name === 'stderr' || /^\s*$/.test(line) ? line : `# ${line}`);
  }
  if (stream.truncated) out.push(`# ${name} not attributed to a test file was truncated`);
  return out;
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
  /** The signal that interrupted the run, if one did. */
  signal?: string;
  error?: string;
  tests: number;
  passed: number;
  failed: number;
  skipped: number;
  loadFailures: { file: string; error: string }[];
  lifecycleErrors: string[];
  /** Files that left handles open, and which. */
  leaks: { file: string; handles: string[] }[];
  diagnostics: string[];
  durationMs: number;
}

/** Signals that end an interrupted `--json` run's array before exiting. */
const JSON_INTERRUPT_SIGNALS: readonly (readonly [string, number])[] = [
  ['SIGINT', 2],
  ['SIGTERM', 15],
];

/**
 * The summary element for a command that failed before it could run any test,
 * such as on an invalid option. Only run-level fields are known.
 */
function fatalJsonSummary(
  error: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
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
    leaks: [],
    diagnostics: [],
    interrupted: false,
    signal: null,
    ...extra,
  };
}

function jsonSummary(report: JsonReport, state: JsonRunState): Record<string, unknown> {
  return {
    type: 'summary',
    schemaVersion: TEST_JSON_SCHEMA_VERSION,
    ...report.fields,
    ...state,
    interrupted: state.signal !== undefined,
    signal: state.signal ?? null,
    error: state.error ?? null,
  };
}

/** A buffered output record as the --json reporter writes it. */
function jsonOutputRecord(record: { fd: number; text: string; origin?: string }): {
  fd: number;
  text: string;
  origin?: string;
} {
  return record.origin === undefined
    ? { fd: record.fd, text: record.text }
    : { fd: record.fd, text: record.text, origin: record.origin };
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
  /**
   * The command's SIGINT/SIGTERM hook under `--json`. While files run, the
   * run sets `close` so an interruption ends the array with the run's own
   * counts; the command closes it with a bare summary otherwise.
   */
  interrupt?: JsonInterrupt;
}

/** How an interrupted `--json` command closes its array. */
interface JsonInterrupt {
  close?: ((signal: string) => void) | undefined;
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
  // Per file, in discovery order, so the report does not depend on exit order.
  const lifecycleByFile: string[][] = [];
  const leaks: { file: string; handles: string[] }[] = [];
  const totals = {
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    diagnostics: [] as PreparedTestDiagnostic[],
  };
  // The run-level element that ends the --json array, on every exit path.
  const summary = (state: { ok: boolean; bailOut: boolean; error?: string; signal?: string }) =>
    jsonSummary(json!, {
      ...state,
      tests: totals.total,
      passed: totals.passed,
      failed: totals.failed,
      skipped: totals.skipped,
      loadFailures,
      lifecycleErrors,
      leaks,
      diagnostics: runnerLines,
      durationMs: performance.now() - started,
    });
  // While files run, an interrupted --json run ends its array with its own
  // counts; the command's signal handler then exits with 128 + signal.
  if (json !== undefined && run.interrupt !== undefined) {
    run.interrupt.close = (name) => {
      stopTimers();
      json.stream.close(summary({ ok: false, bailOut: false, signal: name }));
      void capture.finish();
    };
  }
  // Test output written to stderr stays on stderr, so stdout carries exactly
  // the serial TAP stream (and, under --json, exactly one JSON object).
  const writers: ParallelWriters = { stdout: write, stderr: capture.writeStderrLine };
  // Native stderr no test Realm owned, written after the report; see finally.
  let unattributedStderr: string[] = [];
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
      file: ParallelTestFile;
      label: string;
      stage: string;
      startedAt: number;
      deadline: number;
      abandon: (error: string) => void;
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
        const error = `${group.label} did not report within ${groupDeadline}ms (stage ${group.stage})`;
        group.abandon(error);
        group.force({
          file: group.file,
          result: {
            output: [],
            diagnostics: [],
            tests: 0,
            passed: 0,
            failed: 0,
            skipped: 0,
            error,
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
    // A file's teardown output, noting a leak or forced stop for the summary.
    const teardown = async (
      test: PreparedParallelTest,
      fileIndex: number,
    ): Promise<TestOutputRecord[]> => {
      const { records, leakedHandles, teardownError } = await fileTeardown(test, options);
      if (leakedHandles !== undefined)
        leaks.push({ file: test.file.display, handles: leakedHandles });
      if (teardownError !== undefined) lifecycleByFile[fileIndex]?.push(teardownError);
      return records;
    };
    // Output a file wrote outside any group: after its last group, or before
    // its first when nothing followed it.
    const writeFileOutput = (file: string, records: TestOutputRecord[]): void => {
      if (json === undefined) {
        writeOutputRecords(records, 0, writers);
      } else if (records.length > 0) {
        json.stream.write({ type: 'output', file, output: records.map(jsonOutputRecord) });
      }
    };
    const writeTrailingThrough = async (fileIndex: number): Promise<void> => {
      while (trailingWritten <= fileIndex && trailingWritten < fileOutputs.length) {
        const index = trailingWritten;
        const { test } = fileOutputs[index]!;
        trailingWritten++;
        writeFileOutput(test.file.display, await teardown(test, index));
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
        const fileIndex = claimFiles[claim]!;
        const file = fileOutputs[fileIndex]!;
        file.results.push(result);
        if (file.lastClaim !== claim) continue;
        files.push(
          teardown(file.test, fileIndex).then((trailing) => {
            written = written.then(() => {
              for (const entry of file.results.splice(0)) writeGroup(entry);
              writeFileOutput(file.test.file.display, trailing);
              progress();
            });
            return written;
          }),
        );
      }
      // Files that registered no groups (for example, excluded by --filter)
      // never enter the channel, so tear them down too so their trailing
      // output and leaked handles are reported just as in serial order.
      for (let fileIndex = 0; fileIndex < fileOutputs.length; fileIndex++) {
        const file = fileOutputs[fileIndex]!;
        if (file.lastClaim !== -1) continue;
        files.push(
          teardown(file.test, fileIndex).then((trailing) => {
            written = written.then(() => {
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
      const errors: string[] = [];
      lifecycleByFile.push(errors);
      const fileCompletion = test.completion.then((completion) => {
        if (completion.shutdownError !== undefined) {
          errors.push(`${file.display} shutdown failed: ${completion.shutdownError}`);
        }
        if (completion.callError !== undefined) {
          errors.push(`${file.display} worker failed: ${completion.callError}`);
        }
        if (completion.realmError !== undefined) {
          errors.push(`${file.display} Realm shutdown failed: ${completion.realmError}`);
        }
      });
      // The next file is admitted once this file has run its shutdown hooks
      // and reported completion (or its worker has stopped), not when its
      // Realm finally exits: the leak grace and a slow exit hold no admission
      // slot, and the end of the run still waits, boundedly, for every Realm.
      const admitted = Promise.race([test.completionReported.then(() => {}), test.settled]).finally(
        () => activeFiles.delete(admitted),
      );
      activeFiles.add(admitted);
      pendingFiles.set(file.display, test);
      void fileCompletion.finally(() => pendingFiles.delete(file.display));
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
              label: `${tapName(file.display)} > ${tapName(parallelGroupName(result))}`,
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
            file: test.file,
            label: groupLabel,
            stage: 'scheduled',
            startedAt: performance.now(),
            deadline: groupDeadline,
            abandon: (error) => test.abandon(error),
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
        for (const [name, test] of pendingFiles) {
          const index = files.findIndex((file) => file.display === name);
          lifecycleByFile[index]?.push(
            `${name} test Realm did not exit within ${shutdownDeadline}ms of its last test; stopped it`,
          );
          test.terminate();
        }
      } else {
        expiry.cancel();
      }
    } else {
      await Promise.all(fileCompletions);
    }
    lifecycleErrors.push(...lifecycleByFile.flat());
    // Completion order can tear files down in any order; report leaks in
    // discovery order either way.
    const fileOrder = new Map(files.map((file, index) => [file.display, index]));
    leaks.sort((a, b) => fileOrder.get(a.file)! - fileOrder.get(b.file)!);
    if (json === undefined) {
      const captured = await capture.finish();
      for (const line of unattributedLines('stdout', captured.stdout)) writers.stdout(line);
      unattributedStderr = unattributedLines('stderr', captured.stderr);
    } else {
      writeJsonUnattributedOutput(json.stream, await capture.finish());
    }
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
          ok: !countChanged && !lifecycleFailed && totals.failed === 0 && leaks.length === 0,
          bailOut: countChanged || lifecycleFailed,
        }),
      );
      if (countChanged)
        throw new Error('parallel test registration count changed during execution');
      if (lifecycleFailed) throw new Error('parallel test Realm lifecycle failed');
      if (totals.failed > 0) throw new Error(`${totals.failed} test(s) failed`);
      if (leaks.length > 0) throw new Error(`${leaks.length} test file(s) leaked handles`);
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
        for (const line of tapComment('# ', error)) write(line);
      }
      write('Bail out! parallel test Realm lifecycle failed');
      throw new Error('parallel test Realm lifecycle failed');
    }
    if (leaks.length > 0) {
      write(`# leaked handles in ${leaks.length} file(s)`);
      for (const leak of leaks) write(`# ${tapName(leak.file)}: ${leak.handles.join(' ')}`);
    }
    if (totals.failed > 0) {
      throw new Error(`${totals.failed} test(s) failed`);
    }
    if (leaks.length > 0) throw new Error(`${leaks.length} test file(s) leaked handles`);
  } catch (error) {
    // A fatal error still ends the --json array with a summary; a summary the
    // run already wrote makes this a no-op.
    json?.stream.close(summary({ ok: false, bailOut: false, error: errorText(error) }));
    throw error;
  } finally {
    stopTimers();
    if (run.interrupt !== undefined) run.interrupt.close = undefined;
    await capture.finish();
    // One write, after every report line: a reader merging stdout and stderr
    // (a CI log, a terminal) then sees the block whole and in one place.
    if (unattributedStderr.length > 0) writers.stderr(unattributedStderr.join('\n'));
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
  if (path.startsWith('/')) return pathToFileUrl(path);
  if (path.startsWith('./') || path.startsWith('../')) return pathToFileUrl(`${cwd()}/${path}`);
  if (path.includes(':')) return path;
  return pathToFileUrl(`${cwd()}/./${path}`);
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
    const ownsProcess = !testRunActive();
    // An interrupted --json command still ends its array -- from file discovery
    // and coverage startup to the leak check -- with a summary naming the
    // signal, and exits with the conventional 128 + signal number status.
    const interrupt: JsonInterrupt = {};
    const signals = stream !== undefined && ownsProcess ? JSON_INTERRUPT_SIGNALS : [];
    for (const [name, signo] of signals) {
      void loopSignal(signo, () => {
        if (interrupt.close !== undefined) interrupt.close(name);
        else
          stream!.close(
            fatalJsonSummary(`interrupted by ${name}`, { interrupted: true, signal: name }),
          );
        processExit(128 + signo);
      });
    }
    try {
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
      if (input.ordered === true) {
        console.error('fino test: --ordered is deprecated; use --report-order=serial');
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
          interrupt,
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
      stream?.close(fatalJsonSummary(error));
      throw error;
    } finally {
      for (const [, signo] of signals) loopRemoveSignal(signo);
    }
  },
  cli: {
    // An invalid command line still yields one JSON array under --json.
    onParseError(error, { outputMode }) {
      if (outputMode !== 'json') return;
      new JsonArrayStream((line) => writeLine(1, line)).close(fatalJsonSummary(error));
    },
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
