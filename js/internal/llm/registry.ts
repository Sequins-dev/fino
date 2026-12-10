/**
 * internal:llm/registry — one declarative entry per decoder architecture.
 *
 * An entry says, for each of the two formats:
 *
 * - which configurations it matches: transformers `model_type` and
 *   `architectures` classes, or GGUF `general.architecture`;
 * - every configuration key it reads, every key it knowingly ignores
 *   (because it cannot change the computation), and the defaults
 *   transformers applies to keys a `config.json` omits;
 * - the recipe: which blocks and options the decoder composes (biases,
 *   QK-norm, activation, `(1 + w)` norms, embedding scale, RoPE layout); and
 * - how source tensor names map to canonical parameter names, including
 *   fused tensors that are split by rows at load.
 *
 * The front ends (`internal:llm/hf-spec` and `internal:llm/gguf-spec`)
 * interpret entries; nothing here reads a file.
 *
 * ## Declared keys
 *
 * A configuration key that no entry declares refuses the model with an
 * `UnsupportedModelError` naming the key, because an unknown key may change
 * the computation; supporting it is a reviewed change with a fixture. Keys
 * are read through a {@link ConfigReader}, which also refuses to read a key
 * the entry did not declare, so an entry cannot consume a key silently.
 * Shared lists hold the keys every transformers decoder reads or ignores.
 *
 * ## Weight names
 *
 * {@link mapWeights} builds a spec's weight map from an entry's names and a
 * file's tensor directory. A tensor the recipe needs but the file lacks is a
 * `ModelFileError` naming both names; a tensor the file has but no
 * parameter consumes is an `UnsupportedModelError`, unless the entry
 * declares it ignorable (rotary `inv_freq` buffers), because a leftover
 * tensor usually means a component the recipe does not implement.
 *
 * @internal
 */
import { ModelFileError, UnsupportedModelError } from 'internal:llm/errors';
import { requiredWeights, type ModelShape, type WeightRef } from 'internal:llm/spec';

/** Source tensor names for each canonical parameter; `{i}` is the layer index. */
export interface WeightNames {
  /** `embed`, `norm`, `head`, and `ropeFreqs`. */
  readonly global: Readonly<Record<string, string>>;
  /** Per-layer parameters by their name after `layers.<i>.`, such as `attn.q.bias`. */
  readonly layer: Readonly<Record<string, string>>;
  /**
   * Fused source tensors: the source name pattern, and the per-layer
   * parameters it holds, in row order. Each takes as many rows as its
   * canonical shape has.
   */
  readonly fused?: Readonly<Record<string, readonly string[]>>;
  /** Source tensors that are never weights, as patterns with `{i}`. */
  readonly ignorable?: readonly string[];
}

/** What the decoder composes for a family, beyond what its configuration says. */
export interface HfRecipe {
  /** Where the query/key/value biases come from. */
  readonly qkvBias: 'always' | 'never' | 'attention_bias';
  /**
   * What `attention_bias: true` does: `'load'` loads the biases
   * {@link HfRecipe.qkvBias} and {@link HfRecipe.outBias} name, and
   * `'refuse'` refuses the model, for a family whose transformers class has
   * no attention biases (Phi-3's fused projection has none).
   */
  readonly attentionBias: 'load' | 'refuse';
  /** Where the output projection's bias comes from. */
  readonly outBias: 'never' | 'attention_bias';
  /** Where the feed-forward biases come from. */
  readonly mlpBias: 'never' | 'mlp_bias';
  readonly qkNorm: boolean;
  /** The key naming the feed-forward activation. */
  readonly activationKey: 'hidden_act';
  /**
   * An older key transformers 4 preferred to {@link HfRecipe.activationKey}
   * (Gemma's `hidden_activation`), or `null`. When it holds a value, that
   * value must name the same activation, or the model is refused, because
   * the two transformers versions would compute different functions.
   */
  readonly activationAlias: 'hidden_activation' | null;
  /**
   * Whether `gelu` in {@link HfRecipe.activationKey} means the tanh
   * approximation, as Gemma's config class rewrites it.
   */
  readonly geluMeansTanh: boolean;
  /** The RoPE types the family's transformers class runs; any other is refused. */
  readonly ropeTypes: readonly ('default' | 'linear' | 'llama3')[];
  /**
   * Whether the family rotates only `partial_rotary_factor` of each head.
   * Other families' transformers classes rotate the whole head, so a factor
   * other than 1 is refused for them.
   */
  readonly partialRotary: boolean;
  /** Gemma's `(1 + w)` norms: transformers stores `w`, so 1 is added at load. */
  readonly normOffset: 0 | 1;
  /** Gemma scales embeddings by `sqrt(hidden)`. */
  readonly embedScale: boolean;
  /**
   * How a sliding window is configured: `sliding_window` alone (Mistral,
   * Phi-3), Qwen's `use_sliding_window` with per-layer `layer_types`, or not
   * at all.
   */
  readonly window: 'sliding_window' | 'qwen' | 'none';
}

