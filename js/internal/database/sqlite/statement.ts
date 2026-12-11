/**
 * internal:database/sqlite/statement — SQLite FFI parameter/column marshaling
 * and the `Statement` prepared-statement class.
 *
 * Re-exported publicly by `fino:database/sqlite`.
 *
 * @internal
 */
import { Pointer } from 'fino:ffi';
import { decodeUtf8, encodeUtf8 } from 'internal:encoding';
import { offload } from 'internal:runtime/loop';
import {
  requireSqlite,
  cstr,
  readCStr,
  dbErrMsg,
  SQLITE_OK,
  SQLITE_ROW,
  SQLITE_DONE,
  SQLITE_INTEGER,
  SQLITE_FLOAT,
  SQLITE3_TEXT,
  SQLITE_BLOB,
  SQLITE_NULL,
} from 'internal:database/sqlite/bindings';

const SCRATCH_SIZE = 4096;
const _utf8Encoder = new TextEncoder();
const _bindScratch = new Uint8Array(SCRATCH_SIZE);
const _bindScratchPtr = Pointer.of(_bindScratch);
const _readScratch = new Uint8Array(SCRATCH_SIZE);
const ITERATE_BATCH_SIZE = 32;

type SqliteSymbols = ReturnType<typeof requireSqlite>['symbols'];

// SQLITE_TRANSIENT = (sqlite3_destructor_type)(-1): tells sqlite to copy the value.
const _TRANSIENT = (() => {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setBigUint64(0, 18446744073709551615n, true);
  return buf;
})();

/**
 * Minimal connection contract required by {@link Statement} so this module
 * avoids a circular dependency on `fino:database/sqlite`.
 *
 * @internal
 */
export interface SqliteStatementHost {
  readonly ptr: ArrayBuffer;
  _serialize<T>(fn: () => Promise<T>): Promise<T>;
  _whenIdle(fn: () => void): void;
  _whileBusy<T>(attempt: () => Promise<T>): Promise<T>;
  _untrackStatement(stmt: Statement): void;
  _makeError(message: string, code: number): Error;
}

/**
 * Values accepted for SQLite parameter binding and returned from result rows.
 *
 * `null` and `undefined` bind as SQL NULL. A whole `number` or a `bigint`
 * binds as INTEGER; fractional numbers bind as REAL. Strings bind as UTF-8
 * text, and `Uint8Array` binds as BLOB. Reads map back the same way: INTEGER
 * columns decode as `bigint` (or `number` when `safeIntegers` is `false`),
 * TEXT as string, BLOB as `Uint8Array`, and NULL as `null`.
 *
 * ```ts no_run
 * import { Database } from 'fino:database/sqlite';
 *
 * const db = await Database.open(':memory:');
 * await db.exec('CREATE TABLE t (id INTEGER, score REAL, name TEXT, data BLOB)');
 * await db.prepare('INSERT INTO t VALUES (?, ?, ?, ?)')
 *   .run(1n, 0.5, 'ada', new Uint8Array([1, 2]));
 * await db.close();
 * ```
 */
export type SqlValue = null | undefined | bigint | number | string | Uint8Array;

/**
 * One result column of a prepared statement, as reported by
 * `Statement.columns()`.
 *
 * `declaredType` is the column's declared type from `CREATE TABLE` (via
 * `sqlite3_column_decltype`), or `null` for an expression or a column with no
 * declared type. SQLite is dynamically typed, so values may still differ from
 * the declaration.
 */
export interface SqliteColumn {
  /** Result column name, or its zero-based index when unnamed. */
  name: string;
  /** Declared type text such as `'INTEGER'` or `'VARCHAR(20)'`; `null` when none. */
  declaredType: string | null;
}

