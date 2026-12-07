/**
 * internal:tensor/dtype — the tensor element types and their rules.
 *
 * Everything here is a pure table or a pure function of one: storage widths,
 * host arrays, the promotion lattice, how a JS number operand adopts a dtype,
 * the result types some operations fix, storage rounding for the 16-bit float
 * formats, and the accuracy tolerances an accelerated backend is held to.
 * Backends, the reference implementation, and the conformance runner all read
 * these rules from here, so they cannot drift apart.
 *
 * @internal
 */
import type { ScalarDType } from 'internal:kernel/ir';

/** A tensor element type. */
export type DType = 'f64' | 'f32' | 'f16' | 'bf16' | 'i64' | 'i32' | 'u8' | 'bool';

/** Every dtype, lowest promotion rank first. */
export const DTYPES: readonly DType[] = Object.freeze([
  'bool',
  'u8',
  'i32',
  'i64',
  'f16',
  'bf16',
  'f32',
  'f64',
]);

/** The host typed array a dtype's elements are stored in. */
export type HostArray =
  | Float64Array
  | Float32Array
  | Uint16Array
  | BigInt64Array
  | Int32Array
  | Uint8Array;

/** What kind of value a dtype holds. */
export type DTypeKind = 'float' | 'signed' | 'unsigned' | 'bool';

/** The fixed facts about one dtype. */
export interface DTypeInfo {
  readonly name: DType;
  /** Bytes per element. */
  readonly bytes: number;
  readonly kind: DTypeKind;
  /** Position in the promotion lattice; `f16` and `bf16` share one. */
  readonly rank: number;
  /** Constructor of the host array that stores the elements. */
  readonly host: {
    new (length: number): HostArray;
    new (buffer: ArrayBuffer): HostArray;
    readonly BYTES_PER_ELEMENT: number;
  };
  /**
   * The kernel IR type the elements are stored as, or `null` for a dtype no
   * GPU this engine targets supports, which only the CPU can hold.
   */
  readonly kernel: ScalarDType | null;
}

function info(
  name: DType,
  bytes: number,
  kind: DTypeKind,
  rank: number,
  host: DTypeInfo['host'],
  kernel: ScalarDType | null,
): DTypeInfo {
  return Object.freeze({ name, bytes, kind, rank, host, kernel });
}

const INFO: Readonly<Record<DType, DTypeInfo>> = Object.freeze({
  bool: info('bool', 1, 'bool', 0, Uint8Array, 'bool'),
  u8: info('u8', 1, 'unsigned', 1, Uint8Array, 'u8'),
  i32: info('i32', 4, 'signed', 2, Int32Array, 'i32'),
  i64: info('i64', 8, 'signed', 3, BigInt64Array, null),
  f16: info('f16', 2, 'float', 4, Uint16Array, 'f16'),
  bf16: info('bf16', 2, 'float', 4, Uint16Array, 'bf16'),
  f32: info('f32', 4, 'float', 5, Float32Array, 'f32'),
  f64: info('f64', 8, 'float', 6, Float64Array, null),
});

/** Whether `value` names a dtype. */
export function isDType(value: unknown): value is DType {
  return typeof value === 'string' && Object.hasOwn(INFO, value);
}

/** Return `value` as a dtype, throwing a `TypeError` naming the choices if it is not one. */
export function checkDType(value: unknown): DType {
  if (isDType(value)) return value;
  const shown = typeof value === 'string' ? `'${value}'` : String(value);
  throw new TypeError(`${shown} is not a dtype; expected one of ${DTYPES.join(', ')}`);
}

/** The fixed facts about `dtype`. */
export function dtypeInfo(dtype: DType): DTypeInfo {
  return INFO[checkDType(dtype)];
}

/** Whether `dtype` is a floating-point type. */
export function isFloat(dtype: DType): boolean {
  return dtypeInfo(dtype).kind === 'float';
}

