/**
 * The oracle's per-element semantics, at the edges C and the GPU dialects
 * leave undefined, and the dtype rules that decide what each operation
 * computes in and produces.
 */
import { describe, it } from 'fino:test/test';
import {
  binaryTypes,
  compareTypes,
  logicalTypes,
  reduceTypes,
  unaryTypes,
  whereTypes,
} from 'internal:tensor/ops';
import {
  applyBinary,
  applyCompare,
  applyLogical,
  applyUnary,
  cPow,
  convert,
  erf,
  roundHalfAway,
} from 'internal:tensor/scalar';

const same = (a: unknown, b: unknown) => Object.is(a, b);

describe('tensor scalar semantics', () => {
  it('rounds half away from zero', (t) => {
    const cases: [number, number][] = [
      [0.5, 1],
      [-0.5, -1],
      [2.5, 3],
      [1.4999999999999998, 1],
      [0.49999999999999994, 0],
      [-0.3, -0],
      [1e300, 1e300],
      [NaN, NaN],
    ];
    const wrong = cases.filter(([x, want]) => !same(roundHalfAway(x), want)).map(([x]) => x);
    t.deepEqual(wrong, []);
  });

  it('raises to a power as C does', (t) => {
    const cases: [number, number, number][] = [
      [NaN, 0, 1],
      [1, NaN, 1],
      [-1, Infinity, 1],
      [-1, -Infinity, 1],
      [-8, 1 / 3, NaN],
      [-2, 3, -8],
      [-2, 2, 4],
      [0, -1, Infinity],
      [-0, -1, -Infinity],
      [-0, -2, Infinity],
      [-0, 3, -0],
      [0, 3, 0],
      [0, NaN, NaN],
      [-Infinity, 3, -Infinity],
      [-Infinity, 0.5, Infinity],
      [-Infinity, -3, -0],
      [-0.5, -Infinity, Infinity],
      [-2, -Infinity, 0],
      [NaN, 1, NaN],
      [2, 0.5, Math.SQRT2],
    ];
    const wrong = cases
      .filter(([a, b, want]) => !same(cPow(a, b), want))
      .map(([a, b]) => `${a}^${b}=${cPow(a, b)}`);
    t.deepEqual(wrong, []);
  });

  it('computes erf to within a few ulps', (t) => {
    const cases: [number, number][] = [
      [0, 0],
      [1e-10, 1.1283791670955126e-10],
      [0.5, 0.5204998778130465],
      [1, 0.8427007929497149],
      [-1.5, -0.9661051464753108],
      [2, 0.9953222650189527],
      [3, 0.9999779095030014],
      [4, 0.9999999845827421],
      [7, 1],
    ];
    const wrong = cases
      .filter(([x, want]) => Math.abs(erf(x) - want) > 2e-15 * Math.max(1, Math.abs(want)))
      .map(([x, want]) => `erf(${x}) = ${erf(x)}, want ${want}`);
    t.deepEqual(wrong, []);
    t.ok(Number.isNaN(erf(NaN)));
  });

  it('keeps the IEEE edges of the guarded functions', (t) => {
    t.ok(same(applyUnary('sqrt', 'f32', -0), -0));
    t.ok(Number.isNaN(applyUnary('sqrt', 'f32', -1) as number));
    t.equal(applyUnary('log', 'f32', 0), -Infinity);
    t.ok(Number.isNaN(applyUnary('log', 'f32', -1) as number));
    t.equal(applyUnary('rsqrt', 'f32', -0), -Infinity);
    t.ok(Number.isNaN(applyUnary('relu', 'f32', NaN) as number), 'relu passes NaN');
    t.ok(same(applyUnary('relu', 'f32', -0), -0));
    t.equal(applyUnary('neg', 'i64', 5n), -5n);
    t.equal(applyUnary('abs', 'i64', -5n), 5n);
    t.throws(() => applyUnary('exp', 'i64', 1n), /exp does not compute in i64/);
  });

  it('propagates NaN through maximum and minimum and orders signed zeros', (t) => {
    t.ok(Number.isNaN(applyBinary('maximum', 'f32', NaN, 1) as number));
    t.ok(Number.isNaN(applyBinary('minimum', 'f32', 1, NaN) as number));
    t.ok(same(applyBinary('maximum', 'f32', -0, 0), 0));
    t.ok(same(applyBinary('maximum', 'f32', 0, -0), 0));
    t.ok(same(applyBinary('minimum', 'f32', 0, -0), -0));
    t.ok(same(applyBinary('minimum', 'f32', -0, 0), -0));
    t.equal(applyBinary('maximum', 'i64', 2n ** 60n, 3n), 2n ** 60n);
  });

  it('multiplies i32 exactly modulo 2^32', (t) => {
    // (2^30 + 1)^2 passes 2^53, where a double product loses the low bits.
    t.equal(applyBinary('mul', 'i32', 2 ** 30 + 1, 2 ** 30 + 1), -2147483647);
    t.equal(
      applyBinary('mul', 'i64', 2n ** 40n, 2n ** 40n),
      2n ** 80n,
      'wrapping happens on store',
    );
  });

  it('compares and combines truth values', (t) => {
    t.equal(applyCompare('ne', NaN, NaN), 1);
    t.equal(applyCompare('eq', NaN, NaN), 0);
    t.equal(applyCompare('le', -0, 0), 1);
    t.equal(applyCompare('lt', 2n ** 60n, 2n ** 60n + 1n), 1);
    t.equal(applyCompare('ge', 3n, 3), 1, 'a scalar compares with an i64');
    t.equal(applyLogical('logicalNot', [NaN]), 0, 'NaN is true');
    t.equal(applyLogical('logicalXor', [2, 0n]), 1);
    t.equal(applyLogical('logicalAnd', [1, -0]), 0);
    t.equal(applyLogical('logicalOr', [0, 0]), 0);
  });

  it('converts between dtypes as a cast does', (t) => {
    const cases: [number | bigint, string, string, number | bigint][] = [
      [NaN, 'f32', 'i32', 0],
      [-0.7, 'f32', 'i32', 0],
      [3e9, 'f32', 'i32', 2147483647],
      [-3e9, 'f64', 'i32', -2147483648],
      [-1, 'f32', 'u8', 0],
      [300.9, 'f32', 'u8', 255],
      [1e30, 'f32', 'i64', 2n ** 63n - 1n],
      [-1e30, 'f32', 'i64', -(2n ** 63n)],
      [NaN, 'f32', 'i64', 0n],
      [300, 'i32', 'u8', 44],
      [-1, 'i32', 'u8', 255],
      [2n ** 40n + 7n, 'i64', 'i32', 7],
      [-1n, 'i64', 'u8', 255],
      [255, 'u8', 'i64', 255n],
      [NaN, 'f32', 'bool', 1],
      [0n, 'i64', 'bool', 0],
      [0.1, 'f64', 'f16', Math.f16round(0.1)],
      [1 + 2 ** -11 + 2 ** -40, 'f64', 'f16', 1 + 2 ** -10],
      // Through a double this would round twice and land on 2^60.
      [2n ** 60n + 2n ** 36n + 1n, 'i64', 'f32', 2 ** 60 + 2 ** 37],
      [2n ** 60n + 2n ** 36n, 'i64', 'f32', 2 ** 60],
      [-(2n ** 60n + 2n ** 36n + 1n), 'i64', 'f32', -(2 ** 60 + 2 ** 37)],
      [2n ** 63n - 1n, 'i64', 'f64', 2 ** 63],
    ];
    const wrong = cases
      .filter(([value, from, to, want]) => !same(convert(value, from as never, to as never), want))
      .map(
        ([value, from, to]) =>
          `${value} ${from}->${to}: ${String(convert(value, from as never, to as never))}`,
      );
    t.deepEqual(wrong, []);
  });
});