/** Read a single result column from a stepped `sqlite3_stmt*`. */
export function readColumn(
  stmtPtr: ArrayBuffer,
  col: number,
  safeIntegers: boolean,
  symbols?: SqliteSymbols,
): SqlValue {
  const s = symbols ?? requireSqlite().symbols;
  const type = s.sqlite3_column_type!(stmtPtr, col) as number;
  switch (type) {
    case SQLITE_NULL:
      return null;
    case SQLITE_INTEGER: {
      const v = s.sqlite3_column_int64!(stmtPtr, col) as bigint;
      return safeIntegers ? v : Number(v);
    }
    case SQLITE_FLOAT:
      return s.sqlite3_column_double!(stmtPtr, col) as number;
    case SQLITE3_TEXT: {
      const ptr = s.sqlite3_column_text!(stmtPtr, col) as ArrayBuffer | null;
      const bytes = s.sqlite3_column_bytes!(stmtPtr, col) as number;
      if (!ptr || bytes === 0) return '';
      if (bytes <= SCRATCH_SIZE) {
        Pointer.copyFromInto(_readScratch, ptr, bytes);
        return decodeUtf8(_readScratch.subarray(0, bytes), false, false);
      }
      return decodeUtf8(Pointer.copyFrom(ptr, bytes) as Uint8Array, false, false);
    }
    case SQLITE_BLOB: {
      const ptr = s.sqlite3_column_blob!(stmtPtr, col) as ArrayBuffer | null;
      const bytes = s.sqlite3_column_bytes!(stmtPtr, col) as number;
      if (!ptr || bytes === 0) return new Uint8Array(0);
      return Pointer.copyFrom(ptr, bytes) as Uint8Array;
    }
    default:
      return null;
  }
}

/** Bind a single JS parameter value to 1-based slot `idx` on `sqlite3_stmt*`. */
export function bindParam(
  stmtPtr: ArrayBuffer,
  idx: number,
  val: SqlValue,
  symbols?: SqliteSymbols,
): void {
  const s = symbols ?? requireSqlite().symbols;
  if (val === null || val === undefined) {
    s.sqlite3_bind_null!(stmtPtr, idx);
  } else if (typeof val === 'bigint') {
    s.sqlite3_bind_int64!(stmtPtr, idx, val);
  } else if (typeof val === 'number') {
    if ((val | 0) === val) {
      s.sqlite3_bind_int!(stmtPtr, idx, val);
    } else if (Number.isSafeInteger(val)) {
      s.sqlite3_bind_int64!(stmtPtr, idx, BigInt(val));
    } else {
      s.sqlite3_bind_double!(stmtPtr, idx, val);
    }
  } else if (typeof val === 'string') {
    if (val.length === 0) {
      // Pass a non-NULL pointer with length 0 so SQLite binds '' rather than SQL NULL.
      s.sqlite3_bind_text!(stmtPtr, idx, _bindScratchPtr, 0, _TRANSIENT);
    } else if (val.length * 3 <= SCRATCH_SIZE) {
      const { written } = _utf8Encoder.encodeInto(val, _bindScratch);
      s.sqlite3_bind_text!(stmtPtr, idx, _bindScratchPtr, written, _TRANSIENT);
    } else {
      const enc = encodeUtf8(val);
      s.sqlite3_bind_text!(stmtPtr, idx, Pointer.of(enc), enc.byteLength, _TRANSIENT);
    }
  } else if (val instanceof Uint8Array) {
    s.sqlite3_bind_blob!(stmtPtr, idx, Pointer.of(val), val.byteLength, _TRANSIENT);
  }
}

/**
 * Prepared SQLite statement with lazy compilation and typed row helpers.
 *
 * Statements are created by `Database.prepare()` and compile on first use.
 * Positional parameters are bound from rest arguments; pass one plain object to
 * bind named parameters without the leading `:`, `$`, or `@`. Call
 * `finalize()` when a reusable statement is no longer needed. Parameter
 * binding is strict: positional calls must provide exactly one value per bind
 * slot, and named-parameter objects must exactly cover the statement's named
 * parameters without extra keys.
 *
 * ```ts no_run
 * import { Database } from 'fino:database/sqlite';
 *
 * const db = await Database.open(':memory:');
 * await db.exec('CREATE TABLE users (id INTEGER, name TEXT)');
 * const stmt = db.prepare('INSERT INTO users VALUES (?, ?)');
 * await stmt.run(1n, 'Ada');
 * stmt.finalize();
 * await db.close();
 * ```
 */
export class Statement {
  readonly #db: SqliteStatementHost;
  readonly #sql: string;
  readonly #safeIntegers: boolean;
  #ptr: ArrayBuffer | null = null;
  #symbols: SqliteSymbols | null = null;
  #paramCount = 0;
  #namedParams: Array<{ idx: number; name: string }> | null = null;
  #namedSet: Set<string> | null = null;
  #hasAnonymousParams = false;
  #finalized = false;
  #colNames: string[] | null = null;

