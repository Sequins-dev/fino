/**
 * internal:tensor/nn/layers — the layers a transformer is built from.
 *
 * Each layer is a {@link Module} composing existing tensor operations, so it
 * needs nothing from a backend beyond those operations and differentiates
 * through their gradient rules. Layers whose initial values are random take a
 * required {@link Generator}: there is no global random state, so a model is
 * reproducible from its seed and the order its layers are built in.
 *
 * @internal
 */
import { isFloat, type DType } from 'internal:tensor/dtype';
import { arange, full, type CreateOptions } from 'internal:tensor/create';
import { Generator } from 'internal:tensor/random';
import type { DeviceSpec } from 'internal:tensor/registry';
import { formatShape } from 'internal:tensor/shape';
import type { Tensor } from 'internal:tensor/tensor';
import { Module } from 'internal:tensor/nn/module';
import type { Parameter } from 'internal:tensor/nn/parameter';
import { dropout } from 'internal:tensor/nn/functional';

/** Where a layer's parameters are made. */
export interface LayerOptions {
  /** A float dtype for the parameters; `f32` by default. */
  dtype?: DType | undefined;
  /** The device, as for tensor creation; `'auto'` by default. */
  device?: DeviceSpec | undefined;
}

/** Options for a layer that draws random values. */
export interface RandomLayerOptions extends LayerOptions {
  /** The generator the layer draws its initial values, or its masks, from. Required. */
  generator: Generator;
}

/** A module that maps one tensor to another, as every layer here does. */
export interface Layer extends Module {
  /** Apply the layer to `x`. */
  forward(x: Tensor): Tensor;
}

/**
 * A fully connected layer: `x @ weightᵀ + bias` over the last axis of `x`.
 *
 * The weight has shape `[outFeatures, inFeatures]`, as in PyTorch, so a
 * checkpoint's layout carries over; the transpose is a view and copies
 * nothing. Weight and bias are both drawn uniformly from
 * `±1 / sqrt(inFeatures)`, PyTorch's default.
 */
export class Linear extends Module implements Layer {
  /** The size of the last axis of an input. */
  readonly inFeatures: number;
  /** The size of the last axis of the output. */
  readonly outFeatures: number;
  #weight: Parameter;
  #bias: Parameter | null;

  /**
   * A layer mapping `inFeatures` to `outFeatures`, drawing its initial values
   * from `options.generator`. `options.bias` (on by default) adds a bias.
   */
  constructor(
    inFeatures: number,
    outFeatures: number,
    options: RandomLayerOptions & { bias?: boolean | undefined },
  ) {
    super();
    const generator = requireGenerator('Linear', options);
    this.inFeatures = checkSize('Linear', 'inFeatures', inFeatures);
    this.outFeatures = checkSize('Linear', 'outFeatures', outFeatures);
    const bound = 1 / Math.sqrt(Math.max(inFeatures, 1));
    const range = { ...place('Linear', options), low: -bound, high: bound };
    this.#weight = this.registerParameter(
      'weight',
      generator.uniform([outFeatures, inFeatures], range),
    );
    this.#bias =
      (options.bias ?? true)
        ? this.registerParameter('bias', generator.uniform([outFeatures], range))
        : null;
  }

  /** The `[outFeatures, inFeatures]` weight. */
  get weight(): Parameter {
    return this.#weight;
  }

  /** The `[outFeatures]` bias, or `null` when the layer has none. */
  get bias(): Parameter | null {
    return this.#bias;
  }

  /** Apply the layer to `x`, whose last axis must be `inFeatures`. */
  forward(x: Tensor): Tensor {
    this.checkInput(x);
    checkLastAxis('Linear', x, this.inFeatures);
    const out = x.matmul(this.#weight.value.transpose());
    return this.#bias ? out.add(this.#bias.value) : out;
  }
}

/**
 * A lookup table from integer ids to vectors of `dim` values, initialised
 * from a standard normal distribution.
 *
 * Its gradient is a scatter-add, so an id that appears more than once in a
 * batch accumulates the gradient from every appearance.
 */
export class Embedding extends Module implements Layer {
  /** The number of ids, `[0, count)`. */
  readonly count: number;
  /** The length of each vector. */
  readonly dim: number;
  #weight: Parameter;

