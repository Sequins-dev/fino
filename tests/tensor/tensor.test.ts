/**
 * The tensor handle on the reference backend: creation, readback, views that
 * share storage, disposal by every route, and the pool counters that show
 * each route releases exactly one reference.
 */
import { describe, it } from 'fino:test/test';
import type { DeviceBuffer, Stream } from 'internal:tensor/backend';
import { DTYPES, roundToDType } from 'internal:tensor/dtype';
import { poolFor } from 'internal:tensor/pool';
import { ReferenceBackend } from 'internal:tensor/reference';
import {
  Storage,
  Tensor,
  empty,
  fromBytes,
  fromValues,
  full,
  keep,
  tidy,
} from 'internal:tensor/tensor';
import { FakeBackend } from './fake-backend.ts';

/** Readback as strings, so NaN, -0, and bigints compare plainly. */
async function values(tensor: Tensor): Promise<string[]> {
  const data: ArrayLike<number | bigint> = await tensor.data();
  return Array.from(data, (value) => (Object.is(value, -0) ? '-0' : String(value)));
}

describe('tensor creation and readback', () => {
  it('uploads and reads back every dtype', async (t) => {
    const backend = new ReferenceBackend();
    const samples: Record<string, number[]> = {
      f64: [0.1, -0],
      f32: [1.5, NaN],
      f16: [0.1, -2],
      bf16: [0.1, 3],
      i64: [-7, 9007199254740991],
      i32: [-1, 2147483647],
      u8: [0, 255],
      bool: [1, 0],
    };
    for (const dtype of DTYPES) {
      using tensor = fromValues(backend, samples[dtype]!, [2], dtype);
      const rounded = samples[dtype]!.map((value) => roundToDType(dtype, value));
      const expected = rounded.map((v) => (Object.is(v, -0) ? '-0' : String(v)));
      t.deepEqual(await values(tensor), expected, dtype);
    }
  });

  it('fills, including rank 0 and empty shapes', async (t) => {
    const backend = new ReferenceBackend();
    using twos = full(backend, [2, 2], 2, 'i32');
    t.deepEqual(await values(twos), ['2', '2', '2', '2']);
    using scalar = full(backend, [], 0.5, 'f32');
    t.deepEqual(scalar.shape, []);
    t.equal(await scalar.item(), 0.5);
    using none = full(backend, [3, 0], 1, 'u8');
    t.deepEqual([none.size, (await none.data()).length], [0, 0]);
    t.throws(() => full(backend, [1], 256, 'u8'), /256 is outside the u8 range/);
  });

  it('checks shapes, counts, byte lengths, and dtype support at creation', (t) => {
    const backend = new ReferenceBackend();
    t.throws(() => fromValues(backend, [1, 2, 3], [2, 2], 'f32'), /3 values do not fill \[2, 2\]/);
    t.throws(() => fromValues(backend, [1, 0.5], [2], 'i32'), /element 1: 0.5 is not an integer/);
    t.throws(
      () => fromBytes(backend, new Uint8Array(6), [2], 'f32'),
      /6 bytes do not fill \[2\] f32, which takes 8/,
    );
    t.throws(() => empty(backend, [-1], 'f32'), /invalid size -1/);
    const limited = new FakeBackend('metal', 0, { dtypes: ['f32', 'f16'] });
    t.throws(
      () => empty(limited, [2], 'f64'),
      /device metal:0 does not support f64; it supports f16, f32/,
    );
    t.equal(poolFor(backend).stats().live, 0, 'a refused upload releases what it took');
  });

  it('reads an element only from a one-element tensor', async (t) => {
    const backend = new ReferenceBackend();
    using pair = fromValues(backend, [1, 2], [2], 'f32');
    await t.rejects(() => pair.item(), /item\(\) needs exactly one element, not shape \[2\]/);
    using big = fromValues(backend, [2n ** 60n], [1, 1], 'i64');
    await t.rejects(() => big.item(), /cannot be represented exactly as a number/);
    t.equal((await big.data())[0], 2n ** 60n);
  });
});

