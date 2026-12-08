/**
 * Topic-driven telemetry: the declarative topic→span/metric helper, the
 * runtime instrumentations built on it, trace-context propagation across
 * Realm/Facade calls, jobs, workflows, and processes, and the zero-cost path
 * when nothing subscribes.
 */
import { describe, it } from 'fino:test/test';
import { topic, tracingTopic, type TraceCarriers } from 'fino:context/topic';
import {
  BatchSpanProcessor,
  InMemoryExporter,
  JobsInstrumentation,
  OtelSDK,
  PeriodicExportingMetricReader,
  ProcessInstrumentation,
  RealmInstrumentation,
  RetryInstrumentation,
  WorkflowInstrumentation,
  ClusterInstrumentation,
} from 'fino:opentelemetry/sdk';
import type { Instrumentation } from 'fino:opentelemetry/sdk';
import {
  instrumentEvents,
  instrumentSpans,
} from 'internal:opentelemetry/instrumentations/_topic-spans';
import { runtimeTopic, runtimeTracingTopic } from 'internal:diagnostics';
import { Facade, ImportMap, Realm } from 'fino:realm';
import { registerWorkload, releaseWorkload } from 'internal:orchestrator';
import { memoryStore } from 'fino:store';
import { workflow } from 'fino:workflow';
import { retry } from 'fino:retry';
import { Process } from 'fino:process';
import { Jobs } from 'fino:jobs';
import { task } from 'fino:task';
import { sqliteAvailable } from 'fino:database/sqlite';
import { JobsStore } from 'internal:jobs/store';
import type facadeTraceFn from './realm/fixtures/facade-trace-fn.ts';

const sqliteOnly = { skip: sqliteAvailable ? false : 'requires SQLite' };

function setup(instrumentations: Instrumentation[]) {
  const exporter = new InMemoryExporter();
  const sdk = new OtelSDK({
    spanProcessors: [new BatchSpanProcessor(exporter, { scheduledDelayMillis: 0 })],
    metricReaders: [new PeriodicExportingMetricReader(exporter)],
    instrumentations,
  }).start();
  return { exporter, sdk };
}

function tempPath(): string {
  return `/tmp/fino-otel-topics-test-${Math.floor(Math.random() * 1e9)}.db`;
}

async function collect(proc: Process): Promise<{ code: number | null; out: string }> {
  proc.stdin.close();
  const chunks: Uint8Array[] = [];
  const [result] = await Promise.all([
    proc.wait(),
    (async () => {
      for await (const chunk of proc.stdout) chunks.push(chunk);
    })(),
    (async () => {
      for await (const _ of proc.stderr);
    })(),
  ]);
  return { code: result.code, out: chunks.map((c) => new TextDecoder().decode(c)).join('') };
}

