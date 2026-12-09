/**
 * fino:ai/cache — exact and semantic cache wrappers for chat models.
 *
 * `cachedModel()` wraps a provider-neutral `Model` and serves repeated
 * requests from a local cache before calling the underlying provider. Two
 * tiers are checked in order:
 *
 * - **Exact** — always on. The key is the canonical JSON of the model
 *   identity (`id`, `name`, `provider`) plus the request: object keys are
 *   sorted, live handles (`AbortSignal`s, functions) are ignored, values with
 *   `toJSON()` are keyed by its result, and bytes are keyed by content. So
 *   property order and abort signals do not affect matching, while a field
 *   that merely happens to be named `signal` (inside tool arguments, say)
 *   still does. A request holding a value with no stable identity — a `Map`,
 *   a class instance, a non-finite number, a cycle — bypasses the cache
 *   rather than risk colliding with another request.
 * - **Semantic** — opt-in via `semantic`. The user-facing request text
 *   (system prompt plus role-prefixed message text) is embedded, and a prior
 *   result is reused when its similarity score meets the configured
 *   threshold. Lookup is an exact cosine search over a `VectorIndex`
 *   (`fino:ml/vector`), the same index `fino:ai/memory` uses, so a threshold
 *   means cosine similarity whether or not the index is persisted.
 *
 * Both `generate()` and `stream()` are cached. A streamed miss forwards
 * provider events unchanged while recording them; a hit replays an
 * equivalent coalesced stream (one text delta, tool-call event groups, then
 * usage and stop) rather than the original chunk boundaries.
 *
 * ## Caveats
 *
 * Semantic thresholds are domain-specific. Time-sensitive answers should pass
 * a `bypass` predicate, and tool-calling turns bypass semantic hits by default
 * because tool context usually needs exact matching.
 *
 * Cache hits report provider spend as zero and put avoided tokens in
 * `localCacheReadInputTokens` and `localCacheReadOutputTokens`. Every result
 * is stamped with `providerMetadata.finoCache` so callers can observe hit
 * rates: `{ hit: true, tier, score? }` on hits, `{ hit: false, tier: null }`
 * on misses.
 *
 * ```ts no_run
 * import { cache } from 'fino:cache';
 * import { memoryStore } from 'fino:store';
 * import { cachedModel } from 'fino:ai/cache';
 * import { openai } from 'fino:ai/model';
 *
 * const base = openai({ model: 'gpt-4o' });
 * const model = cachedModel(base, { cache: cache(memoryStore()), ttlMs: 60_000 });
 * const result = await model.generate({ messages: [{ role: 'user', content: 'hello' }] });
 * ```
 */
import type { Cache } from 'fino:cache';
import { Database } from 'fino:database/sqlite';
import { VectorIndex, type VectorIndexSnapshot } from 'fino:ml/vector';
import { sqliteStore } from 'fino:store';
import { runtimeTopic } from 'internal:diagnostics';
import { SerialExecutor } from 'internal:serial-executor';
import type { FileSystem } from 'internal:file/provider';
import { ModelStreamImpl } from 'internal:ai/shared';
import { canonicalKey } from 'internal:value/canonical';
import {
  embedAll,
  type Embedder,
  type GenerateRequest,
  type GenerateResult,
  type Model,
  type ModelStream,
  type StreamEvent,
  type Usage,
} from 'fino:ai/model';

