/**
 * fino:ai/threads — user-facing thread metadata and attention over session storage.
 *
 * `fino:ai/session` already owns everything durable about a conversation:
 * thread heads, the history graph, and run checkpoints. An application that
 * lets a person keep several conversations — a sidebar, a `sessions`
 * subcommand, a list of background jobs — needs three more things per
 * thread: a title, whether it is archived, and whether something happened
 * there that the person has not looked at yet. This module adds exactly
 * that, and nothing that duplicates the session layer.
 *
 * ## Design
 *
 * - **One small record per thread, beside the session data.** `ThreadInfo`
 *   lives in its own namespace of the same `AtomicStore`. It is deliberately
 *   not stored in `ThreadState.metadata`: that field belongs to whichever
 *   protocol adapter drives the thread (ACP replaces it on every commit), and
 *   editing a title must not bump the thread's store version and fail an
 *   adapter's optimistic commit.
 * - **Attention is derived, not stored.** `threadAttention()` is a pure
 *   function of the thread head, the run that committed it
 *   (`ThreadState.runId`), and the head the person last saw. The only stored
 *   piece is that `seen` marker, so attention after a restart is exactly what
 *   it was before, and no live session objects are cached here.
 * - **Updates are checked read-modify-write.** Every change commits through
 *   the store's atomic capability and retries on conflict, so a title edit and
 *   a concurrent `markThreadSeen()` from another Realm never lose each other.
 *
 * ## Attention
 *
 * | latest run            | head seen? | attention   |
 * | --------------------- | ---------- | ----------- |
 * | `running`             | either     | `'running'` |
 * | `suspended`           | either     | `'input'`   |
 * | `error`               | no         | `'error'`   |
 * | `done` / `cancelled`  | no         | `'unread'`  |
 * | any settled status    | yes        | `'idle'`    |
 * | none                  | either     | `'idle'`    |
 *
 * `running` is read from the durable checkpoint. After a process exits
 * mid-step that checkpoint still says `running`; `Session.resume()` re-drives
 * such a run. Marking a thread seen acknowledges a settled outcome only —
 * a suspended run keeps asking for input until it is resumed.
 *
 * ## Limits
 *
 * Listing reads every thread head plus one run checkpoint and one info record
 * per thread; it is meant for interactive lists, not for stores with very
 * large thread counts. Deleting a thread through `deleteConversationThread()`
 * leaves its info record behind; listings ignore such orphans and
 * `deleteThreadInfo()` removes them.
 *
 * ```ts no_run
 * import { sqliteStore } from 'fino:store';
 * import { ThreadRegistry, summarizeAttention } from 'fino:ai/threads';
 *
 * const store = await sqliteStore({ path: '.fino/sessions.db' });
 * const registry = new ThreadRegistry(store);
 * await registry.updateInfo('ticket-42', { title: 'Flaky loader test' });
 *
 * const threads = await registry.listSummaries();
 * for (const { thread, info, attention } of threads) {
 *   console.log(info.title ?? thread.threadId, attention);
 * }
 * const badge = summarizeAttention(threads, { exclude: 'ticket-42' });
 * if (badge.input) console.log('another thread is waiting for you');
 * await registry.markSeen('ticket-42');
 * ```
 */
import { updateStoreValue, type AtomicStore } from 'fino:store';
import { loadAgentRun, listConversationThreads, loadConversationThread } from 'fino:ai/session';
import type { RunState, ThreadState } from 'fino:ai/session';

/**
 * Identity of one committed thread head: the history revision and the run
 * that committed it. Two heads with the same revision but different runs are
 * different outcomes — a run that fails before appending anything leaves the
 * revision unchanged.
 */
export interface ThreadMarker {
  /** `ThreadState.runId` of the head, when a run committed it. */
  runId?: string;
  /** `ThreadState.historyRevisionId` of the head, when it has one. */
  historyRevisionId?: string;
}

/** User-facing metadata for one conversation thread. */
export interface ThreadInfo {
  /** Thread this record describes. */
  threadId: string;
  /** Human title; absent until set. */
  title?: string;
  /** Archived threads drop out of the default listing. */
  archived: boolean;
  /** Head the person last acknowledged with `markThreadSeen()`. */
  seen?: ThreadMarker;
}

/**
 * What a thread needs from the person, derived by `threadAttention()`.
 *
 * - `'running'` — the latest run's checkpoint says a step is in flight.
 * - `'input'` — the latest run is suspended on input or a tool approval.
 * - `'error'` — the latest run failed and the failure has not been seen.
 * - `'unread'` — the latest run finished or was cancelled unseen.
 * - `'idle'` — nothing to report.
 */
