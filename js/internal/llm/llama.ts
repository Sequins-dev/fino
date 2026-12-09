/**
 * internal:llm/llama - the llama-family transformer on the tensor engine.
 *
 * One block builder, configured from GGUF metadata, covers `llama` (Llama 2
 * and 3, TinyLlama, SmolLM, Mistral 7B), `mistral`, `qwen2`, `qwen3`, and
 * `gemma`. Each block is RMSNorm, attention with RoPE and grouped-query
 * heads, a residual add, RMSNorm, a gated feed-forward network (SwiGLU, or
 * GeGLU for Gemma), and a residual add; a final RMSNorm and the output
 * projection follow, tied to the token embedding when the file has no
 * `output.weight`. Attention projections take their biases
 * (`blk.N.attn_q.bias` and so on) whenever the file has them, and Qwen3's
 * per-head query and key RMSNorms (`attn_q_norm`, `attn_k_norm`) likewise.
 * Gemma scales the token embedding by `sqrt(embedding_length)`; its GGUF
 * norm weights already hold Gemma's `1 + w`. Mixture-of-experts files are
 * refused.
 *
 * Weight matrices stay in their GGUF block format as `u8` tensors and are
 * multiplied with `quantMatmul`, so a model takes about its file size in
 * memory. The key/value cache is `f16`, as llama.cpp keeps it by default,
 * preallocated per layer as `[kvHeads, capacity, headDim]`, and each step
 * writes into it with a donated `sliceUpdate` instead of copying it.
 *
 * RoPE angles are computed on the host the way ggml computes them, in `f32`
 * with the same running product, so positions agree with llama.cpp's.
 * Supported RoPE scaling: none, linear, and llama3-style per-frequency
 * factors (`rope_freqs.weight`). As in llama.cpp, the linear factor is
 * `rope.scaling.factor`, or the older `rope.scale_linear` when that is
 * absent, and a file that names no scaling type but gives a factor scales
 * linearly. YaRN is refused rather than approximated.
 *
 * @internal
 */
import type { GgufFile, GgufTensorInfo, GgufValue } from 'fino:format/gguf';
import type { DeviceBackend } from 'internal:tensor/backend';
import { rmsNorm } from 'internal:tensor/dispatch';
import { attention, rope } from 'internal:tensor/attention';
import { quantMatmul, quantRows, quantWeight, type QuantSpec } from 'internal:tensor/quant';
import { fromValues, realize, type Tensor } from 'internal:tensor/tensor';
import { sliceUpdate } from 'internal:tensor/update';

/** The architectures {@link LlamaModel} runs. */
export const LLAMA_ARCHITECTURES: readonly string[] = [
  'llama',
  'mistral',
  'qwen2',
  'qwen3',
  'gemma',
];

// Architectures whose RoPE rotates the two halves of each head (llama.cpp's LLAMA_ROPE_TYPE_NEOX).
const NEOX_ARCHITECTURES: ReadonlySet<string> = new Set(['qwen2', 'qwen3', 'gemma']);

/** Hyperparameters read from GGUF metadata. */
export interface LlamaConfig {
  readonly architecture: string;
  readonly vocabSize: number;
  readonly contextLength: number;
  readonly embedding: number;
  readonly layers: number;
  readonly feedForward: number;
  readonly heads: number;
  readonly kvHeads: number;
  readonly headDim: number;
  /** How many leading dimensions of each head RoPE rotates. */
  readonly ropeDims: number;
  readonly ropeBase: number;
  /** `'normal'` rotates adjacent pairs; `'neox'` rotates the two halves. */
  readonly ropeMode: 'normal' | 'neox';
  /** Multiplies every angle: `1 / factor` for linear scaling, otherwise 1. */
  readonly ropeFreqScale: number;
  readonly epsilon: number;
  /** Multiplies the looked-up token embeddings: `sqrt(embedding)` for Gemma, otherwise 1. */
  readonly embeddingScale: number;
  /** The gate activation of the feed-forward network. */
  readonly activation: 'silu' | 'geluTanh';
}

function fail(message: string): never {
  throw new TypeError(`llama model: ${message}`);
}

function readNumber(
  metadata: ReadonlyMap<string, GgufValue>,
  key: string,
  fallback?: number,
): number {
  const value = metadata.get(key);
  if (value === undefined) {
    if (fallback === undefined) fail(`${key} is missing`);
    return fallback;
  }
  const n = typeof value === 'bigint' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isFinite(n)) fail(`${key} must be a number`);
  return n;
}

