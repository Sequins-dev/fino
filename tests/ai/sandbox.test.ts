import { describe, it } from 'fino:test/test';
import { topic } from 'fino:context/topic';
import { DiskFileSystem } from 'fino:file';
import { AISandbox, type SandboxAuditEvent } from 'fino:ai/sandbox';
import { serveHttp, type HttpHandlerResult } from 'fino:net/http/server';
import { sleep } from 'fino:retry';
import { Process, processSandboxCapabilities } from 'fino:process';

/** serveHttp on an ephemeral loopback port with a plain Response handler. */
function serve(handler: (request: Request) => Response | Promise<Response>) {
  return serveHttp({ port: 0 }, handler as never);
}

/** Whether a process whose command line contains `marker` is still running. */
async function processRunning(marker: string): Promise<boolean> {
  const probe = new Process('/usr/bin/pgrep', ['-f', marker]);
  const { code } = await probe.wait();
  return code === 0;
}
async function rejection(run: () => Promise<unknown>): Promise<unknown> {
  try {
    await run();
  } catch (error) {
    return error;
  }
  throw new Error('expected rejection');
}
/** The global Response type differs nominally from the server's handler result. */
const respond = (response: Response) => response as unknown as HttpHandlerResult;
function strictProcessExecAvailable(): boolean {
  const capabilities = processSandboxCapabilities();
  const requiredFeature = capabilities.platform === 'linux' ? 'landlock' : 'macos-seatbelt';
  return capabilities.features.some(
    (feature) => feature.name === requiredFeature && feature.available,
  );
}
/** An HTTP server whose responses wait until the test releases them. */
function hangingServer() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let started!: (value: boolean) => void;
  const startedPromise = new Promise<boolean>((resolve) => (started = resolve));
  let hanging = false;
  const server = serve(async (request) => {
    // `/started` lets a child wait until its hanging request reached here.
    if (new URL(request.url).pathname === '/started') return new Response(String(hanging));
    hanging = true;
    started(true);
    await released;
    return new Response('late');
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    started: Promise.race([startedPromise, sleep(5_000).then(() => false)]),
    async close() {
      release();
      await server.close();
    },
  };
}
function auditEvents() {
  const list: SandboxAuditEvent[] = [];
  const handle = topic<SandboxAuditEvent>('fino:ai/sandbox').subscribe((event) => list.push(event));
  return { list, dispose: () => handle.dispose() };
}
/** Poll `probe` for up to two seconds. */
async function waitFor<T>(probe: () => T | undefined): Promise<T | undefined> {
  for (let i = 0; i < 40; i++) {
    const value = probe();
    if (value !== undefined) return value;
    await sleep(50);
  }
  return undefined;
}
describe('AI sandbox', () => {
  it('denies ambient modules and network globals by default', async (t) => {
    const events: SandboxAuditEvent[] = [];
    const handle = topic<SandboxAuditEvent>('fino:ai/sandbox').subscribe((event) =>
      events.push(event),
    );
    const sandbox = new AISandbox(`
      export default async () => {
        let processModule = 'accessible';
        try {
          await import('fino:process');
        } catch {
          processModule = 'blocked';
        }
        return { processModule, fetchType: typeof globalThis.fetch };
      };
    `);
    try {
      t.deepEqual(await sandbox.call(), {
        processModule: 'blocked',
        fetchType: 'undefined',
      });
      t.ok(events.some((event) => event.capability === 'execute' && event.outcome === 'used'));
    } finally {
      sandbox.terminate();
      handle.dispose();
    }
  });
  it('exposes only explicitly granted environment variables and secrets', async (t) => {
    const events: SandboxAuditEvent[] = [];
    const handle = topic<SandboxAuditEvent>('fino:ai/sandbox').subscribe((event) =>
      events.push(event),
    );
    const sandbox = new AISandbox(
      `
      import { environment, secret } from 'fino:ai/sandbox/capabilities';
      export default async () => ({
        mode: await environment('MODE'),
        token: await secret('API_TOKEN'),
      });
    `,
      {
        environment: { MODE: 'test' },
        secrets: { API_TOKEN: 'super-secret' },
      },
    );
    try {
      t.deepEqual(await sandbox.call(), {
        mode: 'test',
        token: 'super-secret',
      });
      t.equal(
        JSON.stringify(events).includes('super-secret'),
        false,
        'audit events never include secret values',
      );
      await t.rejects(
        () =>
          new AISandbox(
            `
        import { environment } from 'fino:ai/sandbox/capabilities';
        export default () => environment('HOME');
      `,
            { environment: { MODE: 'test' } },
          ).call(),
        /not granted/i,
      );
    } finally {
      sandbox.terminate();
      handle.dispose();
    }
  });
  it('confines file reads to granted roots and audits use and denial', async (t) => {
    const fs = new DiskFileSystem();
    const root = `/tmp/fino-ai-sandbox-${Date.now()}`;
    await fs.mkdir(root);
    await fs.writeFile(`${root}/allowed.txt`, new TextEncoder().encode('allowed'));
    const events: SandboxAuditEvent[] = [];
    const handle = topic<SandboxAuditEvent>('fino:ai/sandbox').subscribe((event) =>
      events.push(event),
    );
    const sandbox = new AISandbox(
      `
      import { readText } from 'fino:ai/sandbox/capabilities';
      export default (path: string) => readText(path);
    `,
      { filesystem: { read: [root] } },
    );
    const deniedSandbox = new AISandbox(
      `
      import { readText } from 'fino:ai/sandbox/capabilities';
      export default (path: string) => readText(path);
    `,
      { filesystem: { read: [root] } },
    );
    try {
      t.equal(await sandbox.call(`${root}/allowed.txt`), 'allowed');
      const denied = await rejection(() => deniedSandbox.call('/etc/hosts'));
      const probeSandbox = new AISandbox(
        "import { readText } from 'fino:ai/sandbox/capabilities'; export default (path: string) => readText(path);",
        { filesystem: { read: [root] } },
      );
      const probe = await rejection(() =>
        probeSandbox.call('/fino-no-such-dir/missing.txt'),
      ).finally(() => probeSandbox.terminate());
      t.ok(
        probe instanceof Error && /not granted/i.test(probe.message),
        `a missing path outside the roots is denied, not reported missing: ${String(probe)}`,
      );
      t.ok(/not granted/i.test(String(denied)), `actionable denial: ${String(denied)}`);
      t.ok(
        events.some((event) => event.capability === 'filesystem.read' && event.outcome === 'used'),
      );
      t.ok(
        events.some(
          (event) => event.capability === 'filesystem.read' && event.outcome === 'denied',
        ),
      );
    } finally {
      sandbox.terminate();
      deniedSandbox.terminate();
      handle.dispose();
      await fs.unlink(`${root}/allowed.txt`);
      await fs.rmdir(root);
    }
  });
  it('writes only beneath an explicitly granted root', async (t) => {
    const fs = new DiskFileSystem();
    const root = `/tmp/fino-ai-sandbox-write-${Date.now()}`;
    await fs.mkdir(root);
    const sandbox = new AISandbox(
      `
      import { writeText } from 'fino:ai/sandbox/capabilities';
      export default (path: string) => writeText(path, 'written');
    `,
      { filesystem: { write: [root] } },
    );
    try {
      await sandbox.call(`${root}/output.txt`);
      t.equal(new TextDecoder().decode(await fs.readFile(`${root}/output.txt`)), 'written');
    } finally {
      sandbox.terminate();
      await fs.unlink(`${root}/output.txt`);
      await fs.rmdir(root);
    }
  });
  it('refuses writes that a final-component link would redirect outside the root', async (t) => {
    const fs = new DiskFileSystem();
    const base = `/tmp/fino-ai-sandbox-link-${Date.now()}`;
    const root = `${base}/root`;
    const outside = `${base}/outside`;
    await fs.mkdir(base);
    await fs.mkdir(root);
    await fs.mkdir(outside);
    await fs.writeFile(`${outside}/target.txt`, new TextEncoder().encode('original'));
    await fs.symlink(`${outside}/target.txt`, `${root}/existing-link`);
    await fs.symlink(`${outside}/created.txt`, `${root}/dangling-link`);
    // Sandboxes are single-use, so each write gets its own.
    const write = async (path: string) => {
      const sandbox = new AISandbox(
        `
        import { writeText } from 'fino:ai/sandbox/capabilities';
        export default (path: string) => writeText(path, 'escaped');
      `,
        { filesystem: { write: [root] } },
      );
      try {
        return await sandbox.call(path);
      } finally {
        sandbox.terminate();
      }
    };
    try {
      for (const link of ['existing-link', 'dangling-link']) {
        const denied = await rejection(() => write(`${root}/${link}`));
        t.ok(/not granted/i.test(String(denied)), `${link}: ${String(denied)}`);
      }
      t.equal(
        new TextDecoder().decode(await fs.readFile(`${outside}/target.txt`)),
        'original',
        'the linked file outside the root is untouched',
      );
      t.equal(
        await fs.access(`${outside}/created.txt`).then(
          () => true,
          () => false,
        ),
        false,
        'the dangling link was not followed to create a file',
      );
      await write(`${root}/nested/new.txt`).catch(() => {});
      t.equal(
        await fs.access(`${root}/nested`).then(
          () => true,
          () => false,
        ),
        false,
        'a missing parent inside the root is checked, not created by the sandbox',
      );
    } finally {
      await fs.unlink(`${root}/existing-link`);
      await fs.unlink(`${root}/dangling-link`);
      await fs.unlink(`${outside}/target.txt`);
      await fs.rmdir(root);
      await fs.rmdir(outside);
      await fs.rmdir(base);
    }
  });
  it('permits HTTP requests only to granted origins and methods', async (t) => {
    const server = serveHttp(
      { port: 0 },
      (request) => new Response(`${request.method}:${new URL(request.url).pathname}`),
    );
    const origin = `http://127.0.0.1:${server.port}`;
    const sandbox = new AISandbox(
      `
      import { fetchText } from 'fino:ai/sandbox/capabilities';
      export default (url: string) => fetchText(url);
    `,
      {
        network: {
          origins: [origin],
          methods: ['GET'],
          allowPrivateNetworks: true,
        },
      },
    );
    try {
      const result = (await sandbox.call(`${origin}/allowed`)) as {
        status: number;
        body: string;
      };
      t.equal(result.status, 200);
      t.equal(result.body, 'GET:/allowed');
    } finally {
      sandbox.terminate();
      await server.close();
    }
  });
  it('mediates the global fetch through the network grant', async (t) => {
    const server = serveHttp({ port: 0 }, async (request) => {
      const body = new Uint8Array(await request.arrayBuffer());
      return respond(
        new Response(new Uint8Array([...body].reverse()), {
          status: 201,
          statusText: 'Made',
          headers: {
            'x-echo': `${request.method} ${request.headers.get('x-probe')}`,
          },
        }),
      );
    });
    const origin = `http://127.0.0.1:${server.port}`;
    const events: SandboxAuditEvent[] = [];
    const handle = topic<SandboxAuditEvent>('fino:ai/sandbox').subscribe((event) =>
      events.push(event),
    );
    const sandbox = new AISandbox(
      `
      export default async (origin: string) => {
        const response = await fetch(origin + '/upload', {
          method: 'POST',
          headers: { 'x-probe': 'yes' },
          body: new Uint8Array([1, 2, 3]),
        });
        let denied = '';
        try {
          await fetch('http://127.0.0.1:1/other');
        } catch (error) {
          denied = String(error);
        }
        return {
          isResponse: response instanceof Response,
          status: response.status,
          statusText: response.statusText,
          url: response.url,
          echo: response.headers.get('x-echo'),
          body: [...new Uint8Array(await response.arrayBuffer())],
          denied,
          webSocket: typeof globalThis.WebSocket,
        };
      };
    `,
      { network: { origins: [origin], methods: ['POST'], allowPrivateNetworks: true } },
    );
    try {
      const result = (await sandbox.call(origin)) as Record<string, unknown>;
      t.deepEqual(
        { ...result, denied: undefined },
        {
          isResponse: true,
          status: 201,
          statusText: 'Made',
          url: `${origin}/upload`,
          echo: 'POST yes',
          body: [3, 2, 1],
          denied: undefined,
          webSocket: 'undefined',
        },
      );
      t.match(String(result.denied), /network request is not granted: GET/i);
      t.ok(
        events.some(
          (event) =>
            event.capability === 'network' && event.outcome === 'used' && event.target === origin,
        ),
      );
      t.ok(events.some((event) => event.capability === 'network' && event.outcome === 'denied'));
    } finally {
      sandbox.terminate();
      handle.dispose();
      await server.close();
    }
  });
  it('bounds mediated fetch responses and refuses redirects', async (t) => {
    const server = serveHttp({ port: 0 }, (request) =>
      new URL(request.url).pathname === '/redirect'
        ? respond(new Response(null, { status: 302, headers: { location: '/large' } }))
        : respond(new Response('x'.repeat(64))),
    );
    const origin = `http://127.0.0.1:${server.port}`;
    const sandbox = new AISandbox(
      `
      const attempt = async (url: string) => {
        try {
          await fetch(url);
          return 'ok';
        } catch (error) {
          return String(error);
        }
      };
      export default async (origin: string) => ({
        large: await attempt(origin + '/large'),
        redirect: await attempt(origin + '/redirect'),
      });
    `,
      {
        network: { origins: [origin], allowPrivateNetworks: true },
        resources: { maxNetworkBytes: 16 },
      },
    );
    try {
      const result = (await sandbox.call(origin)) as { large: string; redirect: string };
      t.match(result.large, /byte limit/i);
      t.ok(result.redirect !== 'ok', `redirect refused: ${result.redirect}`);
    } finally {
      sandbox.terminate();
      await server.close();
    }
  });
  it('cancels requests the child leaves running when call() settles', async (t) => {
    const hung = hangingServer();
    const events = auditEvents();
    const sandbox = new AISandbox(
      `
      export default async (origin: string) => {
        fetch(origin + '/hang').catch(() => {});
        for (let i = 0; i < 100; i++) {
          if ((await (await fetch(origin + '/started')).text()) === 'true') return 'done';
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return 'never started';
      };
    `,
      { network: { origins: [hung.origin], allowPrivateNetworks: true } },
    );
    try {
      t.equal(await sandbox.call(hung.origin), 'done');
      t.ok(await hung.started, 'the parent request reached the server');
      const failed = await waitFor(() =>
        events.list.find((e) => e.capability === 'network' && e.outcome === 'error'),
      );
      t.match(String(failed?.reason), /call finished/);
    } finally {
      sandbox.terminate();
      events.dispose();
      await hung.close();
    }
  });

  it('closes its pooled connections when call() settles', async (t) => {
    const server = serve(() => new Response('ok'));
    const origin = `http://127.0.0.1:${server.port}`;
    const sandbox = new AISandbox(
      `
      export default async (origin: string) => (await fetch(origin)).text();
    `,
      { network: { origins: [origin], allowPrivateNetworks: true } },
    );
    try {
      t.equal(await sandbox.call(origin), 'ok');
      // A keep-alive connection left in the pool would hold close() open.
      const closed = await Promise.race([
        server.close().then(() => true),
        sleep(2_000).then(() => false),
      ]);
      t.ok(closed, 'the server closed without waiting on a pooled connection');
    } finally {
      sandbox.terminate();
    }
  });

  it('bounds each parent request with a deadline', async (t) => {
    const hung = hangingServer();
    const sandbox = new AISandbox(
      `
      export default async (origin: string) => {
        try {
          await fetch(origin + '/hang');
          return 'ok';
        } catch (error) {
          return String(error);
        }
      };
    `,
      {
        network: { origins: [hung.origin], allowPrivateNetworks: true, timeoutMs: 200 },
        resources: { wallClockMs: 10_000 },
      },
    );
    try {
      t.match(String(await sandbox.call(hung.origin)), /exceeded 200ms/);
    } finally {
      sandbox.terminate();
      await hung.close();
    }
  });

  it('cancels the parent request when the child aborts its fetch', async (t) => {
    const hung = hangingServer();
    const events = auditEvents();
    const sandbox = new AISandbox(
      `
      export default async (origin: string) => {
        const controller = new AbortController();
        const pending = fetch(origin + '/hang', { signal: controller.signal });
        await new Promise((resolve) => setTimeout(resolve, 100));
        controller.abort();
        const outcome = await pending.then(() => 'ok', (error) => String(error));
        await new Promise((resolve) => setTimeout(resolve, 300));
        return outcome;
      };
    `,
      { network: { origins: [hung.origin], allowPrivateNetworks: true } },
    );
    try {
      t.match(String(await sandbox.call(hung.origin)), /abort/i);
      t.ok(
        events.list.some(
          (e) =>
            e.capability === 'network' &&
            e.outcome === 'error' &&
            /aborted by the sandbox/.test(String(e.reason)),
        ),
        'the parent request was cancelled while the call was still running',
      );
    } finally {
      sandbox.terminate();
      events.dispose();
      await hung.close();
    }
  });

  it('caps request bodies before sending', async (t) => {
    let received = 0;
    const server = serve(() => {
      received++;
      return new Response('ok');
    });
    const origin = `http://127.0.0.1:${server.port}`;
    const sandbox = new AISandbox(
      `
      import { fetchText } from 'fino:ai/sandbox/capabilities';
      const attempt = (run: () => Promise<unknown>) => run().then(() => 'ok', (e) => String(e));
      export default async (origin: string) => ({
        fetch: await attempt(() => fetch(origin, { method: 'POST', body: 'x'.repeat(16) })),
        fetchText: await attempt(() => fetchText(origin, { method: 'POST', body: 'é'.repeat(5) })),
        small: await attempt(() => fetch(origin, { method: 'POST', body: 'x'.repeat(8) })),
      });
    `,
      {
        network: { origins: [origin], methods: ['POST'], allowPrivateNetworks: true },
        resources: { maxRequestBytes: 8 },
      },
    );
    try {
      const result = (await sandbox.call(origin)) as Record<string, string>;
      t.match(result.fetch!, /request body exceeds 8 bytes/);
      t.match(result.fetchText!, /request body exceeds 8 bytes/, 'counts encoded bytes');
      t.equal(result.small, 'ok');
      t.equal(received, 1);
    } finally {
      sandbox.terminate();
      await server.close();
    }
  });

  it('refuses granted origins that resolve to non-public addresses by default', async (t) => {
    let received = 0;
    const server = serve(() => {
      received++;
      return new Response('ok');
    });
    const sandbox = new AISandbox(
      `
      const attempt = (url: string) => fetch(url).then(() => 'ok', (e) => String(e));
      export default async (port: number) => ({
        ip: await attempt(\`http://127.0.0.1:\${port}/\`),
        name: await attempt(\`http://localhost:\${port}/\`),
      });
    `,
      {
        network: {
          origins: [`http://127.0.0.1:${server.port}`, `http://localhost:${server.port}`],
        },
      },
    );
    try {
      const result = (await sandbox.call(server.port)) as Record<string, string>;
      t.match(result.ip!, /not public/);
      t.match(result.name!, /not public/);
      t.equal(received, 0);
    } finally {
      sandbox.terminate();
      await server.close();
    }
  });

  it('drops Host, framing, and hop-by-hop headers the child sets', async (t) => {
    const seen: Record<string, string | null>[] = [];
    const server = serve(async (request) => {
      seen.push({
        host: request.headers.get('host'),
        contentLength: request.headers.get('content-length'),
        proxy: request.headers.get('proxy-authorization'),
        custom: request.headers.get('x-custom'),
        body: await request.text(),
      });
      return new Response('ok');
    });
    const origin = `http://127.0.0.1:${server.port}`;
    const sandbox = new AISandbox(
      `
      // The capability module is reachable directly, bypassing the child's
      // own Headers filtering, so the parent must not trust these pairs.
      import { fetchText, request } from 'fino:ai/sandbox/capabilities';
      const headers: [string, string][] = [
        ['host', 'internal.example'],
        ['content-length', '0'],
        ['transfer-encoding', 'chunked'],
        ['proxy-authorization', 'Basic x'],
        ['x-custom', 'kept'],
      ];
      export default async (origin: string) => {
        await request({
          id: '1',
          url: origin,
          method: 'POST',
          headers,
          body: new TextEncoder().encode('GET /admin HTTP/1.1\\r\\n\\r\\n'),
        });
        await fetchText(origin, { method: 'POST', body: 'x', headers });
        return 'done';
      };
    `,
      { network: { origins: [origin], methods: ['POST'], allowPrivateNetworks: true } },
    );
    try {
      t.equal(await sandbox.call(origin), 'done');
      t.equal(seen.length, 2, 'each request arrived once, not split into two');
      // The parent's fetch frames the body itself; the child's framing
      // values never reach the wire, so the whole body arrives as one request.
      t.deepEqual(
        seen.map((h) => h.body),
        ['GET /admin HTTP/1.1\r\n\r\n', 'x'],
      );
      for (const headers of seen) {
        t.equal(headers.host, `127.0.0.1:${server.port}`, 'Host names the granted origin');
        t.notEqual(headers.contentLength, '0');
        t.equal(headers.proxy, null);
        t.equal(headers.custom, 'kept', 'ordinary headers pass through');
      }
    } finally {
      sandbox.terminate();
      await server.close();
    }
  });

  it('reports transport failures to the child with generic codes only', async (t) => {
    // A port freed by a closed listener refuses connections (port 1 is
    // fetch-blocked, which never reaches connect).
    const closed = serve(() => new Response(''));
    const port = closed.port;
    await closed.close();
    const events = auditEvents();
    const sandbox = new AISandbox(
      `
      export default (port) => fetch(\`http://127.0.0.1:\${port}/\`).then(() => 'ok', (e) => String(e));
    `,
      { network: { origins: [`http://127.0.0.1:${port}`], allowPrivateNetworks: true } },
    );
    try {
      const message = String(await sandbox.call(port));
      t.match(message, /Network request failed: connect$/);
      t.equal(/ECONN|127\.0\.0\.1/.test(message), false, message);
      const failed = events.list.find((e) => e.capability === 'network' && e.outcome === 'error');
      t.ok(
        failed && failed.reason !== 'Error: Network request failed: connect',
        'audit keeps detail',
      );
    } finally {
      sandbox.terminate();
      events.dispose();
    }
  });

  it('fails closed for network and subprocess access without grants', async (t) => {
    const networkSandbox = new AISandbox(`
      import { fetchText } from 'fino:ai/sandbox/capabilities';
      export default () => fetchText('https://example.com/');
    `);
    const processSandbox = new AISandbox(`
      import { spawn } from 'fino:ai/sandbox/capabilities';
      export default () => spawn('/bin/echo', ['hello']);
    `);
    try {
      const networkDenied = await rejection(() => networkSandbox.call());
      t.ok(
        /network.*not granted/i.test(String(networkDenied)),
        `network denial: ${String(networkDenied)}`,
      );
      const processDenied = await rejection(() => processSandbox.call());
      t.ok(
        /subprocess.*not granted/i.test(String(processDenied)),
        `process denial: ${String(processDenied)}`,
      );
    } finally {
      networkSandbox.terminate();
      processSandbox.terminate();
    }
  });
  it('rejects non-HTTP URL schemes even when their opaque origin is granted', async (t) => {
    const sandbox = new AISandbox(
      `
      import { fetchText } from 'fino:ai/sandbox/capabilities';
      export default () => fetchText('data:text/plain,secret');
    `,
      { network: { origins: ['data:text/plain,allowed'] } },
    );
    try {
      const denied = await rejection(() => sandbox.call());
      t.ok(/http|scheme|protocol/i.test(String(denied)), `scheme denial: ${String(denied)}`);
    } finally {
      sandbox.terminate();
    }
  });
  it('enforces the operation budget across concurrent capability calls', async (t) => {
    const sandbox = new AISandbox(
      `
      import { environment } from 'fino:ai/sandbox/capabilities';
      export default () => Promise.all([environment('MODE'), environment('MODE')]);
    `,
      {
        environment: { MODE: 'test' },
        resources: { maxOperations: 1 },
      },
    );
    try {
      await t.rejects(() => sandbox.call(), /operation budget/i);
    } finally {
      sandbox.terminate();
    }
  });
  it('enforces the wall-clock budget for pending sandbox work', async (t) => {
    const sandbox = new AISandbox(
      `
      export default () => new Promise(() => {});
    `,
      { resources: { wallClockMs: 20 } },
    );
    try {
      const denied = await rejection(() => sandbox.call());
      t.ok(/exceeded 20ms/i.test(String(denied)), `wall-clock denial: ${String(denied)}`);
    } finally {
      sandbox.terminate();
    }
  });
  it('force-kills synchronous sandbox work after the wall-clock budget', async (t) => {
    const sandbox = new AISandbox(
      `
      export default () => {
        while (true) {}
      };
    `,
      { resources: { wallClockMs: 20 } },
    );
    const startedAt = Date.now();
    try {
      const denied = await rejection(() => sandbox.call());
      t.ok(/exceeded 20ms/i.test(String(denied)), `wall-clock denial: ${String(denied)}`);
      t.ok(Date.now() - startedAt < 2e3, 'busy child is killed promptly');
    } finally {
      sandbox.terminate();
    }
  });
  it('runs allowlisted subprocesses only through strict sandbox enforcement', async (t) => {
    const sandbox = new AISandbox(
      `
      import { spawn } from 'fino:ai/sandbox/capabilities';
      export default () => spawn('/bin/echo', ['hello']);
    `,
      { subprocess: { commands: ['/bin/echo'] } },
    );
    try {
      if (strictProcessExecAvailable()) {
        const result = (await sandbox.call()) as {
          code: number | null;
          stdout: string;
        };
        t.equal(result.code, 0);
        t.equal(result.stdout.trim(), 'hello');
      } else {
        const failedClosed = await rejection(() => sandbox.call());
        t.ok(
          /strict sandbox/i.test(String(failedClosed)),
          `strict subprocess sandbox fails closed without its platform mechanism: ${String(failedClosed)}`,
        );
      }
    } finally {
      sandbox.terminate();
    }
  });
  it('bounds combined subprocess stdout and stderr', async (t) => {
    const sandbox = new AISandbox(
      `
      import { spawn } from 'fino:ai/sandbox/capabilities';
      export default () => spawn('/bin/sh', ['-c', 'printf 1234; printf 5678 >&2']);
    `,
      {
        subprocess: { commands: ['/bin/sh'] },
        resources: { maxProcessOutputBytes: 6 },
      },
    );
    try {
      if (strictProcessExecAvailable()) {
        await t.rejects(() => sandbox.call(), /process output exceeds 6 bytes/i);
      } else {
        await t.rejects(
          () => sandbox.call(),
          /strict sandbox/i,
          'subprocess is rejected before execution when strict process-exec enforcement is unavailable',
        );
      }
    } finally {
      sandbox.terminate();
    }
  });
  it('terminate() kills a granted subprocess that is still running', async (t) => {
    if (!strictProcessExecAvailable()) {
      t.ok(true, 'strict process-exec enforcement is unavailable on this host');
      return;
    }
    // A unique duration doubles as a marker pgrep can find.
    const marker = `${600 + Math.floor(Math.random() * 1000)}.25`;
    const sandbox = new AISandbox(
      `
      import { spawn } from 'fino:ai/sandbox/capabilities';
      export default () => spawn('/bin/sleep', ['${marker}']);
    `,
      { subprocess: { commands: ['/bin/sleep'], timeoutMs: 600_000 } },
    );
    const call = sandbox.call().catch((error) => error);
    try {
      let started = false;
      for (let i = 0; i < 100 && !started; i++) {
        await sleep(50);
        started = await processRunning(`sleep ${marker}`);
      }
      t.ok(started, 'the granted subprocess is running');
      sandbox.terminate();
      let running = true;
      for (let i = 0; i < 100 && running; i++) {
        await sleep(50);
        running = await processRunning(`sleep ${marker}`);
      }
      t.equal(running, false, 'terminate() killed the subprocess');
      await call;
    } finally {
      sandbox.terminate();
      await new Process('/usr/bin/pkill', ['-f', `sleep ${marker}`]).wait();
    }
  });
});