export type ThreadAttention = 'running' | 'input' | 'error' | 'unread' | 'idle';

/** One thread with its metadata, latest run, and derived attention. */
export interface ThreadSummary {
  /** Thread head as stored by `fino:ai/session`, with its store version. */
  thread: ThreadState;
  /** Checkpoint of `thread.runId`, or `null` without one. */
  run: RunState | null;
  /** Stored metadata, or the defaults when none has been written. */
  info: ThreadInfo;
  /** `threadAttention(thread, run, info)`. */
  attention: ThreadAttention;
}

/** Attention across many threads folded into flags for a single indicator. */
export interface AttentionSummary {
  /** Some thread has a step in flight. */
  running: boolean;
  /** Some thread is suspended waiting for input or approval. */
  input: boolean;
  /** Some thread failed and the failure has not been seen. */
  error: boolean;
  /** Some thread finished unseen. */
  unread: boolean;
}

/** Changes accepted by `updateThreadInfo()`; omitted fields are kept. */
export interface ThreadInfoChange {
  /** New title, or `null` to clear it. Must be a non-empty string. */
  title?: string | null;
  /** Archive or restore the thread. */
  archived?: boolean;
  /** New seen marker, or `null` to mark the thread unseen again. */
  seen?: ThreadMarker | null;
}

const INFO_PREFIX = 'info/';

function infoValues(store: AtomicStore): AtomicStore {
  return store.namespace('fino:ai/threads:v1');
}

function infoKey(threadId: string): string {
  return `${INFO_PREFIX}${threadId}`;
}

function defaultInfo(threadId: string): ThreadInfo {
  return { threadId, archived: false };
}

function sameMarker(a: ThreadMarker | undefined, b: ThreadMarker): boolean {
  return a !== undefined && a.runId === b.runId && a.historyRevisionId === b.historyRevisionId;
}

function validateChange(change: ThreadInfoChange): void {
  if (change === null || typeof change !== 'object') {
    throw new TypeError('thread info change must be an object');
  }
  const { title, archived, seen } = change;
  if (title !== undefined && title !== null && (typeof title !== 'string' || title === '')) {
    throw new TypeError('thread title must be a non-empty string or null');
  }
  if (archived !== undefined && typeof archived !== 'boolean') {
    throw new TypeError('thread archived flag must be a boolean');
  }
  if (seen !== undefined && seen !== null) {
    if (typeof seen !== 'object') throw new TypeError('thread seen marker must be an object');
    for (const field of ['runId', 'historyRevisionId'] as const) {
      if (seen[field] !== undefined && typeof seen[field] !== 'string') {
        throw new TypeError(`thread seen marker ${field} must be a string`);
      }
    }
  }
}

function applyChange(info: ThreadInfo, change: ThreadInfoChange): ThreadInfo {
  const next = structuredClone(info);
  if (change.title === null) delete next.title;
  else if (change.title !== undefined) next.title = change.title;
  if (change.archived !== undefined) next.archived = change.archived;
  if (change.seen === null) delete next.seen;
  else if (change.seen !== undefined) next.seen = threadMarkerOf(change.seen);
  return next;
}

function threadMarkerOf(source: ThreadMarker): ThreadMarker {
  return {
    ...(source.runId !== undefined ? { runId: source.runId } : {}),
    ...(source.historyRevisionId !== undefined
      ? { historyRevisionId: source.historyRevisionId }
      : {}),
  };
}

/**
 * The marker identifying `thread`'s current head, for `markThreadSeen()`.
 *
 * Pass the thread an interface actually displayed, so a commit that lands
 * between rendering and acknowledging stays unread.
 *
 * ```ts no_run
 * const [first] = await listThreadSummaries(store);
 * render(first);
 * await markThreadSeen(store, first.thread.threadId, threadMarker(first.thread));
 * ```
 */
export function threadMarker(thread: ThreadState): ThreadMarker {
  return threadMarkerOf(thread);
}

/**
 * Derive what a thread needs from the person; see the module's attention
 * table. Pure: the same thread, run, and info always give the same answer.
 *
 * `run` should be the checkpoint named by `thread.runId`. A run belonging to
 * another head is ignored, so a stale checkpoint never shows as current.
 *
 * ```ts no_run
 * const thread = (await loadConversationThread(store, 'ticket-42'))!;
 * const run = thread.runId ? await loadAgentRun(store, thread.runId) : null;
 * const info = await loadThreadInfo(store, 'ticket-42');
 * console.log(threadAttention(thread, run, info));
 * ```
 */
