/**
 * `fino:tensor/optim` memory and devices.
 *
 * Every step realizes each parameter's new value, so a long run keeps a
 * bounded graph and a bounded set of device buffers: the graph composing a
 * loss is the same size on every step and the pool's live buffers stop
 * growing after the first step allocates the optimizer's state. A loop that
 * assigns values without realizing them is shown to grow, so the bound is
 * what the optimizer guarantees rather than an accident of the measurement.
 * Disposal returns the pool to its baseline.
 *
 * On GPU devices (the fake driver always; Metal and Vulkan where a device
 * opens), a run of clipped Adam steps agrees with the reference CPU, and the
 * pool returns to its baseline.
 */
import { describe, it } from 'fino:test/test';
import { Generator, noGrad, realize, tensor, tidy, type Tensor } from 'fino:tensor';
import { Linear, Module, Parameter, mseLoss } from 'fino:tensor/nn';
import { Adam, AdamW, SGD, clipGradNorm, type Optimizer } from 'fino:tensor/optim';
import { gpuProvider } from 'internal:gpu/backend';
import { createFakeDriver } from 'internal:gpu/fake';
import { openMetalDriver } from 'internal:gpu/metal';
import { openVulkanDriver, tryOpenVulkanDriver } from 'internal:gpu/vulkan';
import { backendFor } from 'internal:tensor/create';
import { schedule } from 'internal:tensor/graph';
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

class Mlp extends Module {
  #hidden: Linear;
  #out: Linear;
  constructor(seed: number, device = 'cpu') {
    super();
    const generator = new Generator(seed);
    this.#hidden = this.registerModule('hidden', new Linear(3, 8, { generator, device }));
    this.#out = this.registerModule('out', new Linear(8, 1, { generator, device }));
  }
  forward(x: Tensor): Tensor {
    return this.#out.forward(this.#hidden.forward(x).tanh());
  }
}

function data(device = 'cpu') {
  const inputs = tensor(
    [
      [0, 0.5, 1],
      [1, -1, 0.5],
      [-0.5, 0.25, 2],
      [2, 1, -1],
    ],
    { dtype: 'f32', device },
  );
  const targets = tensor([[0.5], [-1], [1.5], [0.25]], { dtype: 'f32', device });
  return { inputs, targets };
}

/** The number of unrealized nodes realizing `tensor` would run. */
const graphSize = (tensor: Tensor) => schedule([tensor.node]).length;

describe('fino:tensor/optim bounded graphs', () => {
  for (const [name, make] of [
    ['SGD with momentum', (ps: Parameter[]) => new SGD(ps, { lr: 0.05, momentum: 0.9 })],
    ['Adam', (ps: Parameter[]) => new Adam(ps, { lr: 0.01 })],
    ['AdamW', (ps: Parameter[]) => new AdamW(ps, { lr: 0.01 })],
  ] as const) {
    it(`${name}: keeps the graph and the live buffers bounded over many steps`, async (t) => {
      const pool = poolFor(backendFor('cpu'));
      const baseline = pool.stats();
      const { inputs, targets } = data();
      const model = new Mlp(7);
      const optimizer = (make as unknown as (ps: Parameter[]) => Optimizer<never>)(
        model.parameters(),
      );
      const sizes: number[] = [];
      const live: number[] = [];
      for (let step = 0; step < 40; step++) {
        const loss = tidy(() => mseLoss(model.forward(inputs), targets));
        sizes.push(graphSize(loss));
        loss.backward();
        await optimizer.step({ with: [loss] });
        loss.dispose();
        for (const parameter of model.parameters()) {
          t.ok(parameter.value.realized, `step ${step}: the new value is realized`);
          t.equal(graphSize(parameter.value), 0, `step ${step}: and reads nothing`);
        }
        live.push(pool.stats().live);
      }
      // The first loss also realizes the initial values; every later one reads realized values.
      t.ok(sizes[0]! > sizes[1]!, `the first graph initialises the parameters: ${sizes[0]}`);
      t.ok(
        sizes.slice(1).every((size) => size === sizes[1]),
        `the loss graph has ${sizes[1]} nodes on every later step: ${[...new Set(sizes)]}`,
      );
      t.ok(
        live.slice(1).every((count) => count === live[1]),
        `live buffers settle after the first step: ${[...new Set(live)]}`,
      );
      optimizer.dispose();
      model.dispose();
      inputs.dispose();
      targets.dispose();
      t.equal(pool.stats().live, baseline.live, 'every buffer came back');
      t.equal(pool.stats().leaked, baseline.leaked, 'nothing was left to the collector');
    });
  }

  it('grows when values are assigned but never realized (the hazard steps avoid)', async (t) => {
    using p = new Parameter(tensor([1, 2, 3], { dtype: 'f32' }));
    const sizes: number[] = [];
    for (let step = 0; step < 5; step++) {
      p.value = noGrad(() => p.value.mul(0.5));
      sizes.push(graphSize(p.value));
    }
    t.ok(
      sizes.every((size, i) => i === 0 || size > sizes[i - 1]!),
      `each value chains off the one before: ${sizes}`,
    );
    await realize(p.value);
    t.equal(graphSize(p.value), 0);
  });

  it('frees replaced values and gradients as each step commits', async (t) => {
    const pool = poolFor(backendFor('cpu'));
    using p = new Parameter(tensor([1, 2, 3, 4], { dtype: 'f32' }));
    using optimizer = new SGD([p], { lr: 0.1 });
    await realize(p.value);
    const counts: number[] = [];
    for (let step = 0; step < 10; step++) {
      p.grad = tensor([1, 1, 1, 1], { dtype: 'f32' });
      await realize(p.grad!);
      const before = p.value;
      await optimizer.step();
      t.ok(before.disposed, `step ${step}: the replaced value was disposed`);
      counts.push(pool.stats().live);
    }
    t.ok(
      counts.every((count) => count === counts[0]),
      `one value's buffers on every step: ${[...new Set(counts)]}`,
    );
  });
});

