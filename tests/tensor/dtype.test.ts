/**
 * Tensor dtypes: the fixed tables, the promotion lattice, weak scalars, and
 * storage rounding for the 16-bit floats.
 *
 * Half-precision rounding is checked three ways: pinned bit patterns at the
 * edges (ties, subnormals, overflow, values two roundings in a row get
 * wrong), round trips over every 16-bit pattern, and agreement with an
 * independent conversion over sweeps of values.
 */
import { describe, it } from 'fino:test/test';
import {
  DTYPES,
  INDEX_DTYPE,
  MASK_DTYPE,
  checkDType,
  checkScalar,
  divideDType,
  dtypeInfo,
  fromBf16Bits,
  fromF16Bits,
  hostArray,
  hostView,
  isDType,
  isFloat,
  isIntegral,
  meanDType,
  promote,
  promoteAll,
  rangeOf,
  roundBf16,
  roundBinary,
  roundToDType,
  scalarDType,
  toBf16Bits,
  toF16Bits,
  toleranceFor,
  withinTolerance,
  type DType,
} from 'internal:tensor/dtype';

/** A deterministic stream of doubles spread over many binades, including subnormal halves. */
function sweep(count: number, seed: number, minExponent: number, maxExponent: number): number[] {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  return Array.from({ length: count }, () => {
    const exponent = Math.floor(minExponent + next() * (maxExponent - minExponent));
    const sign = next() < 0.5 ? -1 : 1;
    return sign * (1 + next()) * 2 ** exponent;
  });
}

const f32Bits = (value: number) => {
  const view = new DataView(new ArrayBuffer(4));
  view.setFloat32(0, value);
  return view.getUint32(0);
};

/** The usual bf16 conversion, correct only for values that are already exactly f32. */
function bf16FromF32Bits(value: number): number {
  const bits = f32Bits(value);
  return ((bits + 0x7fff + ((bits >>> 16) & 1)) >>> 16) & 0xffff;
}

const hex = (bits: number) => `0x${bits.toString(16).padStart(4, '0')}`;

describe('tensor dtype tables', () => {
  it('describes each dtype by its storage', (t) => {
    const expected: Record<DType, [number, string, string | null]> = {
      bool: [1, 'Uint8Array', 'bool'],
      u8: [1, 'Uint8Array', 'u8'],
      i32: [4, 'Int32Array', 'i32'],
      i64: [8, 'BigInt64Array', null],
      f16: [2, 'Uint16Array', 'f16'],
      bf16: [2, 'Uint16Array', 'bf16'],
      f32: [4, 'Float32Array', 'f32'],
      f64: [8, 'Float64Array', null],
    };
    for (const dtype of DTYPES) {
      const info = dtypeInfo(dtype);
      const [bytes, host, kernel] = expected[dtype];
      t.deepEqual(
        [info.name, info.bytes, info.host.name, info.kernel],
        [dtype, bytes, host, kernel],
      );
      t.equal(info.host.BYTES_PER_ELEMENT, bytes, `${dtype} elements fill their host slots`);
      t.ok(Object.isFrozen(info));
    }
    t.deepEqual(DTYPES.filter(isFloat), ['f16', 'bf16', 'f32', 'f64']);
    t.deepEqual(DTYPES.filter(isIntegral), ['bool', 'u8', 'i32', 'i64']);
    t.ok(Object.isFrozen(DTYPES));
  });

  it('accepts only dtype names', (t) => {
    t.ok(DTYPES.every(isDType));
    for (const value of ['float32', 'F32', 'toString', '__proto__', '', 32, null, undefined]) {
      t.notOk(isDType(value), String(value));
    }
    t.equal(checkDType('bf16'), 'bf16');
    t.throws(() => checkDType('float32'), /'float32' is not a dtype; expected one of bool, u8/);
    t.throws(() => checkDType(undefined), TypeError);
    t.throws(() => isFloat('half' as DType), /'half' is not a dtype/);
  });

  it('allocates host arrays and views', (t) => {
    const halves = hostArray('bf16', 3);
    t.ok(halves instanceof Uint16Array);
    t.equal(halves.length, 3);
    t.ok(hostArray('i64', 2) instanceof BigInt64Array);
    t.equal(hostView('f32', new ArrayBuffer(12)).length, 3);
    t.throws(() => hostView('f64', new ArrayBuffer(12)), /12 bytes is not a whole number of f64/);
    t.throws(() => hostArray('u8', -1), /invalid host array length -1/);
    t.throws(() => hostArray('u8', 1.5), /invalid host array length/);
  });

  it('fixes the result dtypes the contract names', (t) => {
    t.equal(MASK_DTYPE, 'bool');
    t.equal(INDEX_DTYPE, 'i32');
    t.deepEqual(DTYPES.map(divideDType), ['f32', 'f32', 'f32', 'f32', 'f16', 'bf16', 'f32', 'f64']);
    t.deepEqual(DTYPES.map(meanDType), ['f32', 'f32', 'f32', 'f32', 'f16', 'bf16', 'f32', 'f64']);
  });
});

