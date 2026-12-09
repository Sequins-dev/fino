/**
 * `sliceUpdate` returns its base with one region replaced, and with
 * `donate` reuses the base's storage exactly when nothing else can observe
 * it and it is dense, copying otherwise, with the same result and the same
 * effect on the donated handle either way. Its offsets are a runtime input,
 * so updates at different positions share one plan. A donated value is
 * released however the update ends: realized, failed, or disposed unrealized.
 *
 * Every case runs on the reference device, the fake GPU driver, and Metal
 * and Vulkan where there is a device, all of which write the window with
 * `copyAt`, and on a reference device without `copyAt`, where the update
 * composes a row index and stores rows with `indexAxis`.
 */
import { describe, it } from 'fino:test/test';
import { gpuProvider } from 'internal:gpu/backend';
import { createFakeDriver } from 'internal:gpu/fake';
import { openMetalDriver } from 'internal:gpu/metal';
import { openVulkanDriver, tryOpenVulkanDriver } from 'internal:gpu/vulkan';
import { empty } from 'internal:tensor/array';
import type { DeviceBackend } from 'internal:tensor/backend';
import { backendFor } from 'internal:tensor/create';
import { binary } from 'internal:tensor/dispatch';
import { defineOp } from 'internal:tensor/graph';
import { expand, reshape, slice, transpose } from 'internal:tensor/movement';
import { poolFor } from 'internal:tensor/pool';
import { ReferenceBackend } from 'internal:tensor/reference';
import { defaultRegistry } from 'internal:tensor/registry';
import { compose, fromValues, full, planOf, realize, Tensor } from 'internal:tensor/tensor';
import { sliceUpdate } from 'internal:tensor/update';

const metal = openMetalDriver();
await metal?.dispose();
const vulkan = tryOpenVulkanDriver();
await vulkan.driver?.dispose();

// Below the CPU's priority, so 'auto' is unaffected.
const register = (type: string, open: Parameters<typeof gpuProvider>[1], priority: number) => {
  if (!defaultRegistry.types().includes(type))
    defaultRegistry.register(gpuProvider(type, open, priority));
};
register('gpufake', () => createFakeDriver(), -50);
if (metal) register('gpumetal', () => openMetalDriver(), -60);
if (vulkan.driver) register('gpuvulkan', () => openVulkanDriver(), -70);

/** The reference device without `copyAt`, as a backend that predates it is. */
class RowsBackend extends ReferenceBackend {}
Object.defineProperty(RowsBackend.prototype, 'copyAt', { value: undefined });
if (!defaultRegistry.types().includes('cpurows')) {
  const rows = new RowsBackend(0, 'cpurows');
  defaultRegistry.register({
    type: 'cpurows',
    priority: -80,
    probe: async () => [rows],
    probeSync: () => [rows],
  });
}

const DEVICES = [
  'cpu',
  'gpufake',
  ...(metal ? ['gpumetal'] : []),
  ...(vulkan.driver ? ['gpuvulkan'] : []),
  'cpurows',
];

// A plan that fails after the update has run, whatever the backend.
defineOp('test.sliceUpdateFails', {
  infer: (operands) => operands[0] as { shape: number[]; dtype: 'f32' },
  run: () => {
    throw new Error('this operation always fails');
  },
});

const values = async (t: Tensor) => Array.from(await t.data(), Number);

