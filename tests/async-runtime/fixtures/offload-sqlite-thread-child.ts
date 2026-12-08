/**
 * Child realm fixture: records which OS thread runs SQLite's JS VFS reads and
 * writes, and which thread runs this Realm's ordinary code.
 */
import { Database } from 'fino:database/sqlite';
import { dlopen } from 'fino:ffi';
import { DiskFileSystem } from 'fino:file';
import { os } from 'fino:process';

const libc = dlopen(os === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
  pthread_self: { parameters: [], result: 'u64' },
});
const self = () => String(libc.symbols.pthread_self() as bigint);

export default async function (path: string): Promise<{ realm: string[]; vfs: string[] }> {
  const vfs = new Set<string>();
  const disk = new DiskFileSystem();
  const recordIo = (handle: object): object =>
    new Proxy(handle, {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          if (key === 'preadSync' || key === 'pwriteSync') vfs.add(self());
          return value.apply(target, args);
        };
      },
    });
  const fs = new Proxy(disk, {
    get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (key === 'openSync') return (...args: unknown[]) => recordIo(value.apply(target, args));
      return value.bind(target);
    },
  });
  const realm = [self()];
  const db = await Database.open(path, { fs } as Parameters<typeof Database.open>[1]);
  await db.exec('CREATE TABLE t (v TEXT)');
  const insert = db.prepare('INSERT INTO t VALUES (?)');
  for (let i = 0; i < 20; i++) await insert.run(`row ${i}`);
  realm.push(self());
  const rows = await db.prepare('SELECT v FROM t').all();
  if (rows.length !== 20) throw new Error(`expected 20 rows, got ${rows.length}`);
  insert.finalize();
  await db.close();
  realm.push(self());
  return { realm, vfs: [...vfs] };
}
