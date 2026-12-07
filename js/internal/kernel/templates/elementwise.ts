/**
 * The elementwise template, and the operations written in terms of it.
 *
 * One template covers every unary, binary, and ternary elementwise operation,
 * casts, and copies. Its arithmetic is an IR expression over placeholder
 * inputs rather than a callback, so a spec is plain data: it keys exactly, it
 * crosses a Realm boundary, and a fusion pass can build deeper expressions over
 * more inputs without a new kernel shape.
 *
 * Each input is loaded once, converted to the compute type, and bound to its
 * placeholder; the expression is evaluated in registers; one store converts the
 * result to the output type.
 *
 * @internal
 *
 * This module is re-exported through `internal:kernel/templates`; import from there.
 */
import {
  E,
  KernelBuilder,
  TypeEnv,
  checkExpr,
  isFloatScalar,
  sameType,
  vt,
  type Expr,
  type KernelIR,
  type ScalarDType,
  type ScalarParam,
  type ValType,
  type VecWidth,
} from 'internal:kernel/ir';
import type { OperandLayout } from 'internal:kernel/layout';
import {
  checkIdentifier,
  checkWorkgroup,
  defineTemplate,
  linearGrid,
  type Kernel,
} from './template.ts';

/** How an input is indexed from the output's flat index; strided operands are copied first. */
export type ElementwiseLayout = 'contiguous' | 'outerBroadcast' | 'innerBroadcast' | 'scalar';

/** One input of an elementwise kernel. */
export interface ElementwiseInput {
  /** Storage type of the buffer. */
  dtype: ScalarDType;
  layout: ElementwiseLayout;
}

/** An extra scalar the expression reads, such as a threshold or a scale. */
export interface ElementwiseScalar {
  name: string;
  type: ScalarParam['type'];
}

/** A named intermediate value of an elementwise kernel. */
export interface ElementwiseLet {
  name: string;
  value: Expr;
}

/** Specialization of {@link elementwise}. */
export interface ElementwiseSpec {
  /** Names the kernel; part of its entry point, so an identifier. */
  name: string;
  inputs: readonly ElementwiseInput[];
  /** Storage type of the output. */
  out: ScalarDType;
  /** Type every input is converted to before the expression; see {@link computeTypeFor}. */
  compute?: ScalarDType;
  /**
   * Elements per thread step. Every operand must then be a whole number of
   * vectors, and a broadcast block a whole number of them; {@link elementwiseLaunch}
   * checks both.
   */
  vec?: VecWidth;
  /** Workgroup size. */
  wg?: number;
  /** Extra scalars, read in {@link body} as `E.param(name)`. */
  scalars?: readonly ElementwiseScalar[];
  /**
   * Named values computed once per element before {@link body}, in order,
   * each over the inputs, the scalars, and the values before it, and read
   * as `E.let(name)`: a fused expression reads a shared step this way
   * rather than repeating it.
   */
  lets?: readonly ElementwiseLet[];
  /**
   * The value stored at each output element, over {@link input}(k) for each
   * input k and `E.param(name)` for each scalar. It is converted to the output
   * type if its own type differs.
   */
  body: Expr;
}

/** A spec with its defaults filled. */
export type ResolvedElementwiseSpec = Required<
  Omit<ElementwiseSpec, 'inputs' | 'scalars' | 'lets'>
> & {
  inputs: ElementwiseInput[];
  scalars: ElementwiseScalar[];
  /** Present only when the spec has some, so specs without them key as before. */
  lets?: ElementwiseLet[];
};

/** Placeholder for input `k` of an elementwise body, already in the compute type. */
export function input(k: number): Expr {
  return E.let(`x${k}`);
}

/**
 * The type an operation on `storage` computes in.
 *
 * The 16-bit floats are storage formats, so arithmetic happens in `f32` and is
 * rounded once on store; `u8` and `bool` widen to `u32`.
 */
export function computeTypeFor(storage: ScalarDType): ScalarDType {
  if (storage === 'f16' || storage === 'bf16') return 'f32';
  if (storage === 'bool' || storage === 'u8') return 'u32';
  return storage;
}

