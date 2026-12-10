/**
 * internal:test/runner — Realm pool test orchestrator and file lifecycle manager.
 *
 * Coordinates isolated `internal:test-worker` Realms across the reactor pool,
 * enforcing per-group admission concurrency, deterministic serial or completion
 * report ordering, bounded teardown and leak checks, and stall watchdog bail-out.
 *
 * @internal
 */
import { cwd, env, exit as processExit } from '../../process.ts';
import { pathToFileUrl } from '../../file/path.ts';
import { Realm } from 'fino:realm';
import { discoverSourceFiles } from 'internal:tooling/files';
import { formatDurationMs } from 'internal:duration';
import { mintEntryToken } from 'internal:realm-native';
import { ConcurrentTaskChannel } from 'internal:concurrent-task-channel';
import { captureProcessOutput, type ProcessOutputCapture } from 'internal:runtime/output-capture';
import { writeLine } from 'internal:runtime/libc';
import {
  _activeHandleCounts as activeHandleCounts,
  alive as loopAlive,
  timeout as loopTimeout,
} from 'internal:runtime/loop';
import { reactorPoolStats, readinessTraceSnapshot } from 'internal:scheduler-native';
import { analyzeReadiness } from 'internal:scheduler/readiness-analysis';
import { startStallWatchdog, type BlockedOutput, type HeldGroup } from 'internal:test-ordering';
import {
  COMPLETION_ACK_TIMEOUT_MS,
  leakGraceMs,
  type default as runTestFile,
  type TestFileCompletion,
  type TestFileCompletionAck,
  type TestFileFinalOutput,
  type TestFileRegistration,
  type TestGroupCompletion,
  type TestGroupProgress,
  type TestGroupResult,
  type TestGroupStart,
} from '../test-worker.ts';
import {
  JsonTestReporter,
  TapReporter,
  errorText,
  groupDisplayName,
  groupResultFailed,
  groupResultPointCount,
  runnerComment,
  tapName,
  unattributedLines,
  type PreparedTestDiagnostic,
  type TestOutputRecord,
} from './reporter.ts';

export type WorkerRunOptions = Parameters<typeof runTestFile>[1];

const DEFAULT_PARALLEL_GROUPS_PER_REACTOR = 10;
const PARALLEL_STALL_FLOOR_MS = 120_000;
const SHUTDOWN_GRACE_MS = 5_000;
const SHUTDOWN_IDLE_CHECK_MS = 10;

/** Signals that end an interrupted `--json` run's array before exiting. */
export const JSON_INTERRUPT_SIGNALS: readonly (readonly [string, number])[] = [
  ['SIGINT', 2],
  ['SIGTERM', 15],
];

/**
 * When a finished file's buffered output is written. `serial` holds it until
 * every earlier file has been written, so output does not depend on timing;
 * `completion` writes each file as one block as soon as its Realm completes.
 */
export type ReportOrder = 'serial' | 'completion';

export interface ParallelTestFile {
  display: string;
  specifier: string;
}

export interface ParallelTestResult {
  file: ParallelTestFile;
  result: TestGroupResult;
}

export interface ParallelFileCompletion extends TestFileCompletion {
  callError?: string;
  realmError?: string;
}

export interface FileFinish {
  output: TestOutputRecord[];
  leakedHandles?: string[];
}

