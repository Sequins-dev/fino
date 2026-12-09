/** Workspace tools bounded by filesystem grants and the strict process sandbox. */
import { describe, it } from 'fino:test/test';
import { v } from 'fino:validate';
import type { ToolRunContext } from 'fino:ai/tool';
import {
  commandTool,
  createWorkspaceTools,
  editFileTool,
  listFilesTool,
  readFileTool,
  searchFilesTool,
  shellTool,
  writeFileTool,
} from 'fino:ai/tools';
import { DiskFileSystem } from 'fino:file';
import { pid, processSandboxCapabilities } from 'fino:process';

const fs = new DiskFileSystem();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function ctx(signal = new AbortController().signal): ToolRunContext {
  return {
    signal,
    toolCallId: 'call',
    step: 0,
    runId: 'run',
    messages: [],
  } as unknown as ToolRunContext;
}

async function removeTree(path: string): Promise<void> {
  let stat;
  try {
    stat = await fs.lstat(path);
  } catch {
    return;
  }
  if (stat.isDirectory()) {
    for (const child of await (await fs.dir(path)).entries()) {
      await removeTree(child.path.toString());
    }
    await fs.rmdir(path);
  } else {
    await fs.unlink(path);
  }
}

let serial = 0;
/** A canonical scratch tree: `root` is the workspace, `outside` is never granted. */
async function scratch() {
  const base = `${await fs.realpath('/tmp')}/fino-ai-tools-${pid}-${Date.now()}-${serial++}`;
  const root = `${base}/root`;
  const outside = `${base}/outside`;
  await fs.mkdir(base);
  await fs.mkdir(root);
  await fs.mkdir(outside);
  const write = async (path: string, text: string) => {
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      await fs.mkdir(parts.slice(0, i).join('/')).catch(() => {});
    }
    await fs.writeFile(path, encoder.encode(text));
  };
  const read = async (path: string) => decoder.decode(await fs.readFile(path));
  return { base, root, outside, write, read, [Symbol.asyncDispose]: () => removeTree(base) };
}

async function call(tool: { invoke: Function }, args: unknown, signal?: AbortSignal) {
  return (await tool.invoke(args, ctx(signal))) as { content: string; isError?: boolean };
}

function strictShellAvailable(): boolean {
  const capabilities = processSandboxCapabilities();
  const feature = capabilities.platform === 'linux' ? 'landlock' : 'macos-seatbelt';
  return capabilities.features.some((entry) => entry.name === feature && entry.available);
}

