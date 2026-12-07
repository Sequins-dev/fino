/**
 * Elementwise and reduction operations end to end on the reference backend:
 * dtype resolution with weak scalars, broadcasting, NaN,
 * wrapping, rounding once for storage, empty outputs, and the errors that
 * must surface at the call.
 */
import { describe, it } from 'fino:test/test';
import type { DType } from 'internal:tensor/dtype';
import { binary, cast, compare, logical, reduce, unary, where } from 'internal:tensor/dispatch';
import { poolFor } from 'internal:tensor/pool';
import { ReferenceBackend } from 'internal:tensor/reference';
import { fromValues, full, realize, type Tensor } from 'internal:tensor/tensor';
import { FakeBackend } from './fake-backend.ts';

const cpu = new ReferenceBackend();

const make = (values: (number | bigint)[], shape: number[], dtype: DType) =>
  fromValues(cpu, values, shape, dtype);

/** Elements as strings, so NaN, -0, and bigints compare plainly. */
async function read(tensor: Tensor): Promise<string[]> {
  const data: ArrayLike<number | bigint> = await tensor.data();
  return Array.from(data, (value) => (Object.is(value, -0) ? '-0' : String(value)));
}

async function expect(
  t: { deepEqual(a: unknown, b: unknown, msg?: string): void },
  tensor: Tensor,
  dtype: DType,
  shape: number[],
  values: (number | bigint | string)[],
) {
  t.deepEqual(
    { dtype: tensor.dtype, shape: [...tensor.shape], values: await read(tensor) },
    { dtype, shape, values: values.map(String) },
  );
  tensor.dispose();
}

