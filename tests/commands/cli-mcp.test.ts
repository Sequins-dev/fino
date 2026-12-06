/** `fino mcp`: the workspace tools served to a real MCP client over stdio. */
import { describe, it } from 'fino:test/test';
import { MCPClient, httpTransport, streamTransport } from 'fino:ai/mcp';
import type { ToolRunContext } from 'fino:ai/tool';
import { DiskFileSystem } from 'fino:file';
import { Process, env, execPath, pid, processSandboxCapabilities } from 'fino:process';
import { sqliteLibraryPath } from 'internal:database/sqlite/bindings';
import { makeTree } from 'internal:file/tree';

const fs = new DiskFileSystem();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function ctx(): ToolRunContext {
  return {
    signal: new AbortController().signal,
    toolCallId: 'c',
    step: 0,
    runId: 'r',
    messages: [],
  } as unknown as ToolRunContext;
}

async function workspace(): Promise<{ root: string; outside: string; done: () => Promise<void> }> {
  const base = await fs.realpath('/tmp');
  const dir = `${base}/fino-cli-mcp-${pid}-${Math.floor(Math.random() * 1e9)}`;
  await fs.mkdir(dir);
  await fs.mkdir(`${dir}/root`);
  await fs.writeFile(`${dir}/root/notes.txt`, encoder.encode('alpha\nbeta\n'));
  await fs.writeFile(`${dir}/secret.txt`, encoder.encode('do not read'));
  return {
    root: `${dir}/root`,
    outside: `${dir}/secret.txt`,
    done: async () => {
      const rm = new Process('/bin/rm', ['-rf', dir]);
      rm.stdin.close();
      await Promise.all([readAll(rm.stdout), readAll(rm.stderr), rm.wait()]);
    },
  };
}

async function readAll(stream: AsyncIterable<Uint8Array>): Promise<string> {
  let text = '';
  for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

/**
 * This process's environment for a `fino mcp` child, with `overrides`. The
 * docs cache defaults to a path that cannot be created, so a server never
 * touches the real user cache unless a test grants one.
 */
function serverEnv(overrides: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (name !== 'FINO_MCP_TOKEN' && value !== undefined) out[name] = value;
  }
  return { ...out, FINO_DOCS_CACHE: '/dev/null/fino-docs', ...overrides };
}

/** Start `fino mcp`, connect a client, run `check`, then disconnect and reap. */
async function withServer(
  args: string[],
  check: (client: MCPClient) => Promise<void>,
  overrides: Record<string, string> = {},
): Promise<{ code: number | null; stderr: string }> {
  const proc = new Process(execPath, ['mcp', ...args], { env: serverEnv(overrides) });
  const stderr = readAll(proc.stderr);
  const client = new MCPClient({
    transport: streamTransport({ input: proc.stdout, output: proc.stdin }),
  });
  try {
    await client.connect();
    await check(client);
  } finally {
    await client.close();
  }
  const status = await proc.wait();
  return { code: status.code, stderr: await stderr };
}

async function names(client: MCPClient): Promise<string[]> {
  return (await client.listTools()).map((tool) => tool.name).sort();
}

