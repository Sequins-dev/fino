/**
 * internal:tensor/conformance — check a device against the reference oracle.
 *
 * Each case is an ordinary program written against the public tensor
 * surface. The runner feeds it the same reproducible inputs on the device
 * under test and on the reference CPU device, realizes both, and compares
 * every element: floats within the dtype's tolerance (scaled for the terms a
 * reduction sums), integers and `bool` exactly, and NaN and infinities only
 * with themselves. A case may instead require that realizing fails, as an
 * index out of range must on every backend. A backend conforms by making
 * these programs compute the right values, so the suite constrains what a
 * backend computes, not how it is built.
 *
 * A case whose dtypes the device does not support is skipped, not failed:
 * a backend declares the dtypes it holds and may hold fewer than all of
 * them. The report lists the registered operations no case that ran
 * exercised, so a partial run says what it did not check rather than
 * implying a pass.
 *
 * Run against the reference device itself, the suite proves only that every
 * case executes; the report marks that run as the oracle's.
 *
 * It is public, and experimental, as `fino:tensor/conformance`.
 *
 * @internal
 */
import { fnv1a32Text } from 'fino:bytes/checksum';
import type { Device } from 'internal:tensor/backend';
import { formatDevice, sameDevice } from 'internal:tensor/backend';
import { arange, backendFor, fullLike, linspace, tensor, zerosLike } from 'internal:tensor/create';
import { concat } from 'internal:tensor/movement';
import { where } from 'internal:tensor/dispatch';
import {
  toF16Bits,
  toleranceFor,
  withinTolerance,
  type DType,
  type HostArray,
} from 'internal:tensor/dtype';
import { opNames } from 'internal:tensor/graph';
import { Generator } from 'internal:tensor/random';
import { BINARY_OPS, COMPARE_OPS, LOGICAL_OPS, UNARY_OPS } from 'internal:tensor/ops';
import { ReferenceBackend } from 'internal:tensor/reference';
import { defaultRegistry, type DeviceSpec } from 'internal:tensor/registry';
import { Tensor, realize, tidy } from 'internal:tensor/tensor';
import { dequantize, quantMatmul, quantRows } from 'internal:tensor/quant';
import { sliceUpdate } from 'internal:tensor/update';
import { attention, rope } from 'internal:tensor/attention';

/**
 * How an input's values are drawn: `'signed'` floats in [-2, 2),
 * `'positive'` floats in [0.25, 4), `'integers'` in [-4, 4], `'naturals'`
 * in [0, 8], `'bool'` as 0 or 1, `{ index: n }` as positions in [0, n), or
 * the exact values listed.
 */
export type InputValues =
  | 'signed'
  | 'positive'
  | 'integers'
  | 'naturals'
  | 'bool'
  | { readonly index: number }
  | readonly number[];

/** One input a case's program receives. */
export interface InputSpec {
  readonly shape: readonly number[];
  /** Defaults to `f32`, or `i32` for `{ index }` values and `bool` for `'bool'`. */
  readonly dtype?: DType;
  /** Defaults to `'signed'`. */
  readonly values?: InputValues;
}

/**
 * A program over a case's inputs. Anything it creates from nothing must be
 * made on `device`, so both runs make it where their inputs are.
 */
export type Program = (inputs: Tensor[], device: Device) => Tensor | readonly Tensor[];

/** One thing a backend must compute correctly. */
export interface ConformanceCase {
  /** Names the case in a report; unique within a suite. */
  readonly name: string;
  /** The operations the program composes, for the report's coverage. */
  readonly covers: readonly string[];
  readonly inputs: readonly InputSpec[];
  readonly run: Program;
  /** The terms summed into each result element, which scales the tolerance. Defaults to 1. */
  readonly reduction?: number;
  /** Realizing must fail on both devices, with an error matching this. */
  readonly rejects?: RegExp;
  /**
   * An absolute error added to the dtype's tolerance, for an operation a
   * device may compute from rounded inputs. A case states how it derives it.
   */
  readonly atol?: number;
}

/** How one case turned out. */
export interface CaseResult {
  readonly name: string;
  readonly status: 'passed' | 'failed' | 'skipped';
  /** Why it failed or was skipped. */
  readonly detail?: string;
}

