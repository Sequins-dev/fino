/**
 * tsconfig builtin paths are derived from src/loader.rs; these tests pin the
 * derivation and fail when the committed tsconfig.paths.json drifts.
 */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import {
  buildTsconfigPaths,
  formatTsconfigPaths,
  parseBuiltinRegistrations,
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
  it('parses single-line and multi-line source registrations only', (t) => {
    const registrations = parseBuiltinRegistrations(`
      ("fino:ffi", BuiltinKind::Synthetic(ffi::create_module)),
      source_builtin!("fino:archive", "archive"),
      source_builtin!(
          "internal:synthetic-direct",
          "internal/runtime/synthetic-direct"
      ),
      source_builtin!("fino:net/http", "net/http",),
    `);
    t.deepEqual(registrations, [
      { specifier: 'fino:archive', path: 'archive' },
      { specifier: 'internal:synthetic-direct', path: 'internal/runtime/synthetic-direct' },
      { specifier: 'fino:net/http', path: 'net/http' },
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
  it('matches the committed tsconfig.paths.json', async (t) => {
    const registrations = parseBuiltinRegistrations(
      decoder.decode(await fs.readFile('src/loader.rs')),
    );
    t.ok(registrations.length > 300, 'loader registrations were found');
    const resolve = await resolveBuiltinSources(registrations, exists);
    const expected = formatTsconfigPaths(buildTsconfigPaths(registrations, resolve));
    t.equal(
      decoder.decode(await fs.readFile('tsconfig.paths.json')),
      expected,
      'run `fino run scripts/sync-tsconfig-paths.ts` after changing builtin registrations',
    );
  });
});