describe('fino mcp', () => {
  it('serves the workspace tools bounded to the root and exits on disconnect', async (t) => {
    const ws = await workspace();
    try {
      const exit = await withServer(['--root', ws.root], async (client) => {
        t.deepEqual(await names(client), [
          'docs_search',
          'docs_show',
          'edit_file',
          'list_files',
          'read_file',
          'search_files',
          'shell',
          'write_file',
        ]);
        const tools = Object.fromEntries((await client.listTools()).map((x) => [x.name, x]));
        const read = await tools.read_file!.invoke({ path: 'notes.txt' }, ctx());
        t.ok(String(read.content).includes('beta'), 'reads inside the root');
        t.notOk(read.isError);
        const escaped = await tools.read_file!.invoke({ path: ws.outside }, ctx());
        t.equal(escaped.isError, true, 'reads outside the root are refused');
        t.notOk(String(escaped.content).includes('do not read'));
        const write = await tools.write_file!.invoke(
          { path: 'out/new.txt', content: 'gamma' },
          ctx(),
        );
        t.notOk(write.isError, 'writes run without a fino approval suspension');
        t.equal(decoder.decode(await fs.readFile(`${ws.root}/out/new.txt`)), 'gamma');
      });
      t.equal(exit.code, 0, 'closing stdin ends the server cleanly');
      t.equal(exit.stderr, '');
    } finally {
      await ws.done();
    }
  });

  it('narrows the tool set with --read-only and --no-shell', async (t) => {
    const ws = await workspace();
    try {
      await withServer(['--root', ws.root, '--read-only'], async (client) => {
        t.deepEqual(await names(client), [
          'docs_search',
          'docs_show',
          'list_files',
          'read_file',
          'search_files',
        ]);
      });
      await withServer(['--root', ws.root, '--no-shell'], async (client) => {
        t.deepEqual(await names(client), [
          'docs_search',
          'docs_show',
          'edit_file',
          'list_files',
          'read_file',
          'search_files',
          'write_file',
        ]);
      });
    } finally {
      await ws.done();
    }
  });

  it("serves the project's, Fino's and installed packages' docs", async (t) => {
    const ws = await workspace();
    try {
      const pkg = `${ws.root}/.fino/packages/alpha@1.0.0/package`;
      await makeTree(pkg);
      await fs.writeFile(
        `${pkg}/index.d.ts`,
        encoder.encode(
          '/** Build an alpha widget. */\nexport declare function alphaWidget(): void;\n',
        ),
      );
      await fs.writeFile(
        `${ws.root}/.fino/package-map.json`,
        encoder.encode(
          JSON.stringify({
            rootDependencies: { alpha: 'alpha@1.0.0' },
            packages: {
              'alpha@1.0.0': {
                name: 'alpha',
                version: '1.0.0',
                dir: '.fino/packages/alpha@1.0.0/package',
              },
            },
          }),
        ),
      );
      const cache = ws.root.replace(/\/root$/, '/cache');
      await withServer(
        ['--root', ws.root, '--read-only'],
        async (client) => {
          const tools = Object.fromEntries((await client.listTools()).map((x) => [x.name, x]));
          const search = tools.docs_search!;
          const project = await search.invoke({ query: 'widget' }, ctx());
          t.equal(project.isError, true);
          t.match(String(project.content), /no documentation index/);
          const bogus = await search.invoke({ query: 'widget', source: '--help' }, ctx());
          t.equal(bogus.isError, true);
          t.match(String(bogus.content), /"--help" is not a documentation source/);
          if (!processSandboxCapabilities().strictAvailable || sqliteLibraryPath === null) return;
          const packages = await search.invoke({ query: 'widget', source: 'packages' }, ctx());
          t.notOk(packages.isError, String(packages.content));
          t.match(String(packages.content), /^alpha@1\.0\.0 alpha\.alphaWidget \(function\)$/m);
          const shown = await tools.docs_show!.invoke(
            { symbol: 'alphaWidget', source: 'alpha' },
            ctx(),
          );
          t.notOk(shown.isError, String(shown.content));
          t.match(String(shown.content), /Build an alpha widget\./);
          const built = await fs.stat(`${cache}/pkg-alpha@1.0.0/docs/docs.db`).then(
            () => true,
            () => false,
          );
          t.ok(built, 'the build lands in the granted cache');
        },
        { FINO_DOCS_CACHE: cache },
      );
    } finally {
      await ws.done();
    }
  });

  it('refuses a root that is not a directory without writing to stdout', async (t) => {
    const ws = await workspace();
    try {
      const proc = new Process(execPath, ['mcp', '--root', `${ws.root}/notes.txt`]);
      proc.stdin.close();
      const [stdout, stderr, status] = await Promise.all([
        readAll(proc.stdout),
        readAll(proc.stderr),
        proc.wait(),
      ]);
      t.notEqual(status.code, 0);
      t.equal(stdout, '', 'stdout stays reserved for protocol traffic');
      t.ok(stderr.includes('is not a directory'), stderr);
    } finally {
      await ws.done();
    }
  });
});

/** A running `fino mcp --http` and the endpoint and token it reported on stdout. */
interface HttpServer {
  url: string;
  token: string | undefined;
  proc: Process;
  stop(): Promise<{ stdout: string; stderr: string }>;
}

