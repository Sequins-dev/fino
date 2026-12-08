import { describe, it } from 'fino:test/test';
import { topic } from 'fino:context/topic';
import {
  NON_RETRYABLE,
  NonRetryableError,
  RETRY_TOPIC,
  backoffDelayMs,
  isRetryable,
  nonRetryable,
  parseRetryAfter,
  retry,
  retryAfterHintMs,
  sleep,
  type RetryEvent,
  type RetrySchedule,
} from 'fino:retry';
import { NonRetryableJobError } from 'fino:jobs';
import { NonRetryableWorkflowError } from 'fino:workflow';
import { simulate } from 'fino:sim';

/** Records requested delays and fires each callback on the next macrotask. */
function recordingSchedule(): { delays: number[]; cancelled: number; schedule: RetrySchedule } {
  const state = { delays: [] as number[], cancelled: 0, schedule: undefined as any };
  state.schedule = (callback: () => void, delayMs: number) => {
    state.delays.push(delayMs);
    const handle = setTimeout(callback, 0);
    return () => {
      state.cancelled++;
      clearTimeout(handle);
    };
  };
  return state;
}

/** Schedule whose callbacks never fire unless the test triggers them. */
function heldSchedule(): {
  pending: Array<() => void>;
  cancelled: number;
  schedule: RetrySchedule;
} {
  const state = { pending: [] as Array<() => void>, cancelled: 0, schedule: undefined as any };
  state.schedule = (callback: () => void) => {
    state.pending.push(callback);
    return () => {
      state.cancelled++;
    };
  };
  return state;
}

function failTimes(failures: number, error: (n: number) => unknown = (n) => new Error(`f${n}`)) {
  const calls: number[] = [];
  const fn = ({ attempt }: { attempt: number }) => {
    calls.push(attempt);
    if (attempt <= failures) throw error(attempt);
    return `ok@${attempt}`;
  };
  return { calls, fn };
}

describe('backoffDelayMs', () => {
  it('grows exponentially from baseDelayMs and clamps to maxDelayMs without jitter', (t) => {
    const policy = { baseDelayMs: 500, maxDelayMs: 8_000, jitter: 'none' as const };
    t.deepEqual(
      [1, 2, 3, 4, 5, 6, 20].map((n) => backoffDelayMs(n, policy)),
      [500, 1000, 2000, 4000, 8000, 8000, 8000],
    );
    t.equal(
      backoffDelayMs(3, { baseDelayMs: 100, factor: 3, jitter: false }),
      900,
      'custom factor',
    );
    t.equal(backoffDelayMs(0, policy), 500, 'failures below 1 behave as 1');
  });
  it('spreads the cap deterministically with full and equal jitter', (t) => {
    const at = (sample: number, jitter: 'full' | 'equal' | boolean | undefined) =>
      backoffDelayMs(3, { baseDelayMs: 1_000, jitter, random: () => sample });
    t.equal(at(0, 'full'), 0, 'full jitter starts at zero');
    t.equal(at(0.25, 'full'), 1000, 'full jitter scales the 4000ms cap');
    t.equal(at(0.25, undefined), 1000, 'full jitter is the default');
    t.equal(at(0.25, true), 1000, 'true means full jitter');
    t.equal(at(0, 'equal'), 2000, 'equal jitter keeps at least half the cap');
    t.equal(at(0.5, 'equal'), 3000);
    t.ok(at(1 - 2 ** -53, 'full') < 4000, 'the cap itself is excluded');
  });
  it('uses the documented defaults and supports unbounded caps', (t) => {
    t.equal(backoffDelayMs(1, { jitter: 'none' }), 100);
    t.equal(backoffDelayMs(30, { jitter: 'none' }), 30_000);
    t.equal(backoffDelayMs(30, { baseDelayMs: 1, maxDelayMs: Infinity, jitter: 'none' }), 2 ** 29);
    t.equal(backoffDelayMs(5, { baseDelayMs: 0 }), 0, 'zero cap yields zero');
  });
  it('draws exactly one jitter sample per call, even for a zero cap', (t) => {
    let draws = 0;
    const random = () => {
      draws++;
      return 0.5;
    };
    backoffDelayMs(1, { baseDelayMs: 0, random });
    backoffDelayMs(1, { baseDelayMs: 0, jitter: 'equal', random });
    backoffDelayMs(4, { baseDelayMs: 10, random });
    t.equal(draws, 3, 'one draw per jittered call');
    backoffDelayMs(1, { baseDelayMs: 10, jitter: 'none', random });
    t.equal(draws, 3, 'unjittered policies never draw');
  });
  it('rejects invalid schedules', (t) => {
    t.throws(() => backoffDelayMs(1, { baseDelayMs: -1 }), RangeError);
    t.throws(() => backoffDelayMs(1, { factor: Number.NaN }), RangeError);
    t.throws(() => backoffDelayMs(1, { maxDelayMs: -5 }), RangeError);
    t.throws(() => backoffDelayMs(1, { jitter: 'sometimes' as any }), RangeError);
  });
});

