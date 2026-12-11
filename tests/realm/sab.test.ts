/**
 * Tests for SharedArrayBuffer + Atomics across reactor-pooled Realm isolates.
 *
 * Both Isolates share the same ArrayBufferAllocator, so a SharedArrayBuffer
 * created on one side is accessible (via the SAB registry) on the other.
 *
 * CLI work runs on the reactor worker pool, so Atomics.wait() is allowed.
 */
import { describe, it } from 'fino:test/test';
import { Realm } from 'fino:realm';
import { deserialize, serialize } from 'internal:serializer';
import type echoFn from './fixtures/echo-fn.ts';
describe('SharedArrayBuffer', () => {
  it('Atomics.wait is allowed in a reactor workload', (t) => {
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    t.equal(Atomics.wait(view, 0, 0, 0), 'timed-out', 'workload may block its worker thread');
  });
  it('round-trips a SharedArrayBuffer through a Realm call', async (t) => {
    const realm = new Realm<typeof echoFn>({
      entry: new URL('./fixtures/echo-fn.ts', import.meta.url).pathname,
    });
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    view[0] = 77;
    const result = await realm.call(sab as unknown as string);
    t.ok(result instanceof SharedArrayBuffer, 'result is a SharedArrayBuffer');
    const resultView = new Int32Array(result as unknown as SharedArrayBuffer);
    t.equal(resultView[0], 77, 'value preserved through serialization');
    // Mutations through the returned view must reflect in the original backing store.
    resultView[0] = 99;
    t.equal(view[0], 99, 'round-tripped SAB shares the same backing store');
  });
  it('deduplicates repeated SharedArrayBuffer references within a single message', async (t) => {
    const realm = Realm.fromSource<
      (pair: { a: SharedArrayBuffer; b: SharedArrayBuffer }) => boolean
    >(`
      export default function checkSame(pair: { a: SharedArrayBuffer; b: SharedArrayBuffer }) {
        return pair.a === pair.b;
      }
    `);
    const sab = new SharedArrayBuffer(4);
    const same = await realm.call({ a: sab, b: sab });
    await realm.run();
    t.equal(same, true, 'repeated references to one SAB preserve identity');
  });
  it('rejects serialize(sab) without an explicit per-message sabOut array', (t) => {
    const sab = new SharedArrayBuffer(4);
    t.throws(
      () => serialize(sab),
      /SharedArrayBuffer/,
      'serialize without sabOut refuses to capture SABs into global state',
    );
  });
  it('cannot deserialize crafted SAB bytes without explicit per-message sabStores (C5)', async (t) => {
    // Capture legitimate V8 wire bytes referencing SAB index 0.
    const secret = new SharedArrayBuffer(16);
    new Int32Array(secret)[0] = 0x1337cafe;
    const captured: SharedArrayBuffer[] = [];
    const [wireBytes] = serialize(secret, undefined, captured);
    t.equal(captured.length, 1, 'sender captured exactly one SAB handle');

    // Deserializing the raw bytes without per-message sabStores must fail even
    // inside the same isolate (no global SAB_REGISTRY fallback).
    t.throws(
      () => deserialize(wireBytes!),
      Error,
      'deserialize without sabStores rejects SAB reference ID 0',
    );
    t.throws(
      () => deserialize(wireBytes!, undefined, []),
      Error,
      'deserialize with empty sabStores rejects SAB reference ID 0',
    );
    t.throws(
      () => deserialize(wireBytes!, undefined, [{} as unknown as SharedArrayBuffer]),
      TypeError,
      'deserialize rejects non-SharedArrayBuffer entries in sabStores',
    );

    // Delivering crafted wire bytes referencing SAB ID 0 directly to a RealmPort
    // with no attached sabStores must fail with messageerror and never leak the SAB.
    const { RealmPort } = await import('internal:realm/transport-port');
    const frames: Array<[Uint8Array[], [number, number][], Uint8Array, SharedArrayBuffer[]]> = [
      [[wireBytes!], [], new Uint8Array(0), []],
    ];
    const forgedPort = new RealmPort({
      transport: 'scheduled',
      wakeFd: -1,
      supportsPortTransfer: true,
      send: () => {},
      drain: () => frames.splice(0),
    });
    let receivedMessage = false;
    let receivedMessageError = false;
    forgedPort.addEventListener('message', () => {
      receivedMessage = true;
    });
    forgedPort.addEventListener('messageerror', () => {
      receivedMessageError = true;
    });
    forgedPort.start();
    forgedPort._drain();
    forgedPort.close();
    t.equal(receivedMessage, false, 'forged SAB wire bytes never deliver a message event');
    t.equal(
      receivedMessageError,
      true,
      'forged SAB wire bytes trigger messageerror instead of resolving SAB ID 0',
    );
  });
  it('rejects sending a SharedArrayBuffer across a process Realm boundary', async (t) => {
    const realm = new Realm<typeof echoFn>({
      entry: new URL('./fixtures/echo-fn.ts', import.meta.url).pathname,
      process: true,
    });
    try {
      const sab = new SharedArrayBuffer(4);
      t.throws(
        () => realm.port.postMessage(sab),
        /SharedArrayBuffer/,
        'ProcessPort refuses to serialize SharedArrayBuffer across OS processes',
      );
    } finally {
      realm.terminate();
      await realm.run().catch(() => {});
    }
  });
  it('transfers a SharedArrayBuffer over a cross-Realm transit MessagePort', async (t) => {
    const realm = Realm.fromSource<() => Promise<void>>(`
      export default async function worker() {
        await new Promise<void>((resolve) => {
          globalThis.realmPort.onmessage = (ev: MessageEvent) => {
            const port = ev.ports[0]!;
            port.onmessage = (inner: MessageEvent) => {
              const sab = inner.data as SharedArrayBuffer;
              Atomics.add(new Int32Array(sab), 0, 5);
              port.postMessage(sab);
              port.close();
              resolve();
            };
          };
        });
      }
    `);
    const channel = new MessageChannel();
    const sab = new SharedArrayBuffer(4);
    const view = new Int32Array(sab);
    view[0] = 37;

    const reply = new Promise<SharedArrayBuffer>((resolve) => {
      channel.port1.onmessage = (ev: MessageEvent) => {
        resolve(ev.data as SharedArrayBuffer);
      };
    });
    const runPromise = realm.call();
    realm.port.postMessage('attach', [channel.port2]);
    channel.port1.postMessage(sab);

    const returned = await reply;
    channel.port1.close();
    await runPromise;
    await realm.run();

    t.ok(returned instanceof SharedArrayBuffer, 'transit MessagePort returned a SAB');
    t.equal(view[0], 42, 'child mutated the shared backing store across transit MessagePort');
    t.equal(new Int32Array(returned)[0], 42, 'returned SAB observes the updated value');
  });
});
