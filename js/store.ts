/**
 * fino:store — provider-owned key/value storage with optional capabilities.
 *
 * `Store` is the smallest shared persistence contract in Fino. Keys are
 * strings and values are chosen by the provider: the interface does not
 * require JSON serialization, cloning, persistence, or a particular wire
 * representation. `Uint8Array` is a first-class value, so stores can expose
 * raw binary backends without base64 conversion.
 *
 * ## Capabilities
 *
 * Plain stores provide read, write, delete, deterministic listing, and
 * namespaces. Providers may additionally expose:
 *
 * - `atomic`, for opaque version tokens and checked multi-key commits; and
 * - `expiration`, for provider-managed TTL, including TTL writes inside
 *   atomic commits.
 *
 * Consumers require only the capabilities their correctness depends on.
 * Versions are concurrency tokens, not retained revision history. Cache policy
 * lives in `fino:cache` and delegates expiry to `expiration` when available.
 *
 * `memoryStore()` retains values by reference and performs no encoding.
 * `databaseStore()` runs over any `fino:database` connection (SQLite or
 * PostgreSQL); `sqliteStore()` and `postgresStore()` open and own one. These
 * own their representation and default to a binary codec that supports
 * ordinary JSON-like values plus nested `Uint8Array` values. Callers can
 * replace that codec for domain-specific data.
 *
 * ```ts no_run
 * import { memoryStore, postgresStore, sqliteStore } from 'fino:store';
 *
 * const memory = memoryStore();
 * await memory.set('packet', new Uint8Array([1, 2, 3]));
 *
 * const sqlite = await sqliteStore({ path: './application.db' });
 * await sqlite.namespace('users').set('ada', { name: 'Ada' });
 *
 * const postgres = await postgresStore({ url: 'postgres://app@localhost/app' });
 * await postgres.atomic.commit({ checks: [{ key: 'lock', ifVersion: null }], writes: [{ key: 'lock', value: 1 }] });
 * ```
 */
import { Database, type DatabaseConnection } from 'fino:database';
import { backoffDelayMs, sleep, type BackoffOptions } from 'fino:retry';
import type { FileSystem } from 'internal:file/provider';
import { DatabaseStoreImpl, normalizeBusyTimeout } from 'internal:store/database';
import { MemoryStore, defaultClock } from 'internal:store/memory';

/** One key/value pair returned by `Store.list()`. */
export interface StoreEntry<T = unknown> {
  /** Key within the current namespace. */
  key: string;
  /** Value in the representation chosen by the provider. */
  value: T;
}

/** A value paired with an opaque optimistic-concurrency token. */
export interface VersionedStoreEntry<T = unknown> extends StoreEntry<T> {
  /** Token that changes whenever this key is written successfully. */
  version: string;
}

/** Options for listing records in one namespace. */
export interface StoreListOptions {
  /** Return only keys beginning with this prefix. Defaults to every key. */
  prefix?: string;
}

/** One precondition for an atomic store commit. */
export interface StoreCheck {
  /** Key whose current version is checked. */
  key: string;
  /** Required version, or `null` when the key must not exist. */
  ifVersion: string | null;
}

/** One value written by an atomic store commit. */
export interface StoreWrite<T = unknown> {
  /** Key to create or replace. */
  key: string;
  /** Provider-supported value to store. */
  value: T;
  /**
   * Provider-managed lifetime in milliseconds.
   *
   * This option is valid only when the owning store exposes `expiration`.
   */
  ttlMs?: number;
}

/** One atomic group of checked writes and deletes. */
export interface StoreCommit {
  /** Preconditions evaluated before any mutation. */
  checks?: StoreCheck[];
  /** Values created or replaced when every check matches. */
  writes?: StoreWrite[];
  /** Keys removed when every check matches. Missing keys are ignored. */
  deletes?: string[];
}

