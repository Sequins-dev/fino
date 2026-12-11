/**
 * Benchmarks for fino:ai/cache (`cachedModel` exact & semantic hit/miss paths).
 *
 * Uses a deterministic in-memory mock `Model` and `Embedder` so results measure
 * canonical keying, store lookup, semantic vector search, and cache-hit replay
 * without network latency.
 *
 * Run with: ./target/release/fino bench benchmarks/ai/cache.bench.ts
 */
import { cachedModel } from 'fino:ai/cache';
import { cache } from 'fino:cache';
import { memoryStore } from 'fino:store';
import type { Embedder, GenerateRequest, GenerateResult, Model } from 'fino:ai/model';
import { bench } from 'fino:bench';

const DIMS = 64;

function deterministicVector(text: string): Float32Array {
  const vec = new Float32Array(DIMS);
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  for (let i = 0; i < DIMS; i++) {
    h ^= i + 1;
    h = Math.imul(h, 16777619);
    vec[i] = ((h >>> 0) % 1000) / 1000 - 0.5;
  }
  return vec;
}

const mockModel: Model = {
  id: 'mock-gpt',
  name: 'mock-gpt',
  provider: 'mock',
  async generate(req: GenerateRequest): Promise<GenerateResult> {
    const content = `reply:${req.messages.length}`;
    return {
      text: content,
      content: [{ type: 'text', text: content }],
      toolCalls: [],
      stopReason: 'end_turn',
      usage: { inputTokens: 12, outputTokens: 8 },
    };
  },
  stream() {
    throw new Error('stream not used in generate benchmark');
  },
};

const mockEmbedder: Embedder = {
  dimensions: DIMS,
  async embed(texts: string[]) {
    return texts.map((t) => deterministicVector(t));
  },
};

const HOT_REQUEST: GenerateRequest = {
  system: 'You are a concise runtime assistant.',
  messages: [
    { role: 'user', content: 'Explain how V8 hidden classes optimize property access.' },
    { role: 'assistant', content: 'V8 assigns shapes to objects...' },
    { role: 'user', content: 'Give one concrete monomorphic example.' },
  ],
  temperature: 0,
  maxTokens: 256,
};

bench('ai/cache exact & semantic', (b) => {
  b.measure('exact cache hit (memoryStore)', {
    async setup() {
      const model = cachedModel(mockModel, { cache: cache(memoryStore()), ttlMs: 60_000 });
      await model.generate(HOT_REQUEST);
      return model;
    },
    fn: (model) => model.generate(HOT_REQUEST),
  });

  b.measure('exact cache miss + write (memoryStore)', {
    setup() {
      return {
        model: cachedModel(mockModel, { cache: cache(memoryStore()), ttlMs: 60_000 }),
        seq: 0,
      };
    },
    fn(ctx) {
      const id = ctx.seq++ % 256;
      return ctx.model.generate({
        messages: [{ role: 'user', content: `miss-prompt-${id}-${ctx.seq}` }],
      });
    },
  });

  b.measure('semantic cache hit over 200 indexed prompts (64-dim)', {
    async setup() {
      const exactCache = cache(memoryStore());
      const semanticCache = cache(memoryStore());
      const model = cachedModel(mockModel, {
        cache: exactCache,
        ttlMs: 60_000,
        semantic: {
          cache: semanticCache,
          embedder: mockEmbedder,
          threshold: 0.99,
          maxEntries: 500,
        },
      });
      for (let i = 0; i < 200; i++) {
        await model.generate({
          messages: [{ role: 'user', content: `indexed prompt number ${i}` }],
        });
      }
      // Same user text as entry 100, different temperature so exact tier misses
      // and semantic tier resolves via VectorIndex cosine search.
      const semanticQuery: GenerateRequest = {
        messages: [{ role: 'user', content: 'indexed prompt number 100' }],
        temperature: 0.42,
      };
      return { model, semanticQuery };
    },
    fn: ({ model, semanticQuery }) => model.generate(semanticQuery),
  });
});
