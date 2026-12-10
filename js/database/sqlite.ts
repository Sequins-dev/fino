/**
 * fino:database/sqlite — SQLite database access via system libsqlite3.
 *
 * Useful references:
 *
 * - SQLite C API: https://www.sqlite.org/c3ref/intro.html
 * - SQLite transactions: https://www.sqlite.org/lang_transaction.html
 *
 * Uses dlopen to load the system-installed `libsqlite3`, trying the path in a
 * `FINO_SQLITE_LIBRARY` environment variable first when it is set. The re-exported
 * `sqliteAvailable` flag reports whether those bindings loaded, so code that
 * may run without system SQLite can branch instead of catching. Release
 * coverage requires the library to be present; CI should set
 * `FINO_REQUIRE_SQLITE=1` when running SQLite tests so missing bindings fail
 * the lane instead of skipping it. All file I/O is routed through the realm's
 * FileSystem provider via a JS-implemented sqlite3_vfs, so virtual providers
 * (MemoryFileSystem, S3FileSystem, etc.) work transparently.
 *
 * The release baseline focuses on core connection, statement, transaction,
 * vector-helper, extension-loading, and VFS-backed file behavior. SQLite-native
 * behavior that is already available through SQL or PRAGMA should be used
 * directly, except lock waiting: `PRAGMA busy_timeout` has no effect through
 * Fino's VFS, so pass `DatabaseOptions.busyTimeoutMs` instead. Node-style
 * convenience APIs for backup, serialize/deserialize, and broader
 * WAL/concurrency parity are outside this baseline.
 *
 * ## Supported SQLite C/VFS subset
 *
 * `Database` covers the core C API lifecycle used by this module:
 * open/close, prepare/step/finalize, parameter binding, column reads,
 * transactions through SQL, and trusted extension loading. It does not wrap
 * backup or serialization convenience APIs; use SQLite SQL,
 * PRAGMA statements, or native extensions for those features.
 *
 * Fino's JavaScript `sqlite3_vfs` implements the file operations SQLite needs
 * for normal database and journal I/O through the active `FileSystem` provider:
 * open, delete, access, full-pathname, read, write, truncate, sync, file size,
 * sector size, device characteristics, locking, unlock, reserved-lock checks,
 * randomness, sleep, current time, and last-error callbacks.
 *
 * Deterministic file controls are supported for lock state, size hints, chunk
 * size, file pointer, last errno, persistent WAL state, powersafe overwrite,
 * disabled mmap size, moved-file checks, lock timeout, and data version.
 * Unsupported controls such as VFS name/proxy hooks, PRAGMA interception,
 * temp-filename allocation, atomic write groups, size limits, reserve bytes,
 * external-reader, checksum-file, null-I/O, and filestat return
 * `SQLITE_NOTFOUND` so SQLite can use its normal fallback paths.
 *
 * Usage:
 * ```ts no_run
 *   import { Database } from 'fino:database/sqlite';
 *   const db = await Database.open('/path/to.db');
 *   await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
 *   const stmt = db.prepare('INSERT INTO t VALUES (?, ?)');
 *   await stmt.run(1n, 'hello');
 *   const rows = await db.prepare('SELECT * FROM t').all();
 *   await db.close();
 * ```
 */
import { SerialExecutor } from 'internal:serial-executor';
import { retry } from 'fino:retry';
import { Context } from 'fino:context';
import { Pointer } from 'fino:ffi';
import { DiskFileSystem } from 'fino:file';
import type { FileSystem } from 'internal:file/provider';
import { env } from 'internal:process';
import { offload } from 'internal:runtime/loop';
import { registerShutdownHook } from 'internal:shutdown';
import { isSqliteBusyError as isDialectSqliteBusyError } from 'internal:database/dialect';
import {
  sqliteAvailable,
  requireSqlite,
  optionalSqlite,
  cstr,
  readCStr,
  dbErrMsg,
  SQLITE_OK,
  SQLITE_BUSY,
  SQLITE_ROW,
  SQLITE_DONE,
  SQLITE_OPEN_READONLY,
  SQLITE_OPEN_READWRITE,
  SQLITE_OPEN_CREATE,
  SQLITE_OPEN_FULLMUTEX,
} from 'internal:database/sqlite/bindings';
import { Statement, type SqliteStatementHost } from 'internal:database/sqlite/statement';
import { FinoVFS } from 'internal:database/sqlite/vfs';

