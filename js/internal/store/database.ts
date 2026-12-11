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
/** Periodic re-check cadence in writes for externally written TTL rows. */
const STORE_SWEEP_RECHECK_INTERVAL = 64;
const STORE_TRANSACTION_RETRY_MS = 10;

function prefixUpperBound(prefix: string): string | null | undefined {
  const len = prefix.length;
  let allBmp = true;
  for (let i = 0; i < len; i++) {
    const c = prefix.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdfff) {
      allBmp = false;
      break;
    }
  }
  if (allBmp) {
    const i = len - 1;
    const c = prefix.charCodeAt(i);
    const next =
      c === 0xd7ff ? '\ue000' : c === 0xffff ? '\ud800\udc00' : String.fromCharCode(c + 1);
    return prefix.slice(0, i) + next;
  }
  const cps: number[] = [];
  for (let i = 0; i < len; i++) {
    const c = prefix.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      if (i + 1 >= len) return undefined;
      const low = prefix.charCodeAt(i + 1);
      if (low < 0xdc00 || low > 0xdfff) return undefined;
      cps.push(0x10000 + ((c - 0xd800) << 10) + (low - 0xdc00));
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return undefined;
    } else {
      cps.push(c);
    }
  }
  for (let i = cps.length - 1; i >= 0; i--) {
    const cp = cps[i]!;
    if (cp < 0x10ffff) {
      const nextCp = cp === 0xd7ff ? 0xe000 : cp + 1;
      let out = '';
      for (let j = 0; j < i; j++) out += String.fromCodePoint(cps[j]!);
      out += String.fromCodePoint(nextCp);
      return out;
    }
  }
  return null;
}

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
  readonly statements: Map<string, DatabaseStatement>;
  /** Earliest known `expires_at` per namespace (`-Infinity` = unchecked, `Infinity` = none). */
  readonly nextExpiryByNs: Map<string, number>;
  /** Writes since the last expiry re-check per namespace. */
  readonly writesSinceCheckByNs: Map<string, number>;
}

const SQL_GET_ENTRY = `SELECT value, version FROM fino_store_entries
       WHERE namespace = ? AND key = ? AND (expires_at IS NULL OR expires_at > ?)`;
const SQL_DELETE_EXPIRED_KEY = `DELETE FROM fino_store_entries
         WHERE namespace = ? AND key = ? AND expires_at IS NOT NULL AND expires_at <= ?`;
const SQL_REMOVE_KEY = `DELETE FROM fino_store_entries WHERE namespace = ? AND key = ?`;
const SQL_CLAIM_MISSING = `INSERT INTO fino_store_entries(namespace, key, value, version, expires_at)
         VALUES(?, ?, ?, ?, NULL)
         ON CONFLICT(namespace, key) DO NOTHING`;
const SQL_CLAIM_VERSION = `UPDATE fino_store_entries SET version = version
         WHERE namespace = ? AND key = ? AND version = ?`;
const SQL_PUT = `INSERT INTO fino_store_entries(namespace, key, value, version, expires_at)
         VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(namespace, key) DO UPDATE SET
           value = excluded.value,
           version = excluded.version,
           expires_at = excluded.expires_at`;
const SQL_SWEEP = `DELETE FROM fino_store_entries WHERE namespace = ? AND key IN (
           SELECT key FROM fino_store_entries
           WHERE namespace = ? AND expires_at IS NOT NULL AND expires_at <= ?
           LIMIT ${STORE_SWEEP_PER_WRITE})`;
