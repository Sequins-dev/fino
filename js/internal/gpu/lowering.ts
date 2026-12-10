/**
 * internal:gpu/lowering — IR lowering, elementwise/fused kernel expression
 * building, scalar conversion, and shape/layout planning helpers for
 * `internal:gpu/backend`.
 *
 * Isolates pure kernel IR construction, fusion eligibility checking, and
 * dispatch geometry calculations from device buffer ownership, command
 * queueing, and stream error state.
 *
 * @internal
 */
import {
  E,
  vt,
  type Expr,
  type ScalarDType,
  type ScalarParam,
  type ValType,
} from 'internal:kernel/ir';
import { contiguousStrides } from 'internal:kernel/layout';
import {
  BINARY,
  COMPARE,
  UNARY,
  input,
  type ElementwiseLet,
  type LineStrategy,
} from 'internal:kernel/templates';
import type { ElementwiseOp, FusedProgram, Operand, TensorDesc } from 'internal:tensor/backend';
import { isFloat, roundToDType, type DType } from 'internal:tensor/dtype';
import { BINARY_OPS, COMPARE_OPS, LOGICAL_OPS, UNARY_OPS } from 'internal:tensor/ops';
import { convert, truth } from 'internal:tensor/scalar';

/** The dtypes a GPU can hold, and how a kernel stores each. */
export const STORAGE: Readonly<Partial<Record<DType, ScalarDType>>> = {
  f32: 'f32',
  f16: 'f16',
  bf16: 'bf16',
  i32: 'i32',
  u8: 'u8',
  bool: 'bool',
};

/** Byte width of each GPU-storable dtype. */
export const BYTES: Readonly<Partial<Record<DType, number>>> = {
  f32: 4,
  f16: 2,
  bf16: 2,
  i32: 4,
  u8: 1,
  bool: 1,
};

/** The operations a GPU backend runs, by graph operation name. */
export const OPERATIONS = new Set<string>([
  ...UNARY_OPS,
  ...BINARY_OPS,
  ...COMPARE_OPS,
  ...LOGICAL_OPS,
  'where',
  'cast',
  'sum',
  'mean',
  'prod',
  'max',
  'min',
  'any',
  'all',
  'argmax',
  'argmin',
  'softmax',
  'logSoftmax',
  'layerNorm',
  'rmsNorm',
  'indexSelect',
  'gather',
  'scatterAdd',
  'scatterAddAt',
  'matmul',
]);

/**
 * Lines at least this long, when there are fewer of them than this, are
 * each folded by a workgroup; otherwise each thread folds a whole line.
 */
export const WORKGROUP_LINE = 1024;

/** The operations a fused program may hold. */
const FUSIBLE = new Set<string>([...UNARY_OPS, ...BINARY_OPS, ...COMPARE_OPS]);

/**
 * The dtypes an interior step of a fused program may have: those a kernel
 * value holds exactly once converted, so reading it back is what loading
 * the stored tensor would give. The 16-bit floats would need rounding.
 */
const EXACT_INTERIOR = new Set<DType>(['f32', 'i32', 'u8', 'bool']);

/** The most inputs and scalars one fused kernel binds. */
const MAX_FUSED_INPUTS = 8;
const MAX_FUSED_SCALARS = 16;

/** The kernel type an operation computing in `dtype` works in. */
export type Compute = 'f32' | 'i32' | 'u32';

/** A scalar parameter of an elementwise kernel, and its value. */
export interface Scalar {
  name: string;
  type: ScalarParam['type'];
  value: number;
}

/** An IR expression paired with its kernel value type. */
export interface TypedExpr {
  expr: Expr;
  type: ValType;
}

/** Lowered elementwise kernel specification ready for layout binding and launch. */
export interface ElementwiseLowering {
  name: string;
  compute: Compute;
  scalars: readonly Scalar[];
  lets: readonly ElementwiseLet[];
  body: Expr;
}