describe('tensor elementwise operations', () => {
  it('applies unary operations with their IEEE edges', async (t) => {
    using x = make([-1, -0, 0, 4, NaN], [5], 'f32');
    await expect(t, unary('sqrt', x), 'f32', [5], [NaN, '-0', 0, 2, NaN]);
    await expect(
      t,
      unary('log', x),
      'f32',
      [5],
      [NaN, -Infinity, -Infinity, Math.fround(Math.log(4)), NaN],
    );
    await expect(t, unary('relu', x), 'f32', [5], [0, '-0', 0, 4, NaN]);
    await expect(t, unary('round', make([2.5, -2.5, 0.5], [3], 'f32')), 'f32', [3], [3, -3, 1]);
  });

  it('computes float-only operations on integers in f32', async (t) => {
    using x = make([0, 1], [2], 'i32');
    await expect(t, unary('exp', x), 'f32', [2], [1, Math.fround(Math.E)]);
    using flags = make([0, 1], [2], 'bool');
    await expect(
      t,
      unary('sigmoid', flags),
      'f32',
      [2],
      [0.5, Math.fround(1 / (1 + Math.exp(-1)))],
    );
    t.throws(() => unary('neg', flags), /neg is not defined for bool/);
    using smallest = make([-2147483648], [1], 'i32');
    await expect(t, unary('neg', smallest), 'i32', [1], [-2147483648]);
  });

  it('broadcasts operands against each other', async (t) => {
    using column = make([1, 2], [2, 1], 'f32');
    using row = make([10, 20, 30], [3], 'f32');
    await expect(t, binary('add', column, row), 'f32', [2, 3], [11, 21, 31, 12, 22, 32]);
    using empty = make([], [0, 3], 'f32');
    await expect(t, binary('mul', empty, row), 'f32', [0, 3], []);
    t.throws(
      () => binary('add', make([1, 2], [2], 'f32'), row),
      /cannot broadcast \[2\] with \[3\]: axis 0 of the result has sizes 2 and 3/,
    );
  });

  it('lets a scalar adopt the tensor dtype unless it must widen', async (t) => {
    using ints = make([1, 2], [2], 'i32');
    await expect(t, binary('add', ints, 2), 'i32', [2], [3, 4]);
    await expect(t, binary('add', ints, 2.5), 'f32', [2], [3.5, 4.5]);
    await expect(t, binary('sub', 10, ints), 'i32', [2], [9, 8]);
    using halves = make([1.5], [1], 'f16');
    await expect(t, binary('mul', halves, 1e-3), 'f16', [1], [Math.f16round(1.5e-3)]);
    using flags = make([1, 0], [2], 'bool');
    await expect(t, binary('add', flags, 1), 'i32', [2], [2, 1]);
    using bytes = make([1], [1], 'u8');
    t.throws(() => binary('add', bytes, 300), /300 is outside the u8 range/);
    t.throws(() => binary('add', halves, 1e6), /outside the f16 range/);
    t.throws(() => binary('add', 1 as never, 2 as never), /add needs at least one tensor operand/);
    t.throws(() => binary('add', ints, '2' as never), /takes tensors and numbers, not string/);
  });

  it('divides integers in f32 and raises to powers as C does', async (t) => {
    using a = make([7, -7, 0], [3], 'i32');
    await expect(t, binary('div', a, 2), 'f32', [3], [3.5, -3.5, 0]);
    await expect(t, binary('div', a, 0), 'f32', [3], [Infinity, -Infinity, NaN]);
    using bases = make([-8, -2, 0], [3], 'f32');
    using powers = make([1 / 3, 3, -1], [3], 'f32');
    await expect(t, binary('pow', bases, powers), 'f32', [3], [NaN, -8, Infinity]);
  });

  it('wraps integer arithmetic and keeps i64 exact', async (t) => {
    using top = make([2147483647, 2 ** 30 + 1], [2], 'i32');
    await expect(t, binary('add', top, 1), 'i32', [2], [-2147483648, 2 ** 30 + 2]);
    await expect(t, binary('mul', top, top), 'i32', [2], [1, -2147483647]);
    using bytes = make([200], [1], 'u8');
    await expect(t, binary('add', bytes, bytes), 'u8', [1], [144]);
    using wide = make([2n ** 62n], [1], 'i64');
    await expect(t, binary('add', wide, wide), 'i64', [1], [-(2n ** 63n)]);
    await expect(t, binary('add', wide, 1), 'i64', [1], [2n ** 62n + 1n]);
  });

  it('rounds half-precision results to nearest, ties to even, on store', async (t) => {
    using a = make([1, 1 + 2 ** -10], [2], 'f16');
    // Half an f16 ulp at one: both sums are ties and go to the even neighbour.
    await expect(t, binary('add', a, 2 ** -11), 'f16', [2], [1, 1 + 2 ** -9]);
    using brains = make([1, 3], [2], 'bf16');
    await expect(t, binary('div', brains, 3), 'bf16', [2], [0.333984375, 1]);
  });

  it('compares and combines into bool', async (t) => {
    using a = make([1, NaN, 3], [3], 'f32');
    using b = make([1, 0, 2], [3], 'i32');
    await expect(t, compare('eq', a, b), 'bool', [3], [1, 0, 0]);
    await expect(t, compare('ne', a, a), 'bool', [3], [0, 1, 0]);
    await expect(t, compare('gt', a, 2), 'bool', [3], [0, 0, 1]);
    await expect(t, logical('logicalNot', a), 'bool', [3], [0, 0, 0]);
    await expect(t, logical('logicalXor', a, make([0, 0, 1], [3], 'u8')), 'bool', [3], [1, 1, 0]);
  });

  it('chooses between broadcast operands with where', async (t) => {
    using mask = make([1, 0], [2, 1], 'bool');
    using a = make([1, 2, 3], [3], 'i32');
    await expect(t, where(mask, a, 0), 'i32', [2, 3], [1, 2, 3, 0, 0, 0]);
    await expect(t, where(mask, a, 0.5), 'f32', [2, 3], [1, 2, 3, 0.5, 0.5, 0.5]);
    await expect(t, where(make([NaN], [1], 'f32'), 1, 2), 'f32', [1], [1]);
  });

  it('casts with saturation, wrapping, and single rounding', async (t) => {
    using floats = make([NaN, -0.7, 3e9, -1, 300.9], [5], 'f32');
    await expect(t, cast(floats, 'i32'), 'i32', [5], [0, 0, 2147483647, -1, 300]);
    await expect(t, cast(floats, 'u8'), 'u8', [5], [0, 0, 255, 0, 255]);
    await expect(t, cast(floats, 'bool'), 'bool', [5], [1, 1, 1, 1, 1]);
    using ints = make([300, -1], [2], 'i32');
    await expect(t, cast(ints, 'u8'), 'u8', [2], [44, 255]);
    using wide = make([2n ** 60n + 2n ** 36n + 1n], [1], 'i64');
    await expect(t, cast(wide, 'f32'), 'f32', [1], [2 ** 60 + 2 ** 37]);
    await expect(t, cast(make([0.1], [1], 'f64'), 'f16'), 'f16', [1], [Math.f16round(0.1)]);
  });

  it('refuses operands that are disposed or on different devices', (t) => {
    const a = make([1], [1], 'f32');
    a.dispose();
    t.throws(() => unary('exp', a), /was disposed and cannot be used/);
    using here = make([1], [1], 'f32');
    using there = fromValues(new ReferenceBackend(1), [1], [1], 'f32');
    t.throws(
      () => binary('add', here, there),
      /add operands are on cpu:0 and cpu:1; move one first/,
    );
  });

  it('launches nothing for an empty output and returns the pool to baseline', async (t) => {
    const fake = new FakeBackend();
    using none = fromValues(fake, [], [0, 2], 'f32');
    using two = fromValues(fake, [1, 2], [2], 'f32');
    using sum = binary('add', none, two);
    t.deepEqual(sum.shape, [0, 2]);
    await realize(none, two);
    fake.log.length = 0;
    await realize(sum);
    t.notOk(fake.log.some((entry) => entry.startsWith('elementwise')));
    using sum2 = binary('add', two, two);
    await realize(sum2);
    t.ok(fake.log.some((entry) => entry.startsWith('elementwise add')));

    const pool = poolFor(cpu);
    const baseline = pool.stats().live;
    const a = make([1, 2, 3], [3], 'f32');
    using product = binary('mul', unary('exp', a), compare('lt', a, 2));
    await realize(product);
    t.equal(pool.stats().live, baseline + 1, 'only the result is held');
    product.dispose();
    t.equal(pool.stats().live, baseline);
  });
});