/** Whether `dtype` holds integers; `bool` counts, as it holds 0 and 1. */
export function isIntegral(dtype: DType): boolean {
  return !isFloat(dtype);
}

/** A new zeroed host array of `length` elements of `dtype`. */
export function hostArray(dtype: DType, length: number): HostArray {
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError(`invalid host array length ${length}`);
  }
  return new (dtypeInfo(dtype).host)(length);
}

/** A host array of `dtype` viewing all of `buffer`, whose length must be a whole number of elements. */
export function hostView(dtype: DType, buffer: ArrayBuffer): HostArray {
  const { bytes, host } = dtypeInfo(dtype);
  if (buffer.byteLength % bytes !== 0) {
    throw new RangeError(`${buffer.byteLength} bytes is not a whole number of ${dtype} elements`);
  }
  return new host(buffer);
}

/**
 * The dtype an operation between two tensors produces.
 *
 * Within the floats or within the integers the higher rank wins; a float
 * always beats an integer, so `i64` and `f16` give `f16`. `f16` and `bf16`
 * share a rank because neither holds the other's values, so together they
 * widen to `f32` rather than silently losing range or precision. The result
 * is commutative and associative.
 */
export function promote(a: DType, b: DType): DType {
  const left = dtypeInfo(a);
  const right = dtypeInfo(b);
  if (a === b) return a;
  const leftFloat = left.kind === 'float';
  const rightFloat = right.kind === 'float';
  if (leftFloat !== rightFloat) return leftFloat ? a : b;
  if (left.rank === right.rank) return 'f32';
  return left.rank > right.rank ? a : b;
}

/** {@link promote} folded left to right over one or more dtypes. */
export function promoteAll(dtypes: readonly DType[]): DType {
  if (dtypes.length === 0) throw new RangeError('promoting needs at least one dtype');
  let result = checkDType(dtypes[0]);
  for (let i = 1; i < dtypes.length; i++) result = promote(result, dtypes[i]!);
  return result;
}

/**
 * The dtype an operation between a tensor of `dtype` and the JS number
 * `value` produces, after checking that `value` fits it.
 *
 * A number is weak: it adopts the tensor's dtype instead of promoting it, so
 * an `f16` tensor times `2` stays `f16`. Only a fraction moves an integral
 * tensor, to `f32`; a `bool` tensor moves to `i32` for an integer, since 0
 * and 1 are all it holds.
 */
export function scalarDType(dtype: DType, value: number): DType {
  let result: DType;
  if (isFloat(dtype)) result = dtype;
  else if (!Number.isInteger(value)) result = 'f32';
  else result = dtype === 'bool' ? 'i32' : dtype;
  checkScalar(result, value);
  return result;
}

/** The inclusive range of JS numbers `dtype` holds; `i64` is limited to the safe integers. */
export function rangeOf(dtype: DType): { readonly min: number; readonly max: number } {
  return RANGES[checkDType(dtype)];
}

const RANGES: Readonly<Record<DType, { readonly min: number; readonly max: number }>> =
  Object.freeze({
    bool: { min: 0, max: 1 },
    u8: { min: 0, max: 255 },
    i32: { min: -2147483648, max: 2147483647 },
    i64: { min: Number.MIN_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER },
    f16: { min: -65504, max: 65504 },
    // The largest finite bf16, (2 - 2^-7) * 2^127.
    bf16: { min: -3.3895313892515355e38, max: 3.3895313892515355e38 },
    f32: { min: -3.4028234663852886e38, max: 3.4028234663852886e38 },
    f64: { min: -Number.MAX_VALUE, max: Number.MAX_VALUE },
  });

/**
 * Throw a `RangeError` unless `value` is exactly a `dtype` element.
 *
 * A float dtype takes any value whose magnitude does not exceed its largest
 * finite value, plus the infinities and NaN, and rounds it on store. An
 * integral dtype takes only integers in range: a literal that silently
 * wrapped would surface as a wrong number far from its cause.
 */
