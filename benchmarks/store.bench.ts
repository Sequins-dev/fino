/**
 * Benchmarks for fino:store providers (`memoryStore` and `sqliteStore`).
 *
 * Covers single-key `get`/`set`, 100-key vs 10K-key `list({ prefix })`
 * (exposing non-sargable prefix scans), TTL-heavy writes, atomic CAS commits,
 * and disk-backed SQLite store operations.
 *
 * Run with: ./target/release/fino bench benchmarks/store.bench.ts
 */
import { bench } from 'fino:bench';
import { memoryStore, sqliteStore } from 'fino:store';
import { sqliteAvailable } from 'fino:database/sqlite';
import { DiskFileSystem } from 'fino:file';

const fs = new DiskFileSystem();
const value = { name: 'Ada', tags: ['math', 'engines'], score: 9.5 };

const memory = memoryStore();
await memory.set('hot', value);
let memSeq = 0;

bench('memoryStore', (b) => {
  b.measure('get', () => memory.get('hot'));
  b.measure('set', () => memory.set(`k${memSeq++ % 1000}`, value));
});

if (!sqliteAvailable) {
  console.log('SKIP: libsqlite3 not found; sqliteStore benchmarks were not registered');
} else {
  bench('sqliteStore (:memory:)', (b) => {
    b.measure('get', {
      async setup() {
        const store = await sqliteStore({ path: ':memory:' });
        await store.set('hot', value);
        return store;
      },
      fn: (store) => store.get('hot'),
      teardown: (store) => store.close(),
    });

    b.measure('set (unconditional)', {
      async setup() {
        const store = await sqliteStore({ path: ':memory:' });
        return { store, n: 0 };
      },
      fn: (ctx) => ctx.store.set(`k${ctx.n++ % 1000}`, value),
      teardown: ({ store }) => store.close(),
    });

    b.measure('set with TTL (expiry sweep pressure)', {
      async setup() {
        const store = await sqliteStore({ path: ':memory:' });
        const writes = Array.from({ length: 64 }, (_, i) => ({
          key: `ttl/${i}`,
          value: i,
          ttlMs: 1,
        }));
        await store.atomic.commit({ writes });
        return { store, n: 0 };
      },
      fn: (ctx) =>
        ctx.store.atomic.commit({
          writes: [{ key: `ttl-live/${ctx.n++ % 256}`, value, ttlMs: 60_000 }],
        }),
      teardown: ({ store }) => store.close(),
    });

    b.measure('list 100 by prefix (100-key store)', {
      async setup() {
        const store = await sqliteStore({ path: ':memory:' });
        for (let i = 0; i < 100; i++) {
          await store.set(`item/${String(i).padStart(3, '0')}`, i);
        }
        return store;
      },
      fn: (store) => store.list({ prefix: 'item/' }),
      teardown: (store) => store.close(),
    });

    b.measure('list 50 by prefix (5000-key store)', {
      async setup() {
        const store = await sqliteStore({ path: ':memory:' });
        const writes = [];
        for (let i = 0; i < 4950; i++) {
          writes.push({ key: `noise/${String(i).padStart(5, '0')}`, value: i });
        }
        for (let i = 0; i < 50; i++) {
          writes.push({ key: `target/${String(i).padStart(3, '0')}`, value: i });
        }
        await store.atomic.commit({ writes });
        return store;
      },
      fn: (store) => store.list({ prefix: 'target/' }),
      teardown: (store) => store.close(),
    });

    b.measure('atomic commit (check + write)', {
      async setup() {
        const store = await sqliteStore({ path: ':memory:' });
        await store.set('hot', value);
        return store;
      },
      async fn(store) {
        const entry = await store.atomic.getEntry('hot');
        await store.atomic.commit({
          checks: [{ key: 'hot', ifVersion: entry!.version }],
          writes: [{ key: 'hot', value }],
        });
      },
      teardown: (store) => store.close(),
    });

    b.measure('atomic commit (16-key batch write)', {
      async setup() {
        const store = await sqliteStore({ path: ':memory:' });
        const writes = Array.from({ length: 16 }, (_, i) => ({
          key: `batch/${i}`,
          value,
        }));
        return { store, writes };
      },
      fn: ({ store, writes }) => store.atomic.commit({ writes }),
      teardown: ({ store }) => store.close(),
    });
  });

  bench('sqliteStore (disk-backed)', (b) => {
    b.measure('disk get + set', {
      async setup() {
        const path = `/tmp/fino-store-bench-${Date.now()}-${Math.floor(Math.random() * 1e9)}.db`;
        const store = await sqliteStore({ path });
        await store.set('hot', value);
        return { store, path, n: 0 };
      },
      async fn(ctx) {
        await ctx.store.set(`disk/${ctx.n++ % 128}`, value);
        await ctx.store.get('hot');
      },
      async teardown({ store, path }) {
        await store.close();
        for (const suffix of ['', '-wal', '-shm']) {
          try {
            await fs.unlink(path + suffix);
          } catch {}
        }
      },
    });
  });
}
