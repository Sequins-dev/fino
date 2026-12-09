/**
 * internal:llm/hf — a Hugging Face transformers model's metadata and weights.
 *
 * Reads what a transformers repository says about itself into plain values:
 *
 * - `config.json`, kept as parsed (the architecture registry interprets it);
 * - `generation_config.json`: token ids and default sampling parameters;
 * - `tokenizer_config.json`: special tokens and BOS/EOS insertion;
 * - the chat templates, from `chat_template.jinja`, `chat_template.json`, or
 *   `tokenizer_config.json`, in the order transformers prefers them;
 * - sentence-transformers' `modules.json` and pooling configuration; and
 * - which safetensors file or index holds the weights.
 *
 * Only these small files are read; weights are opened separately through
 * {@link openHfCheckpoint}, which fetches each shard when it is opened.
 *
 * Refusals happen here when the files themselves rule a model out: weights
 * only as PyTorch pickles, an adapter without its base model, pooling or
 * module types that are not implemented, and custom Python code
 * (`auto_map`) for an architecture the runtime does not implement. Each
 * throws an `UnsupportedModelError` naming the piece.
 *
 * ## Remote code
 *
 * An `auto_map` names Python classes shipped in the repository. As
 * transformers does without `trust_remote_code`, an `auto_map` is ignored
 * when the configuration names an architecture implemented natively,
 * because the repository's copy of the code is then never used (Phi-3's
 * repositories keep one from before transformers shipped Phi-3). This module
 * has no architecture registry, so the caller says which configurations are
 * native through {@link ReadHfMetadataOptions.isNative}; without it, every
 * `auto_map` is refused. A `tokenizer_config.json` `auto_map` is ignored on
 * the same condition only when `tokenizer.json` describes the tokenizer as
 * data. The ignored classes are reported in {@link HfMetadata.remoteCode}.
 *
 * @internal
 */
import { UnsupportedModelError, ModelFileError } from 'internal:llm/errors';
import {
  readJson,
  readJsonObject,
  readText,
  type ModelFileOptions,
  type ModelFiles,
} from 'internal:llm/files';
import {
  INDEX_FILE,
  SINGLE_FILE,
  openSafetensorsCheckpoint,
  type SafetensorsCheckpoint,
} from 'internal:tensor/checkpoint';
import type { SafetensorsLimits } from 'internal:tensor/safetensors';

type Json = Readonly<Record<string, unknown>>;

/** Where a model's weights are. */
export interface HfWeights {
  /** One `model.safetensors`, or a `model.safetensors.index.json` with shards. */
  readonly kind: 'single' | 'sharded';
  /** The file to open: `model.safetensors` or the index. */
  readonly file: string;
}

/** Special tokens as `tokenizer_config.json` names them; `null` when absent. */
export interface HfSpecialTokens {
  readonly bos: string | null;
  readonly eos: string | null;
  readonly pad: string | null;
  readonly unk: string | null;
}

/** Default sampling parameters from `generation_config.json`; absent keys are omitted. */
export interface HfSampling {
  readonly doSample?: boolean;
  readonly temperature?: number;
  readonly topP?: number;
  readonly topK?: number;
  readonly minP?: number;
  readonly repetitionPenalty?: number;
  readonly maxNewTokens?: number;
}

/** How a sentence-transformers model pools token states into one vector. */
export interface HfPooling {
  readonly mode: 'cls' | 'mean' | 'max' | 'last';
  /** Whether the instruction prompt's tokens are pooled; `true` unless the config says otherwise. */
  readonly includePrompt: boolean;
  /** Whether a `Normalize` module follows, making vectors unit length. */
  readonly normalize: boolean;
}

