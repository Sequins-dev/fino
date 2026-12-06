/** Fino's own commands as sandboxed `fino code` tools. */
import { describe, it } from 'fino:test/test';
import type { Tool, ToolRunContext } from 'fino:ai/tool';
import { DiskFileSystem } from 'fino:file';
import { execPath, pid, Process, processSandboxCapabilities } from 'fino:process';
import {
  createDocsTools,
  createFinoTools,
  resolveFinoToolHost,
} from 'internal:commands/code/fino-tools';
import { sqliteLibraryPath } from 'internal:database/sqlite/bindings';
import { builtinDocsKey } from 'internal:docs/builtin';
import { defaultDocsCacheRoot } from 'internal:docs/cache';

const fs = new DiskFileSystem();
const encoder = new TextEncoder();
const decoder = new TextDecoder();
let serial = 0;

function ctx(): ToolRunContext {
  return {
    signal: new AbortController().signal,
    toolCallId: 'call',
    step: 0,
    runId: 'run',
    messages: [],
  } as unknown as ToolRunContext;
}

async function call(tools: Tool[], name: string, args: unknown) {
  const found = tools.find((tool) => tool.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return (await found.invoke(args as never, ctx())) as { content: string; isError?: boolean };
}

async function run(cwd: string, args: string[]): Promise<number | null> {
  const proc = new Process(execPath, args, { cwd });
  proc.stdin.close();
  for await (const _ of proc.stdout) {
  }
  for await (const _ of proc.stderr) {
  }
  return (await proc.wait()).code;
}

/** A scratch Fino project with one documented module and one passing test. */
async function project() {
  const root = `${await fs.realpath('/tmp')}/fino-code-tools-${pid}-${Date.now()}-${serial++}`;
  const write = async (path: string, text: string) => {
    await fs.writeFile(`${root}/${path}`, encoder.encode(text));
  };
  await fs.mkdir(root);
  await fs.mkdir(`${root}/tests`);
  await write(
    'mod.ts',
    [
      '/**',
      ' * Adds two numbers.',
      ' */',
      'export function add(a: number, b: number): number {',
      '  return a + b;',
      '}',
      '',
    ].join('\n'),
  );
  await write(
    'tests/add.test.ts',
    [
      "import { describe, it } from 'fino:test/test';",
      "import { add } from '../mod.ts';",
      '',
      "describe('add', () => {",
      "  it('adds', (t) => t.equal(add(1, 2), 3));",
      '});',
      '',
    ].join('\n'),
  );
  return {
    root,
    write,
    read: async (path: string) => decoder.decode(await fs.readFile(`${root}/${path}`)),
    [Symbol.asyncDispose]: async () => {
      const rm = new Process('/bin/rm', ['-rf', root]);
      await rm.wait();
    },
  };
}

function strictAvailable(): boolean {
  return processSandboxCapabilities().strictAvailable;
}

describe('fino code Fino tools', () => {
  it('offers read-only tools without approval and gates the rest', (t) => {
    const names = (tools: Tool[]) => tools.map((tool) => tool.name);
    const readOnly = createFinoTools({ cwd: '/repo', finoPath: execPath, readOnly: true });
    t.deepEqual(names(readOnly), ['docs_search', 'docs_show', 'fino_lint']);
    t.ok(readOnly.every((tool) => !tool.requiresApproval && !tool.sideEffects));
    const writable = createFinoTools({ cwd: '/repo', finoPath: execPath, readOnly: false });
    t.deepEqual(names(writable), [
      'docs_search',
      'docs_show',
      'fino_lint',
      'fino_fmt',
      'fino_test',
      'fino_bench',
    ]);
    t.deepEqual(
      writable.map((tool) => tool.requiresApproval),
      [false, false, false, true, true, true],
    );
    t.deepEqual(
      writable.slice(3).map((tool) => tool.risk),
      ['rewrites source files', 'executes project code', 'executes project code'],
    );
    const unattended = createFinoTools({
      cwd: '/repo',
      finoPath: execPath,
      readOnly: false,
      approval: 'never',
    });
    t.ok(unattended.every((tool) => !tool.requiresApproval));
  });

  // Each sandboxed tool call boots the runtime twice (launcher, then command),
  // so each tool gets its own test and timeout budget.
  it('lints the project in the sandbox', async (t) => {
    await using p = await project();
    const tools = createFinoTools({ cwd: p.root, finoPath: execPath, readOnly: false });
    if (!strictAvailable()) {
      const result = await call(tools, 'fino_lint', {});
      t.ok(result.isError && /process sandbox/.test(result.content), 'fails closed');
      return;
    }
    const lint = await call(tools, 'fino_lint', {});
    t.equal(lint.isError, undefined, lint.content);
    t.match(lint.content, /2 files checked/);
  });

  it('tests the project in the sandbox', { timeout: 120_000 }, async (t) => {
    await using p = await project();
    const tools = createFinoTools({ cwd: p.root, finoPath: execPath, readOnly: false });
    if (!strictAvailable()) return;
    const passing = await call(tools, 'fino_test', { patterns: ['tests'] });
    t.equal(passing.isError, undefined, passing.content);
    t.match(passing.content, /ok 1 - adds/);

    await p.write('tests/add.test.ts', (await p.read('tests/add.test.ts')).replace('3)', '4)'));
    const failing = await call(tools, 'fino_test', { patterns: ['tests'] });
    t.equal(failing.isError, true, 'a failing test is an error result');
    t.match(failing.content, /not ok 1 - adds/);
    const filtered = await call(tools, 'fino_test', { patterns: ['tests'], filter: 'nothing' });
    t.ok(!/not ok 1 - adds/.test(filtered.content), 'filter reaches the runner');
    const none = await call(tools, 'fino_test', { patterns: [] });
    t.deepEqual(none, { content: 'patterns must name at least one test file', isError: true });
  });

  it('formats the project in the sandbox', async (t) => {
    await using p = await project();
    const tools = createFinoTools({ cwd: p.root, finoPath: execPath, readOnly: false });
    if (!strictAvailable()) return;
    await p.write('messy.ts', 'export const x   =  1\n');
    const check = await call(tools, 'fino_fmt', { paths: ['messy.ts'], check: true });
    t.equal(check.isError, true, check.content);
    t.match(check.content, /messy\.ts would reformat/);
    t.equal(await p.read('messy.ts'), 'export const x   =  1\n', 'check writes nothing');
    const formatted = await call(tools, 'fino_fmt', { paths: ['messy.ts'] });
    t.equal(formatted.isError, undefined, formatted.content);
    t.equal(await p.read('messy.ts'), 'export const x = 1;\n');
  });

  it('passes paths as operands, never as options', async (t) => {
    await using p = await project();
    const tools = createFinoTools({ cwd: p.root, finoPath: execPath, readOnly: false });
    if (!strictAvailable()) return;
    const lint = await call(tools, 'fino_lint', { paths: ['--help'] });
    t.equal(lint.isError, true);
    t.match(lint.content, /--help'\): ENOENT/, 'the dashed path is looked up as a file');
  });

  it('searches and shows the project docs once they are built', async (t) => {
    await using p = await project();
    if (!strictAvailable() || sqliteLibraryPath === null) return;
    // The sandbox reads only the library it is handed, as fino code passes it.
    const sqliteLibrary = sqliteLibraryPath.startsWith('/')
      ? await fs.realpath(sqliteLibraryPath)
      : undefined;
    const tools = createFinoTools({
      cwd: p.root,
      finoPath: execPath,
      readOnly: true,
      ...(sqliteLibrary === undefined ? {} : { sqliteLibrary }),
    });
    const unbuilt = await call(tools, 'docs_search', { query: 'add' });
    t.equal(unbuilt.isError, true);
    t.match(unbuilt.content, /no documentation index/);
    t.equal(
      await fs.access(`${p.root}/docs`).then(
        () => true,
        () => false,
      ),
      false,
      'a missing index is not created',
    );
    t.equal(await run(p.root, ['doc', 'build', 'mod.ts']), 0, 'doc build succeeds');
    const search = await call(tools, 'docs_search', { query: 'add numbers' });
    t.equal(search.isError, undefined, search.content);
    t.match(search.content, /mod\.add \(function\)/);
    const show = await call(tools, 'docs_show', { symbol: 'add' });
    t.equal(show.isError, undefined, show.content);
    t.match(show.content, /function add\(a: number, b: number\): number/);
  });

  it('refuses unknown sources, and Fino and package docs without a cache', async (t) => {
    const docs = createDocsTools({ cwd: '/repo', finoPath: execPath });
    t.deepEqual(
      docs.map((tool) => tool.name),
      ['docs_search', 'docs_show'],
    );
    t.ok(docs.every((tool) => !tool.requiresApproval && !tool.sideEffects));
    for (const source of ['fino', 'packages', 'alpha']) {
      const result = await call(docs, 'docs_search', { query: 'x', source });
      t.equal(result.isError, true, source);
      t.match(result.content, /Only the project documentation is available/);
    }
    const cached = createDocsTools({ cwd: '/repo', finoPath: execPath, docsCacheRoot: '/cache' });
    for (const source of ['-x', '../etc', '@scope/..', 'a b']) {
      const result = await call(cached, 'docs_show', { symbol: 'x', source });
      t.equal(result.isError, true, source);
      t.match(result.content, /is not a documentation source/);
    }
  });

  it("queries Fino's own docs through the granted cache", async (t) => {
    await using p = await project();
    if (!strictAvailable() || sqliteLibraryPath === null) return;
    const sqliteLibrary = sqliteLibraryPath.startsWith('/')
      ? await fs.realpath(sqliteLibraryPath)
      : undefined;
    // Seed this binary's cache entry with a small build; a real one takes a while.
    const cache = `${p.root}/cache`;
    const seeded = `${cache}/${builtinDocsKey()}`;
    await fs.mkdir(cache);
    await fs.mkdir(seeded);
    await fs.writeFile(
      `${seeded}/runtime.ts`,
      encoder.encode(
        '/** Runtime helpers. */\n\n/** Spin a seeded runtime top. */\nexport function spinTop(): void {}\n',
      ),
    );
    t.equal(await run(seeded, ['doc', 'build', 'runtime.ts']), 0, 'seed build succeeds');
    const tools = createDocsTools({
      cwd: p.root,
      finoPath: execPath,
      docsCacheRoot: cache,
      ...(sqliteLibrary === undefined ? {} : { sqliteLibrary }),
    });
    const search = await call(tools, 'docs_search', { query: 'spin', source: 'fino' });
    t.equal(search.isError, undefined, search.content);
    t.match(search.content, /runtime\.spinTop \(function\)/);
    const show = await call(tools, 'docs_show', { symbol: 'spinTop', source: 'fino' });
    t.equal(show.isError, undefined, show.content);
    t.match(show.content, /Spin a seeded runtime top\./);
    t.equal(
      await fs.access(`${p.root}/docs`).then(
        () => true,
        () => false,
      ),
      false,
      'Fino docs never need a project docs/ directory',
    );
  });

  it('resolves canonical host paths and creates the docs cache', async (t) => {
    await using p = await project();
    // `/tmp` is a symbolic link on macOS; the sandbox needs the canonical path.
    const requested = `/tmp/${p.root.slice(p.root.lastIndexOf('/') + 1)}/cache/docs`;
    const host = await resolveFinoToolHost(execPath, requested);
    t.equal(host.finoPath, await fs.realpath(execPath));
    t.equal(host.docsCacheRoot, `${p.root}/cache/docs`, 'created and canonical');
    t.equal(
      host.sqliteLibrary,
      sqliteLibraryPath?.startsWith('/') ? await fs.realpath(sqliteLibraryPath) : undefined,
    );
    const without = await resolveFinoToolHost(execPath, '/dev/null/fino-docs');
    t.equal(without.docsCacheRoot, undefined, 'an uncreatable cache is left out');
  });

  it('honours FINO_DOCS_CACHE as the default docs cache root', (t) => {
    t.equal(defaultDocsCacheRoot({ FINO_DOCS_CACHE: '/x/docs/', HOME: '/h' }), '/x/docs');
    t.equal(
      defaultDocsCacheRoot({ FINO_DOCS_CACHE: 'relative', HOME: '/h' }),
      '/h/.cache/fino/docs',
    );
    t.equal(defaultDocsCacheRoot({ XDG_CACHE_HOME: '/xdg' }), '/xdg/fino/docs');
    t.equal(defaultDocsCacheRoot({}), '/tmp/fino/docs');
  });
});
