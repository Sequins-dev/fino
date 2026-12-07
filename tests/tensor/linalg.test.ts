/**
 * Matrix products on the reference backend: PyTorch's vector promotion and
 * batch broadcasting, operands read through views without copies, dtype
 * promotion, exact integer wrapping, and f64 accumulation.
 */
import { describe, it } from 'fino:test/test';
import type { DType } from 'internal:tensor/dtype';
import { matmul } from 'internal:tensor/linalg';
import { expand, transpose } from 'internal:tensor/movement';
import { ReferenceBackend } from 'internal:tensor/reference';
import { compose, fromValues, full, realize, type Tensor } from 'internal:tensor/tensor';
import { FakeBackend } from './fake-backend.ts';

const cpu = new ReferenceBackend();
const make = (values: number[], shape: number[], dtype: DType = 'f32') =>
  fromValues(cpu, values, shape, dtype);

async function read(tensor: Tensor): Promise<{ dtype: DType; shape: number[]; values: number[] }> {
  const data: ArrayLike<number | bigint> = await tensor.data();
  const result = {
    dtype: tensor.dtype,
    shape: [...tensor.shape],
    values: Array.from(data, Number),
  };
  tensor.dispose();
  return result;
}

describe('tensor matmul', () => {
  it('multiplies matrices', async (t) => {
    using a = make([1, 2, 3, 4, 5, 6], [2, 3]);
    using b = make([7, 8, 9, 10, 11, 12], [3, 2]);
    t.deepEqual(await read(matmul(a, b)), {
      dtype: 'f32',
      shape: [2, 2],
      values: [58, 64, 139, 154],
    });
  });

  it('promotes vectors as PyTorch does and drops their axes', async (t) => {
    using v = make([1, 2, 3], [3]);
    using m = make([1, 0, 0, 1, 1, 1], [3, 2]);
    t.deepEqual(await read(matmul(v, v)), { dtype: 'f32', shape: [], values: [14] });
    t.deepEqual(await read(matmul(v, m)), { dtype: 'f32', shape: [2], values: [4, 5] });
    using square = make([1, 2, 3, 4, 5, 6, 7, 8, 9], [3, 3]);
    t.deepEqual(await read(matmul(square, v)), { dtype: 'f32', shape: [3], values: [14, 32, 50] });
  });

  it('broadcasts batch axes', async (t) => {
    using batch = make([1, 0, 0, 1, 2, 0, 0, 2], [2, 2, 2]);
    using shared = make([1, 2, 3, 4], [2, 2]);
    t.deepEqual(await read(matmul(batch, shared)), {
      dtype: 'f32',
      shape: [2, 2, 2],
      values: [1, 2, 3, 4, 2, 4, 6, 8],
    });
    using column = make([1, 1], [2]);
    t.deepEqual(await read(matmul(batch, column)), {
      dtype: 'f32',
      shape: [2, 2],
      values: [1, 1, 2, 2],
    });
    using left = make([1, 2], [1, 1, 2]);
    using right = make([1, 2, 3, 4, 5, 6, 7, 8], [2, 1, 2, 2]);
    t.deepEqual(await read(matmul(left, right)), {
      dtype: 'f32',
      shape: [2, 1, 1, 2],
      values: [7, 10, 19, 22],
    });
  });

  it('reads transposed and broadcast operands without copying them', async (t) => {
    const fake = new FakeBackend();
    using a = fromValues(fake, [1, 2, 3, 4, 5, 6], [3, 2], 'f32');
    using b = fromValues(fake, [1, 2, 3], [3, 1], 'f32');
    fake.log.length = 0;
    using product = matmul(transpose(a), expand(b, [4, 3, 1]));
    await realize(product);
    t.deepEqual(
      fake.log
        .filter((entry) => !entry.startsWith('alloc') && !entry.startsWith('free'))
        .map((entry) => entry.split(' ')[0]),
      ['write', 'write', 'matmul'],
      'only the uploads and the product launch',
    );
    t.deepEqual([...product.shape], [4, 2, 1]);
    using real = make([1, 2, 3, 4, 5, 6], [3, 2]);
    t.deepEqual((await read(matmul(transpose(real), real))).values, [35, 44, 44, 56]);
  });

  it('promotes operand dtypes and wraps integer products', async (t) => {
    using ints = make([1, 2], [1, 2], 'i32');
    using floats = make([0.5, 0.25], [2, 1]);
    t.deepEqual(await read(matmul(ints, floats)), { dtype: 'f32', shape: [1, 1], values: [1] });
    using big = make([65536, 65536], [1, 2], 'i32');
    using tall = make([32768, 32768], [2, 1], 'i32');
    t.deepEqual(await read(matmul(big, tall)), { dtype: 'i32', shape: [1, 1], values: [0] });
  });

  it('accumulates half precision in f64 and gives zeros for an empty inner axis', async (t) => {
    using ones = full(cpu, [1, 4096], 1, 'f16');
    using column = full(cpu, [4096, 1], 1, 'f16');
    t.deepEqual((await read(matmul(ones, column))).values, [4096]);
    using wide = make([], [2, 0]);
    using none = make([], [0, 3]);
    t.deepEqual(await read(matmul(wide, none)), {
      dtype: 'f32',
      shape: [2, 3],
      values: [0, 0, 0, 0, 0, 0],
    });
  });

  it('refuses operands that do not multiply', (t) => {
    // Composing checks everything that does not need the values.
    using a = make([1, 2, 3, 4, 5, 6], [2, 3]);
    t.throws(
      () => matmul(a, a),
      /cannot multiply \[2, 3\] by \[2, 3\]: the shared dimension is 3 against 2/,
    );
    t.throws(() => matmul(make([1], []), a), /matmul needs operands of rank 1 or more/);
    using flags = make([1, 0], [1, 2], 'bool');
    t.throws(() => matmul(flags, transpose(flags)), /matmul is not defined for bool/);
    using elsewhere = fromValues(new ReferenceBackend(1), [1, 2, 3], [3, 1], 'f32');
    t.throws(() => matmul(a, elsewhere), /matmul operands are on cpu:0 and cpu:1/);
    t.throws(
      () => compose('matmul', [a, make([1, 2], [2, 1], 'f64')]),
      /one non-bool dtype, not f32 and f64/,
    );
    t.throws(() => compose('matmul', [flags, flags]), /not bool and bool/);
    t.throws(() => compose('matmul', [a, 2]), /matmul takes two tensors/);
    t.throws(() => compose('matmul', [a]), /matmul takes two tensors/);
  });
});
