/** Command queues, dispatch validation, and GPU execution of shared kernel fixtures. */
import { describe, it } from 'fino:test/test';
import { openDevice, type NativeDispatch } from 'internal:metal';
import { lowerToMSL } from 'internal:kernel/msl';
import { packParams } from 'internal:kernel/ir';
import { fixtures } from '../kernel/fixtures.ts';
import { env } from 'fino:process';

function fakeApi() {
  const refs = new Map<ArrayBuffer, number>();
  const make = () => {
    const handle = new ArrayBuffer(8);
    refs.set(handle, 1);
    return handle;
  };
  const submissions: { queue: ArrayBuffer; dispatches: readonly NativeDispatch[] }[] = [];
  let finish: ((error?: Error) => void) | undefined;
  let hold = false;
  const api = {
    refs,
    submissions,
    set hold(value: boolean) {
      hold = value;
    },
    finish: (error?: Error) => finish!(error),
    createDevice: make,
    info: () => ({ name: 'fake', unifiedMemory: true, maxBufferLength: 1024 }),
    createBuffer: () => make(),
    createQueue: () => make(),
    contents: () => null,
    retain: (handle: ArrayBuffer) => {
      refs.set(handle, refs.get(handle)! + 1);
      return handle;
    },
    release: (handle: ArrayBuffer) => {
      const count = refs.get(handle)! - 1;
      if (count < 0) throw new Error('double release');
      refs.set(handle, count);
    },
    compile: async () => {
      const pointer = make();
      return {
        pointer,
        threadExecutionWidth: 32,
        maxThreadsPerThreadgroup: 64,
        close: () => api.release(pointer),
      };
    },
    submit: (queue: ArrayBuffer, dispatches: readonly NativeDispatch[]) => {
      submissions.push({ queue, dispatches });
      if (!hold) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        finish = (error) => (error ? reject(error) : resolve());
      });
    },
  };
  return api;
}

const one = [1, 1, 1] as const;

