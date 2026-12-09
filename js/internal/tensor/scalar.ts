/**
 * internal:tensor/scalar — what each operation does to one element.
 *
 * These are the oracle's semantics: floats are computed in `f64`, integers
 * exactly, and the edges that C and the GPU dialects leave undefined (a
 * negative base to `pow`, `log` of a negative, a float cast out of an
 * integer's range) are decided here once and documented, so accelerated
 * backends have something definite to match.
 *
 * An element is a `number`, or a `bigint` for `i64`.
 *
 * @internal
 */
import { isFloat, rangeOf, roundToDType, type DType } from 'internal:tensor/dtype';
import type { BinaryOp, CompareOp, LogicalOp, UnaryOp } from 'internal:tensor/ops';

/** One element's value. */
export type Element = number | bigint;

const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;
const TWO_53 = 2 ** 53;

/** `value` rounded half away from zero, as the dialects' `round` is. */
export function roundHalfAway(value: number): number {
  const whole = Math.trunc(value);
  if (Math.abs(value - whole) >= 0.5) return whole + Math.sign(value);
  return whole;
}

/**
 * `a` to the power `b`, as C's `pow` defines it: anything to the zero and
 * one to anything is one; a negative base has a real power only for an
 * integral exponent, signed by its parity; a zero base gives zero for a
 * positive exponent and an infinity (signed for minus zero and an odd
 * exponent) for a negative one; and ±1 to an infinite power is one.
 */
export function cPow(a: number, b: number): number {
  if (b === 0 || a === 1) return 1;
  const magnitude = Math.abs(a);
  const integral = Number.isFinite(b) && Math.trunc(b) === b;
  const odd = integral && Math.abs(b % 2) === 1;
  const signed = (value: number) => (odd ? -value : value);
  if (magnitude === 0) {
    const ofZero = b > 0 ? 0 : b < 0 ? Infinity : NaN;
    return Object.is(a, -0) ? signed(ofZero) : ofZero;
  }
  if (a < 0) {
    if (Math.abs(b) === Infinity) return magnitude === 1 ? 1 : Math.pow(magnitude, b);
    if (integral || magnitude === Infinity) return signed(Math.pow(magnitude, b));
    return NaN;
  }
  return Math.pow(a, b);
}

/** The error function, to within a few `f64` ulps. */
export function erf(x: number): number {
  if (Number.isNaN(x)) return NaN;
  const magnitude = Math.abs(x);
  if (magnitude < 3) {
    // Maclaurin series; terms peak near n = x^2, so cancellation costs at
    // most a couple of digits below 3.
    let term = x;
    let sum = x;
    const square = x * x;
    for (let n = 1; n < 200; n++) {
      term *= -square / n;
      const next = term / (2 * n + 1);
      sum += next;
      if (Math.abs(next) < 1e-17 * Math.abs(sum)) break;
    }
    return (2 / Math.sqrt(Math.PI)) * sum;
  }
  if (magnitude > 6) return Math.sign(x);
  // erfc as a continued fraction, evaluated from the tail.
  let tail = magnitude;
  for (let k = 60; k >= 1; k--) tail = magnitude + k / 2 / tail;
  const complement = Math.exp(-magnitude * magnitude) / (Math.sqrt(Math.PI) * tail);
  return Math.sign(x) * (1 - complement);
}

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** Unary operations on floats. */
const FLOAT_UNARY: Readonly<Record<UnaryOp, (x: number) => number>> = {
  neg: (x) => -x,
  abs: Math.abs,
  // NaN is not below zero and passes through; so does minus zero.
  relu: (x) => (x < 0 ? 0 : x),
  exp: Math.exp,
  log: Math.log,
  sqrt: Math.sqrt,
  rsqrt: (x) => 1 / Math.sqrt(x),
  sin: Math.sin,
  cos: Math.cos,
  tanh: Math.tanh,
  floor: Math.floor,
  ceil: Math.ceil,
  round: roundHalfAway,
  sigmoid,
  silu: (x) => x * sigmoid(x),
  erf,
  gelu: (x) => 0.5 * x * (1 + erf(x * Math.SQRT1_2)),
  geluTanh: (x) => 0.5 * x * (1 + Math.tanh(Math.sqrt(2 / Math.PI) * (x + 0.044715 * x * x * x))),
};

/** The float implementation of a unary operation, for a backend's typed-array fast path. */
export function floatUnary(op: UnaryOp): (x: number) => number {
  return FLOAT_UNARY[op];
}

/**
 * Apply a unary operation to `x` in the `compute` dtype. Integer results
 * are exact and may leave the dtype's range; storing wraps them.
 */
export function applyUnary(op: UnaryOp, compute: DType, x: Element): Element {
  if (typeof x === 'bigint') {
    switch (op) {
      case 'neg':
        return -x;
      case 'abs':
        return x < 0n ? -x : x;
      case 'relu':
        return x < 0n ? 0n : x;
    }
    throw new TypeError(`${op} does not compute in ${compute}`);
  }
  return FLOAT_UNARY[op](x);
}

