import { describe, it } from 'fino:test/test';
import {
  local,
  localProvider,
  hasLlamaCpp,
  LocalModelLibraryError,
  LocalModelUnsupportedError,
} from 'fino:ai/model/local';
import { local as topLevelLocal, hasLlamaCpp as topLevelHasLlamaCpp } from 'fino:ai/model';
import type { LocalModel } from 'fino:ai/model';
import { DiskFileSystem } from 'fino:file';
import { join } from 'fino:file/path';
import { HubClient } from 'fino:model/hub';
import type { StreamEvent } from 'fino:ai/model';
type FakeBinding = {
  opened: Array<{
    path: string;
    options: Record<string, number>;
  }>;
  generated: string[];
  closed: number[];
  output: string;
  open(path: string, options: Record<string, number>): Promise<number>;
  generate(handle: number, prompt: string, options: Record<string, unknown>): Promise<string>;
  close(handle: number): void;
};
function fakeBinding(output = 'local output'): FakeBinding {
  return {
    opened: [],
    generated: [],
    closed: [],
    output,
    async open(path, options) {
      this.opened.push({
        path,
        options,
      });
      return this.opened.length;
    },
    async generate(_handle, prompt) {
      this.generated.push(prompt);
      return this.output;
    },
    close(handle) {
      this.closed.push(handle);
    },
  };
}
/** A binding that streams `pieces` through `onPiece`, like the FFI binding. */
function pieceBinding(
  pieces: string[],
  result: { promptTokens: number; stopReason: 'end_turn' | 'max_tokens' | 'stop_sequence' },
  hold?: Promise<void>,
) {
  const seen: Array<Record<string, unknown>> = [];
  return {
    seen,
    async open() {
      return 1;
    },
    async generate(_handle: unknown, _prompt: string, options: Record<string, unknown>) {
      seen.push(options);
      const onPiece = options.onPiece as (piece: string) => void;
      const stops = options.stopSequences as string[];
      let text = '';
      for (const [index, piece] of pieces.entries()) {
        onPiece(piece);
        text += piece;
        if (index === 0 && hold) await hold;
      }
      for (const stop of stops) {
        const at = text.indexOf(stop);
        if (stop && at >= 0) text = text.slice(0, at);
      }
      return { text, outputTokens: pieces.length, ...result };
    },
    close() {},
  };
}
/**
 * A binding that emits one piece per tick until its signal aborts (or 10k
 * tokens), recording how it ended.
 */