/** An entry's transformers side. */
export interface HfEntry {
  readonly modelTypes: readonly string[];
  /** The `architectures` classes it runs; any other class is refused. */
  readonly architectures: readonly string[];
  /** Keys read beyond {@link HF_SHARED_KEYS}. */
  readonly keys: readonly string[];
  /** Keys ignored beyond {@link HF_SHARED_IGNORED}, each because it cannot change the logits. */
  readonly ignored: readonly string[];
  /** transformers' defaults for keys a `config.json` may omit. */
  readonly defaults: Readonly<Record<string, unknown>>;
  readonly recipe: HfRecipe;
  readonly weights: WeightNames;
}

/** An entry's GGUF side. */
export interface GgufEntry {
  /** `general.architecture` values. */
  readonly architectures: readonly string[];
  /** `<arch>.`-relative keys read beyond {@link GGUF_SHARED_KEYS}. */
  readonly keys: readonly string[];
  /** `<arch>.`-relative keys ignored beyond {@link GGUF_SHARED_IGNORED}. */
  readonly ignored: readonly string[];
  /** The RoPE pair layout llama.cpp's converter leaves the weights in. */
  readonly ropeMode: 'normal' | 'neox';
  readonly activation: 'silu' | 'geluTanh';
  readonly embedScale: boolean;
  /** Whether the QK-norm weights are required, or used when present. */
  readonly qkNorm: 'required' | 'optional';
  readonly weights: WeightNames;
}

/** One architecture. */
export interface FamilyEntry {
  readonly name: string;
  readonly hf: HfEntry;
  readonly gguf: GgufEntry;
}

/** `config.json` keys every transformers decoder entry reads. */
export const HF_SHARED_KEYS: readonly string[] = Object.freeze([
  'vocab_size',
  'hidden_size',
  'intermediate_size',
  'num_hidden_layers',
  'num_attention_heads',
  'num_key_value_heads',
  'head_dim',
  'max_position_embeddings',
  'rms_norm_eps',
  'rope_theta',
  'rope_scaling',
  'rope_parameters',
  'tie_word_embeddings',
  // Refused unless absent or null.
  'quantization_config',
  'attn_logit_softcapping',
  'final_logit_softcapping',
]);

/**
 * `config.json` keys every entry ignores: bookkeeping, training-only
 * settings (dropout, initialization), output switches, token ids, which
 * `internal:llm/hf` reads into the generation settings, and keys other
 * tools write that transformers never reads (transformers.js runtime hints,
 * Unsloth's re-upload markers).
 */