const LAYOUTS = new Set<string>(['contiguous', 'outerBroadcast', 'innerBroadcast', 'scalar']);
/** Names the template declares itself, which a scalar or a value may not shadow. */
const RESERVED = /^(n|inner\d+|x\d+|i|in\d+|out)$/;

function resolve(spec: ElementwiseSpec): ResolvedElementwiseSpec {
  checkIdentifier('elementwise kernel name', spec.name);
  if (spec.inputs.length === 0) throw new TypeError('an elementwise kernel needs an input');
  for (const each of spec.inputs) {
    if (!LAYOUTS.has(each.layout)) {
      throw new TypeError(
        `elementwise inputs cannot be '${each.layout}'; copy a strided operand first`,
      );
    }
  }
  const scalars = (spec.scalars ?? []).map(({ name, type }) => {
    checkIdentifier('elementwise scalar name', name);
    if (RESERVED.test(name)) throw new TypeError(`elementwise scalar name '${name}' is reserved`);
    return { name, type };
  });
  const names = new Set(scalars.map(({ name }) => name));
  const lets = (spec.lets ?? []).map(({ name, value }) => {
    checkIdentifier('elementwise value name', name);
    if (RESERVED.test(name) || names.has(name)) {
      throw new TypeError(`elementwise value name '${name}' is reserved or already used`);
    }
    names.add(name);
    return { name, value };
  });
  return {
    name: spec.name,
    inputs: spec.inputs.map(({ dtype, layout }) => ({ dtype, layout })),
    out: spec.out,
    compute: spec.compute ?? computeTypeFor(spec.out),
    vec: spec.vec ?? 1,
    wg: checkWorkgroup(spec.wg ?? 256),
    scalars,
    ...(lets.length > 0 ? { lets } : {}),
    body: spec.body,
  };
}

function build(spec: ResolvedElementwiseSpec): KernelIR {
  const lanes = spec.vec;
  const computeType = vt(spec.compute, lanes);
  const outType = vt(spec.out, lanes);
  const b = new KernelBuilder(`ew_${spec.name}`, [spec.wg, 1, 1]);

  // An operand whose element repeats across a whole vector step binds as a
  // scalar and is splatted; an inner-broadcast block is whole vectors, so it
  // binds at the kernel's width like a contiguous operand.
  const splat = spec.inputs.map(
    (each) => lanes > 1 && (each.layout === 'scalar' || each.layout === 'outerBroadcast'),
  );
  const bindings = spec.inputs.map((each, k) =>
    b.buffer(`in${k}`, vt(each.dtype, splat[k] ? 1 : lanes), 'read'),
  );
  b.buffer('out', outType, 'write');
  const count = b.param('n');
  const inner = spec.inputs.map((each, k) =>
    each.layout === 'outerBroadcast' || each.layout === 'innerBroadcast'
      ? b.param(`inner${k}`)
      : null,
  );
  for (const scalar of spec.scalars) b.param(scalar.name, scalar.type);

  b.gridStride(count, (i) => {
    spec.inputs.forEach((each, k) => {
      let index: Expr;
      switch (each.layout) {
        case 'contiguous':
          index = i;
          break;
        case 'scalar':
          index = E.u32(0);
          break;
        case 'outerBroadcast':
          index = E.div(i, inner[k]!);
          break;
        case 'innerBroadcast':
          index = E.mod(i, inner[k]!);
          break;
      }
      const loaded = E.load(bindings[k]!, index);
      const elementType = vt(spec.compute, splat[k] ? 1 : lanes);
      const converted = each.dtype === spec.compute ? loaded : E.cast(elementType, loaded);
      const value = splat[k]
        ? E.vec(
            computeType,
            Array.from({ length: lanes }, () => converted),
          )
        : converted;
      b.let(`x${k}`, computeType, value);
    });
    const env = bodyEnv(spec);
    for (const { name, value } of spec.lets ?? []) {
      const type = checkExpr(value, env);
      env.bind(name, type);
      b.let(name, type, value);
    }
    const type = checkExpr(spec.body, env);
    if (type.lanes !== lanes) {
      throw new TypeError(`elementwise body has ${type.lanes} lanes, but the kernel has ${lanes}`);
    }
    b.store('out', i, sameType(type, outType) ? spec.body : E.cast(outType, spec.body));
  });
  return b.build();
}

