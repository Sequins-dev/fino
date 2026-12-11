import { describe, it } from 'fino:test/test';
import {
  MAX_TRACEPARENT_LENGTH,
  MAX_TRACESTATE_LENGTH,
  MAX_TRACESTATE_MEMBERS,
  formatTraceparent,
  parseTraceparent,
  parseTracestate,
  sanitizeTraceCarrier,
} from 'internal:diagnostics';
import { createProviderSlot } from 'internal:opentelemetry/context';
import { MeterProvider, MetricAggregator } from 'internal:opentelemetry/metrics';
import { postOtlp, signalUrl, type OtlpTransportConfig } from 'internal:opentelemetry/exporters';
import { TracerProvider } from 'internal:opentelemetry/traces';
import { subscribeMatching, topic } from 'fino:context/topic';
import {
  DnsInstrumentation,
  SocketInstrumentation,
  TlsInstrumentation,
} from 'internal:opentelemetry/instrumentations/network';
import {
  ProcessInstrumentation,
  RetryInstrumentation,
  RuntimeEventsInstrumentation,
} from 'internal:opentelemetry/instrumentations/runtime';
import {
  errorMessage,
  errorName,
  requestAttributes,
} from 'internal:opentelemetry/instrumentations/_topic-spans';
import {
  InMemoryExporter,
  ManualMetricReader,
  PeriodicMetricReader,
  W3CTraceContextPropagator,
  bytesEqual,
  hexToBytes,
} from 'fino:opentelemetry/sdk';
import * as sdkPublic from 'fino:opentelemetry/sdk';

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c';
const SPAN_ID = 'b7ad6b7169203331';
const TRACEPARENT = `00-${TRACE_ID}-${SPAN_ID}-01`;

describe('unified W3C trace context codec', () => {
  const propagator = new W3CTraceContextPropagator();

  it('enforces MAX_TRACEPARENT_LENGTH identically in diagnostics and W3CTraceContextPropagator', (t) => {
    const exactMax = `cc-${TRACE_ID}-${SPAN_ID}-01-${'a'.repeat(MAX_TRACEPARENT_LENGTH - 56)}`;
    const overMax = `${exactMax}a`;
    t.equal(exactMax.length, MAX_TRACEPARENT_LENGTH);
    t.equal(overMax.length, MAX_TRACEPARENT_LENGTH + 1);

    const parsed = parseTraceparent(exactMax);
    t.ok(parsed, 'exact MAX_TRACEPARENT_LENGTH accepted by parseTraceparent');
    t.equal(parsed?.version, 'cc');
    t.equal(parsed?.traceId, TRACE_ID);
    t.equal(parsed?.spanId, SPAN_ID);
    t.equal(parsed?.traceFlags, 1);

    t.equal(parseTraceparent(overMax), null, 'over MAX_TRACEPARENT_LENGTH rejected');
    t.equal(sanitizeTraceCarrier({ traceparent: overMax }), undefined);
    t.equal(propagator.extract({ traceparent: overMax }), null);

    const extracted = propagator.extract({ traceparent: exactMax });
    t.equal(extracted?.traceId, TRACE_ID);
    t.equal(extracted?.spanId, SPAN_ID);
    t.equal(extracted?.traceFlags, 1);
  });

  it('enforces the future-version "-" boundary identically across codec and propagator', (t) => {
    const validExact = `cc-${TRACE_ID}-${SPAN_ID}-01`;
    const validWithDash = `cc-${TRACE_ID}-${SPAN_ID}-01-extra-fields`;
    const missingDash = `cc-${TRACE_ID}-${SPAN_ID}-01x`;
    const v00WithDash = `${TRACEPARENT}-extra`;

    for (const candidate of [validExact, validWithDash]) {
      t.ok(parseTraceparent(candidate), `${candidate} parsed`);
      t.equal(propagator.extract({ traceparent: candidate })?.traceId, TRACE_ID);
      t.deepEqual(sanitizeTraceCarrier({ traceparent: candidate }), { traceparent: TRACEPARENT });
    }

    for (const invalid of [missingDash, v00WithDash]) {
      t.equal(parseTraceparent(invalid), null, `${invalid} rejected by parseTraceparent`);
      t.equal(
        propagator.extract({ traceparent: invalid }),
        null,
        `${invalid} rejected by propagator`,
      );
      t.equal(sanitizeTraceCarrier({ traceparent: invalid }), undefined);
    }
  });

  it('validates and bounds tracestate identically in diagnostics and W3CTraceContextPropagator', (t) => {
    t.equal(parseTracestate('a=1, b@v=2'), 'a=1,b@v=2');
    t.equal(parseTracestate('Bad=1'), undefined, 'uppercase key rejected');
    t.equal(parseTracestate('a=1,a=2'), undefined, 'duplicate key rejected');
    t.equal(parseTracestate('no-equals'), undefined, 'missing equals rejected');
    t.equal(parseTracestate(''), undefined, 'empty tracestate rejected');
    t.equal(parseTracestate(`a=${'x'.repeat(65 * 1024)}`), undefined, 'over 64KiB rejected');

    for (const badState of ['Bad=1', 'a=1,a=2', 'missing_equals', 'a=1,b=']) {
      const ctx = propagator.extract({ traceparent: TRACEPARENT, tracestate: badState });
      t.ok(ctx, 'valid traceparent still extracts when tracestate is invalid');
      t.equal(ctx?.traceState, undefined, `invalid tracestate "${badState}" dropped`);
    }

    const normalized = propagator.extract({
      traceparent: TRACEPARENT,
      tracestate: 'rojo=1, congo@v=2',
    });
    t.equal(normalized?.traceState, 'rojo=1,congo@v=2');

    const tooMany = Array.from({ length: MAX_TRACESTATE_MEMBERS + 2 }, (_, i) => `k${i}=v`).join(
      ',',
    );
    const truncatedMembers = propagator.extract({
      traceparent: TRACEPARENT,
      tracestate: tooMany,
    })?.traceState;
    t.equal(truncatedMembers?.split(',').length, MAX_TRACESTATE_MEMBERS);

    const wide = Array.from({ length: 6 }, (_, i) => `k${i}=${'v'.repeat(100)}`).join(',');
    const truncatedLength = propagator.extract({
      traceparent: TRACEPARENT,
      tracestate: wide,
    })?.traceState;
    t.ok(truncatedLength && truncatedLength.length <= MAX_TRACESTATE_LENGTH);
  });

  it('formatTraceparent masks flags to 8 bits and formats lowercase hex', (t) => {
    t.equal(formatTraceparent(TRACE_ID, SPAN_ID, 0), `00-${TRACE_ID}-${SPAN_ID}-00`);
    t.equal(formatTraceparent(TRACE_ID, SPAN_ID, 1), TRACEPARENT);
    t.equal(formatTraceparent(TRACE_ID, SPAN_ID, 0x1ff), `00-${TRACE_ID}-${SPAN_ID}-ff`);
  });
});

