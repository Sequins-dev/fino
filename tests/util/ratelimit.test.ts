import { describe, it } from 'fino:test/test';
import { topic } from 'fino:context/topic';
import { retry } from 'fino:retry';
import { memoryStore } from 'fino:store';
import { simulate } from 'fino:sim';
import {
  RATE_LIMIT_TOPIC,
  RateLimitContentionError,
  RateLimitError,
  RateLimiter,
  type RateLimitAlgorithm,
  type RateLimitEvent,
} from 'fino:ratelimit';

/** Assert that `actual` has every field of `expected`. */
function like(
  t: { deepEqual(a: unknown, b: unknown, m?: string): void },
  actual: any,
  expected: Record<string, unknown>,
  message?: string,
) {
  const picked: Record<string, unknown> = {};
  for (const key of Object.keys(expected)) picked[key] = actual?.[key];
  t.deepEqual(picked, expected, message);
}

function clock(start = 1_000) {
  const state = { now: start, read: () => state.now };
  return state;
}

describe('fino:ratelimit options', () => {
  it('validates limit, window, algorithm, key, and cost', async (t) => {
    t.throws(() => new RateLimiter({ limit: 0, windowMs: 1 }), RangeError);
    t.throws(() => new RateLimiter({ limit: 1.5, windowMs: 1 }), RangeError);
    t.throws(() => new RateLimiter({ limit: 1, windowMs: 0 }), RangeError);
    t.throws(() => new RateLimiter({ limit: 1, windowMs: Infinity }), RangeError);
    t.throws(
      () => new RateLimiter({ limit: 1, windowMs: 1, algorithm: 'leaky' as RateLimitAlgorithm }),
      RangeError,
    );
    const limiter = new RateLimiter({ limit: 2, windowMs: 10 });
    t.equal(limiter.algorithm, 'token-bucket');
    t.equal(limiter.limit, 2);
    t.equal(limiter.windowMs, 10);
    await t.rejects(() => limiter.take(''), TypeError);
    await t.rejects(() => limiter.take('k', { cost: 0 }), RangeError);
    await t.rejects(() => limiter.take('k', { cost: 3 }), RangeError);
    await t.rejects(() => limiter.take('k', { cost: 1.5 }), RangeError);
  });
});

describe('fino:ratelimit fixed window', () => {
  it('admits limit per window, isolates keys, and resets at the window end', async (t) => {
    const c = clock();
    const limiter = new RateLimiter({
      limit: 2,
      windowMs: 100,
      algorithm: 'fixed-window',
      clock: c.read,
    });
    like(t, await limiter.take('a'), {
      allowed: true,
      remaining: 1,
      resetAt: 1_100,
      retryAfterMs: 0,
    });
    c.now = 1_050;
    like(t, await limiter.take('a'), { allowed: true, remaining: 0 });
    like(t, await limiter.take('a'), {
      allowed: false,
      remaining: 0,
      retryAfterMs: 50,
      resetAt: 1_100,
    });
    like(t, await limiter.take('b'), { allowed: true, remaining: 1 });
    c.now = 1_100;
    like(t, await limiter.take('a'), { allowed: true, remaining: 1, resetAt: 1_200 });
  });

  it('does not let denied requests consume quota', async (t) => {
    const c = clock();
    const limiter = new RateLimiter({
      limit: 1,
      windowMs: 100,
      algorithm: 'fixed-window',
      clock: c.read,
    });
    await limiter.take('a');
    for (let i = 0; i < 5; i++) t.equal((await limiter.take('a')).allowed, false);
    c.now = 1_100;
    t.equal((await limiter.take('a')).allowed, true);
  });

  it('spends multi-unit costs atomically', async (t) => {
    const c = clock();
    const limiter = new RateLimiter({
      limit: 5,
      windowMs: 100,
      algorithm: 'fixed-window',
      clock: c.read,
    });
    like(t, await limiter.take('a', { cost: 4 }), { allowed: true, remaining: 1 });
    like(t, await limiter.take('a', { cost: 2 }), { allowed: false, remaining: 1 });
    like(t, await limiter.take('a', { cost: 1 }), { allowed: true, remaining: 0 });
  });
});

