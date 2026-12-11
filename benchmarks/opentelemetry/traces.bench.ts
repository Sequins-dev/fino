/**
 * Benchmarks for fino:opentelemetry/traces
 *
 * Compares no-subscriber fast-path overhead against an active `OtelSDK`
 * subscriber collecting spans via `BatchSpanProcessor`.
 *
 * Run with: ./target/release/fino bench benchmarks/opentelemetry/traces.bench.ts
 */
import { TracerProvider, runWithActiveSpan, type SpanRecord } from 'fino:opentelemetry/traces';
import {
  BatchSpanProcessor,
  OtelSDK,
  type ExportResult,
  type OtelExporter,
} from 'fino:opentelemetry/sdk';
import { bench } from 'fino:bench';

class NoopSpanExporter implements OtelExporter {
  async exportSpans(_spans: SpanRecord[]): Promise<ExportResult> {
    return { code: 'success' };
  }
  async exportLogs(): Promise<ExportResult> {
    return { code: 'success' };
  }
  async exportMetrics(): Promise<ExportResult> {
    return { code: 'success' };
  }
}

const provider = new TracerProvider();
const tracer = provider.getTracer('bench.traces');

bench('opentelemetry/traces (no subscriber)', (b) => {
  b.measure('TracerProvider construct', () => new TracerProvider());
  b.measure('getTracer', () => provider.getTracer('bench.traces'));
  b.measure('start/end span (no subscriber)', () => {
    const span = tracer.startSpan('bench.operation');
    span.setAttribute('route', '/orders');
    span.setAttribute('http.method', 'POST');
    span.setAttribute('http.status_code', 200);
    span.addEvent('validated');
    span.end({ status: { code: 'OK' } });
  });
  b.measure('runWithActiveSpan (no subscriber)', () => {
    const span = tracer.startSpan('bench.active');
    runWithActiveSpan(span, () => undefined);
    span.end();
  });
});

bench('opentelemetry/traces (active SDK subscriber)', (b) => {
  b.measure('start/end span with 6 attributes + event (active SDK)', {
    setup() {
      const processor = new BatchSpanProcessor(new NoopSpanExporter(), {
        maxQueueSize: 4096,
        maxExportBatchSize: 512,
        scheduledDelayMillis: 5000,
      });
      const sdk = new OtelSDK({ spanProcessors: [processor] }).start();
      return { sdk };
    },
    fn() {
      const span = tracer.startSpan('http.server.request');
      span.setAttribute('http.method', 'GET');
      span.setAttribute('http.route', '/api/v1/orders/:id');
      span.setAttribute('http.status_code', 200);
      span.setAttribute('tenant', 'acme');
      span.setAttribute('region', 'us-east-1');
      span.setAttribute('cache.hit', true);
      span.addEvent('response.headers.sent');
      span.end({ status: { code: 'OK' } });
    },
    teardown: ({ sdk }) => sdk.shutdown(),
  });

  b.measure('nested parent + child span with runWithActiveSpan (active SDK)', {
    setup() {
      const processor = new BatchSpanProcessor(new NoopSpanExporter(), {
        maxQueueSize: 4096,
        maxExportBatchSize: 512,
        scheduledDelayMillis: 5000,
      });
      const sdk = new OtelSDK({ spanProcessors: [processor] }).start();
      return { sdk };
    },
    fn() {
      const parent = tracer.startSpan('http.request');
      runWithActiveSpan(parent, () => {
        const child = tracer.startSpan('db.query');
        child.setAttribute('db.system', 'sqlite');
        child.end();
      });
      parent.end();
    },
    teardown: ({ sdk }) => sdk.shutdown(),
  });
});
