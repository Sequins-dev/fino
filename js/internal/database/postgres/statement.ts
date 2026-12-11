/**
 * internal:database/postgres/statement — `PostgresStatement` prepared-statement
 * handle and result/column types backed by a PostgreSQL connection host.
 *
 * Re-exported publicly by `fino:database/postgres`.
 *
 * @internal
 */
import type { RowField } from 'internal:database/postgres/protocol';
import type { DbRow, DbValue, QueryResult } from 'fino:database';

/**
 * Minimal connection contract required by {@link PostgresStatement} so the
 * statement module avoids a circular dependency on `fino:database/postgres`.
 *
 * @internal
 */
export interface PostgresStatementHost {
  _execute(
    query: string,
    params?: DbValue[],
    statement?: string,
    positional?: boolean,
    cachedFields?: RowField[] | null,
  ): Promise<{ rows: DbRow[]; changes: number; command?: string; fields?: RowField[] }>;
  _describe(query: string, statement?: string): Promise<RowField[]>;
  _allocateStatementName?(): string;
  _closeStatement?(name: string): void;
}

/**
 * Result of a Postgres statement execution.
 *
 * Extends the generic `QueryResult` from `fino:database`: `changes` is
 * parsed from the trailing row count of the command tag (`0` when the tag
 * carries none), and `lastInsertRowid` is never populated — use a
 * `RETURNING` clause to read generated keys.
 *
 * ```ts no_run
 * import { PostgresDatabase } from 'fino:database/postgres';
 *
 * await using db = await PostgresDatabase.open('postgres://ada@localhost/app');
 * const result = await db.prepare('INSERT INTO users (name) VALUES ($1)').run('Ada');
 * console.log(result.changes, result.command); // 1 'INSERT 0 1'
 * ```
 */
export interface PostgresQueryResult extends QueryResult {
  /**
   * Command tag reported by the server, such as `'INSERT 0 1'` or
   * `'SELECT 3'`; absent when the statement completed without one.
   */
  command?: string;
}

/**
 * One result column of a prepared statement, as reported by
 * `PostgresStatement.columns()`.
 */
export interface PostgresColumn {
  /** Column name, or the alias assigned in the query. */
  name: string;
  /** Always `null`: the wire protocol identifies types by OID. */
  declaredType: null;
  /** OID of the column's type in `pg_type`, e.g. `23` for `int4`. */
  typeOid: number;
  /** Type modifier such as a `varchar` length or `numeric` precision; `-1` when none. */
  typeModifier: number;
}

/**
 * A prepared statement bound to a `PostgresDatabase` connection.
 *
 * Created by `PostgresDatabase.prepare()`. Each execution round-trips the
 * extended query protocol (Parse/Bind/Execute/Sync) using the unnamed
 * server-side statement, so the SQL is re-parsed by the server on every
 * call. Positional parameters use Postgres `$1`, `$2`, ... placeholders and
 * are sent in text format — `Date` values as ISO 8601 strings,
 * `null`/`undefined` as SQL `NULL`, and everything else via `String()` —
 * except `Uint8Array` values, which are `bytea` values sent as raw bytes in
 * binary format. Bind non-`bytea` types (`jsonb`, `uuid`, numbers, ...) as
 * strings or numbers, never as `Uint8Array`.
 *
 * ```ts no_run
 * import { PostgresDatabase } from 'fino:database/postgres';
 *
 * await using db = await PostgresDatabase.open('postgres://ada@localhost/app');
 * const insert = db.prepare('INSERT INTO users (name) VALUES ($1)');
 * await insert.run('Ada');
 *
 * const byName = db.prepare('SELECT * FROM users WHERE name = $1');
 * const user = await byName.get('Ada');
 * ```
 */
export class PostgresStatement {
  readonly #db: PostgresStatementHost;
  readonly #sql: string;
  readonly #explicitName: boolean;
  #name: string;
  #prepared = false;
  #execCount = 0;
  #fields: RowField[] | null = null;
  #finalized = false;

  /**
   * Binds SQL text to a connection under an optional server-side statement
   * name. Application code should use `PostgresDatabase.prepare()` rather
   * than constructing statements directly.
   */
  constructor(db: PostgresStatementHost, sql: string, name = '') {
    this.#db = db;
    this.#sql = sql;
    this.#name = name;
    this.#explicitName = name !== '';
  }

