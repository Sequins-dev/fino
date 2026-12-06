/** `fino code` end to end: the CLI against a local OpenAI-compatible server. */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { serveHttp, type HttpRequestHandler } from 'fino:net/http/server';
import { Process, env, execPath, pid } from 'fino:process';
import { openPty } from 'fino:test/pty';

const fs = new DiskFileSystem();
const decoder = new TextDecoder();

type Chunk = Record<string, unknown>;

interface ChatRequest {
  messages: Array<{ role: string; content: unknown }>;
}

function textChunks(text: string): Chunk[] {
  return [
    { choices: [{ index: 0, delta: { content: text } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2 } },
  ];
}

function toolChunks(name: string, args: unknown): Chunk[] {
  return [
    {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              { index: 0, id: `${name}-1`, function: { name, arguments: JSON.stringify(args) } },
            ],
          },
        },
      ],
    },
    { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
  ];
}

/** Serve scripted chat-completion streams in order, recording each request. */
function fakeOpenAI(script: Chunk[][]): {
  url: string;
  requests: ChatRequest[];
  close: () => Promise<void>;
} {
  const requests: ChatRequest[] = [];
  // The global Response and the server's Response are the same class at runtime.
  const handler = async (request: Request): Promise<Response> => {
    requests.push((await request.json()) as ChatRequest);
    const chunks = script.shift();
    if (!chunks) return new Response('script exhausted', { status: 500 });
    const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('');
    return new Response(`${body}data: [DONE]\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    });
  };
  const server = serveHttp({ port: 0 }, handler as unknown as HttpRequestHandler);
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    requests,
    close: () => server.close(),
  };
}

async function readAll(stream: AsyncIterable<Uint8Array>): Promise<string> {
  let text = '';
  for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

async function project(): Promise<{ root: string; done: () => Promise<void> }> {
  const base = await fs.realpath('/tmp');
  const root = `${base}/fino-cli-code-${pid}-${Math.floor(Math.random() * 1e9)}`;
  await fs.mkdir(root);
  return {
    root,
    done: async () => {
      const rm = new Process('/bin/rm', ['-rf', root]);
      rm.stdin.close();
      await rm.wait();
    },
  };
}

async function fino(
  root: string,
  baseUrl: string,
  args: string[],
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const proc = new Process(execPath, ['code', ...args], {
    cwd: root,
    env: {
      OPENAI_BASE_URL: baseUrl,
      PATH: env.PATH ?? '/usr/bin:/bin',
      ...(env.HOME ? { HOME: env.HOME } : {}),
    },
  });
  proc.stdin.close();
  const [stdout, stderr, status] = await Promise.all([
    readAll(proc.stdout),
    readAll(proc.stderr),
    proc.wait(),
  ]);
  return { code: status.code, stdout, stderr };
}

async function exists(path: string): Promise<boolean> {
  return fs
    .stat(path)
    .then(() => true)
    .catch(() => false);
}

function transcript(request: ChatRequest): string {
  return JSON.stringify(request.messages);
}

describe('fino code', () => {
  it('runs a turn, records the session, and continues it', async (t) => {
    const ws = await project();
    const server = fakeOpenAI([textChunks('Hi from the fake model.'), textChunks('Still here.')]);
    try {
      const first = await fino(ws.root, server.url, ['hello there']);
      t.equal(first.code, 0, first.stderr);
      t.ok(first.stdout.includes('Hi from the fake model.'), first.stdout);

      const listed = await fino(ws.root, server.url, ['sessions', '--json']);
      const sessions = (JSON.parse(listed.stdout) as { sessions: Record<string, string>[] })
        .sessions;
      t.equal(sessions.length, 1);
      t.equal(sessions[0]!.title, 'hello there');
      t.equal(sessions[0]!.attention, 'idle');
      t.ok(sessions[0]!.id!.startsWith('code-'));

      const second = await fino(ws.root, server.url, ['--json', '--continue', 'and again']);
      t.equal(second.code, 0, second.stderr);
      const result = JSON.parse(second.stdout) as Record<string, unknown>;
      t.deepEqual(result, {
        command: 'code',
        ok: true,
        status: 'done',
        threadId: sessions[0]!.id,
        text: 'Still here.',
      });
      const history = transcript(server.requests[1]!);
      t.ok(history.includes('hello there') && history.includes('Hi from the fake model.'));
    } finally {
      await server.close();
      await ws.done();
    }
  });

  it('rejects gated tools without a terminal and tells the model why', async (t) => {
    const ws = await project();
    const server = fakeOpenAI([
      toolChunks('write_file', { path: 'blocked.txt', content: 'no' }),
      textChunks('Understood.'),
    ]);
    try {
      const run = await fino(ws.root, server.url, ['write', 'blocked']);
      t.equal(run.code, 0, run.stderr);
      t.ok(run.stdout.includes('[rejected write_file {"path":"blocked.txt"'), run.stdout);
      t.ok(run.stdout.includes('Understood.'));
      t.notOk(await exists(`${ws.root}/blocked.txt`));
      t.ok(transcript(server.requests[1]!).includes('rerun with --auto'));
    } finally {
      await server.close();
      await ws.done();
    }
  });

  it('runs gated tools unattended with --auto', async (t) => {
    const ws = await project();
    const server = fakeOpenAI([
      toolChunks('write_file', { path: 'made.txt', content: 'yes' }),
      textChunks('Wrote it.'),
    ]);
    try {
      const run = await fino(ws.root, server.url, ['--auto', 'write', 'it']);
      t.equal(run.code, 0, run.stderr);
      t.ok(run.stdout.includes('[write_file]'), run.stdout);
      t.equal(decoder.decode(await fs.readFile(`${ws.root}/made.txt`)), 'yes');
    } finally {
      await server.close();
      await ws.done();
    }
  });

  it('withholds mutating tools with --plan', async (t) => {
    const ws = await project();
    const server = fakeOpenAI([textChunks('A plan.')]);
    try {
      const run = await fino(ws.root, server.url, ['--plan', 'plan it']);
      t.equal(run.code, 0, run.stderr);
      const request = server.requests[0] as unknown as { tools: { function: { name: string } }[] };
      const names = request.tools.map((tool) => tool.function.name);
      t.ok(names.includes('read_file'));
      t.notOk(names.includes('write_file') || names.includes('shell'), names.join(','));
      t.ok(['docs_search', 'docs_show', 'fino_lint'].every((name) => names.includes(name)));
      t.notOk(names.some((name) => ['fino_fmt', 'fino_test', 'fino_bench'].includes(name)));
    } finally {
      await server.close();
      await ws.done();
    }
  });

  it('reports usage errors and an empty project without creating a store', async (t) => {
    const ws = await project();
    const server = fakeOpenAI([]);
    try {
      const conflict = await fino(ws.root, server.url, ['--plan', '--auto', 'x']);
      t.notEqual(conflict.code, 0);
      t.ok(conflict.stderr.includes('--plan and --auto conflict'), conflict.stderr);
      const zero = await fino(ws.root, server.url, ['--max-cost', '0', 'x']);
      t.notEqual(zero.code, 0);
      t.ok(zero.stderr.includes('--max-cost must be a positive number'), zero.stderr);
      const unpriced = await fino(ws.root, server.url, ['--max-cost', '1', 'x']);
      t.notEqual(unpriced.code, 0);
      t.ok(unpriced.stderr.includes('--max-cost cannot price model'), unpriced.stderr);
      const empty = await fino(ws.root, server.url, ['sessions']);
      t.equal(empty.code, 0, empty.stderr);
      t.equal(empty.stdout, 'No sessions yet.\n');
      t.notOk(await exists(`${ws.root}/.fino`), 'listing does not create the store');
      t.equal(server.requests.length, 0);
    } finally {
      await server.close();
      await ws.done();
    }
  });
});

describe('fino code on a terminal', () => {
  it('shows the complete arguments before asking for approval', async (t) => {
    const ws = await project();
    const marker = 'TAIL_OF_A_LONG_COMMAND';
    const command = `echo ${'x'.repeat(300)} && ${marker}`;
    const server = fakeOpenAI([toolChunks('shell', { command }), textChunks('Left it alone.')]);
    const pty = await openPty(execPath, ['code', 'run', 'it'], {
      cols: 200,
      rows: 60,
      cwd: ws.root,
      env: {
        OPENAI_BASE_URL: server.url,
        PATH: env.PATH ?? '/usr/bin:/bin',
        ...(env.HOME ? { HOME: env.HOME } : {}),
      },
    });
    try {
      const screen = (term: { text(): string[] }) => term.text().join('');
      await pty.waitFor((term) => screen(term).includes('Allow shell?'), { timeout: 30_000 });
      t.ok(screen(pty.term).includes(marker), 'the end of a long command is visible');
      await pty.send('n');
      await pty.sendKey('enter');
      await pty.waitFor((term) => screen(term).includes('Left it alone.'), { timeout: 30_000 });
      t.equal(await pty.waitExit({ timeout: 30_000 }), 0);
      t.ok(transcript(server.requests[1]!).includes('the user declined'));
    } finally {
      await pty.close();
      await server.close();
      await ws.done();
    }
  });
});