/** The types the body's placeholders and scalars have, to check it and its values against. */
function bodyEnv(spec: ResolvedElementwiseSpec): TypeEnv {
  const env = new TypeEnv({
    name: 'body',
    wg: [1, 1, 1],
    buffers: [],
    params: spec.scalars.map(({ name, type }) => ({ name, type })),
    shared: [],
    body: [],
    caps: {},
  });
  spec.inputs.forEach((_, k) => env.bind(`x${k}`, vt(spec.compute, spec.vec)));
  return env;
}

/**
 * Build an elementwise kernel.
 *
 * Buffers are `in0..` then `out`. Parameters are `n` (vectors to write),
 * `inner<k>` for each broadcast input k, then the spec's scalars, in that order.
 */
export const elementwise: (spec: ElementwiseSpec) => Kernel = defineTemplate(
  'elementwise',
  resolve,
  build,
);

/** Launch values for an elementwise kernel over classified operand layouts. */
export interface ElementwiseLaunch {
  params: Record<string, number>;
  groups: [number, number, number];
}

/**
 * Compute the parameters and grid for launching `spec` over `layouts`.
 *
 * `layouts` are the input operands' classified layouts, from
 * `classifyOperands`, and `count` the number of output elements. Scalar values
 * for the spec's own scalars are added by the caller.
 */
export function elementwiseLaunch(
  spec: ElementwiseSpec,
  layouts: readonly OperandLayout[],
  count: number,
): ElementwiseLaunch {
  const lanes = spec.vec ?? 1;
  if (layouts.length !== spec.inputs.length) {
    throw new TypeError(`${layouts.length} layouts for ${spec.inputs.length} inputs`);
  }
  if (count % lanes !== 0) {
    throw new RangeError(`${count} elements are not a whole number of ${lanes}-lane vectors`);
  }
  const params: Record<string, number> = { n: count / lanes };
  spec.inputs.forEach((each, k) => {
    const layout = layouts[k]!;
    // Every class except strided is valid for a single element or an empty output.
    if (layout.class !== each.layout && count > 1) {
      throw new TypeError(
        `input ${k} is ${layout.class}, but the kernel reads it as ${each.layout}`,
      );
    }
    if (each.layout !== 'outerBroadcast' && each.layout !== 'innerBroadcast') return;
    const inner = count > 1 ? layout.inner : 1;
    if (inner % lanes !== 0) {
      throw new RangeError(
        `input ${k} repeats every ${inner} elements, not whole ${lanes}-lane vectors`,
      );
    }
    params[`inner${k}`] = inner / lanes;
  });
  return { params, groups: linearGrid(params.n!, spec.wg ?? 256) };
}

/** Options shared by the operation helpers. */
export interface OperationOptions {
  vec?: VecWidth;
  wg?: number;
}

type Unary = (x: Expr, t: ValType) => Expr;
type Binary = (a: Expr, b: Expr, t: ValType) => Expr;

const one = (t: ValType) => E.const(t, 1);
const zero = (t: ValType) => E.const(t, 0);
/** NaN, as zero over zero: the IR has no NaN literal. */
const nan = (t: ValType) => E.div(zero(t), zero(t));
const infinity = (t: ValType) => E.div(one(t), zero(t));
const isNaN = (x: Expr) => E.ne(x, x);
const reciprocalOnePlusExp = (x: Expr, t: ValType) =>
  E.div(one(t), E.add(one(t), E.call('exp', E.un('neg', x))));

/**
 * The error function, from primitives.
 *
 * Neither dialect can be relied on for it: MSL has `erf`, the SPIR-V extended
 * instructions do not. This is Abramowitz and Stegun 7.1.26, whose maximum
 * absolute error of 1.5e-7 is about one `f32` ulp near one.
 */