  /**
   * Create a statement wrapper over `sql` for an open connection.
   *
   * Application code should normally call `Database.prepare()` instead of this
   * constructor so the statement inherits the database's integer mapping and is
   * tracked for cleanup at `close()`. `safeIntegers` controls whether INTEGER
   * columns are returned as `bigint`. Compilation remains lazy until the first
   * execution method is called.
   *
   * ```ts no_run
   * import { Database, Statement } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * const stmt = new Statement(db, 'SELECT 1 AS value', true);
   * console.log(await stmt.get());
   * stmt.finalize();
   * await db.close();
   * ```
   */
  constructor(db: SqliteStatementHost, sql: string, safeIntegers: boolean) {
    this.#db = db;
    this.#sql = sql;
    this.#safeIntegers = safeIntegers;
  }

  #compile(): ArrayBuffer {
    if (this.#finalized) throw new Error('Statement is finalized');
    if (this.#ptr) return this.#ptr;
    const s = requireSqlite().symbols;
    const sqlBuf = cstr(this.#sql);
    const ppStmt = new ArrayBuffer(8);
    const rc = s.sqlite3_prepare_v2!(this.#db.ptr, sqlBuf, -1, Pointer.of(ppStmt), null) as number;
    if (rc !== SQLITE_OK) {
      throw this.#db._makeError(`sqlite3_prepare_v2: ${dbErrMsg(this.#db.ptr)}`, rc);
    }
    // ppStmt's backing store now contains the sqlite3_stmt* address (written by sqlite).
    // A fino pointer is an 8-byte ArrayBuffer with the address, so ppStmt IS the pointer.
    const addr = new DataView(ppStmt).getBigUint64(0, true);
    if (addr === 0n) throw new Error('sqlite3_prepare_v2: returned null statement');
    this.#ptr = ppStmt;
    this.#symbols = s;
    const paramCount = s.sqlite3_bind_parameter_count!(ppStmt) as number;
    this.#paramCount = paramCount;
    if (paramCount > 0) {
      let namedParams: Array<{ idx: number; name: string }> | null = null;
      let namedSet: Set<string> | null = null;
      let hasAnon = false;
      for (let i = 1; i <= paramCount; i++) {
        const namPtr = s.sqlite3_bind_parameter_name!(ppStmt, i) as ArrayBuffer | null;
        if (!namPtr) {
          hasAnon = true;
          continue;
        }
        const raw = readCStr(namPtr);
        const c0 = raw.charCodeAt(0);
        const name = c0 === 58 || c0 === 36 || c0 === 64 ? raw.slice(1) : raw;
        if (namedParams === null) {
          namedParams = [];
          namedSet = new Set();
        }
        namedParams.push({ idx: i, name });
        namedSet!.add(name);
      }
      this.#namedParams = namedParams;
      this.#namedSet = namedSet;
      this.#hasAnonymousParams = hasAnon;
    }
    return ppStmt;
  }

  #colCount(ptr: ArrayBuffer): number {
    const s = this.#symbols ?? requireSqlite().symbols;
    return s.sqlite3_column_count!(ptr) as number;
  }

  #getColNames(ptr: ArrayBuffer): string[] {
    if (this.#colNames) return this.#colNames;
    const s = this.#symbols ?? requireSqlite().symbols;
    const n = this.#colCount(ptr);
    this.#colNames = [];
    for (let i = 0; i < n; i++) {
      const p = s.sqlite3_column_name!(ptr, i) as ArrayBuffer | null;
      this.#colNames.push(p ? readCStr(p) : String(i));
    }
    return this.#colNames;
  }

  #readRow = (ptr: ArrayBuffer): Record<string, SqlValue> => {
    const names = this.#getColNames(ptr);
    const s = this.#symbols!;
    const safe = this.#safeIntegers;
    const row: Record<string, SqlValue> = {};
    for (let i = 0; i < names.length; i++) {
      row[names[i]!] = readColumn(ptr, i, safe, s);
    }
    return row;
  };

  #readValues = (ptr: ArrayBuffer): SqlValue[] => {
    const count = this.#getColNames(ptr).length;
    const s = this.#symbols!;
    const safe = this.#safeIntegers;
    const row = new Array<SqlValue>(count);
    for (let i = 0; i < count; i++) row[i] = readColumn(ptr, i, safe, s);
    return row;
  };

