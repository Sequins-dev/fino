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
import { decodeBase64, encodeBase64 } from 'fino:bytes';
import {
  Database,
  type DatabaseConnection,
  type DatabaseDriver,
  type DatabaseStatement,
} from 'fino:database';
import { isSqliteBusyError } from 'fino:database/sqlite';
import { backoffDelayMs, retry, sleep, type BackoffOptions } from 'fino:retry';
import type { FileSystem } from 'internal:file/provider';
import { v4 as uuidv4 } from 'fino:uuid';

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
 *
 * Return `ctx.skip()` to leave the store unchanged without committing, or
 * `ctx.remove()` to delete `key` atomically against the version just read.
 * Call `ctx.ttl(ms)` to set a per-attempt provider TTL, and `ctx.write()` /
 * `ctx.delete()` to bundle companion mutations into the same atomic commit.
 *
 * ```ts no_run
 * import { memoryStore, updateStoreValue } from 'fino:store';
 *
 * const store = memoryStore();
 * await updateStoreValue<number>(store, 'quota', (current, ctx) => {
 *   if ((current ?? 0) >= 10) return ctx.skip();
 *   ctx.ttl(60_000);
 *   return (current ?? 0) + 1;
 * });
 * ```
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
 *
 * - `ttlMs` — default provider-managed lifetime in milliseconds for the
 *   written key; requires `store.expiration`. Can be overridden per attempt
 *   via `ctx.ttl()`.
 * - `maxAttempts` — maximum optimistic-commit attempts before throwing
 *   `StoreConflictError`. Defaults to `Infinity`.
 * - `backoff` — optional `fino:retry` backoff schedule waited between
 *   conflicting attempts. When omitted, conflicts retry immediately.
 * - `signal` — optional `AbortSignal` checked before each attempt and during
 *   backoff waits.
 * - `allowNonAtomic` — when `true` and `store` does not expose `atomic`, fall
 *   back to a single plain read and write (or delete). Multi-key
 *   `ctx.write()`/`ctx.delete()` remain disallowed on non-atomic stores.
 *   Defaults to `false`.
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
 *
 * `key` names the contested record and `attempts` is the number of attempts
 * made before giving up.
 *
 * ```ts no_run
 * import { StoreConflictError, memoryStore, updateStoreValue } from 'fino:store';
 *
 * try {
 *   await updateStoreValue<number>(memoryStore(), 'counter', (n) => (n ?? 0) + 1, {
 *     maxAttempts: 3,
 *   });
 * } catch (error) {
 *   if (error instanceof StoreConflictError) console.error(error.key, error.attempts);
 * }
 * ```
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

type MemoryRecord = {
  value: unknown;
  version: string;
  expiresAt: number | null;
};

class StoreCommitConflict extends Error {}
const STORE_BUSY_TIMEOUT_MS = 5000;
function normalizeBusyTimeout(value: number | undefined): number {
  if (value === undefined) return STORE_BUSY_TIMEOUT_MS;
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}
/** Expired rows a database store deletes per committed write. */
const STORE_SWEEP_PER_WRITE = 8;

const defaultClock: StoreClock = { now: () => Date.now() };

function childNamespace(parent: string, child: string, separator = '\0'): string {
  if (child.length === 0) throw new TypeError('Store namespace must not be empty');
  if (child.includes(separator) || child.includes('\0'))
    throw new TypeError('Store namespace must not contain NUL or the namespace separator');
  return `${parent}${separator}${child}`;
}

function normalizedTtl(ttlMs: number): number {
  if (!Number.isFinite(ttlMs)) throw new TypeError('Store ttlMs must be finite');
  return Math.max(0, ttlMs);
}