export const HF_SHARED_IGNORED: readonly string[] = Object.freeze([
  '_name_or_path',
  'architectures',
  // Checked by internal:llm/hf-spec before any key: refused unless the architecture is native.
  'auto_map',
  'model_type',
  'transformers_version',
  'dtype',
  'torch_dtype',
  'use_cache',
  'initializer_range',
  'attention_dropout',
  'bos_token_id',
  'eos_token_id',
  'pad_token_id',
  'output_attentions',
  'output_hidden_states',
  'return_dict',
  'use_return_dict',
  'torchscript',
  'id2label',
  'label2id',
  'problem_type',
  'tokenizer_class',
  'chunk_size_feed_forward',
  'pruned_heads',
  'tf_legacy_loss',
  'use_bfloat16',
  'transformers.js_config',
  'unsloth_fixed',
  'unsloth_version',
]);

/** Keys inside `rope_parameters` or `rope_scaling` that the RoPE reader understands. */
export const HF_ROPE_KEYS: readonly string[] = Object.freeze([
  'rope_type',
  'type',
  'rope_theta',
  'factor',
  'low_freq_factor',
  'high_freq_factor',
  'original_max_position_embeddings',
  'partial_rotary_factor',
]);

/** `config.json` keys that name an input or output tower this runtime does not run. */
export const HF_MODALITY_KEYS: readonly string[] = Object.freeze([
  'vision_config',
  'audio_config',
  'text_config',
  'speech_config',
]);

/** `<arch>.`-relative GGUF keys every entry reads. */
export const GGUF_SHARED_KEYS: readonly string[] = Object.freeze([
  'context_length',
  'embedding_length',
  'block_count',
  'feed_forward_length',
  'vocab_size',
  'attention.head_count',
  'attention.head_count_kv',
  'attention.key_length',
  'attention.value_length',
  'attention.layer_norm_rms_epsilon',
  'attention.sliding_window',
  'rope.dimension_count',
  'rope.freq_base',
  'rope.scaling.type',
  'rope.scaling.factor',
  'rope.scale_linear',
  'rope.scaling.attn_factor',
  // Refused unless 0.
  'expert_count',
  'expert_used_count',
]);

/** `<arch>.`-relative GGUF keys every entry ignores: they describe, but do not change, the model. */
export const GGUF_SHARED_IGNORED: readonly string[] = Object.freeze([
  'tensor_data_layout',
  'rope.scaling.original_context_length',
  'rope.scaling.finetuned',
]);

/** GGUF key prefixes outside the architecture's namespace that never change the computation. */
export const GGUF_IGNORED_PREFIXES: readonly string[] = Object.freeze([
  'general.',
  'tokenizer.',
  'quantize.',
]);

/** GGUF keys outside the architecture's namespace that are read. */
export const GGUF_GLOBAL_KEYS: readonly string[] = Object.freeze([
  'split.count',
  'split.no',
  'split.tensors.count',
]);

const HF_LLAMA_WEIGHTS: WeightNames = Object.freeze({
  global: Object.freeze({
    embed: 'model.embed_tokens.weight',
    norm: 'model.norm.weight',
    head: 'lm_head.weight',
  }),
  layer: Object.freeze({
    attnNorm: 'model.layers.{i}.input_layernorm.weight',
    'attn.q': 'model.layers.{i}.self_attn.q_proj.weight',
    'attn.q.bias': 'model.layers.{i}.self_attn.q_proj.bias',
    'attn.k': 'model.layers.{i}.self_attn.k_proj.weight',
    'attn.k.bias': 'model.layers.{i}.self_attn.k_proj.bias',
    'attn.v': 'model.layers.{i}.self_attn.v_proj.weight',
    'attn.v.bias': 'model.layers.{i}.self_attn.v_proj.bias',
    'attn.o': 'model.layers.{i}.self_attn.o_proj.weight',
    'attn.o.bias': 'model.layers.{i}.self_attn.o_proj.bias',
    'attn.qNorm': 'model.layers.{i}.self_attn.q_norm.weight',
    'attn.kNorm': 'model.layers.{i}.self_attn.k_norm.weight',
    mlpNorm: 'model.layers.{i}.post_attention_layernorm.weight',
    'mlp.gate': 'model.layers.{i}.mlp.gate_proj.weight',
    'mlp.gate.bias': 'model.layers.{i}.mlp.gate_proj.bias',
    'mlp.up': 'model.layers.{i}.mlp.up_proj.weight',
    'mlp.up.bias': 'model.layers.{i}.mlp.up_proj.bias',
    'mlp.down': 'model.layers.{i}.mlp.down_proj.weight',
    'mlp.down.bias': 'model.layers.{i}.mlp.down_proj.bias',
  }),
  ignorable: Object.freeze(['model.layers.{i}.self_attn.rotary_emb.inv_freq']),
});