export function checkScalar(dtype: DType, value: number): void {
  if (typeof value !== 'number') throw new TypeError(`${String(value)} is not a number`);
  const float = isFloat(dtype);
  if (float && !Number.isFinite(value)) return;
  if (!float && !Number.isInteger(value)) {
    throw new RangeError(`${value} is not an integer, so ${dtype} cannot hold it`);
  }
  const { min, max } = rangeOf(dtype);
  if (value < min || value > max) {
    throw new RangeError(`${value} is outside the ${dtype} range ${min} to ${max}`);
  }
}

/** The dtype comparisons, `logicalNot`, `any`, and `all` return. */
export const MASK_DTYPE: DType = 'bool';

/** The dtype `argmax` and `argmin` return. */
export const INDEX_DTYPE: DType = 'i32';

/** The dtype `div` returns for operands promoted to `dtype`: integers divide as `f32`. */
export function divideDType(dtype: DType): DType {
  return isFloat(dtype) ? dtype : 'f32';
}

/** The dtype `mean` returns for an input of `dtype`; `sum` and `prod` keep theirs. */
export function meanDType(dtype: DType): DType {
  return isFloat(dtype) ? dtype : 'f32';
}

// -- storage rounding ------------------------------------------------------------

const f16Cell = new Float16Array(1);
const f16Bits = new Uint16Array(f16Cell.buffer);
const f32Cell = new Float32Array(1);
const f32Bits = new Uint32Array(f32Cell.buffer);
const f64Cell = new Float64Array(1);
const f64Words = new Uint32Array(f64Cell.buffer);
// The high word of a float64 is the second on little-endian hosts.
const HIGH = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1 ? 1 : 0;

/** The binary16 bits of `value`, rounded to nearest, ties to even. */
export function toF16Bits(value: number): number {
  f16Cell[0] = value;
  return f16Bits[0]!;
}

/** The value binary16 bits encode. */
export function fromF16Bits(bits: number): number {
  f16Bits[0] = bits;
  return f16Cell[0]!;
}

/**
 * The bfloat16 bits of `value`, rounded to nearest, ties to even.
 *
 * The rounding is taken from the exact double rather than through `f32`, as
 * two roundings in a row can land on the far side of a tie. NaN becomes the
 * quiet NaN of its sign.
 */
export function toBf16Bits(value: number): number {
  const rounded = roundBf16(value);
  f32Cell[0] = rounded;
  const bits = f32Bits[0]! >>> 16;
  return Number.isNaN(rounded) ? (bits & 0x8000) | 0x7fc0 : bits;
}

/** The value bfloat16 bits encode. */
export function fromBf16Bits(bits: number): number {
  f32Bits[0] = (bits & 0xffff) << 16;
  return f32Cell[0]!;
}

/** `value` rounded to the nearest bfloat16, ties to even. */
export function roundBf16(value: number): number {
  return roundBinary(value, BF16_FORMAT);
}

/** A binary floating-point format, for {@link roundBinary}. */
export interface BinaryFormat {
  /** Stored mantissa bits, excluding the implicit leading one. */
  readonly mantissa: number;
  /** Exponent of the smallest normal value. */
  readonly minExponent: number;
  /** Exponent of the largest finite value. */
  readonly maxExponent: number;
}

const BF16_FORMAT: BinaryFormat = Object.freeze({
  mantissa: 7,
  minExponent: -126,
  maxExponent: 127,
});

/**
 * `value` rounded to the nearest value of `format`, ties to even.
 *
 * Subnormals keep the smallest normal exponent's spacing, and a value that
 * rounds past the largest finite one overflows to infinity, as IEEE 754
 * specifies. `format` must be narrower than a double. Signs, including that of
 * zero, are kept.
 */