describe('fino:ratelimit sliding window', () => {
  it('weights the previous window so boundary bursts are limited', async (t) => {
    const c = clock(0);
    const limiter = new RateLimiter({
      limit: 10,
      windowMs: 100,
      algorithm: 'sliding-window',
      clock: c.read,
    });
    t.equal((await limiter.take('a')).allowed, true, 'first request at t=0 aligns the windows');
    c.now = 90;
    for (let i = 0; i < 9; i++) t.equal((await limiter.take('a')).allowed, true);
    // A fixed window would admit 10 more at t=100; the sliding estimate is 10 * 0.9 = 9.
    c.now = 110;
    const first = await limiter.take('a');
    like(t, first, { allowed: true, remaining: 0 });
    const denied = await limiter.take('a');
    t.equal(denied.allowed, false);
    // previous=10, value=1: admit once 10*(1-(t-100)/100) + 1 + 1 <= 10 → t >= 120.
    t.equal(denied.retryAfterMs, 10);
    c.now = 120;
    t.equal((await limiter.take('a')).allowed, true);
  });

  it('forgets state after two idle windows and predicts next-window waits', async (t) => {
    const c = clock(0);
    const limiter = new RateLimiter({
      limit: 2,
      windowMs: 100,
      algorithm: 'sliding-window',
      clock: c.read,
    });
    await limiter.take('a');
    await limiter.take('a');
    const denied = await limiter.take('a');
    // value=2 fills this window: wait to t=100, then 2*(1-s/100)+1 <= 2 → s >= 50.
    like(t, denied, { allowed: false, retryAfterMs: 150 });
    c.now = 149;
    t.equal((await limiter.take('a')).allowed, false);
    c.now = 150;
    t.equal((await limiter.take('a')).allowed, true);
    c.now = 1_000;
    like(t, await limiter.take('a'), { allowed: true, remaining: 1 });
  });
});

describe('fino:ratelimit token bucket', () => {
  it('allows a burst of limit then refills continuously', async (t) => {
    const c = clock(0);
    const limiter = new RateLimiter({ limit: 4, windowMs: 400, clock: c.read });
    for (let i = 0; i < 4; i++) t.equal((await limiter.take('a')).allowed, true);
    const denied = await limiter.take('a');
    like(t, denied, { allowed: false, remaining: 0, retryAfterMs: 100, resetAt: 400 });
    c.now = 99;
    t.equal((await limiter.take('a')).allowed, false);
    c.now = 100;
    like(t, await limiter.take('a'), { allowed: true, remaining: 0 });
    c.now = 10_000;
    like(t, await limiter.take('a'), { allowed: true, remaining: 3 }, 'refill caps at limit');
  });

  it('reset() restores full capacity', async (t) => {
    const limiter = new RateLimiter({ limit: 1, windowMs: 1e9 });
    await limiter.take('a');
    t.equal((await limiter.take('a')).allowed, false);
    await limiter.reset('a');
    t.equal((await limiter.take('a')).allowed, true);
  });
});

describe('fino:ratelimit shared state', () => {
  it('enforces one limit across limiters sharing a store namespace, not across namespaces', async (t) => {
    const store = memoryStore();
    const a = new RateLimiter({ store, limit: 1, windowMs: 1e9, namespace: 'api' });
    const b = new RateLimiter({ store, limit: 1, windowMs: 1e9, namespace: 'api' });
    const other = new RateLimiter({ store, limit: 1, windowMs: 1e9, namespace: 'other' });
    t.equal((await a.take('k')).allowed, true);
    t.equal((await b.take('k')).allowed, false);
    t.equal((await other.take('k')).allowed, true);
  });

  it('serializes concurrent admissions through the optimistic commit', async (t) => {
    const limiter = new RateLimiter({ limit: 5, windowMs: 1e9, algorithm: 'fixed-window' });
    const results = await Promise.all(Array.from({ length: 20 }, () => limiter.take('k')));
    t.equal(results.filter((r) => r.allowed).length, 5);
  });

  it('reports contention when the store never commits', async (t) => {
    const base = memoryStore();
    const store = Object.create(base);
    store.namespace = () => {
      const ns = base.namespace('x');
      return Object.assign(Object.create(ns), {
        atomic: { getEntry: (key: string) => ns.atomic.getEntry(key), commit: async () => null },
      });
    };
    const limiter = new RateLimiter({ store, limit: 1, windowMs: 1, maxContentionRetries: 3 });
    await t.rejects(() => limiter.take('k'), /contention/);
  });
});