/** Result of a successful atomic commit. */
export interface StoreCommitResult {
  /** Versioned entries produced by `writes`, in input order. */
  writes: VersionedStoreEntry[];
}

/** Optional optimistic-concurrency capability exposed by a store provider. */
export interface AtomicStoreCapability {
  /** Read a value with its current opaque version, or `null`. */
  getEntry<T = unknown>(key: string): Promise<VersionedStoreEntry<T> | null>;
  /** Apply checked writes and deletes atomically, or return `null` on conflict. */
  commit(mutation: StoreCommit): Promise<StoreCommitResult | null>;
}

/** Optional provider-managed expiry capability. */
export interface StoreExpirationCapability {
  /**
   * Atomically store `value` with a lifetime of `ttlMs` milliseconds.
   *
   * Non-positive lifetimes make the value immediately unavailable.
   */
  set<T = unknown>(key: string, value: T, ttlMs: number): Promise<void>;
}

/**
 * Generic asynchronous key/value storage.
 *
 * Providers define value identity and serialization. A memory store may return
 * the exact object that was written, while a remote or persistent provider may
 * decode a new value. Callers that need portable data should choose a value
 * representation accepted by every configured provider.
 */
export interface Store {
  /** Read `key`, returning `null` when it is absent or expired. */
  get<T = unknown>(key: string): Promise<T | null>;
  /** Store `value` unconditionally, clearing any previous expiry. */
  set<T = unknown>(key: string, value: T): Promise<void>;
  /** Delete `key`, returning whether it existed. */
  delete(key: string): Promise<boolean>;
  /** List entries in deterministic key order. */
  list<T = unknown>(options?: StoreListOptions): Promise<StoreEntry<T>[]>;
  /** Return a view over the same provider in a child namespace. */
  namespace(name: string): Store;
  /** Optional checked-transaction capability. */
  readonly atomic?: AtomicStoreCapability;
  /** Optional native/provider-managed expiry capability. */
  readonly expiration?: StoreExpirationCapability;
}

/** Store whose provider supports checked transactions. */
export interface AtomicStore extends Store {
  readonly atomic: AtomicStoreCapability;
  namespace(name: string): AtomicStore;
}

/** Store whose provider manages entry expiry. */
export interface ExpiringStore extends Store {
  readonly expiration: StoreExpirationCapability;
  namespace(name: string): ExpiringStore;
}

/** Store supporting both checked transactions and provider-managed expiry. */
export interface AtomicExpiringStore extends AtomicStore, ExpiringStore {
  namespace(name: string): AtomicExpiringStore;
}

/** Clock used by providers that implement expiry locally. */
export interface StoreClock {
  /** Return the current Unix timestamp in milliseconds. */
  now(): number;
}

/** Options for creating an in-memory store. */
export interface MemoryStoreOptions {
  /** Initial namespace. Defaults to `"default"`. */
  namespace?: string;
  /** Clock used by provider-managed expiry. Defaults to `Date.now()`. */
  clock?: StoreClock;
}

/** Provider-specific value codec used by the database-backed stores. */
export interface StoreCodec {
  /** Encode one value for a SQLite `BLOB` or PostgreSQL `BYTEA` column. */
  encode(value: unknown): Uint8Array;
  /** Decode one stored value. */
  decode(bytes: Uint8Array): unknown;
}

/** Options shared by `databaseStore()`, `postgresStore()`, and `sqliteStore()`. */
export interface DatabaseStoreOptions {
  /** Initial namespace. Defaults to `"default"`. */
  namespace?: string;
  /** Provider-owned value codec. Defaults to the built-in binary codec. */
  codec?: StoreCodec;
  /** Clock used by provider-managed expiry. Defaults to `Date.now()`. */
  clock?: StoreClock;
}

