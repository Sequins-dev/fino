/**
 * The GPU driver contract on Vulkan, against a stand-in loader: which
 * devices it refuses and why, what it reports, staging pooled per queue,
 * replays held behind their own unread results and the work behind them,
 * and release of every native object on close, loss, and dispose. The
 * contract itself runs on a real device in `backend.test.ts`.
 */
import { describe, it } from 'fino:test/test';
import type { GpuDriver } from 'internal:gpu/driver';
import { tryOpenVulkanDriver } from 'internal:gpu/vulkan';
import { makeVersion } from 'internal:vulkan/structs';
import { FakeVulkan, type FakeOptions } from './fake-vulkan.ts';
import { registerFakeKernels, scaleParams, scaleProgram } from './kernels.ts';

const quick = { waitTimeoutMs: 10_000, waitSliceMs: 5 };

function open(
  options: FakeOptions = {},
  maxPooledStaging?: number,
): { fake: FakeVulkan; driver: GpuDriver } {
  const fake = new FakeVulkan(options);
  const opened = tryOpenVulkanDriver({
    library: fake.library,
    ...quick,
    ...(maxPooledStaging === undefined ? {} : { maxPooledStaging }),
  });
  if (!opened.driver) throw new Error(opened.reason);
  return { fake, driver: opened.driver };
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait for `condition`, polling the stand-in's progress. */
async function until(condition: () => boolean, ms = 2000): Promise<boolean> {
  for (const deadline = performance.now() + ms; performance.now() < deadline; await tick(1)) {
    if (condition()) return true;
  }
  return condition();
}

function clean(t: any, fake: FakeVulkan) {
  t.deepEqual(fake.violations, [], 'no object was misused');
  t.deepEqual(
    fake.live,
    Object.fromEntries(Object.keys(fake.live).map((kind) => [kind, 0])),
    'every native object was destroyed',
  );
  t.equal(fake.calls.at(-1), 'vkDestroyInstance', 'the instance is destroyed last');
}

const bytes = (...values: number[]) => Uint8Array.from(values);
const created = (fake: FakeVulkan) => fake.calls.filter((call) => call === 'vkCreateBuffer').length;

describe('vulkan driver (stand-in)', () => {
  it('refuses a device its kernels cannot run on, with the reason, releasing it', (t) => {
    const cases: [string, FakeOptions, RegExp][] = [
      ['Vulkan 1.0', { apiVersion: makeVersion(1, 0) }, /SPIR-V older than the 1\.3/],
      ['no 8-bit storage', { features: { storageBuffer8BitAccess: false } }, /no 8-bit storage/],
      [
        'no NaN preservation',
        { infNanPreserve: { f16: true, f32: false } },
        /cannot be asked to preserve NaN/,
      ],
      [
        'MoltenVK before 1.4',
        { driver: { id: 14, name: 'MoltenVK', version: 10205 } },
        /runs MoltenVK 1\.2\.5, which compiles kernels with fast math/,
      ],
    ];
    for (const [label, options, reason] of cases) {
      const fake = new FakeVulkan(options);
      const opened = tryOpenVulkanDriver({ library: fake.library, ...quick });
      t.equal(opened.driver, null, label);
      t.match(opened.reason!, reason, label);
      clean(t, fake);
    }
  });

  it('accepts MoltenVK from 1.4, and another driver at any version', async (t) => {
    for (const driver of [
      { id: 14, name: 'MoltenVK', version: 10400 },
      { id: 13, name: 'llvmpipe', version: 10205 },
    ]) {
      const fake = new FakeVulkan({ driver });
      const opened = tryOpenVulkanDriver({ library: fake.library, ...quick });
      t.equal(opened.reason, null, driver.name);
      await opened.driver!.dispose();
      clean(t, fake);
    }
  });

  it('reports the device, its limits, and 16-bit floats only where they are preserved', async (t) => {
    const { fake, driver } = open({
      limits: {
        minStorageBufferOffsetAlignment: 64,
        maxComputeWorkGroupCount: [1000, 65535, 65535],
        maxPushConstantsSize: 128,
        maxStorageBufferRange: 1 << 20,
        maxComputeWorkGroupInvocations: 256,
      },
    });
    t.equal(driver.info.name, 'vulkan: stand-in');
    t.equal(driver.info.dialect, 'spirv');
    t.deepEqual(driver.info.limits, {
      maxBufferBytes: 1 << 20,
      maxWorkgroupThreads: 256,
      maxParamBytes: 128,
      maxGroups: 1000,
      bindingAlignment: 64,
    });
    t.deepEqual(driver.info.features, { f16: true, subgroups: false, atomicFloat: false });
    await driver.dispose();
    clean(t, fake);

    for (const options of [
      { infNanPreserve: { f16: false, f32: true } },
      { features: { shaderFloat16: false } },
    ] satisfies FakeOptions[]) {
      const { fake, driver } = open(options);
      t.equal(driver.info.features.f16, false, JSON.stringify(options));
      t.equal(driver.info.limits.bindingAlignment, 16, 'never below 16');
      await driver.dispose();
      clean(t, fake);
    }
  });

  it('runs a submission as one command buffer, staging through pooled host buffers', async (t) => {
    const { fake, driver } = open();
    const queue = driver.createQueue();
    const buffer = driver.createBuffer(8);
    const roundTrip = (value: number) =>
      queue.submit([
        { kind: 'write', buffer, data: bytes(value, value) },
        { kind: 'read', buffer, byteLength: 2 },
      ]);
    t.deepEqual([...(await roundTrip(1))[0]!], [1, 1]);
    const before = created(fake);
    t.deepEqual([...(await roundTrip(2))[0]!], [2, 2]);
    t.equal(created(fake), before, 'the staging buffer was reused');

    fake.hold = true;
    const held = roundTrip(3);
    await until(() => fake.pending === 1);
    t.deepEqual(fake.recorded(), [['copy', 'copy']], 'write and read in one submission');
    fake.complete();
    t.deepEqual([...(await held)[0]!], [3, 3]);

    // Six at once need six staging buffers; four stay pooled.
    const all = Array.from({ length: 6 }, (_, i) => roundTrip(10 + i));
    await until(() => fake.pending === 6);
    t.equal(fake.live.buffers, 1 + 6);
    fake.complete();
    const results = await Promise.all(all);
    t.deepEqual(
      results.map((reads) => reads[0]![0]),
      [10, 11, 12, 13, 14, 15],
    );
    t.equal(fake.live.buffers, 1 + 4, 'the pool keeps four');
    queue.close();
    t.equal(fake.live.buffers, 1, 'closing the queue frees its staging');
    await driver.dispose();
    clean(t, fake);
  });

  it('stages a transfer above the pooled size in its own buffer, closed after use', async (t) => {
    const { fake, driver } = open({}, 8192);
    const queue = driver.createQueue();
    const buffer = driver.createBuffer(8192 + 64);
    const data = new Uint8Array(8192 + 64).fill(7);
    for (let round = 0; round < 2; round++) {
      const before = created(fake);
      const [read] = await queue.submit([
        { kind: 'write', buffer, data },
        { kind: 'read', buffer, byteLength: data.byteLength },
      ]);
      t.deepEqual([...read!], [...data]);
      t.equal(created(fake), before + 1, `round ${round} staged in a new buffer`);
      t.equal(fake.live.buffers, 1, 'and closed it rather than pooling it');
    }
    queue.close();
    await driver.dispose();
    clean(t, fake);
  });

  it('holds a replay with reads until the last one is read back, and work behind it', async (t) => {
    const { fake, driver } = open();
    const queue = driver.createQueue();
    const x = driver.createBuffer(4);
    const recording = queue.capture([
      { kind: 'write', buffer: x, data: bytes(7, 7) },
      { kind: 'read', buffer: x, byteLength: 2 },
    ]);
    fake.hold = true;
    const first = queue.replay(recording);
    const second = queue.replay(recording);
    const after = queue.submit([{ kind: 'write', buffer: x, data: bytes(1) }]);
    await tick(5);
    t.equal(fake.pending, 1, 'the second replay waits for the first to be read');
    fake.complete(1);
    await until(() => fake.pending === 2);
    t.deepEqual(fake.recorded(), [['copy', 'copy'], ['copy']], 'the replay is issued first');
    fake.complete();
    const [a, b] = await Promise.all([first, second, after]);
    t.deepEqual([...a![0]!], [7, 7]);
    t.deepEqual([...b![0]!], [7, 7]);
    t.deepEqual(fake.violations, []);
    recording.close();
    await driver.dispose();
    clean(t, fake);
  });

  it('does not hold replays without reads, which share their command buffer', async (t) => {
    const { fake, driver } = open();
    const queue = driver.createQueue();
    const x = driver.createBuffer(4);
    const recording = queue.capture([{ kind: 'write', buffer: x, data: bytes(5) }]);
    fake.hold = true;
    const replays = [queue.replay(recording), queue.replay(recording)];
    await until(() => fake.pending === 2);
    t.equal(fake.pending, 2, 'both replays are pending at once');
    fake.complete();
    await Promise.all(replays);
    t.deepEqual(fake.violations, [], 'resubmitted while pending only as simultaneous use');
    await driver.dispose();
    clean(t, fake);
  });

  it('replays a dispatch over the current contents of its buffers', async (t) => {
    const { fake, driver } = open();
    registerFakeKernels(fake);
    const program = scaleProgram();
    const pipeline = await driver.compile(
      { dialect: 'spirv', words: program.words, entry: program.entry },
      { workgroup: [64, 1, 1], bindings: 2, paramBytes: 12 },
    );
    const queue = driver.createQueue();
    const input = driver.createBuffer(8);
    const output = driver.createBuffer(8);
    const recording = queue.capture([
      {
        kind: 'dispatch',
        pipeline,
        buffers: [input, output],
        params: scaleParams(2, 2, 1),
        groups: [1, 1, 1],
      },
      { kind: 'read', buffer: output, byteLength: 8 },
    ]);
    const run = async (values: number[]) => {
      await queue.submit([{ kind: 'write', buffer: input, data: Float32Array.from(values) }]);
      const [out] = await queue.replay(recording);
      return [...new Float32Array(out!.buffer, out!.byteOffset, 2)];
    };
    t.deepEqual(await run([1, 2]), [3, 5]);
    t.deepEqual(await run([-1, 4]), [-1, 9]);
    const live = fake.live;
    recording.close();
    t.equal(fake.live.buffers, live.buffers - 1, 'its staging is freed');
    t.equal(fake.live.commandBuffers, live.commandBuffers - 1, 'its command buffer is freed');
    t.deepEqual(fake.violations, []);
    await driver.dispose();
    clean(t, fake);
  });

  it('rejects replays on a lost device, then disposes cleanly', async (t) => {
    const { fake, driver } = open();
    const queue = driver.createQueue();
    const x = driver.createBuffer(4);
    const recording = queue.capture([{ kind: 'read', buffer: x, byteLength: 4 }]);
    await queue.replay(recording);
    fake.hold = true;
    const lost = queue.replay(recording);
    await until(() => fake.pending === 1);
    fake.lose();
    await t.rejects(() => lost, /lost/i);
    await t.rejects(() => queue.replay(recording));
    await driver.dispose();
    clean(t, fake);
  });

  it('disposes with replays and submissions in flight, releasing everything', async (t) => {
    const { fake, driver } = open();
    const queue = driver.createQueue();
    const x = driver.createBuffer(4);
    const recording = queue.capture([
      { kind: 'write', buffer: x, data: bytes(2) },
      { kind: 'read', buffer: x, byteLength: 1 },
    ]);
    fake.hold = true;
    const work = [
      queue.replay(recording),
      queue.replay(recording),
      queue.submit([{ kind: 'read', buffer: x, byteLength: 1 }]),
    ];
    const disposed = driver.dispose();
    await tick(5);
    t.equal(fake.live.devices, 1, 'the device outlives work in flight');
    fake.hold = false;
    fake.complete();
    await disposed;
    const settled = await Promise.all(work);
    t.deepEqual(
      settled.map((reads) => reads[0]![0]),
      [2, 2, 2],
      'work submitted before dispose completes',
    );
    clean(t, fake);
  });

  it('refuses a program in another dialect, or one baking in another workgroup', async (t) => {
    const { fake, driver } = open();
    await t.rejects(
      () =>
        driver.compile(
          { dialect: 'msl', source: '', entry: 'k' },
          { workgroup: [1, 1, 1], bindings: 0, paramBytes: 0 },
        ),
      /takes spirv programs, not msl/,
    );
    const program = scaleProgram();
    await t.rejects(
      () =>
        driver.compile(
          { dialect: 'spirv', words: program.words, entry: program.entry },
          { workgroup: [32, 1, 1], bindings: 2, paramBytes: 12 },
        ),
      /scale runs 64x1x1 threads per workgroup; its layout says 32x1x1/,
    );
    t.equal(fake.live.pipelines, 0, 'the refused pipeline is closed');
    await driver.dispose();
    clean(t, fake);
  });
});
