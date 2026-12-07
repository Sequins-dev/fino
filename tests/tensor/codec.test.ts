/**
 * Host values to device bytes and back: each dtype's storage form, the
 * checks an upload makes, and that decoding never aliases its input.
 */
import { describe, it } from 'fino:test/test';
import { decode, elementAsNumber, encode } from 'internal:tensor/codec';
import { DTYPES, fromBf16Bits, toBf16Bits, toF16Bits } from 'internal:tensor/dtype';

describe('tensor codec', () => {
  it('encodes each dtype in its little-endian storage form', (t) => {
    t.deepEqual([...encode('u8', [1, 255])], [1, 255]);
    t.deepEqual([...encode('bool', [true, 0, 1, false])], [1, 0, 1, 0]);
    t.deepEqual([...encode('i32', [-2])], [0xfe, 0xff, 0xff, 0xff]);
    t.deepEqual([...encode('f16', [1])], [0x00, 0x3c]);
    t.deepEqual([...encode('bf16', [-2])], [0x00, 0xc0]);
    t.deepEqual([...encode('f32', [1])], [0, 0, 0x80, 0x3f]);
    t.deepEqual([...encode('i64', [-1n])], [255, 255, 255, 255, 255, 255, 255, 255]);
    t.deepEqual([...encode('f64', [])], []);
  });

  it('round-trips each dtype through decode', (t) => {
    const samples = {
      f64: [0.1, -0, Infinity, 1e300],
      f32: [Math.fround(0.1), -1, NaN],
      f16: [0.5, -65504, 2 ** -24],
      bf16: [1.5, fromBf16Bits(toBf16Bits(3.14159))],
      i64: [-(2 ** 53) + 1, 0, 2 ** 53 - 1],
      i32: [-2147483648, 2147483647],
      u8: [0, 128, 255],
      bool: [0, 1],
    };
    for (const dtype of DTYPES) {
      const values = samples[dtype];
      const decoded = Array.from(decode(dtype, encode(dtype, values)), Number);
      t.deepEqual(decoded.map(String), values.map(String), dtype);
    }
    const halves = decode('f16', encode('f16', [0.1]));
    t.ok(halves instanceof Float32Array, 'half formats widen to Float32Array');
    t.equal(halves[0], Math.f16round(0.1), 'and round on upload');
    t.equal(
      decode('i64', encode('i64', [2n ** 63n - 1n]))[0],
      2n ** 63n - 1n,
      'i64 keeps every bit',
    );
  });

  it('refuses values the dtype cannot hold, naming the element', (t) => {
    t.throws(() => encode('u8', [1, 256]), /element 1: 256 is outside the u8 range/);
    t.throws(() => encode('i32', [0.5]), /element 0: 0.5 is not an integer/);
    t.throws(() => encode('bool', [2]), /outside the bool range/);
    t.throws(() => encode('f16', [1e5]), /outside the f16 range/);
    t.throws(() => encode('f32', [2n ** 60n]), /not exactly representable as a number/);
    t.throws(() => encode('i64', [2n ** 63n]), /outside the i64 range/);
    t.throws(
      () => encode('i64', [2 ** 53]),
      /outside the i64 range/,
      'an unsafe number is ambiguous',
    );
    t.throws(() => encode('f32', ['1' as unknown as number]), /is not a number/);
    t.doesNotThrow(() => encode('f32', [NaN, -Infinity]));
  });

  it('decodes into memory of its own', (t) => {
    const bytes = encode('f32', [1, 2]);
    const values = decode('f32', bytes);
    bytes.fill(0);
    t.deepEqual([...values], [1, 2]);
    const halves = new Uint8Array(4);
    halves.set(encode('f16', [3, 4]));
    const widened = decode('f16', halves.subarray(2));
    t.deepEqual([...widened], [4], 'a view with an offset decodes from its own start');
    t.throws(() => decode('i32', new Uint8Array(6)), /6 bytes is not a whole number of i32/);
    t.equal(toF16Bits(3), 0x4200);
  });

  it('reads an element as a number only when it is exact', (t) => {
    t.equal(elementAsNumber(decode('i64', encode('i64', [-5n])), 0), -5);
    t.equal(elementAsNumber(new Float32Array([0.5]), 0), 0.5);
    t.throws(
      () => elementAsNumber(decode('i64', encode('i64', [2n ** 60n])), 0),
      /1152921504606846976 cannot be represented exactly as a number/,
    );
  });
});
