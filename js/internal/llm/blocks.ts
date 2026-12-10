/**
 * internal:llm/blocks — the decoder's building blocks over engine
 * operations.
 *
 * Each block is a small function from tensors to tensors, written once in
 * terms of `internal:tensor` operations (`quantMatmul`, `quantRows`,
 * `rmsNorm`, `layerNorm`, `rope`, `attention`, `sliceUpdate`), so it runs on
 * every backend and is checked against the reference backend:
 *
 * - {@link linear}: a weight matrix in any ggml storage type (`F32`, `F16`,
 *   `BF16`, or a quantized block type), with an optional bias;
 * - {@link embedTokens}: token embedding rows, optionally scaled;
 * - {@link normalize}: RMS or layer normalization;
 * - {@link feedForward}: SwiGLU, GeGLU (erf or tanh GELU), or plain GELU;
 * - {@link ropeFactors} and {@link ropeTables}: RoPE angles on the host the
 *   way ggml computes them, with linear and llama3 scaling;
 * - {@link selfAttention}: grouped-query attention with optional biases,
 *   QK-norm, and RoPE, appending to a donated key/value cache.
 *
 * Full-precision weights stay in their stored dtype and go through
 * `quantMatmul`, which widens `F16` and `BF16` rows to `f32` as it reads
 * them, so a `bf16` checkpoint costs half the memory of its `f32` copy;
 * every product accumulates in `f32`.
 *
 * Blocks hold no state. `internal:llm/decoder` composes them from a
 * `ModelSpec`.
 *
 * @internal
 */
import { rmsNorm, layerNorm } from 'internal:tensor/dispatch';
import { attention, rope } from 'internal:tensor/attention';
import { quantMatmul, quantRows, type QuantSpec } from 'internal:tensor/quant';
import type { Tensor } from 'internal:tensor/tensor';
import { sliceUpdate } from 'internal:tensor/update';
import type { AttentionSpec, MlpSpec, NormSpec, RopeSpec } from 'internal:llm/spec';

/** Structural shape accepted by {@link linear} and {@link embedTokens}. */
export interface LinearLike {
  /** `u8 [rows, rowBytes]` holding the stored rows. */
  readonly weight: Tensor;
  readonly spec: QuantSpec;
  readonly rows: number;
  /** `f32 [rows]`, or `null`. */
  readonly bias: Tensor | null;
}

/** A weight matrix of `rows` rows in its storage type, with an optional bias. */
export class Linear implements LinearLike {
  /** `u8 [rows, rowBytes]` holding the stored rows. */
  readonly weight: Tensor;
  readonly spec: QuantSpec;
  readonly rows: number;
  /** `f32 [rows]`, or `null`. */
  readonly bias: Tensor | null;

  constructor(weight: Tensor, spec: QuantSpec, rows: number, bias: Tensor | null = null) {
    this.weight = weight;
    this.spec = spec;
    this.rows = rows;
    this.bias = bias;
  }

  /** `x[..., k] · Wᵀ (+ b)`, giving `[..., rows]` in `f32`. */
  project(x: Tensor): Tensor {
    const y = quantMatmul(x, this.weight, this.spec);
    return this.bias ? y.add(this.bias) : y;
  }

  /** The embedding rows of `ids` (`i32 [n]`), times `scale` unless it is 1. */
  embed(ids: Tensor, scale = 1): Tensor {
    const rows = quantRows(this.weight, ids, this.spec);
    return scale === 1 ? rows : rows.mul(scale);
  }