const HF_PHI3_WEIGHTS: WeightNames = Object.freeze({
  global: HF_LLAMA_WEIGHTS.global,
  layer: Object.freeze({
    attnNorm: 'model.layers.{i}.input_layernorm.weight',
    'attn.o': 'model.layers.{i}.self_attn.o_proj.weight',
    mlpNorm: 'model.layers.{i}.post_attention_layernorm.weight',
    'mlp.down': 'model.layers.{i}.mlp.down_proj.weight',
  }),
  fused: Object.freeze({
    'model.layers.{i}.self_attn.qkv_proj.weight': Object.freeze(['attn.q', 'attn.k', 'attn.v']),
    'model.layers.{i}.mlp.gate_up_proj.weight': Object.freeze(['mlp.gate', 'mlp.up']),
  }),
  ignorable: HF_LLAMA_WEIGHTS.ignorable!,
});

const GGUF_LLAMA_WEIGHTS: WeightNames = Object.freeze({
  global: Object.freeze({
    embed: 'token_embd.weight',
    norm: 'output_norm.weight',
    head: 'output.weight',
    ropeFreqs: 'rope_freqs.weight',
  }),
  layer: Object.freeze({
    attnNorm: 'blk.{i}.attn_norm.weight',
    'attn.q': 'blk.{i}.attn_q.weight',
    'attn.q.bias': 'blk.{i}.attn_q.bias',
    'attn.k': 'blk.{i}.attn_k.weight',
    'attn.k.bias': 'blk.{i}.attn_k.bias',
    'attn.v': 'blk.{i}.attn_v.weight',
    'attn.v.bias': 'blk.{i}.attn_v.bias',
    'attn.o': 'blk.{i}.attn_output.weight',
    'attn.o.bias': 'blk.{i}.attn_output.bias',
    'attn.qNorm': 'blk.{i}.attn_q_norm.weight',
    'attn.kNorm': 'blk.{i}.attn_k_norm.weight',
    mlpNorm: 'blk.{i}.ffn_norm.weight',
    'mlp.gate': 'blk.{i}.ffn_gate.weight',
    'mlp.up': 'blk.{i}.ffn_up.weight',
    'mlp.down': 'blk.{i}.ffn_down.weight',
  }),
});

const GGUF_PHI3_WEIGHTS: WeightNames = Object.freeze({
  global: GGUF_LLAMA_WEIGHTS.global,
  layer: Object.freeze({
    attnNorm: 'blk.{i}.attn_norm.weight',
    'attn.o': 'blk.{i}.attn_output.weight',
    mlpNorm: 'blk.{i}.ffn_norm.weight',
    'mlp.down': 'blk.{i}.ffn_down.weight',
  }),
  fused: Object.freeze({
    'blk.{i}.attn_qkv.weight': Object.freeze(['attn.q', 'attn.k', 'attn.v']),
    // llama.cpp's converter keeps gate_up_proj whole as ffn_up, gate rows first.
    'blk.{i}.ffn_up.weight': Object.freeze(['mlp.gate', 'mlp.up']),
  }),
});

const SILU_RECIPE: HfRecipe = Object.freeze({
  qkvBias: 'never',
  attentionBias: 'load',
  outBias: 'never',
  mlpBias: 'never',
  qkNorm: false,
  activationKey: 'hidden_act',
  activationAlias: null,
  geluMeansTanh: false,
  ropeTypes: Object.freeze(['default', 'linear', 'llama3'] as const),
  partialRotary: false,
  normOffset: 0,
  embedScale: false,
  window: 'none',
});

