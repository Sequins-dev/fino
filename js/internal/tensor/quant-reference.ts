/**
 * internal:tensor/quant-reference — the oracle for ggml block-quantized kernels.
 *
 * Each weight row is decoded exactly as ggml does (`internal:format/gguf/quants`,
 * which matches libggml bit for bit), and the products are accumulated in
 * `f64` with Neumaier compensation and rounded once to `f32`, as the
 * reference `matmul` does. Every accelerated quantized kernel is compared
 * against these.
 *
 * The kernels reach device memory only through the accessors the reference
 * backend passes in, so they share its storage without seeing its internals.
 *
 * @internal
 */
import {
  ggmlByteLength,
  ggmlTypeByName,
  dequantizeInto,
  type GgmlTypeInfo,
} from 'internal:format/gguf/quants';
import type { QuantKernels, Stream, TensorDesc } from 'internal:tensor/backend';
import { numel } from 'internal:tensor/shape';

/** How the reference kernels read and write a reference backend's memory. */
export interface ReferenceAccess {
  /** Every element of `desc`, in row-major order. */
  gather(desc: TensorDesc): ArrayLike<number | bigint>;
  /** Store `values` (row-major) into `desc`, rounding to its dtype. */
  scatter(desc: TensorDesc, values: ArrayLike<number>): void;
}

/** The ggml types the reference decodes: every type with a reference dequantizer, except plain integers. */
export const REFERENCE_QUANT_TYPES: readonly string[] = Object.freeze([
  'F32',
  'F16',
  'BF16',
  'Q4_0',
  'Q4_1',
  'Q5_0',
  'Q5_1',
  'Q8_0',
  'Q2_K',
  'Q3_K',
  'Q4_K',
  'Q5_K',
  'Q6_K',
  'Q8_K',
  'IQ4_NL',
  'IQ4_XS',
]);

function typeInfo(type: string, k: number): { info: GgmlTypeInfo; rowBytes: number } {
  const info = ggmlTypeByName(type);
  const rowBytes = info ? ggmlByteLength(info, k) : null;
  if (!info || rowBytes === null || !REFERENCE_QUANT_TYPES.includes(type)) {
    throw new TypeError(`no reference kernel for ${type} rows of ${k}`);
  }
  return { info, rowBytes };
}

// The weight decoded row by row into one f32 matrix.
function decode(access: ReferenceAccess, w: TensorDesc, type: string, k: number): Float32Array {
  const { info, rowBytes } = typeInfo(type, k);
  const rows = w.shape[0]!;
  if (w.dtype !== 'u8' || w.shape.length !== 2 || w.shape[1] !== rowBytes) {
    throw new TypeError(`a ${type} matrix of ${k} columns is u8 [rows, ${rowBytes}]`);
  }
  const bytes = Uint8Array.from(access.gather(w) as ArrayLike<number>);
  const out = new Float32Array(rows * k);
  for (let r = 0; r < rows; r++) {
    dequantizeInto(info, bytes.subarray(r * rowBytes, (r + 1) * rowBytes), k, out, r * k);
  }
  return out;
}

/** Neumaier-compensated `f64` dot product of `a[aAt..aAt+k)` and `b[bAt..bAt+k)`. */
function dot(a: ArrayLike<number>, aAt: number, b: Float32Array, bAt: number, k: number): number {
  let sum = 0;
  let compensation = 0;
  for (let p = 0; p < k; p++) {
    const value = a[aAt + p]! * b[bAt + p]!;
    const total = sum + value;
    if (Math.abs(sum) >= Math.abs(value)) compensation += sum - total + value;
    else compensation += value - total + sum;
    sum = total;
  }
  return Number.isFinite(sum) ? sum + compensation : sum;
}

/** The reference {@link QuantKernels} over a reference backend's memory. */
export function referenceQuantKernels(access: ReferenceAccess): QuantKernels {
  return Object.freeze({
    types: REFERENCE_QUANT_TYPES,
    matmul(
      x: TensorDesc,
      w: TensorDesc,
      out: TensorDesc,
      type: string,
      k: number,
      _stream: Stream,
    ) {
      const weights = decode(access, w, type, k);
      const n = w.shape[0]!;
      if (x.dtype !== 'f32' || out.dtype !== 'f32' || x.shape[x.shape.length - 1] !== k) {
        throw new TypeError(`quantMatmul takes f32 [..., ${k}] into f32 [..., ${n}]`);
      }
      const rows = numel(x.shape) / k;
      const input = access.gather(x) as ArrayLike<number>;
      const values = new Float64Array(rows * n);
      for (let i = 0; i < rows; i++) {
        for (let j = 0; j < n; j++) values[i * n + j] = dot(input, i * k, weights, j * k, k);
      }
      access.scatter(out, values);
    },
    rows(
      w: TensorDesc,
      ids: TensorDesc,
      out: TensorDesc,
      type: string,
      k: number,
      _stream: Stream,
    ) {
      const weights = decode(access, w, type, k);
      const n = w.shape[0]!;
      const index = access.gather(ids);
      const values = new Float32Array(index.length * k);
      for (let i = 0; i < index.length; i++) {
        const row = Number(index[i]);
        if (!Number.isInteger(row) || row < 0 || row >= n) {
          throw new RangeError(`quantRows index ${row} is out of range for ${n} rows`);
        }
        values.set(weights.subarray(row * k, (row + 1) * k), i * k);
      }
      access.scatter(out, values);
    },
    dequantize(w: TensorDesc, out: TensorDesc, type: string, k: number, _stream: Stream) {
      access.scatter(out, decode(access, w, type, k));
    },
  });
}
