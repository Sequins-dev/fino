/**
 * Elementwise and structural kernel templates.
 *
 * The numeric cases run through `runCases`: in the interpreter against a host
 * reference, on a Metal device when present, and through the SPIR-V validator
 * and Metal compiler when installed.
 */
import { describe, it } from 'fino:test/test';
import { E, vt, type ScalarDType, type VecWidth } from 'internal:kernel/ir';
import { classifyOperands, contiguousStrides } from 'internal:kernel/layout';
import { canonicalText } from 'internal:value/canonical';
import {
  BINARY,
  COMPARE,
  UNARY,
  arange,
  binarySpec,
  castSpec,
  copyAt,
  copyAtParams,
  defineTemplate,
  elementwise,
  elementwiseLaunch,
  fill,
  indexAxis,
  indexAxisParams,
  input,
  linearGrid,
  stridedCopy,
  stridedCopyParams,
  unarySpec,
  whereSpec,
  type ElementwiseLayout,
  type Kernel,
} from 'internal:kernel/templates';
import { runCases, type Case } from './cases.ts';
import { interpret, storage, type Launch, type Typed } from './harness.ts';

const f32 = Math.fround;
const f16 = Math.f16round;

/** Half to even, as the IR's `round` is. */
function roundEven(x: number): number {
  return Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : Math.round(x);
}

/** The error function to well below `f32` precision. */
function erf(x: number): number {
  if (Number.isNaN(x)) return NaN;
  if (Math.abs(x) > 4) return Math.sign(x);
  // The Maclaurin series converges everywhere; below |x| = 4 it loses nothing
  // that matters at f32 precision to cancellation.
  let term = x;
  let sum = x;
  for (let n = 1; n < 80; n++) {
    term *= (-x * x) / n;
    sum += term / (2 * n + 1);
  }
  return (2 / Math.sqrt(Math.PI)) * sum;
}

/** C's `pow`, which JavaScript's differs from only at one to a NaN or infinite power. */
function cpow(a: number, b: number): number {
  if (b === 0 || a === 1) return 1;
  if (Math.abs(a) === 1 && Math.abs(b) === Infinity) return 1;
  return Math.pow(a, b);
}

/** Round to the nearest even `bf16`, returning its bits. */
function bf16Bits(x: number): number {
  const view = new DataView(new ArrayBuffer(4));
  view.setFloat32(0, x);
  const bits = view.getUint32(0);
  if (Number.isNaN(x)) return (bits >>> 16) | 0x40;
  return ((bits + 0x7fff + ((bits >>> 16) & 1)) >>> 16) & 0xffff;
}

const UNARY_REFERENCE: Record<string, (x: number) => number> = {
  neg: (x) => -x,
  abs: Math.abs,
  exp: Math.exp,
  log: Math.log,
  sqrt: Math.sqrt,
  rsqrt: (x) => 1 / Math.sqrt(x),
  sin: Math.sin,
  cos: Math.cos,
  tanh: Math.tanh,
  floor: Math.floor,
  ceil: Math.ceil,
  round: roundEven,
  relu: (x) => (x < 0 ? 0 : x),
  sigmoid: (x) => 1 / (1 + Math.exp(-x)),
  silu: (x) => x / (1 + Math.exp(-x)),
  erf,
  gelu: (x) => 0.5 * x * (1 + erf(x / Math.SQRT2)),
  geluTanh: (x) => 0.5 * x * (1 + Math.tanh(Math.sqrt(2 / Math.PI) * (x + 0.044715 * x * x * x))),
  logicalNot: (x) => (x === 0 ? 1 : 0),
};

const BINARY_REFERENCE: Record<string, (a: number, b: number) => number> = {
  add: (a, b) => a + b,
  sub: (a, b) => a - b,
  mul: (a, b) => a * b,
  div: (a, b) => a / b,
  fmod: (a, b) => a % b,
  pow: cpow,
  maximum: (a, b) => (Number.isNaN(a) || Number.isNaN(b) ? NaN : Math.max(a, b)),
  minimum: (a, b) => (Number.isNaN(a) || Number.isNaN(b) ? NaN : Math.min(a, b)),
  logicalAnd: (a, b) => (a !== 0 && b !== 0 ? 1 : 0),
  logicalOr: (a, b) => (a !== 0 || b !== 0 ? 1 : 0),
  logicalXor: (a, b) => ((a !== 0) !== (b !== 0) ? 1 : 0),
  eq: (a, b) => (a === b ? 1 : 0),
  ne: (a, b) => (a !== b ? 1 : 0),
  lt: (a, b) => (a < b ? 1 : 0),
  le: (a, b) => (a <= b ? 1 : 0),
  gt: (a, b) => (a > b ? 1 : 0),
  ge: (a, b) => (a >= b ? 1 : 0),
};

