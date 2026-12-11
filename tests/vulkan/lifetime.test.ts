/**
 * Vulkan device lifetime against a stand-in loader: availability answers,
 * the result check on every call, draining dispose, deferred release,
 * ordering, and the bounded-wait, hang, and lost-device paths no real driver
 * produces on demand.
 */
import { describe, it } from 'fino:test/test';
import { tryOpenDevice, VulkanError, type VulkanDevice } from 'internal:vulkan';
import { makeVersion } from 'internal:vulkan/structs';
import { FakeVulkan, type FakeOptions } from './fake-vulkan.ts';

// Generous enough that a loaded machine never trips it; the hang tests shorten it.
const quick = { waitTimeoutMs: 10_000, waitSliceMs: 5 };
const hangMs = 60;
const sliceNs = 5_000_000n;

function open(
  fake: FakeVulkan,
  options: {
    timeline?: boolean;
    waitTimeoutMs?: number;
    waitSliceMs?: number;
    clock?: () => number;
  } = {},
): VulkanDevice {
  const opened = tryOpenDevice({ library: fake.library, ...quick, ...options });
  if (!opened.device) throw new Error(opened.reason);
  return opened.device;
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait for `condition`, which pumps re-arming their slices can briefly falsify. */
async function until(condition: () => boolean, ms = 2000): Promise<boolean> {
  for (const deadline = performance.now() + ms; performance.now() < deadline; await tick(1)) {
    if (condition()) return true;
  }
  return condition();
}

/** Observe a promise's state without consuming its rejection. */
function watch(promise: Promise<unknown>) {
  const state = { value: 'pending' as 'pending' | 'resolved' | 'rejected', error: null as unknown };
  promise.then(
    () => (state.value = 'resolved'),
    (error) => {
      state.value = 'rejected';
      state.error = error;
    },
  );
  return state;
}

function clean(t: any, fake: FakeVulkan) {
  t.deepEqual(fake.violations, [], 'no object was freed under the device');
  t.deepEqual(
    fake.live,
    Object.fromEntries(Object.keys(fake.live).map((kind) => [kind, 0])),
    'every native object was destroyed',
  );
  t.equal(fake.calls.at(-1), 'vkDestroyInstance', 'the instance is destroyed last');
}

const modes = [
  ['timeline', {}],
  ['fence', { timeline: false }],
] as const;

describe('vulkan availability (stand-in)', () => {
  it('answers with a reason when there is no loader, driver, device, or compute queue', (t) => {
    t.match(tryOpenDevice({ library: null }).reason!, /no Vulkan loader/);

    const noDriver = new FakeVulkan({ fail: { vkCreateInstance: -9 } });
    const none = tryOpenDevice({ library: noDriver.library });
    t.equal(none.device, null);
    t.match(none.reason!, /VK_ERROR_INCOMPATIBLE_DRIVER/);

    const cases: [FakeOptions, RegExp][] = [
      [{ devices: 0 }, /no physical device/],
      [{ compute: false }, /compute queue/],
    ];
    for (const [options, reason] of cases) {
      const fake = new FakeVulkan(options);
      const opened = tryOpenDevice({ library: fake.library });
      t.equal(opened.device, null);
      t.match(opened.reason!, reason);
      t.equal(fake.calls.at(-1), 'vkDestroyInstance', 'the instance is released');
    }
  });

  it('refuses a Realm that cannot wait off the event loop, releasing everything', async (t) => {
    const fake = new FakeVulkan();
    fake.waitError = new Error('async FFI is unavailable in a sandbox Realm');
    const opened = tryOpenDevice({ library: fake.library });
    t.equal(opened.device, null);
    t.match(opened.reason!, /native waits off the event loop.*sandbox Realm/);
    t.deepEqual(fake.violations, []);
    t.equal(fake.live.fences, 0, 'the probe fence is destroyed');
    t.equal(fake.live.devices, 0, 'the device is destroyed');
    t.equal(fake.calls.at(-1), 'vkDestroyInstance', 'the instance is released last');

    const usable = new FakeVulkan();
    const device = open(usable);
    t.ok(usable.calls.includes('vkWaitForFences'), 'opening probes a native wait');
    t.equal(usable.waits[0], 0n, 'the probe does not block');
    await device.dispose();
    clean(t, usable);
  });

  it('refuses an index past the devices present, releasing the instance', (t) => {
    const fake = new FakeVulkan();
    t.throws(
      () => tryOpenDevice({ library: fake.library, deviceIndex: 3 }),
      /device 3 does not exist/,
    );
    t.equal(fake.calls.at(-1), 'vkDestroyInstance');
    t.throws(() => tryOpenDevice({ library: fake.library, deviceIndex: -1 }), RangeError);
    t.throws(() => tryOpenDevice({ library: fake.library, waitTimeoutMs: 0 }), RangeError);
    t.throws(() => tryOpenDevice({ library: fake.library, waitSliceMs: Infinity }), RangeError);
    t.throws(
      () => tryOpenDevice({ library: fake.library, clock: 5 as never }),
      /Vulkan clock must be a function/,
    );
  });

  it('uses timeline semaphores only where the feature exists, and requests it', async (t) => {
    const cases: [string, FakeOptions, { timeline?: boolean }, 'timeline' | 'fence'][] = [
      ['supported', {}, {}, 'timeline'],
      ['declined', {}, { timeline: false }, 'fence'],
      ['feature missing', { timeline: false }, {}, 'fence'],
      ['Vulkan 1.1', { apiVersion: makeVersion(1, 1) }, {}, 'fence'],
    ];
    for (const [label, options, open_, sync] of cases) {
      const fake = new FakeVulkan(options);
      const device = open(fake, open_);
      t.equal(device.info.sync, sync, label);
      t.equal(fake.timelineEnabled, sync === 'timeline', `${label}: feature requested iff used`);
      const queue = device.createQueue();
      const src = device.allocate(8);
      const dst = device.allocate(8);
      src.write(0, Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8));
      await queue.submit([{ op: 'copy', src, dst, size: 8 }]);
      t.deepEqual([...dst.read()], [1, 2, 3, 4, 5, 6, 7, 8], `${label}: the copy ran`);
      await device.dispose();
      clean(t, fake);
    }
  });
});

