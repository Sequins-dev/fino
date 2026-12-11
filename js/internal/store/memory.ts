/**
 * internal:store/memory — in-memory `AtomicExpiringStore` implementation and
 * shared store namespace/TTL/mutation validation helpers.
 *
 * @internal
 */
import { v4 as uuidv4 } from 'fino:uuid';
import type {
  AtomicExpiringStore,
  AtomicStoreCapability,
  StoreClock,
  StoreCommit,
  StoreCommitResult,
  StoreEntry,
  StoreExpirationCapability,
  StoreListOptions,
  VersionedStoreEntry,
} from 'fino:store';

export type MemoryRecord = {
  value: unknown;
  version: string;
  expiresAt: number | null;
};

/** Default wall-clock provider for store expiry checks. */
export const defaultClock: StoreClock = { now: () => Date.now() };

/** Validate and join a child namespace onto `parent`. */
export function childNamespace(parent: string, child: string, separator = '\0'): string {
  if (child.length === 0) throw new TypeError('Store namespace must not be empty');
  if (child.includes(separator) || child.includes('\0'))
    throw new TypeError('Store namespace must not contain NUL or the namespace separator');
  return `${parent}${separator}${child}`;
}

/** Validate that `ttlMs` is finite and clamp negative lifetimes to `0`. */
export function normalizedTtl(ttlMs: number): number {
  if (!Number.isFinite(ttlMs)) throw new TypeError('Store ttlMs must be finite');
  return Math.max(0, ttlMs);
}

/** Validate a `StoreCommit` payload for duplicate/conflicting keys and TTL support. */
export function validateMutation(mutation: StoreCommit, supportsExpiration: boolean): void {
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

/** In-memory store supporting atomic checked commits and TTL expiration. */
export class MemoryStore implements AtomicExpiringStore {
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
    for (const key of [...this.#entries().keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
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
