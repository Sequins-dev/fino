/**
 * Stall handling for ordered parallel test output.
 *
 * `internal:test-ordering` bails out of a run that stops progressing and names
 * what finished but was never reported. The watchdog takes an injectable
 * clock, so these tests drive its schedule with fake time instead of sleeps.
 */
import { describe, it } from 'fino:test/test';
import {
  blockedBailLines,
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

describe('ordered test output stall watchdog', () => {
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
