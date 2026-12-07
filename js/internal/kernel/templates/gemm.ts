/**
 * The scalar tiled matrix multiply.
 *
 * Each workgroup computes a `bm x bn` tile of C. It walks K in `bk`-wide steps,
 * staging a tile of each operand into shared memory, and every thread then
 * accumulates a `tm x tn` block of C in registers. The register block comes
 * from unrolling here, not from register arrays in the IR.
 *
 * Operands are read through strides, so a transposed or batch-broadcast
 * operand needs no copy: a transpose swaps its row and column strides, and a
 * zero batch stride shares one matrix across the batch. Each operand also
 * starts at an offset, so a slice is a view too. Strides wrap modulo 2^32,
 * so a negative one walks backwards from the offset.
 *
 * @internal
 *
 * This module is re-exported through `internal:kernel/templates`; import from there.
 */
import {
  E,
  KernelBuilder,
  isFloatScalar,
  unroll,
  unroll2,
  vt,
  type Expr,
  type ScalarDType,
  type ScalarParam,
} from 'internal:kernel/ir';
import { convertValue } from './structural.ts';
import { MAX_GROUPS, defineTemplate, type Kernel } from './template.ts';

const U32 = vt('u32');

/** Tile geometry. */
export interface GemmTiling {
  /** Rows of C per workgroup. */
  bm: number;
  /** Columns of C per workgroup. */
  bn: number;
  /** Width of each K step staged into shared memory. */
  bk: number;
  /** Rows of C per thread. */
  tm: number;
  /** Columns of C per thread. */
  tn: number;
}

/** 32x32 tiles, 256 threads with 2x2 blocks: the better tiling for small outputs. */
export const SMALL_TILING: Readonly<GemmTiling> = Object.freeze({
  bm: 32,
  bn: 32,
  bk: 16,
  tm: 2,
  tn: 2,
});

/** 64x64 tiles, 256 threads with 4x4 blocks: a quarter of the staged reads per multiply. */
export const LARGE_TILING: Readonly<GemmTiling> = Object.freeze({
  bm: 64,
  bn: 64,
  bk: 16,
  tm: 4,
  tn: 4,
});

/** Output extent at which the large tiling overtakes the small one. */
export const LARGE_TILING_THRESHOLD = 512;

/**
 * The tiling for an `m x n` output.
 *
 * The large tiling only pays off once there are enough tiles to fill the
 * device. Both extents must clear the threshold: a tall, narrow output has
 * plenty of elements but few tiles across. See the tensor-engine design notes
 * for the measurements behind the threshold.
 */
export function selectTiling(m: number, n: number): Readonly<GemmTiling> {
  return m >= LARGE_TILING_THRESHOLD && n >= LARGE_TILING_THRESHOLD ? LARGE_TILING : SMALL_TILING;
}

/** Shared memory every target guarantees a workgroup. */
const SHARED_BYTES = 16384;

/** Specialization of {@link gemm}. */
export interface GemmSpec {
  /** Storage type of A, B, and C: a float type, `i32`, or `u32`. */
  dtype: ScalarDType;
  /** Defaults to {@link SMALL_TILING}. */
  tiling?: GemmTiling;
  /**
   * Omit the edge checks. Only for shapes where the tile divides M, N, and K;
   * {@link gemmLaunch} refuses any other.
   */
  exact?: boolean;
  /** Compute `alpha * A @ B + beta * C` rather than `A @ B`. */
  scaled?: boolean;
}

/** The type a multiply accumulates in: `f32` for every float storage type. */
function accumulatorFor(dtype: ScalarDType): ScalarDType {
  if (isFloatScalar(dtype)) return 'f32';
  if (dtype === 'i32' || dtype === 'u32') return dtype;
  throw new TypeError(`matrix multiply needs a float type, i32, or u32, not ${dtype}`);
}