const SPECIAL = [-10, -3.5, -1, -0.5, -0, 0, 0.5, 1, 2.25, 10, Infinity, -Infinity, NaN];
const PAIRS = [-Infinity, -2, -1, -0.5, -0, 0, 0.5, 1, 3, Infinity, NaN];

/** An elementwise launch over contiguous operands of `count` elements. */
function ewLaunch(
  kernel: Kernel,
  inputs: Typed[],
  out: Typed,
  count: number,
  vec: VecWidth = 1,
): Launch {
  const params: Record<string, number> = { n: count / vec };
  const buffers: Record<string, Typed> = { out };
  inputs.forEach((data, k) => (buffers[`in${k}`] = data));
  return { ir: kernel.ir, groups: linearGrid(count / vec, kernel.ir.wg[0]), params, buffers };
}

function unaryCases(): Case[] {
  const cases: Case[] = [];
  const contiguous = { dtype: 'f32', layout: 'contiguous' } as const;
  for (const op of Object.keys(UNARY)) {
    const kernel = elementwise(unarySpec(op, contiguous, 'f32'));
    const x = new Float32Array(SPECIAL);
    const want = SPECIAL.map((v) => f32(UNARY_REFERENCE[op]!(v)));
    // The interpreter rounds every step of a composed operation, where the
    // reference rounds once, which f32 cancellation magnifies near zero; and
    // the error function is an approximation.
    const approximate = op === 'erf' || op === 'gelu' || op === 'geluTanh';
    cases.push({
      name: `unary ${op} f32`,
      kernel,
      launch: ewLaunch(kernel, [x], new Float32Array(x.length), x.length),
      expect: { out: want },
      tolerance: { rel: 2 ** -20, abs: approximate ? 4e-7 : 0 },
      device: { rel: 2 ** -16, abs: approximate ? 1e-6 : 1e-30 },
    });
  }
  // Half storage, four lanes at a time, computing in f32.
  for (const op of ['exp', 'relu', 'sqrt']) {
    const values = Array.from({ length: 16 }, (_, i) => f16((i - 6) * 0.37));
    const kernel = elementwise(
      unarySpec(op, { dtype: 'f16', layout: 'contiguous' }, 'f16', { vec: 4 }),
    );
    cases.push({
      name: `unary ${op} f16x4`,
      kernel,
      launch: ewLaunch(kernel, [new Float16Array(values)], new Float16Array(16), 16, 4),
      expect: { out: values.map((v) => f16(UNARY_REFERENCE[op]!(v))) },
      tolerance: { rel: 2 ** -10, abs: 0 },
      device: { rel: 2 ** -10, abs: 0 },
    });
  }
  for (const op of ['neg', 'abs', 'relu', 'logicalNot']) {
    const values = [-5, 0, 7, -2147483647, 2147483647];
    const kernel = elementwise(unarySpec(op, { dtype: 'i32', layout: 'contiguous' }, 'i32'));
    cases.push({
      name: `unary ${op} i32`,
      kernel,
      launch: ewLaunch(kernel, [new Int32Array(values)], new Int32Array(5), 5),
      expect: { out: values.map((v) => UNARY_REFERENCE[op]!(v) | 0) },
    });
  }
  return cases;
}

function binaryCases(): Case[] {
  const cases: Case[] = [];
  const a = PAIRS.flatMap((x) => PAIRS.map(() => x));
  const b = PAIRS.flatMap(() => PAIRS);
  const operands = [
    { dtype: 'f32', layout: 'contiguous' },
    { dtype: 'f32', layout: 'contiguous' },
  ] as const;
  for (const op of [...Object.keys(BINARY), ...Object.keys(COMPARE)]) {
    const compare = op in COMPARE;
    const kernel = elementwise(binarySpec(op, operands, compare ? 'bool' : 'f32'));
    const out = compare ? new Uint8Array(a.length) : new Float32Array(a.length);
    cases.push({
      name: `binary ${op} f32`,
      kernel,
      launch: ewLaunch(kernel, [new Float32Array(a), new Float32Array(b)], out, a.length),
      expect: { out: a.map((x, i) => f32(BINARY_REFERENCE[op]!(x, b[i]!))) },
      device: { rel: 2 ** -18, abs: 0 },
    });
  }
  const ia = [7, -7, 2147483647, -2147483647, 6, -1, 0];
  const ib = [2, 2, 1, -1, -4, 3, 5];
  const intRef: Record<string, (x: number, y: number) => number> = {
    add: (x, y) => (x + y) | 0,
    sub: (x, y) => (x - y) | 0,
    mul: (x, y) => Math.imul(x, y),
    div: (x, y) => Math.trunc(x / y),
    fmod: (x, y) => x % y,
    maximum: Math.max,
    minimum: Math.min,
  };
  for (const op of Object.keys(intRef)) {
    const kernel = elementwise(
      binarySpec(
        op,
        [
          { dtype: 'i32', layout: 'contiguous' },
          { dtype: 'i32', layout: 'contiguous' },
        ],
        'i32',
      ),
    );
    cases.push({
      name: `binary ${op} i32`,
      kernel,
      launch: ewLaunch(kernel, [new Int32Array(ia), new Int32Array(ib)], new Int32Array(7), 7),
      expect: { out: ia.map((x, i) => intRef[op]!(x, ib[i]!) | 0) },
    });
  }
  return cases;
}