describe('tensor views and storage', () => {
  it('reshapes contiguous storage without allocating or launching', async (t) => {
    const backend = new ReferenceBackend();
    const pool = poolFor(backend);
    using x = fromValues(backend, [1, 2, 3, 4, 5, 6], [2, 3], 'f32');
    const before = pool.stats();
    using y = x.reshape([3, -1]);
    t.deepEqual(y.shape, [3, 2]);
    t.equal(y.storage, x.storage);
    t.equal(x.storage.references, 2);
    t.deepEqual(pool.stats(), before, 'no buffer was taken');
    t.deepEqual(await values(y), ['1', '2', '3', '4', '5', '6']);
    t.throws(() => x.reshape([4]), /cannot reshape \[2, 3\] \(6 elements\) to \[4\]/);
  });

  it('copies a strided view before reshaping or reading it', async (t) => {
    const backend = new ReferenceBackend();
    using x = fromValues(backend, [0, 1, 2, 3, 4, 5], [2, 3], 'i32');
    x.storage.retain();
    using transposed = new Tensor(x.storage, 'i32', { shape: [3, 2], strides: [1, 3], offset: 0 });
    t.notOk(transposed.isContiguous);
    t.deepEqual(await values(transposed), ['0', '3', '1', '4', '2', '5']);
    using flat = transposed.reshape([6]);
    t.notEqual(flat.storage, x.storage, 'the reshape owns a copy');
    t.deepEqual(await values(flat), ['0', '3', '1', '4', '2', '5']);
    using copy = x.clone();
    t.notEqual(copy.storage, x.storage);
    using same = x.contiguous();
    t.equal(same.storage, x.storage, 'already contiguous shares');
    using hollow = fromValues(backend, [], [0, 4], 'f32');
    t.ok(hollow.isContiguous);
  });

  it('releases exactly one reference however a handle ends', async (t) => {
    const backend = new ReferenceBackend();
    const pool = poolFor(backend);
    const baseline = pool.stats();
    const x = fromValues(backend, [1, 2, 3, 4], [4], 'f32');
    // An alias's reference, then what the finalizer does once that alias
    // is collected undisposed.
    x.storage.retain();
    x.storage.releaseLeaked();
    t.equal(x.storage.references, 1);
    t.deepEqual(await values(x), ['1', '2', '3', '4'], 'the original survives a collected alias');
    t.equal(pool.stats().leaked, baseline.leaked + 1);
    x.dispose();
    x.dispose();
    t.equal(pool.stats().live, baseline.live, 'the buffer returned once');
    t.throws(() => x.describe(), /tensor \[4\] f32 was disposed and cannot be used/);
    await t.rejects(() => x.data(), /was disposed/);
    t.throws(() => x.reshape([4]), /was disposed/);
    t.ok(String(x).endsWith('disposed)'));
  });

  it('refuses unbalanced storage references', (t) => {
    const storage = new Storage(new ReferenceBackend(), 4);
    storage.release();
    t.equal(storage.references, 0);
    t.throws(() => storage.release(), /released more often than retained/);
    t.throws(() => storage.retain(), /retained after it was released/);
  });

  it('keeps storage alive for a readback in flight', async (t) => {
    // A backend whose reads complete on a later turn, as a device's would.
    class SlowBackend extends ReferenceBackend {
      override read(
        src: DeviceBuffer,
        offset: number,
        dst: Uint8Array,
        stream: Stream,
      ): Promise<void> {
        return new Promise((resolve, reject) =>
          setTimeout(() => super.read(src, offset, dst, stream).then(resolve, reject), 1),
        );
      }
    }
    const backend = new SlowBackend();
    const pool = poolFor(backend);
    const x = fromValues(backend, [7, 8], [2], 'f32');
    const reading = x.data();
    x.dispose();
    t.equal(pool.stats().live, 1, 'the read still holds the buffer');
    t.deepEqual([...(await reading)], [7, 8]);
    t.equal(pool.stats().live, 0);
  });

  it('describes itself without reading', (t) => {
    using x = full(new ReferenceBackend(1), [2, 3], 0, 'bf16');
    t.equal(String(x), 'Tensor([2, 3] bf16, cpu:1)');
    t.deepEqual([x.rank, x.size, x.device.type], [2, 6, 'cpu']);
  });
});

describe('tensor tidy', () => {
  it('disposes intermediates and returns the pool to baseline', async (t) => {
    const backend = new ReferenceBackend();
    const pool = poolFor(backend);
    const baseline = pool.stats().live;
    const result = tidy(() => {
      const a = full(backend, [4], 1, 'f32');
      const b = a.reshape([2, 2]);
      full(backend, [8], 0, 'f32');
      return { b };
    });
    t.deepEqual(await values(result.b), ['1', '1', '1', '1']);
    t.equal(result.b.storage.references, 1, 'only the survivor holds the storage');
    result.b.dispose();
    t.equal(pool.stats().live, baseline);
  });

  it('keeps a tensor kept in an outer scope through an inner one', (t) => {
    const backend = new ReferenceBackend();
    let kept!: Tensor;
    tidy(() => {
      kept = keep(full(backend, [1], 3, 'i32'));
      tidy(() => full(backend, [1], 4, 'i32'));
      return null;
    });
    t.notOk(kept.disposed);
    kept.dispose();
  });

  it('disposes what it made when the function throws', (t) => {
    const backend = new ReferenceBackend();
    const pool = poolFor(backend);
    let made!: Tensor;
    t.throws(
      () =>
        tidy(() => {
          made = full(backend, [2], 0, 'f32');
          throw new Error('step failed');
        }),
      /step failed/,
    );
    t.ok(made.disposed);
    t.equal(pool.stats().live, 0);
  });
});
