/**
 * Vulkan compute pipelines and dispatch against a stand-in loader: what a
 * program is checked against before any driver call, compile failures and
 * cleanup, dispose during a compile, descriptor-pool reuse, dispatch
 * validation, recorded order, and the lost-device path.
 */
import { describe, it } from 'fino:test/test';
import { SYMBOLS } from 'internal:vulkan/loader';
import { makeVersion } from 'internal:vulkan/structs';
import {
  tryOpenDevice,
  VulkanError,
  type VulkanPipeline,
  type VulkanProgram,
} from 'internal:vulkan';
import { FakeVulkan, type FakeOptions } from './fake-vulkan.ts';
import {
  emptyProgram,
  incrementProgram,
  registerFakeKernels,
  scaleParams,
  scaleProgram,
  u32Params,
} from './kernels.ts';

const quick = { waitTimeoutMs: 10_000, waitSliceMs: 5 };

function setup(
  options: FakeOptions = {},
  open: { timeline?: boolean; waitTimeoutMs?: number } = {},
) {
  const fake = new FakeVulkan(options);
  registerFakeKernels(fake);
  const opened = tryOpenDevice({ library: fake.library, ...quick, ...open });
  if (!opened.device) throw new Error(opened.reason);
  return { fake, device: opened.device };
}

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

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
  t.deepEqual(fake.violations, [], 'no object was misused or freed under the device');
  t.deepEqual(
    fake.live,
    Object.fromEntries(Object.keys(fake.live).map((kind) => [kind, 0])),
    'every native object was destroyed',
  );
  t.equal(fake.compiling, 0, 'no compile call is outstanding');
  t.equal(fake.calls.at(-1), 'vkDestroyInstance', 'the instance is destroyed last');
}

function count(fake: FakeVulkan, call: string): number {
  return fake.calls.filter((name) => name === call).length;
}

function floats(values: number[]): Float32Array {
  return Float32Array.from(values);
}

const modes = [
  ['timeline', {}],
  ['fence', { timeline: false }],
] as const;

