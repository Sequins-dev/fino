/**
 * The GPU tensor backend: the tensor conformance suite on the fake driver
 * (and on Metal where there is a device), then what the suite cannot see —
 * stream and event ordering, errors surfacing at the next sync, writes
 * snapshotted at the call, frees deferred behind submitted work, results
 * written into unaligned and strided views, and matmul and reductions over
 * layouts the suite's packed tensors do not reach — each checked against
 * the reference device, which runs the same calls.
 */
import { describe, it } from 'fino:test/test';
import { GpuBackend, gpuProvider } from 'internal:gpu/backend';
import { createFakeDriver } from 'internal:gpu/fake';
import { openMetalDriver } from 'internal:gpu/metal';
import { MAX_STRIDED_RANK } from 'internal:kernel/templates/structural';
import type { DeviceBackend, Stream, TensorDesc } from 'internal:tensor/backend';
import { formatReport, runConformance, type ConformanceReport } from 'internal:tensor/conformance';
import { backendFor } from 'internal:tensor/create';
import type { DType } from 'internal:tensor/dtype';
import { ReferenceBackend } from 'internal:tensor/reference';
import { defaultRegistry } from 'internal:tensor/registry';
import { MAX_RANK } from 'internal:tensor/shape';
import { fromValues, realize } from 'internal:tensor/tensor';
import { unexplainedSkips } from './conformance.ts';

const metal = openMetalDriver();
await metal?.dispose();

// Below the CPU's priority, so 'auto' is unaffected.
defaultRegistry.register(gpuProvider('gpufake', () => createFakeDriver(), -50));
if (metal) defaultRegistry.register(gpuProvider('gpumetal', () => openMetalDriver(), -60));

const BYTES: Partial<Record<DType, number>> = { f32: 4, i32: 4, f16: 2, u8: 1, bool: 1 };

function contiguous(shape: readonly number[]): number[] {
  const strides: number[] = [];
  let step = 1;
  for (let axis = shape.length - 1; axis >= 0; axis--) {
    strides[axis] = step;
    step *= shape[axis]!;
  }
  return strides;
}

/** A buffer of `bytes` (each element's raw bytes) on `backend`, viewed as `dtype` with `shape`. */
function tensor(
  backend: DeviceBackend,
  dtype: DType,
  bytes: ArrayBufferView,
  shape: readonly number[],
  view: { strides?: readonly number[]; offset?: number } = {},
): TensorDesc {
  const raw = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const buffer = backend.alloc(raw.byteLength, backend.defaultStream);
  backend.write(buffer, 0, raw, backend.defaultStream);
  return {
    buffer,
    dtype,
    shape,
    strides: view.strides ?? contiguous(shape),
    offset: view.offset ?? 0,
  };
}

async function contents(backend: DeviceBackend, desc: TensorDesc): Promise<Uint8Array> {
  const bytes = new Uint8Array(desc.buffer.byteLength);
  await backend.read(desc.buffer, 0, bytes, backend.defaultStream);
  return bytes;
}

/**
 * Run `program` on the reference device and on `gpu`, and expect the bytes
 * of the whole buffer it returns to agree, so writes outside a view count.
 */
async function agree(
  t: { deepEqual(a: unknown, b: unknown, message?: string): void },
  gpu: GpuBackend,
  program: (backend: DeviceBackend, stream: Stream) => TensorDesc,
  message?: string,
) {
  const reference = new ReferenceBackend();
  const expected = await contents(reference, program(reference, reference.defaultStream));
  const actual = await contents(gpu, program(gpu, gpu.defaultStream));
  t.deepEqual([...actual], [...expected], message);
}

const f32 = (...values: number[]) => new Float32Array(values);
const fake = (options?: Parameters<typeof createFakeDriver>[0]) =>
  new GpuBackend(createFakeDriver(options));

