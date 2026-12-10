import { describe, it } from 'fino:test/test';
import { Realm, ImportMap } from 'fino:realm';
import { DiskFileSystem } from 'fino:file';

const entry = new URL('./fixtures/enforcement-entry.ts', import.meta.url).pathname;
const target = new URL('./fixtures/enforcement-target.ts', import.meta.url);

async function rejection(realm: Realm): Promise<string> {
  try {
    await realm.run();
    return 'IMPORT SUCCEEDED';
  } catch (error) {
    return String(error);
  }
}

describe('Import authorization before module reuse', () => {
  for (const dynamic of [false, true]) {
    for (const warm of [false, true]) {
      it(`denies internal imports (${dynamic ? 'dynamic' : 'static'}, ${warm ? 'warm' : 'cold'})`, async (t) => {
        const code = `${warm ? "import 'fino:realm';" : ''}
          ${dynamic ? "await import('internal:realm-native');" : "import 'internal:realm-native';"}`;
        // The test runner explicitly permits internal imports for its own fixtures.
        // Restore the user-code restriction in this child.
        const realm = Realm.fromSource(code, {
          specifier: entry,
          overrides: new ImportMap([{ pattern: 'internal:*', directive: 'block' }]),
        });
        const result = await rejection(realm);
        t.ok(result.includes('blocked'), 'private host bridge stays private: ' + result);
      });
    }
    for (const warm of [false, true]) {
      it(`checks importer policy for public builtins (${dynamic ? 'dynamic' : 'static'}, ${warm ? 'warm' : 'cold'})`, async (t) => {
        const realm = Realm.fromSource(
          `${warm ? "import './enforcement-warm.ts';" : ''}
           ${dynamic ? "await import('fino:format/csv');" : "import 'fino:format/csv';"}`,
          {
            specifier: entry,
            overrides: new ImportMap([
              {
                from: new URL('./fixtures/enforcement-entry.ts', import.meta.url).href,
                pattern: 'fino:format/csv',
                directive: 'block',
              },
            ]),
          },
        );
        t.ok(
          (await rejection(realm)).includes('blocked'),
          'cache identity does not grant permission',
        );
      });
    }
    for (const spec of [
      './enforcement-target.ts',
      target.pathname,
      target.href,
      'enforcement-package',
    ]) {
      it(`blocks ${spec} (${dynamic ? 'dynamic' : 'static'})`, async (t) => {
        const realm = Realm.fromSource(
          dynamic ? `await import(${JSON.stringify(spec)});` : `import ${JSON.stringify(spec)};`,
          {
            specifier: entry,
            overrides: new ImportMap([{ pattern: spec, directive: 'block' }]),
          },
        );
        t.ok((await rejection(realm)).includes('blocked'), 'denied before resolution or execution');
      });
    }
    it(`blocks canonical file aliases (${dynamic ? 'dynamic' : 'static'})`, async (t) => {
      const spec = './enforcement-target.ts';
      const realm = Realm.fromSource(dynamic ? `await import('${spec}');` : `import '${spec}';`, {
        specifier: entry,
        overrides: new ImportMap([{ pattern: target.href, directive: 'block' }]),
      });
      t.ok(
        (await rejection(realm)).includes('blocked'),
        'canonical URL denial applies to relative aliases',
      );
    });
    it(`blocks remap targets (${dynamic ? 'dynamic' : 'static'})`, async (t) => {
      const realm = Realm.fromSource(
        dynamic ? "await import('virtual:blocked');" : "import 'virtual:blocked';",
        {
          specifier: entry,
          overrides: new ImportMap([
            { pattern: 'virtual:blocked', directive: { type: 'remap', target: target.href } },
            { pattern: target.href, directive: 'block' },
          ]),
        },
      );
      t.ok((await rejection(realm)).includes('blocked'), 'remapping cannot bypass target policy');
    });
  }
  it('allows a builtin-named remap to an authorized filesystem module', async (t) => {
    for (const dynamic of [false, true]) {
      await Realm.fromSource(
        dynamic ? "await import('fino:enforcement-alias');" : "import 'fino:enforcement-alias';",
        {
          specifier: entry,
          overrides: new ImportMap([
            {
              pattern: 'fino:enforcement-alias',
              directive: { type: 'remap', target: target.href },
            },
          ]),
        },
      ).run();
    }
    t.ok(true, 'authorized file remaps compose with builtin resolution');
  });
  it('enforces package names and canonical package targets', async (t) => {
    const fs = new DiskFileSystem();
    const temporaryRoot = `/tmp/fino-import-enforcement-${crypto.randomUUID()}`;
    await fs.mkdir(temporaryRoot);
    const root = await fs.realpath(temporaryRoot);
    await fs.mkdir(root + '/.fino');
    const write = (path: string, value: string) =>
      fs.writeFile(path, new TextEncoder().encode(value));
    await write(root + '/pkg.ts', 'export const marker = true;');
    await write(
      root + '/.fino/package-map.json',
      JSON.stringify({
        root,
        rootDependencies: { pkg: 'pkg@1' },
        packages: { 'pkg@1': { dir: '.', entrypoints: { '.': 'pkg.ts' }, dependencies: {} } },
      }),
    );
    try {
      for (const dynamic of [false, true]) {
        const code = dynamic ? "await import('pkg');" : "import 'pkg';";
        await Realm.fromSource(code, { root, specifier: root + '/entry.ts' }).run();
        for (const pattern of ['pkg', new URL('file://' + root + '/pkg.ts').href]) {
          const realm = Realm.fromSource(code, {
            root,
            specifier: root + '/entry.ts',
            overrides: new ImportMap([{ pattern, directive: 'block' }]),
          });
          t.ok((await rejection(realm)).includes('blocked'), `${pattern} is denied`);
        }
      }
    } finally {
      await fs.unlink(root + '/pkg.ts');
      await fs.unlink(root + '/.fino/package-map.json');
      await fs.rmdir(root + '/.fino');
      await fs.rmdir(root);
    }
  });
  it('preserves public builtin composition and allowed file imports', async (t) => {
    await Realm.fromSource("import 'fino:realm'; import './enforcement-target.ts';", {
      specifier: entry,
    }).run();
    t.ok(true);
  });
});