describe('createProviderSlot<T>()', () => {
  it('supports default, set, nested runWith, and runWithout isolation across async awaits', async (t) => {
    const initial = { id: 'initial' };
    const replacement = { id: 'replacement' };
    const outer = { id: 'outer' };
    const inner = { id: 'inner' };
    const slot = createProviderSlot<{ id: string }>('test:provider-slot', initial);

    t.equal(slot.get(), initial);
    t.equal(slot.isEnabled(), true);

    slot.set(replacement);
    t.equal(slot.get(), replacement);

    const observed = await slot.runWith(outer, async () => {
      await Promise.resolve();
      const first = slot.get().id;
      const nested = await slot.runWith(inner, async () => {
        await Promise.resolve();
        return slot.get().id;
      });
      const suppressed = slot.runWithout(() => ({
        enabled: slot.isEnabled(),
        provider: slot.get().id,
        reEnabled: slot.runWith(inner, () => ({
          enabled: slot.isEnabled(),
          provider: slot.get().id,
        })),
      }));
      const restored = slot.get().id;
      return { first, nested, suppressed, restored, stillEnabled: slot.isEnabled() };
    });

    t.equal(observed.first, 'outer');
    t.equal(observed.nested, 'inner');
    t.equal(observed.suppressed.enabled, false);
    t.equal(observed.suppressed.provider, 'replacement');
    t.equal(observed.suppressed.reEnabled.enabled, true);
    t.equal(observed.suppressed.reEnabled.provider, 'inner');
    t.equal(observed.restored, 'outer');
    t.equal(observed.stillEnabled, true);
    t.equal(slot.get(), replacement);
    t.equal(slot.isEnabled(), true);
  });
});