/** What a transformers repository says about itself. */
export interface HfMetadata {
  /** `config.json` as parsed. */
  readonly config: Json;
  /** `generation_config.json` as parsed, or `null`. */
  readonly generationConfig: Json | null;
  /** `tokenizer_config.json` as parsed, or `null`. */
  readonly tokenizerConfig: Json | null;
  /** `'tokenizer.json'` when the model has one, else `null`. */
  readonly tokenizerFile: string | null;
  /** Chat templates by name; the unnamed or `default` one is `'default'`. */
  readonly chatTemplates: ReadonlyMap<string, string>;
  readonly specialTokens: HfSpecialTokens;
  /** `add_bos_token` / `add_eos_token`, or `null` when the tokenizer decides. */
  readonly addBos: boolean | null;
  readonly addEos: boolean | null;
  /** BOS id: from `generation_config.json`, else `config.json`, else `null`. */
  readonly bosTokenId: number | null;
  /** End-of-sequence ids, from the same sources; possibly several. */
  readonly eosTokenIds: readonly number[];
  readonly padTokenId: number | null;
  readonly sampling: HfSampling;
  /** Sentence-transformers pooling, or `null` for a model without it. */
  readonly pooling: HfPooling | null;
  readonly weights: HfWeights;
  /**
   * `auto_map` classes ignored because the architecture is native, as
   * `file: key=class`; empty when no file has an `auto_map`.
   */
  readonly remoteCode: readonly string[];
}

/** Options for {@link readHfMetadata}. */
export interface ReadHfMetadataOptions extends ModelFileOptions {
  /**
   * Whether `config` names an architecture the runtime implements natively,
   * so its `auto_map` is ignored rather than refused. Without it no
   * architecture is native and every `auto_map` is refused.
   */
  readonly isNative?: (config: Readonly<Record<string, unknown>>) => boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function structure(files: ModelFiles, file: string, detail: string): ModelFileError {
  return new ModelFileError('structure', file, `${files.label}: ${file} ${detail}`);
}

async function optionalJson(
  files: ModelFiles,
  name: string,
  options: ModelFileOptions,
): Promise<Json | null> {
  return files.has(name) ? readJsonObject(files, name, options) : null;
}

/** Decide where the weights are, refusing formats that are not loaded. */
export function hfWeights(files: ModelFiles): HfWeights {
  if (files.has(SINGLE_FILE)) return { kind: 'single', file: SINGLE_FILE };
  if (files.has(INDEX_FILE)) return { kind: 'sharded', file: INDEX_FILE };
  const pickle = files.names.find(
    (name) => !name.includes('/') && /^pytorch_model.*\.bin(\.index\.json)?$/.test(name),
  );
  if (pickle !== undefined) {
    throw new UnsupportedModelError(
      files.label,
      { kind: 'weights', name: pickle },
      `weights are only in PyTorch pickle form (${pickle}), which can run code when loaded; ` +
        'publish or convert them to safetensors',
    );
  }
  if (files.has('adapter_config.json')) {
    throw new UnsupportedModelError(
      files.label,
      { kind: 'weights', name: 'adapter_config.json' },
      'this is a PEFT adapter, not a model; load its base model instead',
    );
  }
  const other = files.names.filter((name) => !name.includes('/') && name.endsWith('.safetensors'));
  if (other.length > 0) {
    throw new ModelFileError(
      'missing',
      SINGLE_FILE,
      `${files.label} has safetensors files (${other.join(', ')}) but neither ${SINGLE_FILE} ` +
        `nor ${INDEX_FILE} to say which are the model`,
    );
  }
  throw new ModelFileError(
    'missing',
    SINGLE_FILE,
    `${files.label} has no weights: neither ${SINGLE_FILE} nor ${INDEX_FILE}`,
  );
}

/** The classes an `auto_map` names, as `key=class`. */
function autoMapClasses(autoMap: unknown): string[] {
  if (isRecord(autoMap)) {
    return Object.entries(autoMap).map(([key, value]) => `${key}=${String(value)}`);
  }
  return Array.isArray(autoMap) ? autoMap.map(String) : [String(autoMap)];
}

/**
 * Check one file's `auto_map`: refuse it unless `allowed`, else record its
 * classes in `ignored`. `why` says why it is not allowed, for the message.
 */
function checkRemoteCode(
  files: ModelFiles,
  file: string,
  json: Json | null,
  allowed: boolean,
  why: string,
  ignored: string[],
): void {
  const autoMap = json?.auto_map;
  if (autoMap === undefined || autoMap === null) return;
  const classes = autoMapClasses(autoMap);
  if (allowed) {
    for (const name of classes) ignored.push(`${file}: ${name}`);
    return;
  }
  throw new UnsupportedModelError(
    files.label,
    { kind: 'remote-code', name: classes[0] ?? 'auto_map' },
    `${file} sets auto_map (${classes.join(', ')}) and ${why}: the model needs custom ` +
      'Python code (trust_remote_code), which is never run',
  );
}

function tokenString(files: ModelFiles, config: Json | null, key: string): string | null {
  const value = config?.[key];
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value;
  if (isRecord(value) && typeof value.content === 'string') return value.content;
  throw structure(
    files,
    'tokenizer_config.json',
    `has a ${key} that is neither a string nor a token`,
  );
}

function optionalBoolean(files: ModelFiles, config: Json | null, key: string, file: string) {
  const value = config?.[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'boolean')
    throw structure(files, file, `has a ${key} that is not a boolean`);
  return value;
}

function tokenId(value: unknown): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined;
}

