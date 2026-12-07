/**
 * internal:tensor/blas — the platform BLAS as a fast path for `matmul`.
 *
 * The `blas` device is the reference CPU device with `f32` and `f64`
 * matrix products handed to the platform's `cblas_sgemm` and `cblas_dgemm`:
 * Accelerate on macOS, and OpenBLAS or a CBLAS library elsewhere. Every
 * other operation, and every other dtype, is the reference implementation
 * unchanged. It is a fast path, not an oracle: its products are checked
 * against the reference with the accelerated-backend tolerances, since a
 * BLAS accumulates in the operands' own precision and in its own order.
 *
 * It is opt-in. Its provider ranks below the reference CPU, so `'auto'`
 * still resolves to the exact oracle; ask for `device: 'blas'`, or set
 * `FINO_TENSOR_DEVICE=blas`. `FINO_TENSOR_BLAS` names a library to load
 * instead of the platform's, or `off` to make the device unavailable.
 *
 * BLAS reads a matrix whose rows or columns are evenly spaced with a unit
 * step, so most views (transposes included) are passed in place; any other
 * layout, such as a negative or zero inner stride, is copied first.
 *
 * @internal
 */
import { dlopen } from 'fino:ffi';
import { env, os } from 'internal:process';
import type { BackendProvider, Stream, TensorDesc } from 'internal:tensor/backend';
import { ReferenceBackend } from 'internal:tensor/reference';
import { numel, unravel } from 'internal:tensor/shape';

const ROW_MAJOR = 101;
const NO_TRANSPOSE = 111;
const TRANSPOSE = 112;
const INT_MAX = 2 ** 31 - 1;

type Floats = Float32Array | Float64Array;

/** The `gemm` entry points of one BLAS library. */
export interface Gemm {
  /** The library path or name it was loaded from. */
  readonly library: string;
  /** `C = A·B` (with `alpha` 1 and `beta` 0) in `f32`, as `cblas_sgemm`. */
  sgemm(args: GemmArgs<Float32Array>): void;
  /** `C = A·B` in `f64`, as `cblas_dgemm`. */
  dgemm(args: GemmArgs<Float64Array>): void;
}

/** One row-major `gemm`: each matrix starts at element 0 of its array. */
export interface GemmArgs<T extends Floats> {
  m: number;
  n: number;
  k: number;
  a: T;
  transposeA: boolean;
  lda: number;
  b: T;
  transposeB: boolean;
  ldb: number;
  c: T;
  ldc: number;
}

/** Where a platform BLAS usually is, most specific first. */
export function blasCandidates(platform = os): string[] {
  return platform === 'darwin'
    ? ['/System/Library/Frameworks/Accelerate.framework/Accelerate']
    : ['libopenblas.so.0', 'libopenblas.so', 'libcblas.so.3', 'libblas.so.3'];
}

/**
 * The first library of `candidates` that exports both `gemm`s, or `null`.
 * `FINO_TENSOR_BLAS` replaces the candidates with one path, or with none
 * when it is `off`.
 */
export function loadBlas(
  candidates = blasCandidates(),
  setting = env.FINO_TENSOR_BLAS,
): Gemm | null {
  if (setting === 'off') return null;
  for (const library of setting ? [setting] : candidates) {
    try {
      return bind(library);
    } catch {
      // Not there, or not a CBLAS: try the next one.
    }
  }
  return null;
}

function bind(library: string): Gemm {
  const gemm = (scalar: 'f32' | 'f64') =>
    ({
      parameters: [
        'i32',
        'i32',
        'i32',
        'i32',
        'i32',
        'i32',
        scalar,
        'buffer',
        'i32',
        'buffer',
        'i32',
        scalar,
        'buffer',
        'i32',
      ],
      result: 'void',
    }) as const;
  const lib = dlopen(library, { cblas_sgemm: gemm('f32'), cblas_dgemm: gemm('f64') });
  const call =
    <T extends Floats>(fn: (...args: never[]) => unknown) =>
    (g: GemmArgs<T>) =>
      (fn as (...args: unknown[]) => void)(
        ROW_MAJOR,
        g.transposeA ? TRANSPOSE : NO_TRANSPOSE,
        g.transposeB ? TRANSPOSE : NO_TRANSPOSE,
        g.m,
        g.n,
        g.k,
        1,
        g.a,
        g.lda,
        g.b,
        g.ldb,
        0,
        g.c,
        g.ldc,
      );
  return {
    library,
    sgemm: call<Float32Array>(lib.symbols.cblas_sgemm),
    dgemm: call<Float64Array>(lib.symbols.cblas_dgemm),
  };
}

/**
 * How BLAS can read a `rows` by `cols` matrix whose elements are `rowStride`
 * and `colStride` apart: in place, row-major or column-major (as a
 * transpose), with a leading dimension; or `null` when it must be copied.
 */
export function matrixLayout(
  rows: number,
  cols: number,
  rowStride: number,
  colStride: number,
): { transposed: boolean; ld: number } | null {
  if ((cols === 1 || colStride === 1) && (rows === 1 || rowStride >= cols)) {
    return { transposed: false, ld: rows === 1 ? Math.max(1, cols) : rowStride };
  }
  if ((rows === 1 || rowStride === 1) && (cols === 1 || colStride >= rows)) {
    return { transposed: true, ld: cols === 1 ? Math.max(1, rows) : colStride };
  }
  return null;
}

