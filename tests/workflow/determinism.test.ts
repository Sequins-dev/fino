import { describe, it } from 'fino:test/test';
import { memoryStore } from 'fino:store';
import { validate as validateUuid, version as uuidVersion } from 'fino:uuid';
import { workflow } from 'fino:workflow';

describe('fino:workflow deterministic clock and ID injection', () => {
  it('defaults generated runIds to valid RFC 9562 UUIDv7 strings', async (t) => {
    const store = memoryStore();
    const wf = workflow({
      id: 'uuid-default',
      async run() {
        return 'ok';
      },
    });

    const r1 = await wf.start(undefined, { store });
    const r2 = await wf.start(undefined, { store });
    t.equal(validateUuid(r1.runId), true, 'default runId is a valid UUID');
    t.equal(uuidVersion(r1.runId), 7, 'default runId is UUIDv7');
    t.notEqual(r1.runId, r2.runId, 'distinct runs receive distinct UUIDs');
  });

  it('produces identical state snapshots when clock and generateId are injected', async (t) => {
    const wf = workflow({
      id: 'deterministic-wf',
      async run(ctx, input: number) {
        const doubled = await ctx.step('double', () => input * 2);
        await ctx.sleep('pause', '5s');
        const approved = await ctx.waitForSignal<boolean>('approve', { timeout: '10s' });
        return { doubled, approved };
      },
    });

    async function executeScenario() {
      let nowMs = 1_700_000_000_000;
      const clock = () => nowMs;
      let idSeq = 0;
      const generateId = () => `det-run-${++idSeq}`;
      const store = memoryStore({ clock: { now: clock } });

      const first = await wf.start(21, { store, now: clock, generateId });
      // Advance clock past sleep deadline (5s = 5000ms)
      nowMs += 5_000;
      const second = await wf.resume({ store, runId: first.runId, now: clock });
      // Deliver signal before 10s timeout
      nowMs += 3_000;
      await wf.signal({
        store,
        runId: first.runId,
        name: 'approve',
        payload: true,
        now: clock,
      });
      nowMs += 1_000;
      const third = await wf.resume({ store, runId: first.runId, now: clock });
      return { first, second, third };
    }

    const runA = await executeScenario();
    const runB = await executeScenario();

    t.deepEqual(
      runA,
      runB,
      'two executions with injected clock and ID generator match identically',
    );
    t.equal(runA.first.runId, 'det-run-1');
    t.equal(runA.first.status, 'waiting');
    t.deepEqual(runA.first.waitingOn, {
      type: 'timer',
      id: 'pause',
      dueAt: 1_700_000_005_000,
      stepIndex: 1,
    });
    t.equal(runA.second.status, 'waiting');
    t.deepEqual(runA.second.waitingOn, {
      type: 'signal',
      id: 'approve',
      name: 'approve',
      stepIndex: 2,
      timeoutAt: 1_700_000_015_000,
    });
    t.equal(runA.third.status, 'done');
    t.deepEqual(runA.third.result, { doubled: 42, approved: true });
    t.equal(runA.third.state.createdAt, 1_700_000_000_000);
    t.equal(runA.third.state.updatedAt, 1_700_000_009_000);
  });

  it('enforces signal timeout using the injected clock without wall-clock waiting', async (t) => {
    let nowMs = 1_700_000_000_000;
    const clock = () => nowMs;
    const store = memoryStore({ clock: { now: clock } });

    const wf = workflow({
      id: 'deterministic-timeout',
      async run(ctx) {
        return await ctx.waitForSignal<string>('confirm', { timeout: 1_000 });
      },
    });

    const parked = await wf.start(undefined, {
      store,
      now: clock,
      generateId: () => 'timeout-run-1',
    });
    t.equal(parked.status, 'waiting');

    nowMs += 1_000;
    await t.rejects(
      () =>
        wf.signal({
          store,
          runId: parked.runId,
          name: 'confirm',
          payload: 'late',
          now: clock,
        }),
      /timed out/i,
      'signal rejected at injected deadline',
    );
    await t.rejects(
      () => wf.resume({ store, runId: parked.runId, now: clock }),
      /timed out/i,
      'resume times out at injected deadline',
    );
  });
});
