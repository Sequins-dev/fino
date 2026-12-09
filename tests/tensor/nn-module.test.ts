/**
 * `fino:tensor/nn` parameters and modules: what a parameter accepts and how
 * replacing its value retires the old one, registration and paths, modes,
 * the one-device rule, disposal, and that a training step returns the pool
 * to where it started.
 */
import { describe, it } from 'fino:test/test';
import * as nn from 'fino:tensor/nn';
import {
  Embedding,
  LayerNorm,
  Linear,
  Module,
  Parameter,
  Sequential,
  TransformerBlock,
  crossEntropy,
} from 'fino:tensor/nn';
import { Generator, noGrad, realize, tensor, tidy, zeros, type Tensor } from 'fino:tensor';
import { gpuProvider } from 'internal:gpu/backend';
import { createFakeDriver } from 'internal:gpu/fake';
import { backendFor } from 'internal:tensor/create';
import { poolFor } from 'internal:tensor/pool';
import { defaultRegistry } from 'internal:tensor/registry';

// A second device, ranked below the CPU so 'auto' is unaffected.
if (!defaultRegistry.types().includes('gpufake')) {
  defaultRegistry.register(gpuProvider('gpufake', () => createFakeDriver(), -50));
}

const F32 = { dtype: 'f32' } as const;
const values = async (t: Tensor) => Array.from(await t.data(), Number);

/** A module with one parameter and one child, registered through the protected API. */
class Pair extends Module {
  readonly scale: Parameter;
  readonly inner: Linear;
  constructor(generator: Generator, device = 'cpu') {
    super();
    this.scale = this.registerParameter('scale', tensor([1, 2], { dtype: 'f32', device }));
    this.inner = this.registerModule('inner', new Linear(2, 2, { generator, device }));
  }
  register(name: string, value: Tensor | Parameter | Module): unknown {
    return value instanceof Module
      ? this.registerModule(name, value)
      : this.registerParameter(name, value);
  }
  forward(x: Tensor): Tensor {
    this.checkInput(x);
    return this.inner.forward(x.mul(this.scale.value));
  }
}

describe('nn: surface', () => {
  it('exports exactly the documented values', (t) => {
    t.deepEqual(Object.keys(nn).sort(), [
      'Dropout',
      'Embedding',
      'LayerNorm',
      'Linear',
      'Module',
      'MultiHeadAttention',
      'Parameter',
      'RMSNorm',
      'Sequential',
      'StateDictError',
      'TransformerBlock',
      'crossEntropy',
      'dropout',
      'fans',
      'kaimingNormal',
      'kaimingUniform',
      'mseLoss',
      'nllLoss',
      'xavierNormal',
      'xavierUniform',
    ]);
  });
});

