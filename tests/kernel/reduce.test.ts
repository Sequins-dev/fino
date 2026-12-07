/**
 * Reduction, softmax, and normalisation templates, folding along lines.
 *
 * Each case runs one thread per line and one workgroup per line, over an
 * interior axis, with fewer workgroups than lines so groups stride over them,
 * and with lines longer than a workgroup so each thread folds a share.
 */
import { describe, it } from 'fino:test/test';
import { KernelBuilder, type ScalarDType } from 'internal:kernel/ir';
import {
  argReduce,
  forEachLine,
  lineParams,
  normalize,
  reduce,
  softmax,
  type Kernel,
  type LineStrategy,
  type ReduceOp,
} from 'internal:kernel/templates';
import { runCases, type Case } from './cases.ts';
import type { Tolerance, Typed } from './harness.ts';

const f32 = Math.fround;
const f16 = Math.f16round;
const STRATEGIES: LineStrategy[] = ['thread', 'workgroup'];

interface Shape {
  outer: number;
  extent: number;
  inner: number;
}

/** Element positions of line `l` in a `[outer, extent, inner]` view. */
function positions({ extent, inner }: Shape, l: number): number[] {
  const outer = Math.floor(l / inner);
  return Array.from({ length: extent }, (_, c) => (outer * extent + c) * inner + (l % inner));
}

function lineCount({ outer, inner }: Shape): number {
  return outer * inner;
}

/** A launch over the lines of `shape`, with at most two workgroups. */
function launchLines(
  kernel: Kernel,
  shape: Shape,
  strategy: LineStrategy,
  buffers: Record<string, Typed>,
  extra: Record<string, number> = {},
) {
  const { params, groups } = lineParams(shape, strategy, kernel.ir.wg[0]);
  // Fewer groups than lines, so the grid strides in both strategies.
  const capped: [number, number, number] = [Math.min(groups[0], 2), 1, 1];
  return { ir: kernel.ir, groups: capped, params: { ...params, ...extra }, buffers };
}

/** A per-line reduction case: `reference` maps a line's values to its output. */
function perLine(
  name: string,
  kernel: Kernel,
  shape: Shape,
  strategy: LineStrategy,
  data: Typed,
  out: Typed,
  reference: (values: number[]) => number,
  tolerance?: Tolerance,
): Case {
  const expect = Array.from({ length: lineCount(shape) }, (_, l) =>
    reference(positions(shape, l).map((p) => data[p]!)),
  );
  return {
    name: `${name} (${strategy})`,
    kernel,
    launch: launchLines(kernel, shape, strategy, { in: data, out }),
    expect: { out: expect },
    ...(tolerance ? { tolerance, device: tolerance } : {}),
  };
}

const nanMax = (values: number[]) =>
  values.some(Number.isNaN) ? NaN : values.reduce((a, b) => Math.max(a, b), -Infinity);
const nanMin = (values: number[]) =>
  values.some(Number.isNaN) ? NaN : values.reduce((a, b) => Math.min(a, b), Infinity);

const REFERENCE: Record<ReduceOp, (values: number[]) => number> = {
  sum: (v) => v.reduce((a, b) => a + b, 0),
  mean: (v) => v.reduce((a, b) => a + b, 0) / v.length,
  prod: (v) => v.reduce((a, b) => a * b, 1),
  max: nanMax,
  min: nanMin,
  any: (v) => (v.some((x) => x !== 0) ? 1 : 0),
  all: (v) => (v.every((x) => x !== 0) ? 1 : 0),
};

/** Two outer blocks of five positions by three lines, values exact in any order. */
const SHAPE: Shape = { outer: 2, extent: 5, inner: 3 };
const VALUES = [
  1,
  -2,
  0.5,
  3,
  0,
  -1.5,
  2,
  4,
  1,
  -0.5,
  0,
  2,
  1,
  -3,
  0.25,
  2,
  1,
  1,
  0,
  -2,
  3,
  1.5,
  2,
  -1,
  0.5,
  -4,
  1,
  2,
  0,
  NaN,
];