/** What one run of the suite on one device found. */
export interface ConformanceReport {
  readonly device: Device;
  /** Whether the device was the reference oracle itself, so agreement proves only execution. */
  readonly oracle: boolean;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly results: readonly CaseResult[];
  /** Registered operations that no case that ran composed, in registration order. */
  readonly uncovered: readonly string[];
}

/** Options for {@link runConformance}. */
export interface ConformanceOptions {
  /** Run only the cases whose name contains this. */
  readonly filter?: string;
  /** The cases to run instead of {@link conformanceCases}. */
  readonly cases?: readonly ConformanceCase[];
}

/** The operations that need a positive input to stay real. */
const POSITIVE_UNARY = new Set(['log', 'sqrt', 'rsqrt']);

/** Every case in the suite. */
export function conformanceCases(): ConformanceCase[] {
  const cases: ConformanceCase[] = [];
  const add = (c: ConformanceCase) => cases.push(c);

  // -- creation
  add({
    name: 'creation: arange and linspace',
    covers: ['arange', 'linspace', 'add'],
    inputs: [],
    run: (_, device) => [
      arange(-3, 7, 2, { device }),
      arange(0, 1, 0.125, { device, dtype: 'f16' }),
      linspace(-1, 1, 9, { device }).add(arange(9, { device })),
    ],
  });
  add({
    // Counter-based sampling is portable: a device must give the same
    // values as the reference, element for element, not merely the same
    // distribution.
    name: 'creation: random tensors from a seed',
    covers: ['random', 'lt'],
    inputs: [{ shape: [3, 5] }],
    run: ([p], device) => {
      const generator = new Generator(2024);
      return [
        generator.uniform([7, 9], { device }),
        generator.normal([33], { device, mean: 1, std: 2 }),
        generator.randint(-5, 300, [4, 5], { device }),
        generator.randint(0, 2 ** 32, [6], { device, dtype: 'i64' }),
        generator.bernoulli(p!.abs().div(3)),
      ];
    },
  });
  add({
    name: 'creation: random halves',
    covers: ['random'],
    inputs: [],
    run: (_, device) => {
      const generator = new Generator(5n);
      return [
        generator.uniform([17], { device, dtype: 'f16' }),
        generator.normal([10], { device, dtype: 'bf16' }),
      ];
    },
  });
  add({
    name: 'creation: fills and uploads',
    covers: ['full', 'upload', 'mul'],
    inputs: [{ shape: [3, 4] }, { shape: [5], dtype: 'i64', values: 'integers' }],
    run: ([x, n]) => [fullLike(x!, 2.5).mul(x!), zerosLike(n!), n!],
  });

  // -- elementwise
  for (const op of UNARY_OPS) {
    const values = POSITIVE_UNARY.has(op) ? 'positive' : 'signed';
    add({
      name: `unary ${op}`,
      covers: [op],
      inputs: [{ shape: [4, 33], values }],
      run: ([x]) => x![op](),
    });
  }
  add({
    name: 'unary on integers and halves',
    covers: ['neg', 'abs', 'relu', 'exp', 'tanh'],
    inputs: [
      { shape: [17], dtype: 'i32', values: 'integers' },
      { shape: [17], dtype: 'f16' },
      { shape: [17], dtype: 'bf16' },
    ],
    run: ([i, h, b]) => [i!.neg().abs(), i!.relu(), i!.exp(), h!.tanh(), b!.exp()],
  });
  for (const op of BINARY_OPS) {
    add({
      name: `binary ${op}`,
      covers: [op],
      inputs: [
        { shape: [5, 1, 6], values: op === 'pow' ? 'positive' : 'signed' },
        { shape: [3, 6] },
      ],
      run: ([a, b]) => a![op](b!),
    });
  }
  add({
    name: 'binary on integers with weak scalars',
    covers: ['add', 'sub', 'mul', 'div', 'pow', 'maximum', 'minimum'],
    inputs: [
      { shape: [4, 5], dtype: 'i32', values: 'integers' },
      { shape: [5], dtype: 'i32', values: 'naturals' },
    ],
    run: ([a, b]) => [
      a!.add(b!).mul(3).sub(1),
      a!.div(b!.add(1)),
      a!.pow(2),
      a!.maximum(b!).minimum(2),
      a!.add(0.5),
    ],
  });
  add({
    name: 'binary mixing dtypes',
    covers: ['add', 'mul', 'cast'],
    inputs: [
      { shape: [8], dtype: 'f16' },
      { shape: [8], dtype: 'bf16' },
      { shape: [8], dtype: 'u8', values: 'naturals' },
      { shape: [8], dtype: 'f64' },
    ],
    run: ([h, b, u, d]) => [h!.add(b!), u!.mul(h!), d!.mul(u!), h!.mul(2)],
  });
  for (const op of COMPARE_OPS) {
    add({
      name: `compare ${op}`,
      covers: [op],
      inputs: [
        { shape: [6, 7], values: 'integers' },
        { shape: [7], values: 'integers' },
      ],
      run: ([a, b]) => [a![op](b!), a![op](0)],
    });
  }
  for (const op of LOGICAL_OPS) {
    add({
      name: `logical ${op}`,
      covers: [op],
      inputs: [
        { shape: [5, 4], values: 'bool' },
        { shape: [4], values: 'integers' },
      ],
      run: ([a, b]) => (op === 'logicalNot' ? b!.logicalNot() : a![op](b!)),
    });
  }
  add({
    name: 'where',
    covers: ['where', 'gt'],
    inputs: [{ shape: [3, 8] }, { shape: [8] }],
    run: ([a, b]) => [a!.where(a!.gt(b!), b!), where(b!.gt(0), b!, -1)],
  });
  add({
    name: 'cast between every kind of dtype',
    covers: ['cast'],
    inputs: [
      { shape: [12], values: [-3.7, -1.5, -0.5, 0, 0.5, 1.5, 2.5, 3e9, -3e9, 255.9, 256, NaN] },
      { shape: [6], dtype: 'i32', values: [-300, -1, 0, 1, 255, 70000] },
    ],
    run: ([x, i]) => [
      x!.cast('i32'),
      x!.cast('u8'),
      x!.cast('bool'),
      x!.cast('f16'),
      x!.cast('bf16'),
      i!.cast('u8'),
      i!.cast('f16'),
      i!.cast('i64'),
    ],
  });
  add({
    name: 'NaN and infinities are preserved',
    covers: ['maximum', 'minimum', 'exp', 'sum', 'max', 'argmax'],
    inputs: [
      { shape: [6], values: [1, NaN, -Infinity, Infinity, 0, -2] },
      { shape: [6], values: [NaN, 2, 3, -Infinity, -0, 5] },
    ],
    run: ([a, b]) => [
      a!.maximum(b!),
      a!.minimum(b!),
      a!.exp(),
      a!.sum(),
      b!.slice([{ start: 1 }]).sum(),
      a!.max(),
      a!.argmax(),
      a!.div(0),
    ],
    reduction: 6,
  });

  // -- reductions
  for (const op of ['sum', 'mean', 'prod', 'max', 'min', 'argmax', 'argmin'] as const) {
    add({
      name: `reduce ${op}`,
      covers: [op],
      inputs: [{ shape: [3, 4, 5], values: op === 'prod' ? 'positive' : 'signed' }],
      run: ([x]) => [
        x![op](),
        x![op]({ axes: 1 }),
        x![op]({ axes: [0, 2], keep: true }),
        x![op]({ axes: -1 }),
      ],
      reduction: 60,
    });
  }
  add({
    name: 'reduce any and all',
    covers: ['any', 'all'],
    inputs: [{ shape: [4, 6], values: 'bool' }],
    run: ([x]) => [x!.any(), x!.all({ axes: 1 }), x!.any({ axes: 0, keep: true })],
  });
  add({
    name: 'reduce integers and bool',
    covers: ['sum', 'mean', 'prod', 'max', 'argmin'],
    inputs: [
      { shape: [5, 7], dtype: 'i32', values: 'integers' },
      { shape: [5, 7], values: 'bool' },
    ],
    run: ([i, b]) => [
      i!.sum({ axes: 1 }),
      i!.mean(),
      i!.prod({ axes: 0 }),
      i!.max(),
      i!.argmin({ axes: 1 }),
      b!.sum(),
    ],
    reduction: 35,
  });
  add({
    name: 'reduce a long line in half precision',
    covers: ['sum', 'mean'],
    inputs: [{ shape: [2, 1000], dtype: 'f16', values: 'positive' }],
    run: ([x]) => [x!.sum({ axes: 1 }), x!.mean()],
    reduction: 2000,
  });

  // -- whole lines
  add({
    name: 'softmax and logSoftmax',
    covers: ['softmax', 'logSoftmax'],
    inputs: [{ shape: [3, 4, 9] }, { shape: [5], values: [1000, 1001, -1000, 0, 1002] }],
    run: ([x, big]) => [
      x!.softmax(),
      x!.softmax(1),
      x!.logSoftmax(),
      x!.logSoftmax(0),
      big!.softmax(),
      big!.logSoftmax(),
    ],
    reduction: 9,
  });
  add({
    name: 'layerNorm and rmsNorm',
    covers: ['layerNorm', 'rmsNorm'],
    inputs: [{ shape: [4, 16] }, { shape: [16] }, { shape: [16] }, { shape: [16, 3] }],
    run: ([x, w, b, y]) => [
      x!.layerNorm(),
      x!.layerNorm({ weight: w!, bias: b!, epsilon: 1e-3 }),
      x!.rmsNorm({ weight: w! }),
      y!.layerNorm({ axis: 0 }),
      y!.rmsNorm({ axis: 0, epsilon: 0.1 }),
    ],
    reduction: 16,
  });

  // -- movement
  add({
    name: 'views: permute, transpose, slice, expand',
    covers: ['permute', 'slice', 'expand', 'add'],
    inputs: [{ shape: [2, 3, 4] }, { shape: [3, 1] }],
    run: ([x, y]) => [
      x!.permute([2, 0, 1]),
      x!.transpose(0, 2).add(1),
      x!.slice([null, { start: -2 }, { step: -2 }]),
      x!.slice([{ start: 1, end: 1 }]),
      y!.expand([2, 3, 4]).add(x!),
    ],
  });
  add({
    name: 'reshape of contiguous and strided data',
    covers: ['reshape', 'permute', 'slice'],
    inputs: [{ shape: [4, 6] }],
    run: ([x]) => [
      x!.reshape([2, -1, 3]),
      x!.transpose().reshape([-1]),
      x!.slice([{ step: 2 }, { start: 1 }]).reshape([10]),
    ],
  });
  add({
    name: 'detach of plain and strided values',
    covers: ['detach'],
    inputs: [{ shape: [3, 4] }],
    run: ([x]) => [
      x!.detach(),
      x!
        .transpose()
        .slice([{ step: 2 }])
        .detach()
        .mul(2),
    ],
  });
  add({
    name: 'concat',
    covers: ['concat'],
    inputs: [{ shape: [2, 3] }, { shape: [2, 5] }, { shape: [2, 0] }],
    run: ([a, b, c]) => [concat([a!, b!, c!], 1), concat([a!.transpose(), b!.transpose()], 0)],
  });

  // -- quantized weights: three rows of one Q8_0 block each (an f16 scale, then 32 int8s)
  const q8 = { type: 'Q8_0', k: 32 };
  const q8Rows: number[] = [];
  for (let row = 0; row < 3; row++) {
    const scale = toF16Bits(0.0625 * (row + 1));
    q8Rows.push(scale & 0xff, scale >>> 8);
    for (let i = 0; i < 32; i++) q8Rows.push((row * 37 + i * 11) & 0xff);
  }
  add({
    name: 'quantRows and dequantize',
    covers: ['quantRows', 'dequantize'],
    inputs: [
      { shape: [3, 34], dtype: 'u8', values: q8Rows },
      { shape: [4], values: { index: 3 } },
    ],
    run: ([w, ids]) => [quantRows(w!, ids!, q8), dequantize(w!, q8)],
  });
  add({
    name: 'quantMatmul',
    covers: ['quantMatmul'],
    inputs: [{ shape: [3, 34], dtype: 'u8', values: q8Rows }, { shape: [2, 32] }],
    run: ([w, x]) => quantMatmul(x!, w!, q8),
    reduction: 32,
    // A device may quantize x to Q8_0 as ggml does: each value moves by at
    // most half a step, max|x| / 254, plus the binary16 rounding of the
    // block scale, 127 * (max|x| / 127) * 2^-11; with max|x| < 2, against
    // weights of at most 128 * 0.1875 = 24, over 32 terms.
    atol: 32 * 24 * 2 * (1 / 254 + 2 ** -11),
  });
  add({
    name: 'rope',
    covers: ['rope'],
    // Three positions of two heads of six, rotating the leading four values.
    inputs: [{ shape: [3, 2, 6] }, { shape: [3, 2] }, { shape: [3, 2] }],
    run: ([x, cos, sin]) => [
      rope(x!, cos!, sin!, { mode: 'normal' }),
      rope(x!, cos!, sin!, { mode: 'neox' }),
    ],
    reduction: 2,
  });
  add({
    name: 'attention',
    covers: ['attention'],
    // Four query heads share two key heads; two queries at positions 3 and 4
    // of a cache of six, read through a view of its first five.
    inputs: [{ shape: [4, 2, 5] }, { shape: [2, 6, 5] }, { shape: [2, 6, 3] }],
    run: ([q, k, v]) => [
      attention(q!, k!.slice([null, { end: 5 }]), v!.slice([null, { end: 5 }]), {
        scale: 0.5,
        offset: 3,
      }),
      attention(q!, k!, v!, { scale: 1, offset: 0 }),
    ],
    reduction: 6,
  });

  add({
    name: 'sliceUpdate',
    covers: ['sliceUpdate'],
    inputs: [
      { shape: [4, 6] },
      { shape: [2, 3] },
      { shape: [4, 1] },
      { shape: [2], dtype: 'i32', values: [2, 3] },
      { shape: [3, 2, 4] },
      { shape: [2, 1, 3] },
      { shape: [3], dtype: 'i32', values: [1, 1, 1] },
    ],
    run: ([base, block, column, at, cube, piece, corner]) => [
      sliceUpdate(base!, block!, [1, 2]),
      sliceUpdate(base!.transpose(), block!.transpose(), [3, 1]),
      // The donated base is an intermediate used once, so it is written in place.
      sliceUpdate(base!.mul(2), column!, [0, 5], { donate: true }),
      // A donated broadcast reads one position for many elements, so it is copied.
      sliceUpdate(column!.mul(3).expand([4, 6]), block!, [1, 2], { donate: true }),
      sliceUpdate(base!, block!, at!),
      sliceUpdate(cube!.add(1), piece!, corner!, { donate: true }),
    ],
  });
  add({
    name: 'sliceUpdate offsets that do not fit fail the realization',
    covers: ['sliceUpdate'],
    inputs: [{ shape: [4, 6] }, { shape: [2, 3] }, { shape: [2], dtype: 'i32', values: [3, 0] }],
    run: ([base, block, at]) => sliceUpdate(base!, block!, at!),
    rejects: /out of range/,
  });

  // -- indexing
  add({
    name: 'indexSelect and scatterAdd',
    covers: ['indexSelect', 'scatterAdd'],
    inputs: [
      { shape: [6, 4] },
      { shape: [2, 3], values: { index: 6 } },
      { shape: [5], values: { index: 4 } },
      { shape: [6, 5] },
    ],
    // Random positions repeat, so the scatter also sums at repeated positions.
    run: ([table, rows, columns, src]) => [
      table!.indexSelect(0, rows!),
      table!.indexSelect(1, columns!),
      table!.scatterAdd(1, columns!, src!),
    ],
  });
  add({
    name: 'gather and scatterAddAt',
    covers: ['gather', 'scatterAddAt'],
    inputs: [{ shape: [3, 5] }, { shape: [3, 4], values: { index: 5 } }, { shape: [3, 4] }],
    run: ([x, index, src]) => [x!.gather(1, index!), x!.scatterAddAt(1, index!, src!)],
  });
  add({
    name: 'an index out of range fails the realization',
    covers: ['indexSelect', 'gather'],
    inputs: [{ shape: [4, 2] }, { shape: [3], dtype: 'i32', values: [0, 4, 1] }],
    run: ([x, index]) => x!.indexSelect(0, index!),
    rejects: /out of range|outside/,
  });

  // -- matrix products
  add({
    name: 'matmul',
    covers: ['matmul'],
    inputs: [
      { shape: [5, 7] },
      { shape: [7, 3] },
      { shape: [2, 1, 5, 7] },
      { shape: [4, 7, 3] },
      { shape: [7] },
    ],
    run: ([a, b, batched, stack, v]) => [
      a!.matmul(b!),
      batched!.matmul(stack!),
      v!.matmul(b!),
      a!.matmul(v!),
      v!.matmul(v!),
    ],
    reduction: 7,
  });
  add({
    name: 'matmul promotes and handles empty and integral operands',
    covers: ['matmul', 'cast'],
    inputs: [
      { shape: [3, 4], dtype: 'i32', values: 'integers' },
      { shape: [4, 2] },
      { shape: [3, 0] },
      { shape: [0, 2] },
      { shape: [4, 2], dtype: 'i32', values: 'integers' },
    ],
    run: ([i, f, e, z, j]) => [i!.matmul(f!), e!.matmul(z!), i!.matmul(j!)],
    reduction: 4,
  });

  // -- composition
  add({
    name: 'a small attention block',
    covers: ['matmul', 'transpose', 'softmax', 'mul', 'layerNorm', 'gelu', 'add'],
    inputs: [{ shape: [2, 6, 8] }, { shape: [8, 8] }, { shape: [8, 8] }, { shape: [8, 8] }],
    run: ([x, wq, wk, wv]) => {
      const q = x!.matmul(wq!);
      const k = x!.matmul(wk!);
      const v = x!.matmul(wv!);
      const attention = q
        .matmul(k.transpose())
        .mul(1 / Math.sqrt(8))
        .softmax();
      return attention.matmul(v).add(x!).layerNorm().gelu();
    },
    reduction: 64,
  });
  return cases;
}

