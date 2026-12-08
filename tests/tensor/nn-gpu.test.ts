/**
 * `fino:tensor/nn` on GPU devices, differentially against the reference CPU:
 * the same seed builds the same model, a training step's loss and every
 * parameter gradient agree within the contract's tolerance, a checkpoint
 * moves between devices through bytes but never directly, and disposal
 * returns each device's pool to where it started.
 *
 * The fake driver always runs; Metal and Vulkan run where a device opens.
 */
import { describe, it } from 'fino:test/test';
import {
  Embedding,
  Linear,
  Module,
  StateDictError,
  TransformerBlock,
  crossEntropy,
} from 'fino:tensor/nn';
import { Generator, fromBytes, realize, tensor, tidy, type Tensor } from 'fino:tensor';
import { gpuProvider } from 'internal:gpu/backend';
import { createFakeDriver } from 'internal:gpu/fake';
import { openMetalDriver } from 'internal:gpu/metal';
import { openVulkanDriver, tryOpenVulkanDriver } from 'internal:gpu/vulkan';
import { backendFor } from 'internal:tensor/create';
import { poolFor } from 'internal:tensor/pool';
import { defaultRegistry } from 'internal:tensor/registry';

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

const DEVICES = [
  'gpufake',
  ...(metal ? ['gpumetal'] : []),
  ...(vulkan.driver ? ['gpuvulkan'] : []),
];

const values = async (t: Tensor) => Array.from(await t.data(), Number);

/** Wait for work submitted to `device`, so the frees queued behind it have happened. */
async function settle(device: string): Promise<void> {
  using probe = tensor([0], { dtype: 'f32', device });
  await probe.data();
}

/** The contract's f32 tolerance, with room for the reductions a training step chains. */
function close(got: readonly number[], want: readonly number[]): string | null {
  if (got.length !== want.length) return `${got.length} values, not ${want.length}`;
  for (let i = 0; i < got.length; i++) {
    if (!(Math.abs(got[i]! - want[i]!) <= 1e-5 + 1e-4 * Math.abs(want[i]!))) {
      return `element ${i}: ${got[i]} against ${want[i]}`;
    }
  }
  return null;
}

class LanguageModel extends Module {
  #embed: Embedding;
  #block: TransformerBlock;
  #head: Linear;
  constructor(seed: number, device: string) {
    super();
    const generator = new Generator(seed);
    this.#embed = this.registerModule('embed', new Embedding(11, 8, { generator, device }));
    this.#block = this.registerModule(
      'block',
      new TransformerBlock(8, 2, { generator, device, causal: true, dropout: 0.2 }),
    );
    this.#head = this.registerModule('head', new Linear(8, 11, { generator, device }));
  }
  forward(ids: Tensor): Tensor {
    this.checkInput(ids);
    return this.#head.forward(this.#block.forward(this.#embed.forward(ids)));
  }
}

/** One training step's loss and gradients by path, read back. */
async function step(device: string) {
  using model = new LanguageModel(31, device);
  using ids = tensor(
    [
      [1, 2, 3, 4],
      [5, 6, 7, 8],
    ],
    { device },
  );
  using targets = tensor(
    [
      [2, 3, 4, 5],
      [6, 7, 8, 9],
    ],
    { device },
  );
  const loss = tidy(() => crossEntropy(model.forward(ids), targets));
  loss.backward();
  const named = model.namedParameters();
  await realize(loss, ...[...named.values()].map((parameter) => parameter.grad!));
  const grads = new Map<string, number[]>();
  for (const [path, parameter] of named) grads.set(path, await values(parameter.grad!));
  const result = { loss: await loss.item(), grads };
  loss.dispose();
  return result;
}

describe('nn on GPU devices', () => {
  it('has the devices this machine provides', (t) => {
    t.ok(DEVICES.includes('gpufake'));
    if (!vulkan.driver) t.ok(typeof vulkan.reason === 'string', `no Vulkan: ${vulkan.reason}`);
  });

  for (const device of DEVICES) {
    it(`${device}: builds the model the CPU builds from one seed`, async (t) => {
      using cpu = new LanguageModel(31, 'cpu');
      using gpu = new LanguageModel(31, device);
      t.equal(gpu.device?.type, device);
      const want = cpu.stateDict();
      for (const [path, value] of gpu.stateDict()) {
        const problem = close(await values(value), await values(want.get(path)!));
        t.equal(problem, null, path);
      }
    });

    it(`${device}: agrees with the CPU on a training step's loss and gradients`, async (t) => {
      const want = await step('cpu');
      const got = await step(device);
      t.equal(close([got.loss], [want.loss]), null, 'loss');
      t.deepEqual([...got.grads.keys()], [...want.grads.keys()]);
      for (const [path, grad] of got.grads) t.equal(close(grad, want.grads.get(path)!), null, path);
    });

    it(`${device}: moves a checkpoint through bytes, never directly`, async (t) => {
      using cpu = new LanguageModel(1, 'cpu');
      using gpu = new LanguageModel(2, device);
      const before = gpu.stateDict();
      let error: unknown = null;
      try {
        void gpu.loadStateDict(cpu.stateDict());
      } catch (caught) {
        error = caught;
      }
      t.ok(error instanceof StateDictError);
      const problems = (error as StateDictError).problems;
      t.equal(problems.length, gpu.namedParameters().size);
      t.ok(
        problems.every(
          (problem) => problem.kind === 'device' && problem.expected === `${device}:0`,
        ),
      );
      for (const [path, parameter] of gpu.namedParameters()) {
        t.equal(parameter.value.node, before.get(path)!.node, `${path} unchanged`);
      }

      const moved = new Map<string, Tensor>();
      for (const [path, value] of cpu.stateDict()) {
        moved.set(path, fromBytes(await value.bytes(), value.shape, value.dtype, { device }));
      }
      await gpu.loadStateDict(moved);
      for (const value of moved.values()) value.dispose();
      cpu.eval();
      gpu.eval();
      using cpuIds = tensor([[3, 1, 4]]);
      using gpuIds = tensor([[3, 1, 4]], { device });
      using got = gpu.forward(gpuIds);
      using want = cpu.forward(cpuIds);
      t.equal(close(await values(got), await values(want)), null);
    });

    it(`${device}: returns the pool to its baseline after disposal`, async (t) => {
      const pool = poolFor(backendFor(device));
      await settle(device);
      const baseline = pool.stats().live;
      await step(device);
      await settle(device);
      t.equal(pool.stats().live, baseline);
    });
  }
});