describe('MetricAggregator and standalone metric readers', () => {
  it('accumulates cumulative and delta stores, enforces views and cardinality limits, and uses canonical keys', (t) => {
    const agg = new MetricAggregator({
      cardinalityLimit: 2,
      views: [
        {
          instrumentName: 'raw.requests',
          name: 'http.requests',
          attributeKeys: ['route', 'meta'],
        },
      ],
    });

    t.equal(
      agg.record({
        name: 'raw.requests',
        kind: 'counter',
        value: 2,
        attributes: { route: '/a', meta: { z: 1, a: 2 }, dropMe: 'x' },
      }),
      true,
    );
    t.equal(
      agg.record({
        name: 'raw.requests',
        kind: 'counter',
        value: 3,
        attributes: { meta: { a: 2, z: 1 }, route: '/a', dropMe: 'y' },
      }),
      true,
      'same canonical attributes collapse into one series regardless of key order',
    );
    t.equal(
      agg.record({
        name: 'raw.requests',
        kind: 'counter',
        value: 1,
        attributes: { route: '/b' },
      }),
      true,
    );
    t.equal(
      agg.record({
        name: 'raw.requests',
        kind: 'counter',
        value: 9,
        attributes: { route: '/c' },
      }),
      false,
      'third distinct series dropped by cardinalityLimit',
    );

    const delta1 = agg.collect('delta', { resetDelta: true });
    t.equal(delta1.length, 2);
    t.equal(delta1[0]?.name, 'http.requests');
    t.equal(delta1[0]?.value, 5);
    t.equal(delta1[0]?.aggregationTemporality, 1);
    t.equal(delta1[0]?.attributes?.dropMe, undefined);
    t.equal(agg.deltaSize, 0);

    agg.record({ name: 'raw.requests', kind: 'counter', value: 4, attributes: { route: '/b' } });
    const delta2 = agg.collect('delta', { resetDelta: true });
    const cum = agg.collect('cumulative');
    t.equal(delta2.length, 1);
    t.equal(delta2[0]?.value, 4);
    t.equal(cum.find((m) => m.attributes?.route === '/b')?.value, 5);
    t.equal(cum[0]?.aggregationTemporality, 2);

    agg.clear();
    t.equal(agg.size, 0);
  });

  it('powers standalone ManualMetricReader and PeriodicMetricReader record() calls', async (t) => {
    const manual = new ManualMetricReader({ temporality: 'delta' });
    manual.record({ name: 'jobs', kind: 'counter', value: 2, attributes: { q: 'mail' } });
    manual.record({ name: 'jobs', kind: 'counter', value: 3, attributes: { q: 'mail' } });
    const collected = manual.collect();
    t.equal(collected.length, 1);
    t.equal(collected[0]?.value, 5);
    t.equal(collected[0]?.aggregationTemporality, 1);
    t.deepEqual(manual.collect(), [], 'delta reset after collect');

    const exporter = new InMemoryExporter();
    const periodic = new PeriodicMetricReader(exporter, { intervalMs: 0 });
    periodic.record({ name: 'latency', kind: 'histogram', value: 12, explicitBounds: [10, 50] });
    periodic.record({ name: 'latency', kind: 'histogram', value: 40, explicitBounds: [10, 50] });
    await periodic.forceFlush();
    const exported = exporter.getFinishedMetrics();
    t.equal(exported.length, 1);
    t.equal(exported[0]?.count, 2);
    t.equal(exported[0]?.sum, 52);
    t.deepEqual(exported[0]?.bucketCounts, [0, 2, 0]);
  });
});

describe('bytes helpers and condensed instrumentation exports', () => {
  it('hexToBytes and bytesEqual delegate to fino:bytes with fixed-width padding and fallback', (t) => {
    t.ok(bytesEqual(hexToBytes('0001', 2), new Uint8Array([0, 1])));
    t.ok(bytesEqual(hexToBytes('1', 2), new Uint8Array([0, 1])));
    t.ok(bytesEqual(hexToBytes('aabbcc', 2), new Uint8Array([0xaa, 0xbb])));
    t.ok(bytesEqual(hexToBytes('zzzz', 2), new Uint8Array([0, 0])));
    t.equal(bytesEqual(new Uint8Array([1, 2]), new Uint8Array([1, 3])), false);
  });

  it('re-exports consolidated network and runtime instrumentations identically from public SDK', (t) => {
    t.equal(sdkPublic.DnsInstrumentation, DnsInstrumentation);
    t.equal(sdkPublic.SocketInstrumentation, SocketInstrumentation);
    t.equal(sdkPublic.TlsInstrumentation, TlsInstrumentation);
    t.equal(sdkPublic.ProcessInstrumentation, ProcessInstrumentation);
    t.equal(sdkPublic.RetryInstrumentation, RetryInstrumentation);
    t.equal(sdkPublic.RuntimeEventsInstrumentation, RuntimeEventsInstrumentation);
  });

  it('exports shared errorName, errorMessage, and requestAttributes helpers', (t) => {
    const err = new TypeError('bad input');
    t.equal(errorName(err), 'TypeError');
    t.equal(errorName('plain'), 'Error');
    t.equal(errorMessage(err), 'bad input');
    t.equal(errorMessage('plain'), 'plain');
    t.deepEqual(requestAttributes({ requestId: 'req-1', hop: 2 }), {
      'runtime.request_id': 'req-1',
      'runtime.request_hop': 2,
    });
    t.deepEqual(requestAttributes({}), {});
  });
});

