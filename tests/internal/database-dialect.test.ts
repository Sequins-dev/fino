import { describe, it } from 'fino:test/test';
import {
  DATABASE_DIALECTS,
  SQLITE_BUSY_CODE,
  getDatabaseDialect,
  isPostgresRetryableError,
  isRetryableDatabaseError,
  isSqliteBusyError,
  quoteIdentifier,
} from 'internal:database/dialect';

describe('internal:database/dialect', () => {
  it('exposes sqlite and postgres dialect metadata', (t) => {
    const sqlite = DATABASE_DIALECTS.sqlite;
    t.equal(sqlite.driver, 'sqlite');
    t.equal(sqlite.blob, 'BLOB');
    t.equal(sqlite.real, 'REAL');
    t.equal(sqlite.bigint, 'BIGINT');
    t.equal(sqlite.binaryOrder, 'COLLATE BINARY');
    t.equal(sqlite.begin, 'BEGIN IMMEDIATE');

    const postgres = DATABASE_DIALECTS.postgres;
    t.equal(postgres.driver, 'postgres');
    t.equal(postgres.blob, 'BYTEA');
    t.equal(postgres.real, 'DOUBLE PRECISION');
    t.equal(postgres.bigint, 'BIGINT');
    t.equal(postgres.binaryOrder, 'COLLATE "C"');
    t.equal(postgres.begin, 'BEGIN');

    t.equal(getDatabaseDialect('postgres'), postgres);
    t.equal(getDatabaseDialect('sqlite'), sqlite);
    t.equal(getDatabaseDialect('other'), sqlite, 'non-postgres normalizes to sqlite');
  });

  it('quotes identifiers safely and enforces strict mode', (t) => {
    t.equal(quoteIdentifier('users'), '"users"');
    t.equal(quoteIdentifier('my "channel"'), '"my ""channel"""');
    t.equal(quoteIdentifier('user_name 1', { strict: true }), '"user_name 1"');

    t.throws(() => quoteIdentifier(''), TypeError);
    t.throws(() => quoteIdentifier('bad\0name'), TypeError);
    t.throws(() => quoteIdentifier('1bad', { strict: true }), TypeError);
    t.throws(() => quoteIdentifier('a;DROP TABLE x', { strict: true }), TypeError);
  });

  it('identifies SQLite busy errors including extended codes', (t) => {
    t.equal(isSqliteBusyError({ code: SQLITE_BUSY_CODE }), true);
    t.equal(isSqliteBusyError({ code: 261 }), true, 'SQLITE_BUSY_RECOVERY (261)');
    t.equal(isSqliteBusyError({ code: 517 }), true, 'SQLITE_BUSY_SNAPSHOT (517)');
    t.equal(isSqliteBusyError({ name: 'SqliteBusyError' }), true);

    t.equal(isSqliteBusyError({ code: 1 }), false, 'SQLITE_ERROR is not busy');
    t.equal(isSqliteBusyError({ code: '5' }), false, 'string code is not sqlite numeric code');
    t.equal(isSqliteBusyError(null), false);
    t.equal(isSqliteBusyError(undefined), false);
  });

  it('identifies retryable PostgreSQL deadlock and serialization errors', (t) => {
    t.equal(isPostgresRetryableError({ code: '40P01' }), true, 'deadlock detected');
    t.equal(isPostgresRetryableError({ code: '40001' }), true, 'serialization failure');

    t.equal(
      isPostgresRetryableError({ code: '23505' }),
      false,
      'unique violation is not retryable',
    );
    t.equal(isPostgresRetryableError({ code: 40001 }), false, 'numeric code does not match');
    t.equal(isPostgresRetryableError(null), false);
  });

  it('routes retryable predicates by dialect', (t) => {
    t.equal(isRetryableDatabaseError('sqlite', { code: 5 }), true);
    t.equal(isRetryableDatabaseError('sqlite', { code: '40P01' }), false);
    t.equal(isRetryableDatabaseError('postgres', { code: '40P01' }), true);
    t.equal(isRetryableDatabaseError('postgres', { code: 5 }), false);
  });
});
