/**
 * Module resolution must not reveal whether a host path a Realm may not import
 * exists. Every case compares an existing and a missing target (or proves that
 * no guest code observes resolution) and must give the same answer for both.
 */
import { describe, it } from 'fino:test/test';
import { Realm, ImportMap } from 'fino:realm';
import { DiskFileSystem } from 'fino:file';
import { os } from 'fino:process';
import { importDirective } from 'internal:loader-hooks';
import { mintEntryToken } from 'internal:realm-native';
import { normaliseRules } from 'internal:realm/entry-authority';

const encoder = new TextEncoder();

/**
 * A host tree outside any Realm's grant:
 *
 *   allowed/ok.ts, allowed/.ts, allowed/dirmod.ts/ (a directory),
 *   allowed/noread/ (mode 0o111), allowed/sym -> secret/present.ts,
 *   allowed/dsym -> secret/absent.ts (dangling), secret/present.ts,
 *   secret/presentdir/, secret/escape-link -> ../allowed/ok.ts,
 *   allowed/notdir -> ok.ts/../ok.ts, link -> secret, and a package map with
 *   pkg-present -> secret/present.ts and pkg-absent -> secret/absent.ts.
 */
async function hostTree(fs: DiskFileSystem): Promise<{ root: string; cleanup(): Promise<void> }> {
  const root = `${await fs.realpath('/tmp')}/fino-import-oracles-${crypto.randomUUID()}`;
  const write = (path: string, text: string) => fs.writeFile(path, encoder.encode(text));
  for (const dir of [
    '',
    '/allowed',
    '/allowed/dirmod.ts',
    '/allowed/very-long-subdir-name',
    '/secret',
    '/secret/presentdir',
    '/.fino',
  ]) {
    await fs.mkdir(root + dir);
  }
  await fs.mkdir(`${root}/allowed/noread`, 0o711);
  await fs.chmod(`${root}/allowed/noread`, 0o111);
  await write(`${root}/allowed/ok.ts`, 'export default () => "ok";');
  await write(`${root}/allowed/.ts`, 'export default () => "dot";');
  await write(`${root}/secret/present.ts`, 'export default () => "escaped";');
  await fs.symlink(`${root}/secret/present.ts`, `${root}/allowed/sym`);
  await fs.symlink(`${root}/secret/absent.ts`, `${root}/allowed/dsym`);
  await fs.symlink(`${root}/secret`, `${root}/link`);
  await fs.symlink(`${root}/secret`, `${root}/alias`);
  await fs.symlink(`${root}/allowed`, `${root}/shadow-dir-link`);
  await fs.symlink(`${root}/shadow-dir-link`, `${root}/link-to-shadow`);
  await fs.symlink('../allowed/ok.ts', `${root}/secret/escape-link`);
  await fs.symlink('ok.ts/../ok.ts', `${root}/allowed/notdir`);
  await fs.symlink(
    'missing/../../../secret/absent.ts',
    `${root}/allowed/very-long-subdir-name/dangling-up`,
  );
  await write(
    `${root}/.fino/package-map.json`,
    JSON.stringify({
      root,
      rootDependencies: { 'pkg-present': 'present@1', 'pkg-absent': 'absent@1' },
      packages: {
        'present@1': { dir: 'secret', entrypoints: { '.': 'present.ts' }, dependencies: {} },
        'absent@1': { dir: 'secret', entrypoints: { '.': 'absent.ts' }, dependencies: {} },
      },
    }),
  );
  return {
    root,
    async cleanup() {
      await fs.chmod(`${root}/allowed/noread`, 0o755);
      for (const link of [
        '/allowed/sym',
        '/allowed/dsym',
        '/allowed/notdir',
        '/allowed/very-long-subdir-name/dangling-up',
        '/secret/escape-link',
        '/link',
        '/alias',
        '/shadow-dir-link',
        '/link-to-shadow',
      ])
        await fs.unlink(root + link);
      for (const file of [
        '/allowed/ok.ts',
        '/allowed/.ts',
        '/secret/present.ts',
        '/.fino/package-map.json',
      ]) {
        await fs.unlink(root + file);
      }
      for (const dir of [
        '/allowed/noread',
        '/allowed/dirmod.ts',
        '/allowed/very-long-subdir-name',
        '/allowed',
        '/secret/presentdir',
        '/secret',
        '/.fino',
        '',
      ]) {
        await fs.rmdir(root + dir);
      }
    },
  };
}

async function withTree(run: (root: string) => Promise<void>): Promise<void> {
  const fs = new DiskFileSystem();
  const tree = await hostTree(fs);
  try {
    await run(tree.root);
  } finally {
    await tree.cleanup();
  }
}

/** Rules that block the secret directory (path form) and allow everything else. */
function blockSecret(root: string, extra: { pattern: string; directive: never }[] = []): ImportMap {
  return ImportMap.inherit([{ pattern: `${root}/secret/*`, directive: 'block' }, ...extra]);
}

// Resolves and imports each specifier; outcomes are the URL, 'imported', or the
// error message.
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

