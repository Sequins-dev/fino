/**
 * DirEntry listing delegates to its owning provider and never reaches the host
 * disk on its own, so a Realm holding the class gains no directory access.
 */
import { describe, it } from 'fino:test/test';
import { Realm, ImportMap } from 'fino:realm';
import { FakeFs } from 'fino:sim';
import { DiskFileSystem, DirEntry, FileEntry } from 'fino:file';

const DT_DIR = 4;
const DETACHED = /has no filesystem that can list it/;

async function hostFixture(fs: DiskFileSystem): Promise<string> {
  const dir = `${await fs.realpath('/tmp')}/fino-entry-listing-${crypto.randomUUID()}`;
  await fs.mkdir(dir);
  await fs.mkdir(`${dir}/nested`);
  await fs.writeFile(`${dir}/host-secret.txt`, new TextEncoder().encode('host'));
  return dir;
}

async function removeFixture(fs: DiskFileSystem, dir: string): Promise<void> {
  await fs.unlink(`${dir}/host-secret.txt`);
  await fs.rmdir(`${dir}/nested`);
  await fs.rmdir(dir);
}

describe('DirEntry listing', () => {
  it('refuses a detached entry instead of reading the host disk', async (t) => {
    const fs = new DiskFileSystem();
    const dir = await hostFixture(fs);
    try {
      const detached = new DirEntry('dir', dir, null, DT_DIR);
      await t.rejects(() => detached.entries(), DETACHED, 'entries() rejects');
      try {
        await detached.entries();
      } catch (error) {
        t.equal(
          (error as Error).message,
          `DirEntry.entries: '${dir}' has no filesystem that can list it`,
          'the refusal names the path',
        );
      }
      await t.rejects(
        async () => {
          for await (const _ of detached) break;
        },
        DETACHED,
        'async iteration rejects',
      );
    } finally {
      await removeFixture(fs, dir);
    }
  });

  it('refuses a provider that cannot list directories', async (t) => {
    const provider = { stat: async () => null, lstat: async () => null } as never;
    const entry = new DirEntry('etc', '/etc', provider, DT_DIR);
    await t.rejects(() => entry.entries(), DETACHED);
  });

  it('lists through DiskFileSystem.readdir with typed, provider-owned children', async (t) => {
    const fs = new DiskFileSystem();
    const dir = await hostFixture(fs);
    try {
      const listed = await fs.readdir(dir);
      const byName = new Map(listed.map((entry) => [entry.name, entry]));
      t.deepEqual([...byName.keys()].sort(), ['host-secret.txt', 'nested']);
      t.ok(byName.get('host-secret.txt') instanceof FileEntry, 'regular file is a FileEntry');
      const nested = byName.get('nested');
      t.ok(nested instanceof DirEntry, 'directory is a DirEntry');
      t.deepEqual(await (nested as DirEntry).entries(), [], 'children list through the same fs');
      const viaDir = (await (await fs.dir(dir)).entries()).map((entry) => entry.name).sort();
      t.deepEqual(viaDir, ['host-secret.txt', 'nested'], 'fs.dir().entries() matches');
      await t.rejects(() => fs.readdir(`${dir}/missing`), /opendir/, 'missing path rejects');
    } finally {
      await removeFixture(fs, dir);
    }
  });

  it('gives a deny-all Realm holding a virtual fino:file no host listing', async (t) => {
    const fs = new DiskFileSystem();
    const dir = await hostFixture(fs);
    const fake = new FakeFs({ '/virtual/only.txt': 'virtual' });
    try {
      using realm = Realm.fromSource<(dir: string) => Promise<Record<string, unknown>>>(
        `import { DirEntry, DiskFileSystem } from 'fino:file';
         export default async function (dir) {
           const names = async (list) => (await list).map((entry) => entry.name).sort();
           let detached;
           try {
             detached = await names(new DirEntry('dir', dir, null, 4).entries());
           } catch (error) {
             detached = error.message;
           }
           return { detached, virtual: await names(new DiskFileSystem().readdir('/virtual')) };
         }`,
        { overrides: ImportMap.deny([{ pattern: 'fino:file', directive: fake.provider() }]) },
      );
      const result = await realm.call(dir);
      t.match(String(result.detached), DETACHED, 'detached entry cannot list the host dir');
      t.deepEqual(result.virtual, ['only.txt'], 'the virtual provider still lists');
    } finally {
      await removeFixture(fs, dir);
    }
  });
});