describe('tensor dtype promotion', () => {
  it('follows the lattice for every pair', (t) => {
    // Rows and columns in DTYPES order: bool, u8, i32, i64, f16, bf16, f32, f64.
    const table = [
      'bool u8   i32  i64  f16  bf16 f32  f64',
      'u8   u8   i32  i64  f16  bf16 f32  f64',
      'i32  i32  i32  i64  f16  bf16 f32  f64',
      'i64  i64  i64  i64  f16  bf16 f32  f64',
      'f16  f16  f16  f16  f16  f32  f32  f64',
      'bf16 bf16 bf16 bf16 f32  bf16 f32  f64',
      'f32  f32  f32  f32  f32  f32  f32  f64',
      'f64  f64  f64  f64  f64  f64  f64  f64',
    ].map((row) => row.split(/\s+/));
    const wrong: string[] = [];
    DTYPES.forEach((a, i) =>
      DTYPES.forEach((b, j) => {
        if (promote(a, b) !== table[i]![j]) wrong.push(`${a}+${b}=${promote(a, b)}`);
      }),
    );
    t.deepEqual(wrong, []);
  });

  it('is commutative and associative, so folding order does not matter', (t) => {
    const wrong: string[] = [];
    for (const a of DTYPES) {
      for (const b of DTYPES) {
        if (promote(a, b) !== promote(b, a)) wrong.push(`${a},${b} commute`);
        for (const c of DTYPES) {
          if (promote(promote(a, b), c) !== promote(a, promote(b, c))) {
            wrong.push(`${a},${b},${c} associate`);
          }
        }
      }
    }
    t.deepEqual(wrong, []);
    t.equal(
      promoteAll(['u8', 'f16', 'bf16']),
      'f32',
      'the half formats meet at f32 in any position',
    );
    t.equal(promoteAll(['i64', 'bool', 'u8']), 'i64');
    t.equal(promoteAll(['bf16']), 'bf16');
    t.throws(() => promoteAll([]), /at least one dtype/);
  });
});

describe('tensor weak scalars', () => {
  it('adopts the tensor dtype unless a fraction meets an integer', (t) => {
    const cases: [DType, number, DType][] = [
      ['f16', 2, 'f16'],
      ['bf16', 0.1, 'bf16'],
      ['f64', 1e300, 'f64'],
      ['i32', 7, 'i32'],
      ['i32', 2.5, 'f32'],
      ['u8', 255, 'u8'],
      ['u8', -0.5, 'f32'],
      ['i64', -9007199254740991, 'i64'],
      ['bool', 1, 'i32'],
      ['bool', 2, 'i32'],
      ['bool', 0.5, 'f32'],
      ['i32', NaN, 'f32'],
      ['u8', Infinity, 'f32'],
      ['f16', -Infinity, 'f16'],
      ['f16', 65504, 'f16'],
    ];
    for (const [dtype, value, result] of cases)
      t.equal(scalarDType(dtype, value), result, `${dtype} with ${value}`);
  });

  it('throws when the scalar does not fit the result', (t) => {
    t.throws(() => scalarDType('u8', 256), /256 is outside the u8 range 0 to 255/);
    t.throws(() => scalarDType('u8', -1), /outside the u8 range/);
    t.throws(() => scalarDType('i32', 2 ** 31), /outside the i32 range/);
    t.throws(() => scalarDType('bool', 2 ** 31), /outside the i32 range/);
    t.throws(() => scalarDType('i64', 2 ** 53), /outside the i64 range/);
    t.throws(() => scalarDType('f16', 65520), /outside the f16 range/);
    t.throws(
      () => scalarDType('i32', 1e39),
      /outside the i32 range/,
      'an integer too big for f32 is checked against the tensor dtype',
    );
    t.throws(() => scalarDType('bf16', 3.4e38), /outside the bf16 range/);
    t.throws(() => scalarDType('f32', 1e39), /outside the f32 range/);
    t.throws(() => checkScalar('i32', 1.5), /1.5 is not an integer, so i32 cannot hold it/);
    t.throws(() => checkScalar('f32', '1' as unknown as number), TypeError);
    t.doesNotThrow(() => checkScalar('f32', NaN));
    t.deepEqual(rangeOf('bf16'), { min: fromBf16Bits(0xff7f), max: fromBf16Bits(0x7f7f) });
    t.equal(rangeOf('f16').max, fromF16Bits(0x7bff));
  });
});