export function computeOf(dtype: DType): Compute {
  if (isFloat(dtype)) return 'f32';
  return dtype === 'i32' ? 'i32' : 'u32';
}

const zero = (t: ValType) => E.const(t, 0);
const one = (t: ValType) => E.const(t, 1);
const isNaN = (x: Expr) => E.ne(x, x);
const or = (a: Expr, b: Expr) => E.bin('logicalOr', a, b);
const and = (a: Expr, b: Expr) => E.bin('logicalAnd', a, b);

/** Whether `x` of type `t` counts as true: anything but zero, NaN included. */
export const truthOf = (x: Expr, t: ValType): Expr => E.ne(x, zero(t));

/** A `bool` as 1 or 0 of type `t`. */
const fromBool = (x: Expr, t: ValType) => E.select(x, one(t), zero(t));

/** `x`, of kernel type `from`, converted to `to` as `internal:tensor/scalar` does. */
export function convertExpr(
  x: Expr,
  from: Compute | 'bool',
  to: DType,
): { value: Expr; type: ValType } {
  if (to === 'bool') {
    return { value: from === 'bool' ? x : truthOf(x, vt(from)), type: vt('bool') };
  }
  const value = from === 'bool' ? fromBool(x, vt('u32')) : x;
  const source: Compute = from === 'bool' ? 'u32' : from;
  if (isFloat(to)) {
    return { value: source === 'f32' ? value : E.cast(vt('f32'), value), type: vt('f32') };
  }
  if (to === 'i32') {
    if (source === 'i32') return { value, type: vt('i32') };
    if (source === 'u32') return { value: E.cast(vt('i32'), value), type: vt('i32') };
    // Truncate toward zero, saturating, with NaN as zero.
    const f = vt('f32');
    const saturated = E.select(
      isNaN(value),
      E.i32(0),
      E.select(
        E.ge(value, E.const(f, 2 ** 31)),
        E.i32(2 ** 31 - 1),
        E.select(
          E.le(value, E.const(f, -(2 ** 31))),
          E.i32(-(2 ** 31)),
          E.cast(
            vt('i32'),
            E.select(
              or(isNaN(value), E.ge(E.un('abs', value), E.const(f, 2 ** 31))),
              zero(f),
              value,
            ),
          ),
        ),
      ),
    );
    return { value: saturated, type: vt('i32') };
  }
  // u8: integers wrap, floats truncate and saturate.
  if (source === 'f32') {
    const f = vt('f32');
    const inRange = E.select(
      or(isNaN(value), E.le(value, zero(f))),
      zero(f),
      E.select(E.ge(value, E.const(f, 255)), E.const(f, 255), value),
    );
    return { value: E.cast(vt('u32'), inRange), type: vt('u32') };
  }
  const bits =
    source === 'i32'
      ? E.cast(vt('u32'), E.bin('and', value, E.i32(255)))
      : E.bin('and', value, E.u32(255));
  return { value: bits, type: vt('u32') };
}

/** `x` rounded half away from zero, as `roundHalfAway` does. */
function roundHalfAway(x: Expr, t: ValType): Expr {
  const magnitude = E.un('abs', x);
  const whole = E.call('floor', magnitude);
  const rounded = E.select(
    E.ge(E.sub(magnitude, whole), E.const(t, 0.5)),
    E.add(whole, one(t)),
    whole,
  );
  // Keep NaN and infinities, and the sign of a zero result.
  const signed = E.select(E.lt(x, zero(t)), E.un('neg', rounded), rounded);
  return E.select(
    or(isNaN(x), E.eq(magnitude, E.div(one(t), zero(t)))),
    x,
    E.select(E.eq(rounded, zero(t)), E.mul(x, zero(t)), signed),
  );
}

/** Whether `x` is a zero whose reciprocal is negative. */
const negativeZero = (x: Expr, t: ValType) =>
  and(E.eq(x, zero(t)), E.lt(E.div(one(t), E.select(E.eq(x, zero(t)), x, one(t))), zero(t)));