export interface PreparedParallelTest {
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

/** What a file's Realm wrote after its last group, and how its teardown went. */
export interface FileTeardown {
  records: TestOutputRecord[];
  /** Live handles the file left open; its Realm has been stopped. */
  leakedHandles?: string[];
  /** Lifecycle error when teardown missed its deadline and had to be forced. */
  teardownError?: string;
}

/** How an interrupted `--json` command closes its array. */
export interface JsonInterrupt {
  close?: ((signal: string) => void) | undefined;
}

/** How {@link runFileRealms} admits work and where it writes. */
export interface FileRealmRunOptions {
  /** Top-level groups that may execute at once; `1` is a serial run. */
  concurrency: number;
  /** When each file's output is written; never affects admission. */
  reportOrder: ReportOrder;
  /** Streams JSON elements instead of TAP (the `--json` reporter). */
  json?: JsonTestReporter;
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

interface ClaimedResult {
  claim: number;
  result: ParallelTestResult;
}

export function stallThresholdMs(options: WorkerRunOptions): number {
  const perTest = options.timeout;
  if (perTest === 0) return 0;
  const base =
    typeof perTest === 'number' && Number.isFinite(perTest) && perTest > 0 ? perTest : 60_000;
  return Math.max(PARALLEL_STALL_FLOOR_MS, base + 60_000);
}

export function parallelTestConcurrency(reactorThreadCount: number): number {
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

export function workerResultDeadlineMs(options: WorkerRunOptions): number {
  const perTest = options.timeout;
  if (perTest === 0) return 0;
  const base =
    typeof perTest === 'number' && Number.isFinite(perTest) && perTest > 0 ? perTest : 60_000;
  return base + 30_000;
}

export function watchdogTickMs(options: WorkerRunOptions): number {
  const threshold = stallThresholdMs(options);
  const deadline = workerResultDeadlineMs(options);
  const bound = deadline > 0 ? Math.min(threshold, deadline) : threshold;
  return Math.max(1_000, Math.floor(bound / 8));
}

export function fileTeardownDeadlineMs(options: WorkerRunOptions): number {
  const result = workerResultDeadlineMs(options);
  return result === 0 ? 0 : result + COMPLETION_ACK_TIMEOUT_MS + leakGraceMs();
}

export async function prepareParallelFile(
  file: ParallelTestFile,
  options: WorkerRunOptions,
  signal: AbortSignal,
): Promise<PreparedParallelTest> {
  const realm = new Realm<typeof runTestFile>({
    entry: 'internal:test-worker',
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
  const onMessage = (event: unknown) => {
    const message = (event as { data?: unknown }).data as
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
      if ('result' in callResult) {
        return {
          ...callResult.result,
          ...(realmError === undefined ? {} : { realmError }),
        };
      }
      return {
        kind: 'fino:test:complete',
        callError: callResult.error,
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

export async function fileTeardown(
  test: PreparedParallelTest,
  options: WorkerRunOptions,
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

function uncapturedOutput(): ProcessOutputCapture {
  const empty = { text: '', truncated: false };
  return {
    writeStdoutLine: (line = '') => writeLine(1, line),
    writeStderrLine: (line = '') => writeLine(2, line),
    finish: () => Promise.resolve({ stdout: empty, stderr: empty }),
  };
}

/**
 * Run every file in its own test Realm and write one TAP or JSON stream.
 */
export async function runFileRealms(
  files: ParallelTestFile[],
  options: WorkerRunOptions,
  signal: AbortSignal,
  run: FileRealmRunOptions,
): Promise<void> {
  const { concurrency, json, reportOrder } = run;
  const showOutput = options.showOutput ?? 'failures';
  const holdsOutput = reportOrder === 'serial';
  const started = performance.now();
  const capture = run.ownsProcess ? captureProcessOutput() : uncapturedOutput();
  const runnerLines: string[] = [];
  const write =
    json === undefined ? capture.writeStdoutLine : (line = '') => void runnerLines.push(line);
  json?.redirect(capture.writeStdoutLine);
  const tap = new TapReporter({ stdout: write, stderr: capture.writeStderrLine });
  const loadFailures: { file: string; error: string }[] = [];
  const lifecycleErrors: string[] = [];
  const lifecycleByFile: string[][] = [];
  const leaks: { file: string; handles: string[] }[] = [];
  const totals = {
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    diagnostics: [] as PreparedTestDiagnostic[],
  };
  const closeJson = (state: { ok: boolean; bailOut: boolean; error?: string; signal?: string }) => {
    json?.closeSummary({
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
  };
  if (json !== undefined && run.interrupt !== undefined) {
    run.interrupt.close = (name) => {
      stopTimers();
      closeJson({ ok: false, bailOut: false, signal: name });
      void capture.finish();
    };
  }
  let unattributedStderr: string[] = [];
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
    const channel = new ConcurrentTaskChannel<ClaimedResult>(concurrency, {
      outputOrder: holdsOutput ? 'claim' : 'completion',
    });
    if (json === undefined) tap.writeHeader();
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
    const sweepOverdueGroups = (): boolean => {
      let abandoned = false;
      const now = performance.now();
      for (const [index, group] of inFlight) {
        const waited = now - group.startedAt;
        const deadline = group.deadline;
        if (deadline <= 0 || waited < deadline) watchdog.progress();
        if (deadline <= 0) continue;
        if (waited < deadline) continue;
        inFlight.delete(index);
        abandoned = true;
        write(
          `# abandoning ${group.label} after ${Math.round(waited)}ms in ${group.stage}; its own deadline did not fire`,
        );
        const pool = reactorPoolStats();
        if (pool !== null) write(`# reactor pool: ${JSON.stringify(pool)}`);
        reportReadinessTrace(group.label);
        const error = `${group.label} did not report within ${deadline}ms (stage ${group.stage})`;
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
        void capture.finish();
        try {
          closeJson({ ok: false, bailOut: true });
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
    interface FileOutput {
      test: PreparedParallelTest;
      lastClaim: number;
      results: ParallelTestResult[];
    }
    const fileOutputs: FileOutput[] = [];
    const claimFiles: number[] = [];
    let trailingWritten = 0;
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
    const writeFileOutput = (file: string, records: TestOutputRecord[]): void => {
      if (json === undefined) {
        tap.writeOutputRecords(records, 0);
      } else {
        json.writeFileOutput(file, records);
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
    const writeGroup = (entry: ParallelTestResult): void => {
      const points = groupResultPointCount(entry);
      if (points !== 1) {
        tap.writeBailOut(
          `${tapName(entry.file.display)} emitted ${points} points for one admitted test group`,
        );
        throw new Error(`${entry.file.display} emitted an invalid top-level test result`);
      }
      if (groupResultFailed(entry)) {
        reportReadinessTrace(entry.file.display);
      }
      const synthetic =
        json === undefined
          ? tap.writeGroupResult(entry, totals.total, totals.diagnostics)
          : json.writeGroup(entry, totals.total, showOutput);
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
      let written = Promise.resolve();
      const pending: Promise<void>[] = [];
      for await (const { claim, result } of channel) {
        reported++;
        const fileIndex = claimFiles[claim]!;
        const file = fileOutputs[fileIndex]!;
        file.results.push(result);
        if (file.lastClaim !== claim) continue;
        pending.push(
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
      for (let fileIndex = 0; fileIndex < fileOutputs.length; fileIndex++) {
        const file = fileOutputs[fileIndex]!;
        if (file.lastClaim !== -1) continue;
        pending.push(
          teardown(file.test, fileIndex).then((trailing) => {
            written = written.then(() => {
              writeFileOutput(file.test.file.display, trailing);
              progress();
            });
            return written;
          }),
        );
      }
      await Promise.all(pending);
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
              label: `${tapName(file.display)} > ${tapName(groupDisplayName(result))}`,
              failed: groupResultFailed(result),
            });
          }
          resolver.resolve({ claim: resolver.index, result });
        };
        const task = (async () => {
          await resolver.schedule(ready === undefined ? { exclusive } : { exclusive, ready });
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
    stopStallWatchdog();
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
    const fileOrder = new Map(files.map((file, index) => [file.display, index]));
    leaks.sort((a, b) => fileOrder.get(a.file)! - fileOrder.get(b.file)!);
    if (json === undefined) {
      const captured = await capture.finish();
      for (const line of unattributedLines('stdout', captured.stdout)) write(line);
      unattributedStderr = unattributedLines('stderr', captured.stderr);
    } else {
      json.writeUnattributedOutput(await capture.finish());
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
      closeJson({
        ok: !countChanged && !lifecycleFailed && totals.failed === 0 && leaks.length === 0,
        bailOut: countChanged || lifecycleFailed,
      });
      if (countChanged)
        throw new Error('parallel test registration count changed during execution');
      if (lifecycleFailed) throw new Error('parallel test Realm lifecycle failed');
      if (totals.failed > 0) throw new Error(`${totals.failed} test(s) failed`);
      if (leaks.length > 0) throw new Error(`${leaks.length} test file(s) leaked handles`);
      return;
    }
    if (totals.total !== registeredTests) {
      tap.writeBailOut(`registered ${registeredTests} test groups but emitted ${totals.total}`);
      throw new Error('parallel test registration count changed during execution');
    }
    tap.writePlan(registeredTests);
    const durationMs = performance.now() - started;
    write('');
    write(`# tests ${totals.total}`);
    write(`# pass  ${totals.passed}`);
    if (totals.skipped > 0) write(`# skip  ${totals.skipped}`);
    write(`# time  ${formatDurationMs(durationMs)}`);
    if (totals.failed > 0 || lifecycleErrors.length > 0) {
      reportReadinessTrace('parallel test completion');
    }
    if (totals.failed > 0) {
      write(`# fail  ${totals.failed}`);
      tap.writeFailureDetails(totals.diagnostics, showOutput);
    }
    if (lifecycleErrors.length > 0) {
      tap.writeLifecycleErrors(lifecycleErrors);
      tap.writeBailOut('parallel test Realm lifecycle failed');
      throw new Error('parallel test Realm lifecycle failed');
    }
    tap.writeLeaks(leaks);
    if (totals.failed > 0) {
      throw new Error(`${totals.failed} test(s) failed`);
    }
    if (leaks.length > 0) throw new Error(`${leaks.length} test file(s) leaked handles`);
  } catch (error) {
    closeJson({ ok: false, bailOut: false, error: errorText(error) });
    throw error;
  } finally {
    stopTimers();
    if (run.interrupt !== undefined) run.interrupt.close = undefined;
    await capture.finish();
    if (unattributedStderr.length > 0) capture.writeStderrLine(unattributedStderr.join('\n'));
  }
}

export async function reportLeakedHandles(
  ownsProcess: boolean,
  log: (line: string) => void,
): Promise<boolean> {
  if (!ownsProcess || !loopAlive()) return false;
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
  log(`# leaked handles: still alive ${SHUTDOWN_GRACE_MS}ms after the last test reported`);
  log(`# ${held.length > 0 ? held.join(' ') : 'no counted handles; V8 tasks or a wake source'}`);
  log('# exiting rather than hanging; find the test that did not clean up');
  return true;
}

export function normalizeModuleSpecifier(path: string): string {
  if (path.startsWith('file://')) return path;
  if (path.startsWith('/')) return pathToFileUrl(path);
  if (path.startsWith('./') || path.startsWith('../')) return pathToFileUrl(`${cwd()}/${path}`);
  if (path.includes(':')) return path;
  return pathToFileUrl(`${cwd()}/./${path}`);
}

export function isTestModuleFile(path: string): boolean {
  return path.endsWith('.test.ts');
}

export async function expandTestArg(arg: string): Promise<string[]> {
  return discoverSourceFiles([arg], {
    match: isTestModuleFile,
    ignores: [],
    ignoreHidden: false,
    walkCwdWhenEmpty: false,
    throwOnEmptyGlob: false,
    missingInput: 'passthrough-file',
    filterExplicitFiles: false,
    filterGlobs: false,
    preserveExplicitPaths: true,
  });
}
