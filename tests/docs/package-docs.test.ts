/** Documentation for a project's installed packages, built on demand. */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { Process, env, execPath, pid } from 'fino:process';
import { makeTree, removeTree } from 'internal:file/tree';
import {
  ensurePackageDocs,
  installedPackages,
  packageDocsKey,
  writePackageDocSources,
} from 'internal:docs/packages';

const fs = new DiskFileSystem();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function write(path: string, text: string): Promise<void> {
  await makeTree(path.slice(0, path.lastIndexOf('/')));
  await fs.writeFile(path, encoder.encode(text));
}

async function files(dir: string, rel = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await (await fs.dir(dir)).entries()) {
    const name = entry.path.toString().slice(dir.length + 1);
    const childRel = rel === '' ? name : `${rel}/${name}`;
    const stat = await fs.lstat(`${dir}/${name}`);
    if (stat.isDirectory()) out.push(...(await files(`${dir}/${name}`, childRel)));
    else out.push(childRel);
  }
  return out.sort();
}

async function scratch(): Promise<{ dir: string; done: () => Promise<void> }> {
  const base = await fs.realpath('/tmp');
  const dir = `${base}/fino-package-docs-${pid}-${Math.floor(Math.random() * 1e9)}`;
  await fs.mkdir(dir);
  return { dir, done: () => removeTree(dir) };
}

const ALPHA_DTS = `/**
 * Alpha widgets.
 */

/**
 * Build an alpha widget for a label.
 */
export declare function alphaWidget(label: string): string;
`;

const BETA_JS = `/**
 * Beta gadgets.
 */

/**
 * Return a beta gadget.
 */
export function betaGadget() {
  return 'gadget';
}
`;

const GAMMA_DTS = `/**
 * Gamma things.
 */

/** Make a gamma thing. */
export declare function gammaThing(): number;
`;

/**
 * A project whose package map lists alpha (declarations), @scope/beta
 * (JavaScript only) and empty (nothing to document) as direct dependencies,
 * and gamma only through alpha.
 */
async function project(root: string): Promise<void> {
  const pkg = (dir: string) => `${root}/.fino/packages/${dir}/package`;
  await write(`${pkg('alpha@1.0.0')}/package.json`, '{"name":"alpha","version":"1.0.0"}');
  await write(`${pkg('alpha@1.0.0')}/index.d.ts`, ALPHA_DTS);
  await write(`${pkg('alpha@1.0.0')}/index.js`, 'export function alphaWidget(l) { return l; }\n');
  await write(`${pkg('alpha@1.0.0')}/README.md`, '# Alpha\n\nAlpha makes widgets.\n');
  await write(`${pkg('@scope+beta@2.0.0')}/package.json`, '{"name":"@scope/beta"}');
  await write(`${pkg('@scope+beta@2.0.0')}/lib/index.js`, BETA_JS);
  await write(`${pkg('@scope+beta@2.0.0')}/dist/beta.min.js`, 'export function x(){}\n');
  await write(`${pkg('@scope+beta@2.0.0')}/node_modules/dep/index.js`, BETA_JS);
  await write(`${pkg('empty@1.0.0')}/package.json`, '{"name":"empty"}');
  await write(`${pkg('gamma@0.1.0')}/index.d.ts`, GAMMA_DTS);
  const record = (name: string, version: string, dir: string) => ({
    name,
    version,
    dir: `.fino/packages/${dir}/package`,
    entrypoints: {},
    dependencies: {},
  });
  await write(
    `${root}/.fino/package-map.json`,
    JSON.stringify({
      version: 1,
      root,
      rootDependencies: {
        alpha: 'alpha@1.0.0',
        '@scope/beta': '@scope/beta@2.0.0',
        empty: 'empty@1.0.0',
      },
      packages: {
        '@scope/beta@2.0.0': record('@scope/beta', '2.0.0', '@scope+beta@2.0.0'),
        'alpha@1.0.0': record('alpha', '1.0.0', 'alpha@1.0.0'),
        'empty@1.0.0': record('empty', '1.0.0', 'empty@1.0.0'),
        'gamma@0.1.0': record('gamma', '0.1.0', 'gamma@0.1.0'),
        'evil@1.0.0': { name: 'evil', version: '1.0.0', dir: '../../etc' },
        '../../escape@1.0.0': record('../../escape', '1.0.0', 'alpha@1.0.0'),
        '@scope/..@1.0.0': record('@scope/..', '1.0.0', 'alpha@1.0.0'),
      },
    }),
  );
}

