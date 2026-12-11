/**
 * Benchmarks for fino:workflow (checkpointing, step replay, and signal resume).
 *
 * Covers 10-step and 30-step workflow runs over `memoryStore`, plus durable
 * park/signal/resume replay overhead.
 *
 * Run with: ./target/release/fino bench benchmarks/workflow.bench.ts
 */
import { memoryStore } from 'fino:store';
import { activity, workflow } from 'fino:workflow';
import { bench } from 'fino:bench';

const computeStep = activity({
  id: 'compute-step',
  async run(input: { index: number; acc: number }) {
    return input.acc + input.index;
  },
});

const tenStepWorkflow = workflow({
  id: 'bench-10-steps',
  async run(ctx, input: { seed: number }) {
    let acc = input.seed;
    for (let i = 0; i < 10; i++) {
      acc = await ctx.step(`step-${i}`, async () => acc + i);
    }
    return acc;
  },
});

const thirtyStepWorkflow = workflow({
  id: 'bench-30-steps',
  async run(ctx, input: { seed: number }) {
    let acc = input.seed;
    for (let i = 0; i < 30; i++) {
      acc = await ctx.step(`step-${i}`, async () => acc + i);
    }
    return acc;
  },
});

const signalReplayWorkflow = workflow({
  id: 'bench-signal-replay',
  async run(ctx, input: { seed: number }) {
    let acc = input.seed;
    for (let i = 0; i < 10; i++) {
      acc = await ctx.call(computeStep, { index: i, acc });
    }
    const bonus = await ctx.waitForSignal<number>('bonus');
    return acc + bonus;
  },
});

bench('workflow execution & replay (memoryStore)', (b) => {
  b.measure('10-step checkpointed workflow', async () => {
    const store = memoryStore();
    const run = await tenStepWorkflow.start({ seed: 1 }, { store });
    if (run.result !== 46) throw new Error(`unexpected workflow result: ${String(run.result)}`);
  });

  b.measure('30-step checkpointed workflow', async () => {
    const store = memoryStore();
    const run = await thirtyStepWorkflow.start({ seed: 1 }, { store });
    if (run.result !== 436) throw new Error(`unexpected workflow result: ${String(run.result)}`);
  });

  b.measure('10-activity park + signal + replay resume', async () => {
    const store = memoryStore();
    const run = await signalReplayWorkflow.start({ seed: 1 }, { store });
    if (run.status !== 'waiting') throw new Error(`expected waiting status, got ${run.status}`);
    await signalReplayWorkflow.signal({
      store,
      runId: run.runId,
      name: 'bonus',
      payload: 100,
    });
    const resumed = await signalReplayWorkflow.resume({ store, runId: run.runId });
    if (resumed.result !== 146) {
      throw new Error(`unexpected resumed result: ${String(resumed.result)}`);
    }
  });
});