function erf(x: Expr, t: ValType): Expr {
  const c = (value: number) => E.const(t, value);
  const magnitude = E.un('abs', x);
  const s = E.div(one(t), E.add(one(t), E.mul(c(0.3275911), magnitude)));
  let poly = E.add(E.mul(c(1.061405429), s), c(-1.453152027));
  poly = E.add(E.mul(poly, s), c(1.421413741));
  poly = E.add(E.mul(poly, s), c(-0.284496736));
  poly = E.add(E.mul(poly, s), c(0.254829592));
  poly = E.mul(poly, s);
  const positive = E.sub(one(t), E.mul(poly, E.call('exp', E.un('neg', E.mul(x, x)))));
  return E.select(E.lt(x, zero(t)), E.un('neg', positive), positive);
}

/**
 * `log`, `sqrt`, or `rsqrt` with its whole IEEE domain.
 *
 * The dialects leave these undefined below their domain (and `log` and
 * `rsqrt` at zero), so the builtin only sees an argument inside it and the
 * edges are decided here: NaN below the domain, and the signed infinity IEEE
 * gives at zero.
 */
function domain(fn: 'log' | 'sqrt' | 'rsqrt'): Unary {
  return (x, t) => {
    if (fn === 'sqrt') {
      const ok = E.ge(x, zero(t));
      return E.select(ok, E.call('sqrt', E.select(ok, x, zero(t))), nan(t));
    }
    const ok = E.gt(x, zero(t));
    const value = E.call(fn, E.select(ok, x, one(t)));
    // log(±0) is -inf; rsqrt(±0) is 1/±0, keeping the zero's sign.
    const atZero = fn === 'log' ? E.un('neg', infinity(t)) : E.div(one(t), x);
    return E.select(ok, value, E.select(E.eq(x, zero(t)), atZero, nan(t)));
  };
}

/**
 * Unary operations, over the compute type.
 *
 * Operations that propagate NaN avoid the IR's `min` and `max`, which leave a
 * NaN operand undefined.
 */
export const UNARY: Readonly<Record<string, { float: boolean; build: Unary }>> = {
  neg: { float: false, build: (x) => E.un('neg', x) },
  abs: { float: false, build: (x) => E.un('abs', x) },
  exp: { float: true, build: (x) => E.call('exp', x) },
  log: { float: true, build: domain('log') },
  sqrt: { float: true, build: domain('sqrt') },
  rsqrt: { float: true, build: domain('rsqrt') },
  sin: { float: true, build: (x) => E.call('sin', x) },
  cos: { float: true, build: (x) => E.call('cos', x) },
  tanh: { float: true, build: (x) => E.call('tanh', x) },
  floor: { float: true, build: (x) => E.call('floor', x) },
  ceil: { float: true, build: (x) => E.call('ceil', x) },
  round: { float: true, build: (x) => E.call('round', x) },
  // NaN is not below zero, so it passes through as itself.
  relu: { float: false, build: (x, t) => E.select(E.lt(x, zero(t)), zero(t), x) },
  sigmoid: { float: true, build: reciprocalOnePlusExp },
  silu: { float: true, build: (x, t) => E.mul(x, reciprocalOnePlusExp(x, t)) },
  erf: { float: true, build: erf },
  /** GELU from the error function: `x * (1 + erf(x / sqrt 2)) / 2`. */
  gelu: {
    float: true,
    build: (x, t) =>
      E.mul(E.mul(E.const(t, 0.5), x), E.add(one(t), erf(E.mul(x, E.const(t, Math.SQRT1_2)), t))),
  },
  /** GELU's tanh approximation. */
  geluTanh: {
    float: true,
    build: (x, t) => {
      const cube = E.mul(x, E.mul(x, x));
      const inner = E.mul(
        E.const(t, Math.sqrt(2 / Math.PI)),
        E.add(x, E.mul(E.const(t, 0.044715), cube)),
      );
      return E.mul(E.mul(E.const(t, 0.5), x), E.add(one(t), E.call('tanh', inner)));
    },
  },
  logicalNot: {
    float: false,
    build: (x, t) => E.select(E.eq(x, zero(t)), one(t), zero(t)),
  },
};

/**
 * `a` raised to `b`, as C's `pow` defines it.
 *
 * The dialects leave `pow` undefined for a negative base and for a zero base
 * with a non-positive exponent, and implementations really do disagree there.
 * So the builtin only ever sees a positive base, and everything else is
 * decided here:
 *
 * - anything to the power zero, and one to any power, is one;
 * - a negative or negative-zero base takes the sign of an odd integral power;
 * - a finite negative base has no real power for a fractional exponent;
 * - an infinite exponent only sees the base's magnitude, and one or minus one
 *   to it is one;
 * - a zero base gives zero for a positive exponent and infinity for a
 *   negative one.
 */
