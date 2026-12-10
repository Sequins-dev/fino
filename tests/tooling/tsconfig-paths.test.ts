/**
 * tsconfig builtin paths are derived from build.rs rules + js/; these tests
 * pin the derivation, cross-check it against the compiled runtime registry,
 * and fail when the committed tsconfig.paths.json drifts.
 */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { builtinSources } from 'internal:loader-hooks';
import {
  buildTsconfigPaths,
  collectJsSourcePaths,
  deriveBuiltinRegistrations,
  formatTsconfigPaths,
  parseBuiltinRules,
  resolveBuiltinSources,
} from '../../scripts/tsconfig-paths.ts';

const fs = new DiskFileSystem();
const decoder = new TextDecoder();

async function exists(path: string): Promise<boolean> {
  try {
    await fs.stat(path);
    return true;
  } catch {
    return false;
  }
}

describe('tsconfig builtin paths', () => {
  it('parses builtin rule tables from build.rs and derives specifiers', (t) => {
    const rules = parseBuiltinRules(`
      const EXCLUDED_BUILTIN_PATHS: &[&str] = &["internal/main"];
      const INTERNAL_BUILTIN_DIRS: &[&str] = &["globals/", "ui/components/"];
      const BUILTIN_SPECIFIER_OVERRIDES: &[(&str, &str)] = &[
        ("file/fs", "fino:file"),
        (
          "internal/runtime/synthetic-direct",
          "internal:synthetic-direct",
        ),
        ("ui/components/theme", "fino:ui/components/theme"),
      ];
      const BUILTIN_SPECIFIER_ALIASES: &[(&str, &str)] = &[
        ("fino:bench", "test/bench"),
      ];
    `);
    const registrations = deriveBuiltinRegistrations(
      [
        'archive',
        'context/index',
        'file/fs',
        'globals/fetch',
        'internal/main',
        'internal/objc/index',
        'internal/runtime/synthetic-direct',
        'test/bench',
        'ui/components/charts',
        'ui/components/theme',
      ],
      rules,
    );
    t.deepEqual(registrations, [
      { specifier: 'fino:archive', path: 'archive' },
      { specifier: 'fino:bench', path: 'test/bench' },
      { specifier: 'fino:context', path: 'context/index' },
      { specifier: 'fino:file', path: 'file/fs' },
      { specifier: 'fino:test/bench', path: 'test/bench' },
      { specifier: 'fino:ui/components/theme', path: 'ui/components/theme' },
      { specifier: 'internal:globals/fetch', path: 'globals/fetch' },
      { specifier: 'internal:objc', path: 'internal/objc/index' },
      { specifier: 'internal:synthetic-direct', path: 'internal/runtime/synthetic-direct' },
      { specifier: 'internal:ui/components/charts', path: 'ui/components/charts' },
    ]);
  });
  it('maps each specifier to its resolved source, sorted by specifier', (t) => {
    const file = buildTsconfigPaths(
      [
        { specifier: 'internal:b', path: 'b' },
        { specifier: 'fino:a', path: 'a' },
      ],
      (path) => (path === 'b' ? 'b.tsx' : `${path}.ts`),
    );
    t.equal(
      formatTsconfigPaths(file),
      `${JSON.stringify(
        { compilerOptions: { paths: { 'fino:a': ['./js/a.ts'], 'internal:b': ['./js/b.tsx'] } } },
        null,
        2,
      )}\n`,
    );
  });
  it('rejects duplicate specifiers and registrations without sources', (t) => {
    t.throws(
      () =>
        buildTsconfigPaths(
          [
            { specifier: 'fino:a', path: 'a' },
            { specifier: 'fino:a', path: 'other' },
          ],
          (path) => `${path}.ts`,
        ),
      /duplicate builtin registration fino:a/,
    );
    t.throws(
      () => buildTsconfigPaths([{ specifier: 'fino:gone', path: 'gone' }], () => null),
      /without sources:\n {2}fino:gone -> js\/gone/,
    );
  });
  it('matches the compiled runtime registry and committed tsconfig.paths.json', async (t) => {
    const rules = parseBuiltinRules(decoder.decode(await fs.readFile('build.rs')));
    const sourcePaths = await collectJsSourcePaths((dir) => fs.readdir(dir));
    const registrations = deriveBuiltinRegistrations(sourcePaths, rules);
    t.ok(registrations.length > 300, 'derived builtin registrations were found');

    // Cross-check against the binary's compiled SOURCE_BUILTINS (excluding the
    // platform-selected loop-backend entry which has no fixed js/ path).
    const runtimeBuiltins = builtinSources()
      .filter(([spec]) => spec !== 'internal:runtime/loop-backend')
      .map(([specifier, path]) => ({ specifier, path }))
      .sort((a, b) => (a.specifier < b.specifier ? -1 : a.specifier > b.specifier ? 1 : 0));
    t.deepEqual(
      registrations,
      runtimeBuiltins,
      'scripts/tsconfig-paths.ts derivation matches build.rs generated SOURCE_BUILTINS',
    );

    const resolve = await resolveBuiltinSources(registrations, exists);
    const expected = formatTsconfigPaths(buildTsconfigPaths(registrations, resolve));
    t.equal(
      decoder.decode(await fs.readFile('tsconfig.paths.json')),
      expected,
      'run `fino run scripts/sync-tsconfig-paths.ts` after changing builtin registrations',
    );
  });
});