export function threadAttention(
  thread: ThreadState,
  run: RunState | null,
  info: ThreadInfo,
): ThreadAttention {
  if (!run || thread.runId === undefined || run.runId !== thread.runId) return 'idle';
  if (run.status === 'running') return 'running';
  if (run.status === 'suspended') return 'input';
  if (sameMarker(info.seen, threadMarker(thread))) return 'idle';
  return run.status === 'error' ? 'error' : 'unread';
}

/**
 * Fold the attention of many threads into one set of flags. `exclude` skips
 * one thread — typically the one on screen, whose state is already visible.
 *
 * ```ts no_run
 * const flags = summarizeAttention(await listThreadSummaries(store), { exclude: currentId });
 * statusBar.set(flags.input ? 'waiting' : flags.unread ? 'new' : '');
 * ```
 */
export function summarizeAttention(
  summaries: Iterable<Pick<ThreadSummary, 'thread' | 'attention'>>,
  opts: { exclude?: string } = {},
): AttentionSummary {
  const flags: AttentionSummary = { running: false, input: false, error: false, unread: false };
  for (const { thread, attention } of summaries) {
    if (thread.threadId === opts.exclude || attention === 'idle') continue;
    flags[attention] = true;
  }
  return flags;
}

/**
 * Store-bound registry for thread metadata, seen markers, and attention
 * summaries.
 *
 * Binds an `AtomicStore` once so callers can query and update thread records
 * without threading the store through every call. All top-level store-bound
 * helpers (`loadThreadInfo`, `updateThreadInfo`, `markThreadSeen`,
 * `deleteThreadInfo`, `loadThreadSummary`, `listThreadSummaries`) delegate to
 * this class.
 *
 * ```ts no_run
 * import { memoryStore } from 'fino:store';
 * import { ThreadRegistry } from 'fino:ai/threads';
 *
 * const registry = new ThreadRegistry(memoryStore());
 * const summaries = await registry.listSummaries();
 * ```
 */
export class ThreadRegistry {
  readonly #store: AtomicStore;
  readonly #info: AtomicStore;

  /** Create a registry reading and writing thread metadata in `store`. */
  constructor(store: AtomicStore) {
    this.#store = store;
    this.#info = infoValues(store);
  }

  /**
   * Load a thread's metadata, or the defaults (`archived: false`, no title,
   * not seen) when none has been written. Does not check that the thread exists.
   */
  async loadInfo(threadId: string): Promise<ThreadInfo> {
    const stored = await this.#info.get<ThreadInfo>(infoKey(threadId));
    return stored ? structuredClone(stored) : defaultInfo(threadId);
  }