function reduceCases(): Case[] {
  const cases: Case[] = [];
  for (const strategy of STRATEGIES) {
    const wg = 4;
    for (const op of Object.keys(REFERENCE) as ReduceOp[]) {
      const kernel = reduce({ op, dtype: 'f32', strategy, wg });
      const out = op === 'any' || op === 'all' ? new Uint8Array(6) : new Float32Array(6);
      cases.push(
        perLine(`${op} f32`, kernel, SHAPE, strategy, new Float32Array(VALUES), out, (v) =>
          f32(REFERENCE[op](v)),
        ),
      );
      // Every line empty: each reduction's identity, and NaN for the mean.
      const empty = { outer: 2, extent: 0, inner: 3 };
      cases.push(
        perLine(
          `${op} of empty lines`,
          kernel,
          empty,
          strategy,
          new Float32Array(1),
          out.slice(),
          (v) => f32(REFERENCE[op](v)),
        ),
      );
    }
    const ints = new Int32Array([-2147483648, 5, -7, 2147483647, 3, 0, 1, -1, 9, 2, 4, -6]);
    const intShape = { outer: 1, extent: 4, inner: 3 };
    for (const op of ['sum', 'max', 'min', 'prod'] as const) {
      const kernel = reduce({ op, dtype: 'i32', strategy, wg });
      cases.push(
        perLine(`${op} i32`, kernel, intShape, strategy, ints, new Int32Array(3), (v) => {
          if (op === 'sum') return v.reduce((a, b) => (a + b) | 0, 0);
          if (op === 'prod') return v.reduce((a, b) => Math.imul(a, b), 1);
          return REFERENCE[op](v);
        }),
      );
    }
    const max = reduce({ op: 'max', dtype: 'i32', strategy, wg });
    cases.push(
      perLine(
        'max i32 of empty lines is the least i32',
        max,
        { outer: 1, extent: 0, inner: 2 },
        strategy,
        new Int32Array(1),
        new Int32Array(2),
        () => -2147483648,
      ),
    );
    const bytes = new Uint8Array([200, 100, 255, 0, 3, 7]);
    const sum = reduce({ op: 'sum', dtype: 'u8', strategy, wg });
    cases.push(
      perLine(
        'sum u8 widens to u32',
        sum,
        { outer: 2, extent: 3, inner: 1 },
        strategy,
        bytes,
        new Uint32Array(2),
        REFERENCE.sum,
      ),
    );
    const flags = new Uint8Array([1, 0, 1, 1, 1, 1, 0, 0, 0]);
    for (const op of ['any', 'all'] as const) {
      const kernel = reduce({ op, dtype: 'bool', strategy, wg: 8 });
      cases.push(
        perLine(
          `${op} bool`,
          kernel,
          { outer: 3, extent: 3, inner: 1 },
          strategy,
          flags,
          new Uint8Array(3),
          REFERENCE[op],
        ),
      );
    }
    const halves = new Float16Array([0.1, 0.2, 0.3, 0.4, 1000, 2000]);
    const mean = reduce({ op: 'mean', dtype: 'f16', strategy, wg });
    cases.push(
      perLine(
        'mean f16 computes in f32',
        mean,
        { outer: 2, extent: 3, inner: 1 },
        strategy,
        halves,
        new Float16Array(2),
        (v) => f16(REFERENCE.mean(v)),
        { rel: 2 ** -10, abs: 0 },
      ),
    );
  }
  return cases;
}

function argCases(): Case[] {
  const cases: Case[] = [];
  // Lines: a tie for both extremes, a NaN after a larger value, two NaNs.
  const data = new Float32Array([3, 1, 3, 1, 2, 5, NaN, 9, NaN, 0, NaN, 4]);
  const shape = { outer: 3, extent: 4, inner: 1 };
  for (const strategy of STRATEGIES) {
    for (const op of ['argmax', 'argmin'] as const) {
      const kernel = argReduce({ op, dtype: 'f32', strategy, wg: 2 });
      const want = op === 'argmax' ? [0, 2, 0] : [1, 2, 0];
      cases.push({
        name: `${op} f32 (${strategy})`,
        kernel,
        launch: launchLines(kernel, shape, strategy, { in: data, out: new Int32Array(3) }),
        expect: { out: want },
      });
      const ints = argReduce({ op, dtype: 'i32', strategy, wg: 2 });
      cases.push({
        name: `${op} i32 with the least and greatest values (${strategy})`,
        kernel: ints,
        launch: launchLines(ints, { outer: 1, extent: 4, inner: 2 }, strategy, {
          in: new Int32Array([5, -2147483648, 2147483647, -2147483648, 2147483647, 3, 0, 7]),
          out: new Int32Array(2),
        }),
        expect: { out: op === 'argmax' ? [1, 3] : [3, 0] },
      });
      cases.push({
        name: `${op} of empty lines (${strategy})`,
        kernel,
        launch: launchLines(kernel, { outer: 2, extent: 0, inner: 1 }, strategy, {
          in: new Float32Array(1),
          out: new Int32Array(2),
        }),
        expect: { out: [-1, -1] },
      });
    }
  }
  return cases;
}

