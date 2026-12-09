/**
 * Tests for fino:ai/cache — exact and semantic model cache wrappers.
 */
import { describe, it } from 'fino:test/test';
import { cache } from 'fino:cache';
import { memoryStore } from 'fino:store';
import { cachedModel } from 'fino:ai/cache';
import { Database } from 'fino:database/sqlite';
import { ModelStreamImpl } from 'internal:ai/shared';
import type {
  EmbeddingModel,
  GenerateRequest,
  GenerateResult,
  Model,
  ModelStream,
  StreamEvent,
} from 'fino:ai/model';

function streamFrom(events: StreamEvent[]): ModelStream {
  async function* gen() {
    yield* events;
  }
  return new ModelStreamImpl(gen());
}

function fakeModel(): Model & { calls: number } {
  return {
    id: 'fake-chat',
    name: 'fake-chat',
    provider: 'test',
    calls: 0,
    stream(req: GenerateRequest): ModelStream {
      this.calls++;
      const text = `answer:${req.messages.map((m) => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))).join('|')}`;
      return streamFrom([
        { type: 'text_delta', index: 0, text },
        { type: 'usage', usage: { inputTokens: 10, outputTokens: 4 } },
        { type: 'stop', reason: 'end_turn' },
      ]);
    },
    async generate(req: GenerateRequest): Promise<GenerateResult> {
      return this.stream(req).result();
    },
  };
}

function fakeEmbedder(): EmbeddingModel {
  return {
    id: 'fake-embed',
    name: 'fake-embed',
    provider: 'test',
    dimensions: 2,
    async embed(texts: string[]): Promise<Float32Array[]> {
      return texts.map((text) => {
        if (/refund|return/i.test(text)) return new Float32Array([1, 0]);
        return new Float32Array([0, 1]);
      });
    },
  };
}

describe('fino:ai/cache', () => {
  it('exact cache prevents repeated generate calls and reports avoided tokens', async (t) => {
    const base = fakeModel();
    const model = cachedModel(base, { cache: cache(memoryStore()) });
    const req = { messages: [{ role: 'user' as const, content: 'hello' }] };
    const first = await model.generate(req);
    const second = await model.generate({
      messages: [{ content: 'hello', role: 'user' as const }],
    });
    t.equal(base.calls, 1, 'second generate was served from cache');
    t.equal(first.text, second.text);
    t.deepEqual(second.usage, {
      inputTokens: 0,
      outputTokens: 0,
      localCacheReadInputTokens: 10,
      localCacheReadOutputTokens: 4,
    });
    t.deepEqual(second.providerMetadata?.finoCache, { hit: true, tier: 'exact' });
  });

  it('stream cache hits replay cached events', async (t) => {
    const base = fakeModel();
    const model = cachedModel(base, { cache: cache(memoryStore()) });
    const req = { messages: [{ role: 'user' as const, content: 'stream me' }] };
    const first = await model.stream(req).result();
    const events: StreamEvent[] = [];
    for await (const event of model.stream(req)) events.push(event);
    const second = await model.stream(req).result();
    t.equal(base.calls, 1, 'stream replay did not call base model');
    t.equal(first.text, second.text);
    t.ok(
      events.some(
        (event) => event.type === 'usage' && event.usage.localCacheReadOutputTokens === 4,
      ),
      'replayed usage reports saved output tokens',
    );
  });

  it('semantic cache serves similar requests and bypasses tool requests', async (t) => {
    const base = fakeModel();
    const model = cachedModel(base, {
      cache: cache(memoryStore()),
      semantic: {
        cache: cache(memoryStore()),
        embedder: fakeEmbedder(),
        threshold: 0.9,
      },
    });
    const first = await model.generate({
      messages: [{ role: 'user', content: 'What is the refund policy?' }],
    });
    const second = await model.generate({
      messages: [{ role: 'user', content: 'Can I return this?' }],
    });
    t.equal(base.calls, 1, 'semantic hit avoided base model');
    t.equal(second.text, first.text);
    t.equal((second.providerMetadata?.finoCache as Record<string, unknown>).tier, 'semantic');
    const toolReq: GenerateRequest = {
      messages: [{ role: 'user', content: 'Can I return this?' }],
      tools: [{ name: 'lookup', description: 'lookup', parameters: { type: 'object' } }],
    };
    await model.generate(toolReq);
    t.equal(base.calls, 2, 'tool request bypassed semantic cache');
  });
});