describe('parseRetryAfter', () => {
  const now = Date.parse('Wed, 21 Oct 2015 07:28:00 GMT');
  it('parses delta-seconds', (t) => {
    t.equal(parseRetryAfter('120'), 120_000);
    t.equal(parseRetryAfter(' 0 '), 0);
    t.equal(parseRetryAfter('1.5'), 1500, 'fractional seconds are tolerated');
  });
  it('accepts the obsolete RFC 850 and asctime date forms', (t) => {
    t.equal(parseRetryAfter('Wednesday, 21-Oct-15 07:28:10 GMT', now), 10_000);
    t.equal(parseRetryAfter('Wed Oct 21 07:28:20 2015', now), 20_000);
    t.equal(parseRetryAfter('Sun Nov  6 08:49:37 1994', now), 0, 'single-digit asctime day');
  });
  it('reports an unrepresentably large delta as Infinity', (t) => {
    t.equal(parseRetryAfter('9'.repeat(400)), Infinity);
  });
  it('parses an HTTP-date relative to the injected clock', (t) => {
    t.equal(parseRetryAfter('Wed, 21 Oct 2015 07:28:30 GMT', now), 30_000);
    t.equal(parseRetryAfter('Wed, 21 Oct 2015 07:27:00 GMT', now), 0, 'past dates clamp to zero');
  });
  it('returns undefined for missing or malformed values', (t) => {
    for (const bad of [
      undefined,
      null,
      '',
      '   ',
      '-1',
      'soon',
      '12abc',
      '1e3',
      'a 1',
      'soon 5',
      'Thu, 21 Oct 2015 07:28:30 GMT', // wrong weekday
      'Wed, 31 Feb 2015 07:28:30 GMT', // impossible day
      'Wed, 21 Oct 2015 25:00:00 GMT',
      '2015-10-21T07:28:30Z',
      'October 21, 2015',
    ]) {
      t.equal(parseRetryAfter(bad as any, now), undefined, JSON.stringify(bad));
    }
  });
});

describe('non-retryable marker', () => {
  it('recognizes the class, subclasses, brand, property, and cloned names', (t) => {
    t.equal(isRetryable(new Error('x')), true);
    t.equal(isRetryable('string'), true);
    t.equal(isRetryable(undefined), true);
    t.equal(isRetryable(new NonRetryableError('x')), false);
    t.equal(isRetryable(new NonRetryableJobError('x')), false);
    t.equal(isRetryable(new NonRetryableWorkflowError('x')), false);
    t.equal(isRetryable({ retryable: false }), false);
    t.equal(isRetryable({ retryable: true }), true);
    t.equal(isRetryable({ [NON_RETRYABLE]: true }), false);
    t.equal(
      isRetryable({ name: 'NonRetryableJobError', message: 'x' }),
      false,
      'a wire-serialized error record keeps the marker by name',
    );
  });
  it('keeps the legacy classes as subclasses with their names', (t) => {
    const job = new NonRetryableJobError('job', { cause: 1 });
    const flow = new NonRetryableWorkflowError('flow');
    t.ok(job instanceof NonRetryableError && flow instanceof NonRetryableError);
    t.equal(job.name, 'NonRetryableJobError');
    t.equal(flow.name, 'NonRetryableWorkflowError');
    t.equal(job.cause, 1);
  });
  it('nonRetryable() brands objects in place and wraps primitives', (t) => {
    const error = new Error('declined');
    t.equal(nonRetryable(error), error);
    t.equal(isRetryable(error), false);
    t.deepEqual(Object.keys(error), [], 'the brand is not enumerable');
    const wrapped = nonRetryable('nope');
    t.ok(wrapped instanceof NonRetryableError);
    t.equal(wrapped.cause, 'nope');
  });
  it('reads finite non-negative retryAfterMs hints only', (t) => {
    t.equal(retryAfterHintMs({ retryAfterMs: 250 }), 250);
    t.equal(retryAfterHintMs({ retryAfterMs: -1 }), undefined);
    t.equal(retryAfterHintMs({ retryAfterMs: null }), undefined);
    t.equal(retryAfterHintMs({ retryAfterMs: Infinity }), Infinity, 'unbounded is a hint');
    t.equal(retryAfterHintMs({ retryAfterMs: Number.NaN }), undefined);
    t.equal(retryAfterHintMs(7), undefined);
  });
});

