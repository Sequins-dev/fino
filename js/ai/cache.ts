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
import { VectorIndex } from 'fino:ml/vector';
import { sqliteStore } from 'fino:store';
import type { FileSystem } from 'internal:file/provider';
import { ModelStreamImpl } from 'internal:ai/shared';
import { canonicalKey } from 'internal:value/canonical';
import type {
  Embedder,
  GenerateRequest,
  GenerateResult,
  Model,
  ModelStream,
  StreamEvent,
  Usage,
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
 * with the same TTL as the exact tier. The index is process-local unless
 * `path` is set, in which case its vectors persist in a SQLite `fino:store`
 * at that path. A hit is served only while its record is still in `cache`;
 * a vector whose record expired is dropped from the index on the next lookup
 * that reaches it, so pair a persistent `path` with a durable `cache` to
 * keep hits across restarts. The index width is the embedder's
 * `dimensions`, or the width of the first embedding when that is `0`;
 * embeddings of any other width are ignored.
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
   * TTL applied to stored exact entries and to semantically matched records.
   * A persisted semantic vector outlives its record but stops matching once
   * the record expires.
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
const semanticIndexes = new WeakMap<SemanticCacheOptions, Promise<VectorIndex>>();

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

/**
 * The semantic tier's vector index for `opts`, opened on first use with the
 * width of the first embedding (or `embedder.dimensions` when positive) and
 * persisted in a SQLite store when `path` is set.
 */
function semanticIndex(opts: SemanticCacheOptions, dimensions: number): Promise<VectorIndex> {
  let promise = semanticIndexes.get(opts);
  if (!promise) {
    const width = opts.embedder.dimensions > 0 ? opts.embedder.dimensions : dimensions;
    promise = (async () => {
      if (!opts.path) return new VectorIndex({ dimensions: width, metric: 'cosine' });
      const store = await sqliteStore({
        path: opts.path,
        namespace: 'fino:ai:cache:semantic',
        ...(opts.fs ? { fs: opts.fs } : {}),
      });
      return VectorIndex.open({ dimensions: width, metric: 'cosine', store });
    })();
    semanticIndexes.set(opts, promise);
    promise.catch(() => semanticIndexes.delete(opts));
  }
  return promise;
}

async function embedOne(opts: SemanticCacheOptions, text: string): Promise<Float32Array | null> {
  const [embedding] = await opts.embedder.embed([text]);
  return embedding && embedding.length > 0 ? embedding : null;
}

async function semanticLookup(
  opts: SemanticCacheOptions | undefined,
  req: GenerateRequest,
): Promise<{ record: SemanticRecord; score: number } | null> {
  if (!opts || hasToolContext(req)) return null;
  const embedding = await embedOne(opts, requestText(req));
  if (!embedding) return null;
  const index = await semanticIndex(opts, embedding.length);
  if (embedding.length !== index.dimensions || index.size === 0) return null;
  const matches = index.search(embedding, { limit: 10, minScore: opts.threshold ?? 0.92 });
  for (const match of matches) {
    const record = await opts.cache.get<SemanticRecord>(semanticRecordPrefix + match.id);
    if (record) return { record, score: match.score };
    // The record expired from `cache`; its vector must not match again.
    await index.remove(match.id);
  }
  return null;
}

async function rememberSemantic(
  opts: SemanticCacheOptions | undefined,
  key: string,
  req: GenerateRequest,
  record: CachedRecord,
  ttlMs: number | undefined,
): Promise<void> {
  if (!opts || hasToolContext(req)) return;
  const embedding = await embedOne(opts, record.requestText);
  if (!embedding) return;
  const index = await semanticIndex(opts, embedding.length);
  if (embedding.length !== index.dimensions) return;
  const stored: SemanticRecord = {
    requestText: record.requestText,
    result: record.result,
    events: record.events,
  };
  await opts.cache.set(semanticRecordPrefix + key, stored, ttlMs === undefined ? {} : { ttlMs });
  await index.add(key, embedding);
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
  async function read(
    req: GenerateRequest,
  ): Promise<{ result: GenerateResult; tier: CacheTier; score?: number } | null> {
    if (opts.bypass?.(req)) return null;
    const key = cacheKey(base, req);
    if (key === null) return null;
    const exact = await opts.cache.get<CachedRecord>(key);
    if (exact) return { result: cachedResult(exact, 'exact'), tier: 'exact' };
    const semantic = await semanticLookup(opts.semantic, req);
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
          const semantic = await semanticLookup(opts.semantic, req);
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
