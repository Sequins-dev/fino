/**
 * Hugging Face model files: `internal:llm/files` and `internal:llm/hf`.
 *
 * A model's files come from a directory or a hub repository pinned to one
 * commit, and a hub file is downloaded only when it is read, once. Reading
 * metadata fetches only the small JSON files; opening the checkpoint fetches
 * the index and then each shard. Every way the files can rule a model out
 * (remote code for a non-native architecture, pickled or adapter-only
 * weights, unsupported pooling) throws an `UnsupportedModelError` naming the
 * piece, and malformed files throw a `ModelFileError` naming the file.
 */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { MemoryFileSystem } from 'fino:file/memory';
import { tensor } from 'fino:tensor';
import { encodeSafetensors } from 'fino:tensor/io';
import type { FetchOptions, HubFile, HubFileInfo, RepoRef } from 'fino:model/hub';
import { ModelFileError, UnsupportedModelError } from 'internal:llm/errors';
import {
  hubModelFiles,
  localModelFiles,
  readJson,
  readJsonObject,
  readText,
  type ModelHub,
} from 'internal:llm/files';
import {
  hubModelFiles as modelHubFiles,
  localModelFiles as modelLocalFiles,
} from 'internal:model/files';
import { hfWeights, openHfCheckpoint, readHfMetadata } from 'internal:llm/hf';

const encode = (value: unknown) =>
  new TextEncoder().encode(typeof value === 'string' ? value : JSON.stringify(value));

async function caught(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error('expected a rejection');
}

async function unsupported(fn: () => Promise<unknown>): Promise<UnsupportedModelError> {
  const error = await caught(fn);
  if (!(error instanceof UnsupportedModelError)) throw error;
  return error;
}

async function fileError(fn: () => Promise<unknown>): Promise<ModelFileError> {
  const error = await caught(fn);
  if (!(error instanceof ModelFileError)) throw error;
  return error;
}

type Repo = Record<string, Uint8Array | unknown>;

/** A sharded two-tensor model with every metadata file. */
async function fullRepo(): Promise<Repo> {
  using a = tensor([1, 2], { dtype: 'f32' });
  using b = tensor([3, 4, 5], { dtype: 'f32' });
  return {
    'config.json': { model_type: 'llama', architectures: ['LlamaForCausalLM'], eos_token_id: 2 },
    'generation_config.json': {
      bos_token_id: 1,
      eos_token_id: [2, 32000, 2],
      pad_token_id: null,
      do_sample: true,
      temperature: 0.6,
      top_p: 0.9,
      top_k: 50,
      repetition_penalty: 1.1,
      max_new_tokens: 256,
    },
    'tokenizer_config.json': {
      bos_token: '<s>',
      eos_token: { content: '</s>', lstrip: false },
      unk_token: null,
      add_bos_token: true,
      chat_template: 'from tokenizer_config',
    },
    'tokenizer.json': { model: { type: 'BPE' } },
    'model.safetensors.index.json': {
      metadata: { total_size: 20 },
      weight_map: { a: 'model-00001-of-00002.safetensors', b: 'model-00002-of-00002.safetensors' },
    },
    'model-00001-of-00002.safetensors': await encodeSafetensors({ a }),
    'model-00002-of-00002.safetensors': await encodeSafetensors({ b }),
    'pytorch_model.bin': new Uint8Array([0x80, 0x02]),
  };
}

async function writeRepo(fs: MemoryFileSystem, dir: string, repo: Repo): Promise<void> {
  await fs.mkdir(dir);
  const made = new Set([dir]);
  for (const [name, value] of Object.entries(repo)) {
    const parts = name.split('/');
    for (let i = 1; i < parts.length; i++) {
      const sub = `${dir}/${parts.slice(0, i).join('/')}`;
      if (!made.has(sub)) {
        await fs.mkdir(sub);
        made.add(sub);
      }
    }
    await fs.writeFile(`${dir}/${name}`, value instanceof Uint8Array ? value : encode(value));
  }
}

