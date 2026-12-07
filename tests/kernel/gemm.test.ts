/**
 * The tiled matrix multiply.
 *
 * Operands hold small integers, so every float product is exact whatever the
 * summation order, and the interpreter and a device must both match the host
 * reference exactly. Cases cover ragged edges under both tilings, exact
 * shapes, strided views, batches with a shared operand, scaling, 16-bit and
 * integer storage, and an empty K.
 */
import { describe, it } from 'fino:test/test';
import { vt } from 'internal:kernel/ir';
import {
  LARGE_TILING,
  SMALL_TILING,
  gemm,
  gemmLaunch,
  selectTiling,
  type GemmProblem,
  type GemmSpec,
  type MatrixStrides,
} from 'internal:kernel/templates';
import { runCases, type Case } from './cases.ts';
import { storage, type Typed } from './harness.ts';

const f16 = Math.f16round;

/** A deterministic small-integer fill in [-3, 3]. */
function integers(count: number, seed: number): number[] {
  let state = seed >>> 0;
  return Array.from({ length: count }, () => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return ((state >>> 16) % 7) - 3;
  });
}

/** Element `(r, c)` of matrix `batch` under `strides`. */
function at(strides: MatrixStrides, batch: number, r: number, c: number): number {
  return (strides.offset ?? 0) + batch * strides.batch + r * strides.row + c * strides.col;
}

type Arithmetic = (x: number, y: number) => number;
const FLOAT: [Arithmetic, Arithmetic] = [(x, y) => x * y, (x, y) => x + y];
const I32: [Arithmetic, Arithmetic] = [Math.imul, (x, y) => (x + y) | 0];
const U32: [Arithmetic, Arithmetic] = [(x, y) => Math.imul(x, y) >>> 0, (x, y) => (x + y) >>> 0];

/**
 * A multiply case: fills A and B, starts C from `initial`, and computes the
 * expected C on the host with the same strides the kernel reads.
 */
function product(
  name: string,
  spec: GemmSpec,
  problem: Required<Pick<GemmProblem, 'm' | 'n' | 'k'>> & GemmProblem,
  options: {
    lengths?: { a: number; b: number; c: number };
    initial?: (index: number) => number;
    values?: (count: number, seed: number) => number[];
    arithmetic?: [Arithmetic, Arithmetic];
    encode?: (value: number) => number;
  } = {},
): Case {
  const { m, n, k } = problem;
  const batch = problem.batch ?? 1;
  const a = problem.a ?? { row: k, col: 1, batch: m * k };
  const b = problem.b ?? { row: n, col: 1, batch: k * n };
  const c = { col: 1, ...(problem.c ?? { row: n, batch: m * n }) };
  const lengths = options.lengths ?? { a: batch * m * k, b: batch * k * n, c: batch * m * n };
  const values = options.values ?? integers;
  const [mul, add] = options.arithmetic ?? FLOAT;
  const encode = options.encode ?? ((value: number) => value);
  const aValues = values(lengths.a, 1);
  const bValues = values(lengths.b, 2);
  const cValues = Array.from({ length: lengths.c }, (_, i) => options.initial?.(i) ?? 0);
  const expect = cValues.slice();
  for (let z = 0; z < batch; z++) {
    for (let r = 0; r < m; r++) {
      for (let col = 0; col < n; col++) {
        let sum = 0;
        for (let i = 0; i < k; i++) {
          sum = add(sum, mul(aValues[at(a, z, r, i)]!, bValues[at(b, z, i, col)]!));
        }
        const index = at(c, z, r, col);
        if (spec.scaled) {
          const alpha = problem.alpha ?? 1;
          const beta = problem.beta ?? 0;
          sum = add(mul(alpha, sum), beta === 0 ? 0 : mul(beta, cValues[index]!));
        }
        expect[index] = sum;
      }
    }
  }
  const fill = (values: number[]) => {
    const data = storage(vt(spec.dtype), values.length);
    data.set(values.map(encode));
    return data;
  };
  const kernel = gemm(spec);
  const { params, groups } = gemmLaunch(spec, problem);
  const buffers: Record<string, Typed> = { a: fill(aValues), b: fill(bValues), c: fill(cValues) };
  return {
    name,
    kernel,
    launch: { ir: kernel.ir, groups, params, buffers },
    expect: { c: expect.map(encode) },
  };
}

/** Round to the nearest even `bf16`, returning its bits. */
function bf16Bits(x: number): number {
  const view = new DataView(new ArrayBuffer(4));
  view.setFloat32(0, x);
  const bits = view.getUint32(0);
  return ((bits + 0x7fff + ((bits >>> 16) & 1)) >>> 16) & 0xffff;
}