describe('fino:ratelimit review regressions', () => {
  /** A store whose commits resolve on a later macrotask, like a remote store. */
  function slowStore(base = memoryStore(), failFirst = 0) {
    let failures = failFirst;
    const store = Object.create(base);
    store.namespace = (name: string) => {
      const ns = base.namespace(name);
      return Object.assign(Object.create(ns), {
        atomic: {
          getEntry: (key: string) => ns.atomic.getEntry(key),
          commit: async (mutation: any) => {
            await new Promise((resolve) => setTimeout(resolve, 0));
            if (failures > 0) {
              failures--;
              return null;
            }
            return ns.atomic.commit(mutation);
          },
        },
      });
    };
    return store;
  }

  it('admits more than 32 concurrent callers when quota is free', async (t) => {
    const limiter = new RateLimiter({ limit: 1000, windowMs: 1e9 });
    const results = await Promise.all(Array.from({ length: 64 }, () => limiter.take('k')));
    t.equal(results.filter((r) => r.allowed).length, 64);
    t.equal((await limiter.take('k')).remaining, 1000 - 65);
  });

  it('backs off instead of failing when limiters race on a slow shared store', async (t) => {
    const store = slowStore();
    const limiters = Array.from(
      { length: 4 },
      () => new RateLimiter({ store, limit: 1000, windowMs: 1e9, namespace: 'shared' }),
    );
    const results = await Promise.all(
      limiters.flatMap((limiter) => Array.from({ length: 16 }, () => limiter.take('k'))),
    );
    t.equal(results.filter((r) => r.allowed).length, 64);
  });

  it('wait() retries contention while quota exists instead of surfacing it', async (t) => {
    const limiter = new RateLimiter({
      store: slowStore(memoryStore(), 5),
      limit: 10,
      windowMs: 1e9,
      maxContentionRetries: 1,
    });
    t.equal((await limiter.wait('k')).allowed, true);
  });

  it('exhausted contention retries reject with RateLimitContentionError', async (t) => {
    const limiter = new RateLimiter({
      store: slowStore(memoryStore(), 100),
      limit: 10,
      windowMs: 1e9,
      maxContentionRetries: 2,
    });
    await t.rejects(() => limiter.take('k'), RateLimitContentionError);
  });

  it('recovers per-key serialization after a transient store error without blocking other keys', async (t) => {
    const base = memoryStore();
    let failFirstA = true;
    const flaky = Object.create(base);
    flaky.namespace = (name: string) => {
      const ns = base.namespace(name);
      return Object.assign(Object.create(ns), {
        atomic: {
          getEntry: async (key: string) => {
            if (key === 'a' && failFirstA) {
              failFirstA = false;
              throw new Error('transient-store-error');
            }
            return ns.atomic.getEntry(key);
          },
          commit: (mutation: any) => ns.atomic.commit(mutation),
        },
      });
    };
    const limiter = new RateLimiter({ store: flaky, limit: 2, windowMs: 1e9 });
    const [firstA, secondA, firstB] = await Promise.allSettled([
      limiter.take('a'),
      limiter.take('a'),
      limiter.take('b'),
    ]);
    t.equal(firstA.status, 'rejected', 'first call on key a surfaces the store error');
    t.equal(secondA.status, 'fulfilled', 'subsequent call on key a runs after error');
    t.equal(firstA.status === 'rejected' && firstB.status === 'fulfilled', true);
    if (secondA.status === 'fulfilled') t.equal(secondA.value.allowed, true);
    if (firstB.status === 'fulfilled') t.equal(firstB.value.allowed, true);
  });

  it('wait() rejects with signal.reason when aborted during a contended take()', async (t) => {
    const controller = new AbortController();
    const abortReason = new Error('aborted-mid-take');
    const base = memoryStore();
    const store = Object.create(base);
    store.namespace = (name: string) => {
      const ns = base.namespace(name);
      return Object.assign(Object.create(ns), {
        atomic: {
          getEntry: (key: string) => ns.atomic.getEntry(key),
          commit: async () => {
            controller.abort(abortReason);
            return null;
          },
        },
      });
    };
    const limiter = new RateLimiter({
      store,
      limit: 1,
      windowMs: 1e9,
      maxContentionRetries: 1,
    });
    const caught = await limiter.wait('k', { signal: controller.signal }).catch((e) => e);
    t.equal(caught, abortReason, 'abort reason wins over RateLimitContentionError');
  });

  it('does not over-admit a token bucket shared across skewed frozen clocks', async (t) => {
    const store = memoryStore();
    const options = { store, limit: 2, windowMs: 1000, algorithm: 'token-bucket' as const };
    const ahead = new RateLimiter({ ...options, clock: () => 10_000 });
    const behind = new RateLimiter({ ...options, clock: () => 5_000 });
    let admitted = 0;
    for (let i = 0; i < 10; i++) {
      if ((await ahead.take('k')).allowed) admitted++;
      if ((await behind.take('k')).allowed) admitted++;
    }
    t.equal(admitted, 2);
  });

  it('clamps retryAfterMs to the window when the clock goes backwards', async (t) => {
    const c = clock(10_000);
    for (const algorithm of ['fixed-window', 'token-bucket'] as const) {
      c.now = 10_000;
      const limiter = new RateLimiter({ limit: 1, windowMs: 1000, algorithm, clock: c.read });
      t.equal((await limiter.take('k')).allowed, true);
      c.now = 0;
      const denied = await limiter.take('k');
      t.equal(denied.allowed, false, algorithm);
      t.ok(denied.retryAfterMs <= 1000, `${algorithm} retryAfterMs ${denied.retryAfterMs}`);
    }
  });

  it('admits a sliding-window request that fits exactly despite float rounding', async (t) => {
    // previous 15 weighted by 2/3 is 10.000000000000002 in binary floating point.
    const c = clock(0);
    const limiter = new RateLimiter({
      limit: 15,
      windowMs: 3,
      algorithm: 'sliding-window',
      clock: c.read,
    });
    t.equal((await limiter.take('k', { cost: 15 })).allowed, true);
    c.now = 4;
    t.equal((await limiter.take('k', { cost: 5 })).allowed, true);
    t.equal((await limiter.take('k')).allowed, false);
  });

  it('treats malformed stored state as absent', async (t) => {
    const store = memoryStore();
    await store.namespace('ns').expiration!.set('k', { count: 5, resetAt: 1 }, 60_000);
    const limiter = new RateLimiter({ store, namespace: 'ns', limit: 2, windowMs: 1000 });
    const decision = await limiter.take('k');
    t.equal(decision.allowed, true);
    t.equal(decision.remaining, 1);
  });

  it('reports the clock reading the decision was made at', async (t) => {
    const c = clock(1234);
    const limiter = new RateLimiter({ limit: 1, windowMs: 1000, clock: c.read });
    t.equal((await limiter.take('k')).now, 1234);
    c.now = 1500;
    const denied = await limiter.take('k');
    t.equal(denied.now, 1500);
    t.equal(denied.now + denied.retryAfterMs, 2234);
  });
});