/** Apply a binary arithmetic operation in the `compute` dtype. */
export function applyBinary(op: BinaryOp, compute: DType, a: Element, b: Element): Element {
  if (typeof a === 'bigint' || typeof b === 'bigint') {
    const x = BigInt(a);
    const y = BigInt(b);
    switch (op) {
      case 'add':
        return x + y;
      case 'sub':
        return x - y;
      case 'mul':
        return x * y;
      case 'maximum':
        return x > y ? x : y;
      case 'minimum':
        return x < y ? x : y;
    }
    throw new TypeError(`${op} does not compute in ${compute}`);
  }
  const float = isFloat(compute);
  switch (op) {
    case 'add':
      return a + b;
    case 'sub':
      return a - b;
    case 'mul':
      // An i32 product can pass 2^53, where a double drops the low bits.
      return compute === 'i32' ? Math.imul(a, b) : a * b;
    case 'div':
      return a / b;
    case 'pow':
      return cPow(a, b);
    case 'maximum':
      if (float && (Number.isNaN(a) || Number.isNaN(b))) return NaN;
      return a > b || (a === b && Object.is(b, -0)) ? a : b;
    case 'minimum':
      if (float && (Number.isNaN(a) || Number.isNaN(b))) return NaN;
      return a < b || (a === b && Object.is(a, -0)) ? a : b;
  }
}

/** Compare two elements, giving 1 or 0. NaN compares unequal to everything. */
export function applyCompare(op: CompareOp, a: Element, b: Element): number {
  const [x, y] = typeof a === 'bigint' || typeof b === 'bigint' ? [BigInt(a), BigInt(b)] : [a, b];
  let result: boolean;
  switch (op) {
    case 'eq':
      result = x === y;
      break;
    case 'ne':
      result = x !== y;
      break;
    case 'lt':
      result = x < y;
      break;
    case 'le':
      result = x <= y;
      break;
    case 'gt':
      result = x > y;
      break;
    case 'ge':
      result = x >= y;
      break;
  }
  return result ? 1 : 0;
}

/** Whether an element counts as true: anything but zero, NaN included. */
export function truth(x: Element): boolean {
  return typeof x === 'bigint' ? x !== 0n : x !== 0;
}

/** Apply a logical operation to truth values, giving 1 or 0. */
export function applyLogical(op: LogicalOp, operands: readonly Element[]): number {
  const [a, b] = operands.map(truth) as [boolean, boolean];
  switch (op) {
    case 'logicalNot':
      return a ? 0 : 1;
    case 'logicalAnd':
      return a && b ? 1 : 0;
    case 'logicalOr':
      return a || b ? 1 : 0;
    case 'logicalXor':
      return a !== b ? 1 : 0;
  }
}

/**
 * Convert an element of dtype `from` to dtype `to`, as a cast does.
 *
 * To `bool`: anything but zero is true. To a float: rounded to nearest,
 * ties to even, once. From a float to an integer: truncated toward zero and
 * saturated at the integer's range, with NaN becoming zero. Between
 * integers: two's complement wrap.
 */
export function convert(value: Element, from: DType, to: DType): Element {
  if (to === 'bool') return truth(value) ? 1 : 0;
  if (isFloat(to)) {
    const number = typeof value === 'bigint' ? bigintToFloat(value, to) : value;
    return roundToDType(to, number);
  }
  if (isFloat(from)) return saturate(value as number, to);
  return wrap(value, to);
}

/** Wrap an exact integer into an integral dtype. */
export function wrap(value: Element, to: DType): Element {
  if (to === 'i64') return BigInt.asIntN(64, BigInt(value));
  if (to === 'bool') return truth(value) ? 1 : 0;
  const number = typeof value === 'bigint' ? Number(BigInt.asIntN(32, value)) : value;
  return roundToDType(to, number);
}

function saturate(value: number, to: DType): Element {
  if (Number.isNaN(value)) return to === 'i64' ? 0n : 0;
  const whole = Math.trunc(value);
  if (to === 'i64') {
    if (whole <= -(2 ** 63)) return I64_MIN;
    if (whole >= 2 ** 63) return I64_MAX;
    return BigInt(whole);
  }
  const { min, max } = rangeOf(to);
  return Math.min(max, Math.max(min, whole)) + 0;
}

/**
 * A bigint as the nearest `to` value with one rounding. Converting through
 * a double could round twice, so a value the double cannot hold exactly is
 * first rounded to odd, which keeps the bit that decides the second
 * rounding's ties.
 */
function bigintToFloat(value: bigint, to: DType): number {
  const nearest = Number(value);
  if (to === 'f64' || Math.abs(nearest) <= TWO_53 || BigInt(nearest) === value) return nearest;
  const below = BigInt(nearest) > value ? nextDown(nearest) : nearest;
  const above = BigInt(nearest) > value ? nearest : nextUp(nearest);
  return isOddMantissa(below) ? below : above;
}

const scratch = new Float64Array(1);
const words = new BigUint64Array(scratch.buffer);

function nextUp(x: number): number {
  scratch[0] = x;
  words[0] = x >= 0 ? words[0]! + 1n : words[0]! - 1n;
  return scratch[0]!;
}

function nextDown(x: number): number {
  return -nextUp(-x);
}

function isOddMantissa(x: number): boolean {
  scratch[0] = x;
  return (words[0]! & 1n) === 1n;
}
