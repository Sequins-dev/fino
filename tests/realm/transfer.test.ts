/**
 * Tests for ArrayBuffer transfer across thread-realm boundaries.
 *
 * Transferred ArrayBuffers are detached on the sender side and reconstructed
 * on the receiver side so the data travels without a structured-clone copy.
 *
 * The round-trip test uses Realm.call() to echo the received ArrayBuffer.
 */
import { describe, it } from 'fino:test/test';
import { Realm } from 'fino:realm';
import { clone as nativeClone, deserialize, detachArrayBuffer } from 'internal:serializer';
import { decodeEnvelope, encodeEnvelope, EnvelopeKind } from 'internal:realm/envelope';
import { observePort, type TransportFrame } from 'internal:realm/transport-port';
import { RpcServer } from 'internal:realm/rpc';
import type echoFn from './fixtures/echo-fn.ts';
function unsupportedValues(): unknown[] {
  return [() => undefined, Symbol('unsupported'), new WeakMap()];
}
describe('ArrayBuffer transfer via ThreadPort', () => {
  it('detaches the sender ArrayBuffer after postMessage with transfer list', async (t) => {
    const realm = new Realm({
      entry: new URL('./fixtures/echo-fn.ts', import.meta.url).pathname,
    });
    realm.run().catch(() => {
      /* terminated after test */
    });
    const buf = new ArrayBuffer(8);
    const view = new Uint8Array(buf);
    view[0] = 42;
    view[7] = 99;
    // Send via port.postMessage with a transfer list — this exercises the
    // ThreadPort.postMessage → serialize(msg, transferABs) path.
    realm.port.start();
    realm.port.postMessage({ data: buf }, [buf]);
    // The sender's ArrayBuffer must be detached (neutered) immediately.
    t.equal(buf.byteLength, 0, 'sender ArrayBuffer is detached after transfer');
    realm.terminate();
  });
  it('round-trips an ArrayBuffer through Realm.call() (copy path)', async (t) => {
    const realm = new Realm<typeof echoFn>({
      entry: new URL('./fixtures/echo-fn.ts', import.meta.url).pathname,
    });
    const buf = new ArrayBuffer(4);
    new Uint8Array(buf)[0] = 123;
    new Uint8Array(buf)[3] = 200;
    const result = await realm.call(buf as unknown as string);
    t.ok(result instanceof ArrayBuffer, 'result is an ArrayBuffer');
    t.equal(new Uint8Array(result as unknown as ArrayBuffer)[0], 123, 'first byte correct');
    t.equal(new Uint8Array(result as unknown as ArrayBuffer)[3], 200, 'last byte correct');
  });
  it('detaches multiple ArrayBuffers in one postMessage', async (t) => {
    const realm = new Realm({
      entry: new URL('./fixtures/echo-fn.ts', import.meta.url).pathname,
    });
    realm.run().catch(() => {
      /* terminated after test */
    });
    const a = new ArrayBuffer(4);
    new Uint8Array(a)[0] = 10;
    const b = new ArrayBuffer(4);
    new Uint8Array(b)[0] = 20;
    realm.port.start();
    realm.port.postMessage(
      {
        data: {
          a,
          b,
        },
      },
      [a, b],
    );
    t.equal(a.byteLength, 0, 'a is detached');
    t.equal(b.byteLength, 0, 'b is detached');
    realm.terminate();
  });
  it('round-trips a transferred ArrayBuffer and resizable ArrayBuffer across a scheduled Realm', async (t) => {
    const realm = new Realm({
      entry: new URL('./fixtures/port-echo.ts', import.meta.url).pathname,
    });
    const runPromise = realm.run().catch(() => {});
    const buf = new ArrayBuffer(16);
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i++) bytes[i] = i + 1;

    const resizable = new ArrayBuffer(8, { maxByteLength: 32 });
    new Uint8Array(resizable).set([9, 8, 7, 6, 5, 4, 3, 2]);

    const reply = new Promise<{ buf: ArrayBuffer; resizable: ArrayBuffer }>((resolve, reject) => {
      const tid = setTimeout(() => reject(new Error('timeout')), 5e3);
      realm.port.onmessage = (ev: Event) => {
        clearTimeout(tid);
        resolve((ev as MessageEvent).data.data as { buf: ArrayBuffer; resizable: ArrayBuffer });
      };
    });
    realm.port.start();
    realm.port.postMessage({ tag: 7, data: { buf, resizable } }, [buf, resizable]);

    t.equal(buf.byteLength, 0, 'sender fixed ArrayBuffer is detached');
    t.equal(resizable.byteLength, 0, 'sender resizable ArrayBuffer is detached');

    const echoed = await reply;
    t.deepEqual(
      Array.from(new Uint8Array(echoed.buf)),
      Array.from({ length: 16 }, (_, i) => i + 1),
      'fixed ArrayBuffer bytes preserved across in-process transfer',
    );
    t.equal(echoed.resizable.resizable, true, 'resizable flag preserved across transfer');
    t.equal(echoed.resizable.byteLength, 8, 'resizable byteLength preserved');
    t.equal(echoed.resizable.maxByteLength, 32, 'resizable maxByteLength preserved');
    t.deepEqual(
      Array.from(new Uint8Array(echoed.resizable)),
      [9, 8, 7, 6, 5, 4, 3, 2],
      'resizable bytes preserved',
    );
    echoed.resizable.resize(24);
    t.equal(echoed.resizable.byteLength, 24, 'transferred resizable ArrayBuffer can grow');

    realm.terminate();
    await runPromise;
  });
  it('rejects transferring an already-detached ArrayBuffer synchronously', async (t) => {
    const realm = new Realm({
      entry: new URL('./fixtures/port-echo.ts', import.meta.url).pathname,
    });
    const runPromise = realm.run().catch(() => {});
    realm.port.start();
    try {
      const detached = new ArrayBuffer(8);
      detachArrayBuffer(detached);
      t.throws(
        () => realm.port.postMessage({ data: detached }, [detached]),
        /detached/i,
        'detached ArrayBuffer transfer throws synchronously',
      );
    } finally {
      realm.terminate();
      await runPromise;
    }
  });
  it('preserves TransportObserver isolation and resizable ArrayBuffers on observed scheduled Realm ports', async (t) => {
    const realm = new Realm({
      entry: new URL('./fixtures/port-echo.ts', import.meta.url).pathname,
    });
    const runPromise = realm.run().catch(() => {});
    const outbound: TransportFrame[] = [];
    const inbound: TransportFrame[] = [];
    const stop = observePort(realm.port, {
      next: (frame) => {
        if (frame.direction === 'outbound') outbound.push(frame);
        else inbound.push(frame);
      },
    });
    const resizable = new ArrayBuffer(4, { maxByteLength: 16 });
    new Uint8Array(resizable).set([11, 22, 33, 44]);

    const reply = new Promise<ArrayBuffer>((resolve, reject) => {
      const tid = setTimeout(() => reject(new Error('timeout')), 5e3);
      realm.port.onmessage = (ev: Event) => {
        clearTimeout(tid);
        resolve((ev as MessageEvent).data.data as ArrayBuffer);
      };
    });
    realm.port.start();
    realm.port.postMessage({ tag: 99, data: resizable }, [resizable]);
    t.equal(resizable.byteLength, 0, 'observed transfer detaches sender buffer');

    const echoed = await reply;
    t.equal(echoed.resizable, true, 'observed delivery preserves resizable flag');
    t.equal(echoed.maxByteLength, 16, 'observed delivery preserves maxByteLength');
    t.deepEqual(Array.from(new Uint8Array(echoed)), [11, 22, 33, 44], 'delivered bytes match');

    const appOutbound = outbound.find((f) => f.kind === EnvelopeKind.Message);
    t.ok(appOutbound !== undefined, 'observer captured outbound application frame');
    t.equal(appOutbound!.arrayBufferTransfers, 1, 'observer recorded 1 ArrayBuffer transfer');
    const observedValue = deserialize(appOutbound!.parts[0]!, appOutbound!.parts.slice(1)) as {
      tag: number;
      data: ArrayBuffer;
    };
    t.equal(observedValue.tag, 99, 'observer copy decodes cleanly');
    t.equal(observedValue.data.resizable, true, 'observer copy preserves resizable');
    t.equal(observedValue.data.maxByteLength, 16, 'observer copy preserves maxByteLength');
    t.deepEqual(
      Array.from(new Uint8Array(observedValue.data)),
      [11, 22, 33, 44],
      'observer copy bytes match',
    );
    t.ok(
      inbound.some((f) => f.kind === EnvelopeKind.Message),
      'observer captured inbound reply',
    );

    stop();
    realm.terminate();
    await runPromise;
  });
  it('rejects ReadableStream transfer entries explicitly', async (t) => {
    const realm = new Realm({
      entry: new URL('./fixtures/echo-fn.ts', import.meta.url).pathname,
    });
    realm.run().catch(() => {
      /* terminated after test */
    });
    realm.port.start();
    try {
      t.throws(
        () => realm.port.postMessage('stream transfer', [new ReadableStream() as any]),
        /transfer|ArrayBuffer|MessagePort|ReadableStream/i,
        'pooled realm stream transfer rejects synchronously',
      );
    } finally {
      realm.terminate();
    }
  });
  it('rejects unsupported structured-clone payloads synchronously', async (t) => {
    const realm = new Realm({
      entry: new URL('./fixtures/echo-fn.ts', import.meta.url).pathname,
    });
    realm.run().catch(() => {
      /* terminated after test */
    });
    realm.port.start();
    try {
      for (const value of unsupportedValues()) {
        t.throws(
          () => realm.port.postMessage({ value }),
          null,
          'pooled realm rejects unsupported structured-clone payload',
        );
      }
    } finally {
      realm.terminate();
    }
  });
});
describe('Process realm transfer behavior', () => {
  it('round-trips ArrayBuffer data over the process realm port', async (t) => {
    const realm = new Realm({
      process: true,
      entry: new URL('./fixtures/port-echo.ts', import.meta.url).pathname,
    });
    realm.run().catch(() => {
      /* terminated after test */
    });
    const buf = new ArrayBuffer(4);
    const view = new Uint8Array(buf);
    view[0] = 7;
    view[3] = 9;
    const reply = new Promise<ArrayBuffer>((resolve, reject) => {
      const tid = setTimeout(() => reject(new Error('timeout')), 5e3);
      realm.port.onmessage = (ev) => {
        clearTimeout(tid);
        resolve((ev as MessageEvent).data.data as ArrayBuffer);
      };
    });
    realm.port.start();
    realm.port.postMessage({
      tag: 1,
      data: buf,
    });
    const echoed = new Uint8Array(await reply);
    t.deepEqual(Array.from(echoed), [7, 0, 0, 9], 'process realm port preserves ArrayBuffer bytes');
    t.equal(
      buf.byteLength,
      4,
      'process realm port copies ArrayBuffer when no transfer list is supplied',
    );
    realm.terminate();
  });
  it('transfers ArrayBuffer over process realm serialization fallback and detaches sender', async (t) => {
    const realm = new Realm({
      process: true,
      entry: new URL('./fixtures/port-echo.ts', import.meta.url).pathname,
    });
    const runPromise = realm.run().catch(() => {});
    const buf = new ArrayBuffer(6);
    new Uint8Array(buf).set([1, 2, 3, 4, 5, 6]);
    const reply = new Promise<ArrayBuffer>((resolve, reject) => {
      const tid = setTimeout(() => reject(new Error('timeout')), 5e3);
      realm.port.onmessage = (ev: Event) => {
        clearTimeout(tid);
        resolve((ev as MessageEvent).data.data as ArrayBuffer);
      };
    });
    realm.port.start();
    realm.port.postMessage({ tag: 2, data: buf }, [buf]);
    t.equal(buf.byteLength, 0, 'process realm transfer detaches sender buffer');
    const echoed = new Uint8Array(await reply);
    t.deepEqual(
      Array.from(echoed),
      [1, 2, 3, 4, 5, 6],
      'process realm transfer preserves transferred bytes across OS process boundary',
    );
    realm.terminate();
    await runPromise;
  });
  it('rejects MessagePort transfer to a process realm explicitly', async (t) => {
    const realm = new Realm({
      process: true,
      entry: new URL('./fixtures/port-echo-transfer.ts', import.meta.url).pathname,
    });
    realm.run().catch(() => {
      /* terminated after test */
    });
    const { port1, port2 } = new MessageChannel();
    realm.port.start();
    t.throws(
      () => realm.port.postMessage('use this port', [port1]),
      /transfer|ArrayBuffer|MessagePort/i,
      'process realm MessagePort transfer rejects synchronously',
    );
    realm.terminate();
    port1.close();
    port2.close();
  });
  it('rejects ReadableStream transfer entries explicitly', async (t) => {
    const realm = new Realm({
      process: true,
      entry: new URL('./fixtures/port-echo.ts', import.meta.url).pathname,
    });
    realm.run().catch(() => {
      /* terminated after test */
    });
    realm.port.start();
    try {
      t.throws(
        () => realm.port.postMessage('stream transfer', [new ReadableStream() as any]),
        /transfer|ArrayBuffer|ReadableStream/i,
        'process realm stream transfer rejects synchronously',
      );
    } finally {
      realm.terminate();
    }
  });
  it('rejects unsupported structured-clone payloads synchronously', async (t) => {
    const realm = new Realm({
      process: true,
      entry: new URL('./fixtures/port-echo.ts', import.meta.url).pathname,
    });
    realm.run().catch(() => {
      /* terminated after test */
    });
    realm.port.start();
    try {
      for (const value of unsupportedValues()) {
        t.throws(
          () => realm.port.postMessage({ value }),
          null,
          'process realm rejects unsupported structured-clone payload',
        );
      }
    } finally {
      realm.terminate();
    }
  });
});