describe('nn: parameters', () => {
  it('holds a float leaf that requires gradients', async (t) => {
    const raw = tensor([1, 2, 3], F32);
    using parameter = new Parameter(raw);
    t.notEqual(parameter.value, raw, 'a private view, not the tensor given');
    t.ok(parameter.value.isLeaf && parameter.value.requiresGrad);
    t.deepEqual(await values(parameter.value), [1, 2, 3]);
    t.deepEqual(parameter.shape, [3]);
    t.equal(parameter.dtype, 'f32');
    t.equal(parameter.device.type, 'cpu');
    t.equal(parameter.size, 3);
    t.equal(parameter.grad, null);
    t.equal(String(parameter), 'Parameter([3] f32, cpu:0)');
  });

  it('refuses what cannot be a parameter', (t) => {
    t.throws(() => new Parameter(tensor([1, 2])), /must be a float tensor, not i32/);
    t.throws(() => new Parameter(42 as unknown as Tensor), /holds a tensor, not number/);
    const leaf = tensor([1, 2], { ...F32, requiresGrad: true });
    t.throws(() => new Parameter(leaf.mul(2)), /must be a leaf tensor/);
    const gone = tensor([1], F32);
    gone.dispose();
    t.throws(() => new Parameter(gone), /was disposed/);
  });

  it('survives the tidy it was created in', async (t) => {
    const parameter = tidy(() => new Parameter(tensor([4, 5], F32)));
    t.deepEqual(await values(parameter.value), [4, 5]);
    parameter.dispose();
    t.ok(parameter.disposed);
    t.throws(() => parameter.value, /parameter \[2\] f32 was disposed/);
    parameter.dispose();
  });

  it('takes a replacement only of the same shape, dtype, and device', (t) => {
    using parameter = new Parameter(tensor([1, 2], F32));
    t.throws(() => {
      parameter.value = tensor([1, 2, 3], F32);
    }, /new value for \[2\] f32 on cpu:0 must match it, not \[3\] f32 on cpu:0/);
    t.throws(() => {
      parameter.value = tensor([1, 2], { dtype: 'f64' });
    }, /not \[2\] f64/);
    t.throws(() => {
      parameter.value = tensor([1, 2], { dtype: 'f32', device: 'gpufake' });
    }, /not \[2\] f32 on gpufake:0/);
    const before = parameter.value;
    t.throws(() => {
      parameter.value = before.mul(2);
    }, /must be a leaf tensor/);
    t.equal(parameter.value, before, 'a refused replacement changes nothing');
  });

  it('disposes a replaced value, with its gradient, once the current value is realized', async (t) => {
    using parameter = new Parameter(tensor([1, 2], F32));
    const first = parameter.value;
    first.mul(first).sum().backward();
    await realize(first.grad!);
    const firstGrad = first.grad!;
    parameter.value = noGrad(() => first.sub(firstGrad.mul(0.5)));
    const second = parameter.value;
    t.notOk(first.disposed, 'the replacement still reads it');
    t.equal(parameter.grad, null, 'the replacement starts without a gradient');
    t.ok(second.requiresGrad);
    await realize(second);
    t.deepEqual(await values(parameter.value), [0, 0]);
    t.ok(first.disposed, 'swept once the replacement holds its value');
    t.ok(firstGrad.disposed);

    // A chain of unrealized replacements keeps every link until the current value is realized.
    parameter.value = noGrad(() => second.add(1));
    const third = parameter.value;
    parameter.value = noGrad(() => third.add(1));
    const fourth = parameter.value;
    t.notOk(second.disposed);
    t.notOk(third.disposed);
    await realize(fourth);
    t.deepEqual(await values(parameter.value), [2, 2]);
    t.ok(second.disposed && third.disposed);
    t.notOk(fourth.disposed);
  });

  it('keeps every replaced value while the current one is unrealized, even after a later one was', async (t) => {
    using parameter = new Parameter(tensor([1, 2], F32));
    const first = parameter.value;
    await realize(first);
    parameter.value = noGrad(() => first.mul(3));
    await realize(parameter.value);
    // Composed from the oldest value, which must survive the realized one between.
    parameter.value = noGrad(() => first.add(10));
    t.notOk(first.disposed);
    t.deepEqual(await values(parameter.value), [11, 12]);
  });

  it('disposes every value it still holds when it is disposed', async (t) => {
    const parameter = new Parameter(tensor([1, 2], F32));
    const first = parameter.value;
    await realize(first);
    const next = noGrad(() => first.add(1));
    parameter.value = next;
    const second = parameter.value;
    parameter.dispose();
    t.ok(first.disposed && second.disposed);
    t.notOk(next.disposed, "what the caller assigned stays the caller's");
    t.throws(() => {
      parameter.value = tensor([1, 2], F32);
    }, /was disposed/);
  });
});