describe('tensor half-precision rounding', () => {
  it('rounds edge values to the right f16 bits', (t) => {
    const cases: [number, number][] = [
      [1, 0x3c00],
      [-0, 0x8000],
      [65504, 0x7bff],
      [65519.99, 0x7bff],
      [65520, 0x7c00],
      [Infinity, 0x7c00],
      [2 ** -24, 0x0001],
      [2 ** -25, 0x0000],
      [2 ** -25 * 1.5, 0x0001],
      [3 * 2 ** -25, 0x0002],
      [2 ** -14, 0x0400],
      [1 + 2 ** -11, 0x3c00],
      [1 + 3 * 2 ** -11, 0x3c02],
      // As f32 this is exactly the tie 1 + 2^-11, which rounds down to even;
      // rounding the double directly correctly goes up.
      [1 + 2 ** -11 + 2 ** -40, 0x3c01],
    ];
    const wrong = cases
      .filter(([value, bits]) => toF16Bits(value) !== bits)
      .map(([value, bits]) => `${value}: ${hex(toF16Bits(value))} not ${hex(bits)}`);
    t.deepEqual(wrong, []);
    t.equal(toF16Bits(NaN) & 0x7fff, 0x7e00, 'NaN is a quiet NaN');
  });

  it('rounds edge values to the right bf16 bits', (t) => {
    const largest = fromBf16Bits(0x7f7f);
    const halfUlp = 2 ** (127 - 8);
    const cases: [number, number][] = [
      [1, 0x3f80],
      [-0, 0x8000],
      [-2, 0xc000],
      [1 + 2 ** -8, 0x3f80],
      [1 + 3 * 2 ** -8, 0x3f82],
      // f32 cannot hold the 2^-30 nudge, which leaves a tie that rounds down.
      [1 + 2 ** -8 + 2 ** -30, 0x3f81],
      [largest, 0x7f7f],
      [largest + halfUlp / 2, 0x7f7f],
      [largest + halfUlp, 0x7f80],
      [-Infinity, 0xff80],
      [2 ** -126, 0x0080],
      [2 ** -133, 0x0001],
      [2 ** -134, 0x0000],
      [2 ** -134 * 1.5, 0x0001],
      [3 * 2 ** -134, 0x0002],
      [2 ** -1074, 0x0000],
    ];
    const wrong = cases
      .filter(([value, bits]) => toBf16Bits(value) !== bits)
      .map(([value, bits]) => `${value}: ${hex(toBf16Bits(value))} not ${hex(bits)}`);
    t.deepEqual(wrong, []);
    t.equal(toBf16Bits(NaN) & 0x7fff, 0x7fc0, 'NaN is a quiet NaN');
    t.ok(Number.isNaN(fromBf16Bits(0x7f81)), 'a signalling pattern still decodes as NaN');
    t.ok(Object.is(roundBf16(-1e-50), -0), 'an underflow keeps its sign');
  });

  it('round-trips every non-NaN 16-bit pattern', (t) => {
    const wrong: string[] = [];
    for (let bits = 0; bits < 0x10000; bits++) {
      const half = fromF16Bits(bits);
      if (!Number.isNaN(half) && toF16Bits(half) !== bits) wrong.push(`f16 ${hex(bits)}`);
      const brain = fromBf16Bits(bits);
      if (Number.isNaN(brain)) continue;
      if (toBf16Bits(brain) !== bits) wrong.push(`bf16 ${hex(bits)}`);
      if (!Object.is(roundBf16(brain), brain)) wrong.push(`bf16 ${hex(bits)} is not a fixed point`);
    }
    t.deepEqual(wrong.slice(0, 10), []);
  });

  it('agrees with independent conversions across the range', (t) => {
    const f16Format = { mantissa: 10, minExponent: -14, maxExponent: 15 };
    const wrong: string[] = [];
    for (const value of sweep(20000, 7, -27, 17)) {
      if (!Object.is(roundBinary(value, f16Format), Math.f16round(value)))
        wrong.push(`f16 ${value}`);
    }
    // Values exactly representable in f32 round once either way.
    for (const value of sweep(20000, 11, -136, 128).map(Math.fround)) {
      if (toBf16Bits(value) !== bf16FromF32Bits(value)) wrong.push(`bf16 ${value}`);
    }
    t.deepEqual(wrong.slice(0, 10), []);
  });

  it('rounds and wraps values on store', (t) => {
    t.equal(roundToDType('f64', 0.1), 0.1);
    t.equal(roundToDType('f32', 0.1), Math.fround(0.1));
    t.equal(roundToDType('f16', 0.1), fromF16Bits(toF16Bits(0.1)));
    t.equal(roundToDType('bf16', 0.1), fromBf16Bits(toBf16Bits(0.1)));
    t.equal(roundToDType('i32', 2 ** 31), -(2 ** 31));
    t.equal(roundToDType('i32', -1), -1);
    t.equal(roundToDType('u8', 256), 0);
    t.equal(roundToDType('u8', -1), 255);
    t.equal(roundToDType('i64', 2 ** 63), -(2 ** 63));
    t.equal(roundToDType('i64', -5), -5);
    t.equal(roundToDType('bool', NaN), 1);
    t.equal(roundToDType('bool', -0), 0);
    t.equal(roundToDType('bool', 3), 1);
    t.throws(() => roundToDType('i32', 1.5), /1.5 is not an integer, so i32 cannot store it/);
    t.throws(() => roundToDType('u8', NaN), /not an integer/);
  });
});

