/**
 * Focused tests for internal:realm/rpc (RpcClient, RpcServer, FacadeRpcServer),
 * breaking the transport-port <-> parent-rpc cycle, and callRealmPort exit-race
 * handling (settled guard and listener cleanup).
 */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { Realm } from 'fino:realm';
import { addControlHandler, BaseTransportPort, postControl } from 'internal:realm/transport-port';
import { EnvelopeKind } from 'internal:realm/envelope';
import { FacadeHandle, FacadeRpcServer, RpcClient, RpcServer } from 'internal:realm/rpc';
import { callRealmPort } from 'internal:realm/drivers/contract';

/** In-memory loopback pair of BaseTransportPorts for deterministic RPC tests. */
class LoopbackTransportPort extends BaseTransportPort {
  peer: LoopbackTransportPort | null = null;

  constructor() {
    super((header, data, stores) => {
      const target = this.peer;
      if (target === null) return;
      const headerCopy = header.slice();
      const dataCopy = data.slice();
      const storesCopy = stores.map((s) => s.slice());
      queueMicrotask(() => {
        target.deliver(dataCopy, storesCopy.length > 0 ? storesCopy : undefined, headerCopy);
      });
    });
  }

  deliver(buf: Uint8Array, stores: Uint8Array[] | undefined, header: Uint8Array): void {
    this._dispatchMessage(buf, stores, [], header);
  }
}

function makePortPair(): [LoopbackTransportPort, LoopbackTransportPort] {
  const a = new LoopbackTransportPort();
  const b = new LoopbackTransportPort();
  a.peer = b;
  b.peer = a;
  a.start();
  b.start();
  return [a, b];
}

describe('internal:realm/rpc', () => {
  it('keeps internal:realm/transport-port free of parent-rpc / rpc imports', async (t) => {
    const fs = new DiskFileSystem();
    const source = new TextDecoder().decode(
      await fs.readFile('js/internal/realm/transport-port.ts'),
    );
    t.equal(source.includes('internal:parent-rpc'), false, 'no circular parent-rpc import');
    t.equal(source.includes('internal:realm/rpc'), false, 'no circular realm/rpc import');
  });

  it('round-trips scalar calls, streams, sinks, and errors via _addControlHandler', async (t) => {
    const [clientPort, serverPort] = makePortPair();
    const client = new RpcClient({ port: clientPort });
    const server = new RpcServer(serverPort);

    server.register('svc:math', {
      scalar: new Map([
        ['add', (a: unknown, b: unknown) => Number(a) + Number(b)],
        [
          'boom',
          () => {
            throw new Error('math exploded');
          },
        ],
      ]),
      streams: new Map([
        [
          'count',
          async function* (limit) {
            for (let i = 1; i <= Number(limit); i++) yield i;
          },
        ],
      ]),
      sinks: new Map([
        [
          'sum',
          async (args, source) => {
            let total = Number(args[0] ?? 0);
            for await (const chunk of source) total += Number(chunk);
            return total;
          },
        ],
      ]),
    });

    try {
      t.equal(await client.call('svc:math', 'add', [20, 22]), 42);
      t.equal(client.outstandingCalls(), 0);

      await t.rejects(() => client.call('svc:math', 'boom', []), /math exploded/);

      const chunks: unknown[] = [];
      for await (const value of client.callStream('svc:math', 'count', [3])) {
        chunks.push(value);
      }
      t.deepEqual(chunks, [1, 2, 3]);

      const sink = client.callSink('svc:math', 'sum', [10]);
      t.equal(client.outstandingCalls(), 1);
      sink.write(5);
      sink.write(7);
      sink.close();
      t.equal(await sink.result, 22);
      t.equal(client.outstandingCalls(), 0);
    } finally {
      server.detach();
      clientPort.close();
      serverPort.close();
    }
  });

  it('registers FacadeHandle proxies on FacadeRpcServer.forPort()', async (t) => {
    const [clientPort, serverPort] = makePortPair();
    const client = new RpcClient({ port: clientPort });
    const server = FacadeRpcServer.forPort(serverPort);
    t.equal(FacadeRpcServer.forPort(serverPort), server, 'forPort returns shared server per port');

    server.bindFacade('svc:files', {
      scalar: new Map([
        [
          'open',
          (name) =>
            new FacadeHandle(
              { name: () => String(name) },
              {
                lines: async function* () {
                  yield 'a';
                  yield 'b';
                },
              },
              {
                append: async (_args, source) => {
                  const items: unknown[] = [];
                  for await (const item of source) items.push(item);
                  return items.join(',');
                },
              },
            ),
        ],
      ]),
      streams: new Map(),
      sinks: new Map(),
    });

    try {
      const handle = (await client.call('svc:files', 'open', ['demo.txt'])) as {
        name(): Promise<string>;
        lines(): AsyncIterable<string>;
        append(): { write(v: unknown): void; close(): void; result: Promise<string> };
      };
      t.equal(await handle.name(), 'demo.txt');
      const lines: string[] = [];
      for await (const line of handle.lines()) lines.push(line);
      t.deepEqual(lines, ['a', 'b']);

      const sink = handle.append();
      sink.write('x');
      sink.write('y');
      sink.close();
      t.equal(await sink.result, 'x,y');
    } finally {
      server.detach();
      clientPort.close();
      serverPort.close();
    }
  });
});

