import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { MemoryFileSystem } from 'fino:file/memory';
import { FileSystemScopeError, ScopedFileSystem, scopedFileSystem } from 'fino:file/scoped';
import { pid } from 'fino:process';

const disk = new DiskFileSystem();
const encoder = new TextEncoder();
const decoder = new TextDecoder();
let serial = 0;

async function removeTree(path: string): Promise<void> {
  const stat = await disk.lstat(path).catch(() => null);
  if (!stat) return;
  if (stat.isDirectory()) {
    for await (const child of disk.glob('*', { cwd: path, dot: true })) {
      await removeTree(`${path}/${child.name}`);
    }
    await disk.rmdir(path);
  } else {
    await disk.unlink(path);
  }
}

async function scratch() {
  const base = `${await disk.realpath('/tmp')}/fino-scoped-${pid}-${Date.now()}-${serial++}`;
  const root = `${base}/root`;
  const outside = `${base}/outside`;
  for (const dir of [base, root, outside, `${root}/sub`]) await disk.mkdir(dir);
  await disk.writeFile(`${root}/inside.txt`, encoder.encode('inside'));
  await disk.writeFile(`${outside}/secret.txt`, encoder.encode('secret'));
  await disk.symlink(`${outside}/secret.txt`, `${root}/escape.txt`);
  await disk.symlink(outside, `${root}/escape-dir`);
  await disk.symlink(`${root}/inside.txt`, `${root}/alias.txt`);
  await disk.symlink(`${outside}/new.txt`, `${root}/dangling.txt`);
  return { base, root, outside, [Symbol.asyncDispose]: () => removeTree(base) };
}

async function denied(
  t: { ok(v: unknown, m?: string): void },
  op: () => Promise<unknown>,
  label: string,
) {
  const error = await op().then(
    () => null,
    (e) => e,
  );
  t.ok(
    error instanceof FileSystemScopeError && error.code === 'EACCES',
    `${label}: ${String(error)}`,
  );
}

