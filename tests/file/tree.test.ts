/**
 * Shared contract tests for FileSystem.prototype.mkdirRecursive() and
 * FileSystem.prototype.removeTree() across DiskFileSystem, MemoryFileSystem,
 * and ScopedFileSystem, plus internal:file/tree delegation.
 */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { MemoryFileSystem } from 'fino:file/memory';
import { Path } from 'fino:file/path';
import { FileSystemScopeError, ScopedFileSystem, scopedFileSystem } from 'fino:file/scoped';
import { makeTree, removeTree as removeDiskTree } from 'internal:file/tree';

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

async function codeOf(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
    return '<no error>';
  } catch (error) {
    return String((error as { code?: string } | null)?.code);
  }
}

interface Harness {
  fs: DiskFileSystem | MemoryFileSystem | ScopedFileSystem;
  root: string;
  cleanup: () => Promise<void>;
}

function registerTreeContract(label: string, create: () => Promise<Harness>): void {
  describe(`FileSystem tree ops (${label})`, () => {
    it('mkdirRecursive creates nested directories, tolerates existing dirs, and rejects files', async (t) => {
      const { fs, root, cleanup } = await create();
      try {
        const nested = `${root}/a/b/c`;
        await fs.mkdirRecursive(nested);
        t.ok((await fs.stat(nested)).isDirectory(), 'nested directory created');

        // Idempotent on existing directory and accepts trailing slashes / Path inputs.
        await fs.mkdirRecursive(`${nested}/`);
        await fs.mkdirRecursive(new Path(`${root}/a/b/d/`));
        t.ok(
          (await fs.stat(`${root}/a/b/d`)).isDirectory(),
          'Path input with trailing slash works',
        );

        // Rejects existing regular file at target or ancestor.
        const filePath = `${root}/a/file.txt`;
        await fs.writeFile(filePath, encode('keep'));
        t.equal(
          await codeOf(() => fs.mkdirRecursive(filePath)),
          'EEXIST',
          'existing file at target rejects with EEXIST',
        );
        const childCode = await codeOf(() => fs.mkdirRecursive(`${filePath}/sub`));
        t.ok(
          childCode === 'ENOTDIR' || childCode === 'EEXIST',
          `file ancestor rejects cleanly (got ${childCode})`,
        );
        t.equal(decode(await fs.readFile(filePath)), 'keep', 'existing file contents untouched');
      } finally {
        await cleanup();
      }
    });

    it('removeTree removes nested trees, single files, missing paths, and unlinks symlinks without descending', async (t) => {
      const { fs, root, cleanup } = await create();
      try {
        // Missing path is a no-op.
        await fs.removeTree(`${root}/does-not-exist/nested`);

        // Single file removal.
        const single = `${root}/single.txt`;
        await fs.writeFile(single, encode('one'));
        await fs.removeTree(single);
        t.equal(await codeOf(() => fs.lstat(single)), 'ENOENT', 'single file removed');

        // Nested tree containing files, empty subdirs, and a symlink to an external directory.
        const externalTarget = `${root}/keep-target`;
        await fs.mkdirRecursive(externalTarget);
        await fs.writeFile(`${externalTarget}/important.txt`, encode('safe'));

        const tree = `${root}/tree`;
        await fs.mkdirRecursive(`${tree}/sub/deep`);
        await fs.mkdirRecursive(`${tree}/empty`);
        await fs.writeFile(`${tree}/root.txt`, encode('r'));
        await fs.writeFile(`${tree}/sub/deep/leaf.txt`, encode('l'));
        await fs.symlink(externalTarget, `${tree}/link-to-dir`);

        await fs.removeTree(tree);
        t.equal(await codeOf(() => fs.lstat(tree)), 'ENOENT', 'nested tree removed');
        t.equal(
          decode(await fs.readFile(`${externalTarget}/important.txt`)),
          'safe',
          'symlink target directory and its contents were NOT removed',
        );
      } finally {
        await cleanup();
      }
    });
  });
}

let seq = 0;
function uniqueTempRoot(prefix: string): string {
  return `/tmp/fino-tree-test-${prefix}-${Date.now()}-${Math.floor(Math.random() * 1e6)}-${seq++}`;
}

registerTreeContract('DiskFileSystem', async () => {
  const fs = new DiskFileSystem();
  const root = uniqueTempRoot('disk');
  await fs.mkdir(root);
  return { fs, root, cleanup: () => fs.removeTree(root) };
});

registerTreeContract('MemoryFileSystem', async () => {
  const fs = new MemoryFileSystem();
  const root = '/work';
  await fs.mkdir(root);
  return { fs, root, cleanup: async () => {} };
});

registerTreeContract('ScopedFileSystem over MemoryFileSystem', async () => {
  const base = new MemoryFileSystem();
  const root = '/sandbox';
  await base.mkdir(root);
  const fs = scopedFileSystem(root, { access: 'read-write', base });
  return { fs, root, cleanup: async () => {} };
});

registerTreeContract('ScopedFileSystem over DiskFileSystem', async () => {
  const disk = new DiskFileSystem();
  const root = uniqueTempRoot('scoped');
  await disk.mkdir(root);
  const fs = scopedFileSystem(root, { access: 'read-write' });
  return { fs, root, cleanup: () => disk.removeTree(root) };
});

describe('FileSystem tree ops — ScopedFileSystem boundary enforcement', () => {
  it('rejects mkdirRecursive and removeTree outside granted roots and on read-only scopes', async (t) => {
    const base = new MemoryFileSystem({
      '/allowed/nested/file.txt': 'ok',
      '/outside/secret.txt': 'nope',
    });
    const rw = scopedFileSystem('/allowed', { access: 'read-write', base });
    await t.rejects(
      () => rw.mkdirRecursive('/outside/new/dir'),
      FileSystemScopeError,
      'mkdirRecursive outside write root throws FileSystemScopeError',
    );
    await t.rejects(
      () => rw.removeTree('/outside'),
      FileSystemScopeError,
      'removeTree outside root throws FileSystemScopeError instead of silently succeeding',
    );
    t.equal(
      decode(await base.readFile('/outside/secret.txt')),
      'nope',
      'outside file untouched after denied removeTree',
    );

    const ro = new ScopedFileSystem({ read: ['/allowed'], write: [], base });
    await t.rejects(
      () => ro.removeTree('/allowed/nested'),
      FileSystemScopeError,
      'removeTree on read-only scope throws FileSystemScopeError',
    );
    t.equal(
      decode(await base.readFile('/allowed/nested/file.txt')),
      'ok',
      'read-only scope preserved files',
    );
  });
});

describe('internal:file/tree delegation', () => {
  it('makeTree and removeTree delegate to DiskFileSystem tree operations', async (t) => {
    const disk = new DiskFileSystem();
    const root = uniqueTempRoot('internal');
    try {
      await makeTree(`${root}/x/y/z`);
      t.ok((await disk.stat(`${root}/x/y/z`)).isDirectory(), 'makeTree creates nested dirs');
      await disk.writeFile(`${root}/x/y/z/f.txt`, encode('hi'));
      await removeDiskTree(root);
      t.equal(await codeOf(() => disk.lstat(root)), 'ENOENT', 'removeTree deletes tree');
    } finally {
      await disk.removeTree(root);
    }
  });
});