function checkTiling(tiling: GemmTiling): GemmTiling {
  const { bm, bn, bk, tm, tn } = tiling;
  for (const [name, value] of Object.entries({ bm, bn, bk, tm, tn })) {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new RangeError(`tiling ${name} must be a positive integer, not ${value}`);
    }
  }
  if (bm % tm !== 0 || bn % tn !== 0) {
    throw new RangeError(`a ${bm}x${bn} tile does not divide into ${tm}x${tn} blocks`);
  }
  const threads = (bm / tm) * (bn / tn);
  if (threads > 1024)
    throw new RangeError(`the tiling needs ${threads} threads; the limit is 1024`);
  const bytes = (bm * bk + bk * bn) * 4;
  if (bytes > SHARED_BYTES) {
    throw new RangeError(`the tiling stages ${bytes} bytes; the portable limit is ${SHARED_BYTES}`);
  }
  return { bm, bn, bk, tm, tn };
}

/**
 * Multiply matrices: `C[b] = A[b] @ B[b]` for each batch index `b`, or
 * `alpha * A[b] @ B[b] + beta * C[b]` when scaled. A zero `beta` ignores C's
 * old contents, NaN included, as BLAS does.
 *
 * Float storage accumulates in `f32`, rounding once on store; integers wrap.
 *
 * Buffers: `a`, `b`, `c`. Parameters: `M`, `N`, `K`, then offsets and strides, then
 * `alpha` and `beta` when scaled; see {@link gemmLaunch}.
 */