/** Options for opening a SQLite store. */
export interface SqliteStoreOptions extends DatabaseStoreOptions {
  /** SQLite database path. */
  path: string;
  /** Optional filesystem provider for the SQLite VFS. */
  fs?: FileSystem;
  /**
   * How long an operation waits for another connection's lock (the
   * connection's `busyTimeoutMs`). Defaults to 5000. Lets tests use a short
   * timeout.
   *
   * @internal
   */
  busyTimeoutMs?: number;
  /**
   * Clock (in milliseconds) used for SQLite busy-wait accounting. Defaults to
   * `Date.now`. Separate from `clock`, which controls entry TTL expiry.
   *
   * @internal
   */
  busyClock?: () => number;
}

/** Options for opening a PostgreSQL store. */
export interface PostgresStoreOptions extends DatabaseStoreOptions {
  /** `postgres://` or `postgresql://` connection URL. */
  url: string | URL;
}

/**
 * Database-backed store handle. `close()` closes the connection only when the
 * store opened it (`sqliteStore()`, `postgresStore()`).
 */
export interface DatabaseStore extends AtomicExpiringStore {
  namespace(name: string): DatabaseStore;
  /** Close the underlying connection when this store owns it. */
  close(): Promise<void>;
  /** Close the store when leaving an `await using` scope. */
  [Symbol.asyncDispose](): Promise<void>;
}

/** SQLite store handle that owns its database connection. */
export type SqliteStore = DatabaseStore;

const STORE_SKIP = Symbol('fino.store.skip');
const STORE_REMOVE = Symbol('fino.store.remove');

/**
 * Sentinel returned by `StoreUpdateContext.skip()` or
 * `StoreUpdateContext.remove()` to abort or delete instead of writing a new
 * value during `updateStoreValue()`.
 */
export type StoreUpdateControl = typeof STORE_SKIP | typeof STORE_REMOVE;

/**
 * Per-attempt control surface passed as the second argument to the
 * `updateStoreValue()` callback.
 */
export interface StoreUpdateContext {
  /** Opaque version token of the read entry, or `null` when absent or non-atomic. */
  readonly version: string | null;
  /** One-based attempt number (`1` for the first try). */
  readonly attempt: number;
  /** Set or override the provider-managed lifetime (in ms) for this attempt's write. */
  ttl(ms: number): void;
  /** Include an additional write in the same atomic commit. */
  write(entry: StoreWrite): void;
  /** Include an additional key deletion in the same atomic commit. */
  delete(key: string): void;
  /** Delete the target key atomically instead of writing a value. */
  remove(): StoreUpdateControl;
  /** Finish without committing any mutation to the store. */
  skip(): StoreUpdateControl;
}

/**
 * Options for `updateStoreValue()`.
 */
export interface UpdateStoreValueOptions {
  /** Default provider-managed lifetime in milliseconds for the written key. */
  ttlMs?: number | undefined;
  /** Maximum commit attempts before throwing `StoreConflictError`. Default `Infinity`. */
  maxAttempts?: number | undefined;
  /** Optional exponential backoff between conflicting attempts. */
  backoff?: BackoffOptions | undefined;
  /** Abort between attempts or during backoff waits. */
  signal?: AbortSignal | null | undefined;
  /** Fall back to plain read/write when `store.atomic` is absent. Default `false`. */
  allowNonAtomic?: boolean | undefined;
}

/** Options for `setIfAbsent()`. */
export interface SetIfAbsentOptions {
  /**
   * Provider-managed lifetime in milliseconds.
   *
   * Valid only when the store exposes `expiration`.
   */
  ttlMs?: number | undefined;
}

/**
 * Error thrown by `updateStoreValue()` when optimistic commits keep
 * conflicting past `maxAttempts`.
 */
export class StoreConflictError extends Error {
  /** Key whose optimistic commit kept conflicting. */
  readonly key: string;
  /** Number of attempts made before giving up. */
  readonly attempts: number;

