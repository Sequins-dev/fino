/** Fino's own documentation, built on demand from the sources embedded in the binary. */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { Process, env, execPath, pid } from 'fino:process';
import {
  builtinAssets,
  builtinDigest,
  builtinSourceMap,
  builtinSources,
} from 'internal:loader-hooks';
import { makeTree, removeTree } from 'internal:file/tree';
import { userCacheDir } from 'internal:user-cache';
import {
  ensureDocsBuild,
  pruneDocsBuilds,
  readAll as readAllCacheStream,
} from 'internal:docs/cache';
import { builtinDocsKey, writeBuiltinDocSources } from 'internal:docs/builtin';

const fs = new DiskFileSystem();
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const REPO = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');

async function read(path: string): Promise<string> {
  return decoder.decode(await fs.readFile(path));
}

async function write(path: string, text: string): Promise<void> {
  await makeTree(path.slice(0, path.lastIndexOf('/')));
  await fs.writeFile(path, encoder.encode(text));
}

async function present(path: string): Promise<boolean> {
  return (await fs.lstat(path).catch(() => null)) !== null;
}

async function names(dir: string): Promise<string[]> {
  const entries = await (await fs.dir(dir)).entries();
  return entries.map((entry) => entry.path.toString().slice(dir.length + 1)).sort();
}

async function scratch(): Promise<{ dir: string; done: () => Promise<void> }> {
  const base = await fs.realpath('/tmp');
  const dir = `${base}/fino-builtin-docs-${pid}-${Math.floor(Math.random() * 1e9)}`;
  await fs.mkdir(dir);
  return { dir, done: () => removeTree(dir) };
}

const WIDGET = `/**
 * Widgets for the docs cache tests.
 */

/**
 * Make a widget with the given label.
 */
export function makeWidget(label: string): string {
  return label;
}
`;

async function writeWidget(staging: string): Promise<void> {
  await write(`${staging}/js/widget.ts`, WIDGET);
}

describe('internal:loader-hooks builtin inventory', () => {
  it('lists source builtins with their original TypeScript', async (t) => {
    const sources = builtinSources();
    t.ok(
      sources.some(([specifier, path]) => specifier === 'fino:uuid' && path === 'uuid'),
      'fino:uuid is listed at its source path',
    );
    t.notOk(
      sources.some(([specifier]) => specifier === 'fino:profiler'),
      'synthetic Rust modules are not source builtins',
    );
    const map = JSON.parse(builtinSourceMap('fino:uuid')!) as { sourcesContent: string[] };
    t.equal(map.sourcesContent[0], await read(`${REPO}/js/uuid.ts`));
    t.equal(builtinSourceMap('fino:profiler'), null);
    t.equal(builtinSourceMap('fino:no-such-module'), null);
  });

  it('embeds the guides and runtime declarations with a content digest', async (t) => {
    const assets = new Map(builtinAssets());
    t.equal(assets.get('runtime-builtins.d.ts'), await read(`${REPO}/runtime-builtins.d.ts`));
    t.equal(assets.get('js/cli/code.md'), await read(`${REPO}/js/cli/code.md`));
    t.ok(
      [...assets.keys()].every(
        (path) => path === 'runtime-builtins.d.ts' || /^js\/.+\.md$/.test(path),
      ),
      'only guides and declarations are embedded as assets',
    );
    t.ok(/^[0-9a-f]{16}$/.test(builtinDigest()), builtinDigest());
    t.equal(builtinDigest(), builtinDigest());
  });
});

describe('internal:user-cache', () => {
  it('prefers XDG_CACHE_HOME, then HOME, and reports neither', (t) => {
    t.equal(userCacheDir({ XDG_CACHE_HOME: '/x/cache/', HOME: '/home/a' }), '/x/cache/fino');
    t.equal(userCacheDir({ XDG_CACHE_HOME: '', HOME: '/home/a/' }), '/home/a/.cache/fino');
    t.equal(userCacheDir({}), undefined);
  });
});