  /** A table of `count` vectors of `dim` values, drawn from `options.generator`. */
  constructor(count: number, dim: number, options: RandomLayerOptions) {
    super();
    const generator = requireGenerator('Embedding', options);
    this.count = checkSize('Embedding', 'count', count);
    this.dim = checkSize('Embedding', 'dim', dim);
    this.#weight = this.registerParameter(
      'weight',
      generator.normal([count, dim], place('Embedding', options)),
    );
  }

  /** The `[count, dim]` table. */
  get weight(): Parameter {
    return this.#weight;
  }

  /**
   * The vectors for `ids`, an integer tensor of any shape, as a tensor of
   * shape `[...ids.shape, dim]`. An id outside `[0, count)` surfaces when the
   * result is realized.
   */
  forward(ids: Tensor): Tensor {
    this.checkInput(ids);
    if (isFloat(ids.dtype) || ids.dtype === 'bool') {
      throw new TypeError(`Embedding ids must be integers, not ${ids.dtype}`);
    }
    return this.#weight.value.indexSelect(0, ids);
  }
}

/** Options for {@link LayerNorm} and {@link RMSNorm}. */
export interface NormLayerOptions extends LayerOptions {
  /** Added to the variance before its square root. `1e-5` by default. */
  epsilon?: number | undefined;
  /** Whether the layer has a learned per-position scale (and, for `LayerNorm`, shift). On by default. */
  affine?: boolean | undefined;
}

/**
 * Layer normalisation over the last axis: each line centred on its mean,
 * scaled to unit variance, then scaled by `weight` and shifted by `bias`,
 * which start as ones and zeros.
 */
export class LayerNorm extends Module implements Layer {
  /** The size of the last axis it normalises. */
  readonly size: number;
  /** The epsilon, as given; kernels use it rounded to `f32`. */
  readonly epsilon: number;
  #weight: Parameter | null;
  #bias: Parameter | null;

  /** A layer normalising lines of `size` values. */
  constructor(size: number, options: NormLayerOptions = {}) {
    super();
    this.size = checkSize('LayerNorm', 'size', size);
    this.epsilon = checkEpsilon('LayerNorm', options.epsilon);
    const affine = options.affine ?? true;
    const where = place('LayerNorm', options);
    this.#weight = affine ? this.registerParameter('weight', full([size], 1, where)) : null;
    this.#bias = affine ? this.registerParameter('bias', full([size], 0, where)) : null;
  }

  /** The `[size]` scale, or `null` without `affine`. */
  get weight(): Parameter | null {
    return this.#weight;
  }

  /** The `[size]` shift, or `null` without `affine`. */
  get bias(): Parameter | null {
    return this.#bias;
  }

