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
import { Database, SqliteBusyError, SqliteError, sqliteAvailable } from 'fino:database/sqlite';
import { Realm } from 'fino:realm';
import { topic } from 'fino:context/topic';
import type { RetryEvent } from 'fino:retry';
import {
  openOptionalSymbol,
  optionalSqlite,
  requireSqlite,
} from 'internal:database/sqlite/bindings';
import { _offloadsStarted } from 'internal:runtime/loop';
import { env, execPath, exit, Process } from 'fino:process';
import type sqliteChildFn from './realm/fixtures/sqlite-child-fn.ts';

if (!sqliteAvailable) {
  if (env.FINO_REQUIRE_SQLITE === '1') throw new Error('sqlite required but unavailable');
  console.log('SKIP: sqlite unavailable');
  exit(0);
}

const decoder = new TextDecoder();

/**
 * Settle-tracking wrapper: `settled()` reports whether `promise` has
 * resolved or rejected yet, without consuming its outcome.
 */
function track<T>(promise: Promise<T>): { promise: Promise<T>; settled: () => boolean } {
  let done = false;
  const tracked = promise.finally(() => {
    done = true;
  });
  tracked.catch(() => {});
  return { promise: tracked, settled: () => done };
}

/** Let several 10 ms busy-retry polls run. */
const pause = (ms = 60) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

  it('waits on every exec() path while another connection holds the write lock', async (t) => {
    const path = tempPath();
    const otherPath = tempPath();
    await using holder = await Database.open(path);
    await holder.exec('CREATE TABLE t (v INTEGER)');
    await using otherHolder = await Database.open(otherPath);
    await otherHolder.exec('CREATE TABLE t (v INTEGER)');
    await using db = await Database.open(path, { busyTimeoutMs: 10_000 });
    await db.exec(`ATTACH DATABASE '${otherPath}' AS other`);
    const waits = async (label: string, run: () => Promise<void>, lock = holder) => {
      await lock.exec('BEGIN IMMEDIATE');
      const pending = track(run());
      await pause();
      t.notOk(pending.settled(), `${label} waits while another connection writes`);
      await lock.exec('ROLLBACK');
      await pending.promise;
    };

    await waits('BEGIN IMMEDIATE', () => db.exec('BEGIN IMMEDIATE'));
    await db.exec('INSERT INTO t VALUES (1); COMMIT');
    await waits('an autocommit script', () =>
      db.exec('INSERT INTO t VALUES (2); INSERT INTO t VALUES (3)'),
    );
    await waits('a write after SAVEPOINT', () =>
      db.exec('SAVEPOINT sp; INSERT INTO t VALUES (4); RELEASE SAVEPOINT sp'),
    );
    t.notOk(db.inTransaction, 'RELEASE of the outermost savepoint committed');
    // The first statement commits on its own before the second finds the
    // attached database locked; only the second waits and runs again.
    await waits(
      'a later statement of a script',
      () => db.exec('INSERT INTO t VALUES (5); INSERT INTO other.t VALUES (5)'),
      otherHolder,
    );

    const main = (await holder.prepare('SELECT v FROM t ORDER BY v').all()).map((row) =>
      Number(row.v),
    );
    t.deepEqual(main, [1, 2, 3, 4, 5], 'every statement ran exactly once');
    const attached = await otherHolder.prepare('SELECT v FROM t').all();
    t.equal(attached.length, 1, 'the statement that waited ran once');
  });

  it('waits on BEGIN inside transaction() with the connection busyTimeoutMs', async (t) => {
    const path = tempPath();
    await using holder = await Database.open(path);
    await holder.exec('CREATE TABLE t (v INTEGER)');
    await using db = await Database.open(path, { busyTimeoutMs: 10_000 });
    await holder.exec('BEGIN IMMEDIATE');
    let runs = 0;
    const tx = track(
      db._transaction('immediate', async () => {
        runs++;
        await db.prepare('INSERT INTO t VALUES (1)').run();
      }),
    );
    await pause();
    t.equal(runs, 0, 'the body waits for BEGIN IMMEDIATE');
    t.notOk(tx.settled(), 'transaction() is still waiting');
    await holder.exec('ROLLBACK');
    await tx.promise;
    t.equal(runs, 1, 'the body ran once');
    t.equal((await holder.prepare('SELECT v FROM t').all()).length, 1, 'the write committed');
  });

  it('rejects busy statements with SqliteBusyError', async (t) => {
    const path = tempPath();
    await using holder = await Database.open(path);
    await holder.exec('CREATE TABLE t (v INTEGER); INSERT INTO t VALUES (0)');
    await using db = await Database.open(path, { busyTimeoutMs: 40 });
    await using failFast = await Database.open(path);

    await holder.exec('BEGIN IMMEDIATE');
    try {
      const started = Date.now();
      await t.rejects(() => db.exec('BEGIN IMMEDIATE'), SqliteBusyError);
      t.ok(Date.now() - started >= 40, 'retried until the deadline');
      t.notOk(db.inTransaction, 'a busy BEGIN opens no transaction');
      await t.rejects(
        () => db.exec('SAVEPOINT sp; INSERT INTO t VALUES (1)'),
        SqliteBusyError,
        'a write after SAVEPOINT gives up at the deadline too',
      );
      await db.exec('ROLLBACK');
      await t.rejects(
        () => failFast.exec('INSERT INTO t VALUES (1)'),
        (error) =>
          error instanceof SqliteBusyError &&
          error instanceof SqliteError &&
          error.name === 'SqliteBusyError' &&
          (error.code & 0xff) === 5 &&
          /database is locked/.test(error.message),
        'without busyTimeoutMs a busy exec fails at once with the typed error',
      );
      await t.rejects(
        () => failFast.prepare('SELECT v FROM t').get(),
        SqliteBusyError,
        'a busy statement is typed the same way',
      );
    } finally {
      await holder.exec('ROLLBACK');
    }

    await t.rejects(
      () => db.exec('SELECT * FROM missing_table'),
      (error) => error instanceof SqliteError && !(error instanceof SqliteBusyError),
      'other failures stay plain SqliteErrors',
    );
    t.equal((await holder.prepare('SELECT v FROM t').all()).length, 1, 'no busy write applied');
  });

  it('fails a write inside a read transaction at once instead of waiting', async (t) => {
    const path = tempPath();
    await using holder = await Database.open(path);
    await holder.exec('CREATE TABLE t (v INTEGER); INSERT INTO t VALUES (0)');
    await using db = await Database.open(path, { busyTimeoutMs: 10_000 });
    await db.exec('BEGIN');
    await db.prepare('SELECT v FROM t').get();
    // Both connections now hold SHARED; neither can take the write lock.
    const reader = holder.prepare('SELECT v FROM t').iterate();
    await reader.next();
    try {
      const started = Date.now();
      await t.rejects(() => db.exec('INSERT INTO t VALUES (1)'), SqliteBusyError);
      t.ok(Date.now() - started < 5_000, 'did not wait out busyTimeoutMs');
    } finally {
      await reader.return(undefined);
      await db.exec('ROLLBACK');
    }
  });

  it('runs a whole exec() script in one native call unless a statement is busy', async (t) => {
    const script =
      'BEGIN; ' +
      Array.from({ length: 2000 }, (_, i) => `INSERT INTO t VALUES (${i});`).join(' ') +
      ' COMMIT;';
    for (const busyTimeoutMs of [0, 5000]) {
      await using db = await Database.open(tempPath(), { busyTimeoutMs });
      await db.exec('CREATE TABLE t (v INTEGER)');
      const before = _offloadsStarted();
      await db.exec(script);
      t.equal(_offloadsStarted() - before, 1, `busyTimeoutMs ${busyTimeoutMs}: one offload`);
      const row = await db.prepare('SELECT count(*) AS n FROM t').get();
      t.equal(Number(row!.n), 2000, `busyTimeoutMs ${busyTimeoutMs}: every statement ran`);
    }
  });

  it('binds a missing optional symbol as null without failing the library load', async (t) => {
    t.equal(
      openOptionalSymbol('fino_sqlite3_no_such_symbol', ['pointer'], 'i32'),
      null,
      'a symbol this libsqlite3 lacks binds as null',
    );
    t.equal(
      typeof openOptionalSymbol('sqlite3_libversion_number', [], 'i32'),
      'function',
      'a present symbol still binds',
    );
    t.ok(
      (requireSqlite().symbols.sqlite3_libversion_number!() as number) > 0,
      'the main symbol table is still loaded',
    );
    await using db = await Database.open(':memory:');
    t.equal(Number((await db.prepare('SELECT 1 AS one').get())!.one), 1, 'SQLite still works');
  });

  it('waits only in autocommit mode when libsqlite3 lacks sqlite3_txn_state', async (t) => {
    const path = tempPath();
    await using holder = await Database.open(path);
    await holder.exec('CREATE TABLE t (v INTEGER)');
    await using db = await Database.open(path, { busyTimeoutMs: 10_000 });
    const txnState = optionalSqlite.sqlite3_txn_state;
    optionalSqlite.sqlite3_txn_state = null; // as with SQLite older than 3.34
    try {
      await holder.exec('BEGIN IMMEDIATE');
      const begin = track(db.exec('BEGIN IMMEDIATE'));
      await pause();
      t.notOk(begin.settled(), 'a BEGIN from autocommit mode still waits');
      await holder.exec('ROLLBACK');
      await begin.promise;
      await db.exec('ROLLBACK');

      await holder.exec('BEGIN IMMEDIATE');
      try {
        const started = Date.now();
        await t.rejects(
          () => db.exec('SAVEPOINT sp; INSERT INTO t VALUES (1)'),
          SqliteBusyError,
          'a write inside an explicit transaction fails at once',
        );
        t.ok(Date.now() - started < 5_000, 'did not wait out busyTimeoutMs');
        await db.exec('ROLLBACK');
      } finally {
        await holder.exec('ROLLBACK');
      }
    } finally {
      optionalSqlite.sqlite3_txn_state = txnState;
    }
    t.ok(optionalSqlite.sqlite3_txn_state !== null, 'this libsqlite3 provides sqlite3_txn_state');
  });

  it('does not count a stall of this Realm against busyTimeoutMs', async (t) => {
    const path = tempPath();
    await using holder = await Database.open(path);
    await holder.exec('CREATE TABLE t (v INTEGER)');
    // Drive the busy clock explicitly so CI scheduling stalls cannot push the
    // real-time ceiling past 4 * busyTimeoutMs while the test runs.
    let now = 0;
    await using db = await Database.open(path, {
      busyTimeoutMs: 1_000,
      busyClock: () => now,
    });
    const waiter = createWaiter();
    let retries = 0;
    const subscription = topic<RetryEvent>('fino:retry').subscribe((event) => {
      if (event.name === 'fino:database/sqlite') {
        retries++;
        waiter.notify();
      }
    });
    await holder.exec('BEGIN IMMEDIATE');
    try {
      const begin = track(db.exec('BEGIN IMMEDIATE'));
      void begin.promise.then(
        () => waiter.notify(),
        () => waiter.notify(),
      );
      await waiter.waitFor(() => begin.settled() || retries >= 1);
      t.notOk(begin.settled(), 'waiter entered busy retries');
      // Advance the busy clock past busyTimeoutMs in one stall gap (still well
      // under the 4 s real-time ceiling): counting real time directly would
      // reject at the next poll, while capped gap counting credits 100 ms.
      const beforeStall = retries;
      now += 1_500;
      await waiter.waitFor(() => begin.settled() || retries > beforeStall);
      t.notOk(begin.settled(), 'the stall did not use up busyTimeoutMs');
      await holder.exec('ROLLBACK');
      await begin.promise;
      t.ok(db.inTransaction, 'BEGIN IMMEDIATE succeeded once the lock was released');
      await db.exec('ROLLBACK');
    } finally {
      subscription.dispose();
      if (holder.inTransaction) await holder.exec('ROLLBACK');
    }
  });

  it('gives up after four times busyTimeoutMs of real time however the wait was counted', async (t) => {
    const path = tempPath();
    await using holder = await Database.open(path);
    await holder.exec('CREATE TABLE t (v INTEGER)');
    let now = 0;
    await using db = await Database.open(path, {
      busyTimeoutMs: 300,
      busyClock: () => now,
    });
    // Jump the busy clock by 1 s after every busy poll: each gap counts only
    // 100 ms, so the counted wait alone would give up only after three retries.
    // The 1.2 s ceiling stops it after two retries. The lock stays held.
    let retries = 0;
    const subscription = topic<RetryEvent>('fino:retry').subscribe((event) => {
      if (event.name === 'fino:database/sqlite') {
        retries++;
        now += 1_000;
      }
    });
    await holder.exec('BEGIN IMMEDIATE');
    try {
      await t.rejects(() => db.exec('BEGIN IMMEDIATE'), SqliteBusyError);
      t.ok(now >= 1_200, `did not give up before the 1.2 s ceiling (${now} ms)`);
      t.equal(
        retries,
        2,
        `gave up at the ceiling, before the counted wait ran out (${retries} retries)`,
      );
    } finally {
      subscription.dispose();
      await holder.exec('ROLLBACK');
    }
  });

  it('does not charge pre-attempt queueing time against busyTimeoutMs', async (t) => {
    const path = tempPath();
    await using holder = await Database.open(path);
    await holder.exec('CREATE TABLE t (v INTEGER)');
    let now = 0;
    await using db = await Database.open(path, {
      busyTimeoutMs: 200,
      busyClock: () => now,
    });
    const waiter = createWaiter();
    let retries = 0;
    const subscription = topic<RetryEvent>('fino:retry').subscribe((event) => {
      if (event.name === 'fino:database/sqlite') {
        retries++;
        waiter.notify();
      }
    });
    await holder.exec('BEGIN IMMEDIATE');
    let releaseQueue!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    try {
      const queued = db._serialize(() => gate);
      const write = track(db.prepare('INSERT INTO t VALUES (1)').run());
      void write.promise.then(
        () => waiter.notify(),
        () => waiter.notify(),
      );
      // Time spent waiting behind an earlier operation on this connection
      // (even past the 4x real-time ceiling) must not consume busyTimeoutMs
      // before the first attempt actually observes SQLITE_BUSY.
      now += 1_000;
      releaseQueue();
      await queued;
      await waiter.waitFor(() => write.settled() || retries >= 1);
      t.notOk(write.settled(), 'pre-attempt queueing did not exhaust busyTimeoutMs');
      await holder.exec('ROLLBACK');
      await write.promise;
      t.equal(Number((await holder.prepare('SELECT count(*) AS n FROM t').get())!.n), 1);
    } finally {
      releaseQueue();
      subscription.dispose();
      if (holder.inTransaction) await holder.exec('ROLLBACK');
    }
  });

  it('close() ends a waiting exec() at its next poll', async (t) => {
    const path = tempPath();
    await using holder = await Database.open(path);
    await holder.exec('CREATE TABLE t (v INTEGER)');
    const db = await Database.open(path, { busyTimeoutMs: 10_000 });
    await holder.exec('BEGIN IMMEDIATE');
    try {
      const waiting = track(db.exec('BEGIN IMMEDIATE'));
      await pause(30);
      const started = Date.now();
      await db.close();
      t.ok(Date.now() - started < 2_000, 'close() did not wait out busyTimeoutMs');
      t.ok(waiting.settled(), 'the waiting exec() settled before close() finished');
      await t.rejects(() => waiting.promise, null, 'the waiting exec() rejected');
    } finally {
      await holder.exec('ROLLBACK');
    }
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