async function probe(
  root: string,
  specs: string[],
  overrides: ImportMap,
): Promise<Record<string, string>> {
  using realm = Realm.fromSource<(specs: string[]) => Promise<Record<string, string>>>(
    RESOLUTION_PROBE,
    { root, specifier: `${root}/probe.ts`, overrides },
  );
  return await realm.call(specs);
}

type Assert = { equal(actual: unknown, expected: unknown, message?: string): void };

function assertOutcome(t: Assert, result: Record<string, string>, spec: string, expected: string) {
  t.equal(result['resolve ' + spec], expected, `resolve ${JSON.stringify(spec)}`);
  t.equal(result['import ' + spec], expected, `import ${JSON.stringify(spec)}`);
}

/**
 * Assert that each `present` specifier and its `absent` twin give the same
 * outcome (with the name swapped back), and that neither resolves.
 */
function assertUniform(t: Assert, result: Record<string, string>, specs: string[]): void {
  for (const spec of specs) {
    if (!spec.includes('/present')) continue;
    const twin = spec.replace('/present', '/absent');
    for (const op of ['resolve ', 'import ']) {
      const present = result[op + spec]!;
      t.equal(result[op + twin]!.replace(twin, spec), present, `${op}${JSON.stringify(spec)}`);
      t.equal(present.startsWith('file://') || present === 'imported', false, 'not resolved');
    }
  }
}

const refusal = (spec: string) => `Import of '${spec}' is blocked in this Realm`;

