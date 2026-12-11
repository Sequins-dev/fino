/** Tests for generic stores and their optional provider capabilities. */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { cache } from 'fino:cache';
import { Database, type DatabaseConnection } from 'fino:database';
import { SqliteBusyError } from 'fino:database/sqlite';
import { topic } from 'fino:context/topic';
import type { RetryEvent } from 'fino:retry';
import { env } from 'fino:process';
import {
  StoreConflictError,
  databaseStore,
  memoryStore,
  postgresStore,
  setIfAbsent,
  sqliteStore,
  updateStoreValue,
  type AtomicExpiringStore,
  type Store,
  type StoreCodec,
} from 'fino:store';
import { loadViewState, saveViewState } from 'fino:ui/web/state';
import { listWorkflowRuns, loadWorkflowRun, saveWorkflowRun } from 'fino:workflow';

function tmpPath(): string {
  return `/tmp/fino-store-test-${Math.floor(Math.random() * 1e9)}.db`;
}

function fakeClock(now = 1_000) {
  return {
    clock: { now: () => now },
    advance(ms: number) {
      now += ms;
    },
  };
}

function createWaiter() {
  const waiters = new Set<() => void>();
  return {
    notify() {
      for (const wake of [...waiters]) wake();
    },
    waitFor(predicate: () => boolean): Promise<void> {
      if (predicate()) return Promise.resolve();
      return new Promise((resolve) => {
        const check = () => {
          if (!predicate()) return;
          waiters.delete(check);
          resolve();
        };
        waiters.add(check);
      });
    },
  };
}

async function assertStoreContract(t: any, store: Store): Promise<void> {
  t.equal(await store.get('missing'), null);
  await store.set('item/2', { nested: { value: 1 } });
  await store.set('item/1', 'one');
  t.deepEqual(
    (await store.list({ prefix: 'item/' })).map((entry) => entry.key),
    ['item/1', 'item/2'],
    'prefix listing uses deterministic key order',
  );

  const scoped = store.namespace('child');
  await scoped.set('item/1', 'child');
  t.equal(await scoped.get('item/1'), 'child');
  t.equal(await store.get('item/1'), 'one', 'namespaces do not collide');
  t.equal(await store.delete('item/1'), true);
  t.equal(await store.delete('item/1'), false);
}

async function assertAtomicContract(t: any, store: AtomicExpiringStore): Promise<void> {
  const created = await store.atomic.commit({
    checks: [{ key: 'atomic', ifVersion: null }],
    writes: [{ key: 'atomic', value: 'one' }],
  });
  t.ok(created);
  const first = created!.writes[0]!;
  t.equal(
    await store.atomic.commit({
      checks: [{ key: 'atomic', ifVersion: null }],
      writes: [{ key: 'atomic', value: 'duplicate' }],
    }),
    null,
  );
  const updated = await store.atomic.commit({
    checks: [{ key: 'atomic', ifVersion: first.version }],
    writes: [
      { key: 'atomic', value: 'updated' },
      { key: 'related', value: { ok: true } },
    ],
  });
  t.ok(updated);
  t.notEqual(updated!.writes[0]!.version, first.version);
  t.equal(
    await store.atomic.commit({
      checks: [{ key: 'atomic', ifVersion: first.version }],
      writes: [{ key: 'related', value: { ok: false } }],
      deletes: ['atomic'],
    }),
    null,
  );
  t.equal(await store.get('atomic'), 'updated');
  t.deepEqual(await store.get('related'), { ok: true }, 'failed commits write nothing');
}