/**
 * Semantic cache configuration for `cachedModel()`.
 *
 * The semantic tier only runs when the exact tier misses, and it is skipped
 * entirely — for both lookup and writes — on requests with tool context
 * (declared `tools`, or `tool_use`/`tool_result` message parts).
 *
 * Embeddings go into a cosine `VectorIndex` from `fino:ml/vector`, one per
 * options object, and the result each one points at is stored in `cache`
 * with the same TTL as the exact tier.
 *
 * **Persistence.** Without `path`, the index is saved as one snapshot value
 * in `cache` after every change, so a durable `cache` keeps semantic hits
 * across restarts. With `path`, each vector is its own row in a SQLite
 * `fino:store` at that path. Either way, the index loads once per options
 * object: a cache must have a single writer, and two processes (or two
 * options objects) sharing one `cache` or `path` do not see each other's
 * new entries until they restart. Data written by older Fino versions (the
 * `__fino_ai_semantic_index__` cache value) is migrated on first use, and
 * the old `fino_ai_cache_semantic` tables at `path` are dropped.
 *
 * **Bounds.** Each vector expires with its record (`ttlMs`); expired vectors
 * are pruned on the next write and never match. At most `maxEntries`
 * (default 1000) vectors are kept, evicting the oldest. Every vector stays in
 * memory: about `dimensions × 4` bytes each, so the default cap with a
 * 1536-wide embedder is roughly 6 MiB, and a snapshot of that size is
 * rewritten to `cache` on each change when `path` is unset.
 *
 * **Failures.** The semantic tier never fails a request. An embedder error,
 * a non-finite embedding, or a store error turns a lookup into a miss and
 * skips the write; each skip is published on the
 * `otel:runtime:ai:semantic_cache:skip` topic. The index width is the
 * embedder's `dimensions`, or the width of the first embedding when that is
 * `0`. Stored vectors of another width (after an embedder change) are
 * dropped, and embeddings of another width are ignored.
 *
 * ```ts no_run
 * import { cache } from 'fino:cache';
 * import { memoryStore } from 'fino:store';
 * import { cachedModel } from 'fino:ai/cache';
 * import { openai } from 'fino:ai/model';
 *
 * const embedder = openai({ model: 'gpt-4o' });
 * const model = cachedModel(openai({ model: 'gpt-4o' }), {
 *   cache: cache(memoryStore()),
 *   semantic: {
 *     cache: cache(memoryStore()),
 *     embedder,
 *     threshold: 0.9,
 *     path: './semantic-cache.db',
 *   },
 * });
 * ```
 */
export interface SemanticCacheOptions {
  /** Cache holding semantically matched results, keyed by their exact key. */
  cache: Cache;
  /** Embedding model used to compare request text. */
  embedder: Embedder;
  /** Minimum similarity score for a semantic hit. Defaults to `0.92`. */
  threshold?: number;
  /** Optional SQLite database path that persists the semantic vector index. */
  path?: string;
  /** Optional filesystem provider for the semantic SQLite store. */
  fs?: FileSystem;
  /**
   * Most vectors the semantic tier keeps; the oldest are evicted first.
   * An integer of at least 1; defaults to 1000.
   */
  maxEntries?: number;
  /**
   * Time source for semantic vector expiry. Defaults to `Date.now`; pass the
   * same clock as `cache` so vectors and records expire together.
   */
  clock?: { now(): number };
}

/**
 * Options for `cachedModel()`.
 *
 * Only `cache` is required; it backs the always-on exact tier. Add `semantic`
 * for similarity-based reuse and `bypass` to exempt requests that must always
 * reach the provider (time-sensitive prompts, per-user answers, and so on).
 *
 * ```ts no_run
 * import { cache } from 'fino:cache';
 * import { memoryStore } from 'fino:store';
 * import { cachedModel } from 'fino:ai/cache';
 * import { openai } from 'fino:ai/model';
 *
 * const model = cachedModel(openai({ model: 'gpt-4o' }), {
 *   cache: cache(memoryStore()),
 *   ttlMs: 5 * 60_000,
 *   bypass: (req) => req.messages.some(
 *     (m) => typeof m.content === 'string' && m.content.includes('today'),
 *   ),
 * });
 * ```
 */
export interface CachedModelOptions {
  /** Exact cache backend. */
  cache: Cache;
  /**
   * TTL applied to stored exact entries, to semantically matched records, and
   * to the semantic vectors that point at them.
   */
  ttlMs?: number;
  /** Optional semantic tier. */
  semantic?: SemanticCacheOptions;
  /**
   * Return true to bypass all cache lookup and writes for a request. Bypassed
   * requests always hit the provider and are never stored.
   */
  bypass?: (req: GenerateRequest) => boolean;
}