/**
 * Run the suite on the device `spec` names, comparing it with the reference
 * CPU device. Every tensor a case makes is disposed before the next runs.
 */
export async function runConformance(
  spec: DeviceSpec = 'auto',
  options: ConformanceOptions = {},
): Promise<ConformanceReport> {
  const device = await defaultRegistry.resolve(spec);
  const oracle = await defaultRegistry.resolve('cpu:0');
  if (!(backendFor(oracle) instanceof ReferenceBackend)) {
    throw new Error('the cpu device is not the reference backend, so there is no oracle');
  }
  const self = sameDevice(device, oracle);
  const selected = (options.cases ?? conformanceCases()).filter(
    (c) => options.filter === undefined || c.name.includes(options.filter),
  );
  const results: CaseResult[] = [];
  const covered = new Set<string>();
  for (const c of selected) {
    const result = await runCase(c, device, oracle, self);
    results.push(result);
    if (result.status !== 'skipped') for (const op of c.covers) covered.add(op);
  }
  const count = (status: CaseResult['status']) => results.filter((r) => r.status === status).length;
  return {
    device,
    oracle: self,
    passed: count('passed'),
    failed: count('failed'),
    skipped: count('skipped'),
    results,
    uncovered: opNames().filter((op) => !covered.has(op)),
  };
}