describe('Import resolution existence oracles', () => {
  it('rejects NUL bytes instead of probing the truncated prefix', async (t) => {
    await withTree(async (root) => {
      const specs = ['present', 'absent'].flatMap((name) => [
        `${root}/secret/${name}.ts\0/../../allowed/ok.ts`,
        `file://${root}/secret/${name}.ts%00/../../allowed/ok.ts`,
      ]);
      const result = await probe(root, specs, blockSecret(root));
      assertUniform(t, result, specs);
    });
  });

  it('resolves .. lexically instead of walking blocked directories', async (t) => {
    await withTree(async (root) => {
      const specs = [
        `${root}/allowed/../secret/presentdir/../../allowed/ok.ts`,
        `${root}/allowed/../secret/absentdir/../../allowed/ok.ts`,
      ];
      const result = await probe(root, specs, blockSecret(root));
      for (const spec of specs) {
        t.equal(result['resolve ' + spec], `file://${root}/allowed/ok.ts`, spec);
        t.equal(result['import ' + spec], 'imported', spec);
      }
    });
  });

  it('refuses package-map targets before probing them', async (t) => {
    await withTree(async (root) => {
      const result = await probe(root, ['pkg-present', 'pkg-absent'], blockSecret(root));
      assertOutcome(t, result, 'pkg-present', refusal('pkg-present'));
      assertOutcome(t, result, 'pkg-absent', refusal('pkg-absent'));
    });
  });

  it('resolves rule-routed specifiers without the filesystem', async (t) => {
    await withTree(async (root) => {
      const result = await probe(
        root,
        ['virtual-pkg'],
        blockSecret(root, [
          {
            pattern: 'virtual-pkg',
            directive: { type: 'source', code: 'export {};', source_map: '' } as never,
          },
        ]),
      );
      t.equal(result['resolve virtual-pkg'], 'virtual-pkg');
      t.equal(result['import virtual-pkg'], 'imported');
    });
  });

  it('follows dangling symlinks to where their target would be', async (t) => {
    await withTree(async (root) => {
      const specs = [`${root}/allowed/sym`, `${root}/allowed/dsym`];
      const result = await probe(root, specs, blockSecret(root));
      for (const spec of specs) assertOutcome(t, result, spec, refusal(spec));
    });
  });

  it('refuses walks that pass through a blocked directory', async (t) => {
    await withTree(async (root) => {
      // Each spelling is allowed lexically, but reaching its target means
      // entering secret/ through a symlink, so present and absent alike are
      // refused before anything inside secret/ is examined.
      const specs = [`${root}/link/escape-link`, `${root}/link/absent-link`];
      const result = await probe(root, specs, blockSecret(root));
      for (const spec of specs) assertOutcome(t, result, spec, refusal(spec));
    });
  });

  it('refuses walks through a blocked directory spelled in another case', async (t) => {
    await withTree(async (root) => {
      const fs = new DiskFileSystem();
      let insensitive = false;
      try {
        await fs.lstat(`${root}/SECRET`);
        insensitive = true;
      } catch {
        // case-sensitive volume
      }
      if (!insensitive) {
        t.ok(true, 'case-sensitive volume: SECRET is not secret');
        return;
      }
      const specs = [`${root}/SECRET/escape-link`, `${root}/SECRET/absent-link`];
      const result = await probe(root, specs, blockSecret(root));
      for (const spec of specs) assertOutcome(t, result, spec, refusal(spec));
    });
  });

  it('refuses extensionless imports matching an exact block under a symlinked directory', async (t) => {
    await withTree(async (root) => {
      const specs = [`${root}/alias/present`, `${root}/alias/absent`];
      const overrides = ImportMap.inherit([
        { pattern: `${root}/alias/present.ts`, directive: 'block' },
        { pattern: `${root}/alias/absent.ts`, directive: 'block' },
      ]);
      const result = await probe(root, specs, overrides);
      for (const spec of specs) assertOutcome(t, result, spec, refusal(spec));
      // Also verify child Realm entries (scheduled & process) cannot bypass via extension probing.
      const modes = os === 'linux' ? ['scheduled', 'process', 'sandbox'] : ['scheduled', 'process'];
      for (const mode of modes) {
        using spawner = Realm.fromSource<
          (entries: string[], mode: string, denyChild?: boolean) => Promise<string[]>
        >(SPAWN_PROBE, { root, specifier: `${root}/spawner.ts`, overrides });
        const entryResults = await spawner.call(specs, mode);
        t.equal(
          entryResults[1]!.replace(specs[1]!, specs[0]!),
          entryResults[0],
          `${mode}: present and absent extensionless symlink entries match`,
        );
        for (let i = 0; i < specs.length; i++) {
          t.ok(entryResults[i]!.includes(entryRefusal(specs[i]!)), `${mode}: ${entryResults[i]}`);
        }
      }
    });
  });

  it('enforces case-folded blocks naming a symlinked directory (including /tmp on macOS)', async (t) => {
    await withTree(async (root) => {
      const fs = new DiskFileSystem();
      let insensitive = false;
      try {
        await fs.lstat(`${root}/SECRET/PRESENT.TS`);
        insensitive = true;
      } catch {
        // case-sensitive volume
      }
      if (!insensitive) {
        t.ok(true, 'case-sensitive volume: uppercase spellings are distinct');
        return;
      }
      const targets: Array<{ blockPattern: string; specs: string[] }> = [
        {
          blockPattern: `${root}/alias/*`,
          specs: [`${root}/ALIAS/present.ts`, `${root}/ALIAS/absent.ts`],
        },
      ];
      if (root.startsWith('/private/tmp/')) {
        const tmpRoot = root.slice('/private'.length);
        targets.push({
          blockPattern: `${tmpRoot}/secret/*`,
          specs: [`${tmpRoot}/SECRET/present.ts`, `${tmpRoot}/SECRET/absent.ts`],
        });
      }
      for (const { blockPattern, specs } of targets) {
        const overrides = ImportMap.inherit([{ pattern: blockPattern, directive: 'block' }]);
        const result = await probe(root, specs, overrides);
        for (const spec of specs) assertOutcome(t, result, spec, refusal(spec));
        for (const mode of ['scheduled', 'process']) {
          using spawner = Realm.fromSource<
            (entries: string[], mode: string, denyChild?: boolean) => Promise<string[]>
          >(SPAWN_PROBE, { root, specifier: `${root}/spawner.ts`, overrides });
          const entryResults = await spawner.call(specs, mode);
          t.equal(
            entryResults[1]!.replace(specs[1]!, specs[0]!),
            entryResults[0],
            `${mode} ${blockPattern}: present and absent entries match`,
          );
          for (let i = 0; i < specs.length; i++) {
            t.ok(
              entryResults[i]!.includes(entryRefusal(specs[i]!)),
              `${mode} ${blockPattern}: ${entryResults[i]}`,
            );
          }
        }
      }
    });
  });

  it('keeps a directory subtree blocked when an intermediate allow rule is re-blocked', async (t) => {
    await withTree(async (root) => {
      const overrides = ImportMap.inherit([
        { pattern: `${root}/shadow-dir-link/*`, directive: 'block' },
        { pattern: `${root}/shadow-dir-link/sub/*`, directive: 'inherit' },
        { pattern: `${root}/shadow-dir-link/sub/*`, directive: 'block' },
      ]);
      const specs = [`${root}/link-to-shadow/ok.ts`, `${root}/link-to-shadow/absent.ts`];
      const result = await probe(root, specs, overrides);
      for (const spec of specs) assertOutcome(t, result, spec, refusal(spec));
    });
  });

  it('checks expanded symlink targets against lexical blocks naming symlinked directories', async (t) => {
    await withTree(async (root) => {
      const fs = new DiskFileSystem();
      await fs.mkdir(`${root}/real`);
      await fs.mkdir(`${root}/real/secret`);
      await fs.writeFile(
        `${root}/real/secret/present.ts`,
        encoder.encode('export default () => "escaped";'),
      );
      await fs.symlink(`${root}/real`, `${root}/outer`);
      await fs.symlink('../outer/secret/present.ts', `${root}/allowed/indirect-outer-present`);
      await fs.symlink('../outer/secret/absent.ts', `${root}/allowed/indirect-outer-absent`);
      await fs.symlink('../alias/present.ts', `${root}/allowed/indirect-alias-present`);
      await fs.symlink('../alias/absent.ts', `${root}/allowed/indirect-alias-absent`);
      const tmpRoot = root.startsWith('/private/tmp/') ? root.slice('/private'.length) : null;
      if (tmpRoot !== null) {
        await fs.symlink(`${tmpRoot}/secret/present.ts`, `${root}/allowed/indirect-tmp-present`);
        await fs.symlink(`${tmpRoot}/secret/absent.ts`, `${root}/allowed/indirect-tmp-absent`);
      }
      try {
        const cases: Array<{ name: string; overrides: ImportMap; specs: [string, string] }> = [
          {
            name: 'relative indirect -> ../outer/secret/*',
            overrides: ImportMap.inherit([
              { pattern: `${root}/outer/secret/*`, directive: 'block' },
            ]),
            specs: [
              `${root}/allowed/indirect-outer-present`,
              `${root}/allowed/indirect-outer-absent`,
            ],
          },
          {
            name: 'relative indirect -> ../alias/present.ts',
            overrides: ImportMap.inherit([
              { pattern: `${root}/alias/present.ts`, directive: 'block' },
              { pattern: `${root}/alias/absent.ts`, directive: 'block' },
            ]),
            specs: [
              `${root}/allowed/indirect-alias-present`,
              `${root}/allowed/indirect-alias-absent`,
            ],
          },
        ];
        if (tmpRoot !== null) {
          cases.push({
            name: 'absolute indirect -> /tmp/<dir>/secret/*',
            overrides: ImportMap.inherit([{ pattern: `${tmpRoot}/secret/*`, directive: 'block' }]),
            specs: [`${root}/allowed/indirect-tmp-present`, `${root}/allowed/indirect-tmp-absent`],
          });
        }
        const modes =
          os === 'linux' ? ['scheduled', 'process', 'sandbox'] : ['scheduled', 'process'];
        for (const { name, overrides, specs } of cases) {
          const result = await probe(root, specs, overrides);
          for (const spec of specs) assertOutcome(t, result, spec, refusal(spec));
          for (const mode of modes) {
            using spawner = Realm.fromSource<
              (entries: string[], mode: string, denyChild?: boolean) => Promise<string[]>
            >(SPAWN_PROBE, { root, specifier: `${root}/spawner.ts`, overrides });
            const entryResults = await spawner.call(specs, mode);
            t.equal(
              entryResults[1]!.replace(specs[1], specs[0]),
              entryResults[0],
              `${name} (${mode}): present and absent entries match`,
            );
            for (let i = 0; i < specs.length; i++) {
              t.ok(
                entryResults[i]!.includes(entryRefusal(specs[i]!)),
                `${name} (${mode}): ${entryResults[i]}`,
              );
            }
          }
        }
      } finally {
        if (tmpRoot !== null) {
          await fs.unlink(`${root}/allowed/indirect-tmp-present`);
          await fs.unlink(`${root}/allowed/indirect-tmp-absent`);
        }
        await fs.unlink(`${root}/allowed/indirect-alias-present`);
        await fs.unlink(`${root}/allowed/indirect-alias-absent`);
        await fs.unlink(`${root}/allowed/indirect-outer-present`);
        await fs.unlink(`${root}/allowed/indirect-outer-absent`);
        await fs.unlink(`${root}/outer`);
        await fs.unlink(`${root}/real/secret/present.ts`);
        await fs.rmdir(`${root}/real/secret`);
        await fs.rmdir(`${root}/real`);
      }
    });
  });

  it('fails safe to case-insensitive matching on macOS when pathconf returns -1', async (t) => {
    if (os !== 'darwin') {
      t.ok(true, 'macOS-only pathconf(_PC_CASE_SENSITIVE) behavior');
      return;
    }
    await withTree(async (root) => {
      const replacement = `${root}/fake-io-loader.ts`;
      const specifier = `${root}/pathconf-probe.ts`;
      const fakeIoLoader = `
        import { dlopen } from 'fino:ffi';
        const real = dlopen('/usr/lib/libSystem.B.dylib', {
          lstat: { parameters: ['buffer', 'buffer'], result: 'i32' },
          readlink: { parameters: ['buffer', 'buffer', 'usize'], result: 'isize' },
          realpath: { parameters: ['buffer', 'buffer'], result: 'pointer' },
        });
        export const lib = {
          symbols: {
            lstat: real.symbols.lstat,
            readlink: real.symbols.readlink,
            realpath: real.symbols.realpath,
            pathconf() { return -1n; },
          },
        };
      `;
      const overrides = ImportMap.inherit([
        { pattern: 'internal:io/loader', directive: { type: 'remap', target: replacement } },
        { pattern: replacement, directive: { type: 'source', code: fakeIoLoader, source_map: '' } },
        { pattern: `${root}/secret/present.ts`, directive: 'block' },
        { pattern: `${root}/secret/absent.ts`, directive: 'block' },
      ]);
      using realm = Realm.fromSource<(specs: string[]) => Promise<Record<string, string>>>(
        RESOLUTION_PROBE,
        {
          root,
          specifier,
          entryToken: mintEntryToken('test-rules', specifier, normaliseRules(overrides.toRules())),
        },
      );
      const specs = [`${root}/secret/PRESENT.TS`, `${root}/secret/ABSENT.TS`];
      const result = await realm.call(specs);
      for (const spec of specs) assertOutcome(t, result, spec, refusal(spec));
    });
  });

  it('checks all prefixes after .. in a dangling symlink target', async (t) => {
    await withTree(async (root) => {
      const spec = `${root}/allowed/very-long-subdir-name/dangling-up`;
      const result = await probe(root, [spec], blockSecret(root));
      assertOutcome(t, result, spec, refusal(spec));
    });
  });

  it('treats .. after a file in a symlink target as missing', async (t) => {
    await withTree(async (root) => {
      const spec = `${root}/allowed/notdir`;
      const result = await probe(root, [spec], ImportMap.inherit([]));
      t.equal(result['resolve ' + spec], `Cannot resolve '${spec}': No such file or directory`);
      t.equal(
        result['import ' + spec],
        `Cannot resolve module '${spec}': No such file or directory`,
      );
    });
  });

  it('resolves only regular files, never devices', async (t) => {
    await withTree(async (root) => {
      const spec = '/dev/null';
      const result = await probe(root, [spec], ImportMap.inherit([]));
      t.equal(result['resolve ' + spec], `Cannot resolve '${spec}': No such file or directory`);
      t.equal(
        result['import ' + spec],
        `Cannot resolve module '${spec}': No such file or directory`,
      );
    });
  });

  it('applies a file://localhost prefix pattern to every path', async (t) => {
    await withTree(async (root) => {
      const spec = `${root}/allowed/ok.ts`;
      const result = await probe(
        root,
        [spec],
        ImportMap.inherit([{ pattern: 'file://localhost*', directive: 'block' }]),
      );
      assertOutcome(t, result, spec, refusal(spec));
    });
  });

  it('never resolves a directory as a module', async (t) => {
    await withTree(async (root) => {
      const fs = new DiskFileSystem();
      const specs = [`${root}/allowed/dirmod`, `${root}/allowed/`, `${root}/link/presentdir`];
      let unreadableIsReadable = true;
      try {
        await fs.readdir(`${root}/allowed/noread`);
      } catch {
        unreadableIsReadable = false;
      }
      // Privileged users read any directory, so only probe it when it is unreadable.
      if (!unreadableIsReadable) specs.push(`${root}/allowed/noread`);
      const result = await probe(root, specs, ImportMap.inherit([]));
      for (const spec of specs) {
        t.equal(
          result['resolve ' + spec],
          `Cannot resolve '${spec}': No such file or directory`,
          `resolve ${spec}`,
        );
        t.equal(
          result['import ' + spec],
          `Cannot resolve module '${spec}': No such file or directory`,
          `import ${spec}`,
        );
      }
    });
  });

  it('matches names case-insensitively on a case-insensitive volume', async (t) => {
    await withTree(async (root) => {
      const fs = new DiskFileSystem();
      let insensitive = false;
      try {
        await fs.lstat(`${root}/SECRET/PRESENT.TS`);
        insensitive = true;
      } catch {
        // case-sensitive volume
      }
      if (!insensitive) {
        t.ok(true, 'case-sensitive volume: names already compare exactly');
        return;
      }
      const specs = [`${root}/secret/PRESENT.TS`, `${root}/secret/ABSENT.TS`];
      const result = await probe(
        root,
        specs,
        ImportMap.inherit([
          { pattern: `${root}/secret/present.ts`, directive: 'block' },
          { pattern: `${root}/secret/absent.ts`, directive: 'block' },
        ]),
      );
      for (const spec of specs) assertOutcome(t, result, spec, refusal(spec));
    });
  });

  it('runs no guest-replaceable builtin while resolving', async (t) => {
    await withTree(async (root) => {
      using realm = Realm.fromSource<
        (specs: string[]) => Promise<{ calls: number; names: string }>
      >(
        `export default async function (specs) {
           const calls = [];
           const restore = [];
           const patch = (owner, name) => {
             const original = owner[name];
             restore[restore.length] = () => { owner[name] = original; };
             owner[name] = function (...args) {
               calls[calls.length] = String(name);
               return original.apply(this, args);
             };
           };
           const strings = ['slice', 'startsWith', 'endsWith', 'indexOf', 'lastIndexOf',
             'charCodeAt', 'split', 'replace', 'toUpperCase', 'toLowerCase', 'padStart'];
           for (let i = 0; i < strings.length; i++) patch(String.prototype, strings[i]);
           patch(String, 'fromCharCode');
           const typed = Object.getPrototypeOf(Uint8Array.prototype);
           patch(typed, 'subarray');
           patch(typed, 'set');
           patch(Array.prototype, 'push');
           patch(Array.prototype, Symbol.iterator);
           patch(Number.prototype, 'toString');
           patch(globalThis, 'decodeURIComponent');
           const pending = [];
           try {
             for (let i = 0; i < specs.length; i++) {
               try { import.meta.resolve(specs[i]); } catch {}
               const promise = import(specs[i]);
               promise.catch(() => {});
               pending[pending.length] = promise;
             }
           } finally {
             for (let i = 0; i < restore.length; i++) restore[i]();
           }
           await Promise.allSettled(pending);
           return { calls: calls.length, names: calls.join(',') };
         }`,
        { root, specifier: `${root}/probe.ts`, overrides: blockSecret(root) },
      );
      const result = await realm.call([
        `${root}/secret/present.ts`,
        `${root}/secret/absent.ts`,
        `${root}/link/present.ts`,
        `${root}/link/absent.ts`,
        `file://${root}/allowed/sym`,
        `${root}/allowed/ok`,
        './allowed/missing',
      ]);
      t.equal(result.calls, 0, `guest builtins observed resolution: ${result.names}`);
    });
  });

  it('import.meta.resolve resists aggressive prototype and global tampering', async (t) => {
    await withTree(async (root) => {
      using realm = Realm.fromSource<
        (root: string) => Promise<{
          allowed: string;
          builtin: string;
          routed: string;
          blockedPresent: string;
          blockedAbsent: string;
          blockedIsRealError: boolean;
        }>
      >(
        `export default async function (root) {
           const RealError = Error;
           const restore = [];
           const patch = (owner, name, value) => {
             const descriptor = Object.getOwnPropertyDescriptor(owner, name);
             restore[restore.length] = () => {
               if (descriptor) Object.defineProperty(owner, name, descriptor);
               else delete owner[name];
             };
             Object.defineProperty(owner, name, { configurable: true, writable: true, value });
           };
           const hijack = () => { throw new RealError('HIJACKED'); };
           patch(Function.prototype, 'call', hijack);
           for (const name of ['startsWith', 'endsWith', 'slice', 'indexOf', 'lastIndexOf', 'charCodeAt']) {
             patch(String.prototype, name, hijack);
           }
           patch(String, 'fromCharCode', hijack);
           patch(globalThis, 'String', hijack);
           patch(globalThis, 'Number', hijack);
           patch(globalThis, 'Error', hijack);
           patch(globalThis, 'Uint8Array', hijack);
           patch(globalThis, 'ArrayBuffer', hijack);
           patch(globalThis, 'decodeURIComponent', hijack);
           for (const key of ['path', 'kind', 'folded']) {
             const prev = Object.getOwnPropertyDescriptor(Object.prototype, key);
             restore[restore.length] = () => {
               if (prev) Object.defineProperty(Object.prototype, key, prev);
               else delete Object.prototype[key];
             };
             Object.defineProperty(Object.prototype, key, {
               configurable: true,
               get: hijack,
               set: hijack,
             });
           }
           let allowed = '';
           let builtin = '';
           let routed = '';
           let blockedPresent = '';
           let blockedAbsent = '';
           let blockedIsRealError = false;
           try {
             allowed = import.meta.resolve('./allowed/ok');
             builtin = import.meta.resolve('fino:path');
             routed = import.meta.resolve('virtual-pkg');
             try {
               import.meta.resolve(root + '/secret/present.ts');
             } catch (err) {
               blockedPresent = err.message;
               blockedIsRealError = err instanceof RealError;
             }
             try {
               import.meta.resolve(root + '/secret/absent.ts');
             } catch (err) {
               blockedAbsent = err.message;
             }
           } finally {
             for (let i = restore.length - 1; i >= 0; i--) restore[i]();
           }
           return { allowed, builtin, routed, blockedPresent, blockedAbsent, blockedIsRealError };
         }`,
        {
          root,
          specifier: `${root}/probe.ts`,
          overrides: blockSecret(root, [
            {
              pattern: 'virtual-pkg',
              directive: { type: 'source', code: 'export {};', source_map: '' } as never,
            },
          ]),
        },
      );
      const result = await realm.call(root);
      t.equal(result.allowed, `file://${root}/allowed/ok.ts`, 'allowed target still resolves');
      t.equal(result.builtin, 'fino:path', 'builtin specifier still returns itself');
      t.equal(result.routed, 'virtual-pkg', 'rule-routed specifier still returns itself');
      t.equal(result.blockedPresent, refusal(`${root}/secret/present.ts`));
      t.equal(result.blockedAbsent, refusal(`${root}/secret/absent.ts`));
      t.equal(result.blockedIsRealError, true, 'refusal uses primordial Error constructor');
    });
  });

  it('propagates JavaScript toString conversion exceptions from importDirective', (t) => {
    const fromBomb = {
      toString() {
        throw new Error('from-boom');
      },
    };
    const targetBomb = {
      toString() {
        throw new Error('target-boom');
      },
    };
    t.throws(
      () => importDirective(fromBomb as never, '/etc/hosts', false, false),
      /from-boom/,
      'from.toString() exception propagates',
    );
    t.throws(
      () => importDirective(Symbol('from') as never, '/etc/hosts', false, false),
      TypeError,
      'Symbol from throws TypeError',
    );
    t.throws(
      () => importDirective(null, targetBomb as never, false, false),
      /target-boom/,
      'target.toString() exception propagates',
    );
    t.throws(
      () => importDirective(null, Symbol('target') as never, false, false),
      TypeError,
      'Symbol target throws TypeError',
    );
  });
});

