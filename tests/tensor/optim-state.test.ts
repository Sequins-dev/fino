/**
 * `fino:tensor/optim` checkpoints and atomicity: optimizer state dictionaries
 * round trip (directly, through `structuredClone` and bytes, and into
 * itself), so a resumed run matches an uninterrupted one; a load checks
 * everything first and throws one `StateDictError` listing every problem;
 * and a step or load that fails, overlaps another, or outlives its optimizer
 * changes nothing.
 */
import { describe, it } from 'fino:test/test';
import { fromBytes, noGrad, realize, tensor, type Tensor } from 'fino:tensor';
import { Parameter, StateDictError } from 'fino:tensor/nn';
import { Adam, AdamW, SGD, type OptimizerStateDict } from 'fino:tensor/optim';
import { gpuProvider } from 'internal:gpu/backend';
import { createFakeDriver } from 'internal:gpu/fake';
import { defaultRegistry } from 'internal:tensor/registry';

if (!defaultRegistry.types().includes('gpufake')) {
  defaultRegistry.register(gpuProvider('gpufake', () => createFakeDriver(), -50));
}

const values = async (t: Tensor) => Array.from(await t.data(), Number);

const INITIAL = [
  [0.5, -1.25, 2, 0],
  [1, 0.25, -0.5, 3],
];
const GRADS = [
  [0.1, -0.2, 0.3, 0.05],
  [-0.4, 0.1, 0.25, -0.3],
  [0.2, 0.2, -0.1, 0.6],
  [0.05, -0.5, 0.4, -0.1],
  [0.3, 0.3, -0.2, 0.1],
];

const params = () => INITIAL.map((v) => new Parameter(tensor(v, { dtype: 'f32' })));

/** Give every parameter the step-`i` gradient, scaled per parameter so they differ. */
function grads(ps: readonly Parameter[], i: number): void {
  ps.forEach((p, j) => {
    p.grad = tensor(
      GRADS[i]!.map((g) => g * (j + 1)),
      { dtype: 'f32' },
    );
  });
}

const adamPair = (ps: Parameter[]) =>
  new AdamW([{ params: [ps[0]!] }, { params: [ps[1]!], lr: 0.02, weightDecay: 0 }], { lr: 0.05 });

async function snapshot(ps: readonly Parameter[]): Promise<number[][]> {
  return Promise.all(ps.map((p) => values(p.value)));
}

async function stateValues(state: OptimizerStateDict): Promise<unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, { step, buffers }] of Object.entries(state.state)) {
    const b: Record<string, number[]> = {};
    for (const [name, tensor] of Object.entries(buffers)) b[name] = await values(tensor);
    out[key] = { step, buffers: b };
  }
  return { steps: state.steps, groups: state.groups, state: out };
}