describe('internal:file/tree', () => {
  it('makes nested directories idempotently and removes trees without following links', async (t) => {
    const s = await scratch();
    try {
      await makeTree(`${s.dir}/a/b/c`);
      await makeTree(`${s.dir}/a/b/c`);
      t.ok(await present(`${s.dir}/a/b/c`));
      await write(`${s.dir}/a/b/c/file.txt`, 'x');
      await write(`${s.dir}/outside/kept.txt`, 'kept');
      await fs.symlink(`${s.dir}/outside`, `${s.dir}/a/link`);
      await removeTree(`${s.dir}/a`);
      t.notOk(await present(`${s.dir}/a`));
      t.equal(await read(`${s.dir}/outside/kept.txt`), 'kept', 'the link target survives');
      await removeTree(`${s.dir}/missing`);
    } finally {
      await s.done();
    }
  });
});

describe('internal:docs/cache', () => {
  it('builds once into the keyed directory and reuses it', async (t) => {
    const s = await scratch();
    try {
      let writes = 0;
      const options = {
        root: `${s.dir}/cache`,
        key: 'widgets-1',
        write: async (staging: string) => {
          writes++;
          await writeWidget(staging);
        },
        inputs: ['js'],
      };
      const first = await ensureDocsBuild(options);
      t.equal(first.built, true);
      t.equal(first.dir, `${s.dir}/cache/widgets-1`);
      t.ok((await read(first.apiPath)).includes('makeWidget'));
      t.ok(await present(first.dbPath));
      t.ok(await present(`${first.docsDir}/widget.md`), 'Markdown pages are generated');
      const second = await ensureDocsBuild(options);
      t.equal(second.built, false);
      t.equal(writes, 1, 'inputs are written only for the first build');
      t.deepEqual(await names(`${s.dir}/cache`), ['widgets-1'], 'no staging directory is left');
    } finally {
      await s.done();
    }
  });

  it('lets one of several concurrent builders of a key win', async (t) => {
    const s = await scratch();
    try {
      const build = () =>
        ensureDocsBuild({ root: s.dir, key: 'race', write: writeWidget, inputs: ['js'] });
      const results = await Promise.all([build(), build()]);
      t.equal(results.filter((result) => result.built).length, 1);
      t.ok((await read(results[0]!.apiPath)).includes('makeWidget'));
      t.deepEqual(await names(s.dir), ['race']);
    } finally {
      await s.done();
    }
  });

  it('leaves nothing behind when the build fails or is aborted', async (t) => {
    const s = await scratch();
    try {
      await t.rejects(
        () =>
          ensureDocsBuild({ root: s.dir, key: 'broken', write: writeWidget, inputs: ['missing'] }),
        /fino doc build exited/,
      );
      const controller = new AbortController();
      controller.abort();
      await t.rejects(() =>
        ensureDocsBuild({
          root: s.dir,
          key: 'aborted',
          write: writeWidget,
          inputs: ['js'],
          signal: controller.signal,
        }),
      );
      t.deepEqual(await names(s.dir), []);
    } finally {
      await s.done();
    }
  });

  it('rejects keys that could escape the cache root or hide', async (t) => {
    for (const key of ['', '.hidden', '../up', 'a/b']) {
      await t.rejects(
        () => ensureDocsBuild({ root: '/tmp', key, write: writeWidget, inputs: ['js'] }),
        /invalid docs cache key/,
        JSON.stringify(key),
      );
    }
  });

  it('prunes older builds with a prefix, keeping the newest and the current one', async (t) => {
    const s = await scratch();
    try {
      const ages: Record<string, number> = { 'fino-a': 1, 'fino-b': 4, 'fino-c': 3, 'fino-d': 2 };
      for (const [key, age] of Object.entries(ages)) {
        await makeTree(`${s.dir}/${key}/docs`);
        const when = (Date.now() - age * 86_400_000) / 1000;
        await fs.utimes(`${s.dir}/${key}`, when, when);
      }
      await makeTree(`${s.dir}/other-x`);
      const removed = await pruneDocsBuilds(s.dir, 'fino-', 2, 'fino-c');
      t.deepEqual(removed.sort(), ['fino-b', 'fino-d']);
      t.deepEqual(await names(s.dir), ['fino-a', 'fino-c', 'other-x']);
    } finally {
      await s.done();
    }
  });

  it('decodes concurrent streams with split multi-byte UTF-8 independently', async (t) => {
    const aBytes = encoder.encode('rocket 🚀 launch');
    const bBytes = encoder.encode('日本語テスト');
    // Split directly inside multi-byte UTF-8 code points and interleave via microtasks.
    const streamA = (async function* () {
      yield aBytes.subarray(0, 9);
      await Promise.resolve();
      yield aBytes.subarray(9);
    })();
    const streamB = (async function* () {
      yield bBytes.subarray(0, 2);
      await Promise.resolve();
      yield bBytes.subarray(2, 5);
      await Promise.resolve();
      yield bBytes.subarray(5);
    })();
    const [textA, textB] = await Promise.all([
      readAllCacheStream(streamA),
      readAllCacheStream(streamB),
    ]);
    t.equal(textA, 'rocket 🚀 launch');
    t.equal(textB, '日本語テスト');
  });
});

