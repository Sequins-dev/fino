/**
 * Benchmarks for fino:store providers.
 *
 * The SQLite store runs on the generic database-store core shared with
 * `databaseStore()` and `postgresStore()`, so these numbers also bound the
 * per-operation overhead of that core (statement preparation, the per-connection
 * operation queue, and the codec).
 */
import { bench } from 'fino:bench';
import { memoryStore, sqliteStore } from 'fino:store';

const memory = memoryStore();
const sqlite = await sqliteStore({ path: ':memory:' });
const value = { name: 'Ada', tags: ['math', 'engines'], score: 9.5 };
await memory.set('hot', value);
await sqlite.set('hot', value);
for (let i = 0; i < 100; i++) await sqlite.set(`item/${String(i).padStart(3, '0')}`, i);

let n = 0;
bench('memoryStore', (b) => {
  b.measure('get', () => memory.get('hot'));
  b.measure('set', () => memory.set(`k${n++ % 1000}`, value));
});
bench('sqliteStore', (b) => {
  b.measure('get', () => sqlite.get('hot'));
  b.measure('set', () => sqlite.set(`k${n++ % 1000}`, value));
  b.measure('list 100 by prefix', () => sqlite.list({ prefix: 'item/' }));
  b.measure('atomic commit (check + write)', async () => {
    const entry = await sqlite.atomic.getEntry('hot');
    await sqlite.atomic.commit({
      checks: [{ key: 'hot', ifVersion: entry!.version }],
      writes: [{ key: 'hot', value }],
    });
  });
});