export function roundBinary(value: number, format: BinaryFormat): number {
  if (!Number.isFinite(value) || value === 0) return value;
  const magnitude = Math.abs(value);
  f64Cell[0] = magnitude;
  const exponent = Math.max(((f64Words[HIGH]! >>> 20) & 0x7ff) - 1023, format.minExponent);
  const quantum = 2 ** (exponent - format.mantissa);
  // Dividing by a power of two is exact, so the scaled value carries every bit.
  const scaled = magnitude / quantum;
  const floor = Math.floor(scaled);
  const remainder = scaled - floor;
  const steps = remainder > 0.5 || (remainder === 0.5 && floor % 2 === 1) ? floor + 1 : floor;
  const rounded = steps * quantum;
  const largest = (2 - 2 ** -format.mantissa) * 2 ** format.maxExponent;
  const result = rounded > largest ? Infinity : rounded;
  return value < 0 ? -result : result;
}

/**
 * `value` as an element of `dtype` stores it.
 *
 * Floats round to nearest, ties to even. Integers wrap as the host array
 * does: an `i32` sum that overflows comes back negative. `bool` is 1 for
 * anything but zero, so NaN is true. The value must already be integral for
 * an integer dtype, as an explicit cast decides how fractions and
 * out-of-range floats convert; a fraction here throws.
 */
export function roundToDType(dtype: DType, value: number): number {
  switch (checkDType(dtype)) {
    case 'f64':
      return value;
    case 'f32':
      return Math.fround(value);
    case 'f16':
      return Math.f16round(value);
    case 'bf16':
      return roundBf16(value);
    case 'bool':
      return value !== 0 ? 1 : 0;
  }
  if (!Number.isInteger(value)) {
    throw new RangeError(`${value} is not an integer, so ${dtype} cannot store it`);
  }
  switch (dtype) {
    case 'u8':
      return value & 0xff;
    case 'i32':
      return value | 0;
    default:
      return Number(BigInt.asIntN(64, BigInt(value)));
  }
}

// -- accuracy ----------------------------------------------------------------------

/** How far an accelerated result may be from the reference one. */
export interface Tolerance {
  readonly rtol: number;
  readonly atol: number;
}

const TOLERANCES: Readonly<Record<DType, Tolerance>> = Object.freeze({
  f64: { rtol: 1e-12, atol: 1e-15 },
  f32: { rtol: 1e-5, atol: 1e-7 },
  f16: { rtol: 1e-2, atol: 1e-4 },
  bf16: { rtol: 8e-2, atol: 1e-3 },
  i64: { rtol: 0, atol: 0 },
  i32: { rtol: 0, atol: 0 },
  u8: { rtol: 0, atol: 0 },
  bool: { rtol: 0, atol: 0 },
});

/**
 * The tolerance for a `dtype` result, where `length` is the number of terms a
 * reduction or matrix multiply summed into each element.
 *
 * Rounding error in a sum grows with its length, so `atol` scales by its
 * square root. Integers and `bool` must match exactly.
 */
export function toleranceFor(dtype: DType, length = 1): Tolerance {
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError(`invalid reduction length ${length}`);
  }
  const base = TOLERANCES[checkDType(dtype)];
  return { rtol: base.rtol, atol: base.atol * Math.sqrt(Math.max(length, 1)) };
}

/**
 * Whether `got` is within `tolerance` of `want`:
 * `|got - want| <= atol + rtol * |want|`.
 *
 * NaN matches only NaN, and an infinity only the same infinity, so a backend
 * that replaces either fails.
 */
export function withinTolerance(got: number, want: number, tolerance: Tolerance): boolean {
  if (Number.isNaN(want) || Number.isNaN(got)) return Number.isNaN(want) && Number.isNaN(got);
  if (!Number.isFinite(want) || !Number.isFinite(got)) return got === want;
  return Math.abs(got - want) <= tolerance.atol + tolerance.rtol * Math.abs(want);
}
