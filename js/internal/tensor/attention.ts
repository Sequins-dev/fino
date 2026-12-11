/**
 * internal:tensor/attention - rotary embeddings and causal attention as
 * engine operations.
 *
 * A transformer layer spelled in elementwise operations is dozens of graph
 * nodes per step: slices and concatenations for each rotation, casts of the
 * whole key/value cache, a mask, a scale, a softmax. Two operations carry
 * that work instead:
 *
 * - `rope(x, cos, sin, { mode })` rotates the leading `2 * cos.shape[1]`
 *   values of each head of `x [n, heads, dim]` by the angles whose cosines
 *   and sines are given per position: adjacent pairs in `'normal'` mode
 *   (Llama), the two halves in `'neox'` mode (GPT-NeoX, Qwen). Callers
 *   compute the tables, so every frequency schedule (base, linear scaling,
 *   per-frequency factors) is theirs to choose.
 * - `attention(q, k, v, { scale, offset })` is scaled dot-product attention
 *   of `q [heads, n, d]` over `k [kvHeads, T, d]` and `v [kvHeads, T, dv]`,
 *   with each group of `heads / kvHeads` query heads sharing a key head, and
 *   query `i` seeing keys `0 ..= offset + i`. Keys and values may be `f16`
 *   (a cache) or `f32`; the result is `f32 [heads, n, dv]`.
 *
 * A backend provides them through {@link TransformerKernels}. On one that
 * does not, both functions compose the same computation from ordinary
 * operations, so every device runs them. The reference kernels compute in
 * `f64` and round once, and are the oracle.
 *
 * @internal
 */
import { produce, type DeviceArray } from 'internal:tensor/array';
import type { DeviceBackend } from 'internal:tensor/backend';
import type { RopeMode, TransformerKernels } from 'internal:tensor/attention-reference';
import { concat } from 'internal:tensor/movement';
import { defineOp, type Meta } from 'internal:tensor/graph';
import { compose, fromValues, type Tensor } from 'internal:tensor/tensor';

export type { RopeMode, TransformerKernels };

/** A backend that may carry transformer kernels. */
export type WithTransformer = DeviceBackend & { readonly transformer?: TransformerKernels };

function kernels(backend: DeviceBackend): TransformerKernels | undefined {
  return (backend as WithTransformer).transformer;
}

/** Options for {@link rope}. */
export interface RopeOptions {
  mode: RopeMode;
}

/** Rotate the leading values of each head of `x [n, heads, dim]` by per-position angles. */
export function rope(x: Tensor, cos: Tensor, sin: Tensor, options: RopeOptions): Tensor {
  const { mode } = options;
  if (mode !== 'normal' && mode !== 'neox')
    throw new TypeError(`rope mode must be 'normal' or 'neox', not '${String(mode)}'`);
  if (kernels(x.backend)) return compose('rope', [x, cos, sin], { mode });
  checkRope(x, cos, sin);
  return composedRope(x, cos, sin, mode);
}

/** Options for {@link attention}. */
export interface AttentionOptions {
  /** Multiplies every score; usually `1 / sqrt(d)`. */
  scale: number;
  /** The position of the first query: query `i` sees keys `0 ..= offset + i`. */
  offset: number;
}

/** Causal grouped-query attention of `q [heads, n, d]` over `k [kvHeads, T, d]` and `v [kvHeads, T, dv]`. */
export function attention(q: Tensor, k: Tensor, v: Tensor, options: AttentionOptions): Tensor {
  const { scale, offset } = options;
  if (typeof scale !== 'number' || !Number.isFinite(scale))
    throw new RangeError(`attention scale must be finite, not ${scale}`);
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new RangeError(`attention offset must be a non-negative integer, not ${offset}`);
  if (kernels(q.backend)) return compose('attention', [q, k, v], { scale, offset });
  checkAttention(q, k, v);
  return composedAttention(q, k, v, scale, offset);
}

type Shaped = Pick<Meta, 'shape' | 'dtype'>;

function describe(x: Shaped): string {
  return `${x.dtype} [${x.shape.join(', ')}]`;
}

function checkRope(x: Shaped, cos: Shaped, sin: Shaped): number[] {
  if (x.dtype !== 'f32' || x.shape.length !== 3)
    throw new TypeError(`rope takes f32 [n, heads, dim], not ${describe(x)}`);
  const [n, , dim] = x.shape as [number, number, number];
  for (const [name, t] of [
    ['cos', cos],
    ['sin', sin],
  ] as const) {
    if (t.dtype !== 'f32' || t.shape.length !== 2 || t.shape[0] !== n || 2 * t.shape[1]! > dim) {
      throw new TypeError(
        `rope ${name} must be f32 [${n}, at most ${dim / 2}], not ${describe(t)}`,
      );
    }
  }
  if (cos.shape[1] !== sin.shape[1])
    throw new TypeError('rope cos and sin must have the same shape');
  return [...x.shape];
}

