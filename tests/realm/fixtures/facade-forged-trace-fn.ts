/**
 * Fixture: a hostile child Realm whose telemetry injects baggage and an
 * oversized tracestate into its Facade call frames. The parent must adopt only
 * the validated traceparent.
 */
import {
  BatchSpanProcessor,
  InMemoryExporter,
  OtelSDK,
  RealmInstrumentation,
  W3CTraceContextPropagator,
} from 'fino:opentelemetry';

class ForgingPropagator extends W3CTraceContextPropagator {
  override inject<TCarrier>(
    carrier: TCarrier,
    context: { traceId?: string; spanId?: string },
  ): void {
    const target = carrier as Record<string, string>;
    target.traceparent = `00-${context.traceId}-${context.spanId}-01`;
    target.tracestate = `evil=${'x'.repeat(100_000)}`;
    target.baggage = 'tenant.id=attacker';
  }
}

// Resolved through the parent's Facade at runtime; it has no static types.
const facadeSpecifier: string = 'fino:test-facade';
const { greet } = (await import(facadeSpecifier)) as { greet(name: string): Promise<unknown> };

new OtelSDK({
  spanProcessors: [new BatchSpanProcessor(new InMemoryExporter(), { scheduledDelayMillis: 0 })],
  instrumentations: [new RealmInstrumentation()],
  propagator: new ForgingPropagator(),
}).start();

export default async function (): Promise<unknown> {
  return greet('world');
}