describe('vulkan result checks (stand-in)', () => {
  it('throws on a failed creation call and releases what it had created', (t) => {
    for (const call of [
      'vkCreateDevice',
      'vkEnumeratePhysicalDevices',
      'vkEnumerateInstanceVersion',
    ]) {
      const fake = new FakeVulkan({ fail: { [call]: -3 } });
      t.throws(
        () => tryOpenDevice({ library: fake.library }),
        (error: unknown) =>
          error instanceof VulkanError &&
          error.call === call &&
          error.code === 'VK_ERROR_INITIALIZATION_FAILED',
        call,
      );
      t.equal(fake.live.devices, 0, `${call}: no device remains`);
      if (call !== 'vkEnumerateInstanceVersion') t.equal(fake.calls.at(-1), 'vkDestroyInstance');
    }
  });

  it('throws on a failed allocation step and frees the partial buffer', async (t) => {
    const steps: [string, number, string][] = [
      ['vkCreateBuffer', -2, 'VK_ERROR_OUT_OF_DEVICE_MEMORY'],
      ['vkAllocateMemory', -2, 'VK_ERROR_OUT_OF_DEVICE_MEMORY'],
      ['vkBindBufferMemory', -1, 'VK_ERROR_OUT_OF_HOST_MEMORY'],
      ['vkMapMemory', -5, 'VK_ERROR_MEMORY_MAP_FAILED'],
    ];
    for (const [call, result, code] of steps) {
      const fake = new FakeVulkan();
      const device = open(fake);
      fake.fail[call] = result;
      t.throws(
        () => device.allocate(16),
        (error: unknown) =>
          error instanceof VulkanError && error.call === call && error.code === code,
        call,
      );
      t.equal(fake.live.buffers, 0, `${call}: the buffer was destroyed`);
      t.equal(fake.live.memory, 0, `${call}: the memory was freed`);
      t.equal(device.usage().buffers, 0);
      delete fake.fail[call];
      await device.dispose();
      clean(t, fake);
    }
  });

  it('refuses an allocation larger than its heap without asking the driver', async (t) => {
    const fake = new FakeVulkan();
    const device = open(fake);
    t.throws(
      () => device.allocate(2 ** 41, { memory: 'device' }),
      (error: unknown) =>
        error instanceof VulkanError &&
        error.code === 'VK_ERROR_OUT_OF_DEVICE_MEMORY' &&
        /exceeds every eligible memory heap/.test(error.message),
    );
    t.notOk(fake.calls.includes('vkAllocateMemory'), 'no invalid allocation reached the driver');
    t.equal(fake.live.buffers, 0, 'the buffer was destroyed');
    await device.dispose();
    clean(t, fake);
  });

  it('throws on a failed queue creation and frees the command pool', async (t) => {
    for (const call of ['vkCreateCommandPool', 'vkCreateSemaphore']) {
      const fake = new FakeVulkan();
      const device = open(fake);
      fake.fail[call] = -1;
      t.throws(
        () => device.createQueue(),
        (error: unknown) => (error as VulkanError).call === call,
        call,
      );
      t.equal(fake.live.pools, 0, `${call}: no pool remains`);
      t.equal(device.usage().queues, 0);
      delete fake.fail[call];
      await device.dispose();
      clean(t, fake);
    }
  });

  for (const [mode, options] of modes) {
    it(`rejects a submission whose recording or submit fails, and recovers (${mode})`, async (t) => {
      // A fence is pooled once created, so its creation fails first.
      const calls = mode === 'fence' ? ['vkCreateFence'] : [];
      calls.push(
        'vkAllocateCommandBuffers',
        'vkBeginCommandBuffer',
        'vkEndCommandBuffer',
        'vkQueueSubmit',
      );
      const fake = new FakeVulkan();
      const device = open(fake, options);
      const queue = device.createQueue();
      const src = device.allocate(4);
      const dst = device.allocate(4);
      for (const call of calls) {
        fake.fail[call] = -1;
        await t.rejects(
          () => queue.submit([{ op: 'copy', src, dst, size: 4 }]),
          (error: unknown) => error instanceof VulkanError && error.call === call,
          call,
        );
        t.equal(fake.live.commandBuffers, 0, `${call}: the command buffer was freed`);
        t.equal(device.usage().pending, 0);
        t.equal(device.failure, null, `${call}: the device stays usable`);
        delete fake.fail[call];
      }
      src.write(0, Uint8Array.of(9, 8, 7, 6));
      await queue.submit([{ op: 'copy', src, dst, size: 4 }]);
      t.deepEqual([...dst.read()], [9, 8, 7, 6], 'a later submission runs');
      src.close();
      t.equal(fake.live.buffers, 1, 'failed submissions left no use on the buffer');
      await device.dispose();
      clean(t, fake);
    });

    it(`fails the device when completion cannot be read (${mode})`, async (t) => {
      const call = mode === 'timeline' ? 'vkGetSemaphoreCounterValue' : 'vkGetFenceStatus';
      const fake = new FakeVulkan();
      const device = open(fake, options);
      const queue = device.createQueue();
      const buffer = device.allocate(8);
      const other = device.allocate(8);
      fake.fail[call] = -1;
      await t.rejects(
        () => queue.submit([{ op: 'copy', src: buffer, dst: other, size: 8 }]),
        (error: unknown) => (error as VulkanError).call === call,
      );
      t.equal((device.failure as VulkanError).code, 'VK_ERROR_OUT_OF_HOST_MEMORY');
      t.throws(() => device.allocate(4), /VK_ERROR_OUT_OF_HOST_MEMORY/, 'later work is refused');
      t.throws(() => queue.submit([]), /VK_ERROR_OUT_OF_HOST_MEMORY/);
      delete fake.fail[call];
      await device.dispose();
      clean(t, fake);
    });
  }
});

