/**
 * Generation sessions over a scripted model: streaming UTF-8 text, every
 * finish reason, stop sequences, batched prefill, prompt-prefix reuse,
 * seeded sampling, cancellation, timeouts, and recovery from a failed step.
 */
import { describe, it } from 'fino:test/test';
import type { GgufValue } from 'fino:format/gguf';
import { byteAlphabet } from 'fino:text/tokenizer';
import {
  DEFAULT_CONTEXT_SIZE,
  Session,
  type LanguageModel,
  type SequenceCache,
} from 'internal:llm/generate';
import { ggufVocab, TOKEN_TYPE } from 'internal:llm/vocab';

const EOS = 256;
const MARK = '>'.charCodeAt(0);

// Byte-level vocabulary: token b is byte b, then the end-of-text token.
const vocab = ggufVocab(
  new Map<string, GgufValue>([
    ['tokenizer.ggml.model', 'gpt2'],
    ['tokenizer.ggml.tokens', [...byteAlphabet(), '<|endoftext|>']],
    [
      'tokenizer.ggml.token_type',
      Int32Array.from({ length: 257 }, (_, i) =>
        i === EOS ? TOKEN_TYPE.control : TOKEN_TYPE.normal,
      ),
    ],
    ['tokenizer.ggml.merges', []],
    ['tokenizer.ggml.eos_token_id', EOS],
    ['tokenizer.ggml.bos_token_id', EOS],
    ['tokenizer.ggml.add_bos_token', false],
  ]),
);

class FakeCache implements SequenceCache {
  readonly tokens: number[] = [];
  disposed = false;
  constructor(readonly capacity: number) {}
  get length(): number {
    return this.tokens.length;
  }
  truncate(length: number): void {
    this.tokens.length = length;
  }
  dispose(): void {
    this.disposed = true;
  }
}

// After the last '>', the model spells `reply` byte by byte, then ends.
class ScriptedModel implements LanguageModel<FakeCache> {
  readonly config = { vocabSize: 257 };
  defaultContextSize?: (preferred: number) => number;
  readonly steps: number[][] = [];
  readonly reply: Uint8Array;
  failNext = false;
  delayMs = 0;
  flat = false;
  constructor(reply: string) {
    this.reply = new TextEncoder().encode(reply);
  }
  async createCache(capacity: number): Promise<FakeCache> {
    return new FakeCache(capacity);
  }
  async forward(cache: FakeCache, tokens: readonly number[]): Promise<Float32Array> {
    if (this.delayMs) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    if (cache.length + tokens.length > cache.capacity) throw new RangeError('over capacity');
    if (this.failNext) {
      this.failNext = false;
      cache.tokens.push(tokens[0]!); // a partial step
      throw new Error('device lost');
    }
    this.steps.push([...tokens]);
    cache.tokens.push(...tokens);
    const logits = new Float32Array(257);
    if (this.flat) return logits;
    const k = cache.tokens.length - 1 - cache.tokens.lastIndexOf(MARK);
    logits[k < this.reply.length ? this.reply[k]! : EOS] = 10;
    return logits;
  }
}

async function session(reply: string, contextSize = 64, batchSize?: number) {
  const model = new ScriptedModel(reply);
  const s = await Session.create(model, vocab, {
    contextSize,
    ...(batchSize ? { batchSize } : {}),
  });
  return { model, s };
}

const GREEDY = { temperature: 0 } as const;