describe('sleep', () => {
  it('resolves after the scheduled delay and removes its abort listener', async (t) => {
    const clock = recordingSchedule();
    const controller = new AbortController();
    await sleep(42, { schedule: clock.schedule, signal: controller.signal });
    t.deepEqual(clock.delays, [42]);
    controller.abort(new Error('late'));
    t.equal(clock.cancelled, 0, 'a completed wait is not cancelled by a later abort');
  });
  it('rejects with the abort reason mid-delay and cancels the timer', async (t) => {
    const clock = heldSchedule();
    const controller = new AbortController();
    const reason = new Error('stop');
    const waiting = sleep(60_000, { schedule: clock.schedule, signal: controller.signal });
    controller.abort(reason);
    await t.rejects(
      () => waiting,
      (error: unknown) => error === reason,
    );
    t.equal(clock.cancelled, 1);
  });
  it('rejects immediately for a pre-aborted signal without scheduling', async (t) => {
    const clock = heldSchedule();
    const reason = new Error('already');
    await t.rejects(
      () => sleep(10, { schedule: clock.schedule, signal: AbortSignal.abort(reason) }),
      (error: unknown) => error === reason,
    );
    t.equal(clock.pending.length, 0);
  });
  it('uses the Realm timer by default', async (t) => {
    const start = performance.now();
    await sleep(15);
    t.ok(performance.now() - start >= 10);
    t.throws(() => sleep(-1), RangeError);
  });
});