/** A report as text: one line per case that did not pass, then totals and coverage. */
export function formatReport(report: ConformanceReport): string {
  const lines = [
    `conformance on ${formatDevice(report.device)}${report.oracle ? ' (the oracle itself)' : ''}`,
  ];
  for (const result of report.results) {
    if (result.status !== 'passed')
      lines.push(`  ${result.status} ${result.name}: ${result.detail}`);
  }
  lines.push(`  ${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped`);
  if (report.uncovered.length > 0) lines.push(`  not exercised: ${report.uncovered.join(', ')}`);
  return lines.join('\n');
}

/** What a program produced on one device: each result's dtype and values, or an error. Shapes need no comparison: realizing checks each result against what composing inferred, which no device changes. */
type Outcome =
  | { readonly ok: true; readonly results: readonly Produced[] }
  | { readonly ok: false; readonly stage: 'compose' | 'realize'; readonly error: unknown };

interface Produced {
  readonly dtype: DType;
  readonly values: HostArray;
}

async function runCase(
  c: ConformanceCase,
  device: Device,
  oracle: Device,
  self: boolean,
): Promise<CaseResult> {
  const want = await execute(c, oracle);
  const got = self ? want : await execute(c, device);
  if (
    want.ok &&
    !got.ok &&
    got.stage === 'compose' &&
    /does not support/.test(message(got.error))
  ) {
    return { name: c.name, status: 'skipped', detail: message(got.error) };
  }
  const detail = c.rejects ? checkRejected(c.rejects, want, got) : compare(c, want, got);
  return detail === null
    ? { name: c.name, status: 'passed' }
    : { name: c.name, status: 'failed', detail };
}