describe('internal:docs/builtin', () => {
  it('writes the embedded sources, guides and declarations as the repository tree', async (t) => {
    const s = await scratch();
    try {
      const written = await writeBuiltinDocSources(s.dir);
      t.equal(await read(`${s.dir}/js/uuid.ts`), await read(`${REPO}/js/uuid.ts`));
      t.equal(await read(`${s.dir}/js/ai/mcp.ts`), await read(`${REPO}/js/ai/mcp.ts`));
      t.equal(await read(`${s.dir}/js/cli/code.md`), await read(`${REPO}/js/cli/code.md`));
      t.equal(
        await read(`${s.dir}/runtime-builtins.d.ts`),
        await read(`${REPO}/runtime-builtins.d.ts`),
      );
      t.ok(written >= builtinSources().length, `${written} files`);
      t.ok(/^fino-.+-[0-9a-f]{16}$/.test(builtinDocsKey()), builtinDocsKey());
    } finally {
      await s.done();
    }
  });
});

describe('fino doc --fino', () => {
  it('answers from the cached runtime build without rebuilding it', async (t) => {
    const s = await scratch();
    try {
      // Seed the cache entry this binary would build, from a small stand-in tree.
      await ensureDocsBuild({
        root: `${s.dir}/xdg/fino/docs`,
        key: builtinDocsKey(),
        write: writeWidget,
        inputs: ['js'],
      });
      const childEnv: Record<string, string> = {};
      for (const [name, value] of Object.entries(env)) {
        if (value !== undefined) childEnv[name] = value;
      }
      childEnv.XDG_CACHE_HOME = `${s.dir}/xdg`;
      await makeTree(`${s.dir}/work`);
      const run = async (args: string[]) => {
        const child = new Process(execPath, ['doc', ...args], {
          cwd: `${s.dir}/work`,
          env: childEnv,
        });
        child.stdin.close();
        const [stdout, stderr, status] = await Promise.all([
          readAll(child.stdout),
          readAll(child.stderr),
          child.wait(),
        ]);
        return { stdout, stderr, code: status.code };
      };
      const search = await run(['search', '--fino', 'makeWidget']);
      t.equal(search.code, 0, search.stderr);
      t.ok(search.stdout.includes('widget.makeWidget (function)'), search.stdout);
      const shown = await run(['show', '--fino', 'makeWidget']);
      t.ok(shown.stdout.includes('Make a widget with the given label.'), shown.stdout);
      const missing = await run(['search', '--fino', 'mcpServer']);
      t.equal(
        missing.stdout.trim(),
        'No results for mcpServer',
        'the seeded build was not replaced',
      );
      t.notOk(await present(`${s.dir}/work/docs`), 'project docs are untouched');
    } finally {
      await s.done();
    }
  });
});

async function readAll(stream: AsyncIterable<Uint8Array>): Promise<string> {
  let text = '';
  for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}
