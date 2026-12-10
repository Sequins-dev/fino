/**
 * internal:llm/hf-spec — a `ModelSpec` from a transformers `config.json`.
 *
 * {@link hfModelSpec} takes what `internal:llm/hf` read (the parsed
 * `config.json` and the generation token ids) and the safetensors
 * checkpoint's tensor directory, finds the registry entry for the config's
 * `model_type`, and fills the spec through that entry. Nothing but headers
 * has been read at this point, so every refusal happens before any weight
 * is loaded:
 *
 * - a modality tower (`vision_config`, …) or a `quantization_config`;
 * - remote code (`auto_map`) for a configuration that is not native (see
 *   {@link isNativeHfConfig}); for a native one, the `auto_map` is ignored,
 *   as transformers ignores it without `trust_remote_code`;
 * - a `model_type` no entry matches, or an `architectures` class the entry
 *   does not run (a classification head, say);
 * - a key the entry does not declare;
 * - a declared key with a value that is not implemented: RoPE types other
 *   than `default`, `linear`, and `llama3` (YaRN, dynamic NTK, longrope, …)
 *   or ones the family's transformers class does not run, partial rotation
 *   for a family that rotates whole heads, logit soft-capping, an activation
 *   other than SiLU or GELU, Gemma's bidirectional attention, Qwen2's
 *   `use_mrope`;
 * - a tensor stored in a dtype other than `F32`, `F16`, or `BF16`, or a
 *   tensor no parameter consumes.
 *
 * A sliding window is not refused: it cannot change results while a sequence
 * fits inside it, so the spec records it and the decoder limits its cache to
 * that many positions.
 *
 * Malformed values (a negative width, a string where a number belongs)
 * throw a `ModelFileError` naming `config.json`.
 *
 * @internal
 */
import { ModelFileError, UnsupportedModelError } from 'internal:llm/errors';
import type { HfMetadata } from 'internal:llm/hf';
import {
  ConfigReader,
  HF_MODALITY_KEYS,
  HF_ROPE_KEYS,
  HF_SHARED_IGNORED,
  HF_SHARED_KEYS,
  FAMILIES,
  hfEntry,
  mapWeights,
  type DirectoryTensor,
  type FamilyEntry,
  type HfRecipe,
} from 'internal:llm/registry';
import {
  finishModelSpec,
  type MlpSpec,
  type ModelShape,
  type ModelSpec,
  type RopeScaling,
  type RopeSpec,
} from 'internal:llm/spec';
import { SAFETENSORS_DTYPE_NAMES } from 'internal:tensor/safetensors';
import type { DType } from 'internal:tensor/dtype';

const CONFIG = 'config.json';

/** The ggml storage type for each safetensors dtype the decoder loads. */
const LOADED_DTYPES: Partial<Record<DType, string>> = { f32: 'F32', f16: 'F16', bf16: 'BF16' };

/** A safetensors tensor's directory entry, as `internal:tensor/checkpoint` lists it. */
export interface HfTensorInfo {
  readonly name: string;
  readonly dtype: DType | string;
  readonly shape: readonly number[];
}

/** What {@link hfModelSpec} reads from `internal:llm/hf`'s metadata. */
export type HfSpecInput = Pick<HfMetadata, 'config' | 'bosTokenId' | 'eosTokenIds' | 'padTokenId'>;

type Json = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

class Reader {
  readonly label: string;
  readonly config: ConfigReader;

  constructor(label: string, config: ConfigReader) {
    this.label = label;
    this.config = config;
  }

  malformed(key: string, detail: string): ModelFileError {
    return new ModelFileError('structure', CONFIG, `${this.label}: ${CONFIG} ${key} ${detail}`);
  }

  refuse(key: string, value: unknown, detail: string): UnsupportedModelError {
    return new UnsupportedModelError(
      this.label,
      { kind: 'config-value', name: key, value },
      `${key} = ${JSON.stringify(value)} is not supported: ${detail}`,
    );
  }

  /** A positive integer; `fallback` when the key is absent or `null`. */
  integer(key: string, fallback?: number): number {
    const value = this.config.get(key);
    if (value === undefined || value === null) {
      if (fallback === undefined) throw this.malformed(key, 'is missing');
      return fallback;
    }
    if (!Number.isSafeInteger(value) || (value as number) <= 0) {
      throw this.malformed(key, `must be a positive integer, not ${JSON.stringify(value)}`);
    }
    return value as number;
  }