describe('tensor accuracy tolerances', () => {
  it('pins the per-dtype tolerances and scales atol by sqrt(length)', (t) => {
    t.deepEqual(toleranceFor('f64'), { rtol: 1e-12, atol: 1e-15 });
    t.deepEqual(toleranceFor('f32'), { rtol: 1e-5, atol: 1e-7 });
    t.deepEqual(toleranceFor('f16'), { rtol: 1e-2, atol: 1e-4 });
    t.deepEqual(toleranceFor('bf16'), { rtol: 8e-2, atol: 1e-3 });
    t.deepEqual(toleranceFor('f32', 400), { rtol: 1e-5, atol: 2e-6 });
    t.deepEqual(
      toleranceFor('f32', 0),
      toleranceFor('f32'),
      'an empty reduction is held to the base tolerance',
    );
    for (const dtype of ['i64', 'i32', 'u8', 'bool'] as const) {
      t.deepEqual(toleranceFor(dtype, 1000), { rtol: 0, atol: 0 });
    }
    t.throws(() => toleranceFor('f32', -1), /invalid reduction length -1/);
  });

  it('compares within tolerance and never forgives NaN or infinity', (t) => {
    const f32 = toleranceFor('f32');
    t.ok(withinTolerance(1.000009, 1, f32));
    t.notOk(withinTolerance(1.00002, 1, f32));
    t.ok(withinTolerance(5e-8, 0, f32), 'atol covers results near zero');
    t.notOk(withinTolerance(2e-7, 0, f32));
    t.ok(withinTolerance(NaN, NaN, f32));
    t.notOk(withinTolerance(0, NaN, f32));
    t.notOk(withinTolerance(NaN, 0, f32));
    t.ok(withinTolerance(Infinity, Infinity, f32));
    t.notOk(withinTolerance(-Infinity, Infinity, f32));
    t.notOk(withinTolerance(3.4e38, Infinity, f32));
    t.notOk(withinTolerance(Infinity, 3.4e38, f32));
    t.ok(withinTolerance(3, 3, toleranceFor('i32')));
    t.notOk(withinTolerance(4, 3, toleranceFor('i32')));
  });
});