/** A promise and the function that settles it. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

describe('GPU backend conformance', () => {
  it('accepts a skip only for a type the backend does not declare', (t) => {
    const backend = {
      caps: { dtypes: ['f32', 'i32'] },
      quant: { types: ['Q8_0'] },
    } as unknown as DeviceBackend;
    const skip = (name: string, detail: string) => ({ name, status: 'skipped' as const, detail });
    const report = {
      results: [
        { name: 'ran', status: 'passed' },
        skip('f64', 'device x does not support f64; it supports f32, i32'),
        skip('q4', 'device x does not support Q4_K weights; it supports Q8_0'),
        skip('f32', 'device x does not support f32; it supports i32'),
        skip('q8', 'device x does not support Q8_0 weights; it supports no quantized types'),
        skip('other', 'something else went wrong'),
      ],
    } as unknown as ConformanceReport;
    t.deepEqual(
      unexplainedSkips(report, backend).map((r) => r.name),
      ['f32', 'q8', 'other'],
    );
  });

  for (const type of metal ? ['gpufake', 'gpumetal'] : ['gpufake']) {
    it(`passes the tensor suite on ${type}`, async (t) => {
      const report = await runConformance(type);
      t.equal(report.failed, 0, formatReport(report));
      t.deepEqual(unexplainedSkips(report, backendFor(type)), [], 'skips only what it lacks');
    });
  }
});

describe('GPU backend', () => {
  it('runs a stream in call order and holds a waiting stream behind an event', async (t) => {
    const hold = gate();
    let held = true;
    const gpu = fake({
      onExecute: async () => {
        if (held) {
          held = false;
          await hold.opened;
        }
      },
    });
    const first = gpu.defaultStream;
    const second = gpu.createStream();
    const x = tensor(gpu, 'f32', f32(1, 2, 3), [3]);
    const y = tensor(gpu, 'f32', f32(0, 0, 0), [3]);
    gpu.elementwise('neg', [x], y, 'f32', first);
    const done = gpu.createEvent();
    gpu.record(done, first);
    gpu.wait(second, done);
    const z = tensor(gpu, 'f32', f32(0, 0, 0), [3]);
    gpu.elementwise('mul', [y, 2], z, 'f32', second);
    const out = new Uint8Array(12);
    let read = false;
    const reading = gpu.read(z.buffer, 0, out, second).then(() => (read = true));
    await Promise.resolve();
    await Promise.resolve();
    t.equal(read, false, 'the waiting stream is held while the first is');
    hold.open();
    await reading;
    t.deepEqual([...new Float32Array(out.buffer)], [-2, -4, -6]);
    gpu.dispose();
  });

  it('raises an index out of range at the next sync, then clears it', async (t) => {
    const gpu = fake();
    const src = tensor(gpu, 'f32', f32(1, 2, 3), [3]);
    const index = tensor(gpu, 'i32', new Int32Array([0, 7]), [2]);
    const out = tensor(gpu, 'f32', f32(0, 0), [2]);
    gpu.indexAxis('element', 'take', src, index, out, 0, gpu.defaultStream);
    await t.rejects(
      () => gpu.sync(gpu.defaultStream),
      /1 index value is out of range for an axis of 3/,
    );
    await gpu.sync(gpu.defaultStream);
    t.ok(true, 'the error was raised once');
    gpu.dispose();
  });

  it('raises a fault at the next read of the stream', async (t) => {
    const gpu = fake({
      onExecute: (commands) => {
        if (commands.some((c) => c.kind === 'dispatch')) throw new Error('device lost');
      },
    });
    const x = tensor(gpu, 'f32', f32(1), [1]);
    gpu.fill(x, 5, gpu.defaultStream);
    await t.rejects(() => contents(gpu, x), /device lost/);
    t.deepEqual([...new Float32Array((await contents(gpu, x)).buffer)], [1], 'the fill never ran');
    gpu.dispose();
  });

  it('snapshots written bytes at the call', async (t) => {
    const gpu = fake();
    const source = f32(1, 2);
    const x = tensor(gpu, 'f32', source, [2]);
    source[0] = 99;
    t.deepEqual([...new Float32Array((await contents(gpu, x)).buffer)], [1, 2]);
    gpu.dispose();
  });

  it('frees a buffer only after the work submitted before it', async (t) => {
    const hold = gate();
    const driver = createFakeDriver({ onExecute: () => hold.opened });
    const gpu = new GpuBackend(driver);
    const x = tensor(gpu, 'f32', f32(1, 2), [2]);
    const y = tensor(gpu, 'f32', f32(0, 0), [2]);
    gpu.elementwise('neg', [x], y, 'f32', gpu.defaultStream);
    gpu.free(x.buffer, gpu.defaultStream);
    const held = driver.usage().buffers;
    hold.open();
    t.deepEqual([...new Float32Array((await contents(gpu, y)).buffer)], [-1, -2]);
    t.ok(driver.usage().buffers < held, 'the freed buffer is released once its work ran');
    t.throws(() => gpu.write(x.buffer, 0, new Uint8Array(4), gpu.defaultStream), /was freed/);
    gpu.dispose();
  });

  it('writes results into views off the binding alignment', async (t) => {
    const gpu = fake({ limits: { bindingAlignment: 16 } });
    await agree(t, gpu, (b, s) => {
      const x = tensor(b, 'u8', new Uint8Array([1, 2, 3]), [3]);
      const out = tensor(b, 'u8', new Uint8Array(8).fill(9), [3], { offset: 3 });
      b.elementwise('add', [x, 250], out, 'u8', s);
      return out;
    });
    await agree(t, gpu, (b, s) => {
      // Half floats 1 and 2, negated into elements 1 and 2.
      const x = tensor(b, 'f16', new Uint16Array([0x3c00, 0x4000]), [2]);
      const out = tensor(b, 'f16', new Uint16Array(4), [2], { offset: 1 });
      b.elementwise('neg', [x], out, 'f16', s);
      return out;
    });
    gpu.dispose();
  });

  it('writes results into strided views, leaving the gaps alone', async (t) => {
    const gpu = fake();
    await agree(
      t,
      gpu,
      (b, s) => {
        const x = tensor(b, 'f32', f32(1, 2, 3, 4, 5, 6), [2, 3]);
        const out = tensor(b, 'f32', new Float32Array(8).fill(7), [2, 3], { strides: [1, 2] });
        b.elementwise('exp', [x], out, 'f32', s);
        return out;
      },
      'a transposed output',
    );
    await agree(
      t,
      gpu,
      (b, s) => {
        const x = tensor(b, 'i32', new Int32Array([1, 2, 3]), [3]);
        const out = tensor(b, 'i32', new Int32Array(7).fill(-1), [3], { strides: [2], offset: 1 });
        b.indexAxis(
          'element',
          'accumulate',
          x,
          tensor(b, 'i32', new Int32Array([2, 0, 2]), [3]),
          out,
          0,
          s,
        );
        return out;
      },
      'accumulating into every other element',
    );
    await agree(
      t,
      gpu,
      (b, s) => {
        // Rows 2 and 0 of a [3, 2] view striding over every other half float.
        const x = tensor(b, 'f16', new Uint16Array([0x3c00, 0x4000, 0x4200, 0x4400]), [2, 2]);
        const out = tensor(b, 'f16', new Uint16Array(12).fill(0x7e00), [3, 2], {
          strides: [4, 2],
          offset: 1,
        });
        b.indexAxis('slice', 'put', x, tensor(b, 'i32', new Int32Array([2, 0]), [2]), out, 0, s);
        return out;
      },
      'putting rows into a strided view',
    );
    await agree(
      t,
      gpu,
      (b, s) => {
        const x = tensor(b, 'bool', new Uint8Array([1, 1, 0]), [3]);
        const out = tensor(b, 'bool', new Uint8Array([0, 0, 0, 1, 1]), [5]);
        b.indexAxis(
          'element',
          'put',
          x,
          tensor(b, 'i32', new Int32Array([4, 0, 3]), [3]),
          out,
          0,
          s,
        );
        return out;
      },
      'putting bool elements',
    );
    await agree(
      t,
      gpu,
      (b, s) => {
        // A transposed [2, 2] window of half floats at [1, 2] of a [3, 4]
        // view striding over every other element, past an offset.
        const x = tensor(b, 'f16', new Uint16Array([0x3c00, 0x4000, 0x4200, 0x4400]), [2, 2], {
          strides: [1, 2],
        });
        const out = tensor(b, 'f16', new Uint16Array(26).fill(0x7e00), [3, 4], {
          strides: [8, 2],
          offset: 1,
        });
        b.copyAt!(x, tensor(b, 'i32', new Int32Array([1, 2]), [2]), out, s);
        return out;
      },
      'copying a window into a strided view',
    );
    await agree(
      t,
      gpu,
      (b, s) => {
        const x = tensor(b, 'bool', new Uint8Array([1, 1, 0]), [1, 3]);
        const out = tensor(b, 'bool', new Uint8Array(10), [2, 5]);
        b.copyAt!(x, tensor(b, 'i32', new Int32Array([1, 1]), [2]), out, s);
        return out;
      },
      'copying a bool window, neighbouring bytes from different invocations',
    );
    await agree(
      t,
      gpu,
      (b, s) => {
        const out = tensor(b, 'i32', new Int32Array([5]), []);
        b.copyAt!(
          tensor(b, 'i32', new Int32Array([-3]), []),
          tensor(b, 'i32', new Int32Array(0), [0]),
          out,
          s,
        );
        return out;
      },
      'copying a scalar, which has no start',
    );
    gpu.dispose();
  });

  it('states the copyAt rank limit, which every tensor rank fits', (t) => {
    const gpu = fake();
    t.equal(gpu.maxCopyAtRank, MAX_STRIDED_RANK);
    // sliceUpdate composes a higher-rank update from indexAxis instead.
    t.ok(MAX_RANK <= gpu.maxCopyAtRank, 'no tensor has more axes than copyAt takes');
    const shape = new Array<number>(gpu.maxCopyAtRank + 1).fill(2);
    const x = tensor(gpu, 'f32', new Float32Array(2 ** shape.length), shape);
    const out = tensor(gpu, 'f32', new Float32Array(2 ** shape.length), shape);
    const starts = tensor(gpu, 'i32', new Int32Array(shape.length), [shape.length]);
    t.throws(
      () => gpu.copyAt(x, starts, out, gpu.defaultStream),
      /views of up to 8 uncollapsible axes, not 9/,
    );
    gpu.dispose();
  });

  it('raises copyAt starts out of range at the next sync, having written nothing', async (t) => {
    const gpu = fake();
    const x = tensor(gpu, 'f32', f32(1, 2), [1, 2]);
    const out = tensor(gpu, 'f32', f32(0, 0, 0, 0, 0, 0), [2, 3]);
    for (const starts of [
      [0, 2],
      [-1, 0],
      [2, 0],
    ]) {
      gpu.copyAt(x, tensor(gpu, 'i32', new Int32Array(starts), [2]), out, gpu.defaultStream);
      await t.rejects(
        () => gpu.sync(gpu.defaultStream),
        /copyAt starts are out of range for \[1, 2\] in \[2, 3\]/,
        `starts [${starts.join(', ')}]`,
      );
    }
    t.deepEqual([...new Float32Array((await contents(gpu, out)).buffer)], [0, 0, 0, 0, 0, 0]);
    // An empty window writes nothing and reads no start.
    const none = tensor(gpu, 'f32', f32(), [0, 2]);
    gpu.copyAt(none, tensor(gpu, 'i32', new Int32Array([9, 9]), [2]), out, gpu.defaultStream);
    await gpu.sync(gpu.defaultStream);
    t.throws(
      () => gpu.copyAt(x, tensor(gpu, 'f32', f32(0, 0), [2]), out, gpu.defaultStream),
      /copyAt starts for rank 2 are an i32 tensor of shape \[2\]/,
    );
    t.throws(
      () =>
        gpu.copyAt(
          tensor(gpu, 'f32', f32(1, 2, 3, 4), [1, 4]),
          tensor(gpu, 'i32', new Int32Array(2), [2]),
          out,
          gpu.defaultStream,
        ),
      /cannot copy \[1, 4\] into \[2, 3\]/,
    );
    gpu.dispose();
  });

  it('multiplies batches that broadcast, transposed operands, and u8', async (t) => {
    const gpu = fake();
    const a = Float32Array.from({ length: 12 }, (_, i) => i - 5);
    const b6 = f32(1, -2, 3, 0.5, 4, -1);
    await agree(
      t,
      gpu,
      (b, s) => {
        const left = tensor(b, 'f32', a, [2, 2, 3]);
        // One [3, 2] matrix for both batches.
        const right = tensor(b, 'f32', b6, [2, 3, 2], { strides: [0, 2, 1] });
        const out = tensor(b, 'f32', new Float32Array(8), [2, 2, 2]);
        b.matmul(left, right, out, s);
        return out;
      },
      'a broadcast batch',
    );
    await agree(
      t,
      gpu,
      (b, s) => {
        const left = tensor(b, 'f32', a.subarray(0, 6), [2, 3], { strides: [1, 2] });
        const right = tensor(b, 'f32', b6, [3, 2], { strides: [1, 3] });
        const out = tensor(b, 'f32', new Float32Array(4), [2, 2]);
        b.matmul(left, right, out, s);
        return out;
      },
      'transposed operands',
    );
    await agree(
      t,
      gpu,
      (b, s) => {
        const left = tensor(b, 'u8', new Uint8Array([200, 3, 7, 255]), [2, 2]);
        const right = tensor(b, 'u8', new Uint8Array([2, 9, 1, 255]), [2, 2]);
        const out = tensor(b, 'u8', new Uint8Array(5).fill(1), [2, 2], { offset: 1 });
        b.matmul(left, right, out, s);
        return out;
      },
      'u8 wrapping, written off the alignment',
    );
    gpu.dispose();
  });

  it('reduces over axes that are not consecutive', async (t) => {
    const gpu = fake();
    const x = Float32Array.from({ length: 24 }, (_, i) => (i * 7) % 11);
    for (const op of ['sum', 'max', 'argmax'] as const) {
      await agree(
        t,
        gpu,
        (b, s) => {
          const out = tensor(b, op === 'argmax' ? 'i32' : 'f32', new Float32Array(3), [1, 3, 1]);
          b.reduce(op, tensor(b, 'f32', x, [2, 3, 4]), out, [0, 2], s);
          return out;
        },
        op,
      );
    }
    gpu.dispose();
  });

  it('collapses views of many axes, and refuses ones it cannot collapse', async (t) => {
    const gpu = fake();
    const shape = Array.from({ length: 10 }, () => 2);
    const values = Float32Array.from({ length: 1024 }, (_, i) => i);
    await agree(t, gpu, (b, s) => {
      const out = tensor(b, 'f32', new Float32Array(1024), shape);
      b.elementwise('neg', [tensor(b, 'f32', values, shape)], out, 'f32', s);
      return out;
    });
    const reversed = contiguous(shape).reverse();
    const x = tensor(gpu, 'f32', values, shape, { strides: reversed });
    t.equal(gpu.supportsOp('neg', [x]), false);
    t.throws(
      () =>
        gpu.elementwise('neg', [x], tensor(gpu, 'f32', values, shape), 'f32', gpu.defaultStream),
      /up to 8 uncollapsible axes, not 10/,
    );
    gpu.dispose();
  });

  it('says what it supports and refuses the rest at the call', (t) => {
    const gpu = fake({ features: { f16: false } });
    const x = tensor(gpu, 'f32', f32(1), [1]);
    const flag = tensor(gpu, 'bool', new Uint8Array([1]), [1]);
    t.deepEqual(gpu.caps.dtypes, ['f32', 'i32', 'u8', 'bool'], 'no halves without f16');
    t.ok(gpu.supportsOp('add', [x, x]));
    t.equal(gpu.supportsOp('fft', [x]), false);
    t.equal(gpu.supportsOp('matmul', [flag, flag]), false);
    t.equal(gpu.supportsOp('add', [{ ...x, dtype: 'f64' }]), false);
    t.throws(() => gpu.fill({ ...x, dtype: 'f64' }, 1, gpu.defaultStream), /does not support f64/);
    t.throws(
      () => gpu.fill({ ...x, offset: 1 }, 1, gpu.defaultStream),
      RangeError,
      'a view past its buffer',
    );
    t.throws(() => gpu.sync({ id: 0 }), /not from this backend/);
    t.throws(
      () =>
        gpu.write(
          new ReferenceBackend().alloc(4, gpu.defaultStream),
          0,
          new Uint8Array(4),
          gpu.defaultStream,
        ),
      /does not belong/,
    );
    gpu.dispose();
  });

  it('refuses work once disposed, and disposes once', (t) => {
    const driver = createFakeDriver();
    const gpu = new GpuBackend(driver);
    gpu.dispose();
    gpu.dispose();
    t.throws(() => gpu.alloc(4, gpu.defaultStream), /is disposed/);
    t.throws(() => gpu.createStream(), /is disposed/);
    t.equal(driver.log.filter((line) => line === 'close').length <= 1, true);
  });

  it('batches multi-op realize() graphs into a single submission and recycles temp buffers', async (t) => {
    let executions = 0;
    const driver = createFakeDriver({
      onExecute: () => {
        executions++;
      },
    });
    const gpu = new GpuBackend(driver);
    const ref = new ReferenceBackend();
    const aVals = [1, 2, 3, 4, 5, 6];
    const bVals = [0.5, -1, 2, 0.25, -0.5, 1.5];
    const cVals = [0.1, 0.2, 0.3, 0.4];

    const runGraph = async (backend: DeviceBackend) => {
      const a = fromValues(backend, aVals, [2, 3], 'f32');
      const b = fromValues(backend, bVals, [3, 2], 'f32');
      const c = fromValues(backend, cVals, [2, 2], 'f32');
      const out = a.matmul(b).relu().add(c).softmax(-1);
      await realize(out);
      const data = Array.from((await out.data()) as Float32Array);
      a.dispose();
      b.dispose();
      c.dispose();
      out.dispose();
      return data;
    };

    const expected = await runGraph(ref);
    executions = 0;
    const actual = await runGraph(gpu);
    // Warm up compiled kernels, then run a second graph to measure steady-state batched submissions:
    // 1 batched submission for realize() + 1 readback submission for out.data().
    executions = 0;
    const actual2 = await runGraph(gpu);
    t.equal(executions, 2, 'entire multi-op realize() graph submits in one batch plus readback');
    for (let i = 0; i < expected.length; i++) {
      t.ok(Math.abs(actual[i]! - expected[i]!) < 1e-5, `first run element ${i} agrees`);
      t.ok(Math.abs(actual2[i]! - expected[i]!) < 1e-5, `second run element ${i} agrees`);
    }

    // Repeated unaligned operations reuse pooled size-classed #temp buffers instead of re-allocating.
    const src = tensor(gpu, 'u8', new Uint8Array([1, 2, 3]), [3]);
    const dst = tensor(gpu, 'u8', new Uint8Array(8), [3], { offset: 3 });
    gpu.elementwise('add', [src, 1], dst, 'u8', gpu.defaultStream);
    await gpu.sync(gpu.defaultStream);
    const allocsAfterFirst = driver.log.filter((l) => l.startsWith('alloc ')).length;
    for (let i = 0; i < 4; i++) {
      gpu.elementwise('add', [src, 1], dst, 'u8', gpu.defaultStream);
      await gpu.sync(gpu.defaultStream);
    }
    const allocsAfterReuse = driver.log.filter((l) => l.startsWith('alloc ')).length;
    t.equal(allocsAfterReuse, allocsAfterFirst, 'pooled #temp buffer is reused without new allocs');

    // Out-of-range indexAxis inside an explicit beginBatch/endBatch still surfaces on sync.
    const idxSrc = tensor(gpu, 'f32', f32(1, 2, 3), [3]);
    const badIdx = tensor(gpu, 'i32', new Int32Array([0, 9]), [2]);
    const idxOut = tensor(gpu, 'f32', f32(0, 0), [2]);
    gpu.beginBatch(gpu.defaultStream);
    gpu.fill(idxOut, 0, gpu.defaultStream);
    gpu.indexAxis('element', 'take', idxSrc, badIdx, idxOut, 0, gpu.defaultStream);
    gpu.endBatch(gpu.defaultStream);
    await t.rejects(
      () => gpu.sync(gpu.defaultStream),
      /1 index value is out of range for an axis of 3/,
    );
    gpu.dispose();
  });
});