function validateMutation(mutation: StoreCommit, supportsExpiration: boolean): void {
  const writeKeys = new Set<string>();
  for (const write of mutation.writes ?? []) {
    if (writeKeys.has(write.key)) throw new TypeError(`Store commit writes ${write.key} twice`);
    if (write.ttlMs !== undefined) {
      if (!supportsExpiration)
        throw new TypeError('Store commit TTL requires the expiration capability');
      normalizedTtl(write.ttlMs);
    }
    writeKeys.add(write.key);
  }
  const deleteKeys = new Set<string>();
  for (const key of mutation.deletes ?? []) {
    if (deleteKeys.has(key)) throw new TypeError(`Store commit deletes ${key} twice`);
    if (writeKeys.has(key)) throw new TypeError(`Store commit writes and deletes ${key}`);
    deleteKeys.add(key);
  }
  const checkKeys = new Set<string>();
  for (const check of mutation.checks ?? []) {
    if (checkKeys.has(check.key)) throw new TypeError(`Store commit checks ${check.key} twice`);
    checkKeys.add(check.key);
  }
}

/** Records a memory store examines for expiry after each committed write. */
const MEMORY_SWEEP_PER_WRITE = 4;
/** Each namespace's resumable expiry scan, shared by every handle on it. */
const memorySweeps = new WeakMap<Map<string, MemoryRecord>, Iterator<[string, MemoryRecord]>>();

/**
 * Examine a few records of `entries` for expiry, resuming where the last call
 * stopped. Doing this on every write reclaims expired records that are never
 * read again (idle rate-limit keys, abandoned sessions) in amortized constant
 * time, without timers, so memory stays proportional to live data.
 */
function sweepExpired(entries: Map<string, MemoryRecord>, now: number): void {
  let cursor = memorySweeps.get(entries) ?? entries.entries();
  for (let i = 0; i < MEMORY_SWEEP_PER_WRITE; i++) {
    let step = cursor.next();
    if (step.done) {
      cursor = entries.entries();
      step = cursor.next();
      if (step.done) break;
    }
    const [key, record] = step.value;
    if (record.expiresAt !== null && record.expiresAt <= now) entries.delete(key);
  }
  memorySweeps.set(entries, cursor);
}

class MemoryStore implements AtomicExpiringStore {
  #namespaces: Map<string, Map<string, MemoryRecord>>;
  #namespace: string;
  #clock: StoreClock;

  readonly atomic: AtomicStoreCapability;
  readonly expiration: StoreExpirationCapability;

  constructor(
    namespaces: Map<string, Map<string, MemoryRecord>>,
    namespace: string,
    clock: StoreClock,
  ) {
    this.#namespaces = namespaces;
    this.#namespace = namespace;
    this.#clock = clock;
    this.atomic = {
      getEntry: <T>(key: string) => this.#getEntry<T>(key),
      commit: (mutation) => this.#commit(mutation),
    };
    this.expiration = {
      set: async <T>(key: string, value: T, ttlMs: number) => {
        const result = await this.#commit({ writes: [{ key, value, ttlMs }] });
        if (!result) throw new Error('unconditional memory-store write failed');
      },
    };
  }