  number(key: string, fallback?: number): number {
    const value = this.config.get(key);
    if (value === undefined || value === null) {
      if (fallback === undefined) throw this.malformed(key, 'is missing');
      return fallback;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw this.malformed(key, `must be a non-negative number, not ${JSON.stringify(value)}`);
    }
    return value;
  }

  boolean(key: string, fallback: boolean): boolean {
    const value = this.config.get(key);
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'boolean')
      throw this.malformed(key, `must be a boolean, not ${JSON.stringify(value)}`);
    return value;
  }

  /** Refuse any value of `key` but absent, `null`, or `false`. */
  absent(key: string, detail: string): void {
    const value = this.config.get(key);
    if (value !== undefined && value !== null && value !== false)
      throw this.refuse(key, value, detail);
  }
}

function refuseArchitecture(label: string, name: string, detail: string): never {
  throw new UnsupportedModelError(label, { kind: 'architecture', name }, detail);
}

/**
 * Whether `config` names an architecture implemented natively: its
 * `model_type` has a registry entry that runs every class in
 * `architectures`. transformers without `trust_remote_code` uses its own
 * class in this case and ignores an `auto_map`, and so does this runtime;
 * pass it to `readHfMetadata` as `isNative`.
 */
export function isNativeHfConfig(config: Readonly<Record<string, unknown>>): boolean {
  const modelType = config.model_type;
  if (typeof modelType !== 'string') return false;
  const entry = hfEntry(modelType);
  if (!entry) return false;
  const classes = config.architectures;
  if (classes === undefined || classes === null) return true;
  return (
    Array.isArray(classes) &&
    classes.every((c) => typeof c === 'string' && entry.hf.architectures.includes(c))
  );
}

/** The entry for `config`, refusing towers, quantization, remote code, and unknown architectures. */
function matchEntry(label: string, config: Json): FamilyEntry {
  const autoMap = config.auto_map;
  if (autoMap !== undefined && autoMap !== null && !isNativeHfConfig(config)) {
    const first = isRecord(autoMap) ? Object.entries(autoMap)[0] : undefined;
    throw new UnsupportedModelError(
      label,
      { kind: 'remote-code', name: first ? `${first[0]}=${String(first[1])}` : 'auto_map' },
      `${CONFIG} sets auto_map and its architecture is not implemented natively: the model ` +
        'needs custom Python code (trust_remote_code), which is never run',
    );
  }
  for (const key of HF_MODALITY_KEYS) {
    if (config[key] !== undefined && config[key] !== null) {
      throw new UnsupportedModelError(
        label,
        { kind: 'modality', name: key },
        `${CONFIG} has a ${key}: multimodal models are not supported yet`,
      );
    }
  }
  const quantization = config.quantization_config;
  if (quantization !== undefined && quantization !== null) {
    const method = isRecord(quantization)
      ? String(quantization.quant_method ?? 'unknown')
      : 'unknown';
    throw new UnsupportedModelError(
      label,
      { kind: 'quantization', name: method },
      `quantization_config.quant_method = ${JSON.stringify(method)} is not supported; ` +
        'load a full-precision checkpoint or a GGUF file',
    );
  }
  const modelType = config.model_type;
  if (typeof modelType !== 'string') {
    throw new ModelFileError('structure', CONFIG, `${label}: ${CONFIG} has no string model_type`);
  }
  const supported = FAMILIES.map((f) => f.hf.modelTypes.join(', ')).join(', ');
  const entry = hfEntry(modelType);
  if (!entry) {
    refuseArchitecture(
      label,
      modelType,
      `model_type ${JSON.stringify(modelType)} is not supported; supported: ${supported}`,
    );
  }
  const classes = config.architectures;
  if (classes !== undefined && classes !== null) {
    if (!Array.isArray(classes) || classes.some((c) => typeof c !== 'string')) {
      throw new ModelFileError(
        'structure',
        CONFIG,
        `${label}: ${CONFIG} architectures is not a list of class names`,
      );
    }
    for (const name of classes as string[]) {
      if (!entry.hf.architectures.includes(name)) {
        refuseArchitecture(
          label,
          name,
          `architecture ${name} is not supported for model_type ${modelType}; ` +
            `supported: ${entry.hf.architectures.join(', ')}`,
        );
      }
    }
  }
  return entry;
}