async function execute(c: ConformanceCase, device: Device): Promise<Outcome> {
  const made: Tensor[] = [];
  try {
    let results: Tensor[];
    try {
      results = tidy(() => {
        const inputs = c.inputs.map((spec, i) => makeInput(c.name, i, spec, device));
        const out = c.run(inputs, device);
        return out instanceof Tensor ? [out] : [...out];
      });
    } catch (error) {
      return { ok: false, stage: 'compose', error };
    }
    made.push(...results);
    try {
      await realize(...results);
      const produced: Produced[] = [];
      for (const result of results) {
        produced.push({ dtype: result.dtype, values: await result.data() });
      }
      return { ok: true, results: produced };
    } catch (error) {
      return { ok: false, stage: 'realize', error };
    }
  } finally {
    for (const tensor of made) tensor.dispose();
  }
}

function checkRejected(pattern: RegExp, want: Outcome, got: Outcome): string | null {
  if (want.ok || want.stage !== 'realize' || !pattern.test(message(want.error))) {
    return `the oracle did not reject as the case requires: ${describe(want)}`;
  }
  if (got.ok) return 'realizing succeeded, but it must fail';
  if (got.stage !== 'realize' || !pattern.test(message(got.error))) {
    return `${describe(got)}, not a realization failing with ${pattern}`;
  }
  return null;
}