const entryRefusal = (entry: string) => `Realm entry '${entry}' is blocked for the Realm's creator`;

// A Realm granted fino:realm tries to start a child on each entry.
const SPAWN_PROBE = `
  import { Realm, ImportMap } from 'fino:realm';
  async function spawn(entry, mode, denyChild) {
    const overrides = denyChild ? ImportMap.deny([]) : undefined;
    const options =
      mode === 'process' ? { entry, process: true, overrides }
      : mode === 'sandbox' ? { entry, sandbox: { mode: 'strict' }, overrides }
      : { entry, overrides };
    try {
      const realm = new Realm(options);
      try {
        return String(await realm.call());
      } finally {
        realm[Symbol.dispose]();
      }
    } catch (error) {
      return error.message;
    }
  }
  export default async function (entries, mode, denyChild = false) {
    const out = [];
    for (const entry of entries) out.push(await spawn(entry, mode, denyChild));
    return out;
  }`;

// A Realm granted fino:sim tries to run simulate() on each entry.
const SIM_ENTRY_PROBE = `
  import { simulate } from 'fino:sim';
  export default async function (entries) {
    const out = [];
    for (const entry of entries) {
      try {
        const result = await simulate({ entry });
        out.push(String(result.value));
      } catch (error) {
        out.push(error.message);
      }
    }
    return out;
  }`;

