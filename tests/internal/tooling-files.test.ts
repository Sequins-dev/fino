import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import {
  discoverSourceFiles,
  hasGlobSyntax,
  isIgnoredDirectory,
  isSupportedSource,
} from 'internal:tooling/files';

const fs = new DiskFileSystem();
const enc = new TextEncoder();

async function withTempTree(
  files: Record<string, string>,
  run: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = `/tmp/fino-tooling-files-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  await fs.mkdir(dir);
  const dirs = new Set<string>([dir]);
  const createdFiles: string[] = [];
  const ensureDir = async (target: string): Promise<void> => {
    if (dirs.has(target)) return;
    const parent = target.slice(0, target.lastIndexOf('/'));
    if (parent && parent !== target) await ensureDir(parent);
    await fs.mkdir(target);
    dirs.add(target);
  };
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = `${dir}/${rel}`;
      await ensureDir(full.slice(0, full.lastIndexOf('/')));
      await fs.writeFile(full, enc.encode(content));
      createdFiles.push(full);
    }
    await run(dir);
  } finally {
    for (const file of createdFiles) await fs.unlink(file).catch(() => {});
    const sortedDirs = [...dirs].sort((a, b) => b.length - a.length);
    for (const d of sortedDirs) await fs.rmdir(d).catch(() => {});
  }
}

describe('internal:tooling/files parameterized discovery', () => {
  it('supports custom extensions, predicates, and ignore sets', async (t) => {
    t.equal(isSupportedSource('src/a.TS'), true, 'extension matching is case-insensitive');
    t.equal(isSupportedSource('.hidden'), false);
    t.equal(isIgnoredDirectory('docs'), true);
    t.equal(isIgnoredDirectory('docs', new Set()), false);
    t.equal(isIgnoredDirectory('.secret', new Set(), false), false);
    t.equal(hasGlobSyntax('src/*.ts'), true);
    t.equal(hasGlobSyntax('src/a.ts'), false);

    await withTempTree(
      {
        'src/b.ts': 'export const b = 1;\n',
        'src/a.ts': 'export const a = 1;\n',
        'src/guide.md': '# Guide\n',
        'src/nested/c.test.ts': 'export {};\n',
        'docs/d.test.ts': 'export {};\n',
        '.hidden/e.test.ts': 'export {};\n',
        'node_modules/pkg/index.ts': 'export {};\n',
      },
      async (dir) => {
        const rel = (paths: string[]) => paths.map((p) => p.slice(dir.length + 1));

        // Default policy: JS/TS files, skips docs, .hidden, node_modules, sorted deterministically.
        const defaults = await discoverSourceFiles([], { cwd: dir });
        t.deepEqual(rel(defaults), ['src/a.ts', 'src/b.ts', 'src/nested/c.test.ts']);

        // Custom extensions including markdown.
        const withMd = await discoverSourceFiles(['src'], {
          cwd: dir,
          extensions: ['.ts', 'md'],
        });
        t.deepEqual(rel(withMd), ['src/a.ts', 'src/b.ts', 'src/guide.md', 'src/nested/c.test.ts']);

        // Test-runner style: custom suffix predicate, no directory ignores, includes docs/ and .hidden/.
        const testFiles = await discoverSourceFiles(['.'], {
          cwd: dir,
          match: (p) => p.endsWith('.test.ts'),
          ignores: [],
          ignoreHidden: false,
        });
        t.deepEqual(rel(testFiles), [
          '.hidden/e.test.ts',
          'docs/d.test.ts',
          'src/nested/c.test.ts',
        ]);

        // Deduplicates overlapping directory, explicit file, and glob inputs.
        const deduped = await discoverSourceFiles(['src', 'src/a.ts', 'src/*.ts'], { cwd: dir });
        t.deepEqual(rel(deduped), ['src/a.ts', 'src/b.ts', 'src/nested/c.test.ts']);

        // Explicit non-matching file filtered by default, kept when filterExplicitFiles: false.
        t.deepEqual(await discoverSourceFiles(['src/guide.md'], { cwd: dir }), []);
        t.deepEqual(
          await discoverSourceFiles(['src/guide.md'], {
            cwd: dir,
            filterExplicitFiles: false,
            preserveExplicitPaths: true,
          }),
          ['src/guide.md'],
        );

        // Empty inputs with walkCwdWhenEmpty: false returns empty array.
        t.deepEqual(await discoverSourceFiles([], { cwd: dir, walkCwdWhenEmpty: false }), []);

        // Missing inputs and empty globs follow configured policy.
        await t.rejects(
          () => discoverSourceFiles(['nope/*.ts'], { cwd: dir }),
          /no source files matched/,
        );
        t.deepEqual(
          await discoverSourceFiles(['nope/*.ts'], { cwd: dir, throwOnEmptyGlob: false }),
          [],
        );
        await t.rejects(() => discoverSourceFiles(['missing-dir'], { cwd: dir }));
        t.deepEqual(
          await discoverSourceFiles(['missing-dir', 'missing.ts'], {
            cwd: dir,
            missingInput: 'skip',
          }),
          [],
        );
        t.deepEqual(
          await discoverSourceFiles(['missing-dir', 'missing.ts'], {
            cwd: dir,
            missingInput: 'passthrough-file',
            preserveExplicitPaths: true,
          }),
          ['missing.ts'],
        );
        t.deepEqual(
          await discoverSourceFiles(['missing-dir', 'missing.ts'], {
            cwd: dir,
            missingInput: 'passthrough',
            preserveExplicitPaths: true,
          }),
          ['missing-dir', 'missing.ts'],
        );
      },
    );
  });
});