describe('nn: modules', () => {
  it('names parameters by path, depth first, in registration order', (t) => {
    using pair = new Pair(new Generator(1));
    t.deepEqual([...pair.namedParameters().keys()], ['scale', 'inner.weight', 'inner.bias']);
    t.deepEqual(pair.parameters(), [pair.scale, pair.inner.weight, pair.inner.bias!]);
    t.deepEqual([...pair.stateDict().keys()], ['scale', 'inner.weight', 'inner.bias']);
    t.equal(pair.device?.type, 'cpu');
    t.equal(new Module().device, null, 'a module without parameters has no device');
  });

  it('lists a shared parameter under every path but once among parameters', (t) => {
    using pair = new Pair(new Generator(1));
    pair.register('tied', pair.inner.weight);
    t.deepEqual(
      [...pair.namedParameters().keys()],
      ['scale', 'tied', 'inner.weight', 'inner.bias'],
    );
    t.equal(pair.parameters().length, 3);
  });

  it('refuses bad names, duplicates, non-modules, and cycles', (t) => {
    using pair = new Pair(new Generator(1));
    for (const name of ['', 'a.b', 7 as unknown as string]) {
      t.throws(() => pair.register(name, tensor([1.5])), /non-empty string without '\.'/);
    }
    t.throws(() => pair.register('scale', tensor([1.5])), /'scale' is already registered/);
    const gone = new Parameter(tensor([1.5]));
    gone.dispose();
    t.throws(() => pair.register('gone', gone), /parameter 'gone' was disposed/);
    t.throws(() => pair.register('inner', new Module()), /'inner' is already registered/);
    t.throws(() => pair.register('loop', pair), /would make the module tree a cycle/);
    const outer = new Sequential(pair);
    t.throws(() => pair.register('up', outer), /cycle/);
    t.throws(
      () =>
        (pair as unknown as { registerModule(n: string, m: unknown): void }).registerModule(
          'x',
          {},
        ),
      /must be a Module/,
    );
  });

  it('keeps every parameter of a tree on one device', (t) => {
    const generator = new Generator(1);
    using pair = new Pair(generator);
    const stray = tensor([1.5], { device: 'gpufake' });
    t.throws(
      () => pair.register('stray', stray),
      /'stray' is on gpufake:0, but Pair holds its parameters on cpu:0/,
    );
    t.notOk(stray.disposed, "a refused tensor stays the caller's");
    stray.dispose();
    using elsewhere = new Linear(2, 2, { generator, device: 'gpufake' });
    t.throws(() => pair.register('elsewhere', elsewhere), /'elsewhere' is on gpufake:0/);
    t.equal(pair.namedParameters().size, 3, 'nothing was registered');
  });

  it('refuses an input on another device, naming the layer and both devices', (t) => {
    const generator = new Generator(1);
    using layer = new Linear(2, 3, { generator });
    using x = tensor([[1, 2]], { device: 'gpufake' });
    t.throws(
      () => layer.forward(x),
      /Linear holds its parameters on cpu:0, but its input is on gpufake:0; create the input on cpu:0/,
    );
    using norm = new LayerNorm(2, { device: 'gpufake' });
    t.throws(() => norm.forward(tensor([[1, 2]])), /LayerNorm holds its parameters on gpufake:0/);
    using table = new Embedding(4, 2, { generator });
    t.throws(() => table.forward(tensor([1], { device: 'gpufake' })), /Embedding holds/);
    t.throws(() => layer.forward('x' as unknown as Tensor), /takes a tensor, not string/);
  });

  it('switches training mode across the whole tree', (t) => {
    using block = new TransformerBlock(4, 2, { generator: new Generator(1), dropout: 0.5 });
    t.ok(block.training);
    t.equal(block.eval(), block);
    t.notOk(block.training);
    const named = block as unknown as Module;
    t.notOk(named.training);
    block.train();
    t.ok(block.training);
    block.train(false);
    t.notOk(block.training);
  });

  it('clears gradients across the tree', async (t) => {
    using pair = new Pair(new Generator(1));
    pair
      .forward(tensor([[1, 2]]))
      .sum()
      .backward();
    t.ok(pair.parameters().every((parameter) => parameter.grad !== null));
    const grad = pair.scale.grad!;
    pair.zeroGrad();
    t.ok(pair.parameters().every((parameter) => parameter.grad === null));
    t.ok(grad.disposed);
  });

  it('disposes its whole tree, and is unusable afterwards', (t) => {
    const pair = new Pair(new Generator(1));
    const all = pair.parameters();
    pair.dispose();
    t.ok(pair.disposed && pair.inner.disposed);
    t.ok(all.every((parameter) => parameter.disposed));
    t.throws(() => pair.forward(tensor([[1, 2]])), /Pair was disposed and cannot be used/);
    t.throws(() => pair.inner.forward(tensor([[1, 2]])), /Linear was disposed/);
    t.throws(() => pair.stateDict(), /was disposed/);
    t.throws(() => pair.train(), /was disposed/);
    t.throws(() => new Sequential(pair), /was disposed/);
    pair.dispose();
  });

  it('borrows its state: disposing a state-dictionary tensor frees nothing', async (t) => {
    using pair = new Pair(new Generator(1));
    const state = pair.stateDict();
    for (const tensor of state.values()) tensor.dispose();
    t.deepEqual(await values(pair.scale.value), [1, 2]);
  });
});