export const gemm: (spec: GemmSpec) => Kernel = defineTemplate(
  'gemm',
  (spec: GemmSpec) => {
    accumulatorFor(spec.dtype);
    return {
      dtype: spec.dtype,
      tiling: checkTiling(spec.tiling ?? SMALL_TILING),
      exact: spec.exact ?? false,
      scaled: spec.scaled ?? false,
    };
  },
  (spec) => {
    const { bm, bn, bk, tm, tn } = spec.tiling;
    const acc = accumulatorFor(spec.dtype);
    const accT = vt(acc);
    const threadsX = bn / tn;
    const threadsY = bm / tm;
    const threads = threadsX * threadsY;
    const guarded = !spec.exact;
    const name = [
      'gemm',
      spec.dtype,
      `${bm}x${bn}x${bk}`,
      `${tm}x${tn}`,
      guarded ? 'guarded' : 'exact',
      ...(spec.scaled ? ['scaled'] : []),
    ].join('_');

    const b = new KernelBuilder(name, [threadsX, threadsY, 1]);
    b.buffer('a', vt(spec.dtype), 'read');
    b.buffer('b', vt(spec.dtype), 'read');
    b.buffer('c', vt(spec.dtype), spec.scaled ? 'readwrite' : 'write');
    const M = b.param('M');
    const N = b.param('N');
    const K = b.param('K');
    const strides = Object.fromEntries(
      GEMM_STRIDES.map((stride) => [stride, b.param(stride)]),
    ) as Record<(typeof GEMM_STRIDES)[number], Expr>;
    const carrier = acc as ScalarParam['type'];
    const alpha = spec.scaled ? b.param('alpha', carrier) : null;
    const beta = spec.scaled ? b.param('beta', carrier) : null;
    const tileA = b.shared('tileA', acc, bm * bk);
    const tileB = b.shared('tileB', acc, bk * bn);

    const lx = E.builtin('localId', 0);
    const ly = E.builtin('localId', 1);
    const rowBase = b.let('rowBase', U32, E.mul(E.builtin('groupId', 1), E.u32(bm)));
    const colBase = b.let('colBase', U32, E.mul(E.builtin('groupId', 0), E.u32(bn)));
    const batch = E.builtin('groupId', 2);
    const baseA = b.let('baseA', U32, E.add(strides.offsetA, E.mul(batch, strides.batchA)));
    const baseB = b.let('baseB', U32, E.add(strides.offsetB, E.mul(batch, strides.batchB)));
    const baseC = b.let('baseC', U32, E.add(strides.offsetC, E.mul(batch, strides.batchC)));
    const tid = b.let('tid', U32, E.add(E.mul(ly, E.u32(threadsX)), lx));
    const zero = E.const(accT, 0);
    const load = (buffer: 'a' | 'b', index: Expr) =>
      convertValue(E.load(buffer, index), spec.dtype, acc);

    unroll2(tm, tn, (i, j) => b.var(`acc${i}_${j}`, accT, zero));

    /**
     * Stage a `rows x cols` tile, each thread a strided share. Element (r, k)
     * of the tile is `read(r, k)`, or zero outside the matrix when guarded.
     */
    const stage = (
      tile: string,
      source: 'a' | 'b',
      rows: number,
      cols: number,
      inside: (r: Expr, col: Expr) => Expr,
      read: (r: Expr, col: Expr) => Expr,
    ) => {
      const count = rows * cols;
      const steps = Math.ceil(count / threads);
      unroll(steps, (step) => {
        const flat = b.letTemp(U32, E.add(tid, E.u32(step * threads)), 'flat');
        const write = () => {
          const r = b.letTemp(U32, E.div(flat, E.u32(cols)), 'r');
          const col = b.letTemp(U32, E.mod(flat, E.u32(cols)), 'col');
          // Guarded reads clamp to element 0 outside the matrix, so the
          // discarded load stays in bounds.
          const ok = guarded ? b.letTemp(vt('bool'), inside(r, col), 'inside') : null;
          const value = ok
            ? E.select(ok, load(source, E.select(ok, read(r, col), E.u32(0))), zero)
            : load(source, read(r, col));
          b.shstore(tile, flat, value);
        };
        // Only the last step can run past the tile.
        if (count % threads !== 0 && step === steps - 1) b.if(E.lt(flat, E.u32(count)), write);
        else write();
      });
    };

    const kTiles = E.div(E.add(K, E.u32(bk - 1)), E.u32(bk));
    b.for('kt', E.u32(0), kTiles, E.u32(1), (kt) => {
      const kBase = b.let('kBase', U32, E.mul(kt, E.u32(bk)));
      stage(
        tileA,
        'a',
        bm,
        bk,
        (r, k) => E.bin('logicalAnd', E.lt(E.add(rowBase, r), M), E.lt(E.add(kBase, k), K)),
        (r, k) =>
          E.add(
            baseA,
            E.add(E.mul(E.add(rowBase, r), strides.rowA), E.mul(E.add(kBase, k), strides.colA)),
          ),
      );
      stage(
        tileB,
        'b',
        bk,
        bn,
        (k, c) => E.bin('logicalAnd', E.lt(E.add(kBase, k), K), E.lt(E.add(colBase, c), N)),
        (k, c) =>
          E.add(
            baseB,
            E.add(E.mul(E.add(kBase, k), strides.rowB), E.mul(E.add(colBase, c), strides.colB)),
          ),
      );
      b.barrier();
      b.for('kk', E.u32(0), E.u32(bk), E.u32(1), (kk) => {
        // Each operand is read from shared memory once and reused across the
        // register block, which keeps the loop arithmetic-bound.
        const as = Array.from({ length: tm }, (_, i) =>
          b.letTemp(
            accT,
            E.shload(tileA, E.add(E.mul(E.add(E.mul(ly, E.u32(tm)), E.u32(i)), E.u32(bk)), kk)),
            'a',
          ),
        );
        const bs = Array.from({ length: tn }, (_, j) =>
          b.letTemp(
            accT,
            E.shload(tileB, E.add(E.mul(kk, E.u32(bn)), E.add(E.mul(lx, E.u32(tn)), E.u32(j)))),
            'b',
          ),
        );
        unroll2(tm, tn, (i, j) => {
          const sum = E.var(`acc${i}_${j}`);
          b.assign(
            `acc${i}_${j}`,
            isFloatScalar(acc)
              ? E.call('fma', as[i]!, bs[j]!, sum)
              : E.add(E.mul(as[i]!, bs[j]!), sum),
          );
        });
      });
      // The next step overwrites the tiles; every thread must be done reading.
      b.barrier();
    });

    unroll2(tm, tn, (i, j) => {
      const r = b.letTemp(U32, E.add(rowBase, E.add(E.mul(ly, E.u32(tm)), E.u32(i))), 'row');
      const c = b.letTemp(U32, E.add(colBase, E.add(E.mul(lx, E.u32(tn)), E.u32(j))), 'column');
      const index = E.add(baseC, E.add(E.mul(r, strides.rowC), c));
      const write = () => {
        let value: Expr = E.var(`acc${i}_${j}`);
        if (alpha && beta) {
          const product = E.mul(alpha, value);
          const old = convertValue(E.load('c', index), spec.dtype, acc);
          value = E.select(E.eq(beta, zero), product, E.add(product, E.mul(beta, old)));
        }
        b.store('c', index, convertValue(value, acc, spec.dtype));
      };
      if (guarded) b.if(E.bin('logicalAnd', E.lt(r, M), E.lt(c, N)), write);
      else write();
    });
    return b.build();
  },
);

