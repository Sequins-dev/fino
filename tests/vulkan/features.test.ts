/**
 * What a Vulkan device is asked for and reports, against a stand-in loader:
 * optional features enabled exactly where supported (through the extension
 * a pre-1.2 device needs), the driver's identity, refusal through `accept`,
 * and storage buffers declared in either form SPIR-V allows, each checked
 * against what the device can run.
 */
import { describe, it } from 'fino:test/test';
import {
  Decoration,
  ExecutionMode,
  ExecutionModel,
  Op,
  SpirvModule,
  StorageClass,
} from 'internal:spirv';
import { tryOpenDevice, type VulkanDevice } from 'internal:vulkan';
import { makeVersion } from 'internal:vulkan/structs';
import { findValidator, run, withFile } from '../kernel/tools.ts';
import { FakeVulkan, type FakeFeature, type FakeOptions } from './fake-vulkan.ts';

const quick = { waitTimeoutMs: 10_000, waitSliceMs: 5 };
const validator = await findValidator();

function open(options: FakeOptions = {}): { fake: FakeVulkan; device: VulkanDevice } {
  const fake = new FakeVulkan(options);
  const opened = tryOpenDevice({ library: fake.library, ...quick });
  if (!opened.device) throw new Error(opened.reason);
  return { fake, device: opened.device };
}

function clean(t: any, fake: FakeVulkan) {
  t.deepEqual(fake.violations, [], 'nothing was enabled or used that the device lacks');
  t.equal(fake.live.devices, 0, 'the device is destroyed');
  t.equal(fake.calls.at(-1), 'vkDestroyInstance', 'the instance is destroyed last');
}

const ALL: FakeFeature[] = [
  'shaderInt8',
  'storageBuffer8BitAccess',
  'shaderFloat16',
  'shaderInt16',
  'storageBuffer16BitAccess',
];
const PRE_1_2 = [
  'VK_KHR_8bit_storage',
  'VK_KHR_shader_float16_int8',
  'VK_KHR_shader_float_controls',
  'VK_KHR_driver_properties',
];

describe('vulkan device features (stand-in)', () => {
  it('enables each optional feature the device supports, and no other', async (t) => {
    const cases: [string, FakeOptions, FakeFeature[], Record<string, boolean>, string[]][] = [
      [
        'Vulkan 1.3',
        {},
        ALL,
        { int8Storage: true, halfStorage: true, infNanPreserve32: true, infNanPreserve16: true },
        [],
      ],
      [
        'no 8-bit integers',
        { features: { shaderInt8: false } },
        ['shaderFloat16', 'shaderInt16', 'storageBuffer16BitAccess'],
        { int8Storage: false, halfStorage: true },
        [],
      ],
      [
        'no 16-bit integers',
        { features: { shaderInt16: false } },
        ['shaderInt8', 'storageBuffer8BitAccess'],
        { int8Storage: true, halfStorage: false },
        [],
      ],
      [
        'Vulkan 1.1 without extensions',
        { apiVersion: makeVersion(1, 1) },
        [],
        {
          int8Storage: false,
          halfStorage: false,
          infNanPreserve32: false,
          storageBufferClass: true,
        },
        [],
      ],
      [
        'Vulkan 1.1 with extensions',
        { apiVersion: makeVersion(1, 1), extensions: PRE_1_2 },
        ALL,
        { int8Storage: true, halfStorage: true, infNanPreserve32: true },
        ['VK_KHR_shader_float_controls', 'VK_KHR_8bit_storage', 'VK_KHR_shader_float16_int8'],
      ],
      [
        'Vulkan 1.1 without NaN preservation',
        {
          apiVersion: makeVersion(1, 1),
          extensions: PRE_1_2,
          infNanPreserve: { f16: false, f32: false },
        },
        ALL,
        { infNanPreserve32: false, infNanPreserve16: false },
        ['VK_KHR_8bit_storage', 'VK_KHR_shader_float16_int8'],
      ],
      [
        'Vulkan 1.0',
        { apiVersion: makeVersion(1, 0) },
        [],
        { int8Storage: false, storageBufferClass: false },
        [],
      ],
      [
        'Vulkan 1.0 with the storage-buffer class',
        { apiVersion: makeVersion(1, 0), extensions: ['VK_KHR_storage_buffer_storage_class'] },
        [],
        { storageBufferClass: true },
        ['VK_KHR_storage_buffer_storage_class'],
      ],
    ];
    for (const [label, options, enabled, features, extensions] of cases) {
      const { fake, device } = open(options);
      t.deepEqual([...fake.enabledFeatures].sort(), [...enabled].sort(), `${label}: features`);
      t.deepEqual(fake.enabledExtensions, extensions, `${label}: extensions`);
      for (const [name, value] of Object.entries(features)) {
        t.equal(
          device.info.features[name as keyof typeof device.info.features],
          value,
          `${label}: ${name}`,
        );
      }
      await device.dispose();
      clean(t, fake);
    }
  });

  it("reports the driver's identity where it can be queried", async (t) => {
    const driver = { id: 14, name: 'MoltenVK', version: 10402 };
    const cases: [string, FakeOptions, object][] = [
      ['Vulkan 1.3', { driver }, driver],
      [
        'Vulkan 1.1 with the extension',
        { driver, apiVersion: makeVersion(1, 1), extensions: PRE_1_2 },
        driver,
      ],
      [
        'Vulkan 1.1',
        { driver, apiVersion: makeVersion(1, 1) },
        { id: null, name: '', version: 10402 },
      ],
      [
        'Vulkan 1.0',
        { driver, apiVersion: makeVersion(1, 0) },
        { id: null, name: '', version: 10402 },
      ],
    ];
    for (const [label, options, expected] of cases) {
      const { fake, device } = open(options);
      t.deepEqual(device.info.driver, expected, label);
      t.ok(Object.isFrozen(device.info.driver));
      await device.dispose();
      clean(t, fake);
    }
  });

  it('refuses a device `accept` declines, with its reason, before probing it', (t) => {
    const fake = new FakeVulkan({ driver: { id: 13, name: 'llvmpipe', version: 1 } });
    const seen: string[] = [];
    const opened = tryOpenDevice({
      library: fake.library,
      ...quick,
      accept: (info) => {
        seen.push(info.driver.name);
        return `${info.name} is not wanted`;
      },
    });
    t.equal(opened.device, null);
    t.equal(opened.reason, 'stand-in is not wanted');
    t.deepEqual(seen, ['llvmpipe'], 'accept saw the finished description');
    t.ok(!fake.calls.includes('vkCreateFence'), 'the refused device was not probed');
    clean(t, fake);
  });
});