type CacheTier = 'exact' | 'semantic';

type CachedRecord = {
  result: GenerateResult;
  events: StreamEvent[];
  requestText: string;
  embedding?: number[];
};

type SemanticRecord = {
  requestText: string;
  result: GenerateResult;
  events: StreamEvent[];
};

const semanticRecordPrefix = '__fino_ai_semantic__:';

function modelIdentity(model: Model): Record<string, unknown> {
  return {
    id: model.id,
    name: model.name,
    provider: model.provider,
  };
}

/**
 * Exact-tier key for `req` against `model`, or `null` when the request holds a
 * value with no stable identity (a `Map`, a class instance, a cycle), in which
 * case the request bypasses the cache rather than risk a collision.
 */
function cacheKey(model: Model, req: GenerateRequest): string | null {
  try {
    return `model:${canonicalKey({ model: modelIdentity(model), req })}`;
  } catch (error) {
    if (error instanceof TypeError) return null;
    throw error;
  }
}

/** Text for an arbitrary structured part; falls back to JSON for non-plain data. */
function partText(value: unknown): string {
  try {
    return canonicalKey(value);
  } catch {
    return JSON.stringify(value) ?? '';
  }
}

/**
 * The text a semantic lookup compares. Reasoning is left out: it is the
 * model's private working, often signed or redacted, and says nothing about
 * what was asked.
 */
function contentText(content: GenerateRequest['messages'][number]['content']): string {
  if (typeof content === 'string') return content;
  return content
    .filter((part) => part.type !== 'reasoning')
    .map((part) => {
      if (part.type === 'text') return part.text;
      if (part.type === 'tool_result')
        return typeof part.content === 'string' ? part.content : partText(part.content);
      return partText(part);
    })
    .join('\n');
}

function requestText(req: GenerateRequest): string {
  const system =
    req.system === undefined
      ? ''
      : typeof req.system === 'string'
        ? req.system
        : contentText(req.system as never);
  return [
    system,
    ...req.messages.map((message) => `${message.role}: ${contentText(message.content)}`),
  ]
    .filter(Boolean)
    .join('\n');
}

function hasToolContext(req: GenerateRequest): boolean {
  if (req.tools && req.tools.length > 0) return true;
  for (const message of req.messages) {
    if (
      Array.isArray(message.content) &&
      message.content.some((part) => part.type === 'tool_result' || part.type === 'tool_use')
    )
      return true;
  }
  return false;
}

function savedUsage(usage: Usage): Usage {
  return {
    inputTokens: 0,
    outputTokens: 0,
    ...(usage.inputTokens ? { localCacheReadInputTokens: usage.inputTokens } : {}),
    ...(usage.outputTokens ? { localCacheReadOutputTokens: usage.outputTokens } : {}),
  };
}

function cachedResult(
  record: CachedRecord | SemanticRecord,
  tier: CacheTier,
  score?: number,
): GenerateResult {
  return {
    ...record.result,
    usage: savedUsage(record.result.usage),
    providerMetadata: {
      ...(record.result.providerMetadata ?? {}),
      finoCache: score === undefined ? { hit: true, tier } : { hit: true, tier, score },
    },
  };
}

