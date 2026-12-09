/**
 * internal:tensor/ops — the elementwise and reduction operations, and the
 * dtypes each one computes in and produces.
 *
 * One table decides, for every backend, which dtypes an operation accepts,
 * the dtype its operands are converted to before it runs (`compute`), and the
 * dtype it stores (`out`). The names match the kernel templates' tables, so
 * an accelerated backend maps an operation to a template by name.
 *
 * @internal
 */
import {
  INDEX_DTYPE,
  MASK_DTYPE,
  divideDType,
  isFloat,
  meanDType,
  promote,
  type DType,
} from 'internal:tensor/dtype';

/** How an operation's operands are converted and its result stored. */
export interface OpTypes {
  /** The dtype every operand is converted to before the operation runs. */
  readonly compute: DType;
  /** The dtype of the result. */
  readonly out: DType;
}

/** Whether a unary operation needs a float, and whether it accepts `bool`. */
interface UnaryRule {
  readonly float: boolean;
  readonly bool: boolean;
}

const UNARY_RULES = {
  neg: { float: false, bool: false },
  abs: { float: false, bool: false },
  relu: { float: false, bool: false },
  exp: { float: true, bool: true },
  log: { float: true, bool: true },
  sqrt: { float: true, bool: true },
  rsqrt: { float: true, bool: true },
  sin: { float: true, bool: true },
  cos: { float: true, bool: true },
  tanh: { float: true, bool: true },
  floor: { float: true, bool: true },
  ceil: { float: true, bool: true },
  round: { float: true, bool: true },
  sigmoid: { float: true, bool: true },
  silu: { float: true, bool: true },
  erf: { float: true, bool: true },
  gelu: { float: true, bool: true },
  geluTanh: { float: true, bool: true },
} as const satisfies Record<string, UnaryRule>;

/** A unary arithmetic operation. */
export type UnaryOp = keyof typeof UNARY_RULES;
/** An arithmetic operation of two operands. */
export type BinaryOp = 'add' | 'sub' | 'mul' | 'div' | 'pow' | 'maximum' | 'minimum';
/** A comparison, producing `bool`. */
export type CompareOp = 'eq' | 'ne' | 'lt' | 'le' | 'gt' | 'ge';
/** A logical operation on truth values (non-zero is true, NaN included), producing `bool`. */
export type LogicalOp = 'logicalNot' | 'logicalAnd' | 'logicalOr' | 'logicalXor';
/** Every elementwise operation a backend runs, including `where` and `cast`. */
export type ElementwiseOp = UnaryOp | BinaryOp | CompareOp | LogicalOp | 'where' | 'cast';

/** A reduction over some axes. */
export type ReduceOp =
  | 'sum'
  | 'mean'
  | 'prod'
  | 'max'
  | 'min'
  | 'any'
  | 'all'
  | 'argmax'
  | 'argmin';

/** A normalisation along one axis: `layer` centres on the mean first, `rms` does not. */
export type NormKind = 'layer' | 'rms';
/** An operation over whole lines along one axis, with the output in the input's shape. */
export type LineOp = 'softmax' | 'logSoftmax' | 'layerNorm' | 'rmsNorm';

/** Whether an index moves whole slices along an axis or chooses per element. */
export type IndexPer = 'slice' | 'element';
/** Whether an indexed operation reads from the indexed side, adds into it, or stores into it. */
export type IndexMode = 'take' | 'accumulate' | 'put';
/** The four indexed operations, by `[per, mode]`. */
export const INDEX_OPS = Object.freeze({
  indexSelect: ['slice', 'take'],
  // The adjoint of indexSelect.
  scatterAdd: ['slice', 'accumulate'],
  gather: ['element', 'take'],
  // The adjoint of gather.
  scatterAddAt: ['element', 'accumulate'],
} as const satisfies Record<string, readonly [IndexPer, IndexMode]>);

export const UNARY_OPS: readonly UnaryOp[] = Object.freeze(Object.keys(UNARY_RULES) as UnaryOp[]);
export const BINARY_OPS: readonly BinaryOp[] = Object.freeze([
  'add',
  'sub',
  'mul',
  'div',
  'pow',
  'maximum',
  'minimum',
]);
export const COMPARE_OPS: readonly CompareOp[] = Object.freeze([
  'eq',
  'ne',
  'lt',
  'le',
  'gt',
  'ge',
]);
export const LOGICAL_OPS: readonly LogicalOp[] = Object.freeze([
  'logicalNot',
  'logicalAnd',
  'logicalOr',
  'logicalXor',
]);
export const REDUCE_OPS: readonly ReduceOp[] = Object.freeze([
  'sum',
  'mean',
  'prod',
  'max',
  'min',
  'any',
  'all',
  'argmax',
  'argmin',
]);