function softmaxReference(values: number[], log: boolean): number[] {
  const peak = nanMax(values);
  const shifted = values.map((x) => x - peak);
  const total = shifted.reduce((a, x) => a + Math.exp(x), 0);
  return shifted.map((x) => (log ? x - Math.log(total) : Math.exp(x) / total));
}

function normReference(
  values: number[],
  kind: 'layer' | 'rms',
  epsilon: number,
  weight: number[] | null,
  bias: number[] | null,
): number[] {
  const n = values.length;
  const mean = kind === 'layer' ? values.reduce((a, b) => a + b, 0) / n : 0;
  const centred = values.map((x) => x - mean);
  const variance = centred.reduce((a, x) => a + x * x, 0) / n;
  const scale = 1 / Math.sqrt(variance + epsilon);
  return centred.map((x, c) => x * scale * (weight ? weight[c]! : 1) + (bias ? bias[c]! : 0));
}

/** Every position of every line through `reference`, laid out like the input. */
function sameShape(
  shape: Shape,
  data: ArrayLike<number>,
  reference: (values: number[]) => number[],
): number[] {
  const out = new Array<number>(shape.outer * shape.extent * shape.inner).fill(0);
  for (let l = 0; l < lineCount(shape); l++) {
    const at = positions(shape, l);
    reference(at.map((p) => data[p]!)).forEach((value, c) => (out[at[c]!] = value));
  }
  return out;
}

function softmaxCases(): Case[] {
  const cases: Case[] = [];
  // Along the middle axis: a large line that overflows without the shift,
  // a line with NaN, a line of negative infinities, and ordinary lines.
  const shape = { outer: 2, extent: 3, inner: 2 };
  const data = new Float32Array([
    1000,
    1,
    1001,
    NaN,
    999,
    2,
    -Infinity,
    0.5,
    -Infinity,
    -1,
    -Infinity,
    3,
  ]);
  const tolerance = { rel: 2 ** -20, abs: 1e-7 };
  for (const strategy of STRATEGIES) {
    for (const log of [false, true]) {
      const kernel = softmax({ dtype: 'f32', log, strategy, wg: 2 });
      cases.push({
        name: `${log ? 'log-' : ''}softmax f32 (${strategy})`,
        kernel,
        launch: launchLines(kernel, shape, strategy, { in: data, out: new Float32Array(12) }),
        expect: { out: sameShape(shape, data, (v) => softmaxReference(v, log).map(f32)) },
        tolerance,
        device: { rel: 2 ** -16, abs: 1e-6 },
      });
    }
    const halves = new Float16Array([0.5, -1, 2, 3, 0, 1]);
    const half = softmax({ dtype: 'f16', strategy, wg: 4 });
    const halfShape = { outer: 1, extent: 6, inner: 1 };
    cases.push({
      name: `softmax f16 (${strategy})`,
      kernel: half,
      launch: launchLines(half, halfShape, strategy, { in: halves, out: new Float16Array(6) }),
      expect: { out: sameShape(halfShape, halves, (v) => softmaxReference(v, false).map(f16)) },
      tolerance: { rel: 2 ** -10, abs: 0 },
      device: { rel: 2 ** -10, abs: 0 },
    });
  }
  return cases;
}

function normCases(): Case[] {
  const cases: Case[] = [];
  const shape = { outer: 3, extent: 4, inner: 1 };
  // The last line is constant, so its deviation is zero and epsilon decides.
  const data = new Float32Array([1, 2, 3, 4, -2, 0.5, 8, 1, 3, 3, 3, 3]);
  const weight = [0.5, 1, 2, -1];
  const bias = [0, 0.25, -1, 3];
  const epsilon = 1e-5;
  const tolerance = { rel: 2 ** -18, abs: 2e-6 };
  for (const strategy of STRATEGIES) {
    for (const kind of ['layer', 'rms'] as const) {
      for (const affine of [false, true]) {
        const kernel = normalize({
          kind,
          dtype: 'f32',
          weight: affine,
          bias: affine,
          strategy,
          wg: 2,
        });
        const buffers: Record<string, Typed> = { in: data, out: new Float32Array(12) };
        if (affine) {
          buffers.weight = new Float32Array(weight);
          buffers.bias = new Float32Array(bias);
        }
        cases.push({
          name: `${kind} norm${affine ? ' with weight and bias' : ''} (${strategy})`,
          kernel,
          launch: launchLines(kernel, shape, strategy, buffers, { epsilon }),
          expect: {
            out: sameShape(shape, data, (v) =>
              normReference(v, kind, epsilon, affine ? weight : null, affine ? bias : null).map(
                f32,
              ),
            ),
          },
          tolerance,
          device: tolerance,
        });
      }
    }
  }
  return cases;
}