function unaryExpr(op: string, x: Expr, t: ValType): Expr {
  if (t.scalar !== 'f32') {
    switch (op) {
      case 'neg':
        return E.sub(zero(t), x);
      case 'abs':
        return t.scalar === 'u32' ? x : E.select(E.lt(x, zero(t)), E.sub(zero(t), x), x);
      case 'relu':
        return t.scalar === 'u32' ? x : E.select(E.lt(x, zero(t)), zero(t), x);
    }
    throw new TypeError(`${op} does not compute in ${t.scalar}`);
  }
  if (op === 'round') return roundHalfAway(x, t);
  const entry = UNARY[op];
  if (!entry) throw new TypeError(`no GPU kernel for '${op}'`);
  return entry.build(x, t);
}

function binaryExpr(op: string, a: Expr, b: Expr, t: ValType): Expr {
  if (op === 'maximum' || op === 'minimum') {
    const max = op === 'maximum';
    if (t.scalar !== 'f32') return E.select(max ? E.gt(a, b) : E.lt(a, b), a, b);
    // NaN wins; of two equal zeros, maximum takes plus zero and minimum minus zero.
    const better = max
      ? or(E.gt(a, b), and(E.eq(a, b), negativeZero(b, t)))
      : or(E.lt(a, b), and(E.eq(a, b), negativeZero(a, t)));
    return E.select(isNaN(a), a, E.select(isNaN(b), b, E.select(better, a, b)));
  }
  const entry = BINARY[op];
  if (!entry) throw new TypeError(`no GPU kernel for '${op}'`);
  return entry.build(a, b, t);
}

/** A weak scalar as an operation computing in `compute` reads it. */
export function scalarValue(value: number, compute: DType): number {
  const converted = Number(convert(value, isFloat(compute) ? 'f64' : compute, compute));
  return compute === 'bool' ? (converted ? 1 : 0) : converted;
}

/**
 * `value`, an operation's result already converted to `dtype` by
 * {@link convertExpr}, as the next operation reads it in `to`.
 */
function reread(value: Expr, dtype: DType, to: Compute): Expr {
  if (dtype === 'bool') return fromBool(value, vt(to));
  const held: Compute = isFloat(dtype) ? 'f32' : dtype === 'i32' ? 'i32' : 'u32';
  return held === to ? value : E.cast(vt(to), value);
}

/** The kernel expression an elementwise operation stores. */
export function elementwiseBody(
  op: ElementwiseOp,
  operands: readonly TypedExpr[],
  t: ValType,
  compute: DType,
  out: DType,
): Expr {
  const [a, b, c] = operands;
  const store = (value: Expr, from: Compute | 'bool') => convertExpr(value, from, out).value;
  if (op === 'cast') return store(a!.expr, t.scalar as Compute);
  if (op === 'where') {
    return store(E.select(truthOf(a!.expr, a!.type), b!.expr, c!.expr), t.scalar as Compute);
  }
  if ((COMPARE_OPS as readonly string[]).includes(op)) {
    return store(COMPARE[op]!(a!.expr, b!.expr, t), 'bool');
  }
  if ((LOGICAL_OPS as readonly string[]).includes(op)) {
    const truths = operands.map(({ expr, type }) => truthOf(expr, type));
    const value =
      op === 'logicalNot'
        ? E.un('not', truths[0]!)
        : op === 'logicalAnd'
          ? and(truths[0]!, truths[1]!)
          : op === 'logicalOr'
            ? or(truths[0]!, truths[1]!)
            : E.ne(truths[0]!, truths[1]!);
    return store(value, 'bool');
  }
  if ((UNARY_OPS as readonly string[]).includes(op)) {
    return store(unaryExpr(op, a!.expr, t), t.scalar as Compute);
  }
  if ((BINARY_OPS as readonly string[]).includes(op)) {
    // A u8 or bool result wraps or tests truth on store; arithmetic runs in u32.
    return store(binaryExpr(op, a!.expr, b!.expr, t), t.scalar as Compute);
  }
  throw new TypeError(`the GPU backend has no elementwise operation '${op}' in ${compute}`);
}

