/**
 * The Vulkan layer on a real device: memory, copies, ordering, concurrency,
 * deferred release, and draining dispose, under both completion paths.
 *
 * Without a device the device suites skip with the reason, unless
 * `FINO_REQUIRE_VULKAN=1` is set, in which case the availability test fails:
 * a driver that failed to install must not look like a passing run. CI runs
 * this file on Mesa's lavapipe with that requirement.
 */
import { describe, it } from 'fino:test/test';
import { env, execPath, Process } from 'fino:process';
import { tryOpenDevice, VulkanError, type VulkanDevice } from 'internal:vulkan';

const probe = tryOpenDevice();
// Without a device the suites still register, as skipped with the reason.
const syncs = probe.device?.info.sync === 'fence' ? [false] : [true, false];
const skip = probe.device ? false : `no Vulkan device: ${probe.reason}`;
await probe.device?.dispose();

function open(timeline: boolean): VulkanDevice {
  const opened = tryOpenDevice({ timeline });
  if (!opened.device) throw new Error(opened.reason);
  return opened.device;
}

function pattern(length: number, seed: number): Uint8Array {
  return Uint8Array.from({ length }, (_, i) => (i * 31 + seed) & 0xff);
}

describe('vulkan availability', () => {
  it('opens a device, or explains why not', async (t) => {
    if (!probe.device) {
      t.match(probe.reason, /\w/, 'a reason is given');
      t.ok(
        env.FINO_REQUIRE_VULKAN !== '1',
        `FINO_REQUIRE_VULKAN=1 requires a Vulkan device: ${probe.reason}`,
      );
      return;
    }
    const { info } = probe.device;
    t.match(info.name, /\S/);
    t.match(info.apiVersion, /^1\.\d+$/);
    t.ok(['timeline', 'fence'].includes(info.sync));
    t.ok(['other', 'integrated', 'discrete', 'virtual', 'cpu'].includes(info.type));
    t.ok(probe.device.disposed);
  });

  it('loads only FINO_VULKAN_LIBRARY when set, and imports without one', async (t) => {
    const missing = '/nonexistent/fino-vulkan-loader.so';
    const fixture = new URL('./fixtures/unavailable.ts', import.meta.url).pathname;
    const proc = new Process(execPath, ['test', '--show-output=always', fixture], {
      env: { PATH: env.PATH ?? '/usr/bin:/bin', FINO_VULKAN_LIBRARY: missing },
    });
    proc.stdin.close();
    let out = '';
    for await (const chunk of proc.stdout) out += new TextDecoder().decode(chunk);
    for await (const _ of proc.stderr) {
    }
    t.equal((await proc.wait()).code, 0, out);
    const reason = /^# REASON (.*)$/m.exec(out)?.[1] ?? '';
    t.match(reason, /no Vulkan loader could be opened/);
    t.ok(reason.includes(missing), 'the override is the path tried');
    t.notOk(/libvulkan\.(so\.1|1\.dylib):/.test(reason), 'no fallback past an explicit override');
    t.match(out, /^# DEVICE null$/m);
  });
});

for (const timeline of syncs) {
  const mode = timeline ? 'timeline' : 'fence';
  describe(`vulkan device (${mode})`, { skip }, () => {
    it('round-trips bytes through device-local memory at offsets', async (t) => {
      await using device = open(timeline);
      t.equal(device.info.sync, mode);
      const queue = device.createQueue();
      for (const size of [1, 13, 4096, 1 << 20]) {
        const up = device.allocate(size + 8);
        const local = device.allocate(size + 16, { memory: 'device' });
        const down = device.allocate(size);
        const data = pattern(size, size);
        up.write(8, data);
        await queue.submit([
          { op: 'copy', src: up, srcOffset: 8, dst: local, dstOffset: 16, size },
          { op: 'copy', src: local, srcOffset: 16, dst: down, size },
        ]);
        t.deepEqual(down.read(), data, `${size} bytes survived the round trip`);
        up.close();
        local.close();
        down.close();
      }
      t.deepEqual(device.usage(), {
        buffers: 0,
        bufferBytes: 0,
        pipelines: 0,
        queues: 1,
        pending: 0,
        compiling: 0,
        recordings: 0,
      });
    });

    it('orders commands in a submission and submissions on a queue', async (t) => {
      await using device = open(timeline);
      const queue = device.createQueue();
      const size = 1 << 16;
      const [a, b, c, d, e] = [0, 1, 2, 3, 4].map((i) =>
        device.allocate(size, { memory: i % 2 ? 'device' : 'host' }),
      );
      const data = pattern(size, 7);
      a!.write(0, data);
      const order: number[] = [];
      const work = [
        queue.submit([
          { op: 'copy', src: a!, dst: b!, size },
          { op: 'copy', src: b!, dst: c!, size },
        ]),
        queue.submit([{ op: 'copy', src: c!, dst: d!, size }]),
        queue.submit([{ op: 'copy', src: d!, dst: e!, size }]),
        ...Array.from({ length: 17 }, () => queue.submit([])),
      ];
      work.forEach((promise, index) => promise.then(() => order.push(index)));
      await work.at(-1);
      t.deepEqual(e!.read(), data, 'each copy saw every copy before it');
      t.deepEqual(
        order,
        Array.from({ length: work.length }, (_, i) => i),
        'submissions resolve in order',
      );
    });

    it('keeps every queue’s work when queues submit concurrently', async (t) => {
      await using device = open(timeline);
      const size = 4096;
      const lanes = Array.from({ length: 4 }, (_, lane) => {
        const queue = device.createQueue();
        const src = device.allocate(size);
        const mid = device.allocate(size, { memory: 'device' });
        const dsts = Array.from({ length: 8 }, () => device.allocate(size));
        src.write(0, pattern(size, lane));
        return { lane, queue, src, mid, dsts };
      });
      await Promise.all(
        lanes.flatMap(({ queue, src, mid, dsts }) =>
          dsts.map((dst) =>
            queue.submit([
              { op: 'copy', src, dst: mid, size },
              { op: 'copy', src: mid, dst, size },
            ]),
          ),
        ),
      );
      for (const { lane, dsts } of lanes) {
        t.ok(
          dsts.every((dst) => dst.read().every((byte, i) => byte === ((i * 31 + lane) & 0xff))),
          `lane ${lane} copied intact`,
        );
      }
      t.equal(device.usage().pending, 0);
    });

    it('releases closed buffers and queues once their work completes', async (t) => {
      await using device = open(timeline);
      const queue = device.createQueue();
      const size = 8 << 20;
      const src = device.allocate(size, { memory: 'device' });
      const dst = device.allocate(size, { memory: 'device' });
      const work = queue.submit([{ op: 'copy', src, dst, size }]);
      src.close();
      dst.close();
      queue.close();
      t.deepEqual(
        device.usage(),
        {
          buffers: 2,
          bufferBytes: 2 * size,
          pipelines: 0,
          queues: 1,
          pending: 1,
          compiling: 0,
          recordings: 0,
        },
        'nothing is released while the copy is pending',
      );
      t.throws(() => queue.submit([]), /closed/);
      await work;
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

    it('drains work in flight on dispose, and refuses use afterwards', async (t) => {
      const device = open(timeline);
      const queue = device.createQueue();
      const size = 16 << 20;
      const src = device.allocate(size, { memory: 'device' });
      const dst = device.allocate(size, { memory: 'device' });
      const host = device.allocate(16);
      const order: string[] = [];
      const work = Array.from({ length: 4 }, (_, i) =>
        queue
          .submit([{ op: 'copy', src: i % 2 ? dst : src, dst: i % 2 ? src : dst, size }])
          .then(() => order.push(`submission ${i}`)),
      );
      const disposing = device.dispose();
      t.equal(device.dispose(), disposing, 'a second dispose is the same drain');
      t.throws(() => device.allocate(4), /disposed/);
      t.throws(() => device.createQueue(), /disposed/);
      t.throws(() => queue.submit([]), /disposed/);
      t.throws(() => host.write(0, new Uint8Array(4)), /disposed/);
      await disposing.then(() => order.push('dispose'));
      await Promise.all(work);
      t.deepEqual(order, [
        'submission 0',
        'submission 1',
        'submission 2',
        'submission 3',
        'dispose',
      ]);
      t.deepEqual(device.usage(), {
        buffers: 0,
        bufferBytes: 0,
        pipelines: 0,
        queues: 0,
        pending: 0,
        compiling: 0,
        recordings: 0,
      });
      await device.dispose();
    });

    it('refuses an allocation larger than its heap, leaking nothing', async (t) => {
      await using device = open(timeline);
      t.throws(
        () => device.allocate(2 ** 52, { memory: 'device' }),
        (error: unknown) =>
          error instanceof VulkanError && error.code === 'VK_ERROR_OUT_OF_DEVICE_MEMORY',
      );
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
  });
}
