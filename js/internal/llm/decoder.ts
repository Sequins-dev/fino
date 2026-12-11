/**
 * internal:llm/decoder — one generic decoder that builds any registered
 * family from its `ModelSpec`.
 *
 * Each layer is a norm, self-attention (grouped-query, with the biases,
 * QK-norm, and RoPE the spec names) appending to the key/value cache, a
 * residual add, a norm, the feed-forward network, and a residual add; a
 * final norm and the output head follow, the head tied to the embedding
 * when the spec says so. The blocks come from `internal:llm/blocks`; this
 * module only loads parameters and wires the blocks together.
 *
 * Weights are read through a {@link WeightSource}, so the same loader
 * takes GGUF files and safetensors checkpoints: matrices stay in their
 * stored type (a GGUF block type, or `F32`, `F16`, or `BF16`) as `u8`
 * tensors multiplied with `quantMatmul`, so a model takes about its file
 * size in memory; vectors (norm scales, biases) are widened to `f32`. A
 * fused source tensor (Phi-3's `qkv_proj`) is read once and split by rows.
 *
 * The key/value cache is preallocated per layer as
 * `[kvHeads, capacity, headDim]`, and each step writes into it with a
 * donated `sliceUpdate` instead of copying it. Its dtype is a load option:
 * `f16` matches llama.cpp's default and is what {@link DecoderModel.load}
 * uses for GGUF files; `f32` matches transformers and is what
 * {@link openHfModel} uses. A model with a sliding window shorter than its
 * context refuses a cache longer than the window, since only then would the
 * window change results.
 *
 * @internal
 */
import { dequantize, type GgufFile } from 'fino:format/gguf';
import type { DeviceBackend } from 'internal:tensor/backend';
import { quantRowBytes, quantWeight } from 'internal:tensor/quant';
import { fromValues, full, keep, realize, type Tensor } from 'internal:tensor/tensor';
import type { SafetensorsCheckpoint } from 'internal:tensor/checkpoint';
import {
  Linear,
  embedTokens,
  feedForward,
  linear,
  normalize,
  ropeFactors,
  ropeTables,
  selfAttention,
  type AttentionWeights,
  type MlpWeights,
} from 'internal:llm/blocks';
import { ggufModelSpec } from 'internal:llm/gguf-spec';
import { hfModelShape, hfModelSpec, isNativeHfConfig } from 'internal:llm/hf-spec';
import { openHfCheckpoint, readHfMetadata, type HfMetadata } from 'internal:llm/hf';
import type { ModelFileOptions, ModelFiles } from 'internal:llm/files';
import type { ModelSpec, WeightRef } from 'internal:llm/spec';

/** Where a model's tensors' bytes come from: a GGUF file or a safetensors checkpoint. */
export interface WeightSource {
  /** The bytes of the tensor called `name`, exactly as stored. */
  readTensor(name: string): Promise<Uint8Array>;
}

/** Options for loading a {@link DecoderModel}. */
export interface DecoderOptions {
  /** The key/value cache's dtype. Defaults to `'f16'` for GGUF and `'f32'` for safetensors. */
  cacheType?: 'f16' | 'f32';
}

/** Options for {@link DecoderModel.forward}. */
export interface ForwardOptions {
  /** Return logits for every input position, not only the last. */
  allLogits?: boolean;
}

/** What `internal:llm/generate` reads of a model's configuration. */
export interface DecoderConfig {
  readonly vocabSize: number;
  /** The context the model was trained for. */
  readonly contextLength: number;
}

/**
 * Per-layer keys and values for one sequence. Positions `[0, length)` are
 * filled; {@link DecoderModel.forward} appends.
 */
export class KvCache {
  readonly capacity: number;
  #keys: Tensor[];
  #values: Tensor[];
  #length = 0;
  #disposed = false;
  #lost = false;

