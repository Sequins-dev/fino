/** `fino mcp`: the workspace tools served to a real MCP client over stdio. */
import { describe, it } from 'fino:test/test';
import { MCPClient, streamTransport } from 'fino:ai/mcp';
import type { ToolRunContext } from 'fino:ai/tool';
import { DiskFileSystem } from 'fino:file';
import { Process, execPath, pid } from 'fino:process';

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

/** Start `fino mcp`, connect a client, run `check`, then disconnect and reap. */
async function withServer(
  args: string[],
  check: (client: MCPClient) => Promise<void>,
): Promise<{ code: number | null; stderr: string }> {
  const proc = new Process(execPath, ['mcp', ...args]);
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
        t.deepEqual(await names(client), ['list_files', 'read_file', 'search_files']);
      });
      await withServer(['--root', ws.root, '--no-shell'], async (client) => {
        t.deepEqual(await names(client), [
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
