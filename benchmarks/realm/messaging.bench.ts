/**
 * Benchmarks for fino:realm/messaging
 *
 * Covers `MessageChannel` construction, same-realm `postMessage` round trips,
 * and cross-realm `postMessage` (small object, 4KiB string, 64KiB/1MiB
 * `ArrayBuffer` copy vs transfer) round trips.
 *
 * Run with: ./target/release/fino bench benchmarks/realm/messaging.bench.ts
 */
import { MessageChannel, MessageEvent } from 'fino:realm/messaging';
import { Realm } from 'fino:realm';
import { DiskFileSystem } from 'fino:file';
import { bench } from 'fino:bench';

const fs = new DiskFileSystem();
const STR_4K = 'realm-message-payload-'.repeat(186);

const CHILD_ECHO_SOURCE = `
import { port } from 'fino:realm/self';
const activePort = port ?? (globalThis as any).realmPort;
if (!activePort) throw new Error('expected realm port');
activePort.onmessage = (ev: MessageEvent) => {
  const msg = ev.data as { kind: string; payload: unknown };
  if (msg.kind === 'transfer' && msg.payload instanceof ArrayBuffer) {
    activePort.postMessage(msg.payload, [msg.payload]);
  } else {
    activePort.postMessage(msg.payload);
  }
};
activePort.postMessage('ready');
await new Promise<void>(() => {});
`;

interface CrossRealmCtx {
  realm: Realm;
  entryPath: string;
  sendAndReceive: (msg: unknown, transfer?: Transferable[]) => Promise<unknown>;
  buf64k: ArrayBuffer;
  buf1m: ArrayBuffer;
}

async function setupCrossRealm(): Promise<CrossRealmCtx> {
  const entryPath = `/tmp/fino-messaging-bench-${Date.now()}-${Math.floor(Math.random() * 1e9)}.ts`;
  await fs.writeFile(entryPath, new TextEncoder().encode(CHILD_ECHO_SOURCE));
  const realm = new Realm({ entry: entryPath });
  realm.run().catch(() => {});

  let pendingResolve: ((v: unknown) => void) | null = null;
  const ready = new Promise<void>((resolve) => {
    pendingResolve = () => resolve();
  });

  realm.port.onmessage = (ev: MessageEvent) => {
    const resolve = pendingResolve;
    pendingResolve = null;
    if (resolve) resolve(ev.data);
  };
  realm.port.start();
  await ready;

  const sendAndReceive = (msg: unknown, transfer?: Transferable[]): Promise<unknown> =>
    new Promise((resolve) => {
      pendingResolve = resolve;
      if (transfer !== undefined) {
        realm.port.postMessage(msg, transfer);
      } else {
        realm.port.postMessage(msg);
      }
    });

  return {
    realm,
    entryPath,
    sendAndReceive,
    buf64k: new ArrayBuffer(65536),
    buf1m: new ArrayBuffer(1024 * 1024),
  };
}

async function teardownCrossRealm(ctx: CrossRealmCtx): Promise<void> {
  ctx.realm.terminate();
  try {
    await fs.unlink(ctx.entryPath);
  } catch {}
}

bench('messaging primitives', (b) => {
  b.measure('MessageChannel construct/close', () => {
    const channel = new MessageChannel();
    channel.port1.close();
    channel.port2.close();
  });
  b.measure('MessageEvent construct', () => new MessageEvent('message', { data: { ok: true } }));

  b.measure('same-realm MessageChannel postMessage small object', {
    setup() {
      const ch = new MessageChannel();
      let resolvePending: ((v: unknown) => void) | null = null;
      ch.port2.onmessage = (ev) => {
        const r = resolvePending;
        resolvePending = null;
        if (r) r((ev as MessageEvent).data);
      };
      ch.port1.start();
      ch.port2.start();
      return {
        ch,
        send(data: unknown) {
          return new Promise((resolve) => {
            resolvePending = resolve;
            ch.port1.postMessage(data);
          });
        },
      };
    },
    async fn({ send }) {
      return await send({ id: 1, ok: true, label: 'ping' });
    },
    teardown({ ch }) {
      ch.port1.close();
      ch.port2.close();
    },
  });

  b.measure('same-realm MessageChannel ArrayBuffer 64KiB transfer', {
    setup() {
      const ch = new MessageChannel();
      let resolvePending: ((v: ArrayBuffer) => void) | null = null;
      ch.port2.onmessage = (ev) => {
        const r = resolvePending;
        resolvePending = null;
        if (r) r((ev as MessageEvent).data as ArrayBuffer);
      };
      ch.port1.start();
      ch.port2.start();
      return {
        ch,
        buf: new ArrayBuffer(65536),
        send(ab: ArrayBuffer) {
          return new Promise<ArrayBuffer>((resolve) => {
            resolvePending = resolve;
            ch.port1.postMessage(ab, [ab]);
          });
        },
      };
    },
    async fn(ctx) {
      ctx.buf = await ctx.send(ctx.buf);
      return ctx.buf.byteLength;
    },
    teardown({ ch }) {
      ch.port1.close();
      ch.port2.close();
    },
  });
});

bench('cross-realm postMessage round trips', (b) => {
  b.measure('small object round trip', {
    setup: setupCrossRealm,
    async fn(ctx) {
      return await ctx.sendAndReceive({ kind: 'copy', payload: { id: 42, ok: true, tag: 'rpc' } });
    },
    teardown: teardownCrossRealm,
  });

  b.measure('4KiB string round trip', {
    setup: setupCrossRealm,
    async fn(ctx) {
      return await ctx.sendAndReceive({ kind: 'copy', payload: STR_4K });
    },
    teardown: teardownCrossRealm,
  });

  b.measure('ArrayBuffer 64KiB copy round trip', {
    setup: setupCrossRealm,
    async fn(ctx) {
      return await ctx.sendAndReceive({ kind: 'copy', payload: ctx.buf64k });
    },
    teardown: teardownCrossRealm,
  });

  b.measure('ArrayBuffer 64KiB transfer round trip', {
    setup: setupCrossRealm,
    async fn(ctx) {
      ctx.buf64k = (await ctx.sendAndReceive({ kind: 'transfer', payload: ctx.buf64k }, [
        ctx.buf64k,
      ])) as ArrayBuffer;
      return ctx.buf64k.byteLength;
    },
    teardown: teardownCrossRealm,
  });

  b.measure('ArrayBuffer 1MiB transfer round trip', {
    setup: setupCrossRealm,
    async fn(ctx) {
      ctx.buf1m = (await ctx.sendAndReceive({ kind: 'transfer', payload: ctx.buf1m }, [
        ctx.buf1m,
      ])) as ArrayBuffer;
      return ctx.buf1m.byteLength;
    },
    teardown: teardownCrossRealm,
  });
});