// Probes resolve and import of each specifier from a source entry; every
// outcome is the resolved URL, 'imported', or the error message.
const RESOLUTION_PROBE = `
  export default async function (specs) {
    const out = {};
    for (const spec of specs) {
      try { out['resolve ' + spec] = import.meta.resolve(spec); }
      catch (error) { out['resolve ' + spec] = error.message; }
      try { await import(spec); out['import ' + spec] = 'imported'; }
      catch (error) { out['import ' + spec] = error.message; }
    }
    return out;
  }`;

async function probeResolution(
  specs: string[],
  overrides?: ImportMap,
): Promise<Record<string, string>> {
  using realm = Realm.fromSource<(specs: string[]) => Promise<Record<string, string>>>(
    RESOLUTION_PROBE,
    { specifier: 'file:///virtual-probe.ts', ...(overrides ? { overrides } : {}) },
  );
  return await realm.call(specs);
}

/** A temp tree with `secret/present.ts` and a symlink alias `link` -> `secret`. */
async function aliasTree(fs: DiskFileSystem): Promise<{ root: string; cleanup(): Promise<void> }> {
  const root = `${await fs.realpath('/tmp')}/fino-import-oracle-${crypto.randomUUID()}`;
  await fs.mkdir(root);
  await fs.mkdir(`${root}/secret`);
  await fs.writeFile(`${root}/secret/present.ts`, new TextEncoder().encode('export {};'));
  await fs.symlink(`${root}/secret`, `${root}/link`);
  return {
    root,
    async cleanup() {
      await fs.unlink(`${root}/link`);
      await fs.unlink(`${root}/secret/present.ts`);
      await fs.rmdir(`${root}/secret`);
      await fs.rmdir(root);
    },
  };
}

/** Assert every probe outcome is the refusal naming that specifier. */
function assertRefused(
  t: { equal(actual: unknown, expected: unknown, message?: string): void },
  result: Record<string, string>,
  specs: string[],
): void {
  for (const spec of specs) {
    const refusal = `Import of '${spec}' is blocked in this Realm`;
    t.equal(result['resolve ' + spec], refusal, `resolve ${spec}`);
    t.equal(result['import ' + spec], refusal, `import ${spec}`);
  }
}

describe('Import resolution does not disclose blocked host paths', () => {
  it('refuses existing and missing paths alike in a deny-all Realm', async (t) => {
    const fs = new DiskFileSystem();
    const tree = await aliasTree(fs);
    try {
      const specs = [
        `${tree.root}/secret/present.ts`,
        `${tree.root}/secret/absent.ts`,
        `file://${tree.root}/secret/present.ts`,
        `file://${tree.root}/secret/absent.ts`,
      ];
      assertRefused(t, await probeResolution(specs, ImportMap.deny([])), specs);
    } finally {
      await tree.cleanup();
    }
  });

  it('refuses a missing file under a blocked directory reached through a symlink', async (t) => {
    const fs = new DiskFileSystem();
    const tree = await aliasTree(fs);
    try {
      const specs = [`${tree.root}/link/present.ts`, `${tree.root}/link/absent.ts`];
      const overrides = ImportMap.inherit([
        { pattern: `file://${tree.root}/secret/*`, directive: 'block' },
      ]);
      assertRefused(t, await probeResolution(specs, overrides), specs);
    } finally {
      await tree.cleanup();
    }
  });

  it('checks the lexical target before following a file URL alias', async (t) => {
    const fs = new DiskFileSystem();
    const tree = await aliasTree(fs);
    try {
      const specs = [`file://${tree.root}/link/present.ts`, `file://${tree.root}/link/absent.ts`];
      const overrides = ImportMap.inherit([{ pattern: `${tree.root}/link/*`, directive: 'block' }]);
      assertRefused(t, await probeResolution(specs, overrides), specs);
    } finally {
      await tree.cleanup();
    }
  });

  it('keeps ordinary resolution unchanged without a blocking rule', async (t) => {
    const fs = new DiskFileSystem();
    const tree = await aliasTree(fs);
    try {
      const present = `file://${tree.root}/secret/present.ts`;
      const result = await probeResolution([
        `${tree.root}/link/present.ts`,
        `${tree.root}/link/present`,
        `${tree.root}/link/absent.ts`,
      ]);
      t.equal(result[`resolve ${tree.root}/link/present.ts`], present, 'symlinks canonicalize');
      t.equal(result[`resolve ${tree.root}/link/present`], present, 'extensions are probed');
      t.equal(result[`import ${tree.root}/link/present.ts`], 'imported');
      t.equal(
        result[`resolve ${tree.root}/link/absent.ts`],
        `Cannot resolve '${tree.root}/link/absent.ts': No such file or directory`,
      );
      t.equal(
        result[`import ${tree.root}/link/absent.ts`],
        `Cannot resolve module '${tree.root}/link/absent.ts': No such file or directory`,
      );
    } finally {
      await tree.cleanup();
    }
  });
});
