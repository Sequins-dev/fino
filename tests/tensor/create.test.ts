/**
 * Tensor creation: synchronous and lazy, with PyTorch's argument forms and
 * this engine's default dtypes, and every value checked against its dtype
 * at the call that made it.
 */
import { describe, it } from 'fino:test/test';
import {
  arange,
  backendFor,
  device,
  devices,
  fromBytes,
  full,
  fullLike,
  linspace,
  ones,
  onesLike,
  tensor,
  zeros,
  zerosLike,
} from 'internal:tensor/create';
import { poolFor } from 'internal:tensor/pool';
import { defaultRegistry } from 'internal:tensor/registry';
import type { Tensor } from 'internal:tensor/tensor';

const values = async (t: Tensor) => Array.from(await t.data(), Number);

describe('tensor creation: devices', () => {
  it('always has the reference CPU device, which auto resolves to', async (t) => {
    t.ok(defaultRegistry.types().includes('cpu'), 'the CPU provider is registered at import');
    t.deepEqual(await device(), { type: 'cpu', index: 0 });
    t.deepEqual(await device('cpu:0'), { type: 'cpu', index: 0 });
    t.deepEqual(
      (await devices()).filter((d) => d.type === 'cpu'),
      [{ type: 'cpu', index: 0 }],
    );
    t.equal(backendFor('cpu'), backendFor(), 'sync and async resolution agree');
  });

  it('refuses unknown devices synchronously', (t) => {
    t.throws(() => zeros([2], { device: 'nope' }), /no tensor backend serves device type 'nope'/);
    t.throws(() => zeros([2], { device: 'cpu:3' }), /device cpu:3 is not available/);
  });

  it('allocates nothing until realized', async (t) => {
    const pool = poolFor(backendFor());
    const before = pool.stats().misses + pool.stats().hits;
    const x = tensor([1, 2, 3]);
    const y = zeros([4]);
    const z = arange(5);
    t.equal(pool.stats().misses + pool.stats().hits, before, 'creation took no buffer');
    t.notOk(x.realized || y.realized || z.realized, 'nothing is realized');
    t.deepEqual(await values(z), [0, 1, 2, 3, 4]);
    t.ok(z.realized, 'reading back realized it');
    x.dispose();
    y.dispose();
    z.dispose();
  });
});

describe('tensor creation: tensor()', () => {
  it('reads nested arrays in row-major order', async (t) => {
    const x = tensor([
      [1, 2, 3],
      [4, 5, 6],
    ]);
    t.deepEqual(x.shape, [2, 3]);
    t.deepEqual(await values(x), [1, 2, 3, 4, 5, 6]);
    const scalar = tensor(7.5);
    t.deepEqual(scalar.shape, [], 'a bare value is rank 0');
    t.equal(await scalar.item(), 7.5);
    t.deepEqual(tensor([[], []]).shape, [2, 0], 'an empty axis is a size');
  });

  it('defaults the dtype by what the values hold', (t) => {
    t.equal(tensor([true, false]).dtype, 'bool');
    t.equal(tensor([1, 2]).dtype, 'i32');
    t.equal(tensor([1, 2.5]).dtype, 'f32');
    t.equal(tensor([1n, 2n]).dtype, 'i64');
    t.equal(tensor([true, 2]).dtype, 'i32', 'booleans with integers count as integers');
    t.equal(tensor([]).dtype, 'f32', 'no values default to f32, as in PyTorch');
    t.equal(tensor(3).dtype, 'i32');
  });

  it('takes a typed array as rank 1 in its own dtype', async (t) => {
    t.equal(tensor(new Float64Array([1, 2])).dtype, 'f64');
    t.equal(tensor(new Float32Array([1, 2])).dtype, 'f32');
    t.equal(tensor(new Int32Array([1, 2])).dtype, 'i32');
    t.equal(tensor(new Uint8Array([1, 2])).dtype, 'u8');
    t.equal(tensor(new BigInt64Array([1n])).dtype, 'i64');
    t.deepEqual(tensor(new Float32Array(3)).shape, [3]);
    t.throws(
      () => tensor(new Uint16Array(2)),
      /Uint16Array has no default dtype; pass options.dtype/,
    );
    const half = tensor(new Uint16Array([1, 2]), { dtype: 'f16' });
    t.deepEqual(await values(half), [1, 2], 'with a dtype, typed array elements are values');
  });

  it('converts to an explicit dtype only when every value fits exactly', async (t) => {
    const x = tensor([1, 2], { dtype: 'f64' });
    t.equal(x.dtype, 'f64');
    t.deepEqual(await values(tensor([0.1], { dtype: 'f16' })), [0.0999755859375], 'rounded once');
    t.throws(() => tensor([1.5], { dtype: 'i32' }), /element 0: 1.5 is not an integer/);
    t.throws(() => tensor([256], { dtype: 'u8' }), /element 0: 256 is outside the u8 range/);
    t.throws(() => tensor([1], { dtype: 'f8' as never }), /f8/);
  });

  it('refuses ragged nesting', (t) => {
    t.throws(() => tensor([[1, 2], [3]]), /not rectangular: axis 1 should hold 2/);
    t.throws(() => tensor([[1, 2], 3] as never), /not rectangular/);
    t.throws(() => tensor([1, [2]] as never), /deeper than shape \[2\]/);
  });
});

