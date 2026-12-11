/**
 * Benchmarks for fino:database/sqlite
 *
 * Covers helpers, named parameter binding, wide-row (`1K x 10 cols`) `all()` vs
 * `values()`, large TEXT/BLOB extraction, disk/VFS sustained reads/writes,
 * bulk `exec()` scripts, and constraint failure handling.
 *
 * Run with: ./target/release/fino bench benchmarks/database/sqlite.bench.ts
 */
import { Database, sqliteAvailable, vec, vecDecode } from 'fino:database/sqlite';
import { bench } from 'fino:bench';
import { DiskFileSystem } from 'fino:file';

const vecBlob = new Uint8Array(new Float32Array([1, 2, 3, 4]).buffer);
const fs = new DiskFileSystem();
const diskPath = `/tmp/fino-sqlite-bench-${Date.now()}-${Math.floor(Math.random() * 1e9)}.db`;

bench('database/sqlite helpers', (b) => {
  b.measure('sqliteAvailable flag', () => sqliteAvailable);
  b.measure('Database class reference', () => Database);
  b.measure('vec encode', () => vec([1, 2, 3, 4]));
  b.measure('vecDecode', () => vecDecode(vecBlob));
});

if (!sqliteAvailable) {
  console.log('SKIP: libsqlite3 not found; SQLite DB-backed benchmarks were not registered');
} else {
  const LARGE_TEXT_4K = 'sqlite-text-column-payload-0123456789abcdef'.repeat(95);
  const LARGE_BLOB_16K = new Uint8Array(16384).fill(0x5a);

  bench('database/sqlite core & binding (:memory:)', (b) => {
    b.measure('open + close :memory:', async () => {
      const db = await Database.open(':memory:');
      await db.close();
    });

    b.measure('prepare + get + finalize', {
      async setup() {
        const db = await Database.open(':memory:');
        await db.exec('CREATE TABLE lookup (id INTEGER PRIMARY KEY, label TEXT)');
        const ins = db.prepare('INSERT INTO lookup VALUES (?, ?)');
        for (let i = 1; i <= 32; i++) await ins.run(i, `label-${i}`);
        ins.finalize();
        return db;
      },
      async fn(db) {
        const stmt = db.prepare('SELECT label FROM lookup WHERE id = ?');
        try {
          const row = await stmt.get(16);
          if (row!['label'] !== 'label-16') throw new Error('unexpected row');
        } finally {
          stmt.finalize();
        }
      },
      teardown: (db) => db.close(),
    });

    b.measure('positional bind (10 params) insert', {
      async setup() {
        const db = await Database.open(':memory:');
        await db.exec(
          'CREATE TABLE wide (c1 INT, c2 INT, c3 INT, c4 REAL, c5 TEXT, c6 TEXT, c7 TEXT, c8 INT, c9 REAL, c10 TEXT)',
        );
        const stmt = db.prepare('INSERT INTO wide VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
        return { db, stmt };
      },
      async fn({ stmt }) {
        await stmt.run(1, 2, 3, 4.5, 'alpha', 'beta', 'gamma', 8, 9.25, 'omega');
      },
      async teardown({ db, stmt }) {
        stmt.finalize();
        await db.close();
      },
    });

    b.measure('named bind (:p1..:p10) insert', {
      async setup() {
        const db = await Database.open(':memory:');
        await db.exec(
          'CREATE TABLE wide (c1 INT, c2 INT, c3 INT, c4 REAL, c5 TEXT, c6 TEXT, c7 TEXT, c8 INT, c9 REAL, c10 TEXT)',
        );
        const stmt = db.prepare(
          'INSERT INTO wide VALUES (:c1, :c2, :c3, :c4, :c5, :c6, :c7, :c8, :c9, :c10)',
        );
        return { db, stmt };
      },
      async fn({ stmt }) {
        await stmt.run({
          c1: 1,
          c2: 2,
          c3: 3,
          c4: 4.5,
          c5: 'alpha',
          c6: 'beta',
          c7: 'gamma',
          c8: 8,
          c9: 9.25,
          c10: 'omega',
        });
      },
      async teardown({ db, stmt }) {
        stmt.finalize();
        await db.close();
      },
    });

    b.measure('large 4KiB TEXT + 16KiB BLOB readColumn', {
      async setup() {
        const db = await Database.open(':memory:');
        await db.exec('CREATE TABLE blobs (id INTEGER PRIMARY KEY, body TEXT, raw BLOB)');
        const ins = db.prepare('INSERT INTO blobs VALUES (?, ?, ?)');
        await ins.run(1, LARGE_TEXT_4K, LARGE_BLOB_16K);
        ins.finalize();
        const stmt = db.prepare('SELECT body, raw FROM blobs WHERE id = ?');
        return { db, stmt };
      },
      async fn({ stmt }) {
        const row = await stmt.get(1);
        if ((row!['raw'] as Uint8Array).byteLength !== LARGE_BLOB_16K.byteLength) {
          throw new Error('unexpected blob size');
        }
      },
      async teardown({ db, stmt }) {
        stmt.finalize();
        await db.close();
      },
    });
  });

  bench('database/sqlite wide-row scans & bulk exec', (b) => {
    b.measure('all() 1000 rows x 10 cols', {
      async setup() {
        const db = await Database.open(':memory:');
        await db.exec(
          'CREATE TABLE wide (id INTEGER PRIMARY KEY, c2 INT, c3 INT, c4 REAL, c5 TEXT, c6 TEXT, c7 TEXT, c8 INT, c9 REAL, c10 TEXT)',
        );
        await db.transaction(async () => {
          const ins = db.prepare('INSERT INTO wide VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
          for (let i = 0; i < 1000; i++) {
            await ins.run(i, i * 2, i * 3, i * 0.5, `s-${i}`, `t-${i}`, 'const', i & 7, 1.5, 'ok');
          }
          ins.finalize();
        });
        const stmt = db.prepare('SELECT * FROM wide');
        return { db, stmt };
      },
      async fn({ stmt }) {
        const rows = await stmt.all();
        if (rows.length !== 1000) throw new Error(`expected 1000 rows, got ${rows.length}`);
      },
      async teardown({ db, stmt }) {
        stmt.finalize();
        await db.close();
      },
    });

    b.measure('iterate() 128 rows', {
      async setup() {
        const db = await Database.open(':memory:');
        await db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)');
        await db.transaction(async () => {
          const ins = db.prepare('INSERT INTO items VALUES (?, ?)');
          for (let i = 0; i < 128; i++) await ins.run(i, `item-${i}`);
          ins.finalize();
        });
        const stmt = db.prepare('SELECT * FROM items ORDER BY id');
        return { db, stmt };
      },
      async fn({ stmt }) {
        let count = 0;
        for await (const _row of stmt.iterate()) count++;
        if (count !== 128) throw new Error(`expected 128 rows, got ${count}`);
      },
      async teardown({ db, stmt }) {
        stmt.finalize();
        await db.close();
      },
    });

    b.measure('exec BEGIN + 1000 INSERT + COMMIT script', {
      async setup() {
        const db = await Database.open(':memory:');
        await db.exec('CREATE TABLE seeded (id INTEGER, label TEXT)');
        const script =
          'BEGIN; ' +
          Array.from(
            { length: 1000 },
            (_, i) => `INSERT INTO seeded VALUES (${i}, 'row-${i}');`,
          ).join(' ') +
          ' DELETE FROM seeded; COMMIT;';
        return { db, script };
      },
      async fn({ db, script }) {
        await db.exec(script);
      },
      async teardown({ db }) {
        await db.close();
      },
    });
  });

  bench('database/sqlite disk/VFS & failure paths', (b) => {
    b.measure('disk/VFS sustained page read (1000 rows)', {
      async setup() {
        try {
          await fs.unlink(diskPath);
        } catch {}
        const db = await Database.open(diskPath, { fs });
        await db.exec('CREATE TABLE disk_rows (id INTEGER PRIMARY KEY, payload TEXT)');
        await db.transaction(async () => {
          const ins = db.prepare('INSERT INTO disk_rows VALUES (?, ?)');
          for (let i = 0; i < 1000; i++) {
            await ins.run(i, `disk-row-payload-${i}-0123456789abcdef0123456789abcdef`);
          }
          ins.finalize();
        });
        const stmt = db.prepare('SELECT id, payload FROM disk_rows WHERE id BETWEEN ? AND ?');
        return { db, stmt };
      },
      async fn({ stmt }) {
        const rows = await stmt.all(100, 355);
        if (rows.length !== 256) throw new Error(`expected 256 disk rows, got ${rows.length}`);
      },
      async teardown({ db, stmt }) {
        stmt.finalize();
        await db.close();
        try {
          await fs.unlink(diskPath);
        } catch {}
      },
    });

    b.measure('unique constraint failure', async () => {
      const db = await Database.open(':memory:');
      try {
        await db.exec('CREATE TABLE unique_values (value TEXT UNIQUE)');
        const stmt = db.prepare('INSERT INTO unique_values VALUES (?)');
        try {
          await stmt.run('duplicate');
          try {
            await stmt.run('duplicate');
            throw new Error('unique constraint unexpectedly accepted duplicate');
          } catch (err) {
            if (String((err as Error).message ?? err).includes('unexpectedly accepted')) throw err;
          }
        } finally {
          stmt.finalize();
        }
      } finally {
        await db.close();
      }
    });
  });
}