describe('fino:store', () => {
  it('memoryStore retains arbitrary values without encoding or cloning', async (t) => {
    const store = memoryStore();
    await assertStoreContract(t, store);
    const object = { bigint: 1n };
    const bytes = new Uint8Array([1, 2, 3]);
    await store.set('object', object);
    await store.set('bytes', bytes);
    t.equal(await store.get('object'), object, 'memory values retain identity');
    t.equal(await store.get('bytes'), bytes, 'memory bytes retain identity');
    await assertAtomicContract(t, store);
  });

  it('sqliteStore owns serialization and round-trips binary values', async (t) => {
    const path = tmpPath();
    const fs = new DiskFileSystem();
    const store = await sqliteStore({ path, fs });
    try {
      await assertStoreContract(t, store);
      const bytes = new Uint8Array([0, 1, 127, 255]);
      await store.set('bytes', bytes);
      await store.set('nested', { body: bytes, items: [bytes] });
      t.deepEqual(await store.get('bytes'), bytes);
      t.deepEqual(await store.get('nested'), { body: bytes, items: [bytes] });
      await t.rejects(() => store.set('bigint', 1n), /cannot encode bigint/);
      await assertAtomicContract(t, store);
    } finally {
      await store.close();
      try {
        await fs.unlink(path);
      } catch {}
    }
  });

  it('provider expiry applies to ordinary and atomic writes', async (t) => {
    const time = fakeClock();
    const store = memoryStore({ clock: time.clock });
    await store.expiration.set('ordinary', true, 50);
    const committed = await store.atomic.commit({
      writes: [{ key: 'atomic', value: true, ttlMs: 50 }],
    });
    t.ok(committed);
    time.advance(51);
    t.equal(await store.get('ordinary'), null);
    t.equal(await store.atomic.getEntry('atomic'), null);
    t.deepEqual(await store.list(), []);
  });

  it('lets a backing provider choose a non-JSON codec', async (t) => {
    const path = tmpPath();
    const fs = new DiskFileSystem();
    const codec: StoreCodec = {
      encode(value) {
        return new TextEncoder().encode((value as bigint).toString(16));
      },
      decode(bytes) {
        return BigInt(`0x${new TextDecoder().decode(bytes)}`);
      },
    };
    const store = await sqliteStore({ path, fs, codec });
    try {
      await store.set('large', 0x1234_5678_9abcn);
      t.equal(await store.get('large'), 0x1234_5678_9abcn);
    } finally {
      await store.close();
      try {
        await fs.unlink(path);
      } catch {}
    }
  });

  it('shares one root safely across generic cache and domain codecs', async (t) => {
    const root = memoryStore();
    const values = cache(root);
    await saveWorkflowRun(root, {
      runId: 'same',
      workflowId: 'example',
      status: 'done',
      cursor: 0,
      input: null,
      steps: [],
      state: {},
      signals: [],
      createdAt: 1,
      updatedAt: 2,
      result: 'workflow',
    });
    await saveViewState(root, {
      viewId: 'same',
      view: 'example',
      version: 0,
      data: { source: 'view' },
      regions: {},
      applied: [],
      createdAt: 1,
      updatedAt: 2,
      expiresAt: 10_000,
    });
    await values.set('same', 'cache');
    await root.set('same', 'application');

    t.equal((await loadWorkflowRun(root, 'same'))?.result, 'workflow');
    const listed = await listWorkflowRuns(root);
    listed[0]!.state.mutated = true;
    t.equal(
      (await loadWorkflowRun(root, 'same'))?.state.mutated,
      undefined,
      'workflow codec detaches values retained by memoryStore',
    );
    t.deepEqual((await loadViewState(root, 'same'))?.data, { source: 'view' });
    t.equal(await values.get('same'), 'cache');
    t.equal(await root.get('same'), 'application');
  });

  it('sqliteStore runs concurrent commits on one connection', async (t) => {
    const path = tmpPath();
    const fs = new DiskFileSystem();
    const store = await sqliteStore({ path });
    try {
      await Promise.all(Array.from({ length: 8 }, (_, i) => store.set(`key-${i}`, i)));
      for (let i = 0; i < 8; i++) t.equal(await store.get<number>(`key-${i}`), i);
    } finally {
      await store.close();
      try {
        await fs.unlink(path);
      } catch {}
    }
  });

  it("sqliteStore reads wait for another connection's exclusive lock", async (t) => {
    const path = tmpPath();
    const store = await sqliteStore({ path });
    await store.set('k', 'v');
    const { Database } = await import('fino:database/sqlite');
    const other = await Database.open(path);
    try {
      await other.exec('BEGIN EXCLUSIVE');
      setTimeout(() => void other.exec('COMMIT'), 50);
      t.equal(await store.get('k'), 'v', 'the read succeeds once the lock is released');
    } finally {
      await other.close();
      await store.close();
      try {
        await new DiskFileSystem().unlink(path);
      } catch {}
    }
  });
  it('sqliteStore conditional commits are atomic across connections', async (t) => {
    const path = tmpPath();
    const fs = new DiskFileSystem();
    const left = await sqliteStore({ path, fs });
    const right = await sqliteStore({ path, fs });
    const { Database: SqliteDatabase } = await import('fino:database/sqlite');
    const holder = await SqliteDatabase.open(path);
    try {
      for (let round = 0; round < 4; round++) {
        await left.set('shared', round);
        const initial = await left.atomic.getEntry('shared');
        // Both commits start while another connection holds the write lock,
        // so each BEGIN IMMEDIATE finds the database busy and has to wait,
        // and the two contend for the lock once it is released.
        await holder.exec('BEGIN IMMEDIATE');
        let settled = false;
        const pending = Promise.all([
          left.atomic.commit({
            checks: [{ key: 'shared', ifVersion: initial!.version }],
            writes: [{ key: 'shared', value: round * 2 + 1 }],
          }),
          right.atomic.commit({
            checks: [{ key: 'shared', ifVersion: initial!.version }],
            writes: [{ key: 'shared', value: round * 2 + 2 }],
          }),
        ]).finally(() => {
          settled = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 50));
        t.notOk(settled, 'both commits wait for the held write lock');
        await holder.exec('ROLLBACK');
        const results = await pending;
        t.equal(results.filter(Boolean).length, 1, 'exactly one contender commits');
        t.ok([round * 2 + 1, round * 2 + 2].includes((await left.get<number>('shared'))!));
      }
    } finally {
      await holder.close();
      await left.close();
      await right.close();
      try {
        await fs.unlink(path);
      } catch {}
    }
  });

  it('sqliteStore commits waiting on a lock survive a Realm stall longer than busyTimeoutMs', async (t) => {
    const path = tmpPath();
    const fs = new DiskFileSystem();
    // Drive the busy clock explicitly so loaded CI runners cannot push wall
    // time past the 4x real-time ceiling, while still verifying that a stall
    // longer than busyTimeoutMs (and the store's own transaction backstop)
    // does not cause either contending commit to give up.
    let now = 0;
    let leftClockReads = 0;
    let rightClockReads = 0;
    const left = await sqliteStore({
      path,
      busyTimeoutMs: 1_000,
      busyClock: () => {
        leftClockReads++;
        return now;
      },
    });
    const right = await sqliteStore({
      path,
      busyTimeoutMs: 1_000,
      busyClock: () => {
        rightClockReads++;
        return now;
      },
    });
    const { Database: SqliteDatabase } = await import('fino:database/sqlite');
    const holder = await SqliteDatabase.open(path);
    const waiter = createWaiter();
    let firstAttempts = 0;
    const subscription = topic<RetryEvent>('fino:retry').subscribe((event) => {
      if (event.name === 'fino:database/sqlite') {
        if (event.attempt === 1) firstAttempts++;
        waiter.notify();
      }
    });
    try {
      await left.set('shared', 0);
      const initial = await left.atomic.getEntry('shared');
      await holder.exec('BEGIN IMMEDIATE');
      let settled = false;
      const pending = Promise.all([
        left.atomic.commit({
          checks: [{ key: 'shared', ifVersion: initial!.version }],
          writes: [{ key: 'shared', value: 1 }],
        }),
        right.atomic.commit({
          checks: [{ key: 'shared', ifVersion: initial!.version }],
          writes: [{ key: 'shared', value: 2 }],
        }),
      ]);
      void pending.then(
        () => {
          settled = true;
          waiter.notify();
        },
        () => {
          settled = true;
          waiter.notify();
        },
      );
      // Wait until both contenders have observed SQLITE_BUSY and scheduled a retry.
      await waiter.waitFor(() => settled || firstAttempts >= 2);
      t.notOk(settled, 'both commits wait on the held write lock');
      // Simulate a Realm stall longer than busyTimeoutMs while both commits
      // wait; the lock holder was frozen with it, so the waiters must not give
      // up because of the stall.
      const leftBefore = leftClockReads;
      const rightBefore = rightClockReads;
      now += 1_500;
      await waiter.waitFor(
        () => settled || (leftClockReads > leftBefore && rightClockReads > rightBefore),
      );
      t.notOk(settled, 'neither commit gave up after the stall');
      await holder.exec('ROLLBACK');
      const results = await pending;
      t.equal(results.filter(Boolean).length, 1, 'exactly one contender commits');
    } finally {
      subscription.dispose();
      if (holder.inTransaction) await holder.exec('ROLLBACK');
      await holder.close();
      await left.close();
      await right.close();
      try {
        await fs.unlink(path);
      } catch {}
    }
  });

  it('sqliteStore honors busyTimeoutMs when a lock is never released', async (t) => {
    const path = tmpPath();
    const fs = new DiskFileSystem();
    let now = 0;
    const store = await sqliteStore({
      path,
      busyTimeoutMs: 200,
      busyClock: () => now,
    });
    const { Database: SqliteDatabase } = await import('fino:database/sqlite');
    const holder = await SqliteDatabase.open(path);
    let storeRetries = 0;
    const subscription = topic<RetryEvent>('fino:retry').subscribe((event) => {
      if (event.name === 'fino:database/sqlite') now += 50;
      if (event.name === 'fino:store') storeRetries++;
    });
    try {
      await holder.exec('BEGIN IMMEDIATE');
      await t.rejects(
        () => store.atomic.commit({ writes: [{ key: 'locked', value: 1 }] }),
        SqliteBusyError,
      );
      t.equal(now, 200, 'gave up once busyTimeoutMs was exhausted');
      t.equal(storeRetries, 0, 'store backstop did not extend past busyTimeoutMs');
    } finally {
      subscription.dispose();
      if (holder.inTransaction) await holder.exec('ROLLBACK');
      await holder.close();
      await store.close();
      try {
        await fs.unlink(path);
      } catch {}
    }
  });

  it('reclaims expired records that are never read again', async (t) => {
    const path = tmpPath();
    const fs = new DiskFileSystem();
    const time = fakeClock();
    const memory = memoryStore({ clock: time.clock });
    const sqlite = await sqliteStore({ path, clock: time.clock });
    try {
      for (const store of [memory, sqlite]) {
        for (let i = 0; i < 20; i++) await store.expiration!.set(`idle-${i}`, i, 10);
        time.advance(20);
        // Unrelated writes sweep a bounded number of expired records each.
        for (let i = 0; i < 8; i++) await store.set('live', i);
        // Rewinding the clock would resurrect any record still physically present.
        time.advance(-20);
        t.deepEqual(
          (await store.list()).map((entry) => entry.key),
          ['live'],
        );
        await store.delete('live');
      }
    } finally {
      await sqlite.close();
      try {
        await fs.unlink(path);
      } catch {}
    }
  });
});