describe('fino:tensor/optim state dictionaries', () => {
  it('describes steps, groups by index, and borrowed buffers', async (t) => {
    const ps = params();
    using optimizer = adamPair(ps);
    t.deepEqual(optimizer.stateDict(), {
      steps: 0,
      groups: [
        { lr: 0.05, betas: [0.9, 0.999], eps: 1e-8, weightDecay: 0.01, params: [0] },
        { lr: 0.02, betas: [0.9, 0.999], eps: 1e-8, weightDecay: 0, params: [1] },
      ],
      state: {},
    });
    grads(ps, 0);
    await optimizer.step();
    const state = optimizer.stateDict();
    t.equal(state.steps, 1);
    t.deepEqual(Object.keys(state.state), ['0', '1']);
    const expAvg = state.state[0]!.buffers.expAvg!;
    expAvg.dispose(); // borrowed: frees nothing
    const kept = await values(optimizer.stateDict().state[0]!.buffers.expAvg!);
    kept.forEach((x, i) => t.ok(Math.abs(x - 0.1 * GRADS[0]![i]!) < 1e-8, `expAvg[${i}] = ${x}`));
    // The plain parts survive structuredClone, so they can be written as JSON.
    const plain = { steps: state.steps, groups: state.groups };
    t.deepEqual(structuredClone(plain), plain);
    t.deepEqual(JSON.parse(JSON.stringify(plain)), plain);
    // The groups are copies: changing one does not change the optimizer.
    (state.groups[0] as { lr: number }).lr = 9;
    t.equal(optimizer.groups[0]!.lr, 0.05);
    for (const p of ps) p.dispose();
  });

  it('resumes into a new optimizer exactly where the old one was', async (t) => {
    for (const make of [
      (ps: Parameter[]) => adamPair(ps),
      (ps: Parameter[]) => new Adam(ps, { lr: 0.05, weightDecay: 0.1 }),
      (ps: Parameter[]) => new SGD(ps, { lr: 0.1, momentum: 0.9, nesterov: true }),
    ]) {
      // Uninterrupted: five steps.
      const straight = params();
      using a = make(straight);
      for (let i = 0; i < GRADS.length; i++) {
        grads(straight, i);
        await a.step();
      }

      // Interrupted after two: save the values and state through bytes, then resume.
      const first = params();
      using b = make(first);
      for (let i = 0; i < 2; i++) {
        grads(first, i);
        await b.step();
      }
      const saved = b.stateDict();
      const plain = structuredClone({ steps: saved.steps, groups: saved.groups });
      const bytes: Record<string, Record<string, Uint8Array>> = {};
      for (const [key, entry] of Object.entries(saved.state)) {
        bytes[key] = {};
        for (const [name, tensor] of Object.entries(entry.buffers)) {
          bytes[key][name] = await tensor.bytes();
        }
      }
      const resumed = await Promise.all(
        first.map(async (p) => new Parameter(fromBytes(await p.value.bytes(), [4], 'f32'))),
      );
      using c = make(resumed);
      const restored = {
        ...plain,
        state: Object.fromEntries(
          Object.entries(saved.state).map(([key, entry]) => [
            key,
            {
              step: entry.step,
              buffers: Object.fromEntries(
                Object.entries(bytes[key]!).map(([name, raw]) => [
                  name,
                  fromBytes(raw as Uint8Array<ArrayBuffer>, [4], 'f32'),
                ]),
              ),
            },
          ]),
        ),
      } as unknown as OptimizerStateDict;
      await c.loadStateDict(restored as never);
      for (const entry of Object.values(restored.state)) {
        for (const tensor of Object.values(entry.buffers)) tensor.dispose(); // the load holds its own views
      }
      t.equal(c.steps, 2);
      for (let i = 2; i < GRADS.length; i++) {
        grads(resumed, i);
        await c.step();
      }
      t.deepEqual(await snapshot(resumed), await snapshot(straight), c.constructor.name);
      t.deepEqual(await stateValues(c.stateDict()), await stateValues(a.stateDict()));
      for (const p of [...straight, ...first, ...resumed]) p.dispose();
    }
  });

  it('loads its own state dictionary back, and loads hyperparameters', async (t) => {
    const ps = params();
    using optimizer = adamPair(ps);
    grads(ps, 0);
    await optimizer.step();
    const before = await stateValues(optimizer.stateDict());
    await optimizer.loadStateDict(optimizer.stateDict());
    t.deepEqual(await stateValues(optimizer.stateDict()), before);

    const changed = optimizer.stateDict();
    (changed.groups[1] as { lr: number }).lr = 0.5;
    await optimizer.loadStateDict({ ...changed, steps: 40 });
    t.equal(optimizer.groups[1]!.lr, 0.5);
    t.equal(optimizer.steps, 40);
    for (const p of ps) p.dispose();
  });

  it('starts a parameter missing from the loaded state afresh', async (t) => {
    const ps = params();
    using optimizer = new Adam(ps, { lr: 0.1 });
    grads(ps, 0);
    await optimizer.step();
    const state = optimizer.stateDict();
    await optimizer.loadStateDict({ ...state, state: { 1: state.state[1]! } });
    t.deepEqual(Object.keys(optimizer.stateDict().state), ['1']);
    grads(ps, 1);
    await optimizer.step();
    t.equal(optimizer.stateDict().state[0]!.step, 1, 'parameter 0 took its first step again');
    t.equal(optimizer.stateDict().state[1]!.step, 2);
    for (const p of ps) p.dispose();
  });
});