  /** @internal Use {@link DecoderModel.createCache}. */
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

interface Layer {
  readonly attnNorm: Tensor;
  readonly attention: AttentionWeights;
  readonly mlpNorm: Tensor;
  readonly mlp: MlpWeights;
}

interface Parts {
  readonly embed: Linear;
  readonly layers: readonly Layer[];
  readonly norm: Tensor;
  readonly head: Linear;
  readonly ropeFactors: Float32Array | null;
  readonly owned: Tensor[];
}

/** Reads a spec's parameters from a source onto a backend, tracking what it made. */
class Loader {
  readonly owned: Tensor[] = [];
  readonly #spec: ModelSpec;
  readonly #source: WeightSource;
  readonly #backend: DeviceBackend;
  /** Fused source tensors still awaiting a consumer, with how many remain. */
  readonly #pending = new Map<string, { bytes: Promise<Uint8Array>; remaining: number }>();
  readonly #consumers = new Map<string, number>();

  constructor(spec: ModelSpec, source: WeightSource, backend: DeviceBackend) {
    this.#spec = spec;
    this.#source = source;
    this.#backend = backend;
    for (const ref of Object.values(spec.weights)) {
      if (ref.rows) this.#consumers.set(ref.name, (this.#consumers.get(ref.name) ?? 0) + 1);
    }
  }

  #ref(name: string): WeightRef {
    const ref = this.#spec.weights[name];
    if (!ref) throw new RangeError(`the model spec has no weight ${name}`);
    return ref;
  }