describe('fino:ratelimit acquire, wait, and telemetry', () => {
  it('acquire throws a RateLimitError whose hint fino:retry honors', async (t) => {
    const c = clock(0);
    const limiter = new RateLimiter({
      limit: 1,
      windowMs: 250,
      algorithm: 'fixed-window',
      clock: c.read,
    });
    await limiter.acquire('k');
    const error = await limiter.acquire('k').catch((e) => e);
    t.ok(error instanceof RateLimitError);
    like(t, error, { name: 'RateLimitError', key: 'k', retryAfterMs: 250, retryAt: 250, limit: 1 });
    const delays: number[] = [];
    await retry(() => limiter.acquire('k'), {
      maxAttempts: 2,
      schedule: (callback, ms) => {
        delays.push(ms);
        c.now += ms;
        queueMicrotask(callback);
        return () => {};
      },
    });
    t.deepEqual(delays, [250]);
  });

  it('wait() rejects with the abort reason', async (t) => {
    const limiter = new RateLimiter({ limit: 1, windowMs: 1e9 });
    await limiter.take('k');
    const controller = new AbortController();
    const waiting = limiter.wait('k', { signal: controller.signal });
    controller.abort(new Error('stop'));
    await t.rejects(() => waiting, /stop/);
    await t.rejects(
      () => limiter.wait('k', { signal: AbortSignal.abort(new Error('pre')) }),
      /pre/,
    );
  });

  it('publishes denials, not admissions, on the fino:ratelimit topic', async (t) => {
    const events: RateLimitEvent[] = [];
    const handle = topic<RateLimitEvent>(RATE_LIMIT_TOPIC).subscribe((event) => events.push(event));
    try {
      const limiter = new RateLimiter({
        limit: 1,
        windowMs: 1e9,
        namespace: 'telemetry',
        algorithm: 'fixed-window',
      });
      await limiter.take('k');
      await limiter.take('k', { cost: 1 });
      t.equal(events.length, 1);
      like(t, events[0], {
        namespace: 'telemetry',
        algorithm: 'fixed-window',
        key: 'k',
        cost: 1,
        allowed: false,
      });
    } finally {
      handle.dispose();
    }
  });

  it('wait() advances on virtual time inside a simulated Realm', async (t) => {
    const wallStart = performance.now();
    const report = await simulate({
      entry: new URL('./fixtures/ratelimit-sim-guest.ts', import.meta.url).pathname,
      seed: 'ratelimit',
      overrides: [
        { pattern: 'fino:ratelimit', directive: 'inherit' },
        { pattern: 'fino:retry', directive: 'inherit' },
        { pattern: 'fino:store', directive: 'inherit' },
      ],
    });
    const hour = 3_600_000;
    // Each retry sleeps until the window resets plus at most 100ms of jitter.
    const { admittedAt } = report.result as { admittedAt: number[] };
    t.equal(admittedAt.length, 3);
    for (let i = 0; i < 3; i++) {
      t.ok(
        admittedAt[i]! >= i * hour && admittedAt[i]! <= i * hour + 100 * i,
        `admission ${i} at ${admittedAt[i]}`,
      );
    }
    t.ok(performance.now() - wallStart < 30_000, 'no real hours elapsed');
  });

  it('clamps backwards clock skew in sliding-window so used never exceeds previous + value', async (t) => {
    const c = clock(0);
    const limiter = new RateLimiter({
      limit: 10,
      windowMs: 100,
      algorithm: 'sliding-window',
      clock: c.read,
    });
    // Spend 4 in window 1, then advance to window 2 and spend 2 (previous=4, value=2).
    t.equal((await limiter.take('k', { cost: 4 })).allowed, true);
    c.now = 100;
    t.equal((await limiter.take('k', { cost: 2 })).allowed, true);

    // Step clock backwards by windowMs / 2; overlap must clamp to 1.0 (used = 6, not 8).
    c.now = 50;
    const decision = await limiter.take('k', { cost: 4 });
    t.equal(decision.allowed, true, 'backwards clock skew does not over-count previous window');
    t.equal(decision.remaining, 0);
  });

  it('clamps fixed-window remaining to >= 0 when limit is lower than stored usage', async (t) => {
    const c = clock(1_000);
    const store = memoryStore();
    const higher = new RateLimiter({
      store,
      namespace: 'shared-fw',
      limit: 10,
      windowMs: 100,
      algorithm: 'fixed-window',
      clock: c.read,
    });
    const lower = new RateLimiter({
      store,
      namespace: 'shared-fw',
      limit: 5,
      windowMs: 100,
      algorithm: 'fixed-window',
      clock: c.read,
    });
    await higher.take('k', { cost: 8 });
    const denied = await lower.take('k', { cost: 1 });
    t.equal(denied.allowed, false);
    t.equal(denied.remaining, 0, 'remaining is clamped to 0 instead of going negative');
  });
});