describe('tensor operation dtypes', () => {
  it('decides unary types', (t) => {
    t.deepEqual(unaryTypes('exp', 'f16'), { compute: 'f16', out: 'f16' });
    t.deepEqual(unaryTypes('exp', 'i32'), { compute: 'f32', out: 'f32' });
    t.deepEqual(unaryTypes('sqrt', 'bool'), { compute: 'f32', out: 'f32' });
    t.deepEqual(unaryTypes('neg', 'i64'), { compute: 'i64', out: 'i64' });
    t.throws(() => unaryTypes('neg', 'bool'), /neg is not defined for bool/);
    t.throws(() => unaryTypes('nope' as never, 'f32'), /unknown unary operation 'nope'/);
  });

  it('decides binary, comparison, logical, and where types', (t) => {
    t.deepEqual(binaryTypes('add', 'u8', 'i32'), { compute: 'i32', out: 'i32' });
    t.deepEqual(binaryTypes('div', 'i32', 'u8'), { compute: 'f32', out: 'f32' });
    t.deepEqual(binaryTypes('div', 'f16', 'i64'), { compute: 'f16', out: 'f16' });
    t.deepEqual(binaryTypes('pow', 'i32', 'i32'), { compute: 'f32', out: 'f32' });
    t.deepEqual(binaryTypes('maximum', 'bool', 'bool'), { compute: 'bool', out: 'bool' });
    t.deepEqual(binaryTypes('mul', 'f16', 'bf16'), { compute: 'f32', out: 'f32' });
    t.throws(() => binaryTypes('add', 'bool', 'bool'), /add is not defined for bool/);
    t.deepEqual(compareTypes('lt', 'i32', 'f16'), { compute: 'f16', out: 'bool' });
    t.deepEqual(logicalTypes('logicalAnd', ['f32', 'u8']), { compute: 'f32', out: 'bool' });
    t.throws(() => logicalTypes('logicalNot', ['f32', 'f32']), /logicalNot takes 1 operand/);
    t.deepEqual(whereTypes('i32', 'f32'), { compute: 'f32', out: 'f32' });
  });

  it('decides reduction types', (t) => {
    t.deepEqual(reduceTypes('sum', 'bool'), { compute: 'i32', out: 'i32' });
    t.deepEqual(reduceTypes('sum', 'u8'), { compute: 'u8', out: 'u8' });
    t.deepEqual(reduceTypes('mean', 'i64'), { compute: 'f32', out: 'f32' });
    t.deepEqual(reduceTypes('mean', 'bf16'), { compute: 'bf16', out: 'bf16' });
    t.deepEqual(reduceTypes('max', 'bool'), { compute: 'bool', out: 'bool' });
    t.deepEqual(reduceTypes('all', 'f32'), { compute: 'f32', out: 'bool' });
    t.deepEqual(reduceTypes('argmin', 'f64'), { compute: 'f64', out: 'i32' });
    t.throws(() => reduceTypes('median' as never, 'f32'), /unknown reduction 'median'/);
  });
});
