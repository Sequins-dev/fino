/**
 * local({ engine: 'fino' }): a GGUF model runs on the tensor engine behind
 * the same LocalModel API as llama.cpp — streaming, usage, stop reasons,
 * stop sequences, abort, and close — and produces what a Session over the
 * same file produces.
 */
import { describe, it } from 'fino:test/test';
import { local, type LocalModel, type StreamEvent } from 'fino:ai/model';
import type {
  LocalGenerateOptions,
  LocalGeneration,
  LocalLlamaBindings,
  LocalOpenOptions,
} from 'fino:ai/model/local';
import { DiskFileSystem } from 'fino:file';
import { openGguf, type GgufEntryInput } from 'fino:format/gguf';
import { pid } from 'fino:process';
import { byteAlphabet } from 'fino:text/tokenizer';
import { engineThreads, engineTopK, engineTopP, finoEngineBindings } from 'internal:llm/engine';
import { Session } from 'internal:llm/generate';
import { DecoderModel as LlamaModel } from 'internal:llm/decoder';
import { ggufVocab } from 'internal:llm/vocab';
import { CpuSimdBackend } from 'internal:tensor/cpu-simd';
import { buildModel, type Shape } from './fixtures/tiny-model.ts';

// A byte-level vocabulary: ids 0-255 are the bytes, 256 ends generation.
const EOS = 256;
const VOCAB: Record<string, GgufEntryInput> = {
  'tokenizer.ggml.model': { type: 'string', value: 'gpt2' },
  'tokenizer.ggml.tokens': {
    type: 'array',
    itemType: 'string',
    value: [...byteAlphabet(), '<|endoftext|>'],
  },
  'tokenizer.ggml.token_type': {
    type: 'array',
    itemType: 'i32',
    value: [...new Array(256).fill(1), 3],
  },
  'tokenizer.ggml.merges': { type: 'array', itemType: 'string', value: [] },
  'tokenizer.ggml.eos_token_id': { type: 'u32', value: EOS },
};

const fs = new DiskFileSystem();

/**
 * Run with a model file in a directory of its own, named for this process and
 * `label` so each test's fixture has a fixed, distinct path; both are removed
 * afterwards.
 */
async function withModelFile<T>(
  label: string,
  run: (path: string) => Promise<T>,
  shape: Shape = {},
): Promise<T> {
  const { bytes } = buildModel({
    vocab: 257,
    type: 'Q8_0',
    ...shape,
    extra: { ...VOCAB, ...shape.extra },
  });
  const dir = `/tmp/fino-llm-engine-${pid}-${label}`;
  await fs.mkdir(dir, 0o700);
  try {
    const path = `${dir}/model.gguf`;
    await fs.writeFile(path, bytes);
    try {
      return await run(path);
    } finally {
      await fs.unlink(path);
    }
  } finally {
    await fs.rmdir(dir);
  }
}

// The prompt local() renders for one user message.
const PROMPT = 'User: hi\nAssistant:';

async function sessionText(path: string, maxTokens: number): Promise<string> {
  await using file = await openGguf(path);
  using backend = new CpuSimdBackend();
  using model = await LlamaModel.load(file, backend);
  using session = await Session.create(model, ggufVocab(file.metadata), { contextSize: 64 });
  return (await session.generate(PROMPT, { temperature: 0, maxTokens })).text;
}

/**
 * The fino engine's bindings, calling `onFirstPiece` once, from inside the
 * generation loop, when the first generation's first piece arrives.
 */
function interruptingBindings(onFirstPiece: () => void) {
  const inner = finoEngineBindings();
  const state = { handle: undefined as unknown, closes: 0, fired: false };
  const bindings: LocalLlamaBindings = {
    async open(path, options) {
      state.handle = await inner.open(path, options);
      return state.handle;
    },
    generate(handle, prompt, options: LocalGenerateOptions) {
      return inner.generate(handle, prompt, {
        ...options,
        onPiece(piece) {
          options.onPiece?.(piece);
          if (state.fired) return;
          state.fired = true;
          onFirstPiece();
        },
      });
    },
    close(handle) {
      state.closes++;
      return inner.close(handle);
    },
  };
  return { bindings, inner, state };
}

