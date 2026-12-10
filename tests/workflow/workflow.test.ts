import { describe, it } from 'fino:test/test';
import { memoryStore, sqliteStore } from 'fino:store';
import {
  NonRetryableWorkflowError,
  WorkflowRun,
  WorkflowStore,
  activity,
  deleteWorkflowRun,
  listWorkflowRuns,
  loadWorkflowRun,
  saveWorkflowRun,
  watchRun,
  workflow,
  type WorkflowState,
} from 'fino:workflow';
import { v } from 'fino:validate';
import { DiskFileSystem } from 'fino:file';
import { topic } from 'fino:context/topic';
import { RETRY_TOPIC, type RetryEvent } from 'fino:retry';
function tmpPath(): string {
  return `/tmp/fino-workflow-test-${Math.floor(Math.random() * 1e9)}.db`;
}
describe('fino:workflow', () => {
  it('watchRun refreshes when a workflow saves a run', async (t) => {
    const store = memoryStore();
    const run = watchRun(store, 'observed-run');
    const statuses: string[] = [];
    run.subscribe((state) => statuses.push(state?.status ?? 'missing'));
    const observed = workflow({
      id: 'observed',
      async run() {
        return 'done';
      },
    });
    await observed.start(null, { store, runId: 'observed-run' });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    t.equal(run.get()?.status, 'done', 'watch retains saved state');
    t.deepEqual(statuses, ['running', 'done'], 'subscriber saw each workflow checkpoint');
  });
  it('runs checkpointed steps and skips completed steps on resume', async (t) => {
    const store = memoryStore();
    const calls: string[] = [];
    const wf = workflow({
      id: 'checkpointed',
      async run(ctx, input: number) {
        const a = await ctx.step('double', async () => {
          calls.push('double');
          return input * 2;
        });
        return ctx.step('add', async () => {
          calls.push('add');
          return a + 10;
        });
      },
    });
    const first = await wf.start(5, { store });
    t.equal(first.status, 'done');
    t.equal(first.result, 20);
    t.deepEqual(calls, ['double', 'add']);
    const loaded = await loadWorkflowRun(store, first.runId);
    await saveWorkflowRun(store, {
      ...loaded!,
      status: 'running',
      result: undefined,
      cursor: 1,
      steps: loaded!.steps.slice(0, 1),
    });
    calls.length = 0;
    const resumed = await wf.resume({
      store,
      runId: first.runId,
    });
    t.equal(resumed.status, 'done');
    t.equal(resumed.result, 20);
    t.deepEqual(calls, ['add']);
  });
  it('uses ordinary JavaScript branches, loops, foreach, and Promise.all', async (t) => {
    const store = memoryStore();
    const wf = workflow({
      id: 'js-control-flow',
      async run(
        ctx,
        input: {
          items: number[];
          positive: boolean;
        },
      ) {
        const sign = input.positive ? 1 : -1;
        let total = 0;
        for (const item of input.items) {
          total += await ctx.step('sum-item', async () => item * sign);
        }
        const doubled = await Promise.all(
          input.items.map((item) => ctx.step('double-item', async () => item * 2)),
        );
        return {
          total,
          doubled,
        };
      },
    });
    const result = await wf.start(
      {
        items: [1, 2, 3],
        positive: false,
      },
      { store },
    );
    t.deepEqual(result.result, {
      total: -6,
      doubled: [2, 4, 6],
    });
  });
  it('keeps Promise.all checkpoints when steps finish out of order', async (t) => {
    const store = memoryStore();
    const calls: string[] = [];
    const wf = workflow({
      id: 'out-of-order',
      async run(ctx) {
        const slow = ctx.step('slow', async () => {
          calls.push('slow');
          await new Promise((resolve) => setTimeout(resolve, 20));
          return 'slow';
        });
        const fast = ctx.step('fast', async () => {
          calls.push('fast');
          return 'fast';
        });
        return Promise.all([slow, fast]);
      },
    });
    const result = await wf.start(null, { store });
    t.deepEqual(result.result, ['slow', 'fast']);
    const loaded = await loadWorkflowRun(store, result.runId);
    t.equal(loaded?.cursor, 2, 'cursor advances only through contiguous completed steps');
    t.deepEqual(
      loaded?.steps.map((step) => step.id),
      ['slow', 'fast'],
    );
    calls.length = 0;
    await saveWorkflowRun(store, {
      ...loaded!,
      status: 'running',
      result: undefined,
    });
    const resumed = await wf.resume({
      store,
      runId: result.runId,
    });
    t.deepEqual(resumed.result, ['slow', 'fast']);
    t.deepEqual(calls, [], 'resume reuses both completed parallel step results');
  });
  it('validates workflow and activity input/output schemas', async (t) => {
    const store = memoryStore();
    const stringify = activity({
      id: 'stringify',
      inputSchema: v.number(),
      outputSchema: v.string(),
      async run(input: number) {
        return String(input);
      },
    });
    const wf = workflow({
      id: 'validated',
      inputSchema: v.number(),
      outputSchema: v.string(),
      async run(ctx, input: number) {
        return ctx.call(stringify, input);
      },
    });
    t.equal((await wf.start(42, { store })).result, '42');
    await t.rejects(() => wf.start('nope' as unknown as number, { store }), /validation/i);
  });
  it('retries activities and stops on non-retryable errors', async (t) => {
    const store = memoryStore();
    let attempts = 0;
    const flaky = activity({
      id: 'flaky',
      retry: { maxAttempts: 3 },
      async run() {
        attempts++;
        if (attempts < 3) throw new Error('try again');
        return 'ok';
      },
    });
    const wf = workflow({
      id: 'retry',
      async run(ctx) {
        return ctx.call(flaky, null);
      },
    });
    t.equal((await wf.start(null, { store })).result, 'ok');
    t.equal(attempts, 3);
    const blocked = activity({
      id: 'blocked',
      retry: { maxAttempts: 3 },
      async run() {
        throw new NonRetryableWorkflowError('do not retry');
      },
    });
    const bad = workflow({
      id: 'non-retryable',
      async run(ctx) {
        return ctx.call(blocked, null);
      },
    });
    await t.rejects(() => bad.start(null, { store }), /do not retry/);
    const failed = (await listWorkflowRuns(store)).find((s) => s.workflowId === 'non-retryable');
    t.equal(failed?.status, 'error');
  });
  it('waits an exponential backoff between activity and step retries', async (t) => {
    const store = memoryStore();
    const events: RetryEvent[] = [];
    const handle = topic<RetryEvent>(RETRY_TOPIC).subscribe((event) => {
      if (event.name === 'fino:workflow') events.push(event);
    });
    const attemptTimes: number[] = [];
    try {
      const flaky = activity({
        id: 'backoff',
        retry: { maxAttempts: 3, baseDelayMs: 20, jitter: 'none' },
        async run() {
          attemptTimes.push(performance.now());
          if (attemptTimes.length < 3) throw new Error('try again');
          return 'ok';
        },
      });
      let stepCalls = 0;
      const wf = workflow({
        id: 'backoff-run',
        async run(ctx) {
          const fromActivity = await ctx.call(flaky, null);
          const fromStep = await ctx.step(
            'step',
            () => {
              if (++stepCalls < 2) throw new Error('step again');
              return 'step-ok';
            },
            { retry: { maxAttempts: 2, baseDelayMs: 5, factor: 3, jitter: 'none' } },
          );
          return [fromActivity, fromStep];
        },
      });
      t.deepEqual((await wf.start(null, { store })).result, ['ok', 'step-ok']);
    } finally {
      handle.dispose();
    }
    t.deepEqual(
      events.map((event) => [event.attempt, event.delayMs]),
      [
        [1, 20],
        [2, 40],
        [1, 5],
      ],
      'activity waits 20ms then 40ms; the step uses its own schedule',
    );
    t.ok(attemptTimes[1]! - attemptTimes[0]! >= 15, 'the first retry actually waited');
    t.ok(attemptTimes[2]! - attemptTimes[1]! >= 35, 'the second retry waited longer');
  });
  it('passes only known retry fields to the shared retry core', async (t) => {
    const store = memoryStore();
    let leaked = 0;
    const events: RetryEvent[] = [];
    const handle = topic<RetryEvent>(RETRY_TOPIC).subscribe((event) => events.push(event));
    let calls = 0;
    try {
      const wf = workflow({
        id: 'retry-fields',
        async run(ctx) {
          return ctx.step(
            'flaky',
            () => {
              if (++calls < 2) throw new Error('again');
              return calls;
            },
            {
              retry: {
                maxAttempts: 2,
                baseDelayMs: 0,
                // Not WorkflowRetryOptions fields: must not reach retry().
                onRetry: () => leaked++,
                name: 'spoofed',
                honorRetryAfter: false,
              } as any,
            },
          );
        },
      });
      t.equal((await wf.start(null, { store })).result, 2);
    } finally {
      handle.dispose();
    }
    t.equal(leaked, 0, 'an unknown onRetry was not passed through');
    t.deepEqual(
      events.map((event) => event.name),
      ['fino:workflow'],
    );
  });
  it('cancels a pending retry backoff when the run signal aborts', async (t) => {
    const store = memoryStore();
    const controller = new AbortController();
    let attempts = 0;
    const reason = new Error('stop the run');
    const wf = workflow({
      id: 'backoff-abort',
      async run(ctx) {
        return ctx.step(
          'slow',
          () => {
            attempts++;
            setTimeout(() => controller.abort(reason), 5);
            throw new Error('fail');
          },
          { retry: { maxAttempts: 5, baseDelayMs: 60_000, jitter: 'none' } },
        );
      },
    });
    const started = performance.now();
    await t.rejects(
      () => wf.start(null, { store, signal: controller.signal }),
      (error: unknown) => error === reason || (error as Error)?.message === reason.message,
    );
    t.equal(attempts, 1, 'no retry ran after the abort');
    t.ok(performance.now() - started < 10_000, 'the 60s backoff was cut short');
  });
  it('waits for a signal and resumes exactly once', async (t) => {
    const store = memoryStore();
    const wf = workflow({
      id: 'approval',
      async run(ctx, input: string) {
        const approved = await ctx.waitForSignal<boolean>('approval');
        return `${input}:${approved}`;
      },
    });
    const first = await wf.start('deploy', { store });
    t.equal(first.status, 'waiting');
    t.equal(first.waitingOn?.type, 'signal');
    await wf.signal({
      store,
      runId: first.runId,
      name: 'approval',
      payload: true,
    });
    const resumed = await wf.resume({
      store,
      runId: first.runId,
    });
    t.equal(resumed.status, 'done');
    t.equal(resumed.result, 'deploy:true');
    await t.rejects(
      () =>
        wf.signal({
          store,
          runId: first.runId,
          name: 'approval',
          payload: false,
        }),
      /not waiting|already/i,
    );
  });
  it('waits for a timer until it is due', async (t) => {
    const store = memoryStore();
    const wf = workflow({
      id: 'timer',
      async run(ctx) {
        await ctx.sleep('delay', 50);
        return 'done';
      },
    });
    const first = await wf.start(null, { store });
    t.equal(first.status, 'waiting');
    t.equal(first.waitingOn?.type, 'timer');
    const early = await wf.resume({
      store,
      runId: first.runId,
    });
    t.equal(early.status, 'waiting');
    const state = await loadWorkflowRun(store, first.runId);
    await saveWorkflowRun(store, {
      ...state!,
      waitingOn: {
        ...state!.waitingOn!,
        dueAt: Date.now() - 1,
      },
    });
    const done = await wf.resume({
      store,
      runId: first.runId,
    });
    t.equal(done.status, 'done');
    t.equal(done.result, 'done');
  });
  it('cancels a run and prevents further resume', async (t) => {
    const store = memoryStore();
    const wf = workflow({
      id: 'cancel',
      async run(ctx) {
        await ctx.waitForSignal('continue');
        return 'done';
      },
    });
    const first = await wf.start(null, { store });
    const run = new WorkflowRun(wf, {
      store,
      runId: first.runId,
    });
    await run.cancel();
    const loaded = await loadWorkflowRun(store, first.runId);
    t.equal(loaded?.status, 'cancelled');
    await t.rejects(
      () =>
        wf.resume({
          store,
          runId: first.runId,
        }),
      /cancelled/i,
    );
  });
  it('persists runs in sqlite workflow storage including void workflows', async (t) => {
    const path = tmpPath();
    const fs = new DiskFileSystem();
    try {
      await fs.unlink(path);
    } catch {}
    const store = await sqliteStore({ path });
    try {
      const wf = workflow({
        id: 'sqlite',
        async run(ctx, input: number) {
          return ctx.step('double', async () => input * 2);
        },
      });
      const result = await wf.start(7, { store });
      const loaded = await loadWorkflowRun(store, result.runId);
      t.equal(loaded?.result, 14);

      const voidWf = workflow({
        id: 'sqlite-void',
        async run(ctx) {
          await ctx.step('noop', () => undefined);
        },
      });
      const voidResult = await voidWf.start(undefined, { store });
      t.equal(voidResult.status, 'done');
      t.equal((await loadWorkflowRun(store, voidResult.runId))?.status, 'done');
    } finally {
      await store.close();
      try {
        await fs.unlink(path);
      } catch {}
    }
  });
  it('WorkflowStore collocates snapshot operations and interoperates with free functions', async (t) => {
    const store = memoryStore();
    const runs = new WorkflowStore(store);
    const makeState = (
      runId: string,
      workflowId: string,
      status: WorkflowState['status'],
      updatedAt: number,
    ): WorkflowState => ({
      runId,
      workflowId,
      status,
      cursor: 0,
      steps: [],
      state: { tag: runId },
      signals: [],
      createdAt: updatedAt,
      updatedAt,
    });

    const watched = runs.watch('run-1');
    const seen: Array<string | null> = [];
    const stop = watched.subscribe((s) => seen.push(s?.status ?? null));
    try {
      await runs.save(makeState('run-1', 'wf-a', 'running', 100));
      await saveWorkflowRun(store, makeState('run-2', 'wf-b', 'waiting', 200));
      await runs.save(makeState('run-3', 'wf-a', 'done', 200));

      const loaded = await runs.load('run-1');
      t.equal(loaded?.workflowId, 'wf-a');
      loaded!.state.tag = 'mutated';
      t.equal(
        (await loadWorkflowRun(store, 'run-1'))?.state.tag,
        'run-1',
        'WorkflowStore.load() returns detached clones and shares namespace with free functions',
      );

      t.deepEqual(
        (await runs.list()).map((s) => s.runId),
        ['run-2', 'run-3', 'run-1'],
        'lists newest first, tie-broken by runId',
      );
      t.deepEqual(
        (await runs.list({ workflowId: 'wf-a' })).map((s) => s.runId),
        ['run-3', 'run-1'],
      );
      t.deepEqual(
        (await listWorkflowRuns(store, { status: 'waiting' })).map((s) => s.runId),
        ['run-2'],
      );

      const updated = await runs.update('run-1', (latest) => ({
        ...latest!,
        status: 'done',
        updatedAt: 300,
      }));
      t.equal(updated.status, 'done');
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      t.equal(watched.get()?.status, 'done', 'watch() observes update()');

      await runs.delete('run-1');
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      t.equal(await runs.load('run-1'), null);
      t.equal(watched.get(), null, 'watch() observes delete()');
      t.ok(seen.includes('running') && seen.includes('done') && seen.includes(null));

      await deleteWorkflowRun(store, 'run-2');
      t.equal(await runs.load('run-2'), null);
    } finally {
      stop();
    }
  });
  it('exposes only the runtime-level workflow specifier', async (t) => {
    const mod = await import('fino:workflow');
    t.equal('workflow' in mod, true);
    await t.rejects(
      () => import('fino:ai/workflow'),
      /dynamic import failed|Cannot find module|Unable to resolve|not found|unknown/i,
    );
  });
});