describe('topic span helper', () => {
  it('turns a tracing topic into a span with duration and count metrics', async (t) => {
    interface Op extends TraceCarriers {
      id: string;
      result?: number;
      error?: unknown;
    }
    const op = tracingTopic<Op>('test:helper:op');
    const helper: Instrumentation = {
      enable: (sdk) =>
        instrumentSpans<Op>(sdk, {
          scope: 'test.helper',
          topics: {
            start: 'test:helper:op:start',
            end: 'test:helper:op:end',
            error: 'test:helper:op:error',
          },
          kind: 'internal',
          name: (start) => `op ${start.id}`,
          attributes: (start) => ({ 'op.id': start.id }),
          endAttributes: (end) => ({ 'op.result': end.result ?? -1 }),
          recordException: true,
          metrics: {
            duration: { name: 'test.op.duration' },
            count: { name: 'test.op.count' },
            attributes: (_start, _end, failed) => ({ failed }),
          },
        }),
    };
    const { exporter, sdk } = setup([helper]);
    const ok: Op = { id: 'a', carrier: {} };
    const value = await op.trace(ok, async () => {
      ok.result = 7;
      return 7;
    });
    t.equal(value, 7, 'trace returns the operation result');
    t.ok(
      ok.carrier && typeof ok.carrier.traceparent === 'string',
      'span context injected into carrier',
    );
    const bad: Op = { id: 'b' };
    await op
      .trace(bad, async () => {
        throw new Error('boom');
      })
      .catch(() => {});
    await sdk.flush();
    const spans = exporter.getFinishedSpans();
    const a = spans.find((s) => s.name === 'op a');
    const b = spans.find((s) => s.name === 'op b');
    t.ok(a && b, 'both operations produced spans');
    t.equal(a?.attributes?.['op.id'], 'a', 'start attributes recorded');
    t.equal(a?.attributes?.['op.result'], 7, 'end attributes recorded');
    t.equal(a?.status?.code, 'OK', 'successful span is OK');
    t.equal(b?.status?.code, 'ERROR', 'failed span is ERROR');
    t.ok(
      b?.events?.some((e) => e.name === 'exception'),
      'failure recorded as an exception event',
    );
    t.equal(spans.filter((s) => s.name === 'op b').length, 1, 'error then end yields one span');
    const traceparent = ok.carrier!.traceparent!;
    t.ok(traceparent.includes(a!.spanId), 'carrier names the span it was injected from');
    const metrics = exporter.getFinishedMetrics();
    t.ok(
      metrics.some((m) => m.name === 'test.op.duration'),
      'duration histogram recorded',
    );
    t.ok(
      metrics.some((m) => m.name === 'test.op.count'),
      'count recorded',
    );
    await sdk.shutdown();
  });

  it('parents spans on a remote carrier and links to stored carriers', async (t) => {
    interface Op extends TraceCarriers {
      id: string;
    }
    const op = tracingTopic<Op>('test:helper:remote');
    const helper: Instrumentation = {
      enable: (sdk) =>
        instrumentSpans<Op>(sdk, {
          scope: 'test.helper',
          topics: { start: 'test:helper:remote:start', end: 'test:helper:remote:end' },
          name: (start) => `remote ${start.id}`,
        }),
    };
    const { exporter, sdk } = setup([helper]);
    const traceId = '0af7651916cd43dd8448eb211c80319c';
    const parent = { traceparent: `00-${traceId}-b7ad6b7169203331-01` };
    const link = { traceparent: '00-11111111111111111111111111111111-2222222222222222-01' };
    op.trace({ id: 'x', parent, links: [link] }, () => undefined);
    await sdk.flush();
    const span = exporter.getFinishedSpans().find((s) => s.name === 'remote x');
    t.equal(span?.traceId, traceId, 'span joins the remote trace');
    t.equal(span?.parentSpanId, 'b7ad6b7169203331', 'remote span is the parent');
    t.equal(span?.links?.[0]?.spanId, '2222222222222222', 'stored carrier becomes a link');
    await sdk.shutdown();
  });

  it('records instant event spans and counters', async (t) => {
    const helper: Instrumentation = {
      enable: (sdk) =>
        instrumentEvents<{ id: string }>(sdk, {
          scope: 'test.helper',
          topic: 'test:helper:event',
          span: { name: (e) => `event ${e.id}`, attributes: (e) => ({ 'event.id': e.id }) },
          metrics: { count: { name: 'test.events' } },
        }),
    };
    const { exporter, sdk } = setup([helper]);
    topic('test:helper:event').publish({ id: 'e1' });
    await sdk.flush();
    const span = exporter.getFinishedSpans().find((s) => s.name === 'event e1');
    t.equal(span?.attributes?.['event.id'], 'e1', 'event span recorded');
    t.ok(
      exporter.getFinishedMetrics().some((m) => m.name === 'test.events'),
      'counter recorded',
    );
    await sdk.shutdown();
  });

  it('stops recording when disposed', async (t) => {
    const op = tracingTopic<{ id: string }>('test:helper:disposed');
    const helper: Instrumentation = {
      enable: (sdk) =>
        instrumentSpans<{ id: string }>(sdk, {
          scope: 'test.helper',
          topics: { start: 'test:helper:disposed:start', end: 'test:helper:disposed:end' },
          name: (start) => `disposed ${start.id}`,
        }),
    };
    const { exporter, sdk } = setup([helper]);
    await sdk.shutdown();
    t.equal(op.hasSubscribers, false, 'shutdown unsubscribes the helper');
    op.trace({ id: 'late' }, () => undefined);
    t.equal(exporter.getFinishedSpans().length, 0, 'no span after shutdown');
  });
});

