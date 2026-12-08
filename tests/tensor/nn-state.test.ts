/**
 * `fino:tensor/nn` state dictionaries: round trips between modules and
 * through bytes, and the atomic load. Every refused or failed load is checked
 * to leave each parameter holding the very tensor, and the values, it held
 * before.
 */
import { describe, it, type TestContext } from 'fino:test/test';
import {
  Linear,
  Module,
  Sequential,
  StateDictError,
  TransformerBlock,
  type Parameter,
} from 'fino:tensor/nn';
import { Generator, fromBytes, noGrad, realize, tensor, type Tensor } from 'fino:tensor';
import { gpuProvider } from 'internal:gpu/backend';
import { createFakeDriver } from 'internal:gpu/fake';
import { defaultRegistry } from 'internal:tensor/registry';

if (!defaultRegistry.types().includes('gpufake')) {
  defaultRegistry.register(gpuProvider('gpufake', () => createFakeDriver(), -50));
}

const values = async (t: Tensor) => Array.from(await t.data(), Number);

const model = (seed: number, device = 'cpu') => {
  const generator = new Generator(seed);
  return new Sequential(
    new Linear(3, 4, { generator, device }),
    new Linear(4, 2, { generator, device }),
  );
};

/** Every parameter's tensor and values, to show a refused load changed nothing. */
async function snapshot(module: Module) {
  const out: { path: string; parameter: Parameter; value: Tensor; data: number[] }[] = [];
  for (const [path, parameter] of module.namedParameters()) {
    out.push({ path, parameter, value: parameter.value, data: await values(parameter.value) });
  }
  return out;
}

async function unchanged(t: TestContext, before: Awaited<ReturnType<typeof snapshot>>) {
  for (const { path, parameter, value, data } of before) {
    t.equal(parameter.value, value, `${path} holds the same tensor`);
    t.deepEqual(await values(parameter.value), data, `${path} holds the same values`);
  }
}

describe('nn: state-dictionary round trips', () => {
  it('copies one module into another, which then computes the same', async (t) => {
    using source = model(1);
    using target = model(2);
    using x = tensor([[0.5, -1, 2]]);
    const want = await values(source.forward(x));
    const start = await values(target.forward(x));
    t.ok(
      start.some((v, i) => v !== want[i]),
      'different seeds start apart',
    );
    await target.loadStateDict(source.stateDict());
    t.deepEqual(await values(target.forward(x)), want);
    for (const [path, parameter] of target.namedParameters()) {
      t.ok(parameter.value.requiresGrad, `${path} still trains`);
      t.equal(parameter.grad, null, `${path} starts without a gradient`);
    }
  });

  it('shares the loaded storage, so the source can be disposed after the load', async (t) => {
    using target = model(2);
    const state = new Map<string, Tensor>();
    for (const [path, parameter] of target.namedParameters()) {
      state.set(path, tensor(new Float32Array(parameter.size).fill(0.25)).reshape(parameter.shape));
    }
    await target.loadStateDict(state);
    for (const tensor of state.values()) tensor.dispose();
    for (const parameter of target.parameters()) {
      t.ok((await values(parameter.value)).every((v) => v === 0.25));
    }
  });

  it('round-trips through bytes, as a checkpoint would', async (t) => {
    using source = model(3);
    const saved = new Map<string, { bytes: Uint8Array; shape: readonly number[] }>();
    for (const [path, value] of source.stateDict()) {
      saved.set(path, { bytes: await value.bytes(), shape: value.shape });
    }
    using target = model(4);
    const restored: Record<string, Tensor> = {};
    for (const [path, { bytes, shape }] of saved) restored[path] = fromBytes(bytes, shape, 'f32');
    await target.loadStateDict(restored);
    for (const [path, value] of target.stateDict()) {
      t.deepEqual(await value.bytes(), saved.get(path)!.bytes, path);
    }
  });

  it('loads a module into itself', async (t) => {
    using module = model(5);
    const before = await snapshot(module);
    await module.loadStateDict(module.stateDict());
    for (const { path, parameter, value, data } of before) {
      t.notEqual(parameter.value, value, `${path} holds a new tensor`);
      t.ok(value.disposed, `${path}'s old tensor was disposed`);
      t.deepEqual(await values(parameter.value), data, `${path} kept its values`);
    }
  });

  it('loads a subset without strict, and ignores keys it does not have', async (t) => {
    using source = model(6);
    using target = model(7);
    const state = source.stateDict();
    const bias = target.namedParameters().get('1.bias')!;
    const kept = bias.value;
    state.delete('1.bias');
    state.set('extra', tensor([1.5]));
    await target.loadStateDict(state, { strict: false });
    t.equal(bias.value, kept, 'the missing key left its parameter alone');
    t.deepEqual(
      await values(target.namedParameters().get('0.weight')!.value),
      await values(source.namedParameters().get('0.weight')!.value),
    );
  });

  it('loads a shared parameter once, from either of its paths', async (t) => {
    class Tied extends Module {
      readonly layer: Linear;
      constructor() {
        super();
        this.layer = this.registerModule(
          'layer',
          new Linear(2, 2, { generator: new Generator(1) }),
        );
        this.registerParameter('alias', this.layer.weight);
      }
    }
    using tied = new Tied();
    const weight = tensor(
      [
        [1, 2],
        [3, 4],
      ],
      { dtype: 'f32' },
    );
    await tied.loadStateDict({
      'layer.weight': weight,
      'layer.bias': tensor([0, 0], { dtype: 'f32' }),
      alias: weight,
    });
    t.deepEqual(await values(tied.layer.weight.value), [1, 2, 3, 4]);
    t.throws(
      () =>
        tied.loadStateDict({
          'layer.weight': weight,
          'layer.bias': tensor([0, 0], { dtype: 'f32' }),
          alias: tensor(
            [
              [0, 0],
              [0, 0],
            ],
            { dtype: 'f32' },
          ),
        }),
      /alias: names a parameter shared with an earlier key, but a different tensor/,
    );
  });

  it('loads a transformer block, keyed by nested paths', async (t) => {
    using source = new TransformerBlock(4, 2, { generator: new Generator(8), causal: true });
    using target = new TransformerBlock(4, 2, { generator: new Generator(9), causal: true });
    using x = new Generator(10).normal([1, 3, 4]);
    await target.loadStateDict(source.stateDict());
    t.deepEqual(await values(target.forward(x)), await values(source.forward(x)));
  });
});