describe('tensor creation: fills', () => {
  it('fills with a value, defaulting the dtype by it', async (t) => {
    const x = full([2, 2], 3);
    t.equal(x.dtype, 'i32');
    t.deepEqual(await values(x), [3, 3, 3, 3]);
    t.equal(full([1], 1.5).dtype, 'f32');
    t.equal(full([1], true).dtype, 'bool');
    t.deepEqual(await values(full([2], true)), [1, 1]);
    t.equal(full([1], 3, { dtype: 'f16' }).dtype, 'f16');
    t.throws(() => full([1], 300, { dtype: 'u8' }), /300 is outside the u8 range/);
    t.throws(() => full([1], '1' as never), /fill value must be a number or boolean/);
    t.throws(() => full([-1], 0), /invalid size -1/);
  });

  it('makes zeros and ones in f32 unless told otherwise', async (t) => {
    t.equal(zeros([2]).dtype, 'f32');
    t.equal(ones([2], { dtype: undefined }).dtype, 'f32', 'an undefined dtype keeps the default');
    t.equal(zeros([2], { dtype: undefined }).dtype, 'f32');
    t.equal(ones([2], { dtype: 'i32' }).dtype, 'i32');
    t.deepEqual(await values(zeros([3])), [0, 0, 0]);
    t.deepEqual(await values(ones([2, 1], { dtype: 'u8' })), [1, 1]);
    t.deepEqual(zeros([]).shape, []);
  });

  it('copies shape, dtype, and device from a model tensor', async (t) => {
    const like = tensor([[1.5], [2.5]], { dtype: 'f64' });
    const z = zerosLike(like);
    t.deepEqual([z.shape, z.dtype, z.device], [[2, 1], 'f64', like.device]);
    t.deepEqual(await values(onesLike(like)), [1, 1]);
    t.deepEqual(await values(fullLike(like, 4)), [4, 4]);
    t.equal(zerosLike(like, { dtype: 'i32' }).dtype, 'i32', 'options override');
    like.dispose();
    t.throws(() => zerosLike(like), /was disposed/);
  });

  it('uploads storage bytes, round-tripping bytes()', async (t) => {
    const x = tensor([1, -2, 3], { dtype: 'i32' });
    const copy = fromBytes(await x.bytes(), [3], 'i32');
    t.deepEqual(await values(copy), [1, -2, 3]);
    t.throws(() => fromBytes(new Uint8Array(5), [2], 'i32'), /5 bytes do not fill \[2\] i32/);
  });
});