function positiveInteger(
  metadata: ReadonlyMap<string, GgufValue>,
  key: string,
  fallback?: number,
): number {
  const n = readNumber(metadata, key, fallback);
  if (!Number.isSafeInteger(n) || n <= 0) fail(`${key} must be a positive integer; got ${n}`);
  return n;
}

/** Read and check the hyperparameters of a llama-family GGUF file. */
export function llamaConfig(metadata: ReadonlyMap<string, GgufValue>, tokens: number): LlamaConfig {
  const architecture = metadata.get('general.architecture');
  if (typeof architecture !== 'string') fail('general.architecture is missing');
  if (!LLAMA_ARCHITECTURES.includes(architecture)) {
    fail(
      `architecture '${architecture}' is not supported; supported: ${LLAMA_ARCHITECTURES.join(', ')}`,
    );
  }
  const key = (name: string) => `${architecture}.${name}`;
  const embedding = positiveInteger(metadata, key('embedding_length'));
  const heads = positiveInteger(metadata, key('attention.head_count'));
  const kvHeads = positiveInteger(metadata, key('attention.head_count_kv'), heads);
  if (embedding % heads !== 0)
    fail(`embedding_length ${embedding} is not a multiple of head_count ${heads}`);
  if (heads % kvHeads !== 0)
    fail(`head_count ${heads} is not a multiple of head_count_kv ${kvHeads}`);
  const experts = readNumber(metadata, key('expert_count'), 0);
  if (experts > 0) fail(`mixture-of-experts models are not supported; expert_count is ${experts}`);
  const headDim = positiveInteger(metadata, key('attention.key_length'), embedding / heads);
  const valueDim = positiveInteger(metadata, key('attention.value_length'), headDim);
  if (valueDim !== headDim)
    fail(`attention.value_length ${valueDim} must equal attention.key_length ${headDim}`);
  const ropeDims = positiveInteger(metadata, key('rope.dimension_count'), headDim);
  if (ropeDims > headDim || ropeDims % 2 !== 0)
    fail(`rope.dimension_count ${ropeDims} must be even and at most ${headDim}`);
  // llama.cpp reads the factor from rope.scaling.factor, then the older
  // rope.scale_linear; with no scaling type it scales linearly, and a factor
  // of 0 means none.
  const factorKey = metadata.has(key('rope.scaling.factor'))
    ? key('rope.scaling.factor')
    : key('rope.scale_linear');
  const scaling = metadata.get(key('rope.scaling.type'));
  let ropeFreqScale = 1;
  if (scaling === 'linear' || (scaling === undefined && metadata.has(factorKey))) {
    const factor = readNumber(metadata, factorKey);
    if (factor < 0) fail(`${factorKey} must not be negative; got ${factor}`);
    if (factor !== 0) ropeFreqScale = 1 / factor;
  } else if (scaling !== undefined && scaling !== 'none') {
    fail(`rope scaling '${String(scaling)}' is not supported; supported: none, linear`);
  }
  return Object.freeze({
    architecture,
    vocabSize: positiveInteger(metadata, key('vocab_size'), tokens),
    contextLength: positiveInteger(metadata, key('context_length')),
    embedding,
    layers: positiveInteger(metadata, key('block_count')),
    feedForward: positiveInteger(metadata, key('feed_forward_length')),
    heads,
    kvHeads,
    headDim,
    ropeDims,
    ropeBase: readNumber(metadata, key('rope.freq_base'), 10000),
    ropeMode: NEOX_ARCHITECTURES.has(architecture) ? 'neox' : 'normal',
    ropeFreqScale,
    epsilon: readNumber(metadata, key('attention.layer_norm_rms_epsilon'), 1e-5),
    embeddingScale: architecture === 'gemma' ? Math.fround(Math.sqrt(embedding)) : 1,
    activation: architecture === 'gemma' ? 'geluTanh' : 'silu',
  });
}

/** A weight matrix in its block format, with an optional bias. */
interface Linear {
  readonly weight: Tensor;
  readonly spec: QuantSpec;
  readonly rows: number;
  readonly bias: Tensor | null;
}

interface Layer {
  readonly attnNorm: Tensor;
  readonly q: Linear;
  readonly k: Linear;
  readonly v: Linear;
  readonly o: Linear;
  /** Qwen3's RMSNorm weights over each query and key head, before RoPE. */
  readonly qNorm: Tensor | null;
  readonly kNorm: Tensor | null;
  readonly ffnNorm: Tensor;
  readonly gate: Linear;
  readonly up: Linear;
  readonly down: Linear;
}

