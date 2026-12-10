/**
 * fino:ui/web/state — view-snapshot codecs over a generic atomic store.
 *
 * Applications pass the same `AtomicStore` used by other subsystems. These
 * functions own only the UI record layout: one current head per `viewId`,
 * retained history, JSON validation, optimistic saves, and expiry sweeps. The
 * store provider owns memory, persistence, serialization, and lifecycle.
 *
 * Snapshot values are cloned at this domain boundary, so request-local
 * mutation cannot leak through providers such as `memoryStore()` that retain
 * values by reference. `saveViewState()` can require the current snapshot
 * version and throws `ViewVersionConflictError` on mismatch.
 *
 * ```ts no_run
 * import { sqliteStore } from 'fino:store';
 * import { loadViewState, saveViewState } from 'fino:ui/web/state';
 *
 * const store = await sqliteStore({ path: './ui.db' });
 * await saveViewState(store, {
 *   viewId: 'todos-1', view: 'todos', version: 0,
 *   data: { items: [] }, regions: {}, applied: [],
 *   createdAt: Date.now(), updatedAt: Date.now(), expiresAt: Date.now() + 60_000,
 * });
 * const head = await loadViewState(store, 'todos-1');
 * ```
 */
import { updateStoreValue, type AtomicStore } from 'fino:store';

/** Durable state for one mounted view instance. */
export interface ViewSnapshot {
  /** Random or keyed view instance id embedded in forms and live channels. */
  viewId: string;
  /** Stable view definition id. */
  view: string;
  /** Monotonic application-level version and SSE event id. */
  version: number;
  /** Optional owning browser session id. */
  sessionId?: string;
  /** JSON-serializable server-owned signal values. */
  data: Record<string, unknown>;
  /** Last-rendered HTML hashes keyed by region element id. */
  regions: Record<string, string>;
  /** Recent action nonces used to avoid double-submit replays. */
  applied: Array<{ rid: string; action: string }>;
  /** Creation time in Unix milliseconds. */
  createdAt: number;
  /** Last update time in Unix milliseconds. */
  updatedAt: number;
  /** Expiration time in Unix milliseconds. */
  expiresAt: number;
}

/** Error raised when a guarded snapshot save observes another version. */
export class ViewVersionConflictError extends Error {
  /** Create a conflict describing expected and observed application versions. */
  constructor(viewId: string, expected: number, actual: number | null) {
    super(
      `View snapshot version conflict for ${viewId}: expected ${expected}, got ${actual ?? 'missing'}`,
    );
    this.name = 'ViewVersionConflictError';
  }
}

function assertJsonRecord(name: string, value: Record<string, unknown>): void {
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined)
      throw new TypeError(`View snapshot key "${key}" in ${name} is not JSON-serializable`);
    try {
      const encoded = JSON.stringify(entry);
      if (encoded === undefined) throw new TypeError();
      JSON.parse(encoded);
    } catch {
      throw new TypeError(`View snapshot key "${key}" in ${name} is not JSON-serializable`);
    }
  }
}

function validate(snapshot: ViewSnapshot): ViewSnapshot {
  assertJsonRecord('data', snapshot.data);
  assertJsonRecord('regions', snapshot.regions);
  JSON.stringify(snapshot.applied);
  return structuredClone(snapshot);
}

const VIEW_HEAD_PREFIX = 'head/';
const VIEW_HISTORY_PREFIX = 'history/';

function viewPart(viewId: string): string {
  return encodeURIComponent(viewId);
}

function viewHeadKey(viewId: string): string {
  return `${VIEW_HEAD_PREFIX}${viewPart(viewId)}`;
}

function viewHistoryPrefix(viewId: string): string {
  return `${VIEW_HISTORY_PREFIX}${viewPart(viewId)}/`;
}

function viewHistoryKey(snapshot: ViewSnapshot): string {
  return `${viewHistoryPrefix(snapshot.viewId)}${snapshot.version}`;
}

/**
 * Bound handle for storing, loading, inspecting history, deleting, and
 * sweeping `ViewSnapshot` records in one `AtomicStore` namespace.
 *
 * ```ts no_run
 * import { memoryStore } from 'fino:store';
 * import { ViewStateStore } from 'fino:ui/web/state';
 *
 * const views = new ViewStateStore(memoryStore());
 * const head = await views.load('todos-1');
 * ```
 */