describe('tensor creation: arange', () => {
  it('takes (end) or (start, end, step) as PyTorch does', async (t) => {
    t.deepEqual(await values(arange(4)), [0, 1, 2, 3]);
    t.deepEqual(await values(arange(2, 5)), [2, 3, 4]);
    t.deepEqual(await values(arange(5, 0, -2)), [5, 3, 1]);
    t.deepEqual(await values(arange(0, 1, 0.25)), [0, 0.25, 0.5, 0.75]);
    t.deepEqual(arange(3, 3).shape, [0], 'an empty range');
    t.deepEqual(arange(0, 1, 0.3).shape, [4], 'the count is ceil((end - start) / step)');
  });

  it('defaults to i32 for integers and f32 otherwise, with options last', async (t) => {
    t.equal(arange(3).dtype, 'i32');
    t.equal(arange(0, 1, 0.5).dtype, 'f32');
    t.equal(arange(0.5, 3).dtype, 'f32');
    t.equal(arange(3, { dtype: 'f64' }).dtype, 'f64');
    t.equal(arange(0, 4, 2, { dtype: 'u8' }).dtype, 'u8');
    t.deepEqual(await values(arange(0, 4, undefined, { dtype: 'f32' })), [0, 1, 2, 3]);
  });

  it('computes each element from start, not by accumulating', async (t) => {
    const got = await values(arange(0, 1, 0.1, { dtype: 'f64' }));
    t.equal(got.length, 10);
    t.equal(got[3], 3 * 0.1, 'element 3 is start + 3 * step');
  });

  it('refuses bad ranges at the call', (t) => {
    t.throws(() => arange(0, 5, 0), /step must not be 0/);
    t.throws(() => arange(0, 5, -1), /from 0 cannot reach 5 by a step of -1/);
    t.throws(() => arange(Infinity), /end must be a finite number/);
    t.throws(() => arange(0, NaN), /end must be a finite number/);
    t.throws(() => arange(0, 300, 1, { dtype: 'u8' }), /arange: 299 is outside the u8 range/);
    t.throws(() => arange(-1, 2, 1, { dtype: 'u8' }), /arange: -1 is outside the u8 range/);
    t.throws(() => arange(0, 1, 0.5, { dtype: 'i32' }), /arange: 0.5 is not an integer/);
    t.throws(() => (arange as (...a: unknown[]) => Tensor)(1, 2, 3, 4), /arange takes \(end\)/);
    t.throws(() => (arange as (...a: unknown[]) => Tensor)({}), /arange takes \(end\)/);
  });
});

describe('tensor creation: linspace', () => {
  it('spaces values evenly with both ends included', async (t) => {
    t.deepEqual(await values(linspace(0, 1, 5)), [0, 0.25, 0.5, 0.75, 1]);
    t.deepEqual(await values(linspace(3, -3, 3)), [3, 0, -3]);
    t.deepEqual(await values(linspace(2, 9, 1)), [2], 'one step is the start');
    t.deepEqual(linspace(0, 1, 0).shape, [0]);
    t.equal(linspace(0, 1, 2).dtype, 'f32');
  });

  it('keeps both ends exact', async (t) => {
    const got = await values(linspace(0.1, 0.3, 4, { dtype: 'f64' }));
    t.equal(got[0], 0.1);
    t.equal(got[3], 0.3, 'the last value is end, not start + 3 * step');
  });

  it('truncates toward zero for an integral dtype, as a cast does', async (t) => {
    t.deepEqual(await values(linspace(0, 10, 4, { dtype: 'i32' })), [0, 3, 6, 10]);
    t.deepEqual(await values(linspace(0, -10, 4, { dtype: 'i32' })), [0, -3, -6, -10]);
  });

  it('refuses bad arguments at the call', (t) => {
    t.throws(() => linspace(0, 1, -1), /steps must be a non-negative integer/);
    t.throws(() => linspace(0, 1, 1.5), /steps must be a non-negative integer/);
    t.throws(() => linspace(NaN, 1, 2), /start must be a finite number/);
    t.throws(() => linspace(0, Infinity, 2), /end must be a finite number/);
    t.throws(() => linspace(0, 300, 2, { dtype: 'u8' }), /linspace: 300 is outside the u8 range/);
  });
});