function cachedEvents(
  record: CachedRecord | SemanticRecord,
  tier: CacheTier,
  score?: number,
): StreamEvent[] {
  const result = cachedResult(record, tier, score);
  const out: StreamEvent[] = [];
  // Replay parts at distinct indexes in their original order so the
  // reassembled result keeps reasoning, text, and tool calls interleaved.
  const parts = result.content ?? [
    ...(result.reasoning ?? []),
    ...(result.text ? [{ type: 'text' as const, text: result.text }] : []),
    ...result.toolCalls.map((call) => ({ type: 'tool_use' as const, ...call })),
  ];
  for (const [index, part] of parts.entries()) {
    if (part.type === 'text') {
      out.push({ type: 'text_delta', index, text: part.text });
    } else if (part.type === 'tool_use') {
      out.push({ type: 'tool_call_start', index, id: part.id, name: part.name });
      out.push({ type: 'tool_call_delta', index, json: JSON.stringify(part.args) });
      out.push({ type: 'tool_call_end', index });
    } else {
      if (part.text) out.push({ type: 'reasoning_delta', index, text: part.text });
      if (part.signature != null || part.redactedData != null) {
        out.push({
          type: 'reasoning_end',
          index,
          ...(part.signature != null ? { signature: part.signature } : {}),
          ...(part.redactedData != null ? { redactedData: part.redactedData } : {}),
        });
      }
    }
  }
  out.push({ type: 'usage', usage: result.usage });
  out.push({ type: 'stop', reason: result.stopReason });
  return out;
}

function streamFromEvents(events: StreamEvent[]): ModelStream {
  async function* gen() {
    yield* events;
  }
  return new ModelStreamImpl(gen());
}

type SemanticMeta = { at: number; expiresAt?: number };

type LegacySemanticEntry = {
  key?: unknown;
  requestText?: unknown;
  embedding?: unknown;
  result?: unknown;
  events?: unknown;
};

interface SemanticState {
  index: VectorIndex<SemanticMeta>;
  /** Persist the index after a mutation; a no-op for a `path` store. */
  persist(): Promise<void>;
}

/** Per-process limit on vectors the semantic tier keeps. */
const DEFAULT_SEMANTIC_MAX_ENTRIES = 1000;
const semanticSnapshotKey = '__fino_ai_semantic_index_v2__';
/** The pre-`VectorIndex` semantic index: one array value in `cache`. */
const legacySemanticIndexKey = '__fino_ai_semantic_index__';
const semanticStates = new WeakMap<SemanticCacheOptions, Promise<SemanticState>>();
const semanticSkips = runtimeTopic<{ reason: string; key?: string; error?: unknown }>(
  'ai',
  'semantic_cache',
  'skip',
);

function reportSkip(reason: string, key?: string, error?: unknown): void {
  if (!semanticSkips.hasSubscribers) return;
  semanticSkips.publish({
    reason,
    ...(key !== undefined ? { key } : {}),
    ...(error !== undefined ? { error } : {}),
  });
}

function finite(vector: ArrayLike<number>): boolean {
  for (let i = 0; i < vector.length; i++) if (!Number.isFinite(vector[i])) return false;
  return true;
}

/** Drop the sqlite-vec tables the semantic tier used before `VectorIndex`. */
async function dropLegacyTables(opts: SemanticCacheOptions): Promise<void> {
  let db: Database | null = null;
  try {
    db = await Database.open(opts.path!, opts.fs ? { fs: opts.fs } : {});
    for (const table of ['fino_ai_cache_semantic_vec', 'fino_ai_cache_semantic']) {
      try {
        await db.exec(`DROP TABLE IF EXISTS ${table}`);
      } catch (error) {
        // A vec0 table cannot be dropped without the sqlite-vec extension.
        reportSkip('legacy-table', table, error);
      }
    }
  } finally {
    await db?.close();
  }
}

/**
 * Move entries from the legacy single-value index in `cache` into `index`
 * and the per-key records, then delete the legacy value.
 */
async function migrateLegacy(
  opts: SemanticCacheOptions,
  index: VectorIndex<SemanticMeta>,
  ttlMs: number | undefined,
): Promise<boolean> {
  const legacy = await opts.cache.get<LegacySemanticEntry[]>(legacySemanticIndexKey);
  if (legacy === null) return false;
  const now = (opts.clock ?? Date).now();
  for (const item of Array.isArray(legacy) ? legacy : []) {
    const embedding = item?.embedding;
    if (
      typeof item?.key !== 'string' ||
      typeof item.requestText !== 'string' ||
      !Array.isArray(embedding) ||
      embedding.length !== index.dimensions ||
      !finite(embedding as number[])
    ) {
      reportSkip('legacy-entry', typeof item?.key === 'string' ? item.key : undefined);
      continue;
    }
    const record: SemanticRecord = {
      requestText: item.requestText,
      result: item.result as GenerateResult,
      events: Array.isArray(item.events) ? (item.events as StreamEvent[]) : [],
    };
    await opts.cache.set(
      semanticRecordPrefix + item.key,
      record,
      ttlMs === undefined ? {} : { ttlMs },
    );
    await index.add(item.key, embedding as number[], {
      at: now,
      ...(ttlMs !== undefined ? { expiresAt: now + ttlMs } : {}),
    });
  }
  await opts.cache.delete(legacySemanticIndexKey);
  return true;
}

