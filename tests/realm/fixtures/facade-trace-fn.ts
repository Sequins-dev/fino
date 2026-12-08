/**
 * Fixture: a child Realm with its own OpenTelemetry SDK that calls a Facade.
 *
 * The SDK starts at module evaluation so the `realm serve` span for the
 * incoming call is recorded. The default export reports the active (serve)
 * span context and the child's finished spans so the parent can assert the
 * trace crossed the Realm boundary in both directions.
 */
import {
  BatchSpanProcessor,
  InMemoryExporter,
  OtelSDK,
  RealmInstrumentation,
  getActiveSpanContext,
} from 'fino:opentelemetry';

// Resolved through the parent's Facade at runtime; it has no static types.
const facadeSpecifier: string = 'fino:test-facade';
const { greet } = (await import(facadeSpecifier)) as { greet(name: string): Promise<string> };

const exporter = new InMemoryExporter();
const sdk = new OtelSDK({
  spanProcessors: [new BatchSpanProcessor(exporter, { scheduledDelayMillis: 0 })],
  instrumentations: [new RealmInstrumentation()],
}).start();

export default async function (): Promise<unknown> {
  const serve = getActiveSpanContext();
  const greeting = await greet('world');
  await sdk.flush();
  return {
    greeting,
    serve: serve ? { traceId: serve.traceId, spanId: serve.spanId } : null,
    spans: exporter.getFinishedSpans().map((span) => ({
      name: span.name,
      traceId: span.traceId,
      spanId: span.spanId,
      parentSpanId: span.parentSpanId ?? null,
    })),
  };
}