describe('nn: memory', () => {
  it('returns the pool to its baseline after a training step and disposal', async (t) => {
    const pool = poolFor(backendFor('cpu'));
    // Buffers taken and not returned by disposal. The collector freeing an
    // earlier test's leftover moves a buffer from live to leaked, so the sum
    // does not depend on when garbage collection runs; a buffer this test
    // failed to dispose counts whether or not it has been collected yet.
    const held = () => pool.stats().live + pool.stats().leaked;
    const baseline = held();
    const generator = new Generator(5);
    const model = new Sequential(
      new Embedding(8, 4, { generator }),
      new TransformerBlock(4, 2, { generator, causal: true, dropout: 0.25 }),
      new Linear(4, 8, { generator }),
    );
    const ids = tensor([[1, 2, 3]]);
    const targets = tensor([[2, 3, 4]]);
    for (let step = 0; step < 2; step++) {
      const loss = tidy(() => crossEntropy(model.forward(ids), targets));
      loss.backward();
      const parameters = model.parameters();
      await realize(loss, ...parameters.map((parameter) => parameter.grad!));
      for (const parameter of parameters) {
        // tidy disposes the scaled gradient; only the new value survives.
        parameter.value = tidy(() => noGrad(() => parameter.value.sub(parameter.grad!.mul(0.01))));
      }
      await realize(...parameters.map((parameter) => parameter.value));
      loss.dispose();
    }
    await model.loadStateDict(model.stateDict());
    t.ok(held() > baseline, 'the model holds its parameters');
    model.dispose();
    ids.dispose();
    targets.dispose();
    t.equal(held(), baseline, 'every buffer came back by disposal, none left to the collector');
  });

  it('builds without allocating: parameters are realized when first used', (t) => {
    const pool = poolFor(backendFor('cpu'));
    const before = pool.stats();
    using layer = new Linear(64, 64, { generator: new Generator(1) });
    t.deepEqual(pool.stats(), before);
    t.notOk(layer.weight.value.realized);
    using zero = zeros([1]);
    t.notOk(zero.realized);
  });
});

describe('nn: a parameter owns a private value', () => {
  it('keeps its value when another parameter it was copied from takes a step', async (t) => {
    const generator = new Generator(1);
    using embed = new Linear(2, 2, { generator });
    using head = new Linear(2, 2, { generator });
    await realize(embed.weight.value);
    head.weight.value = embed.weight.value;
    const want = await values(head.weight.value);
    embed.weight.value = noGrad(() => embed.weight.value.mul(2));
    await realize(embed.weight.value);
    t.notOk(embed.weight.value.disposed, 'the step swept what embed replaced');
    t.deepEqual(await values(head.weight.value), want);
  });

  it('can roll back to a value it held before', async (t) => {
    using parameter = new Parameter(tensor([1, 2], F32));
    const first = parameter.value;
    await realize(first);
    parameter.value = noGrad(() => first.mul(2));
    await realize(parameter.value);
    parameter.value = first;
    t.notOk(parameter.value.disposed);
    t.deepEqual(await values(parameter.value), [1, 2]);
    parameter.value = noGrad(() => parameter.value.add(1));
    await realize(parameter.value);
    t.deepEqual(await values(parameter.value), [2, 3]);
  });

  it('keeps a value assigned from another module state dictionary after that module moves on', async (t) => {
    using source = new Linear(2, 2, { generator: new Generator(1) });
    using target = new Linear(2, 2, { generator: new Generator(2) });
    await realize(source.weight.value);
    target.weight.value = source.stateDict().get('weight')!;
    const want = await values(target.weight.value);
    source.weight.value = noGrad(() => source.weight.value.add(1));
    await realize(source.weight.value);
    t.notOk(source.weight.value.disposed, 'the source swept its replaced value');
    t.deepEqual(await values(target.weight.value), want);
  });

  it('leaves the tensor it was given to its caller', async (t) => {
    using raw = tensor([1, 2], F32);
    await realize(raw);
    const parameter = new Parameter(raw);
    t.notEqual(parameter.value, raw);
    t.notOk(raw.requiresGrad, 'the caller tensor is unchanged');
    parameter.dispose();
    t.notOk(raw.disposed);
    t.deepEqual(await values(raw), [1, 2]);
  });
});
