/**
 * Fixture: run with FINO_ALLOW_NATIVES_SYNTAX=1 so it can force garbage
 * collection. Drops a half-consumed traced stream, a never-run process Realm,
 * and a QUIC connection whose session never closes, collects garbage, and
 * prints which spans ended as abandoned and whether the connection was freed.
 */
import { topic, tracingTopic } from 'fino:context/topic';
import {
  ApplicationTopicInstrumentation,
  BatchSpanProcessor,
  InMemoryExporter,
  OtelSDK,
  QuicInstrumentation,
  RealmInstrumentation,
} from 'fino:opentelemetry';
import { Realm } from 'fino:realm';
import { Process, pid } from 'fino:process';

const collect = new Function('%CollectGarbage(0)') as () => void;
const exporter = new InMemoryExporter();
const sdk = new OtelSDK({
  spanProcessors: [new BatchSpanProcessor(exporter, { scheduledDelayMillis: 0 })],
  instrumentations: [
    new ApplicationTopicInstrumentation({ topics: ['test:gc:stream'] }),
    new RealmInstrumentation(),
    new QuicInstrumentation(),
  ],
}).start();

async function startStream(): Promise<void> {
  async function* forever() {
    for (let i = 0; ; i++) yield i;
  }
  const iterator = tracingTopic('test:gc:stream')
    .traceIterable({}, forever())
    [Symbol.asyncIterator]();
  await iterator.next();
}

function startRealm(): void {
  const entry = new URL('../realm/fixtures/echo-fn.ts', import.meta.url).pathname;
  void new Realm({ entry, process: true });
}

function openSession(): WeakRef<object> {
  const connection = {};
  topic('quic.session.created.client').publish({ connection });
  topic('http3.client.request.start').publish({ connection, streamId: 0n, method: 'GET' });
  return new WeakRef(connection);
}

await startStream();
startRealm();
const connection = openSession();
for (let i = 0; i < 5; i++) {
  collect();
  await new Promise((resolve) => setTimeout(resolve, 10));
}
await sdk.flush();
const abandoned = exporter
  .getFinishedSpans()
  .filter((span) => span.attributes?.['fino.abandoned'] === true)
  .map((span) => span.name)
  .sort();
console.log(JSON.stringify({ abandoned, connectionFreed: connection.deref() === undefined }));
// A never-run process Realm's child outlives its collected wrapper; reap it
// so it does not hold this fixture's stdout open.
await new Process('/usr/bin/pkill', ['-P', String(pid), '-f', 'realm-child']).wait();
await sdk.shutdown();
