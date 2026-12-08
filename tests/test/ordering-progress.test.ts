/**
 * Time-driven progress reporting for ordered parallel test output.
 *
 * `internal:test-ordering` names the group holding back finished results and
 * bails out of a run that stops progressing. Both take an injectable clock, so
 * these tests drive their schedules with fake time instead of real sleeps.
 */
import { describe, it } from 'fino:test/test';
import {
  BLOCKED_REPORT_BACKOFF_MAX_MS,
  blockedBailLines,
  blockedReportIntervalMs,
  describeHeld,
  startBlockedOutputReporter,
  startStallWatchdog,
  type BlockedOutput,
  type TestClock,
} from 'internal:test-ordering';

class FakeClock implements TestClock {
  #now = 0;
  #timers: Array<{ at: number; callback: () => void; cancelled: boolean }> = [];

  now(): number {
    return this.#now;
  }

  schedule(ms: number, callback: () => void): { cancel(): void } {
    const timer = { at: this.#now + ms, callback, cancelled: false };
    this.#timers.push(timer);
    return { cancel: () => void (timer.cancelled = true) };
  }

  /** Live timers, for checking that stopping leaves nothing armed. */
  get pending(): number {
    return this.#timers.filter((timer) => !timer.cancelled).length;
  }

  /** Move time forward, firing every timer that comes due in order. */
  advance(ms: number): void {
    const end = this.#now + ms;
    for (;;) {
      const due = this.#timers
        .filter((timer) => !timer.cancelled && timer.at <= end)
        .sort((a, b) => a.at - b.at)[0];
      if (due === undefined) break;
      due.cancelled = true;
      this.#now = due.at;
      due.callback();
    }
    this.#now = end;
  }
}

const HELD: BlockedOutput = {
  head: 'a.test.ts group 0',
  stage: 'slow test',
  held: [
    { label: 'b.test.ts > b passes', failed: false },
    { label: 'c.test.ts > c fails', failed: true },
    { label: 'd.test.ts > d passes', failed: false },
  ],
};

function reporter(clock: FakeClock, state: { blocked: BlockedOutput | null; reported: number }) {
  const lines: string[] = [];
  const stop = startBlockedOutputReporter({
    write: (line) => void lines.push(line),
    blocked: () => state.blocked,
    reportedCount: () => state.reported,
    intervalMs: 1_000,
    formatDuration: (ms) => `${ms}ms`,
    clock,
  });
  return { lines, stop };
}

describe('ordered test output progress', () => {
  it('clamps the first report to a quarter of the deadline within 1s..10s', (t) => {
    t.equal(blockedReportIntervalMs(0), 10_000, 'no deadline uses the maximum');
    t.equal(blockedReportIntervalMs(-5), 10_000, 'a nonsensical deadline uses the maximum');
    t.equal(
      blockedReportIntervalMs(100),
      1_000,
      'a tiny deadline cannot report more than once a second',
    );
    t.equal(blockedReportIntervalMs(8_000), 2_000, 'a quarter of the deadline');
    t.equal(blockedReportIntervalMs(60_000), 10_000, 'the default deadline is capped');
  });

  it('lists failing held groups by name and only counts passing ones', (t) => {
    t.equal(
      describeHeld(HELD.held),
      '3 finished group(s) (2 passing, 1 failing); failing: c.test.ts > c fails',
    );
    t.equal(describeHeld([HELD.held[0]!]), '1 finished group(s) (1 passing, 0 failing)');
  });

  it('stays quiet until finished results are actually held', (t) => {
    const clock = new FakeClock();
    const state = { blocked: null as BlockedOutput | null, reported: 0 };
    const { lines, stop } = reporter(clock, state);
    clock.advance(5_000);
    t.deepEqual(lines, [], 'a blocked head with nothing behind it looks like a serial run');
    state.blocked = HELD;
    clock.advance(1_000);
    t.equal(lines.length, 1, 'reports once results are held and the head has waited');
    t.equal(
      lines[0],
      '# waiting 6000ms for a.test.ts group 0 [slow test] before reporting 3 finished group(s) (2 passing, 1 failing); failing: c.test.ts > c fails',
    );
    stop();
  });

  it('backs off while one group keeps blocking and resets for a new one', (t) => {
    const clock = new FakeClock();
    const state = { blocked: HELD as BlockedOutput | null, reported: 0 };
    const { lines, stop } = reporter(clock, state);
    const times = (): number[] => lines.map((line) => Number(/waiting (\d+)ms/.exec(line)![1]));
    clock.advance(16_000);
    t.deepEqual(times(), [1_000, 3_000, 7_000, 15_000], 'the gap doubles after each report');
    clock.advance(400_000);
    const gaps = times()
      .slice(1)
      .map((at, index) => at - times()[index]!);
    t.deepEqual(
      gaps.slice(-3),
      [BLOCKED_REPORT_BACKOFF_MAX_MS, BLOCKED_REPORT_BACKOFF_MAX_MS, BLOCKED_REPORT_BACKOFF_MAX_MS],
      `and settles at the cap rather than firing continuously: ${gaps.join(', ')}`,
    );
    lines.length = 0;
    state.reported = 1;
    clock.advance(1_000);
    t.deepEqual(lines, [], 'a new head is not reported the instant it takes over');
    clock.advance(1_000);
    t.deepEqual(times(), [1_000], 'the schedule restarts from the base interval');
    stop();
  });

  it('stops reporting and leaves no timer armed', (t) => {
    const clock = new FakeClock();
    const state = { blocked: HELD as BlockedOutput | null, reported: 0 };
    const { lines, stop } = reporter(clock, state);
    stop();
    stop();
    clock.advance(60_000);
    t.deepEqual(lines, []);
    t.equal(clock.pending, 0);
  });

  it('bails out after the threshold with what is pending, running, and held', async (t) => {
    const clock = new FakeClock();
    const lines: string[] = [];
    let bailed = 0;
    const watchdog = startStallWatchdog({
      write: (line) => void lines.push(line),
      pending: () => ['a.test.ts'],
      admission: () => ({ active: 1 }),
      inFlight: () => ['a.test.ts group 0 [slow test]'],
      sweep: () => false,
      blocked: () => HELD,
      activeHandles: () => ({ timers: 1 }),
      bail: () => void bailed++,
      tickMs: 1_000,
      thresholdMs: 5_000,
      clock,
    });
    clock.advance(4_000);
    watchdog.progress();
    clock.advance(4_000);
    t.deepEqual(lines, [], 'progress restarts the threshold');
    clock.advance(2_000);
    t.deepEqual(lines, [
      'Bail out! no test progress for 5s; the run is stalled',
      '# still pending: a.test.ts',
      '# in flight: a.test.ts group 0 [slow test]',
      '# admission: {"active":1}',
      '# reporting blocked on: a.test.ts group 0 [slow test]',
      '# finished but unreported: 3 group(s) (2 passing, 1 failing)',
      '#   not ok c.test.ts > c fails',
      '# active handles: {"timers":1}',
    ]);
    t.equal(bailed, 1, 'bails exactly once');
    clock.advance(60_000);
    t.equal(bailed, 1, 'and disarms itself');
    t.equal(clock.pending, 0);
  });

  it('treats an abandoned group as progress and can be stopped', (t) => {
    const clock = new FakeClock();
    let bailed = 0;
    let sweeps = 3;
    const watchdog = startStallWatchdog({
      write: () => {},
      pending: () => [],
      admission: () => ({}),
      inFlight: () => [],
      sweep: () => sweeps-- > 0,
      bail: () => void bailed++,
      tickMs: 2_000,
      thresholdMs: 3_000,
      clock,
    });
    clock.advance(6_000);
    t.equal(bailed, 0, 'each sweep that abandons a group resets the threshold');
    watchdog.stop();
    clock.advance(60_000);
    t.equal(bailed, 0, 'a stopped watchdog never bails');
    t.equal(clock.pending, 0);
    const disabled = startStallWatchdog({
      write: () => {},
      pending: () => [],
      admission: () => ({}),
      inFlight: () => [],
      sweep: () => false,
      bail: () => void bailed++,
      tickMs: 1,
      thresholdMs: 0,
      clock,
    });
    clock.advance(60_000);
    t.equal(bailed, 0, 'a zero threshold disables the watchdog');
    t.equal(clock.pending, 0, 'without arming a timer');
    disabled.stop();
  });

  it('has nothing to add to a bail-out when no results are held', (t) => {
    t.deepEqual(blockedBailLines(null), []);
  });
});