  /** Create a conflict error for `key` after `attempts` tries. */
  constructor(key: string, attempts: number) {
    super(`Store update conflict for "${key}" after ${attempts} attempts`);
    this.name = 'StoreConflictError';
    this.key = key;
    this.attempts = attempts;
  }
}

/**
 * Create an in-memory store that retains values without encoding or cloning.
 * Expired records are dropped when read, and every write also examines a few
 * other records, so records that are never read again are still reclaimed.
 */
export function memoryStore(options: MemoryStoreOptions = {}): AtomicExpiringStore {
  return new MemoryStore(new Map(), options.namespace ?? 'default', options.clock ?? defaultClock);
}

/**
 * Open a store over an existing `fino:database` connection (SQLite or
 * PostgreSQL).
 *
 * Entries live in a `fino_store_entries` table, created if missing, with the
 * same layout on both engines (`BLOB`/`BYTEA` values, provider-owned codec).
 * The caller keeps ownership of `db`: `close()` leaves it open.
 */
export async function databaseStore(
  db: DatabaseConnection,
  options: DatabaseStoreOptions = {},
): Promise<DatabaseStore> {
  return DatabaseStoreImpl.open(db, options, false);
}

/**
 * Open a PostgreSQL-backed store that owns its connection.
 *
 * Equivalent to `databaseStore()` over `Database.open(url)`, except that
 * `close()` also closes the connection.
 */
