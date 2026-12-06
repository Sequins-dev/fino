/** `fino code` end to end: the CLI against a local OpenAI-compatible server. */
import { describe, it } from 'fino:test/test';
import { env, execPath, Process } from 'fino:process';
import { openPty } from 'fino:test/pty';
import { DiskFileSystem } from 'fino:file';
import {
  exists,
  fakeOpenAI,
  project,
  readAll,
  textChunks,
  toolChunks,
  transcript,
} from './code-test-helpers.ts';

const fs = new DiskFileSystem();
const decoder = new TextDecoder();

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
      const bare = await fino(ws.root, server.url, []);
      t.notEqual(bare.code, 0);
      t.ok(bare.stderr.includes('run without one on a terminal'), bare.stderr);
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
      const noShow = await fino(ws.root, server.url, ['sessions', 'show']);
      t.notEqual(noShow.code, 0);
      t.ok(noShow.stderr.includes('no sessions yet'), noShow.stderr);
      t.notOk(await exists(`${ws.root}/.fino`), 'show does not create the store');
      t.equal(server.requests.length, 0);
    } finally {
      await server.close();
      await ws.done();
    }
  });

  it('prints a session transcript as Markdown or JSON', async (t) => {
    const ws = await project();
    const content = 'line one\n```\nfenced\n```';
    const server = fakeOpenAI([
      toolChunks('write_file', { path: 'notes.md', content }),
      textChunks('Wrote the notes.'),
      textChunks('Second session.'),
    ]);
    try {
      const turn = await fino(ws.root, server.url, ['--auto', 'write the notes']);
      t.equal(turn.code, 0, turn.stderr);
      const other = await fino(ws.root, server.url, ['another one']);
      t.equal(other.code, 0, other.stderr);
      const listed = JSON.parse((await fino(ws.root, server.url, ['sessions', '--json'])).stdout)
        .sessions as { id: string; title: string }[];
      const first = listed.find((s) => s.title === 'write the notes')!.id;

      const shown = await fino(ws.root, server.url, ['sessions', 'show', first]);
      t.equal(shown.code, 0, shown.stderr);
      t.ok(shown.stdout.startsWith(`# write the notes\n\nSession ${first} · updated `));
      t.ok(shown.stdout.includes('### User\n\nwrite the notes'), shown.stdout);
      t.ok(shown.stdout.includes('#### Tool call: write_file (write_file-1)'), shown.stdout);
      t.ok(
        shown.stdout.includes(JSON.stringify({ path: 'notes.md', content }, null, 2)),
        'the complete arguments are printed',
      );
      t.ok(shown.stdout.includes('#### Tool result (write_file-1)'), shown.stdout);
      t.ok(shown.stdout.trimEnd().endsWith('### Assistant\n\nWrote the notes.'), shown.stdout);

      const latest = await fino(ws.root, server.url, ['sessions', 'show']);
      t.equal(latest.code, 0, latest.stderr);
      t.ok(latest.stdout.startsWith('# another one\n'), 'defaults to the most recent session');

      const json = await fino(ws.root, server.url, ['sessions', 'show', first, '--json']);
      t.equal(json.code, 0, json.stderr);
      const result = JSON.parse(json.stdout) as {
        command: string;
        ok: boolean;
        id: string;
        title: string;
        entries: { kind: string; name?: string; args?: unknown }[];
        subagents: unknown[];
      };
      t.equal(result.command, 'code sessions show');
      t.equal(result.ok, true);
      t.equal(result.id, first);
      t.equal(result.title, 'write the notes');
      t.deepEqual(
        result.entries.map((entry) => entry.kind),
        ['user', 'tool_call', 'tool_result', 'assistant'],
      );
      t.deepEqual(result.entries[1]!.args, { path: 'notes.md', content });
      t.deepEqual(result.subagents, []);

      const missing = await fino(ws.root, server.url, ['sessions', 'show', 'code-missing']);
      t.notEqual(missing.code, 0);
      t.ok(missing.stderr.includes('no session code-missing'), missing.stderr);
      const child = await fino(ws.root, server.url, ['sessions', 'show', `${first}:sa_1`]);
      t.notEqual(child.code, 0, 'a sub-agent thread is not a session');
      t.equal(server.requests.length, 3, 'reading transcripts never calls the model');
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
