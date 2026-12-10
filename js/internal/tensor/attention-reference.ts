/**
 * internal:tensor/attention-reference - the kernel interface for rotary
 * embeddings and causal attention, and the reference kernels that are its
 * oracle. The operations themselves are in `internal:tensor/attention`.
 *
 * @internal
 */
import type { Stream, TensorDesc } from 'internal:tensor/backend';

/** Which values of a head a rotation pairs. */
export type RopeMode = 'normal' | 'neox';

/** What a backend implements to run {@link rope} and {@link attention} as single operations. */
export interface TransformerKernels {
  rope(
    x: TensorDesc,
    cos: TensorDesc,
    sin: TensorDesc,
    out: TensorDesc,
    mode: RopeMode,
    stream: Stream,
  ): void;
  attention(
    q: TensorDesc,
    k: TensorDesc,
    v: TensorDesc,
    out: TensorDesc,
    scale: number,
    offset: number,
    stream: Stream,
  ): void;
}

/** How the reference kernels read and write a backend's memory. */
export interface TransformerAccess {
  /** Every element of `desc` as a number, in row-major order. */
  gather(desc: TensorDesc): ArrayLike<number>;
  /** Store `values` (row-major) into `desc`, rounding to its dtype. */
  scatter(desc: TensorDesc, values: ArrayLike<number>): void;
}

/** The oracle kernels: `f64` arithmetic, one rounding to `f32` per result. */
export function referenceTransformerKernels(access: TransformerAccess): TransformerKernels {
  return Object.freeze({
    rope(x: TensorDesc, cos: TensorDesc, sin: TensorDesc, out: TensorDesc, mode: RopeMode) {
      const [n, heads, dim] = x.shape as [number, number, number];
      const half = cos.shape[1]!;
      const values = Float64Array.from(access.gather(x));
      const c = access.gather(cos);
      const s = access.gather(sin);
      for (let t = 0; t < n; t++) {
        for (let h = 0; h < heads; h++) {
          const base = (t * heads + h) * dim;
          for (let i = 0; i < half; i++) {
            const [a, b] =
              mode === 'neox' ? [base + i, base + i + half] : [base + 2 * i, base + 2 * i + 1];
            const x0 = values[a]!;
            const x1 = values[b]!;
            const cv = c[t * half + i]!;
            const sv = s[t * half + i]!;
            values[a] = x0 * cv - x1 * sv;
            values[b] = x0 * sv + x1 * cv;
          }
        }
      }
      access.scatter(out, values);
    },
    attention(
      q: TensorDesc,
      k: TensorDesc,
      v: TensorDesc,
      out: TensorDesc,
      scale: number,
      offset: number,
    ) {
      const [heads, n, d] = q.shape as [number, number, number];
      const [kvHeads, length] = k.shape as [number, number, number];
      const dv = v.shape[2]!;
      const groups = heads / kvHeads;
      const qs = access.gather(q);
      const ks = access.gather(k);
      const vs = access.gather(v);
      const result = new Float64Array(heads * n * dv);
      const scores = new Float64Array(length);
      for (let h = 0; h < heads; h++) {
        const kv = Math.floor(h / groups);
        for (let i = 0; i < n; i++) {
          const visible = Math.min(length, offset + i + 1);
          let peak = -Infinity;
          for (let j = 0; j < visible; j++) {
            let dot = 0;
            for (let c = 0; c < d; c++)
              dot += qs[(h * n + i) * d + c]! * ks[(kv * length + j) * d + c]!;
            scores[j] = dot * scale;
            if (scores[j]! > peak) peak = scores[j]!;
          }
          let total = 0;
          for (let j = 0; j < visible; j++) total += scores[j] = Math.exp(scores[j]! - peak);
          const at = (h * n + i) * dv;
          for (let j = 0; j < visible; j++) {
            const weight = scores[j]! / total;
            for (let c = 0; c < dv; c++)
              result[at + c] = result[at + c]! + weight * vs[(kv * length + j) * dv + c]!;
          }
        }
      }
      access.scatter(out, result);
    },
  });
}