/**
 * Per-layer keys and values for one sequence. Positions `[0, length)` are
 * filled; {@link LlamaModel.forward} appends.
 */
export class KvCache {
  readonly capacity: number;
  #keys: Tensor[];
  #values: Tensor[];
  #length = 0;
  #disposed = false;
  #lost = false;

  /** @internal Use {@link LlamaModel.createCache}. */
  constructor(capacity: number, keys: Tensor[], values: Tensor[]) {
    this.capacity = capacity;
    this.#keys = keys;
    this.#values = values;
  }

  /** How many positions hold keys and values. */
  get length(): number {
    return this.#length;
  }

  /** Forget positions from `length` on, so generation can resume from an earlier point. */
  truncate(length: number): void {
    if (!Number.isSafeInteger(length) || length < 0 || length > this.#length) {
      throw new RangeError(`cannot truncate a ${this.#length}-position cache to ${length}`);
    }
    this.#length = length;
  }

  /** @internal Swap in the updated per-layer tensors after a step. */
  advance(keys: Tensor[], values: Tensor[], added: number): void {
    this.#keys = keys;
    this.#values = values;
    this.#length += added;
  }

  /**
   * @internal A step failed after handing the cache tensors to its graph, so
   * they may be gone; the cache cannot be used again.
   */
  lose(): void {
    this.#lost = true;
  }