describe('fino:tensor/optim refused loads', () => {
  async function refused(
    t: { equal: Function; ok: Function; deepEqual: Function; match: Function },
    optimizer: SGD | Adam,
    state: unknown,
    problems: unknown[],
  ): Promise<void> {
    const before = await stateValues(optimizer.stateDict());
    let error: unknown;
    try {
      optimizer.loadStateDict(state as never);
    } catch (caught) {
      error = caught;
    }
    t.ok(error instanceof StateDictError, `threw ${error}`);
    const e = error as StateDictError;
    t.match(e.message, /does not fit the optimizer; nothing was loaded/);
    t.deepEqual(e.problems, problems);
    t.deepEqual(await stateValues(optimizer.stateDict()), before, 'nothing changed');
  }

  it('lists every problem with the plain parts at once', async (t) => {
    const ps = params();
    using optimizer = new SGD([{ params: [ps[0]!] }, { params: [ps[1]!] }], {
      lr: 0.1,
      momentum: 0.9,
    });
    grads(ps, 0);
    await optimizer.step();
    const good = optimizer.stateDict();
    await refused(
      t,
      optimizer,
      {
        steps: -1,
        groups: [
          { ...good.groups[0], lr: -2, params: [1], extra: 1 },
          { params: [1] },
          { ...good.groups[0] },
        ],
        state: good.state,
      },
      [
        { key: 'steps', kind: 'value', actual: '-1', expected: 'a whole number of at least 0' },
        {
          key: 'groups.0.params',
          kind: 'value',
          actual: '[1]',
          expected: "[0], this group's parameter indices",
        },
        {
          key: 'groups.0.lr',
          kind: 'value',
          actual: '-2',
          expected: 'a finite number of at least 0',
        },
        { key: 'groups.0.extra', kind: 'unexpected' },
        { key: 'groups.1.lr', kind: 'missing' },
        { key: 'groups.1.momentum', kind: 'missing' },
        { key: 'groups.1.dampening', kind: 'missing' },
        { key: 'groups.1.weightDecay', kind: 'missing' },
        { key: 'groups.1.nesterov', kind: 'missing' },
        { key: 'groups.2', kind: 'unexpected' },
      ],
    );
    await refused(t, optimizer, { steps: 1, groups: good.groups.slice(1), state: {} }, [
      {
        key: 'groups.0.params',
        kind: 'value',
        actual: '[1]',
        expected: "[0], this group's parameter indices",
      },
      { key: 'groups.1', kind: 'missing' },
    ]);
    await refused(t, optimizer, { steps: 1, groups: 'x', state: 5 }, [
      { key: 'groups', kind: 'value', actual: 'string', expected: 'an array of parameter groups' },
      { key: 'state', kind: 'value', actual: '5', expected: 'an object of per-parameter state' },
    ]);
    t.throws(() => optimizer.loadStateDict(null as never), /is an object, not null/);
    for (const p of ps) p.dispose();
  });

  it('lists every problem with the per-parameter state, tensors included', async (t) => {
    const ps = params();
    using optimizer = new Adam(ps, { lr: 0.1 });
    grads(ps, 0);
    await optimizer.step();
    const good = optimizer.stateDict();
    const disposed = tensor([1, 2, 3, 4], { dtype: 'f32' });
    disposed.dispose();
    using wrongShape = tensor([1, 2, 3], { dtype: 'f32' });
    using wrongDtype = tensor([1, 2, 3, 4], { dtype: 'f64' });
    using wrongDevice = tensor([1, 2, 3, 4], { dtype: 'f32', device: 'gpufake' });
    await refused(
      t,
      optimizer,
      {
        ...good,
        state: {
          0: { step: 0, buffers: { expAvg: wrongShape, expAvgSq: wrongDtype, other: wrongShape } },
          1: { step: 1.5, buffers: { expAvg: wrongDevice } },
          2: good.state[0],
          '01': good.state[0],
          x: good.state[0],
        },
      },
      [
        {
          key: 'state.0.step',
          kind: 'value',
          actual: '0',
          expected: 'a whole number of at least 1',
        },
        { key: 'state.0.buffers.expAvg', kind: 'shape', expected: '[4]', actual: '[3]' },
        { key: 'state.0.buffers.expAvgSq', kind: 'dtype', expected: 'f32', actual: 'f64' },
        { key: 'state.0.buffers.other', kind: 'unexpected' },
        {
          key: 'state.1.step',
          kind: 'value',
          actual: '1.5',
          expected: 'a whole number of at least 1',
        },
        { key: 'state.1.buffers.expAvg', kind: 'device', expected: 'cpu:0', actual: 'gpufake:0' },
        { key: 'state.1.buffers.expAvgSq', kind: 'missing' },
        { key: 'state.2', kind: 'unexpected' },
        { key: 'state.01', kind: 'unexpected' },
        { key: 'state.x', kind: 'unexpected' },
      ],
    );
    await refused(
      t,
      optimizer,
      {
        ...good,
        state: {
          0: { step: 1, buffers: { expAvg: disposed, expAvgSq: 3 } },
          1: { step: 1 },
          2: null,
        },
      },
      [
        { key: 'state.0.buffers.expAvg', kind: 'disposed' },
        { key: 'state.0.buffers.expAvgSq', kind: 'invalid', actual: 'number' },
        {
          key: 'state.1.buffers',
          kind: 'value',
          actual: 'undefined',
          expected: 'an object of tensors',
        },
        { key: 'state.2', kind: 'unexpected' },
      ],
    );
    for (const p of ps) p.dispose();
  });

  it('checks buffer names against the loaded hyperparameters', async (t) => {
    const ps = params();
    using optimizer = new SGD(ps, { lr: 0.1 });
    grads(ps, 0);
    await optimizer.step();
    using momentum = tensor([1, 2, 3, 4], { dtype: 'f32' });
    const good = optimizer.stateDict();
    // Without momentum there is no buffer to load.
    await refused(t, optimizer, { ...good, state: { 0: { step: 1, buffers: { momentum } } } }, [
      { key: 'state.0.buffers.momentum', kind: 'unexpected' },
    ]);
    // With momentum loaded too, the buffer fits.
    await optimizer.loadStateDict({
      ...good,
      groups: [{ ...good.groups[0]!, momentum: 0.9 }],
      state: { 0: { step: 1, buffers: { momentum } } },
    });
    t.equal(optimizer.groups[0]!.momentum, 0.9);
    t.deepEqual(await values(optimizer.stateDict().state[0]!.buffers.momentum!), [1, 2, 3, 4]);
    for (const p of ps) p.dispose();
  });

  it('refuses hyperparameters that cannot be used together', async (t) => {
    const ps = params();
    using optimizer = new SGD(ps, { lr: 0.1, momentum: 0.9, nesterov: true });
    const good = optimizer.stateDict();
    await refused(t, optimizer, { ...good, groups: [{ ...good.groups[0]!, momentum: 0 }] }, [
      {
        key: 'groups.0',
        kind: 'value',
        actual: 'its hyperparameters',
        expected: 'Nesterov momentum needs a positive momentum and no dampening',
      },
    ]);
    for (const p of ps) p.dispose();
  });

  it('round trips after momentum is switched on mid-run', async (t) => {
    const ps = params();
    using optimizer = new SGD(ps, { lr: 0.1 });
    grads(ps, 0);
    await optimizer.step();
    optimizer.groups[0]!.momentum = 0.5;
    ps[0]!.grad = tensor(GRADS[1]!, { dtype: 'f32' });
    await optimizer.step();
    // Parameter 1 has stepped but keeps no momentum buffer yet: all or none.
    const state = optimizer.stateDict();
    t.deepEqual(Object.keys(state.state[1]!.buffers), []);
    await optimizer.loadStateDict(state);
    t.equal(optimizer.stateDict().state[1]!.step, 1);
    for (const p of ps) p.dispose();
  });
});

