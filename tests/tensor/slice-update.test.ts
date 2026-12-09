/**
 * `sliceUpdate` returns its base with one region replaced, and with
 * `donate` reuses the base's storage exactly when nothing else can observe
 * it, copying otherwise, with the same result and the same effect on the
 * donated handle either way.
 */
import { describe, it } from 'fino:test/test';
import { binary } from 'internal:tensor/dispatch';
import { reshape } from 'internal:tensor/movement';
import { ReferenceBackend } from 'internal:tensor/reference';
import { fromValues, realize, Tensor } from 'internal:tensor/tensor';
import { sliceUpdate } from 'internal:tensor/update';

const cpu = new ReferenceBackend();
const grid = (rows: number, cols: number, start = 0) =>
  fromValues(
    cpu,
    Array.from({ length: rows * cols }, (_, i) => start + i),
    [rows, cols],
    'f32',
  );
const values = async (t: Tensor) => Array.from((await t.data()) as Float32Array);

describe('internal:tensor/update — sliceUpdate', () => {
  it('replaces one region and leaves the base untouched', async (t) => {
    using base = grid(3, 4);
    using value = fromValues(cpu, [-1, -2], [1, 2], 'f32');
    using updated = sliceUpdate(base, value, [1, 1]);
    t.deepEqual(await values(updated), [0, 1, 2, 3, 4, -1, -2, 7, 8, 9, 10, 11]);
    t.deepEqual(await values(base), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    using empty = fromValues(cpu, [], [0, 2], 'f32');
    using same = sliceUpdate(base, empty, [3, 0]);
    t.deepEqual(await values(same), await values(base), 'an empty value changes nothing');
  });

  it('writes a donated, unshared base in place', async (t) => {
    const base = grid(2, 3);
    await realize(base);
    const storage = base.node.array!.storage;
    using value = fromValues(cpu, [9, 9], [2, 1], 'f32');
    using updated = sliceUpdate(base, value, [0, 2], { donate: true });
    t.equal(base.disposed, true, 'the donated handle is disposed at once');
    await realize(updated);
    t.equal(updated.node.array!.storage, storage, 'the result took over the base storage');
    t.equal(storage.references, 1);
    t.deepEqual(await values(updated), [0, 1, 9, 3, 4, 9]);
    t.throws(() => base.add(1), /was disposed/);
  });

  it('appends to a cache step by step without ever copying it', async (t) => {
    let cache = fromValues(cpu, new Array(2 * 6).fill(0), [2, 6], 'f32');
    await realize(cache);
    const storage = cache.node.array!.storage;
    for (let step = 0; step < 6; step++) {
      using column = fromValues(cpu, [step + 1, -(step + 1)], [2, 1], 'f32');
      cache = sliceUpdate(cache, column, [0, step], { donate: true });
      await realize(cache);
      t.equal(cache.node.array!.storage, storage, `step ${step} reused the storage`);
    }
    t.deepEqual(await values(cache), [1, 2, 3, 4, 5, 6, -1, -2, -3, -4, -5, -6]);
    cache.dispose();
    t.equal(storage.references, 0, 'disposing the last result frees the storage');
  });

  it('copies when another handle shares the storage, keeping that handle valid', async (t) => {
    const base = grid(2, 2);
    using view = reshape(base, [4]);
    await realize(base, view);
    const storage = base.node.array!.storage;
    using value = fromValues(cpu, [7], [1, 1], 'f32');
    using updated = sliceUpdate(base, value, [0, 0], { donate: true });
    await realize(updated);
    t.notEqual(updated.node.array!.storage, storage);
    t.deepEqual(await values(updated), [7, 1, 2, 3]);
    t.deepEqual(await values(view), [0, 1, 2, 3], 'the view still sees the old values');
    t.equal(base.node.released, true, 'the donated value is released either way');
  });

  it('copies when another consumer in the same plan reads the base', async (t) => {
    const base = grid(1, 3);
    await realize(base);
    const storage = base.node.array!.storage;
    using doubled = binary('mul', base, 2);
    using value = fromValues(cpu, [5], [1, 1], 'f32');
    using updated = sliceUpdate(base, value, [0, 1], { donate: true });
    await realize(updated, doubled);
    t.notEqual(updated.node.array!.storage, storage);
    t.deepEqual(await values(updated), [0, 5, 2]);
    t.deepEqual(await values(doubled), [0, 2, 4], 'the other consumer read the original');
  });

  it('releases a donated value, so a pending consumer realized later fails', async (t) => {
    const base = grid(1, 2);
    await realize(base);
    using later = binary('add', base, 1);
    using value = fromValues(cpu, [3], [1, 1], 'f32');
    using updated = sliceUpdate(base, value, [0, 0], { donate: true });
    await realize(updated);
    await t.rejects(() => later.data(), /was disposed after it was realized/);
  });

  it('writes an unrealized donated base in place as an intermediate', async (t) => {
    const lazy = binary('add', grid(1, 3), 10);
    using value = fromValues(cpu, [0], [1, 1], 'f32');
    using updated = sliceUpdate(lazy, value, [0, 2], { donate: true });
    t.deepEqual(await values(updated), [10, 11, 0]);
  });

  it('rejects regions that do not fit and handles that cannot be donated', (t) => {
    using base = grid(2, 2);
    using row = fromValues(cpu, [1, 2], [1, 2], 'f32');
    t.throws(() => sliceUpdate(base, row, [2, 0]), /cannot place \[1, 2\] at \[2, 0\] in \[2, 2\]/);
    t.throws(() => sliceUpdate(base, row, [0, 1]), /cannot place/);
    t.throws(() => sliceUpdate(base, row, [-1, 0]), /cannot place/);
    t.throws(() => sliceUpdate(base, row, [0.5, 0]), /cannot place/);
    t.throws(() => sliceUpdate(base, row, [0]), /one start per axis/);
    using flat = fromValues(cpu, [1, 2], [2], 'f32');
    t.throws(() => sliceUpdate(base, flat, [0, 0]), /needs a value of that rank/);
    using ints = fromValues(cpu, [1, 2], [1, 2], 'i32');
    t.throws(() => sliceUpdate(base, ints, [0, 0]), /dtype f32, not i32/);
    t.throws(
      () => sliceUpdate(Tensor.borrow(base), row, [0, 0], { donate: true }),
      /borrowed tensor handle cannot be donated/,
    );
    t.equal(base.disposed, false, 'a refused donation leaves the base alone');
  });
});