type Activation = Pick<MlpSpec, 'kind' | 'activation'>;

function activationNamed(reader: Reader, key: string, value: unknown): Activation {
  switch (value) {
    case 'silu':
    case 'swish':
      return { kind: 'swiglu', activation: 'silu' };
    case 'gelu':
      return { kind: 'geglu', activation: 'gelu' };
    case 'gelu_pytorch_tanh':
    case 'gelu_new':
      return { kind: 'geglu', activation: 'geluTanh' };
    default:
      throw reader.refuse(
        key,
        value,
        'supported activations: silu, gelu, gelu_pytorch_tanh, gelu_new',
      );
  }
}

/** The feed-forward activation, reconciling the recipe's key with its older alias. */
function activationOf(reader: Reader, recipe: HfRecipe): Activation {
  const key = recipe.activationKey;
  let value = reader.config.get(key);
  if (value === 'gelu' && recipe.geluMeansTanh) value = 'gelu_pytorch_tanh';
  const activation = activationNamed(reader, key, value);
  const alias = recipe.activationAlias;
  if (alias === null) return activation;
  const aliasValue = reader.config.get(alias);
  if (aliasValue === null || aliasValue === undefined) return activation;
  const older = activationNamed(reader, alias, aliasValue);
  if (older.activation !== activation.activation) {
    throw reader.refuse(
      alias,
      aliasValue,
      `it disagrees with ${key} = ${JSON.stringify(value)}, so transformers 4 and 5 ` +
        'would compute different activations',
    );
  }
  return activation;
}

/**
 * RoPE from `rope_parameters` (transformers 5) or `rope_theta`,
 * `rope_scaling`, and `partial_rotary_factor` (earlier versions).
 */
function ropeOf(reader: Reader, headDim: number, entry: FamilyEntry): RopeSpec {
  const { config } = reader;
  const { recipe } = entry.hf;
  const topLevelPartial = entry.hf.keys.includes('partial_rotary_factor');
  const params = config.get('rope_parameters');
  const legacy = config.get('rope_scaling');
  const topPartial = topLevelPartial ? config.get('partial_rotary_factor') : undefined;
  let source: 'rope_parameters' | 'rope_scaling' | null = null;
  let values: Json = {};
  if (params !== undefined && params !== null) {
    if (!isRecord(params)) throw reader.malformed('rope_parameters', 'is not an object');
    if (Object.values(params).some(isRecord)) {
      throw reader.refuse(
        'rope_parameters',
        params,
        'per-layer-type RoPE parameters are not supported',
      );
    }
    source = 'rope_parameters';
    values = params;
  } else if (legacy !== undefined && legacy !== null) {
    if (!isRecord(legacy)) throw reader.malformed('rope_scaling', 'is not an object');
    source = 'rope_scaling';
    values = legacy;
  }
  const typeKey = 'rope_type' in values ? 'rope_type' : 'type';
  const type = values[typeKey] ?? 'default';
  const name = `${source ?? 'rope_scaling'}.${typeKey}`;
  if (type !== 'default' && type !== 'linear' && type !== 'llama3') {
    throw reader.refuse(name, type, 'supported RoPE types: default, linear, llama3');
  }
  if (!recipe.ropeTypes.includes(type)) {
    throw reader.refuse(
      name,
      type,
      `${entry.name} models run RoPE types ${recipe.ropeTypes.join(', ')} in transformers`,
    );
  }
  for (const key of Object.keys(values)) {
    if (!HF_ROPE_KEYS.includes(key)) {
      throw new UnsupportedModelError(
        reader.label,
        { kind: 'config-key', name: `${source}.${key}` },
        `${source}.${key} is not a recognized RoPE parameter`,
      );
    }
  }
  const field = (key: string, fallback?: number): number => {
    const value = values[key];
    if (value === undefined || value === null) {
      if (fallback === undefined) throw reader.malformed(`${source}.${key}`, 'is missing');
      return fallback;
    }
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw reader.malformed(
        `${source}.${key}`,
        `must be a positive number, not ${JSON.stringify(value)}`,
      );
    }
    return value;
  };
  const base = field('rope_theta', reader.number('rope_theta', 10000));
  let partial = field('partial_rotary_factor', 1);
  if (
    values.partial_rotary_factor === undefined &&
    topPartial !== undefined &&
    topPartial !== null
  ) {
    partial = reader.number('partial_rotary_factor');
  }
  if (!(partial > 0 && partial <= 1)) {
    throw reader.malformed('partial_rotary_factor', `must be in (0, 1], not ${partial}`);
  }
  if (partial !== 1 && !recipe.partialRotary) {
    throw reader.refuse(
      'partial_rotary_factor',
      partial,
      `transformers rotates whole heads for ${entry.name} models`,
    );
  }
  const dims = Math.floor(headDim * partial);
  if (dims <= 0 || dims % 2 !== 0) {
    throw reader.refuse(
      'partial_rotary_factor',
      partial,
      `it rotates ${dims} of ${headDim} dimensions; an even count is required`,
    );
  }
  let scaling: RopeScaling = { type: 'none' };
  if (type === 'linear') scaling = { type: 'linear', factor: field('factor') };
  if (type === 'llama3') {
    scaling = {
      type: 'llama3',
      factor: field('factor'),
      lowFreqFactor: field('low_freq_factor'),
      highFreqFactor: field('high_freq_factor'),
      originalMaxPositions: field('original_max_position_embeddings'),
    };
    if (scaling.highFreqFactor <= scaling.lowFreqFactor) {
      throw reader.malformed(`${source}.high_freq_factor`, 'must exceed low_freq_factor');
    }
  }
  // transformers rotates the two halves of each head for every family here.
  return { base, dims, mode: 'neox', scaling };
}