/**
 * `true` when the SQLite native bindings are available in this runtime.
 *
 * Check this before opening a database in code that may run without system
 * `libsqlite3`. SQLite operations call `requireSqlite()` internally and throw
 * when the bindings are unavailable.
 *
 * ```ts no_run
 * import { sqliteAvailable, Database } from 'fino:database/sqlite';
 *
 * if (sqliteAvailable) {
 *   const db = await Database.open(':memory:');
 *   await db.close();
 * }
 * ```
 */
export { sqliteAvailable };
export { Statement, type SqlValue, type SqliteColumn } from 'internal:database/sqlite/statement';
export { vec, vecDecode } from 'internal:database/sqlite/vec';

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------
/**
 * Options for opening a SQLite database.
 *
 * Options control the filesystem provider, open mode, and INTEGER result
 * mapping for the connection. They are read once by `Database.open()`;
 * changing the object afterwards has no effect on the connection.
 *
 * ```ts no_run
 * import { Database } from 'fino:database/sqlite';
 *
 * const db = await Database.open('/data/app.db', {
 *   readonly: true,
 *   safeIntegers: false,
 * });
 * await db.close();
 * ```
 */
export interface DatabaseOptions {
  /**
   * FileSystem provider used by Fino's SQLite VFS.
   *
   * Defaults to a new `DiskFileSystem`. Supplying a custom provider lets SQLite
   * read and write through virtual filesystems — a database file, its journal,
   * and its WAL all flow through this provider rather than direct disk I/O.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   * import { DiskFileSystem } from 'fino:file';
   *
   * const db = await Database.open('/data/app.db', { fs: new DiskFileSystem() });
   * await db.close();
   * ```
   */
  fs?: FileSystem;
  /**
   * Open the database in read-only mode.
   *
   * The default is `false`, which opens read-write and creates the database if
   * needed. Read-only connections reject writes at SQLite level and fail when
   * the file does not exist.
   */
  readonly?: boolean;
  /**
   * Return INTEGER columns as `bigint` when true.
   *
   * The default is `true`. Set to `false` to coerce INTEGER results to
   * JavaScript `number`, accepting precision loss for values outside the safe
   * integer range. This does not affect `lastInsertRowid`, which is always a
   * `bigint`.
   */
  safeIntegers?: boolean;
  /**
   * How long, in milliseconds, a statement waits for another connection's
   * lock before failing with `database is locked`.
   *
   * The default is `0`: fail immediately, as before. When positive, every
   * statement path waits: `exec()` (each statement of a script separately,
   * including `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT` and `RELEASE`),
   * `transaction()`, `run`/`get`/`all` and the first step of `iterate()`
   * retry asynchronously every 10 ms (through `fino:retry`, so virtual time
   * applies). Retries never re-run a statement that already returned rows to
   * the caller or a statement that ran before it in the same script. A busy
   * `COMMIT` keeps its transaction open and waits too. The one exception, as
   * with SQLite's own busy handler, is a write inside a transaction that has
   * only read so far: it fails at once, because the writer it would wait for
   * may be waiting for this connection's read lock. Once the time has passed
   * the statement rejects with `SqliteBusyError`. `PRAGMA busy_timeout`
   * does not apply to Fino's VFS, so use this option instead.
   *
   * The time is counted between polls, and one gap counts at most 100 ms:
   * when this Realm cannot run for longer (an overloaded machine, a long
   * synchronous task), a lock holder in the same Realm was frozen too, so
   * that stall does not use up the timeout. This only helps when the holder
   * shares the stall; a holder in another Realm or process keeps running.
   * Either way a wait never lasts more than four times `busyTimeoutMs` in
   * real time: past that it rejects however the time was counted.
   *
   * Telling a read transaction apart needs `sqlite3_txn_state`, from SQLite
   * 3.34. With an older libsqlite3 nothing inside an explicit transaction
   * waits (a busy `COMMIT` included): only autocommit statements and the
   * `BEGIN` that opens a transaction do.
   *
   * A waiting `exec()` script stays this connection's current operation:
   * iterator steps and every other call on the connection queue behind it.
   * `close()` ends the wait instead: the next poll (within about 10 ms)
   * rejects because the connection is closing, then the connection closes.
   * Nothing else cancels it. The limit applies to each
   * busy statement, not the script: the wait restarts whenever the script
   * gets past one, so a script that meets several busy statements can hold
   * the connection for a multiple of this time.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open('/data/app.db', { busyTimeoutMs: 5000 });
   * await db.close();
   * ```
   */
  busyTimeoutMs?: number;
  /**
   * Clock (in milliseconds) used to measure busy-wait gaps and the real-time
   * ceiling. Defaults to `Date.now`. Lets tests drive stall and ceiling edges
   * without tying them to the wall clock.
   *
   * @internal
   */
  busyClock?: () => number;
}