/** Start `fino mcp --http` on an ephemeral port and read the startup report from stdout. */
async function startHttp(
  args: string[],
  extraEnv: Record<string, string> = {},
): Promise<HttpServer> {
  const proc = new Process(execPath, ['mcp', '--http', '--port', '0', ...args], {
    env: serverEnv(extraEnv),
  });
  proc.stdin.close();
  const stderr = readAll(proc.stderr);
  const reader = proc.stdout[Symbol.asyncIterator]();
  let stdout = '';
  const expectToken = extraEnv.FINO_MCP_TOKEN === undefined;
  while (!/serving on \S+\n/.test(stdout) || (expectToken && !/token: \S+\n/.test(stdout))) {
    const next = await reader.next();
    if (next.done) throw new Error(`fino mcp exited early: ${stdout}${await stderr}`);
    stdout += decoder.decode(next.value, { stream: true });
  }
  const url = /serving on (\S+)\n/.exec(stdout)![1]!;
  const token = /token: (\S+)\n/.exec(stdout)?.[1];
  return {
    url,
    token,
    proc,
    stop: async () => {
      proc.kill();
      await proc.wait();
      for (let next = await reader.next(); !next.done; next = await reader.next())
        stdout += decoder.decode(next.value, { stream: true });
      return { stdout, stderr: await stderr };
    },
  };
}

const initialize = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 't', version: '0' },
  },
});

describe('fino mcp --http', () => {
  it('serves the workspace tools on a loopback endpoint behind a generated bearer token', async (t) => {
    const ws = await workspace();
    const server = await startHttp(['--root', ws.root, '--read-only']);
    try {
      t.ok(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(server.url), server.url);
      t.ok(server.token !== undefined && server.token.length >= 32, 'a random token is printed');
      const post = (url: string, headers: Record<string, string>) =>
        fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...headers,
          },
          body: initialize,
        });
      const missing = await post(server.url, {});
      t.equal(missing.status, 401, 'no token is refused');
      t.equal(missing.headers.get('www-authenticate'), 'Bearer');
      t.equal((await post(server.url, { authorization: 'Bearer wrong' })).status, 401);
      t.equal((await post(server.url, { authorization: `Basic ${server.token}` })).status, 401);
      const wrongPath = await post(server.url.replace(/\/mcp$/, '/other'), {
        authorization: `Bearer ${server.token}`,
      });
      t.equal(wrongPath.status, 404);

      const client = new MCPClient({
        transport: httpTransport({
          url: server.url,
          headers: { authorization: `Bearer ${server.token}` },
        }),
      });
      try {
        await client.connect();
        const tools = await client.listTools();
        t.deepEqual(tools.map((tool) => tool.name).sort(), [
          'docs_search',
          'docs_show',
          'list_files',
          'read_file',
          'search_files',
        ]);
        const read = await tools
          .find((tool) => tool.name === 'read_file')!
          .invoke({ path: 'notes.txt' }, ctx());
        t.ok(String(read.content).includes('beta'), 'reads inside the root');
        const escaped = await tools
          .find((tool) => tool.name === 'read_file')!
          .invoke({ path: ws.outside }, ctx());
        t.equal(escaped.isError, true, 'reads outside the root are refused');
      } finally {
        await client.close();
      }
    } finally {
      await server.stop();
      await ws.done();
    }
  });

  it('uses FINO_MCP_TOKEN instead of printing a generated token', async (t) => {
    const ws = await workspace();
    const server = await startHttp(['--root', ws.root], { FINO_MCP_TOKEN: 'fixed-test-token' });
    try {
      t.equal(server.token, undefined, 'a configured token is not echoed');
      const client = new MCPClient({
        transport: httpTransport({
          url: server.url,
          headers: { authorization: 'Bearer fixed-test-token' },
        }),
      });
      try {
        await client.connect();
        t.ok((await client.listTools()).some((tool) => tool.name === 'shell'));
      } finally {
        await client.close();
      }
    } finally {
      const { stdout } = await server.stop();
      t.notOk(stdout.includes('fixed-test-token'), 'the token never reaches stdout');
      await ws.done();
    }
  });

  it('refuses --port or --host without --http, and an out-of-range port', async (t) => {
    for (const args of [
      ['--port', '3090'],
      ['--host', '127.0.0.1'],
      ['--http', '--port', '70000'],
    ]) {
      const proc = new Process(execPath, ['mcp', ...args]);
      proc.stdin.close();
      const [stdout, stderr, status] = await Promise.all([
        readAll(proc.stdout),
        readAll(proc.stderr),
        proc.wait(),
      ]);
      t.notEqual(status.code, 0, args.join(' '));
      t.equal(stdout, '');
      t.ok(/require --http|--port must be/.test(stderr), stderr);
    }
  });
});