describe('runtime instrumentations', () => {
  it('workflow runs, steps, waits, and signals produce spans and metrics', async (t) => {
    const { exporter, sdk } = setup([new WorkflowInstrumentation()]);
    const store = memoryStore();
    const wf = workflow({
      id: 'otel-wf',
      async run(ctx, input: number) {
        const doubled = await ctx.step('double', async () => input * 2);
        await ctx.waitForSignal('go');
        return doubled;
      },
    });
    const first = await wf.start(4, { store });
    t.equal(first.status, 'waiting', 'run parks on the signal');
    await wf.signal({ store, runId: first.runId, name: 'go', payload: true });
    const run = await wf.resume({ store, runId: first.runId });
    t.equal(run.status, 'done', 'signal resumes the run');
    await sdk.flush();
    const spans = exporter.getFinishedSpans();
    const runs = spans.filter((s) => s.name === 'workflow otel-wf');
    t.equal(runs.length, 2, 'start and resume each produce a run span');
    t.ok(
      spans.some((s) => s.name === 'workflow step double'),
      'executed step span',
    );
    t.ok(
      spans.some((s) => s.name === 'workflow wait'),
      'wait event span',
    );
    t.ok(
      spans.some((s) => s.name === 'workflow signal go'),
      'signal event span',
    );
    const resume = runs.find((s) => s.attributes?.['workflow.run.mode'] === 'resume');
    const start = runs.find((s) => s.attributes?.['workflow.run.mode'] === 'start');
    t.equal(resume?.links?.[0]?.spanId, start?.spanId, 'resume links to the original start span');
    const names = new Set(exporter.getFinishedMetrics().map((m) => m.name));
    t.ok(names.has('fino.workflow.run.duration'), 'run duration metric');
    t.ok(names.has('fino.workflow.step.duration'), 'step duration metric');
    t.ok(names.has('fino.workflow.waits'), 'wait counter');
    t.ok(names.has('fino.workflow.signals'), 'signal counter');
    await sdk.shutdown();
  });

  it('retry attempts produce spans and a counter', async (t) => {
    const { exporter, sdk } = setup([new RetryInstrumentation()]);
    let calls = 0;
    const result = await retry(
      async () => {
        if (++calls < 3) throw new TypeError('flaky');
        return 'ok';
      },
      { name: 'flaky-op', maxAttempts: 3, baseDelayMs: 0, jitter: 'none' },
    );
    t.equal(result, 'ok');
    await sdk.flush();
    const spans = exporter.getFinishedSpans().filter((s) => s.name === 'retry flaky-op');
    t.equal(spans.length, 2, 'one span per scheduled retry');
    t.equal(spans[0]?.attributes?.['error.type'], 'TypeError', 'error type recorded');
    const counter = exporter.getFinishedMetrics().filter((m) => m.name === 'fino.retry.attempts');
    t.ok(counter.length > 0, 'retry counter recorded');
    await sdk.shutdown();
  });

  it('process runs produce exec spans and propagate TRACEPARENT', async (t) => {
    const { exporter, sdk } = setup([new ProcessInstrumentation()]);
    const echo = await collect(new Process('/bin/sh', ['-c', 'printf %s "$TRACEPARENT"']));
    const failed = await collect(new Process('/bin/sh', ['-c', 'exit 3']));
    t.equal(echo.code, 0);
    t.equal(failed.code, 3);
    await sdk.flush();
    const spans = exporter.getFinishedSpans().filter((s) => s.name === 'exec sh');
    t.equal(spans.length, 2, 'one exec span per process');
    const ok = spans.find((s) => s.status?.code === 'OK');
    const bad = spans.find((s) => s.status?.code === 'ERROR');
    t.ok(ok && bad, 'non-zero exit marks the span ERROR');
    t.ok(
      echo.out.startsWith('00-') && echo.out.includes(ok!.traceId) && echo.out.includes(ok!.spanId),
      `child env carries the exec span context: ${echo.out}`,
    );
    t.ok(
      exporter.getFinishedMetrics().some((m) => m.name === 'fino.process.duration'),
      'process duration metric',
    );
    await sdk.shutdown();
  });

  it('cluster spawn and accept spans share a trace through the SPAWN carrier', async (t) => {
    const { exporter, sdk } = setup([new ClusterInstrumentation()]);
    const spawnOp = runtimeTracingTopic<TraceCarriers & { nodeId: string }>('cluster', 'spawn');
    const acceptOp = runtimeTracingTopic<TraceCarriers & { nodeId: string }>('cluster', 'accept');
    const spawn = { nodeId: 'worker-1', carrier: {} as Record<string, string> };
    await spawnOp.trace(spawn, async () => {
      // The carrier is what spawnRemote sends as SPAWN.trace.
      acceptOp.trace({ nodeId: 'worker-1', parent: spawn.carrier }, () => undefined);
    });
    runtimeTopic('cluster', 'peer', 'up').publish({ nodeId: 'worker-2' });
    await sdk.flush();
    const spans = exporter.getFinishedSpans();
    const client = spans.find((s) => s.name === 'cluster spawn');
    const server = spans.find((s) => s.name === 'cluster accept');
    t.equal(client?.kind, 'client');
    t.equal(server?.kind, 'server');
    t.equal(server?.parentSpanId, client?.spanId, 'accept span is a child of the spawn span');
    t.ok(
      spans.some((s) => s.name === 'cluster peer up'),
      'peer change event span',
    );
    await sdk.shutdown();
  });
});