/**
 * A `DatabaseConnection` that reports itself as PostgreSQL but executes on an
 * in-memory SQLite database after rewriting the few dialect differences the
 * store emits. It records every SQL text so tests can assert the PostgreSQL
 * dialect was generated; it does not prove a live server accepts it (see the
 * FINO_TEST_POSTGRES_URL test below).
 */
async function postgresDialectConnection(
  options: { failCommits?: number; failCode?: string } = {},
): Promise<{
  db: DatabaseConnection;
  sql: string[];
  runs: Array<{ sql: string; params: unknown[] }>;
}> {
  const inner = await Database.open(':memory:');
  const sql: string[] = [];
  const runs: Array<{ sql: string; params: unknown[] }> = [];
  let failCommits = options.failCommits ?? 0;
  const translate = (text: string) => {
    sql.push(text);
    return text
      .replaceAll('BYTEA', 'BLOB')
      .replaceAll('DOUBLE PRECISION', 'REAL')
      .replaceAll('COLLATE "C"', 'COLLATE BINARY');
  };
  const db: DatabaseConnection = {
    driver: 'postgres',
    exec: async (query) => {
      if (String(query) === 'COMMIT' && failCommits > 0) {
        failCommits--;
        sql.push('COMMIT');
        throw Object.assign(new Error('deadlock detected'), {
          code: options.failCode ?? '40P01',
        });
      }
      return inner.exec(translate(String(query)));
    },
    prepare: (query) => {
      const text = String(query);
      const stmt = inner.prepare(translate(text));
      const run = stmt.run.bind(stmt);
      stmt.run = (...params: any[]) => {
        runs.push({ sql: text, params });
        return run(...params);
      };
      return stmt;
    },
    run: async (query, ...params) => {
      using stmt = db.prepare(query);
      return await stmt.run(...params);
    },
    get: async (query, ...params) => {
      using stmt = db.prepare(query);
      return await stmt.get(...params);
    },
    all: async (query, ...params) => {
      using stmt = db.prepare(query);
      return await stmt.all(...params);
    },
    transaction: (fn) => inner.transaction(fn),
    exclusive: (fn) => inner.exclusive(fn),
    get inTransaction() {
      return inner.inTransaction ?? false;
    },
    close: () => inner.close(),
    [Symbol.asyncDispose]: () => inner.close(),
  };
  return { db, sql, runs };
}