const same = (dtype: DType): OpTypes => ({ compute: dtype, out: dtype });

/**
 * The types of a unary arithmetic operation on `dtype`. A float-only
 * operation on an integral input computes in `f32`; `neg`, `abs`, and
 * `relu` keep their dtype and refuse `bool`.
 */
export function unaryTypes(op: UnaryOp, dtype: DType): OpTypes {
  const rule = UNARY_RULES[op] as UnaryRule | undefined;
  if (!rule) throw new TypeError(`unknown unary operation '${op}'`);
  if (!rule.bool && dtype === 'bool') {
    throw new TypeError(`${op} is not defined for bool; cast it to a number type first`);
  }
  return rule.float && !isFloat(dtype) ? same('f32') : same(dtype);
}

/**
 * The types of a binary arithmetic operation on operands of `a` and `b`.
 *
 * Operands promote. `div` of integers and `pow` of integers compute in
 * `f32`. `add`, `sub`, `mul`, and `div` refuse two `bool` operands, whose
 * arithmetic would be logic in disguise; `maximum` and `minimum` accept them.
 */
export function binaryTypes(op: BinaryOp, a: DType, b: DType): OpTypes {
  if (!BINARY_OPS.includes(op)) throw new TypeError(`unknown binary operation '${op}'`);
  const promoted = promote(a, b);
  if (promoted === 'bool' && op !== 'maximum' && op !== 'minimum' && op !== 'pow') {
    throw new TypeError(`${op} is not defined for bool; use a logical operation or cast first`);
  }
  if (op === 'div') return same(divideDType(promoted));
  if (op === 'pow') return same(isFloat(promoted) ? promoted : 'f32');
  return same(promoted);
}

/** The types of a comparison of `a` with `b`: promoted, producing `bool`. */
export function compareTypes(op: CompareOp, a: DType, b: DType): OpTypes {
  if (!COMPARE_OPS.includes(op)) throw new TypeError(`unknown comparison '${op}'`);
  return { compute: promote(a, b), out: MASK_DTYPE };
}

/** The types of a logical operation: operands promote and the result is `bool`. */
export function logicalTypes(op: LogicalOp, dtypes: readonly DType[]): OpTypes {
  if (!LOGICAL_OPS.includes(op)) throw new TypeError(`unknown logical operation '${op}'`);
  const arity = op === 'logicalNot' ? 1 : 2;
  if (dtypes.length !== arity)
    throw new TypeError(`${op} takes ${arity} operand(s), not ${dtypes.length}`);
  return { compute: dtypes.reduce((acc, d) => promote(acc, d)), out: MASK_DTYPE };
}

/** The types of `where(condition, a, b)`: the choices promote; the condition is read for truth. */
export function whereTypes(a: DType, b: DType): OpTypes {
  return same(promote(a, b));
}

/**
 * The types of a reduction of `dtype`.
 *
 * `sum` and `prod` keep their dtype and may overflow, except that `bool`
 * counts in `i32`. `mean` of an integral input is `f32`. `max` and `min`
 * keep their dtype; `any` and `all` produce `bool`; `argmax` and `argmin`
 * produce `i32` indices.
 */
export function reduceTypes(op: ReduceOp, dtype: DType): OpTypes {
  switch (op) {
    case 'sum':
    case 'prod':
      return same(dtype === 'bool' ? 'i32' : dtype);
    case 'mean':
      return same(meanDType(dtype));
    case 'max':
    case 'min':
      return same(dtype);
    case 'any':
    case 'all':
      return { compute: dtype, out: MASK_DTYPE };
    case 'argmax':
    case 'argmin':
      return { compute: dtype, out: INDEX_DTYPE };
  }
  throw new TypeError(`unknown reduction '${String(op)}'`);
}

export const LINE_OPS: readonly LineOp[] = Object.freeze([
  'softmax',
  'logSoftmax',
  'layerNorm',
  'rmsNorm',
]);

/** Whether a reduction needs at least one element along its axes. */
export function needsElements(op: ReduceOp): boolean {
  return op === 'max' || op === 'min' || op === 'argmax' || op === 'argmin';
}
