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
 * `internal:runtime/virtual-stdio`), so every byte the Realm -- or any Realm it
 * creates -- writes to stdout or stderr arrives here instead of the terminal.
 * Each line joins the output of the entry running when it was written, in
 * order with that entry's TAP lines, marked `raw` and tagged with its
 * descriptor. A write made by work an earlier entry left behind (a timer, say:
 * entries run inside a `fino:context` value naming them) is kept with the
 * running entry but marked with that entry's name as its `origin`. Lines
 * written between entries are prepended to the next entry; lines written after
 * the last entry, including by shutdown hooks, travel with the completion
 * message, and lines written while the coordinator acknowledges it follow in
 * one last output message. After that the sink is removed, so anything later
 * reaches the coordinator's process-boundary capture rather than being lost.
 *
 * Each entry, and each stretch between entries, may retain
 * {@link TEST_REALM_OUTPUT_LIMIT_BYTES} of output (raw and captured console
 * output together); past it a marker line inside that stretch says the rest is
 * discarded, and a closing line counts what was dropped.
 *
 * Every wait here is bounded: shutdown hooks by the run's per-test timeout, the
 * completion acknowledgement by {@link COMPLETION_ACK_TIMEOUT_MS}, and the
 * check for handles a file leaves open by {@link LEAK_GRACE_MS}.
 *
 * @internal
 */
import { recordRealmState } from 'internal:scheduler-native';
import { env } from '../process.ts';
import { SerialExecutor } from './serial-executor.ts';
import { allowInternalForTests } from 'internal:loader-hooks';
import { port } from 'fino:realm/self';
import { hasShutdownHooks, runShutdownHooks } from 'internal:shutdown';
import { _activeHandleCounts, onNextTurn } from 'internal:runtime/loop';
import { installProcessExitHandler } from 'internal:process/exit';
import {
  OutputBudget,
  setStdioSink,
  StdioLineSplitter,
  type StdioLine,
} from 'internal:runtime/virtual-stdio';
import { Context } from 'fino:context';
import { timeout as loopTimeout } from 'internal:runtime/loop';
import { tapName } from './test-ordering.ts';
import type { RunOptions, TestOutputRecord } from '../test/test.ts';

/** How long the worker waits for the coordinator to acknowledge completion. @internal */
export const COMPLETION_ACK_TIMEOUT_MS = 1_000;
/**
 * How long a file's Realm may keep handles open after its last entry and its
 * shutdown hooks before they are reported as leaked.
 *
 * @internal
 */
export const LEAK_GRACE_MS = 5_000;
/**
 * The leak grace for this run: {@link LEAK_GRACE_MS}, or the internal
 * `FINO_TEST_LEAK_GRACE_MS` override (a non-negative integer) that the
 * runner's own tests use to remove timing from their scenarios. The
 * coordinator and its workers read the same environment, so both agree.
 *
 * @internal
 */
export function leakGraceMs(): number {
  const raw = env['FINO_TEST_LEAK_GRACE_MS'];
  if (raw === undefined || !/^\d+$/.test(raw)) return LEAK_GRACE_MS;
  return Number(raw);
}
/** Shutdown-hook deadline when the run sets no per-test timeout. */
const DEFAULT_TIMEOUT_MS = 60_000;
/**
 * Output bytes one entry, or one stretch between entries, may retain for the
 * coordinator. Output beyond it is discarded behind a marker line, so a
 * runaway writer cannot grow the worker or the coordinator without bound, and
 * one chatty entry cannot cost a later entry its output.
 *
 * @internal
 */
export const TEST_REALM_OUTPUT_LIMIT_BYTES = 1024 * 1024;

/** The entry whose work is running, carried through timers and promises. */
const entryContext = new Context<number>('fino:test:entry');

/** Loop handles that keep a Realm alive, by category. */
const LIVE_HANDLES = [
  'referencedReads',
  'writes',
  'referencedTimers',
  'procs',
  'completions',
  'vnodes',
  'pendingInstalls',
  'atomicsWaiters',
  'offloads',
] as const;

/**
 * {@link heldHandles}, sampled at the start of the next loop turn.
 *
 * A timer that has just fired leaves the handle counts before the reaction
 * that re-arms it runs, so a sample taken from this function's own timer
 * continuation can land in that gap and miss a live `setInterval`. On a slow
 * machine every turn can fire both timers, so no number of re-checks from a
 * continuation closes it. The start of a turn is the one point where every
 * earlier reaction has run and nothing new has fired.
 *
 * @internal
 */
export function settledHeldHandles(
  baseline: ReturnType<typeof _activeHandleCounts>,
): Promise<string[]> {
  // A pending timer guarantees a turn whose start takes the sample, real or
  // virtual; it is unreferenced so the sample does not count it. The result
  // comes only from the turn start, never from a continuation, so a virtual
  // timer resolving within the current step cannot bring the gap back.
  const wake = loopTimeout(0).unref();
  return new Promise((resolve) => {
    onNextTurn(() => {
      wake.cancel();
      resolve(heldHandles(baseline));
    });
  });
}