describe('fino:tensor/optim atomicity and concurrency', () => {
  it('changes nothing when realizing a step fails', async (t) => {
    const ps = params();
    using optimizer = new Adam(ps, { lr: 0.1 });
    grads(ps, 0);
    await optimizer.step();
    const before = await snapshot(ps);
    const state = await stateValues(optimizer.stateDict());
    const values0 = ps.map((p) => p.value);
    const operand = tensor([1, 2, 3, 4], { dtype: 'f32' });
    await realize(operand);
    grads(ps, 1);
    ps[1]!.grad = noGrad(() => operand.mul(1));
    operand.dispose(); // what the gradient was composed from is gone
    await t.rejects(() => optimizer.step(), /disposed after it was realized/);
    t.deepEqual(await snapshot(ps), before);
    t.deepEqual(
      ps.map((p) => p.value),
      values0,
      'each parameter holds the same tensor',
    );
    t.deepEqual(await stateValues(optimizer.stateDict()), state);
    t.equal(optimizer.steps, 1);
    for (const p of ps) p.dispose();
  });

  it('rejects the later of two overlapping steps', async (t) => {
    const ps = params();
    using optimizer = new SGD(ps, { lr: 0.1, momentum: 0.9 });
    grads(ps, 0);
    const first = optimizer.step();
    const second = optimizer.step();
    await first;
    await t.rejects(
      () => second,
      /changed or was disposed while the step ran; nothing was updated/,
    );
    t.equal(optimizer.steps, 1);
    const host = INITIAL.map((v, j) => v.map((x, i) => x - 0.1 * GRADS[0]![i]! * (j + 1)));
    const got = await snapshot(ps);
    got.forEach((row, j) =>
      row.forEach((x, i) => t.ok(Math.abs(x - host[j]![i]!) < 1e-6, `${x} vs ${host[j]![i]}`)),
    );
    t.equal(optimizer.stateDict().state[0]!.step, 1);
    for (const p of ps) p.dispose();
  });

  it('rejects a step when a parameter is replaced while it runs', async (t) => {
    const ps = params();
    using optimizer = new SGD(ps, { lr: 0.1 });
    grads(ps, 0);
    const stepping = optimizer.step();
    const replacement = tensor([9, 9, 9, 9], { dtype: 'f32' });
    ps[0]!.value = replacement;
    await t.rejects(() => stepping, /nothing was updated/);
    t.deepEqual(await values(ps[0]!.value), [9, 9, 9, 9]);
    t.deepEqual(await values(ps[1]!.value), INITIAL[1]);
    t.equal(optimizer.steps, 0);
    t.deepEqual(optimizer.stateDict().state, {});
    replacement.dispose();
    for (const p of ps) p.dispose();
  });

  it('rejects a load that overlaps a step, whichever finishes first', async (t) => {
    const ps = params();
    using optimizer = new Adam(ps, { lr: 0.1 });
    grads(ps, 0);
    await optimizer.step();
    const saved = optimizer.stateDict();

    // The step finishes first: the load rejects.
    grads(ps, 1);
    const stepping = optimizer.step();
    const loading = optimizer.loadStateDict(saved);
    await stepping;
    await t.rejects(
      () => loading,
      /stepped, loaded, or was disposed while the state dictionary loaded/,
    );
    t.equal(optimizer.stateDict().state[0]!.step, 2);

    // The load finishes first: the step rejects and the parameters stay put.
    const reloaded = optimizer.stateDict();
    const before = await snapshot(ps);
    const loading2 = optimizer.loadStateDict({ ...reloaded, steps: 7 });
    grads(ps, 2);
    const stepping2 = optimizer.step();
    await loading2;
    await t.rejects(() => stepping2, /nothing was updated/);
    t.deepEqual(await snapshot(ps), before);
    t.equal(optimizer.steps, 7);
    for (const p of ps) p.dispose();
  });

  it('rejects a step or load still running when the optimizer is disposed', async (t) => {
    const ps = params();
    const optimizer = new Adam(ps, { lr: 0.1 });
    grads(ps, 0);
    await optimizer.step();
    const saved = optimizer.stateDict();
    const buffer = saved.state[0]!.buffers.expAvg!;
    const before = await snapshot(ps);
    const loading = optimizer.loadStateDict(saved);
    grads(ps, 1);
    const stepping = optimizer.step();
    optimizer.dispose();
    await t.rejects(() => stepping, /nothing was updated/);
    await t.rejects(() => loading, /nothing was loaded/);
    t.deepEqual(await snapshot(ps), before, "the parameters are the caller's and untouched");
    await t.rejects(() => buffer.data(), /disposed/);
    t.throws(() => optimizer.loadStateDict(saved), /Adam was disposed/);
    for (const p of ps) p.dispose();
  });
});