describe('internal:serializer native clone, envelope union, and RpcServer sync fast path', () => {
  it('native clone handles graphs, cycles, SharedArrayBuffer, and zero-copy resizable ArrayBuffer transfer', (t) => {
    const cyclic: { name: string; map: Map<string, number>; self?: unknown } = {
      name: 'cyclic',
      map: new Map([['k', 42]]),
    };
    cyclic.self = cyclic;
    const clonedGraph = nativeClone(cyclic) as typeof cyclic;
    t.equal(clonedGraph.name, 'cyclic');
    t.equal(clonedGraph.map.get('k'), 42);
    t.equal(clonedGraph.self, clonedGraph, 'cycle preserved');
    t.notEqual(clonedGraph, cyclic);

    const sab = new SharedArrayBuffer(8);
    new Int32Array(sab)[0] = 12345;
    const clonedSab = nativeClone({ sab }) as { sab: SharedArrayBuffer };
    t.ok(clonedSab.sab instanceof SharedArrayBuffer, 'SAB preserved by native clone');
    new Int32Array(clonedSab.sab)[0] = 67890;
    t.equal(new Int32Array(sab)[0], 67890, 'SAB backing memory shared');

    const fixed = new ArrayBuffer(4);
    new Uint8Array(fixed).set([10, 20, 30, 40]);
    const resizable = new ArrayBuffer(4, { maxByteLength: 20 });
    new Uint8Array(resizable).set([1, 2, 3, 4]);
    const moved = nativeClone({ fixed, resizable }, [fixed, resizable]) as {
      fixed: ArrayBuffer;
      resizable: ArrayBuffer;
    };
    t.equal(fixed.byteLength, 0, 'fixed source detached');
    t.equal(resizable.byteLength, 0, 'resizable source detached');
    t.deepEqual(Array.from(new Uint8Array(moved.fixed)), [10, 20, 30, 40]);
    t.equal(moved.resizable.resizable, true, 'native clone preserves resizable flag');
    t.equal(moved.resizable.maxByteLength, 20, 'native clone preserves maxByteLength');
    moved.resizable.resize(12);
    t.equal(moved.resizable.byteLength, 12, 'cloned resizable buffer can resize');

    // Detached and duplicate transfer entries throw without detaching live buffers.
    const live = new ArrayBuffer(4);
    t.throws(
      () => nativeClone({ live }, [live, live]),
      /duplicate/i,
      'duplicate transfer entry throws',
    );
    t.equal(live.byteLength, 4, 'failed clone leaves buffer attached');
    t.throws(() => nativeClone({ fixed }, [fixed]), /detached/i, 'detached transfer entry throws');
  });

  it('encodeEnvelope and decodeEnvelope round-trip correlation IDs via reusable union', (t) => {
    const correlations = [0, 1, 42, -7, 3.141592653589793, Number.MAX_SAFE_INTEGER];
    for (const correlation of correlations) {
      const encoded = encodeEnvelope({ kind: EnvelopeKind.RpcResponse, correlation });
      t.equal(encoded.byteLength, 10, 'envelope is 10 bytes');
      // Test decoding from a non-zero byteOffset slice too.
      const padded = new Uint8Array(14);
      padded.set(encoded, 4);
      const slice = padded.subarray(4, 14);
      t.deepEqual(
        decodeEnvelope(slice),
        { kind: EnvelopeKind.RpcResponse, correlation },
        `round-trip correlation ${correlation}`,
      );
    }
    t.deepEqual(decodeEnvelope(undefined), { kind: EnvelopeKind.Message, correlation: 0 });
    t.deepEqual(decodeEnvelope(new Uint8Array(5)), { kind: EnvelopeKind.Message, correlation: 0 });
  });

  it('RpcServer fast-paths synchronous non-thenable results while preserving async and error semantics', async (t) => {
    const replies: Array<{ kind: number; correlation: number; message: unknown }> = [];
    const fakePort = {
      start() {},
    };
    const server = new RpcServer(fakePort, (kind, correlation, message) => {
      replies.push({ kind, correlation, message });
    });
    server.register('mod:test', {
      scalar: new Map<string, (...args: unknown[]) => unknown>([
        ['syncVal', (x: unknown) => (x as number) * 3],
        [
          'syncThrow',
          () => {
            throw new Error('sync boom');
          },
        ],
        ['asyncVal', async (x: unknown) => (x as number) + 10],
        [
          'thenableThrow',
          () => ({
            get then() {
              throw new Error('getter boom');
            },
          }),
        ],
      ]),
      streams: new Map(),
      sinks: new Map(),
    });

    // Synchronous result must reply immediately before any microtask runs.
    t.equal(
      server.handleControl(
        { kind: EnvelopeKind.RpcRequest, correlation: 1 },
        { specifier: 'mod:test', method: 'syncVal', args: [7] },
      ),
      true,
    );
    t.equal(replies.length, 1, 'sync scalar handler replied synchronously without microtask hop');
    t.deepEqual(replies[0], {
      kind: EnvelopeKind.RpcResponse,
      correlation: 1,
      message: { result: 21 },
    });

    // Synchronous throw replies synchronously with error.
    server.handleControl(
      { kind: EnvelopeKind.RpcRequest, correlation: 2 },
      { specifier: 'mod:test', method: 'syncThrow', args: [] },
    );
    t.equal(replies.length, 2, 'sync throw replied synchronously');
    t.ok(String((replies[1]!.message as { error: string }).error).includes('sync boom'));

    // Throwing `.then` getter replies synchronously with error.
    server.handleControl(
      { kind: EnvelopeKind.RpcRequest, correlation: 3 },
      { specifier: 'mod:test', method: 'thenableThrow', args: [] },
    );
    t.equal(replies.length, 3, 'throwing .then getter caught synchronously');
    t.ok(String((replies[2]!.message as { error: string }).error).includes('getter boom'));

    // Async Promise handler replies asynchronously.
    server.handleControl(
      { kind: EnvelopeKind.RpcRequest, correlation: 4 },
      { specifier: 'mod:test', method: 'asyncVal', args: [5] },
    );
    t.equal(replies.length, 3, 'async handler awaits settlement');
    await Promise.resolve();
    await Promise.resolve();
    t.equal(replies.length, 4, 'async handler settled');
    t.deepEqual(replies[3], {
      kind: EnvelopeKind.RpcResponse,
      correlation: 4,
      message: { result: 15 },
    });
  });
});