/** Live handles above `baseline`, as `name=count` entries. */
function heldHandles(baseline: ReturnType<typeof _activeHandleCounts>): string[] {
  const now = _activeHandleCounts();
  const held: string[] = [];
  for (const name of LIVE_HANDLES) {
    const extra = now[name] - baseline[name];
    // Only referenced reads and timers keep a Realm alive; name them plainly.
    if (extra > 0)
      held.push(`${name.replace(/^referenced(.)/, (_, c: string) => c.toLowerCase())}=${extra}`);
  }
  if (now.pendingV8Tasks && !baseline.pendingV8Tasks) {
    held.push('pendingV8Tasks=true');
  }
  return held;
}

/** Resolve `true` when `work` settles, or `false` after `ms` (never, for `0`). */
async function within(work: Promise<unknown>, ms: number): Promise<boolean> {
  if (ms <= 0) {
    await work;
    return true;
  }
  const expiry = loopTimeout(ms);
  try {
    return await Promise.race([work.then(() => true), expiry.then(() => false)]);
  } finally {
    expiry.cancel();
  }
}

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
  /** The entry's name; absent when the entry could not run. */
  name?: string;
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

/**
 * Last message before the worker returns: output written while completion was
 * being acknowledged, and the handles the file left open, if any.
 *
 * @internal
 */
