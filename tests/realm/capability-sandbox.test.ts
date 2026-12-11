import { describe, it } from 'fino:test/test';
import { topic } from 'fino:context/topic';
import { DiskFileSystem } from 'fino:file';
import { serveHttp } from 'fino:net/http/server';
import { pid } from 'fino:process';
import { Sandbox, SandboxDeniedError, type SandboxAuditEvent } from 'fino:realm/sandbox';
import {
  AISandbox,
  Sandbox as AliasedSandbox,
  SandboxDeniedError as AliasedDeniedError,
} from 'fino:ai/sandbox';

describe('fino:realm/sandbox — public surface and fino:ai/sandbox compatibility', () => {
  it('exposes Sandbox from fino:realm/sandbox and aliases it in fino:ai/sandbox', (t) => {
    t.equal(typeof Sandbox, 'function');
    t.equal(typeof SandboxDeniedError, 'function');
    t.equal(AISandbox, Sandbox, 'AISandbox is the exact Sandbox class');
    t.equal(AliasedSandbox, Sandbox, 'Sandbox re-export matches');
    t.equal(AliasedDeniedError, SandboxDeniedError, 'SandboxDeniedError re-export matches');
  });

  it('grants capabilities through fino:realm/sandbox/capabilities and publishes audit events on both topics', async (t) => {
    const realmEvents: SandboxAuditEvent[] = [];
    const legacyEvents: SandboxAuditEvent[] = [];
    const realmSub = topic<SandboxAuditEvent>('fino:realm/sandbox').subscribe((e) =>
      realmEvents.push(e),
    );
    const legacySub = topic<SandboxAuditEvent>('fino:ai/sandbox').subscribe((e) =>
      legacyEvents.push(e),
    );
    try {
      await using sandbox = new Sandbox(
        `
        import { environment, secret } from 'fino:realm/sandbox/capabilities';
        export default async () => ({
          mode: await environment('MODE'),
          key: await secret('TOKEN'),
        });
      `,
        {
          environment: { MODE: 'prod' },
          secrets: { TOKEN: 'super-secret-value' },
        },
      );
      const result = await sandbox.call();
      t.deepEqual(result, { mode: 'prod', key: 'super-secret-value' });
      t.ok(
        realmEvents.some((e) => e.capability === 'environment' && e.outcome === 'used'),
        'fino:realm/sandbox topic receives audit events',
      );
      t.ok(
        legacyEvents.some((e) => e.capability === 'secret' && e.outcome === 'used'),
        'fino:ai/sandbox topic mirrors audit events for existing subscribers',
      );
      t.notOk(
        JSON.stringify(realmEvents).includes('super-secret-value'),
        'secret values never appear in audit events',
      );
    } finally {
      realmSub.dispose();
      legacySub.dispose();
    }
  });

  it('continues accepting fino:ai/sandbox/capabilities imports inside Sandbox and AISandbox', async (t) => {
    await using sandbox = new AISandbox(
      `
      import { environment } from 'fino:ai/sandbox/capabilities';
      export default () => environment('GREETING');
    `,
      { environment: { GREETING: 'hello' } },
    );
    t.equal(await sandbox.call(), 'hello');
  });

  it('enforces deny-by-default capabilities, single-use execution, and termination', async (t) => {
    const denied = new Sandbox(
      `
      import { environment } from 'fino:realm/sandbox/capabilities';
      export default () => environment('UNGRANTED');
    `,
    );
    try {
      await t.rejects(() => denied.call(), /not granted/i);
      await t.rejects(() => denied.call(), /single-use/i);
    } finally {
      denied.terminate();
    }

    const stopped = new Sandbox(`export default () => 42;`);
    stopped.terminate();
    await t.rejects(() => stopped.call(), /terminated/i);
  });

  it('blocks ambient network and BroadcastChannel globals even when user code hoists function globalThis() or function Object()', async (t) => {
    let hits = 0;
    const server = serveHttp({ port: 0 }, (() => {
      hits++;
      return new Response('leaked');
    }) as never);
    const url = `http://127.0.0.1:${server.port}/escape`;
    try {
      await using shadowGlobal = new Sandbox(`
        function globalThis() {}
        export default async (target: string) => {
          let fetchErr = '';
          try {
            await (self as any).fetch(target);
          } catch (err) {
            fetchErr = String(err);
          }
          let bcErr = '';
          try {
            new (self as any).BroadcastChannel('escape');
          } catch (err) {
            bcErr = String(err);
          }
          return {
            fetchType: typeof (self as any).fetch,
            wsType: typeof (self as any).WebSocket,
            esType: typeof (self as any).EventSource,
            wtType: typeof (self as any).WebTransport,
            wtdType: typeof (self as any).WebTransportDatagramDuplexStream,
            bcType: typeof (self as any).BroadcastChannel,
            indirectFetchType: (0, eval)('typeof this.fetch'),
            fetchErr,
            bcErr,
          };
        };
      `);
      const resGlobal = (await shadowGlobal.call(url)) as Record<string, string>;
      t.equal(
        resGlobal.fetchType,
        'undefined',
        'self.fetch is stripped despite hoisted globalThis',
      );
      t.equal(
        resGlobal.wsType,
        'undefined',
        'self.WebSocket is stripped despite hoisted globalThis',
      );
      t.equal(resGlobal.esType, 'undefined', 'self.EventSource is stripped');
      t.equal(resGlobal.wtType, 'undefined', 'self.WebTransport is stripped');
      t.equal(resGlobal.wtdType, 'undefined', 'self.WebTransportDatagramDuplexStream is stripped');
      t.equal(
        resGlobal.bcType,
        'undefined',
        'self.BroadcastChannel is stripped despite hoisted globalThis',
      );
      t.equal(resGlobal.indirectFetchType, 'undefined', 'indirect eval sees fetch as undefined');
      t.ok((resGlobal.fetchErr ?? '').length > 0, 'calling self.fetch fails');
      t.ok((resGlobal.bcErr ?? '').length > 0, 'constructing self.BroadcastChannel fails');

      await using shadowObject = new Sandbox(`
        function Object() {}
        export default async () => ({
          fetchType: typeof (self as any).fetch,
          wsType: typeof (self as any).WebSocket,
          bcType: typeof (self as any).BroadcastChannel,
          indirectWsType: (0, eval)('typeof this.WebSocket'),
        });
      `);
      const resObject = (await shadowObject.call()) as Record<string, string>;
      t.equal(resObject.fetchType, 'undefined', 'self.fetch is stripped despite hoisted Object');
      t.equal(resObject.wsType, 'undefined', 'self.WebSocket is stripped despite hoisted Object');
      t.equal(
        resObject.bcType,
        'undefined',
        'self.BroadcastChannel is stripped despite hoisted Object',
      );
      t.equal(resObject.indirectWsType, 'undefined', 'indirect eval sees WebSocket as undefined');
      t.equal(hits, 0, 'host HTTP server received zero requests from sandboxed code');
    } finally {
      await server.close();
    }
  });

  it('keeps mediated fetch working and ambient streaming globals stripped when user code hoists globalThis/Object', async (t) => {
    const server = serveHttp({ port: 0 }, (() => new Response('mediated-ok')) as never);
    const origin = `http://127.0.0.1:${server.port}`;
    try {
      await using sandbox = new Sandbox(
        `
        function globalThis() {}
        function Object() {}
        export default async (targetOrigin: string) => {
          const text = await (self as any).fetch(targetOrigin + '/ok').then((r: Response) => r.text());
          let denied = '';
          try {
            await (self as any).fetch('http://127.0.0.1:1/forbidden');
          } catch (err) {
            denied = String(err);
          }
          return {
            text,
            denied,
            wsType: typeof (self as any).WebSocket,
            bcType: typeof (self as any).BroadcastChannel,
          };
        };
      `,
        {
          network: {
            origins: [origin],
            allowPrivateNetworks: true,
          },
        },
      );
      const res = (await sandbox.call(origin)) as Record<string, string>;
      t.equal(res.text, 'mediated-ok', 'mediated fetch reaches granted origin');
      t.match(res.denied!, /not granted/i, 'ungranted origin is still denied');
      t.equal(res.wsType, 'undefined', 'WebSocket remains stripped');
      t.equal(res.bcType, 'undefined', 'BroadcastChannel remains stripped');
    } finally {
      await server.close();
    }
  });

  it('rejects oversized file reads before buffering the full file while permitting exact-limit reads', async (t) => {
    const fs = new DiskFileSystem();
    const root = `/tmp/fino-sandbox-read-limit-${pid}-${Date.now()}`;
    await fs.mkdir(root);
    const exactPath = `${root}/exact.txt`;
    const overPath = `${root}/over.txt`;
    const bigPath = `${root}/big.txt`;
    const enc = new TextEncoder();
    await fs.writeFile(exactPath, enc.encode('a'.repeat(32)));
    await fs.writeFile(overPath, enc.encode('b'.repeat(33)));
    await fs.writeFile(bigPath, new Uint8Array(256 * 1024).fill(65));
    const events: SandboxAuditEvent[] = [];
    const sub = topic<SandboxAuditEvent>('fino:realm/sandbox').subscribe((e) => events.push(e));
    try {
      await using exactSandbox = new Sandbox(
        `
        import { readText } from 'fino:realm/sandbox/capabilities';
        export default (p: string) => readText(p);
      `,
        { filesystem: { read: [root] }, resources: { maxReadBytes: 32 } },
      );
      t.equal(await exactSandbox.call(exactPath), 'a'.repeat(32), 'exact maxReadBytes succeeds');

      await using overSandbox = new Sandbox(
        `
        import { readText } from 'fino:realm/sandbox/capabilities';
        export default (p: string) => readText(p);
      `,
        { filesystem: { read: [root] }, resources: { maxReadBytes: 32 } },
      );
      await t.rejects(() => overSandbox.call(overPath), /exceeds 32 bytes/i);

      await using bigSandbox = new Sandbox(
        `
        import { readText } from 'fino:realm/sandbox/capabilities';
        export default (p: string) => readText(p);
      `,
        { filesystem: { read: [root] }, resources: { maxReadBytes: 32 } },
      );
      await t.rejects(() => bigSandbox.call(bigPath), /exceeds 32 bytes/i);
      t.ok(
        events.some((e) => e.capability === 'resource.bytes' && e.outcome === 'denied'),
        'oversized file read publishes a resource.bytes denial audit event',
      );
    } finally {
      sub.dispose();
      await fs.unlink(exactPath);
      await fs.unlink(overPath);
      await fs.unlink(bigPath);
      await fs.rmdir(root);
    }
  });
});
