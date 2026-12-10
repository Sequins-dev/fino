/**
 * Tests for internal:bytes/float — IEEE-754 f16/bf16/f32/f64 bit conversions,
 * rounding edge cases, and layering independence from internal:tensor/dtype.
 */
import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import {
  BF16_FORMAT,
  fromBf16Bits,
  fromF16Bits,
  fromF32Bits,
  fromF64Bits,
  roundBf16,
  roundBinary,
  toBf16Bits,
  toF16Bits,
  toF32Bits,
  toF64Bits,
} from 'internal:bytes/float';

describe('internal:bytes/float', () => {
  it('converts f16 special values, subnormals, and ties-to-even rounding', (t) => {
    t.equal(toF16Bits(0), 0x0000);
    t.equal(toF16Bits(-0), 0x8000);
    t.ok(Object.is(fromF16Bits(0x8000), -0));
    t.equal(toF16Bits(Infinity), 0x7c00);
    t.equal(toF16Bits(-Infinity), 0xfc00);
    t.equal(fromF16Bits(0x7c00), Infinity);
    t.equal(fromF16Bits(0xfc00), -Infinity);
    t.ok(Number.isNaN(fromF16Bits(toF16Bits(NaN))));

    // Smallest positive f16 subnormal is 2^-24 (0x0001).
    t.equal(toF16Bits(2 ** -24), 0x0001);
    t.equal(fromF16Bits(0x0001), 2 ** -24);
    t.equal(toF16Bits(-(2 ** -24)), 0x8001);
    t.equal(fromF16Bits(0x8001), -(2 ** -24));

    // Largest finite f16 is 65504 (0x7bff); 65520 ties to Inf (overflow).
    t.equal(toF16Bits(65504), 0x7bff);
    t.equal(fromF16Bits(0x7bff), 65504);
    t.equal(toF16Bits(65520), 0x7c00);

    // Ties to even at 1.0 + half-ULP (ULP at 1.0 is 2^-10).
    t.equal(toF16Bits(1 + 2 ** -11), 0x3c00, 'tie rounds down to even');
    t.equal(toF16Bits(1 + 2 ** -10 + 2 ** -11), 0x3c02, 'tie rounds up to even');
  });

  it('converts bf16 special values, subnormals, and direct f64 rounding without double rounding', (t) => {
    t.equal(toBf16Bits(0), 0x0000);
    t.equal(toBf16Bits(-0), 0x8000);
    t.ok(Object.is(fromBf16Bits(0x8000), -0));
    t.equal(toBf16Bits(Infinity), 0x7f80);
    t.equal(toBf16Bits(-Infinity), 0xff80);
    t.equal(fromBf16Bits(0x7f80), Infinity);
    t.equal(fromBf16Bits(0xff80), -Infinity);
    t.equal(toBf16Bits(NaN) & 0x7fc0, 0x7fc0);
    t.ok(Number.isNaN(fromBf16Bits(toBf16Bits(NaN))));

    // Smallest positive bf16 subnormal is 2^-133 (0x0001).
    t.equal(toBf16Bits(2 ** -133), 0x0001);
    t.equal(fromBf16Bits(0x0001), 2 ** -133);

    // Midpoint between 1.0 (0x3f80) and 1 + 2^-7 (0x3f81) is 1 + 2^-8.
    // Slightly below midpoint rounds to 1.0 even though rounding via f32 would tie.
    const justBelowTie = 1 + 2 ** -8 - 2 ** -40;
    t.equal(roundBf16(justBelowTie), 1);
    t.equal(toBf16Bits(justBelowTie), 0x3f80);

    // Exact midpoint rounds to even (0x3f80); next midpoint rounds up to even (0x3f82).
    t.equal(toBf16Bits(1 + 2 ** -8), 0x3f80);
    t.equal(toBf16Bits(1 + 2 ** -7 + 2 ** -8), 0x3f82);

    // Overflow past largest finite bf16 ((2 - 2^-7) * 2^127).
    t.equal(roundBinary(3.4e38, BF16_FORMAT), Infinity);
    t.equal(toBf16Bits(-3.4e38), 0xff80);
  });

  it('converts f32 bit patterns accurately including subnormals and signs', (t) => {
    t.equal(toF32Bits(0), 0x00000000);
    t.equal(toF32Bits(-0), 0x80000000);
    t.ok(Object.is(fromF32Bits(0x80000000), -0));
    t.equal(toF32Bits(1.5), 0x3fc00000);
    t.equal(fromF32Bits(0x3fc00000), 1.5);
    t.equal(toF32Bits(Infinity), 0x7f800000);
    t.equal(toF32Bits(-Infinity), 0xff800000);
    t.equal(fromF32Bits(0x7f800000), Infinity);
    t.equal(fromF32Bits(0xff800000), -Infinity);
    t.ok(Number.isNaN(fromF32Bits(toF32Bits(NaN))));
    // Smallest f32 subnormal: 2^-149
    t.equal(toF32Bits(2 ** -149), 0x00000001);
    t.equal(fromF32Bits(0x00000001), 2 ** -149);
  });

  it('converts f64 bit patterns accurately including subnormals and signs', (t) => {
    t.equal(toF64Bits(0), 0x0000000000000000n);
    t.equal(toF64Bits(-0), 0x8000000000000000n);
    t.ok(Object.is(fromF64Bits(0x8000000000000000n), -0));
    t.equal(toF64Bits(1), 0x3ff0000000000000n);
    t.equal(fromF64Bits(0x3ff0000000000000n), 1);
    t.equal(toF64Bits(-2.5), 0xc004000000000000n);
    t.equal(fromF64Bits(0xc004000000000000n), -2.5);
    t.equal(toF64Bits(Infinity), 0x7ff0000000000000n);
    t.equal(toF64Bits(-Infinity), 0xfff0000000000000n);
    t.equal(fromF64Bits(0x7ff0000000000000n), Infinity);
    t.equal(fromF64Bits(0xfff0000000000000n), -Infinity);
    t.ok(Number.isNaN(fromF64Bits(toF64Bits(NaN))));
    // Smallest f64 subnormal: Number.MIN_VALUE (2^-1074)
    t.equal(toF64Bits(Number.MIN_VALUE), 1n);
    t.equal(fromF64Bits(1n), Number.MIN_VALUE);
  });

  it('removes the internal:format/gguf/quants dependency on internal:tensor/dtype', async (t) => {
    const fs = new DiskFileSystem();
    const source = new TextDecoder().decode(await fs.readFile('js/internal/format/gguf/quants.ts'));
    t.ok(source.includes("from 'internal:bytes/float'"), 'imports internal:bytes/float');
    t.equal(
      source.includes('internal:tensor/dtype'),
      false,
      'does not import internal:tensor/dtype',
    );
  });
});