describe('Metal command submission', () => {
  it('snapshots validated native handles, offsets, and inline bytes', async (t) => {
    const api = fakeApi();
    using device = openDevice(api)!;
    using queue = device.createQueue();
    using pipeline = await device.compile('source', 'main');
    using a = device.allocate(16);
    using b = device.allocate(16);
    const bytes = new Uint32Array([7, 9]);
    await queue.submit([
      {
        pipeline,
        buffers: [a, { buffer: b, offset: 8 }],
        bytes: bytes.subarray(1),
        threadgroups: [4, 2, 1],
        threadsPerThreadgroup: [16, 4, 1],
      },
      { pipeline, threadgroups: one, threadsPerThreadgroup: one, bytes: new ArrayBuffer(0) },
    ]);
    bytes[1] = 0;
    t.equal(api.submissions.length, 1, 'one command buffer per submission');
    const [first, second] = api.submissions[0]!.dispatches;
    t.equal(first!.buffers.length, 2);
    t.equal(first!.buffers[0]!.offset, 0);
    t.equal(first!.buffers[1]!.offset, 8);
    t.notEqual(first!.buffers[0]!.buffer, first!.buffers[1]!.buffer);
    t.deepEqual(Array.from(new Uint32Array(first!.bytes!.slice().buffer)), [9], 'bytes are copied');
    t.deepEqual(first!.threadgroups, [4, 2, 1]);
    t.deepEqual(first!.threadsPerThreadgroup, [16, 4, 1]);
    t.equal(second!.buffers.length, 0);
    t.equal(second!.bytes, null, 'empty inline bytes bind nothing');
    await queue.submit([]);
    t.equal(api.submissions.length, 1, 'an empty submission does no native work');
  });

  it('rejects invalid dispatches before any native submission', async (t) => {
    const api = fakeApi();
    using device = openDevice(api)!;
    using queue = device.createQueue();
    using pipeline = await device.compile('source', 'main');
    using buffer = device.allocate(16);
    const closedPipeline = await device.compile('source', 'main');
    closedPipeline.close();
    const closedBuffer = device.allocate(4);
    closedBuffer.close();
    const base = { pipeline, threadgroups: one, threadsPerThreadgroup: one };
    const cases: [unknown, RegExp][] = [
      [{ ...base, pipeline: {} }, /pipeline from MetalDevice\.compile/],
      [{ ...base, pipeline: closedPipeline }, /pipeline is closed/],
      [{ ...base, threadgroups: [0, 1, 1] }, /threadgroups/],
      [{ ...base, threadgroups: [1, 1] }, /threadgroups/],
      [{ ...base, threadgroups: [1.5, 1, 1] }, /threadgroups/],
      [{ ...base, threadsPerThreadgroup: [2 ** 32, 1, 1] }, /threadsPerThreadgroup/],
      [
        { ...base, threadsPerThreadgroup: [8, 8, 2] },
        /128 threads exceeds the pipeline limit of 64/,
      ],
      [{ ...base, buffers: [{}] }, /binding 0 requires a buffer/],
      [{ ...base, buffers: [buffer, closedBuffer] }, /binding 1 buffer is closed/],
      [{ ...base, buffers: [{ buffer, offset: 17 }] }, /binding 0 offset/],
      [{ ...base, buffers: [{ buffer, offset: -1 }] }, /binding 0 offset/],
      [{ ...base, buffers: [{ buffer, offset: 1.5 }] }, /binding 0 offset/],
      [{ ...base, bytes: new Uint8Array(4097) }, /exceed 4096 bytes/],
      [{ ...base, bytes: 'text' }, /ArrayBuffer or view/],
    ];
    for (const [entry, pattern] of cases) {
      // A valid dispatch first proves validation covers the whole batch up front.
      await t.rejects(() => queue.submit([base, entry as any]), pattern);
    }
    await t.rejects(() => queue.submit(null as any), /array/);
    t.equal(api.submissions.length, 0);
    await queue.submit([
      { ...base, buffers: [{ buffer, offset: 16 }], bytes: new Uint8Array(4096) },
    ]);
    t.equal(api.submissions.length, 1, 'boundary values are accepted');
  });

  it('completes pending work after its owners close and balances queue references', async (t) => {
    const api = fakeApi();
    const device = openDevice(api)!;
    const queue = device.createQueue();
    const pipeline = await device.compile('source', 'main');
    const buffer = device.allocate(4);
    device.close();
    t.throws(() => device.createQueue(), /device is closed/);
    api.hold = true;
    let settled = false;
    const pending = queue
      .submit([{ pipeline, buffers: [buffer], threadgroups: one, threadsPerThreadgroup: one }])
      .then(() => (settled = true));
    queue.close();
    queue.close();
    pipeline.close();
    buffer.close();
    const handle = api.submissions[0]!.queue;
    t.equal(api.refs.get(handle), 0, 'queue owner released exactly once');
    await new Promise((resolve) => setTimeout(resolve, 1));
    t.equal(settled, false, 'closing owners does not settle or cancel pending work');
    api.finish();
    await pending;
    t.ok(settled);
    await t.rejects(
      () => queue.submit([{ pipeline, threadgroups: one, threadsPerThreadgroup: one }]),
      /queue is closed/,
    );
  });

  it('propagates native submission failures', async (t) => {
    const api = fakeApi();
    using device = openDevice(api)!;
    using queue = device.createQueue();
    using pipeline = await device.compile('source', 'main');
    api.hold = true;
    const pending = queue.submit([{ pipeline, threadgroups: one, threadsPerThreadgroup: one }]);
    api.finish(new Error('Metal command buffer failed: fault'));
    await t.rejects(() => pending, /command buffer failed: fault/);
    t.throws(
      () => openDevice({ ...api, createQueue: () => null })!.createQueue(),
      /queue creation/,
    );
  });

  it('executes shared kernel fixtures on the default device', async (t) => {
    using device = openDevice();
    if (!device) {
      t.ok(env.FINO_REQUIRE_METAL_DEVICE !== '1', 'Metal device is required');
      return;
    }
    const kernels = fixtures();
    const copy = kernels.find((kernel) => kernel.name === 'copy_values')!;
    const atomic = kernels.find((kernel) => kernel.name === 'atomic_sum')!;
    using copyPipeline = await device.compile(lowerToMSL(copy), copy.name);
    using atomicPipeline = await device.compile(lowerToMSL(atomic), atomic.name);
    using queue = device.createQueue();
    const count = 1000;
    using input = device.allocate(count * 4);
    using middle = device.allocate(count * 4);
    using output = device.allocate(count * 4);
    using counter = device.allocate(8);
    new Float32Array(input.view()).set(Array.from({ length: count }, (_, i) => i * 0.5));
    new Uint32Array(counter.view()).fill(0);
    const params = packParams(copy.params, { count });
    const groups = Math.ceil(count / copy.wg[0]);
    const launch = (from: typeof input, to: typeof input) => ({
      pipeline: copyPipeline,
      buffers: [from, to],
      bytes: params,
      threadgroups: [groups, 1, 1] as const,
      threadsPerThreadgroup: copy.wg,
    });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    try {
      // The second dispatch reads the first one's output inside one command buffer.
      await queue.submit([launch(input, middle), launch(middle, output)]);
      const result = new Float32Array(output.view());
      t.equal(result[0], 4);
      t.equal(result[count - 1], (count - 1) * 0.5 + 4);
      t.ok(
        result.every((value, i) => value === i * 0.5 + 4),
        'every element passed through both dispatches',
      );
      // Independent submissions on one queue complete without blocking the loop.
      await Promise.all(
        Array.from({ length: 4 }, () =>
          queue.submit([
            {
              pipeline: atomicPipeline,
              buffers: [{ buffer: counter, offset: 4 }],
              threadgroups: [8, 1, 1],
              threadsPerThreadgroup: atomic.wg,
            },
          ]),
        ),
      );
      t.deepEqual(Array.from(new Uint32Array(counter.view())), [0, 4 * 8 * 32]);
      await new Promise((resolve) => setTimeout(resolve, 2));
      t.ok(ticks > 0, 'event loop progresses while the GPU runs');
    } finally {
      clearInterval(timer);
    }
  });
});