export class ViewStateStore {
  readonly #values: AtomicStore;

  /** Bind to an `AtomicStore`, scoping all view records to `fino:ui/web/state:v1`. */
  constructor(store: AtomicStore) {
    this.#values = store.namespace('fino:ui/web/state:v1');
  }

  /** Load a detached view head, or `null` when it is absent. */
  async load(viewId: string): Promise<ViewSnapshot | null> {
    const snapshot = await this.#values.get<ViewSnapshot>(viewHeadKey(viewId));
    return snapshot ? structuredClone(snapshot) : null;
  }

  /** Atomically replace a view head and append the same snapshot to history. */
  async save(snapshot: ViewSnapshot, options: { expectVersion?: number } = {}): Promise<void> {
    const next = validate(snapshot);
    const key = viewHeadKey(next.viewId);
    await updateStoreValue<ViewSnapshot>(this.#values, key, (current, ctx) => {
      if (options.expectVersion !== undefined && current?.version !== options.expectVersion) {
        throw new ViewVersionConflictError(
          next.viewId,
          options.expectVersion,
          current?.version ?? null,
        );
      }
      ctx.write({ key: viewHistoryKey(next), value: next });
      return next;
    });
  }

  /** Return retained snapshots newest first, optionally limited. */
  async history(viewId: string, options: { limit?: number } = {}): Promise<ViewSnapshot[]> {
    const snapshots = (await this.#values.list<ViewSnapshot>({ prefix: viewHistoryPrefix(viewId) }))
      .map((entry) => structuredClone(entry.value))
      .sort((a, b) => b.version - a.version || b.updatedAt - a.updatedAt);
    return options.limit === undefined ? snapshots : snapshots.slice(0, options.limit);
  }

  async #deleteVersion(viewId: string, version: string): Promise<boolean> {
    const key = viewHeadKey(viewId);
    const history = await this.#values.list({ prefix: viewHistoryPrefix(viewId) });
    return (
      (await this.#values.atomic.commit({
        checks: [{ key, ifVersion: version }],
        deletes: [key, ...history.map((entry) => entry.key)],
      })) !== null
    );
  }

  /** Delete a view head and all retained history. */
  async delete(viewId: string): Promise<void> {
    const key = viewHeadKey(viewId);
    await updateStoreValue(this.#values, key, async (current, ctx) => {
      const history = await this.#values.list({ prefix: viewHistoryPrefix(viewId) });
      if (current === null) {
        if (history.length > 0) {
          await this.#values.atomic.commit({ deletes: history.map((entry) => entry.key) });
        }
        return ctx.skip();
      }
      for (const entry of history) ctx.delete(entry.key);
      return ctx.remove();
    });
  }

  /** Delete expired view heads and return the number removed. */
  async sweep(now: number = Date.now()): Promise<number> {
    const heads = await this.#values.list<ViewSnapshot>({ prefix: VIEW_HEAD_PREFIX });
    let deleted = 0;
    for (const head of heads) {
      if (head.value.expiresAt > now) continue;
      const current = await this.#values.atomic.getEntry<ViewSnapshot>(head.key);
      if (current && current.value.expiresAt <= now) {
        if (await this.#deleteVersion(current.value.viewId, current.version)) deleted++;
      }
    }
    return deleted;
  }
}

/** Load a detached view head, or `null` when it is absent. */
export function loadViewState(store: AtomicStore, viewId: string): Promise<ViewSnapshot | null> {
  return new ViewStateStore(store).load(viewId);
}

/** Atomically replace a view head and append the same snapshot to history. */
export function saveViewState(
  store: AtomicStore,
  snapshot: ViewSnapshot,
  options: { expectVersion?: number } = {},
): Promise<void> {
  return new ViewStateStore(store).save(snapshot, options);
}

/** Return retained snapshots newest first, optionally limited. */
export function viewStateHistory(
  store: AtomicStore,
  viewId: string,
  options: { limit?: number } = {},
): Promise<ViewSnapshot[]> {
  return new ViewStateStore(store).history(viewId, options);
}

/** Delete a view head and all retained history. */
export function deleteViewState(store: AtomicStore, viewId: string): Promise<void> {
  return new ViewStateStore(store).delete(viewId);
}

/** Delete expired view heads and return the number removed. */
export function sweepViewState(store: AtomicStore, now: number = Date.now()): Promise<number> {
  return new ViewStateStore(store).sweep(now);
}