function pow(a: Expr, b: Expr, t: ValType): Expr {
  const magnitude = E.un('abs', a);
  const power = E.call('pow', E.select(E.eq(magnitude, zero(t)), one(t), magnitude), b);
  // Both are false for an infinite or NaN exponent.
  const integral = E.eq(E.sub(b, E.call('floor', b)), zero(t));
  const half = E.mul(b, E.const(t, 0.5));
  const oddPower = E.bin('logicalAnd', integral, E.ne(E.sub(half, E.call('floor', half)), zero(t)));
  const signed = (value: Expr) => E.select(oddPower, E.un('neg', value), value);
  const ofNegative = E.select(
    E.eq(E.un('abs', b), infinity(t)),
    E.select(E.eq(magnitude, one(t)), one(t), power),
    E.select(E.bin('logicalOr', integral, E.eq(magnitude, infinity(t))), signed(power), nan(t)),
  );
  const ofZero = E.select(
    E.gt(b, zero(t)),
    zero(t),
    E.select(E.lt(b, zero(t)), infinity(t), nan(t)),
  );
  // Minus zero is the zero whose reciprocal is negative.
  const negativeZero = E.lt(E.div(one(t), E.select(E.eq(a, zero(t)), a, one(t))), zero(t));
  return E.select(
    E.bin('logicalOr', E.eq(b, zero(t)), E.eq(a, one(t))),
    one(t),
    E.select(
      E.eq(magnitude, zero(t)),
      E.select(negativeZero, signed(ofZero), ofZero),
      E.select(E.lt(a, zero(t)), ofNegative, power),
    ),
  );
}

function fmod(a: Expr, b: Expr, t: ValType): Expr {
  if (!isFloatScalar(t.scalar)) return E.mod(a, b);
  const zeroDivisor = E.eq(b, zero(t));
  return E.select(zeroDivisor, nan(t), E.mod(a, E.select(zeroDivisor, one(t), b)));
}

/** The larger operand, or NaN if either is NaN. */
function maximum(a: Expr, b: Expr, t: ValType): Expr {
  if (!isFloatScalar(t.scalar)) return E.max(a, b);
  return E.select(E.bin('logicalOr', E.gt(a, b), isNaN(a)), a, b);
}

/** The smaller operand, or NaN if either is NaN. */
function minimum(a: Expr, b: Expr, t: ValType): Expr {
  if (!isFloatScalar(t.scalar)) return E.min(a, b);
  return E.select(E.bin('logicalOr', E.lt(a, b), isNaN(a)), a, b);
}

const truth = (x: Expr, t: ValType) => E.ne(x, zero(t));
const logical = (op: 'logicalAnd' | 'logicalOr' | 'ne'): Binary => {
  return (a, b, t) => E.select(E.bin(op, truth(a, t), truth(b, t)), one(t), zero(t));
};

/** Binary operations, over the compute type. */
export const BINARY: Readonly<Record<string, { float: boolean; build: Binary }>> = {
  add: { float: false, build: (a, b) => E.add(a, b) },
  sub: { float: false, build: (a, b) => E.sub(a, b) },
  mul: { float: false, build: (a, b) => E.mul(a, b) },
  /** Truncating for integers; a zero integer divisor is the caller's to rule out. */
  div: { float: false, build: (a, b) => E.div(a, b) },
  /**
   * Remainder with the dividend's sign, as C's `fmod`. A zero float divisor
   * gives NaN here, since SPIR-V leaves it undefined; a zero integer divisor
   * is the caller's to rule out.
   */
  fmod: { float: false, build: fmod },
  pow: { float: true, build: pow },
  maximum: { float: false, build: maximum },
  minimum: { float: false, build: minimum },
  logicalAnd: { float: false, build: logical('logicalAnd') },
  logicalOr: { float: false, build: logical('logicalOr') },
  logicalXor: { float: false, build: logical('ne') },
};