describe('Realm entry authorization', () => {
  const modes = os === 'linux' ? ['scheduled', 'process', 'sandbox'] : ['scheduled', 'process'];
  for (const mode of modes) {
    it(`refuses a ${mode} child entry its parent may not import`, async (t) => {
      await withTree(async (root) => {
        using realm = Realm.fromSource<
          (entries: string[], mode: string, denyChild?: boolean) => Promise<string[]>
        >(SPAWN_PROBE, {
          root,
          specifier: `${root}/spawner.ts`,
          overrides: ImportMap.deny([{ pattern: 'fino:realm', directive: 'inherit' }]),
        });
        const entries = [`${root}/secret/present.ts`, `${root}/secret/absent.ts`];
        const results = await realm.call(entries, mode);
        // Process/sandbox Realms serialize the child's full error string
        // (`Error: <msg>\n    at ...`); verify exact uniformity and refusal.
        t.equal(
          results[1]!.replace(entries[1]!, entries[0]!),
          results[0],
          `${mode}: present and absent produce identical errors`,
        );
        for (let i = 0; i < entries.length; i++) {
          t.ok(results[i]!.includes(entryRefusal(entries[i]!)), `${mode}: ${results[i]}`);
        }
      });
    });

    it(`leaves no existence oracle on symlinked blocked ${mode} entries while allowing deny-all children on allowed entries`, async (t) => {
      await withTree(async (root) => {
        using realm = Realm.fromSource<
          (entries: string[], mode: string, denyChild?: boolean) => Promise<string[]>
        >(SPAWN_PROBE, {
          root,
          specifier: `${root}/spawner.ts`,
          overrides: blockSecret(root),
        });
        const entries = [
          `${root}/allowed/sym`,
          `${root}/allowed/dsym`,
          `${root}/link/present.ts`,
          `${root}/link/absent.ts`,
          `${root}/allowed/ok.ts`,
        ];
        const results = await realm.call(entries, mode, true);
        t.equal(
          results[1]!.replace(entries[1]!, entries[0]!),
          results[0],
          `${mode}: sym and dsym produce identical errors`,
        );
        t.equal(
          results[3]!.replace(entries[3]!, entries[2]!),
          results[2],
          `${mode}: link/present and link/absent produce identical errors`,
        );
        for (let i = 0; i < 4; i++) {
          t.ok(results[i]!.includes(entryRefusal(entries[i]!)), `${mode}: ${results[i]}`);
        }
        // A deny-all child with an allowed entry still loads under creator rules.
        t.equal(results[4], 'ok', `${mode}: deny-all child loads allowed entry`);
      });
    });
  }

  it('leaves no existence oracle on blocked simulate() entries (load_unattributed_user)', async (t) => {
    await withTree(async (root) => {
      using realm = Realm.fromSource<(entries: string[]) => Promise<string[]>>(SIM_ENTRY_PROBE, {
        root,
        specifier: `${root}/sim-spawner.ts`,
        overrides: blockSecret(root),
      });
      const entries = [
        `${root}/secret/present.ts`,
        `${root}/secret/absent.ts`,
        `${root}/allowed/sym`,
        `${root}/allowed/dsym`,
      ];
      const results = await realm.call(entries);
      t.equal(
        results[1]!.replace(entries[1]!, entries[0]!),
        results[0],
        'simulate: present and absent produce identical errors',
      );
      t.equal(
        results[3]!.replace(entries[3]!, entries[2]!),
        results[2],
        'simulate: sym and dsym produce identical errors',
      );
      for (let i = 0; i < entries.length; i++) {
        t.ok(results[i]!.includes(refusal(entries[i]!)), `simulate: ${results[i]}`);
      }
    });
  });
});