/** The sliding window, or `null` when it never applies within the context. */
function windowOf(
  reader: Reader,
  entry: FamilyEntry,
  layers: number,
  maxPositions: number,
): number | null {
  const { recipe } = entry.hf;
  if (recipe.window === 'none') return null;
  let slides = true;
  if (recipe.window === 'qwen') {
    const use = reader.boolean('use_sliding_window', false);
    const firstWindowed = reader.integer('max_window_layers', layers);
    const types = reader.config.get('layer_types');
    let layerTypes: string[];
    if (types === undefined || types === null) {
      layerTypes = Array.from({ length: layers }, (_, i) =>
        use && i >= firstWindowed ? 'sliding_attention' : 'full_attention',
      );
    } else {
      if (!Array.isArray(types) || types.length !== layers) {
        throw reader.malformed('layer_types', `must list ${layers} layer types`);
      }
      for (const type of types) {
        if (type !== 'full_attention' && type !== 'sliding_attention') {
          throw reader.refuse(
            'layer_types',
            type,
            'supported layer types: full_attention, sliding_attention',
          );
        }
      }
      layerTypes = types as string[];
    }
    slides = use && layerTypes.includes('sliding_attention');
  }
  const raw = reader.config.get('sliding_window');
  if (!slides || raw === null || raw === undefined) return null;
  const window = reader.integer('sliding_window');
  return window < maxPositions ? window : null;
}

/** Map a checkpoint's tensors to the loader's view: ggml type names, `null` for unloadable dtypes. */
export function hfDirectory(tensors: readonly HfTensorInfo[]): DirectoryTensor[] {
  return tensors.map((t) => ({
    name: t.name,
    type: LOADED_DTYPES[t.dtype as DType] ?? null,
    dtype: SAFETENSORS_DTYPE_NAMES[t.dtype as DType] ?? String(t.dtype),
    shape: t.shape,
  }));
}

/**
 * Everything of a transformers decoder's spec but its weight map, from its
 * configuration alone: every configuration refusal happens here, before a
 * checkpoint is opened. Returns the registry entry with it.
 */