/** Concurrent store commits inside one caller transaction take turns. */
async function assertConcurrentCommitsInCallerTransaction(
  t: {
    equal(a: unknown, b: unknown, m?: string): void;
    deepEqual(a: unknown, b: unknown, m?: string): void;
  },
  db: DatabaseConnection,
  namespace: string,
): Promise<void> {
  const store = await databaseStore(db, { namespace });
  await store.set('a', 1);
  await db.transaction(async () => {
    const results = await Promise.allSettled([
      store.atomic.commit({
        checks: [{ key: 'a', ifVersion: 'stale' }],
        writes: [{ key: 'a', value: 9 }],
      }),
      store.set('b', 2),
    ]);
    t.deepEqual(
      results.map((result) => result.status),
      ['fulfilled', 'fulfilled'],
      'neither commit hit a missing savepoint',
    );
    t.equal(
      (results[0] as PromiseFulfilledResult<unknown>).value,
      null,
      'the stale commit conflicted',
    );
  });
  t.equal(await store.get('a'), 1);
  t.equal(await store.get('b'), 2, 'the sibling write committed with the caller');
}

/** Writes reclaim expired rows that are never read again. */
async function assertSweepsExpiredRows(
  t: { equal(a: unknown, b: unknown, m?: string): void },
  db: DatabaseConnection,
  namespace: string,
): Promise<void> {
  const time = fakeClock();
  const store = await databaseStore(db, { namespace, clock: time.clock });
  for (let i = 0; i < 20; i++) await store.expiration!.set(`idle-${i}`, i, 10);
  time.advance(20);
  const count = async () =>
    Number(
      (await db
        .prepare('SELECT count(*) AS n FROM fino_store_entries WHERE namespace = ?')
        .get(namespace))!.n,
    );
  t.equal(await count(), 20, 'expired rows are still stored');
  await store.set('live', 0);
  t.equal(await count(), 13, 'one write reclaims eight expired rows');
  for (let i = 1; i < 3; i++) await store.set('live', i);
  t.equal(await count(), 1, 'only the live row remains');
}