  /**
   * Apply `change` to a thread's metadata and return the stored result.
   *
   * Uses a checked read-modify-write that retries on conflict. Throws a
   * `TypeError` for an invalid change and an `Error` when the thread does not
   * exist.
   */
  async updateInfo(threadId: string, change: ThreadInfoChange): Promise<ThreadInfo> {
    validateChange(change);
    if (!(await loadConversationThread(this.#store, threadId))) {
      throw new Error(`Thread ${threadId} not found`);
    }
    const next = await updateStoreValue<ThreadInfo>(this.#info, infoKey(threadId), (current) =>
      applyChange(current ?? defaultInfo(threadId), change),
    );
    return structuredClone(next);
  }

  /**
   * Acknowledge a thread's head so a finished or failed run stops asking for
   * attention. `marker` defaults to the head stored now; pass
   * `threadMarker(thread)` for the head that was actually displayed.
   */
  async markSeen(threadId: string, marker?: ThreadMarker): Promise<ThreadInfo> {
    let seen = marker;
    if (seen === undefined) {
      const thread = await loadConversationThread(this.#store, threadId);
      if (!thread) throw new Error(`Thread ${threadId} not found`);
      seen = threadMarker(thread);
    }
    return this.updateInfo(threadId, { seen });
  }

  /**
   * Remove a thread's metadata record, returning whether one existed.
   */
  async deleteInfo(threadId: string): Promise<boolean> {
    return this.#info.delete(infoKey(threadId));
  }

  async #summarize(thread: ThreadState): Promise<ThreadSummary> {
    const [run, info] = await Promise.all([
      thread.runId !== undefined ? loadAgentRun(this.#store, thread.runId) : null,
      this.loadInfo(thread.threadId),
    ]);
    return { thread, run, info, attention: threadAttention(thread, run, info) };
  }

  /**
   * Load one thread with its metadata, latest run, and attention, or `null`
   * when the thread does not exist.
   */
  async loadSummary(threadId: string): Promise<ThreadSummary | null> {
    const thread = await loadConversationThread(this.#store, threadId);
    return thread ? this.#summarize(thread) : null;
  }

  /**
   * List threads newest first (by `ThreadState.updatedAt`, then id).
   *
   * `archived` selects active (`false`, default), archived (`true`), or `'all'`.
   */
  async listSummaries(opts: { archived?: boolean | 'all' } = {}): Promise<ThreadSummary[]> {
    const archived = opts.archived ?? false;
    const threads = await listConversationThreads(this.#store);
    const summaries = await Promise.all(threads.map((thread) => this.#summarize(thread)));
    return archived === 'all'
      ? summaries
      : summaries.filter((summary) => summary.info.archived === archived);
  }

  /**
   * Fold attention flags across stored threads, optionally filtering by
   * `archived` and excluding one `threadId`.
   */
  async summarizeAttention(
    opts: { archived?: boolean | 'all'; exclude?: string } = {},
  ): Promise<AttentionSummary> {
    const summaries = await this.listSummaries(
      opts.archived !== undefined ? { archived: opts.archived } : {},
    );
    return summarizeAttention(
      summaries,
      opts.exclude !== undefined ? { exclude: opts.exclude } : {},
    );
  }
}

/**
 * Load a thread's metadata, or the defaults (`archived: false`, no title, not
 * seen) when none has been written. Does not check that the thread exists.
 *
 * ```ts no_run
 * const info = await loadThreadInfo(store, 'ticket-42');
 * console.log(info.title ?? 'Untitled', info.archived);
 * ```
 */
export function loadThreadInfo(store: AtomicStore, threadId: string): Promise<ThreadInfo> {
  return new ThreadRegistry(store).loadInfo(threadId);
}

/**
 * Apply `change` to a thread's metadata and return the stored result.
 *
 * The update is a checked read-modify-write that retries on conflict, so
 * concurrent changes to different fields all persist. Throws a `TypeError`
 * for an invalid change and an `Error` when the thread does not exist, which
 * keeps metadata from being written for threads that were never created.
 *
 * ```ts no_run
 * await updateThreadInfo(store, 'ticket-42', { title: 'Loader flake', archived: true });
 * await updateThreadInfo(store, 'ticket-42', { title: null }); // clear the title
 * ```
 */
export function updateThreadInfo(
  store: AtomicStore,
  threadId: string,
  change: ThreadInfoChange,
): Promise<ThreadInfo> {
  return new ThreadRegistry(store).updateInfo(threadId, change);
}

/**
 * Acknowledge a thread's head so a finished or failed run stops asking for
 * attention. `marker` defaults to the head stored now; pass
 * `threadMarker(thread)` for the head that was actually displayed.
 *
 * ```ts no_run
 * await markThreadSeen(store, 'ticket-42');
 * ```
 */
export function markThreadSeen(
  store: AtomicStore,
  threadId: string,
  marker?: ThreadMarker,
): Promise<ThreadInfo> {
  return new ThreadRegistry(store).markSeen(threadId, marker);
}

/**
 * Remove a thread's metadata record, returning whether one existed. Pair with
 * `deleteConversationThread()` when deleting a thread outright.
 *
 * ```ts no_run
 * await deleteConversationThread(store, 'ticket-42');
 * await deleteThreadInfo(store, 'ticket-42');
 * ```
 */
export function deleteThreadInfo(store: AtomicStore, threadId: string): Promise<boolean> {
  return new ThreadRegistry(store).deleteInfo(threadId);
}

/**
 * Load one thread with its metadata, latest run, and attention, or `null`
 * when the thread does not exist.
 *
 * ```ts no_run
 * const summary = await loadThreadSummary(store, 'ticket-42');
 * if (summary?.attention === 'input') console.log(summary.run!.suspendedOn!.reason);
 * ```
 */
export function loadThreadSummary(
  store: AtomicStore,
  threadId: string,
): Promise<ThreadSummary | null> {
  return new ThreadRegistry(store).loadSummary(threadId);
}

/**
 * List threads newest first (by `ThreadState.updatedAt`, then id).
 *
 * `archived` selects which threads to return: `false` (the default) for
 * active threads, `true` for archived ones, or `'all'`. Metadata records
 * whose thread no longer exists are ignored.
 *
 * ```ts no_run
 * const active = await listThreadSummaries(store);
 * const history = await listThreadSummaries(store, { archived: true });
 * ```
 */
export function listThreadSummaries(
  store: AtomicStore,
  opts: { archived?: boolean | 'all' } = {},
): Promise<ThreadSummary[]> {
  return new ThreadRegistry(store).listSummaries(opts);
}
