/**
 * internal:store/database — SQL database-backed `DatabaseStore` implementation
 * supporting SQLite and PostgreSQL via `internal:database/dialect`.
 *
 * @internal
 */
import type { DatabaseConnection, DatabaseStatement } from 'fino:database';
import {
  getDatabaseDialect,
  isSqliteBusyError,
  type DatabaseDialect,
} from 'internal:database/dialect';
import { retry } from 'fino:retry';
import { v4 as uuidv4 } from 'fino:uuid';
import { defaultStoreCodec } from 'internal:store/codec';
import {
  childNamespace,
  defaultClock,
  normalizedTtl,
  validateMutation,
} from 'internal:store/memory';
import type {
  AtomicStoreCapability,
  DatabaseStore,
  DatabaseStoreOptions,
  StoreClock,
  StoreCodec,
  StoreCommit,
  StoreCommitResult,
  StoreEntry,
  StoreExpirationCapability,
  StoreListOptions,
  VersionedStoreEntry,
} from 'fino:store';

class StoreCommitConflict extends Error {}

export const STORE_BUSY_TIMEOUT_MS = 5000;

export function normalizeBusyTimeout(value: number | undefined): number {
  if (value === undefined) return STORE_BUSY_TIMEOUT_MS;
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

/** Expired rows a database store deletes per committed write. */
const STORE_SWEEP_PER_WRITE = 8;
const STORE_TRANSACTION_RETRY_MS = 10;

/** State shared by a root database store and every namespace view of it. */
interface DatabaseStoreShared {
  readonly db: DatabaseConnection;
  readonly dialect: DatabaseDialect;
  /**
   * Joins nested namespace names. SQLite keeps the original NUL separator so
   * existing stores stay readable; PostgreSQL TEXT cannot hold NUL.
   */
  readonly namespaceSeparator: string;
  readonly codec: StoreCodec;
  readonly clock: StoreClock;
  readonly ownsDb: boolean;
  readonly busyTimeoutMs: number;
  readonly busyClock: () => number;
}

/** SQL-backed key/value store with optimistic atomic commits and TTL expiry. */
export class DatabaseStoreImpl implements DatabaseStore {
  #shared: DatabaseStoreShared;
  #namespace: string;

  readonly atomic: AtomicStoreCapability;
  readonly expiration: StoreExpirationCapability;

  constructor(shared: DatabaseStoreShared, namespace: string) {
    this.#shared = shared;
    this.#namespace = namespace;
    this.atomic = {
      getEntry: <T>(key: string) => this.#run(() => this.#getEntry<T>(key)),
      commit: (mutation) => this.#run(() => this.#commit(mutation)),
    };
    this.expiration = {
      set: async <T>(key: string, value: T, ttlMs: number) => {
        const result = await this.#run(() => this.#commit({ writes: [{ key, value, ttlMs }] }));
        if (!result) throw new Error('unconditional database-store write failed');
      },
    };
  }

  static async open(
    db: DatabaseConnection,
    options: DatabaseStoreOptions,
    ownsDb: boolean,
    busyTimeoutMs = STORE_BUSY_TIMEOUT_MS,
    busyClock: () => number = Date.now,
  ): Promise<DatabaseStoreImpl> {
    const dialect = getDatabaseDialect(db.driver);
    try {
      await db.exec(`CREATE TABLE IF NOT EXISTS fino_store_entries (
        namespace TEXT NOT NULL,
        key TEXT NOT NULL,
        value ${dialect.blob} NOT NULL,
        version TEXT NOT NULL,
        expires_at ${dialect.real},
        PRIMARY KEY(namespace, key)
      )`);
      await db.exec(`CREATE INDEX IF NOT EXISTS fino_store_entries_expiry
        ON fino_store_entries(namespace, expires_at) WHERE expires_at IS NOT NULL`);
    } catch (error) {
      // Allow opening an existing store against a read-only database or replica.
      const stmt = db.prepare(`SELECT 1 FROM fino_store_entries LIMIT 1`);
      try {
        await stmt.get();
      } catch {
        throw error;
      } finally {
        stmt.finalize();
      }
    }
    return new DatabaseStoreImpl(
      {
        db,
        dialect,
        namespaceSeparator: dialect.driver === 'postgres' ? '\u001f' : '\0',
        codec: options.codec ?? defaultStoreCodec,
        clock: options.clock ?? defaultClock,
        ownsDb,
        busyTimeoutMs,
        busyClock,
      },
      options.namespace ?? 'default',
    );
  }

  #run<T>(fn: () => Promise<T>): Promise<T> {
    return this.#shared.db.exclusive(fn);
  }

  async #statement<T>(query: string, fn: (stmt: DatabaseStatement) => Promise<T>): Promise<T> {
    const stmt = this.#shared.db.prepare(query);
    try {
      return await fn(stmt);
    } finally {
      stmt.finalize();
    }
  }

  async #deleteExpired(key?: string): Promise<void> {
    const now = this.#shared.clock.now();
    if (key === undefined)
      await this.#statement(
        `DELETE FROM fino_store_entries
         WHERE namespace = ? AND expires_at IS NOT NULL AND expires_at <= ?`,
        (stmt) => stmt.run(this.#namespace, now),
      );
    else
      await this.#statement(
        `DELETE FROM fino_store_entries
         WHERE namespace = ? AND key = ? AND expires_at IS NOT NULL AND expires_at <= ?`,
        (stmt) => stmt.run(this.#namespace, key, now),
      );
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    return (await this.#run(() => this.#getEntry<T>(key)))?.value ?? null;
  }

  async set<T = unknown>(key: string, value: T): Promise<void> {
    const result = await this.#run(() => this.#commit({ writes: [{ key, value }] }));
    if (!result) throw new Error('unconditional database-store write failed');
  }

  delete(key: string): Promise<boolean> {
    return this.#run(async () => {
      await this.#deleteExpired(key);
      const result = await this.#statement(
        `DELETE FROM fino_store_entries WHERE namespace = ? AND key = ?`,
        (stmt) => stmt.run(this.#namespace, key),
      );
      return Number(result.changes) > 0;
    });
  }

  list<T = unknown>(options: StoreListOptions = {}): Promise<StoreEntry<T>[]> {
    return this.#run(async () => {
      const prefix = options.prefix ?? '';
      const now = this.#shared.clock.now();
      const rows = await this.#statement(
        `SELECT key, value FROM fino_store_entries
         WHERE namespace = ? AND substr(key, 1, length(CAST(? AS TEXT))) = CAST(? AS TEXT)
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY key ${this.#shared.dialect.binaryOrder} ASC`,
        (stmt) => stmt.all(this.#namespace, prefix, prefix, now),
      );
      return rows.map((row) => ({
        key: row.key as string,
        value: this.#shared.codec.decode(row.value as Uint8Array) as T,
      }));
    });
  }

  namespace(name: string): DatabaseStore {
    return new DatabaseStoreImpl(
      this.#shared,
      childNamespace(this.#namespace, name, this.#shared.namespaceSeparator),
    );
  }

  async #getEntry<T>(key: string): Promise<VersionedStoreEntry<T> | null> {
    const now = this.#shared.clock.now();
    const row = await this.#statement(
      `SELECT value, version FROM fino_store_entries
       WHERE namespace = ? AND key = ? AND (expires_at IS NULL OR expires_at > ?)`,
      (stmt) => stmt.get(this.#namespace, key, now),
    );
    return row
      ? {
          key,
          value: this.#shared.codec.decode(row.value as Uint8Array) as T,
          version: row.version as string,
        }
      : null;
  }

  async #transaction(fn: () => Promise<void>): Promise<void> {
    const { db, dialect, busyTimeoutMs, busyClock } = this.#shared;
    // Within the exclusive section an open transaction is the caller's own.
    if (db.inTransaction === true) return db.transaction(fn);
    const deadline = busyClock() + busyTimeoutMs;
    await retry(
      async () => {
        await db.exec(dialect.begin);
        try {
          await fn();
          await db.exec('COMMIT');
        } catch (error) {
          try {
            await db.exec('ROLLBACK');
          } catch {}
          throw error;
        }
      },
      {
        name: 'fino:store',
        maxAttempts: Infinity,
        baseDelayMs: STORE_TRANSACTION_RETRY_MS,
        factor: 1,
        jitter: 'none',
        retryOn: (error) =>
          (isSqliteBusyError(error) || dialect.isRetryableError(error)) && busyClock() < deadline,
      },
    );
  }

  async #commit(mutation: StoreCommit): Promise<StoreCommitResult | null> {
    validateMutation(mutation, true);
    const { db, codec, clock } = this.#shared;
    const writes = (mutation.writes ?? []).map((write) => ({
      ...write,
      encoded: codec.encode(write.value),
      version: uuidv4().toString(),
      ttlMs: write.ttlMs === undefined ? undefined : normalizedTtl(write.ttlMs),
    }));
    const applyMutation = async () => {
      const expired = db.prepare(
        `DELETE FROM fino_store_entries
         WHERE namespace = ? AND key = ? AND expires_at IS NOT NULL AND expires_at <= ?`,
      );
      const claimMissing = db.prepare(
        `INSERT INTO fino_store_entries(namespace, key, value, version, expires_at)
         VALUES(?, ?, ?, ?, NULL)
         ON CONFLICT(namespace, key) DO NOTHING`,
      );
      const claimVersion = db.prepare(
        `UPDATE fino_store_entries SET version = version
         WHERE namespace = ? AND key = ? AND version = ?`,
      );
      const remove = db.prepare(`DELETE FROM fino_store_entries WHERE namespace = ? AND key = ?`);
      const put = db.prepare(
        `INSERT INTO fino_store_entries(namespace, key, value, version, expires_at)
         VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(namespace, key) DO UPDATE SET
           value = excluded.value,
           version = excluded.version,
           expires_at = excluded.expires_at`,
      );
      // Keyed rather than rowid-based so the statement runs on both engines.
      const sweep = db.prepare(
        `DELETE FROM fino_store_entries WHERE namespace = ? AND key IN (
           SELECT key FROM fino_store_entries
           WHERE namespace = ? AND expires_at IS NOT NULL AND expires_at <= ?
           LIMIT ${STORE_SWEEP_PER_WRITE})`,
      );
      const claimedMissing = new Set<string>();
      try {
        const placeholder = new Uint8Array([0]);
        // Claim keys in one global order so concurrent commits cannot deadlock.
        for (const check of [...(mutation.checks ?? [])].sort((a, b) =>
          a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
        )) {
          await expired.run(this.#namespace, check.key, clock.now());
          const result =
            check.ifVersion === null
              ? await claimMissing.run(this.#namespace, check.key, placeholder, uuidv4().toString())
              : await claimVersion.run(this.#namespace, check.key, check.ifVersion);
          if (Number(result.changes) !== 1) throw new StoreCommitConflict();
          if (check.ifVersion === null) claimedMissing.add(check.key);
        }
        // Deletes and writes also run in key order, so two commits touching
        // the same rows take their row locks in the same sequence.
        const changes = [
          ...(mutation.deletes ?? []).map((key) => ({ key, write: undefined })),
          ...writes.map((write) => ({ key: write.key, write })),
        ].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        // Compute TTL expiry inside the transaction so busy-retry backoff does not
        // consume a key's lifetime before the write actually commits.
        const writeNow = clock.now();
        for (const { key, write } of changes) {
          if (write) {
            const expiresAt = write.ttlMs === undefined ? null : writeNow + write.ttlMs;
            await put.run(this.#namespace, key, write.encoded, write.version, expiresAt);
          } else await remove.run(this.#namespace, key);
        }
        const mutated = new Set([...(mutation.deletes ?? []), ...writes.map((write) => write.key)]);
        for (const key of claimedMissing) {
          if (!mutated.has(key)) await remove.run(this.#namespace, key);
        }
        // Reclaim a few expired rows per write so keys that are never read
        // again (idle rate-limit keys) do not accumulate.
        if (writes.length > 0) await sweep.run(this.#namespace, this.#namespace, clock.now());
      } finally {
        sweep.finalize();
        expired.finalize();
        claimMissing.finalize();
        claimVersion.finalize();
        remove.finalize();
        put.finalize();
      }
    };
    try {
      await this.#transaction(applyMutation);
    } catch (error) {
      if (error instanceof StoreCommitConflict) return null;
      throw error;
    }
    return {
      writes: writes.map((write) => ({
        key: write.key,
        value: write.value,
        version: write.version,
      })),
    };
  }

  async close(): Promise<void> {
    if (this.#shared.ownsDb) await this.#shared.db.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