describe('database-backed stores', () => {
  it('databaseStore honours the store contracts over a caller-owned connection', async (t) => {
    const db = await Database.open(':memory:');
    try {
      const time = fakeClock();
      const store = await databaseStore(db, { clock: time.clock });
      await assertStoreContract(t, store);
      await assertAtomicContract(t, store);
      await store.expiration!.set('ttl', 'soon', 10);
      time.advance(11);
      t.equal(await store.get('ttl'), null, 'expired entries are hidden');
      await store.close();
      t.equal(
        (await db.prepare('SELECT count(*) AS n FROM fino_store_entries').get())!.n !== undefined,
        true,
        'closing a databaseStore leaves the caller connection open',
      );
    } finally {
      await db.close();
    }
  });

  it('serializes stores that share one connection', async (t) => {
    await using db = await Database.open(':memory:');
    const left = await databaseStore(db, { namespace: 'left' });
    const right = await databaseStore(db, { namespace: 'right' });
    await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        (i % 2 ? left : right).atomic.commit({
          checks: [{ key: `k${i}`, ifVersion: null }],
          writes: [{ key: `k${i}`, value: i }],
        }),
      ),
    );
    t.equal((await left.list()).length, 8);
    t.equal((await right.list()).length, 8, 'no commit hit "transaction within a transaction"');
  });

  it('generates the PostgreSQL dialect and honours the contracts through it', async (t) => {
    const { db, sql } = await postgresDialectConnection();
    try {
      const store = await databaseStore(db);
      await assertStoreContract(t, store);
      await assertAtomicContract(t, store);
      const ddl = sql.find((text) => text.includes('CREATE TABLE'))!;
      t.match(ddl, /value BYTEA NOT NULL/);
      t.match(ddl, /expires_at DOUBLE PRECISION/);
      t.ok(sql.includes('BEGIN'), 'plain BEGIN starts commits');
      t.notOk(
        sql.some((text) => text.includes('IMMEDIATE')),
        'no SQLite-only syntax',
      );
      t.ok(
        sql.some((text) => text.includes('ORDER BY key COLLATE "C"')),
        'byte-order listing',
      );
      t.notOk(
        sql.some((text) => /INSERT OR IGNORE/.test(text)),
        'standard ON CONFLICT clauses',
      );
    } finally {
      await db.close();
    }
  });

  it('joins PostgreSQL namespaces without NUL, which TEXT columns reject', async (t) => {
    const { db } = await postgresDialectConnection();
    try {
      const store = await databaseStore(db, { namespace: 'app' });
      await store.namespace('jobs').set('nightly', 1);
      const row = await db.prepare('SELECT namespace FROM fino_store_entries').get();
      t.equal(row!.namespace, 'app\u001fjobs', 'nested namespace joined with U+001F');
      t.notOk(String(row!.namespace).includes('\0'), 'no NUL reaches the server');
      t.throws(() => store.namespace('a\u001fb'), /namespace separator/);
      t.throws(() => store.namespace('a\0b'), /NUL/);
    } finally {
      await db.close();
    }
  });

  it('keeps the SQLite NUL namespace separator for existing stores', async (t) => {
    await using db = await Database.open(':memory:');
    const store = await databaseStore(db, { namespace: 'app' });
    await store.namespace('jobs').set('nightly', 1);
    // hex() because SQLite text reads stop at the NUL.
    const row = await db.prepare('SELECT hex(namespace) AS h FROM fino_store_entries').get();
    t.equal(row!.h, '617070006A6F6273', 'stored as app NUL jobs');
  });

  it('runs commits inside a caller transaction as a savepoint', async (t) => {
    await using db = await Database.open(':memory:');
    const store = await databaseStore(db);
    await store.set('kept', 0);
    await t.rejects(
      () =>
        db.transaction(async () => {
          await store.set('rolled-back', 1);
          await store.atomic.commit({ writes: [{ key: 'kept', value: 1 }] });
          throw new Error('caller aborts');
        }),
      /caller aborts/,
    );
    t.equal(await store.get('rolled-back'), null, 'store write rolled back with the caller');
    t.equal(await store.get('kept'), 0, 'atomic commit rolled back with the caller');
    t.equal(db.inTransaction, false, 'the caller transaction is closed');
    await db.transaction(async () => {
      await store.set('committed', 2);
      t.equal(db.inTransaction, true, 'the store did not end the caller transaction early');
    });
    t.equal(await store.get('committed'), 2, 'store write committed with the caller');
  });

  it('keeps a caller statement issued during a conflicting commit', async (t) => {
    await using db = await Database.open(':memory:');
    await db.exec('CREATE TABLE audit (note TEXT)');
    const store = await databaseStore(db);
    await store.set('lock', 1);
    // The check fails inside the store transaction, which then rolls back.
    const commit = store.atomic.commit({
      checks: [{ key: 'lock', ifVersion: 'stale' }],
      writes: [{ key: 'lock', value: 2 }],
    });
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    const insert = db.prepare('INSERT INTO audit VALUES (?)').run('caller');
    t.equal(await commit, null, 'the commit reports a conflict');
    t.equal((await insert).changes, 1, 'the insert reported success');
    t.equal(
      Number((await db.prepare('SELECT count(*) AS n FROM audit').get())!.n),
      1,
      'the store rollback did not erase the caller insert',
    );
  });

  it("does not fold a store commit into another task's transaction", async (t) => {
    await using db = await Database.open(':memory:');
    await db.exec('CREATE TABLE audit (note TEXT)');
    const store = await databaseStore(db);
    let opened!: () => void;
    const open = new Promise<void>((resolve) => (opened = resolve));
    const caller = db
      .transaction(async () => {
        await db.prepare('INSERT INTO audit VALUES (?)').run('caller');
        opened();
        await new Promise((resolve) => setTimeout(resolve, 10));
        throw new Error('caller aborts');
      })
      .catch((error: Error) => error.message);
    await open;
    await store.set('independent', 1);
    t.equal(await caller, 'caller aborts');
    t.equal(await store.get('independent'), 1, 'the store commit survived the caller rollback');
    t.equal(Number((await db.prepare('SELECT count(*) AS n FROM audit').get())!.n), 0);
  });

  it('serializes concurrent commits inside a caller transaction', async (t) => {
    await using db = await Database.open(':memory:');
    await assertConcurrentCommitsInCallerTransaction(t, db, 'concurrent');
  });

  it('sweeps expired rows in databaseStore', async (t) => {
    await using db = await Database.open(':memory:');
    await assertSweepsExpiredRows(t, db, 'sweep');
  });

  it('retries a whole commit after a PostgreSQL deadlock or serialization failure', async (t) => {
    for (const failCode of ['40P01', '40001']) {
      const { db, sql } = await postgresDialectConnection({ failCommits: 2, failCode });
      try {
        const store = await databaseStore(db);
        await store.set('a', 1);
        t.equal(await store.get('a'), 1, `${failCode}: the commit succeeded on retry`);
        t.equal(sql.filter((text) => text === 'COMMIT').length, 3, 'two failures, one success');
      } finally {
        await db.close();
      }
    }
    const { db } = await postgresDialectConnection({ failCommits: 1, failCode: '23505' });
    try {
      const store = await databaseStore(db);
      await t.rejects(() => store.set('a', 1), /deadlock detected/, 'other errors are not retried');
    } finally {
      await db.close();
    }
  });

  it('retries a SQLite commit that failed with an extended SQLITE_BUSY code', async (t) => {
    const inner = await Database.open(':memory:');
    const begins: string[] = [];
    // SQLITE_BUSY_RECOVERY (261) and SQLITE_BUSY_SNAPSHOT (517): primary code 5.
    const busyCodes = [261, 517];
    const db: DatabaseConnection = {
      driver: 'sqlite',
      exec: async (query) => {
        const text = String(query);
        if (text === 'BEGIN IMMEDIATE') {
          begins.push(text);
          const code = busyCodes.shift();
          if (code !== undefined) {
            throw Object.assign(new Error('database is locked'), { code });
          }
        }
        return inner.exec(text);
      },
      prepare: (query) => inner.prepare(query),
      run: (query, ...params) => inner.run(query, ...params),
      get: (query, ...params) => inner.get(query, ...params),
      all: (query, ...params) => inner.all(query, ...params),
      transaction: (fn) => inner.transaction(fn),
      exclusive: (fn) => inner.exclusive(fn),
      get inTransaction() {
        return inner.inTransaction ?? false;
      },
      close: () => inner.close(),
      [Symbol.asyncDispose]: () => inner.close(),
    };
    try {
      const store = await databaseStore(db);
      await store.set('a', 1);
      t.equal(await store.get('a'), 1, 'the commit succeeded once the lock was free');
      t.equal(begins.length, 3, 'both extended busy codes were retried');
    } finally {
      await db.close();
    }
  });

  it('writes and deletes in key order so row locks are taken consistently', async (t) => {
    const { db, runs } = await postgresDialectConnection();
    try {
      const store = await databaseStore(db);
      await store.set('b', 0);
      await store.set('d', 0);
      runs.length = 0;
      await store.atomic.commit({
        writes: [
          { key: 'e', value: 1 },
          { key: 'a', value: 1 },
        ],
        deletes: ['d', 'b'],
      });
      const touched = runs
        .filter((run) =>
          /^\s*(INSERT INTO fino_store_entries\(namespace, key, value, version, expires_at\)\s+VALUES\(\?, \?, \?, \?, \?\)|DELETE FROM fino_store_entries WHERE namespace = \? AND key = \?)/.test(
            run.sql,
          ),
        )
        .map((run) => run.params[1]);
      t.deepEqual(touched, ['a', 'b', 'd', 'e'], 'changes applied in key order');
    } finally {
      await db.close();
    }
  });

  it('postgresStore rejects non-PostgreSQL URLs before connecting', async (t) => {
    await t.rejects(() => postgresStore({ url: 'sqlite://x.db' }), /postgres:\/\//);
  });

  it('setIfAbsent inserts once, honors TTL, and validates capabilities', async (t) => {
    const time = fakeClock();
    const store = memoryStore({ clock: time.clock });
    t.equal(await setIfAbsent(store, 'lock', 'a', { ttlMs: 50 }), true);
    t.equal(await setIfAbsent(store, 'lock', 'b', { ttlMs: 50 }), false);
    t.equal(await store.get('lock'), 'a', 'existing value is preserved');
    time.advance(51);
    t.equal(
      await setIfAbsent(store, 'lock', 'c', { ttlMs: 50 }),
      true,
      'expired key can be claimed',
    );
    t.equal(await store.get('lock'), 'c');

    const plainStore: Store = {
      get: (k) => store.get(k),
      set: (k, v) => store.set(k, v),
      delete: (k) => store.delete(k),
      list: (opts) => store.list(opts),
      namespace: (n) => store.namespace(n),
    };
    await t.rejects(() => setIfAbsent(plainStore, 'k', 1), TypeError);

    const atomicNoExpiry: Store = {
      ...plainStore,
      atomic: store.atomic,
    };
    t.equal(await setIfAbsent(atomicNoExpiry, 'no-ttl', 1), true);
    await t.rejects(() => setIfAbsent(atomicNoExpiry, 'with-ttl', 1, { ttlMs: 10 }), TypeError);

    const path = tmpPath();
    const fs = new DiskFileSystem();
    const sqlite = await sqliteStore({ path, clock: time.clock });
    try {
      t.equal(await setIfAbsent(sqlite, 'once', { ok: true }, { ttlMs: 25 }), true);
      t.equal(await setIfAbsent(sqlite, 'once', { ok: false }, { ttlMs: 25 }), false);
      t.deepEqual(await sqlite.get('once'), { ok: true });
    } finally {
      await sqlite.close();
      try {
        await fs.unlink(path);
      } catch {}
    }
  });

  it('updateStoreValue retries conflicts until all concurrent increments persist', async (t) => {
    const base = memoryStore();
    let conflicts = 0;
    const contested: AtomicExpiringStore = Object.assign(Object.create(base), {
      atomic: {
        getEntry: <T>(key: string) => base.atomic.getEntry<T>(key),
        commit: async (mutation: any) => {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          const res = await base.atomic.commit(mutation);
          if (res === null) conflicts++;
          return res;
        },
      },
    });
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        updateStoreValue<number>(contested, 'counter', (n) => (n ?? 0) + 1),
      ),
    );
    t.equal(await base.get<number>('counter'), 12, 'every increment survived contention');
    t.deepEqual(
      [...results].sort((a, b) => a - b),
      [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      'each caller observed a distinct sequential total',
    );
    t.ok(conflicts > 0, 'real commit conflicts occurred and were retried');
  });

  it('updateStoreValue supports maxAttempts exhaustion, backoff, abort, skip, delete, and multi-key mutations', async (t) => {
    const time = fakeClock();
    const base = memoryStore({ clock: time.clock });

    // Exhausted retries throw StoreConflictError with key and attempt count.
    let seenAttempts: number[] = [];
    const alwaysConflict: AtomicExpiringStore = Object.assign(Object.create(base), {
      atomic: {
        getEntry: <T>(key: string) => base.atomic.getEntry<T>(key),
        commit: async () => null,
      },
    });
    const conflictErr = await updateStoreValue<number>(
      alwaysConflict,
      'hot',
      (n, ctx) => {
        seenAttempts.push(ctx.attempt);
        return (n ?? 0) + 1;
      },
      {
        maxAttempts: 3,
        backoff: { baseDelayMs: 1, factor: 2, maxDelayMs: 10, jitter: 'none' },
      },
    ).catch((e) => e);
    t.ok(conflictErr instanceof StoreConflictError);
    t.equal(conflictErr.key, 'hot');
    t.equal(conflictErr.attempts, 3);
    t.deepEqual(seenAttempts, [1, 2, 3]);

    // Invalid maxAttempts / backoff reject eagerly.
    await t.rejects(() => updateStoreValue(base, 'k', () => 1, { maxAttempts: 0 }), RangeError);
    await t.rejects(() => updateStoreValue(base, 'k', () => 1, { maxAttempts: 1.5 }), RangeError);
    await t.rejects(
      () => updateStoreValue(base, 'k', () => 1, { backoff: { baseDelayMs: -5 } }),
      RangeError,
    );

    // Pre-aborted signal rejects with signal.reason before reading.
    const abortErr = new Error('cancelled-cas');
    await t.rejects(
      () => updateStoreValue(base, 'k', () => 1, { signal: AbortSignal.abort(abortErr) }),
      /cancelled-cas/,
    );

    // ctx.skip() leaves the store and its version completely untouched.
    await base.set('guarded', 10);
    const before = await base.atomic.getEntry<number>('guarded');
    const skipped = await updateStoreValue<number>(base, 'guarded', (n, ctx) => {
      if ((n ?? 0) >= 10) return ctx.skip();
      return (n ?? 0) + 1;
    });
    t.equal(skipped, undefined);
    const afterSkip = await base.atomic.getEntry<number>('guarded');
    t.equal(afterSkip?.version, before?.version, 'skip did not bump version');

    // ctx.ttl() overrides options.ttlMs and ctx.write() bundles companion keys atomically.
    const written = await updateStoreValue<number>(
      base,
      'head',
      (n, ctx) => {
        ctx.ttl(40);
        ctx.write({ key: 'audit/1', value: 'created' });
        return (n ?? 0) + 1;
      },
      { ttlMs: 1000 },
    );
    t.equal(written, 1);
    t.equal(await base.get('audit/1'), 'created');
    time.advance(41);
    t.equal(await base.get('head'), null, 'per-attempt TTL expired primary key');

    // ctx.remove() + ctx.delete() remove primary and companion keys atomically.
    await base.set('head', 2);
    const removed = await updateStoreValue<number>(base, 'head', (_n, ctx) => {
      ctx.delete('audit/1');
      return ctx.remove();
    });
    t.equal(removed, undefined);
    t.equal(await base.get('head'), null);
    t.equal(await base.get('audit/1'), null);

    // Updater errors propagate immediately without retrying.
    let calls = 0;
    await t.rejects(
      () =>
        updateStoreValue<number>(alwaysConflict, 'err', () => {
          calls++;
          throw new Error('domain-failure');
        }),
      /domain-failure/,
    );
    t.equal(calls, 1, 'updater throw is not retried');
  });

  it('updateStoreValue supports non-atomic fallback only when opted in', async (t) => {
    const backing = new Map<string, unknown>();
    const plainStore: Store = {
      async get<T>(key: string) {
        return (backing.has(key) ? backing.get(key) : null) as T | null;
      },
      async set(key, value) {
        backing.set(key, value);
      },
      async delete(key) {
        return backing.delete(key);
      },
      async list<T>() {
        return [...backing.entries()].map(([key, value]) => ({ key, value: value as T }));
      },
      namespace() {
        return plainStore;
      },
    };

    await t.rejects(() => updateStoreValue(plainStore, 'k', () => 1), TypeError);
    t.equal(
      await updateStoreValue<number>(plainStore, 'k', (n) => (n ?? 0) + 5, {
        allowNonAtomic: true,
      }),
      5,
    );
    t.equal(
      await updateStoreValue<number>(plainStore, 'k', (_n, ctx) => ctx.skip(), {
        allowNonAtomic: true,
      }),
      undefined,
    );
    t.equal(await plainStore.get('k'), 5, 'skip preserved value on non-atomic store');
    await t.rejects(
      () =>
        updateStoreValue<number>(
          plainStore,
          'k',
          (n, ctx) => {
            ctx.write({ key: 'other', value: 1 });
            return (n ?? 0) + 1;
          },
          { allowNonAtomic: true },
        ),
      TypeError,
      'multi-key writes are rejected on non-atomic stores',
    );
    t.equal(
      await updateStoreValue<number>(plainStore, 'k', (_n, ctx) => ctx.remove(), {
        allowNonAtomic: true,
      }),
      undefined,
    );
    t.equal(await plainStore.get('k'), null, 'remove deleted value on non-atomic store');
  });

  it('reads live and expired keys from a read-only SQLite database without attempting DELETE', async (t) => {
    const path = tmpPath();
    const fs = new DiskFileSystem();
    const time = fakeClock(1_000);
    try {
      {
        await using rw = await Database.open(path);
        const rwStore = await databaseStore(rw, { clock: time.clock });
        await rwStore.set('live', 'still-here');
        await rwStore.expiration!.set('short', 'expires-soon', 100);
      }
      // Advance past expiry before reopening read-only.
      time.advance(500);
      await using ro = await Database.open(path, { readonly: true });
      const roStore = await databaseStore(ro, { clock: time.clock });
      t.equal(await roStore.get('live'), 'still-here', 'get() reads live key on read-only DB');
      t.equal(await roStore.get('short'), null, 'get() filters expired key without writing');
      t.equal(
        (await roStore.atomic.getEntry('live'))?.value,
        'still-here',
        'atomic.getEntry() reads live key on read-only DB',
      );
      t.equal(
        await roStore.atomic.getEntry('short'),
        null,
        'atomic.getEntry() filters expired key without writing',
      );
      t.deepEqual(
        await roStore.list(),
        [{ key: 'live', value: 'still-here' }],
        'list() filters expired rows without writing',
      );
      // Confirm the expired row was not deleted during reads.
      const total = Number(
        (await ro.prepare('SELECT count(*) AS n FROM fino_store_entries').get())!.n,
      );
      t.equal(total, 2, 'reads performed no DELETE against the database');
    } finally {
      await fs.unlink(path).catch(() => {});
    }
  });

  it('computes expiresAt inside the transaction retry callback after busy backoff', async (t) => {
    await using rawDb = await Database.open(':memory:');
    const time = fakeClock(1_000);
    let busyOnce = true;
    const proxyDb: DatabaseConnection = {
      driver: rawDb.driver,
      get inTransaction(): boolean {
        return rawDb.inTransaction === true;
      },
      prepare: (sql) => rawDb.prepare(sql),
      run: (sql) => rawDb.run(sql),
      get: (sql) => rawDb.get(sql),
      all: (sql) => rawDb.all(sql),
      exec: async (sql) => {
        if (busyOnce && sql === 'BEGIN IMMEDIATE') {
          busyOnce = false;
          // Simulate clock advancing during busy retry backoff beyond ttlMs.
          time.advance(500);
          throw new SqliteBusyError('database is locked', 5);
        }
        return rawDb.exec(sql);
      },
      transaction: (fn) => rawDb.transaction(fn),
      exclusive: (fn) => rawDb.exclusive(fn),
      close: () => rawDb.close(),
      [Symbol.asyncDispose]: () => rawDb[Symbol.asyncDispose](),
    };
    const store = await databaseStore(proxyDb, { clock: time.clock });
    await store.expiration!.set('retry-ttl', 'fresh', 300);
    // Clock is now 1500; if expiresAt had been computed before the retry at 1000 + 300 = 1300,
    // the key would already be expired! Inside the retry callback it is 1500 + 300 = 1800.
    t.equal(await store.get('retry-ttl'), 'fresh', 'key retains full TTL after retry backoff');
    time.advance(299);
    t.equal(await store.get('retry-ttl'), 'fresh', 'key still live just before expiry');
    time.advance(1);
    t.equal(await store.get('retry-ttl'), null, 'key expires at retried commit time + ttlMs');
  });

  it('MemoryStore.list() and DatabaseStore.list() share code-point binary key ordering', async (t) => {
    await using db = await Database.open(':memory:');
    const mem = memoryStore();
    const sqlStore = await databaseStore(db);
    const keys = ['b', 'B', '_', 'a', 'A'];
    for (const k of keys) {
      await mem.set(k, k);
      await sqlStore.set(k, k);
    }
    const memKeys = (await mem.list()).map((e) => e.key);
    const dbKeys = (await sqlStore.list()).map((e) => e.key);
    t.deepEqual(memKeys, ['A', 'B', '_', 'a', 'b'], 'MemoryStore uses code-point binary order');
    t.deepEqual(memKeys, dbKeys, 'MemoryStore and DatabaseStore list() order match identically');
  });

  it('DatabaseStore.list() B-tree prefix range handles special LIKE chars and high-codepoint boundaries', async (t) => {
    await using db = await Database.open(':memory:');
    const store = await databaseStore(db);
    const keys = [
      'a%b/1',
      'a%b/2',
      'aXb/3',
      'a_b/1',
      'a\\b/1',
      '\ud7ff/a',
      '\ue000/b',
      '\uffff',
      '\uffff/child',
      '\ud800\udc00/astral',
    ];
    for (const k of keys) await store.set(k, k);

    t.deepEqual(
      (await store.list({ prefix: 'a%b/' })).map((e) => e.key),
      ['a%b/1', 'a%b/2'],
      'literal % in prefix does not act as wildcard',
    );
    t.deepEqual(
      (await store.list({ prefix: 'a_b/' })).map((e) => e.key),
      ['a_b/1'],
      'literal _ in prefix does not act as wildcard',
    );
    t.deepEqual(
      (await store.list({ prefix: 'a\\b/' })).map((e) => e.key),
      ['a\\b/1'],
      'literal backslash in prefix matches accurately',
    );
    t.deepEqual(
      (await store.list({ prefix: '\ud7ff' })).map((e) => e.key),
      ['\ud7ff/a'],
      'prefix ending at U+D7FF does not bleed into U+E000',
    );
    t.deepEqual(
      (await store.list({ prefix: '\uffff' })).map((e) => e.key),
      ['\uffff', '\uffff/child'],
      'prefix ending at U+FFFF stops before U+10000 astral codepoints',
    );
  });

  const postgresUrl = env.FINO_TEST_POSTGRES_URL;
  it(
    'postgresStore honours the store contracts on a live server',
    { skip: postgresUrl ? false : 'set FINO_TEST_POSTGRES_URL to run against PostgreSQL' },
    async (t) => {
      const namespace = `test-${Math.floor(Math.random() * 1e9)}`;
      const left = await postgresStore({ url: postgresUrl!, namespace });
      const right = await postgresStore({ url: postgresUrl!, namespace });
      try {
        await assertStoreContract(t, left);
        await assertAtomicContract(t, left);
        const bytes = new Uint8Array([0, 1, 255]);
        await left.set('bytes', { bytes });
        t.deepEqual(await right.get('bytes'), { bytes });
        await left.set('shared', 0);
        const initial = await left.atomic.getEntry('shared');
        const results = await Promise.all(
          [left, right].map((store, i) =>
            store.atomic.commit({
              checks: [{ key: 'shared', ifVersion: initial!.version }],
              writes: [{ key: 'shared', value: i + 1 }],
            }),
          ),
        );
        t.equal(results.filter(Boolean).length, 1, 'exactly one contender commits');
        await left.namespace('child').set('nested', 'value');
        t.equal(await right.namespace('child').get('nested'), 'value', 'nested namespaces work');
        await using db = await Database.open(postgresUrl!);
        const inside = await databaseStore(db, { namespace });
        await t.rejects(
          () =>
            db.transaction(async () => {
              await inside.set('rolled-back', 1);
              throw new Error('caller aborts');
            }),
          /caller aborts/,
        );
        t.equal(await left.get('rolled-back'), null, 'savepoint rolled back with the caller');
        await db.exec('CREATE TEMP TABLE store_audit (note text)');
        const conflict = inside.atomic.commit({
          checks: [{ key: 'shared', ifVersion: 'stale' }],
          writes: [{ key: 'shared', value: 9 }],
        });
        await new Promise<void>((resolve) => queueMicrotask(resolve));
        const insert = db.prepare('INSERT INTO store_audit VALUES (?)').run('caller');
        t.equal(await conflict, null);
        t.equal((await insert).changes, 1);
        t.equal(
          Number((await db.prepare('SELECT count(*) AS n FROM store_audit').get())!.n),
          1,
          'a conflicting commit rollback kept the concurrent caller insert',
        );
        await left.namespace('child').delete('nested');
        await assertConcurrentCommitsInCallerTransaction(t, db, `${namespace}-concurrent`);
        await assertSweepsExpiredRows(t, db, `${namespace}-sweep`);
        await db.exec(`DELETE FROM fino_store_entries WHERE namespace LIKE '${namespace}-%'`);
      } finally {
        for (const entry of await left.list()) await left.delete(entry.key);
        await left.close();
        await right.close();
      }
    },
  );
});