describe('fino:tensor/optim partial state and failed with tensors', () => {
  for (const [name, make] of [
    ['Adam', (p: Parameter) => new Adam([p], { lr: 0.05 })],
    ['AdamW', (p: Parameter) => new AdamW([p], { lr: 0.05, weightDecay: 0.1 })],
  ] as const) {
    it(`${name}: starts afresh from a checkpoint without buffers`, async (t) => {
      using p = new Parameter(tensor(INITIAL[0]!, { dtype: 'f32' }));
      using optimizer = make(p);
      for (let i = 0; i < 3; i++) {
        p.grad = tensor(GRADS[i]!, { dtype: 'f32' });
        await optimizer.step();
      }
      const saved = optimizer.stateDict();
      await optimizer.loadStateDict({ ...saved, state: { 0: { step: 3, buffers: {} } } });
      const before = await values(p.value);

      // The same update a fresh optimizer takes from the same value.
      using q = new Parameter(tensor(before, { dtype: 'f32' }));
      using fresh = make(q);
      p.grad = tensor(GRADS[3]!, { dtype: 'f32' });
      q.grad = tensor(GRADS[3]!, { dtype: 'f32' });
      await optimizer.step();
      await fresh.step();
      t.deepEqual(await values(p.value), await values(q.value), `${optimizer.constructor.name}`);
      t.equal(optimizer.stateDict().state[0]!.step, 1, 'the step count restarted');
      t.deepEqual(Object.keys(optimizer.stateDict().state[0]!.buffers), ['expAvg', 'expAvgSq']);

      // And it keeps stepping afterwards.
      p.grad = tensor(GRADS[4]!, { dtype: 'f32' });
      await optimizer.step();
      t.equal(optimizer.stateDict().state[0]!.step, 2);
    });
  }

  it('changes nothing when a with tensor fails to realize', async (t) => {
    const ps = params();
    using optimizer = new Adam(ps, { lr: 0.1 });
    grads(ps, 0);
    await optimizer.step();
    const before = await snapshot(ps);
    const state = await stateValues(optimizer.stateDict());
    const values0 = ps.map((p) => p.value);
    const operand = tensor([1, 2], { dtype: 'f32' });
    await realize(operand);
    const broken = operand.mul(2);
    operand.dispose(); // what the with tensor was composed from is gone
    grads(ps, 1);
    await t.rejects(() => optimizer.step({ with: [broken] }), /disposed after it was realized/);
    t.deepEqual(await snapshot(ps), before);
    t.deepEqual(
      ps.map((p) => p.value),
      values0,
    );
    t.deepEqual(await stateValues(optimizer.stateDict()), state);
    t.equal(optimizer.steps, 1);
    t.ok(
      ps.every((p) => p.grad !== null),
      'the gradients were not consumed',
    );
    for (const p of ps) p.dispose();
  });
});