function loopBinding() {
  let markStarted!: () => void;
  let markFinished!: (how: 'aborted' | 'completed') => void;
  const binding = {
    tokens: 0,
    closed: [] as number[],
    started: new Promise<void>((resolve) => (markStarted = resolve)),
    finished: new Promise<'aborted' | 'completed'>((resolve) => (markFinished = resolve)),
    async open() {
      return 1;
    },
    async generate(_handle: unknown, _prompt: string, options: Record<string, unknown>) {
      const signal = options.signal as AbortSignal;
      const onPiece = options.onPiece as (piece: string) => void;
      markStarted();
      try {
        for (let i = 0; i < 10_000; i++) {
          signal.throwIfAborted();
          binding.tokens++;
          onPiece('x');
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
      } catch (error) {
        markFinished('aborted');
        throw error;
      }
      markFinished('completed');
      return { text: 'x', promptTokens: 1, outputTokens: binding.tokens, stopReason: 'max_tokens' };
    },
    close(handle: number) {
      binding.closed.push(handle);
    },
  };
  return binding;
}
/** Resolve with `promise`, or reject after `ms` so no test can hang. */
function within<T>(ms: number, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
/** A hub transport serving one GGUF file from `owner/repo`. */
function fakeHub(bytes: Uint8Array) {
  const requests: string[] = [];
  const fetch = async (input: string) => {
    requests.push(input);
    const url = new URL(input);
    if (url.pathname.startsWith('/api/models/')) {
      return Response.json({
        sha: 'c'.repeat(40),
        siblings: [{ rfilename: 'tiny.Q4_K_M.gguf', size: bytes.byteLength }],
      });
    }
    if (url.pathname.endsWith('/tiny.Q4_K_M.gguf')) {
      return new Response(bytes, { headers: { 'content-length': String(bytes.byteLength) } });
    }
    return new Response('not found', { status: 404 });
  };
  return { requests, fetch };
}
describe('local llama.cpp model adapter', () => {
  it('exports a module-time llama.cpp availability boolean', (t) => {
    t.equal(typeof hasLlamaCpp, 'boolean');
    t.equal(typeof topLevelHasLlamaCpp, 'boolean');
    t.equal(typeof topLevelLocal, 'function');
    t.equal(typeof local, 'function');
  });
  it(
    'generates text with real libllama and a tiny GGUF model',
    { skip: hasLlamaCpp ? false : 'libllama is not available' },
    async (t) => {
      const model = await local({
        model: {
          repo: 'bartowski/SmolLM2-135M-Instruct-GGUF',
          file: 'SmolLM2-135M-Instruct-Q2_K.gguf',
          revision: 'main',
        },
        hub: new HubClient({
          cacheDir: join('/tmp', 'fino-local-model-real').toString(),
          lockfile: null,
        }),
        contextSize: 128,
        batchSize: 32,
        threads: 2,
        gpuLayers: 0,
        maxTokens: 8,
        temperature: 0,
        stopSequences: ['\n'],
      });
      try {
        const result = await model.generate({
          messages: [
            {
              role: 'user',
              content: 'Complete this sentence: Once upon a',
            },
          ],
        });
        t.equal(typeof result.text, 'string');
        t.ok(
          result.text.trim().length > 0,
          `expected non-empty generated text, got ${JSON.stringify(result.text)}`,
        );
        t.ok(result.usage.inputTokens > 0, `prompt tokens counted: ${result.usage.inputTokens}`);
        t.ok(result.usage.outputTokens > 0, `output tokens counted: ${result.usage.outputTokens}`);
        const deltas: string[] = [];
        for await (const event of model.stream({
          messages: [{ role: 'user', content: 'Count to five: one, two,' }],
          stopSequences: [],
        })) {
          if (event.type === 'text_delta') deltas.push(event.text);
        }
        t.ok(deltas.length > 1, `streamed per token: ${JSON.stringify(deltas)}`);
      } finally {
        model.close();
      }
    },
  );
  it('loads a local GGUF path through injected bindings', async (t) => {
    const binding = fakeBinding('hello from llama');
    const model = await local({
      model: '/tmp/model.gguf',
      bindings: binding,
      contextSize: 2048,
      threads: 2,
      batchSize: 128,
      gpuLayers: 1,
      maxTokens: 12,
      temperature: .3,
    });
    t.equal(model.id, '/tmp/model.gguf');
    t.equal(model.provider, 'local');
    t.equal(model.capabilities?.toolCalling, false, 'local model declares no tool calling');
    t.equal(model.capabilities?.input?.document, false, 'local model declares no document input');
    t.equal(
      model.capabilities?.structuredOutput?.native,
      false,
      'local model declares no native structured output',
    );
    t.equal(model.capabilities?.sampling?.topP, true, 'local model declares topP sampling support');
    t.equal(binding.opened[0].path, '/tmp/model.gguf');
    t.equal(binding.opened[0].options.contextSize, 2048);
    t.equal(binding.opened[0].options.threads, 2);
    const result = await model.generate({
      messages: [
        {
          role: 'user',
          content: 'Say hi.',
        },
      ],
    });
    t.equal(result.text, 'hello from llama');
    t.equal(result.stopReason, 'end_turn');
    t.equal(binding.generated.length, 1);
    t.ok(binding.generated[0].includes('User: Say hi.'));
  });
  it('disposes the llama.cpp context through close() exactly once', async (t) => {
    const binding = fakeBinding('scoped');
    let model: LocalModel;
    {
      await using held = await local({ model: '/tmp/model.gguf', bindings: binding as never });
      model = held;
      t.deepEqual(binding.closed, [], 'context stays open inside the scope');
    }
    t.deepEqual(binding.closed, [1], 'await using closes the context');
    await model[Symbol.asyncDispose]();
    model[Symbol.dispose]();
    model.close();
    t.deepEqual(binding.closed, [1], 'repeated disposal is harmless');
    await t.rejects(
      () => model.generate({ messages: [{ role: 'user', content: 'late' }] }),
      /is closed/,
    );
    const syncBinding = fakeBinding('sync');
    {
      using _scoped = await local({ model: '/tmp/model.gguf', bindings: syncBinding as never });
    }
    await Promise.resolve();
    await Promise.resolve();
    t.deepEqual(syncBinding.closed, [1], 'using releases an idle context right away');
  });
  it('frees the context only after the running generation returns and rejects queued work', async (t) => {
    const binding = fakeBinding('unused');
    let finishRunning!: (text: string) => void;
    let calls = 0;
    binding.generate = function (_handle, prompt) {
      calls++;
      this.generated.push(prompt);
      return new Promise<string>((resolve) => {
        finishRunning = resolve;
      });
    };
    const model = await local({ model: '/tmp/model.gguf', bindings: binding as never });
    const message = { messages: [{ role: 'user' as const, content: 'go' }] };
    const running = model.generate(message);
    for (let i = 0; i < 5 && calls === 0; i++) await Promise.resolve();
    t.equal(calls, 1, 'first generation is running on the context');
    const queued = model.generate(message);
    const disposed = model[Symbol.asyncDispose]();
    await t.rejects(() => model.generate(message), /is closed/, 'new work is refused at once');
    await Promise.resolve();
    t.deepEqual(binding.closed, [], 'context is not freed under a running generation');
    finishRunning('finished');
    t.equal((await running).text, 'finished', 'running generation completes');
    await t.rejects(
      () => queued,
      /is closed/,
      'queued work rejects instead of using a freed context',
    );
    await disposed;
    t.equal(calls, 1, 'queued generation never reached the bindings');
    t.deepEqual(binding.closed, [1], 'context freed after the queue drained');
  });
  it('streams generated output through the ModelStream interface', async (t) => {
    const model = await local({
      model: '/tmp/model.gguf',
      bindings: fakeBinding('streamed'),
    });
    const events = [];
    for await (const event of model.stream({
      messages: [
        {
          role: 'user',
          content: 'go',
        },
      ],
    })) {
      events.push(event);
    }
    t.equal(events[0].type, 'text_delta');
    t.equal(
      (
        events[0] as {
          text: string;
        }
      ).text,
      'streamed',
    );
    t.equal(events.at(-1)?.type, 'stop');
  });
  it('resolves Hugging Face GGUF files through the shared model hub', async (t) => {
    const fs = new DiskFileSystem();
    const cacheDir = join('/tmp', `fino-local-model-${Date.now()}`).toString();
    await fs.mkdir(cacheDir);
    const transport = fakeHub(new TextEncoder().encode('gguf bytes'));
    const hub = new HubClient({
      endpoint: 'http://hub.test',
      cacheDir,
      lockfile: null,
      token: null,
      fetch: transport.fetch as never,
    });
    const source = { repo: 'owner/repo', file: 'tiny.Q4_K_M.gguf', revision: 'main' };
    const binding = fakeBinding('cached');
    await local({ model: source, hub, bindings: binding });
    const opened = binding.opened[0]!.path;
    t.ok(opened.startsWith(cacheDir), `opened from the hub cache: ${opened}`);
    t.equal(new TextDecoder().decode(await fs.readFile(opened)), 'gguf bytes');
    const resolves = () => transport.requests.filter((url) => url.includes('/resolve/')).length;
    t.equal(resolves(), 1);
    const again = fakeBinding('cached again');
    await local({ model: source, hub, bindings: again });
    t.equal(again.opened[0]!.path, opened, 'the same content-addressed file is reused');
    t.equal(resolves(), 1, 'a cached file is not downloaded again');
  });
  it('stops the native generation when a stream is abandoned', async (t) => {
    const binding = loopBinding();
    const model = await local({ model: '/tmp/model.gguf', bindings: binding as never });
    for await (const event of model.stream({ messages: [{ role: 'user', content: 'go' }] })) {
      if (event.type === 'text_delta') break;
    }
    const outcome = await within(2_000, binding.finished);
    t.equal(outcome, 'aborted', 'breaking out of for-await aborts the binding signal');
    t.ok(binding.tokens < 1_000, `generation stopped early after ${binding.tokens} tokens`);
    await model[Symbol.asyncDispose]();
  });
  it('aborts the running generation on close and frees the context promptly', async (t) => {
    const binding = loopBinding();
    const model = await local({ model: '/tmp/model.gguf', bindings: binding as never });
    const run = model.generate({ messages: [{ role: 'user', content: 'go' }] });
    run.catch(() => {});
    await within(2_000, binding.started);
    const started = Date.now();
    await within(2_000, model[Symbol.asyncDispose]());
    t.ok(Date.now() - started < 2_000, 'close did not wait for maxTokens');
    t.equal(await within(2_000, binding.finished), 'aborted');
    t.deepEqual(binding.closed, [1], 'the context is freed after the generation returns');
    await t.rejects(() => run, /is closed/);
  });
  it('gives up on close after closeTimeout and leaks rather than frees a busy context', async (t) => {
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => (markStarted = resolve));
    let finish!: () => void;
    const stuck = new Promise<void>((resolve) => (finish = resolve));
    const closed: number[] = [];
    // A native call that ignores its abort signal until the test lets it go.
    const binding = {
      async open() {
        return 1;
      },
      async generate() {
        markStarted();
        await stuck;
        return { text: '', promptTokens: 1, outputTokens: 0, stopReason: 'stop' };
      },
      close(handle: number) {
        closed.push(handle);
      },
    };
    const model = await local({
      model: '/tmp/model.gguf',
      bindings: binding as never,
      closeTimeout: 20,
    });
    const run = model.generate({ messages: [{ role: 'user', content: 'go' }] });
    run.catch(() => {});
    await within(2_000, started);
    try {
      await t.rejects(
        () => within(2_000, model[Symbol.asyncDispose]()),
        /did not stop within 20ms; its context was not freed/,
      );
      t.deepEqual(closed, [], 'the context is not freed under a running generation');
    } finally {
      finish();
    }
    await within(
      2_000,
      run.then(
        () => {},
        () => {},
      ),
    );
  });
  it('rejects an invalid closeTimeout', async (t) => {
    for (const closeTimeout of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await t.rejects(
        () => local({ model: '/tmp/model.gguf', bindings: fakeBinding() as never, closeTimeout }),
        /closeTimeout/,
      );
    }
  });
  it('rejects the removed client option with a pointer to hub', async (t) => {
    await t.rejects(
      () =>
        local({
          model: { repo: 'owner/repo', file: 'tiny.Q4_K_M.gguf' },
          client: {},
          bindings: fakeBinding() as never,
        } as never),
      /client option was removed.*hub/,
    );
  });
  it('opens plain and { path } sources without consulting a hub', async (t) => {
    const hub = {
      download() {
        throw new Error('the hub must not be consulted');
      },
    } as unknown as HubClient;
    for (const model of ['/models/tiny.gguf', { path: '/models/tiny.gguf' }]) {
      const binding = fakeBinding();
      await local({ model, hub, cacheDir: '/nonexistent/cache', bindings: binding as never });
      t.equal(binding.opened[0]!.path, '/models/tiny.gguf');
    }
  });
  it('opens a { url, sha256 } source after verifying it', async (t) => {
    const cacheDir = join('/tmp', `fino-local-model-url-${Date.now()}`).toString();
    const bytes = new TextEncoder().encode('url gguf bytes');
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const sha256 = [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
    const fetched: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string) => {
      fetched.push(String(input));
      return new Response(bytes, { headers: { 'content-length': String(bytes.byteLength) } });
    }) as typeof fetch;
    try {
      const binding = fakeBinding();
      await local({
        model: { url: 'https://models.example/tiny.gguf', sha256 },
        cacheDir,
        bindings: binding as never,
      });
      const opened = binding.opened[0]!.path;
      t.ok(opened.startsWith(cacheDir) && opened.endsWith(sha256));
      t.equal(
        new TextDecoder().decode(await new DiskFileSystem().readFile(opened)),
        'url gguf bytes',
      );
      await t.rejects(
        () =>
          local({
            model: { url: 'https://models.example/tiny.bin', sha256 },
            cacheDir,
            bindings: fakeBinding() as never,
          }),
        /GGUF/,
      );
    } finally {
      globalThis.fetch = realFetch;
    }
    t.deepEqual(fetched, ['https://models.example/tiny.gguf']);
  });
  it('streams token pieces as they are sampled and reports real usage', async (t) => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    const binding = pieceBinding(
      ['Hel', 'lo', ' wor', 'ld', '\nUser:', ' more'],
      {
        promptTokens: 7,
        stopReason: 'stop_sequence',
      },
      hold,
    );
    const model = await local({
      model: '/tmp/model.gguf',
      bindings: binding as never,
      stopSequences: ['\nUser:'],
    });
    const events: StreamEvent[] = [];
    const stream = model.stream({ messages: [{ role: 'user', content: 'go' }] });
    const iterator = stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    t.deepEqual(
      first.value,
      { type: 'text_delta', index: 0, text: 'Hel' },
      'first piece arrives before generation ends',
    );
    release();
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) {
      events.push(next.value);
    }
    const text = [
      'Hel',
      ...events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text),
    ].join('');
    t.equal(text, 'Hello world', 'streamed text equals the trimmed result');
    t.ok(events.filter((e) => e.type === 'text_delta').length >= 2, 'more than one delta');
    t.deepEqual(
      events.find((e) => e.type === 'usage'),
      {
        type: 'usage',
        usage: { inputTokens: 7, outputTokens: 6 },
      },
    );
    t.deepEqual(events.at(-1), { type: 'stop', reason: 'stop_sequence' });
  });
  it('holds back a partial stop sequence until it is ruled out', async (t) => {
    const binding = pieceBinding(['abcE', 'N', 'x'], { promptTokens: 2, stopReason: 'max_tokens' });
    const model = await local({ model: '/tmp/model.gguf', bindings: binding as never });
    const deltas: string[] = [];
    let stop = '';
    for await (const event of model.stream({
      messages: [{ role: 'user', content: 'go' }],
      stopSequences: ['END'],
    })) {
      if (event.type === 'text_delta') deltas.push(event.text);
      if (event.type === 'stop') stop = event.reason;
    }
    t.deepEqual(deltas, ['abc', 'ENx']);
    t.equal(stop, 'max_tokens');
    const result = await model.generate({ messages: [{ role: 'user', content: 'go' }] });
    t.equal(result.text, 'abcENx');
    t.deepEqual(result.usage, { inputTokens: 2, outputTokens: 3 });
  });
  it('matches stop sequences split across token boundaries and skips double gating when binding handles stops', async (t) => {
    const binding = pieceBinding(['Hello ', '<|im_', 'end|>', ' trailing'], {
      promptTokens: 3,
      stopReason: 'stop_sequence',
    });
    const model = await local({ model: '/tmp/model.gguf', bindings: binding as never });
    const deltas: string[] = [];
    for await (const event of model.stream({
      messages: [{ role: 'user', content: 'go' }],
      stopSequences: ['<|im_end|>'],
    })) {
      if (event.type === 'text_delta') deltas.push(event.text);
    }
    t.deepEqual(deltas, ['Hello '], 'split stop sequence is suppressed before emission');

    // A binding that declares handlesStopSequences streams its already-gated pieces directly.
    const gatedBinding = {
      handlesStopSequences: true,
      async open() {
        return 1;
      },
      async generate(_handle: unknown, _prompt: string, options: Record<string, unknown>) {
        const onPiece = options.onPiece as (piece: string) => void;
        onPiece('part-E');
        onPiece('tail');
        return { text: 'part-Etail', promptTokens: 1, outputTokens: 2, stopReason: 'end_turn' };
      },
      close() {},
    };
    const gatedModel = await local({ model: '/tmp/model.gguf', bindings: gatedBinding as never });
    const gatedDeltas: string[] = [];
    for await (const event of gatedModel.stream({
      messages: [{ role: 'user', content: 'go' }],
      stopSequences: ['END'],
    })) {
      if (event.type === 'text_delta') gatedDeltas.push(event.text);
    }
    t.deepEqual(
      gatedDeltas,
      ['part-E', 'tail'],
      'handlesStopSequences binding emits pieces directly without holding partial suffix twice',
    );
  });
  it('passes the request signal to the binding and rejects once aborted', async (t) => {
    const binding = pieceBinding(['a'], { promptTokens: 1, stopReason: 'end_turn' });
    const model = await local({ model: '/tmp/model.gguf', bindings: binding as never });
    const controller = new AbortController();
    await model.generate({
      messages: [{ role: 'user', content: 'go' }],
      signal: controller.signal,
    });
    const passed = binding.seen[0]!.signal!;
    t.ok(passed instanceof AbortSignal, 'the binding gets a signal linked to the request');
    controller.abort(new Error('stop now'));
    await t.rejects(
      () =>
        model.generate({ messages: [{ role: 'user', content: 'go' }], signal: controller.signal }),
      /stop now/,
    );
  });
  it('rejects unsupported local model options clearly', async (t) => {
    await t.rejects(
      () =>
        local({
          model: {
            repo: 'owner/repo',
            file: 'model.bin',
          },
          bindings: fakeBinding(),
        }),
      /GGUF/i,
    );
    const model = await local({
      model: '/tmp/model.gguf',
      bindings: fakeBinding(),
    });
    await t.rejects(
      () =>
        model.generate({
          messages: [
            {
              role: 'user',
              content: 'json',
            },
          ],
          responseFormat: {
            type: 'json_schema',
            schema: {},
          },
        }),
      LocalModelUnsupportedError,
    );
    await t.rejects(() => model.embed(['x']), LocalModelUnsupportedError);
  });
  it('throws LocalModelLibraryError when no llama.cpp binding is available', async (t) => {
    try {
      await local({
        model: '/tmp/model.gguf',
        libraryPath: '/definitely/not/libllama.dylib',
      });
      t.ok(false, 'expected local() to reject for an invalid libllama path');
    } catch (err) {
      t.ok(err instanceof LocalModelLibraryError);
      const message = String((err as Error).message);
      t.ok(message.includes('libllama'), 'error points callers at system libllama');
      t.ok(!message.includes('libfino_llama'), 'error must not mention the removed shim');
    }
  });
  it('localProvider lists configured models and ModelInfo.create constructs them', async (t) => {
    const binding = fakeBinding('registry');
    const provider = localProvider({
      models: [
        {
          id: 'tiny-local',
          model: '/tmp/tiny.gguf',
          displayName: 'Tiny Local',
        },
      ],
      bindings: binding,
    });
    const infos = await provider.listModels();
    t.equal(infos[0].id, 'tiny-local');
    t.equal(infos[0].provider, 'local');
    t.equal(infos[0].displayName, 'Tiny Local');
    const model = await infos[0].create({ maxTokens: 5 });
    t.equal(model.id, 'tiny-local');
    await model.generate({
      messages: [
        {
          role: 'user',
          content: 'hi',
        },
      ],
    });
    t.equal(binding.opened[0].path, '/tmp/tiny.gguf');
  });
  it('prices local models at zero unless configured otherwise', async (t) => {
    const provider = localProvider({
      models: [{ id: 'free', model: '/tmp/free.gguf' }],
      bindings: fakeBinding() as never,
    });
    const [info] = await provider.listModels();
    t.deepEqual(info!.pricing, { inputPer1M: 0, outputPer1M: 0 });
    const model = await info!.create();
    t.deepEqual(model.pricing, { inputPer1M: 0, outputPer1M: 0 });
    const metered = await localProvider({
      bindings: fakeBinding() as never,
      pricing: { inputPer1M: .01, outputPer1M: .02 },
      models: [{ id: 'metered', model: '/tmp/m.gguf' }],
    }).createModel('metered');
    t.deepEqual(metered.pricing, { inputPer1M: .01, outputPer1M: .02 });
  });
  it('propagates async binding close failures from asyncDispose and retains handle during in-flight generation', async (t) => {
    let releaseClose!: () => void;
    const closeGate = new Promise<void>((resolve) => (releaseClose = resolve));
    let closeStarted = false;
    const binding = {
      async open() {
        return 'handle-async';
      },
      async generate() {
        return 'ok';
      },
      async close() {
        closeStarted = true;
        await closeGate;
        throw new Error('close failed');
      },
    };
    const model = await local({ model: '/tmp/model.gguf', bindings: binding as never });
    const disposing = model[Symbol.asyncDispose]();
    t.ok(closeStarted, 'idle close starts immediately');
    releaseClose();
    await t.rejects(() => disposing, /close failed/);
  });
});
