/**
 * Vulkan compute on a real device: kernels compiled off the event loop,
 * dispatched with binding offsets and parameters, ordered against copies and
 * each other, compiled in several Realms at once, and disposed while a
 * compile or dispatch is in flight.
 *
 * Without a device the suite skips with the reason; `FINO_REQUIRE_VULKAN=1`
 * makes the availability test in `device.test.ts` fail instead. CI runs this
 * file on Mesa's lavapipe with that requirement.
 */
import { describe, it } from 'fino:test/test';
import { Realm } from 'fino:realm';
import { tryOpenDevice, type VulkanDevice } from 'internal:vulkan';
import type computeInChild from './fixtures/compute-child.ts';
import {
  emptyProgram,
  heavyProgram,
  heavyReference,
  incrementProgram,
  scaleParams,
  scaleProgram,
  u32Params,
} from './kernels.ts';

const probe = tryOpenDevice();
const syncs = probe.device?.info.sync === 'fence' ? [false] : [true, false];
const skip = probe.device ? false : `no Vulkan device: ${probe.reason}`;
await probe.device?.dispose();

function open(timeline = true): VulkanDevice {
  const opened = tryOpenDevice({ timeline });
  if (!opened.device) throw new Error(opened.reason);
  return opened.device;
}

const groupsFor = (count: number, size = 64): [number, number, number] => [
  Math.max(1, Math.ceil(count / size)),
  1,
  1,
];

/** Enough dependent steps that compiling takes the driver tens of milliseconds. */
const HEAVY_STEPS = 2000;