export async function postgresStore(options: PostgresStoreOptions): Promise<DatabaseStore> {
  const url = String(options.url);
  if (!/^postgres(?:ql)?:\/\//i.test(url))
    throw new TypeError('postgresStore url must start with postgres:// or postgresql://');
  const db = await Database.open(url);
  try {
    return await DatabaseStoreImpl.open(db, options, true);
  } catch (error) {
    await db.close();
    throw error;
  }
}

/** Open a SQLite store with provider-owned binary serialization and TTL. */
export async function sqliteStore(options: SqliteStoreOptions): Promise<SqliteStore> {
  const busyTimeoutMs = normalizeBusyTimeout(options.busyTimeoutMs);
  const busyClock = options.busyClock ?? Date.now;
  // Reads wait for another connection's lock too, not only transactions.
  const db = await Database.open(options.path, {
    ...(options.fs ? { fs: options.fs } : {}),
    busyTimeoutMs,
    busyClock,
  });
  try {
    return await DatabaseStoreImpl.open(db, options, true, busyTimeoutMs, busyClock);
  } catch (error) {
    await db.close();
    throw error;
  }
}

/**
 * Atomically store `value` under `key` only when `key` is currently absent
 * (or expired).
 */
export async function setIfAbsent<T = unknown>(
  store: Store,
  key: string,
  value: T,
  options: SetIfAbsentOptions = {},
): Promise<boolean> {
  if (!store.atomic) {
    throw new TypeError('setIfAbsent requires a store with the atomic capability');
  }
  if (options.ttlMs !== undefined && !store.expiration) {
    throw new TypeError('setIfAbsent ttlMs requires a store with the expiration capability');
  }
  const write: StoreWrite<T> =
    options.ttlMs === undefined ? { key, value } : { key, value, ttlMs: options.ttlMs };
  const result = await store.atomic.commit({
    checks: [{ key, ifVersion: null }],
    writes: [write],
  });
  return result !== null;
}

/**
 * Perform an optimistic read-modify-write on `key`, retrying automatically
 * when concurrent writers change the key's version.
 */
export async function updateStoreValue<T>(
  store: Store,
  key: string,
  updater: (current: T | null, ctx: StoreUpdateContext) => T | Promise<T>,
  options?: UpdateStoreValueOptions,
): Promise<T>;
export async function updateStoreValue<T>(
  store: Store,
  key: string,
  updater: (
    current: T | null,
    ctx: StoreUpdateContext,
  ) => T | StoreUpdateControl | Promise<T | StoreUpdateControl>,
  options?: UpdateStoreValueOptions,
): Promise<T | undefined>;
export async function updateStoreValue<T>(
  store: Store,
  key: string,
  updater: (
    current: T | null,
    ctx: StoreUpdateContext,
  ) => T | StoreUpdateControl | Promise<T | StoreUpdateControl>,
  options: UpdateStoreValueOptions = {},
): Promise<T | undefined> {
  const maxAttempts = options.maxAttempts ?? Infinity;
  if (maxAttempts !== Infinity && (!Number.isInteger(maxAttempts) || maxAttempts < 1)) {
    throw new RangeError('maxAttempts must be a positive integer or Infinity');
  }
  if (options.backoff !== undefined) {
    backoffDelayMs(1, { ...options.backoff, jitter: 'none' });
  }
  const signal = options.signal ?? undefined;
  if (!store.atomic) {
    if (options.allowNonAtomic !== true) {
      throw new TypeError('updateStoreValue requires a store with the atomic capability');
    }
    signal?.throwIfAborted();
    const current = await store.get<T>(key);
    let ttlMs = options.ttlMs;
    let hasExtra = false;
    const ctx: StoreUpdateContext = {
      version: null,
      attempt: 1,
      ttl(ms: number) {
        ttlMs = ms;
      },
      write() {
        hasExtra = true;
      },
      delete() {
        hasExtra = true;
      },
      remove: () => STORE_REMOVE,
      skip: () => STORE_SKIP,
    };
    const outcome = await updater(current, ctx);
    if (outcome === STORE_SKIP) return undefined;
    if (hasExtra) {
      throw new TypeError(
        'Multi-key writes and deletes require a store with the atomic capability',
      );
    }
    if (outcome === STORE_REMOVE) {
      await store.delete(key);
      return undefined;
    }
    if (ttlMs !== undefined) {
      if (!store.expiration) {
        throw new TypeError('Store TTL requires a store with the expiration capability');
      }
      await store.expiration.set(key, outcome, ttlMs);
    } else {
      await store.set(key, outcome);
    }
    return outcome;
  }

  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    const entry = await store.atomic.getEntry<T>(key);
    let ttlMs = options.ttlMs;
    const extraWrites: StoreWrite[] = [];
    const extraDeletes: string[] = [];
    const ctx: StoreUpdateContext = {
      version: entry?.version ?? null,
      attempt,
      ttl(ms: number) {
        ttlMs = ms;
      },
      write(item: StoreWrite) {
        extraWrites.push(item);
      },
      delete(extraKey: string) {
        extraDeletes.push(extraKey);
      },
      remove: () => STORE_REMOVE,
      skip: () => STORE_SKIP,
    };
    const outcome = await updater(entry?.value ?? null, ctx);
    if (outcome === STORE_SKIP) return undefined;
    const mutation: StoreCommit = {
      checks: [{ key, ifVersion: entry?.version ?? null }],
    };
    if (outcome === STORE_REMOVE) {
      if (extraWrites.length > 0) mutation.writes = extraWrites;
      mutation.deletes = [key, ...extraDeletes];
    } else {
      if (ttlMs !== undefined && !store.expiration) {
        throw new TypeError('Store TTL requires a store with the expiration capability');
      }
      const primaryWrite: StoreWrite<T> =
        ttlMs === undefined ? { key, value: outcome } : { key, value: outcome, ttlMs };
      mutation.writes = [...extraWrites, primaryWrite];
      if (extraDeletes.length > 0) mutation.deletes = extraDeletes;
    }
    const committed = await store.atomic.commit(mutation);
    if (committed !== null) {
      return outcome === STORE_REMOVE ? undefined : outcome;
    }
    if (attempt >= maxAttempts) {
      throw new StoreConflictError(key, attempt);
    }
    if (options.backoff !== undefined) {
      await sleep(backoffDelayMs(attempt, options.backoff), { signal });
    }
  }
}