  /** @internal */
  layer(index: number): { key: Tensor; value: Tensor } {
    if (this.#disposed) throw new Error('the KV cache was disposed');
    if (this.#lost) throw new Error('the KV cache was lost to a failed step; create a new one');
    return { key: this.#keys[index]!, value: this.#values[index]! };
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const t of [...this.#keys, ...this.#values]) t.dispose();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}

/** Options for {@link LlamaModel.forward}. */
export interface ForwardOptions {
  /** Return logits for every input position, not only the last. */
  allLogits?: boolean;
}

/** A loaded llama-family model on one device. */
export class LlamaModel {
  readonly config: LlamaConfig;
  readonly backend: DeviceBackend;
  readonly #embedding: Linear;
  readonly #layers: readonly Layer[];
  readonly #outputNorm: Tensor;
  readonly #output: Linear;
  readonly #freqFactors: Float32Array | null;
  readonly #owned: Tensor[];
  #disposed = false;

  private constructor(
    config: LlamaConfig,
    backend: DeviceBackend,
    parts: {
      embedding: Linear;
      layers: Layer[];
      outputNorm: Tensor;
      output: Linear;
      freqFactors: Float32Array | null;
      owned: Tensor[];
    },
  ) {
    this.config = config;
    this.backend = backend;
    this.#embedding = parts.embedding;
    this.#layers = parts.layers;
    this.#outputNorm = parts.outputNorm;
    this.#output = parts.output;
    this.#freqFactors = parts.freqFactors;
    this.#owned = parts.owned;
  }

  /** Load the weights of an open GGUF file onto `backend`. */
  static async load(file: GgufFile, backend: DeviceBackend): Promise<LlamaModel> {
    const tokens = file.metadata.get('tokenizer.ggml.tokens');
    const config = llamaConfig(file.metadata, Array.isArray(tokens) ? tokens.length : 0);
    const owned: Tensor[] = [];
    try {
      const info = (name: string): GgufTensorInfo =>
        file.tensor(name) ?? fail(`tensor ${name} is missing`);
      const vector = async (name: string, size: number): Promise<Tensor> => {
        const t = info(name);
        if (t.elements !== size || t.dims.length !== 1) fail(`${name} must be a vector of ${size}`);
        const tensor = fromValues(backend, await file.readTensorF32(t), [size], 'f32');
        owned.push(tensor);
        return tensor;
      };
      const optionalVector = async (name: string, size: number): Promise<Tensor | null> =>
        file.tensor(name) ? vector(name, size) : null;
      // Any bias the file holds is applied; none is ignored.
      const linear = async (name: string, k: number, rows: number): Promise<Linear> => {
        const t = info(`${name}.weight`);
        if (t.dims.length !== 2 || t.dims[0] !== k || t.dims[1] !== rows) {
          fail(`${name}.weight must be ${k} x ${rows} in ggml order; got ${t.dims.join(' x ')}`);
        }
        const spec = { type: t.type.name, k };
        const weight = quantWeight(backend, await file.readTensor(t), rows, spec);
        owned.push(weight);
        return { weight, spec, rows, bias: await optionalVector(`${name}.bias`, rows) };
      };
      const { embedding: d, heads, kvHeads, headDim, feedForward: ff, vocabSize } = config;
      // qwen3 requires its query and key norms; another architecture uses them if present.
      const headNorm = (name: string) =>
        config.architecture === 'qwen3' ? vector(name, headDim) : optionalVector(name, headDim);
      const embedding = await linear('token_embd', d, vocabSize);
      const layers: Layer[] = [];
      for (let i = 0; i < config.layers; i++) {
        const p = `blk.${i}`;
        layers.push({
          attnNorm: await vector(`${p}.attn_norm.weight`, d),
          q: await linear(`${p}.attn_q`, d, heads * headDim),
          k: await linear(`${p}.attn_k`, d, kvHeads * headDim),
          v: await linear(`${p}.attn_v`, d, kvHeads * headDim),
          o: await linear(`${p}.attn_output`, heads * headDim, d),
          qNorm: await headNorm(`${p}.attn_q_norm.weight`),
          kNorm: await headNorm(`${p}.attn_k_norm.weight`),
          ffnNorm: await vector(`${p}.ffn_norm.weight`, d),
          gate: await linear(`${p}.ffn_gate`, d, ff),
          up: await linear(`${p}.ffn_up`, d, ff),
          down: await linear(`${p}.ffn_down`, ff, d),
        });
      }
      const outputNorm = await vector('output_norm.weight', d);
      const output = file.tensor('output.weight')
        ? await linear('output', d, vocabSize)
        : embedding;
      const factors = file.tensor('rope_freqs.weight');
      let freqFactors: Float32Array | null = null;
      if (factors) {
        if (factors.elements !== config.ropeDims / 2)
          fail(`rope_freqs.weight must have ${config.ropeDims / 2} entries`);
        freqFactors = await file.readTensorF32(factors);
      }
      await realize(...owned);
      return new LlamaModel(config, backend, {
        embedding,
        layers,
        outputNorm,
        output,
        freqFactors,
        owned,
      });
    } catch (error) {
      for (const t of owned) t.dispose();
      throw error;
    }
  }

  /** An empty cache for one sequence of up to `capacity` positions. */
  async createCache(capacity: number = this.config.contextLength): Promise<KvCache> {
    this.#check();
    if (!Number.isSafeInteger(capacity) || capacity <= 0)
      throw new RangeError(`cache capacity must be a positive integer; got ${capacity}`);
    const { layers, kvHeads, headDim } = this.config;
    const zeros = () =>
      fromValues(
        this.backend,
        new Float32Array(kvHeads * capacity * headDim),
        [kvHeads, capacity, headDim],
        'f32',
      ).cast('f16');
    const keys = Array.from({ length: layers }, zeros);
    const values = Array.from({ length: layers }, zeros);
    await realize(...keys, ...values);
    return new KvCache(capacity, keys, values);
  }

  /**
   * Run `tokens` at the cache's next positions, append their keys and values,
   * and return the logits: `[vocab]` for the last token, or `[tokens, vocab]`
   * row-major with `allLogits`.
   */
  async forward(
    cache: KvCache,
    tokens: readonly number[],
    options: ForwardOptions = {},
  ): Promise<Float32Array> {
    this.#check();
    const { vocabSize, layers, heads, kvHeads, headDim, epsilon } = this.config;
    const n = tokens.length;
    if (n === 0) throw new RangeError('forward needs at least one token');
    for (const token of tokens) {
      if (!Number.isInteger(token) || token < 0 || token >= vocabSize) {
        throw new RangeError(`token ${token} is outside the ${vocabSize}-token vocabulary`);
      }
    }
    const start = cache.length;
    const total = start + n;
    if (total > cache.capacity)
      throw new RangeError(`${total} positions exceed the cache capacity of ${cache.capacity}`);

    const made: Tensor[] = [];
    const track = <T extends Tensor>(t: T): T => {
      made.push(t);
      return t;
    };
    const ids = track(fromValues(this.backend, tokens, [n], 'i32'));
    const { cos, sin } = this.#ropeTables(start, n);
    const cosT = track(fromValues(this.backend, cos, [n, this.config.ropeDims / 2], 'f32'));
    const sinT = track(fromValues(this.backend, sin, [n, this.config.ropeDims / 2], 'f32'));
    const mode = this.config.ropeMode;
    const scale = 1 / Math.sqrt(headDim);

    let h = quantRows(this.#embedding.weight, ids, this.#embedding.spec);
    if (this.config.embeddingScale !== 1) h = h.mul(this.config.embeddingScale);
    const { activation } = this.config;
    // One offsets tensor for every layer's key and value writes.
    const at = track(fromValues(this.backend, [0, start, 0], [3], 'i32'));
    const keys: Tensor[] = [];
    const values: Tensor[] = [];
    for (let i = 0; i < layers; i++) {
      const layer = this.#layers[i]!;
      const x = rmsNorm(h, { weight: layer.attnNorm, epsilon });
      const q = rope(
        headNorm(apply(layer.q, x).reshape([n, heads, headDim]), layer.qNorm, epsilon),
        cosT,
        sinT,
        { mode },
      );
      const k = rope(
        headNorm(apply(layer.k, x).reshape([n, kvHeads, headDim]), layer.kNorm, epsilon),
        cosT,
        sinT,
        { mode },
      );
      const v = apply(layer.v, x).reshape([n, kvHeads, headDim]);
      const cached = cache.layer(i);
      // [kvHeads, n, headDim] written at [0, start, 0]; the old cache is handed over.
      const key = sliceUpdate(cached.key, k.permute([1, 0, 2]).cast('f16'), at, { donate: true });
      const value = sliceUpdate(cached.value, v.permute([1, 0, 2]).cast('f16'), at, {
        donate: true,
      });
      keys.push(key);
      values.push(value);
      // Query t sits at position start + t and sees keys 0 ..= start + t.
      const attended = attention(
        q.permute([1, 0, 2]),
        key.slice([null, { end: total }]),
        value.slice([null, { end: total }]),
        { scale, offset: start },
      )
        .permute([1, 0, 2])
        .reshape([n, heads * headDim]);
      h = h.add(apply(layer.o, attended));
      const y = rmsNorm(h, { weight: layer.ffnNorm, epsilon });
      const gate = apply(layer.gate, y);
      const ffn = (activation === 'silu' ? gate.silu() : gate.geluTanh()).mul(apply(layer.up, y));
      h = h.add(apply(layer.down, ffn));
    }
    let last = rmsNorm(h, { weight: this.#outputNorm, epsilon });
    if (!options.allLogits) last = last.slice([{ start: n - 1 }]);
    const logits = track(apply(this.#output, last));
    try {
      await realize(logits, ...keys, ...values);
      cache.advance(keys, values, n);
      return (await logits.data()) as Float32Array;
    } catch (error) {
      for (const t of [...keys, ...values]) t.dispose();
      cache.lose();
      throw error;
    } finally {
      for (const t of made) t.dispose();
    }
  }

  /** Free the weights. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const t of this.#owned) t.dispose();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  #check(): void {
    if (this.#disposed) throw new Error('the model was disposed');
  }

  /** cos and sin of every rotated pair's angle at positions `start ..< start + n`, as ggml computes them. */
  #ropeTables(start: number, n: number): { cos: Float32Array; sin: Float32Array } {
    const { ropeDims, ropeBase, ropeFreqScale } = this.config;
    const half = ropeDims / 2;
    const thetaScale = Math.fround(Math.pow(ropeBase, Math.fround(-2 / ropeDims)));
    const cos = new Float32Array(n * half);
    const sin = new Float32Array(n * half);
    for (let t = 0; t < n; t++) {
      let theta = Math.fround(start + t);
      for (let i = 0; i < half; i++) {
        const factor = this.#freqFactors ? this.#freqFactors[i]! : 1;
        const angle = Math.fround(ropeFreqScale * Math.fround(theta / factor));
        cos[t * half + i] = Math.cos(angle);
        sin[t * half + i] = Math.sin(angle);
        theta = Math.fround(theta * thetaScale);
      }
    }
    return { cos, sin };
  }
}

function headNorm(x: Tensor, weight: Tensor | null, epsilon: number): Tensor {
  return weight ? rmsNorm(x, { weight, epsilon }) : x;
}

function apply(linear: Linear, x: Tensor): Tensor {
  const y = quantMatmul(x, linear.weight, linear.spec);
  return linear.bias ? y.add(linear.bias) : y;
}
