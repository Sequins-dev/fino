/**
 * Topic telemetry at trust and lifetime boundaries: observer failures never
 * fail the observed operation, untrusted inbound carriers are reduced to a
 * validated traceparent/tracestate, streams keep their spans open, server
 * spans parent only on remote carriers, sampling follows the parent,
 * tracestate propagates, and every remaining runtime topic is instrumented.
 */
import { describe, it } from 'fino:test/test';
import { topic, tracingTopic } from 'fino:context/topic';
import {
  BatchSpanProcessor,
  FetchInstrumentation,
  HttpServerInstrumentation,
  InMemoryExporter,
  OtelSDK,
  PeriodicExportingMetricReader,
  ProcessInstrumentation,
  QuicInstrumentation,
  RealmInstrumentation,
  RuntimeEventsInstrumentation,
  ApplicationTopicInstrumentation,
  W3CTraceContextPropagator,
  getActiveBaggage,
  getActiveSpanContext,
} from 'fino:opentelemetry';
import type { Instrumentation } from 'fino:opentelemetry/sdk';
import {
  runWithActiveContext,
  setProcessRootTelemetryContext,
} from 'internal:opentelemetry/common';
import { adoptEnvironmentTraceContext } from 'internal:opentelemetry/bootstrap';
import { instrumentSpans } from 'internal:opentelemetry/instrumentations/_topic-spans';
import { runtimeEvent, runtimeTopicName, sanitizeTraceCarrier } from 'internal:diagnostics';
import { genAiAgent } from 'internal:ai/telemetry-topics';
import { traceServerRequest } from 'internal:net/http/server-telemetry';
import { Facade, ImportMap, Realm, type RealmFn } from 'fino:realm';
import { Process, env, execPath } from 'fino:process';
import type echoFn from './realm/fixtures/echo-fn.ts';
import type facadeCallFn from './realm/fixtures/facade-call.ts';
import type facadeStreamFn from './realm/fixtures/facade-stream-fn.ts';
import type facadeStreamTraceFn from './realm/fixtures/facade-stream-trace-fn.ts';
import type facadeForgedTraceFn from './realm/fixtures/facade-forged-trace-fn.ts';

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const SPAN_ID = 'b7ad6b7169203331';
const TRACEPARENT = `00-${TRACE_ID}-${SPAN_ID}-01`;

function setup(
  instrumentations: Instrumentation[] | undefined,
  options: Record<string, unknown> = {},
) {
  const exporter = new InMemoryExporter();
  const sdk = new OtelSDK({
    spanProcessors: [new BatchSpanProcessor(exporter, { scheduledDelayMillis: 0 })],
    metricReaders: [new PeriodicExportingMetricReader(exporter)],
    ...(instrumentations === undefined ? {} : { instrumentations }),
    ...options,
  }).start();
  return { exporter, sdk };
}

function fixture(name: string): string {
  return new URL(`./realm/fixtures/${name}`, import.meta.url).pathname;
}

function facadeRealm<F extends RealmFn>(facade: Facade, entry: string): Realm<F> {
  return new Realm<F>({
    overrides: ImportMap.inherit([{ pattern: 'fino:test-facade', directive: facade }]),
    entry: fixture(entry),
  });
}