describe('internal:llm/generate — Session', () => {
  it('streams whole UTF-8 characters and ends at end of generation', async (t) => {
    const { model, s } = await session('héllo ☃!');
    const pieces: string[] = [];
    const result = await s.generate('say>', GREEDY, (piece) => pieces.push(piece));
    t.equal(result.text, 'héllo ☃!');
    t.equal(pieces.join(''), result.text);
    t.ok(
      pieces.every((piece) => !piece.includes('�')),
      'no partial characters',
    );
    t.ok(pieces.length < result.tokens.length, 'multi-byte characters arrive whole');
    t.equal(result.finishReason, 'eog');
    t.deepEqual(result.tokens, [...new TextEncoder().encode('héllo ☃!')]);
    t.equal(result.promptTokens, 4);
    t.equal(result.cachedTokens, 0);
    t.deepEqual(model.steps[0], [...new TextEncoder().encode('say>')]);
    // Every generated token runs, since end of generation is sampled from its logits.
    t.equal(model.steps.length, 1 + result.tokens.length);
  });

  it('cuts at a stop sequence, including one split across tokens', async (t) => {
    const { s } = await session('hello world');
    const pieces: string[] = [];
    const result = await s.generate('a>', { ...GREEDY, stop: ['xyz', 'lo w'] }, (p) =>
      pieces.push(p),
    );
    t.equal(result.text, 'hel');
    t.equal(pieces.join(''), 'hel');
    t.equal(result.finishReason, 'stop');
    t.equal(result.stopSequence, 'lo w');
    t.equal(result.tokens.length, 'hello w'.length);
  });

  it('a held prefix of a stop sequence is released when generation ends', async (t) => {
    const { s } = await session('ab');
    const result = await s.generate('>', { ...GREEDY, stop: ['bc'] });
    t.equal(result.text, 'ab');
    t.equal(result.finishReason, 'eog');
  });

  it('stops at maxTokens and at a full context', async (t) => {
    const { s } = await session('hello world');
    t.deepEqual(
      { ...(await s.generate('a>', { ...GREEDY, maxTokens: 3 })) },
      {
        text: 'hel',
        tokens: [104, 101, 108],
        finishReason: 'length',
        promptTokens: 2,
        cachedTokens: 0,
      },
    );
    const none = await s.generate('a>', { ...GREEDY, maxTokens: 0 });
    t.equal(none.text, '');
    t.equal(none.finishReason, 'length');

    const small = await session('hello world', 6);
    const full = await small.s.generate('a>', GREEDY);
    t.equal(full.finishReason, 'context');
    // Six positions: the prompt's two and four generated tokens run; a fifth is sampled.
    t.equal(full.text, 'hello');
    await t.rejects(
      () => small.s.generate('abcdefg', GREEDY),
      /7 tokens exceed the 6-token context/,
    );
    await t.rejects(() => small.s.generate([], GREEDY), /no tokens/);
    await t.rejects(
      () => small.s.generate('a', { maxTokens: -1 }),
      /maxTokens must be a non-negative integer/,
    );
  });

  it('runs only the new suffix of a prompt that extends the last one', async (t) => {
    const { model, s } = await session('hi');
    const first = await s.generate('q1>', GREEDY);
    t.equal(first.text, 'hi');
    model.steps.length = 0;
    const second = await s.generate(`q1>${first.text}q2>`, GREEDY);
    t.equal(second.cachedTokens, 5);
    t.deepEqual(model.steps[0], [...new TextEncoder().encode('q2>')]);
    t.equal(second.text, 'hi');

    // A token sampled at the length limit never ran, so it is not reused.
    await s.generate('r>', { ...GREEDY, maxTokens: 2 });
    model.steps.length = 0;
    const limited = await s.generate('r>hi', GREEDY);
    t.equal(limited.cachedTokens, 3);
    t.deepEqual(model.steps[0], ['i'.charCodeAt(0)]);

    // A different prompt shares only its first token.
    model.steps.length = 0;
    const third = await s.generate('rz>', GREEDY);
    t.equal(third.cachedTokens, 1);
    t.deepEqual(model.steps[0], [...new TextEncoder().encode('z>')]);

    // Repeating a prompt exactly still runs its last token for fresh logits.
    model.steps.length = 0;
    const again = await s.generate('rz>', GREEDY);
    t.equal(again.cachedTokens, 2);
    t.deepEqual(model.steps[0], ['>'.charCodeAt(0)]);
  });

  it('prefills in batches', async (t) => {
    const { model, s } = await session('x', 64, 4);
    await s.generate('0123456789>', GREEDY);
    t.deepEqual(
      model.steps.slice(0, 3).map((step) => step.length),
      [4, 4, 3],
    );
    await t.rejects(
      () => Session.create(model, vocab, { contextSize: 8, batchSize: 0 }),
      /batchSize/,
    );
  });

  it('samples reproducibly from a seed', async (t) => {
    const run = async (seed: number) => {
      const { model, s } = await session('');
      model.flat = true;
      return (
        await s.generate('>', {
          temperature: 1,
          topK: 0,
          topP: 1,
          minP: 0,
          seed,
          maxTokens: 12,
          stopAtEog: false,
        })
      ).tokens;
    };
    const a = await run(7);
    t.deepEqual(await run(7), a);
    t.notEqual(JSON.stringify(await run(8)), JSON.stringify(a));
  });

  it('ignores end of generation when asked to', async (t) => {
    const { s } = await session('ab');
    const result = await s.generate('>', { ...GREEDY, stopAtEog: false, maxTokens: 4 });
    t.deepEqual(result.tokens, [97, 98, EOS, EOS]);
    t.equal(result.text, 'ab', 'control tokens render as nothing');
    t.equal(result.finishReason, 'length');
  });

  it('cancels between steps and stays usable', async (t) => {
    const { s } = await session('hello world');
    const early = new AbortController();
    early.abort(new Error('never mind'));
    await t.rejects(() => s.generate('a>', { ...GREEDY, signal: early.signal }), /never mind/);

    const controller = new AbortController();
    const seen: string[] = [];
    await t.rejects(
      () =>
        s.generate('a>', { ...GREEDY, signal: controller.signal }, (piece) => {
          seen.push(piece);
          if (seen.length === 3) controller.abort(new Error('enough'));
        }),
      /enough/,
    );
    t.equal(seen.join(''), 'hel');
    const result = await s.generate('a>', GREEDY);
    t.equal(result.text, 'hello world');
    t.ok(result.cachedTokens >= 1, 'the cache survived cancellation');
  });

  it('times out', async (t) => {
    const { model, s } = await session('hello world');
    model.delayMs = 5;
    await t.rejects(
      () => s.generate('a>', { ...GREEDY, timeoutMs: 12 }),
      (error: unknown) => (error as Error).name === 'TimeoutError',
    );
    await t.rejects(() => s.generate('a>', { timeoutMs: -1 }), /timeoutMs/);
  });

  it('refuses overlapping generations and use after dispose', async (t) => {
    const { model, s } = await session('hello');
    model.delayMs = 1;
    const running = s.generate('a>', GREEDY);
    await t.rejects(() => s.generate('a>', GREEDY), /already generating/);
    t.equal((await running).text, 'hello');
    s.dispose();
    s.dispose();
    await t.rejects(() => s.generate('a>', GREEDY), /disposed/);
  });

  it('recovers from a failed step by forgetting what it cannot vouch for', async (t) => {
    const { model, s } = await session('hi');
    await s.generate('abc>', GREEDY);
    model.failNext = true;
    await t.rejects(() => s.generate('abc>hxyz>', GREEDY), /device lost/);
    model.steps.length = 0;
    const result = await s.generate('abc>hxyz>', GREEDY);
    t.equal(result.text, 'hi');
    t.equal(result.cachedTokens, 5);
    t.deepEqual(model.steps[0], [...new TextEncoder().encode('xyz>')]);
  });

  it('encodes text with the vocabulary', async (t) => {
    const { s } = await session('');
    t.deepEqual(s.encode('hi'), [104, 105]);
    t.equal(s.contextSize, 64);
    const small = {
      config: { vocabSize: 10 },
      createCache: async () => new FakeCache(4),
      forward: async () => new Float32Array(10),
    };
    await t.rejects(
      () => Session.create(small, vocab, { contextSize: 4 }),
      /257 tokens but the model only 10/,
    );
  });

  it('defaults the context to 4096, clamped by the model, and never clamps an explicit one', async (t) => {
    t.equal(DEFAULT_CONTEXT_SIZE, 4096);
    const unclamped = await Session.create(new ScriptedModel(''), vocab);
    t.equal(unclamped.contextSize, 4096);
    unclamped.dispose();
    const asked: number[] = [];
    const windowed = new ScriptedModel('');
    windowed.defaultContextSize = (preferred: number) => {
      asked.push(preferred);
      return Math.min(preferred, 2047);
    };
    const clamped = await Session.create(windowed, vocab);
    t.equal(clamped.contextSize, 2047);
    t.deepEqual(asked, [4096]);
    clamped.dispose();
    // An explicit size goes to the model as given, so one it cannot hold fails there.
    const explicit = await Session.create(windowed, vocab, { contextSize: 3000 });
    t.equal(explicit.contextSize, 3000);
    t.deepEqual(asked, [4096]);
    explicit.dispose();
  });
});