function compare(c: ConformanceCase, want: Outcome, got: Outcome): string | null {
  if (!want.ok) return `the oracle failed: ${describe(want)}`;
  if (!got.ok) return `the device failed: ${describe(got)}`;
  for (let r = 0; r < want.results.length; r++) {
    const problem = compareResult(want.results[r]!, got.results[r]!, c.reduction ?? 1, c.atol ?? 0);
    if (problem !== null) return want.results.length > 1 ? `result ${r}: ${problem}` : problem;
  }
  return null;
}

function compareResult(
  want: Produced,
  got: Produced,
  reduction: number,
  atol: number,
): string | null {
  const base = toleranceFor(want.dtype, reduction);
  const tolerance = { rtol: base.rtol, atol: base.atol + atol };
  let mismatches = 0;
  let first = -1;
  for (let i = 0; i < want.values.length; i++) {
    const a = got.values[i]!;
    const b = want.values[i]!;
    const same =
      typeof a === 'bigint' || typeof b === 'bigint' ? a === b : withinTolerance(a, b, tolerance);
    if (!same) {
      mismatches++;
      if (first < 0) first = i;
    }
  }
  if (mismatches === 0) return null;
  return (
    `${mismatches} of ${want.values.length} elements differ; element ${first} is ` +
    `${String(got.values[first])}, want ${String(want.values[first])} ` +
    `(rtol ${tolerance.rtol}, atol ${tolerance.atol})`
  );
}