function gguf(
  architectures: string[],
  options: Partial<Omit<GgufEntry, 'architectures'>> = {},
): GgufEntry {
  return Object.freeze({
    architectures: Object.freeze(architectures),
    keys: Object.freeze([...(options.keys ?? [])]),
    ignored: Object.freeze([...(options.ignored ?? [])]),
    ropeMode: options.ropeMode ?? 'neox',
    activation: options.activation ?? 'silu',
    embedScale: options.embedScale ?? false,
    qkNorm: options.qkNorm ?? 'optional',
    weights: options.weights ?? GGUF_LLAMA_WEIGHTS,
  });
}

function hf(entry: HfEntry): HfEntry {
  return Object.freeze({
    ...entry,
    modelTypes: Object.freeze([...entry.modelTypes]),
    architectures: Object.freeze([...entry.architectures]),
    keys: Object.freeze([...entry.keys]),
    ignored: Object.freeze([...entry.ignored]),
    defaults: Object.freeze({ ...entry.defaults }),
    recipe: Object.freeze({
      ...entry.recipe,
      ropeTypes: Object.freeze([...entry.recipe.ropeTypes]),
    }),
  });
}

/**
 * The supported decoder families. Defaults follow each transformers config
 * class, so a `config.json` that omits a key loads as transformers would
 * load it.
 */
