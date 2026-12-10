/**
 * internal:llm/spec — the `ModelSpec`, one plain description of a decoder
 * model that both file formats produce.
 *
 * A spec says everything the block library needs to build a model and
 * nothing about where the bytes are kept beyond a name: the topology
 * (layers, widths, vocabulary, context), attention (heads, grouped key/value
 * heads, head width, biases, QK-norm, the sliding window), RoPE (base,
 * rotated dimensions, pair layout, and scaling), normalization, the
 * feed-forward network, the output head, the generation token ids, and a
 * weight map from canonical block parameter names to source tensors.
 *
 * Two front ends fill it: `internal:llm/gguf-spec` from GGUF metadata and
 * `internal:llm/hf-spec` from a transformers `config.json`, each through an
 * entry of `internal:llm/registry`. The decoder in `internal:llm/decoder`
 * reads only the spec, so a family supported from one format runs from the
 * other once its keys and weight names are mapped.
 *
 * A spec is pure data: numbers, strings, booleans, `null`, arrays, and plain
 * objects, so it survives `structuredClone` and can cross a Realm boundary
 * or be logged. It holds no tensors and no file handles.
 *
 * ## Canonical weight names
 *
 * Every parameter a block reads has one name, independent of the format:
 *
 * - `embed` `[vocab, hidden]`, `norm` `[hidden]`, `head` `[vocab, hidden]`
 *   (absent when the embeddings are tied), and `ropeFreqs` `[dims / 2]` when
 *   RoPE scaling comes as per-frequency factors;
 * - per layer `i`, under `layers.<i>.`: `attnNorm`, `attn.q`, `attn.k`,
 *   `attn.v`, `attn.o`, optional `attn.qNorm` and `attn.kNorm` `[headDim]`,
 *   `mlpNorm`, `mlp.gate` (gated networks only), `mlp.up`, and `mlp.down`.
 *   A projection's bias is its name plus `.bias`.
 *
 * Matrices are `[rows, k]` row-major, the `[out, in]` layout of a linear
 * layer, which is how transformers stores them and the reverse of ggml's
 * dimension order.
 *
 * @internal
 */

/** A RoPE frequency scaling scheme. */
export type RopeScaling =
  /** Unscaled. */
  | { readonly type: 'none' }
  /** Every angle divided by `factor` (position interpolation). */
  | { readonly type: 'linear'; readonly factor: number }
  /**
   * Llama 3.1's per-frequency scaling: low frequencies divided by `factor`,
   * high ones kept, and the band between interpolated.
   */
  | {
      readonly type: 'llama3';
      readonly factor: number;
      readonly lowFreqFactor: number;
      readonly highFreqFactor: number;
      readonly originalMaxPositions: number;
    }
  /**
   * Per-frequency divisors stored as the `ropeFreqs` weight, as llama.cpp's
   * converter writes llama3 scaling into GGUF (`rope_freqs.weight`), with
   * every angle also divided by `factor` (1 unless the file also scales
   * linearly).
   */
  | { readonly type: 'factors'; readonly factor: number };

/** Rotary position embedding. */
export interface RopeSpec {
  /** The frequency base, θ. */
  readonly base: number;
  /** How many leading dimensions of each head are rotated; even, at most `headDim`. */
  readonly dims: number;
  /**
   * `'normal'` rotates adjacent pairs; `'neox'` rotates the two halves.
   * This is a property of the weights as stored: llama.cpp's converter
   * permutes Llama's query and key rows into `'normal'` order, while
   * transformers keeps every family in `'neox'` order.
   */
  readonly mode: 'normal' | 'neox';
  readonly scaling: RopeScaling;
}

/** Self-attention. */
export interface AttentionSpec {
  readonly heads: number;
  /** Key/value heads; `heads` is a multiple of it (grouped-query attention). */
  readonly kvHeads: number;
  readonly headDim: number;
  /** Whether the query, key, and value projections have biases. */
  readonly qkvBias: boolean;
  /** Whether the output projection has a bias. */
  readonly outBias: boolean;
  /** Whether each query and key head is RMS-normalized before RoPE (Qwen3). */
  readonly qkNorm: boolean;
  /** Always causal for a decoder. */
  readonly causal: true;
  /**
   * The sliding window, in positions, when it is shorter than the context;
   * otherwise `null`. A window never changes results while the sequence fits
   * inside it, so a decoder with a window limits its cache to that many
   * positions instead of masking.
   */
  readonly window: number | null;
  /** Multiplies every attention score: `1 / sqrt(headDim)` for every supported family. */
  readonly scale: number;
  /** Attention logit soft-capping; always `null` (refused when configured). */
  readonly softcap: null;
}

