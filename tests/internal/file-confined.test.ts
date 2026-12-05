import { describe, it, before, after } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { ConfinedDirectory } from 'internal:file/confined';

const ROOT = `/tmp/fino-confined-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

async function exists(fs: DiskFileSystem, path: string): Promise<boolean> {
  try {
    await fs.lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function removeTree(fs: DiskFileSystem, path: string): Promise<void> {
  if (!(await exists(fs, path))) return;
  const stat = await fs.lstat(path);
  if (stat.isDirectory()) {
    for (const child of await (await fs.dir(path)).entries()) {
      await removeTree(fs, child.path.toString());
    }
    await fs.rmdir(path);
    return;
  }
  await fs.unlink(path);
}

describe('internal:file/confined', () => {
  const fs = new DiskFileSystem();
  let counter = 0;
  async function freshRoot(): Promise<string> {
    const path = `${ROOT}/case-${counter++}`;
    await fs.mkdir(path);
    return path;
  }
  before(async () => {
    await fs.mkdir(ROOT);
  });
  after(async () => {
    await removeTree(fs, ROOT);
  });

  it('creates nested directories and writes files beneath the root', async (t) => {
    const path = await freshRoot();
    using root = ConfinedDirectory.open(path);
    root.ensureDirectory('a/./b//c');
    await root.writeFile('a/b/c/file.txt', encode('hello'));
    await root.writeFile('a/new/leaf.txt', encode('created parent'));
    t.equal(decode(await fs.readFile(`${path}/a/b/c/file.txt`)), 'hello');
    t.equal(decode(await fs.readFile(`${path}/a/new/leaf.txt`)), 'created parent');
    t.equal((await fs.lstat(`${path}/a/b/c/file.txt`)).mode & 0o777, 0o644, 'files are 0644');
  });

  it('truncates an existing regular file', async (t) => {
    const path = await freshRoot();
    await fs.writeFile(`${path}/data.txt`, encode('a much longer original body'));
    using root = ConfinedDirectory.open(path);
    await root.writeFile('data.txt', encode('short'));
    t.equal(decode(await fs.readFile(`${path}/data.txt`)), 'short');
  });

  it('replaces a final-component symlink instead of following it', async (t) => {
    const path = await freshRoot();
    const victim = `${ROOT}/victim-${counter}.txt`;
    await fs.writeFile(victim, encode('untouched'));
    await fs.symlink(victim, `${path}/out.txt`);
    using root = ConfinedDirectory.open(path);
    await root.writeFile('out.txt', encode('confined'));
    t.equal(decode(await fs.readFile(victim)), 'untouched', 'link target is unchanged');
    t.equal((await fs.lstat(`${path}/out.txt`)).isSymlink(), false, 'link was replaced');
    t.equal(decode(await fs.readFile(`${path}/out.txt`)), 'confined');
  });

  it('refuses intermediate symlinks for writes and directory creation', async (t) => {
    const path = await freshRoot();
    const outside = await freshRoot();
    await fs.symlink(outside, `${path}/link`);
    using root = ConfinedDirectory.open(path);
    await t.rejects(
      () => root.writeFile('link/escaped.txt', encode('x')),
      /symbolic link or not a directory/,
    );
    t.throws(() => root.ensureDirectory('link/nested'), /symbolic link or not a directory/);
    t.equal(await exists(fs, `${outside}/escaped.txt`), false);
    t.equal(await exists(fs, `${outside}/nested`), false);
  });

  it('rejects absolute, parent-relative, and empty paths', async (t) => {
    const path = await freshRoot();
    using root = ConfinedDirectory.open(path);
    await t.rejects(() => root.writeFile('/etc/passwd', encode('x')), /must be relative/);
    await t.rejects(() => root.writeFile('a/../../x', encode('x')), /must not contain '\.\.'/);
    t.throws(() => root.ensureDirectory('..'), /must not contain '\.\.'/);
    await t.rejects(() => root.writeFile('./', encode('x')), /names no file/);
  });

  it('rejects writing over a directory', async (t) => {
    const path = await freshRoot();
    await fs.mkdir(`${path}/dir`);
    using root = ConfinedDirectory.open(path);
    await t.rejects(() => root.writeFile('dir', encode('x')), /EISDIR/);
  });

  it('fails after close and closes idempotently', async (t) => {
    const path = await freshRoot();
    const root = ConfinedDirectory.open(path);
    root.close();
    root.close();
    t.throws(() => root.ensureDirectory('a'), /is closed/);
    await t.rejects(() => root.writeFile('a.txt', encode('x')), /is closed/);
  });

  it('requires the root to be an existing directory', async (t) => {
    const path = await freshRoot();
    await fs.writeFile(`${path}/file`, encode('x'));
    t.throws(() => ConfinedDirectory.open(`${path}/missing`), /ENOENT/);
    t.throws(() => ConfinedDirectory.open(`${path}/file`), /ENOTDIR/);
  });
});
