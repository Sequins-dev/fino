/**
 * Regression tests for sqlite concurrency:
 *
 * - interleaved statement execution on one connection (used to race
 *   blocking-pool threads inside one sqlite3* and segfault or hang; now
 *   serialized by the per-connection operation queue),
 * - real advisory locking between connections (the VFS used to no-op
 *   xLock/xUnlock),
 * - file-backed sqlite inside a child realm (the FFI bridge used to attach
 *   promise reactions in the wrong realm, deadlocking VFS trampolines),
 * - synchronous statement cleanup during an in-flight operation (it entered
 *   the connection mutex on the Realm thread while a pool thread held it
 *   waiting for that Realm to run a VFS callback).
 */
import { describe, it } from 'fino:test/test';
import { Database, sqliteAvailable } from 'fino:database/sqlite';
import { Realm } from 'fino:realm';
import { env, execPath, exit, Process } from 'fino:process';
import type sqliteChildFn from './realm/fixtures/sqlite-child-fn.ts';

if (!sqliteAvailable) {
  if (env.FINO_REQUIRE_SQLITE === '1') throw new Error('sqlite required but unavailable');
  console.log('SKIP: sqlite unavailable');
  exit(0);
}

const decoder = new TextDecoder();

function tempPath(): string {
  return `/tmp/fino-sqlite-conc-${Math.floor(Math.random() * 1e9)}.db`;
}

