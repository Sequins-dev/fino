/**
 * internal:test-worker — execute one test module inside an isolated Realm.
 *
 * The worker imports its module once, snapshots the top-level registrations,
 * and reports their count before any test closure runs. The parent then admits
 * individual top-level entries through its concurrency channel. Entry results
 * are structured-clone-safe buffered TAP records. A worker serializes its own
 * entries because they share module state, while different file Realms overlap.
 *
 * Shutdown hooks run only after every registered entry settles.
 *
 * The coordinator creates this Realm with virtual standard output (see
 * `internal:runtime/virtual-stdio`), so every byte the Realm writes to stdout
 * or stderr — through console while no capture is installed, `fino:process`
 * writers, or `fino:log` sinks — arrives here instead of the terminal. Each
 * line joins the output of the entry running when it was written, in order
 * with that entry's TAP lines, marked `raw` and tagged with its descriptor.
 * Lines written between entries are prepended to the next entry; lines written
 * after the last entry, including by shutdown hooks, travel with the completion
 * message. Retained output is capped at {@link TEST_REALM_OUTPUT_LIMIT_BYTES}
 * per Realm; the rest is counted and replaced by one marker line.
 *
 * @internal
 */
import { recordRealmState } from 'internal:scheduler-native';
import { env } from '../process.ts';
import { SerialExecutor } from './serial-executor.ts';
import { allowInternalForTests } from 'internal:loader-hooks';
import { port } from 'fino:realm/self';
import { runShutdownHooks } from 'internal:shutdown';
import { _activeHandleCounts } from 'internal:runtime/loop';
import { installProcessExitHandler } from 'internal:process/exit';
import { setStdioSink, StdioLineSplitter } from 'internal:runtime/virtual-stdio';
import type { RunOptions, TestOutputRecord } from '../test/test.ts';

const COMPLETION_ACK_TIMEOUT_MS = 1_000;
/**
 * Uncaptured stdout and stderr bytes one test Realm may retain for the
 * coordinator. Output beyond it is discarded and replaced by a marker line, so
 * a runaway writer cannot grow the worker or the coordinator without bound.
 *
 * @internal
 */
export const TEST_REALM_OUTPUT_LIMIT_BYTES = 1024 * 1024;

/** Registration message sent after a test module's top level has run. @internal */
export interface TestFileRegistration {
  kind: 'fino:test:registered';
  tests: Array<{ exclusive: boolean }>;
}

/** Admission message sent when one top-level entry may execute. @internal */
export interface TestGroupStart {
  kind: 'fino:test:start';
  index: number;
}

/** Plain structured-clone-safe result for one top-level test entry. @internal */
export interface TestGroupResult {
  /** Buffered TAP, console, and raw output records for one root entry. */
  output: TestOutputRecord[];
  /** Structured failure details held until the aggregate summary. */
  diagnostics: Array<import('../test/test.ts').PreparedTestEntryResult['diagnostics'][number]>;
  tests: number;
  passed: number;
  failed: number;
  skipped: number;
  /** Each test the entry ran; absent when the entry could not run. */
  cases?: Array<import('../test/test.ts').TestCaseResult>;
  error?: string;
}

/** Actual test/hook progress, carrying that operation's timeout. @internal */
export interface TestGroupProgress {
  kind: 'fino:test:progress';
  index: number;
  name: string;
  timeout: number;
}

/** Completion message for one admitted top-level entry. @internal */
export interface TestGroupCompletion {
  kind: 'fino:test:result';
  index: number;
  result: TestGroupResult;
}

/** Completion sent after every entry and Realm shutdown hook settles. @internal */
export interface TestFileCompletion {
  kind: 'fino:test:complete';
  /** Raw output written after the last entry settled, including by shutdown hooks. */
  output?: TestOutputRecord[];
  shutdownError?: string;
  activeHandles?: string;
}

/** Parent acknowledgement that permits the worker Realm to exit. @internal */
export interface TestFileCompletionAck {
  kind: 'fino:test:complete-ack';
}

function errorText(error: unknown): string {
  return error instanceof Error ? (error.stack ?? error.message) : String(error);
}