describe('retry', () => {
  it('returns the first success and waits the backoff schedule between attempts', async (t) => {
    const clock = recordingSchedule();
    const { calls, fn } = failTimes(3);
    const value = await retry(fn, {
      maxAttempts: 5,
      baseDelayMs: 100,
      jitter: 'none',
      schedule: clock.schedule,
    });
    t.equal(value, 'ok@4');
    t.deepEqual(calls, [1, 2, 3, 4]);
    t.deepEqual(clock.delays, [100, 200, 400]);
  });
  it('applies injected jitter samples deterministically', async (t) => {
    const clock = recordingSchedule();
    const samples = [0.5, 0.25];
    await retry(failTimes(2).fn, {
      baseDelayMs: 1_000,
      random: () => samples.shift()!,
      schedule: clock.schedule,
    });
    t.deepEqual(clock.delays, [500, 500]);
  });
  it('rethrows the last error unchanged once the budget is spent', async (t) => {
    const clock = recordingSchedule();
    const { calls, fn } = failTimes(10);
    await t.rejects(
      () => retry(fn, { maxAttempts: 3, schedule: clock.schedule }),
      (error: unknown) => (error as Error).message === 'f3',
    );
    t.deepEqual(calls, [1, 2, 3]);
    t.equal(clock.delays.length, 2);
  });
  it('treats maxAttempts below one, or non-finite, as a single attempt', async (t) => {
    for (const maxAttempts of [0, -3, Number.NaN]) {
      const { calls, fn } = failTimes(5);
      await t.rejects(() => retry(fn, { maxAttempts }));
      t.deepEqual(calls, [1], String(maxAttempts));
    }
  });
  it('stops at once on a non-retryable error even when retryOn would allow it', async (t) => {
    const { calls, fn } = failTimes(5, () => new NonRetryableError('bad input'));
    await t.rejects(() => retry(fn, { retryOn: () => true }), NonRetryableError);
    t.deepEqual(calls, [1]);
  });
  it('lets retryOn decline specific errors and passes the failed attempt', async (t) => {
    const seen: Array<[string, number]> = [];
    const clock = recordingSchedule();
    const { calls, fn } = failTimes(5);
    await t.rejects(() =>
      retry(fn, {
        maxAttempts: 5,
        schedule: clock.schedule,
        retryOn: (error, attempt) => {
          seen.push([(error as Error).message, attempt]);
          return attempt < 2;
        },
      }),
    );
    t.deepEqual(calls, [1, 2]);
    t.deepEqual(seen, [
      ['f1', 1],
      ['f2', 2],
    ]);
  });
  it('honors Retry-After hints verbatim and can give up on long ones', async (t) => {
    const clock = recordingSchedule();
    const hinted = (n: number) => Object.assign(new Error(`f${n}`), { retryAfterMs: 90_000 });
    await retry(failTimes(1, hinted).fn, {
      maxDelayMs: 1_000,
      jitter: 'none',
      schedule: clock.schedule,
    });
    t.deepEqual(clock.delays, [90_000], 'the hint is not clamped to maxDelayMs');

    const ignored = recordingSchedule();
    await retry(failTimes(1, hinted).fn, {
      baseDelayMs: 10,
      jitter: 'none',
      honorRetryAfter: false,
      schedule: ignored.schedule,
    });
    t.deepEqual(ignored.delays, [10], 'honorRetryAfter: false uses the schedule');

    const { calls, fn } = failTimes(1, hinted);
    await t.rejects(() => retry(fn, { maxRetryAfterMs: 60_000 }), /f1/);
    t.deepEqual(calls, [1], 'a hint beyond maxRetryAfterMs ends the loop');
  });
  it('stops on an unbounded Retry-After instead of falling back to backoff', async (t) => {
    const clock = recordingSchedule();
    const overflow = parseRetryAfter('9'.repeat(400));
    const { calls, fn } = failTimes(5, (n) =>
      Object.assign(new Error(`f${n}`), { retryAfterMs: overflow }),
    );
    await t.rejects(() => retry(fn, { maxAttempts: 5, schedule: clock.schedule }), /f1/);
    t.deepEqual(calls, [1]);
    t.deepEqual(clock.delays, []);
  });
  it('treats maxAttempts: Infinity as an unbounded budget', async (t) => {
    const clock = recordingSchedule();
    const { calls, fn } = failTimes(7);
    t.equal(await retry(fn, { maxAttempts: Infinity, schedule: clock.schedule }), 'ok@8');
    t.equal(calls.length, 8);
  });
  it('aborts mid-delay with the signal reason and never calls fn again', async (t) => {
    const clock = heldSchedule();
    const controller = new AbortController();
    const reason = new Error('cancelled');
    const { calls, fn } = failTimes(5);
    const running = retry(fn, { schedule: clock.schedule, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 0));
    t.equal(clock.pending.length, 1, 'waiting on the first backoff');
    controller.abort(reason);
    await t.rejects(
      () => running,
      (error: unknown) => error === reason,
    );
    t.deepEqual(calls, [1]);
    t.equal(clock.cancelled, 1);
  });
  it('does not start when pre-aborted and surfaces the attempt error after an in-flight abort', async (t) => {
    const reason = new Error('pre');
    let called = false;
    await t.rejects(
      () =>
        retry(
          () => {
            called = true;
          },
          { signal: AbortSignal.abort(reason) },
        ),
      (error: unknown) => error === reason,
    );
    t.equal(called, false);

    const controller = new AbortController();
    const attemptError = new Error('fetch aborted');
    await t.rejects(
      () =>
        retry(
          ({ signal }) => {
            t.equal(signal, controller.signal, 'the attempt receives the signal');
            controller.abort(new Error('reason'));
            throw attemptError;
          },
          { signal: controller.signal },
        ),
      (error: unknown) => error === attemptError,
    );
  });
  it('reports each retry to onRetry and the fino:retry topic', async (t) => {
    const clock = recordingSchedule();
    const observed: RetryEvent[] = [];
    const published: RetryEvent[] = [];
    const handle = topic<RetryEvent>(RETRY_TOPIC).subscribe((event) => published.push(event));
    try {
      await retry(failTimes(2).fn, {
        name: 'unit',
        maxAttempts: 4,
        baseDelayMs: 50,
        jitter: 'none',
        schedule: clock.schedule,
        onRetry: (event) => observed.push(event),
      });
    } finally {
      handle.dispose();
    }
    t.deepEqual(
      observed.map(({ name, attempt, maxAttempts, delayMs, retryAfter }) => ({
        name,
        attempt,
        maxAttempts,
        delayMs,
        retryAfter,
      })),
      [
        { name: 'unit', attempt: 1, maxAttempts: 4, delayMs: 50, retryAfter: false },
        { name: 'unit', attempt: 2, maxAttempts: 4, delayMs: 100, retryAfter: false },
      ],
    );
    t.equal((observed[0]!.error as Error).message, 'f1');
    t.deepEqual(published, observed, 'topic subscribers see the same events');
  });
  it('validates the policy before the first attempt', async (t) => {
    let called = false;
    await t.rejects(
      () =>
        retry(
          () => {
            called = true;
          },
          { baseDelayMs: -1 },
        ),
      RangeError,
    );
    t.equal(called, false);
  });
});

describe('retry under fino:sim', { exclusive: true }, () => {
  it('waits on virtual time, so hour-long backoff completes instantly and exactly', async (t) => {
    const wallStart = performance.now();
    const report = await simulate({
      entry: new URL('./fixtures/retry-sim-guest.ts', import.meta.url).pathname,
      seed: 'retry',
      // A simulated Realm starts deny-all; fino:retry is a pure module the guest may inherit.
      overrides: [{ pattern: 'fino:retry', directive: 'inherit' }],
    });
    const hour = 3_600_000;
    t.deepEqual(report.result, {
      value: 'done',
      attemptsAt: [0, hour, 3 * hour, 7 * hour],
      elapsed: 7 * hour,
    });
    t.ok(performance.now() - wallStart < 30_000, 'no real hours elapsed');
  });
});