describe('vulkan compile against a stand-in', () => {
  it('compiles off the event loop: the two compile calls are asynchronous', (t) => {
    t.equal(SYMBOLS.vkCreateShaderModule.async, true);
    t.equal(SYMBOLS.vkCreateComputePipelines.async, true);
    for (const name of ['vkCreateDescriptorSetLayout', 'vkCreatePipelineLayout'] as const) {
      t.notOk('async' in SYMBOLS[name], `${name} is cheap and stays synchronous`);
    }
  });

  it('builds a pipeline, keeps its layouts, and destroys the module', async (t) => {
    const { fake, device } = setup();
    const program = scaleProgram();
    const compiling = device.compile(program);
    t.equal(device.usage().compiling, 1);
    // The caller may reuse its words at once: the driver reads a copy.
    const original = program.words.slice();
    program.words.fill(0);
    const pipeline = await compiling;
    t.deepEqual(fake.modules[0], original, 'the driver read the words as they were at the call');
    t.equal(device.usage().compiling, 0, 'settled before the caller resumes');
    t.equal(device.usage().pipelines, 1);
    t.equal(pipeline.entry, 'scale');
    t.deepEqual(pipeline.workgroup, [64, 1, 1]);
    t.equal(pipeline.bindings, 2);
    t.equal(pipeline.paramBytes, 12);
    t.equal(fake.live.modules, 0, 'the shader module is destroyed once the pipeline exists');
    t.equal(fake.live.pipelines, 1);
    t.equal(fake.live.setLayouts, 1);
    t.equal(fake.live.pipelineLayouts, 1);
    pipeline.close();
    pipeline.close();
    t.ok(pipeline.closed);
    t.equal(device.usage().pipelines, 0, 'an idle pipeline is destroyed at close');
    t.equal(fake.live.pipelines + fake.live.setLayouts + fake.live.pipelineLayouts, 0);
    await device.dispose();
    clean(t, fake);
  });

  it('makes no set layout for a pipeline without buffers', async (t) => {
    const { fake, device } = setup();
    const pipeline = await device.compile(emptyProgram());
    t.equal(fake.live.setLayouts, 0);
    t.equal(fake.live.pipelineLayouts, 1);
    const queue = device.createQueue();
    await queue.submit([{ op: 'dispatch', pipeline, bindings: [], groups: [1, 1, 1] }]);
    t.equal(count(fake, 'vkCreateDescriptorPool'), 0, 'no descriptor set is needed');
    await device.dispose();
    clean(t, fake);
  });

  it('refuses a program that disagrees with its module or the device, before any driver call', async (t) => {
    const { fake, device } = setup({ limits: { maxComputeWorkGroupSize: [32, 32, 32] } });
    const scale = scaleProgram();
    const cases: [string, VulkanProgram | unknown, RegExp][] = [
      ['no words', { ...scale, words: [1, 2, 3] }, /SPIR-V module in a Uint32Array/],
      ['wrong magic', { ...scale, words: scale.words.map((w, i) => (i ? w : 1)) }, /SPIR-V module/],
      ['empty entry', { ...scale, entry: '' }, /non-empty string/],
      ['missing entry', { ...scale, entry: 'other' }, /no entry point named other/],
      [
        'fewer bindings',
        { ...scale, bindings: 1 },
        /binding 1 that is not one of its 1 storage buffers/,
      ],
      ['fewer parameter bytes', { ...scale, paramBytes: 8 }, /reads 12 parameter bytes/],
      ['unaligned parameters', { ...scale, paramBytes: 14 }, /multiple of 4/],
      ['too many parameters', { ...scale, paramBytes: 260 }, /up to 256/],
      ['too many bindings', { ...scale, bindings: 65 }, /allows 64/],
      ['negative bindings', { ...scale, bindings: -1 }, /non-negative integer/],
      ['workgroup too wide', scaleProgram('scale', 64), /64x1x1 threads/],
      [
        'newer SPIR-V',
        { ...scale, words: scale.words.map((w, i) => (i === 1 ? 0x10600 : w)) },
        /SPIR-V 1\.6 is newer than stand-in accepts \(1\.5\)/,
      ],
    ];
    for (const [what, program, pattern] of cases) {
      t.throws(() => device.compile(program as VulkanProgram), pattern, what);
    }
    t.equal(count(fake, 'vkCreateDescriptorSetLayout'), 0, 'no driver call was made');
    t.equal(device.usage().compiling, 0);
    // Wider bindings than the module uses are allowed.
    const pipeline = await device.compile(scaleProgram('scale', 32));
    t.equal(pipeline.bindings, 2);
    await device.dispose();
    clean(t, fake);
  });

  it('accepts only the SPIR-V version of the device it runs at', async (t) => {
    // A 1.1 instance and device accept SPIR-V 1.3; the kernel lowering emits 1.3.
    const { fake, device } = setup({ apiVersion: makeVersion(1, 1) });
    t.equal(device.info.spirvVersion, 0x10300);
    await device.compile(scaleProgram());
    await device.dispose();
    const old = setup({ apiVersion: makeVersion(1, 0) });
    t.equal(old.device.info.spirvVersion, 0x10000);
    t.throws(() => old.device.compile(scaleProgram()), /SPIR-V 1\.3 is newer/);
    await old.device.dispose();
    clean(t, fake);
    clean(t, old.fake);
  });

  for (const call of [
    'vkCreateDescriptorSetLayout',
    'vkCreatePipelineLayout',
    'vkCreateShaderModule',
    'vkCreateComputePipelines',
  ]) {
    it(`rejects and releases everything when ${call} fails`, async (t) => {
      const { fake, device } = setup({ fail: { [call]: -3 } });
      const compiling = device.compile(scaleProgram());
      await t.rejects(
        () => compiling,
        (error: unknown) => {
          t.ok(error instanceof VulkanError);
          t.equal((error as VulkanError).call, call);
          return true;
        },
      );
      t.deepEqual(
        [fake.live.modules, fake.live.pipelines, fake.live.setLayouts, fake.live.pipelineLayouts],
        [0, 0, 0, 0],
        'nothing made before the failure survives it',
      );
      t.equal(device.failure, null, 'a refused module does not fail the device');
      delete fake.fail[call];
      await device.compile(scaleProgram());
      await device.dispose();
      clean(t, fake);
    });
  }

  it('fails the device when it is lost during a compile', async (t) => {
    const { fake, device } = setup({ fail: { vkCreateComputePipelines: -4 } });
    await t.rejects(() => device.compile(scaleProgram()), /VK_ERROR_DEVICE_LOST/);
    t.equal(device.failure?.code, 'VK_ERROR_DEVICE_LOST');
    t.throws(() => device.compile(scaleProgram()), /VK_ERROR_DEVICE_LOST/);
    await device.dispose();
    clean(t, fake);
  });

  it('waits for compiles in flight before destroying the device', async (t) => {
    const { fake, device } = setup();
    fake.holdCompiles = true;
    const first = watch(device.compile(scaleProgram()));
    fake.finishCompiles();
    await tick(5);
    // The first is now in vkCreateComputePipelines; the second in vkCreateShaderModule.
    const second = watch(device.compile(incrementProgram()));
    t.deepEqual(
      fake.calls.filter((call) => call.startsWith('vkCreateS') || call.startsWith('vkCreateC')),
      ['vkCreateShaderModule', 'vkCreateComputePipelines', 'vkCreateShaderModule'],
    );
    t.equal(fake.compiling, 2);
    const disposing = watch(device.dispose());
    t.throws(() => device.compile(scaleProgram()), /disposed/);
    await tick(20);
    t.equal(disposing.value, 'pending', 'dispose waits for the compiler');
    t.equal(count(fake, 'vkDestroyDevice'), 0);
    fake.finishCompiles(1);
    await tick(5);
    t.equal(first.value, 'rejected', 'a pipeline finished after dispose began is not handed out');
    t.match(String(first.error), /disposed while compiling/);
    t.equal(fake.live.pipelines, 0, 'and is destroyed');
    t.equal(disposing.value, 'pending', 'dispose still waits for the other compile');
    fake.finishCompiles();
    await tick(5);
    t.equal(second.value, 'rejected');
    t.equal(count(fake, 'vkCreateComputePipelines'), 1, 'the second stopped after its module');
    t.equal(disposing.value, 'resolved');
    clean(t, fake);
  });

  it('leaks rather than destroying the device under a compile that never returns', async (t) => {
    const { fake, device } = setup({}, { waitTimeoutMs: 60 });
    fake.holdCompiles = true;
    const compiling = watch(device.compile(scaleProgram()));
    await tick(5);
    await t.rejects(
      () => device.dispose(),
      (error: unknown) => {
        t.ok(error instanceof VulkanError);
        t.equal((error as VulkanError).code, 'VK_TIMEOUT');
        t.match(String(error), /did not finish compiling within 60 ms/);
        return true;
      },
    );
    t.equal(count(fake, 'vkDestroyDevice'), 0, 'the device the compiler reads is kept');
    t.equal(compiling.value, 'pending');
    // When the compiler finally returns, what it made is still destroyed.
    fake.finishCompiles();
    await tick(5);
    t.equal(compiling.value, 'rejected');
    t.equal(fake.live.pipelines + fake.live.modules + fake.live.pipelineLayouts, 0);
    t.deepEqual(fake.violations, []);
  });
});

