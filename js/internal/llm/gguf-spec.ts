/**
 * internal:llm/gguf-spec — a `ModelSpec` from GGUF metadata.
 *
 * {@link ggufModelSpec} reads `general.architecture`, finds its registry
 * entry, and fills the spec from the `<arch>.*` keys and the tensor
 * directory, as llama.cpp interprets them:
 *
 * - the key/value head count defaults to the head count, the head width to
 *   `embedding_length / head_count`, the RoPE base to 10000, and the norm
 *   epsilon to 1e-5;
 * - the linear RoPE factor is `rope.scaling.factor`, else the older
 *   `rope.scale_linear`; a file that names no scaling type but gives a
 *   factor scales linearly, and a factor of 0 means none;
 * - llama3 scaling arrives as the `rope_freqs.weight` tensor of
 *   per-frequency divisors, which the converter computed;
 * - attention biases, and QK-norm outside Qwen3, are used when the file has
 *   them, since GGUF metadata does not say;
 * - the output head is tied to the embedding when `output.weight` is absent.
 *
 * Every `<arch>.*` key must be one the entry declares; `general.*`,
 * `tokenizer.*`, and `quantize.*` describe the file rather than the
 * computation and are ignored. Mixture-of-experts files, value heads wider
 * or narrower than key heads, RoPE scaling types other than none and linear
 * (YaRN, LongRoPE), a RoPE attention factor, and split files are refused
 * with an `UnsupportedModelError` naming the key. Malformed metadata throws
 * a `ModelFileError`.
 *
 * @internal
 */
import type { GgufTensorInfo, GgufValue } from 'fino:format/gguf';
import { ModelFileError, UnsupportedModelError } from 'internal:llm/errors';
import {
  ConfigReader,
  GGUF_GLOBAL_KEYS,
  GGUF_IGNORED_PREFIXES,
  GGUF_SHARED_IGNORED,
  GGUF_SHARED_KEYS,
  FAMILIES,
  ggufEntry,
  mapWeights,
  type DirectoryTensor,
} from 'internal:llm/registry';
import {
  finishModelSpec,
  type ModelShape,
  type ModelSpec,
  type RopeScaling,
} from 'internal:llm/spec';

/** What {@link ggufModelSpec} reads of an open GGUF file. */
export interface GgufSpecInput {
  readonly metadata: ReadonlyMap<string, GgufValue>;
  readonly tensors: readonly GgufTensorInfo[];
}

/** Options for {@link ggufModelSpec}. */
export interface GgufSpecOptions {
  /** The file's path or name, for messages. Defaults to `'model.gguf'`. */
  label?: string;
}

class Reader {
  readonly label: string;
  readonly config: ConfigReader;
  readonly #prefix: string;

  constructor(label: string, config: ConfigReader, prefix: string) {
    this.label = label;
    this.config = config;
    this.#prefix = prefix;
  }

  key(name: string): string {
    return `${this.#prefix}${name}`;
  }

  malformed(key: string, detail: string): ModelFileError {
    return new ModelFileError('structure', this.label, `${this.label}: ${key} ${detail}`);
  }

  refuse(key: string, value: unknown, detail: string): UnsupportedModelError {
    return new UnsupportedModelError(
      this.label,
      { kind: 'config-value', name: key, value },
      detail,
    );
  }

  has(name: string): boolean {
    return this.config.has(this.key(name));
  }

  get(name: string): GgufValue | undefined {
    return this.config.get(this.key(name)) as GgufValue | undefined;
  }

  number(name: string, fallback?: number): number {
    const key = this.key(name);
    const value = this.config.get(key);
    if (value === undefined) {
      if (fallback === undefined) throw this.malformed(key, 'is missing');
      return fallback;
    }
    const n = typeof value === 'bigint' ? Number(value) : value;
    if (typeof n !== 'number' || !Number.isFinite(n)) throw this.malformed(key, 'must be a number');
    return n;
  }