type TransactionMode = 'deferred' | 'immediate' | 'exclusive';
type TransactionOptions = { busyTimeoutMs?: number };
const TRANSACTION_BEGIN: Record<TransactionMode, string> = {
  deferred: 'BEGIN',
  immediate: 'BEGIN IMMEDIATE',
  exclusive: 'BEGIN EXCLUSIVE',
};
const TRANSACTION_RETRY_DELAY_MS = 10;
/**
 * The most one gap between busy polls counts toward `busyTimeoutMs`. Polls
 * normally land every 10 ms; a longer gap means this Realm could not run (an
 * overloaded machine, a long synchronous task), and the connection holding
 * the lock, often in the same process, was likely frozen too, so the gap
 * says nothing about how long the lock is held.
 */
const BUSY_GAP_CREDIT_MS = 100;
/**
 * However the waiting was counted, a busy wait gives up once this many times
 * `busyTimeoutMs` of real time has passed. Counting gaps only helps when the
 * lock holder stalls with this Realm; a holder in another Realm or process
 * keeps running, and a Realm that is slow but never frozen would otherwise
 * wait without bound.
 */
const BUSY_WALL_LIMIT_FACTOR = 4;

function normalizeBusyTimeout(value: number | undefined): number {
  const timeout = value ?? 0;
  return Number.isFinite(timeout) ? Math.max(0, Math.floor(timeout)) : 0;
}

/**
 * Return `true` when `error` represents a SQLite `SQLITE_BUSY` failure —
 * either a `SqliteBusyError` instance or an error carrying `SQLITE_BUSY`
 * (or one of its extended result codes) in `error.code`.
 *
 * ```ts no_run
 * import { Database, isSqliteBusyError } from 'fino:database/sqlite';
 *
 * await using db = await Database.open('/data/app.db');
 * try {
 *   await db.exec('BEGIN IMMEDIATE');
 * } catch (error) {
 *   if (isSqliteBusyError(error)) console.log('database is locked');
 * }
 * ```
 */
export function isSqliteBusyError(error: unknown): boolean {
  return error instanceof SqliteBusyError || isDialectSqliteBusyError(error);
}

/** `sqlite3_txn_state`: a transaction that has read but not written. */
const SQLITE_TXN_READ = 1;

function retryWhileBusy<T>(
  attempt: () => Promise<T>,
  timeoutMs: number,
  allowed: () => boolean = () => true,
  progress: () => unknown = () => undefined,
  now: () => number = Date.now,
): Promise<T> {
  let waited = 0;
  let last: number | undefined;
  let ceiling = Infinity;
  let mark = progress();
  return retry(attempt, {
    name: 'fino:database/sqlite',
    maxAttempts: Infinity,
    baseDelayMs: TRANSACTION_RETRY_DELAY_MS,
    factor: 1,
    jitter: 'none',
    retryOn: (error) => {
      if (!isSqliteBusyError(error) || !allowed()) return false;
      const current = now();
      const reached = progress();
      if (last === undefined || reached !== mark) {
        mark = reached;
        waited = 0;
        last = current;
        ceiling = current + BUSY_WALL_LIMIT_FACTOR * timeoutMs;
        return timeoutMs > 0;
      }
      waited += Math.min(Math.max(0, current - last), BUSY_GAP_CREDIT_MS);
      last = current;
      return waited < timeoutMs && current < ceiling;
    },
  });
}