describe('nn: refused loads change nothing', () => {
  /** Expect `state` to be refused with exactly `problems`, and `module` to be unchanged. */
  async function refused(
    t: TestContext,
    module: Module,
    state: Map<string, unknown>,
    problems: { key: string; kind: string; expected?: string; actual?: string }[],
    message: RegExp,
  ) {
    const before = await snapshot(module);
    let caught: unknown;
    try {
      void module.loadStateDict(state as Map<string, Tensor>);
    } catch (error) {
      caught = error; // synchronously: a mismatch is a programmer error
    }
    t.ok(caught instanceof StateDictError, 'a StateDictError');
    const error = caught as StateDictError;
    t.equal(error.name, 'StateDictError');
    t.deepEqual(error.problems, problems);
    t.match(error.message, /nothing was loaded/);
    t.match(error.message, message);
    await unchanged(t, before);
  }

  const goodState = (module: Module) => {
    const state = new Map<string, unknown>();
    for (const [path, parameter] of module.namedParameters()) {
      state.set(
        path,
        noGrad(() => parameter.value.add(1)),
      );
    }
    return state;
  };

  it('refuses a missing key', async (t) => {
    using module = model(1);
    const state = goodState(module);
    state.delete('1.weight');
    await refused(t, module, state, [{ key: '1.weight', kind: 'missing' }], /1\.weight: missing/);
  });

  it('refuses an unexpected key', async (t) => {
    using module = model(1);
    const state = goodState(module);
    state.set('2.weight', tensor([1.5]));
    await refused(t, module, state, [{ key: '2.weight', kind: 'unexpected' }], /not a parameter/);
  });

  it('refuses a shape mismatch', async (t) => {
    using module = model(1);
    const state = goodState(module);
    state.set('0.bias', tensor([1, 2, 3], { dtype: 'f32' }));
    await refused(
      t,
      module,
      state,
      [{ key: '0.bias', kind: 'shape', expected: '[4]', actual: '[3]' }],
      /0\.bias: shape is \[3\], but the module's is \[4\]/,
    );
  });

  it('refuses a dtype mismatch, rather than casting', async (t) => {
    using module = model(1);
    const state = goodState(module);
    state.set('0.bias', tensor([1, 2, 3, 4], { dtype: 'f64' }));
    await refused(
      t,
      module,
      state,
      [{ key: '0.bias', kind: 'dtype', expected: 'f32', actual: 'f64' }],
      /dtype is f64, but the module's is f32/,
    );
  });

  it('refuses a device mismatch, rather than moving', async (t) => {
    using module = model(1);
    const state = goodState(module);
    state.set('0.bias', tensor([1, 2, 3, 4], { dtype: 'f32', device: 'gpufake' }));
    await refused(
      t,
      module,
      state,
      [{ key: '0.bias', kind: 'device', expected: 'cpu:0', actual: 'gpufake:0' }],
      /device is gpufake:0, but the module's is cpu:0/,
    );
  });

  it('refuses a disposed tensor and a value that is not a tensor', async (t) => {
    using module = model(1);
    const state = goodState(module);
    const gone = tensor([1, 2, 3, 4], { dtype: 'f32' });
    gone.dispose();
    state.set('0.bias', gone);
    state.set('1.bias', [1, 2]);
    state.set('1.weight', null);
    await refused(
      t,
      module,
      state,
      [
        { key: '0.bias', kind: 'disposed' },
        { key: '1.weight', kind: 'invalid', actual: 'null' },
        { key: '1.bias', kind: 'invalid', actual: 'object' },
      ],
      /1\.bias: is object, not a tensor/,
    );
  });

  it('refuses a borrowed tensor whose parameter has since replaced it', async (t) => {
    using module = model(1);
    await realize(...module.parameters().map((parameter) => parameter.value));
    const stale = module.stateDict();
    for (const parameter of module.parameters()) {
      parameter.value = noGrad(() => parameter.value.mul(2));
    }
    await realize(...module.parameters().map((parameter) => parameter.value));
    module.parameters().forEach((parameter) => parameter.value); // sweeps the replaced values
    await refused(
      t,
      module,
      stale as Map<string, unknown>,
      [...stale.keys()].map((key) => ({ key, kind: 'disposed' })),
      /the tensor was disposed/,
    );
  });

  it('lists every problem at once, after checking every entry', async (t) => {
    using module = model(1);
    const state = goodState(module);
    state.delete('0.weight');
    state.set('0.bias', tensor([1, 2], { dtype: 'f32' }));
    state.set('surplus', tensor([1.5]));
    await refused(
      t,
      module,
      state,
      [
        { key: '0.bias', kind: 'shape', expected: '[4]', actual: '[2]' },
        { key: 'surplus', kind: 'unexpected' },
        { key: '0.weight', kind: 'missing' },
      ],
      /0\.bias[\s\S]*surplus[\s\S]*0\.weight/,
    );
  });

  it('checks shapes, dtypes, and devices even without strict', async (t) => {
    using module = model(1);
    const state = new Map<string, unknown>([['1.bias', tensor([1, 2, 3], { dtype: 'f32' })]]);
    const before = await snapshot(module);
    t.throws(
      () => module.loadStateDict(state as Map<string, Tensor>, { strict: false }),
      StateDictError,
    );
    await unchanged(t, before);
  });

  it('changes nothing when realizing the new values fails', async (t) => {
    using module = model(1);
    const state = goodState(module);
    const operand = tensor([1, 2, 3, 4], { dtype: 'f32' });
    await realize(operand);
    state.set('0.bias', operand.mul(1));
    operand.dispose(); // what 0.bias was composed from is gone, so it cannot be realized
    const before = await snapshot(module);
    await t.rejects(
      () => module.loadStateDict(state as Map<string, Tensor>),
      /disposed after it was realized/,
    );
    await unchanged(t, before);
  });

  it('changes nothing when a parameter is replaced while the load runs', async (t) => {
    using module = model(1);
    const state = goodState(module);
    const weight = module.namedParameters().get('0.weight')!;
    const loading = module.loadStateDict(state as Map<string, Tensor>);
    const replacement = noGrad(() => weight.value.mul(3));
    weight.value = replacement;
    await t.rejects(() => loading, /replaced or disposed while the state dictionary loaded/);
    t.deepEqual(
      await values(weight.value),
      await values(replacement),
      'the concurrent replacement stands',
    );
    const bias = module.namedParameters().get('0.bias')!;
    t.notOk(bias.value.disposed);
  });

  it('rejects a load into a module disposed while it runs', async (t) => {
    const module = model(1);
    const loading = module.loadStateDict(goodState(module) as Map<string, Tensor>);
    module.dispose();
    await t.rejects(() => loading, /replaced or disposed/);
    t.throws(() => module.stateDict(), /was disposed/);
  });
});