function allCases(): Case[] {
  const f32 = (tiling = SMALL_TILING, exact = false): GemmSpec => ({ dtype: 'f32', tiling, exact });
  return [
    product('ragged edges, small tiles', f32(), { m: 37, n: 29, k: 19 }),
    product('exact shape, small tiles', f32(SMALL_TILING, true), { m: 32, n: 64, k: 32 }),
    product('exact shape, large tiles', f32(LARGE_TILING, true), { m: 64, n: 64, k: 16 }),
    product('ragged edges, large tiles', f32(LARGE_TILING), { m: 33, n: 70, k: 5 }),
    product('both operands transposed', f32(), {
      m: 5,
      n: 6,
      k: 7,
      a: { row: 1, col: 5, batch: 0 },
      b: { row: 1, col: 7, batch: 0 },
    }),
    product(
      'reversed rows through a negative stride, from an offset',
      f32(),
      { m: 4, n: 3, k: 2, a: { row: -2, col: 1, batch: 0, offset: 6 } },
      { lengths: { a: 8, b: 6, c: 12 } },
    ),
    product(
      'a batch sharing B, writing padded rows of C',
      f32(),
      {
        m: 3,
        n: 4,
        k: 5,
        batch: 3,
        b: { row: 4, col: 1, batch: 0 },
        c: { row: 6, batch: 18 },
      },
      { lengths: { a: 45, b: 20, c: 54 }, initial: () => -7 },
    ),
    product(
      'scaled, accumulating into C',
      { dtype: 'f32', scaled: true },
      { m: 6, n: 5, k: 4, alpha: 2, beta: 0.5 },
      { initial: (i) => i - 10 },
    ),
    product(
      'scaled with a zero beta ignores NaN in C',
      { dtype: 'f32', scaled: true },
      { m: 3, n: 3, k: 3, alpha: -1, beta: 0 },
      { initial: () => NaN },
    ),
    product(
      'f16 storage accumulating in f32',
      { dtype: 'f16' },
      { m: 9, n: 10, k: 11 },
      {
        encode: f16,
      },
    ),
    product(
      'bf16 storage accumulating in f32',
      { dtype: 'bf16' },
      { m: 4, n: 5, k: 6 },
      {
        encode: bf16Bits,
      },
    ),
    product(
      'i32 wraps',
      { dtype: 'i32' },
      { m: 3, n: 4, k: 5 },
      {
        values: (count, seed) => integers(count, seed).map((v) => (v * 123456789) | 0),
        arithmetic: I32,
      },
    ),
    product(
      'u32 wraps, scaled',
      { dtype: 'u32', scaled: true },
      { m: 2, n: 3, k: 4, alpha: 3, beta: 2 },
      {
        values: (count, seed) => integers(count, seed).map((v) => (v * 987654321) >>> 0),
        arithmetic: U32,
        initial: (i) => 4294967295 - i,
      },
    ),
    product('an empty K writes zeros', f32(), { m: 3, n: 4, k: 0 }, { initial: () => 5 }),
  ];
}

describe('kernel matrix multiply template', () => {
  runCases(allCases);

  it('selects the large tiling only when both output extents clear the threshold', (t) => {
    t.equal(selectTiling(256, 256), SMALL_TILING);
    t.equal(selectTiling(512, 512), LARGE_TILING);
    t.equal(selectTiling(4096, 128), SMALL_TILING, 'tall and narrow covers few tiles across');
    t.equal(selectTiling(128, 4096), SMALL_TILING);
  });

  it('keys the tiling, exactness, and scaling', (t) => {
    const keys = new Set(
      [
        { dtype: 'f32' },
        { dtype: 'f32', tiling: LARGE_TILING },
        { dtype: 'f32', exact: true },
        { dtype: 'f32', scaled: true },
        { dtype: 'f16' },
      ].map((spec) => gemm(spec as GemmSpec).key),
    );
    t.equal(keys.size, 5);
    t.equal(gemm({ dtype: 'f32' }).key, gemm({ dtype: 'f32', tiling: { ...SMALL_TILING } }).key);
    t.deepEqual(gemm({ dtype: 'f32', tiling: LARGE_TILING }).ir.wg, [16, 16, 1]);
  });

  it('launches a grid of output tiles per batch', (t) => {
    const { groups, params } = gemmLaunch({ dtype: 'f32' }, { m: 70, n: 33, k: 8, batch: 2 });
    t.deepEqual(groups, [2, 3, 2]);
    t.deepEqual(
      [params.rowA, params.colA, params.batchA, params.rowC, params.batchC],
      [8, 1, 560, 33, 2310],
    );
    t.deepEqual(gemmLaunch({ dtype: 'f32' }, { m: 0, n: 4, k: 2 }).groups, [1, 0, 1]);
    t.equal(
      gemmLaunch({ dtype: 'f32' }, { m: 2, n: 2, k: 2, a: { row: -2, col: 1, batch: 0 } }).params
        .rowA,
      4294967294,
      'a negative stride wraps',
    );
  });

  it('refuses tilings, types, and launches it cannot run', (t) => {
    const tiling = (patch: object) => ({ ...SMALL_TILING, ...patch });
    t.throws(() => gemm({ dtype: 'u8' }), /needs a float type, i32, or u32, not u8/);
    t.throws(() => gemm({ dtype: 'f32', tiling: tiling({ tm: 3 }) }), /does not divide/);
    t.throws(() => gemm({ dtype: 'f32', tiling: tiling({ bk: 0 }) }), /bk must be a positive/);
    t.throws(
      () => gemm({ dtype: 'f32', tiling: tiling({ bm: 64, bn: 64, tm: 1, tn: 2 }) }),
      /needs 2048 threads; the limit is 1024/,
    );
    t.throws(() => gemm({ dtype: 'bool' }), /not bool/);
    t.throws(
      () => gemm({ dtype: 'f32', tiling: { bm: 128, bn: 128, bk: 32, tm: 8, tn: 8 } }),
      /stages 32768 bytes/,
    );
    t.throws(
      () => gemmLaunch({ dtype: 'f32', exact: true }, { m: 33, n: 32, k: 16 }),
      /exact 32x32x16 kernel cannot multiply 33x16 by 16x32/,
    );
    t.throws(
      () => gemmLaunch({ dtype: 'f32' }, { m: 32 * 65536, n: 1, k: 1 }),
      /each axis allows 65535/,
    );
    t.throws(() => gemmLaunch({ dtype: 'f32' }, { m: 1.5, n: 1, k: 1 }), /invalid m/);
  });
});