/**
 * A failed SQLite call. `code` is the SQLite result code (an extended code
 * when SQLite reports one).
 *
 * ```ts no_run
 * import { Database, SqliteError } from 'fino:database/sqlite';
 *
 * const db = await Database.open(':memory:');
 * try {
 *   await db.exec('SELECT * FROM missing');
 * } catch (error) {
 *   if (error instanceof SqliteError) console.log(error.code);
 * }
 * await db.close();
 * ```
 */
export class SqliteError extends Error {
  /** SQLite result code, such as `1` (`SQLITE_ERROR`). */
  readonly code: number;

  constructor(message: string, code: number) {
    super(message);
    this.name = 'SqliteError';
    this.code = code;
  }
}

/**
 * Another connection held a conflicting lock (`SQLITE_BUSY`) for the whole
 * wait the connection's `busyTimeoutMs` allows (counted as described there,
 * and never more than four times that in real time), or at once when that
 * option is `0`.
 *
 * The failed statement made no change. After a busy `COMMIT` the transaction
 * is still open: commit again later or roll it back.
 *
 * ```ts no_run
 * import { Database, SqliteBusyError } from 'fino:database/sqlite';
 *
 * const db = await Database.open('/data/app.db', { busyTimeoutMs: 1000 });
 * try {
 *   await db.exec('BEGIN IMMEDIATE');
 *   await db.exec('COMMIT');
 * } catch (error) {
 *   if (error instanceof SqliteBusyError) console.log('still locked');
 * }
 * await db.close();
 * ```
 */
export class SqliteBusyError extends SqliteError {
  constructor(message: string, code: number) {
    super(message, code);
    this.name = 'SqliteBusyError';
  }
}

/** A typed error for a failed SQLite result code. */
function sqliteError(message: string, code: number): SqliteError {
  return (code & 0xff) === SQLITE_BUSY
    ? new SqliteBusyError(message, code)
    : new SqliteError(message, code);
}

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------
/** Connections whose transaction the current async flow is running inside. */
const openTransactions = new Context<ReadonlySet<Database>>('sqlite transactions');

/**
 * SQLite database connection backed by Fino's SQLite VFS.
 *
 * Open connections with `Database.open()`. The connection owns a native
 * `sqlite3*` pointer and a per-connection VFS registration; call `close()` when
 * finished. Close finalizes any statements that were not explicitly finalized.
 * A Realm shutdown hook closes a connection that was not closed explicitly so
 * its process-global SQLite VFS registration cannot outlive the Realm.
 * Methods throw after the connection has been closed.
 *
 * ```ts no_run
 * import { Database } from 'fino:database/sqlite';
 *
 * const db = await Database.open(':memory:');
 * await db.exec('CREATE TABLE t (value TEXT)');
 * await db.close();
 * ```
 */
export class Database implements SqliteStatementHost {
  readonly #ptr: ArrayBuffer;
  readonly #vfs: FinoVFS | null;
  readonly #safeIntegers: boolean;
  #closed = false;
  #vectorsAvailable: boolean | null = null;
  #statements = new Set<Statement>();
  #opQueue = new SerialExecutor();
  #transactions = new SerialExecutor();
  #shutdownRegistration: { dispose(): void } | null;
  readonly #busyTimeoutMs: number;
  readonly #busyClock: () => number;

  private constructor(
    ptr: ArrayBuffer,
    vfs: FinoVFS | null,
    safeIntegers: boolean,
    busyTimeoutMs = 0,
    busyClock: () => number = Date.now,
  ) {
    this.#busyTimeoutMs = busyTimeoutMs;
    this.#busyClock = busyClock;
    this.#ptr = ptr;
    this.#vfs = vfs;
    this.#safeIntegers = safeIntegers;
    this.#shutdownRegistration = registerShutdownHook(() => this.close());
  }