  /** Normalise `x`, a float tensor whose last axis is `size`. */
  forward(x: Tensor): Tensor {
    this.checkInput(x);
    checkLastAxis('LayerNorm', x, this.size);
    return x.layerNorm({
      epsilon: this.epsilon,
      ...(this.#weight ? { weight: this.#weight.value } : {}),
      ...(this.#bias ? { bias: this.#bias.value } : {}),
    });
  }
}

/**
 * Root-mean-square normalisation over the last axis (Zhang and Sennrich,
 * 2019): each line scaled to a unit root mean square without centring, then
 * by `weight`, which starts as ones.
 */
export class RMSNorm extends Module implements Layer {
  /** The size of the last axis it normalises. */
  readonly size: number;
  /** The epsilon, as given; kernels use it rounded to `f32`. */
  readonly epsilon: number;
  #weight: Parameter | null;

  /** A layer normalising lines of `size` values. */
  constructor(size: number, options: NormLayerOptions = {}) {
    super();
    this.size = checkSize('RMSNorm', 'size', size);
    this.epsilon = checkEpsilon('RMSNorm', options.epsilon);
    this.#weight =
      (options.affine ?? true)
        ? this.registerParameter('weight', full([size], 1, place('RMSNorm', options)))
        : null;
  }

  /** The `[size]` scale, or `null` without `affine`. */
  get weight(): Parameter | null {
    return this.#weight;
  }

  /** Normalise `x`, a float tensor whose last axis is `size`. */
  forward(x: Tensor): Tensor {
    this.checkInput(x);
    checkLastAxis('RMSNorm', x, this.size);
    return x.rmsNorm({
      epsilon: this.epsilon,
      ...(this.#weight ? { weight: this.#weight.value } : {}),
    });
  }
}

/**
 * Dropout in training mode, the identity in evaluation mode. In training each
 * element is zeroed with probability `p` and the rest scaled by
 * `1 / (1 - p)`, with masks drawn from the layer's generator, so the masks of
 * a run are fixed by its seed and the order of forward passes.
 */
export class Dropout extends Module implements Layer {
  /** The probability of zeroing an element, in `[0, 1)`. */
  readonly p: number;
  #generator: Generator;

  /** Dropout with probability `p`, drawing masks from `options.generator`. */
  constructor(p: number, options: { generator: Generator }) {
    super();
    checkProbability(p);
    this.p = p;
    this.#generator = requireGenerator('Dropout', options);
  }

  /** `x` with dropout applied in training mode, or `x` itself in evaluation mode. */
  forward(x: Tensor): Tensor {
    this.checkInput(x);
    if (!this.training || this.p === 0) return x;
    return dropout(x, this.p, this.#generator);
  }
}

/** Layers applied one after another, registered as `0`, `1`, and so on. */
export class Sequential extends Module implements Layer {
  #layers: readonly Layer[];

  /** A module applying `layers` in order. */
  constructor(...layers: Layer[]) {
    super();
    layers.forEach((layer, index) => this.registerModule(String(index), layer));
    this.#layers = Object.freeze([...layers]);
  }

  /** The layers, in order. */
  get layers(): readonly Layer[] {
    return this.#layers;
  }

  /** Apply every layer in order to `x`. */
  forward(x: Tensor): Tensor {
    this.checkInput(x);
    let value = x;
    for (const layer of this.#layers) value = layer.forward(value);
    return value;
  }
}

/** Options for {@link MultiHeadAttention}. */
export interface AttentionOptions extends RandomLayerOptions {
  /** Whether the query, key, value, and output projections have biases. On by default. */
  bias?: boolean | undefined;
  /**
   * Whether each position may attend only to itself and earlier positions,
   * as a decoder needs. Off by default.
   */
  causal?: boolean | undefined;
  /** Dropout applied to the attention weights in training. 0 by default. */
  dropout?: number | undefined;
}

/**
 * Multi-head scaled dot-product self-attention (Vaswani et al., 2017) over
 * `[batch, tokens, dim]`.
 *
 * Query, key, value, and output are `Linear` layers registered as `query`,
 * `key`, `value`, and `out`. Heads are split from the channel axis and folded
 * into the batch, so each product is one batched `matmul`. A causal mask sets
 * the scores of later positions to `-Infinity` before the softmax.
 */
export class MultiHeadAttention extends Module implements Layer {
  /** The channel count, `heads * headDim`. */
  readonly dim: number;
  /** The number of heads. */
  readonly heads: number;
  /** The channels per head. */
  readonly headDim: number;
  /** Whether attention is causal. */
  readonly causal: boolean;
  #query: Linear;
  #key: Linear;
  #value: Linear;
  #out: Linear;
  #dropout: Dropout | null;

  /** Attention over `dim` channels split into `heads` heads, drawing from `options.generator`. */
  constructor(dim: number, heads: number, options: AttentionOptions) {
    super();
    requireGenerator('MultiHeadAttention', options);
    this.dim = checkSize('MultiHeadAttention', 'dim', dim);
    this.heads = checkSize('MultiHeadAttention', 'heads', heads);
    if (heads === 0 || dim % heads !== 0) {
      throw new RangeError(`${dim} channels do not divide into ${heads} heads`);
    }
    this.headDim = dim / heads;
    this.causal = options.causal ?? false;
    const projection = { ...options, bias: options.bias ?? true };
    this.#query = this.registerModule('query', new Linear(dim, dim, projection));
    this.#key = this.registerModule('key', new Linear(dim, dim, projection));
    this.#value = this.registerModule('value', new Linear(dim, dim, projection));
    this.#out = this.registerModule('out', new Linear(dim, dim, projection));
    const p = checkProbability(options.dropout ?? 0);
    this.#dropout = p > 0 ? this.registerModule('dropout', new Dropout(p, options)) : null;
  }

  /** Attend over `x`, of shape `[batch, tokens, dim]`, giving the same shape. */
  forward(x: Tensor): Tensor {
    this.checkInput(x);
    if (x.rank !== 3 || x.shape[2] !== this.dim) {
      throw new RangeError(
        `MultiHeadAttention takes [batch, tokens, ${this.dim}], not ${formatShape(x.shape)}`,
      );
    }
    const [batch, tokens] = x.shape as [number, number, number];
    const split = (y: Tensor) =>
      y
        .reshape([batch, tokens, this.heads, this.headDim])
        .permute([0, 2, 1, 3])
        .reshape([batch * this.heads, tokens, this.headDim]);
    const query = split(this.#query.forward(x));
    const key = split(this.#key.forward(x));
    const value = split(this.#value.forward(x));
    let scores = query.matmul(key.transpose()).mul(1 / Math.sqrt(this.headDim));
    if (this.causal) {
      const positions = arange(tokens, { device: x.device });
      const allowed = positions.reshape([tokens, 1]).ge(positions.reshape([1, tokens]));
      scores = scores.where(allowed, -Infinity);
    }
    let weights = scores.softmax(-1);
    if (this.#dropout) weights = this.#dropout.forward(weights);
    const merged = weights
      .matmul(value)
      .reshape([batch, this.heads, tokens, this.headDim])
      .permute([0, 2, 1, 3])
      .reshape([batch, tokens, this.dim]);
    return this.#out.forward(merged);
  }
}

/** Options for {@link TransformerBlock}. */
export interface TransformerBlockOptions extends AttentionOptions {
  /**
   * Whether every linear layer has a bias: the four attention projections and
   * both feed-forward layers. On by default.
   */
  bias?: boolean | undefined;
  /** The feed-forward hidden width as a multiple of `dim`. 4 by default. */
  mlpRatio?: number | undefined;
  /** The epsilon of both layer norms. `1e-5` by default. */
  epsilon?: number | undefined;
}

/**
 * A pre-norm transformer block: `x + attention(norm1(x))`, then
 * `h + fc2(gelu(fc1(norm2(h))))`. Normalising before each sub-layer keeps the
 * residual path an identity, which lets deep stacks train without warm-up.
 * Children are `norm1`, `attention`, `norm2`, `fc1`, and `fc2`, and with
 * `dropout` set, each residual branch is followed by dropout as well.
 */
export class TransformerBlock extends Module implements Layer {
  /** The channel count. */
  readonly dim: number;
  #norm1: LayerNorm;
  #attention: MultiHeadAttention;
  #norm2: LayerNorm;
  #fc1: Linear;
  #fc2: Linear;
  #dropout: Dropout | null;

  /** A block over `dim` channels with `heads` attention heads, drawing from `options.generator`. */
  constructor(dim: number, heads: number, options: TransformerBlockOptions) {
    super();
    requireGenerator('TransformerBlock', options);
    this.dim = checkSize('TransformerBlock', 'dim', dim);
    const ratio = options.mlpRatio ?? 4;
    if (typeof ratio !== 'number' || !(ratio > 0) || !Number.isFinite(ratio)) {
      throw new RangeError(`mlpRatio must be a finite number above 0, not ${String(ratio)}`);
    }
    const hidden = Math.max(1, Math.round(dim * ratio));
    const norm = { dtype: options.dtype, device: options.device, epsilon: options.epsilon };
    this.#norm1 = this.registerModule('norm1', new LayerNorm(dim, norm));
    this.#attention = this.registerModule('attention', new MultiHeadAttention(dim, heads, options));
    this.#norm2 = this.registerModule('norm2', new LayerNorm(dim, norm));
    this.#fc1 = this.registerModule('fc1', new Linear(dim, hidden, options));
    this.#fc2 = this.registerModule('fc2', new Linear(hidden, dim, options));
    const p = checkProbability(options.dropout ?? 0);
    this.#dropout = p > 0 ? this.registerModule('dropout', new Dropout(p, options)) : null;
  }

  /** Apply the block to `x`, of shape `[batch, tokens, dim]`. */
  forward(x: Tensor): Tensor {
    this.checkInput(x);
    const branch = (y: Tensor) => (this.#dropout ? this.#dropout.forward(y) : y);
    const h = x.add(branch(this.#attention.forward(this.#norm1.forward(x))));
    const mlp = this.#fc2.forward(this.#fc1.forward(this.#norm2.forward(h)).gelu());
    return h.add(branch(mlp));
  }
}

function requireGenerator(
  layer: string,
  options: { generator?: Generator } | undefined,
): Generator {
  const generator = options?.generator;
  if (!(generator instanceof Generator)) {
    throw new TypeError(
      `${layer} needs options.generator, a seeded Generator; there is no global random state`,
    );
  }
  return generator;
}

function checkProbability(p: number): number {
  if (typeof p !== 'number' || !(p >= 0 && p < 1)) {
    throw new RangeError(`dropout probability must be in [0, 1), not ${String(p)}`);
  }
  return p;
}

function checkEpsilon(layer: string, epsilon: number | undefined): number {
  const value = epsilon ?? 1e-5;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(
      `${layer} epsilon must be a finite number of at least 0, not ${String(value)}`,
    );
  }
  return value;
}

function checkSize(layer: string, name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${layer} ${name} must be a non-negative integer, not ${String(value)}`);
  }
  return value;
}

function place(layer: string, options: LayerOptions): Omit<CreateOptions, 'requiresGrad'> {
  const dtype = options.dtype ?? 'f32';
  if (!isFloat(dtype))
    throw new TypeError(`${layer} parameters must be a float dtype, not ${dtype}`);
  return { dtype, device: options.device };
}

function checkLastAxis(layer: string, x: Tensor, size: number): void {
  if (x.rank < 1 || x.shape[x.rank - 1] !== size) {
    throw new RangeError(`${layer} expects a last axis of ${size}, not ${formatShape(x.shape)}`);
  }
}
