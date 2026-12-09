import { describe, it } from 'fino:test/test';
import * as loop from 'internal:runtime/loop';
import { VirtualTimerQueue } from 'internal:runtime/virtual-timers';
const helpers = await import('../../js/internal/abort.ts');

/** Run `body` with Realm timers on a virtual clock that only `advance()` moves. */
async function onVirtualTime(body: (clock: VirtualTimerQueue) => Promise<void>): Promise<void> {
  const clock = new VirtualTimerQueue(0);
  loop._setVirtualTimerQueue(clock, () => true);
  try {
    await body(clock);
  } finally {
    loop._setVirtualTimerQueue(null);
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function trackedSignal() {
  const controller = new AbortController();
  const signal = controller.signal;
  const add = signal.addEventListener.bind(signal);
  const remove = signal.removeEventListener.bind(signal);
  let listeners = 0;
  signal.addEventListener = ((...args: Parameters<typeof add>) => {
    listeners++;
    add(...args);
  }) as typeof add;
  signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
    listeners--;
    remove(...args);
  }) as typeof remove;
  return { controller, signal, listeners: () => listeners };
}

describe('internal cancellation helpers', () => {
  it('releases a live deadline when its parent or owner aborts', (t) => {
    for (const fromParent of [true, false]) {
      const tracked = trackedSignal();
      let cancelled = 0;
      const scope = helpers.abortScope({
        signal: tracked.signal,
        timeoutMs: 10,
        schedule: () => () => cancelled++,
      });
      const reason = { fromParent };
      if (fromParent) tracked.controller.abort(reason);
      else scope.abort(reason);
      t.equal(scope.signal.reason, reason);
      t.equal(tracked.listeners(), 0);
      t.equal(cancelled, 1);
      scope.abort('later');
      scope.dispose();
      t.equal(scope.signal.reason, reason, 'first reason wins');
      t.equal(cancelled, 1, 'timer cancellation is owned exactly once');
    }
  });

  it('removes the parent subscription when deadline scheduling throws', (t) => {
    const tracked = trackedSignal();
    const reason = new Error('scheduler failed');
    let caught: unknown;
    try {
      helpers.abortScope({
        signal: tracked.signal,
        timeoutMs: 10,
        schedule: () => {
          throw reason;
        },
      });
    } catch (error) {
      caught = error;
    }
    t.equal(caught, reason);
    t.equal(tracked.listeners(), 0);
  });

  it('owns an abort subscription until disposal or first abort', (t) => {
    const tracked = trackedSignal();
    const reasons: unknown[] = [];
    const dispose = helpers.onAbort(tracked.signal, (reason) => reasons.push(reason));
    t.equal(tracked.listeners(), 1);
    tracked.controller.abort(null);
    t.deepEqual(reasons, [null]);
    t.equal(tracked.listeners(), 0);
    dispose();
    dispose();
    t.equal(tracked.listeners(), 0);
    const other = trackedSignal();
    const stop = helpers.onAbort(other.signal, () => reasons.push('unexpected'));
    stop();
    other.controller.abort();
    t.deepEqual(reasons, [null]);
    helpers.onAbort(tracked.signal, (reason) => reasons.push(reason));
    t.deepEqual(reasons, [null, null]);
    helpers.onAbort(undefined, () => reasons.push('unexpected'))();
  });

  it('does not start pre-aborted work and preserves the exact reason', async (t) => {
    const controller = new AbortController();
    const reason = { cancelled: true };
    controller.abort(reason);
    let called = false;
    let caught: unknown;
    try {
      await helpers.withAbort(() => {
        called = true;
      }, controller.signal);
    } catch (error) {
      caught = error;
    }
    t.equal(caught, reason);
    t.equal(called, false);
  });

  it('cleans up after success, rejection, synchronous failure and synchronous abort', async (t) => {
    const tracked = trackedSignal();
    t.equal(await helpers.withAbort(() => 42, tracked.signal), 42);
    t.equal(tracked.listeners(), 0);
    await t.rejects(
      () =>
        helpers.withAbort(() => {
          throw new Error('sync');
        }, tracked.signal),
      /sync/,
    );
    t.equal(tracked.listeners(), 0);
    await t.rejects(
      () => helpers.withAbort(() => Promise.reject(new Error('async')), tracked.signal),
      /async/,
    );
    t.equal(tracked.listeners(), 0);
    await t.rejects(
      () =>
        helpers.withAbort(() => {
          tracked.controller.abort(new Error('cancelled'));
          return 7;
        }, tracked.signal),
      /cancelled/,
    );
    t.equal(tracked.listeners(), 0);
  });

  it('rejects a cancelled wait and observes the unfinished operation safely', async (t) => {
    const tracked = trackedSignal();
    const work = deferred<number>();
    const result = helpers.withAbort(() => work.promise, tracked.signal);
    const check = t.rejects(() => result, /cancelled/);
    tracked.controller.abort(new Error('cancelled'));
    await check;
    t.equal(tracked.listeners(), 0);
    work.reject(new Error('late failure'));
    await Promise.resolve();
    await Promise.resolve();
    t.equal(await helpers.withAbort(() => Promise.resolve(9)), 9);
  });

  it('owns and disposes parent subscriptions and deadline timers', (t) => {
    const tracked = trackedSignal();
    let callback: (() => void) | null = null;
    let timers = 0;
    const schedule = (fire: () => void, delay: number) => {
      t.equal(delay, 12);
      timers++;
      callback = fire;
      return () => {
        if (callback !== null) {
          callback = null;
          timers--;
        }
      };
    };
    const reason = new Error('deadline');
    const scope = helpers.abortScope({
      signal: tracked.signal,
      timeoutMs: 12,
      timeoutReason: reason,
      schedule,
    });
    t.equal(tracked.listeners(), 1);
    t.equal(timers, 1);
    callback!();
    t.equal(scope.signal.reason, reason);
    t.equal(tracked.listeners(), 0);
    t.equal(timers, 0);
    scope.dispose();
    scope.dispose();
    const disposed = helpers.abortScope({ signal: tracked.signal, timeoutMs: 12, schedule });
    disposed.dispose();
    tracked.controller.abort('parent');
    t.equal(disposed.signal.aborted, false);
    t.equal(timers, 0);
    const inherited = helpers.abortScope({ signal: tracked.signal, timeoutMs: 12, schedule });
    t.equal(inherited.signal.reason, 'parent');
    t.equal(timers, 0, 'pre-aborted parents do not start a timer');
    t.throws(() => helpers.abortScope({ timeoutMs: -1 }), RangeError);
  });

  it('timeoutError is a TimeoutError DOMException that keeps the message', (t) => {
    const fallback = helpers.timeoutError();
    t.ok(fallback instanceof Error);
    t.ok(fallback instanceof DOMException);
    t.equal(fallback.name, 'TimeoutError');
    t.equal(fallback.message, 'The operation timed out.');
    t.equal(helpers.timeoutError('dns: slow').message, 'dns: slow');
  });

  it('withDeadline expires on the Realm timer with the standard TimeoutError', async (t) => {
    await onVirtualTime(async (clock) => {
      const work = deferred<number>();
      let seen: AbortSignal | undefined;
      const result = helpers.withDeadline(
        (signal) => {
          seen = signal;
          return work.promise;
        },
        { timeoutMs: 60_000 },
      );
      const check = t.rejects(
        () => result,
        (error: unknown) => {
          t.equal((error as Error).name, 'TimeoutError');
          return true;
        },
      );
      t.equal(clock.earliest(), 60_000, 'deadline is armed on the virtual clock');
      clock.advance();
      await check;
      t.equal(seen?.aborted, true, 'the operation observes expiry through its signal');
      t.equal(clock.earliest(), null, 'no timer remains after expiry');
      work.resolve(1);
    });
  });

  it('withDeadline settles first with the operation and releases its timer and parent', async (t) => {
    await onVirtualTime(async (clock) => {
      const tracked = trackedSignal();
      const value = await helpers.withDeadline(async () => 7, {
        signal: tracked.signal,
        timeoutMs: 1_000,
      });
      t.equal(value, 7);
      t.equal(tracked.listeners(), 0, 'parent subscription removed');
      t.equal(clock.earliest(), null, 'deadline timer cancelled');
      await t.rejects(
        () =>
          helpers.withDeadline(
            async () => {
              throw new Error('boom');
            },
            { timeoutMs: 1_000 },
          ),
        /boom/,
      );
      t.equal(clock.earliest(), null, 'timer cancelled after rejection');
    });
  });

  it('withDeadline forwards parent cancellation and custom expiry reasons', async (t) => {
    await onVirtualTime(async (clock) => {
      const tracked = trackedSignal();
      const parentReason = new Error('parent gone');
      const cancelled = helpers.withDeadline(() => new Promise<never>(() => {}), {
        signal: tracked.signal,
        timeoutMs: 1_000,
      });
      tracked.controller.abort(parentReason);
      t.equal(await cancelled.catch((error) => error), parentReason, 'exact parent reason');
      t.equal(clock.earliest(), null);

      const reason = new Error('domain timeout');
      const expired = helpers.withDeadline(() => new Promise<never>(() => {}), {
        timeoutMs: 5,
        timeoutReason: reason,
      });
      clock.advance();
      t.equal(await expired.catch((error) => error), reason, 'custom expiry reason');

      let started = 0;
      const pre = new AbortController();
      pre.abort('early');
      await t.rejects(
        () =>
          helpers.withDeadline(
            () => {
              started++;
              return 1;
            },
            { signal: pre.signal, timeoutMs: 5 },
          ),
        (error: unknown) => error === 'early',
      );
      t.equal(started, 0, 'pre-aborted parents do not start the operation');
      await t.rejects(() => helpers.withDeadline(() => 1, { timeoutMs: Number.NaN }), RangeError);
    });
  });

  it('withDeadline hands values that lose the race to onLate', async (t) => {
    await onVirtualTime(async (clock) => {
      const work = deferred<string>();
      const late: string[] = [];
      const result = helpers.withDeadline(() => work.promise, {
        timeoutMs: 10,
        onLate: (value) => late.push(value),
      });
      clock.advance();
      await t.rejects(() => result, /timed out/);
      work.resolve('socket');
      await Promise.resolve();
      await Promise.resolve();
      t.deepEqual(late, ['socket'], 'late value is released');

      const onTime: string[] = [];
      t.equal(
        await helpers.withDeadline(async () => 'ok', {
          timeoutMs: 10,
          onLate: (v) => onTime.push(v),
        }),
        'ok',
      );
      await Promise.resolve();
      t.deepEqual(onTime, [], 'a value that wins is not reported late');
    });
  });
  it('idleDeadline restarts one timer slot per wait and does not run between waits', async (t) => {
    let live = 0;
    let scheduled = 0;
    let fire: (() => void) | null = null;
    const schedule = (callback: () => void, delay: number) => {
      t.equal(delay, 30);
      scheduled++;
      live++;
      fire = callback;
      let cancelled = false;
      return () => {
        if (cancelled) return;
        cancelled = true;
        live--;
        fire = null;
      };
    };
    const reason = new Error('idle');
    const idle = helpers.idleDeadline(30, { timeoutReason: reason, schedule });
    for (let i = 0; i < 50; i++) {
      t.equal(await idle.race(Promise.resolve(i)), i);
      t.equal(live, 0, 'no timer runs between waits');
    }
    t.equal(scheduled, 50, 'one timer reset per wait');
    await t.rejects(() => idle.race(Promise.reject(new Error('read failed'))), /read failed/);
    t.equal(live, 0, 'a failed wait releases its timer');

    const pending = deferred<string>();
    const waiting = idle.race(pending.promise);
    t.equal(live, 1);
    const expire = fire!;
    live--; // a timer that fires is no longer live
    fire = null;
    expire();
    await t.rejects(
      () => waiting,
      (error: unknown) => error === reason,
    );
    await t.rejects(
      () => idle.race(Promise.resolve('late')),
      (error: unknown) => error === reason,
    );
    t.equal(live, 0, 'an expired deadline schedules nothing more');
    pending.resolve('ignored');

    const disposed = helpers.idleDeadline(30, { schedule });
    void disposed.race(new Promise(() => {}));
    t.equal(live, 1);
    disposed.dispose();
    disposed.dispose();
    t.equal(live, 0, 'dispose cancels the pending timer');
    t.throws(() => helpers.idleDeadline(-1), RangeError);
  });

  it('idleDeadline expires on the Realm timer with the standard TimeoutError', async (t) => {
    await onVirtualTime(async (clock) => {
      const idle = helpers.idleDeadline(25);
      const waiting = idle.race(new Promise(() => {}));
      t.equal(clock.earliest(), 25);
      clock.advance();
      await t.rejects(
        () => waiting,
        (error: unknown) => (error as Error).name === 'TimeoutError',
      );
    });
  });
  it('whenAborted resolves with the reason and holds one listener until then', async (t) => {
    t.equal(await helpers.whenAborted(AbortSignal.abort('early')), 'early');
    const tracked = trackedSignal();
    const waiting = helpers.whenAborted(tracked.signal);
    t.equal(tracked.listeners(), 1);
    tracked.controller.abort('late');
    t.equal(await waiting, 'late');
    t.equal(tracked.listeners(), 0, 'the listener is removed when it fires');
  });

  it('SharedOperation shares one run and aborts it only when every waiter leaves', async (t) => {
    const signals: AbortSignal[] = [];
    let release!: (value: number) => void;
    const start = (signal: AbortSignal) => {
      signals.push(signal);
      return new Promise<number>((resolve, reject) => {
        release = resolve;
        signal.addEventListener('abort', () => reject(signal.reason));
      });
    };
    const shared = new helpers.SharedOperation<number>();
    const a = new AbortController();
    const b = new AbortController();
    const first = shared.join(a.signal, start);
    const second = shared.join(b.signal, start);
    a.abort(new Error('a left'));
    await t.rejects(() => first, /a left/);
    t.equal(signals[0]!.aborted, false, 'one waiter leaving does not abort the run');
    release(7);
    t.equal(await second, 7);
    t.equal(await shared.join(undefined, start), 7, 'a success is cached');
    t.equal(signals.length, 1, 'one run');

    const lonely = new helpers.SharedOperation<number>();
    const c = new AbortController();
    const only = lonely.join(c.signal, start);
    c.abort(new Error('c left'));
    await t.rejects(() => only, /c left/);
    t.equal(signals[1]!.aborted, true, 'the last waiter leaving aborts the run');
    const again = lonely.join(undefined, start);
    t.equal(signals.length, 3, 'an abandoned run is restarted by the next join');
    release(9);
    t.equal(await again, 9);

    const pinned = new helpers.SharedOperation<number>({ cache: false });
    const d = new AbortController();
    const unsignalled = pinned.join(undefined, start);
    const leaving = pinned.join(d.signal, start);
    d.abort(new Error('d left'));
    await t.rejects(() => leaving, /d left/);
    t.equal(signals[3]!.aborted, false, 'a waiter without a signal pins the run');
    release(1);
    t.equal(await unsignalled, 1);
    t.equal(pinned.active, false, 'cache: false forgets the result');

    const failing = new helpers.SharedOperation<number>();
    await t.rejects(() => failing.join(undefined, () => Promise.reject(new Error('boom'))), /boom/);
    await t.rejects(
      () =>
        failing.join(undefined, () => {
          throw new Error('sync boom');
        }),
      /sync boom/,
      'a synchronous throw rejects and is forgotten',
    );
    t.equal(await failing.join(undefined, async () => 3), 3, 'failures are retried');

    const adopted = new helpers.SharedOperation<number>();
    const aborts: unknown[] = [];
    adopted.adopt(new Promise<number>(() => {}), (reason) => aborts.push(reason));
    const e = new AbortController();
    const waiting = adopted.join(e.signal, start);
    e.abort('e left');
    await t.rejects(() => waiting);
    t.deepEqual(aborts, ['e left'], 'an adopted run is aborted when its waiters leave');
    adopted.resolve(5);
    t.equal(await adopted.join(undefined, start), 5, 'resolve() serves a known value');
    adopted.abort('closed');
    t.equal(adopted.active, false, 'abort() forgets the result');
    await t.rejects(() => adopted.join(AbortSignal.abort('pre'), start));
  });
});