export const FAMILIES: readonly FamilyEntry[] = Object.freeze([
  Object.freeze({
    name: 'llama',
    hf: hf({
      modelTypes: ['llama'],
      architectures: ['LlamaForCausalLM'],
      keys: ['hidden_act', 'attention_bias', 'mlp_bias'],
      // pretraining_tp only splits matrix products into slices that sum to
      // the same result; rope_interleaved and is_llama_config are nanotron
      // keys transformers never reads (SmolLM2 configs carry them).
      ignored: ['pretraining_tp', 'rope_interleaved', 'is_llama_config'],
      defaults: {
        num_key_value_heads: null,
        max_position_embeddings: 2048,
        rms_norm_eps: 1e-6,
        tie_word_embeddings: false,
        hidden_act: 'silu',
        attention_bias: false,
        mlp_bias: false,
      },
      recipe: {
        ...SILU_RECIPE,
        qkvBias: 'attention_bias',
        outBias: 'attention_bias',
        mlpBias: 'mlp_bias',
      },
      weights: HF_LLAMA_WEIGHTS,
    }),
    gguf: gguf(['llama'], { ropeMode: 'normal' }),
  }),
  Object.freeze({
    name: 'mistral',
    hf: hf({
      modelTypes: ['mistral'],
      architectures: ['MistralForCausalLM'],
      keys: ['hidden_act', 'sliding_window'],
      ignored: [],
      defaults: {
        num_key_value_heads: 8,
        max_position_embeddings: 4096 * 32,
        rms_norm_eps: 1e-6,
        tie_word_embeddings: false,
        hidden_act: 'silu',
        sliding_window: 4096,
      },
      recipe: { ...SILU_RECIPE, window: 'sliding_window' },
      weights: HF_LLAMA_WEIGHTS,
    }),
    gguf: gguf(['mistral'], { ropeMode: 'normal' }),
  }),
  Object.freeze({
    name: 'qwen2',
    hf: hf({
      modelTypes: ['qwen2'],
      architectures: ['Qwen2ForCausalLM'],
      // use_mrope is a Qwen2-VL key some text configs (DeepSeek-R1-Distill)
      // carry as false; Qwen2ForCausalLM never reads it, but true means the
      // weights expect multimodal RoPE, so it is refused.
      keys: [
        'hidden_act',
        'sliding_window',
        'use_sliding_window',
        'max_window_layers',
        'layer_types',
        'use_mrope',
      ],
      ignored: [],
      defaults: {
        num_key_value_heads: 32,
        max_position_embeddings: 32768,
        rms_norm_eps: 1e-6,
        tie_word_embeddings: false,
        hidden_act: 'silu',
        use_sliding_window: false,
        sliding_window: 4096,
        max_window_layers: 28,
        use_mrope: false,
      },
      recipe: { ...SILU_RECIPE, qkvBias: 'always', window: 'qwen' },
      weights: HF_LLAMA_WEIGHTS,
    }),
    gguf: gguf(['qwen2']),
  }),
  Object.freeze({
    name: 'qwen3',
    hf: hf({
      modelTypes: ['qwen3'],
      architectures: ['Qwen3ForCausalLM'],
      keys: [
        'hidden_act',
        'attention_bias',
        'sliding_window',
        'use_sliding_window',
        'max_window_layers',
        'layer_types',
      ],
      ignored: [],
      defaults: {
        num_key_value_heads: 32,
        head_dim: 128,
        max_position_embeddings: 32768,
        rms_norm_eps: 1e-6,
        tie_word_embeddings: false,
        hidden_act: 'silu',
        attention_bias: false,
        use_sliding_window: false,
        sliding_window: 4096,
        max_window_layers: 28,
      },
      recipe: {
        ...SILU_RECIPE,
        qkvBias: 'attention_bias',
        outBias: 'attention_bias',
        qkNorm: true,
        window: 'qwen',
      },
      weights: HF_LLAMA_WEIGHTS,
    }),
    gguf: gguf(['qwen3'], { qkNorm: 'required' }),
  }),
  Object.freeze({
    name: 'gemma',
    hf: hf({
      modelTypes: ['gemma'],
      architectures: ['GemmaForCausalLM'],
      // transformers 5 reads hidden_act, rewriting the released configs'
      // "gelu" to the tanh approximation; transformers 4 read
      // hidden_activation (null in those configs) in preference.
      keys: ['hidden_act', 'hidden_activation', 'attention_bias', 'use_bidirectional_attention'],
      ignored: [],
      defaults: {
        num_key_value_heads: 16,
        head_dim: 256,
        max_position_embeddings: 8192,
        rms_norm_eps: 1e-6,
        tie_word_embeddings: true,
        hidden_act: 'gelu_pytorch_tanh',
        hidden_activation: null,
        attention_bias: false,
        use_bidirectional_attention: null,
      },
      recipe: {
        ...SILU_RECIPE,
        qkvBias: 'attention_bias',
        outBias: 'attention_bias',
        activationAlias: 'hidden_activation',
        geluMeansTanh: true,
        normOffset: 1,
        embedScale: true,
      },
      weights: HF_LLAMA_WEIGHTS,
    }),
    // GGUF norm weights already hold Gemma's 1 + w.
    gguf: gguf(['gemma'], { activation: 'geluTanh', embedScale: true }),
  }),
  Object.freeze({
    name: 'phi3',
    hf: hf({
      modelTypes: ['phi3'],
      architectures: ['Phi3ForCausalLM'],
      keys: ['hidden_act', 'attention_bias', 'sliding_window', 'partial_rotary_factor'],
      // Dropout probabilities; original_max_position_embeddings only feeds
      // longrope scaling, which is refused.
      ignored: ['embd_pdrop', 'resid_pdrop', 'original_max_position_embeddings'],
      defaults: {
        num_key_value_heads: null,
        max_position_embeddings: 4096,
        rms_norm_eps: 1e-5,
        tie_word_embeddings: false,
        hidden_act: 'silu',
        attention_bias: false,
        sliding_window: null,
      },
      // transformers' Phi-3 runs default and longrope RoPE (longrope is not
      // implemented here) and honours partial_rotary_factor.
      recipe: {
        ...SILU_RECIPE,
        attentionBias: 'refuse',
        ropeTypes: ['default'],
        partialRotary: true,
        window: 'sliding_window',
      },
      weights: HF_PHI3_WEIGHTS,
    }),
    gguf: gguf(['phi3'], { weights: GGUF_PHI3_WEIGHTS }),
  }),
]);

/** Every family name, for messages. */
export function familyNames(): string[] {
  return FAMILIES.map((family) => family.name);
}