  /**
   * Internal sqlite3 pointer for statement helpers.
   *
   * This getter exposes the native pointer wrapper used by this module. It is
   * public for `Statement` integration but is not needed by normal application
   * code. The value is a Fino pointer buffer containing the `sqlite3*` address
   * and becomes invalid after `close()`.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * console.log(db.ptr.byteLength);
   * await db.close();
   * ```
   */
  get ptr(): ArrayBuffer {
    return this.#ptr;
  }

  /**
   * Open a database at `path`. Use `':memory:'` for an in-memory database.
   * Pass `{ fs }` to route I/O through a custom FileSystem provider.
   *
   * By default, the database opens read-write and is created if missing.
   * `{ readonly: true }` opens read-only. Each connection registers a private
   * Fino VFS name so file operations go through the chosen filesystem provider,
   * and a Realm shutdown hook unregisters it if the connection is leaked.
   * Unnamed temporary files and journals use private in-memory storage, released
   * on close, even when the main database uses a disk-backed provider.
   * Throws when SQLite is unavailable, open fails, or VFS registration fails.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:', { safeIntegers: true });
   * await db.close();
   * ```
   */
  static async open(path: string, opts: DatabaseOptions = {}): Promise<Database> {
    const s = requireSqlite().symbols;
    const fs = opts.fs ?? new DiskFileSystem();
    // Per-database VFS with a unique name so multiple open databases don't collide.
    const vfsName = `fino-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const vfs = new FinoVFS(fs as FileSystem, vfsName);
    vfs.register(false);
    const pathBuf = cstr(path);
    const ppDb = new ArrayBuffer(8);
    // FULLMUTEX (serialized) mode: offloaded connection calls run on whichever
    // blocking-pool thread the Realm visits, and although the per-connection
    // queue prevents overlap, the connection-internal mutex is cheap insurance.
    let flags = SQLITE_OPEN_FULLMUTEX;
    if (opts.readonly) {
      flags |= SQLITE_OPEN_READONLY;
    } else {
      flags |= SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE;
    }
    const error = await offload(() => {
      const rc = s.sqlite3_open_v2(pathBuf, Pointer.of(ppDb), flags, vfs.nameCstrPointer) as number;
      if (rc === SQLITE_OK) return null;
      // On failure ppDb may still hold a handle that carries the message.
      const dbAddr = new DataView(ppDb).getBigUint64(0, true);
      const msg = dbAddr !== 0n ? dbErrMsg(ppDb) : `error code ${rc}`;
      if (dbAddr !== 0n) s.sqlite3_close_v2(ppDb);
      return msg;
    });
    if (error !== null) {
      vfs.unregister();
      throw new Error(`sqlite3_open_v2: ${error}`);
    }
    return new Database(
      ppDb,
      vfs,
      opts.safeIntegers ?? true,
      normalizeBusyTimeout(opts.busyTimeoutMs),
      opts.busyClock ?? Date.now,
    );
  }

  /**
   * Execute one or more SQL statements with no result rows.
   *
   * Best for schema setup, pragmas, transaction control and simple SQL
   * batches; any result rows are discarded. Use `prepare()` for parameter
   * binding or reading result rows. Treat this as a trusted-SQL-only API:
   * never concatenate untrusted user input into `exec()` strings. The
   * statements run in order as one operation on this connection, in a single
   * native call unless one fails busy; that statement then waits for up to
   * `busyTimeoutMs` on its own, then rejects with `SqliteBusyError`. While it
   * waits, iterator steps and other calls on this connection queue behind it;
   * `close()` ends the wait at the next poll. A failed statement stops the
   * script, and the statements before it stay applied. Throws on SQL errors
   * or when the database is closed.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * await db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)');
   * await db.close();
   * ```
   */
  exec(sql: string): Promise<void> {
    this.#checkOpen();
    return this.#exec(sql, this.#busyTimeoutMs);
  }

  #exec(sql: string, busyTimeoutMs: number): Promise<void> {
    const script = cstr(sql);
    return this._serialize(async () => {
      if (busyTimeoutMs <= 0) return offload(() => this.#execAll(script));
      const cursor = { offset: 0 };
      const run = () => offload(() => this.#execFrom(script, cursor));
      await retryWhileBusy(
        run,
        busyTimeoutMs,
        () => this.#mayWaitWhileBusy(),
        () => cursor.offset,
        this.#busyClock,
      );
    });
  }

  #execAll(script: Uint8Array): void {
    this.#checkOpen();
    const rc = requireSqlite().symbols.sqlite3_exec!(this.#ptr, script, null, null, null) as number;
    if (rc !== SQLITE_OK) throw sqliteError(`sqlite3_exec: ${dbErrMsg(this.#ptr)}`, rc);
  }

  #execFrom(script: Uint8Array, cursor: { offset: number }): void {
    this.#checkOpen();
    const s = requireSqlite().symbols;
    const end = script.length - 1; // the trailing NUL
    const base = Pointer.addr(script);
    const stmt = new ArrayBuffer(8);
    const stmtOut = Pointer.of(stmt)!;
    const tailWord = new BigUint64Array(1);
    const tailOut = Pointer.of(tailWord)!;
    const stmtWord = new BigUint64Array(stmt);
    while (cursor.offset < end) {
      const view = script.subarray(cursor.offset);
      const rc = s.sqlite3_prepare_v2!(this.#ptr, view, view.length, stmtOut, tailOut) as number;
      if (rc !== SQLITE_OK) {
        throw sqliteError(`sqlite3_exec: ${dbErrMsg(this.#ptr)}`, rc);
      }
      const tail = tailWord[0]!;
      const next = tail === 0n ? end : Number(tail - base);
      if (stmtWord[0] !== 0n) {
        try {
          let step: number;
          do step = s.sqlite3_step!(stmt) as number;
          while (step === SQLITE_ROW);
          if (step !== SQLITE_DONE) {
            throw sqliteError(`sqlite3_exec: ${dbErrMsg(this.#ptr)}`, step);
          }
        } finally {
          s.sqlite3_finalize!(stmt);
        }
      }
      if (next <= cursor.offset) return;
      cursor.offset = next;
    }
  }

  #mayWaitWhileBusy(): boolean {
    if (!this.#ptr) return false;
    const txnState = optionalSqlite.sqlite3_txn_state;
    if (txnState === null) return this.#autocommit();
    return txnState(this.#ptr, null) !== SQLITE_TXN_READ;
  }

  /**
   * Compile a SQL statement and return a reusable Statement.
   * Compilation is lazy — it happens on the first `.run/.get/.all/.iterate` call.
   *
   * Throws immediately if the database is closed. SQL syntax errors are thrown
   * later when the statement first compiles.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * const stmt = db.prepare('SELECT ? AS value');
   * console.log(await stmt.get(123));
   * stmt.finalize();
   * await db.close();
   * ```
   */
  prepare(sql: string): Statement {
    this.#checkOpen();
    const stmt = new Statement(this, sql, this.#safeIntegers ?? true);
    this.#statements.add(stmt);
    return stmt;
  }

  /**
   * Run `fn` strictly after every previously queued operation on this
   * connection.
   *
   * @internal
   */
  _serialize<T>(fn: () => Promise<T>): Promise<T> {
    return this.#opQueue.run(fn);
  }

  /**
   * Run a synchronous native call once no queued operation is pending.
   *
   * @internal
   */
  _whenIdle(fn: () => void): void {
    if (this.#opQueue.pending === 0) fn();
    else void this.#opQueue.run(async () => fn());
  }

  /**
   * Run `attempt` again while it fails with `SQLITE_BUSY`, up to the
   * connection's `busyTimeoutMs`, unless the connection holds a read
   * transaction.
   *
   * @internal
   */
  _whileBusy<T>(attempt: () => Promise<T>): Promise<T> {
    if (this.#busyTimeoutMs <= 0) return attempt();
    return retryWhileBusy(
      attempt,
      this.#busyTimeoutMs,
      () => this.#mayWaitWhileBusy(),
      undefined,
      this.#busyClock,
    );
  }

  /**
   * Construct a typed `SqliteError` or `SqliteBusyError` for a failed SQLite
   * result code. Used by `Statement`.
   *
   * @internal
   */
  _makeError(message: string, code: number): SqliteError {
    return sqliteError(message, code);
  }

  #autocommit(): boolean {
    if (!this.#ptr) return false;
    return (requireSqlite().symbols.sqlite3_get_autocommit!(this.#ptr) as number) !== 0;
  }

  /**
   * Stop tracking a statement that has been explicitly finalized.
   *
   * @internal
   */
  _untrackStatement(stmt: Statement): void {
    this.#statements.delete(stmt);
  }

  /**
   * Run `fn` in a transaction with an explicit SQLite locking mode.
   *
   * @internal
   */
  async _transaction<T>(
    mode: TransactionMode,
    fn: () => Promise<T>,
    options: TransactionOptions = {},
  ): Promise<T> {
    this.#checkOpen();
    const held = openTransactions.get();
    if (held?.has(this)) return this.#runTransaction(mode, fn, options);
    const inside = new Set(held);
    inside.add(this);
    return this.#transactions.run(() =>
      openTransactions.runWithValue(inside, () => this.#runTransaction(mode, fn, options)),
    );
  }

  async #runTransaction<T>(
    mode: TransactionMode,
    fn: () => Promise<T>,
    options: TransactionOptions,
  ): Promise<T> {
    this.#checkOpen();
    await this.#exec(
      TRANSACTION_BEGIN[mode],
      options.busyTimeoutMs === undefined
        ? this.#busyTimeoutMs
        : normalizeBusyTimeout(options.busyTimeoutMs),
    );
    try {
      const result = await fn();
      // A busy COMMIT keeps the transaction open; exec() waits it out.
      await this.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        await this.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  }

  /**
   * Run `fn` inside a BEGIN/COMMIT transaction. Rolls back on throw.
   *
   * The transaction starts with `BEGIN`, commits if `fn` resolves, and attempts
   * `ROLLBACK` if `fn` throws, then rethrows `fn`'s error. The resolved value
   * is whatever `fn` returned. Concurrent calls on one connection wait for each
   * other. Calling `transaction()` from inside `fn` on the same connection
   * rejects as a nested transaction; this helper does not create savepoints.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * await db.exec('CREATE TABLE t (value TEXT)');
   * await db.transaction(async () => {
   *   await db.prepare('INSERT INTO t VALUES (?)').run('ok');
   * });
   * await db.close();
   * ```
   */
  async transaction<T>(fn: () => Promise<T>): Promise<T> {
    return this._transaction('deferred', fn);
  }

  /**
   * Whether an explicit transaction is open on this connection (SQLite is not
   * in autocommit mode).
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * await db.exec('BEGIN');
   * console.log(db.inTransaction); // true
   * await db.close();
   * ```
   */
  get inTransaction(): boolean {
    this.#checkOpen();
    return !this.#autocommit();
  }

  /**
   * Whether the current sqlite build supports extension loading and sqlite-vec
   * was found. Probed lazily on first access.
   *
   * The probe tries `FINO_SQLITE_VEC_PATH` first when present, then common
   * platform paths, and returns `true` only when sqlite-vec actually loaded.
   * A failed probe caches `false`. Access may enable extension loading on the
   * connection.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * console.log(db.vectorsAvailable);
   * await db.close();
   * ```
   */
  get vectorsAvailable(): boolean {
    this.#checkOpen();
    if (this.#vectorsAvailable !== null) return this.#vectorsAvailable;
    this.#vectorsAvailable = this.#probeVectors();
    return this.#vectorsAvailable;
  }

  #probeVectors(): boolean {
    const s = requireSqlite().symbols;
    const rc = s.sqlite3_enable_load_extension(this.#ptr, 1) as number;
    if (rc !== SQLITE_OK) return false;
    const candidates = [
      '/opt/homebrew/lib/sqlite-vec.dylib',
      '/usr/local/lib/sqlite-vec.dylib',
      '/usr/lib/sqlite-vec.so',
      'vec0.so',
    ];
    const envPath = env['FINO_SQLITE_VEC_PATH'];
    if (envPath) candidates.unshift(envPath);
    const ppErr = new ArrayBuffer(8);
    for (const p of candidates) {
      try {
        if (p.startsWith('/')) {
          try {
            const fs = new DiskFileSystem();
            fs.statSync(p);
          } catch {
            continue;
          }
        } else if (!envPath || p !== envPath) {
          continue;
        }
        const rc2 = s.sqlite3_load_extension(
          this.#ptr,
          Pointer.of(cstr(p)),
          null,
          Pointer.of(ppErr),
        ) as number;
        if (rc2 === SQLITE_OK) return true;
      } catch {}
    }
    return false;
  }

  /**
   * Load a SQLite extension from `path`. Requires a SQLite build with
   * extension loading enabled (e.g. Homebrew sqlite on macOS).
   *
   * Loading an extension executes native code inside the current process. Only
   * load trusted extension libraries from trusted paths.
   *
   * The optional `entryPoint` symbol is passed through to
   * `sqlite3_load_extension`. Throws when an absolute `path` does not exist,
   * with SQLite's extension error message when loading fails, and if the
   * database is closed.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * db.loadExtension('/usr/local/lib/sqlite-vec.dylib');
   * await db.close();
   * ```
   */
  loadExtension(path: string, entryPoint?: string): void {
    this.#checkOpen();
    if (path.startsWith('/')) {
      try {
        const fs = new DiskFileSystem();
        fs.statSync(path);
      } catch {
        throw new Error(`sqlite3_load_extension: extension not found: ${path}`);
      }
    }
    const s = requireSqlite().symbols;
    const ppErr = new ArrayBuffer(8);
    s.sqlite3_enable_load_extension(this.#ptr, 1);
    const rc = s.sqlite3_load_extension(
      this.#ptr,
      Pointer.of(cstr(path)),
      entryPoint ? Pointer.of(cstr(entryPoint)) : null,
      Pointer.of(ppErr),
    ) as number;
    if (rc !== SQLITE_OK) {
      const errAddr = new DataView(ppErr).getBigUint64(0, true);
      const msg = errAddr !== 0n ? readCStr(ppErr) : `error ${rc}`;
      requireSqlite().symbols.sqlite3_free(ppErr);
      throw new Error(`sqlite3_load_extension: ${msg}`);
    }
  }

  /**
   * Number of rows changed by the most recent DML statement.
   *
   * This mirrors `sqlite3_changes()` for the connection. It is meaningful after
   * INSERT, UPDATE, DELETE, and similar statements. It throws only if SQLite
   * bindings are unavailable.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * await db.exec('CREATE TABLE t (value TEXT)');
   * await db.prepare('INSERT INTO t VALUES (?)').run('x');
   * console.log(db.changes);
   * await db.close();
   * ```
   */
  get changes(): number {
    return requireSqlite().symbols.sqlite3_changes(this.#ptr) as number;
  }

  /**
   * Row ID of the most recent INSERT.
   *
   * This mirrors `sqlite3_last_insert_rowid()` and returns a `bigint`
   * regardless of `safeIntegers`, because rowids may exceed JavaScript's safe
   * integer range.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * await db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
   * await db.prepare('INSERT INTO t DEFAULT VALUES').run();
   * console.log(db.lastInsertRowid);
   * await db.close();
   * ```
   */
  get lastInsertRowid(): bigint {
    return requireSqlite().symbols.sqlite3_last_insert_rowid(this.#ptr) as bigint;
  }

  /**
   * Close the database and unregister the VFS.
   *
   * Calling `close()` more than once is allowed. The close runs after any
   * in-flight queued operations, and any statements created by this connection
   * are finalized before the native database handle is closed. Explicit close
   * also removes the fallback Realm shutdown hook.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * await db.close();
   * ```
   */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#shutdownRegistration?.dispose();
    this.#shutdownRegistration = null;
    await this._serialize(() =>
      offload(() => {
        for (const stmt of Array.from(this.#statements)) stmt._release();
        this.#statements.clear();
        requireSqlite().symbols.sqlite3_close_v2(this.#ptr);
        if (this.#vfs) this.#vfs.unregister();
      }),
    );
  }

  /**
   * Alias for `close()`, letting a connection participate in `await using`
   * declarations for automatic cleanup at scope exit.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * {
   *   await using db = await Database.open(':memory:');
   *   await db.exec('CREATE TABLE t (value TEXT)');
   * } // db.close() runs here
   * ```
   */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  #checkOpen(): void {
    if (this.#closed) throw new Error('Database is closed');
  }
}