for (const device of DEVICES) {
  const backend: DeviceBackend = backendFor(device);
  const f32 = (data: number[], shape: number[]) => fromValues(backend, data, shape, 'f32');
  const i32 = (data: number[], shape: number[]) => fromValues(backend, data, shape, 'i32');
  const grid = (rows: number, cols: number, start = 0) =>
    f32(
      Array.from({ length: rows * cols }, (_, i) => start + i),
      [rows, cols],
    );
  const live = () => poolFor(backend).stats().live;

  describe(`internal:tensor/update — sliceUpdate on ${device}`, () => {
    it('replaces one region and leaves the base untouched', async (t) => {
      using base = grid(3, 4);
      using value = f32([-1, -2], [1, 2]);
      using updated = sliceUpdate(base, value, [1, 1]);
      t.deepEqual(await values(updated), [0, 1, 2, 3, 4, -1, -2, 7, 8, 9, 10, 11]);
      t.deepEqual(await values(base), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
      using block = f32([-1, -2, -3, -4], [2, 2]);
      using corner = sliceUpdate(base, block, [1, 2]);
      t.deepEqual(await values(corner), [0, 1, 2, 3, 4, 5, -1, -2, 8, 9, -3, -4]);
      using whole = sliceUpdate(base, grid(3, 4, 100), [0, 0]);
      t.deepEqual(
        await values(whole),
        [100, 101, 102, 103, 104, 105, 106, 107, 108, 109, 110, 111],
      );
      using none = f32([], [0, 2]);
      using same = sliceUpdate(base, none, [3, 0]);
      t.deepEqual(await values(same), await values(base), 'an empty value changes nothing');
      using scalar = f32([1], []);
      using replaced = sliceUpdate(scalar, f32([2], []), []);
      t.deepEqual(await values(replaced), [2], 'a rank-0 base has no offsets');
    });

    it('reads a strided value and a strided base', async (t) => {
      using base = grid(3, 4);
      using value = transpose(f32([1, 2, 3, 4], [2, 2]));
      using updated = sliceUpdate(transpose(base), value, [2, 1]);
      t.deepEqual(await values(updated), [0, 4, 8, 1, 5, 9, 2, 1, 3, 3, 2, 4]);
    });

    it('writes a donated, unshared, dense base in place', async (t) => {
      const base = grid(2, 3);
      await realize(base);
      const storage = base.node.array!.storage;
      using value = f32([9, 9], [2, 1]);
      using updated = sliceUpdate(base, value, [0, 2], { donate: true });
      t.equal(base.disposed, true, 'the donated handle is disposed at once');
      await realize(updated);
      t.equal(updated.node.array!.storage, storage, 'the result took over the base storage');
      t.equal(storage.references, 1);
      t.deepEqual(await values(updated), [0, 1, 9, 3, 4, 9]);
      t.throws(() => base.add(1), /was disposed/);
    });

    it('appends to a cache step by step without ever copying it', async (t) => {
      let cache = f32(new Array(2 * 6).fill(0), [2, 6]);
      await realize(cache);
      const storage = cache.node.array!.storage;
      for (let step = 0; step < 6; step++) {
        using column = f32([step + 1, -(step + 1)], [2, 1]);
        // Alternate numeric and tensor offsets: both take the same path.
        using at = i32([0, step], [2]);
        cache = sliceUpdate(cache, column, step % 2 ? at : [0, step], { donate: true });
        await realize(cache);
        t.equal(cache.node.array!.storage, storage, `step ${step} reused the storage`);
      }
      t.deepEqual(await values(cache), [1, 2, 3, 4, 5, 6, -1, -2, -3, -4, -5, -6]);
      cache.dispose();
      t.equal(storage.references, 0, 'disposing the last result frees the storage');
    });

    it('copies a donated broadcast base rather than writing through it', async (t) => {
      using column = f32([1, 2], [2, 1]);
      using block = f32([7, 8], [1, 2]);
      const base = expand(binary('mul', column, 10), [2, 3]);
      using updated = sliceUpdate(base, block, [0, 1], { donate: true });
      t.deepEqual(await values(updated), [10, 7, 8, 20, 20, 20]);
      // Realized first, the broadcast view is the only handle on its storage.
      const wide = expand(column, [2, 3]);
      await realize(wide);
      const storage = wide.node.array!.storage;
      using update = sliceUpdate(wide, block, [1, 0], { donate: true });
      await realize(update);
      t.notEqual(update.node.array!.storage, storage, 'a broadcast view is copied');
      t.deepEqual(await values(update), [1, 1, 1, 7, 8, 2]);
    });

    it('copies a donated slice or transpose of its storage', async (t) => {
      using value = f32([-1], [1, 1]);
      const narrow = slice(binary('add', grid(3, 3), 0), [{ start: 1 }, { start: 1 }]);
      using fromSlice = sliceUpdate(narrow, value, [1, 0], { donate: true });
      t.deepEqual(await values(fromSlice), [4, 5, -1, 8]);
      const flipped = transpose(binary('add', grid(2, 3), 0));
      using fromTranspose = sliceUpdate(flipped, value, [2, 0], { donate: true });
      t.deepEqual(await values(fromTranspose), [0, 3, 1, 4, -1, 5]);
    });

    it('copies when another handle shares the storage, keeping that handle valid', async (t) => {
      const base = grid(2, 2);
      using view = reshape(base, [4]);
      await realize(base, view);
      const storage = base.node.array!.storage;
      using value = f32([7], [1, 1]);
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
      using value = f32([5], [1, 1]);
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
      using value = f32([3], [1, 1]);
      using updated = sliceUpdate(base, value, [0, 0], { donate: true });
      await realize(updated);
      await t.rejects(() => later.data(), /was disposed after it was realized/);
    });

    it('writes an unrealized donated base in place as an intermediate', async (t) => {
      const lazy = binary('add', grid(1, 3), 10);
      using value = f32([0], [1, 1]);
      using updated = sliceUpdate(lazy, value, [0, 2], { donate: true });
      t.deepEqual(await values(updated), [10, 11, 0]);
    });

    it('releases the donated value when the update is disposed unrealized', async (t) => {
      const before = live();
      const base = grid(4, 4);
      await realize(base);
      t.equal(live(), before + 1);
      const node = base.node;
      using value = f32([1, 2], [1, 2]);
      const updated = sliceUpdate(base, value, [3, 1], { donate: true });
      updated.dispose();
      t.equal(node.released, true);
      t.equal(live(), before, 'the donated storage went back to the pool');
      // A chain of unrealized donations releases the value at its root.
      const root = grid(2, 2);
      await realize(root);
      const first = sliceUpdate(root, value, [0, 0], { donate: true });
      const second = sliceUpdate(first, value, [1, 0], { donate: true });
      second.dispose();
      t.equal(live(), before, 'the root of the chain was released');
    });

    it('releases the donated value when the plan fails after the update ran', async (t) => {
      const before = live();
      const base = grid(2, 3);
      await realize(base);
      const node = base.node;
      using value = f32([5, 6], [1, 2]);
      using updated = sliceUpdate(base, value, [1, 1], { donate: true });
      using failing = compose('test.sliceUpdateFails', [updated]);
      await t.rejects(() => realize(failing), /always fails/);
      t.equal(node.released, true, 'the donated value was released');
      t.equal(updated.realized, false);
      t.equal(live(), before + 0, 'nothing the plan made or consumed is still held');
      await t.rejects(() => updated.data(), /was disposed after it was realized/);
    });

    it('makes one plan for every offset of the same shapes', async (t) => {
      using cache = f32(new Array(4 * 8).fill(0), [4, 8]);
      await realize(cache);
      using column = f32([1, 2, 3, 4], [4, 1]);
      using at = i32([0, 6], [2]);
      using first = sliceUpdate(cache, column, [0, 0]);
      using later = sliceUpdate(cache, column, [0, 5]);
      using fromTensor = sliceUpdate(cache, column, at);
      const hash = planOf(first).hash;
      t.equal(planOf(later).hash, hash, 'a numeric offset is not part of the plan');
      t.equal(planOf(fromTensor).hash, hash, 'nor is a tensor of offsets');
      using wider = sliceUpdate(cache, f32([1, 2, 3, 4, 5, 6, 7, 8], [4, 2]), [0, 0]);
      t.notEqual(planOf(wider).hash, hash, 'a different shape is a different plan');
      t.deepEqual(
        (await values(fromTensor)).filter((_, i) => i % 8 === 6),
        [1, 2, 3, 4],
      );
      t.deepEqual(
        (await values(later)).filter((_, i) => i % 8 === 5),
        [1, 2, 3, 4],
      );
    });

    it('writes the window in one operation, without a row index, given copyAt', async (t) => {
      using cache = f32(new Array(2 * 3 * 4).fill(0), [2, 3, 4]);
      using value = f32([1, 2, 3, 4, 5, 6, 7, 8], [2, 1, 4]);
      using at = i32([0, 2, 0], [3]);
      await realize(cache, value, at);
      using updated = sliceUpdate(cache, value, at);
      const ops = planOf(updated).nodes.map((node) => node.op);
      if (typeof backend.copyAt === 'function') {
        t.deepEqual(ops, ['sliceUpdate'], 'tensor offsets add no operation');
        using numeric = sliceUpdate(cache, value, [0, 1, 0]);
        t.deepEqual(
          planOf(numeric).nodes.map((node) => node.op),
          ['upload', 'sliceUpdate'],
          'numeric offsets are one upload',
        );
      } else {
        t.ok(ops.length > 1, 'without copyAt the row index is computed on the device');
        t.equal(ops.at(-1), 'sliceUpdate');
      }
    });

    it('updates a base of more axes than copyAt takes through the row index', async (t) => {
      // No tensor exceeds MAX_RANK, which every copyAt takes today, so lower
      // this backend's limit below the base's rank for the test.
      const own = Object.getOwnPropertyDescriptor(backend, 'maxCopyAtRank');
      Object.defineProperty(backend, 'maxCopyAtRank', { value: 2, configurable: true });
      try {
        const shape = [2, 3, 4];
        const original = Array.from({ length: 24 }, (_, i) => i);
        // The block [2, 1, 2] at [0, 1, 1].
        const expected = original.slice();
        for (const [flat, v] of [
          [5, -1],
          [6, -2],
          [17, -3],
          [18, -4],
        ] as const)
          expected[flat] = v;
        using value = f32([-1, -2, -3, -4], [2, 1, 2]);
        using base = f32(original, shape);
        using offsets = i32([0, 1, 1], [3]);
        await realize(base, value, offsets);
        using copied = sliceUpdate(base, value, [0, 1, 1]);
        t.deepEqual(await values(copied), expected);
        using byTensor = sliceUpdate(base, value, offsets);
        const ops = planOf(byTensor).nodes.map((node) => node.op);
        t.ok(ops.length > 1, `the row index is computed on the device: ${ops.join(', ')}`);
        t.equal(ops.at(-1), 'sliceUpdate');
        t.deepEqual(await values(byTensor), expected, 'tensor offsets take the same path');
        t.deepEqual(await values(base), original, 'the base is unchanged');

        const donated = f32(original, shape);
        await realize(donated);
        const storage = donated.node.array!.storage;
        using inPlace = sliceUpdate(donated, value, [0, 1, 1], { donate: true });
        await realize(inPlace);
        t.equal(inPlace.node.array!.storage, storage, 'the update wrote the donated storage');
        t.deepEqual(await values(inPlace), expected);

        // An update within the limit still writes the window in one copyAt.
        using flat = f32(original.slice(0, 6), [2, 3]);
        using nine = f32([9], [1, 1]);
        await realize(flat, nine);
        using narrow = sliceUpdate(flat, nine, [1, 1]);
        if (typeof backend.copyAt === 'function') {
          t.deepEqual(
            planOf(narrow).nodes.map((node) => node.op),
            ['upload', 'sliceUpdate'],
            'a base within the limit is one copyAt',
          );
        }
        t.deepEqual(await values(narrow), [0, 1, 2, 3, 9, 5]);
      } finally {
        if (own) Object.defineProperty(backend, 'maxCopyAtRank', own);
        else delete (backend as { maxCopyAtRank?: number }).maxCopyAtRank;
      }
    });

    it('places a value by tensor offsets on every axis', async (t) => {
      using base = f32(
        Array.from({ length: 2 * 3 * 4 }, (_, i) => i),
        [2, 3, 4],
      );
      using value = f32([-1, -2, -3, -4], [1, 2, 2]);
      using at = i32([1, 1, 2], [3]);
      using updated = sliceUpdate(base, value, at);
      const want = Array.from({ length: 24 }, (_, i) => i);
      [
        [18, 19],
        [22, 23],
      ].forEach((row, r) => row.forEach((index, c) => (want[index] = -(r * 2 + c + 1))));
      t.deepEqual(await values(updated), want);
    });

    it('fails a realization whose tensor offsets do not fit, and changes nothing', async (t) => {
      using base = grid(3, 4);
      using value = f32([1, 2], [1, 2]);
      for (const offsets of [
        [0, 3],
        [3, 0],
        [-1, 0],
        [0, -2],
        [2147483647, 0],
      ]) {
        using at = i32(offsets, [2]);
        using updated = sliceUpdate(base, value, at);
        await t.rejects(
          async () => {
            await realize(updated);
            await updated.data();
          },
          /out of range/,
          `offsets [${offsets.join(', ')}]`,
        );
      }
      // A value spanning an axis leaves only a zero offset along it.
      using row = f32([1, 2, 3, 4], [1, 4]);
      using shifted = i32([0, 1], [2]);
      using spanning = sliceUpdate(base, row, shifted);
      await t.rejects(async () => {
        await realize(spanning);
        await spanning.data();
      }, /out of range/);
      t.deepEqual(await values(base), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    });

    it('releases a donated value when tensor offsets do not fit', async (t) => {
      const before = live();
      const base = grid(2, 2);
      await realize(base);
      using value = f32([1], [1, 1]);
      using at = i32([2, 0], [2]);
      const updated = sliceUpdate(base, value, at, { donate: true });
      await t.rejects(async () => {
        await realize(updated);
        await updated.data();
      }, /out of range/);
      updated.dispose();
      t.equal(live(), before, 'neither the base nor a copy is still held');
    });
  });
}

describe('internal:tensor/update — sliceUpdate checks', () => {
  const backend = backendFor('cpu');
  const f32 = (data: number[], shape: number[]) => fromValues(backend, data, shape, 'f32');

  it('rejects regions that do not fit and handles that cannot be donated', (t) => {
    using base = f32([0, 1, 2, 3], [2, 2]);
    using row = f32([1, 2], [1, 2]);
    t.throws(() => sliceUpdate(base, row, [2, 0]), /cannot place \[1, 2\] at \[2, 0\] in \[2, 2\]/);
    t.throws(() => sliceUpdate(base, row, [0, 1]), /cannot place/);
    t.throws(() => sliceUpdate(base, row, [-1, 0]), /cannot place/);
    t.throws(() => sliceUpdate(base, row, [0.5, 0]), /cannot place/);
    t.throws(() => sliceUpdate(base, row, [0]), /one offset per axis, not 1/);
    t.throws(() => sliceUpdate(base, row, 'no' as never), /an array of numbers or an i32 tensor/);
    using flat = f32([1, 2], [2]);
    t.throws(() => sliceUpdate(base, flat, [0, 0]), /cannot place \[2\] in \[2, 2\]/);
    using tall = f32([1, 2, 3], [3, 1]);
    t.throws(() => sliceUpdate(base, tall, [0, 0]), /cannot place \[3, 1\] in \[2, 2\]/);
    using ints = fromValues(backend, [1, 2], [1, 2], 'i32');
    t.throws(() => sliceUpdate(base, ints, [0, 0]), /dtype f32, not i32/);
    using floats = f32([0, 0], [2]);
    t.throws(() => sliceUpdate(base, row, floats), /an i32 tensor of shape \[2\], not \[2\] f32/);
    using short = fromValues(backend, [0], [1], 'i32');
    t.throws(() => sliceUpdate(base, row, short), /not \[1\] i32/);
    t.throws(
      () => sliceUpdate(Tensor.borrow(base), row, [0, 0], { donate: true }),
      /borrowed tensor handle cannot be donated/,
    );
    t.equal(base.disposed, false, 'a refused donation leaves the base alone');
    t.equal(base.node.released, false);
  });

  it('refuses a base with more rows than an i32 index can address, without copyAt', (t) => {
    const rows = backendFor('cpurows');
    // Never realized, so nothing is allocated.
    using huge = full(rows, [2 ** 28, 2, 2], 0, 'f32');
    using one = fromValues(rows, [1], [1, 1, 1], 'f32');
    t.throws(() => sliceUpdate(huge, one, [0, 0, 0]), /cannot address the 1073741824 rows/);
    // Spanning the trailing axes leaves fewer rows to address.
    using plane = fromValues(rows, [1, 2, 3, 4], [1, 2, 2], 'f32');
    using fits = sliceUpdate(huge, plane, [5, 0, 0]);
    t.deepEqual(fits.shape, [2 ** 28, 2, 2]);
    // copyAt addresses the window by its starts, so it has no row limit.
    using wide = full(backend, [2 ** 28, 2, 2], 0, 'f32');
    using direct = sliceUpdate(wide, f32([1], [1, 1, 1]), [2 ** 28 - 1, 1, 1]);
    t.deepEqual(direct.shape, [2 ** 28, 2, 2]);
  });

  it('runs the in-place path through a dense view only', async (t) => {
    using out = empty(backend, [2, 3], 'f32');
    t.equal(out.dense, true);
    using expanded = out.view({ shape: [2, 3], strides: [0, 1], offset: 0 });
    t.equal(expanded.dense, false, 'a broadcast view is not dense');
    using tail = out.view({ shape: [3], strides: [1], offset: 3 });
    t.equal(tail.dense, false, 'a view at an offset is not dense');
    using head = out.view({ shape: [3], strides: [1], offset: 0 });
    t.equal(head.dense, false, 'a view of part of the storage is not dense');
    using column = out.view({ shape: [2, 1], strides: [3, 99], offset: 0 });
    t.equal(column.dense, false);
    using single = empty(backend, [1, 3], 'f32');
    using restrided = single.view({ shape: [1, 3], strides: [42, 1], offset: 0 });
    t.equal(restrided.dense, true, 'the stride of a length-one axis does not matter');
  });
});