export interface TestFileFinalOutput {
  kind: 'fino:test:output';
  output: TestOutputRecord[];
  /** `name=count` live handles still open {@link LEAK_GRACE_MS} after shutdown. */
  leakedHandles?: string[];
  /** Error from shutdown hooks registered during completion ack or the leak grace. */
  shutdownError?: string;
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
  display: string = specifier,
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
  // Handles open before the test module loads belong to the worker itself.
  const baseline = _activeHandleCounts();
  const label = tapName(display);
  // Output written while no entry runs: before the first, between entries, and
  // after the last. It is handed to the next entry, or to the completion.
  let between: TestOutputRecord[] = [];
  let names: readonly string[] = [];
  /** Index of the entry now running, or `null` between entries. */
  let running: number | null = null;
  /**
   * One stretch of output with its own budget: an entry, or the time between
   * entries. Lines are split per origin, so a partial line from leftover work
   * never splices into the running entry's.
   */
  interface Segment {
    budget: OutputBudget;
    splitters: Map<number | undefined, StdioLineSplitter>;
    deliver: (record: TestOutputRecord) => void;
    where: string;
  }
  const openSegment = (deliver: Segment['deliver'], where: string): Segment => {
    const segment: Segment = {
      splitters: new Map(),
      deliver,
      where,
      budget: new OutputBudget(TEST_REALM_OUTPUT_LIMIT_BYTES, () =>
        segment.deliver({
          fd: 1,
          text: `${label}: output past ${TEST_REALM_OUTPUT_LIMIT_BYTES} bytes ${where} is discarded`,
          raw: true,
        }),
      ),
    };
    return segment;
  };
  const closeSegment = (segment: Segment): void => {
    for (const splitter of segment.splitters.values()) splitter.flush();
    segment.splitters.clear();
    if (segment.budget.dropped > 0) {
      segment.deliver({
        fd: 1,
        text: `${label} discarded ${segment.budget.dropped} bytes of output ${segment.where}`,
        raw: true,
      });
    }
  };
  const betweenSegment = () =>
    openSegment((record) => void between.push(record), 'outside its tests');
  let segment = betweenSegment();
  /** The earlier entry whose leftover work is writing now, if any. */
  const foreignOrigin = (): number | undefined => {
    const origin = entryContext.get();
    return origin !== undefined && origin !== running ? origin : undefined;
  };
  // Output from work an earlier entry left running is charged to that entry,
  // not to whichever entry is running when it is written: each origin has its
  // own allowance for everything it writes after it finished, so leftover
  // work cannot cost the running entry its output or blame it for the excess.
  const leftover = new Map<number, OutputBudget>();
  const leftoverBudget = (origin: number): OutputBudget => {
    let budget = leftover.get(origin);
    if (budget === undefined) {
      const name = names[origin] ?? String(origin);
      budget = new OutputBudget(TEST_REALM_OUTPUT_LIMIT_BYTES, () =>
        segment.deliver({
          fd: 1,
          text: `${label}: output from ${tapName(name)} after it finished past ${TEST_REALM_OUTPUT_LIMIT_BYTES} bytes is discarded`,
          raw: true,
          origin: name,
        }),
      );
      leftover.set(origin, budget);
    }
    return budget;
  };
  const reportLeftoverDiscards = (): void => {
    for (const [origin, budget] of leftover) {
      if (budget.dropped === 0) continue;
      const name = names[origin] ?? String(origin);
      segment.deliver({
        fd: 1,
        text: `${label} discarded ${budget.dropped} bytes of output from ${tapName(name)} after it finished`,
        raw: true,
        origin: name,
      });
    }
  };
  setStdioSink((fd, bytes) => {
    const origin = foreignOrigin();
    const current = segment;
    let splitter = current.splitters.get(origin);
    if (splitter === undefined) {
      const originName = origin === undefined ? undefined : names[origin];
      splitter = new StdioLineSplitter(
        ({ fd, text }: StdioLine) => {
          current.deliver({
            fd,
            text,
            raw: true,
            ...(originName === undefined ? {} : { origin: originName }),
          });
        },
        origin === undefined ? current.budget : leftoverBudget(origin),
      );
      current.splitters.set(origin, splitter);
    }
    splitter.write(fd, bytes);
  });
  const takeBetween = (): TestOutputRecord[] => {
    closeSegment(segment);
    const taken = between;
    between = [];
    segment = betweenSegment();
    return taken;
  };
  let prepared: ReturnType<typeof testModule._prepareRun> | undefined;
  let loadError: string | undefined;
  try {
    await import(specifier);
    prepared = testModule._prepareRun(options);
    names = prepared.names;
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
      // Output from this entry lands in its TAP records while it runs; a
      // partial line it leaves unterminated is flushed onto its end.
      const tail: TestOutputRecord[] = [];
      const entrySegment = openSegment((record) => {
        if (!testModule._appendEntryOutput(record)) tail.push(record);
      }, 'in this test group');
      segment = entrySegment;
      running = index;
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
          const entry = await entryContext.runWithValue(index, () =>
            testModule._runPreparedEntry(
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
              {
                admit(text) {
                  const bytes = new TextEncoder().encode(text).byteLength + 1;
                  if (entrySegment.budget.take(bytes) === bytes) return true;
                  entrySegment.budget.notifyExhausted();
                  return false;
                },
                foreign: () => foreignOrigin() !== undefined,
              },
            ),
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
      running = null;
      closeSegment(entrySegment);
      segment = betweenSegment();
      result.output = [...preceding, ...result.output, ...tail];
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
  // A shutdown hook that never settles must not hold the file open: past the
  // run's per-test deadline it is reported as this file's shutdown failure,
  // and a child Realm it was waiting for is stopped.
  const hookTimeoutMs = options.timeout === 0 ? 0 : (options.timeout ?? DEFAULT_TIMEOUT_MS);
  try {
    await runShutdownHooks({ hookTimeoutMs });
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
  const trailing = takeBetween();
  if (trailing.length > 0) completion.output = trailing;
  report('completion-ack');
  port.postMessage(completion);
  // Keep this deadline referenced: after posting completion it is the sole
  // guarantee that a lost parent acknowledgement cannot strand the worker.
  await within(completionAcknowledged, COMPLETION_ACK_TIMEOUT_MS);
  // Handles the file opened and never closed keep its Realm alive after this
  // returns. Give in-flight cleanup a grace period, then name what is left so
  // the coordinator can report the leak and stop the Realm.
  const leakDeadline = performance.now() + leakGraceMs();
  let leaked = await settledHeldHandles(baseline);
  while (leaked.length > 0 && performance.now() < leakDeadline) {
    await loopTimeout(Math.min(10, Math.max(1, leakDeadline - performance.now())));
    leaked = await settledHeldHandles(baseline);
  }
  // Work that ran during the completion ack or leak grace may have registered
  // new shutdown hooks (such as starting a child Realm). Drain them under the
  // same per-hook deadline before returning when the Realm is about to exit
  // normally, so bootstrap's unbounded shutdown cannot hang on them.
  let lateShutdownError: string | undefined;
  if (leaked.length === 0 && hasShutdownHooks()) {
    try {
      await runShutdownHooks({ hookTimeoutMs });
    } catch (error) {
      lateShutdownError = errorText(error);
    }
    leaked = await settledHeldHandles(baseline);
  }
  reportLeftoverDiscards();
  const final: TestFileFinalOutput = { kind: 'fino:test:output', output: takeBetween() };
  if (leaked.length > 0) final.leakedHandles = leaked;
  if (lateShutdownError !== undefined) {
    final.shutdownError = lateShutdownError;
    completion.shutdownError =
      completion.shutdownError === undefined
        ? lateShutdownError
        : `${completion.shutdownError}\n${lateShutdownError}`;
  }
  port.postMessage(final);
  // Later writes -- a leaked timer firing, say -- reach the coordinator's
  // process-boundary capture instead of a buffer nobody will read.
  setStdioSink(null);
  port.removeEventListener('message', onMessage);
  report('complete');
  return completion;
}