/** A token id key: `generation_config.json` first, then `config.json`. */
function idFrom(
  files: ModelFiles,
  key: string,
  generation: Json | null,
  config: Json,
): number | null {
  for (const [file, json] of [
    ['generation_config.json', generation],
    ['config.json', config],
  ] as const) {
    if (json === null || !(key in json)) continue;
    const id = tokenId(json[key]);
    if (id === undefined) throw structure(files, file, `has a ${key} that is not a token id`);
    return id;
  }
  return null;
}

function eosIds(files: ModelFiles, generation: Json | null, config: Json): readonly number[] {
  for (const [file, json] of [
    ['generation_config.json', generation],
    ['config.json', config],
  ] as const) {
    if (json === null || !('eos_token_id' in json)) continue;
    const value = json.eos_token_id;
    if (value === null) return Object.freeze([]);
    const list = Array.isArray(value) ? value : [value];
    const ids = list.map(tokenId);
    if (ids.some((id) => id === undefined || id === null)) {
      throw structure(files, file, 'has an eos_token_id that is not a token id or list of them');
    }
    return Object.freeze([...new Set(ids as number[])]);
  }
  return Object.freeze([]);
}

function sampling(files: ModelFiles, generation: Json | null): HfSampling {
  if (generation === null) return Object.freeze({});
  const out: Record<string, number | boolean> = {};
  const numeric: [string, string, (n: number) => boolean][] = [
    ['temperature', 'temperature', (n) => n >= 0],
    ['top_p', 'topP', (n) => n > 0 && n <= 1],
    ['top_k', 'topK', (n) => Number.isSafeInteger(n) && n >= 0],
    ['min_p', 'minP', (n) => n >= 0 && n <= 1],
    ['repetition_penalty', 'repetitionPenalty', (n) => n > 0],
    ['max_new_tokens', 'maxNewTokens', (n) => Number.isSafeInteger(n) && n > 0],
  ];
  for (const [key, field, valid] of numeric) {
    const value = generation[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || !valid(value)) {
      throw structure(files, 'generation_config.json', `has an invalid ${key}: ${String(value)}`);
    }
    out[field] = value;
  }
  const doSample = optionalBoolean(files, generation, 'do_sample', 'generation_config.json');
  if (doSample !== null) out.doSample = doSample;
  return Object.freeze(out) as HfSampling;
}