/**
 * Whether one kernel runs `program` exactly given the device's supported
 * `dtypes`: its operations are ones a kernel expression holds, they share a
 * kernel type, and every interior result is one that type holds exactly.
 */
export function isFusible(
  program: FusedProgram,
  inputs: readonly DType[],
  supportedDtypes: readonly DType[],
): boolean {
  const { steps } = program;
  const held = (dtype: DType) => supportedDtypes.includes(dtype);
  if (steps.length === 0 || inputs.length === 0 || inputs.length > MAX_FUSED_INPUTS) return false;
  if (!inputs.every(held)) return false;
  const kernel = computeOf(steps[0]!.compute);
  let scalars = 0;
  return steps.every((step, j) => {
    if (!FUSIBLE.has(step.op) || !held(step.compute) || !held(step.dtype)) return false;
    if (computeOf(step.compute) !== kernel) return false;
    if (j < steps.length - 1 && !EXACT_INTERIOR.has(step.dtype)) return false;
    const valid = step.args.every((arg) =>
      'input' in arg
        ? arg.input >= 0 && arg.input < inputs.length
        : 'step' in arg
          ? arg.step >= 0 && arg.step < j
          : typeof arg.scalar === 'number',
    );
    scalars += step.args.filter((arg) => 'scalar' in arg).length;
    return valid && scalars <= MAX_FUSED_SCALARS;
  });
}

/** Lower a single elementwise operation and its scalar/tensor operands to IR. */
export function lowerElementwiseOp(
  op: ElementwiseOp,
  inputs: readonly Operand[],
  hasTensorOperands: boolean,
  compute: DType,
  outDtype: DType,
  kernelCompute: Compute,
): ElementwiseLowering {
  const t = vt(kernelCompute);
  const where = op === 'where';
  const scalars: Scalar[] = [];
  let next = 0;
  const exprs: TypedExpr[] = inputs.map((operand, k) => {
    if (typeof operand !== 'number' || (!hasTensorOperands && k === 0)) {
      return { expr: input(next++), type: t };
    }
    const name = `s${k}`;
    if (where && k === 0) {
      scalars.push({ name, type: 'u32', value: truth(operand) ? 1 : 0 });
      return { expr: E.param(name), type: vt('u32') };
    }
    scalars.push({ name, type: kernelCompute, value: scalarValue(operand, compute) });
    return { expr: E.param(name), type: t };
  });
  const body = elementwiseBody(op, exprs, t, compute, outDtype);
  return {
    name: kernelName(op),
    compute: kernelCompute,
    scalars,
    lets: [],
    body,
  };
}

/** Lower a validated fused elementwise program to a single kernel expression. */
export function lowerFusedProgram(program: FusedProgram): ElementwiseLowering {
  const { steps } = program;
  const kernelCompute = computeOf(steps[0]!.compute);
  const t = vt(kernelCompute);
  const scalars: Scalar[] = [];
  const lets: ElementwiseLet[] = [];
  let body: Expr | null = null;
  steps.forEach((step, j) => {
    const operands = step.args.map((arg, k) => {
      if ('input' in arg) return { expr: input(arg.input), type: t };
      if ('step' in arg) return { expr: E.let(`v${arg.step}`), type: t };
      const name = `s${j}_${k}`;
      scalars.push({ name, type: kernelCompute, value: scalarValue(arg.scalar, step.compute) });
      return { expr: E.param(name), type: t };
    });
    const stored = elementwiseBody(step.op, operands, t, step.compute, step.dtype);
    if (j === steps.length - 1) body = stored;
    else lets.push({ name: `v${j}`, value: reread(stored, step.dtype, kernelCompute) });
  });
  return {
    name: 'fused',
    compute: kernelCompute,
    scalars,
    lets,
    body: body!,
  };
}