describe('orchestrator workloads', () => {
  it('records workload lifetimes with their final status', async (t) => {
    const { exporter, sdk } = setup([new RealmInstrumentation()]);
    const ok = registerWorkload('job-pool', null);
    const bad = registerWorkload('app', null);
    releaseWorkload(ok.id, 'done');
    releaseWorkload(bad.id, 'error');
    await sdk.flush();
    const spans = exporter.getFinishedSpans();
    const pool = spans.find((s) => s.attributes?.['fino.workload.id'] === ok.id);
    const app = spans.find((s) => s.attributes?.['fino.workload.id'] === bad.id);
    t.equal(pool?.name, 'workload job-pool');
    t.equal(pool?.status?.code, 'OK');
    t.equal(app?.name, 'workload app');
    t.equal(app?.status?.code, 'ERROR', 'failed workload marks the span ERROR');
    t.ok(
      exporter.getFinishedMetrics().some((m) => m.name === 'fino.workload.duration'),
      'workload duration metric',
    );
    await sdk.shutdown();
  });
});

describe('trace propagation', () => {
  it('crosses a Realm call and a Facade call in both directions', async (t) => {
    const { exporter, sdk } = setup([new RealmInstrumentation()]);
    const facade = new Facade('fino:test-facade', ['greet']).handle(
      'greet',
      async (name) => `hello ${name}`,
    );
    const realm = new Realm<typeof facadeTraceFn>({
      overrides: ImportMap.inherit([{ pattern: 'fino:test-facade', directive: facade }]),
      entry: new URL('./realm/fixtures/facade-trace-fn.ts', import.meta.url).pathname,
    });
    const child = (await realm.call()) as {
      greeting: string;
      serve: { traceId: string; spanId: string } | null;
      spans: { name: string; traceId: string; spanId: string; parentSpanId: string | null }[];
    };
    realm.terminate();
    await sdk.flush();
    const spans = exporter.getFinishedSpans();
    const call = spans.find((s) => s.name === 'realm call');
    const serve = spans.find((s) => s.name === 'facade fino:test-facade#greet');
    const childCall = child.spans.find((s) => s.name === 'facade fino:test-facade#greet');
    t.equal(child.greeting, 'hello world');
    t.ok(call && serve && child.serve && childCall, 'spans recorded on both sides');
    t.equal(child.serve?.traceId, call?.traceId, 'child serve span joins the parent call trace');
    t.equal(childCall?.parentSpanId, child.serve?.spanId, 'child facade call nests in serve');
    t.equal(serve?.traceId, call?.traceId, 'parent facade handler stays on the same trace');
    t.equal(serve?.parentSpanId, childCall?.spanId, 'facade handler span parents on child call');
    t.equal(serve?.kind, 'server');
    await sdk.shutdown();
  });

  it('links a job run to the span that enqueued it', sqliteOnly, async (t) => {
    const { exporter, sdk } = setup([new JobsInstrumentation()]);
    const path = tempPath();
    const echo = task({
      name: 'otel-echo',
      run: async (input: unknown) => (input as { v: number }).v,
    });
    let enqueueTraceId = '';
    {
      await using jobs = await Jobs.open({ path, tasks: [echo] });
      const job = await jobs.push('otel-echo', { v: 1 });
      const done = await jobs.wait(job.id, { timeoutMs: 10_000 });
      t.equal(done.status, 'done');
      await sdk.flush();
      const spans = exporter.getFinishedSpans();
      const enqueue = spans.find((s) => s.name === 'enqueue otel-echo');
      const run = spans.find((s) => s.name === 'JOB otel-echo');
      t.ok(enqueue && run, 'enqueue and run spans recorded');
      t.equal(enqueue?.kind, 'producer');
      t.equal(run?.links?.[0]?.spanId, enqueue?.spanId, 'run links back to the enqueue span');
      enqueueTraceId = enqueue?.traceId ?? '';
      const names = new Set(exporter.getFinishedMetrics().map((m) => m.name));
      t.ok(names.has('fino.job.enqueued'), 'enqueue counter');
      t.ok(names.has('fino.job.duration'), 'job duration metric');
      const store = await JobsStore.open(path);
      const stored = await store.getTraceContext(job.id);
      t.ok(stored?.traceparent?.includes(enqueueTraceId), 'enqueue carrier persisted with the job');
      await store.close();
    }
    await sdk.shutdown();
  });
});

describe('no subscribers', () => {
  it('costs nothing and leaks no trace context', sqliteOnly, async (t) => {
    const op = tracingTopic<{ id: string }>('test:quiet:op');
    t.equal(op.hasSubscribers, false);
    const promise = Promise.resolve(1);
    t.equal(
      op.trace({ id: 'q' }, () => promise),
      promise,
      'trace is exactly fn() when unobserved',
    );
    const echo = await collect(new Process('/bin/sh', ['-c', 'printf %s "${TRACEPARENT-unset}"']));
    t.equal(echo.out, 'unset', 'no TRACEPARENT without telemetry');
    const path = tempPath();
    const noop = task({ name: 'quiet', run: async () => null });
    await using jobs = await Jobs.open({ path, tasks: [noop] });
    const job = await jobs.push('quiet', {});
    await jobs.wait(job.id, { timeoutMs: 10_000 });
    const store = await JobsStore.open(path);
    t.equal(await store.getTraceContext(job.id), null, 'no trace row without telemetry');
    await store.close();
  });
});