describe('sqlite concurrency', () => {
  it('interleaves statements on one connection safely', async (t) => {
    await using db = await Database.open(tempPath());
    await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
    const ins = db.prepare('INSERT INTO t (v) VALUES (?)');
    for (let i = 0; i < 50; i++) await ins.run(`row-${i}`);
    ins.finalize();
    const a = db.prepare('SELECT * FROM t WHERE id % 2 = 0');
    const b = db.prepare('SELECT * FROM t WHERE id % 2 = 1');
    const c = db.prepare('SELECT COUNT(*) AS n FROM t');
    const [ra, rb, rc] = await Promise.all([a.all(), b.all(), c.get()]);
    a.finalize();
    b.finalize();
    c.finalize();
    t.equal(ra.length, 25, 'even rows returned');
    t.equal(rb.length, 25, 'odd rows returned');
    t.equal(Number(rc!.n), 50, 'concurrent count saw all rows');
  });
  it('interleaves other work between iterate() steps', async (t) => {
    await using db = await Database.open(tempPath());
    await db.exec('CREATE TABLE t (v INTEGER)');
    const ins = db.prepare('INSERT INTO t (v) VALUES (?)');
    for (let i = 0; i < 5; i++) await ins.run(i);
    ins.finalize();
    const counter = db.prepare('SELECT COUNT(*) AS n FROM t');
    const seen: number[] = [];
    const iterStmt = db.prepare('SELECT v FROM t ORDER BY v');
    for await (const row of iterStmt.iterate()) {
      seen.push(Number(row.v));
      const mid = await counter.get();
      t.equal(Number(mid!.n), 5, `count works mid-iteration at row ${row.v}`);
    }
    iterStmt.finalize();
    counter.finalize();
    t.deepEqual(seen, [0, 1, 2, 3, 4], 'iteration produced every row in order');
  });
  it('locks writers against each other across connections', async (t) => {
    const path = tempPath();
    await using a = await Database.open(path);
    await a.exec('PRAGMA busy_timeout=0');
    await a.exec('CREATE TABLE t (v INTEGER)');
    await using b = await Database.open(path);
    await b.exec('PRAGMA busy_timeout=0');
    await a.exec('BEGIN IMMEDIATE');
    await a.exec('INSERT INTO t (v) VALUES (1)');
    let blocked = false;
    try {
      await b.exec('BEGIN IMMEDIATE');
      await b.exec('ROLLBACK');
    } catch (err) {
      blocked = true;
      t.ok(
        /locked|busy/i.test(err instanceof Error ? err.message : ''),
        `second writer saw the lock: ${err instanceof Error ? err.message : err}`,
      );
    }
    t.ok(blocked, 'concurrent write transaction was refused while the first held the lock');
    await a.exec('COMMIT');
    await b.exec('BEGIN IMMEDIATE');
    await b.exec('INSERT INTO t (v) VALUES (2)');
    await b.exec('COMMIT');
    const rows = await a.prepare('SELECT COUNT(*) AS n FROM t').all();
    t.equal(Number(rows[0]!.n), 2, 'both writes landed once the lock was released');
  });
  it('runs concurrent transactions on one connection one after another', async (t) => {
    const path = tempPath();
    await using db = await Database.open(path);
    await db.exec('CREATE TABLE t (v INTEGER)');
    const insert = (value: number) =>
      db.transaction(async () => {
        await db.prepare('INSERT INTO t (v) VALUES (?)').run(value);
        // Yield mid-transaction so the other caller's BEGIN would land inside it.
        await new Promise((resolve) => setTimeout(resolve, 5));
        await db.prepare('INSERT INTO t (v) VALUES (?)').run(value + 100);
        return value;
      });
    t.deepEqual(await Promise.all([insert(1), insert(2), insert(3)]), [1, 2, 3]);
    const rows = await db.prepare('SELECT v FROM t ORDER BY rowid').all();
    t.deepEqual(
      rows.map((row) => Number(row.v)),
      [1, 101, 2, 102, 3, 103],
      'each transaction ran whole, in call order',
    );
  });
  it('rejects a nested transaction on the same connection instead of waiting', async (t) => {
    const path = tempPath();
    await using db = await Database.open(path);
    await using other = await Database.open(`${path}-other`);
    await db.exec('CREATE TABLE t (v INTEGER)');
    await other.exec('CREATE TABLE t (v INTEGER)');
    await db.transaction(async () => {
      await db.prepare('INSERT INTO t (v) VALUES (1)').run();
      await t.rejects(
        () => db.transaction(async () => {}),
        /within a transaction/,
        'the same connection reports the nesting',
      );
      await other.transaction(async () => {
        await other.prepare('INSERT INTO t (v) VALUES (2)').run();
      });
    });
    t.equal(Number((await db.prepare('SELECT COUNT(*) AS n FROM t').all())[0]!.n), 1);
    t.equal(Number((await other.prepare('SELECT COUNT(*) AS n FROM t').all())[0]!.n), 1);
  });
  it('runs file-backed sqlite inside a child realm', async (t) => {
    const realm = new Realm<typeof sqliteChildFn>({
      entry: new URL('./realm/fixtures/sqlite-child-fn.ts', import.meta.url).pathname,
    });
    const result = await realm.call(tempPath());
    t.equal(result, 42, 'child realm completed VFS-backed sqlite work');
  });
  it('waits for in-flight operations before synchronous statement cleanup', async (t) => {
    // A deadlock here would wedge a reactor thread of this runner, so the
    // scenario runs in its own process under a deadline.
    const fixture = new URL('./fixtures/sqlite-sync-call-in-flight.ts', import.meta.url).pathname;
    const proc = new Process(execPath, ['run', fixture, tempPath()]);
    proc.stdin.close();
    const output = (async () => {
      let out = '';
      for await (const chunk of proc.stdout) out += decoder.decode(chunk);
      for await (const _ of proc.stderr) {
      }
      return out;
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), 30_000);
    });
    const status = await Promise.race([proc.wait(), deadline]);
    clearTimeout(timer);
    if (status === 'timeout') proc.kill(9);
    const out = await output;
    t.notEqual(status, 'timeout', `cleanup deadlocked after: ${JSON.stringify(out)}`);
    t.equal(out, 'finalize: done\niterate: done\nok\n');
  });
  it('rejects the next row once a statement is finalized mid-iteration', async (t) => {
    await using db = await Database.open(tempPath());
    await db.exec('CREATE TABLE t (v INTEGER); INSERT INTO t VALUES (1), (2)');
    const stmt = db.prepare('SELECT v FROM t ORDER BY v');
    const rows = stmt.iterate();
    t.equal(Number((await rows.next()).value!.v), 1);
    stmt.finalize();
    await t.rejects(() => rows.next(), /Statement is finalized/);
    const after = db.prepare('SELECT COUNT(*) AS n FROM t');
    t.equal(Number((await after.get())!.n), 2, 'the connection is still usable');
    after.finalize();
  });
  it('frees a finalize deferred behind an operation exactly once', async (t) => {
    const path = tempPath();
    const db = await Database.open(path);
    await db.exec('CREATE TABLE t (v INTEGER)');
    const stmt = db.prepare('SELECT v FROM t');
    await stmt.all();
    const write = db.exec('INSERT INTO t VALUES (1)');
    stmt.finalize();
    await t.rejects(() => stmt.all(), /Statement is finalized/);
    await write;
    await db.close();
    await using reopened = await Database.open(path);
    const count = reopened.prepare('SELECT COUNT(*) AS n FROM t');
    t.equal(Number((await count.get())!.n), 1, 'the queued write landed before the free');
    count.finalize();
  });
  it("waits for another connection's lock on reads when busyTimeoutMs is set", async (t) => {
    const path = tempPath();
    await using a = await Database.open(path);
    await a.exec('CREATE TABLE t (v INTEGER); INSERT INTO t VALUES (1)');
    await using failFast = await Database.open(path);
    await using patient = await Database.open(path, { busyTimeoutMs: 5000 });
    await a.exec('BEGIN EXCLUSIVE');
    await t.rejects(
      () => failFast.prepare('SELECT v FROM t').get(),
      /database is locked/,
      'without busyTimeoutMs a locked read still fails at once',
    );
    let released = false;
    const release = setTimeout(() => {
      released = true;
      void a.exec('COMMIT');
    }, 50);
    try {
      const row = await patient.prepare('SELECT v FROM t').get();
      t.ok(released, 'the read waited for the lock to be released');
      t.equal(Number(row!.v), 1, 'get() succeeds after the lock is released');
    } finally {
      clearTimeout(release);
    }
    await a.exec('BEGIN EXCLUSIVE');
    setTimeout(() => void a.exec('COMMIT'), 30);
    t.equal((await patient.prepare('SELECT v FROM t').all()).length, 1, 'all() waits too');
    await a.exec('BEGIN EXCLUSIVE');
    setTimeout(() => void a.exec('COMMIT'), 30);
    const iterated: unknown[] = [];
    for await (const row of patient.prepare('SELECT v FROM t').iterate()) iterated.push(row.v);
    t.equal(iterated.length, 1, 'iterate() waits for its first step');
    await a.exec('BEGIN EXCLUSIVE');
    setTimeout(() => void a.exec('COMMIT'), 30);
    t.equal(
      (await patient.prepare('INSERT INTO t VALUES (2)').run()).changes,
      1,
      'an autocommit write waits too',
    );
  });

  it('gives up on a busy read once busyTimeoutMs has passed', async (t) => {
    const path = tempPath();
    await using a = await Database.open(path);
    await a.exec('CREATE TABLE t (v INTEGER)');
    await using b = await Database.open(path, { busyTimeoutMs: 40 });
    await a.exec('BEGIN EXCLUSIVE');
    const started = Date.now();
    try {
      await t.rejects(() => b.prepare('SELECT v FROM t').get(), /database is locked/);
      t.ok(Date.now() - started >= 40, 'retried until the deadline');
    } finally {
      await a.exec('COMMIT');
    }
  });
});
