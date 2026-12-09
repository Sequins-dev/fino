/**
 * The reference backend's memory primitives: bounds-checked transfers, strided
 * fills and copies that move bits exactly, and refusal of descriptors and
 * buffers it does not own.
 */
import { describe, it } from 'fino:test/test';
import type { DeviceBuffer, TensorDesc } from 'internal:tensor/backend';
import { decode, encode } from 'internal:tensor/codec';
import type { DType } from 'internal:tensor/dtype';
import { ReferenceBackend, referenceProvider } from 'internal:tensor/reference';
import { contiguousStrides } from 'internal:tensor/shape';

const s = { id: 0 };

function desc(
  buffer: DeviceBuffer,
  dtype: DType,
  shape: number[],
  strides = contiguousStrides(shape),
  offset = 0,
): TensorDesc {
  return { buffer, dtype, shape, strides, offset };
}

async function readAll(backend: ReferenceBackend, buffer: DeviceBuffer, dtype: DType) {
  const bytes = new Uint8Array(buffer.byteLength);
  await backend.read(buffer, 0, bytes, s);
  return Array.from(decode(dtype, bytes), String);
}

describe('tensor reference backend', () => {
  it('writes, copies, and reads bytes inside their bounds', async (t) => {
    const backend = new ReferenceBackend();
    const a = backend.alloc(8, s);
    const b = backend.alloc(8, s);
    backend.write(a, 2, new Uint8Array([1, 2, 3]), s);
    backend.copy(b, 0, a, 2, 3, s);
    const out = new Uint8Array(4);
    await backend.read(b, 0, out, s);
    t.deepEqual([...out], [1, 2, 3, 0]);
    t.throws(
      () => backend.write(a, 6, new Uint8Array(3), s),
      /bytes 6 to 9 are outside a buffer of 8/,
    );
    t.throws(() => backend.copy(b, 7, a, 0, 2, s), /outside a buffer of 8/);
    t.throws(() => backend.read(a, -1, out, s), /outside a buffer/);
    t.throws(() => backend.alloc(-1, s), /invalid allocation size -1/);
  });

  it('fills a strided view, rounding to the dtype', async (t) => {
    const backend = new ReferenceBackend();
    const buffer = backend.alloc(6 * 2, s);
    // The middle column of a [2, 3] f16 matrix.
    backend.fill(desc(buffer, 'f16', [2], [3], 1), 0.1, s);
    t.deepEqual(await readAll(backend, buffer, 'f16'), [
      '0',
      String(Math.f16round(0.1)),
      '0',
      '0',
      String(Math.f16round(0.1)),
      '0',
    ]);
    const big = backend.alloc(16, s);
    backend.fill(desc(big, 'i64', [2]), -3, s);
    t.deepEqual(await readAll(backend, big, 'i64'), ['-3', '-3']);
    const flags = backend.alloc(3, s);
    backend.fill(desc(flags, 'bool', []), 1, s);
    t.deepEqual(await readAll(backend, flags, 'bool'), ['1', '0', '0'], 'rank 0 is one element');
  });

  it('copies strided views bit for bit', async (t) => {
    const backend = new ReferenceBackend();
    const source = backend.alloc(6 * 4, s);
    backend.write(source, 0, encode('i32', [0, 1, 2, 3, 4, 5]), s);
    const out = backend.alloc(6 * 4, s);
    // Transpose [2, 3] into [3, 2].
    backend.copyStrided(desc(source, 'i32', [3, 2], [1, 3]), desc(out, 'i32', [3, 2]), s);
    t.deepEqual(await readAll(backend, out, 'i32'), ['0', '3', '1', '4', '2', '5']);
    // Reverse through a negative stride.
    backend.copyStrided(desc(source, 'i32', [6], [-1], 5), desc(out, 'i32', [6]), s);
    t.deepEqual(await readAll(backend, out, 'i32'), ['5', '4', '3', '2', '1', '0']);

    const payload = new Uint8Array(new Uint32Array([0x7fc01234]).buffer);
    const nan = backend.alloc(4, s);
    backend.write(nan, 0, payload, s);
    const nanCopy = backend.alloc(4, s);
    backend.copyStrided(desc(nan, 'f32', [1]), desc(nanCopy, 'f32', [1]), s);
    const copied = new Uint8Array(4);
    await backend.read(nanCopy, 0, copied, s);
    t.deepEqual([...copied], [...payload], 'a NaN payload survives');

    const wide = backend.alloc(8, s);
    backend.write(wide, 0, encode('i64', [2n ** 62n + 1n]), s);
    const wideCopy = backend.alloc(8, s);
    backend.copyStrided(desc(wide, 'i64', []), desc(wideCopy, 'i64', []), s);
    const bytes = new Uint8Array(8);
    await backend.read(wideCopy, 0, bytes, s);
    t.equal(decode('i64', bytes)[0], 2n ** 62n + 1n, 'an i64 beyond the safe integers survives');
  });

  it('refuses descriptors that leave their buffer or do not match', (t) => {
    const backend = new ReferenceBackend();
    const buffer = backend.alloc(16, s);
    t.throws(
      () => backend.fill(desc(buffer, 'f32', [5]), 0, s),
      /a f32 view reaching elements 0 to 4 does not fit a buffer of 4/,
    );
    t.throws(() => backend.fill(desc(buffer, 'f32', [2], [-1], 0), 0, s), /elements -1 to 0/);
    t.throws(
      () => backend.fill(desc(buffer, 'f32', [2], [1, 1]), 0, s),
      /2 strides do not describe rank 1/,
    );
    t.doesNotThrow(
      () => backend.fill(desc(buffer, 'f32', [0, 9]), 0, s),
      undefined,
      'an empty view reaches nothing',
    );
    const other = backend.alloc(16, s);
    t.throws(
      () => backend.copyStrided(desc(buffer, 'f32', [2]), desc(other, 'i32', [2]), s),
      /cannot copy f32 into i32/,
    );
    t.throws(
      () => backend.copyStrided(desc(buffer, 'f32', [2]), desc(other, 'f32', [1, 2]), s),
      /cannot copy \[2\] into \[1, 2\]/,
    );
  });

  it('refuses buffers it does not own or has freed', (t) => {
    const backend = new ReferenceBackend();
    const foreign = new ReferenceBackend().alloc(4, s);
    t.throws(
      () => backend.write(foreign, 0, new Uint8Array(1), s),
      /does not belong to this reference backend/,
    );
    const buffer = backend.alloc(4, s);
    backend.free(buffer, s);
    t.throws(
      () => backend.write(buffer, 0, new Uint8Array(1), s),
      /does not belong to this reference backend, or was freed/,
    );
    t.throws(() => backend.free(buffer, s), /or was freed/);
    const kept = backend.alloc(4, s);
    backend.dispose();
    t.throws(
      () => backend.write(kept, 0, new Uint8Array(1), s),
      /or was freed/,
      'dispose frees everything',
    );
  });

  it('reports its operations, dtypes, and inert ordering', async (t) => {
    const backend = new ReferenceBackend(1);
    t.deepEqual(backend.device, { type: 'cpu', index: 1 });
    const buffer = backend.alloc(4, s);
    t.ok(backend.supportsOp('fill', [desc(buffer, 'f64', [])]));
    t.notOk(backend.supportsOp('gemm', []));
    const stream = backend.createStream();
    t.notEqual(stream.id, backend.defaultStream.id);
    const event = backend.createEvent();
    backend.record(event, stream);
    backend.wait(backend.defaultStream, event);
    await backend.sync(stream);
  });

  it('provides one cpu device, synchronously or not', async (t) => {
    const provider = referenceProvider();
    t.deepEqual([provider.type, provider.priority], ['cpu', 0]);
    const [first] = provider.probeSync!();
    const [second] = await provider.probe();
    t.equal(first, second);
  });

  it('puts indexed slices bit for bit, writing nothing when an index is out of range', async (t) => {
    const backend = new ReferenceBackend();
    const upload = (dtype: DType, values: number[]) => {
      const bytes = encode(dtype, values);
      const buffer = backend.alloc(bytes.byteLength, s);
      backend.write(buffer, 0, bytes, s);
      return buffer;
    };
    // A NaN with a payload survives, as it does through copyStrided.
    const src = backend.alloc(4, s);
    backend.write(src, 0, new Uint8Array([0x01, 0x7e, 0x00, 0x3c]), s);
    const out = upload('f16', [5, 5, 5, 5, 5, 5]);
    // A [3, 2] view at offset 0 of the six elements, rows 2 and 0 replaced.
    backend.indexAxis(
      'slice',
      'put',
      desc(src, 'f16', [1, 2]),
      desc(upload('i32', [-1]), 'i32', [1]),
      desc(out, 'f16', [3, 2], [1, 3]),
      0,
      s,
    );
    const bytes = new Uint8Array(12);
    await backend.read(out, 0, bytes, s);
    t.deepEqual(
      [...new Uint16Array(bytes.buffer)],
      [0x4500, 0x4500, 0x7e01, 0x4500, 0x4500, 0x3c00],
      'the last row of a transposed view, its bits unchanged',
    );
    const index = desc(upload('i32', [0, 3]), 'i32', [2]);
    const before = await readAll(backend, out, 'f16');
    t.throws(
      () =>
        backend.indexAxis(
          'element',
          'put',
          desc(src, 'f16', [2]),
          index,
          desc(out, 'f16', [3]),
          0,
          s,
        ),
      /index 3 is out of range for an axis of 3/,
    );
    t.deepEqual(
      await readAll(backend, out, 'f16'),
      before,
      'the valid index was not written either',
    );
    t.throws(
      () =>
        backend.indexAxis(
          'slice',
          'add' as never,
          desc(src, 'f16', [2]),
          index,
          desc(out, 'f16', [3]),
          0,
          s,
        ),
      /index mode must be 'take', 'accumulate', or 'put'/,
    );
  });

  it('copies a window at runtime starts bit for bit, writing nothing when one is out of range', async (t) => {
    const backend = new ReferenceBackend();
    const upload = (dtype: DType, values: number[]) => {
      const bytes = encode(dtype, values);
      const buffer = backend.alloc(bytes.byteLength, s);
      backend.write(buffer, 0, bytes, s);
      return buffer;
    };
    // A NaN with a payload survives, as it does through copyStrided.
    const src = backend.alloc(4, s);
    backend.write(src, 0, new Uint8Array([0x01, 0x7e, 0x00, 0x3c]), s);
    const out = upload('f16', [5, 5, 5, 5, 5, 5]);
    // The [1, 2] window at [2, 0] of a transposed [3, 2] view of the six elements.
    backend.copyAt(
      desc(src, 'f16', [1, 2]),
      desc(upload('i32', [2, 0]), 'i32', [2]),
      desc(out, 'f16', [3, 2], [1, 3]),
      s,
    );
    const bytes = new Uint8Array(12);
    await backend.read(out, 0, bytes, s);
    t.deepEqual(
      [...new Uint16Array(bytes.buffer)],
      [0x4500, 0x4500, 0x7e01, 0x4500, 0x4500, 0x3c00],
      'the last row of a transposed view, its bits unchanged',
    );
    const before = await readAll(backend, out, 'f16');
    for (const starts of [
      [3, 0],
      [0, 1],
      [-1, 0],
    ]) {
      t.throws(
        () =>
          backend.copyAt(
            desc(src, 'f16', [1, 2]),
            desc(upload('i32', starts), 'i32', [2]),
            desc(out, 'f16', [3, 2]),
            s,
          ),
        /copyAt starts \[.*\] are out of range for \[1, 2\] in \[3, 2\]/,
      );
    }
    t.deepEqual(await readAll(backend, out, 'f16'), before, 'nothing was written');
    backend.copyAt(
      desc(src, 'f16', [0, 2]),
      desc(upload('i32', [9, 9]), 'i32', [2]),
      desc(out, 'f16', [3, 2]),
      s,
    );
    t.deepEqual(await readAll(backend, out, 'f16'), before, 'an empty window reads no start');
    t.throws(
      () =>
        backend.copyAt(
          desc(src, 'f16', [1, 2]),
          desc(upload('f32', [0, 0]), 'f32', [2]),
          desc(out, 'f16', [3, 2]),
          s,
        ),
      /copyAt starts are i32, not f32/,
    );
    t.throws(
      () =>
        backend.copyAt(
          desc(src, 'f16', [1, 2]),
          desc(upload('i32', [0]), 'i32', [1]),
          desc(out, 'f16', [3, 2]),
          s,
        ),
      /does not have the shape \[2\]/,
    );
    t.throws(
      () =>
        backend.copyAt(
          desc(src, 'f16', [2, 1]),
          desc(upload('i32', [0, 0]), 'i32', [2]),
          desc(out, 'f16', [1, 3]),
          s,
        ),
      /cannot copy \[2, 1\] into \[1, 3\]/,
    );
  });
});