/** A SPIR-V 1.0 compute module binding one u32 storage buffer, declared as `form` says. */
function oneBuffer(
  form: 'BufferBlock' | 'StorageBuffer' | 'Uniform',
  version = 0x10000,
): Uint32Array {
  const m = new SpirvModule({ version });
  const voidT = m.typeVoid();
  const u32 = m.typeInt(32, false);
  const array = m.typeRuntimeArray(u32);
  m.decorate(array, Decoration.ArrayStride, 4);
  const block = m.typeStruct([array]);
  m.memberDecorate(block, 0, Decoration.Offset, 0);
  m.decorate(block, form === 'BufferBlock' ? Decoration.BufferBlock : Decoration.Block);
  if (form === 'StorageBuffer') m.extension('SPV_KHR_storage_buffer_storage_class');
  const storage = form === 'StorageBuffer' ? StorageClass.StorageBuffer : StorageClass.Uniform;
  const variable = m.globalVariable(m.typePointer(storage, block), storage);
  m.decorate(variable, Decoration.DescriptorSet, 0);
  m.decorate(variable, Decoration.Binding, 0);
  const main = m.beginFunction(voidT, m.typeFunction(voidT));
  // The function opens its entry block itself.
  main.emitVoid(Op.Return);
  main.end();
  m.entryPoint(ExecutionModel.GLCompute, main.id, 'main', []);
  m.executionMode(main.id, ExecutionMode.LocalSize, 1, 1, 1);
  return m.assemble();
}

describe('vulkan storage-buffer forms (stand-in)', () => {
  const program = (form: Parameters<typeof oneBuffer>[0], version?: number) => ({
    words: oneBuffer(form, version),
    entry: 'main',
    bindings: 1,
    paramBytes: 0,
  });

  it('runs a SPIR-V 1.0 Uniform block decorated BufferBlock on Vulkan 1.0', async (t) => {
    const { fake, device } = open({ apiVersion: makeVersion(1, 0) });
    const pipeline = await device.compile(program('BufferBlock'));
    t.equal(pipeline.bindings, 1);
    pipeline.close();
    await device.dispose();
    clean(t, fake);
  });

  it('runs the StorageBuffer class before SPIR-V 1.3 only where the device has it', async (t) => {
    const without = open({ apiVersion: makeVersion(1, 0) });
    t.throws(
      () => without.device.compile(program('StorageBuffer')),
      /StorageBuffer-class buffer, which SPIR-V 1\.0 allows only through VK_KHR_storage_buffer_storage_class, and stand-in lacks it; declare storage buffers as Uniform variables decorated BufferBlock/,
    );
    await without.device.dispose();
    clean(t, without.fake);

    for (const options of [
      { apiVersion: makeVersion(1, 0), extensions: ['VK_KHR_storage_buffer_storage_class'] },
      { apiVersion: makeVersion(1, 1) },
    ]) {
      const { fake, device } = open(options);
      (await device.compile(program('StorageBuffer'))).close();
      await device.dispose();
      clean(t, fake);
    }
  });

  it('refuses BufferBlock from SPIR-V 1.4, which removed it', async (t) => {
    const { fake, device } = open({ apiVersion: makeVersion(1, 2) });
    t.throws(
      () => device.compile(program('BufferBlock', 0x10400)),
      /declares a Uniform buffer decorated BufferBlock, which SPIR-V 1\.4 and later removed/,
    );
    (await device.compile(program('BufferBlock', 0x10300))).close();
    await device.dispose();
    clean(t, fake);
  });

  it('refuses a uniform buffer, which is not a storage buffer', async (t) => {
    const { fake, device } = open();
    t.throws(
      () => device.compile(program('Uniform')),
      /declares a resource at set 0, binding 0 that is not one of its 1 storage buffers in set 0/,
    );
    await device.dispose();
    clean(t, fake);
  });

  it(
    'builds both storage forms as valid SPIR-V 1.0',
    { skip: validator ? false : 'no spirv-val' },
    async (t) => {
      for (const form of ['BufferBlock', 'StorageBuffer'] as const) {
        const words = oneBuffer(form);
        const result = await withFile('spv', new Uint8Array(words.buffer), (path) =>
          run(validator!, ['--target-env', 'vulkan1.0', path]),
        );
        t.equal(result.code, 0, `${form}: ${result.output}`);
      }
    },
  );
});