/** `a + b` over a `[3, 8]` output, with `b` in each broadcast layout. */
function broadcastCases(): Case[] {
  const cases: Case[] = [];
  const out = [3, 8];
  const shapes: [string, number[]][] = [
    ['innerBroadcast', [8]],
    ['outerBroadcast', [3, 1]],
    ['scalar', [1]],
  ];
  for (const vec of [1, 4] as const) {
    for (const [layout, shape] of shapes) {
      const own = contiguousStrides(shape);
      const strides = out.map((_, axis) => {
        const k = axis - (out.length - shape.length);
        return k < 0 || shape[k] === 1 ? 0 : own[k]!;
      });
      const { layouts, count } = classifyOperands(out, [contiguousStrides(out), strides]);
      const spec = binarySpec(
        'add',
        [
          { dtype: 'f32', layout: 'contiguous' },
          { dtype: 'f32', layout: layout as ElementwiseLayout },
        ],
        'f32',
        { vec },
      );
      const kernel = elementwise(spec);
      const a = Float32Array.from({ length: count }, (_, i) => i);
      const b = Float32Array.from(
        { length: shape.reduce((x, y) => x * y) },
        (_, i) => 100 * (i + 1),
      );
      const launch = elementwiseLaunch(spec, layouts, count);
      const want = Array.from(a, (x, i) => {
        const row = Math.floor(i / 8);
        const column = i % 8;
        const offset = layout === 'innerBroadcast' ? column : layout === 'outerBroadcast' ? row : 0;
        return x + b[offset]!;
      });
      cases.push({
        name: `add with ${layout} x${vec}`,
        kernel,
        launch: {
          ir: kernel.ir,
          groups: launch.groups,
          params: launch.params,
          buffers: { in0: a, in1: b, out: new Float32Array(count) },
        },
        expect: { out: want },
      });
    }
  }
  return cases;
}

function whereAndCastCases(): Case[] {
  const cases: Case[] = [];
  const conditions = [0, 1, 0, 2];
  const where = elementwise(
    whereSpec(
      [
        { dtype: 'u8', layout: 'contiguous' },
        { dtype: 'f32', layout: 'contiguous' },
        { dtype: 'f32', layout: 'scalar' },
      ],
      'f32',
    ),
  );
  cases.push({
    name: 'where u8 condition',
    kernel: where,
    launch: ewLaunch(
      where,
      [new Uint8Array(conditions), new Float32Array([1, 2, 3, 4]), new Float32Array([-9])],
      new Float32Array(4),
      4,
    ),
    expect: { out: [-9, 2, -9, 4] },
  });
  const f32Where = elementwise(
    whereSpec(
      [
        { dtype: 'f32', layout: 'contiguous' },
        { dtype: 'f32', layout: 'contiguous' },
        { dtype: 'f32', layout: 'contiguous' },
      ],
      'f32',
    ),
  );
  cases.push({
    name: 'where f32 condition',
    kernel: f32Where,
    launch: ewLaunch(
      f32Where,
      [new Float32Array([0, -0, NaN, 0.5]), new Float32Array([1, 2, 3, 4]), new Float32Array(4)],
      new Float32Array(4),
      4,
    ),
    expect: { out: [0, 0, 3, 4] },
  });

  const casts: [ScalarDType, ScalarDType, number[], number[]][] = [
    ['f32', 'f16', [1, 65504, 65520, 1 + 2 ** -11, 1 + 3 * 2 ** -11, -0.1], []],
    ['f32', 'bf16', [1, 1 + 2 ** -8, 1 + 3 * 2 ** -9, -2, 3.14159, 1e-40], []],
    ['bf16', 'f32', [0x3f80, 0x3f81, 0xc000, 0x7f80], [1, 1.0078125, -2, Infinity]],
    ['bf16', 'f16', [0x3f80, 0x4049, 0xc000], [1, f16(3.140625), -2]],
    ['f16', 'bf16', [1, 3.14, -2], [0x3f80, bf16Bits(f16(3.14)), 0xc000]],
    ['f32', 'i32', [-2.9, 2.9, -0, 2147483520], [-2, 2, 0, 2147483520]],
    ['i32', 'u8', [-1, 256, 255, 300], [255, 0, 255, 44]],
    ['u8', 'f32', [0, 128, 255], [0, 128, 255]],
    ['bool', 'f32', [0, 1], [0, 1]],
    ['f32', 'bool', [0, -0, NaN, 2], [0, 0, 1, 1]],
    ['i32', 'f32', [16777217, -3], [16777216, -3]],
    ['u32', 'f32', [4294967295, 7], [4294967296, 7]],
    ['f32', 'f32', [1.5, -0, NaN], [1.5, -0, NaN]],
  ];
  for (const [from, to, values, given] of casts) {
    let want = given;
    if (from === 'f32' && to === 'f16') want = values.map(f16);
    if (from === 'f32' && to === 'bf16') want = values.map(bf16Bits);
    const kernel = elementwise(castSpec(from, to));
    const source = storage(vt(from), values.length);
    source.set(values);
    cases.push({
      name: `cast ${from} to ${to}`,
      kernel,
      launch: ewLaunch(kernel, [source], storage(vt(to), values.length), values.length),
      expect: { out: want },
    });
  }
  return cases;
}