  /** Dispose the weight tensor and optional bias tensor. */
  dispose(): void {
    this.weight.dispose();
    this.bias?.dispose();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}

/** `x[..., k] · Wᵀ (+ b)`, giving `[..., rows]` in `f32`. */
export function linear(layer: LinearLike, x: Tensor): Tensor {
  return layer instanceof Linear
    ? layer.project(x)
    : new Linear(layer.weight, layer.spec, layer.rows, layer.bias).project(x);
}

/** The embedding rows of `ids` (`i32 [n]`), times `scale` unless it is 1. */
export function embedTokens(table: LinearLike, ids: Tensor, scale = 1): Tensor {
  return table instanceof Linear
    ? table.embed(ids, scale)
    : new Linear(table.weight, table.spec, table.rows, table.bias).embed(ids, scale);
}

/** A normalization layer's parameters. */
export interface NormWeights {
  /** `f32`, the effective scale (any `1 + w` offset already folded in). */
  readonly weight: Tensor;
  readonly bias?: Tensor | null;
}

/** RMS or layer normalization of the last axis. */
export function normalize(
  x: Tensor,
  weights: NormWeights,
  norm: Pick<NormSpec, 'kind' | 'epsilon'>,
): Tensor {
  const options = { weight: weights.weight, epsilon: norm.epsilon };
  if (norm.kind === 'layer') {
    return layerNorm(x, weights.bias ? { ...options, bias: weights.bias } : options);
  }
  return rmsNorm(x, options);
}

/** The feed-forward network's projections; `gate` is `null` for an ungated network. */
export interface MlpWeights {
  readonly gate: LinearLike | null;
  readonly up: LinearLike;
  readonly down: LinearLike;
}

function activate(x: Tensor, activation: MlpSpec['activation']): Tensor {
  if (activation === 'silu') return x.silu();
  if (activation === 'gelu') return x.gelu();
  return x.geluTanh();
}

/** `down(act(gate(x)) · up(x))` for gated networks, `down(act(up(x)))` otherwise. */
export function feedForward(x: Tensor, weights: MlpWeights, mlp: MlpSpec): Tensor {
  if (mlp.kind === 'gelu')
    return linear(weights.down, activate(linear(weights.up, x), mlp.activation));
  if (!weights.gate) throw new TypeError(`a ${mlp.kind} network needs a gate projection`);
  const gated = activate(linear(weights.gate, x), mlp.activation).mul(linear(weights.up, x));
  return linear(weights.down, gated);
}

/**
 * Per-frequency angle divisors for `rope`, or `null` when every divisor
 * is 1. `stored` supplies them for `'factors'` scaling (GGUF's
 * `rope_freqs.weight`); `'llama3'` computes them as transformers'
 * `_compute_llama3_parameters` and llama.cpp's converter do: frequencies
 * whose wavelength exceeds `originalMaxPositions / lowFreqFactor` are divided
 * by `factor`, those shorter than `originalMaxPositions / highFreqFactor` are
 * kept, and the band between is interpolated.
 */
export function ropeFactors(rope: RopeSpec, stored: Float32Array | null): Float32Array | null {
  const { scaling, dims, base } = rope;
  if (scaling.type === 'factors') {
    if (!stored || stored.length !== dims / 2) {
      throw new RangeError(`RoPE factors must have ${dims / 2} entries`);
    }
    return stored;
  }
  if (scaling.type !== 'llama3') return null;
  const { factor, lowFreqFactor, highFreqFactor, originalMaxPositions } = scaling;
  const lowWavelen = originalMaxPositions / lowFreqFactor;
  const highWavelen = originalMaxPositions / highFreqFactor;
  const out = new Float32Array(dims / 2);
  for (let i = 0; i < out.length; i++) {
    const freq = 1 / Math.fround(Math.pow(base, Math.fround((2 * i) / dims)));
    const wavelen = (2 * Math.PI) / freq;
    if (wavelen < highWavelen) out[i] = 1;
    else if (wavelen > lowWavelen) out[i] = factor;
    else {
      const smooth =
        (originalMaxPositions / wavelen - lowFreqFactor) / (highFreqFactor - lowFreqFactor);
      out[i] = 1 / ((1 - smooth) / factor + smooth);
    }
  }
  return out;
}

/** The multiplier every angle takes besides per-frequency factors: `1 / factor` for linear scaling. */
export function ropeFreqScale(rope: RopeSpec): number {
  const { scaling } = rope;
  if (scaling.type === 'linear') return 1 / scaling.factor;
  if (scaling.type === 'factors') return 1 / scaling.factor;
  return 1;
}

/**
 * cos and sin of every rotated pair's angle at positions `start ..< start + n`,
 * `[n, dims / 2]` row-major, computed in `f32` with ggml's running product
 * so positions agree with llama.cpp's.
 */
export function ropeTables(
  spec: RopeSpec,
  factors: Float32Array | null,
  start: number,
  n: number,
): { cos: Float32Array; sin: Float32Array } {
  const half = spec.dims / 2;
  const freqScale = ropeFreqScale(spec);
  const thetaScale = Math.fround(Math.pow(spec.base, Math.fround(-2 / spec.dims)));
  const cos = new Float32Array(n * half);
  const sin = new Float32Array(n * half);
  for (let t = 0; t < n; t++) {
    let theta = Math.fround(start + t);
    for (let i = 0; i < half; i++) {
      const factor = factors ? factors[i]! : 1;
      const angle = Math.fround(freqScale * Math.fround(theta / factor));
      cos[t * half + i] = Math.cos(angle);
      sin[t * half + i] = Math.sin(angle);
      theta = Math.fround(theta * thetaScale);
    }
  }
  return { cos, sin };
}

/** One layer's attention parameters. */
export interface AttentionWeights {
  readonly q: LinearLike;
  readonly k: LinearLike;
  readonly v: LinearLike;
  readonly o: LinearLike;
  /** QK-norm scales over each head, or `null`. */
  readonly qNorm: Tensor | null;
  readonly kNorm: Tensor | null;
}

/** What one forward step shares across layers. */
export interface AttentionStep {
  /** `f32 [n, ropeDims / 2]` tables from {@link ropeTables}, or `null` without RoPE. */
  readonly cos: Tensor | null;
  readonly sin: Tensor | null;
  readonly mode: RopeSpec['mode'];
  /** `i32 [3]`: `[0, start, 0]`, where the step's keys and values are written. */
  readonly at: Tensor;
  /** The cache position of the first token. */
  readonly start: number;
  /** Positions filled after the step: `start + n`. */
  readonly total: number;
  /** The norm epsilon, for QK-norm. */
  readonly epsilon: number;
}

/** A layer's cache tensors, `[kvHeads, capacity, headDim]`. */
export interface LayerCache {
  readonly key: Tensor;
  readonly value: Tensor;
}

function headNorm(x: Tensor, weight: Tensor | null, epsilon: number): Tensor {
  return weight ? rmsNorm(x, { weight, epsilon }) : x;
}

function rotate(x: Tensor, step: AttentionStep): Tensor {
  return step.cos && step.sin ? rope(x, step.cos, step.sin, { mode: step.mode }) : x;
}

/**
 * Causal grouped-query self-attention of `x [n, hidden]`. The step's keys
 * and values are cast to the cache's dtype and written into it with a
 * donated `sliceUpdate`, so the old cache tensors are handed over and must
 * not be used again; the returned `key` and `value` replace them.
 */
export function selfAttention(
  x: Tensor,
  weights: AttentionWeights,
  spec: Pick<AttentionSpec, 'heads' | 'kvHeads' | 'headDim' | 'scale'>,
  cache: LayerCache,
  step: AttentionStep,
): { out: Tensor; key: Tensor; value: Tensor } {
  const { heads, kvHeads, headDim, scale } = spec;
  const n = x.shape[0]!;
  const q = rotate(
    headNorm(linear(weights.q, x).reshape([n, heads, headDim]), weights.qNorm, step.epsilon),
    step,
  );
  const k = rotate(
    headNorm(linear(weights.k, x).reshape([n, kvHeads, headDim]), weights.kNorm, step.epsilon),
    step,
  );
  const v = linear(weights.v, x).reshape([n, kvHeads, headDim]);
  const store = (t: Tensor, into: Tensor) => {
    const moved = t.permute([1, 0, 2]);
    return sliceUpdate(into, into.dtype === 'f32' ? moved : moved.cast(into.dtype), step.at, {
      donate: true,
    });
  };
  const key = store(k, cache.key);
  const value = store(v, cache.value);
  // Query t sits at position start + t and sees keys 0 ..= start + t.
  const attended = attention(
    q.permute([1, 0, 2]),
    key.slice([null, { end: step.total }]),
    value.slice([null, { end: step.total }]),
    { scale, offset: step.start },
  )
    .permute([1, 0, 2])
    .reshape([n, heads * headDim]);
  return { out: linear(weights.o, attended), key, value };
}