describe('internal:docs/packages', () => {
  it('lists installed packages from the package map, direct dependencies first', async (t) => {
    const s = await scratch();
    try {
      t.deepEqual(await installedPackages(s.dir), [], 'a project without a map has none');
      await project(s.dir);
      const listed = await installedPackages(s.dir);
      t.deepEqual(
        listed.map((pkg) => [pkg.id, pkg.direct]),
        [
          ['@scope/beta@2.0.0', true],
          ['alpha@1.0.0', true],
          ['empty@1.0.0', true],
          ['gamma@0.1.0', false],
        ],
        'entries whose directory leaves the project or whose name is not a package name are dropped',
      );
      t.equal(listed[1]!.dir, `${s.dir}/.fino/packages/alpha@1.0.0/package`);
    } finally {
      await s.done();
    }
  });

  it('copies declarations when a package has them, otherwise its unminified sources', async (t) => {
    const s = await scratch();
    try {
      await project(s.dir);
      const [beta, alpha] = await installedPackages(s.dir);
      t.equal(await writePackageDocSources(alpha!, `${s.dir}/stage`), 2);
      t.equal(await writePackageDocSources(beta!, `${s.dir}/stage`), 1);
      t.deepEqual(await files(`${s.dir}/stage`), [
        '@scope/beta/lib/index.js',
        'alpha/README.md',
        'alpha/index.d.ts',
      ]);
      t.equal(decoder.decode(await fs.readFile(`${s.dir}/stage/alpha/index.d.ts`)), ALPHA_DTS);
    } finally {
      await s.done();
    }
  });

  it('keys builds by name and version with path-safe characters', (t) => {
    t.equal(packageDocsKey({ name: 'alpha', version: '1.0.0' }), 'pkg-alpha@1.0.0');
    t.equal(
      packageDocsKey({ name: '@scope/beta', version: '2.0.0-rc.1+b' }),
      'pkg-@scope+beta@2.0.0-rc.1+b',
    );
    t.equal(packageDocsKey({ name: 'odd', version: '1 2/3' }), 'pkg-odd@1_2_3');
  });

  it('builds a package once and refuses one with nothing to document', async (t) => {
    const s = await scratch();
    try {
      await project(s.dir);
      const [, alpha, empty] = await installedPackages(s.dir);
      const cacheRoot = `${s.dir}/cache`;
      const first = await ensurePackageDocs(alpha!, { cacheRoot });
      t.equal(first.built, true);
      t.equal(first.dir, `${cacheRoot}/pkg-alpha@1.0.0`);
      t.ok(decoder.decode(await fs.readFile(first.apiPath)).includes('alphaWidget'));
      t.equal((await ensurePackageDocs(alpha!, { cacheRoot })).built, false);
      await t.rejects(
        () => ensurePackageDocs(empty!, { cacheRoot }),
        /empty@1\.0\.0 has no declarations, sources or README to document/,
      );
    } finally {
      await s.done();
    }
  });
});

/** Run `fino doc` in a directory under `root`, with its own docs cache. */
function docRunner(root: string) {
  const childEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) childEnv[name] = value;
  }
  childEnv.XDG_CACHE_HOME = `${root}/xdg`;
  return async (args: string[], dir = 'app') => {
    const child = new Process(execPath, ['doc', ...args], { cwd: `${root}/${dir}`, env: childEnv });
    child.stdin.close();
    const [stdout, stderr, status] = await Promise.all([
      readAll(child.stdout),
      readAll(child.stderr),
      child.wait(),
    ]);
    return { stdout, stderr, code: status.code };
  };
}

describe('fino doc --packages', () => {
  // Each first search builds every direct dependency's docs in the process
  // sandbox, booting the runtime twice per package, which is slow on CI.
  it(
    "searches and shows the project's dependencies, building each on first use",
    { timeout: 180_000 },
    async (t) => {
      const s = await scratch();
      try {
        await project(`${s.dir}/app`);
        const run = docRunner(s.dir);

        const widget = await run(['search', '--packages', 'widget']);
        t.equal(widget.code, 0, widget.stderr);
        t.ok(/^alpha@1\.0\.0 alpha\.alphaWidget \(function\)$/m.test(widget.stdout), widget.stdout);
        t.ok(
          widget.stdout.includes('Not documented:\n  empty@1.0.0: empty@1.0.0 has no declarations'),
          widget.stdout,
        );
        const gadget = await run(['search', '--packages', 'gadget']);
        t.ok(
          /^@scope\/beta@2\.0\.0 \S*betaGadget \(function\)$/m.test(gadget.stdout),
          gadget.stdout,
        );
        const transitive = await run(['search', '--packages', 'gammaThing']);
        t.ok(transitive.stdout.startsWith('No results for gammaThing'), 'only direct dependencies');
        const named = await run(['search', '--package', 'gamma', 'gammaThing']);
        t.ok(/^gamma@0\.1\.0 gamma\.gammaThing \(function\)$/m.test(named.stdout), named.stdout);

        const shown = await run(['show', '--packages', 'alphaWidget']);
        t.ok(shown.stdout.startsWith('# alpha@1.0.0\n'), shown.stdout);
        t.ok(shown.stdout.includes('Build an alpha widget for a label.'), shown.stdout);
        const missing = await run(['show', '--package', 'alpha', 'nothingLikeThis']);
        t.ok(missing.stdout.includes('No documentation found for nothingLikeThis in alpha@1.0.0'));

        const cached = await files(`${s.dir}/xdg/fino/docs`);
        t.ok(
          cached.some((path) => path.startsWith('pkg-alpha@1.0.0/docs/')),
          'builds are cached',
        );
        t.ok(cached.some((path) => path.startsWith('pkg-@scope+beta@2.0.0/docs/')));
      } finally {
        await s.done();
      }
    },
  );

  it('refuses unknown packages, mixed sources, and projects without packages', async (t) => {
    const s = await scratch();
    try {
      await project(`${s.dir}/app`);
      await makeTree(`${s.dir}/bare`);
      const run = docRunner(s.dir);
      const unknown = await run(['search', '--package', 'nope', 'x']);
      t.notEqual(unknown.code, 0);
      t.ok(unknown.stderr.includes('package nope is not installed'), unknown.stderr);
      const mixed = await run(['search', '--fino', '--packages', 'x']);
      t.ok(mixed.stderr.includes('--fino cannot be combined'), mixed.stderr);
      const none = await run(['search', '--packages', 'x'], 'bare');
      t.ok(none.stderr.includes('no installed packages'), none.stderr);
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