function allCases(): Case[] {
  return [...reduceCases(), ...argCases(), ...softmaxCases(), ...normCases()];
}

describe('kernel reduction templates', () => {
  runCases(allCases);

  it('starts integer extrema from the type bounds, not infinities', (t) => {
    const max = reduce({ op: 'max', dtype: 'i32' });
    const text = JSON.stringify(max.ir.body);
    t.ok(text.includes('-2147483648'), 'the identity of an i32 maximum is the least i32');
    t.notOk(text.includes('null'), 'no infinity was coerced into an integer constant');
  });

  it('keys equal specs equally and resolves output types', (t) => {
    t.equal(
      reduce({ op: 'sum', dtype: 'f32' }).key,
      reduce({ op: 'sum', dtype: 'f32', out: 'f32', strategy: 'thread', wg: 256 }).key,
    );
    const outputs = (op: ReduceOp, dtype: ScalarDType) =>
      reduce({ op, dtype }).ir.buffers.find((b) => b.name === 'out')!.elem.scalar;
    t.equal(outputs('mean', 'i32'), 'f32');
    t.equal(outputs('mean', 'f16'), 'f16');
    t.equal(outputs('sum', 'u8'), 'u32');
    t.equal(outputs('sum', 'bool'), 'u32');
    t.equal(outputs('max', 'u8'), 'u8');
    t.equal(outputs('any', 'f32'), 'bool');
  });

  it('refuses specs it cannot build', (t) => {
    t.throws(() => reduce({ op: 'median' as never, dtype: 'f32' }), /unknown reduction 'median'/);
    t.throws(
      () => reduce({ op: 'sum', dtype: 'f32', strategy: 'warp' as never }),
      /line strategy must be/,
    );
    t.throws(
      () => reduce({ op: 'sum', dtype: 'f32', strategy: 'workgroup', wg: 96 }),
      /power-of-two workgroup, not 96/,
    );
    t.throws(() => argReduce({ op: 'argmode' as never, dtype: 'f32' }), /unknown index reduction/);
    t.throws(() => softmax({ dtype: 'i32' }), /softmax needs a floating-point type, not i32/);
    t.throws(
      () => normalize({ kind: 'batch' as never, dtype: 'f32' }),
      /normalisation kind must be 'layer' or 'rms'/,
    );
    t.throws(() => normalize({ kind: 'rms', dtype: 'u8' }), /needs a floating-point type/);
    t.throws(
      () => forEachLine(new KernelBuilder('probe', [96, 1, 1]), 'workgroup', 96, () => {}),
      /power-of-two workgroup/,
    );
  });

  it('sizes launches over lines', (t) => {
    const shape = { outer: 4, extent: 7, inner: 5 };
    t.deepEqual(lineParams(shape, 'thread', 8), {
      params: { lines: 20, extent: 7, inner: 5 },
      groups: [3, 1, 1],
    });
    t.deepEqual(lineParams(shape, 'workgroup', 8).groups, [20, 1, 1], 'a group per line');
    t.deepEqual(
      lineParams({ outer: 70000, extent: 1, inner: 1 }, 'workgroup', 8).groups,
      [65535, 1, 1],
      'capped; groups stride over the rest',
    );
    t.deepEqual(lineParams({ outer: 3, extent: 2, inner: 0 }, 'thread', 8).params, {
      lines: 0,
      extent: 2,
      inner: 1,
    });
    t.throws(() => lineParams({ outer: -1, extent: 1, inner: 1 }, 'thread', 8), /invalid outer/);
    t.throws(
      () => lineParams({ outer: 2 ** 16, extent: 2 ** 16, inner: 2 }, 'thread', 8),
      /exceeds a u32 index/,
    );
  });
});