/** A JSON file under tests/llm/fixtures. */
async function readFixtureJson(path: string): Promise<Record<string, unknown>> {
  const file = await new DiskFileSystem().open(
    new URL(`./fixtures/${path}`, import.meta.url).pathname,
    'r',
  );
  try {
    return JSON.parse(new TextDecoder().decode(await file.bytes())) as Record<string, unknown>;
  } finally {
    await file.close();
  }
}

/** A local model directory holding `repo`. */
async function local(repo: Repo) {
  const fs = new MemoryFileSystem();
  await writeRepo(fs, '/model', repo);
  return localModelFiles('/model', { fs });
}

function hex(bytes: ArrayBuffer): string {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * A fake hub serving `repo` at commit `c0ffee`, recording what it is asked
 * for. Like the real cache, it stores each file as `/cache/blobs/<sha256>`,
 * a path with no extension. A name in `hold` is not delivered until
 * `release(name)` is called or the download's signal aborts.
 */
class FakeHub implements ModelHub {
  readonly fs = new MemoryFileSystem();
  readonly downloads: string[] = [];
  readonly signals: (AbortSignal | undefined)[] = [];
  readonly refs: RepoRef[] = [];
  readonly blobs = new Map<string, string>();
  readonly hold = new Set<string>();
  resolves = 0;
  failNext = new Set<string>();
  #released = new Map<string, () => void>();
  #repo: Repo;

  constructor(repo: Repo) {
    this.#repo = repo;
  }

  async init(): Promise<this> {
    await this.fs.mkdir('/cache');
    await this.fs.mkdir('/cache/blobs');
    for (const [name, value] of Object.entries(this.#repo)) {
      const bytes = value instanceof Uint8Array ? value.slice() : encode(value);
      const path = `/cache/blobs/${hex(await crypto.subtle.digest('SHA-256', bytes))}`;
      await this.fs.writeFile(path, bytes);
      this.blobs.set(name, path);
    }
    return this;
  }

  /** Deliver a held download. */
  release(name: string): void {
    this.hold.delete(name);
    this.#released.get(name)?.();
  }

  #held(name: string, signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#released.set(name, resolve);
      if (signal?.aborted) reject(signal.reason);
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  }

  async resolveRevision(ref: RepoRef): Promise<string> {
    this.resolves++;
    this.refs.push(ref);
    return 'c0ffee';
  }

  async listFiles(ref: RepoRef): Promise<HubFileInfo[]> {
    this.refs.push(ref);
    return Object.keys(this.#repo).map((name) => ({ name, size: null, sha256: null }));
  }

  async download(ref: RepoRef, name: string, options: FetchOptions = {}): Promise<HubFile> {
    this.refs.push(ref);
    this.downloads.push(name);
    this.signals.push(options.signal);
    await Promise.resolve();
    if (this.hold.has(name)) await this.#held(name, options.signal);
    if (this.failNext.delete(name)) throw new Error(`transfer of ${name} failed`);
    return {
      type: 'model',
      repo: ref.repo,
      revision: ref.revision ?? 'main',
      commit: 'c0ffee',
      name,
      path: this.blobs.get(name)!,
      sha256: '',
      size: 0,
      cached: false,
    };
  }
}

describe('model files', () => {
  it('lists a directory two levels deep, skipping hidden entries', async (t) => {
    const files = await local({
      'config.json': {},
      '1_Pooling/config.json': {},
      'a/b/too-deep.json': {},
      '.git/HEAD': 'x',
      '.hidden': 'x',
    });
    t.deepEqual(files.names, ['1_Pooling/config.json', 'config.json']);
    t.ok(files.has('1_Pooling/config.json'));
    t.equal(await files.path('config.json'), '/model/config.json');
    const error = await fileError(() => files.path('nope.json'));
    t.equal(error.code, 'missing');
    t.equal(error.file, 'nope.json');
  });

  it('pins a hub repository to one commit and downloads each file once, on demand', async (t) => {
    const hub = await new FakeHub(await fullRepo()).init();
    const files = await hubModelFiles(hub, { repo: 'org/model', revision: 'main' }, { fs: hub.fs });
    t.equal(files.label, 'org/model@c0ffee');
    t.equal(hub.resolves, 1);
    t.deepEqual(hub.downloads, [], 'listing downloads nothing');
    const [first, second] = await Promise.all([
      files.path('config.json'),
      files.path('config.json'),
    ]);
    t.equal(first, hub.blobs.get('config.json'));
    t.match(first, /^\/cache\/blobs\/[0-9a-f]{64}$/, 'a cache path has no extension');
    t.equal(second, first);
    t.deepEqual(hub.downloads, ['config.json'], 'concurrent requests share one download');
    t.ok(
      hub.refs.slice(1).every((ref) => ref.revision === 'c0ffee'),
      'every call after resolving names the commit',
    );
    t.equal((await fileError(() => files.path('absent.json'))).code, 'missing');
    t.deepEqual(hub.downloads, ['config.json'], 'an unlisted file is never requested');

    hub.failNext.add('tokenizer.json');
    t.match(String(await caught(() => files.path('tokenizer.json'))), /transfer of tokenizer/);
    t.equal(
      await files.path('tokenizer.json'),
      hub.blobs.get('tokenizer.json'),
      'a failure is retried',
    );
    t.deepEqual(hub.downloads, ['config.json', 'tokenizer.json', 'tokenizer.json']);
  });

  it('lets one of several waiters abort without cancelling the shared download', async (t) => {
    const hub = await new FakeHub(await fullRepo()).init();
    const files = await hubModelFiles(hub, { repo: 'org/model' }, { fs: hub.fs });
    hub.hold.add('config.json');
    const first = new AbortController();
    const second = new AbortController();
    const a = files.path('config.json', { signal: first.signal });
    const b = files.path('config.json', { signal: second.signal });
    await Promise.resolve();
    first.abort(new Error('first gave up'));
    t.match(String(await caught(() => a)), /first gave up/, 'the aborting waiter stops waiting');
    t.ok(!hub.signals[0]!.aborted, 'the download continues for the other waiter');
    hub.release('config.json');
    t.equal(await b, hub.blobs.get('config.json'));
    t.deepEqual(hub.downloads, ['config.json'], 'still one download');
    t.equal(await files.path('config.json'), hub.blobs.get('config.json'), 'the result is kept');
    t.deepEqual(hub.downloads, ['config.json']);
  });

  it('aborts the download once every waiter has aborted, and retries on the next request', async (t) => {
    const hub = await new FakeHub(await fullRepo()).init();
    const files = await hubModelFiles(hub, { repo: 'org/model' }, { fs: hub.fs });
    hub.hold.add('config.json');
    const first = new AbortController();
    const second = new AbortController();
    const a = files.path('config.json', { signal: first.signal });
    const b = files.path('config.json', { signal: second.signal });
    await Promise.resolve();
    first.abort(new Error('first gave up'));
    await caught(() => a);
    t.ok(!hub.signals[0]!.aborted);
    second.abort(new Error('second gave up'));
    t.match(String(await caught(() => b)), /second gave up/);
    t.ok(hub.signals[0]!.aborted, 'the shared download is aborted');

    hub.release('config.json');
    t.equal(await files.path('config.json'), hub.blobs.get('config.json'));
    t.deepEqual(hub.downloads, ['config.json', 'config.json'], 'the abandoned download restarts');
    t.ok(!hub.signals[1]!.aborted);
  });

  it("honours a later waiter's signal and an unsignalled waiter pins the download", async (t) => {
    const hub = await new FakeHub(await fullRepo()).init();
    const files = await hubModelFiles(hub, { repo: 'org/model' }, { fs: hub.fs });
    hub.hold.add('config.json');
    const pinned = files.path('config.json');
    const later = new AbortController();
    const waiting = files.path('config.json', { signal: later.signal });
    await Promise.resolve();
    later.abort(new Error('later gave up'));
    t.match(String(await caught(() => waiting)), /later gave up/, 'the later signal is honoured');
    t.ok(!hub.signals[0]!.aborted, 'a waiter without a signal keeps the download alive');
    hub.release('config.json');
    t.equal(await pinned, hub.blobs.get('config.json'));
  });

  it('exposes readText, readJson, and readJsonObject on ModelFiles and free wrappers', async (t) => {
    const files = await local({
      'note.txt': 'hello world',
      'list.json': [1, 2, 3],
      'config.json': { model_type: 'llama' },
    });
    t.equal(await files.readText('note.txt'), 'hello world');
    t.equal(await readText(files, 'note.txt'), 'hello world');
    t.deepEqual(await files.readJson('list.json'), [1, 2, 3]);
    t.deepEqual(await readJson(files, 'list.json'), [1, 2, 3]);
    t.deepEqual(await files.readJsonObject('config.json'), { model_type: 'llama' });
    t.deepEqual(await readJsonObject(files, 'config.json'), { model_type: 'llama' });
    const limitErr = await fileError(() => files.readText('note.txt', { maxBytes: 4 }));
    t.equal(limitErr.code, 'limit');
    const structErr = await fileError(() => files.readJsonObject('list.json'));
    t.equal(structErr.code, 'structure');
  });
});

describe('readHfMetadata', () => {
  it('reads a full repository', async (t) => {
    const meta = await readHfMetadata(await local(await fullRepo()));
    t.equal(meta.config.model_type, 'llama');
    t.deepEqual(meta.weights, { kind: 'sharded', file: 'model.safetensors.index.json' });
    t.equal(meta.tokenizerFile, 'tokenizer.json');
    t.deepEqual(meta.specialTokens, { bos: '<s>', eos: '</s>', pad: null, unk: null });
    t.equal(meta.addBos, true);
    t.equal(meta.addEos, null);
    t.equal(meta.bosTokenId, 1);
    t.deepEqual(meta.eosTokenIds, [2, 32000], 'generation_config wins, deduplicated');
    t.equal(meta.padTokenId, null);
    t.deepEqual(meta.sampling, {
      temperature: 0.6,
      topP: 0.9,
      topK: 50,
      repetitionPenalty: 1.1,
      maxNewTokens: 256,
      doSample: true,
    });
    t.deepEqual([...meta.chatTemplates], [['default', 'from tokenizer_config']]);
    t.equal(meta.pooling, null);
  });

  it('falls back to config.json ids and treats other files as optional', async (t) => {
    using w = tensor([1], { dtype: 'f32' });
    const meta = await readHfMetadata(
      await local({
        'config.json': { bos_token_id: 0, eos_token_id: 3 },
        'model.safetensors': await encodeSafetensors({ w }),
      }),
    );
    t.deepEqual(meta.weights, { kind: 'single', file: 'model.safetensors' });
    t.equal(meta.bosTokenId, 0);
    t.deepEqual(meta.eosTokenIds, [3]);
    t.equal(meta.generationConfig, null);
    t.equal(meta.tokenizerConfig, null);
    t.equal(meta.tokenizerFile, null);
    t.deepEqual(meta.sampling, {});
    t.equal(meta.chatTemplates.size, 0);
  });

  it('prefers chat_template.jinja, then chat_template.json, and reads named templates', async (t) => {
    const base = await fullRepo();
    let meta = await readHfMetadata(
      await local({
        ...base,
        'chat_template.jinja': '{{ messages }}',
        'chat_template.json': { chat_template: 'from json' },
      }),
    );
    t.deepEqual([...meta.chatTemplates], [['default', '{{ messages }}']]);
    meta = await readHfMetadata(
      await local({ ...base, 'chat_template.json': { chat_template: 'from json' } }),
    );
    t.deepEqual([...meta.chatTemplates], [['default', 'from json']]);
    meta = await readHfMetadata(
      await local({
        ...base,
        'tokenizer_config.json': {
          chat_template: [
            { name: 'default', template: 'chat' },
            { name: 'tool_use', template: 'tools' },
          ],
        },
      }),
    );
    t.deepEqual(
      [...meta.chatTemplates],
      [
        ['default', 'chat'],
        ['tool_use', 'tools'],
      ],
    );
  });

  it('reads sentence-transformers pooling', async (t) => {
    const base = await fullRepo();
    const modules = [
      { idx: 0, name: '0', path: '', type: 'sentence_transformers.models.Transformer' },
      { idx: 1, name: '1', path: '1_Pooling', type: 'sentence_transformers.models.Pooling' },
      { idx: 2, name: '2', path: '2_Normalize', type: 'sentence_transformers.models.Normalize' },
    ];
    const meta = await readHfMetadata(
      await local({
        ...base,
        'modules.json': modules,
        '1_Pooling/config.json': {
          word_embedding_dimension: 384,
          pooling_mode_cls_token: false,
          pooling_mode_mean_tokens: true,
          include_prompt: false,
        },
      }),
    );
    t.deepEqual(meta.pooling, { mode: 'mean', includePrompt: false, normalize: true });

    const cases: [string, Repo, string][] = [
      [
        'several modes',
        {
          '1_Pooling/config.json': { pooling_mode_cls_token: true, pooling_mode_max_tokens: true },
        },
        'several pooling modes',
      ],
      ['no mode', { '1_Pooling/config.json': {} }, 'enables no pooling mode'],
      [
        'weighted mean',
        {
          '1_Pooling/config.json': {
            pooling_mode_mean_tokens: true,
            pooling_mode_weightedmean_tokens: true,
          },
        },
        'pooling_mode_weightedmean_tokens is not supported',
      ],
      [
        'a Dense module',
        {
          'modules.json': [
            ...modules,
            { idx: 3, name: '3', path: '3_Dense', type: 'sentence_transformers.models.Dense' },
          ],
          '1_Pooling/config.json': { pooling_mode_cls_token: true },
        },
        'module sentence_transformers.models.Dense is not supported',
      ],
      [
        'no Pooling module',
        { 'modules.json': [modules[0]], '1_Pooling/config.json': {} },
        'has no Pooling module',
      ],
    ];
    for (const [name, extra, pattern] of cases) {
      const error = await unsupported(async () =>
        readHfMetadata(await local({ ...base, 'modules.json': modules, ...extra })),
      );
      t.equal(error.missing.kind, 'config-value', name);
      t.ok(error.message.includes(pattern), `${name}: ${error.message}`);
    }
  });

  it('refuses models that need remote code', async (t) => {
    const base = await fullRepo();
    let error = await unsupported(async () =>
      readHfMetadata(
        await local({
          ...base,
          'config.json': { auto_map: { AutoModelForCausalLM: 'modeling_x.XForCausalLM' } },
        }),
      ),
    );
    t.deepEqual(error.missing, {
      kind: 'remote-code',
      name: 'AutoModelForCausalLM=modeling_x.XForCausalLM',
    });
    t.match(error.message, /trust_remote_code/);
    error = await unsupported(async () =>
      readHfMetadata(
        await local({
          ...base,
          'tokenizer_config.json': { auto_map: { AutoTokenizer: ['tok.XTokenizer', null] } },
        }),
      ),
    );
    t.equal(error.missing.kind, 'remote-code');
    t.match(error.message, /tokenizer_config\.json sets auto_map/);
  });

  it('ignores auto_map for an architecture the caller says is native', async (t) => {
    // Phi-3's repositories still carry the auto_map from before transformers
    // shipped Phi3ForCausalLM; transformers ignores it without trust_remote_code.
    const phi3 = await readFixtureJson('hf-configs/microsoft/Phi-3-mini-4k-instruct.json');
    const repo = { ...(await fullRepo()), 'config.json': phi3 };
    const seen: unknown[] = [];
    const isNative = (config: Readonly<Record<string, unknown>>) => {
      seen.push(config.model_type);
      return config.model_type === 'phi3';
    };
    const metadata = await readHfMetadata(await local(repo), { isNative });
    t.deepEqual(seen, ['phi3']);
    t.deepEqual(metadata.config.auto_map, phi3.auto_map);
    t.deepEqual(metadata.remoteCode, [
      'config.json: AutoConfig=configuration_phi3.Phi3Config',
      'config.json: AutoModelForCausalLM=modeling_phi3.Phi3ForCausalLM',
    ]);
    t.equal(metadata.bosTokenId, 1);

    // Without a predicate, or when it says no, the same file is refused.
    for (const options of [{}, { isNative: () => false }]) {
      const error = await unsupported(async () => readHfMetadata(await local(repo), options));
      t.deepEqual(error.missing, {
        kind: 'remote-code',
        name: 'AutoConfig=configuration_phi3.Phi3Config',
      });
      t.match(error.message, /config\.json sets auto_map .* not implemented natively/);
    }

    // A model without auto_map reports none.
    const plain = await readHfMetadata(await local(await fullRepo()), { isNative });
    t.deepEqual(plain.remoteCode, []);
  });

  it('ignores a tokenizer auto_map only when tokenizer.json describes the tokenizer', async (t) => {
    const tokenizerConfig = { auto_map: { AutoTokenizer: ['tok.XTokenizer', null] } };
    const repo: Repo = { ...(await fullRepo()), 'tokenizer_config.json': tokenizerConfig };
    const isNative = () => true;
    const metadata = await readHfMetadata(await local(repo), { isNative });
    t.deepEqual(metadata.remoteCode, ['tokenizer_config.json: AutoTokenizer=tok.XTokenizer,']);
    t.equal(metadata.tokenizerFile, 'tokenizer.json');

    const { 'tokenizer.json': _, ...withoutTokenizer } = repo;
    const error = await unsupported(async () =>
      readHfMetadata(await local(withoutTokenizer), { isNative }),
    );
    t.equal(error.missing.kind, 'remote-code');
    t.match(error.message, /tokenizer_config\.json sets auto_map .* no tokenizer\.json/);
  });

  it('decides where the weights are, refusing what is not loaded', async (t) => {
    const config = { 'config.json': {} };
    const pickle = await unsupported(async () =>
      readHfMetadata(await local({ ...config, 'pytorch_model.bin': new Uint8Array(1) })),
    );
    t.deepEqual(pickle.missing, { kind: 'weights', name: 'pytorch_model.bin' });
    t.match(pickle.message, /safetensors/);
    const sharded = await unsupported(async () =>
      readHfMetadata(
        await local({ ...config, 'pytorch_model.bin.index.json': {}, 'x/model.safetensors': {} }),
      ),
    );
    t.equal(sharded.missing.name, 'pytorch_model.bin.index.json');
    const adapter = await unsupported(async () =>
      readHfMetadata(
        await local({ ...config, 'adapter_config.json': {}, 'adapter_model.safetensors': {} }),
      ),
    );
    t.deepEqual(adapter.missing, { kind: 'weights', name: 'adapter_config.json' });
    const stray = await fileError(async () =>
      readHfMetadata(await local({ ...config, 'weights.safetensors': {} })),
    );
    t.equal(stray.code, 'missing');
    t.match(stray.message, /weights\.safetensors/);
    const none = await fileError(async () => readHfMetadata(await local(config)));
    t.match(none.message, /has no weights/);
    t.deepEqual(
      hfWeights(
        await local({ ...config, 'model.safetensors': {}, 'model.safetensors.index.json': {} }),
      ),
      {
        kind: 'single',
        file: 'model.safetensors',
      },
    );
  });

  it('refuses malformed files by name', async (t) => {
    const base = await fullRepo();
    const cases: [string, Repo, string, string][] = [
      ['no config', { 'config.json': undefined }, 'missing', 'config.json'],
      ['config not JSON', { 'config.json': '{' }, 'syntax', 'config.json'],
      ['duplicate member', { 'config.json': '{"a":1,"a":2}' }, 'syntax', 'config.json'],
      ['config not an object', { 'config.json': '[1]' }, 'structure', 'config.json'],
      [
        'bad eos',
        { 'generation_config.json': { eos_token_id: ['x'] } },
        'structure',
        'generation_config.json',
      ],
      [
        'bad temperature',
        { 'generation_config.json': { temperature: -1 } },
        'structure',
        'generation_config.json',
      ],
      [
        'bad add_bos_token',
        { 'tokenizer_config.json': { add_bos_token: 'yes' } },
        'structure',
        'tokenizer_config.json',
      ],
      [
        'bad bos_token',
        { 'tokenizer_config.json': { bos_token: 5 } },
        'structure',
        'tokenizer_config.json',
      ],
      [
        'bad template list',
        { 'tokenizer_config.json': { chat_template: [{ name: 'x' }] } },
        'structure',
        'tokenizer_config.json',
      ],
      [
        'duplicate template',
        {
          'tokenizer_config.json': {
            chat_template: [
              { name: 'x', template: '1' },
              { name: 'x', template: '2' },
            ],
          },
        },
        'structure',
        'tokenizer_config.json',
      ],
      [
        'template json without template',
        { 'chat_template.json': {} },
        'structure',
        'chat_template.json',
      ],
    ];
    for (const [name, change, code, file] of cases) {
      const repo: Repo = { ...base, ...change };
      for (const key of Object.keys(repo)) if (repo[key] === undefined) delete repo[key];
      const error = await fileError(async () => readHfMetadata(await local(repo)));
      t.equal(error.code, code, name);
      t.equal(error.file, file, name);
    }
    const fs = new MemoryFileSystem();
    await writeRepo(fs, '/m', base);
    await fs.writeFile('/m/config.json', new Uint8Array([0x7b, 0xff, 0x7d]));
    const error = await fileError(async () => readHfMetadata(await localModelFiles('/m', { fs })));
    t.equal(error.code, 'syntax');
    t.match(error.message, /UTF-8/);
  });
});

describe('openHfCheckpoint', () => {
  it('fetches metadata, then the index and only the shards it names', async (t) => {
    const hub = await new FakeHub(await fullRepo()).init();
    const files = await hubModelFiles(hub, { repo: 'org/model' }, { fs: hub.fs });
    await readHfMetadata(files);
    t.deepEqual(
      [...hub.downloads].sort(),
      ['config.json', 'generation_config.json', 'tokenizer_config.json'],
      'metadata fetches no weights and not the tokenizer',
    );
    hub.downloads.length = 0;
    await using checkpoint = await openHfCheckpoint(files);
    t.notEqual(checkpoint.index, null, 'the extensionless index blob is opened as an index');
    t.deepEqual(hub.downloads, [
      'model.safetensors.index.json',
      'model-00001-of-00002.safetensors',
      'model-00002-of-00002.safetensors',
    ]);
    t.ok(!hub.downloads.includes('pytorch_model.bin'), 'the pickle is never fetched');
    t.deepEqual(Array.from(new Float32Array((await checkpoint.readTensor('b')).buffer)), [3, 4, 5]);
    t.deepEqual(Array.from(new Float32Array((await checkpoint.readTensor('a')).buffer)), [1, 2]);
  });

  it('opens a single-file hub checkpoint from its extensionless blob', async (t) => {
    using w = tensor([7, 8], { dtype: 'f32' });
    const hub = await new FakeHub({
      'config.json': {},
      'model.safetensors': await encodeSafetensors({ w }),
    }).init();
    const files = await hubModelFiles(hub, { repo: 'org/model' }, { fs: hub.fs });
    await using checkpoint = await openHfCheckpoint(files);
    t.equal(checkpoint.index, null);
    t.deepEqual(Array.from(new Float32Array((await checkpoint.readTensor('w')).buffer)), [7, 8]);
  });

  it('opens a single-file local checkpoint', async (t) => {
    using w = tensor([7, 8], { dtype: 'f32' });
    const files = await local({
      'config.json': {},
      'model.safetensors': await encodeSafetensors({ w }),
    });
    await using checkpoint = await openHfCheckpoint(files);
    t.equal(checkpoint.index, null);
    t.deepEqual(
      checkpoint.tensors.map((info) => info.name),
      ['w'],
    );
  });

  it('exposes ModelFiles directly from internal:model/files and re-exports from internal:llm/files', async (t) => {
    t.equal(modelLocalFiles, localModelFiles);
    t.equal(modelHubFiles, hubModelFiles);
    const fs = new MemoryFileSystem();
    await fs.mkdir('/repo');
    await fs.writeFile('/repo/config.json', encode({ model_type: 'llama' }));
    const files = await modelLocalFiles('/repo', { fs });
    t.equal(files.has('config.json'), true);
    t.deepEqual(await files.readJsonObject('config.json'), { model_type: 'llama' });
    t.equal(await files.readText('config.json'), '{"model_type":"llama"}');
  });
});