function structuralCases(): Case[] {
  const cases: Case[] = [];
  const fills: [ScalarDType, number, number][] = [
    ['f32', 0.1, f32(0.1)],
    ['f16', 0.1, f16(0.1)],
    ['bf16', 1.5, 0x3fc0],
    ['i32', 2147483647, 2147483647],
    ['u32', 4294967295, 4294967295],
    ['u8', 255, 255],
    ['bool', 7, 1],
  ];
  for (const [dtype, value, want] of fills) {
    const kernel = fill({ dtype });
    cases.push({
      name: `fill ${dtype}`,
      kernel,
      launch: {
        ir: kernel.ir,
        groups: linearGrid(5, 256),
        params: { n: 5, value },
        buffers: { out: storage(vt(dtype), 5) },
      },
      expect: { out: Array(5).fill(want) },
    });
  }
  const ranges: [ScalarDType, number, number, number[]][] = [
    ['f32', -1, 0.25, [-1, -0.75, -0.5, -0.25, 0, 0.25]],
    ['i32', 5, -3, [5, 2, -1, -4, -7, -10]],
    ['u8', 253, 1, [253, 254, 255, 0, 1, 2]],
  ];
  for (const [dtype, start, step, want] of ranges) {
    const kernel = arange({ dtype });
    cases.push({
      name: `arange ${dtype}`,
      kernel,
      launch: {
        ir: kernel.ir,
        groups: [1, 1, 1],
        params: { n: 6, start, step },
        buffers: { out: storage(vt(dtype), 6) },
      },
      expect: { out: want },
    });
  }

  // Views of a [2, 3, 4] source holding 0..23.
  const source = Float32Array.from({ length: 24 }, (_, i) => i);
  const views: [string, number[], number[], number, number[]][] = [
    ['transpose', [4, 3, 2], [1, 4, 12], 0, []],
    ['reversed rows', [2, 3, 4], [12, 4, -1], 3, []],
    ['broadcast', [2, 5], [12, 0], 0, [0, 0, 0, 0, 0, 12, 12, 12, 12, 12]],
    ['slice', [2, 2], [12, 1], 5, [5, 6, 17, 18]],
  ];
  for (const [name, shape, strides, base, given] of views) {
    const kernel = stridedCopy({ rank: shape.length, from: 'f32' });
    const { params, groups } = stridedCopyParams(shape, strides, base);
    const want =
      given.length > 0
        ? given
        : Array.from({ length: params.n! }, (_, i) => {
            let offset = base;
            for (let axis = shape.length - 1; axis >= 0; axis--) {
              offset += (i % shape[axis]!) * strides[axis]!;
              i = Math.floor(i / shape[axis]!);
            }
            return offset;
          });
    cases.push({
      name: `strided copy ${name}`,
      kernel,
      launch: {
        ir: kernel.ir,
        groups,
        params,
        buffers: { in: source, out: new Float32Array(params.n!) },
      },
      expect: { out: want },
    });
  }
  // The same views, written through: each element of a contiguous input lands
  // at its strided place, and the elements the view skips keep their value.
  for (const [name, shape, strides, base] of views.filter(([name]) => name !== 'broadcast')) {
    const kernel = stridedCopy({ rank: shape.length, from: 'f32', scatter: true });
    const { params, groups } = stridedCopyParams(shape, strides, base);
    const want = Array.from(source, () => -1);
    for (let i = 0; i < params.n!; i++) {
      let offset = base;
      for (let rest = i, axis = shape.length - 1; axis >= 0; axis--) {
        offset += (rest % shape[axis]!) * strides[axis]!;
        rest = Math.floor(rest / shape[axis]!);
      }
      want[offset] = i;
    }
    cases.push({
      name: `strided store ${name}`,
      kernel,
      launch: {
        ir: kernel.ir,
        groups,
        params,
        buffers: { in: source, out: new Float32Array(24).fill(-1) },
      },
      expect: { out: want },
    });
  }
  // Four threads cover all 24 elements by striding over the grid.
  const narrow = stridedCopy({ rank: 1, from: 'f32', to: 'f16', wg: 4 });
  cases.push({
    name: 'strided copy converting, grid-strided',
    kernel: narrow,
    launch: {
      ir: narrow.ir,
      groups: [1, 1, 1],
      params: stridedCopyParams([24], [1]).params,
      buffers: { in: source.map((v) => v / 3), out: new Float16Array(24) },
    },
    expect: { out: Array.from(source, (v) => f16(f32(v / 3))) },
  });

  // Index along the middle axis of [outer 2, axis 4, inner 3] holding 0..23.
  const table = Float32Array.from({ length: 24 }, (_, i) => i);
  const at = (o: number, a: number, k: number) => (o * 4 + a) * 3 + k;
  const pick = [-1, 0, 2, 9, -5];
  const select = indexAxis({ per: 'slice', mode: 'take', dtype: 'f32' });
  const selected: number[] = [];
  for (let o = 0; o < 2; o++) {
    for (const raw of pick) {
      const a = raw < 0 ? raw + 4 : raw;
      for (let k = 0; k < 3; k++) selected.push(a >= 0 && a < 4 ? at(o, a, k) : 0);
    }
  }
  const selectLaunch = indexAxisParams({ outer: 2, extent: 5, inner: 3, axisSize: 4 });
  cases.push({
    name: 'index select with negative and out-of-range indices',
    kernel: select,
    launch: {
      ir: select.ir,
      ...selectLaunch,
      buffers: {
        src: table,
        idx: new Int32Array(pick),
        out: new Float32Array(30),
        status: new Uint32Array(1),
      },
    },
    expect: { out: selected, status: [12] },
  });

  for (const dtype of ['f32', 'u32'] as const) {
    const add = indexAxis({ per: 'slice', mode: 'accumulate', dtype });
    const rows = storage(vt(dtype), 6);
    rows.set([1, 2, 3, 10, 20, 30]);
    cases.push({
      name: `index add ${dtype} with repeated indices`,
      kernel: add,
      launch: {
        ir: add.ir,
        ...indexAxisParams({ outer: 2, extent: 3, inner: 1, axisSize: 4 }),
        buffers: {
          src: rows,
          idx: new Int32Array([1, 1, -1]),
          out: storage(vt(dtype), 8).fill(1),
          status: new Uint32Array(1),
        },
      },
      expect: { out: [1, 4, 1, 4, 1, 31, 1, 31], status: [0] },
    });
  }

  const gather = indexAxis({ per: 'element', mode: 'take', dtype: 'i32' });
  cases.push({
    name: 'gather per element',
    kernel: gather,
    launch: {
      ir: gather.ir,
      ...indexAxisParams({ outer: 2, extent: 3, inner: 1, axisSize: 4 }),
      buffers: {
        src: new Int32Array([10, 11, 12, 13, 20, 21, 22, 23]),
        idx: new Int32Array([3, 0, -2, 1, 4, 1]),
        out: new Int32Array(6),
        status: new Uint32Array(1),
      },
    },
    expect: { out: [13, 10, 12, 21, 0, 21], status: [1] },
  });

  const scatter = indexAxis({ per: 'element', mode: 'accumulate', dtype: 'f32' });
  cases.push({
    name: 'scatter add per element',
    kernel: scatter,
    launch: {
      ir: scatter.ir,
      ...indexAxisParams({ outer: 2, extent: 3, inner: 1, axisSize: 4 }),
      buffers: {
        src: new Float32Array([1, 2, 4, 8, 16, 32]),
        idx: new Int32Array([0, 0, 3, 2, -1, 2]),
        out: new Float32Array([100, 100, 100, 100, 0, 0, 0, 0]),
        status: new Uint32Array(1),
      },
    },
    expect: { out: [103, 100, 100, 104, 0, 0, 40, 16], status: [0] },
  });

  for (const dtype of ['f32', 'f16', 'i32'] as const) {
    const copy = indexAxis({ per: 'slice', mode: 'put', dtype });
    const rows = storage(vt(dtype), 6);
    rows.set([1, 2, 3, 10, 20, 30]);
    cases.push({
      name: `index copy ${dtype}, leaving other and out-of-range rows alone`,
      kernel: copy,
      launch: {
        ir: copy.ir,
        ...indexAxisParams({ outer: 2, extent: 3, inner: 1, axisSize: 4 }),
        buffers: {
          src: rows,
          idx: new Int32Array([1, -1, 7]),
          out: storage(vt(dtype), 8).fill(5),
          status: new Uint32Array(1),
        },
      },
      expect: { out: [5, 1, 5, 2, 5, 10, 5, 20], status: [2] },
    });
  }

  // Neighbouring bytes are stored by different invocations.
  const scatterBytes = indexAxis({ per: 'element', mode: 'put', dtype: 'u8' });
  cases.push({
    name: 'scatter u8 per element',
    kernel: scatterBytes,
    launch: {
      ir: scatterBytes.ir,
      ...indexAxisParams({ outer: 2, extent: 3, inner: 1, axisSize: 4 }),
      buffers: {
        src: new Uint8Array([1, 2, 3, 4, 5, 6]),
        idx: new Int32Array([3, 0, 2, 1, 4, -2]),
        out: new Uint8Array(8).fill(9),
        status: new Uint32Array(1),
      },
    },
    expect: { out: [2, 9, 3, 1, 9, 4, 6, 9], status: [1] },
  });

  // A window stored at runtime starts: the expected output, elements the
  // window misses keeping their fill, and nothing stored when a start is bad.
  const windowed = (
    window: number[],
    shape: number[],
    strides: number[],
    base: number,
    starts: number[],
    length: number,
  ): { out: number[]; status: number[] } => {
    const out = new Array<number>(length).fill(9);
    const fits = starts.every((start, axis) => start >= 0 && start <= shape[axis]! - window[axis]!);
    if (!fits) return { out, status: [1] };
    const count = window.reduce((a, b) => a * b, 1);
    for (let i = 0; i < count; i++) {
      let at = base;
      for (let rest = i, axis = window.length - 1; axis >= 0; axis--) {
        at += ((rest % window[axis]!) + starts[axis]!) * strides[axis]!;
        rest = Math.floor(rest / window[axis]!);
      }
      out[at] = i + 1;
    }
    return { out, status: [0] };
  };
  const windows: [string, number[], number[], number[], number, number[], number][] = [
    ['inside a [2, 3, 4] block', [2, 1, 2], [2, 3, 4], [12, 4, 1], 0, [0, 2, 1], 24],
    ['into a transposed view at an offset', [2, 2], [4, 3], [1, 4], 2, [2, 1], 14],
    ['filling the whole output', [3, 2], [3, 2], [2, 1], 0, [0, 0], 6],
    ['past the end of an axis', [2, 1, 2], [2, 3, 4], [12, 4, 1], 0, [0, 3, 0], 24],
    ['at a negative start', [2, 1, 2], [2, 3, 4], [12, 4, 1], 0, [0, 0, -1], 24],
    [
      'where the window spans an axis but the start is not zero',
      [1, 4],
      [3, 4],
      [4, 1],
      0,
      [1, 1],
      12,
    ],
  ];
  for (const dtype of ['f32', 'f16', 'u8'] as const) {
    for (const [name, window, shape, strides, base, starts, length] of windows) {
      const kernel = copyAt({ rank: window.length, dtype });
      const { params, groups } = copyAtParams(window, shape, strides, base);
      const values = storage(vt(dtype), params.n!);
      values.set(Array.from({ length: params.n! }, (_, i) => i + 1));
      cases.push({
        name: `copyAt ${dtype} ${name}`,
        kernel,
        launch: {
          ir: kernel.ir,
          groups,
          params,
          buffers: {
            in: values,
            at: new Int32Array(starts),
            out: storage(vt(dtype), length).fill(9),
            status: new Uint32Array(1),
          },
        },
        expect: windowed(window, shape, strides, base, starts, length),
      });
    }
  }
  return cases;
}