/** Import one file and execute its top-level entries as separately admitted tasks. @internal */
export default async function runTestFile(
  specifier: string,
  options: RunOptions,
): Promise<TestFileCompletion> {
  if (port === undefined) throw new Error('test worker requires a Realm port');
  installProcessExitHandler((code) => {
    throw new Error(`test file requested process exit with code ${code}`);
  });
  const tracing = env['FINO_TRACE_READINESS'] === '1';
  const report = (stage: string, details: Record<string, unknown> = {}) => {
    if (tracing) recordRealmState('test', JSON.stringify({ specifier, stage, ...details }));
  };
  report('loading');
  allowInternalForTests();
  const testModule = await import('fino:test/test');
  // Output written while no entry runs: before the first, between entries, and
  // after the last. It is handed to the next entry, or to the completion.
  let between: TestOutputRecord[] = [];
  const lines = new StdioLineSplitter(
    ({ fd, text }) => {
      const record: TestOutputRecord = { fd, text, raw: true };
      if (!testModule._appendEntryOutput(record)) between.push(record);
    },
    TEST_REALM_OUTPUT_LIMIT_BYTES,
    specifier,
  );
  setStdioSink((fd, bytes) => lines.write(fd, bytes));
  const takeBetween = (): TestOutputRecord[] => {
    const taken = between;
    between = [];
    return taken;
  };
  let prepared: ReturnType<typeof testModule._prepareRun> | undefined;
  let loadError: string | undefined;
  try {
    await import(specifier);
    prepared = testModule._prepareRun(options);
  } catch (error) {
    testModule._prepareRun(options);
    loadError = errorText(error);
  }

  report('registered');
  const count = loadError === undefined ? prepared!.count : 1;
  let remaining = count;
  const { promise: finished, resolve: finish } = Promise.withResolvers<void>();
  const started = new Set<number>();
  // Groups run one at a time in start order; one failing group never stalls later ones.
  const executions = new SerialExecutor();
  const { promise: completionAcknowledged, resolve: acknowledgeCompletion } =
    Promise.withResolvers<void>();
  const onMessage = (event: Event) => {
    const message = (event as MessageEvent).data as
      | TestGroupStart
      | TestFileCompletionAck
      | undefined;
    if (message?.kind === 'fino:test:complete-ack') {
      acknowledgeCompletion();
      return;
    }
    if (message?.kind !== 'fino:test:start') return;
    const index = message.index;
    if (!Number.isSafeInteger(index) || index < 0 || index >= count || started.has(index)) return;
    started.add(index);
    void executions.run(async () => {
      const preceding = takeBetween();
      let result: TestGroupResult;
      if (loadError !== undefined) {
        result = {
          output: [],
          diagnostics: [],
          tests: 0,
          passed: 0,
          failed: 0,
          skipped: 0,
          error: loadError,
        };
      } else {
        try {
          const entry = await testModule._runPreparedEntry(
            prepared!,
            index,
            options,
            (name, timeout) => {
              report('running', { index, name, timeout });
              port.postMessage({
                kind: 'fino:test:progress',
                index,
                name,
                timeout,
              } satisfies TestGroupProgress);
            },
          );
          result = {
            ...entry,
            tests: entry.passed + entry.failed + entry.skipped,
          };
        } catch (error) {
          result = {
            output: [],
            diagnostics: [],
            tests: 0,
            passed: 0,
            failed: 0,
            skipped: 0,
            error: errorText(error),
          };
        }
      }
      // A line the entry left unterminated ends here; it is reported ahead of
      // whatever the next entry writes.
      lines.flush();
      if (preceding.length > 0) result.output = [...preceding, ...result.output];
      port.postMessage({
        kind: 'fino:test:result',
        index,
        result,
      } satisfies TestGroupCompletion);
      remaining--;
      if (remaining === 0) finish();
    });
  };
  port.addEventListener('message', onMessage);
  port.start();
  port.postMessage({
    kind: 'fino:test:registered',
    tests:
      loadError === undefined
        ? prepared!.exclusive.map((exclusive) => ({ exclusive }))
        : [{ exclusive: false }],
  } satisfies TestFileRegistration);
  if (remaining > 0) await finished;
  report('shutdown');
  let completion: TestFileCompletion;
  try {
    await runShutdownHooks();
    completion = {
      kind: 'fino:test:complete',
      activeHandles: JSON.stringify(_activeHandleCounts()),
    };
  } catch (error) {
    completion = {
      kind: 'fino:test:complete',
      shutdownError: errorText(error),
      activeHandles: JSON.stringify(_activeHandleCounts()),
    };
  }
  lines.flush();
  if (lines.dropped > 0) {
    between.push({
      fd: 2,
      text: `# ${specifier} discarded ${lines.dropped} bytes of output past the ${TEST_REALM_OUTPUT_LIMIT_BYTES}-byte limit`,
      raw: true,
    });
  }
  const trailing = takeBetween();
  if (trailing.length > 0) completion.output = trailing;
  report('completion-ack');
  port.postMessage(completion);
  let ackTimeout: ReturnType<typeof setTimeout> | undefined;
  // Keep this deadline referenced: after posting completion it is the sole
  // guarantee that a lost parent acknowledgement cannot strand the worker.
  await Promise.race([
    completionAcknowledged,
    new Promise<void>((resolve) => {
      ackTimeout = setTimeout(resolve, COMPLETION_ACK_TIMEOUT_MS);
    }),
  ]);
  if (ackTimeout !== undefined) clearTimeout(ackTimeout);
  port.removeEventListener('message', onMessage);
  report('complete');
  return completion;
}