/**
 * The semantic tier's state for `opts`, opened on first use. The width is
 * `embedder.dimensions` when positive, else the first embedding's width.
 * With `path` the vectors live in a SQLite store at that path; without it
 * they are kept as one snapshot value in `cache`, so a durable `cache`
 * keeps semantic hits across restarts either way. Stored vectors of another
 * width (an embedder change) are dropped, since this is only a cache.
 */
function semanticState(
  opts: SemanticCacheOptions,
  width: number,
  ttlMs: number | undefined,
): Promise<SemanticState> {
  let promise = semanticStates.get(opts);
  if (promise) return promise;
  const dimensions = opts.embedder.dimensions > 0 ? opts.embedder.dimensions : width;
  promise = (async (): Promise<SemanticState> => {
    let state: SemanticState;
    if (opts.path) {
      await dropLegacyTables(opts);
      const store = await sqliteStore({
        path: opts.path,
        namespace: 'fino:ai:cache:semantic',
        ...(opts.fs ? { fs: opts.fs } : {}),
      });
      const dropped: string[] = [];
      const index = await VectorIndex.open<SemanticMeta>({
        dimensions,
        metric: 'cosine',
        store,
        onInvalid: (key, error) => {
          dropped.push(key);
          reportSkip('invalid-vector', key, error);
        },
      });
      // A record whose vector is gone can never be found again.
      for (const key of dropped) await opts.cache.delete(semanticRecordPrefix + key);
      state = { index, persist: () => Promise.resolve() };
    } else {
      let index: VectorIndex<SemanticMeta> | null = null;
      const snapshot = await opts.cache.get<VectorIndexSnapshot>(semanticSnapshotKey);
      if (snapshot !== null) {
        try {
          index = VectorIndex.fromSnapshot<SemanticMeta>(snapshot);
          if (index.dimensions !== dimensions || index.metric !== 'cosine') {
            reportSkip('invalid-snapshot');
            // Their vectors are dropped, so the records can never match again.
            for (const entry of index.list()) {
              await opts.cache.delete(semanticRecordPrefix + entry.id);
            }
            index = null;
          }
        } catch (error) {
          reportSkip('invalid-snapshot', undefined, error);
        }
      }
      const live = index ?? new VectorIndex<SemanticMeta>({ dimensions, metric: 'cosine' });
      const writes = new SerialExecutor();
      state = {
        index: live,
        persist: () => writes.run(() => opts.cache.set(semanticSnapshotKey, live.snapshot())),
      };
    }
    if (await migrateLegacy(opts, state.index, ttlMs)) await state.persist();
    return state;
  })();
  semanticStates.set(opts, promise);
  promise.catch(() => semanticStates.delete(opts));
  return promise;
}

async function embedOne(
  opts: SemanticCacheOptions,
  text: string,
  signal: AbortSignal | undefined,
): Promise<Float32Array | null> {
  const [embedding] = await embedAll(opts.embedder, [text], signal ? { signal } : {});
  if (!embedding || embedding.length === 0) return null;
  if (!finite(embedding)) {
    reportSkip('non-finite-embedding');
    return null;
  }
  return embedding;
}

function expired(meta: SemanticMeta | undefined, now: number): boolean {
  return meta?.expiresAt !== undefined && meta.expiresAt <= now;
}