// A child Realm re-grants its parent's block in the other path spelling and
// imports the blocked module in that spelling.
const REGRANT_PROBE = `
  import { Realm, ImportMap } from 'fino:realm';
  export default async function (root, pattern, target) {
    try {
      const realm = Realm.fromSource(
        "import { default as run } from '" + target + "'; export default run;",
        {
          specifier: root + '/regrant-child.ts',
          overrides: new ImportMap([{ pattern, directive: 'inherit' }]),
        },
      );
      try {
        return String(await realm.call());
      } finally {
        realm[Symbol.dispose]();
      }
    } catch (error) {
      return error.message;
    }
  }`;

// Parent blocks lowercase `secret/*`; child inherits uppercase `SECRET/*` and
// probes both directly and via a grandchild Realm (both import and entry).
const CASE_REGRANT_PROBE = `
  import { Realm, ImportMap } from 'fino:realm';
  export default async function (root) {
    const childCode = \`
      import { Realm, ImportMap } from 'fino:realm';
      export default async function (root) {
        const specs = [root + '/SECRET/present.ts', root + '/SECRET/absent.ts'];
        const out = {};
        for (const spec of specs) {
          try { out['child resolve ' + spec] = import.meta.resolve(spec); }
          catch (e) { out['child resolve ' + spec] = e.message; }
          try { await import(spec); out['child import ' + spec] = 'imported'; }
          catch (e) { out['child import ' + spec] = e.message; }
        }
        // Grandchild inheriting child's rules (including child's uppercase Inherit).
        const grand = Realm.fromSource(\\\`
          export default async function (specs) {
            const g = {};
            for (const spec of specs) {
              try { g['grand resolve ' + spec] = import.meta.resolve(spec); }
              catch (e) { g['grand resolve ' + spec] = e.message; }
              try { await import(spec); g['grand import ' + spec] = 'imported'; }
              catch (e) { g['grand import ' + spec] = e.message; }
            }
            return g;
          }
        \\\`, {
          root,
          specifier: root + '/case-grandchild.ts',
          overrides: ImportMap.inherit([]),
        });
        try {
          Object.assign(out, await grand.call(specs));
        } finally {
          grand[Symbol.dispose]();
        }
        // Grandchild whose entry itself is the uppercase-spelled blocked file.
        for (const spec of specs) {
          try {
            const gEntry = new Realm({ entry: spec, root });
            try { out['grand entry ' + spec] = String(await gEntry.call()); }
            finally { gEntry[Symbol.dispose](); }
          } catch (e) {
            out['grand entry ' + spec] = e.message;
          }
        }
        return out;
      }
    \`;
    const child = Realm.fromSource(childCode, {
      root,
      specifier: root + '/case-child.ts',
      overrides: new ImportMap([
        { pattern: 'fino:realm', directive: 'inherit' },
        { pattern: root + '/SECRET/*', directive: 'inherit' },
      ]),
    });
    try {
      return await child.call(root);
    } finally {
      child[Symbol.dispose]();
    }
  }`;