const SQL_NEXT_EXPIRY = `SELECT min(expires_at) AS next_exp FROM fino_store_entries
         WHERE namespace = ? AND expires_at IS NOT NULL`;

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
        await this.#run(() => this.#setSingle(key, value, normalizedTtl(ttlMs)));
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
        statements: new Map(),
        nextExpiryByNs: new Map(),
        writesSinceCheckByNs: new Map(),
      },
      options.namespace ?? 'default',
    );
  }

  #run<T>(fn: () => Promise<T>): Promise<T> {
    return this.#shared.db.exclusive(fn);
  }

  #stmt(query: string): DatabaseStatement {
    const cache = this.#shared.statements;
    let stmt = cache.get(query);
    if (stmt === undefined) {
      stmt = this.#shared.db.prepare(query);
      cache.set(query, stmt);
    }
    return stmt;
  }

  #noteExpiry(expiresAt: number): void {
    const map = this.#shared.nextExpiryByNs;
    const prev = map.get(this.#namespace);
    if (prev === undefined || expiresAt < prev) {
      map.set(this.#namespace, expiresAt);
    }
  }

  async #maybeSweep(now: number): Promise<void> {
    const ns = this.#namespace;
    const expiryMap = this.#shared.nextExpiryByNs;
    const nextExp = expiryMap.get(ns) ?? Number.NEGATIVE_INFINITY;
    const writesMap = this.#shared.writesSinceCheckByNs;
    const writes = (writesMap.get(ns) ?? 0) + 1;
    if (now < nextExp && writes < STORE_SWEEP_RECHECK_INTERVAL) {
      writesMap.set(ns, writes);
      return;
    }
    writesMap.set(ns, 0);
    const res = await this.#stmt(SQL_SWEEP).run(ns, ns, now);
    if (Number(res.changes) < STORE_SWEEP_PER_WRITE) {
      const row = await this.#stmt(SQL_NEXT_EXPIRY).get(ns);
      const next = row?.next_exp;
      expiryMap.set(ns, typeof next === 'number' ? next : Number.POSITIVE_INFINITY);
    }
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    return (await this.#run(() => this.#getEntry<T>(key)))?.value ?? null;
  }

  async set<T = unknown>(key: string, value: T): Promise<void> {
    await this.#run(() => this.#setSingle(key, value, undefined));
  }

  async #setSingle<T>(key: string, value: T, ttlMs: number | undefined): Promise<void> {
    const { codec, clock } = this.#shared;
    const encoded = codec.encode(value);
    const version = uuidv4().toString();
    const ns = this.#namespace;
    await this.#transaction(async () => {
      const writeNow = clock.now();
      const expiresAt = ttlMs === undefined ? null : writeNow + ttlMs;
      await this.#stmt(SQL_PUT).run(ns, key, encoded, version, expiresAt);
      if (expiresAt !== null) this.#noteExpiry(expiresAt);
      await this.#maybeSweep(clock.now());
    });
  }

  delete(key: string): Promise<boolean> {
    return this.#run(async () => {
      const now = this.#shared.clock.now();
      const ns = this.#namespace;
      const nextExp = this.#shared.nextExpiryByNs.get(ns) ?? Number.NEGATIVE_INFINITY;
      if (now >= nextExp) {
        await this.#stmt(SQL_DELETE_EXPIRED_KEY).run(ns, key, now);
      }
      const result = await this.#stmt(SQL_REMOVE_KEY).run(ns, key);
      return Number(result.changes) > 0;
    });
  }

  list<T = unknown>(options: StoreListOptions = {}): Promise<StoreEntry<T>[]> {
    return this.#run(async () => {
      const prefix = options.prefix ?? '';
      const now = this.#shared.clock.now();
      const ns = this.#namespace;
      const binaryOrder = this.#shared.dialect.binaryOrder;
      let rows;
      if (prefix.length === 0) {
        rows = await this.#stmt(
          `SELECT key, value FROM fino_store_entries
           WHERE namespace = ? AND (expires_at IS NULL OR expires_at > ?)
           ORDER BY key ${binaryOrder} ASC`,
        ).all(ns, now);
      } else {
        const upper = prefixUpperBound(prefix);
        const keyCmp = this.#shared.dialect.driver === 'postgres' ? `key ${binaryOrder}` : 'key';
        if (typeof upper === 'string') {
          rows = await this.#stmt(
            `SELECT key, value FROM fino_store_entries
             WHERE namespace = ? AND ${keyCmp} >= ? AND ${keyCmp} < ?
               AND (expires_at IS NULL OR expires_at > ?)
             ORDER BY key ${binaryOrder} ASC`,
          ).all(ns, prefix, upper, now);
        } else if (upper === null) {
          rows = await this.#stmt(
            `SELECT key, value FROM fino_store_entries
             WHERE namespace = ? AND ${keyCmp} >= ?
               AND (expires_at IS NULL OR expires_at > ?)
             ORDER BY key ${binaryOrder} ASC`,
          ).all(ns, prefix, now);
        } else {
          rows = await this.#stmt(
            `SELECT key, value FROM fino_store_entries
             WHERE namespace = ? AND substr(key, 1, length(CAST(? AS TEXT))) = CAST(? AS TEXT)
               AND (expires_at IS NULL OR expires_at > ?)
             ORDER BY key ${binaryOrder} ASC`,
          ).all(ns, prefix, prefix, now);
        }
      }
      const codec = this.#shared.codec;
      const entries = new Array<StoreEntry<T>>(rows.length);
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        entries[i] = {
          key: row.key as string,
          value: codec.decode(row.value as Uint8Array) as T,
        };
      }
      return entries;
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
    const row = await this.#stmt(SQL_GET_ENTRY).get(this.#namespace, key, now);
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
    const { codec, clock } = this.#shared;
    const writes = (mutation.writes ?? []).map((write) => ({
      ...write,
      encoded: codec.encode(write.value),
      version: uuidv4().toString(),
      ttlMs: write.ttlMs === undefined ? undefined : normalizedTtl(write.ttlMs),
    }));
    const applyMutation = async () => {
      const checks = mutation.checks;
      const deletes = mutation.deletes;
      const hasChecks = checks !== undefined && checks.length > 0;
      const claimedMissing = hasChecks ? new Set<string>() : null;
      if (hasChecks) {
        const expired = this.#stmt(SQL_DELETE_EXPIRED_KEY);
        const claimMissing = this.#stmt(SQL_CLAIM_MISSING);
        const claimVersion = this.#stmt(SQL_CLAIM_VERSION);
        const placeholder = new Uint8Array([0]);
        // Claim keys in one global order so concurrent commits cannot deadlock.
        const sortedChecks =
          checks.length > 1
            ? [...checks].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
            : checks;
        for (const check of sortedChecks) {
          await expired.run(this.#namespace, check.key, clock.now());
          const result =
            check.ifVersion === null
              ? await claimMissing.run(this.#namespace, check.key, placeholder, uuidv4().toString())
              : await claimVersion.run(this.#namespace, check.key, check.ifVersion);
          if (Number(result.changes) !== 1) throw new StoreCommitConflict();
          if (check.ifVersion === null) claimedMissing!.add(check.key);
        }
      }
      // Deletes and writes also run in key order, so two commits touching
      // the same rows take their row locks in the same sequence.
      const changes = [
        ...(deletes ?? []).map((key) => ({ key, write: undefined })),
        ...writes.map((write) => ({ key: write.key, write })),
      ];
      if (changes.length > 1) {
        changes.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      }
      // Compute TTL expiry inside the transaction so busy-retry backoff does not
      // consume a key's lifetime before the write actually commits.
      const writeNow = clock.now();
      const put = writes.length > 0 ? this.#stmt(SQL_PUT) : null;
      const remove =
        (deletes !== undefined && deletes.length > 0) || (claimedMissing && claimedMissing.size > 0)
          ? this.#stmt(SQL_REMOVE_KEY)
          : null;
      for (const { key, write } of changes) {
        if (write) {
          const expiresAt = write.ttlMs === undefined ? null : writeNow + write.ttlMs;
          await put!.run(this.#namespace, key, write.encoded, write.version, expiresAt);
          if (expiresAt !== null) this.#noteExpiry(expiresAt);
        } else {
          await remove!.run(this.#namespace, key);
        }
      }
      if (claimedMissing && claimedMissing.size > 0) {
        const mutated = new Set([...(deletes ?? []), ...writes.map((write) => write.key)]);
        for (const key of claimedMissing) {
          if (!mutated.has(key)) await remove!.run(this.#namespace, key);
        }
      }
      // Reclaim expired rows so keys that are never read again do not accumulate.
      if (writes.length > 0) await this.#maybeSweep(clock.now());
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
    for (const stmt of this.#shared.statements.values()) {
      stmt.finalize();
    }
    this.#shared.statements.clear();
    if (this.#shared.ownsDb) await this.#shared.db.close();
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.close();
  }
}