function allCases(): Case[] {
  return [
    ...unaryCases(),
    ...binaryCases(),
    ...broadcastCases(),
    ...whereAndCastCases(),
    ...structuralCases(),
  ];
}
describe('kernel templates', () => {
  runCases(allCases);

  it('keys a kernel by its resolved spec, so equal keys mean equal kernels', (t) => {
    const implicit = elementwise({
      name: 'scale',
      inputs: [{ dtype: 'f32', layout: 'contiguous' }],
      out: 'f32',
      body: E.mul(input(0), E.f32(2)),
    });
    const explicit = elementwise({
      name: 'scale',
      inputs: [{ dtype: 'f32', layout: 'contiguous' }],
      out: 'f32',
      compute: 'f32',
      vec: 1,
      wg: 256,
      scalars: [],
      body: E.mul(input(0), E.f32(2)),
    });
    t.equal(implicit.key, explicit.key, 'spelled-out defaults key the same');
    t.deepEqual(implicit.ir, explicit.ir);
    const other = elementwise({
      name: 'scale',
      inputs: [{ dtype: 'f32', layout: 'contiguous' }],
      out: 'f32',
      body: E.mul(input(0), E.f32(3)),
    });
    t.notEqual(implicit.key, other.key, 'a different body is a different kernel');

    const seen = new Map<string, string>();
    let collisions = 0;
    for (const c of allCases()) {
      const text = canonicalText(c.kernel.ir);
      const before = seen.get(c.kernel.key);
      if (before !== undefined && before !== text) collisions++;
      seen.set(c.kernel.key, text);
    }
    t.equal(collisions, 0, 'no key stands for two different kernels');
    t.ok(seen.size > 60, `${seen.size} distinct kernels were compared`);
  });

  it('builds from a frozen copy of the resolved spec', (t) => {
    const spec = { values: [1, 2] };
    const mutating = defineTemplate(
      'mutating',
      (s: typeof spec) => s,
      (s) => {
        s.values.push(3);
        return fill({ dtype: 'f32' }).ir;
      },
    );
    t.throws(() => mutating(spec), TypeError);
    t.deepEqual(spec.values, [1, 2], "the caller's spec is untouched");
  });

  it('sizes grids for grid-stride loops', (t) => {
    t.deepEqual(linearGrid(0, 256), [1, 1, 1]);
    t.deepEqual(linearGrid(257, 256), [2, 1, 1]);
    t.deepEqual(linearGrid(2 ** 32, 64), [65535, 1, 1], 'capped; each thread takes more items');
    t.throws(() => linearGrid(-1, 256), /invalid item count/);
    t.throws(() => linearGrid(1, 0), /invalid workgroup size/);
  });

  it('checks launches against the kernel they will run', (t) => {
    const spec = binarySpec(
      'add',
      [
        { dtype: 'f32', layout: 'contiguous' },
        { dtype: 'f32', layout: 'innerBroadcast' },
      ],
      'f32',
      { vec: 4 },
    );
    const contiguous = contiguousStrides([3, 8]);
    const { layouts } = classifyOperands([3, 8], [contiguous, [0, 1]]);
    t.deepEqual(elementwiseLaunch(spec, layouts, 24).params, { n: 6, inner1: 2 });
    t.throws(() => elementwiseLaunch(spec, layouts, 22), /not a whole number of 4-lane vectors/);
    const odd = classifyOperands([4, 6], [contiguousStrides([4, 6]), [0, 1]]);
    t.throws(() => elementwiseLaunch(spec, odd.layouts, 24), /repeats every 6 elements/);
    const wrong = classifyOperands([3, 8], [contiguous, contiguous]);
    t.throws(
      () => elementwiseLaunch(spec, wrong.layouts, 24),
      /input 1 is contiguous, but the kernel reads it as innerBroadcast/,
    );
    t.throws(() => elementwiseLaunch(spec, layouts.slice(0, 1), 24), /1 layouts for 2 inputs/);
    const single = classifyOperands([1], [[1], [1]]);
    t.deepEqual(
      elementwiseLaunch({ ...spec, vec: 1 }, single.layouts, 1).params,
      { n: 1, inner1: 1 },
      'a one-element output fits any broadcast kernel',
    );
    t.throws(() => stridedCopyParams([2, 3], [1]), /one stride per axis/);
    t.throws(() => stridedCopyParams([2, -3], [1, 1]), /invalid axis size/);
    t.throws(
      () => indexAxisParams({ outer: 1, extent: 1, inner: 1, axisSize: 2 ** 31 }),
      /exceeds an i32 index/,
    );
  });

  it('refuses specs it cannot build', (t) => {
    const contiguous = { dtype: 'f32', layout: 'contiguous' } as const;
    const base = { name: 'probe', inputs: [contiguous], out: 'f32', body: input(0) } as const;
    t.throws(() => elementwise({ ...base, name: 'bad-name' }), /invalid elementwise kernel name/);
    t.throws(() => elementwise({ ...base, inputs: [] }), /needs an input/);
    t.throws(
      () => elementwise({ ...base, inputs: [{ dtype: 'f32', layout: 'strided' as never }] }),
      /copy a strided operand first/,
    );
    t.throws(
      () => elementwise({ ...base, scalars: [{ name: 'n', type: 'u32' }] }),
      /scalar name 'n' is reserved/,
    );
    t.throws(() => elementwise({ ...base, wg: 0 }), /workgroup size/);
    t.throws(() => elementwise({ ...base, wg: 2048 }), /workgroup size/);
    t.throws(() => elementwise({ ...base, body: input(1) }), /'x1' is not in scope/);
    t.throws(
      () => elementwise({ ...base, vec: 4, body: E.lane(input(0), 0) }),
      /body has 1 lanes, but the kernel has 4/,
    );
    t.throws(() => unarySpec('nope', contiguous, 'f32'), /unknown unary operation 'nope'/);
    t.throws(() => unarySpec('toString', contiguous, 'f32'), /unknown unary operation/);
    t.throws(
      () => unarySpec('exp', { dtype: 'i32', layout: 'contiguous' }, 'i32'),
      /'exp' needs a floating-point type, not i32/,
    );
    t.throws(() => binarySpec('nope', [contiguous, contiguous], 'f32'), /unknown binary/);
    t.throws(() => stridedCopy({ rank: 9, from: 'f32' }), /rank must be 1 to 8/);
    t.throws(() => copyAt({ rank: 0, dtype: 'f32' }), /copyAt rank must be 1 to 8, got 0/);
    t.throws(() => copyAtParams([2, 3], [2, 2], [2, 1]), /a window no larger than the output/);
    t.throws(() => copyAtParams([2], [2, 2], [2, 1]), /1 to 8 axes/);
    t.throws(
      () => indexAxis({ per: 'slice', mode: 'accumulate', dtype: 'f16' }),
      /cannot accumulate f16 atomically/,
    );
    t.throws(
      () => indexAxis({ per: 'row' as never, mode: 'take', dtype: 'f32' }),
      /index per must be/,
    );
    t.throws(
      () => indexAxis({ per: 'slice', mode: 'add' as never, dtype: 'f32' }),
      /index mode must be 'take', 'accumulate', or 'put', not 'add'/,
    );
  });

  it('reads extra scalars through the parameter block', (t) => {
    const kernel = elementwise({
      name: 'affine',
      inputs: [{ dtype: 'f32', layout: 'contiguous' }],
      out: 'f32',
      scalars: [
        { name: 'scale', type: 'f32' },
        { name: 'shift', type: 'f32' },
      ],
      body: E.add(E.mul(input(0), E.param('scale')), E.param('shift')),
    });
    t.deepEqual(
      kernel.ir.params.map((p) => p.name),
      ['n', 'scale', 'shift'],
    );
    const out = interpret({
      ir: kernel.ir,
      groups: [1, 1, 1],
      params: { n: 3, scale: 2, shift: 0.5 },
      buffers: { in0: new Float32Array([1, 2, 3]), out: new Float32Array(3) },
    }).out!;
    t.deepEqual(Array.from(out), [2.5, 4.5, 6.5]);
  });

  it('computes named values once, each over those before it', (t) => {
    const contiguous = { dtype: 'f32', layout: 'contiguous' } as const;
    const base = { name: 'square', inputs: [contiguous], out: 'f32' } as const;
    const kernel = elementwise({
      ...base,
      lets: [
        { name: 'v0', value: E.add(input(0), E.f32(1)) },
        { name: 'v1', value: E.mul(E.let('v0'), E.let('v0')) },
      ],
      body: E.sub(E.let('v1'), E.let('v0')),
    });
    const out = interpret({
      ir: kernel.ir,
      groups: [1, 1, 1],
      params: { n: 3 },
      buffers: { in0: new Float32Array([1, 2, -1]), out: new Float32Array(3) },
    }).out!;
    t.deepEqual(Array.from(out), [2, 6, 0]);
    const plain = elementwise({ ...base, body: input(0) });
    t.equal(
      plain.key,
      elementwise({ ...base, lets: [], body: input(0) }).key,
      'no values keys as before',
    );
    t.notEqual(kernel.key, plain.key);
    t.throws(
      () => elementwise({ ...base, lets: [{ name: 'out', value: input(0) }], body: input(0) }),
      /value name 'out' is reserved/,
    );
    t.throws(
      () =>
        elementwise({
          ...base,
          scalars: [{ name: 'k', type: 'f32' }],
          lets: [{ name: 'k', value: input(0) }],
          body: input(0),
        }),
      /value name 'k' is reserved or already used/,
    );
    t.throws(
      () =>
        elementwise({
          ...base,
          lets: [
            { name: 'v0', value: E.let('v1') },
            { name: 'v1', value: input(0) },
          ],
          body: input(0),
        }),
      /'v1' is not in scope/,
      'a value reads only those before it',
    );
  });
});