describe('tensor reductions', () => {
  it('reduces over chosen axes, keeping them when asked', async (t) => {
    using x = make([1, 2, 3, 4, 5, 6], [2, 3], 'f32');
    await expect(t, reduce('sum', x), 'f32', [], [21]);
    await expect(t, reduce('sum', x, { axes: 0 }), 'f32', [3], [5, 7, 9]);
    await expect(t, reduce('max', x, { axes: 0, keep: false }), 'f32', [3], [4, 5, 6]);
    await expect(t, reduce('sum', x, { axes: -1, keep: true }), 'f32', [2, 1], [6, 15]);
    await expect(t, reduce('mean', x, { axes: [0, 1], keep: true }), 'f32', [1, 1], [3.5]);
    await expect(t, reduce('prod', x, { axes: 1 }), 'f32', [2], [6, 120]);
    t.throws(() => reduce('sum', x, { axes: [1, -1] }), /axis 1 is repeated/);
    t.throws(() => reduce('sum', x, { axes: 2 }), /axis 2 is out of range/);
  });

  it('keeps infinities through a compensated sum', async (t) => {
    using x = make([Infinity, 1, -1, 2, -Infinity, 1, Infinity, -Infinity], [4, 2], 'f64');
    await expect(t, reduce('sum', x, { axes: 1 }), 'f64', [4], [Infinity, 1, -Infinity, NaN]);
    await expect(t, reduce('mean', x, { axes: 1 }), 'f64', [4], [Infinity, 0.5, -Infinity, NaN]);
    using huge = make([1.7e308, 1.7e308], [2], 'f64');
    await expect(t, reduce('sum', huge), 'f64', [], [Infinity]);
  });

  it('types reductions of integers and bool', async (t) => {
    using flags = make([1, 1, 0, 1], [4], 'bool');
    await expect(t, reduce('sum', flags), 'i32', [], [3]);
    await expect(t, reduce('any', flags), 'bool', [], [1]);
    await expect(t, reduce('all', flags), 'bool', [], [0]);
    using ints = make([1, 2], [2], 'i32');
    await expect(t, reduce('mean', ints), 'f32', [], [1.5]);
    using big = make([2147483647, 1], [2], 'i32');
    await expect(t, reduce('sum', big), 'i32', [], [-2147483648]);
    using wide = make([2n ** 62n, 2n ** 62n - 1n, -(2n ** 62n)], [3], 'i64');
    await expect(t, reduce('sum', wide), 'i64', [], [2n ** 62n - 1n]);
  });

  it('propagates NaN through max and min and lets it win argmax', async (t) => {
    using x = make([1, NaN, 3, NaN], [4], 'f32');
    await expect(t, reduce('max', x), 'f32', [], [NaN]);
    await expect(t, reduce('min', x), 'f32', [], [NaN]);
    await expect(t, reduce('argmax', x), 'i32', [], [1]);
    await expect(t, reduce('argmin', x), 'i32', [], [1]);
    using ties = make([5, 1, 5, 1], [2, 2], 'i32');
    await expect(t, reduce('argmax', ties, { axes: 1 }), 'i32', [2], [0, 0]);
    await expect(t, reduce('argmin', ties), 'i32', [], [1]);
    using cube = make([0, 9, 2, 3, 4, 5, 6, 7], [2, 2, 2], 'f32');
    await expect(t, reduce('argmax', cube, { axes: [1, 2] }), 'i32', [2], [1, 3]);
  });

  it('accumulates half precision in f64 and rounds once', async (t) => {
    // In f16 arithmetic the running sum would stop at 2048, where adding one
    // no longer changes it.
    using ones = full(cpu, [4096], 1, 'f16');
    await expect(t, reduce('sum', ones), 'f16', [], [4096]);
    using many = full(cpu, [10, 1000], 0.1, 'f32');
    // The exact sum of a thousand f32 0.1s, rounded once; an f32 running sum
    // drifts several ulps away from it.
    const want = Math.fround(1000 * Math.fround(0.1));
    await expect(t, reduce('sum', many, { axes: 1 }), 'f32', [10], Array(10).fill(want));
  });

  it('defines reductions over empty axes', async (t) => {
    using none = make([], [2, 0], 'f32');
    await expect(t, reduce('sum', none, { axes: 1 }), 'f32', [2], [0, 0]);
    await expect(t, reduce('prod', none, { axes: 1 }), 'f32', [2], [1, 1]);
    await expect(t, reduce('mean', none, { axes: 1 }), 'f32', [2], [NaN, NaN]);
    await expect(t, reduce('any', none, { axes: 1 }), 'bool', [2], [0, 0]);
    await expect(t, reduce('all', none, { axes: 1 }), 'bool', [2], [1, 1]);
    t.throws(
      () => reduce('max', none, { axes: 1 }),
      /max of \[2, 0\] over an empty axis has no result/,
    );
    t.throws(() => reduce('argmin', none), /over an empty axis/);
    await expect(t, reduce('max', none, { axes: 0 }), 'f32', [0], []);
  });

  it('reduces rank 0', async (t) => {
    using scalar = make([7], [], 'f32');
    await expect(t, reduce('sum', scalar), 'f32', [], [7]);
    await expect(t, reduce('argmax', scalar), 'i32', [], [0]);
  });
});