/** Normalization layers. */
export interface NormSpec {
  readonly kind: 'rms' | 'layer';
  readonly epsilon: number;
  /**
   * The model computes `x̂ · (offset + w)`: 1 for Gemma, else 0. Loaders fold
   * it into the weights (see {@link WeightRef.offset}), so blocks always see
   * the effective scale.
   */
  readonly offset: number;
}

/** The feed-forward network. */
export interface MlpSpec {
  /**
   * `'swiglu'` and `'geglu'` are gated: `down(act(gate(x)) · up(x))`.
   * `'gelu'` is not: `down(act(up(x)))`.
   */
  readonly kind: 'swiglu' | 'geglu' | 'gelu';
  /** The exact activation: SiLU, erf GELU, or tanh-approximated GELU. */
  readonly activation: 'silu' | 'gelu' | 'geluTanh';
  /** Whether the gate, up, and down projections have biases. */
  readonly bias: boolean;
}

/** Token ids generation needs. */
export interface TokenSpec {
  readonly bos: number | null;
  /** End-of-sequence ids; possibly several, possibly none. */
  readonly eos: readonly number[];
  readonly pad: number | null;
}

/** Where one canonical parameter's values are stored. */
export interface WeightRef {
  /** The source tensor's name in the file. */
  readonly name: string;
  /** The stored ggml type name (`'F32'`, `'F16'`, `'BF16'`, `'Q8_0'`, …). */
  readonly type: string;
  /** The source tensor's row-major shape. */
  readonly shape: readonly number[];
  /**
   * For a fused source tensor (Phi-3's `qkv_proj`), the rows this parameter
   * takes from it.
   */
  readonly rows?: { readonly start: number; readonly count: number };
  /** Added to every value at load, folding {@link NormSpec.offset} into the weight. */
  readonly offset?: number;
}

/** A normalized description of a decoder model. */
export interface ModelSpec {
  readonly kind: 'decoder';
  /** The registry entry that produced it, such as `'qwen2'`. */
  readonly family: string;
  /** The weights' file format. */
  readonly format: 'gguf' | 'safetensors';
  readonly layers: number;
  readonly hidden: number;
  readonly intermediate: number;
  readonly vocab: number;
  /** The context length the model was trained for. */
  readonly maxPositions: number;
  readonly attention: AttentionSpec;
  readonly rope: RopeSpec | null;
  readonly norm: NormSpec;
  readonly mlp: MlpSpec;
  /** Whether the output head reuses the token embedding. */
  readonly tiedEmbeddings: boolean;
  /** Multiplies the looked-up embeddings: `sqrt(hidden)` rounded to `f32` for Gemma, else 1. */
  readonly embedScale: number;
  /** Final logit soft-capping; always `null` (refused when configured). */
  readonly finalSoftcap: null;
  readonly tokens: TokenSpec;
  /** Canonical parameter name to source tensor. */
  readonly weights: Readonly<Record<string, WeightRef>>;
}

/** A parameter the decoder reads: its canonical name and row-major shape. */
export interface RequiredWeight {
  readonly name: string;
  readonly shape: readonly number[];
  /** Whether a model without it is still complete. */
  readonly optional?: boolean;
}

/** The spec's fields other than its weight map, as front ends assemble them. */
export type ModelShape = Omit<ModelSpec, 'weights'>;

/**
 * Every canonical parameter a model of this shape reads, with its shape, in
 * load order. Bias and QK-norm entries appear only when the spec enables
 * them, so the list is exactly what the weight map must hold.
 */