/** Await `promise`, failing with a diagnostic naming `what` after `ms`. */
async function within<T>(promise: Promise<T>, what: string, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms waiting for ${what}`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The clock span timestamps use, so comparisons with them cannot drift. */
function spanClockNs(): number {
  return (performance.timeOrigin + performance.now()) * 1e6;
}

async function collect(proc: Process): Promise<string> {
  proc.stdin.close();
  const chunks: Uint8Array[] = [];
  await Promise.all([
    proc.wait(),
    (async () => {
      for await (const chunk of proc.stdout) chunks.push(chunk);
    })(),
    (async () => {
      for await (const _ of proc.stderr);
    })(),
  ]);
  return chunks.map((c) => new TextDecoder().decode(c)).join('');
}

class ThrowingPropagator extends W3CTraceContextPropagator {
  override inject(): void {
    throw new Error('propagator exploded');
  }
}

describe('observer failures', () => {
  it('a throwing propagator never fails the instrumented operation', async (t) => {
    const { exporter, sdk } = setup([new RealmInstrumentation()], {
      propagator: new ThrowingPropagator(),
    });
    const failures: unknown[] = [];
    const handle = topic('execution-flow:error').subscribe((event) => failures.push(event));
    const realm = new Realm<typeof echoFn>({ entry: fixture('echo-fn.ts') });
    try {
      t.equal(await realm.call('still works'), 'still works', 'realm.call resolves');
    } finally {
      realm.terminate();
      handle.dispose();
    }
    t.ok(failures.length > 0, 'the instrumentation failure was reported, not thrown');
    await sdk.shutdown();
    void exporter;
  });

  it('a throwing attribute builder never fails a traced operation', async (t) => {
    const op = tracingTopic<{ id: string }>('test:boundary:throwing-attributes');
    const helper: Instrumentation = {
      enable: (sdk) =>
        instrumentSpans<{ id: string }>(sdk, {
          scope: 'test',
          topics: {
            start: 'test:boundary:throwing-attributes:start',
            end: 'test:boundary:throwing-attributes:end',
          },
          name: () => 'never',
          attributes: () => {
            throw new Error('attribute builder exploded');
          },
        }),
    };
    const { sdk } = setup([helper]);
    t.equal(await op.trace({ id: 'x' }, async () => 42), 42, 'operation result unaffected');
    await sdk.shutdown();
  });
});

describe('untrusted inbound carriers', () => {
  it('sanitizeTraceCarrier keeps only a valid traceparent and bounded tracestate', (t) => {
    t.deepEqual(sanitizeTraceCarrier({ traceparent: TRACEPARENT }), { traceparent: TRACEPARENT });
    t.deepEqual(
      sanitizeTraceCarrier({ TraceParent: TRACEPARENT, TRACESTATE: 'a=1, b@v=2', baggage: 'x=y' }),
      { traceparent: TRACEPARENT, tracestate: 'a=1,b@v=2' },
      'case-insensitive keys, list normalized, baggage dropped',
    );
    t.equal(sanitizeTraceCarrier({ traceparent: `ff-${TRACE_ID}-${SPAN_ID}-01` }), undefined);
    t.equal(sanitizeTraceCarrier({ traceparent: `00-${'0'.repeat(32)}-${SPAN_ID}-01` }), undefined);
    t.equal(
      sanitizeTraceCarrier({ traceparent: `00-${TRACE_ID}-${'0'.repeat(16)}-01` }),
      undefined,
    );
    t.equal(sanitizeTraceCarrier({ traceparent: TRACEPARENT.toUpperCase() }), undefined);
    t.equal(sanitizeTraceCarrier({ tracestate: 'a=1' }), undefined, 'no traceparent, no carrier');
    t.equal(sanitizeTraceCarrier(null), undefined);
    const tooLong = `a=${'x'.repeat(600)}`;
    t.deepEqual(sanitizeTraceCarrier({ traceparent: TRACEPARENT, tracestate: tooLong }), {
      traceparent: TRACEPARENT,
    });
    t.deepEqual(sanitizeTraceCarrier({ traceparent: TRACEPARENT, tracestate: 'a=1,a=2' }), {
      traceparent: TRACEPARENT,
    });
    t.deepEqual(sanitizeTraceCarrier({ traceparent: TRACEPARENT, tracestate: 'Bad=1' }), {
      traceparent: TRACEPARENT,
    });
    const many = Array.from({ length: 33 }, (_, i) => `k${i}=v`).join(',');
    t.equal(
      sanitizeTraceCarrier({ traceparent: TRACEPARENT, tracestate: many })?.tracestate,
      many.split(',').slice(0, 32).join(','),
      'over 32 members keeps the leading 32',
    );
    const wide = Array.from({ length: 6 }, (_, i) => `k${i}=${'v'.repeat(100)}`);
    t.equal(
      sanitizeTraceCarrier({ traceparent: TRACEPARENT, tracestate: wide.join(',') })?.tracestate,
      wide.slice(0, 4).join(','),
      'over 512 characters drops trailing members',
    );
  });

  it('accepts future traceparent versions and ignores inherited carrier fields', (t) => {
    const future = `cc-${TRACE_ID}-${SPAN_ID}-01-what-the-future-holds`;
    t.deepEqual(sanitizeTraceCarrier({ traceparent: future }), { traceparent: TRACEPARENT });
    t.deepEqual(sanitizeTraceCarrier({ traceparent: `cc-${TRACE_ID}-${SPAN_ID}-01` }), {
      traceparent: TRACEPARENT,
    });
    t.equal(sanitizeTraceCarrier({ traceparent: `cc-${TRACE_ID}-${SPAN_ID}-01x` }), undefined);
    t.equal(
      sanitizeTraceCarrier({ traceparent: `${TRACEPARENT}-extra` }),
      undefined,
      'v00 is exact',
    );
    const inherited = Object.create({ traceparent: TRACEPARENT });
    t.equal(sanitizeTraceCarrier(inherited), undefined, 'prototype fields are not carrier fields');
  });

  it('a child cannot inject baggage or a huge tracestate into the parent', async (t) => {
    const { exporter, sdk } = setup([new RealmInstrumentation()]);
    let seen:
      | { baggage: string | undefined; traceState: string | undefined; traceId?: string }
      | undefined;
    const facade = new Facade('fino:test-facade', ['greet']).handle('greet', async () => {
      const active = getActiveSpanContext();
      seen = {
        baggage: getActiveBaggage().get('tenant.id'),
        traceState: active?.traceState,
        ...(active?.traceId ? { traceId: active.traceId } : {}),
      };
      return 'ok';
    });
    const realm = facadeRealm<typeof facadeForgedTraceFn>(facade, 'facade-forged-trace-fn.ts');
    try {
      t.equal(await realm.call(), 'ok');
    } finally {
      realm.terminate();
    }
    await sdk.flush();
    const serve = exporter
      .getFinishedSpans()
      .find((s) => s.name === 'facade fino:test-facade#greet');
    t.ok(serve?.parentSpanId, 'the validated traceparent still parents the handler span');
    t.equal(seen?.baggage, undefined, 'forged baggage never becomes active in the parent');
    t.equal(seen?.traceState, undefined, 'oversized tracestate dropped');
    await sdk.shutdown();
  });
});

describe('stream lifetimes', () => {
  it('a child-side streaming Facade call span lasts until the stream drains', async (t) => {
    const facade = new Facade('fino:test-facade', []).stream('chunks', async function* () {
      for (let i = 0; i < 3; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        yield i;
      }
    });
    const realm = facadeRealm<typeof facadeStreamTraceFn>(facade, 'facade-stream-trace-fn.ts');
    let result: {
      items: number[];
      lastChunkNs: number;
      callEndNs: number | null;
      callStatus: string | null;
    };
    try {
      result = (await realm.call()) as typeof result;
    } finally {
      realm.terminate();
    }
    t.deepEqual(result.items, [0, 1, 2]);
    t.ok(result.callEndNs !== null, 'facade call span recorded');
    t.ok(
      result.callEndNs! >= result.lastChunkNs - 5e6,
      `span ended after the last chunk (${result.callEndNs} vs ${result.lastChunkNs})`,
    );
    t.equal(result.callStatus, 'OK');
  });

  it('a parent stream handler runs inside its serve span until the stream ends', async (t) => {
    const { exporter, sdk } = setup([new RealmInstrumentation()]);
    const pulls: Array<string | undefined> = [];
    // Ordering is observed on the serve topic itself rather than inferred from
    // timestamps, so a loaded machine cannot reorder the evidence.
    const events: string[] = [];
    const ends = topic(runtimeTopicName('facade', 'serve', 'end')).subscribe(() =>
      events.push('end'),
    );
    let lastYieldNs = 0;
    const facade = new Facade('fino:test-facade', []).stream('chunks', async function* () {
      for (let i = 0; i < 3; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        pulls.push(getActiveSpanContext()?.spanId);
        events.push(`yield ${i}`);
        lastYieldNs = spanClockNs();
        yield i;
      }
    });
    const realm = facadeRealm<typeof facadeStreamFn>(facade, 'facade-stream-fn.ts');
    try {
      t.deepEqual(await within(realm.call(), 'the streamed Facade call'), [0, 1, 2]);
    } finally {
      realm.terminate();
      ends.dispose();
    }
    await sdk.flush();
    const serve = exporter
      .getFinishedSpans()
      .find((s) => s.name === 'facade fino:test-facade#chunks' && s.kind === 'server');
    t.ok(serve, 'serve span recorded');
    t.deepEqual(pulls, [serve?.spanId, serve?.spanId, serve?.spanId], 'every pull ran in the span');
    t.deepEqual(events, ['yield 0', 'yield 1', 'yield 2', 'end'], 'span ended after the stream');
    t.ok(
      (serve?.endTimeUnixNano ?? 0) >= lastYieldNs,
      `span end ${serve?.endTimeUnixNano} not before the last yield ${lastYieldNs}`,
    );
    await sdk.shutdown();
  });

  it('TracingScope.iterate ends once and marks early cancellation', async (t) => {
    const ops = tracingTopic<{ id: string; cancelled?: boolean }>('test:boundary:iterate');
    const ends: Array<{ id: string; cancelled?: boolean }> = [];
    const handle = ops.end.subscribe((message) => ends.push({ ...message }));
    async function* numbers() {
      yield 1;
      yield 2;
      yield 3;
    }
    for await (const n of ops.traceIterable({ id: 'all' }, numbers())) void n;
    for await (const n of ops.traceIterable({ id: 'early' }, numbers())) if (n === 1) break;
    handle.dispose();
    t.deepEqual(
      ends.map((e) => [e.id, e.cancelled === true]),
      [
        ['all', false],
        ['early', true],
      ],
      'one end per stream, with cancellation recorded',
    );
  });
});

describe('server span parenting', () => {
  it('a Facade handler span never parents on context captured when the port was bound', async (t) => {
    const { exporter, sdk } = setup([new RealmInstrumentation()]);
    const facade = new Facade('fino:test-facade', ['greet']).handle('greet', async () => 'hi');
    // Construct (and bind the port) inside an unrelated active span.
    const realm = runWithActiveContext({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: 1 }, () =>
      facadeRealm<typeof facadeCallFn>(facade, 'facade-call.ts'),
    );
    try {
      await realm.call();
    } finally {
      realm.terminate();
    }
    await sdk.flush();
    const serve = exporter
      .getFinishedSpans()
      .find((s) => s.name === 'facade fino:test-facade#greet' && s.kind === 'server');
    t.ok(serve, 'serve span recorded');
    t.notEqual(serve?.parentSpanId, SPAN_ID, 'stale construction-time context not used');
    t.notEqual(serve?.traceId, TRACE_ID, 'a carrier-less request starts its own trace');
    await sdk.shutdown();
  });
});

describe('SDK defaults', () => {
  const agentMessage = (conversationId: string) => ({
    provider: 'test',
    requestModel: 'm',
    agentName: 'helper',
    conversationId,
  });
  it('omitting instrumentations installs the built-in set (GenAI included)', async (t) => {
    const { exporter, sdk } = setup(undefined);
    await genAiAgent.trace(agentMessage('c-1'), async () => 'done');
    await sdk.flush();
    t.ok(
      exporter.getFinishedSpans().some((s) => s.name?.startsWith('invoke_agent')),
      'GenAI spans recorded without listing instrumentations',
    );
    await sdk.shutdown();
  });

  it('an explicit empty list stays empty', async (t) => {
    const { exporter, sdk } = setup([]);
    await genAiAgent.trace(agentMessage('c-2'), async () => 'done');
    await sdk.flush();
    t.equal(exporter.getFinishedSpans().length, 0);
    await sdk.shutdown();
  });
});

describe('propagation details', () => {
  const traced = (name: string) =>
    new ApplicationTopicInstrumentation({ topics: [{ name, spanName: () => name }] });

  it('outbound carriers keep the active tracestate but not baggage', async (t) => {
    const name = 'test:boundary:tracestate';
    const { sdk } = setup([traced(name)]);
    const message = { carrier: {} as Record<string, string> };
    runWithActiveContext(
      { traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: 1, traceState: 'k=v' },
      () => tracingTopic(name).trace(message, () => undefined),
    );
    t.equal(message.carrier.tracestate, 'k=v', 'tracestate propagated');
    t.ok(message.carrier.traceparent?.startsWith(`00-${TRACE_ID}-`), 'same trace');
    t.equal(message.carrier.baggage, undefined, 'baggage not propagated by default');
    await sdk.shutdown();
  });

  it('an unsampled parent keeps children unrecorded but still propagates', async (t) => {
    const name = 'test:boundary:unsampled';
    const { exporter, sdk } = setup([traced(name)]);
    const message = { carrier: {} as Record<string, string> };
    runWithActiveContext({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: 0 }, () =>
      tracingTopic(name).trace(message, () => undefined),
    );
    tracingTopic(name).trace({ parent: { traceparent: `00-${TRACE_ID}-${SPAN_ID}-00` } }, () => 0);
    await sdk.flush();
    t.equal(exporter.getFinishedSpans().length, 0, 'no spans for an unsampled trace');
    t.ok(message.carrier.traceparent?.endsWith('-00'), 'unsampled flag propagated');
    await sdk.shutdown();
  });

  it('a child process keeps an explicit TRACEPARENT and gets normalized keys', async (t) => {
    const { exporter, sdk } = setup([new ProcessInstrumentation()]);
    const explicit = await collect(
      new Process('/bin/sh', ['-c', 'printf %s "$TRACEPARENT"'], {
        env: { PATH: '/usr/bin:/bin', TRACEPARENT },
      }),
    );
    t.equal(explicit, TRACEPARENT, 'caller-chosen TRACEPARENT is not overwritten');
    const ambient = await collect(
      new Process('/bin/sh', ['-c', 'printf %s "${TRACEPARENT-unset}|${TRACESTATE-unset}"'], {
        env: { PATH: '/usr/bin:/bin' },
      }),
    );
    await sdk.flush();
    const exec = exporter.getFinishedSpans().filter((s) => s.name === 'exec sh')[1];
    t.equal(ambient, `00-${exec?.traceId}-${exec?.spanId}-01|unset`, 'injected under TRACEPARENT');
    await sdk.shutdown();
  });

  it('injecting TRACEPARENT replaces stale trace variables in any letter case', async (t) => {
    const { sdk } = setup([new ProcessInstrumentation()]);
    const stale = await collect(
      new Process('/usr/bin/env', [], {
        env: { PATH: '/usr/bin:/bin', TRACESTATE: 'stale=1', tracestate: 'stale=2' },
      }),
    );
    const lines = stale.split('\n').filter((line) => /^trace/i.test(line));
    t.equal(lines.length, 1, `only the injected TRACEPARENT remains: ${lines.join(' ')}`);
    t.ok(lines[0]?.startsWith('TRACEPARENT=00-'));
    const kept = await collect(
      new Process('/usr/bin/env', [], { env: { PATH: '/usr/bin:/bin', traceparent: TRACEPARENT } }),
    );
    t.ok(kept.includes(`traceparent=${TRACEPARENT}`), 'lowercase explicit traceparent kept');
    t.notOk(kept.includes('TRACEPARENT='), 'nothing injected beside it');
    await sdk.shutdown();
  });

  it('a process launched with TRACEPARENT parents its root spans on it', async (t) => {
    const name = 'test:boundary:root';
    const { exporter, sdk } = setup([traced(name)]);
    t.equal(
      adoptEnvironmentTraceContext({ TRACEPARENT: 'garbage' }, sdk.propagator),
      false,
      'invalid environment carriers are ignored',
    );
    try {
      t.equal(
        adoptEnvironmentTraceContext({ TRACEPARENT, TRACESTATE: 'k=v' }, sdk.propagator),
        true,
      );
      tracingTopic(name).trace({}, () => undefined);
    } finally {
      setProcessRootTelemetryContext(undefined);
    }
    await sdk.flush();
    const span = exporter.getFinishedSpans().find((s) => s.name === name);
    t.equal(span?.traceId, TRACE_ID, 'joined the launcher trace');
    t.equal(span?.parentSpanId, SPAN_ID, 'launcher span is the parent');
    await sdk.shutdown();
  });
});

describe('error attributes', () => {
  it('a refused fetch redirect keeps its status code and message', async (t) => {
    const { exporter, sdk } = setup([new FetchInstrumentation()]);
    const base = { requestId: 'redirect-1', method: 'GET', url: 'https://example.test/a' };
    topic(runtimeTopicName('fetch', 'request', 'start')).publish(
      runtimeEvent('fetch', 'request', 'start', { ...base, headers: {} }),
    );
    topic(runtimeTopicName('fetch', 'request', 'error')).publish(
      runtimeEvent('fetch', 'request', 'error', {
        ...base,
        statusCode: 302,
        error: new TypeError('fetch: redirect response with status 302'),
      }),
    );
    await sdk.flush();
    const span = exporter.getFinishedSpans().find((s) => s.name === 'GET https://example.test/a');
    t.equal(span?.attributes?.['http.response.status_code'], 302);
    t.equal(span?.attributes?.['error.message'], 'fetch: redirect response with status 302');
    t.equal(span?.status?.code, 'ERROR');
    await sdk.shutdown();
  });

  it('an end event carrying an error records error.message', async (t) => {
    const name = 'test:boundary:end-error';
    const helper: Instrumentation = {
      enable: (sdk) =>
        instrumentSpans(sdk, {
          scope: 'test',
          topics: { start: `${name}:start`, end: `${name}:end` },
          name: () => name,
        }),
    };
    const { exporter, sdk } = setup([helper]);
    const message = { id: 1 };
    topic(`${name}:start`).publish(message);
    topic(`${name}:end`).publish(Object.assign(message, { error: new Error('soft failure') }));
    await sdk.flush();
    const span = exporter.getFinishedSpans().find((s) => s.name === name);
    t.equal(span?.attributes?.['error.message'], 'soft failure');
    await sdk.shutdown();
  });
});

describe('ApplicationTopicInstrumentation', () => {
  it('records spans for application tracing topics', async (t) => {
    const { exporter, sdk } = setup([
      new ApplicationTopicInstrumentation({
        topics: [
          'test:app:plain',
          {
            name: 'test:app:charge',
            spanName: (m) => `charge ${m.orderId}`,
            kind: 'client',
            attributes: (m) => ({ 'order.id': m.orderId }),
            durationMetric: 'app.charge.duration',
          },
        ],
      }),
    ]);
    let active: string | undefined;
    await tracingTopic('test:app:plain').trace({}, async () => undefined);
    await tracingTopic('test:app:charge')
      .trace({ orderId: 'o-1' }, async () => {
        active = getActiveSpanContext()?.spanId;
        throw new Error('declined');
      })
      .catch(() => {});
    await sdk.flush();
    const spans = exporter.getFinishedSpans();
    const charge = spans.find((s) => s.name === 'charge o-1');
    t.ok(
      spans.some((s) => s.name === 'test:app:plain'),
      'bare topic name recorded',
    );
    t.equal(charge?.kind, 'client');
    t.equal(charge?.attributes?.['order.id'], 'o-1');
    t.equal(charge?.status?.code, 'ERROR');
    t.equal(active, charge?.spanId, 'the operation ran inside its span');
    t.ok(exporter.getFinishedMetrics().some((m) => m.name === 'app.charge.duration'));
    await sdk.shutdown();
  });

  it('rejects malformed options', (t) => {
    t.throws(() => new ApplicationTopicInstrumentation({} as never), /topics must be an array/);
    t.throws(() => new ApplicationTopicInstrumentation({ topics: [''] }), /non-empty name/);
  });
});

describe('remaining runtime topics', () => {
  it('Realm lifetime is a span that ends at termination', async (t) => {
    const { exporter, sdk } = setup([new RealmInstrumentation()]);
    // A Realm that has answered a call may exit on its own before terminate()
    // runs, ending its lifetime without `realm.terminated`. This entry stays
    // alive until terminated, so only termination can end the lifetime.
    const realm = new Realm({ entry: fixture('messaging-echo.ts') });
    const ready = new Promise<void>((resolve) => {
      realm.port.onmessage = (event: Event) => {
        if ((event as MessageEvent).data === 'ready') resolve();
      };
    });
    const run = realm.run().catch(() => {});
    try {
      await within(ready, 'the Realm to start');
    } finally {
      realm.terminate();
    }
    // The lifetime ends in a reaction registered at construction, so it has
    // run by the time `run()` settles.
    await within(run, 'the terminated Realm to exit');
    await sdk.flush();
    const spans = exporter.getFinishedSpans();
    const lifetime = spans.find((s) => s.name === 'realm');
    t.ok(lifetime, 'lifetime span recorded');
    t.equal(lifetime?.attributes?.['realm.terminated'], true);
    t.ok(
      spans.some((s) => s.name === 'realm terminate'),
      'terminate event recorded',
    );
    await sdk.shutdown();
  });

  it('a Realm lifetime is a root span linked to the span that created it', async (t) => {
    const { exporter, sdk } = setup([new RealmInstrumentation()]);
    const realm = runWithActiveContext(
      { traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: 1 },
      () => new Realm<typeof echoFn>({ entry: fixture('echo-fn.ts') }),
    );
    await realm.call('x');
    realm.terminate();
    await realm.run().catch(() => {});
    await sdk.flush();
    const lifetime = exporter.getFinishedSpans().find((s) => s.name === 'realm');
    t.ok(lifetime, 'lifetime span recorded');
    t.equal(lifetime?.parentSpanId, undefined, 'not parented on the creating span');
    t.notEqual(lifetime?.traceId, TRACE_ID, 'its own trace');
    t.ok(
      lifetime?.links?.some((link) => link.traceId === TRACE_ID && link.spanId === SPAN_ID),
      'linked to the creating span',
    );
    await sdk.shutdown();
  });

  it('collected stream consumers and never-run Realms end their spans as abandoned', async (t) => {
    const proc = new Process(execPath, ['tests/fixtures/otel-abandoned-scopes.ts'], {
      env: { ...env, FINO_ALLOW_NATIVES_SYNTAX: '1' },
    });
    const output = await collect(proc);
    const result = JSON.parse(output.trim().split('\n').at(-1) ?? '{}');
    t.deepEqual(result.abandoned, ['realm', 'test:gc:stream'], 'both spans ended as abandoned');
    t.equal(
      result.connectionFreed,
      true,
      'an unclosed QUIC session does not retain its connection',
    );
  });

  it('TracingScope.abandon ends with an abandoned ERROR status', async (t) => {
    const name = 'test:boundary:abandon';
    const { exporter, sdk } = setup([new ApplicationTopicInstrumentation({ topics: [name] })]);
    const scope = tracingTopic(name).open({});
    scope.abandon();
    scope.end();
    await sdk.flush();
    const spans = exporter.getFinishedSpans().filter((s) => s.name === name);
    t.equal(spans.length, 1);
    t.equal(spans[0]?.status?.code, 'ERROR');
    t.equal(spans[0]?.attributes?.['fino.abandoned'], true);
    await sdk.shutdown();
  });

  it('HTTP/3 server requests use the shared http.server topics', async (t) => {
    const { exporter, sdk } = setup([new HttpServerInstrumentation()]);
    const request = new Request('https://h3.example.test/items', {
      headers: { traceparent: TRACEPARENT },
    });
    const response = await traceServerRequest(
      request as Parameters<typeof traceServerRequest>[0],
      '3',
      async () => new Response('ok', { status: 201 }),
      (r) => r.status,
    );
    t.equal(response.status, 201);
    await sdk.flush();
    const span = exporter.getFinishedSpans().find((s) => s.name === 'GET /items');
    t.equal(span?.attributes?.['network.protocol.version'], '3');
    t.equal(span?.attributes?.['http.response.status_code'], 201);
    t.equal(span?.parentSpanId, SPAN_ID, 'incoming traceparent parents the span');
    await sdk.shutdown();
  });

  it('QUIC sessions, streams, errors, and HTTP/3 client requests', async (t) => {
    const { exporter, sdk } = setup([new QuicInstrumentation()]);
    const connection = {};
    const stream = {};
    topic('quic.session.created.client').publish({ connection });
    topic('quic.session.handshake').publish({ connection, alpnProtocol: 'h3' });
    topic('quic.session.open.stream').publish({ connection, stream, direction: 'bidi' });
    topic('http3.client.request.start').publish({
      connection,
      streamId: 0n,
      method: 'GET',
      url: 'https://q/a',
    });
    topic('http3.client.response.headers').publish({ connection, streamId: 0n, status: 204 });
    topic('http3.client.request.end').publish({ connection, streamId: 0n });
    topic('quic.stream.reset').publish({ connection, stream, error: new Error('reset') });
    topic('quic.stream.closed').publish({ connection, stream });
    topic('quic.session.ticket').publish({ connection });
    topic('quic.session.closed').publish({ connection, error: new Error('idle timeout') });
    await sdk.flush();
    const spans = exporter.getFinishedSpans();
    const session = spans.find((s) => s.name === 'QUIC session');
    t.equal(session?.kind, 'client');
    t.equal(session?.status?.code, 'ERROR', 'closed with an error');
    t.ok(
      spans.some((s) => s.name === 'QUIC stream'),
      'stream lifetime span',
    );
    t.ok(
      spans.some((s) => s.name === 'QUIC handshake'),
      'handshake span',
    );
    t.ok(spans.some((s) => s.name === 'QUIC stream reset' && s.status?.code === 'ERROR'));
    const request = spans.find((s) => s.name === 'GET https://q/a');
    t.equal(
      request?.attributes?.['http.response.status_code'],
      204,
      'status from response headers',
    );
    const metrics = new Set(exporter.getFinishedMetrics().map((m) => m.name));
    for (const name of [
      'fino.quic.session.duration',
      'fino.quic.handshakes',
      'fino.quic.errors',
      'fino.quic.events',
    ]) {
      t.ok(metrics.has(name), `${name} recorded`);
    }
    await sdk.shutdown();
  });

  it('HTTP/3 response statuses never outlive or precede their request span', async (t) => {
    const { exporter, sdk } = setup([new QuicInstrumentation()]);
    const connection = {};
    topic('http3.client.response.headers').publish({ connection, streamId: 4n, status: 503 });
    topic('http3.client.request.start').publish({
      connection,
      streamId: 4n,
      method: 'GET',
      url: 'https://q/one',
    });
    topic('http3.client.request.end').publish({ connection, streamId: 4n });
    topic('http3.client.request.start').publish({
      connection,
      streamId: 8n,
      method: 'GET',
      url: 'https://q/two',
    });
    topic('http3.client.response.headers').publish({ connection, streamId: 8n, status: 200 });
    topic('http3.client.request.end').publish({ connection, streamId: 8n });
    topic('http3.client.request.start').publish({
      connection,
      streamId: 8n,
      method: 'GET',
      url: 'https://q/three',
    });
    topic('http3.client.request.end').publish({ connection, streamId: 8n });
    await sdk.flush();
    const status = (url: string) =>
      exporter.getFinishedSpans().find((s) => s.name === `GET ${url}`)?.attributes?.[
        'http.response.status_code'
      ];
    t.equal(status('https://q/one'), undefined, 'headers before the span started are ignored');
    t.equal(status('https://q/two'), 200);
    t.equal(status('https://q/three'), undefined, 'a reused stream id starts clean');
    await sdk.shutdown();
  });

  it('sandbox audits, UI errors, signals, and subscriber errors', async (t) => {
    const { exporter, sdk } = setup([new RuntimeEventsInstrumentation()]);
    topic('fino:ai/sandbox').publish({ capability: 'net.fetch', outcome: 'used', timestamp: 1 });
    topic('fino:ai/sandbox').publish({
      capability: 'resource.wallClock',
      outcome: 'denied',
      reason: 'Sandbox call exceeded 10ms',
      timestamp: 2,
    });
    topic('fino:ui/render:error').publish(new Error('render broke'));
    topic('process:SIGUSR2').publish({ signal: 'SIGUSR2', signo: 31 });
    topic('test:boundary:bad-subscriber').subscribe(() => {
      throw new Error('subscriber broke');
    });
    topic('test:boundary:bad-subscriber').publish({});
    await sdk.flush();
    const spans = exporter.getFinishedSpans();
    t.equal(
      spans.filter((s) => s.name?.startsWith('sandbox ')).length,
      1,
      'only the denial is a span',
    );
    t.ok(spans.some((s) => s.name === 'sandbox resource.wallClock' && s.status?.code === 'ERROR'));
    t.ok(spans.some((s) => s.name === 'ui render error'));
    t.ok(spans.some((s) => s.name === 'signal SIGUSR2'));
    const flow = spans.find((s) => s.name === 'subscriber error');
    t.equal(flow?.attributes?.['fino.topic.name'], 'test:boundary:bad-subscriber');
    const metrics = new Set(exporter.getFinishedMetrics().map((m) => m.name));
    for (const name of [
      'fino.ai.sandbox.capability.uses',
      'fino.ui.errors',
      'fino.process.signals',
      'fino.execution_flow.errors',
    ]) {
      t.ok(metrics.has(name), `${name} recorded`);
    }
    await sdk.shutdown();
  });
});