  async #exec(
    params: DbValue[],
    positional: boolean,
  ): Promise<{ rows: DbRow[]; changes: number; command?: string }> {
    this.#execCount++;
    // Keep one-shot `db.prepare(sql).get()` calls unnamed so they leave no
    // server-side statement behind; promote reused statements on the 2nd call.
    if (
      !this.#finalized &&
      !this.#prepared &&
      this.#name === '' &&
      this.#execCount >= 2 &&
      typeof this.#db._allocateStatementName === 'function'
    ) {
      this.#name = this.#db._allocateStatementName();
    }
    const useCached = this.#prepared && this.#name !== '';
    try {
      const result = await this.#db._execute(
        this.#sql,
        params,
        this.#name,
        positional,
        useCached ? this.#fields : undefined,
      );
      if (!this.#finalized && this.#name !== '' && !this.#prepared) {
        this.#prepared = true;
        this.#fields = result.fields ?? null;
      } else if (result.fields && result.fields.length > 0) {
        this.#fields = result.fields;
      }
      return result;
    } catch (err) {
      if (this.#prepared) {
        this.#prepared = false;
        this.#fields = null;
        if (!this.#explicitName && this.#name !== '') {
          this.#db._closeStatement?.(this.#name);
          this.#name = '';
        }
      }
      throw err;
    }
  }

  /**
   * Executes the statement and resolves with the affected-row count and
   * command tag, discarding any returned rows.
   */
  run(...params: DbValue[]): Promise<PostgresQueryResult> {
    return this.#exec(params, false).then((result) => ({
      changes: result.changes,
      ...(result.command !== undefined ? { command: result.command } : {}),
    }));
  }

  /**
   * Executes the statement and resolves with the first returned row, or
   * `undefined` when the query produces none.
   */
  get(...params: DbValue[]): Promise<DbRow | undefined> {
    return this.#exec(params, false).then((result) => result.rows[0]);
  }

  /**
   * Describes the result columns without executing the statement.
   *
   * Each column carries the type OID from the server's `RowDescription`;
   * `declaredType` is always `null` because the wire protocol reports types
   * by OID, not by name. Costs one round trip.
   */
  async columns(): Promise<PostgresColumn[]> {
    const fields =
      this.#prepared && this.#fields !== null
        ? this.#fields
        : await this.#db._describe(this.#sql, this.#name);
    return fields.map((field) => ({
      name: field.name,
      declaredType: null,
      typeOid: field.typeOid,
      typeModifier: field.typeModifier,
    }));
  }

  /** Executes the statement and resolves with every returned row. */
  all(...params: DbValue[]): Promise<DbRow[]> {
    return this.#exec(params, false).then((result) => result.rows);
  }

  /**
   * Executes the statement and resolves with every returned row as an array
   * of values in column order, so columns that share a name each keep their
   * value.
   */
  values(...params: DbValue[]): Promise<DbValue[][]> {
    return this.#exec(params, true).then((result) => result.rows as unknown as DbValue[][]);
  }

  /**
   * Executes the statement and yields each returned row as an array of values
   * in column order. Like `iterate()`, rows are fetched in one exchange.
   */
  async *iterateValues(...params: DbValue[]): AsyncGenerator<DbValue[]> {
    for (const row of await this.values(...params)) yield row;
  }

  /**
   * Executes the statement and yields each returned row.
   *
   * Rows are fetched eagerly in a single exchange and then yielded from
   * memory — this is an iteration convenience, not a streaming cursor.
   */
  async *iterate(...params: DbValue[]): AsyncGenerator<DbRow> {
    for (const row of await this.all(...params)) yield row;
  }

  /**
   * Marks the statement finalized.
   *
   * The unnamed server-side statement holds no per-statement resources, so
   * this only flips the `finalized` flag for API parity with other
   * `fino:database` drivers; it does not prevent further execution.
   */
  finalize(): void {
    this.#finalized = true;
    if (this.#prepared && !this.#explicitName && this.#name !== '') {
      this.#db._closeStatement?.(this.#name);
    }
    this.#prepared = false;
    this.#fields = null;
    if (!this.#explicitName) this.#name = '';
  }

  /**
   * Alias for `finalize()`, enabling `using stmt = db.prepare(...)` for
   * automatic cleanup at scope exit.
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

  /** Whether `finalize()` has been called on this statement. */
  get finalized(): boolean {
    return this.#finalized;
  }
}