  #entries(): Map<string, MemoryRecord> {
    let entries = this.#namespaces.get(this.#namespace);
    if (!entries) {
      entries = new Map();
      this.#namespaces.set(this.#namespace, entries);
    }
    return entries;
  }

  #record(key: string): MemoryRecord | null {
    const entries = this.#entries();
    const record = entries.get(key);
    if (!record) return null;
    if (record.expiresAt !== null && record.expiresAt <= this.#clock.now()) {
      entries.delete(key);
      return null;
    }
    return record;
  }

  async get<T = unknown>(key: string): Promise<T | null> {
    return (this.#record(key)?.value as T | undefined) ?? null;
  }

  async set<T = unknown>(key: string, value: T): Promise<void> {
    const result = await this.#commit({ writes: [{ key, value }] });
    if (!result) throw new Error('unconditional memory-store write failed');
  }

  async delete(key: string): Promise<boolean> {
    const existed = this.#record(key) !== null;
    if (existed) this.#entries().delete(key);
    return existed;
  }

  async list<T = unknown>(options: StoreListOptions = {}): Promise<StoreEntry<T>[]> {
    const prefix = options.prefix ?? '';
    const result: StoreEntry<T>[] = [];
    for (const key of [...this.#entries().keys()].sort((a, b) => a.localeCompare(b))) {
      if (!key.startsWith(prefix)) continue;
      const record = this.#record(key);
      if (record) result.push({ key, value: record.value as T });
    }
    return result;
  }

  namespace(name: string): AtomicExpiringStore {
    return new MemoryStore(this.#namespaces, childNamespace(this.#namespace, name), this.#clock);
  }

  async #getEntry<T>(key: string): Promise<VersionedStoreEntry<T> | null> {
    const record = this.#record(key);
    return record ? { key, value: record.value as T, version: record.version } : null;
  }

  async #commit(mutation: StoreCommit): Promise<StoreCommitResult | null> {
    validateMutation(mutation, true);
    const entries = this.#entries();
    for (const check of mutation.checks ?? []) {
      const actual = this.#record(check.key)?.version ?? null;
      if (actual !== check.ifVersion) return null;
    }
    for (const key of mutation.deletes ?? []) entries.delete(key);
    const writes = (mutation.writes ?? []).map((write) => {
      const version = uuidv4().toString();
      entries.set(write.key, {
        value: write.value,
        version,
        expiresAt:
          write.ttlMs === undefined ? null : this.#clock.now() + normalizedTtl(write.ttlMs),
      });
      return { key: write.key, value: write.value, version };
    });
    if (writes.length > 0) sweepExpired(entries, this.#clock.now());
    return { writes };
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

type EncodedNode =
  | null
  | boolean
  | number
  | string
  | ['bytes', string]
  | ['array', EncodedNode[]]
  | ['object', Array<[string, EncodedNode]>];

function encodeNode(value: unknown, seen: Set<object>): EncodedNode {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new TypeError('Database store values require finite numbers');
    return value;
  }
  if (value instanceof Uint8Array) return ['bytes', encodeBase64(value)];
  if (typeof value !== 'object')
    throw new TypeError(`Database store cannot encode ${typeof value} values`);
  if (seen.has(value)) throw new TypeError('Database store cannot encode cyclic values');
  seen.add(value);
  try {
    if (Array.isArray(value)) return ['array', value.map((item) => encodeNode(item, seen))];
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null)
      throw new TypeError('Database store default codec accepts only plain objects and arrays');
    return ['object', Object.entries(value).map(([key, item]) => [key, encodeNode(item, seen)])];
  } finally {
    seen.delete(value);
  }
}

function decodeNode(value: EncodedNode): unknown {
  if (!Array.isArray(value)) return value;
  if (value[0] === 'bytes') return decodeBase64(value[1]);
  if (value[0] === 'array') return value[1].map(decodeNode);
  return Object.fromEntries(value[1].map(([key, item]) => [key, decodeNode(item)]));
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const defaultStoreCodec: StoreCodec = {
  encode(value: unknown): Uint8Array {
    if (value instanceof Uint8Array) {
      const encoded = new Uint8Array(value.byteLength + 1);
      encoded[0] = 0;
      encoded.set(value, 1);
      return encoded;
    }
    const body = textEncoder.encode(JSON.stringify(encodeNode(value, new Set())));
    const encoded = new Uint8Array(body.byteLength + 1);
    encoded[0] = 1;
    encoded.set(body, 1);
    return encoded;
  },
  decode(bytes: Uint8Array): unknown {
    if (bytes.byteLength === 0)
      throw new TypeError('Database store value is missing its codec tag');
    if (bytes[0] === 0) return bytes.slice(1);
    if (bytes[0] !== 1) throw new TypeError(`Unknown database store codec tag ${bytes[0]}`);
    return decodeNode(JSON.parse(textDecoder.decode(bytes.slice(1))) as EncodedNode);
  },
};

/** SQL differences between the drivers the database store runs on. */
interface StoreDialect {
  readonly blob: string;
  readonly real: string;
  /** Collation clause giving code-point (byte) key order. */
  readonly binaryOrder: string;
  readonly begin: string;
  /**
   * Joins nested namespace names. SQLite keeps the original NUL separator so
   * existing stores stay readable; PostgreSQL TEXT cannot hold NUL.
   */
  readonly namespaceSeparator: string;
  /** SQLSTATE/result codes after which the whole transaction may be retried. */
  readonly retryable: (error: unknown) => boolean;
}

const STORE_DIALECTS: Record<DatabaseDriver, StoreDialect> = {
  sqlite: {
    blob: 'BLOB',
    real: 'REAL',
    binaryOrder: 'COLLATE BINARY',
    begin: 'BEGIN IMMEDIATE',
    namespaceSeparator: '\0',
    retryable: () => false,
  },
  postgres: {
    blob: 'BYTEA',
    real: 'DOUBLE PRECISION',
    binaryOrder: 'COLLATE "C"',
    begin: 'BEGIN',
    namespaceSeparator: '\u001f',
    // Deadlock detected / serialization failure: the server rolled the
    // transaction back, so re-running the whole mutation is safe.
    retryable: (error) => {
      const code = (error as { code?: unknown } | null)?.code;
      return code === '40P01' || code === '40001';
    },
  },
};

const STORE_TRANSACTION_RETRY_MS = 10;

/** State shared by a root database store and every namespace view of it. */
interface DatabaseStoreShared {
  readonly db: DatabaseConnection;
  readonly dialect: StoreDialect;
  readonly codec: StoreCodec;
  readonly clock: StoreClock;
  readonly ownsDb: boolean;
  readonly busyTimeoutMs: number;
  readonly busyClock: () => number;
}

class DatabaseStoreImpl implements DatabaseStore {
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
  ) {
    const dialect = STORE_DIALECTS[db.driver];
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
    return new DatabaseStoreImpl(
      {
        db,
        dialect,
        codec: options.codec ?? defaultStoreCodec,
        clock: options.clock ?? defaultClock,
        ownsDb,
        busyTimeoutMs,
        busyClock,
      },
      options.namespace ?? 'default',
    );
  }

  /**
   * Run a store operation with exclusive use of the connection. A connection
   * is one session: a statement from another task issued while a commit is
   * open would run inside that transaction (and be rolled back with a
   * conflicting commit), and a read could observe placeholder rows.
   */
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
      await this.#deleteExpired();
      const prefix = options.prefix ?? '';
      const rows = await this.#statement(
        `SELECT key, value FROM fino_store_entries
         WHERE namespace = ? AND substr(key, 1, length(CAST(? AS TEXT))) = CAST(? AS TEXT)
         ORDER BY key ${this.#shared.dialect.binaryOrder} ASC`,
        (stmt) => stmt.all(this.#namespace, prefix, prefix),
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
      childNamespace(this.#namespace, name, this.#shared.dialect.namespaceSeparator),
    );
  }

  async #getEntry<T>(key: string): Promise<VersionedStoreEntry<T> | null> {
    await this.#deleteExpired(key);
    const row = await this.#statement(
      `SELECT value, version FROM fino_store_entries WHERE namespace = ? AND key = ?`,
      (stmt) => stmt.get(this.#namespace, key),
    );
    return row
      ? {
          key,
          value: this.#shared.codec.decode(row.value as Uint8Array) as T,
          version: row.version as string,
        }
      : null;
  }

  /**
   * Run `fn` atomically. Inside a transaction the caller already opened on
   * this connection, `fn` runs in a savepoint so it commits or rolls back with
   * the caller's transaction instead of ending it early. Otherwise it runs in
   * its own write transaction. A busy SQLite lock is waited out by the
   * connection itself, statement by statement, under its `busyTimeoutMs`
   * rules. This loop re-runs the whole transaction after a PostgreSQL
   * deadlock or serialization failure, and, as a backstop, after a busy error
   * the connection did not wait out, while less than `busyTimeoutMs` (5 s by
   * default) of real time have passed since the first attempt.
   */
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
          (isSqliteBusyError(error) || dialect.retryable(error)) && busyClock() < deadline,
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
      expiresAt: write.ttlMs === undefined ? null : clock.now() + normalizedTtl(write.ttlMs),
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
        for (const { key, write } of changes) {
          if (write)
            await put.run(this.#namespace, key, write.encoded, write.version, write.expiresAt);
          else await remove.run(this.#namespace, key);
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

/**
 * Open a store over an existing `fino:database` connection (SQLite or
 * PostgreSQL).
 *
 * Entries live in a `fino_store_entries` table, created if missing, with the
 * same layout on both engines (`BLOB`/`BYTEA` values, provider-owned codec).
 * The store supports `atomic` and `expiration`: commits run in a write
 * transaction (`BEGIN IMMEDIATE` on SQLite) and touch rows in key order, so
 * concurrent commits from other connections or processes either serialize or
 * report a conflict; a PostgreSQL deadlock or serialization failure is
 * retried for up to 5 s. Each store operation holds the connection's
 * `exclusive()` section, so statements and transactions from other tasks on
 * `db` never interleave with a commit. A commit made from inside the caller's
 * own `db.transaction()` runs in a savepoint and becomes part of that
 * transaction: it is kept or rolled back with it. The caller keeps ownership of `db`: `close()` leaves it open.
 *
 * Nested namespaces are joined with NUL on SQLite and U+001F on PostgreSQL
 * (whose TEXT cannot hold NUL); names containing either are rejected.
 *
 * ```ts no_run
 * import { Database } from 'fino:database';
 * import { databaseStore } from 'fino:store';
 *
 * await using db = await Database.open(process.env.DATABASE_URL ?? ':memory:');
 * const store = await databaseStore(db, { namespace: 'sessions' });
 * await store.expiration.set('abc', { user: 'ada' }, 60_000);
 * ```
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
 *
 * ```ts no_run
 * import { postgresStore } from 'fino:store';
 *
 * await using store = await postgresStore({ url: 'postgres://app@localhost/app' });
 * await store.namespace('jobs').set('nightly', { lastRun: Date.now() });
 * ```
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
 *
 * Requires `store.atomic`; throws `TypeError` when the store does not expose
 * `atomic`, or when `options.ttlMs` is given without `store.expiration`.
 * Returns `true` when the value was inserted and `false` when another value
 * already occupied `key`.
 *
 * ```ts no_run
 * import { memoryStore, setIfAbsent } from 'fino:store';
 *
 * const store = memoryStore();
 * const claimed = await setIfAbsent(store, 'webhook:evt_1', true, { ttlMs: 300_000 });
 * console.log(claimed); // true on first delivery, false on replay
 * ```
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
 *
 * On each attempt, `updater` receives the current value (or `null` when
 * absent) and a `StoreUpdateContext`. Returning a value commits it checked
 * against the version just read and resolves to that written value. Returning
 * `ctx.skip()` finishes immediately without committing and resolves to
 * `undefined`. Returning `ctx.remove()` deletes `key` checked against the
 * version just read and resolves to `undefined`. Any exception thrown by
 * `updater` propagates immediately without retrying.
 *
 * Requires `store.atomic` unless `options.allowNonAtomic` is `true`, in which
 * case a non-atomic store runs a single plain read and write (or delete).
 * Throws `StoreConflictError` if commits keep conflicting past
 * `options.maxAttempts` (default `Infinity`), and `RangeError` if
 * `maxAttempts` is not a positive integer or `Infinity`.
 *
 * ```ts no_run
 * import { memoryStore, updateStoreValue } from 'fino:store';
 *
 * const store = memoryStore();
 * const total = await updateStoreValue<number>(store, 'hits', (n) => (n ?? 0) + 1);
 * console.log(total); // 1
 * ```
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