export function hfModelShape(
  input: HfSpecInput,
  label: string,
): { shape: ModelShape; entry: FamilyEntry } {
  const json = input.config;
  const entry = matchEntry(label, json);
  const { hf } = entry;
  const config = new ConfigReader(
    new Map(Object.entries(json)),
    [...HF_SHARED_KEYS, ...hf.keys],
    [...HF_SHARED_IGNORED, ...hf.ignored],
    hf.defaults,
  );
  const unknown = config.undeclared();
  if (unknown !== undefined) {
    throw new UnsupportedModelError(
      label,
      { kind: 'config-key', name: unknown },
      `${CONFIG} key ${unknown} is not recognized for ${entry.name} models and may change the computation`,
    );
  }
  const reader = new Reader(label, config);
  reader.absent('attn_logit_softcapping', 'attention logit soft-capping is not implemented');
  reader.absent('final_logit_softcapping', 'final logit soft-capping is not implemented');
  config.get('quantization_config');
  if (hf.keys.includes('use_bidirectional_attention')) {
    reader.absent('use_bidirectional_attention', 'only causal attention is implemented');
  }
  if (hf.keys.includes('use_mrope')) {
    reader.absent('use_mrope', 'multimodal RoPE is not implemented');
  }
  const hidden = reader.integer('hidden_size');
  const heads = reader.integer('num_attention_heads');
  const kvHeads = reader.integer('num_key_value_heads', heads);
  if (heads % kvHeads !== 0) {
    throw reader.malformed(
      'num_attention_heads',
      `${heads} is not a multiple of num_key_value_heads ${kvHeads}`,
    );
  }
  const headDefault = hidden % heads === 0 ? hidden / heads : undefined;
  const headDim = reader.integer('head_dim', headDefault);
  const layers = reader.integer('num_hidden_layers');
  const maxPositions = reader.integer('max_position_embeddings');
  const { recipe } = hf;
  const attentionBias =
    hf.keys.includes('attention_bias') && reader.boolean('attention_bias', false);
  if (attentionBias && recipe.attentionBias === 'refuse') {
    throw reader.refuse(
      'attention_bias',
      true,
      `${entry.name} attention biases are not implemented`,
    );
  }
  const qkvBias =
    recipe.qkvBias === 'always' || (recipe.qkvBias === 'attention_bias' && attentionBias);
  const outBias = recipe.outBias === 'attention_bias' && attentionBias;
  const mlpBias = recipe.mlpBias === 'mlp_bias' && reader.boolean('mlp_bias', false);
  const tied = reader.boolean('tie_word_embeddings', false);
  const shape: ModelShape = {
    kind: 'decoder',
    family: entry.name,
    format: 'safetensors',
    layers,
    hidden,
    intermediate: reader.integer('intermediate_size'),
    vocab: reader.integer('vocab_size'),
    maxPositions,
    attention: {
      heads,
      kvHeads,
      headDim,
      qkvBias,
      outBias,
      qkNorm: recipe.qkNorm,
      causal: true,
      window: windowOf(reader, entry, layers, maxPositions),
      scale: 1 / Math.sqrt(headDim),
      softcap: null,
    },
    rope: ropeOf(reader, headDim, entry),
    norm: { kind: 'rms', epsilon: reader.number('rms_norm_eps'), offset: recipe.normOffset },
    mlp: { ...activationOf(reader, recipe), bias: mlpBias },
    tiedEmbeddings: tied,
    embedScale: recipe.embedScale ? Math.fround(Math.sqrt(hidden)) : 1,
    finalSoftcap: null,
    tokens: {
      bos: input.bosTokenId,
      eos: [...input.eosTokenIds],
      pad: input.padTokenId,
    },
  };
  return { shape, entry };
}

/**
 * The spec of a transformers decoder: `input` is what `readHfMetadata`
 * returned, `tensors` the checkpoint's tensor directory, and `label` the
 * model's path or `repo@commit` for messages. Throws an
 * `UnsupportedModelError` for anything not implemented and a
 * `ModelFileError` for a malformed config or a missing or misshapen tensor.
 */
export function hfModelSpec(
  input: HfSpecInput,
  tensors: readonly HfTensorInfo[],
  label: string,
): ModelSpec {
  const { shape, entry } = hfModelShape(input, label);
  const { hf } = entry;
  const tied = shape.tiedEmbeddings;
  const recipe = hf.recipe;
  const head = hf.weights.global.head!;
  const weights = mapWeights(shape, hf.weights, hfDirectory(tensors), {
    label,
    file: 'model.safetensors',
    normOffset: recipe.normOffset,
    // A tied checkpoint may still carry its (identical) head; transformers ignores it.
    ignore: tied ? [head] : [],
  });
  return finishModelSpec({ ...shape, weights });
}