async function semanticLookup(
  opts: SemanticCacheOptions | undefined,
  req: GenerateRequest,
  ttlMs: number | undefined,
): Promise<{ record: SemanticRecord; score: number } | null> {
  if (!opts || hasToolContext(req)) return null;
  try {
    const embedding = await embedOne(opts, requestText(req), req.signal);
    if (!embedding) return null;
    const state = await semanticState(opts, embedding.length, ttlMs);
    const index = state.index;
    if (embedding.length !== index.dimensions || index.size === 0) return null;
    const matches = index.search(embedding, { limit: 10, minScore: opts.threshold ?? 0.92 });
    const now = (opts.clock ?? Date).now();
    let removed = false;
    try {
      for (const match of matches) {
        const record = expired(match.metadata, now)
          ? null
          : await opts.cache.get<SemanticRecord>(semanticRecordPrefix + match.id);
        if (record) return { record, score: match.score };
        // The record expired from `cache`; its vector must not match again.
        removed = (await index.remove(match.id)) || removed;
      }
    } finally {
      if (removed) await state.persist();
    }
    return null;
  } catch (error) {
    // The semantic tier is an optimization; a failure is a miss.
    if (req.signal?.aborted) throw error;
    reportSkip('lookup-failed', undefined, error);
    return null;
  }
}

async function rememberSemantic(
  opts: SemanticCacheOptions | undefined,
  key: string,
  req: GenerateRequest,
  record: CachedRecord,
  ttlMs: number | undefined,
): Promise<void> {
  if (!opts || hasToolContext(req)) return;
  try {
    const embedding = await embedOne(opts, record.requestText, req.signal);
    if (!embedding) return;
    const state = await semanticState(opts, embedding.length, ttlMs);
    const index = state.index;
    if (embedding.length !== index.dimensions) {
      reportSkip('width-mismatch', key);
      return;
    }
    const now = (opts.clock ?? Date).now();
    // Prune expired vectors, then evict the oldest to stay under the cap.
    const entries = index.list();
    for (const entry of entries) {
      if (!expired(entry.metadata, now)) continue;
      await index.remove(entry.id);
      await opts.cache.delete(semanticRecordPrefix + entry.id);
    }
    const max = opts.maxEntries ?? DEFAULT_SEMANTIC_MAX_ENTRIES;
    const live = index
      .list()
      .filter((entry) => entry.id !== key)
      .sort((a, b) => (a.metadata?.at ?? 0) - (b.metadata?.at ?? 0));
    for (let i = 0; i < live.length - (max - 1); i++) {
      await index.remove(live[i]!.id);
      await opts.cache.delete(semanticRecordPrefix + live[i]!.id);
    }
    const stored: SemanticRecord = {
      requestText: record.requestText,
      result: record.result,
      events: record.events,
    };
    await opts.cache.set(semanticRecordPrefix + key, stored, ttlMs === undefined ? {} : { ttlMs });
    await index.add(key, embedding, {
      at: now,
      ...(ttlMs !== undefined ? { expiresAt: now + ttlMs } : {}),
    });
    await state.persist();
  } catch (error) {
    // The provider was already paid; caching must never fail the request.
    reportSkip('remember-failed', key, error);
  }
}

function withCacheMetadata(result: GenerateResult, hit: boolean): GenerateResult {
  return {
    ...result,
    providerMetadata: {
      ...(result.providerMetadata ?? {}),
      finoCache: { hit, tier: null },
    },
  };
}