describe('fino:file/scoped', () => {
  it('validates roots, cwd, and access', (t) => {
    t.throws(() => new ScopedFileSystem({ read: ['relative'] }), TypeError);
    t.throws(() => new ScopedFileSystem({ write: ['./x'] }), TypeError);
    t.throws(() => new ScopedFileSystem({ cwd: 'x' }), TypeError);
    t.throws(() => scopedFileSystem('/tmp', { access: 'write' as 'read' }), TypeError);
    const fs = new ScopedFileSystem({ read: ['/a/', '/'], write: ['/b//'] });
    t.deepEqual(fs.readRoots, ['/a', '/']);
    t.deepEqual(fs.writeRoots, ['/b']);
  });

  it('reads inside the root and through links that stay inside', async (t) => {
    await using s = await scratch();
    const fs = scopedFileSystem(s.root);
    t.equal(decoder.decode(await fs.readFile(`${s.root}/inside.txt`)), 'inside');
    t.equal(decoder.decode(await fs.readFile('alias.txt')), 'inside', 'relative to the root');
    t.equal(decoder.decode(await fs.readFile(`${s.root}/sub/../inside.txt`)), 'inside');
    t.ok((await fs.stat('sub')).isDirectory());
    t.equal(await fs.realpath('alias.txt'), `${s.root}/inside.txt`);
    const handle = await fs.open('inside.txt');
    t.equal(await handle.text(), 'inside');
    await handle.close();
  });

  it('refuses traversal, link escapes, and existence probes outside the root', async (t) => {
    await using s = await scratch();
    const fs = scopedFileSystem(s.root);
    await denied(t, () => fs.readFile(`${s.outside}/secret.txt`), 'absolute outside');
    await denied(t, () => fs.readFile('../outside/secret.txt'), 'dot-dot traversal');
    await denied(t, () => fs.readFile('escape.txt'), 'file link escape');
    await denied(t, () => fs.readFile('escape-dir/secret.txt'), 'directory link escape');
    await denied(
      t,
      () => fs.stat(`${s.outside}/missing.txt`),
      'missing outside is a denial, not ENOENT',
    );
    await denied(t, () => fs.realpath('escape.txt'), 'realpath through an escape');
    const missing = await fs.readFile('missing.txt').catch((e) => e);
    t.equal(missing.code, 'ENOENT', 'missing inside the root reports ENOENT');
    await denied(
      t,
      () => new ScopedFileSystem({ read: [s.root] }).readFile('inside.txt'),
      'relative without cwd',
    );
  });

  it('inspects links without following them', async (t) => {
    await using s = await scratch();
    const fs = scopedFileSystem(s.root);
    t.ok((await fs.lstat('escape.txt')).isSymlink(), 'lstat of a link to outside is allowed');
    t.equal(await fs.readlink('escape.txt'), `${s.outside}/secret.txt`);
    await denied(t, () => fs.lstat('escape-dir/secret.txt'), 'lstat through an escaping parent');
  });

  it('is read-only unless write access is granted', async (t) => {
    await using s = await scratch();
    const fs = scopedFileSystem(s.root);
    await denied(t, () => fs.writeFile('new.txt', encoder.encode('x')), 'writeFile');
    await denied(t, () => fs.open('inside.txt', 'w'), 'open for writing');
    await denied(t, () => fs.open('inside.txt', 'r+'), 'open for update');
    await denied(t, () => fs.mkdir('dir'), 'mkdir');
    await denied(t, () => fs.unlink('inside.txt'), 'unlink');
    await denied(t, () => fs.rename('inside.txt', 'moved.txt'), 'rename');
    await denied(t, () => fs.symlink('inside.txt', 'link2'), 'symlink');
    t.equal(decoder.decode(await disk.readFile(`${s.root}/inside.txt`)), 'inside');
  });

  it('writes inside a read-write root but never through an escaping or dangling link', async (t) => {
    await using s = await scratch();
    const fs = scopedFileSystem(s.root, { access: 'read-write' });
    await fs.writeFile('sub/new.txt', encoder.encode('hello'));
    t.equal(decoder.decode(await disk.readFile(`${s.root}/sub/new.txt`)), 'hello');
    await fs.mkdir('made');
    await fs.rename('sub/new.txt', 'made/moved.txt');
    t.equal(decoder.decode(await fs.readFile('made/moved.txt')), 'hello');
    await denied(
      t,
      () => fs.writeFile('escape.txt', encoder.encode('x')),
      'write through a file link',
    );
    await denied(
      t,
      () => fs.writeFile('escape-dir/new.txt', encoder.encode('x')),
      'write through a directory link',
    );
    await denied(
      t,
      () => fs.writeFile('dangling.txt', encoder.encode('x')),
      'write through a dangling link',
    );
    await denied(t, () => fs.rename('made/moved.txt', '../outside/moved.txt'), 'rename out');
    await denied(t, () => fs.rename(`${s.outside}/secret.txt`, 'stolen.txt'), 'rename in');
    t.equal(decoder.decode(await disk.readFile(`${s.outside}/secret.txt`)), 'secret');
    t.equal(
      await disk.lstat(`${s.outside}/new.txt`).then(
        () => true,
        () => false,
      ),
      false,
    );
    // Removing a link removes the link, never its target outside the root.
    await fs.unlink('escape.txt');
    t.equal(decoder.decode(await disk.readFile(`${s.outside}/secret.txt`)), 'secret');
    // A link may be created pointing anywhere; following it is still checked.
    await fs.symlink(`${s.outside}/secret.txt`, 'made/link');
    await denied(t, () => fs.readFile('made/link'), 'reading a newly created escaping link');
    await fs.unlink('made/link');
    await fs.unlink('made/moved.txt');
    await fs.rmdir('made');
  });

  it('keeps write and read grants separate', async (t) => {
    await using s = await scratch();
    const fs = new ScopedFileSystem({ read: [s.root], write: [s.outside], cwd: s.root });
    await fs.writeFile(`${s.outside}/out.txt`, encoder.encode('w'));
    await denied(t, () => fs.readFile(`${s.outside}/out.txt`), 'write root is not readable');
    await denied(
      t,
      () => fs.writeFile('inside.txt', encoder.encode('x')),
      'read root is not writable',
    );
    await denied(t, () => fs.open(`${s.outside}/out.txt`, 'a+'), 'a+ needs read too');
  });

  it('grants nothing for roots that do not exist', async (t) => {
    const fs = scopedFileSystem(`/tmp/fino-scoped-absent-${pid}-${Date.now()}`, {
      access: 'read-write',
    });
    await denied(t, () => fs.writeFile('x.txt', encoder.encode('x')), 'absent root');
  });

  it('confines any base provider', async (t) => {
    const memory = new MemoryFileSystem();
    await memory.mkdir('/data');
    await memory.writeFile('/data/a.txt', encoder.encode('a'));
    await memory.writeFile('/b.txt', encoder.encode('b'));
    const fs = scopedFileSystem('/data', { base: memory });
    t.equal(decoder.decode(await fs.readFile('a.txt')), 'a');
    await denied(t, () => fs.readFile('/b.txt'), 'outside on a memory base');
  });
});
