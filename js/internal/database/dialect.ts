/**
 * internal:database/dialect — centralized SQL dialect metadata, identifier
 * quoting, and retryable busy/deadlock error predicates shared across database
 * engines, migrations, stores, and jobs.
 *
 * Keeping engine-specific SQL types, collation clauses, transaction starters,
 * identifier quoting, and transient error predicates in one place prevents
 * dialect drift across `fino:database`, `fino:database/migrate`,
 * `fino:database/postgres`, `fino:database/sqlite`, `fino:store`, and
 * `internal:jobs/store`.
 *
 * @internal
 */

/** Supported SQL database engine identifiers. */
export type SqlDialect = 'sqlite' | 'postgres';

/** SQLite primary result code for `SQLITE_BUSY` (lock contention). */
export const SQLITE_BUSY_CODE = 5;

/**
 * Quote `name` as a double-quoted SQL identifier, doubling any embedded `"`
 * characters.
 *
 * Throws `TypeError` when `name` is empty or contains a NUL byte. When
 * `options.strict` is `true` (used by `sql.identifier()`), also requires
 * `name` to start with a letter or underscore and contain only letters,
 * digits, underscores, and spaces.
 */
export function quoteIdentifier(name: string, options?: { strict?: boolean }): string {
  if (typeof name !== 'string' || name.length === 0 || name.includes('\0'))
    throw new TypeError(`Invalid SQL identifier: ${name}`);
  if (options?.strict && !/^[A-Za-z_][A-Za-z0-9_ ]*$/.test(name))
    throw new TypeError(`Invalid SQL identifier: ${name}`);
  return `"${name.replaceAll('"', '""')}"`;
}

/**
 * Return `true` when `error` represents a SQLite `SQLITE_BUSY` failure —
 * either an error named `SqliteBusyError` or an error carrying `SQLITE_BUSY`
 * (or one of its extended result codes) in `error.code`.
 */
export function isSqliteBusyError(error: unknown): boolean {
  if (error !== null && typeof error === 'object') {
    const record = error as { name?: unknown; code?: unknown };
    if (record.name === 'SqliteBusyError') return true;
    const code = record.code;
    return typeof code === 'number' && Number.isInteger(code) && (code & 0xff) === SQLITE_BUSY_CODE;
  }
  return false;
}

/**
 * Return `true` when `error` represents a retryable PostgreSQL transaction
 * error: deadlock detected (`40P01`) or serialization failure (`40001`).
 */
export function isPostgresRetryableError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === '40P01' || code === '40001';
}

/** Dialect metadata and helpers for a single SQL engine. */
export interface DatabaseDialect {
  /** Engine identifier (`'sqlite'` or `'postgres'`). */
  readonly driver: SqlDialect;
  /** Binary large object column type (`BLOB` / `BYTEA`). */
  readonly blob: string;
  /** 64-bit floating-point column type (`REAL` / `DOUBLE PRECISION`). */
  readonly real: string;
  /** 64-bit signed integer column type (`BIGINT`). */
  readonly bigint: string;
  /** Collation clause giving raw code-point (byte) sort order. */
  readonly binaryOrder: string;
  /** Statement starting a write-ready transaction (`BEGIN IMMEDIATE` / `BEGIN`). */
  readonly begin: string;
  /** Double-quote a SQL identifier safely for this dialect. */
  quoteIdentifier(name: string, options?: { strict?: boolean }): string;
  /** Return `true` if `error` is a transient busy, deadlock, or serialization failure. */
  isRetryableError(error: unknown): boolean;
}

/** Dialect descriptors indexed by {@link SqlDialect}. */
export const DATABASE_DIALECTS: Readonly<Record<SqlDialect, DatabaseDialect>> = {
  sqlite: {
    driver: 'sqlite',
    blob: 'BLOB',
    real: 'REAL',
    bigint: 'BIGINT',
    binaryOrder: 'COLLATE BINARY',
    begin: 'BEGIN IMMEDIATE',
    quoteIdentifier,
    isRetryableError: isSqliteBusyError,
  },
  postgres: {
    driver: 'postgres',
    blob: 'BYTEA',
    real: 'DOUBLE PRECISION',
    bigint: 'BIGINT',
    binaryOrder: 'COLLATE "C"',
    begin: 'BEGIN',
    quoteIdentifier,
    isRetryableError: isPostgresRetryableError,
  },
};

/**
 * Look up the {@link DatabaseDialect} descriptor for a connection driver.
 *
 * Unknown or non-Postgres driver names normalize to `'sqlite'`, matching the
 * portable default across `fino:database` and `fino:database/migrate`.
 */
export function getDatabaseDialect(driver: SqlDialect | string): DatabaseDialect {
  return driver === 'postgres' ? DATABASE_DIALECTS.postgres : DATABASE_DIALECTS.sqlite;
}

/**
 * Return `true` when `error` is retryable for `driver` (SQLite `SQLITE_BUSY`
 * or PostgreSQL deadlock / serialization failure).
 */
export function isRetryableDatabaseError(driver: SqlDialect | string, error: unknown): boolean {
  return getDatabaseDialect(driver).isRetryableError(error);
}
