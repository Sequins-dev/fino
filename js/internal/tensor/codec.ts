/**
 * internal:tensor/codec — host values to device bytes and back.
 *
 * Device memory holds each dtype in its little-endian storage form: IEEE bits
 * for the floats, with `f16` and `bf16` as 16-bit patterns, two's complement
 * for the integers, and one byte of 0 or 1 per `bool`. Encoding checks each
 * value as a scalar operand would be checked and rounds floats exactly as a
 * device store does, so an uploaded value and a computed one agree. Decoding
 * returns the dtype's host array, widening the half formats to `Float32Array`
 * because JavaScript has no host array for them.
 *
 * @internal
 */
import {
  checkScalar,
  dtypeInfo,
  fromBf16Bits,
  fromF16Bits,
  hostArray,
  rangeOf,
  toBf16Bits,
  toF16Bits,
  type DType,
  type HostArray,
} from 'internal:tensor/dtype';

/** A host value one element can be given as. */
export type HostValue = number | bigint | boolean;

if (new Uint8Array(new Uint16Array([1]).buffer)[0] !== 1) {
  // Typed arrays use host byte order, and device memory is little-endian.
  throw new Error('fino:tensor requires a little-endian host');
}

const I64_MIN = -(2n ** 63n);
const I64_MAX = 2n ** 63n - 1n;

/** The bytes `values` occupy as `dtype` elements, after checking that each one fits. */
export function encode(dtype: DType, values: ArrayLike<HostValue>): Uint8Array<ArrayBuffer> {
  const out = hostArray(dtype, values.length);
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!;
    try {
      encodeInto(out, i, dtype, value);
    } catch (cause) {
      throw new RangeError(`element ${i}: ${(cause as Error).message}`, { cause });
    }
  }
  return new Uint8Array(out.buffer as ArrayBuffer);
}

function encodeInto(out: HostArray, i: number, dtype: DType, value: HostValue): void {
  if (dtype === 'i64') {
    (out as BigInt64Array)[i] = toInt64(value);
    return;
  }
  const number = toNumber(value);
  checkScalar(dtype, number);
  switch (dtype) {
    case 'f16':
      out[i] = toF16Bits(number);
      return;
    case 'bf16':
      out[i] = toBf16Bits(number);
      return;
    default:
      (out as Exclude<HostArray, BigInt64Array>)[i] = number;
  }
}

function toNumber(value: HostValue): number {
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'bigint') {
    if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError(`${value} is not exactly representable as a number`);
    }
    return Number(value);
  }
  if (typeof value !== 'number') throw new TypeError(`${String(value)} is not a number`);
  return value;
}

function toInt64(value: HostValue): bigint {
  if (typeof value === 'bigint') {
    if (value < I64_MIN || value > I64_MAX)
      throw new RangeError(`${value} is outside the i64 range`);
    return value;
  }
  const number = toNumber(value);
  checkScalar('i64', number);
  return BigInt(number);
}

/**
 * The host array `bytes` hold as `dtype` elements. The result never shares
 * memory with `bytes`, so the caller may reuse them.
 */
export function decode(dtype: DType, bytes: Uint8Array): HostArray {
  const { bytes: width } = dtypeInfo(dtype);
  if (bytes.byteLength % width !== 0) {
    throw new RangeError(`${bytes.byteLength} bytes is not a whole number of ${dtype} elements`);
  }
  const count = bytes.byteLength / width;
  if (dtype === 'f16' || dtype === 'bf16') {
    const bits = new Uint16Array(bytes.slice().buffer);
    const out = new Float32Array(count);
    const convert = dtype === 'f16' ? fromF16Bits : fromBf16Bits;
    for (let i = 0; i < count; i++) out[i] = convert(bits[i]!);
    return out;
  }
  const out = hostArray(dtype, count);
  new Uint8Array(out.buffer).set(bytes);
  return out;
}

/** Element `index` of a decoded host array as a number, refusing an `i64` beyond the safe integers. */
export function elementAsNumber(values: HostArray, index: number): number {
  const value = values[index]!;
  if (typeof value !== 'bigint') return value;
  const { min, max } = rangeOf('i64');
  if (value < BigInt(min) || value > BigInt(max)) {
    throw new RangeError(`${value} cannot be represented exactly as a number`);
  }
  return Number(value);
}
