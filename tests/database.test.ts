import { describe, it } from 'fino:test/test';
import {
  Database,
  quoteIdentifier,
  sql,
  type DatabaseStatement,
  type SqlFragment,
} from 'fino:database';
import { sqliteAvailable } from 'fino:database/sqlite';
import { env } from 'fino:process';
import type { DatabaseConnection } from 'fino:database';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sibling nested transactions started together must not interleave their
 * savepoints: rolling one back may not discard the other's work.
 */
async function assertSiblingScopesAreIsolated(
  t: {
    equal(a: unknown, b: unknown, m?: string): void;
    deepEqual(a: unknown, b: unknown, m?: string): void;
  },
  db: DatabaseConnection,
  table: string,
): Promise<void> {
  await db.transaction(async () => {
    const results = await Promise.allSettled([
      db.transaction(async () => {
        await db.exec(`INSERT INTO ${table} VALUES ('x')`);
        await delay(5);
        throw new Error('x fails');
      }),
      db.transaction(async () => {
        await delay(1);
        await db.exec(`INSERT INTO ${table} VALUES ('y')`);
        await db.transaction(async () => {
          await db.exec(`INSERT INTO ${table} VALUES ('y-inner')`);
        });
      }),
    ]);
    t.deepEqual(
      results.map((result) => result.status),
      ['rejected', 'fulfilled'],
    );
  });
  const rows = await db.prepare(`SELECT v FROM ${table} ORDER BY v`).all();
  t.deepEqual(
    rows.map((row) => row.v),
    ['y', 'y-inner'],
    'the failed sibling rolled back alone and the other committed',
  );
}
if (!sqliteAvailable) {
  if (process.env['FINO_REQUIRE_SQLITE'] === '1')
    throw new Error('libsqlite3 not found and FINO_REQUIRE_SQLITE=1');
  console.log('SKIP: libsqlite3 not found');
  process.exit(0);
}
describe('fino:database facade', () => {
  it('routes :memory: and sqlite URLs to SQLite without losing query behavior', async (t) => {
    await using db = await Database.open(':memory:');
    t.equal(db.driver, 'sqlite');
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
    await db.prepare('INSERT INTO t (name) VALUES (?)').run('Ada');
    const row = await db.prepare('SELECT name FROM t WHERE id = ?').get(1n);
    t.equal(row!.name, 'Ada');
  });
  it('renders tagged SQL fragments for SQLite and Postgres placeholders', (t) => {
    const fragment = sql`SELECT ${sql.identifier('user id')} FROM ${sql.identifier('users')} WHERE id = ${42} AND name IN (${sql.join(['Ada', 'Grace'])})`;
    t.equal(
      fragment.text('postgres'),
      'SELECT "user id" FROM "users" WHERE id = $1 AND name IN ($2, $3)',
    );
    t.equal(
      fragment.text('sqlite'),
      'SELECT "user id" FROM "users" WHERE id = ? AND name IN (?, ?)',
    );
    t.deepEqual(fragment.values, [42, 'Ada', 'Grace']);
  });
  it('rejects unsafe SQL identifiers', (t) => {
    t.throws(() => sql.identifier('users; DROP TABLE users'), /identifier/i);
    t.equal(quoteIdentifier('users'), '"users"');
    t.equal(quoteIdentifier('with "quotes"'), '"with ""quotes"""');
    t.throws(() => quoteIdentifier(''), TypeError);
    t.throws(() => quoteIdentifier('a\0b'), TypeError);
    t.equal(quoteIdentifier('user id', { strict: true }), '"user id"');
    t.throws(() => quoteIdentifier('with "quotes"', { strict: true }), TypeError);
  });
  it('recognizes SqlFragment values without relying on classes', (t) => {
    const fragment: SqlFragment = sql`SELECT ${1}`;
    t.equal(fragment.kind, 'sql');
    t.deepEqual(fragment.values, [1]);
  });
  it("keeps other tasks' statements out of an open transaction", async (t) => {
    await using db = await Database.open(':memory:');
    await db.exec('CREATE TABLE t (name TEXT)');
    let release!: () => void;
    const paused = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const open = new Promise<void>((resolve) => (started = resolve));
    const rolledBack = db
      .transaction(async () => {
        await db.prepare('INSERT INTO t VALUES (?)').run('inside');
        started();
        await paused;
        throw new Error('abort');
      })
      .catch((error: Error) => error.message);
    await open;
    const outside = db.prepare('INSERT INTO t VALUES (?)').run('outside');
    const outsideExec = db.exec("INSERT INTO t VALUES ('exec')");
    release();
    t.equal(await rolledBack, 'abort');
    t.equal((await outside).changes, 1);
    await outsideExec;
    const rows = await db.prepare('SELECT name FROM t ORDER BY name').all();
    t.deepEqual(
      rows.map((row) => row.name),
      ['exec', 'outside'],
      'statements from other tasks waited and survived the rollback',
    );
  });
  it('runs sibling nested transactions one after another', async (t) => {
    await using db = await Database.open(':memory:');
    await db.exec('CREATE TABLE siblings (v TEXT)');
    await assertSiblingScopesAreIsolated(t, db, 'siblings');
  });
  it('nests transaction() as a savepoint inside an open transaction', async (t) => {
    await using db = await Database.open(':memory:');
    await db.exec('CREATE TABLE t (name TEXT)');
    await db.transaction(async () => {
      await db.exec("INSERT INTO t VALUES ('outer')");
      await t.rejects(
        () =>
          db.transaction(async () => {
            await db.exec("INSERT INTO t VALUES ('inner')");
            throw new Error('inner fails');
          }),
        /inner fails/,
      );
      t.equal(db.inTransaction, true, 'the outer transaction stays open');
      await db.transaction(() => db.exec("INSERT INTO t VALUES ('kept')"));
    });
    const rows = await db.prepare('SELECT name FROM t ORDER BY name').all();
    t.deepEqual(
      rows.map((row) => row.name),
      ['kept', 'outer'],
      'a failed savepoint rolls back alone',
    );
    await t.rejects(
      () =>
        db.transaction(async () => {
          await db.transaction(() => db.exec("INSERT INTO t VALUES ('nested')"));
          throw new Error('outer fails');
        }),
      /outer fails/,
    );
    t.equal(
      Number((await db.prepare("SELECT count(*) AS n FROM t WHERE name = 'nested'").get())!.n),
      0,
      'a released savepoint still rolls back with its outer transaction',
    );
  });
  it('holds the connection for exclusive() sections and steps iterators between them', async (t) => {
    await using db = await Database.open(':memory:');
    await db.exec('CREATE TABLE t (n INTEGER)');
    for (let n = 1; n <= 3; n++) await db.prepare('INSERT INTO t VALUES (?)').run(n);
    const order: string[] = [];
    const rows: number[] = [];
    let iterate!: () => void;
    const stepped = new Promise<void>((resolve) => (iterate = resolve));
    const reader = (async () => {
      for await (const row of db.prepare('SELECT n FROM t ORDER BY n').iterate()) {
        rows.push(Number(row.n));
        if (rows.length === 1) {
          iterate();
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
      }
    })();
    await stepped;
    const section = db.exclusive(async () => {
      order.push('section start');
      await db.exec('BEGIN IMMEDIATE');
      await db.exec('INSERT INTO t VALUES (4)');
      await new Promise((resolve) => setTimeout(resolve, 10));
      await db.exec('ROLLBACK');
      order.push('section end');
    });
    const other = db
      .prepare('SELECT count(*) AS n FROM t')
      .get()
      .then((row) => {
        order.push(`count ${row!.n}`);
      });
    await Promise.all([reader, section, other]);
    t.deepEqual(order, ['section start', 'section end', 'count 3'], 'outside reads waited');
    t.equal(rows.length, 3, 'the iterator finished without holding the section');
    t.ok(!rows.includes(4), "the iterator never saw the section's uncommitted row");
  });
  it('serializes values(), iterateValues(), and columns() with an active transaction', async (t) => {
    await using db = await Database.open(':memory:');
    await db.exec('CREATE TABLE t (name TEXT)');
    await db.run('INSERT INTO t VALUES (?)', 'committed');
    let release!: () => void;
    const paused = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const open = new Promise<void>((resolve) => (started = resolve));
    const events: string[] = [];
    const rolledBack = db
      .transaction(async () => {
        await db.run('INSERT INTO t VALUES (?)', 'uncommitted');
        events.push('tx-open');
        started();
        await paused;
        events.push('tx-abort');
        throw new Error('abort');
      })
      .catch((error: Error) => error.message);
    await open;
    const valuesStmt = db.prepare('SELECT name FROM t ORDER BY name');
    const iterStmt = db.prepare('SELECT name FROM t ORDER BY name');
    const colsStmt = db.prepare('SELECT name FROM t');
    try {
      const valuesCall = valuesStmt.values().then((rows) => {
        events.push('values');
        return rows;
      });
      const iterCall = (async () => {
        const out: unknown[][] = [];
        for await (const row of iterStmt.iterateValues()) {
          if (out.length === 0) events.push('iterateValues');
          out.push(row);
        }
        return out;
      })();
      const colsCall = colsStmt.columns().then((cols) => {
        events.push('columns');
        return cols;
      });
      await delay(15);
      t.deepEqual(
        events,
        ['tx-open'],
        'values(), iterateValues(), and columns() wait while transaction is active',
      );
      release();
      t.equal(await rolledBack, 'abort');
      const [valuesRows, iterRows, cols] = await Promise.all([valuesCall, iterCall, colsCall]);
      t.deepEqual(valuesRows, [['committed']], 'values() never observed uncommitted row');
      t.deepEqual(iterRows, [['committed']], 'iterateValues() never observed uncommitted row');
      t.equal(cols[0]!.name, 'name', 'columns() resolved after transaction settled');
      t.ok(
        events.indexOf('tx-abort') < events.indexOf('values') &&
          events.indexOf('tx-abort') < events.indexOf('iterateValues') &&
          events.indexOf('tx-abort') < events.indexOf('columns'),
        'all three completed after the transaction rolled back',
      );
    } finally {
      valuesStmt.finalize();
      iterStmt.finalize();
      colsStmt.finalize();
    }
  });
  it('finalizes prepared statements automatically with using disposal', async (t) => {
    await using db = await Database.open(':memory:');
    await db.exec('CREATE TABLE t (id INTEGER, name TEXT)');
    await db.run('INSERT INTO t VALUES (?, ?)', 1, 'Ada');
    let plainRef: DatabaseStatement | undefined;
    {
      using stmt = db.prepare('SELECT name FROM t WHERE id = ?');
      plainRef = stmt;
      t.equal((await stmt.get(1))!.name, 'Ada');
    }
    await t.rejects(
      () => plainRef!.get(1),
      /finalized/i,
      'plain statement finalized on scope exit',
    );

    let fragmentRef: DatabaseStatement | undefined;
    await t.rejects(async () => {
      using stmt = db.prepare(sql`SELECT name FROM t WHERE id = ${1}`);
      fragmentRef = stmt;
      t.equal((await stmt.get())!.name, 'Ada');
      throw new Error('boom');
    }, /boom/);
    await t.rejects(
      () => fragmentRef!.get(),
      /finalized/i,
      'fragment statement finalized even when scope throws',
    );
  });
  it('provides one-shot run(), get(), all(), and fragment exec() without leaking statements', async (t) => {
    await using db = await Database.open(':memory:');
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
    const inserted = await db.run('INSERT INTO t (name) VALUES (?)', 'Ada');
    t.equal(inserted.changes, 1);
    await db.exec(sql`INSERT INTO t (name) VALUES (${'Grace'})`);
    t.equal((await db.get('SELECT name FROM t WHERE name = :name', { name: 'Ada' }))!.name, 'Ada');
    t.equal(await db.get('SELECT name FROM t WHERE name = ?', 'Missing'), undefined);
    const rows = await db.all(sql`SELECT name FROM t ORDER BY name`);
    t.deepEqual(
      rows.map((row) => row.name),
      ['Ada', 'Grace'],
    );
    await t.rejects(() => db.run('INSERT INTO missing_table VALUES (?)', 1), /no such table/i);
    await t.rejects(() => db.get('SELECT * FROM missing_table'), /no such table/i);
    await t.rejects(() => db.all('SELECT * FROM missing_table'), /no such table/i);
    await t.rejects(() => db.exec(sql`INSERT INTO missing_table VALUES (${1})`), /no such table/i);
  });
});

describe('fino:database facade on a live PostgreSQL server', () => {
  const options = {
    skip: env.FINO_TEST_POSTGRES_URL ? false : 'FINO_TEST_POSTGRES_URL is not set',
  };
  it('runs sibling nested transactions one after another', options, async (t) => {
    await using db = await Database.open(env.FINO_TEST_POSTGRES_URL!);
    await db.exec('CREATE TEMP TABLE siblings (v text)');
    await assertSiblingScopesAreIsolated(t, db, 'siblings');
  });
});