  #bindArgs(ptr: ArrayBuffer, params: SqlValue[]): void {
    const count = this.#paramCount;
    if (params.length !== count) {
      throw new Error(
        `sqlite parameter binding: expected ${count} positional parameters, got ${params.length}`,
      );
    }
    const s = this.#symbols!;
    s.sqlite3_reset!(ptr);
    if (count > 0) {
      s.sqlite3_clear_bindings!(ptr);
      for (let i = 0; i < count; i++) {
        bindParam(ptr, i + 1, params[i], s);
      }
    }
  }

  #bindNamed(ptr: ArrayBuffer, params: Record<string, SqlValue>): void {
    if (this.#hasAnonymousParams) {
      throw new Error(
        'sqlite parameter binding: named parameter object cannot bind anonymous positional parameters',
      );
    }
    const expected = this.#namedSet;
    const namedParams = this.#namedParams;
    if (expected !== null) {
      for (const name of expected) {
        if (!Object.prototype.hasOwnProperty.call(params, name)) {
          throw new Error(`sqlite parameter binding: missing named parameter '${name}'`);
        }
      }
    }
    for (const name in params) {
      if (!Object.prototype.hasOwnProperty.call(params, name)) continue;
      if (expected === null || !expected.has(name)) {
        throw new Error(`sqlite parameter binding: extra named parameter '${name}'`);
      }
    }
    const s = this.#symbols!;
    s.sqlite3_reset!(ptr);
    if (namedParams !== null) {
      s.sqlite3_clear_bindings!(ptr);
      for (let i = 0; i < namedParams.length; i++) {
        const entry = namedParams[i]!;
        bindParam(ptr, entry.idx, params[entry.name]!, s);
      }
    }
  }

  #resolveParams(ptr: ArrayBuffer, params: SqlValue[]): void {
    if (
      params.length === 1 &&
      params[0] !== null &&
      params[0] !== undefined &&
      typeof params[0] === 'object' &&
      !(params[0] instanceof Uint8Array)
    ) {
      this.#bindNamed(ptr, params[0] as Record<string, SqlValue>);
    } else {
      this.#bindArgs(ptr, params);
    }
  }

  /**
   * Execute the statement and return write metadata.
   *
   * Parameters may be positional values or one named-parameter object. The
   * statement is reset after execution. Parameter counts are validated before
   * binding. SQL errors reject with the database error message. Result rows,
   * if any, are discarded; the resolved object carries the connection's change
   * count and last insert rowid.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * await db.exec('CREATE TABLE t (name TEXT)');
   * const result = await db.prepare('INSERT INTO t VALUES (?)').run('hello');
   * console.log(result.changes, result.lastInsertRowid);
   * await db.close();
   * ```
   */
  run(...params: SqlValue[]): Promise<{
    changes: number;
    lastInsertRowid: bigint;
  }> {
    return this.#db._whileBusy(() => this.#run(params));
  }

  #run(params: SqlValue[]): Promise<{ changes: number; lastInsertRowid: bigint }> {
    return this.#db._serialize(() =>
      offload(() => {
        const ptr = this.#compile();
        this.#resolveParams(ptr, params);
        const s = this.#symbols!;
        const rc = s.sqlite3_step!(ptr) as number;
        s.sqlite3_reset!(ptr);
        if (rc !== SQLITE_DONE && rc !== SQLITE_ROW) {
          throw this.#db._makeError(`sqlite3: step failed: ${dbErrMsg(this.#db.ptr)}`, rc);
        }
        return {
          changes: s.sqlite3_changes!(this.#db.ptr) as number,
          lastInsertRowid: s.sqlite3_last_insert_rowid!(this.#db.ptr) as bigint,
        };
      }),
    );
  }

  /**
   * Execute and return the first row.
   *
   * Returns `undefined` when the query produces no rows. Column names are used
   * as object keys. Parameter counts are validated before binding. The
   * statement is reset before returning or throwing.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * const row = await db.prepare('SELECT 42 AS answer').get();
   * console.log(row?.answer);
   * await db.close();
   * ```
   */
  get(...params: SqlValue[]): Promise<Record<string, SqlValue> | undefined> {
    return this.#db._whileBusy(() => this.#get(params));
  }

  #get(params: SqlValue[]): Promise<Record<string, SqlValue> | undefined> {
    return this.#db._serialize(() =>
      offload(() => {
        const ptr = this.#compile();
        this.#resolveParams(ptr, params);
        const s = this.#symbols!;
        const rc = s.sqlite3_step!(ptr) as number;
        if (rc === SQLITE_ROW) {
          const row = this.#readRow(ptr);
          s.sqlite3_reset!(ptr);
          return row;
        }
        s.sqlite3_reset!(ptr);
        if (rc !== SQLITE_DONE) {
          throw this.#db._makeError(`sqlite3: step failed: ${dbErrMsg(this.#db.ptr)}`, rc);
        }
        return undefined;
      }),
    );
  }

  /**
   * Describe the statement's result columns without executing it.
   *
   * Compiles the statement if needed and reads each column's name and declared
   * type. Statements that return no rows report an empty list.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * await db.exec('CREATE TABLE t (id INTEGER, name TEXT)');
   * const columns = await db.prepare('SELECT id, name, 1 + 1 AS two FROM t').columns();
   * // [{ name: 'id', declaredType: 'INTEGER' }, { name: 'name', declaredType: 'TEXT' },
   * //  { name: 'two', declaredType: null }]
   * ```
   */
  columns(): Promise<SqliteColumn[]> {
    return this.#db._serialize(() =>
      offload(() => {
        const ptr = this.#compile();
        const names = this.#getColNames(ptr);
        const s = requireSqlite().symbols;
        return names.map((name, i) => {
          const decl = s.sqlite3_column_decltype!(ptr, i) as ArrayBuffer | null;
          return { name, declaredType: decl ? readCStr(decl) : null };
        });
      }),
    );
  }

  /**
   * Execute and return all rows.
   *
   * This buffers every result row in memory. Use `iterate()` for large result
   * sets. Parameter counts are validated before binding. The statement is
   * reset before returning or throwing, and rows resolve in result order.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * const rows = await db.prepare('SELECT 1 AS n UNION ALL SELECT 2').all();
   * console.log(rows.length);
   * await db.close();
   * ```
   */
  all(...params: SqlValue[]): Promise<Record<string, SqlValue>[]> {
    return this.#db._whileBusy(() => this.#all(params, this.#readRow));
  }

  /**
   * Execute and return all rows as arrays of values in column order.
   *
   * Unlike `all()`, columns that share a name (`SELECT a.id, b.id …`) each
   * keep their value. Use `columns()` for the matching names and types.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * await db.prepare('SELECT 1 AS n, 2 AS n').values(); // [[1, 2]]
   * await db.close();
   * ```
   */
  values(...params: SqlValue[]): Promise<SqlValue[][]> {
    return this.#db._whileBusy(() => this.#all(params, this.#readValues));
  }

  #all<R>(params: SqlValue[], read: (ptr: ArrayBuffer) => R): Promise<R[]> {
    // One offload covers the whole result set: the Realm pays one trip off
    // the reactor rather than one per row.
    return this.#db._serialize(() =>
      offload(() => {
        const ptr = this.#compile();
        this.#resolveParams(ptr, params);
        const s = this.#symbols!;
        const rows: R[] = [];
        while (true) {
          const rc = s.sqlite3_step!(ptr) as number;
          if (rc === SQLITE_ROW) {
            rows.push(read(ptr));
            continue;
          }
          if (rc === SQLITE_DONE) {
            break;
          }
          const message = dbErrMsg(this.#db.ptr);
          s.sqlite3_reset!(ptr);
          throw this.#db._makeError(`sqlite3: step failed: ${message}`, rc);
        }
        s.sqlite3_reset!(ptr);
        return rows;
      }),
    );
  }

  /**
   * Async-iterate rows one at a time.
   *
   * The statement remains active for the duration of iteration and is reset in
   * a `finally` block when iteration finishes, throws, or is abandoned early.
   * Parameter counts are validated before binding. Each step is serialized on
   * the connection individually, so other operations on the same connection
   * may interleave between rows.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * for await (const row of db.prepare('SELECT 1 AS n').iterate()) {
   *   console.log(row.n);
   * }
   * await db.close();
   * ```
   */
  iterate(...params: SqlValue[]): AsyncGenerator<Record<string, SqlValue>> {
    return this.#iterate(params, this.#readRow);
  }

  /**
   * Async-iterate rows one at a time as arrays of values in column order.
   *
   * Behaves like `iterate()`, except that columns sharing a name each keep
   * their value.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * for await (const [a, b] of db.prepare('SELECT 1 AS n, 2 AS n').iterateValues()) {
   *   console.log(a, b);
   * }
   * await db.close();
   * ```
   */
  iterateValues(...params: SqlValue[]): AsyncGenerator<SqlValue[]> {
    return this.#iterate(params, this.#readValues);
  }

  async *#iterate<R>(params: SqlValue[], read: (ptr: ArrayBuffer) => R): AsyncGenerator<R> {
    // Serialize per batch (not the whole iteration) so consumers may run other
    // operations on this connection between rows; multiple active statements
    // are legal as long as native calls never overlap.
    const s = this.#symbols ?? requireSqlite().symbols;
    let ptr: ArrayBuffer | null = null;
    const failed = (rc: number, error?: string) =>
      this.#db._makeError(`sqlite3: step failed: ${error}`, rc);
    // Compile, bind, and step ONLY the first row in one offload so a 1-row
    // query keeps its statement active (and SHARED lock held) until the caller
    // requests the next row, and a busy first step can be retried cleanly.
    const first = await this.#db._whileBusy(async () => {
      const res = await this.#db._serialize(() =>
        offload(() => {
          const compiled = this.#compile();
          this.#resolveParams(compiled, params);
          ptr = compiled;
          const rc = s.sqlite3_step!(compiled) as number;
          if (rc === SQLITE_ROW) return { rc, row: read(compiled) };
          if (rc === SQLITE_DONE) return { rc };
          const error = dbErrMsg(this.#db.ptr);
          s.sqlite3_reset!(compiled);
          return { rc, error };
        }),
      );
      if (res.rc !== SQLITE_ROW && res.rc !== SQLITE_DONE) throw failed(res.rc, res.error);
      return res;
    });
    const nextBatch = () =>
      this.#db._serialize(() =>
        offload(() => {
          // finalize() between batches frees the native statement.
          if (this.#finalized || this.#ptr !== ptr) throw new Error('Statement is finalized');
          const rows: R[] = [];
          for (let i = 0; i < ITERATE_BATCH_SIZE; i++) {
            const rc = s.sqlite3_step!(ptr!) as number;
            if (rc === SQLITE_ROW) {
              rows.push(read(ptr!));
              continue;
            }
            if (rc === SQLITE_DONE) {
              return { rows, done: true, rc };
            }
            const error = dbErrMsg(this.#db.ptr);
            s.sqlite3_reset!(ptr!);
            return { rows, done: true, rc, error };
          }
          return { rows, done: false, rc: SQLITE_ROW };
        }),
      );
    try {
      if (first.rc === SQLITE_ROW) {
        yield first.row!;
        while (true) {
          const batch = await nextBatch();
          for (let i = 0; i < batch.rows.length; i++) {
            if (this.#finalized || this.#ptr !== ptr) throw new Error('Statement is finalized');
            yield batch.rows[i]!;
          }
          if (batch.error !== undefined) throw failed(batch.rc, batch.error);
          if (batch.done) break;
        }
      }
    } finally {
      await this.#db._serialize(async () => {
        if (ptr && this.#ptr === ptr) s.sqlite3_reset!(ptr);
      });
    }
  }

  /**
   * Finalize and free this statement.
   *
   * Calling `finalize()` more than once is allowed. Any later execution method
   * throws `Statement is finalized`, including the next step of an `iterate()`
   * in progress. While another operation on the connection is running, the
   * native statement is freed as soon as that operation finishes.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * const stmt = db.prepare('SELECT 1');
   * stmt.finalize();
   * await db.close();
   * ```
   */
  finalize(): void {
    if (this.#finalized) return;
    this.#finalized = true;
    if (!this.#ptr) {
      this.#db._untrackStatement(this);
      return;
    }
    this.#db._whenIdle(() => this._release());
  }

  /**
   * Free the native statement now and mark it finalized. The caller must
   * guarantee no native call on this connection is in flight: `finalize()`
   * defers through `_whenIdle()`, and `close()` calls this from its own queued
   * operation.
   *
   * @internal
   */
  _release(): void {
    this.#finalized = true;
    const ptr = this.#ptr;
    this.#ptr = null;
    this.#db._untrackStatement(this);
    if (ptr) requireSqlite().symbols.sqlite3_finalize!(ptr);
  }

  /**
   * Alias for `finalize()`, letting a statement participate in `using`
   * declarations for automatic cleanup at scope exit.
   *
   * ```ts no_run
   * import { Database } from 'fino:database/sqlite';
   *
   * const db = await Database.open(':memory:');
   * {
   *   using stmt = db.prepare('SELECT 1 AS n');
   *   console.log(await stmt.get());
   * } // stmt.finalize() runs here
   * await db.close();
   * ```
   */
  [Symbol.dispose](): void {
    this.finalize();
  }

  /**
   * Dispose asynchronously: equivalent to `finalize()`, for `await using`.
   * Repeated disposal is harmless.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    this[Symbol.dispose]();
  }
}