describe('Import narrowing across path spellings', () => {
  for (const [parent, child] of [
    ['url', 'path'],
    ['path', 'url'],
  ] as const) {
    it(`keeps a ${parent}-form block when a child inherits the ${child} form`, async (t) => {
      await withTree(async (root) => {
        const spell = (form: string) =>
          form === 'url' ? `file://${root}/secret/*` : `${root}/secret/*`;
        using realm = Realm.fromSource<
          (root: string, pattern: string, target: string) => Promise<string>
        >(REGRANT_PROBE, {
          root,
          specifier: `${root}/regrant-parent.ts`,
          overrides: ImportMap.inherit([{ pattern: spell(parent), directive: 'block' }]),
        });
        const target = `${child === 'url' ? 'file://' : ''}${root}/secret/present.ts`;
        const result = await realm.call(root, spell(child), target);
        t.notEqual(result, 'escaped', 'the blocked module did not run');
        t.ok(/blocked/.test(result), `refused: ${result}`);
      });
    });
  }

  it('keeps a parent block when a child inherits the path in another letter case', async (t) => {
    await withTree(async (root) => {
      const fs = new DiskFileSystem();
      let insensitive = false;
      try {
        await fs.lstat(`${root}/SECRET/PRESENT.TS`);
        insensitive = true;
      } catch {
        // case-sensitive volume
      }
      if (!insensitive) {
        t.ok(true, 'case-sensitive volume: SECRET is distinct from secret');
        return;
      }
      using parent = Realm.fromSource<(root: string) => Promise<Record<string, string>>>(
        CASE_REGRANT_PROBE,
        {
          root,
          specifier: `${root}/case-parent.ts`,
          overrides: blockSecret(root),
        },
      );
      const result = await parent.call(root);
      for (const spec of [`${root}/SECRET/present.ts`, `${root}/SECRET/absent.ts`]) {
        t.equal(result['child resolve ' + spec], refusal(spec), `child resolve ${spec}`);
        t.equal(result['child import ' + spec], refusal(spec), `child import ${spec}`);
        t.equal(result['grand resolve ' + spec], refusal(spec), `grand resolve ${spec}`);
        t.equal(result['grand import ' + spec], refusal(spec), `grand import ${spec}`);
        t.equal(result['grand entry ' + spec], entryRefusal(spec), `grand entry ${spec}`);
      }
    });
  });
});