/** The reference device, with `f32` and `f64` products done by `gemm`. */
export class BlasBackend extends ReferenceBackend {
  readonly gemm: Gemm;

  constructor(gemm: Gemm, index = 0, type = 'blas') {
    super(index, type);
    this.gemm = gemm;
  }

  override matmul(a: TensorDesc, b: TensorDesc, out: TensorDesc, stream: Stream): void {
    const rank = out.shape.length;
    const float = out.dtype === 'f32' || out.dtype === 'f64';
    const [m, k, n] = [a.shape[rank - 2], a.shape[rank - 1], b.shape[rank - 1]];
    const usable =
      float &&
      a.dtype === out.dtype &&
      b.dtype === out.dtype &&
      rank >= 2 &&
      a.shape.length === rank &&
      b.shape.length === rank &&
      m !== undefined &&
      k !== undefined &&
      n !== undefined &&
      Math.max(m, k, n) <= INT_MAX;
    // The reference checks every operand and reports every mismatch.
    if (!usable) return super.matmul(a, b, out, stream);
    if (
      out.shape[rank - 2] !== m ||
      out.shape[rank - 1] !== n ||
      b.shape[rank - 2] !== k ||
      out.shape.slice(0, -2).some((size, axis) => a.shape[axis] !== size || b.shape[axis] !== size)
    ) {
      return super.matmul(a, b, out, stream);
    }
    const left = this.floatElements(a);
    const right = this.floatElements(b);
    const result = this.floatElements(out);
    const batch = out.shape.slice(0, -2);
    for (let group = 0; group < numel(batch); group++) {
      const at = unravel(group, batch);
      const base = (desc: TensorDesc) =>
        at.reduce((offset, coord, axis) => offset + coord * desc.strides[axis]!, desc.offset);
      this.#product(
        m,
        k,
        n,
        matrix(left, base(a), m, k, a.strides[rank - 2]!, a.strides[rank - 1]!),
        matrix(right, base(b), k, n, b.strides[rank - 2]!, b.strides[rank - 1]!),
        result,
        base(out),
        out.strides[rank - 2]!,
        out.strides[rank - 1]!,
      );
    }
  }

  #product(
    m: number,
    k: number,
    n: number,
    a: Operand,
    b: Operand,
    out: Floats,
    offset: number,
    rowStride: number,
    colStride: number,
  ): void {
    if (m === 0 || n === 0) return;
    const direct = colStride === 1 && (m === 1 || rowStride >= n);
    const ldc = m === 1 ? n : rowStride;
    const c = direct ? out.subarray(offset) : new (out.constructor as FloatsCtor)(m * n);
    if (k === 0) {
      // A product over nothing is 0; not every BLAS writes C when K is 0.
      for (let i = 0; i < m; i++) c.fill(0, i * (direct ? ldc : n), i * (direct ? ldc : n) + n);
    } else {
      const args = {
        m,
        n,
        k,
        a: a.data,
        transposeA: a.transposed,
        lda: a.ld,
        b: b.data,
        transposeB: b.transposed,
        ldb: b.ld,
        c,
        ldc: direct ? ldc : n,
      };
      if (c instanceof Float32Array) this.gemm.sgemm(args as GemmArgs<Float32Array>);
      else this.gemm.dgemm(args as GemmArgs<Float64Array>);
    }
    if (direct) return;
    for (let i = 0; i < m; i++) {
      for (let j = 0; j < n; j++) out[offset + i * rowStride + j * colStride] = c[i * n + j]!;
    }
  }
}

type FloatsCtor = new (length: number) => Floats;

/** A matrix operand as BLAS will read it. */
interface Operand {
  data: Floats;
  transposed: boolean;
  ld: number;
}

/** The `rows` by `cols` matrix at `offset` of `data`, in place when BLAS can read it there. */
function matrix(
  data: Floats,
  offset: number,
  rows: number,
  cols: number,
  rowStride: number,
  colStride: number,
): Operand {
  const layout = rows === 0 || cols === 0 ? null : matrixLayout(rows, cols, rowStride, colStride);
  if (layout && layout.ld <= INT_MAX) {
    return { data: data.subarray(offset), transposed: layout.transposed, ld: layout.ld };
  }
  const copy = new (data.constructor as FloatsCtor)(Math.max(1, rows * cols));
  for (let i = 0; i < rows; i++) {
    for (let j = 0; j < cols; j++)
      copy[i * cols + j] = data[offset + i * rowStride + j * colStride]!;
  }
  return { data: copy, transposed: false, ld: Math.max(1, cols) };
}

/**
 * The `blas` device's provider, ranked below the reference CPU so `'auto'`
 * never picks it. It has a device only when a BLAS library loads, which it
 * tries once, on first use.
 */
export function blasProvider(
  load: () => Gemm | null = () => loadBlas(),
  type = 'blas',
): BackendProvider {
  let devices: BlasBackend[] | null = null;
  const probe = () => {
    if (devices === null) {
      const gemm = load();
      devices = gemm ? [new BlasBackend(gemm, 0, type)] : [];
    }
    return devices;
  };
  return {
    type,
    priority: -10,
    probe: () => Promise.resolve(probe()),
    probeSync: probe,
  };
}
