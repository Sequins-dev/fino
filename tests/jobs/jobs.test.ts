/**
 * Tests for fino:jobs in local mode with an inline processor.
 */
import { describe, it } from 'fino:test/test';
import { Jobs, NonRetryableJobError } from 'fino:jobs';
import { task } from 'fino:task';
import { NonRetryableError, nonRetryable } from 'fino:retry';
import { sqliteAvailable } from 'fino:database/sqlite';
import { env, exit } from 'fino:process';
import * as loop from 'internal:runtime/loop';
import { JobsStore } from 'internal:jobs/store';
import { JobsService } from 'internal:jobs/service';
import { topic } from 'fino:context/topic';
import { otelRuntimeTopic } from 'fino:opentelemetry';

if (!sqliteAvailable) {
  if (env.FINO_REQUIRE_SQLITE === '1') throw new Error('sqlite required but unavailable');
  console.log('SKIP: sqlite unavailable');
  exit(0);
}

function tempPath(): string {
  return `/tmp/fino-jobs-api-test-${Math.floor(Math.random() * 1e9)}.db`;
}

describe('fino:jobs local mode', () => {
  it('stop releases an unused in-flight drain timeout', async (t) => {
    const handlesBefore = loop._activeHandleCounts();
    const jobs = await Jobs.open({
      path: tempPath(),
      closeTimeoutMs: 30_000,
    });
    await jobs.stop();
    const handlesAfter = loop._activeHandleCounts();
    t.equal(handlesAfter.timers, handlesBefore.timers, 'stop cancels its close grace timer');
  });
  it('closeTimeoutMs (and its closeTimeout alias) bounds stop() with a hung job', async (t) => {
    for (const option of ['closeTimeoutMs', 'closeTimeout'] as const) {
      let started!: () => void;
      const running = new Promise<void>((resolve) => {
        started = resolve;
      });
      let release!: () => void;
      const hang = new Promise<void>((resolve) => {
        release = resolve;
      });
      const stuck = task({
        name: `stuck-${option}`,
        run: async () => {
          started();
          await hang;
        },
      });
      const jobs = await Jobs.open({ path: tempPath(), tasks: [stuck], [option]: 50 });
      try {
        await jobs.push(`stuck-${option}`, {});
        await running;
        const before = performance.now();
        await jobs.stop();
        t.ok(
          performance.now() - before < 2_000,
          `${option} ends stop() instead of the 5s default grace`,
        );
      } finally {
        release();
      }
    }
  });
  it('pushes a job and runs it to completion', async (t) => {
    const echo = task({
      name: 'echo',
      run: async (input: { value: number }) => input.value * 2,
    });
    await using jobs = await Jobs.open({
      path: tempPath(),
      tasks: [echo],
    });
    const job = await jobs.push('echo', { value: 21 });
    const done = await jobs.wait(job.id, { timeoutMs: 10_000 });
    t.equal(done.status, 'done', 'job completed');
    t.equal(done.result, 42, 'handler result persisted');
  });
  it('job() tracks one job and stats() reports queue counts', async (t) => {
    const echo = task({
      name: 'signal-echo',
      run: async (input: { value: number }) => input.value,
    });
    await using jobs = await Jobs.open({
      path: tempPath(),
      tasks: [echo],
      pollIntervalMs: 50,
    });
    const stats = jobs.stats();
    const statSnapshots: number[] = [];
    const disposeStats = stats.subscribe((value) => statSnapshots.push(value.pending));
    const job = await jobs.push('signal-echo', { value: 7 }, { delay: 30_000 });
    const watched = jobs.job(job.id);
    const statuses: string[] = [];
    const disposeJob = watched.subscribe((value) => {
      if (value) statuses.push(value.status);
    });
    for (let attempt = 0; attempt < 200 && stats.get().pending < 1; attempt++) {
      await loop.timeout(50);
    }
    t.ok(stats.get().pending >= 1, 'delayed job is counted as pending');
    t.equal(await jobs.cancel(job.id), true, 'pending job can be cancelled');
    const done = await jobs.wait(job.id, { timeoutMs: 10_000 });
    for (let attempt = 0; attempt < 200 && watched.get()?.status !== 'cancelled'; attempt++) {
      await loop.timeout(50);
    }
    t.equal(done.status, 'cancelled', 'job reached a terminal state');
    t.equal(watched.get()?.status, 'cancelled', 'job signal retains terminal state');
    t.ok(statuses.includes('cancelled'), 'job subscriber saw terminal state');
    t.ok(
      statSnapshots.some((pending) => pending >= 1),
      'stats subscriber saw pending count',
    );
    disposeJob();
    disposeStats();
  });
  it('honors delay before running', async (t) => {
    const stamps: number[] = [];
    const stamp = task({
      name: 'stamp',
      run: async () => {
        stamps.push(Date.now());
        return null;
      },
    });
    await using jobs = await Jobs.open({
      path: tempPath(),
      tasks: [stamp],
    });
    const before = Date.now();
    const job = await jobs.push('stamp', null, { delay: 120 });
    await jobs.wait(job.id, { timeoutMs: 10_000 });
    t.ok(stamps[0]! - before >= 100, `job waited for its delay (${stamps[0]! - before}ms)`);
  });
  it('retries with backoff then dead-letters', async (t) => {
    let attempts = 0;
    const flaky = task({
      name: 'flaky',
      run: async () => {
        attempts++;
        throw new Error(`attempt ${attempts} failed`);
      },
    });
    await using jobs = await Jobs.open({
      path: tempPath(),
      tasks: [flaky],
    });
    const job = await jobs.push('flaky', null, {
      retry: {
        maxAttempts: 3,
        baseMs: 20,
        maxMs: 40,
        jitter: false,
      },
    });
    const dead = await jobs.wait(job.id, { timeoutMs: 15_000 });
    t.equal(dead.status, 'dead', 'exhausted job dead-letters');
    t.equal(attempts, 3, 'ran exactly maxAttempts times');
    t.ok(/attempt 3 failed/.test(dead.error?.message ?? ''), 'last error recorded');
  });
  it('NonRetryableJobError skips remaining attempts', async (t) => {
    let attempts = 0;
    const hopeless = task({
      name: 'hopeless',
      run: async () => {
        attempts++;
        throw new NonRetryableJobError('bad input');
      },
    });
    await using jobs = await Jobs.open({
      path: tempPath(),
      tasks: [hopeless],
    });
    const job = await jobs.push('hopeless', null, {
      retry: { maxAttempts: 5, baseMs: 10 },
    });
    const dead = await jobs.wait(job.id, { timeoutMs: 10_000 });
    t.equal(dead.status, 'dead', 'non-retryable error dead-letters immediately');
    t.equal(attempts, 1, 'no retries were attempted');
  });
  it('any fino:retry non-retryable marker dead-letters a job', async (t) => {
    const attempts = { generic: 0, branded: 0 };
    const generic = task({
      name: 'generic-non-retryable',
      run: async () => {
        attempts.generic++;
        throw new NonRetryableError('permanent');
      },
    });
    const branded = task({
      name: 'branded-non-retryable',
      run: async () => {
        attempts.branded++;
        throw nonRetryable(new Error('declined'));
      },
    });
    await using jobs = await Jobs.open({ path: tempPath(), tasks: [generic, branded] });
    const retry = { maxAttempts: 5, baseMs: 10 };
    const a = await jobs.push('generic-non-retryable', null, { retry });
    const b = await jobs.push('branded-non-retryable', null, { retry });
    t.equal((await jobs.wait(a.id, { timeoutMs: 10_000 })).status, 'dead');
    t.equal((await jobs.wait(b.id, { timeoutMs: 10_000 })).status, 'dead');
    t.deepEqual(attempts, { generic: 1, branded: 1 }, 'neither job was retried');
  });
  it('rejects an invalid retry policy when the job or schedule is created', async (t) => {
    const noop = task({ name: 'noop-policy', run: async () => null });
    await using jobs = await Jobs.open({ path: tempPath(), tasks: [noop] });
    await t.rejects(
      () => jobs.push('noop-policy', null, { retry: { baseMs: -1 } }),
      /retry\.baseMs must be a finite non-negative number/,
    );
    await t.rejects(
      () => jobs.push('noop-policy', null, { retry: { maxMs: Number.NaN } }),
      RangeError,
    );
    await t.rejects(
      () => jobs.push('noop-policy', null, { retry: { jitter: 'yes' as any } }),
      /retry\.jitter must be a boolean/,
    );
    await t.rejects(
      () =>
        jobs.schedule('bad-policy', 'noop-policy', null, { every: '1h', retry: { factor: -2 } }),
      /retry\.factor/,
    );
  });
  it('retry() requeues a dead job', async (t) => {
    let failFirst = true;
    const flaky = task({
      name: 'second-chance',
      run: async () => {
        if (failFirst) {
          failFirst = false;
          throw new NonRetryableJobError('first time fails');
        }
        return 'recovered';
      },
    });
    await using jobs = await Jobs.open({
      path: tempPath(),
      tasks: [flaky],
    });
    const job = await jobs.push('second-chance', null);
    const dead = await jobs.wait(job.id, { timeoutMs: 10_000 });
    t.equal(dead.status, 'dead', 'first run dead-lettered');
    t.equal(await jobs.retry(job.id), true, 'retry requeued');
    const done = await jobs.wait(job.id, { timeoutMs: 10_000 });
    t.equal(done.status, 'done', 'requeued job completed');
    t.equal(done.result, 'recovered', 'second run result recorded');
  });
  it('announces cancel and requeue so watchers refresh without reconciling', async (t) => {
    let failFirst = true;
    const flaky = task({
      name: 'announced',
      run: async () => {
        if (failFirst) {
          failFirst = false;
          throw new NonRetryableJobError('first time fails');
        }
        return 'recovered';
      },
    });
    await using jobs = await Jobs.open({ path: tempPath(), tasks: [flaky] });
    const events: Array<{ operation: string; jobId: unknown; queue: unknown; status: unknown }> =
      [];
    const subscriptions = (['cancel', 'requeue'] as const).map((operation) =>
      topic<Record<string, unknown>>(otelRuntimeTopic('jobs', 'job', operation)).subscribe(
        (event) => {
          events.push({ operation, jobId: event.jobId, queue: event.queue, status: event.status });
        },
      ),
    );
    try {
      const dead = await jobs.push('announced', null, { queue: 'audit' });
      t.equal((await jobs.wait(dead.id, { timeoutMs: 10_000 })).status, 'dead');
      t.equal(await jobs.retry(dead.id), true, 'dead job requeued');
      t.deepEqual(
        events,
        [{ operation: 'requeue', jobId: dead.id, queue: 'audit', status: 'pending' }],
        'requeue is announced once the store changed',
      );
      t.equal((await jobs.wait(dead.id, { timeoutMs: 10_000 })).status, 'done');

      const delayed = await jobs.push('announced', null, { delay: '1h', queue: 'audit' });
      t.equal(await jobs.cancel(delayed.id), true, 'pending job cancelled');
      t.equal(await jobs.cancel(delayed.id), false, 'a second cancel changes nothing');
      t.deepEqual(
        events.slice(1),
        [{ operation: 'cancel', jobId: delayed.id, queue: 'audit', status: 'cancelled' }],
        'only the cancel that changed state is announced',
      );

      // A watcher refreshes on that event rather than its five-second reconcile.
      // The requeued job may already be claimed when the watcher reads it, so
      // any status after `cancelled` shows the refresh happened.
      const watched = jobs.job(delayed.id);
      const statuses: string[] = [];
      let leftCancelled!: () => void;
      const refreshed = new Promise<void>((resolve) => {
        leftCancelled = resolve;
      });
      const stop = watched.subscribe((value) => {
        if (!value) return;
        statuses.push(value.status);
        if (value.status !== 'cancelled') leftCancelled();
      });
      try {
        while (statuses.length === 0) await loop.timeout(10);
        t.equal(statuses[0], 'cancelled', 'the watcher starts from the cancelled state');
        t.equal(await jobs.retry(delayed.id), true, 'cancelled job requeued');
        const reconcile = loop.timeout(4_000);
        const winner = await Promise.race([
          refreshed.then(() => 'event'),
          reconcile.then(() => 'reconcile'),
        ]);
        reconcile.cancel();
        t.equal(winner, 'event', 'the watcher saw the requeue before any reconcile');
        t.equal(events.at(-1)?.operation, 'requeue');
        t.equal((await jobs.wait(delayed.id, { timeoutMs: 10_000 })).status, 'done');
      } finally {
        stop();
      }
    } finally {
      for (const subscription of subscriptions) subscription.dispose();
    }
  });
  it('keeps a cancel or requeue that happened when its announcement cannot read the job', async (t) => {
    const recovering = task({ name: 'announce-unreadable', run: async () => 'ran' });
    await using jobs = await Jobs.open({ path: tempPath(), tasks: [recovering] });
    const events: Array<Record<string, unknown>> = [];
    const subscriptions = (['cancel', 'requeue'] as const).map((operation) =>
      topic<Record<string, unknown>>(otelRuntimeTopic('jobs', 'job', operation)).subscribe(
        (event) => {
          events.push({ operation, jobId: event.jobId, status: event.status });
        },
      ),
    );
    const job = await jobs.push('announce-unreadable', null, { delay: '1h' });
    const getJob = JobsStore.prototype.getJob;
    JobsStore.prototype.getJob = () => Promise.reject(new Error('store unavailable'));
    let cancelled: boolean;
    let requeued: boolean;
    try {
      cancelled = await jobs.cancel(job.id);
      requeued = await jobs.retry(job.id);
    } finally {
      JobsStore.prototype.getJob = getJob;
      for (const subscription of subscriptions) subscription.dispose();
    }
    t.equal(cancelled, true, 'the cancel still reports its change');
    t.equal(requeued, true, 'the requeue still reports its change');
    t.deepEqual(
      events,
      [
        { operation: 'cancel', jobId: job.id, status: undefined },
        { operation: 'requeue', jobId: job.id, status: undefined },
      ],
      'both are announced without the unreadable details',
    );
    const done = await jobs.wait(job.id, { timeoutMs: 10_000 });
    t.equal(done.status, 'done', 'the requeued job was woken and ran');
  });
  it('cancels a pending job', async (t) => {
    const never = task({
      name: 'never-runs',
      run: async () => null,
    });
    await using jobs = await Jobs.open({
      path: tempPath(),
      tasks: [never],
    });
    const job = await jobs.push('never-runs', null, { delay: '1h' });
    t.equal(await jobs.cancel(job.id), true, 'pending job cancelled');
    const cancelled = await jobs.wait(job.id, { timeoutMs: 1_000 });
    t.equal(cancelled.status, 'cancelled', 'terminal state is cancelled');
  });
  it('dedupes active pushes by key', async (t) => {
    const slow = task({
      name: 'slow-dedupe',
      run: async () => {
        await loop.timeout(100);
        return 'done';
      },
    });
    await using jobs = await Jobs.open({
      path: tempPath(),
      tasks: [slow],
    });
    const first = await jobs.push('slow-dedupe', null, { key: 'once' });
    const second = await jobs.push('slow-dedupe', null, { key: 'once' });
    t.equal(second.id, first.id, 'active dedupe returns the existing job');
    await jobs.wait(first.id, { timeoutMs: 10_000 });
  });
  it('interval schedules fire repeatedly', async (t) => {
    let fired = 0;
    const tickTask = task({
      name: 'tick',
      run: async () => {
        fired++;
        return fired;
      },
    });
    await using jobs = await Jobs.open({
      path: tempPath(),
      tasks: [tickTask],
      pollIntervalMs: 50,
    });
    await jobs.schedule('ticker', 'tick', null, { every: '150ms' });
    const deadline = Date.now() + 10_000;
    while (fired < 2 && Date.now() < deadline) await loop.timeout(50);
    t.ok(fired >= 2, `schedule fired repeatedly (${fired} times)`);
    await jobs.unschedule('ticker');
  });
  it('overlap: skip does not stack runs of a slow task', async (t) => {
    let concurrent = 0;
    let maxConcurrent = 0;
    let runs = 0;
    const slow = task({
      name: 'slow-cron',
      run: async () => {
        runs++;
        concurrent++;
        maxConcurrent = Math.max(maxConcurrent, concurrent);
        await loop.timeout(400);
        concurrent--;
        return null;
      },
    });
    await using jobs = await Jobs.open({
      path: tempPath(),
      tasks: [slow],
      concurrency: 4,
      pollIntervalMs: 50,
    });
    await jobs.schedule('slow-cron', 'slow-cron', null, {
      every: '100ms',
      overlap: 'skip',
    });
    const deadline = Date.now() + 5_000;
    while (runs < 2 && Date.now() < deadline) await loop.timeout(50);
    t.ok(runs >= 1, 'schedule fired');
    t.equal(maxConcurrent, 1, 'overlapping firings were skipped');
    await jobs.unschedule('slow-cron');
  });
  it('a retrying job stays pending with its error and wait() resolves on the retry', async (t) => {
    let attempts = 0;
    let failed!: () => void;
    const firstFailure = new Promise<void>((resolve) => (failed = resolve));
    const onceFlaky = task({
      name: 'once-flaky',
      run: async () => {
        attempts++;
        if (attempts === 1) {
          failed();
          throw new Error('transient');
        }
        return 'ok';
      },
    });
    await using jobs = await Jobs.open({ path: tempPath(), tasks: [onceFlaky] });
    const job = await jobs.push('once-flaky', null, {
      retry: { maxAttempts: 3, baseMs: 400, maxMs: 400, jitter: false },
    });
    const waited = jobs.wait(job.id, { timeoutMs: 10_000 });
    await firstFailure;
    let between = await jobs.get(job.id);
    for (let i = 0; i < 100 && between?.error === null; i++) {
      await loop.timeout(5);
      between = await jobs.get(job.id);
    }
    t.equal(between?.status, 'pending', 'a failure awaiting retry is pending, not terminal');
    t.equal(between?.error?.message, 'transient', 'the pending job records the last failure');
    const final = await waited;
    t.equal(final.status, 'done', 'wait() kept waiting through the retry');
    t.equal(attempts, 2, 'the retry ran');
    const stats = await new Promise<Record<string, unknown>>((resolve) => {
      const signal = jobs.stats();
      const dispose = signal.subscribe((value) => {
        if (value.done >= 1) {
          queueMicrotask(() => dispose());
          resolve({ ...value });
        }
      });
    });
    t.deepEqual(
      Object.keys(stats).sort(),
      ['cancelled', 'dead', 'done', 'oldestPendingAt', 'pending', 'running', 'waiting'],
      'stats have no count for the never-written error status',
    );
  });
  it('wait() resolves a job its signal missed finishing instead of timing out', async (t) => {
    const quick = task({ name: 'missed-finish', run: async () => 'ran' });
    await using jobs = await Jobs.open({ path: tempPath(), tasks: [quick] });
    // Serve stale pending rows so the watch signal never observes completion,
    // as when another writer finishes the job without a local event.
    const getJob = JobsStore.prototype.getJob;
    let stale = true;
    JobsStore.prototype.getJob = async function (this: JobsStore, id: string) {
      const job = await getJob.call(this, id);
      return stale && job !== null ? { ...job, status: 'pending' as const, result: null } : job;
    };
    let final;
    try {
      const job = await jobs.push('missed-finish', null);
      const waited = jobs.wait(job.id, { timeoutMs: 400 });
      for (let i = 0; i < 200; i++) {
        const [row] = await jobs.list({ status: 'done' });
        if (row?.id === job.id) break;
        await loop.timeout(10);
      }
      stale = false;
      final = await waited;
    } finally {
      JobsStore.prototype.getJob = getJob;
    }
    t.equal(final.status, 'done', 'the timeout re-read found the terminal job');
    t.equal(final.result, 'ran', 'the final record is returned');
  });
  it('wait() rejects at its timeout even when the final read fails', async (t) => {
    await using jobs = await Jobs.open({ path: tempPath() });
    const job = await jobs.push('unprocessed', null, { delay: '1h' });
    const getJob = JobsStore.prototype.getJob;
    let outcome: string;
    try {
      const waited = jobs.wait(job.id, { timeoutMs: 100 });
      await loop.timeout(20);
      JobsStore.prototype.getJob = () => Promise.reject(new Error('store unavailable'));
      outcome = await Promise.race([
        waited.then(
          () => 'resolved',
          (err: Error) => err.message,
        ),
        loop.timeout(3_000).then(() => 'hung'),
      ]);
    } finally {
      JobsStore.prototype.getJob = getJob;
    }
    t.equal(outcome, `timed out waiting for job ${job.id}`, 'the wait settles with a timeout');
  });
  it('service waitFor never sleeps past its deadline', async (t) => {
    await using svc = await JobsService.open({ path: tempPath() });
    const job = await svc.push('unprocessed', null, { delay: '1h' });
    const timeoutMs = 700;
    // Record when each poll sleep would wake; the service poller is not
    // started, so every timer armed during the wait is a waitFor sleep.
    const realSetTimeout = globalThis.setTimeout;
    const wakes: number[] = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      wakes.push(Date.now() + (ms ?? 0));
      return realSetTimeout(fn, ms);
    }) as typeof setTimeout;
    const deadline = Date.now() + timeoutMs;
    let message = '';
    try {
      await svc.waitFor(job.id, { timeoutMs });
    } catch (err) {
      message = (err as Error).message;
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    t.equal(message, `timed out waiting for job ${job.id} (status: pending)`, 'times out');
    t.ok(wakes.length > 0, 'polled with sleeps');
    const latest = Math.max(...wakes);
    // A small slack absorbs the clock tick between computing the deadline
    // here and inside waitFor; unclamped 250ms sleeps overshoot by far more.
    t.ok(latest <= deadline + 5, `last sleep wakes ${latest - deadline}ms after the deadline`);
  });
  it('rejects duplicate task names across processors', async (t) => {
    const a = task({
      name: 'dupe',
      run: async () => null,
    });
    const b = task({
      name: 'dupe',
      run: async () => null,
    });
    await using jobs = await Jobs.open({
      path: tempPath(),
      tasks: [a],
    });
    let threw = false;
    try {
      await jobs.process({ tasks: [b] });
    } catch (err) {
      threw = true;
      t.ok(
        /already handled/.test(err instanceof Error ? err.message : ''),
        'duplicate registration explains itself',
      );
    }
    t.ok(threw, 'duplicate task name rejected');
  });
  it('enforces per-job timeoutMs by aborting signal and failing hung jobs promptly', async (t) => {
    let observedAborted = false;
    let releaseHung!: () => void;
    const hungGate = new Promise<void>((resolve) => {
      releaseHung = resolve;
    });
    const slowTask = task({
      name: 'slow-timeout-task',
      run: async (_input: unknown, ctx) => {
        ctx.signal.addEventListener('abort', () => {
          observedAborted = true;
        });
        await hungGate;
        return 'too-late';
      },
    });
    const fastTask = task({
      name: 'fast-timeout-task',
      run: async (input: unknown) => (input as { value: number }).value * 2,
    });
    await using jobs = await Jobs.open({
      path: tempPath(),
      tasks: [slowTask, fastTask],
    });
    try {
      const started = Date.now();
      const slow = await jobs.push('slow-timeout-task', null, {
        timeoutMs: 60,
        retry: { maxAttempts: 1 },
      });
      const finalSlow = await jobs.wait(slow.id, { timeoutMs: 3_000 });
      const elapsed = Date.now() - started;
      t.equal(finalSlow.status, 'dead', 'timed-out job with maxAttempts=1 transitions to dead');
      t.match(finalSlow.error?.message ?? '', /timed out after 60ms/i);
      t.equal(observedAborted, true, 'task AbortSignal was aborted on timeout');
      t.ok(elapsed < 1_500, `job failed promptly (${elapsed}ms) instead of hanging`);

      const fast = await jobs.push('fast-timeout-task', { value: 21 }, { timeoutMs: 500 });
      const finalFast = await jobs.wait(fast.id, { timeoutMs: 3_000 });
      t.equal(finalFast.status, 'done', 'fast job within timeoutMs succeeds');
      t.equal(finalFast.result, 42);
    } finally {
      releaseHung();
    }
  });
});
