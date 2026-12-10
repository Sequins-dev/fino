import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { env } from 'fino:process';
import {
  computeEntrypoints,
  computeEntrypointsFromFiles,
  expandPatternEntrypoints,
  normalizeRelativePath,
  resolveExportsTarget,
  splitExportPattern,
} from 'internal:package-exports';
import {
  isPackageName,
  isSafePackageDir,
  PACKAGE_MAP_VERSION,
  parsePackageMap,
  readPackageMap,
  writePackageMap,
} from 'internal:package-map';

const fs = new DiskFileSystem();
const encoder = new TextEncoder();

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = `${env.TMPDIR ?? '/tmp'}/fino-pkg-exports-map-${crypto.randomUUID()}`;
  await fs.mkdirRecursive(dir);
  try {
    await fn(dir);
  } finally {
    await fs.removeTree(dir);
  }
}

describe('internal:package-exports', () => {
  it('resolves string, array, and conditional exports targets', (t) => {
    t.equal(resolveExportsTarget('./dist/index.mjs'), './dist/index.mjs');
    t.equal(
      resolveExportsTarget({ import: './esm/index.js', default: './cjs/index.js' }),
      './esm/index.js',
    );
    t.equal(
      resolveExportsTarget({ require: './cjs/index.js', default: './fallback.js' }),
      './fallback.js',
    );
    t.equal(resolveExportsTarget([{ require: './cjs.js' }, { import: './esm.js' }]), './esm.js');
    t.equal(resolveExportsTarget({ types: './index.d.ts' }), null);
  });

  it('splits single-wildcard export patterns and rejects non-single wildcards', (t) => {
    t.deepEqual(splitExportPattern('./*'), { prefix: './', suffix: '' });
    t.deepEqual(splitExportPattern('./dist/*.mjs'), { prefix: './dist/', suffix: '.mjs' });
    t.equal(splitExportPattern('./no-wildcard.js'), null);
    t.equal(splitExportPattern('./a/*/b/*.js'), null);
  });

  it('expands wildcard patterns and computes entrypoints with and without exports', async (t) => {
    const expanded: Record<string, string> = {};
    expandPatternEntrypoints(expanded, './*', './dist/*.mjs', [
      'dist/a.mjs',
      'dist/nested/b.mjs',
      'src/a.ts',
    ]);
    t.deepEqual(expanded, {
      './a': 'dist/a.mjs',
      './nested/b': 'dist/nested/b.mjs',
    });

    t.equal(normalizeRelativePath('./a/../b\\c.js'), 'b/c.js');

    const withExports = computeEntrypointsFromFiles(['dist/index.mjs', 'dist/utils/math.mjs'], {
      exports: {
        '.': { import: './dist/index.mjs' },
        './utils/*': './dist/utils/*.mjs',
      },
    });
    t.deepEqual(withExports, {
      '.': 'dist/index.mjs',
      './utils/math': 'dist/utils/math.mjs',
    });

    const withoutExports = computeEntrypointsFromFiles(['index.js', 'sub/index.mjs', 'util.ts'], {
      main: 'index.js',
    });
    t.equal(withoutExports['.'], 'index.js');
    t.equal(withoutExports['./sub'], 'sub/index.mjs');
    t.equal(withoutExports['./util'], 'util.ts');

    await withTempDir(async (dir) => {
      await fs.mkdirRecursive(`${dir}/dist`);
      await fs.writeFile(`${dir}/dist/main.mjs`, encoder.encode('export const x = 1;\n'));
      const computed = await computeEntrypoints(dir, { exports: './dist/main.mjs' }, fs);
      t.deepEqual(computed, { '.': 'dist/main.mjs' });
    });
  });
});

describe('internal:package-map', () => {
  it('validates package names and relative package directories', (t) => {
    t.equal(isPackageName('zod'), true);
    t.equal(isPackageName('@scope/pkg-name_1.0'), true);
    t.equal(isPackageName('../escape'), false);
    t.equal(isPackageName('-flag'), false);
    t.equal(isPackageName('@scope/..'), false);

    t.equal(isSafePackageDir('.fino/packages/zod@1.0.0/package'), true);
    t.equal(isSafePackageDir('/etc/passwd'), false);
    t.equal(isSafePackageDir('../../escape'), false);
    t.equal(isSafePackageDir(''), false);
  });

  it('parses, normalizes, writes sorted packages, and reads back package-map.json', async (t) => {
    t.equal(parsePackageMap(null), null);
    t.equal(parsePackageMap([]), null);

    const parsed = parsePackageMap({
      rootDependencies: { a: 'a@1.0.0' },
      packages: {
        'a@1.0.0': { name: 'a', version: '1.0.0', dir: '.fino/packages/a@1.0.0/package' },
        'bad@1.0.0': { name: 'bad', version: 123, dir: '.fino/packages/bad' },
      },
    });
    t.ok(parsed !== null);
    t.equal(parsed!.version, PACKAGE_MAP_VERSION);
    t.deepEqual(Object.keys(parsed!.packages), ['a@1.0.0']);

    await withTempDir(async (dir) => {
      t.equal(await readPackageMap(dir, fs), null, 'missing file returns null');
      await writePackageMap(
        dir,
        {
          version: PACKAGE_MAP_VERSION,
          root: dir,
          registry: 'https://registry.npmjs.org',
          rootDependencies: { b: 'b@2.0.0', a: 'a@1.0.0' },
          packages: {
            'b@2.0.0': {
              name: 'b',
              version: '2.0.0',
              dir: '.fino/packages/b@2.0.0/package',
              entrypoints: { '.': 'index.js' },
              dependencies: {},
            },
            'a@1.0.0': {
              name: 'a',
              version: '1.0.0',
              dir: '.fino/packages/a@1.0.0/package',
              entrypoints: { '.': 'index.js' },
              dependencies: { b: 'b@2.0.0' },
            },
          },
        },
        fs,
      );
      const reloaded = await readPackageMap(dir, fs);
      t.ok(reloaded !== null);
      t.deepEqual(
        Object.keys(reloaded!.packages),
        ['a@1.0.0', 'b@2.0.0'],
        'packages are persisted in deterministic sorted key order',
      );
      t.equal(reloaded!.registry, 'https://registry.npmjs.org');
    });
  });
});