/** Comparisons, which produce `bool`; NaN compares unequal to everything. */
export const COMPARE: Readonly<Record<string, Binary>> = {
  eq: (a, b) => E.eq(a, b),
  ne: (a, b) => E.ne(a, b),
  lt: (a, b) => E.lt(a, b),
  le: (a, b) => E.le(a, b),
  gt: (a, b) => E.gt(a, b),
  ge: (a, b) => E.ge(a, b),
};

function operationSpec(
  op: string,
  inputs: readonly ElementwiseInput[],
  out: ScalarDType,
  compute: ScalarDType,
  body: Expr,
  options: OperationOptions,
): ElementwiseSpec {
  const spec: ElementwiseSpec = { name: op, inputs, out, compute, body };
  if (options.vec !== undefined) spec.vec = options.vec;
  if (options.wg !== undefined) spec.wg = options.wg;
  return spec;
}

function checkFloat(op: string, float: boolean, compute: ScalarDType): void {
  if (float && !isFloatScalar(compute)) {
    throw new TypeError(`'${op}' needs a floating-point type, not ${compute}`);
  }
}

/** The spec for a named unary operation. */
export function unarySpec(
  op: string,
  operand: ElementwiseInput,
  out: ScalarDType,
  options: OperationOptions = {},
): ElementwiseSpec {
  const entry = Object.hasOwn(UNARY, op) ? UNARY[op] : undefined;
  if (!entry) throw new TypeError(`unknown unary operation '${op}'`);
  const compute = computeTypeFor(out);
  checkFloat(op, entry.float, compute);
  const body = entry.build(input(0), vt(compute, options.vec ?? 1));
  return operationSpec(op, [operand], out, compute, body, options);
}

/** The spec for a named binary operation or comparison. */
export function binarySpec(
  op: string,
  operands: readonly [ElementwiseInput, ElementwiseInput],
  out: ScalarDType,
  options: OperationOptions = {},
): ElementwiseSpec {
  const lanes = options.vec ?? 1;
  const compare = Object.hasOwn(COMPARE, op) ? COMPARE[op] : undefined;
  if (compare) {
    // A comparison computes in its operands' type, whatever it stores.
    const compute = computeTypeFor(operands[0].dtype);
    const body = compare(input(0), input(1), vt(compute, lanes));
    return operationSpec(op, operands, out, compute, body, options);
  }
  const entry = Object.hasOwn(BINARY, op) ? BINARY[op] : undefined;
  if (!entry) throw new TypeError(`unknown binary operation '${op}'`);
  const compute = computeTypeFor(out);
  checkFloat(op, entry.float, compute);
  const body = entry.build(input(0), input(1), vt(compute, lanes));
  return operationSpec(op, operands, out, compute, body, options);
}

/**
 * The spec for `where(condition, a, b)`: `a` where the condition is non-zero.
 *
 * The condition converts to the compute type with the values, so any dtype
 * can be a condition; NaN is non-zero, as in C.
 */
export function whereSpec(
  operands: readonly [ElementwiseInput, ElementwiseInput, ElementwiseInput],
  out: ScalarDType,
  options: OperationOptions = {},
): ElementwiseSpec {
  const compute = computeTypeFor(out);
  const t = vt(compute, options.vec ?? 1);
  const body = E.select(truth(input(0), t), input(1), input(2));
  return operationSpec('where', operands, out, compute, body, options);
}

/**
 * The spec for converting `from` to `to`, or copying when they are equal.
 *
 * The value converts once, straight to the output type, except that `bf16`
 * only converts to and from `f32`, so it goes through `f32` on its way to or
 * from anything else.
 */
export function castSpec(
  from: ScalarDType,
  to: ScalarDType,
  options: OperationOptions = {},
): ElementwiseSpec {
  const viaF32 =
    (from === 'bf16' || to === 'bf16') && from !== to && from !== 'f32' && to !== 'f32';
  const compute = viaF32 ? 'f32' : from === to ? from : to;
  const name = from === to ? `copy_${from}` : `cast_${from}_${to}`;
  return operationSpec(
    name,
    [{ dtype: from, layout: 'contiguous' }],
    to,
    compute,
    input(0),
    options,
  );
}