async function collect(model: LocalModel, signal?: AbortSignal): Promise<StreamEvent[]> {
  const events: StreamEvent[] = [];
  for await (const event of model.stream({
    messages: [{ role: 'user', content: 'hi' }],
    ...(signal ? { signal } : {}),
  })) {
    events.push(event);
  }
  return events;
}

const deltas = (events: StreamEvent[]) =>
  events
    .filter((e) => e.type === 'text_delta')
    .map((e) => (e as { text: string }).text)
    .join('');

describe('internal:llm/engine — local({ engine: "fino" })', () => {
  it('streams what a session over the same file generates, with usage and a stop reason', async (t) => {
    await withModelFile('stream', async (path) => {
      const expected = await sessionText(path, 12);
      await using model = await local({
        model: path,
        engine: 'fino',
        contextSize: 64,
        temperature: 0,
        maxTokens: 12,
      });
      const events = await collect(model);
      t.equal(deltas(events), expected, 'the streamed text');
      const usage = events.find((e) => e.type === 'usage') as {
        usage: { inputTokens: number; outputTokens: number };
      };
      t.equal(
        usage.usage.inputTokens,
        new TextEncoder().encode(PROMPT).length,
        'one token per byte',
      );
      t.ok(usage.usage.outputTokens > 0 && usage.usage.outputTokens <= 12);
      const stop = events.at(-1) as { type: string; reason: string };
      t.equal(stop.type, 'stop');
      t.ok(['max_tokens', 'end_turn'].includes(stop.reason), stop.reason);
      // A second request reuses the session, and greedy decoding repeats itself.
      t.equal(deltas(await collect(model)), expected, 'the same text again');
    });
  });

  it('ends at a stop sequence and trims it', async (t) => {
    t.equal(
      finoEngineBindings().handlesStopSequences,
      true,
      'fino engine declares handlesStopSequences so LocalLlamaModel skips double gating',
    );
    await withModelFile('stop-sequence', async (path) => {
      const expected = await sessionText(path, 12);
      // Some byte pair from the middle of the greedy text (split across 2 byte-tokens).
      const at = Math.min(3, expected.length - 2);
      const stop = expected.slice(at, at + 2);
      await using model = await local({
        model: path,
        engine: 'fino',
        contextSize: 64,
        temperature: 0,
        maxTokens: 12,
        stopSequences: [stop],
      });
      const events = await collect(model);
      t.equal(deltas(events), expected.slice(0, expected.indexOf(stop)));
      t.deepEqual(events.at(-1), { type: 'stop', reason: 'stop_sequence' });
    });
  });

  it('stops when the request is aborted, and closes once', async (t) => {
    await withModelFile('abort', async (path) => {
      const model = await local({ model: path, engine: 'fino', contextSize: 64, maxTokens: 12 });
      const controller = new AbortController();
      controller.abort(new Error('caller gave up'));
      await t.rejects(() => collect(model, controller.signal), /caller gave up/);
      await model.close();
      await model.close();
      await t.rejects(() => collect(model), /closed/);
    });
  });

  it('stops mid-stream on abort, and the session then repeats a fresh greedy run', async (t) => {
    await withModelFile('abort-mid-stream', async (path) => {
      const expected = await sessionText(path, 12);
      t.ok(expected.length > 1, 'the greedy text has more than one piece');
      const controller = new AbortController();
      const { bindings } = interruptingBindings(() =>
        controller.abort(new Error('caller gave up mid-stream')),
      );
      await using model = await local({
        model: path,
        engine: 'fino',
        bindings,
        contextSize: 64,
        temperature: 0,
        maxTokens: 12,
      });
      const seen: StreamEvent[] = [];
      await t.rejects(async () => {
        for await (const event of model.stream({
          messages: [{ role: 'user', content: 'hi' }],
          signal: controller.signal,
        })) {
          seen.push(event);
        }
      }, /caller gave up mid-stream/);
      const partial = deltas(seen);
      t.ok(partial.length > 0 && partial.length < expected.length, `stopped early: ${partial}`);
      t.ok(expected.startsWith(partial), 'what streamed is a prefix of the greedy text');
      t.ok(!seen.some((e) => e.type === 'stop'), 'no stop event for an aborted stream');
      t.equal(deltas(await collect(model)), expected, 'the next request matches a fresh session');
      t.equal(deltas(await collect(model)), expected, 'and so does the one after it');
    });
  });

  it('closing during a stream rejects it as closed and still releases the engine', async (t) => {
    await withModelFile('close-mid-stream', async (path) => {
      let model: LocalModel | undefined;
      const { bindings, inner, state } = interruptingBindings(() => model!.close());
      model = await local({
        model: path,
        engine: 'fino',
        bindings,
        contextSize: 64,
        temperature: 0,
        maxTokens: 12,
      });
      let unhandled = 0;
      const onUnhandled = () => unhandled++;
      globalThis.addEventListener?.('unhandledrejection', onUnhandled);
      try {
        const seen: StreamEvent[] = [];
        await t.rejects(async () => {
          for await (const event of model.stream({ messages: [{ role: 'user', content: 'hi' }] })) {
            seen.push(event);
          }
        }, /Local model ".*" is closed/);
        t.ok(!seen.some((e) => e.type === 'stop'), 'no stop event for a stream cut short');
        // Resolves only once the engine has released its session, device, and file.
        await model[Symbol.asyncDispose]();
        t.equal(state.closes, 1, 'the engine closed once');
        await t.rejects(
          () =>
            inner.generate(state.handle, PROMPT, {
              maxTokens: 1,
              temperature: 0,
              stopSequences: [],
            }),
          /the session was disposed/,
        );
        await t.rejects(() => collect(model), /closed/);
        for (let i = 0; i < 5; i++) await Promise.resolve();
      } finally {
        globalThis.removeEventListener?.('unhandledrejection', onUnhandled);
      }
      t.equal(unhandled, 0, 'no unhandled rejection');
    });
  });

  it('applies topP and topK the way the llama.cpp binding does', async (t) => {
    // topP: only strictly inside (0, 1); otherwise every token (1).
    t.equal(engineTopP(undefined), 0.95, 'the default');
    t.equal(engineTopP(0.5), 0.5);
    for (const off of [0, 1, -0.5, 1.5, NaN, Infinity, -Infinity]) {
      t.equal(engineTopP(off), 1, `topP ${off} disables the stage`);
    }
    // topK: only when positive, truncated toward zero like the binding's i32.
    t.equal(engineTopK(undefined), 40, 'the default');
    t.equal(engineTopK(7), 7);
    t.equal(engineTopK(2.5), 2, 'truncated like an i32 argument');
    t.equal(engineTopK(0.5), 0, 'truncated to 0, which keeps every token');
    for (const off of [0, -1, -2.5, NaN, Infinity, -Infinity, 2 ** 31]) {
      t.equal(engineTopK(off), 0, `topK ${off} keeps every token`);
    }
    // Values the sampler itself refuses reach it only in the form it takes.
    await withModelFile('sampling-options', async (path) => {
      const expected = await sessionText(path, 6);
      const bindings = finoEngineBindings();
      const handle = await bindings.open(path, {
        contextSize: 64,
        threads: 1,
        batchSize: 8,
        gpuLayers: 0,
      });
      try {
        const cases: [number | undefined, number | undefined][] = [
          [0, -1],
          [1, 2.5],
          [-0.5, 0],
          [NaN, NaN],
          [undefined, undefined],
          [0.5, 0.5],
        ];
        for (const [topP, topK] of cases) {
          const result = (await bindings.generate(handle, PROMPT, {
            maxTokens: 6,
            temperature: 0,
            ...(topP === undefined ? {} : { topP }),
            ...(topK === undefined ? {} : { topK }),
            stopSequences: [],
          })) as LocalGeneration;
          t.equal(result.text, expected, `greedy text with topP ${topP}, topK ${topK}`);
        }
        // A sampled run takes the same values without refusing them.
        const sampled = (await bindings.generate(handle, PROMPT, {
          maxTokens: 6,
          temperature: 0.8,
          topP: 0,
          topK: -1,
          stopSequences: [],
        })) as LocalGeneration;
        t.ok(sampled.outputTokens <= 6, 'a sampled run with topP 0 and topK -1');
      } finally {
        await bindings.close(handle);
      }
    });
  });

  it('refuses options that do not apply to it', async (t) => {
    await t.rejects(
      () => local({ model: '/tmp/model.gguf', engine: 'bogus' as never }),
      /engine must be 'llama.cpp' or 'fino'; got bogus/,
    );
    await t.rejects(
      () => local({ model: '/tmp/model.gguf', engine: 'fino', libraryPath: '/opt/libllama.so' }),
      /libraryPath applies to the 'llama.cpp' engine/,
    );
    await withModelFile('refuse', async (path) => {
      await t.rejects(
        () =>
          finoEngineBindings().open(path, {
            contextSize: 64,
            threads: 1,
            batchSize: 8,
            gpuLayers: 1,
          }),
        /gpuLayers must be 0/,
      );
    });
    await t.rejects(
      () =>
        finoEngineBindings().open('/tmp/fino-engine-missing.gguf', {
          contextSize: 64,
          threads: 1,
          batchSize: 8,
          gpuLayers: 0,
        }),
      /ENOENT/,
    );
  });

  // Phi-3-mini's 2047-token window is shorter than the 4096 default; this
  // tiny phi3 model's 32-token window is shorter than 4096 the same way.
  const PHI3: Shape = {
    arch: 'phi3',
    extra: { 'phi3.attention.sliding_window': { type: 'u32', value: 32 } },
  };
  const OPEN: LocalOpenOptions = { threads: 1, batchSize: 8, gpuLayers: 0 };

  it('clamps its default context to a sliding window shorter than 4096', async (t) => {
    await withModelFile(
      'phi3-default',
      async (path) => {
        const bindings = finoEngineBindings();
        const handle = await bindings.open(path, OPEN);
        try {
          t.equal((handle as { session: Session }).session.contextSize, 32);
        } finally {
          await bindings.close(handle);
        }
        // local() leaves the size to the engine when the caller gives none.
        await using model = await local({
          model: path,
          engine: 'fino',
          temperature: 0,
          maxTokens: 4,
        });
        const events = await collect(model);
        t.equal(events.at(-1)!.type, 'stop');
      },
      PHI3,
    );
  });

  it('refuses an explicit contextSize beyond the sliding window', async (t) => {
    await withModelFile(
      'phi3-explicit',
      async (path) => {
        await t.rejects(
          () => local({ model: path, engine: 'fino', contextSize: 64 }),
          /contextSize 64 exceeds the model's 32-position sliding window; pass a smaller contextSize or omit it/,
        );
        const bindings = finoEngineBindings();
        const handle = await bindings.open(path, { ...OPEN, contextSize: 32 });
        t.equal((handle as { session: Session }).session.contextSize, 32);
        await bindings.close(handle);
      },
      PHI3,
    );
  });

  it('passes contextSize to the fino engine only when given; llama.cpp gets 4096', async (t) => {
    const opened: LocalOpenOptions[] = [];
    const bindings: LocalLlamaBindings = {
      async open(_path, options) {
        opened.push(options);
        return {};
      },
      async generate() {
        return '';
      },
      close() {},
    };
    for (const engine of ['fino', 'llama.cpp'] as const) {
      await (await local({ model: '/tmp/model.gguf', engine, bindings })).close();
      await (await local({ model: '/tmp/model.gguf', engine, bindings, contextSize: 99 })).close();
    }
    t.deepEqual(
      opened.map((o) => o.contextSize),
      [undefined, 99, 4096, 99],
    );
    t.ok(!('contextSize' in opened[0]!), 'the fino engine gets no contextSize key');
  });

  it('picks a thread count from the reactor pool for threads: 0', (t) => {
    t.equal(engineThreads(3, 18), 3);
    t.equal(engineThreads(0, 18), 4);
    t.equal(engineThreads(0, 3), 2);
    t.equal(engineThreads(0, 1), 1);
    t.throws(() => engineThreads(-1, 4), /non-negative whole number/);
    t.throws(() => engineThreads(1.5, 4), /non-negative whole number/);
  });
});