/**
 * Wrap a chat model with exact and optional semantic local caching.
 *
 * The returned model preserves the identity of `base` (`id`, `name`,
 * `provider`, `capabilities`) and caches both `generate()` and `stream()`.
 * Each request first checks the exact tier, then the semantic tier when
 * configured; a hit returns the stored result with usage zeroed and avoided
 * tokens reported as `localCacheReadInputTokens` /
 * `localCacheReadOutputTokens`. On a miss the provider result is stored and
 * returned stamped with `providerMetadata.finoCache = { hit: false, tier:
 * null }`, so the same conversation replayed later — even with request
 * properties in a different order — is served locally.
 *
 * Streamed hits replay a coalesced event stream synthesized from the cached
 * result: a single text delta, start/delta/end groups per tool call, then
 * usage and stop events. Streamed misses forward the provider's events
 * unmodified while recording the final result for future hits.
 *
 * Because the cache key includes the model identity, wrappers around
 * different models can safely share one `Cache` instance.
 *
 * ```ts no_run
 * import { cache } from 'fino:cache';
 * import { memoryStore } from 'fino:store';
 * import { cachedModel } from 'fino:ai/cache';
 * import { openai } from 'fino:ai/model';
 *
 * const model = cachedModel(openai({ model: 'gpt-4o' }), {
 *   cache: cache(memoryStore()),
 *   ttlMs: 60_000,
 * });
 *
 * const req = { messages: [{ role: 'user' as const, content: 'What is TAP output?' }] };
 * const first = await model.generate(req);   // calls the provider
 * const second = await model.generate(req);  // served locally
 * console.log(second.providerMetadata?.finoCache); // { hit: true, tier: 'exact' }
 * console.log(second.usage.localCacheReadOutputTokens); // tokens avoided
 * ```
 */
export function cachedModel(base: Model, opts: CachedModelOptions): Model {
  const maxEntries = opts.semantic?.maxEntries;
  if (maxEntries !== undefined && !(Number.isInteger(maxEntries) && maxEntries >= 1)) {
    throw new RangeError('cachedModel: semantic.maxEntries must be an integer of at least 1');
  }
  async function read(
    req: GenerateRequest,
  ): Promise<{ result: GenerateResult; tier: CacheTier; score?: number } | null> {
    if (opts.bypass?.(req)) return null;
    const key = cacheKey(base, req);
    if (key === null) return null;
    const exact = await opts.cache.get<CachedRecord>(key);
    if (exact) return { result: cachedResult(exact, 'exact'), tier: 'exact' };
    const semantic = await semanticLookup(opts.semantic, req, opts.ttlMs);
    if (semantic)
      return {
        result: cachedResult(semantic.record, 'semantic', semantic.score),
        tier: 'semantic',
        score: semantic.score,
      };
    return null;
  }

  async function write(
    req: GenerateRequest,
    result: GenerateResult,
    events: StreamEvent[],
  ): Promise<void> {
    if (opts.bypass?.(req)) return;
    const key = cacheKey(base, req);
    if (key === null) return;
    const record: CachedRecord = {
      result,
      events,
      requestText: requestText(req),
    };
    await opts.cache.set(key, record, { ttlMs: opts.ttlMs });
    await rememberSemantic(opts.semantic, key, req, record, opts.ttlMs);
  }

  return {
    id: base.id,
    name: base.name,
    provider: base.provider,
    capabilities: base.capabilities,
    async generate(req: GenerateRequest): Promise<GenerateResult> {
      const hit = await read(req);
      if (hit) return hit.result;
      const result = await base.generate(req);
      const stored = withCacheMetadata(result, false);
      await write(
        req,
        stored,
        cachedEvents({ result: stored, events: [], requestText: requestText(req) }, 'exact'),
      );
      return stored;
    },
    stream(req: GenerateRequest): ModelStream {
      async function* gen() {
        const key = opts.bypass?.(req) ? null : cacheKey(base, req);
        if (key !== null) {
          const exact = await opts.cache.get<CachedRecord>(key);
          if (exact) {
            yield* cachedEvents(exact, 'exact');
            return;
          }
          const semantic = await semanticLookup(opts.semantic, req, opts.ttlMs);
          if (semantic) {
            yield* cachedEvents(semantic.record, 'semantic', semantic.score);
            return;
          }
        }
        const events: StreamEvent[] = [];
        for await (const event of base.stream(req)) {
          events.push(event);
          yield event;
        }
        const result = await streamFromEvents(events).result();
        await write(req, withCacheMetadata(result, false), events);
      }
      return new ModelStreamImpl(gen());
    },
  };
}