/**
 * Reads a configuration's keys for one entry, remembering which were read.
 * Reading a key the entry did not declare is a programming error and
 * throws; {@link ConfigReader.refuseUndeclared} refuses a configuration
 * holding a key that is neither read nor ignored.
 */
export class ConfigReader {
  readonly #values: ReadonlyMap<string, unknown>;
  readonly #declared: ReadonlySet<string>;
  readonly #ignored: ReadonlySet<string>;
  readonly #defaults: Readonly<Record<string, unknown>>;
  readonly #read = new Set<string>();

  constructor(
    values: ReadonlyMap<string, unknown>,
    declared: readonly string[],
    ignored: readonly string[],
    defaults: Readonly<Record<string, unknown>> = {},
  ) {
    this.#values = values;
    this.#declared = new Set(declared);
    this.#ignored = new Set(ignored);
    this.#defaults = defaults;
  }

  /** Whether the configuration holds `key` (with any value, `null` included). */
  has(key: string): boolean {
    this.#check(key);
    return this.#values.has(key);
  }

  /** The value of `key`, else its declared default, else `undefined`. */
  get(key: string): unknown {
    this.#check(key);
    this.#read.add(key);
    return this.#values.has(key) ? this.#values.get(key) : this.#defaults[key];
  }

  /** The keys read so far. */
  get read(): ReadonlySet<string> {
    return this.#read;
  }

  /** The first configuration key that is neither declared nor ignored, or `undefined`. */
  undeclared(isIgnored: (key: string) => boolean = () => false): string | undefined {
    for (const key of this.#values.keys()) {
      if (!this.#declared.has(key) && !this.#ignored.has(key) && !isIgnored(key)) return key;
    }
    return undefined;
  }

  #check(key: string): void {
    if (!this.#declared.has(key)) {
      throw new Error(`registry entry reads ${JSON.stringify(key)} without declaring it`);
    }
  }
}

/** The entry for a transformers `model_type`, or `undefined`. */
export function hfEntry(modelType: string): FamilyEntry | undefined {
  return FAMILIES.find((family) => family.hf.modelTypes.includes(modelType));
}

/** The entry for a GGUF `general.architecture`, or `undefined`. */
export function ggufEntry(architecture: string): FamilyEntry | undefined {
  return FAMILIES.find((family) => family.gguf.architectures.includes(architecture));
}

/** One tensor of a file's directory, as {@link mapWeights} needs it. */
export interface DirectoryTensor {
  readonly name: string;
  /** The ggml type name, or `null` for a dtype the runtime does not load. */
  readonly type: string | null;
  /** The stored dtype's name, for messages. */
  readonly dtype: string;
  /** Row-major shape. */
  readonly shape: readonly number[];
}

/** Options for {@link mapWeights}. */
export interface MapWeightsOptions {
  /** A path or `repo@commit`, for messages. */
  readonly label: string;
  /** The file named in a `ModelFileError`. */
  readonly file: string;
  /** Folded into the norm weights (Gemma's `1 + w` when stored as `w`). */
  readonly normOffset?: number;
  /** Source tensors to ignore beyond the entry's ignorable ones (an unused tied head). */
  readonly ignore?: readonly string[];
}

function patternRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, (c) =>
    c === '{' || c === '}' ? c : `\\${c}`,
  );
  return new RegExp(`^${escaped.replace('{i}', '\\d+')}$`);
}

const NORMS = new Set(['attnNorm', 'mlpNorm', 'norm']);

/**
 * The weight map for a model of `shape` stored under `names`, checked
 * against the file's tensor directory: every required parameter present
 * with its shape and a loadable dtype, fused tensors split by rows, and no
 * tensor left over.
 */