describe('OTLP HTTP transport and Span lifecycle reliability', () => {
  it('signalUrl appends signal path to proxy URLs containing /v1/ while preserving explicit signal paths', (t) => {
    const empty = { traces: undefined, logs: undefined, metrics: undefined };
    t.equal(
      signalUrl('https://gw.internal/v1/otel', empty, 'metrics'),
      'https://gw.internal/v1/otel/v1/metrics',
    );
    t.equal(
      signalUrl('https://gw.internal/v1/otel/', empty, 'logs'),
      'https://gw.internal/v1/otel/v1/logs',
    );
    t.equal(
      signalUrl('https://gw.internal/v1/otel?tenant=acme', empty, 'traces'),
      'https://gw.internal/v1/otel/v1/traces?tenant=acme',
    );
    t.equal(
      signalUrl('http://localhost:4318/v1/traces', empty, 'traces'),
      'http://localhost:4318/v1/traces',
    );
    t.equal(
      signalUrl('http://localhost:4318/v1/metrics', empty, 'metrics'),
      'http://localhost:4318/v1/metrics',
    );
    t.equal(
      signalUrl('http://localhost:4318/v1/logs', empty, 'logs'),
      'http://localhost:4318/v1/logs',
    );
    t.equal(
      signalUrl(
        'https://gw.internal/v1/otel',
        { ...empty, metrics: 'https://custom/m' },
        'metrics',
      ),
      'https://custom/m',
    );
  });

  it('postOtlp aborts in-flight fetch immediately when shutdownSignal fires', async (t) => {
    const origFetch = globalThis.fetch;
    let observedSignal: AbortSignal | undefined;
    let fetchAborted = false;
    let notifyStarted = () => {};
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      observedSignal = init?.signal ?? undefined;
      notifyStarted();
      return new Promise<Response>((_resolve, reject) => {
        if (observedSignal?.aborted) {
          fetchAborted = true;
          reject(observedSignal.reason ?? new Error('aborted'));
          return;
        }
        observedSignal?.addEventListener(
          'abort',
          () => {
            fetchAborted = true;
            reject(observedSignal?.reason ?? new Error('aborted'));
          },
          { once: true },
        );
      });
    }) as typeof globalThis.fetch;

    try {
      for (const timeoutMillis of [0, 60_000]) {
        fetchAborted = false;
        observedSignal = undefined;
        let isShutdown = false;
        const started = new Promise<void>((resolve) => {
          notifyStarted = resolve;
        });
        const shutdownController = new AbortController();
        const cfg: OtlpTransportConfig = {
          baseEndpoint: 'http://127.0.0.1:4318',
          signalEndpoints: { traces: undefined, logs: undefined, metrics: undefined },
          headers: {},
          timeoutMillis,
          compression: null,
          retry: { maxAttempts: 1, initialBackoffMillis: 0 },
          onError: null,
          onPartialSuccess: null,
          onRequest: null,
          onResponse: null,
          isShutdown: () => isShutdown,
          shutdownSignal: shutdownController.signal,
        };
        const pending = postOtlp(cfg, 'traces', '{}', 'application/json');
        await started;
        t.ok(observedSignal, `fetch received AbortSignal (timeoutMillis=${timeoutMillis})`);
        isShutdown = true;
        shutdownController.abort(new Error('exporter shutdown'));
        const result = await pending;
        t.equal(
          fetchAborted,
          true,
          `in-flight fetch aborted on shutdown (timeoutMillis=${timeoutMillis})`,
        );
        t.equal(result.code, 'failure');
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('Span ignores all mutators after end()', (t) => {
    const scope = `otel-post-end-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const provider = new TracerProvider();
    const tracer = provider.getTracer(scope);
    const phases = ['attribute', 'event', 'link', 'status', 'rename'] as const;
    const seen: string[] = [];
    const unsubs = phases.map((phase) => {
      const ch = topic(`otel:trace:${scope}:${phase}`);
      const handle = ch.subscribe(() => {
        seen.push(phase);
      });
      return () => handle.dispose();
    });

    try {
      const span = tracer.startSpan('initial.op');
      span.setAttribute('before', 1);
      t.equal(span.isRecording(), true);
      t.deepEqual(seen, ['attribute']);

      span.end();
      t.equal(span.isRecording(), false);
      seen.length = 0;

      span.setAttribute('after', 2);
      span.setAttributes({ a: 1, b: 2 });
      span.addEvent('post.event', { k: 'v' });
      span.addLink({ traceId: TRACE_ID, spanId: SPAN_ID }, { rel: 'after' });
      span.setStatus({ code: 'ERROR', message: 'too late' });
      span.recordException(new Error('late boom'));
      span.updateName('renamed.after.end');
      span.updateName('');

      t.deepEqual(seen, [], 'no mutation records published after span.end()');
    } finally {
      for (const unsub of unsubs) unsub();
    }
  });

  it('Span and Meter short-circuit with zero subscribers and deliver immediately to wildcard subscribers', (t) => {
    const scope = `otel-fast-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const tracerProvider = new TracerProvider();
    const tracer = tracerProvider.getTracer(scope);
    const meterProvider = new MeterProvider();
    const meter = meterProvider.getMeter(scope);
    const counter = meter.createCounter('req.count');

    // No subscribers: Span still updates name & recording state, and rejects empty name.
    const quietSpan = tracer.startSpan('quiet');
    t.equal(quietSpan.isRecording(), true);
    quietSpan.setAttribute('k', 'v');
    quietSpan.updateName('quiet.renamed');
    t.throws(() => quietSpan.updateName(''), /non-empty/i);
    quietSpan.end();
    t.equal(quietSpan.isRecording(), false);
    counter.add(5, { route: '/health' });

    // Now attach wildcard subscribers via subscribeMatching.
    const traceEvents: string[] = [];
    const metricValues: number[] = [];
    const traceSub = subscribeMatching(
      (name) => name.startsWith(`otel:trace:${scope}:`),
      (msg: any, topicName: string) => {
        const phase = topicName.slice(topicName.lastIndexOf(':') + 1);
        traceEvents.push(`${phase}:${msg.operation ?? ''}`);
      },
    );
    const metricSub = subscribeMatching(
      (name) => name.startsWith(`otel:metric:${scope}:`),
      (msg: any) => {
        metricValues.push(Number(msg.value));
      },
    );
    try {
      const liveSpan = tracer.startSpan('live.op');
      liveSpan.setAttribute('env', 'test');
      liveSpan.end();
      counter.add(3, { route: '/api' });
    } finally {
      traceSub.dispose();
      metricSub.dispose();
    }
    t.ok(traceEvents.includes('start:live.op'), 'wildcard trace subscriber receives start');
    t.ok(traceEvents.includes('end:live.op'), 'wildcard trace subscriber receives end');
    t.deepEqual(metricValues, [3], 'wildcard metric subscriber receives counter increment');
  });

  it('MetricAggregator handles multi-observation histogram binary-search buckets and non-matching views', (t) => {
    const agg = new MetricAggregator({
      views: [{ instrumentName: 'other.metric', name: 'renamed.other' }],
    });
    const bounds = [0, 10, 50, 100];
    const samples = [-5, 0, 1, 10, 25, 50, 100, 250];
    for (const value of samples) {
      agg.record({
        name: 'http.latency',
        kind: 'histogram',
        aggregationKind: 'histogram',
        value,
        explicitBounds: bounds,
        attributes: { method: 'GET', status: 200 },
        timeUnixNano: 100,
      });
    }
    const collected = agg.collect();
    t.equal(collected.length, 1);
    const hist = collected[0]!;
    t.equal(hist.name, 'http.latency', 'non-matching view leaves name intact');
    t.equal(hist.count, samples.length);
    t.equal(hist.min, -5);
    t.equal(hist.max, 250);
    // <=0: [-5, 0] (2), <=10: [1, 10] (2), <=50: [25, 50] (2), <=100: [100] (1), >100: [250] (1)
    t.deepEqual(
      hist.bucketCounts,
      [2, 2, 2, 1, 1],
      'binary-search bucket counts match exact boundaries',
    );
  });
});