  integer(name: string, fallback?: number): number {
    const n = this.number(name, fallback);
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw this.malformed(this.key(name), `must be a positive integer; got ${n}`);
    }
    return n;
  }
}

function tokenId(metadata: ReadonlyMap<string, GgufValue>, key: string): number | null {
  const value = metadata.get(key);
  const n = typeof value === 'bigint' ? Number(value) : value;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function directory(tensors: readonly GgufTensorInfo[]): DirectoryTensor[] {
  return tensors.map((t) => ({
    name: t.name,
    type: t.type.name,
    dtype: t.type.name,
    shape: t.shape,
  }));
}

/**
 * The spec of a GGUF decoder from its metadata and tensor directory; no
 * tensor data is read. Throws an `UnsupportedModelError` for anything not
 * implemented and a `ModelFileError` for malformed metadata or a missing or
 * misshapen tensor.
 */
export function ggufModelSpec(file: GgufSpecInput, options: GgufSpecOptions = {}): ModelSpec {
  const label = options.label ?? 'model.gguf';
  const { metadata } = file;
  const architecture = metadata.get('general.architecture');
  if (typeof architecture !== 'string') {
    throw new ModelFileError('structure', label, `${label}: general.architecture is missing`);
  }
  const entry = ggufEntry(architecture);
  if (!entry) {
    const supported = FAMILIES.flatMap((f) => f.gguf.architectures).join(', ');
    throw new UnsupportedModelError(
      label,
      { kind: 'architecture', name: architecture },
      `architecture '${architecture}' is not supported; supported: ${supported}`,
    );
  }
  const prefix = `${architecture}.`;
  const { gguf } = entry;
  const declared = [
    ...GGUF_GLOBAL_KEYS,
    ...[...GGUF_SHARED_KEYS, ...gguf.keys].map((k) => prefix + k),
  ];
  const ignored = [...GGUF_SHARED_IGNORED, ...gguf.ignored].map((k) => prefix + k);
  const config = new ConfigReader(metadata, declared, ignored);
  const unknown = config.undeclared((key) => GGUF_IGNORED_PREFIXES.some((p) => key.startsWith(p)));
  if (unknown !== undefined) {
    throw new UnsupportedModelError(
      label,
      { kind: 'config-key', name: unknown },
      `metadata key ${unknown} is not recognized for ${entry.name} models and may change the computation`,
    );
  }
  const r = new Reader(label, config, prefix);
  const splits = config.get('split.count');
  if (splits !== undefined && Number(splits) > 1) {
    throw r.refuse(
      'split.count',
      Number(splits),
      `split GGUF files are not supported; this is one of ${Number(splits)}`,
    );
  }
  for (const name of ['expert_count', 'expert_used_count']) {
    const experts = r.number(name, 0);
    if (experts > 0) {
      throw r.refuse(
        r.key(name),
        experts,
        `mixture-of-experts models are not supported; ${r.key(name)} is ${experts}`,
      );
    }
  }
  const hidden = r.integer('embedding_length');
  const heads = r.integer('attention.head_count');
  const kvHeads = r.integer('attention.head_count_kv', heads);
  if (heads % kvHeads !== 0) {
    throw r.malformed(
      r.key('attention.head_count'),
      `${heads} is not a multiple of head_count_kv ${kvHeads}`,
    );
  }
  if (!r.has('attention.key_length') && hidden % heads !== 0) {
    throw r.malformed(
      r.key('embedding_length'),
      `${hidden} is not a multiple of head_count ${heads}`,
    );
  }
  const headDim = r.integer('attention.key_length', hidden / heads);
  const valueDim = r.integer('attention.value_length', headDim);
  if (valueDim !== headDim) {
    throw r.refuse(
      r.key('attention.value_length'),
      valueDim,
      `attention.value_length ${valueDim} must equal attention.key_length ${headDim}`,
    );
  }
  const ropeDims = r.integer('rope.dimension_count', headDim);
  if (ropeDims > headDim || ropeDims % 2 !== 0) {
    throw r.malformed(
      r.key('rope.dimension_count'),
      `${ropeDims} must be even and at most ${headDim}`,
    );
  }
  const factorName = r.has('rope.scaling.factor') ? 'rope.scaling.factor' : 'rope.scale_linear';
  const scalingType = r.get('rope.scaling.type');
  let linear = 1;
  if (scalingType === 'linear' || (scalingType === undefined && r.has(factorName))) {
    const factor = r.number(factorName);
    if (factor < 0) throw r.malformed(r.key(factorName), `must not be negative; got ${factor}`);
    if (factor !== 0) linear = factor;
  } else if (scalingType !== undefined && scalingType !== 'none') {
    throw r.refuse(
      r.key('rope.scaling.type'),
      scalingType,
      `rope scaling '${String(scalingType)}' is not supported; supported: none, linear`,
    );
  } else {
    r.get(factorName);
  }
  const attnFactor = r.number('rope.scaling.attn_factor', 1);
  if (attnFactor !== 1) {
    throw r.refuse(
      r.key('rope.scaling.attn_factor'),
      attnFactor,
      'a RoPE attention factor is not supported',
    );
  }
  const has = (name: string) => file.tensors.some((t) => t.name === name);
  let scaling: RopeScaling = linear === 1 ? { type: 'none' } : { type: 'linear', factor: linear };
  if (has('rope_freqs.weight')) scaling = { type: 'factors', factor: linear };
  const contextLength = r.integer('context_length');
  const window = r.has('attention.sliding_window') ? r.integer('attention.sliding_window') : null;
  const tokens = metadata.get('tokenizer.ggml.tokens');
  const vocabFallback =
    Array.isArray(tokens) && tokens.length > 0
      ? tokens.length
      : file.tensors.find((t) => t.name === 'token_embd.weight')?.shape[0];
  const eos = tokenId(metadata, 'tokenizer.ggml.eos_token_id');
  const shape: ModelShape = {
    kind: 'decoder',
    family: entry.name,
    format: 'gguf',
    layers: r.integer('block_count'),
    hidden,
    intermediate: r.integer('feed_forward_length'),
    vocab: r.integer('vocab_size', vocabFallback),
    maxPositions: contextLength,
    attention: {
      heads,
      kvHeads,
      headDim,
      qkvBias: has('blk.0.attn_q.bias'),
      outBias: has('blk.0.attn_output.bias'),
      qkNorm: gguf.qkNorm === 'required' || has('blk.0.attn_q_norm.weight'),
      causal: true,
      window: window !== null && window < contextLength ? window : null,
      scale: 1 / Math.sqrt(headDim),
      softcap: null,
    },
    rope: {
      base: r.number('rope.freq_base', 10000),
      dims: ropeDims,
      mode: gguf.ropeMode,
      scaling,
    },
    norm: {
      kind: 'rms',
      epsilon: r.number('attention.layer_norm_rms_epsilon', 1e-5),
      offset: entry.hf.recipe.normOffset,
    },
    mlp: {
      kind: gguf.activation === 'silu' ? 'swiglu' : 'geglu',
      activation: gguf.activation,
      bias: false,
    },
    tiedEmbeddings: !has('output.weight'),
    embedScale: gguf.embedScale ? Math.fround(Math.sqrt(hidden)) : 1,
    finalSoftcap: null,
    tokens: {
      bos: tokenId(metadata, 'tokenizer.ggml.bos_token_id'),
      eos: eos === null ? [] : [eos],
      pad: tokenId(metadata, 'tokenizer.ggml.padding_token_id'),
    },
  };
  const weights = mapWeights(shape, gguf.weights, directory(file.tensors), { label, file: label });
  return finishModelSpec({ ...shape, weights });
}