for (const timeline of syncs) {
  const mode = timeline ? 'timeline' : 'fence';
  describe(`vulkan compute (${mode})`, { skip }, () => {
    it('dispatches a kernel over offset bindings with parameters', async (t) => {
      await using device = open(timeline);
      const pipeline = await device.compile(scaleProgram());
      const queue = device.createQueue();
      const alignment = device.info.limits.storageBufferAlignment;
      for (const count of [1, 63, 64, 1000, 1 << 16]) {
        const input = device.allocate(count * 4);
        const output = device.allocate(alignment + count * 4, { memory: 'host' });
        const values = Float32Array.from({ length: count }, (_, i) => (i % 97) - 48.25);
        input.write(0, values);
        await queue.submit([
          {
            op: 'dispatch',
            pipeline,
            bindings: [input, { buffer: output, offset: alignment }],
            params: scaleParams(count, -1.5, 3),
            groups: groupsFor(count),
          },
        ]);
        const got = new Float32Array(output.read(alignment, count * 4).buffer);
        const want = values.map((x) => Math.fround(Math.fround(x * -1.5) + 3));
        t.deepEqual(got, want, `${count} elements`);
        input.close();
        output.close();
      }
      t.equal(device.usage().buffers, 0);
    });

    it('orders dispatches after copies, dispatches, and earlier submissions', async (t) => {
      await using device = open(timeline);
      const increment = await device.compile(incrementProgram());
      const scale = await device.compile(scaleProgram());
      const queue = device.createQueue();
      const count = 4096;
      const host = device.allocate(count * 4);
      const local = device.allocate(count * 4, { memory: 'device' });
      const back = device.allocate(count * 4);
      host.write(
        0,
        Uint32Array.from({ length: count }, (_, i) => i),
      );
      const bump = {
        op: 'dispatch' as const,
        pipeline: increment,
        bindings: [local],
        params: u32Params(count),
        groups: groupsFor(count),
      };
      // Each dispatch reads what the command before it wrote, in device-local memory.
      const first = queue.submit([
        { op: 'copy', src: host, dst: local, size: count * 4 },
        bump,
        bump,
      ]);
      const second = queue.submit([bump, { op: 'copy', src: local, dst: back, size: count * 4 }]);
      await Promise.all([first, second]);
      t.deepEqual(
        new Uint32Array(back.read().buffer),
        Uint32Array.from({ length: count }, (_, i) => i + 3),
      );
      // Many dispatches in one submission, each depending on the last, need more
      // descriptor sets than one pool starts with.
      const floats = device.allocate(16);
      floats.write(0, Float32Array.of(1, 2, 3, 4));
      await queue.submit(
        Array.from({ length: 40 }, () => ({
          op: 'dispatch' as const,
          pipeline: scale,
          bindings: [floats, floats],
          params: scaleParams(4, 1, 1),
          groups: [1, 1, 1] as [number, number, number],
        })),
      );
      t.deepEqual(new Float32Array(floats.read().buffer), Float32Array.of(41, 42, 43, 44));
    });

    it('runs a pipeline without buffers or parameters', async (t) => {
      await using device = open(timeline);
      const pipeline = await device.compile(emptyProgram());
      await device
        .createQueue()
        .submit([{ op: 'dispatch', pipeline, bindings: [], groups: [3, 2, 1] }]);
      t.equal(device.usage().pipelines, 1);
    });

    it('compiles off the event loop', async (t) => {
      await using device = open(timeline);
      const program = heavyProgram(HEAVY_STEPS);
      let ticks = 0;
      const interval = setInterval(() => ticks++, 1);
      const started = performance.now();
      const compiling = device.compile(program);
      const blocked = performance.now() - started;
      const pipeline = await compiling;
      const total = performance.now() - started;
      clearInterval(interval);
      t.ok(ticks > 0, `timers ran while the driver compiled (${ticks} in ${total.toFixed(1)} ms)`);
      t.ok(
        blocked < total / 2,
        `the call blocked the loop for ${blocked.toFixed(1)} of ${total.toFixed(1)} ms`,
      );
      const count = 256;
      const input = device.allocate(count * 4);
      const output = device.allocate(count * 4);
      input.write(
        0,
        Uint32Array.from({ length: count }, (_, i) => i * 7919),
      );
      await device.createQueue().submit([
        {
          op: 'dispatch',
          pipeline,
          bindings: [input, output],
          params: u32Params(count),
          groups: groupsFor(count),
        },
      ]);
      t.deepEqual(
        new Uint32Array(output.read().buffer),
        Uint32Array.from({ length: count }, (_, i) => heavyReference(i * 7919, HEAVY_STEPS)),
      );
    });

    it('waits for a compile in flight at dispose, and refuses its pipeline', async (t) => {
      const device = open(timeline);
      const compiling = device.compile(heavyProgram(HEAVY_STEPS));
      const disposing = device.dispose();
      await t.rejects(() => compiling, /disposed while compiling/);
      await disposing;
      t.deepEqual(device.usage(), {
        buffers: 0,
        bufferBytes: 0,
        pipelines: 0,
        queues: 0,
        pending: 0,
        compiling: 0,
        recordings: 0,
      });
    });

    it('waits for a dispatch in flight at dispose', async (t) => {
      const device = open(timeline);
      const pipeline = await device.compile(heavyProgram(HEAVY_STEPS));
      const count = 1 << 14;
      const input = device.allocate(count * 4);
      const output = device.allocate(count * 4);
      const order: string[] = [];
      const work = device
        .createQueue()
        .submit([
          {
            op: 'dispatch',
            pipeline,
            bindings: [input, output],
            params: u32Params(count),
            groups: groupsFor(count),
          },
        ])
        .then(() => order.push('dispatch'));
      t.ok(device.usage().pending > 0, 'the dispatch is in flight');
      await device.dispose().then(() => order.push('dispose'));
      await work;
      t.deepEqual(order, ['dispatch', 'dispose'], 'the dispatch retired before dispose finished');
      t.ok(output.closed && pipeline.closed, 'everything is released');
    });

    it('refuses a malformed module before it reaches the driver', async (t) => {
      await using device = open(timeline);
      const program = scaleProgram();
      t.throws(
        () => device.compile({ ...program, words: program.words.subarray(0, 4) }),
        /SPIR-V module/,
      );
      const corrupt = program.words.slice();
      corrupt[7] = 0xffff_0000;
      t.throws(() => device.compile({ ...program, words: corrupt }), /past end/);
      t.throws(() => device.compile({ ...program, entry: 'missing' }), /no entry point/);
      t.equal(device.usage().compiling, 0);
      t.equal(device.failure, null);
    });
  });
}

describe('vulkan compute across Realms', { skip }, () => {
  it('compiles and dispatches in several Realms at once', async (t) => {
    const steps = 500;
    const count = 128;
    const children = [1, 2, 3].map(
      () =>
        new Realm<typeof computeInChild>({
          entry: new URL('./fixtures/compute-child.ts', import.meta.url).pathname,
        }),
    );
    let ticks = 0;
    const interval = setInterval(() => ticks++, 1);
    try {
      // This Realm compiles too, while its children do.
      await using device = open();
      const [mine, ...theirs] = await Promise.all([
        device.compile(heavyProgram(HEAVY_STEPS)),
        ...children.map((child, i) => child.call({ seed: i * 1000, steps, count })),
      ]);
      t.equal(mine.entry, 'heavy');
      theirs.forEach((results, i) => {
        t.deepEqual(
          results,
          Array.from({ length: count }, (_, j) => heavyReference(i * 1000 + j, steps)),
          `child ${i} computed its own results`,
        );
      });
      t.ok(ticks > 0, 'this Realm kept running throughout');
    } finally {
      clearInterval(interval);
      for (const child of children) child.terminate();
    }
  });
});