export function requiredWeights(shape: ModelShape): RequiredWeight[] {
  const { hidden: d, intermediate: ff, vocab, attention: a, mlp } = shape;
  const q = a.heads * a.headDim;
  const kv = a.kvHeads * a.headDim;
  const out: RequiredWeight[] = [{ name: 'embed', shape: [vocab, d] }];
  const linear = (name: string, rows: number, k: number, bias: boolean) => {
    out.push({ name, shape: [rows, k] });
    if (bias) out.push({ name: `${name}.bias`, shape: [rows] });
  };
  for (let i = 0; i < shape.layers; i++) {
    const p = `layers.${i}.`;
    out.push({ name: `${p}attnNorm`, shape: [d] });
    linear(`${p}attn.q`, q, d, a.qkvBias);
    linear(`${p}attn.k`, kv, d, a.qkvBias);
    linear(`${p}attn.v`, kv, d, a.qkvBias);
    linear(`${p}attn.o`, d, q, a.outBias);
    if (a.qkNorm) {
      out.push({ name: `${p}attn.qNorm`, shape: [a.headDim] });
      out.push({ name: `${p}attn.kNorm`, shape: [a.headDim] });
    }
    out.push({ name: `${p}mlpNorm`, shape: [d] });
    if (mlp.kind !== 'gelu') linear(`${p}mlp.gate`, ff, d, mlp.bias);
    linear(`${p}mlp.up`, ff, d, mlp.bias);
    linear(`${p}mlp.down`, d, ff, mlp.bias);
  }
  out.push({ name: 'norm', shape: [d] });
  if (!shape.tiedEmbeddings) out.push({ name: 'head', shape: [vocab, d] });
  if (shape.rope?.scaling.type === 'factors') {
    out.push({ name: 'ropeFreqs', shape: [shape.rope.dims / 2] });
  }
  return out;
}

function positive(value: number, what: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`model spec: ${what} must be a positive integer, not ${value}`);
  }
}

function sameShape(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((n, i) => n === b[i]);
}

/**
 * Check a spec's internal consistency: positive dimensions, heads that
 * group evenly, a rotation that fits a head, and a weight map holding
 * exactly the parameters {@link requiredWeights} lists, each of its shape.
 * Throws a `RangeError` naming the first violation. Front ends call it
 * before returning, so a spec in hand is always consistent.
 */
export function checkModelSpec(spec: ModelSpec): void {
  positive(spec.layers, 'layers');
  positive(spec.hidden, 'hidden');
  positive(spec.intermediate, 'intermediate');
  positive(spec.vocab, 'vocab');
  positive(spec.maxPositions, 'maxPositions');
  const a = spec.attention;
  positive(a.heads, 'attention.heads');
  positive(a.kvHeads, 'attention.kvHeads');
  positive(a.headDim, 'attention.headDim');
  if (a.heads % a.kvHeads !== 0) {
    throw new RangeError(
      `model spec: ${a.heads} attention heads do not group evenly over ${a.kvHeads} key/value heads`,
    );
  }
  if (a.window !== null) positive(a.window, 'attention.window');
  if (!(spec.norm.epsilon >= 0) || !Number.isFinite(spec.norm.epsilon)) {
    throw new RangeError(`model spec: norm.epsilon must be finite and non-negative`);
  }
  if (spec.rope) {
    const { dims, base, scaling } = spec.rope;
    if (!Number.isSafeInteger(dims) || dims <= 0 || dims % 2 !== 0 || dims > a.headDim) {
      throw new RangeError(
        `model spec: rope.dims ${dims} must be even, positive, and at most headDim ${a.headDim}`,
      );
    }
    if (!(base > 0) || !Number.isFinite(base)) {
      throw new RangeError(`model spec: rope.base must be positive, not ${base}`);
    }
    if (scaling.type !== 'none') {
      if (!(scaling.factor > 0) || !Number.isFinite(scaling.factor)) {
        throw new RangeError(`model spec: rope scaling factor must be positive`);
      }
    }
  }
  const required = requiredWeights(spec);
  const names = new Set(required.map((w) => w.name));
  for (const want of required) {
    const ref = spec.weights[want.name];
    if (ref === undefined) {
      throw new RangeError(`model spec: the weight map has no ${want.name}`);
    }
    const shape = ref.rows ? [ref.rows.count, ...ref.shape.slice(1)] : ref.shape;
    if (!sameShape(shape, want.shape)) {
      throw new RangeError(
        `model spec: ${want.name} (${ref.name}) must be [${want.shape.join(', ')}], not [${shape.join(', ')}]`,
      );
    }
  }
  for (const name of Object.keys(spec.weights)) {
    if (!names.has(name))
      throw new RangeError(`model spec: ${name} is not a parameter of this model`);
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** Check `spec` with {@link checkModelSpec} and freeze it, deeply. */
export function finishModelSpec(spec: ModelSpec): ModelSpec {
  checkModelSpec(spec);
  return deepFreeze(spec);
}
