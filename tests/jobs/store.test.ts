/**
 * Tests for internal:jobs/store — claims, leases, dedupe, and wake math.
 *
 * The first test gates the UPDATE...RETURNING claim strategy; if it fails,
 * the store must fall back to a manual BEGIN IMMEDIATE claim.
 */
import { describe, it } from 'fino:test/test';
import { JobsStore, backoffDelayMs } from 'internal:jobs/store';
import { sqliteAvailable } from 'fino:database/sqlite';
import { env, exit } from 'fino:process';
import { sqliteStore, updateStoreValue } from 'fino:store';
import {
  deleteWorkflowRun,
  listWorkflowRuns,
  loadWorkflowRun,
  saveWorkflowRun,
} from 'fino:workflow';

if (!sqliteAvailable) {
  if (env.FINO_REQUIRE_SQLITE === '1') throw new Error('sqlite required but unavailable');
  console.log('SKIP: sqlite unavailable');
  exit(0);
}

function tempPath(): string {
  return `/tmp/fino-jobs-store-test-${Math.floor(Math.random() * 1e9)}.db`;
}

describe('JobsStore', () => {
  it('claims atomically via UPDATE...RETURNING (strategy gate)', async (t) => {
    await using store = await JobsStore.open(`sqlite://${tempPath()}`);
    await store.insertJob({ queue: 'default', task: 'a', input: 1, runAt: Date.now() - 10 });
    await store.insertJob({ queue: 'default', task: 'b', input: 2, runAt: Date.now() - 5 });
    const claimed = await store.claimReady('me', 30_000, 5);
    t.equal(claimed.length, 2, 'RETURNING claim returned both due jobs');
    t.equal(claimed[0]!.status, 'claimed', 'claimed status applied');
    t.equal(claimed[0]!.attempts, 1, 'claim from pending consumed an attempt');
    t.equal((await store.claimReady('me', 30_000, 5)).length, 0, 'no double-claim');
  });
  it('two connections claim disjoint sets', async (t) => {
    const path = tempPath();
    await using a = await JobsStore.open(path);
    await using b = await JobsStore.open(path);
    for (let i = 0; i < 10; i++) {
      await a.insertJob({ queue: 'default', task: `t${i}`, input: i, runAt: Date.now() - 1 });
    }
    const fromA: Awaited<ReturnType<typeof a.claimReady>> = [];
    const fromB: typeof fromA = [];
    // Interleave claims until the queue drains; flock contention surfaces as
    // busy errors that a claimer simply retries.
    for (let round = 0; round < 40 && fromA.length + fromB.length < 10; round++) {
      const [ra, rb] = await Promise.allSettled([
        a.claimReady('worker-a', 30_000, 2),
        b.claimReady('worker-b', 30_000, 2),
      ]);
      if (ra.status === 'fulfilled') fromA.push(...ra.value);
      if (rb.status === 'fulfilled') fromB.push(...rb.value);
    }
    const ids = new Set([...fromA.map((j) => j.id), ...fromB.map((j) => j.id)]);
    t.equal(fromA.length + fromB.length, 10, 'every job claimed exactly once across connections');
    t.equal(ids.size, 10, 'no job claimed twice');
  });
  it('concurrent claimants on one connection get disjoint sets', async (t) => {
    await using store = await JobsStore.open(tempPath());
    for (let i = 0; i < 10; i++) {
      await store.insertJob({ queue: 'default', task: `t${i}`, input: i, runAt: Date.now() - 1 });
    }
    const [fromA, fromB] = await Promise.all([
      store.claimReady('worker-a', 30_000, 6),
      store.claimReady('worker-b', 30_000, 6),
    ]);
    const ids = new Set([...fromA.map((j) => j.id), ...fromB.map((j) => j.id)]);
    t.equal(fromA.length + fromB.length, 10, 'every job claimed exactly once across claimants');
    t.equal(ids.size, 10, 'no job claimed twice');
  });
  it('exposes a workflow store on the same connection', async (t) => {
    await using store = await JobsStore.open(tempPath());
    const wf = store.workflowStore();
    const state = {
      runId: 'wf-1',
      workflowId: 'demo',
      status: 'waiting' as const,
      cursor: 0,
      input: null,
      steps: [],
      state: {},
      signals: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    await saveWorkflowRun(wf, state);
    const loaded = await loadWorkflowRun(wf, 'wf-1');
    t.equal(loaded?.workflowId, 'demo', 'round-trips workflow state');
    t.equal(
      (await listWorkflowRuns(wf, { status: 'waiting' })).length,
      1,
      'list filters by status',
    );
    await deleteWorkflowRun(wf, 'wf-1');
    t.equal(await loadWorkflowRun(wf, 'wf-1'), null, 'delete removes the run');
  });
  it('dedupes active jobs per (queue, key) and frees the key on completion', async (t) => {
    await using store = await JobsStore.open(tempPath());
    const first = await store.insertJob({
      queue: 'q',
      task: 'send',
      input: 1,
      runAt: Date.now(),
      dedupeKey: 'k1',
    });
    t.equal(first.deduped, false, 'first push inserts');
    const dup = await store.insertJob({
      queue: 'q',
      task: 'send',
      input: 2,
      runAt: Date.now(),
      dedupeKey: 'k1',
    });
    t.equal(dup.deduped, true, 'second push dedupes');
    t.equal(dup.job.id, first.job.id, 'existing active job returned');
    const other = await store.insertJob({
      queue: 'other',
      task: 'send',
      input: 3,
      runAt: Date.now(),
      dedupeKey: 'k1',
    });
    t.equal(other.deduped, false, 'same key in another queue is distinct');
    await store.markDone(first.job.id, null);
    const again = await store.insertJob({
      queue: 'q',
      task: 'send',
      input: 4,
      runAt: Date.now(),
      dedupeKey: 'k1',
    });
    t.equal(again.deduped, false, 'terminal job frees the dedupe key');
  });
  it('sweeps expired leases: requeue with backoff, dead-letter when exhausted', async (t) => {
    await using store = await JobsStore.open(tempPath());
    // Every step gets an explicit time: the store never reads the clock, so
    // the requeue delay is measured from the sweep, not from a later
    // Date.now() that a slow run can push past it.
    const start = 1_000_000;
    const sweepAt = start + 100;
    const fixed = await store.insertJob({
      queue: 'default',
      task: 'retryable',
      input: null,
      runAt: start - 1,
      maxAttempts: 3,
      backoff: { maxAttempts: 3, baseMs: 500, factor: 2, maxMs: 60_000, jitter: false },
    });
    // The default policy uses full jitter: any delay in [0, 1000) is valid.
    const jittered = await store.insertJob({
      queue: 'default',
      task: 'retryable',
      input: null,
      runAt: start - 1,
      maxAttempts: 3,
    });
    const doomed = await store.insertJob({
      queue: 'default',
      task: 'doomed',
      input: null,
      runAt: start - 1,
      maxAttempts: 1,
    });
    const claimed = await store.claimReady('me', 50, 10, start);
    t.equal(claimed.length, 3, 'all jobs claimed');
    t.equal((await store.sweepLeases(start + 49)).length, 0, 'unexpired leases are left alone');
    const swept = await store.sweepLeases(sweepAt);
    t.equal(swept.length, 3, 'every lease expired');
    const requeued = (await store.getJob(fixed.job.id))!;
    t.equal(requeued.status, 'pending', 'attempts remaining → requeued');
    t.equal(requeued.runAt, sweepAt + 500, 'requeue applied the backoff delay from the sweep');
    const spread = (await store.getJob(jittered.job.id))!;
    t.equal(spread.status, 'pending', 'jittered job requeued');
    t.ok(
      spread.runAt >= sweepAt && spread.runAt < sweepAt + 1000,
      'jittered delay lies within the full-jitter window',
    );
    const dead = (await store.getJob(doomed.job.id))!;
    t.equal(dead.status, 'dead', 'attempts exhausted → dead-lettered');
    t.ok(/lease expired/.test(dead.error?.message ?? ''), 'dead-letter reason recorded');
  });
  it('claiming a waiting job does not consume an attempt', async (t) => {
    await using store = await JobsStore.open(tempPath());
    const { job } = await store.insertJob({
      queue: 'default',
      task: 'durable',
      input: null,
      runAt: Date.now() - 1,
      maxAttempts: 2,
    });
    const [first] = await store.claimReady('me', 30_000, 1);
    t.equal(first!.attempts, 1, 'pending claim consumed attempt');
    await store.markWaiting(
      job.id,
      'wf-run-1',
      { type: 'timer', dueAt: Date.now() - 1 },
      Date.now() - 1,
    );
    const [resumed] = await store.claimReady('me', 30_000, 1);
    t.equal(resumed!.id, job.id, 'waiting job reclaimed when due');
    t.equal(resumed!.attempts, 1, 'waiting claim did not consume an attempt');
    t.equal(resumed!.workflowRunId, 'wf-run-1', 'workflow linkage preserved');
  });
  it('orders claims by priority then run_at', async (t) => {
    await using store = await JobsStore.open(tempPath());
    const now = Date.now();
    await store.insertJob({
      queue: 'default',
      task: 'low-old',
      input: null,
      runAt: now - 100,
      priority: 0,
    });
    await store.insertJob({
      queue: 'default',
      task: 'high-new',
      input: null,
      runAt: now - 10,
      priority: 5,
    });
    const claimed = await store.claimReady('me', 30_000, 2);
    t.equal(claimed[0]!.task, 'high-new', 'higher priority first');
    t.equal(claimed[1]!.task, 'low-old', 'then older run_at');
  });
  it('computes nextWakeAt across jobs, leases, and schedules', async (t) => {
    await using store = await JobsStore.open(tempPath());
    t.equal(await store.nextWakeAt(), null, 'empty store has no wake');
    const soon = Date.now() + 5_000;
    await store.insertJob({ queue: 'default', task: 'later', input: null, runAt: soon });
    t.equal(await store.nextWakeAt(), soon, 'pending job run_at drives wake');
    await store.upsertSchedule({
      id: 'nightly',
      task: 'later',
      input: null,
      queue: 'default',
      spec: '@daily',
      overlap: 'skip',
      catchup: 'skip',
      retry: null,
      nextRunAt: soon - 1_000,
    });
    t.equal(await store.nextWakeAt(), soon - 1_000, 'earlier schedule wins');
  });
  it('cancel and retry transitions', async (t) => {
    await using store = await JobsStore.open(tempPath());
    const { job } = await store.insertJob({
      queue: 'default',
      task: 'x',
      input: null,
      runAt: Date.now(),
    });
    t.equal(await store.cancel(job.id), true, 'pending job cancels');
    t.equal(await store.cancel(job.id), false, 'terminal job does not cancel again');
    t.equal(await store.retry(job.id), true, 'cancelled job can be retried');
    const retried = (await store.getJob(job.id))!;
    t.equal(retried.status, 'pending', 'retry requeues');
    t.equal(retried.attempts, 0, 'retry resets attempts');
  });
  it('backoff delay uses full jitter over [0, cap)', (t) => {
    const policy = { maxAttempts: 5, baseMs: 1000, factor: 2, maxMs: 6_000, jitter: true };
    t.equal(
      backoffDelayMs(policy, 3, () => 0),
      0,
      'the lowest sample retries immediately',
    );
    t.equal(
      backoffDelayMs(policy, 3, () => 0.25),
      1000,
      'samples scale the whole window',
    );
    t.equal(
      backoffDelayMs(policy, 3, () => 0.5),
      2000,
      'the midpoint is half the cap',
    );
    t.equal(
      backoffDelayMs(policy, 5, () => 0.5),
      3000,
      'the window is clamped to maxMs',
    );
    t.ok(backoffDelayMs(policy, 3, () => 1 - 2 ** -53) < 4000, 'the cap itself is excluded');
    t.equal(
      backoffDelayMs({ ...policy, jitter: false }, 3, () => 0),
      4000,
      'no-jitter is exact',
    );
    t.equal(
      backoffDelayMs(null, 2, () => 0.5),
      1000,
      'null policy uses default jitter',
    );
    for (let i = 0; i < 50; i++) {
      const d = backoffDelayMs(policy, 3);
      if (d < 0 || d >= 4000) {
        t.ok(false, `default random delay ${d} outside [0, 4000)`);
        return;
      }
    }
  });
  it('backoff never throws over a persisted policy and keeps one random draw', (t) => {
    const legacy = (fields: Record<string, unknown>) =>
      ({ maxAttempts: 5, baseMs: 1000, factor: 2, maxMs: 6_000, jitter: true, ...fields }) as any;
    t.equal(
      backoffDelayMs(legacy({ baseMs: -50 }), 3, () => 0.5),
      0,
      'negative base retries now',
    );
    t.equal(
      backoffDelayMs(legacy({ maxMs: -1 }), 3, () => 0.5),
      0,
      'negative max retries now',
    );
    t.equal(
      backoffDelayMs(legacy({ factor: -2 }), 3, () => 0.5),
      0,
      'negative factor clamps',
    );
    t.equal(
      backoffDelayMs(legacy({ baseMs: 'x', maxMs: null }), 2, () => 0.5),
      1000,
      'junk numbers fall back to the defaults',
    );
    t.equal(
      backoffDelayMs(legacy({ jitter: 'yes' }), 2, () => 0.5),
      1000,
      'truthy jitter',
    );
    t.equal(
      backoffDelayMs(legacy({ jitter: 0 }), 2, () => 0.5),
      2000,
      'falsy jitter',
    );
    let draws = 0;
    const counting = () => {
      draws++;
      return 0.5;
    };
    backoffDelayMs(legacy({ baseMs: 0 }), 1, counting);
    backoffDelayMs(legacy({ baseMs: -10 }), 1, counting);
    backoffDelayMs(legacy({}), 1, counting);
    t.equal(draws, 3, 'every jittered delay draws exactly once, as before');
  });
  it('DDL is idempotent across opens', async (t) => {
    const path = tempPath();
    const first = await JobsStore.open(path);
    await first.insertJob({ queue: 'default', task: 'persist', input: null, runAt: Date.now() });
    await first.close();
    await using second = await JobsStore.open(path);
    const jobs = await second.listJobs({});
    t.equal(jobs.length, 1, 'existing rows survive a reopen');
  });
  it('workflowStore uses databaseStore with atomic/expiration, serializes with JobsStore via db.exclusive, and shares schema with sqliteStore', async (t) => {
    const path = tempPath();
    const store = await JobsStore.open(path);
    try {
      const wf = store.workflowStore();
      t.ok(wf.atomic !== undefined, 'workflowStore exposes atomic capability');
      t.ok(wf.expiration !== undefined, 'workflowStore exposes expiration capability');

      // Calling close() on workflowStore must not close the JobsStore connection.
      await wf.close();

      // Interleave concurrent JobsStore mutations/transactions with databaseStore atomic commits.
      const now = Date.now();
      await Promise.all([
        ...Array.from({ length: 8 }, (_, i) =>
          store.insertJob({ queue: 'default', task: `job-${i}`, input: i, runAt: now - 1 }),
        ),
        ...Array.from({ length: 8 }, (_, i) =>
          updateStoreValue<number>(wf.namespace('counters'), 'shared', (n) => (n ?? 0) + 1).then(
            () =>
              saveWorkflowRun(wf, {
                runId: `wf-concurrent-${i}`,
                workflowId: 'demo',
                status: 'done',
                cursor: 0,
                steps: [],
                state: { i },
                signals: [],
                createdAt: now,
                updatedAt: now + i,
              }),
          ),
        ),
        store.sweepLeases(now),
        store.listJobs({}),
      ]);

      t.equal(await wf.namespace('counters').get<number>('shared'), 8);
      t.equal((await listWorkflowRuns(wf)).length, 8);
      t.equal((await store.listJobs({})).length, 8);
    } finally {
      await store.close();
    }

    // Reopening the same SQLite file via sqliteStore reads the same workflow runs.
    await using direct = await sqliteStore({ path });
    t.equal(
      (await listWorkflowRuns(direct)).length,
      8,
      'workflowStore writes are schema-compatible with sqliteStore',
    );
  });
});