for (const [mode, sync] of modes) {
  describe(`vulkan dispatch against a stand-in (${mode})`, () => {
    it('runs dispatches and copies in recorded order', async (t) => {
      const { fake, device } = setup({}, sync);
      const scale = await device.compile(scaleProgram());
      const increment = await device.compile(incrementProgram());
      const queue = device.createQueue();
      const input = device.allocate(64);
      const output = device.allocate(64 + 32);
      const counters = device.allocate(16);
      input.write(0, floats([1, 2, 3, 4]));
      counters.write(0, Uint32Array.of(10, 20, 30, 40));
      fake.hold = true;
      const work = queue.submit([
        {
          op: 'dispatch',
          pipeline: scale,
          bindings: [input, { buffer: output, offset: 32 }],
          params: scaleParams(4, 2, 0.5),
          groups: [1, 1, 1],
        },
        // Reads what the dispatch wrote.
        { op: 'copy', src: output, srcOffset: 32, dst: input, size: 16 },
        {
          op: 'dispatch',
          pipeline: scale,
          bindings: [input, output],
          params: scaleParams(4, 10, 0),
          groups: [1, 1, 1],
        },
        {
          op: 'dispatch',
          pipeline: increment,
          bindings: [{ buffer: counters, offset: 0, size: 16 }],
          params: u32Params(3),
          groups: [1, 1, 1],
        },
        {
          op: 'dispatch',
          pipeline: increment,
          bindings: [counters],
          params: u32Params(2),
          groups: [1, 1, 0],
        },
      ]);
      t.deepEqual(
        fake.recorded(),
        [['dispatch', 'copy', 'dispatch', 'dispatch']],
        'an empty dispatch records nothing',
      );
      // An opening barrier, one between each pair of commands, and one to the host.
      t.deepEqual(fake.barriers(), [1 + 4 + 1]);
      fake.complete();
      await work;
      t.deepEqual(new Float32Array(output.read(32, 16).buffer), floats([2.5, 4.5, 6.5, 8.5]));
      t.deepEqual(new Float32Array(output.read(0, 16).buffer), floats([25, 45, 65, 85]));
      t.deepEqual(new Uint32Array(counters.read().buffer), Uint32Array.of(11, 21, 31, 40));
      await device.dispose();
      clean(t, fake);
    });

    it('copies parameters at submission', async (t) => {
      const { fake, device } = setup({}, sync);
      const pipeline = await device.compile(scaleProgram());
      const queue = device.createQueue();
      const [input, output] = [device.allocate(8), device.allocate(8)];
      input.write(0, floats([1, 2]));
      const params = scaleParams(2, 3, 0);
      fake.hold = true;
      const work = queue.submit([
        { op: 'dispatch', pipeline, bindings: [input, output], params, groups: [1, 1, 1] },
      ]);
      params.fill(0);
      fake.complete();
      await work;
      t.deepEqual(new Float32Array(output.read().buffer), floats([3, 6]));
      await device.dispose();
      clean(t, fake);
    });

    it('refuses an invalid dispatch before recording anything', async (t) => {
      const { fake, device } = setup({ limits: { maxComputeWorkGroupCount: [100, 10, 1] } }, sync);
      const scale = await device.compile(scaleProgram());
      const other = setup({}, sync);
      const foreign = await other.device.compile(scaleProgram());
      const closed = await device.compile(scaleProgram());
      closed.close();
      const queue = device.createQueue();
      const a = device.allocate(64);
      const b = device.allocate(64);
      const shut = device.allocate(64);
      shut.close();
      const params = scaleParams(4, 1, 0);
      const dispatch = (overrides: Record<string, unknown>) => ({
        op: 'dispatch' as const,
        pipeline: scale,
        bindings: [a, b],
        params,
        groups: [1, 1, 1] as [number, number, number],
        ...overrides,
      });
      const cases: [string, Record<string, unknown>, RegExp][] = [
        ['not a pipeline', { pipeline: {} }, /not a Vulkan pipeline/],
        ['foreign pipeline', { pipeline: foreign }, /another device/],
        ['closed pipeline', { pipeline: closed }, /pipeline is closed/],
        ['too few bindings', { bindings: [a] }, /binds 2 buffers, got 1/],
        ['no bindings', { bindings: null }, /got none/],
        ['closed buffer', { bindings: [a, shut] }, /binding 1 is closed/],
        ['not a buffer', { bindings: [a, { buffer: {} }] }, /binding 1 is not a Vulkan buffer/],
        ['misaligned', { bindings: [a, { buffer: b, offset: 4 }] }, /not a multiple of 16/],
        ['past the end', { bindings: [a, { buffer: b, offset: 16, size: 64 }] }, /bytes 16\.\.80/],
        ['empty range', { bindings: [a, { buffer: b, offset: 64 }] }, /non-empty range/],
        ['short params', { params: params.subarray(0, 8) }, /takes 12 parameter bytes, got 8/],
        ['no params', { params: null }, /got 0/],
        ['params not bytes', { params: 'abc' }, /ArrayBuffer/],
        ['too many groups', { groups: [101, 1, 1] }, /101 groups along axis 0/],
        ['too many on z', { groups: [1, 1, 2] }, /axis 2/],
        ['groups not a triple', { groups: [1, 1] }, /three integers/],
        ['fractional groups', { groups: [1.5, 1, 1] }, /non-negative integer/],
      ];
      for (const [what, overrides, pattern] of cases) {
        t.throws(() => queue.submit([dispatch(overrides) as any]), pattern, what);
      }
      t.equal(count(fake, 'vkAllocateCommandBuffers'), 0, 'nothing was recorded');
      t.equal(count(fake, 'vkCreateDescriptorPool'), 0, 'no descriptor pool was made');
      // Refused submissions hold nothing: closing releases at once.
      scale.close();
      a.close();
      t.equal(device.usage().pipelines, 0);
      t.equal(device.usage().buffers, 1);
      await device.dispose();
      await other.device.dispose();
      clean(t, fake);
      clean(t, other.fake);
    });

    it('refuses a binding wider than the device can address', async (t) => {
      const { fake, device } = setup({ limits: { maxStorageBufferRange: 32 } }, sync);
      const pipeline = await device.compile(incrementProgram());
      const queue = device.createQueue();
      const data = device.allocate(64);
      const dispatch = (binding: unknown) => ({
        op: 'dispatch' as const,
        pipeline,
        bindings: [binding as any],
        params: u32Params(8),
        groups: [1, 1, 1] as [number, number, number],
      });
      t.throws(
        () => queue.submit([dispatch(data)]),
        /64 bytes exceed the device's binding range of 32/,
      );
      await queue.submit([dispatch({ buffer: data, offset: 32 })]);
      await queue.submit([dispatch({ buffer: data, size: 32 })]);
      // Each half was bound and incremented once.
      t.deepEqual(new Uint32Array(data.read().buffer), new Uint32Array(16).fill(1));
      await device.dispose();
      clean(t, fake);
    });

    it('keeps a closed pipeline and its buffers until the dispatch using them retires', async (t) => {
      const { fake, device } = setup({}, sync);
      const pipeline = await device.compile(scaleProgram());
      const queue = device.createQueue();
      const [input, output] = [device.allocate(16), device.allocate(16)];
      fake.hold = true;
      const work = queue.submit([
        {
          op: 'dispatch',
          pipeline,
          bindings: [input, output],
          params: scaleParams(4, 1, 0),
          groups: [1, 1, 1],
        },
      ]);
      pipeline.close();
      input.close();
      output.close();
      queue.close();
      t.equal(fake.live.pipelines, 1, 'the pipeline outlives its close while in flight');
      t.equal(fake.live.descriptorPools, 1);
      t.deepEqual(fake.violations, []);
      fake.complete();
      await work;
      t.deepEqual(
        [fake.live.pipelines, fake.live.buffers, fake.live.descriptorPools, fake.live.pools],
        [0, 0, 0, 0],
        'released once the dispatch retired',
      );
      await device.dispose();
      clean(t, fake);
    });

    it('reuses descriptor pools once their submissions retire, and grows one only to fit', async (t) => {
      const { fake, device } = setup({}, sync);
      const pipeline = await device.compile(incrementProgram());
      const queue = device.createQueue();
      const data = device.allocate(4);
      data.write(0, Uint32Array.of(0));
      const one = {
        op: 'dispatch' as const,
        pipeline,
        bindings: [data],
        params: u32Params(1),
        groups: [1, 1, 1] as [number, number, number],
      };
      for (let i = 0; i < 5; i++) await queue.submit([one]);
      t.equal(count(fake, 'vkCreateDescriptorPool'), 1, 'sequential submissions share one pool');
      t.equal(count(fake, 'vkResetDescriptorPool'), 5, 'reset at each retirement');
      fake.hold = true;
      const concurrent = [queue.submit([one]), queue.submit([one]), queue.submit([one])];
      t.equal(fake.descriptorSets, 3);
      t.equal(count(fake, 'vkCreateDescriptorPool'), 3, 'one pool per submission in flight');
      fake.complete();
      await Promise.all(concurrent);
      t.equal(fake.descriptorSets, 0, 'retired submissions free their sets');
      const many = queue.submit(Array.from({ length: 40 }, () => one));
      t.equal(
        count(fake, 'vkCreateDescriptorPool'),
        4,
        'a submission larger than any pool gets its own',
      );
      fake.complete();
      await many;
      t.deepEqual(new Uint32Array(data.read().buffer), Uint32Array.of(48));
      fake.hold = false;
      await queue.submit(Array.from({ length: 40 }, () => one));
      t.equal(count(fake, 'vkCreateDescriptorPool'), 4, 'and that pool is reused');
      queue.close();
      t.equal(fake.live.descriptorPools, 0, 'a closed queue destroys its idle pools');
      await device.dispose();
      clean(t, fake);
    });

    for (const call of [
      'vkCreateDescriptorPool',
      'vkAllocateDescriptorSets',
      'vkAllocateCommandBuffers',
      'vkEndCommandBuffer',
      'vkQueueSubmit',
    ]) {
      it(`rejects a dispatch and returns its descriptors when ${call} fails`, async (t) => {
        const { fake, device } = setup({}, sync);
        const pipeline = await device.compile(incrementProgram());
        const queue = device.createQueue();
        const data = device.allocate(4);
        fake.fail[call] = -1;
        const one = {
          op: 'dispatch' as const,
          pipeline,
          bindings: [data],
          params: u32Params(1),
          groups: [1, 1, 1] as [number, number, number],
        };
        await t.rejects(
          () => queue.submit([one]),
          (error: unknown) => (error as VulkanError).call === call,
        );
        t.equal(fake.descriptorSets, 0, 'no descriptor set is left allocated');
        t.equal(fake.live.commandBuffers, 0);
        delete fake.fail[call];
        await queue.submit([one]);
        t.equal(fake.live.descriptorPools, 1, 'a pool made before the failure is reused');
        await device.dispose();
        clean(t, fake);
      });
    }

    it('destroys rather than reuses the descriptors of work a lost device abandoned', async (t) => {
      const { fake, device } = setup({}, sync);
      const pipeline = await device.compile(incrementProgram());
      const queue = device.createQueue();
      const data = device.allocate(4);
      fake.hold = true;
      const work = watch(
        queue.submit([
          { op: 'dispatch', pipeline, bindings: [data], params: u32Params(1), groups: [1, 1, 1] },
        ]),
      );
      await tick(5);
      fake.lose();
      for (let i = 0; i < 100 && work.value === 'pending'; i++) await tick(2);
      t.equal(work.value, 'rejected');
      t.equal(count(fake, 'vkResetDescriptorPool'), 0);
      t.equal(count(fake, 'vkDestroyDescriptorPool'), 1);
      await device.dispose();
      clean(t, fake);
    });
  });
}

describe('vulkan pipelines across devices', () => {
  it('keeps each device to its own pipelines while several compile at once', async (t) => {
    const devices = [setup(), setup(), setup()];
    const compiled: VulkanPipeline[] = await Promise.all(
      devices.flatMap(({ device }) => [
        device.compile(scaleProgram()),
        device.compile(incrementProgram()),
      ]),
    );
    t.equal(compiled.length, 6);
    for (const { device } of devices) t.equal(device.usage().pipelines, 2);
    await Promise.all(devices.map(({ device }) => device.dispose()));
    for (const { fake } of devices) clean(t, fake);
  });
});