describe('callRealmPort settled guard & exit-race', () => {
  it('cleans up its control handler when exit resolves before a result arrives', async (t) => {
    const [parentPort, childPort] = makePortPair();
    const exit = Promise.withResolvers<void>();
    let lateClaimed = false;
    // Register a trailing spy handler: if callRealmPort detached properly, a
    // late CallResult reaches this spy instead of being swallowed.
    const removeSpy = addControlHandler(parentPort, (env) => {
      if (env.kind === EnvelopeKind.CallResult) {
        lateClaimed = true;
        return true;
      }
      return false;
    });

    try {
      const pending = callRealmPort<string>({
        port: parentPort as never,
        payload: { args: [] },
        exit: exit.promise,
      });
      exit.resolve();
      await t.rejects(() => pending, /Realm exited before returning a call result/);

      // Late result after exit must not cause errors and must pass through detached handler.
      postControl(childPort, EnvelopeKind.CallResult, 0, 'late-value');
      await new Promise((r) => setTimeout(r, 10));
      t.equal(lateClaimed, true, 'detached control handler does not intercept late results');
    } finally {
      removeSpy();
      parentPort.close();
      childPort.close();
    }
  });

  it('ignores exit rejection after a call result has already settled', async (t) => {
    const [parentPort, childPort] = makePortPair();
    const exit = Promise.withResolvers<void>();
    let resultCount = 0;

    addControlHandler(childPort, (env) => {
      if (env.kind === EnvelopeKind.Call) {
        postControl(childPort, EnvelopeKind.CallResult, 0, 'ok-value');
        return true;
      }
      return false;
    });

    try {
      const value = await callRealmPort<string>({
        port: parentPort as never,
        payload: { args: [] },
        exit: exit.promise,
        onResult: () => {
          resultCount++;
        },
      });
      t.equal(value, 'ok-value');
      t.equal(resultCount, 1);

      // Exit settling after the result must not trigger unhandled errors or double callbacks.
      exit.reject(new Error('post-result exit'));
      exit.promise.catch(() => {});
      await new Promise((r) => setTimeout(r, 10));
      t.equal(resultCount, 1);
    } finally {
      parentPort.close();
      childPort.close();
    }
  });

  it('process Realm call() rejects cleanly when child exits without exporting a default function', async (t) => {
    const realm = Realm.fromSource('export const notDefault = 1;', { process: true });
    await t.rejects(() => realm.call(), /Realm exited before returning a call result|default/i);
  });
});