function describe(outcome: Outcome): string {
  return outcome.ok ? 'it succeeded' : `${outcome.stage} threw ${message(outcome.error)}`;
}

function message(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

function inputDType(spec: InputSpec): DType {
  if (spec.dtype) return spec.dtype;
  if (spec.values === 'bool') return 'bool';
  if (typeof spec.values === 'object' && 'index' in spec.values) return 'i32';
  return 'f32';
}

/** Input `i` of the case `name`: the same values on every device and every run. */
function makeInput(name: string, i: number, spec: InputSpec, device: Device): Tensor {
  const dtype = inputDType(spec);
  const count = spec.shape.reduce((product, size) => product * size, 1);
  const draw = random(`${name}#${i}`);
  const kind = spec.values ?? 'signed';
  let values: number[];
  if (Array.isArray(kind)) {
    values = [...(kind as readonly number[])];
  } else {
    values = Array.from({ length: count }, () => {
      const u = draw();
      if (kind === 'signed') return u * 4 - 2;
      if (kind === 'positive') return 0.25 + u * 3.75;
      if (kind === 'integers') return Math.floor(u * 9) - 4;
      if (kind === 'naturals') return Math.floor(u * 9);
      if (kind === 'bool') return u < 0.5 ? 0 : 1;
      return Math.floor(u * (kind as { index: number }).index);
    });
  }
  const host = dtype === 'bool' ? values.map((v) => v !== 0) : values;
  return tensor(host, { dtype, device }).reshape([...spec.shape]);
}

/** A reproducible generator of floats in [0, 1), seeded from `key` (FNV-1a, then mulberry32). */
function random(key: string): () => number {
  let state = fnv1a32Text(key) | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
