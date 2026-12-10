/**
 * internal:bytes/float — IEEE-754 floating-point bit conversions and binary rounding.
 *
 * Pure, allocation-free bit-reinterpretation helpers for IEEE-754 binary16
 * (`f16`), bfloat16 (`bf16`), binary32 (`f32`), and binary64 (`f64`), plus
 * exact round-to-nearest, ties-to-even rounding from `f64` to narrower binary
 * floating-point formats.
 *
 * Keeping these helpers at the byte layer lets binary format codecs such as
 * `internal:format/gguf/quants` and tensor metadata (`internal:tensor/dtype`)
 * share one tested implementation without pulling tensor or kernel IR modules
 * into format decoders.
 *
 * @internal
 */

const f16Cell = new Float16Array(1);
const f16Bits = new Uint16Array(f16Cell.buffer);
const f32Cell = new Float32Array(1);
const f32Bits = new Uint32Array(f32Cell.buffer);
const f64Cell = new Float64Array(1);
const f64Words = new Uint32Array(f64Cell.buffer);
const f64BigBits = new BigUint64Array(f64Cell.buffer);
// The high word of a float64 is the second on little-endian hosts.
const HIGH = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1 ? 1 : 0;

/** A binary floating-point format, for {@link roundBinary}. */
export interface BinaryFormat {
  /** Stored mantissa bits, excluding the implicit leading one. */
  readonly mantissa: number;
  /** Exponent of the smallest normal value. */
  readonly minExponent: number;
  /** Exponent of the largest finite value. */
  readonly maxExponent: number;
}

/** The IEEE-style format parameters of bfloat16 (1 sign, 8 exponent, 7 mantissa bits). */
export const BF16_FORMAT: BinaryFormat = Object.freeze({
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

/** `value` rounded to the nearest bfloat16, ties to even. */
export function roundBf16(value: number): number {
  return roundBinary(value, BF16_FORMAT);
}

/** The binary16 (`f16`) bits of `value`, rounded to nearest, ties to even. */
export function toF16Bits(value: number): number {
  f16Cell[0] = value;
  return f16Bits[0]!;
}

/** The number encoded by binary16 (`f16`) `bits`. */
export function fromF16Bits(bits: number): number {
  f16Bits[0] = bits;
  return f16Cell[0]!;
}

/**
 * The bfloat16 (`bf16`) bits of `value`, rounded to nearest, ties to even.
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

/** The number encoded by bfloat16 (`bf16`) `bits`. */
export function fromBf16Bits(bits: number): number {
  f32Bits[0] = (bits & 0xffff) << 16;
  return f32Cell[0]!;
}

/** The IEEE-754 binary32 (`f32`) bits of `value`, as an unsigned 32-bit integer. */
export function toF32Bits(value: number): number {
  f32Cell[0] = value;
  return f32Bits[0]!;
}

/** The number encoded by IEEE-754 binary32 (`f32`) `bits`. */
export function fromF32Bits(bits: number): number {
  f32Bits[0] = bits;
  return f32Cell[0]!;
}

/** The IEEE-754 binary64 (`f64`) bits of `value`, as an unsigned 64-bit `bigint`. */
export function toF64Bits(value: number): bigint {
  f64Cell[0] = value;
  return f64BigBits[0]!;
}

/** The number encoded by IEEE-754 binary64 (`f64`) `bits`. */
export function fromF64Bits(bits: bigint): number {
  f64BigBits[0] = bits;
  return f64Cell[0]!;
}

/** Byte length of the 65536-entry binary16-to-binary32 lookup table. */
export const F16_TABLE_BYTES = 65536 * 4;

let f16Table: Float32Array | undefined;

/**
 * Shared 65536-entry lookup table mapping every 16-bit IEEE binary16 bit
 * pattern (`0..65535`) to its IEEE binary32 (`f32`) value.
 */
export function f16ToF32Table(): Float32Array {
  if (f16Table) return f16Table;
  f16Table = new Float32Array(65536);
  const bits = new Uint32Array(f16Table.buffer);
  for (let h = 0; h < 65536; h++) {
    const sign = (h & 0x8000) << 16;
    const exponent = (h >> 10) & 0x1f;
    const mantissa = h & 0x3ff;
    if (exponent === 0x1f) bits[h] = (sign | 0x7f800000 | (mantissa << 13)) >>> 0;
    else if (exponent === 0) f16Table[h] = (sign ? -1 : 1) * mantissa * 2 ** -24;
    else bits[h] = (sign | ((exponent + 112) << 23) | (mantissa << 13)) >>> 0;
  }
  return f16Table;
}