/** A run of clipped Adam steps on `device`, read back. */
async function train(device: string, steps: number) {
  using model = new Mlp(13, device);
  using optimizer = new Adam(model.parameters(), { lr: 0.02, weightDecay: 0.01 });
  const { inputs, targets } = data(device);
  const losses: number[] = [];
  const norms: number[] = [];
  for (let step = 0; step < steps; step++) {
    using loss = tidy(() => mseLoss(model.forward(inputs), targets));
    loss.backward();
    await realize(loss, ...model.parameters().map((parameter) => parameter.grad!));
    norms.push(await clipGradNorm(model.parameters(), 0.5));
    await optimizer.step();
    losses.push(await loss.item());
  }
  const state = new Map<string, number[]>();
  for (const [path, value] of model.stateDict()) state.set(path, await values(value));
  for (const [key, entry] of Object.entries(optimizer.stateDict().state)) {
    for (const [name, buffer] of Object.entries(entry.buffers)) {
      state.set(`${key}.${name}`, await values(buffer));
    }
  }
  inputs.dispose();
  targets.dispose();
  return { losses, norms, state };
}

/** The contract's f32 tolerance, with room for a run of chained steps. */
function close(got: readonly number[], want: readonly number[]): string | null {
  if (got.length !== want.length) return `${got.length} values, not ${want.length}`;
  for (let i = 0; i < got.length; i++) {
    if (!(Math.abs(got[i]! - want[i]!) <= 1e-5 + 1e-3 * Math.abs(want[i]!))) {
      return `element ${i}: ${got[i]} against ${want[i]}`;
    }
  }
  return null;
}

describe('fino:tensor/optim on GPU devices', () => {
  it('has the devices this machine provides', (t) => {
    t.ok(DEVICES.includes('gpufake'));
    if (!vulkan.driver) t.ok(typeof vulkan.reason === 'string', `no Vulkan: ${vulkan.reason}`);
  });

  for (const device of DEVICES) {
    it(`${device}: agrees with the CPU over a run of clipped Adam steps`, async (t) => {
      const want = await train('cpu', 12);
      const got = await train(device, 12);
      t.equal(close(got.losses, want.losses), null, 'losses');
      t.equal(close(got.norms, want.norms), null, 'norms');
      t.ok(want.losses.at(-1)! < want.losses[0]!, 'the loss fell');
      t.deepEqual([...got.state.keys()], [...want.state.keys()]);
      for (const [key, value] of got.state) t.equal(close(value, want.state.get(key)!), null, key);
    });

    it(`${device}: returns the pool to its baseline after a run`, async (t) => {
      const pool = poolFor(backendFor(device));
      await settle(device);
      const baseline = pool.stats().live;
      await train(device, 3);
      await settle(device);
      t.equal(pool.stats().live, baseline);
    });
  }
});
