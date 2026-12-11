import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { join } from 'fino:file/path';
import { serveHttp, type HttpHandlerResult } from 'fino:net/http';
import { cwd, env, execPath, pid, Process } from 'fino:process';
import {
  buildWptLocationUrl,
  defaultWptServerConfig,
  isServerGatedSkipReason,
  isSubTemplatePath,
  resolveWptServerMode,
  startWptServer,
  substituteWptTemplate,
} from './fixtures/wpt/server.ts';

const fs = new DiskFileSystem();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function collectOutput(readable: AsyncIterable<Uint8Array>): Promise<string> {
  let out = '';
  for await (const chunk of readable) out += decoder.decode(chunk, { stream: true });
  out += decoder.decode();
  return out;
}

async function removeTree(path: string): Promise<void> {
  let stat;
  try {
    stat = await fs.lstat(path);
  } catch {
    return;
  }
  if (!stat.isDirectory()) {
    await fs.unlink(path);
    return;
  }
  const dir = await fs.dir(path);
  for (const child of await dir.entries()) {
    await removeTree(child.path.toString());
  }
  await fs.rmdir(path);
}

describe('WPT server harness and .sub template substitution', () => {
  it('detects .sub paths and ?pipe=sub query directives', (t) => {
    t.equal(isSubTemplatePath('fetch/api/cors/cors-basic.any.js'), false);
    t.equal(isSubTemplatePath('webtransport/idlharness.https.sub.any.js'), true);
    t.equal(isSubTemplatePath('/common/get-host-info.sub.js'), true);
    t.equal(isSubTemplatePath('fetch/resources/headers.json?pipe=sub'), true);
    t.equal(isSubTemplatePath('fetch/resources/headers.json?foo=1&pipe=header(x,y)|sub'), true);
    t.equal(isSubTemplatePath('fetch/resources/headers.json?pipe=status(200)'), false);
  });

  it('classifies server-gated skip reasons separately from debt and browser skips', (t) => {
    t.equal(isServerGatedSkipReason('requires upstream WPT server and host setup'), true);
    t.equal(isServerGatedSkipReason('requires WPT server .sub preprocessing'), true);
    t.equal(isServerGatedSkipReason('requires document/window navigation'), false);
    t.equal(isServerGatedSkipReason('requires Worker test environment'), false);
    t.equal(isServerGatedSkipReason(null), false);
  });

  it('expands WPT .sub host, domain, port, location, GET, header, and uuid tokens', (t) => {
    const config = defaultWptServerConfig();
    const template = [
      'host={{host}}',
      'dom_empty={{domains[]}}',
      'dom_www={{domains[www]}}',
      'dom_idn={{domains[élève]}}',
      'dom_nonexistent={{domains[nonexistent]}}',
      'hosts_self={{hosts[][www1]}}',
      'hosts_alt={{hosts[alt][]}}',
      'hosts_alt_sub={{hosts[alt][www2]}}',
      'p_http0={{ports[http][0]}}',
      'p_http1={{ports[http][1]}}',
      'p_https0={{ports[https][0]}}',
      'p_ws0={{ports[ws][0]}}',
      'p_wss0={{ports[wss][0]}}',
      'p_h20={{ports[h2][0]}}',
      'p_wt={{ports[webtransport-h3][0]}}',
      'loc_scheme={{location[scheme]}}',
      'loc_host={{location[host]}}',
      'loc_port={{location[port]}}',
      'loc_server={{location[server]}}',
      'get_enc={{GET[encoding]}}',
      'hdr_dest={{headers[Sec-Fetch-Dest]}}',
      'uuid={{uuid()}}',
      'unknown={{not_a_wpt_token}}',
    ].join('\n');

    const rendered = substituteWptTemplate(template, {
      config,
      locationUrl: 'https://web-platform.test:8443/fetch/test.https.sub.any.js?encoding=utf-8',
      headers: { 'sec-fetch-dest': 'empty' },
      uuid: () => '00000000-0000-4000-8000-000000000001',
    });

    t.equal(
      rendered,
      [
        'host=web-platform.test',
        'dom_empty=web-platform.test',
        'dom_www=www.web-platform.test',
        'dom_idn=xn--lve-6lad.web-platform.test',
        'dom_nonexistent=nonexistent.web-platform.test',
        'hosts_self=www1.web-platform.test',
        'hosts_alt=not-web-platform.test',
        'hosts_alt_sub=www2.not-web-platform.test',
        'p_http0=8000',
        'p_http1=8001',
        'p_https0=8443',
        'p_ws0=8888',
        'p_wss0=8889',
        'p_h20=9000',
        'p_wt=11000',
        'loc_scheme=https',
        'loc_host=web-platform.test:8443',
        'loc_port=8443',
        'loc_server=https://web-platform.test:8443',
        'get_enc=utf-8',
        'hdr_dest=empty',
        'uuid=00000000-0000-4000-8000-000000000001',
        'unknown={{not_a_wpt_token}}',
      ].join('\n'),
    );
  });

  it('resolves offline, FINO_WPT_SERVER, FINO_WPT_ORIGIN, and FINO_WPT_PORTS modes', (t) => {
    const offline = resolveWptServerMode({});
    t.equal(offline.enabled, false);
    t.equal(offline.origin, null);
    t.equal(offline.autoSpawn, false);
    t.equal(
      buildWptLocationUrl('url/url-constructor.any.js', '', offline).href,
      'http://web-platform.test/url/url-constructor.any.js',
    );
    t.equal(
      buildWptLocationUrl('WebCryptoAPI/digest/digest.https.any.js', '?1-2', offline).href,
      'https://web-platform.test/WebCryptoAPI/digest/digest.https.any.js?1-2',
    );

    const managed = resolveWptServerMode({
      FINO_WPT_SERVER: '1',
      FINO_WPT_PORTS: JSON.stringify({ http: [18000, 18001], ws: [18888] }),
    });
    t.equal(managed.enabled, true);
    t.equal(managed.origin, null);
    t.equal(managed.autoSpawn, true);
    t.deepEqual(managed.config.ports.http, [18000, 18001]);
    t.deepEqual(managed.config.ports.ws, [18888]);
    t.equal(
      buildWptLocationUrl('fetch/api/basic/foo.any.js', '', managed).href,
      'http://web-platform.test:18000/fetch/api/basic/foo.any.js',
    );

    const external = resolveWptServerMode({
      FINO_WPT_ORIGIN: 'http://127.0.0.1:19234',
    });
    t.equal(external.enabled, true);
    t.equal(external.origin, 'http://127.0.0.1:19234');
    t.equal(external.autoSpawn, false);
    t.equal(external.config.host, '127.0.0.1');
    t.equal(external.config.ports.http?.[0], 19234);
    t.equal(
      buildWptLocationUrl('fetch/api/basic/foo.sub.any.js', '?x=1', external).href,
      'http://127.0.0.1:19234/fetch/api/basic/foo.sub.any.js?x=1',
    );

    t.throws(
      () => resolveWptServerMode({ FINO_WPT_ORIGIN: 'not a url' }),
      /Invalid FINO_WPT_ORIGIN/,
    );
    t.throws(
      () => resolveWptServerMode({ FINO_WPT_ORIGIN: 'ftp://127.0.0.1:8000' }),
      /http: or https:/,
    );
    t.throws(() => resolveWptServerMode({ FINO_WPT_PORTS: '{bad' }), /Invalid FINO_WPT_PORTS/);
  });

  it('connects to an external local server via startWptServer and fails fast when unreachable', async (t) => {
    const server = serveHttp(
      { hostname: '127.0.0.1', port: 0 },
      () => new Response('ok') as unknown as HttpHandlerResult,
    );
    const origin = `http://127.0.0.1:${server.port}`;
    try {
      await using handle = await startWptServer({
        wptRoot: cwd(),
        origin,
      });
      t.equal(handle.origin, origin);
      t.equal(handle.managed, false);
      t.equal(handle.config.host, '127.0.0.1');
      t.equal(handle.config.ports.http?.[0], server.port);
    } finally {
      await server.close();
    }

    await t.rejects(
      () =>
        startWptServer({
          wptRoot: cwd(),
          origin,
        }),
      /not reachable/i,
    );
  });

  it('runs runner-child.ts in server mode with .sub substitution against a local HTTP server', async (t) => {
    const tmpRoot = `/tmp/fino-wpt-server-harness-${pid}-${crypto.randomUUID()}`;
    await fs.mkdir(tmpRoot, 0o755);
    await fs.mkdir(join(tmpRoot, 'resources').toString(), 0o755);
    await fs.mkdir(join(tmpRoot, 'demo').toString(), 0o755);

    const server = serveHttp({ hostname: '127.0.0.1', port: 0 }, (req) => {
      const url = new URL(req.url);
      if (url.pathname === '/api/ping') {
        return new Response(JSON.stringify({ ok: true, host: url.hostname }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }) as unknown as HttpHandlerResult;
      }
      return new Response('ready', { status: 200 }) as unknown as HttpHandlerResult;
    });
    const origin = `http://127.0.0.1:${server.port}`;

    try {
      // Minimal testharness.js stub that exercises runner-child callbacks.
      await fs.writeFile(
        join(tmpRoot, 'resources/testharness.js').toString(),
        encoder.encode(`
          const _results = [];
          const _resultCbs = [];
          const _completionCbs = [];
          const _pending = [];
          globalThis.setup = () => {};
          globalThis.add_result_callback = (cb) => _resultCbs.push(cb);
          globalThis.add_completion_callback = (cb) => _completionCbs.push(cb);
          globalThis.assert_equals = (a, b, msg) => {
            if (a !== b) throw new Error((msg || 'assert_equals') + ': ' + a + ' !== ' + b);
          };
          globalThis.promise_test = (fn, name) => {
            const p = Promise.resolve().then(() => fn()).then(
              () => {
                const r = { name, status: 0, message: '', stack: '' };
                _results.push(r);
                for (const cb of _resultCbs) cb(r);
              },
              (err) => {
                const r = { name, status: 1, message: String(err), stack: '' };
                _results.push(r);
                for (const cb of _resultCbs) cb(r);
              },
            );
            _pending.push(p);
          };
          globalThis.done = () => {
            Promise.all(_pending).then(() => {
              for (const cb of _completionCbs) cb(_results, { status: 0 });
            });
          };
        `),
      );

      await fs.writeFile(
        join(tmpRoot, 'demo/helper.sub.js').toString(),
        encoder.encode(`globalThis.__WPT_HELPER_PORT = '{{ports[http][0]}}';\n`),
      );

      await fs.writeFile(
        join(tmpRoot, 'demo/live.sub.any.js').toString(),
        encoder.encode(`// META: script=helper.sub.js
promise_test(async () => {
  assert_equals('{{host}}', '127.0.0.1', 'host substituted');
  assert_equals('{{location[scheme]}}', 'http', 'scheme substituted');
  assert_equals('{{GET[tag]}}', 'alpha', 'GET param substituted');
  assert_equals(globalThis.__WPT_HELPER_PORT, '${server.port}', 'META .sub.js script substituted');
  assert_equals(self.location.origin, '${origin}', 'location.origin matches FINO_WPT_ORIGIN');
  const res = await fetch('/api/ping');
  assert_equals(res.status, 200, 'relative fetch hits local WPT server');
  const body = await res.json();
  assert_equals(body.ok, true, 'server JSON payload received');
}, 'server-mode .sub template and live fetch');
`),
      );

      const proc = new Process(
        execPath,
        [
          'tests/integration/fixtures/wpt/runner-child.ts',
          'demo/live.sub.any.js',
          '',
          '?tag=alpha',
        ],
        {
          cwd: cwd(),
          env: {
            ...env,
            FINO_WPT_DIR: tmpRoot,
            FINO_WPT_ORIGIN: origin,
          },
        },
      );
      proc.stdin.close();
      const [stdout, stderr, status] = await Promise.all([
        collectOutput(proc.stdout),
        collectOutput(proc.stderr),
        proc.wait(),
      ]);
      t.equal(status.code, 0, `runner-child exited cleanly (stdout=${stdout}, stderr=${stderr})`);
      const parsed = JSON.parse(stdout.trim().split(/\r?\n/).at(-1) ?? '{}');
      t.equal(parsed.status, 'ok');
      t.equal(parsed.results.length, 1);
      t.equal(parsed.results[0].status, 0);
    } finally {
      await server.close();
      await removeTree(tmpRoot);
    }
  });

  it('spawns and cleanly stops a managed server subprocess via startWptServer', async (t) => {
    const tmpDir = `/tmp/fino-wpt-managed-${pid}-${crypto.randomUUID()}`;
    await fs.mkdir(tmpDir, 0o755);
    const portFile = join(tmpDir, 'port.txt').toString();
    const serverScript = join(tmpDir, 'mini-server.ts').toString();
    // Pick an ephemeral free port by binding once, reading it, and starting the child on it.
    const probe = serveHttp(
      { hostname: '127.0.0.1', port: 0 },
      () => new Response('') as unknown as HttpHandlerResult,
    );
    const chosenPort = probe.port;
    await probe.close();

    await fs.writeFile(
      serverScript,
      encoder.encode(`
        import { serveHttp, type HttpHandlerResult } from 'fino:net/http';
        serveHttp({ hostname: '127.0.0.1', port: ${chosenPort} }, () => new Response('managed-ok'));
      `),
    );

    try {
      const origin = `http://127.0.0.1:${chosenPort}`;
      const handle = await startWptServer({
        wptRoot: tmpDir,
        origin,
        command: execPath,
        args: [serverScript],
        readyTimeoutMs: 5000,
        pollIntervalMs: 50,
      });
      t.equal(handle.managed, true);
      t.equal(handle.origin, origin);
      const res = await fetch(`${origin}/health`);
      t.equal(await res.text(), 'managed-ok');
      await handle.stop();
      // Calling stop() twice is idempotent.
      await handle.stop();
      // Server should no longer accept connections after stop().
      await t.rejects(() => fetch(`${origin}/health`), /./);
    } finally {
      void portFile;
      await removeTree(tmpDir);
    }
  });
});