describe('fino:ai/tools', () => {
  it('assembles the set and applies one approval policy', (t) => {
    const names = (tools: { name: string }[]) => tools.map((tool) => tool.name);
    const full = createWorkspaceTools({ cwd: '/repo' });
    t.deepEqual(names(full), [
      'list_files',
      'read_file',
      'search_files',
      'write_file',
      'edit_file',
      'shell',
    ]);
    t.deepEqual(
      full.map((tool) => tool.requiresApproval),
      [false, false, false, true, true, true],
    );
    t.ok(
      createWorkspaceTools({ cwd: '/repo', approval: 'never' }).every(
        (tool) => !tool.requiresApproval,
      ),
    );
    t.deepEqual(names(createWorkspaceTools({ cwd: '/repo', writes: false })), [
      'list_files',
      'read_file',
      'search_files',
    ]);
    t.deepEqual(
      names(createWorkspaceTools({ cwd: '/repo', shell: false })).includes('shell'),
      false,
    );
    t.throws(() => createWorkspaceTools({ cwd: 'relative' }), /absolute cwd/);
    t.throws(() => readFileTool({ cwd: '/repo', approval: 'sometimes' as any }), /approval/);
    t.throws(() => readFileTool({ cwd: '/repo', filesystem: { read: ['repo'] } }), /absolute/);
    t.throws(() => shellTool({ cwd: '/repo', maxTimeoutMs: 0 }), /maxTimeoutMs/);
    t.throws(() => shellTool({ cwd: '/repo', systemRoots: ['usr'] }), /systemRoots/);
  });

  it('reads numbered pages and refuses paths outside the read roots', async (t) => {
    await using s = await scratch();
    await s.write(`${s.root}/notes.txt`, ['one', 'two', 'three', 'x'.repeat(600)].join('\n'));
    await s.write(`${s.outside}/secret.txt`, 'secret');
    await fs.symlink(`${s.outside}/secret.txt`, `${s.root}/link.txt`);
    const read = readFileTool({ cwd: s.root });
    const page = await call(read, { path: 'notes.txt', limit: 2 });
    t.equal(page.content, '    1\tone\n    2\ttwo\n[2 more lines; continue with offset=3]');
    const rest = await call(read, { path: `${s.root}/notes.txt`, offset: 3 });
    t.ok(
      rest.content.startsWith('    3\tthree\n    4\t' + 'x'.repeat(500) + '…'),
      'long lines clip',
    );
    t.equal((await call(read, { path: 'notes.txt', offset: 9 })).isError, true);
    for (const path of ['../outside/secret.txt', `${s.outside}/secret.txt`, 'link.txt']) {
      const denied = await call(read, { path });
      t.equal(denied.isError, true, path);
      t.ok(/outside the granted read roots/.test(denied.content), denied.content);
    }
    const probe = await call(read, { path: '../outside/missing.txt' });
    t.ok(
      probe.isError && /outside the granted read roots/.test(probe.content),
      `missing paths outside the roots are denials, not existence leaks: ${probe.content}`,
    );
    const missing = await call(read, { path: 'missing.txt' });
    t.ok(missing.isError && /Cannot read missing\.txt.*ENOENT/.test(missing.content));
    const widened = readFileTool({ cwd: s.root, filesystem: { read: [s.root, s.outside] } });
    t.equal((await call(widened, { path: 'link.txt' })).content, '    1\tsecret');
  });

  it('lists only granted files, sorted and capped', async (t) => {
    await using s = await scratch();
    await s.write(`${s.root}/b.ts`, '');
    await s.write(`${s.root}/a/c.ts`, '');
    await s.write(`${s.root}/a/d.md`, '');
    await s.write(`${s.outside}/e.ts`, '');
    await fs.symlink(`${s.outside}/e.ts`, `${s.root}/linked.ts`);
    const list = listFilesTool({ cwd: s.root });
    t.equal((await call(list, { pattern: '**/*.ts' })).content, 'a/c.ts\nb.ts');
    t.equal(
      (await call(list, { pattern: '../outside/*.ts' })).content,
      'No files match ../outside/*.ts',
    );
    for (let i = 0; i < 501; i++)
      await s.write(`${s.root}/many/${String(i).padStart(3, '0')}.txt`, '');
    const capped = (await call(list, { pattern: 'many/*.txt' })).content.split('\n');
    t.equal(capped.length, 501);
    t.equal(capped.at(-1), '[truncated at 500 entries]');
  });

  it('searches without following links or entering skipped directories', async (t) => {
    await using s = await scratch();
    await s.write(`${s.root}/src/a.ts`, 'const Needle = 1;\nneedle again\n');
    await s.write(`${s.root}/src/b.md`, 'needle in docs');
    await s.write(`${s.root}/node_modules/dep/index.js`, 'needle');
    await s.write(`${s.root}/.git/config`, 'needle');
    await fs.writeFile(`${s.root}/blob.bin`, new Uint8Array([110, 101, 101, 100, 108, 101, 0]));
    await s.write(`${s.outside}/hidden.ts`, 'needle');
    await fs.symlink(s.outside, `${s.root}/escape`);
    const search = searchFilesTool({ cwd: s.root });
    t.equal(
      (await call(search, { pattern: 'needle' })).content,
      'src/a.ts:2: needle again\nsrc/b.md:1: needle in docs',
    );
    t.equal(
      (await call(search, { pattern: 'needle', ignoreCase: true, glob: 'src/**/*.ts' })).content,
      'src/a.ts:1: const Needle = 1;\nsrc/a.ts:2: needle again',
    );
    t.equal((await call(search, { pattern: 'needle', path: 'src' })).content.split('\n').length, 2);
    t.ok((await call(search, { pattern: '(' })).isError, 'invalid expressions are errors');
    const denied = await call(search, { pattern: 'needle', path: 'escape' });
    t.ok(denied.isError && /outside the granted read roots/.test(denied.content));
  });

  it('lists and searches through the workspace scope, not the ambient disk', async (t) => {
    await using s = await scratch();
    await s.write(`${s.root}/granted/a.ts`, 'needle');
    await s.write(`${s.root}/private/b.ts`, 'needle');
    // cwd is the whole root, but only granted/ may be read.
    const grant = { filesystem: { read: [`${s.root}/granted`] }, cwd: s.root };
    const list = listFilesTool(grant);
    t.equal((await call(list, { pattern: 'granted/**/*.ts' })).content, 'granted/a.ts');
    t.equal(
      (await call(list, { pattern: 'private/**/*.ts' })).content,
      'No files match private/**/*.ts',
    );
    const search = searchFilesTool(grant);
    const all = await call(search, { pattern: 'needle', path: 'granted' });
    t.equal(all.content, 'granted/a.ts:1: needle');
    const refused = await call(search, { pattern: 'needle', path: 'private' });
    t.ok(refused.isError && /outside the granted read roots/.test(refused.content));
  });

  it('searches a single file and skips unreadable directories', async (t) => {
    await using s = await scratch();
    await s.write(`${s.root}/f.txt`, 'needle here');
    await s.write(`${s.root}/open/a.txt`, 'needle open');
    await s.write(`${s.root}/locked/b.txt`, 'needle locked');
    const search = searchFilesTool({ cwd: s.root });
    t.equal(
      (await call(search, { pattern: 'needle', path: 'f.txt' })).content,
      'f.txt:1: needle here',
    );
    await fs.chmod(`${s.root}/locked`, 0o000);
    try {
      const result = await call(search, { pattern: 'needle' });
      t.equal(result.isError, undefined, result.content);
      t.equal(result.content, 'f.txt:1: needle here\nopen/a.txt:1: needle open');
    } finally {
      await fs.chmod(`${s.root}/locked`, 0o755);
    }
  });

  it('writes and edits only beneath the write roots', async (t) => {
    await using s = await scratch();
    await s.write(`${s.outside}/target.txt`, 'original');
    await fs.symlink(`${s.outside}/target.txt`, `${s.root}/link.txt`);
    await fs.symlink(`${s.outside}/created.txt`, `${s.root}/dangling.txt`);
    const write = writeFileTool({ cwd: s.root });
    t.equal(
      (await call(write, { path: 'deep/new/file.txt', content: 'hello' })).content,
      'Wrote 5 characters to deep/new/file.txt',
    );
    t.equal(await s.read(`${s.root}/deep/new/file.txt`), 'hello');
    for (const path of ['../outside/new.txt', 'link.txt', 'dangling.txt']) {
      const denied = await call(write, { path, content: 'escaped' });
      t.ok(denied.isError && /outside the granted write roots/.test(denied.content), path);
    }
    t.equal(await s.read(`${s.outside}/target.txt`), 'original');
    t.equal(
      await fs.access(`${s.outside}/created.txt`).then(
        () => true,
        () => false,
      ),
      false,
    );
    const readOnly = writeFileTool({ cwd: s.root, filesystem: { read: [s.root] } });
    t.ok((await call(readOnly, { path: 'x.txt', content: '' })).isError, 'read-only grant');

    const edit = editFileTool({ cwd: s.root });
    await s.write(`${s.root}/code.ts`, 'let a = 1;\nlet b = 1;\n');
    t.ok(
      /matches 2 times/.test(
        (await call(edit, { path: 'code.ts', oldText: '= 1', newText: '= 2' })).content,
      ),
    );
    t.equal(
      (await call(edit, { path: 'code.ts', oldText: 'a = 1', newText: "a = '$&'" })).content,
      'Edited code.ts (1 replacement)',
    );
    t.equal(await s.read(`${s.root}/code.ts`), "let a = '$&';\nlet b = 1;\n", 'no $ patterns');
    t.equal(
      (await call(edit, { path: 'code.ts', oldText: 'let', newText: 'var', replaceAll: true }))
        .content,
      'Edited code.ts (2 replacements)',
    );
    t.ok((await call(edit, { path: 'code.ts', oldText: 'nope', newText: '' })).isError);
    t.ok((await call(edit, { path: 'code.ts', oldText: '', newText: 'x' })).isError);
    t.ok((await call(edit, { path: 'link.txt', oldText: 'original', newText: 'x' })).isError);
    t.equal(await s.read(`${s.outside}/target.txt`), 'original');
  });

  it('runs shell commands confined to the grant, with a bounded environment', async (t) => {
    await using s = await scratch();
    await s.write(`${s.outside}/secret.txt`, 'secret');
    const shell = shellTool({ cwd: s.root, environment: { PATH: '/usr/bin:/bin', MARK: 'm' } });
    if (!strictShellAvailable()) {
      const result = await call(shell, { command: 'true' });
      t.ok(result.isError && /process sandbox/.test(result.content), 'fails closed');
      return;
    }
    // A loaded host can deliver pipe EOF after the drain window; the note is
    // then accurate but incidental, so exact checks ignore it.
    const DRAIN_NOTE = /\n\[stopped reading output \d+ ms after the shell exited\]/g;
    const run = async (command: string) => {
      const result = await call(shell, { command });
      return { ...result, content: result.content.replace(DRAIN_NOTE, '') };
    };
    const ok = await run('echo "$MARK:$HOME" && pwd && echo made > out.txt');
    t.equal(ok.isError, undefined, ok.content);
    t.equal(ok.content, `exit code: 0\nstdout:\nm:\n${s.root}`);
    t.equal(await s.read(`${s.root}/out.txt`), 'made\n');
    const failed = await run('echo oops >&2; exit 3');
    t.ok(failed.isError);
    t.equal(failed.content, 'exit code: 3\nstderr:\noops');
    const listed = await run('ls');
    t.equal(listed.content, 'exit code: 0\nstdout:\nout.txt', 'system binaries resolve and run');
    const read = await call(shell, { command: `cat ${s.outside}/secret.txt` });
    t.ok(read.isError && /not permitted|denied/i.test(read.content), read.content);
    t.ok(!read.content.includes('secret\n'), 'reads outside the grant fail');
    const backgroundStarted = Date.now();
    const background = await call(shell, { command: 'sleep 10 & echo started' });
    t.ok(Date.now() - backgroundStarted < 8_000, 'a background child cannot hold the call open');
    t.ok(background.content.startsWith('exit code: 0\nstdout:\nstarted'), background.content);
    const written = await call(shell, { command: `echo x > ${s.outside}/escape.txt` });
    t.ok(written.isError, 'writes outside the grant fail');
    t.equal(
      await fs.access(`${s.outside}/escape.txt`).then(
        () => true,
        () => false,
      ),
      false,
    );
    const slow = await call(shell, { command: 'sleep 5', timeoutMs: 50 });
    t.ok(slow.isError && slow.content.startsWith('[killed after 50ms]'));
    const controller = new AbortController();
    const started = Date.now();
    const pending = call(shell, { command: 'sleep 5' }, controller.signal);
    setTimeout(() => controller.abort(), 50);
    await t.rejects(() => pending);
    t.ok(Date.now() - started < 4_000, 'cancellation kills the command');
    const preAborted = AbortSignal.abort();
    const preStarted = Date.now();
    await t.rejects(() => call(shell, { command: 'sleep 5' }, preAborted));
    t.ok(Date.now() - preStarted < 4_000, 'an already-aborted signal kills the command');
  });
});