/** Chat templates, preferring the dedicated files as transformers does. */
async function chatTemplates(
  files: ModelFiles,
  tokenizerConfig: Json | null,
  options: ModelFileOptions,
): Promise<ReadonlyMap<string, string>> {
  const templates = new Map<string, string>();
  let source: unknown;
  let file: string;
  if (files.has('chat_template.jinja')) {
    templates.set('default', await readText(files, 'chat_template.jinja', options));
    return templates;
  }
  if (files.has('chat_template.json')) {
    file = 'chat_template.json';
    source = (await readJsonObject(files, file, options)).chat_template;
    if (source === undefined) throw structure(files, file, 'has no chat_template');
  } else {
    file = 'tokenizer_config.json';
    source = tokenizerConfig?.chat_template;
    if (source === undefined || source === null) return templates;
  }
  if (typeof source === 'string') {
    templates.set('default', source);
    return templates;
  }
  if (!Array.isArray(source)) {
    throw structure(files, file, 'has a chat_template that is neither a string nor a list');
  }
  for (const entry of source) {
    if (!isRecord(entry) || typeof entry.name !== 'string' || typeof entry.template !== 'string') {
      throw structure(files, file, 'has a chat_template entry without a string name and template');
    }
    if (templates.has(entry.name)) {
      throw structure(files, file, `names chat template ${JSON.stringify(entry.name)} twice`);
    }
    templates.set(entry.name, entry.template);
  }
  return templates;
}

const POOLING_MODES: readonly [string, HfPooling['mode']][] = [
  ['pooling_mode_cls_token', 'cls'],
  ['pooling_mode_mean_tokens', 'mean'],
  ['pooling_mode_max_tokens', 'max'],
  ['pooling_mode_lasttoken', 'last'],
];
const UNSUPPORTED_POOLING = [
  'pooling_mode_mean_sqrt_len_tokens',
  'pooling_mode_weightedmean_tokens',
];
const MODULE_PREFIX = 'sentence_transformers.models.';

/** Sentence-transformers pooling from `modules.json`, or `null` without one. */
async function pooling(files: ModelFiles, options: ModelFileOptions): Promise<HfPooling | null> {
  if (!files.has('modules.json')) return null;
  const modules = await readJson(files, 'modules.json', options);
  if (!Array.isArray(modules)) throw structure(files, 'modules.json', 'is not a list');
  let poolingPath: string | null = null;
  let normalize = false;
  for (const module of modules) {
    if (!isRecord(module) || typeof module.type !== 'string' || typeof module.path !== 'string') {
      throw structure(files, 'modules.json', 'has an entry without a string type and path');
    }
    const type = module.type.startsWith(MODULE_PREFIX)
      ? module.type.slice(MODULE_PREFIX.length)
      : module.type;
    if (type === 'Transformer') continue;
    if (type === 'Normalize') {
      normalize = true;
      continue;
    }
    if (type === 'Pooling' && poolingPath === null) {
      poolingPath = module.path;
      continue;
    }
    throw new UnsupportedModelError(
      files.label,
      { kind: 'config-value', name: 'modules.json', value: module.type },
      `sentence-transformers module ${module.type} is not supported`,
    );
  }
  if (poolingPath === null) {
    throw new UnsupportedModelError(
      files.label,
      { kind: 'config-value', name: 'modules.json', value: null },
      'sentence-transformers modules.json has no Pooling module',
    );
  }
  const configName = poolingPath === '' ? 'config.json' : `${poolingPath}/config.json`;
  const config = await readJsonObject(files, configName, options);
  for (const key of UNSUPPORTED_POOLING) {
    if (config[key] === true) {
      throw new UnsupportedModelError(
        files.label,
        { kind: 'config-value', name: key, value: true },
        `pooling mode ${key} is not supported`,
      );
    }
  }
  const modes = POOLING_MODES.filter(([key]) => config[key] === true).map(([, mode]) => mode);
  if (modes.length !== 1) {
    throw new UnsupportedModelError(
      files.label,
      { kind: 'config-value', name: configName, value: modes },
      modes.length === 0
        ? `${configName} enables no pooling mode`
        : `${configName} enables several pooling modes (${modes.join(', ')}); only one is supported`,
    );
  }
  const includePrompt = optionalBoolean(files, config, 'include_prompt', configName) ?? true;
  return Object.freeze({ mode: modes[0]!, includePrompt, normalize });
}