describe('nn: load errors and concurrency', () => {
  it('throws a mismatch synchronously, at the call', (t) => {
    using module = model(1);
    let pending: Promise<void> | undefined;
    t.throws(() => {
      pending = module.loadStateDict(new Map());
    }, StateDictError);
    pending?.catch(() => {});
    t.equal(pending, undefined, 'no promise was returned');
    const gone = model(2);
    gone.dispose();
    t.throws(() => {
      pending = gone.loadStateDict(new Map());
    }, /was disposed/);
  });

  it('lets the first of two concurrent loads win and rejects the second', async (t) => {
    using module = model(1);
    using first = model(2);
    using second = model(3);
    const a = module.loadStateDict(first.stateDict());
    const b = module.loadStateDict(second.stateDict());
    await a;
    await t.rejects(() => b, /replaced or disposed while the state dictionary loaded/);
    for (const [path, value] of first.stateDict()) {
      t.deepEqual(
        await values(module.namedParameters().get(path)!.value),
        await values(value),
        path,
      );
    }
  });

  it('loads one tensor into two parameters that are not shared', async (t) => {
    using module = new Sequential(
      new Linear(2, 2, { generator: new Generator(1) }),
      new Linear(2, 2, { generator: new Generator(2) }),
    );
    const state = module.stateDict();
    using bias = tensor([0.5, -0.5], { dtype: 'f32' });
    state.set('0.bias', bias);
    state.set('1.bias', bias);
    await module.loadStateDict(state);
    const [left, right] = [
      module.namedParameters().get('0.bias')!,
      module.namedParameters().get('1.bias')!,
    ];
    t.notEqual(left, right);
    t.notEqual(left.value, right.value, 'each holds its own value');
    left.value = noGrad(() => left.value.mul(4));
    await realize(left.value);
    t.deepEqual(await values(left.value), [2, -2]);
    t.deepEqual(await values(right.value), [0.5, -0.5]);
  });
});
