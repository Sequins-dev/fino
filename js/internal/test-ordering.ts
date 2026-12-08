/**
 * internal:test-ordering — progress reporting for an ordered parallel test run.
 *
 * The parallel test coordinator reports top-level groups in serial order, so a
 * group that finishes early is held until every earlier group has reported.
 * This module owns the two pieces of that run that depend on time: a reporter
 * that names the group holding output back, and a watchdog that bails out of a
 * run that stops making progress entirely. Both take a {@link TestClock}, so
 * their schedules are tested with fake time rather than real sleeps.
 *
 * @internal
 */
import { timeout as loopTimeout } from './runtime/loop.ts';

/** Time source and timer used by the reporter and watchdog. @internal */
export interface TestClock {
  /** Monotonic milliseconds. */
  now(): number;
  /**
   * Run `callback` once after `ms`. The timer must not keep the Realm alive by
   * itself; both users only matter while something else holds the run open.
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

/**
 * Describe held results: failures are listed by name because they are what a
 * reader of a stalled run needs, passes are only counted.
 */
export function describeHeld(held: readonly HeldGroup[]): string {
  const failing = held.filter((group) => group.failed);
  const counts = `${held.length} finished group(s) (${held.length - failing.length} passing, ${failing.length} failing)`;
  if (failing.length === 0) return counts;
  return `${counts}; failing: ${failing.map((group) => group.label).join(', ')}`;
}

/** Shortest gap between waiting reports, however small the test deadline. */
export const BLOCKED_REPORT_MIN_MS = 1_000;
/** Longest first gap between waiting reports. */
export const BLOCKED_REPORT_MAX_MS = 10_000;
/** Ceiling for the backed-off gap while one group keeps blocking. */
export const BLOCKED_REPORT_BACKOFF_MAX_MS = 60_000;

/**
 * First gap before naming a blocking group: a quarter of the per-test deadline,
 * so a hung head is named before it fails on that deadline. `0` (no deadline)
 * and non-positive values use the maximum.
 */
export function blockedReportIntervalMs(perTestTimeoutMs: number): number {
  if (!Number.isFinite(perTestTimeoutMs) || perTestTimeoutMs <= 0) return BLOCKED_REPORT_MAX_MS;
  return Math.min(
    BLOCKED_REPORT_MAX_MS,
    Math.max(BLOCKED_REPORT_MIN_MS, Math.floor(perTestTimeoutMs / 4)),
  );
}

/** Inputs to {@link startBlockedOutputReporter}. @internal */
export interface BlockedOutputReporterOptions {
  write(line: string): void;
  /** Current blocked state, or `null` when nothing finished is held back. */
  blocked(): BlockedOutput | null;
  /** How many groups have been reported; a change means a new head. */
  reportedCount(): number;
  intervalMs: number;
  /** Formats a duration in a report. */
  formatDuration(ms: number): string;
  clock?: TestClock;
}

/**
 * Periodically name the group holding back finished results.
 *
 * Nothing is reported until the same head has blocked for `intervalMs`. Each
 * report doubles the gap to the next one, up to
 * {@link BLOCKED_REPORT_BACKOFF_MAX_MS}, so a long legitimate test produces a
 * handful of lines rather than one per tick; a new head restarts the schedule.
 * Returns a stop function that is safe to call more than once.
 */
export function startBlockedOutputReporter(options: BlockedOutputReporterOptions): () => void {
  const clock = options.clock ?? loopClock;
  const base = options.intervalMs;
  let stopped = false;
  let timer: { cancel(): void } | null = null;
  let head = options.reportedCount();
  let headSince = clock.now();
  // Gaps are measured from the previous report, not from when the head took
  // over, or a capped gap would come due immediately on every later tick.
  let gap = base;
  let nextAt = headSince + base;
  const arm = (ms: number): void => {
    if (stopped) return;
    timer = clock.schedule(ms, tick);
  };
  const tick = (): void => {
    if (stopped) return;
    const now = clock.now();
    const reported = options.reportedCount();
    if (reported !== head) {
      head = reported;
      headSince = now;
      gap = base;
      nextAt = now + base;
      arm(base);
      return;
    }
    const held = options.blocked();
    if (held === null) {
      // Nothing is held yet: the run looks just like a serial one, so keep
      // checking at the base rate without consuming the backoff.
      arm(base);
      return;
    }
    if (now < nextAt) {
      arm(Math.min(base, nextAt - now));
      return;
    }
    options.write(
      `# waiting ${options.formatDuration(now - headSince)} for ${held.head} [${held.stage}] before reporting ${describeHeld(held.held)}`,
    );
    gap = Math.min(BLOCKED_REPORT_BACKOFF_MAX_MS, gap * 2);
    nextAt = now + gap;
    // Keep checking at the base rate so a new head is noticed promptly; only
    // the reports themselves back off.
    arm(base);
  };
  arm(base);
  return (): void => {
    stopped = true;
    timer?.cancel();
    timer = null;
  };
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