/**
 * Read a transformers model's metadata. Requires `config.json`; every other
 * file is optional. Throws a `ModelFileError` for missing or malformed files
 * and an `UnsupportedModelError` for a model ruled out by its files alone,
 * including an `auto_map` that `options.isNative` does not excuse.
 */
export async function readHfMetadata(
  files: ModelFiles,
  options: ReadHfMetadataOptions = {},
): Promise<HfMetadata> {
  if (!files.has('config.json')) {
    throw new ModelFileError(
      'missing',
      'config.json',
      `${files.label} has no config.json, so it is not a transformers model`,
    );
  }
  const config = await readJsonObject(files, 'config.json', options);
  const native = options.isNative?.(config) ?? false;
  const remoteCode: string[] = [];
  const notNative = 'its architecture is not implemented natively';
  checkRemoteCode(files, 'config.json', config, native, notNative, remoteCode);
  const weights = hfWeights(files);
  const generationConfig = await optionalJson(files, 'generation_config.json', options);
  const tokenizerConfig = await optionalJson(files, 'tokenizer_config.json', options);
  const tokenizerFile = files.has('tokenizer.json') ? 'tokenizer.json' : null;
  checkRemoteCode(
    files,
    'tokenizer_config.json',
    tokenizerConfig,
    native && tokenizerFile !== null,
    native ? 'there is no tokenizer.json describing the tokenizer as data' : notNative,
    remoteCode,
  );
  return Object.freeze({
    config,
    generationConfig,
    tokenizerConfig,
    tokenizerFile,
    chatTemplates: await chatTemplates(files, tokenizerConfig, options),
    specialTokens: Object.freeze({
      bos: tokenString(files, tokenizerConfig, 'bos_token'),
      eos: tokenString(files, tokenizerConfig, 'eos_token'),
      pad: tokenString(files, tokenizerConfig, 'pad_token'),
      unk: tokenString(files, tokenizerConfig, 'unk_token'),
    }),
    addBos: optionalBoolean(files, tokenizerConfig, 'add_bos_token', 'tokenizer_config.json'),
    addEos: optionalBoolean(files, tokenizerConfig, 'add_eos_token', 'tokenizer_config.json'),
    bosTokenId: idFrom(files, 'bos_token_id', generationConfig, config),
    eosTokenIds: eosIds(files, generationConfig, config),
    padTokenId: idFrom(files, 'pad_token_id', generationConfig, config),
    sampling: sampling(files, generationConfig),
    pooling: await pooling(files, options),
    weights,
    remoteCode: Object.freeze(remoteCode),
  });
}

/** Options for {@link openHfCheckpoint}. */
export interface OpenHfCheckpointOptions extends SafetensorsLimits, ModelFileOptions {}

/**
 * Open a transformers model's weights. Each shard is fetched (for a hub
 * model) and its header validated as the checkpoint opens; tensor bytes are
 * read later, one tensor at a time.
 */
export async function openHfCheckpoint(
  files: ModelFiles,
  options: OpenHfCheckpointOptions = {},
): Promise<SafetensorsCheckpoint> {
  const weights = hfWeights(files);
  const path = await files.path(weights.file, options);
  const fetch = { signal: options.signal };
  // A hub cache path is a content digest with no extension, so the kind
  // comes from the repository's file name rather than the path.
  return openSafetensorsCheckpoint(path, {
    kind: weights.kind === 'sharded' ? 'index' : 'file',
    fs: files.fs,
    maxBytes: options.maxBytes,
    maxHeaderBytes: options.maxHeaderBytes,
    locateShard: (shard) => files.path(shard, fetch),
  });
}