/** The offset and stride parameters, in declaration order after `M`, `N`, `K`. */
const GEMM_STRIDES = [
  'offsetA',
  'offsetB',
  'offsetC',
  'rowA',
  'colA',
  'batchA',
  'rowB',
  'colB',
  'batchB',
  'rowC',
  'batchC',
] as const;

/** One operand's element strides. */
export interface MatrixStrides {
  row: number;
  col: number;
  /** Zero shares one matrix across the batch. */
  batch: number;
  /** The first matrix's first element; defaults to 0. */
  offset?: number;
}

/** The problem a {@link gemm} launch solves. */
export interface GemmProblem {
  m: number;
  n: number;
  k: number;
  /** Defaults to 1. */
  batch?: number;
  /** Default to contiguous row-major matrices, one after another. */
  a?: MatrixStrides;
  b?: MatrixStrides;
  /** C's columns are always contiguous. */
  c?: Omit<MatrixStrides, 'col'>;
  /** `alpha` and `beta`, for a scaled kernel. */
  alpha?: number;
  beta?: number;
}

/**
 * Parameters and grid for launching `spec` on `problem`.
 *
 * When M, N, or the batch is zero a group count is zero, and the caller
 * skips the launch. A zero K launches normally and writes zeros, or `beta * C`.
 */
export function gemmLaunch(
  spec: GemmSpec,
  problem: GemmProblem,
): { params: Record<string, number>; groups: [number, number, number] } {
  const tiling = checkTiling(spec.tiling ?? SMALL_TILING);
  const { m, n, k } = problem;
  const batch = problem.batch ?? 1;
  for (const [name, value] of Object.entries({ m, n, k, batch })) {
    if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) {
      throw new RangeError(`invalid ${name} ${value}`);
    }
  }
  if (spec.exact && (m % tiling.bm !== 0 || n % tiling.bn !== 0 || k % tiling.bk !== 0)) {
    throw new RangeError(
      `an exact ${tiling.bm}x${tiling.bn}x${tiling.bk} kernel cannot multiply ${m}x${k} by ${k}x${n}`,
    );
  }
  // An empty output has a zero group count, and nothing to launch.
  const groups: [number, number, number] = [
    Math.ceil(n / tiling.bn),
    Math.ceil(m / tiling.bm),
    batch,
  ];
  if (groups.some((count) => count > MAX_GROUPS)) {
    throw new RangeError(
      `the multiply needs ${groups.join('x')} workgroups; each axis allows ${MAX_GROUPS}`,
    );
  }
  const a = problem.a ?? { row: k, col: 1, batch: m * k };
  const b = problem.b ?? { row: n, col: 1, batch: k * n };
  const c = problem.c ?? { row: n, batch: m * n };
  // Two's complement, so the kernel's wrapping arithmetic subtracts.
  const wrap = (value: number) => {
    if (!Number.isSafeInteger(value)) throw new RangeError(`invalid stride ${value}`);
    return value >>> 0;
  };
  const params: Record<string, number> = {
    M: m,
    N: n,
    K: k,
    rowA: wrap(a.row),
    colA: wrap(a.col),
    batchA: wrap(a.batch),
    rowB: wrap(b.row),
    colB: wrap(b.col),
    batchB: wrap(b.batch),
    rowC: wrap(c.row),
    batchC: wrap(c.batch),
    offsetA: wrap(a.offset ?? 0),
    offsetB: wrap(b.offset ?? 0),
    offsetC: wrap(c.offset ?? 0),
  };
  if (spec.scaled) {
    params.alpha = problem.alpha ?? 1;
    params.beta = problem.beta ?? 0;
  }
  return { params, groups };
}