describe('fino:ai/tools commandTool', () => {
  it('validates its definition and derives approval from mutates', (t) => {
    const command = () => ['/bin/echo'];
    t.throws(() => commandTool({ cwd: '/repo', name: '', description: 'd', command }), /name/);
    t.throws(
      () => commandTool({ cwd: '/repo', name: 'x', description: 'd', command: 'echo' as never }),
      /command function/,
    );
    t.throws(
      () =>
        commandTool({
          cwd: '/repo',
          name: 'x',
          description: 'd',
          parameters: { timeoutMs: v.integer() },
          command,
        }),
      /timeoutMs/,
    );
    const mutating = commandTool({ cwd: '/repo', name: 'x', description: 'd', command });
    t.equal(mutating.requiresApproval, true);
    t.equal(mutating.sideEffects, true);
    t.equal(mutating.risk, 'executes commands');
    const reading = commandTool({
      cwd: '/repo',
      name: 'y',
      description: 'd',
      command,
      mutates: false,
    });
    t.equal(reading.requiresApproval, false);
    t.equal(reading.sideEffects, false);
    const unattended = commandTool({
      cwd: '/repo',
      name: 'z',
      description: 'd',
      command,
      approval: 'never',
      risk: 'custom',
    });
    t.equal(unattended.requiresApproval, false);
    t.equal(unattended.risk, 'custom');
  });

  it('runs the argument vector directly, never through a shell', async (t) => {
    await using s = await scratch();
    const echo = commandTool<{ text: string }>({
      cwd: s.root,
      name: 'echo',
      description: 'Echo text.',
      parameters: { text: v.string() },
      command: ({ text }) => ['/bin/echo', text],
      mutates: false,
    });
    if (!strictShellAvailable()) {
      const result = await call(echo, { text: 'x' });
      t.ok(result.isError && /process sandbox/.test(result.content), 'fails closed');
      return;
    }
    const literal = await call(echo, { text: '$HOME; touch pwned' });
    t.equal(literal.isError, undefined, literal.content);
    t.equal(literal.content, 'exit code: 0\nstdout:\n$HOME; touch pwned');
    t.equal(
      await fs.access(`${s.root}/pwned`).then(
        () => true,
        () => false,
      ),
      false,
      'metacharacters are not interpreted',
    );
    const slow = commandTool({
      cwd: s.root,
      name: 'sleep',
      description: 'Sleep.',
      command: () => ['/bin/sleep', '5'],
    });
    const killed = await call(slow, { timeoutMs: 50 });
    t.ok(killed.isError && killed.content.startsWith('[killed after 50ms]'), killed.content);
  });

  it('reports a refused or invalid argument vector as an error result', async (t) => {
    await using s = await scratch();
    const refusing = commandTool({
      cwd: s.root,
      name: 'refuse',
      description: 'Refuse.',
      command: () => {
        throw new Error('no such target');
      },
    });
    t.deepEqual(await call(refusing, {}), { content: 'no such target', isError: true });
    for (const argv of [[], ['echo', 'relative'], ['/bin/echo', 1]]) {
      const invalid = commandTool({
        cwd: s.root,
        name: 'invalid',
        description: 'Invalid.',
        command: () => argv as string[],
      });
      const result = await call(invalid, {});
      t.ok(result.isError && /absolute program/.test(result.content), JSON.stringify(argv));
    }
  });
});
