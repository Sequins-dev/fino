/**
 * internal:test-ordering — stall handling for an ordered parallel test run.
 *
 * The parallel test coordinator reports top-level groups in serial order, so a
 * group that finishes early is held until every earlier group has reported.
 * Holding output never delays execution, and the run is silent while it waits.
 * This module owns the watchdog that bails out of a run that stops making
 * progress entirely, naming what finished but was never reported. It takes a
 * {@link TestClock}, so its schedule is tested with fake time rather than real
 * sleeps.
 *
 * @internal
 */
import { timeout as loopTimeout } from './runtime/loop.ts';

/** Time source and timer used by the watchdog. @internal */
/**
 * Make user-supplied text safe inside one TAP line -- a test point's
 * description, a directive's reason, a `# Subtest:` name, or a comment.
 *
 * Per TAP 14, backslash and `#` are escaped, so a `#` in a name cannot start
 * a directive; line breaks are written as the two characters `\n` (or `\r`),
 * so text cannot end the line and start a forged point, plan, or `Bail out!`.
 *
 * @internal
 */
export function tapName(name: string): string {
  return name
    .replace(/\\/g, '\\\\')
    .replace(/#/g, '\\#')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r');
}

/**
 * Split text into TAP comment lines, each beginning with `prefix` (such as
 * `'# '`). Every line break -- LF, CRLF, or a lone CR -- starts a new comment
 * line, so multi-line text stays inside comments.
 *
 * @internal
 */
export function tapComment(prefix: string, text: string): string[] {
  return text.split(/\r\n|\r|\n/).map((line) => prefix + line);
}

export interface TestClock {
  /** Monotonic milliseconds. */
  now(): number;
  /**
   * Run `callback` once after `ms`. The timer must not keep the Realm alive by
   * itself; the watchdog only matters while something else holds the run open.
   */
  schedule(ms: number, callback: () => void): { cancel(): void };
}

/** {@link TestClock} backed by the runtime loop's unreferenced timers. @internal */
export const loopClock: TestClock = {
  now: () => performance.now(),
  schedule(ms, callback) {
    const timer = loopTimeout(ms);
    timer.unref();
    let cancelled = false;
    void timer.then(() => {
      if (!cancelled) callback();
    });
    return {
      cancel: () => {
        cancelled = true;
        timer.cancel();
      },
    };
  },
};

/** A group that has settled but is held behind an earlier unreported one. @internal */
export interface HeldGroup {
  /** TAP-safe `file > group` label. */
  label: string;
  failed: boolean;
}

/** The earliest unreported group and the settled results held behind it. @internal */
export interface BlockedOutput {
  /** TAP-safe label of the group every held result is waiting on. */
  head: string;
  /** What the head is doing: its running test, or `awaiting admission`. */
  stage: string;
  held: readonly HeldGroup[];
}

/** Inputs to {@link startStallWatchdog}. @internal */
export interface StallWatchdogOptions {
  write(line: string): void;
  /** Files whose Realms have not exited. */
  pending(): string[];
  /** Admission-channel state for the bail-out report. */
  admission(): unknown;
  /** Executing groups with their stage. */
  inFlight(): string[];
  /** Abandon overdue groups; returns whether any was abandoned. */
  sweep(): boolean;
  /** Ordered-output state, so held results are not lost by bailing out. */
  blocked?(): BlockedOutput | null;
  /** Live handle counts for the bail-out report. */
  activeHandles?(): unknown;
  /** Called after the bail-out report; normally flushes output and exits. */
  bail(): void | Promise<void>;
  tickMs: number;
  /** No-progress tolerance; `0` disables the watchdog. */
  thresholdMs: number;
  clock?: TestClock;
}

/** Bail-out lines for held results, empty when nothing is held. @internal */
export function blockedBailLines(held: BlockedOutput | null): string[] {
  if (held === null) return [];
  const failing = held.held.filter((group) => group.failed);
  return [
    `# reporting blocked on: ${held.head} [${held.stage}]`,
    `# finished but unreported: ${held.held.length} group(s) (${held.held.length - failing.length} passing, ${failing.length} failing)`,
    ...failing.map((group) => `#   not ok ${group.label}`),
  ];
}

/**
 * Fail the run if the parallel coordinator makes no progress.
 *
 * A hung test fails itself against its own deadline, so a coordinator that
 * stops advancing is stuck on something no test owns, most often a worker
 * Realm whose loop never drains. The report names what is pending, executing,
 * and, because ordered output buffers results, everything that finished but
 * was never reported, then calls `bail`. Sweeping an overdue group counts as
 * progress: it releases capacity the run was about to recover on its own.
 */
export function startStallWatchdog(options: StallWatchdogOptions): {
  progress: () => void;
  stop: () => void;
} {
  if (options.thresholdMs <= 0) return { progress: () => {}, stop: () => {} };
  const clock = options.clock ?? loopClock;
  let last = clock.now();
  let stopped = false;
  let timer: { cancel(): void } | null = null;
  const stop = (): void => {
    stopped = true;
    timer?.cancel();
    timer = null;
  };
  const arm = (): void => {
    if (stopped) return;
    timer = clock.schedule(options.tickMs, () => {
      if (stopped) return;
      if (options.sweep()) {
        last = clock.now();
        arm();
        return;
      }
      if (clock.now() - last < options.thresholdMs) {
        arm();
        return;
      }
      stop();
      const write = options.write;
      write(
        `Bail out! no test progress for ${Math.round(options.thresholdMs / 1000)}s; the run is stalled`,
      );
      const waiting = options.pending();
      write(`# still pending: ${waiting.length > 0 ? waiting.join(', ') : '(none reported)'}`);
      const executing = options.inFlight();
      write(`# in flight: ${executing.length > 0 ? executing.join(', ') : '(none)'}`);
      write(`# admission: ${JSON.stringify(options.admission())}`);
      for (const line of blockedBailLines(options.blocked?.() ?? null)) write(line);
      if (options.activeHandles !== undefined) {
        write(`# active handles: ${JSON.stringify(options.activeHandles())}`);
      }
      void options.bail();
    });
  };
  arm();
  return {
    progress: (): void => {
      last = clock.now();
    },
    stop,
  };
}
