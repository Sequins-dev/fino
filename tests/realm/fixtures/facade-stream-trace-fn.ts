/**
 * Fixture: a child Realm with its own OpenTelemetry SDK that consumes a
 * streaming Facade export, so the parent can check the child-side
 * `facade.call` span covers the whole stream rather than just its opening.
 */
import {
  BatchSpanProcessor,
  InMemoryExporter,
  OtelSDK,
  RealmInstrumentation,
} from 'fino:opentelemetry';

// Resolved through the parent's Facade at runtime; it has no static types.
const facadeSpecifier: string = 'fino:test-facade';
const { chunks } = (await import(facadeSpecifier)) as {
  chunks(): AsyncIterable<number>;
};

const exporter = new InMemoryExporter();
const sdk = new OtelSDK({
  spanProcessors: [new BatchSpanProcessor(exporter, { scheduledDelayMillis: 0 })],
  instrumentations: [new RealmInstrumentation()],
}).start();

export default async function (): Promise<unknown> {
  const items: number[] = [];
  let lastChunkNs = 0;
  for await (const item of chunks()) {
    items.push(item);
    lastChunkNs = Date.now() * 1e6;
  }
  await sdk.flush();
  const call = exporter
    .getFinishedSpans()
    .find((span) => span.name === 'facade fino:test-facade#chunks');
  return {
    items,
    lastChunkNs,
    callEndNs: call?.endTimeUnixNano ?? null,
    callStatus: call?.status?.code ?? null,
  };
}