export function mapWeights(
  shape: ModelShape,
  names: WeightNames,
  tensors: readonly DirectoryTensor[],
  options: MapWeightsOptions,
): Record<string, WeightRef> {
  const byName = new Map(tensors.map((t) => [t.name, t]));
  const used = new Set<string>();
  const map: Record<string, WeightRef> = {};
  const fusedOf = new Map<string, { pattern: string; parts: readonly string[] }>();
  for (const [pattern, parts] of Object.entries(names.fused ?? {})) {
    for (const part of parts) fusedOf.set(part, { pattern, parts });
  }
  const required = requiredWeights(shape);
  const shapes = new Map(required.map((w) => [w.name, w.shape]));
  const source = (tensorName: string, canonical: string): DirectoryTensor => {
    const tensor = byName.get(tensorName);
    if (tensor === undefined) {
      throw new ModelFileError(
        'missing',
        options.file,
        `${options.label}: ${tensorName} (${canonical}) is missing`,
      );
    }
    if (tensor.type === null) {
      throw new UnsupportedModelError(
        options.label,
        { kind: 'dtype', name: tensor.dtype },
        `${tensorName} is stored as ${tensor.dtype}, which is not loaded; supported: F32, F16, BF16`,
      );
    }
    used.add(tensorName);
    return tensor;
  };
  const misshapen = (tensor: DirectoryTensor, canonical: string, want: readonly number[]) =>
    new ModelFileError(
      'structure',
      options.file,
      `${options.label}: ${tensor.name} (${canonical}) must be [${want.join(', ')}], not [${tensor.shape.join(', ')}]`,
    );
  for (const want of required) {
    const match = /^layers\.(\d+)\.(.+)$/.exec(want.name);
    const local = match ? match[2]! : want.name;
    const layer = match ? match[1]! : '';
    const fused = match ? fusedOf.get(local) : undefined;
    if (fused) {
      const tensorName = fused.pattern.replace('{i}', layer);
      const tensor = source(tensorName, want.name);
      let start = 0;
      for (const part of fused.parts) {
        if (part === local) break;
        start += shapes.get(`layers.${layer}.${part}`)![0]!;
      }
      const total = fused.parts.reduce(
        (n, part) => n + shapes.get(`layers.${layer}.${part}`)![0]!,
        0,
      );
      const fullShape = [total, ...want.shape.slice(1)];
      if (
        tensor.shape.length !== fullShape.length ||
        tensor.shape.some((n, i) => n !== fullShape[i])
      ) {
        throw misshapen(
          tensor,
          fused.parts.map((p) => `layers.${layer}.${p}`).join(' + '),
          fullShape,
        );
      }
      map[want.name] = Object.freeze({
        name: tensor.name,
        type: tensor.type!,
        shape: Object.freeze([...tensor.shape]),
        rows: Object.freeze({ start, count: want.shape[0]! }),
      });
      continue;
    }
    const pattern = match ? names.layer[local] : names.global[local];
    if (pattern === undefined) {
      throw new Error(`registry weight names have no source for ${want.name}`);
    }
    const tensor = source(pattern.replace('{i}', layer), want.name);
    if (
      tensor.shape.length !== want.shape.length ||
      tensor.shape.some((n, i) => n !== want.shape[i])
    ) {
      throw misshapen(tensor, want.name, want.shape);
    }
    const ref: { -readonly [K in keyof WeightRef]: WeightRef[K] } = {
      name: tensor.name,
      type: tensor.type!,
      shape: Object.freeze([...tensor.shape]),
    };
    if (options.normOffset && NORMS.has(local)) ref.offset = options.normOffset;
    map[want.name] = Object.freeze(ref);
  }
  const ignorable = (names.ignorable ?? []).map(patternRegExp);
  const ignore = new Set(options.ignore ?? []);
  for (const tensor of tensors) {
    if (used.has(tensor.name) || ignore.has(tensor.name)) continue;
    if (ignorable.some((re) => re.test(tensor.name))) continue;
    throw new UnsupportedModelError(
      options.label,
      { kind: 'weights', name: tensor.name },
      `tensor ${tensor.name} is not a parameter of a ${shape.family} model as configured; ` +
        'it may belong to a component this runtime does not implement',
    );
  }
  return map;
}