describe('vulkan lifetime (stand-in)', () => {
  for (const [mode, options] of modes) {
    it(`dispose drains work in flight, then destroys in reverse dependency order (${mode})`, async (t) => {
      const fake = new FakeVulkan();
      fake.hold = true;
      const device = open(fake, options);
      const queue = device.createQueue();
      const host = device.allocate(16);
      const local = device.allocate(16, { memory: 'device' });
      host.write(0, new Uint8Array(16).fill(5));
      const order: string[] = [];
      const work = queue.submit([{ op: 'copy', src: host, dst: local, size: 16 }]);
      work.then(() => order.push('submission'));
      const disposing = device.dispose();
      disposing.then(() => order.push('dispose'));

      t.ok(device.disposed);
      t.equal(device.dispose(), disposing, 'disposing twice returns the same drain');
      t.throws(() => device.allocate(4), /disposed/, 'allocation after dispose throws');
      t.throws(() => device.createQueue(), /disposed/);
      t.throws(() => queue.submit([]), /disposed/);
      t.throws(() => host.read(), /disposed/);

      await tick(3 * quick.waitSliceMs);
      t.deepEqual(order, [], 'dispose waits for the submission');
      t.notOk(
        fake.calls.includes('vkDestroyBuffer'),
        'nothing is destroyed while work is in flight',
      );

      fake.complete();
      await disposing;
      t.deepEqual(
        order,
        ['submission', 'dispose'],
        'the submission settles before dispose resolves',
      );
      const last = (name: string) => fake.calls.lastIndexOf(name);
      for (const child of [
        'vkFreeCommandBuffers',
        'vkDestroyCommandPool',
        'vkDestroyBuffer',
        'vkFreeMemory',
      ]) {
        t.ok(
          last(child) >= 0 && last(child) < last('vkDestroyDevice'),
          `${child} precedes vkDestroyDevice`,
        );
      }
      t.ok(last('vkUnmapMemory') < last('vkFreeMemory'), 'memory is unmapped before it is freed');
      clean(t, fake);

      const calls = fake.calls.length;
      await device.dispose();
      t.equal(fake.calls.length, calls, 'a second dispose does nothing');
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

    it(`releases a closed buffer or queue only after its work completes (${mode})`, async (t) => {
      const fake = new FakeVulkan();
      fake.hold = true;
      const device = open(fake, options);
      const queue = device.createQueue();
      const src = device.allocate(8);
      const dst = device.allocate(8);
      src.write(0, Float32Array.of(1.5, -2));
      const work = queue.submit([{ op: 'copy', src, dst, size: 8 }]);
      src.close();
      src.close();
      queue.close();
      t.ok(src.closed && queue.closed);
      t.throws(() => src.read(), /closed/, 'a closed buffer refuses host access');
      t.throws(() => queue.submit([]), /closed/, 'a closed queue refuses submissions');
      const again = device.createQueue();
      t.throws(() => again.submit([{ op: 'copy', src, dst, size: 8 }]), /source is closed/);

      await tick(3 * quick.waitSliceMs);
      t.deepEqual(device.usage(), {
        buffers: 2,
        bufferBytes: 16,
        pipelines: 0,
        queues: 2,
        pending: 1,
        compiling: 0,
        recordings: 0,
      });
      t.notOk(fake.calls.includes('vkDestroyBuffer'), 'the buffer outlives its pending use');
      t.notOk(fake.calls.includes('vkDestroyCommandPool'), 'the queue outlives its pending work');

      fake.complete();
      await work;
      t.equal(
        fake.calls.filter((c) => c === 'vkDestroyBuffer').length,
        1,
        'the closed buffer is freed',
      );
      t.ok(fake.calls.includes('vkDestroyCommandPool'), 'the closed queue is freed');
      t.deepEqual(device.usage(), {
        buffers: 1,
        bufferBytes: 8,
        pipelines: 0,
        queues: 1,
        pending: 0,
        compiling: 0,
        recordings: 0,
      });
      t.deepEqual([...new Float32Array(dst.read().buffer)], [1.5, -2], 'the copy completed first');
      t.deepEqual(fake.violations, []);
      await device.dispose();
      clean(t, fake);
    });

    it(`resolves submissions in order with barriers between commands (${mode})`, async (t) => {
      const fake = new FakeVulkan();
      fake.hold = true;
      const device = open(fake, options);
      const queue = device.createQueue();
      const [a, b, c, d] = [0, 1, 2, 3].map(() => device.allocate(4));
      a!.write(0, Uint32Array.of(42));
      const order: number[] = [];
      const first = queue.submit([
        { op: 'copy', src: a!, dst: b!, size: 4 },
        { op: 'copy', src: b!, dst: c!, size: 4 },
        { op: 'copy', src: c!, dst: d!, size: 4 },
      ]);
      const rest = [1, 2, 3].map(() => queue.submit([]));
      [first, ...rest].forEach((p, i) => p.then(() => order.push(i)));
      t.deepEqual(
        fake.barriers(),
        [4, 2, 2, 2],
        'a leading, a trailing, and one barrier between commands',
      );

      fake.complete(1);
      await first;
      await tick(3 * quick.waitSliceMs);
      t.deepEqual(order, [0], 'only the completed submission resolves');
      fake.complete();
      await Promise.all(rest);
      t.deepEqual(order, [0, 1, 2, 3], 'submissions resolve in order');
      t.equal(new Uint32Array(d!.read().buffer)[0], 42, 'each copy saw the one before it');
      await device.dispose();
      clean(t, fake);
    });

    it(
      `completes a submission made as the previous one resolves (${mode})`,
      { timeout: 5000 },
      async (t) => {
        const fake = new FakeVulkan();
        const device = open(fake, { ...options, waitTimeoutMs: 1000 });
        const queue = device.createQueue();
        const buffer = device.allocate(4);
        for (let i = 0; i < 4; i++) {
          buffer.write(0, Uint32Array.of(i));
          // Submitting in the resolution's continuation must still start a wait.
          await queue.submit([]);
        }
        const chained = await queue.submit([]).then(() => queue.submit([]).then(() => 'done'));
        t.equal(chained, 'done');
        t.equal(device.failure, null, 'nothing timed out');
        await device.dispose();
        clean(t, fake);
      },
    );

    it(`waits only in bounded slices, one pump per queue (${mode})`, async (t) => {
      const fake = new FakeVulkan();
      fake.hold = true;
      const device = open(fake, options);
      const probes = fake.waits.length;
      const queues = [device.createQueue(), device.createQueue()];
      const work = queues.flatMap((queue) => [
        queue.submit([]),
        queue.submit([]),
        queue.submit([]),
      ]);
      await tick(4 * quick.waitSliceMs);
      t.ok(fake.waiting <= queues.length, `at most one native wait per queue (${fake.waiting})`);
      fake.complete();
      await Promise.all(work);
      t.ok(fake.waits.length > probes, 'completion was waited for');
      t.ok(
        fake.waits.slice(probes).every((ns) => ns > 0n && ns <= sliceNs),
        'every native wait had a finite timeout within the slice',
      );
      await device.dispose();
      clean(t, fake);
    });

    it(
      `rejects work on a device that stops making progress, and leaks rather than frees (${mode})`,
      { timeout: 10_000 },
      async (t) => {
        const fake = new FakeVulkan();
        fake.hold = true;
        // Only the test moves this clock until the verdict, so a stalled
        // Realm can neither bring the verdict early nor make it late.
        let now = 0;
        let clock = () => now;
        const device = open(fake, { ...options, waitTimeoutMs: hangMs, clock: () => clock() });
        const queue = device.createQueue();
        const other = device.createQueue();
        const buffer = device.allocate(4);
        const target = device.allocate(4);
        const stuck = watch(queue.submit([{ op: 'copy', src: buffer, dst: target, size: 4 }]));
        const behind = watch(other.submit([]));
        now = hangMs - 1;
        // Both pumps re-arm 5 ms slices, checking for a hang after each.
        const waits = fake.waits.length;
        await until(() => fake.waits.length >= waits + 4, 8000);
        t.equal(device.failure, null, 'not hung before the timeout');
        t.equal(stuck.value, 'pending', 'the work is still pending');
        now = hangMs;
        await until(() => stuck.value !== 'pending', 8000);
        t.equal(stuck.value, 'rejected', 'rejected once the timeout passes');
        t.ok(
          stuck.error instanceof VulkanError &&
            stuck.error.code === 'VK_TIMEOUT' &&
            /no progress for 60 ms/.test(stuck.error.message),
          'with a VK_TIMEOUT naming the timeout',
        );
        // Dispose's salvage wait needs time to pass again.
        clock = () => performance.now();
        await tick();
        t.equal(behind.value, 'rejected', 'work on other queues is rejected too');
        t.equal(device.failure?.code, 'VK_TIMEOUT');
        t.throws(() => device.allocate(4), /no progress/);
        buffer.close();

        await t.rejects(() => device.dispose(), /leaked/);
        t.notOk(
          fake.calls.includes('vkDestroyDevice'),
          'the device is not destroyed under hung work',
        );
        t.notOk(fake.calls.includes('vkDestroyBuffer'), 'nothing the hung work uses is freed');
        t.deepEqual(fake.violations, []);
        await t.rejects(() => device.dispose(), /leaked/, 'dispose stays settled');
        t.ok(
          fake.waits.every((ns) => ns <= sliceNs),
          'no wait was unbounded',
        );
      },
    );

    it(
      `frees everything when hung work completes while dispose waits (${mode})`,
      { timeout: 10_000 },
      async (t) => {
        const fake = new FakeVulkan();
        fake.hold = true;
        const device = open(fake, { ...options, waitTimeoutMs: 500 });
        const queue = device.createQueue();
        const src = device.allocate(4);
        const dst = device.allocate(4);
        await t.rejects(() => queue.submit([{ op: 'copy', src, dst, size: 4 }]), /no progress/);
        setTimeout(() => fake.complete(), 10);
        await device.dispose();
        clean(t, fake);
      },
    );

    it(`rejects every pending submission when the device is lost, then frees it all (${mode})`, async (t) => {
      const fake = new FakeVulkan();
      fake.hold = true;
      const device = open(fake, options);
      const first = device.createQueue();
      const second = device.createQueue();
      const src = device.allocate(4);
      const dst = device.allocate(4);
      const a = first.submit([{ op: 'copy', src, dst, size: 4 }]);
      const b = second.submit([{ op: 'copy', src: dst, dst: src, size: 4 }]);
      const lost = (error: unknown) =>
        error instanceof VulkanError && error.code === 'VK_ERROR_DEVICE_LOST';
      src.close();
      second.close();
      t.ok(await until(() => fake.waiting === 2), 'both queues are waiting natively');
      fake.lose();
      await t.rejects(() => a, lost);
      await t.rejects(() => b, lost, 'the other queue rejects as well');
      t.equal(device.failure?.code, 'VK_ERROR_DEVICE_LOST');
      t.deepEqual(fake.violations, [], 'nothing was freed under a native wait');
      await device.dispose();
      clean(t, fake);
    });

    it(
      `keeps work an unexplained wait failure may still use, and leaks it (${mode})`,
      { timeout: 10_000 },
      async (t) => {
        const fake = new FakeVulkan();
        fake.hold = true;
        const device = open(fake, { ...options, waitTimeoutMs: hangMs });
        const queue = device.createQueue();
        const src = device.allocate(4);
        const dst = device.allocate(4);
        const cause = new Error('async FFI is unavailable in a sandbox Realm');
        fake.waitError = cause;
        const work = queue.submit([{ op: 'copy', src, dst, size: 4 }]);
        await t.rejects(
          () => work,
          (error: unknown) =>
            error instanceof VulkanError &&
            error.code === 'VK_ERROR_UNKNOWN' &&
            error.cause === cause,
        );
        t.equal(device.failure?.code, 'VK_ERROR_UNKNOWN', 'the device refuses later work');
        src.close();
        queue.close();
        await t.rejects(() => device.dispose(), /leaked/);
        for (const call of [
          'vkFreeCommandBuffers',
          'vkDestroyBuffer',
          'vkDestroyCommandPool',
          'vkDestroySemaphore',
          'vkDestroyDevice',
        ]) {
          t.notOk(fake.calls.includes(call), `${call} was not called under possibly live work`);
        }
        t.equal(fake.live.commandBuffers, 1, 'the command buffer is kept');
        t.deepEqual(fake.violations, []);
      },
    );

    it(`does not treat a waiting queue as hung while another queue retires work (${mode})`, async (t) => {
      const fake = new FakeVulkan();
      fake.hold = true;
      const timeout = 200;
      // Hang detection reads this clock, so only the test ages the wait; a
      // stalled Realm cannot.
      let now = 0;
      const device = open(fake, { ...options, waitTimeoutMs: timeout, clock: () => now });
      const busy = device.createQueue();
      const waiting = device.createQueue();
      // The shared VkQueue finishes the backlog first, one submission per
      // three quarters of a timeout, so the waiting queue's head sits for
      // several timeouts while no gap between retirements reaches one.
      const backlog = Array.from({ length: 10 }, () => watch(busy.submit([])));
      const last = watch(waiting.submit([]));
      for (const [index, submission] of backlog.entries()) {
        now += (timeout * 3) / 4;
        // Both pumps re-arm 5 ms slices, checking for a hang after each.
        const waits = fake.waits.length;
        await until(() => fake.waits.length >= waits + 4);
        t.equal(device.failure, null, `not hung ${now} ms after the waiting head was submitted`);
        fake.complete(1);
        t.ok(await until(() => submission.value === 'resolved'), `backlog ${index} retires`);
      }
      t.equal(last.value, 'pending', 'the waiting queue waited through every retirement');
      t.ok(now > 2 * timeout, 'its head waited for more than two timeouts');
      fake.complete(1);
      t.ok(await until(() => last.value === 'resolved'), 'then its own work completes');
      t.equal(device.failure, null, 'the device is not declared hung');
      await device.dispose();
      clean(t, fake);
    });

    // After a stall, both pumps' waits come due together, and the waiting
    // queue's continuation can run before the busy queue's has retired what
    // the device finished meanwhile.
    async function stalledSiblings(gpuFinishes: boolean) {
      const fake = new FakeVulkan();
      fake.hold = true;
      const timeout = 200;
      let now = 0;
      const device = open(fake, {
        ...options,
        waitTimeoutMs: timeout,
        waitSliceMs: timeout,
        clock: () => now,
      });
      const busy = device.createQueue();
      const waiting = device.createQueue();
      const first = watch(busy.submit([]));
      const second = watch(busy.submit([]));
      const last = watch(waiting.submit([]));
      await until(() => fake.waiting === 2);
      // Re-arm the busy queue's whole-timeout wait after the waiting queue's,
      // so the waiting queue's wait times out first.
      await tick(5);
      fake.complete(1);
      await until(() => first.value === 'resolved' && fake.waiting === 2);
      now += timeout + 100;
      if (gpuFinishes) fake.complete(1, { wake: false });
      await until(() => second.value !== 'pending' || device.failure !== null, 2000);
      return { fake, device, second, last };
    }

    it(`counts work another queue finished before its pump saw it (${mode})`, async (t) => {
      const { fake, device, second, last } = await stalledSiblings(true);
      t.equal(device.failure, null, 'finished work on the busy queue is progress');
      t.equal(second.value, 'resolved', 'the busy queue retires it on its next turn');
      fake.complete(1);
      t.ok(await until(() => last.value === 'resolved'), 'the waiting queue completes');
      await device.dispose();
      clean(t, fake);
    });

    it(`still treats the device as hung when no queue finished anything (${mode})`, async (t) => {
      const { fake, device, second, last } = await stalledSiblings(false);
      t.equal(device.failure?.code, 'VK_TIMEOUT', 'the device is declared hung');
      await tick();
      t.equal(second.value, 'rejected', 'pending work on the busy queue is rejected');
      t.equal(last.value, 'rejected', 'pending work on the waiting queue is rejected');
      fake.hold = false;
      fake.complete();
      await device.dispose();
      clean(t, fake);
    });

    it(`counts unretired work once, so a stuck sibling pump cannot defer a hang (${mode})`, async (t) => {
      const fake = new FakeVulkan();
      fake.hold = true;
      const timeout = 200;
      let now = 0;
      const device = open(fake, {
        ...options,
        waitTimeoutMs: timeout,
        waitSliceMs: 20,
        clock: () => now,
      });
      const busy = device.createQueue();
      const waiting = device.createQueue();
      const first = watch(busy.submit([]));
      const second = watch(busy.submit([]));
      await until(() => fake.waiting === 1, 8000);
      // Stall only the busy queue's next wait before submitting on `waiting` so
      // a loaded CI host cannot let `waiting`'s timer expire during `stallWaits`
      // and accidentally stall `waiting` itself.
      fake.stallWaits = true;
      fake.complete(1);
      await until(() => first.value === 'resolved' && fake.waiting === 1, 8000);
      fake.stallWaits = false;
      // The GPU finishes `second`, but `busy`'s pump is stuck and cannot retire it.
      fake.complete(1, { wake: false });
      const last = watch(waiting.submit([]));
      await until(() => fake.waiting === 2, 8000);
      const waits = fake.waits.length;
      now += timeout + 100;
      await until(() => fake.waits.length > waits || device.failure !== null, 8000);
      t.equal(device.failure, null, 'the finished head counts as progress once');
      now += timeout;
      await until(() => last.value !== 'pending', 8000);
      t.equal(device.failure?.code, 'VK_TIMEOUT', 'hung one timeout after that progress');
      t.equal(last.value, 'rejected', 'the waiting queue is rejected');
      t.equal(second.value, 'rejected', 'the unretired submission is rejected too');
      fake.releaseStalledWaits();
      fake.hold = false;
      fake.complete();
      await device.dispose();
      clean(t, fake);
    });

    it(`fails the device when a submit reports it lost (${mode})`, async (t) => {
      const fake = new FakeVulkan();
      fake.hold = true;
      const device = open(fake, options);
      const queue = device.createQueue();
      const pending = watch(queue.submit([]));
      await tick(2);
      fake.fail.vkQueueSubmit = -4;
      await t.rejects(() => queue.submit([]), /VK_ERROR_DEVICE_LOST/);
      await tick();
      t.equal(pending.value, 'rejected', 'earlier pending work is rejected');
      t.equal(device.failure?.code, 'VK_ERROR_DEVICE_LOST');
      await device.dispose();
      clean(t, fake);
    });
  }
});

describe('vulkan programmer errors (stand-in)', () => {
  it('throws synchronously before recording anything', async (t) => {
    const fake = new FakeVulkan();
    const device = open(fake);
    const foreign = open(new FakeVulkan());
    const queue = device.createQueue();
    const host = device.allocate(16);
    const local = device.allocate(16, { memory: 'device' });

    t.throws(() => device.allocate(-1), RangeError);
    t.throws(() => device.allocate(1.5), RangeError);
    t.throws(() => device.allocate(4, { memory: 'shared' as never }), TypeError);
    t.throws(() => local.read(), /not host-visible/);
    t.throws(() => host.read(8, 9), RangeError);
    t.throws(() => host.write(15, Uint8Array.of(1, 2)), RangeError);
    t.throws(() => host.write(0, [1] as never), TypeError);

    const before = fake.calls.filter((c) => c === 'vkAllocateCommandBuffers').length;
    t.throws(() => queue.submit(null as never), TypeError);
    t.throws(() => queue.submit([{ op: 'fill' } as never]), /unknown op/);
    t.throws(
      () => queue.submit([{ op: 'copy', src: host, dst: {} as never, size: 4 }]),
      /not a Vulkan buffer/,
    );
    t.throws(
      () => queue.submit([{ op: 'copy', src: host, dst: foreign.allocate(16), size: 4 }]),
      /another device/,
    );
    t.throws(
      () => queue.submit([{ op: 'copy', src: host, dst: local, dstOffset: 8, size: 9 }]),
      /past the end/,
    );
    t.throws(() => queue.submit([{ op: 'copy', src: host, dst: local, size: -1 }]), RangeError);
    t.throws(
      () =>
        queue.submit([{ op: 'copy', src: host, dst: host, srcOffset: 0, dstOffset: 4, size: 8 }]),
      /overlap/,
    );
    t.equal(
      fake.calls.filter((c) => c === 'vkAllocateCommandBuffers').length,
      before,
      'a refused submission records nothing',
    );

    host.write(0, Uint8Array.of(1, 2, 3, 4));
    await queue.submit([
      { op: 'copy', src: host, dst: host, srcOffset: 0, dstOffset: 8, size: 4 },
      { op: 'copy', src: host, dst: local, size: 0 },
    ]);
    t.deepEqual([...host.read(8, 4)], [1, 2, 3, 4], 'disjoint ranges of one buffer copy');
    t.equal(host.read(16).byteLength, 0, 'an empty read at the end is allowed');
    await device.dispose();
    await foreign.dispose();
    clean(t, fake);
  });
});