  async #bytes(ref: WeightRef): Promise<Uint8Array> {
    if (!ref.rows) return this.#source.readTensor(ref.name);
    let entry = this.#pending.get(ref.name);
    if (!entry) {
      entry = {
        bytes: this.#source.readTensor(ref.name),
        remaining: this.#consumers.get(ref.name)!,
      };
      this.#pending.set(ref.name, entry);
    }
    const bytes = await entry.bytes;
    if (--entry.remaining === 0) this.#pending.delete(ref.name);
    return bytes;
  }

  has(name: string): boolean {
    return name in this.#spec.weights;
  }

  async vector(name: string): Promise<Tensor> {
    const values = await this.host(name);
    const tensor = fromValues(this.#backend, values, [values.length], 'f32');
    this.owned.push(tensor);
    return tensor;
  }

  async optionalVector(name: string): Promise<Tensor | null> {
    return this.has(name) ? this.vector(name) : null;
  }

  /** A vector parameter decoded to `f32` on the host, with any offset folded in. */
  async host(name: string): Promise<Float32Array> {
    const ref = this.#ref(name);
    const n = ref.shape.reduce((a, b) => a * b, 1);
    const values = dequantize(ref.type, await this.#bytes(ref), n);
    if (ref.offset) for (let i = 0; i < n; i++) values[i] = Math.fround(values[i]! + ref.offset);
    return values;
  }

  async matrix(name: string): Promise<Linear> {
    const ref = this.#ref(name);
    const k = ref.shape[1]!;
    const spec = { type: ref.type, k };
    const rows = ref.rows?.count ?? ref.shape[0]!;
    let bytes = await this.#bytes(ref);
    if (ref.rows) {
      const rowBytes = quantRowBytes(spec);
      bytes = bytes.subarray(ref.rows.start * rowBytes, (ref.rows.start + rows) * rowBytes);
    }
    const weight = quantWeight(this.#backend, bytes, rows, spec);
    this.owned.push(weight);
    return new Linear(weight, spec, rows, await this.optionalVector(`${name}.bias`));
  }

  async load(): Promise<Parts> {
    const spec = this.#spec;
    const embed = await this.matrix('embed');
    const layers: Layer[] = [];
    for (let i = 0; i < spec.layers; i++) {
      const p = `layers.${i}.`;
      const attnNorm = await this.vector(`${p}attnNorm`);
      const attention: AttentionWeights = {
        q: await this.matrix(`${p}attn.q`),
        k: await this.matrix(`${p}attn.k`),
        v: await this.matrix(`${p}attn.v`),
        o: await this.matrix(`${p}attn.o`),
        qNorm: await this.optionalVector(`${p}attn.qNorm`),
        kNorm: await this.optionalVector(`${p}attn.kNorm`),
      };
      const mlpNorm = await this.vector(`${p}mlpNorm`);
      const mlp: MlpWeights = {
        gate: this.has(`${p}mlp.gate`) ? await this.matrix(`${p}mlp.gate`) : null,
        up: await this.matrix(`${p}mlp.up`),
        down: await this.matrix(`${p}mlp.down`),
      };
      layers.push({ attnNorm, attention, mlpNorm, mlp });
    }
    const norm = await this.vector('norm');
    const head = spec.tiedEmbeddings ? embed : await this.matrix('head');
    const stored = this.has('ropeFreqs') ? await this.host('ropeFreqs') : null;
    return {
      embed,
      layers,
      norm,
      head,
      ropeFactors: spec.rope ? ropeFactors(spec.rope, stored) : null,
      owned: this.owned,
    };
  }
}

/** A loaded decoder model on one device. */
export class DecoderModel {
  /** The model's description. */
  readonly spec: ModelSpec;
  readonly config: DecoderConfig;
  readonly backend: DeviceBackend;
  /** The key/value cache's dtype. */
  readonly cacheType: 'f16' | 'f32';
  readonly #parts: Parts;
  #ropeCos: Tensor | null = null;
  #ropeSin: Tensor | null = null;
  #ropeCosHost: Float32Array | null = null;
  #ropeSinHost: Float32Array | null = null;
  #ropeCapacity = 0;
  readonly #atScratch = new Int32Array(3);
  readonly #singleTokenScratch = new Int32Array(1);
  #disposed = false;

  private constructor(
    spec: ModelSpec,
    backend: DeviceBackend,
    cacheType: 'f16' | 'f32',
    parts: Parts,
  ) {
    this.spec = spec;
    this.config = Object.freeze({ vocabSize: spec.vocab, contextLength: spec.maxPositions });
    this.backend = backend;
    this.cacheType = cacheType;
    this.#parts = parts;
  }

  /**
   * Load the model `spec` describes, reading its weights from `source` onto
   * `backend`. Any tensors made before a failure are freed.
   */
  static async fromSpec(
    spec: ModelSpec,
    source: WeightSource,
    backend: DeviceBackend,
    options: DecoderOptions = {},
  ): Promise<DecoderModel> {
    const cacheType = options.cacheType ?? (spec.format === 'gguf' ? 'f16' : 'f32');
    if (cacheType !== 'f16' && cacheType !== 'f32') {
      throw new TypeError(`cacheType must be 'f16' or 'f32', not ${String(cacheType)}`);
    }
    const loader = new Loader(spec, source, backend);
    try {
      const parts = await loader.load();
      await realize(...parts.owned);
      return new DecoderModel(spec, backend, cacheType, parts);
    } catch (error) {
      for (const t of loader.owned) t.dispose();
      throw error;
    }
  }

  /** Load the decoder in an open GGUF file onto `backend`. */
  static async load(
    file: GgufFile,
    backend: DeviceBackend,
    options: DecoderOptions & { label?: string } = {},
  ): Promise<DecoderModel> {
    const spec = ggufModelSpec(file, options.label === undefined ? {} : { label: options.label });
    return DecoderModel.fromSpec(spec, file, backend, options);
  }

  /** The longest cache {@link DecoderModel.createCache} accepts: the window, if any, else unbounded. */
  get maxCacheCapacity(): number {
    return this.spec.attention.window ?? Number.MAX_SAFE_INTEGER;
  }

  /**
   * The cache capacity for a caller that requested none: `preferred`,
   * clamped to {@link DecoderModel.maxCacheCapacity}, so a model whose
   * sliding window is shorter than the usual default still opens (Phi-3-mini
   * gets 2047 positions rather than failing at 4096). A capacity requested
   * explicitly is not clamped: {@link DecoderModel.createCache} refuses one
   * beyond the window.
   */
  defaultContextSize(preferred: number): number {
    if (!Number.isSafeInteger(preferred) || preferred <= 0) {
      throw new RangeError(
        `the preferred context size must be a positive integer; got ${preferred}`,
      );
    }
    return Math.min(preferred, this.maxCacheCapacity);
  }

  /**
   * An empty cache for one sequence of up to `capacity` positions; by
   * default the trained context, or the sliding window when it is shorter.
   */
  async createCache(
    capacity: number = Math.min(this.spec.maxPositions, this.maxCacheCapacity),
  ): Promise<KvCache> {
    this.#check();
    if (!Number.isSafeInteger(capacity) || capacity <= 0)
      throw new RangeError(`cache capacity must be a positive integer; got ${capacity}`);
    if (capacity > this.maxCacheCapacity) {
      throw new RangeError(
        `a cache of ${capacity} positions exceeds the model's ${this.maxCacheCapacity}-position ` +
          'sliding window, which this runtime does not implement',
      );
    }
    const { layers, attention } = this.spec;
    const { kvHeads, headDim } = attention;
    const shape = [kvHeads, capacity, headDim];
    const keys = Array.from({ length: layers }, () => full(this.backend, shape, 0, this.cacheType));
    const values = Array.from({ length: layers }, () =>
      full(this.backend, shape, 0, this.cacheType),
    );
    await realize(...keys, ...values);
    return new KvCache(capacity, keys, values);
  }

  async #ensureRopeTables(total: number, cacheCapacity: number): Promise<void> {
    const rope = this.spec.rope;
    if (!rope || total <= this.#ropeCapacity) return;
    const half = rope.dims / 2;
    const target = Math.max(
      total,
      Math.min(Math.max(cacheCapacity, total), Math.max(256, this.#ropeCapacity * 2)),
    );
    const added = ropeTables(
      rope,
      this.#parts.ropeFactors,
      this.#ropeCapacity,
      target - this.#ropeCapacity,
    );
    const nextCosHost = new Float32Array(target * half);
    const nextSinHost = new Float32Array(target * half);
    if (this.#ropeCosHost !== null && this.#ropeSinHost !== null) {
      nextCosHost.set(this.#ropeCosHost);
      nextSinHost.set(this.#ropeSinHost);
    }
    nextCosHost.set(added.cos, this.#ropeCapacity * half);
    nextSinHost.set(added.sin, this.#ropeCapacity * half);
    const nextCos = keep(fromValues(this.backend, nextCosHost, [target, half], 'f32'));
    const nextSin = keep(fromValues(this.backend, nextSinHost, [target, half], 'f32'));
    try {
      await realize(nextCos, nextSin);
    } catch (error) {
      nextCos.dispose();
      nextSin.dispose();
      throw error;
    }
    this.#ropeCos?.dispose();
    this.#ropeSin?.dispose();
    this.#ropeCos = nextCos;
    this.#ropeSin = nextSin;
    this.#ropeCosHost = nextCosHost;
    this.#ropeSinHost = nextSinHost;
    this.#ropeCapacity = target;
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
    const spec = this.spec;
    const parts = this.#parts;
    const n = tokens.length;
    if (n === 0) throw new RangeError('forward needs at least one token');
    for (const token of tokens) {
      if (!Number.isInteger(token) || token < 0 || token >= spec.vocab) {
        throw new RangeError(`token ${token} is outside the ${spec.vocab}-token vocabulary`);
      }
    }
    const start = cache.length;
    const total = start + n;
    if (total > cache.capacity)
      throw new RangeError(`${total} positions exceed the cache capacity of ${cache.capacity}`);

    if (spec.rope) await this.#ensureRopeTables(total, cache.capacity);

    const made: Tensor[] = [];
    const track = <T extends Tensor>(t: T): T => {
      made.push(t);
      return t;
    };
    let tokenValues: ArrayLike<number> = tokens;
    if (n === 1) {
      this.#singleTokenScratch[0] = tokens[0]!;
      tokenValues = this.#singleTokenScratch;
    }
    const ids = track(fromValues(this.backend, tokenValues, [n], 'i32'));
    let cos: Tensor | null = null;
    let sin: Tensor | null = null;
    if (spec.rope) {
      cos = track(this.#ropeCos!.slice([{ start, end: total }]));
      sin = track(this.#ropeSin!.slice([{ start, end: total }]));
    }
    // One offsets tensor for every layer's key and value writes.
    this.#atScratch[0] = 0;
    this.#atScratch[1] = start;
    this.#atScratch[2] = 0;
    const at = track(fromValues(this.backend, this.#atScratch, [3], 'i32'));
    const step = {
      cos,
      sin,
      mode: spec.rope?.mode ?? 'neox',
      at,
      start,
      total,
      epsilon: spec.norm.epsilon,
    } as const;

    let h = embedTokens(parts.embed, ids, spec.embedScale);
    const keys = new Array<Tensor>(spec.layers);
    const values = new Array<Tensor>(spec.layers);
    for (let i = 0; i < spec.layers; i++) {
      const layer = parts.layers[i]!;
      const x = normalize(h, { weight: layer.attnNorm }, spec.norm);
      const attended = selfAttention(x, layer.attention, spec.attention, cache.layer(i), step);
      keys[i] = attended.key;
      values[i] = attended.value;
      h = h.add(attended.out);
      const y = normalize(h, { weight: layer.mlpNorm }, spec.norm);
      h = h.add(feedForward(y, layer.mlp, spec.mlp));
    }
    let last = normalize(h, { weight: parts.norm }, spec.norm);
    if (!options.allLogits) last = last.slice([{ start: n - 1 }]);
    const logits = track(linear(parts.head, last));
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

  /** Free the weights. Idempotent. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#ropeCos?.dispose();
    this.#ropeSin?.dispose();
    this.#ropeCos = null;
    this.#ropeSin = null;
    this.#ropeCosHost = null;
    this.#ropeSinHost = null;
    this.#ropeCapacity = 0;
    for (const t of this.#parts.owned) t.dispose();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  #check(): void {
    if (this.#disposed) throw new Error('the model was disposed');
  }
}

/** Options for {@link openHfModel}. */
export interface OpenHfModelOptions extends DecoderOptions, ModelFileOptions {}

/** A transformers model loaded onto a device, with what its files said about it. */
export interface HfModel {
  readonly model: DecoderModel;
  readonly metadata: HfMetadata;
}

/**
 * Open a transformers decoder from its files (a local directory from
 * `localModelFiles` or a hub repository from `hubModelFiles`) onto
 * `backend`. The metadata files are read and the model checked against the
 * registry first; then the checkpoint's shards are opened (fetched, for a
 * hub model), the weights read, and the checkpoint closed.
 */
export async function openHfModel(
  files: ModelFiles,
  backend: DeviceBackend,
  options: OpenHfModelOptions = {},
): Promise<HfModel> {
  const fetch = options.signal ? { signal: options.signal } : {};
  const metadata = await readHfMetadata(files, { ...fetch, isNative: isNativeHfConfig });
  // Refuse on the configuration before any shard is fetched.
  hfModelShape(metadata, files.label);
  const checkpoint: SafetensorsCheckpoint = await openHfCheckpoint(files, fetch);
  try {
    const spec = hfModelSpec(metadata, checkpoint.tensors, files.label);
    const model = await DecoderModel.fromSpec(
      spec,
      checkpoint,
      backend,
      options.cacheType ? { cacheType: options.cacheType } : {},
    );
    return { model, metadata };
  } finally {
    await checkpoint.close();
  }
}