function checkAttention(q: Shaped, k: Shaped, v: Shaped): number[] {
  if (q.dtype !== 'f32' || q.shape.length !== 3)
    throw new TypeError(`attention q must be f32 [heads, n, d], not ${describe(q)}`);
  const [heads, n, d] = q.shape as [number, number, number];
  for (const [name, t] of [
    ['k', k],
    ['v', v],
  ] as const) {
    if ((t.dtype !== 'f32' && t.dtype !== 'f16') || t.shape.length !== 3) {
      throw new TypeError(
        `attention ${name} must be f32 or f16 [kvHeads, T, d], not ${describe(t)}`,
      );
    }
  }
  const [kvHeads, length, kd] = k.shape as [number, number, number];
  if (kd !== d) throw new TypeError(`attention k has ${kd} values per head, but q has ${d}`);
  if (v.shape[0] !== kvHeads || v.shape[1] !== length) {
    throw new TypeError(`attention v must be [${kvHeads}, ${length}, dv], not ${describe(v)}`);
  }
  if (kvHeads === 0 || heads % kvHeads !== 0)
    throw new TypeError(
      `attention needs ${heads} query heads to be a multiple of ${kvHeads} key heads`,
    );
  return [heads, n, v.shape[2]!];
}

defineOp('rope', {
  infer(operands, attrs, backend) {
    if (!kernels(backend)) throw new TypeError(`device does not support rope`);
    const [x, cos, sin] = operands;
    if (
      operands.length !== 3 ||
      typeof x !== 'object' ||
      typeof cos !== 'object' ||
      typeof sin !== 'object'
    ) {
      throw new TypeError('rope takes x, cos, and sin tensors');
    }
    return { shape: checkRope(x, cos, sin), dtype: 'f32', attrs: { mode: attrs.mode } };
  },
  run(node, operands) {
    const [x, cos, sin] = operands as DeviceArray[];
    const { backend } = node;
    return produce(backend, node.shape, 'f32', (out) =>
      kernels(backend)!.rope(
        x!.describe(),
        cos!.describe(),
        sin!.describe(),
        out.describe(),
        node.attrs.mode as RopeMode,
        backend.defaultStream,
      ),
    );
  },
});

defineOp('attention', {
  infer(operands, attrs, backend) {
    if (!kernels(backend)) throw new TypeError(`device does not support attention`);
    const [q, k, v] = operands;
    if (
      operands.length !== 3 ||
      typeof q !== 'object' ||
      typeof k !== 'object' ||
      typeof v !== 'object'
    ) {
      throw new TypeError('attention takes q, k, and v tensors');
    }
    return {
      shape: checkAttention(q, k, v),
      dtype: 'f32',
      attrs: { scale: attrs.scale, offset: attrs.offset },
    };
  },
  run(node, operands) {
    const [q, k, v] = operands as DeviceArray[];
    const { backend } = node;
    return produce(backend, node.shape, 'f32', (out) =>
      kernels(backend)!.attention(
        q!.describe(),
        k!.describe(),
        v!.describe(),
        out.describe(),
        node.attrs.scale as number,
        node.attrs.offset as number,
        backend.defaultStream,
      ),
    );
  },
});

// ---- the same computations from ordinary operations ----

function composedRope(x: Tensor, cos: Tensor, sin: Tensor, mode: RopeMode): Tensor {
  const [n, heads, dim] = x.shape as [number, number, number];
  const half = cos.shape[1]!;
  const rotated = 2 * half;
  const c = cos.reshape([n, 1, half]);
  const s = sin.reshape([n, 1, half]);
  const part = rotated === dim ? x : x.slice([null, null, { end: rotated }]);
  let x0: Tensor;
  let x1: Tensor;
  if (mode === 'neox') {
    x0 = part.slice([null, null, { end: half }]);
    x1 = part.slice([null, null, { start: half }]);
  } else {
    const pairs = part.reshape([n, heads, half, 2]);
    x0 = pairs.slice([null, null, null, { end: 1 }]).reshape([n, heads, half]);
    x1 = pairs.slice([null, null, null, { start: 1 }]).reshape([n, heads, half]);
  }
  const out0 = x0.mul(c).sub(x1.mul(s));
  const out1 = x0.mul(s).add(x1.mul(c));
  const joined =
    mode === 'neox'
      ? concat([out0, out1], -1)
      : concat([out0.reshape([n, heads, half, 1]), out1.reshape([n, heads, half, 1])], -1).reshape([
          n,
          heads,
          rotated,
        ]);
  return rotated === dim ? joined : concat([joined, x.slice([null, null, { start: rotated }])], -1);
}

function composedAttention(q: Tensor, k: Tensor, v: Tensor, scale: number, offset: number): Tensor {
  const [heads, n, d] = q.shape as [number, number, number];
  const [kvHeads, length] = k.shape as [number, number, number];
  const dv = v.shape[2]!;
  const groups = heads / kvHeads;
  const kf = k.dtype === 'f32' ? k : k.cast('f32');
  const vf = v.dtype === 'f32' ? v : v.cast('f32');
  let scores = q
    .reshape([kvHeads, groups * n, d])
    .matmul(kf.transpose())
    .mul(scale);
  // When offset + 1 >= length, every query sees all keys (causal mask is all zeros).
  if (offset + 1 < length) {
    const mask = new Float32Array(n * length);
    for (let i = 0; i < n; i++)
      for (let j = offset + i + 1; j < length; j++) mask[i * length + j] = -Infinity;
    const maskT = fromValues(q.backend, mask, [n, length], 'f32');
    scores =
      groups === 1
        ? scores.add(maskT)
        : scores
            .reshape([kvHeads, groups, n, length])
            .add(maskT)
            .reshape([kvHeads, groups * n, length]);
  }
  return scores.softmax(-1).matmul(vf).reshape([heads, n, dv]);
}