describe('fino:ai/cache semantic text', () => {
  it('leaves reasoning out of the text a semantic lookup embeds', async (t) => {
    const embedded: string[] = [];
    const embedder = fakeEmbedder();
    const recording: EmbeddingModel = {
      ...embedder,
      embed: (texts: string[]) => {
        embedded.push(...texts);
        return embedder.embed(texts);
      },
    };
    const model = cachedModel(fakeModel(), {
      cache: cache(memoryStore()),
      semantic: { cache: cache(memoryStore()), embedder: recording, threshold: 0.9 },
    });
    await model.generate({
      messages: [
        { role: 'user', content: 'What is the refund policy?' },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'PRIVATE-WORKING', signature: 'SIGNED-BLOB' },
            { type: 'text', text: 'Thirty days.' },
          ],
        },
        { role: 'user', content: 'And for sale items?' },
      ],
    });
    t.ok(embedded.length > 0, 'the semantic tier embedded the request');
    for (const text of embedded) {
      t.equal(/PRIVATE-WORKING|SIGNED-BLOB/.test(text), false, text);
      t.ok(text.includes('Thirty days.'), 'visible text is still compared');
    }
  });
});

describe('fino:ai/cache exact keys', () => {
  function recordingModel(): Model & { requests: GenerateRequest[] } {
    const model = fakeModel() as Model & { requests: GenerateRequest[]; calls: number };
    model.requests = [];
    const stream = model.stream.bind(model);
    model.stream = (req) => {
      model.requests.push(req);
      return stream(req);
    };
    return model;
  }

  it('ignores signals and key order but keeps fields that are merely named signal', async (t) => {
    const base = recordingModel();
    const model = cachedModel(base, { cache: cache(memoryStore()) });
    const messages = [{ role: 'user' as const, content: 'hi' }];
    await model.generate({
      messages,
      maxTokens: 5,
      temperature: 0,
      signal: new AbortController().signal,
    });
    await model.generate({ temperature: 0, messages, maxTokens: 5 });
    t.equal(base.requests.length, 1, 'signal and property order do not affect the key');
    const tool = (signal: string) => ({
      name: 'watch',
      description: 'watch a signal',
      parameters: { type: 'object', properties: { signal: { const: signal } } },
    });
    await model.generate({ messages, tools: [tool('SIGTERM')] });
    await model.generate({ messages, tools: [tool('SIGINT')] });
    t.equal(base.requests.length, 3, 'a nested "signal" field is part of the identity');
  });

  it('keys bytes by content and toJSON values by their JSON form', async (t) => {
    const base = recordingModel();
    const model = cachedModel(base, { cache: cache(memoryStore()) });
    const messages = [{ role: 'user' as const, content: 'hi' }];
    const options = (bytes: Uint8Array, at: Date) => ({ test: { bytes, at } });
    await model.generate({
      messages,
      providerOptions: options(new Uint8Array([1, 2]), new Date(0)),
    });
    await model.generate({
      messages,
      providerOptions: options(new Uint8Array([1, 2]), new Date(0)),
    });
    t.equal(base.requests.length, 1);
    await model.generate({
      messages,
      providerOptions: options(new Uint8Array([1, 3]), new Date(0)),
    });
    await model.generate({
      messages,
      providerOptions: options(new Uint8Array([1, 2]), new Date(1)),
    });
    t.equal(base.requests.length, 3, 'different bytes or dates are different requests');
  });

  it('bypasses requests holding values with no stable identity instead of colliding', async (t) => {
    const base = recordingModel();
    const model = cachedModel(base, { cache: cache(memoryStore()) });
    const messages = [{ role: 'user' as const, content: 'hi' }];
    // The old key serialized every Map as {}, so these two collided.
    const first = await model.generate({
      messages,
      providerOptions: { test: new Map([['a', 1]]) },
    });
    const second = await model.generate({
      messages,
      providerOptions: { test: new Map([['a', 2]]) },
    });
    t.equal(base.requests.length, 2);
    t.deepEqual(first.providerMetadata?.finoCache, { hit: false, tier: null });
    t.deepEqual(second.providerMetadata?.finoCache, { hit: false, tier: null });
    await model.generate({ messages, temperature: NaN });
    await model.generate({ messages, temperature: NaN });
    t.equal(base.requests.length, 4, 'non-finite numbers are uncacheable');
  });

  it('replays cached tool calls as valid JSON with every argument', async (t) => {
    let calls = 0;
    const base: Model = {
      id: 'tools',
      name: 'tools',
      provider: 'test',
      stream() {
        calls++;
        return streamFrom([
          { type: 'tool_call_start', index: 0, id: 'c1', name: 'watch' },
          { type: 'tool_call_delta', index: 0, json: '{"signal":"SIGTERM","pid":7}' },
          { type: 'tool_call_end', index: 0 },
          { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
          { type: 'stop', reason: 'tool_use' },
        ]);
      },
      async generate(req) {
        return this.stream(req).result();
      },
    };
    const model = cachedModel(base, { cache: cache(memoryStore()) });
    const req = { messages: [{ role: 'user' as const, content: 'stop it' }] };
    await model.generate(req);
    const deltas: string[] = [];
    for await (const event of model.stream(req))
      if (event.type === 'tool_call_delta') deltas.push(event.json);
    t.equal(calls, 1, 'second call is a cache hit');
    t.deepEqual(
      deltas.map((json) => JSON.parse(json)),
      [{ signal: 'SIGTERM', pid: 7 }],
    );
  });
});

describe('fino:ai/cache semantic index', () => {
  function vectorEmbedder(vectors: Record<string, number[]>, dimensions = 2): EmbeddingModel {
    return {
      id: 'vectors',
      name: 'vectors',
      provider: 'test',
      dimensions,
      async embed(texts: string[]) {
        return texts.map((text) => {
          const key = Object.keys(vectors).find((word) => text.includes(word));
          return new Float32Array(key ? vectors[key]! : [0, 1]);
        });
      },
    };
  }
  const ask = (content: string) => ({ messages: [{ role: 'user' as const, content }] });

  it('scores persisted lookups by cosine similarity, like in-memory ones', async (t) => {
    // cos([1,0],[3,4]) = 0.6 while the old sqlite-vec score was 1/(1+L2) ≈ 0.26.
    const embedder = vectorEmbedder({ alpha: [1, 0], beta: [3, 4] });
    const path = `/tmp/fino-ai-cache-semantic-${Math.floor(Math.random() * 1e9)}.db`;
    for (const persisted of [false, true]) {
      const base = fakeModel();
      const model = cachedModel(base, {
        cache: cache(memoryStore()),
        semantic: {
          cache: cache(memoryStore()),
          embedder,
          threshold: 0.55,
          ...(persisted ? { path: `${path}.${Date.now()}` } : {}),
        },
      });
      await model.generate(ask('alpha'));
      const hit = await model.generate(ask('beta'));
      t.equal(base.calls, 1, `${persisted ? 'persisted' : 'memory'} index hits at cosine 0.6`);
      t.ok(Math.abs((hit.providerMetadata?.finoCache as { score: number }).score - 0.6) < 1e-6);
    }
  });

  it('stops matching a vector once its record expires from the semantic cache', async (t) => {
    let now = 0;
    const clock = { now: () => now };
    const base = fakeModel();
    const model = cachedModel(base, {
      cache: cache(memoryStore({ clock }), { clock }),
      ttlMs: 100,
      semantic: { cache: cache(memoryStore({ clock }), { clock }), embedder: fakeEmbedder() },
    });
    await model.generate(ask('refund please'));
    await model.generate(ask('I want a refund now'));
    t.equal(base.calls, 1, 'semantic hit while fresh');
    now = 1_000;
    const miss = await model.generate(ask('return my refund'));
    t.equal(base.calls, 2, 'expired record is not served');
    t.deepEqual(miss.providerMetadata?.finoCache, { hit: false, tier: null });
  });

  it('persists the vector index at path across cachedModel instances', async (t) => {
    const path = `/tmp/fino-ai-cache-semantic-${Math.floor(Math.random() * 1e9)}.db`;
    const records = cache(memoryStore());
    const make = (base: Model) =>
      cachedModel(base, {
        cache: cache(memoryStore()),
        semantic: { cache: records, embedder: fakeEmbedder(), path },
      });
    const first = fakeModel();
    await make(first).generate(ask('refund please'));
    const second = fakeModel();
    const hit = await make(second).generate(ask('return it'));
    t.equal(second.calls, 0, 'a new instance finds the persisted vector');
    t.equal((hit.providerMetadata?.finoCache as { tier: string }).tier, 'semantic');
  });

  it('never serves a hit for a non-finite query embedding', async (t) => {
    let poison = false;
    const embedder: EmbeddingModel = {
      ...vectorEmbedder({}),
      async embed(texts: string[]) {
        return texts.map(() => new Float32Array(poison ? [NaN, NaN] : [1, 0]));
      },
    };
    const base = fakeModel();
    const model = cachedModel(base, {
      cache: cache(memoryStore()),
      semantic: { cache: cache(memoryStore()), embedder, threshold: 0.99 },
    });
    await model.generate(ask('refund policy'));
    poison = true;
    const miss = await model.generate(ask('something unrelated'));
    t.equal(base.calls, 2, 'a NaN score never passes the threshold');
    t.deepEqual(miss.providerMetadata?.finoCache, { hit: false, tier: null });
  });

  it('never fails a paid request because caching failed', async (t) => {
    let mode: 'nan' | 'throw' = 'nan';
    const embedder: EmbeddingModel = {
      ...vectorEmbedder({}),
      async embed(texts: string[]) {
        if (mode === 'throw') throw new Error('embedder down');
        return texts.map(() => new Float32Array([Infinity, 0]));
      },
    };
    const base = fakeModel();
    const model = cachedModel(base, {
      cache: cache(memoryStore()),
      semantic: { cache: cache(memoryStore()), embedder },
    });
    const first = await model.generate(ask('one'));
    t.match(String(first.text), /answer:one/);
    mode = 'throw';
    const second = await model.generate(ask('two'));
    t.match(String(second.text), /answer:two/);
    const streamed = await model.stream(ask('three')).result();
    t.match(String(streamed.text), /answer:three/);
    t.equal(base.calls, 3);
  });

  it('keeps working at the same path after the embedder width changes', async (t) => {
    const path = `/tmp/fino-ai-cache-semantic-${Math.floor(Math.random() * 1e9)}.db`;
    const records = cache(memoryStore());
    const make = (base: Model, embedder: EmbeddingModel) =>
      cachedModel(base, {
        cache: cache(memoryStore()),
        semantic: { cache: records, embedder, path },
      });
    await make(fakeModel(), vectorEmbedder({ refund: [1, 0] })).generate(ask('refund'));
    const wider = vectorEmbedder({ refund: [1, 0, 0], other: [0, 1, 0] }, 3);
    const base = fakeModel();
    const model = make(base, wider);
    await model.generate(ask('refund again'));
    await model.generate(ask('refund once more'));
    t.equal(base.calls, 1, 'old-width vectors are dropped and new ones match');
  });

  it('keeps semantic hits across restarts in a durable cache without path', async (t) => {
    const records = cache(memoryStore());
    const make = (base: Model) =>
      cachedModel(base, {
        cache: cache(memoryStore()),
        semantic: { cache: records, embedder: fakeEmbedder() },
      });
    await make(fakeModel()).generate(ask('refund please'));
    const restarted = fakeModel();
    const hit = await make(restarted).generate(ask('return it'));
    t.equal(restarted.calls, 0, 'a new options object reloads the snapshot from cache');
    t.equal((hit.providerMetadata?.finoCache as { tier: string }).tier, 'semantic');
  });

  it('migrates the legacy in-cache index and drops legacy tables', async (t) => {
    const records = cache(memoryStore());
    const stored = await fakeModel().generate(ask('refund please'));
    await records.set('__fino_ai_semantic_index__', [
      {
        key: 'legacy-key',
        requestText: 'user: refund please',
        embedding: [1, 0],
        result: stored,
        events: [],
      },
      { key: 'bad', requestText: 'x', embedding: [NaN, 0], result: stored, events: [] },
    ]);
    const path = `/tmp/fino-ai-cache-semantic-${Math.floor(Math.random() * 1e9)}.db`;
    const db = await Database.open(path);
    await db.exec(`CREATE TABLE fino_ai_cache_semantic (key TEXT PRIMARY KEY)`);
    await db.close();
    const base = fakeModel();
    const model = cachedModel(base, {
      cache: cache(memoryStore()),
      semantic: { cache: records, embedder: fakeEmbedder(), path },
    });
    const hit = await model.generate(ask('return it'));
    t.equal(base.calls, 0, 'the migrated entry serves a hit');
    t.equal(hit.text, stored.text);
    t.equal(await records.get('__fino_ai_semantic_index__'), null, 'the legacy value is removed');
    const check = await Database.open(path);
    try {
      const row = await check
        .prepare(`SELECT name FROM sqlite_master WHERE name = 'fino_ai_cache_semantic'`)
        .get();
      t.equal(row, undefined, 'the legacy table is dropped');
    } finally {
      await check.close();
    }
  });

  it('expires vectors with their records and caps the index size', async (t) => {
    let now = 0;
    const clock = { now: () => now };
    const records = cache(memoryStore({ clock }), { clock });
    const embedder = vectorEmbedder({ a: [1, 0], b: [0, 1], c: [1, 1], d: [1, -1] });
    const model = cachedModel(fakeModel(), {
      cache: cache(memoryStore({ clock }), { clock }),
      ttlMs: 100,
      semantic: { cache: records, embedder, maxEntries: 2, clock },
    });
    const size = async () =>
      ((await records.get<{ entries: unknown[] }>('__fino_ai_semantic_index_v2__'))?.entries ?? [])
        .length;
    await model.generate(ask('a'));
    now = 1;
    await model.generate(ask('b'));
    now = 2;
    await model.generate(ask('c'));
    t.equal(await size(), 2, 'the oldest vector is evicted at the cap');
    now = 500;
    await model.generate(ask('d'));
    t.equal(await size(), 1, 'expired vectors are pruned on write');
  });

  it('rejects a maxEntries that is not an integer of at least 1', (t) => {
    for (const maxEntries of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      t.throws(
        () =>
          cachedModel(fakeModel(), {
            cache: cache(memoryStore()),
            semantic: { cache: cache(memoryStore()), embedder: vectorEmbedder({}), maxEntries },
          }),
        RangeError,
        String(maxEntries),
      );
    }
  });

  it('deletes records whose vectors are dropped by an embedder change', async (t) => {
    const recordsStore = memoryStore();
    const records = cache(recordsStore);
    const semanticKeys = async () =>
      (await recordsStore.namespace('fino:cache:v1').list()).filter(({ key }) =>
        key.includes('__fino_ai_semantic__:'),
      ).length;
    const before = cachedModel(fakeModel(), {
      cache: cache(memoryStore()),
      semantic: { cache: records, embedder: vectorEmbedder({ a: [1, 0] }) },
    });
    await before.generate(ask('a'));
    t.equal(await semanticKeys(), 1);
    const after = cachedModel(fakeModel(), {
      cache: cache(memoryStore()),
      semantic: { cache: records, embedder: vectorEmbedder({ z: [0, 0, 1] }, 3) },
    });
    await after.generate(ask('z'));
    t.equal(await semanticKeys(), 1, 'only the new request s record remains');

    const path = `/tmp/fino-ai-cache-dropped-${Math.floor(Math.random() * 1e9)}.db`;
    const persistedStore = memoryStore();
    const persisted = cache(persistedStore);
    const count = async () =>
      (await persistedStore.namespace('fino:cache:v1').list()).filter(({ key }) =>
        key.includes('__fino_ai_semantic__:'),
      ).length;
    await cachedModel(fakeModel(), {
      cache: cache(memoryStore()),
      semantic: { cache: persisted, embedder: vectorEmbedder({ a: [1, 0] }), path },
    }).generate(ask('a'));
    t.equal(await count(), 1);
    await cachedModel(fakeModel(), {
      cache: cache(memoryStore()),
      semantic: { cache: persisted, embedder: vectorEmbedder({ z: [0, 0, 1] }, 3), path },
    }).generate(ask('z'));
    t.equal(await count(), 1, 'a dropped persisted vector takes its record with it');
  });

  it('passes the request signal to the embedder', async (t) => {
    const seen: Array<AbortSignal | undefined> = [];
    const embedder: EmbeddingModel = {
      ...vectorEmbedder({}),
      async embed(texts: string[], options?: { signal?: AbortSignal | undefined }) {
        seen.push(options?.signal);
        return texts.map(() => new Float32Array([1, 0]));
      },
    };
    const model = cachedModel(fakeModel(), {
      cache: cache(memoryStore()),
      semantic: { cache: cache(memoryStore()), embedder },
    });
    const controller = new AbortController();
    await model.generate({ ...ask('x'), signal: controller.signal });
    t.ok(seen.length > 0 && seen.every((signal) => signal === controller.signal));
  });
});
