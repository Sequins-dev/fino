import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { MemoryFileSystem } from 'fino:file/memory';
import {
  FileSystemScopeError,
  ScopedFileSystem,
  scopedFileSystem,
  type ScopedRootOptions,
} from 'fino:file/scoped';
import { pid } from 'fino:process';
import type { DirEntry, FileEntry } from 'internal:file/entry';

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

  it('binds dir(), entry(), and listed entries to the scope', async (t) => {
    await using dirs = await scratch();
    const fs = scopedFileSystem(dirs.root);
    const root = await fs.dir(dirs.root);
    const names = (await root.entries()).map((entry) => entry.name).sort();
    t.deepEqual(names, [
      'alias.txt',
      'dangling.txt',
      'escape-dir',
      'escape.txt',
      'inside.txt',
      'sub',
    ]);
    await denied(t, () => root.child('..'), 'child(..) of the root');
    await denied(t, () => root.mkdir('made'), 'mkdir through a read-only DirEntry');
    await denied(t, () => root.remove('inside.txt'), 'remove through a read-only DirEntry');
    const sub = (await root.entries()).find((entry) => entry.name === 'sub') as DirEntry;
    await denied(
      t,
      () => sub.child('../../outside/secret.txt'),
      'child escaping from a listed dir',
    );
    const file = (await fs.entry(`${dirs.root}/inside.txt`)) as FileEntry;
    await denied(t, () => file.open('w'), 'open for write through a read-only entry');
    t.equal(decoder.decode(await disk.readFile(`${dirs.root}/inside.txt`)), 'inside');
    t.equal(await disk.lstat(`${dirs.root}/made`).catch(() => null), null);
  });

  it('refuses a directory swapped for an escaping link between check and use', async (t) => {
    await using dirs = await scratch();
    const swapped = new SwappingDisk(`${dirs.root}/sub`, async () => {
      await disk.rename(`${dirs.root}/sub`, `${dirs.root}/sub-old`);
      await disk.symlink(dirs.outside, `${dirs.root}/sub`);
    });
    const fs = scopedFileSystem(dirs.root, {
      access: 'read-write',
      base: swapped as unknown as ScopedRootOptions['base'],
    });
    await denied(
      t,
      () => fs.writeFile(`${dirs.root}/sub/pwn.txt`, encoder.encode('x')),
      'write through a swapped directory',
    );
    t.equal(swapped.swaps, 1, 'the swap happened after the check');
    t.equal(await disk.lstat(`${dirs.outside}/pwn.txt`).catch(() => null), null);
  });

  it('refuses a file swapped for an escaping link between check and use', async (t) => {
    await using dirs = await scratch();
    const target = `${dirs.root}/inside.txt`;
    const swapped = new SwappingDisk(target, async () => {
      await disk.unlink(target);
      await disk.symlink(`${dirs.outside}/secret.txt`, target);
    });
    const fs = scopedFileSystem(dirs.root, {
      access: 'read-write',
      base: swapped as unknown as ScopedRootOptions['base'],
    });
    await denied(
      t,
      () => fs.writeFile(target, encoder.encode('pwned')),
      'write through a swapped file',
    );
    t.equal(swapped.swaps, 1, 'the swap happened after the check');
    t.equal(decoder.decode(await disk.readFile(`${dirs.outside}/secret.txt`)), 'secret');
  });

  it('swaps a checked directory for an escaping link under every operation', async (t) => {
    const operations: [string, (fs: ScopedFileSystem, sub: string) => Promise<unknown>][] = [
      ['rename', (fs, sub) => fs.rename(`${sub}/a.txt`, `${sub}/b.txt`)],
      ['symlink', (fs, sub) => fs.symlink('/etc/hosts', `${sub}/link`)],
      ['unlink', (fs, sub) => fs.unlink(`${sub}/a.txt`)],
      ['readdir', (fs, sub) => fs.readdir(sub)],
      ['stat', (fs, sub) => fs.stat(`${sub}/a.txt`)],
      ['open(r)', (fs, sub) => fs.open(`${sub}/a.txt`, 'r').then((file) => file.close())],
    ];
    for (const [label, operation] of operations) {
      await using dirs = await scratch();
      await disk.writeFile(`${dirs.root}/sub/a.txt`, encoder.encode('inside'));
      await disk.writeFile(`${dirs.outside}/a.txt`, encoder.encode('outside'));
      const sub = `${dirs.root}/sub`;
      const swapped = new SwappingDisk(
        sub,
        async () => {
          await disk.rename(sub, `${dirs.root}/sub-old`);
          await disk.symlink(dirs.outside, sub);
        },
        true,
      );
      const fs = scopedFileSystem(dirs.root, {
        access: 'read-write',
        base: swapped as unknown as ScopedRootOptions['base'],
      });
      await denied(t, () => operation(fs, sub), label);
      t.equal(swapped.swaps, 1, `${label}: the swap happened after the check`);
      t.deepEqual(
        (await Array.fromAsync(disk.glob('*', { cwd: dirs.outside, dot: true })))
          .map((entry) => entry.name)
          .sort(),
        ['a.txt', 'secret.txt'],
        `${label}: nothing outside changed`,
      );
    }
  });

  it('pins roots when the scope is created', async (t) => {
    await using dirs = await scratch();
    const work = `${dirs.base}/work`;
    await disk.mkdir(work);
    // The read root does not exist yet; the write root contains it.
    const fs = new ScopedFileSystem({ read: [`${work}/input`], write: [work] });
    await fs.symlink(dirs.outside, `${work}/input`);
    await denied(t, () => fs.readFile(`${work}/input/secret.txt`), 'read through a planted root');
    await denied(t, () => fs.readdir(`${work}/input`), 'list through a planted root');
  });

  it('fails closed when a granted root is replaced', async (t) => {
    await using dirs = await scratch();
    const fs = scopedFileSystem(dirs.root);
    t.equal(decoder.decode(await fs.readFile(`${dirs.root}/inside.txt`)), 'inside');
    await disk.rename(dirs.root, `${dirs.base}/root-old`);
    await disk.mkdir(dirs.root);
    await disk.writeFile(`${dirs.root}/inside.txt`, encoder.encode('replacement'));
    await denied(t, () => fs.readFile(`${dirs.root}/inside.txt`), 'a replaced root directory');
    await disk.rmdir(`${dirs.root}`).catch(() => {});
    await removeTree(dirs.root);
    await disk.symlink(dirs.outside, dirs.root);
    await denied(t, () => fs.readFile(`${dirs.root}/secret.txt`), 'a root replaced by a link');
  });

  it('reveals nothing about paths outside the scope', async (t) => {
    await using dirs = await scratch();
    await disk.mkdir(`${dirs.outside}/locked`);
    await disk.chmod(`${dirs.outside}/locked`, 0o000);
    try {
      const fs = scopedFileSystem(dirs.root);
      const reasons: string[] = [];
      for (const probe of ['secret.txt/x', 'locked/x', 'nothing/x']) {
        const path = `${dirs.outside}/${probe}`;
        const error = await fs.stat(path).then(
          () => null,
          (e: unknown) => e,
        );
        t.ok(error instanceof FileSystemScopeError, `${probe}: ${String(error)}`);
        reasons.push(String((error as Error).message).replace(path, '<path>'));
      }
      t.equal(new Set(reasons).size, 1, `one generic denial: ${reasons.join(' | ')}`);
    } finally {
      await disk.chmod(`${dirs.outside}/locked`, 0o755);
    }
  });

  it('reports ordinary errors inside the scope as themselves', async (t) => {
    await using dirs = await scratch();
    const fs = scopedFileSystem(dirs.root);
    for (const [label, op] of [
      ['readdir on a file', () => fs.readdir(`${dirs.root}/inside.txt`)],
      ['stat beneath a file', () => fs.stat(`${dirs.root}/inside.txt/x`)],
    ] as const) {
      const error = await op().then(
        () => null,
        (e: unknown) => e,
      );
      t.equal((error as { code?: string } | null)?.code, 'ENOTDIR', `${label}: ${String(error)}`);
      t.equal(error instanceof FileSystemScopeError, false, label);
    }
  });

  it('rejects paths containing NUL bytes', async (t) => {
    await using dirs = await scratch();
    const fs = scopedFileSystem(dirs.root, { access: 'read-write' });
    await denied(t, () => fs.readFile(`${dirs.root}/inside.txt\0.png`), 'NUL in a read');
    await denied(t, () => fs.writeFile(`${dirs.root}/x\0`, encoder.encode('x')), 'NUL in a write');
  });

  it('globs only beneath the read roots', async (t) => {
    await using dirs = await scratch();
    const fs = scopedFileSystem(dirs.root);
    const found: string[] = [];
    for await (const entry of fs.glob('**', { onlyFiles: true })) found.push(entry.path.toString());
    t.ok(
      found.includes('inside.txt') || found.some((p) => p.endsWith('/inside.txt')),
      found.join(),
    );
    t.equal(
      found.some((p) => p.includes('secret')),
      false,
      'no files reached through escape-dir',
    );
    const outside: string[] = [];
    for await (const entry of fs.glob('../outside/*')) outside.push(entry.path.toString());
    t.deepEqual(outside, []);
  });

  it('lists, renames, links, and removes through descriptors on disk', async (t) => {
    await using dirs = await scratch();
    const fs = scopedFileSystem(dirs.root, { access: 'read-write' });
    await fs.mkdir(`${dirs.root}/made`);
    await fs.writeFile(`${dirs.root}/made/a.txt`, encoder.encode('a'));
    await fs.rename(`${dirs.root}/made/a.txt`, `${dirs.root}/sub/b.txt`);
    t.deepEqual(
      (await fs.readdir(`${dirs.root}/sub`)).map((e) => e.name),
      ['b.txt'],
    );
    await fs.symlink('b.txt', `${dirs.root}/sub/link`);
    t.equal(await fs.readlink(`${dirs.root}/sub/link`), 'b.txt');
    t.equal((await fs.lstat(`${dirs.root}/sub/link`)).isSymlink(), true);
    t.equal(decoder.decode(await fs.readFile(`${dirs.root}/sub/link`)), 'a');
    await fs.unlink(`${dirs.root}/sub/link`);
    await fs.unlink(`${dirs.root}/sub/b.txt`);
    await fs.rmdir(`${dirs.root}/made`);
    t.deepEqual(await fs.readdir(`${dirs.root}/sub`), []);
  });
});

/**
 * A disk whose `realpath` of one path runs `swap` right after answering,
 * reproducing a co-resident process winning the check-then-use race.
 */
class SwappingDisk extends DiskFileSystem {
  swaps = 0;
  #path: string;
  #swap: () => Promise<void>;
  #prefix: boolean;
  /** Swap once, right after resolving `path` (or, with `prefix`, anything under it). */
  constructor(path: string, swap: () => Promise<void>, prefix = false) {
    super();
    this.#path = path;
    this.#swap = swap;
    this.#prefix = prefix;
  }
  override async realpath(path: string): Promise<string> {
    const result = await super.realpath(path);
    const text = String(path);
    const hit = this.#prefix
      ? text.startsWith(`${this.#path}/`) || text === this.#path
      : text === this.#path;
    if (hit && this.swaps === 0) {
      this.swaps++;
      await this.#swap();
    }
    return result;
  }
}