/** Encode a scalar constant into a 16-byte little-endian buffer for upload. */
export function encodeScalarBytes(value: number, dtype: DType): Uint8Array {
  const data = new Uint8Array(16);
  const view = new DataView(data.buffer);
  const stored = Number(convert(value, isFloat(dtype) ? 'f64' : dtype, dtype));
  switch (dtype) {
    case 'f32':
      view.setFloat32(0, stored, true);
      break;
    case 'f16':
      view.setFloat16(0, stored, true);
      break;
    case 'bf16':
      view.setUint16(0, new Uint32Array(new Float32Array([stored]).buffer)[0]! >>> 16, true);
      break;
    case 'i32':
      view.setInt32(0, stored, true);
      break;
    default:
      view.setUint8(0, stored);
  }
  return data;
}

export function size(shape: readonly number[]): number {
  return shape.reduce((product, n) => product * n, 1);
}

export function linear(count: number): [number, number, number] {
  return count === 0 ? [0, 1, 1] : [Math.min(Math.ceil(count / 256), 65535), 1, 1];
}

export function isPacked(desc: TensorDesc): boolean {
  const expected = contiguousStrides(desc.shape);
  return desc.shape.every((n, axis) => n === 1 || desc.strides[axis] === expected[axis]);
}

/** How a copy moves `dtype`'s bits unchanged: integers of its width. */
export function rawStorage(dtype: DType): ScalarDType {
  switch (BYTES[dtype]) {
    case 4:
      return 'u32';
    case 2:
      return 'f16';
    default:
      return 'u8';
  }
}

/** What `fill` writes for an integer dtype: the value, or a truth as 1 or 0. */
export function truthOrValue(dtype: DType, value: number): number {
  return dtype === 'bool' ? (value !== 0 ? 1 : 0) : roundToDType(dtype, value);
}

export function firstTensor(inputs: readonly Operand[]): TensorDesc {
  const desc = inputs.find((operand): operand is TensorDesc => typeof operand !== 'number');
  if (!desc) throw new TypeError('a cast takes a tensor');
  return desc;
}

/** Whether `dtype` loses its truth when converted to `compute`. */
export function needsTruth(dtype: DType, compute: Compute): boolean {
  if (isFloat(dtype)) return compute !== 'f32';
  return dtype === 'i32' && compute === 'u32';
}

export function kernelName(op: string): string {
  return op.replace(/[^A-Za-z0-9_]/g, '_');
}

/** The lines along `axis` of `shape`, viewed as `[outer, extent, inner]`. */
export function lines(
  shape: readonly number[],
  axis: number,
): {
  outer: number;
  extent: number;
  inner: number;
} {
  if (!Number.isSafeInteger(axis) || axis < 0 || axis >= shape.length) {
    throw new RangeError(`axis ${axis} is not an axis of rank ${shape.length}`);
  }
  return {
    outer: size(shape.slice(0, axis)),
    extent: shape[axis]!,
    inner: size(shape.slice(axis + 1)),
  };
}

export function strategyFor(lineCount: number, extent: number): LineStrategy {
  return extent >= WORKGROUP_LINE && lineCount < WORKGROUP_LINE ? 'workgroup' : 'thread';
}

/**
 * The one stride that walks a batch of `shape` with `strides` in row-major
 * order, or `null` when no single stride does.
 */
export function collapseBatch(shape: readonly number[], strides: readonly number[]): number | null {
  let stride: number | null = null;
  let span = 1;
  for (let axis = shape.length - 1; axis >= 0; axis--) {
    const n = shape[axis]!;
    if (n === 1) continue;
    const s = strides[axis]!;
    if (stride === null) stride = s;
    else if (s !== stride * span) return null;
    span *= n;
  }
  return stride ?? 0;
}
