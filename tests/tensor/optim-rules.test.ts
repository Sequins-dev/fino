/**
 * `fino:tensor/optim` update rules: SGD (plain, momentum, dampening,
 * Nesterov, weight decay), Adam, and AdamW against host `f64` references of
 * PyTorch's formulas over several steps; parameter groups with their own
 * hyperparameters; parameters without gradients; hyperparameter and
 * construction errors; and convergence on small problems.
 */
import { describe, it } from 'fino:test/test';
import { Generator, realize, tensor, tidy, type Tensor } from 'fino:tensor';
import { Linear, Parameter, Sequential, mseLoss } from 'fino:tensor/nn';
import { Adam, AdamW, Optimizer, SGD, type Update } from 'fino:tensor/optim';

const values = async (t: Tensor) => Array.from(await t.data(), Number);

function close(got: readonly number[], want: readonly number[], rtol = 1e-5): string | null {
  if (got.length !== want.length) return `${got.length} values, not ${want.length}`;
  for (let i = 0; i < got.length; i++) {
    if (!(Math.abs(got[i]! - want[i]!) <= 1e-6 + rtol * Math.abs(want[i]!))) {
      return `element ${i}: ${got[i]} against ${want[i]}`;
    }
  }
  return null;
}

const INITIAL = [0.5, -1.25, 2, 0];
const GRADS = [
  [0.1, -0.2, 0.3, 0.05],
  [-0.4, 0.1, 0.25, -0.3],
  [0.2, 0.2, -0.1, 0.6],
  [0.05, -0.5, 0.4, -0.1],
];

/** Drive `optimizer` over `parameter` with the fixed GRADS, returning the value after each step. */
async function trajectory(parameter: Parameter, optimizer: Optimizer<never>): Promise<number[][]> {
  const out: number[][] = [];
  for (const grad of GRADS) {
    parameter.grad = tensor(grad, { dtype: 'f32' });
    await optimizer.step();
    out.push(await values(parameter.value));
  }
  return out;
}

type Host = (p: number[], g: number[], t: number) => number[];

function hostTrajectory(update: Host): number[][] {
  let p = [...INITIAL];
  return GRADS.map((g, i) => (p = update(p, g, i + 1)));
}

function hostSgd(o: {
  lr: number;
  momentum?: number;
  dampening?: number;
  weightDecay?: number;
  nesterov?: boolean;
}): Host {
  const { lr, momentum = 0, dampening = 0, weightDecay = 0, nesterov = false } = o;
  let buf: number[] | null = null;
  return (p, grad) => {
    let g = grad.map((x, i) => x + weightDecay * p[i]!);
    if (momentum !== 0) {
      const b: number[] = buf ? buf.map((x, i) => momentum * x + (1 - dampening) * g[i]!) : [...g];
      buf = b;
      g = nesterov ? g.map((x, i) => x + momentum * b[i]!) : b;
    }
    return p.map((x, i) => x - lr * g[i]!);
  };
}

function hostAdam(o: {
  lr: number;
  betas?: [number, number];
  eps?: number;
  weightDecay?: number;
  decoupled?: boolean;
}): Host {
  const { lr, betas = [0.9, 0.999], eps = 1e-8, weightDecay = 0, decoupled = false } = o;
  const [b1, b2] = betas;
  let m = INITIAL.map(() => 0);
  let v = INITIAL.map(() => 0);
  return (p, grad, t) => {
    let g = grad;
    let q = p;
    if (decoupled) q = p.map((x) => x * (1 - lr * weightDecay));
    else g = grad.map((x, i) => x + weightDecay * p[i]!);
    m = m.map((x, i) => b1 * x + (1 - b1) * g[i]!);
    v = v.map((x, i) => b2 * x + (1 - b2) * g[i]! * g[i]!);
    const c1 = 1 - b1 ** t;
    const c2 = 1 - b2 ** t;
    return q.map((x, i) => x - (lr / c1) * (m[i]! / (Math.sqrt(v[i]!) / Math.sqrt(c2) + eps)));
  };
}

const param = () => new Parameter(tensor(INITIAL, { dtype: 'f32' }));

async function compare(
  t: { equal: (a: unknown, b: unknown, m?: string) => void },
  make: (p: Parameter) => Optimizer<never>,
  host: Host,
  rtol?: number,
) {
  using p = param();
  using optimizer = make(p);
  const got = await trajectory(p, optimizer);
  const want = hostTrajectory(host);
  got.forEach((step, i) => t.equal(close(step, want[i]!, rtol), null, `step ${i + 1}`));
  t.equal(optimizer.steps, GRADS.length);
}

const sgd = (o: ConstructorParameters<typeof SGD>[1]) => (p: Parameter) =>
  new SGD([p], o) as unknown as Optimizer<never>;
const adam = (o: ConstructorParameters<typeof Adam>[1]) => (p: Parameter) =>
  new Adam([p], o) as unknown as Optimizer<never>;
const adamW = (o: ConstructorParameters<typeof AdamW>[1]) => (p: Parameter) =>
  new AdamW([p], o) as unknown as Optimizer<never>;

describe('fino:tensor/optim SGD', () => {
  it('takes plain gradient steps', async (t) => {
    await compare(t, sgd({ lr: 0.1 }), hostSgd({ lr: 0.1 }));
  });

  it('adds L2 weight decay to the gradient', async (t) => {
    await compare(t, sgd({ lr: 0.1, weightDecay: 0.05 }), hostSgd({ lr: 0.1, weightDecay: 0.05 }));
  });

  it('accumulates momentum, seeding the buffer with the first gradient', async (t) => {
    await compare(t, sgd({ lr: 0.1, momentum: 0.9 }), hostSgd({ lr: 0.1, momentum: 0.9 }));
  });

  it('dampens momentum after the first step', async (t) => {
    await compare(
      t,
      sgd({ lr: 0.1, momentum: 0.9, dampening: 0.3, weightDecay: 0.01 }),
      hostSgd({ lr: 0.1, momentum: 0.9, dampening: 0.3, weightDecay: 0.01 }),
    );
  });

  it('takes Nesterov steps', async (t) => {
    await compare(
      t,
      sgd({ lr: 0.05, momentum: 0.8, nesterov: true, weightDecay: 0.02 }),
      hostSgd({ lr: 0.05, momentum: 0.8, nesterov: true, weightDecay: 0.02 }),
    );
  });

  it('keeps a momentum buffer only when there is momentum', async (t) => {
    using p = param();
    using plain = new SGD([p], { lr: 0.1 });
    p.grad = tensor(GRADS[0]!, { dtype: 'f32' });
    await plain.step();
    t.deepEqual(plain.stateDict().state, { 0: { step: 1, buffers: {} } });

    using q = param();
    using heavy = new SGD([q], { lr: 0.1, momentum: 0.5 });
    q.grad = tensor(GRADS[0]!, { dtype: 'f32' });
    await heavy.step();
    t.deepEqual(Object.keys(heavy.stateDict().state[0]!.buffers), ['momentum']);
    t.deepEqual(await values(heavy.stateDict().state[0]!.buffers.momentum!), [
      ...(await values(tensor(GRADS[0]!, { dtype: 'f32' }))),
    ]);
  });

  it('refuses Nesterov momentum without momentum or with dampening', (t) => {
    using p = param();
    t.throws(() => new SGD([p], { nesterov: true }), /Nesterov momentum needs a positive momentum/);
    t.throws(
      () => new SGD([p], { nesterov: true, momentum: 0.9, dampening: 0.1 }),
      /Nesterov momentum needs a positive momentum and no dampening/,
    );
    using optimizer = new SGD([p], { momentum: 0.9, nesterov: true });
    optimizer.groups[0]!.dampening = 0.5;
    t.throws(() => optimizer.step(), /groups\[0\]: Nesterov/);
  });
});

describe('fino:tensor/optim Adam and AdamW', () => {
  it('matches Adam with bias correction', async (t) => {
    await compare(t, adam({ lr: 0.05 }), hostAdam({ lr: 0.05 }), 1e-4);
  });

  it('matches Adam with its own betas, epsilon, and L2 weight decay', async (t) => {
    await compare(
      t,
      adam({ lr: 0.02, betas: [0.8, 0.95], eps: 1e-3, weightDecay: 0.1 }),
      hostAdam({ lr: 0.02, betas: [0.8, 0.95], eps: 1e-3, weightDecay: 0.1 }),
      1e-4,
    );
  });

  it('matches AdamW, which decays the value directly, defaulting to 0.01', async (t) => {
    await compare(
      t,
      adamW({ lr: 0.05 }),
      hostAdam({ lr: 0.05, weightDecay: 0.01, decoupled: true }),
      1e-4,
    );
    await compare(
      t,
      adamW({ lr: 0.05, weightDecay: 0.3 }),
      hostAdam({ lr: 0.05, weightDecay: 0.3, decoupled: true }),
      1e-4,
    );
    using p = param();
    using optimizer = new AdamW([p], { weightDecay: undefined });
    t.equal(optimizer.groups[0]!.weightDecay, 0.01);
  });

  it('differs from Adam with the same weight decay', async (t) => {
    using a = param();
    using b = param();
    using coupled = new Adam([a], { lr: 0.05, weightDecay: 0.3 });
    using decoupled = new AdamW([b], { lr: 0.05, weightDecay: 0.3 });
    const x = await trajectory(a, coupled as unknown as Optimizer<never>);
    const y = await trajectory(b, decoupled as unknown as Optimizer<never>);
    t.notEqual(close(x.at(-1)!, y.at(-1)!), null);
  });

  it('keeps both moments per parameter', async (t) => {
    using p = param();
    using optimizer = new Adam([p]);
    p.grad = tensor(GRADS[0]!, { dtype: 'f32' });
    await optimizer.step();
    const { step, buffers } = optimizer.stateDict().state[0]!;
    t.equal(step, 1);
    t.deepEqual(Object.keys(buffers), ['expAvg', 'expAvgSq']);
    t.equal(
      close(
        await values(buffers.expAvg!),
        GRADS[0]!.map((g) => 0.1 * g),
      ),
      null,
    );
    t.equal(
      close(
        await values(buffers.expAvgSq!),
        GRADS[0]!.map((g) => 0.001 * g * g),
      ),
      null,
    );
  });
});

describe('fino:tensor/optim groups and steps', () => {
  it('gives each group its own hyperparameters over the options', async (t) => {
    using a = param();
    using b = param();
    using optimizer = new SGD([{ params: [a] }, { params: [b], lr: 0.5, momentum: 0.9 }], {
      lr: 0.1,
    });
    t.equal(optimizer.groups.length, 2);
    t.equal(optimizer.groups[0]!.lr, 0.1);
    t.equal(optimizer.groups[0]!.momentum, 0);
    t.equal(optimizer.groups[1]!.lr, 0.5);
    t.deepEqual(optimizer.groups[1]!.params, [b]);
    t.deepEqual(optimizer.parameters(), [a, b]);
    const hostA = hostSgd({ lr: 0.1 });
    const hostB = hostSgd({ lr: 0.5, momentum: 0.9 });
    let pa = [...INITIAL];
    let pb = [...INITIAL];
    for (const [i, g] of GRADS.entries()) {
      a.grad = tensor(g, { dtype: 'f32' });
      b.grad = tensor(g, { dtype: 'f32' });
      await optimizer.step();
      pa = hostA(pa, g, i + 1);
      pb = hostB(pb, g, i + 1);
      t.equal(close(await values(a.value), pa), null, `group 0, step ${i + 1}`);
      t.equal(close(await values(b.value), pb), null, `group 1, step ${i + 1}`);
    }
  });

  it('reads hyperparameters assigned between steps', async (t) => {
    using p = param();
    using optimizer = new SGD([p], { lr: 0.1 });
    p.grad = tensor([1, 1, 1, 1], { dtype: 'f32' });
    await optimizer.step();
    optimizer.groups[0]!.lr = 1;
    p.grad = tensor([1, 1, 1, 1], { dtype: 'f32' });
    await optimizer.step();
    t.equal(
      close(
        await values(p.value),
        INITIAL.map((x) => x - 1.1),
      ),
      null,
    );
  });

  it('skips a parameter without a gradient, and its state does not advance', async (t) => {
    using a = param();
    using b = param();
    using optimizer = new Adam([a, b], { lr: 0.1 });
    a.grad = tensor(GRADS[0]!, { dtype: 'f32' });
    b.grad = tensor(GRADS[0]!, { dtype: 'f32' });
    await optimizer.step();
    const bAfterOne = await values(b.value);
    a.grad = tensor(GRADS[1]!, { dtype: 'f32' });
    await optimizer.step();
    t.deepEqual(await values(b.value), bAfterOne, 'b did not move');
    const state = optimizer.stateDict().state;
    t.equal(state[0]!.step, 2);
    t.equal(state[1]!.step, 1);
    t.equal(optimizer.steps, 2);
    // b's next step is its second, so its bias correction uses t = 2.
    b.grad = tensor(GRADS[1]!, { dtype: 'f32' });
    await optimizer.step();
    const host = hostAdam({ lr: 0.1 });
    const want = host(host([...INITIAL], GRADS[0]!, 1), GRADS[1]!, 2);
    t.equal(close(await values(b.value), want, 1e-4), null);
  });

  it('consumes the gradients, and zeroGrad clears them without stepping', async (t) => {
    using p = param();
    using optimizer = new SGD([p], { lr: 0.1 });
    p.grad = tensor(GRADS[0]!, { dtype: 'f32' });
    const grad = p.grad!;
    await optimizer.step();
    t.equal(p.grad, null, 'the new value starts without a gradient');
    t.ok(grad.disposed, 'the consumed gradient was disposed with the value it belonged to');
    p.grad = tensor(GRADS[1]!, { dtype: 'f32' });
    const before = await values(p.value);
    optimizer.zeroGrad();
    t.equal(p.grad, null);
    await optimizer.step();
    t.deepEqual(await values(p.value), before, 'a step without gradients changes nothing');
    t.equal(optimizer.steps, 2, 'it still counts as a step');
  });

  it('realizes step({ with }) tensors in the same graph', async (t) => {
    using p = param();
    using optimizer = new SGD([p], { lr: 0.1 });
    const loss = tidy(() => p.value.mul(p.value).sum());
    loss.backward();
    t.notOk(loss.realized);
    await optimizer.step({ with: [loss] });
    t.ok(loss.realized);
    t.equal(
      await loss.item(),
      INITIAL.reduce((s, x) => s + x * x, 0),
    );
    t.equal(
      close(
        await values(p.value),
        INITIAL.map((x) => x - 0.1 * 2 * x),
      ),
      null,
    );
    loss.dispose();
    t.throws(() => optimizer.step({ with: [loss] }), /disposed/);
    t.throws(() => optimizer.step({ with: [1 as never] }), /takes tensors, not 1/);
  });

  it('updates f64, f16, and bf16 parameters in their own dtype', async (t) => {
    for (const dtype of ['f64', 'f16', 'bf16'] as const) {
      using p = new Parameter(tensor(INITIAL, { dtype }));
      using optimizer = new SGD([p], { lr: 0.25 });
      p.grad = tensor([1, 2, -4, 8], { dtype });
      await optimizer.step();
      t.equal(p.dtype, dtype);
      t.equal(p.value.dtype, dtype);
      t.deepEqual(await values(p.value), [0.25, -1.75, 3, -2], dtype);
    }
  });
});

describe('fino:tensor/optim construction and hyperparameter errors', () => {
  it('refuses what is not a parameter, duplicates, disposed parameters, and nothing', (t) => {
    using p = param();
    t.throws(() => new SGD([]), /at least one parameter/);
    t.throws(() => new SGD([{ params: [] }]), /at least one parameter/);
    t.throws(() => new SGD([p.value as never]), /updates Parameters .*not a tensor/);
    t.throws(() => new SGD(5 as never), /parameters or parameter groups, not 5/);
    t.throws(() => new SGD([p, p]), /appears more than once/);
    t.throws(() => new SGD([{ params: [p] }, { params: [p] }]), /appears more than once/);
    t.throws(() => new SGD([p, { params: [] }] as never), /pass either parameters or groups/);
    const gone = param();
    gone.dispose();
    t.throws(() => new SGD([gone]), /was disposed/);
  });

  it('refuses unknown hyperparameter names', (t) => {
    using p = param();
    t.throws(() => new SGD([p], { learningRate: 1 } as never), /options names 'learningRate'/);
    t.throws(
      () => new Adam([{ params: [p], momentum: 0.9 } as never]),
      /groups\[0\] names 'momentum', which Adam does not have; its hyperparameters are lr, betas, eps, weightDecay/,
    );
  });

  it('refuses out-of-range hyperparameters when made and when stepping', (t) => {
    using p = param();
    const cases: [() => unknown, RegExp][] = [
      [
        () => new SGD([p], { lr: -1 }),
        /groups\[0\]\.lr must be a finite number of at least 0, not -1/,
      ],
      [() => new SGD([p], { lr: Number.NaN }), /lr must be .*not NaN/],
      [() => new SGD([p], { momentum: -0.1 }), /momentum must be/],
      [() => new SGD([p], { dampening: 2 }), /dampening must be a number from 0 to 1/],
      [() => new SGD([p], { nesterov: 1 as never }), /nesterov must be true or false/],
      [
        () => new Adam([p], { betas: [0.9, 1] }),
        /betas must be two numbers, each at least 0 and less than 1, not \[0\.9, 1\]/,
      ],
      [() => new Adam([p], { betas: [0.9] as never }), /betas must be two numbers/],
      [() => new Adam([p], { eps: -1e-8 }), /eps must be/],
      [() => new AdamW([p], { weightDecay: Infinity }), /weightDecay must be/],
    ];
    for (const [make, message] of cases) t.throws(make, message);

    using optimizer = new Adam([{ params: [p] }]);
    optimizer.groups[0]!.lr = -0.5;
    p.grad = tensor(GRADS[0]!, { dtype: 'f32' });
    t.throws(() => optimizer.step(), /groups\[0\]\.lr must be/);
    t.equal(optimizer.steps, 0);
  });

  it('refuses a disposed parameter or optimizer at the step call', async (t) => {
    const p = param();
    using q = param();
    const optimizer = new SGD([p, q], { lr: 0.1 });
    p.dispose();
    t.throws(() => optimizer.step(), /Parameter\(\[4\] f32, cpu:0, disposed\) was disposed/);
    optimizer.dispose();
    t.ok(optimizer.disposed);
    t.throws(() => optimizer.step(), /SGD was disposed/);
    t.throws(() => optimizer.zeroGrad(), /SGD was disposed/);
    t.throws(() => optimizer.stateDict(), /SGD was disposed/);
    optimizer.dispose();
    await Promise.resolve();
  });

  it('checks what a custom update rule returns', async (t) => {
    class Wrong extends Optimizer<{ lr: number }> {
      constructor(
        p: Parameter,
        readonly mode: string,
      ) {
        super(
          [p],
          {},
          { lr: 1 },
          {
            lr: { test: (v) => typeof v === 'number', describe: 'a number' },
          },
        );
      }
      protected update(value: Tensor, grad: Tensor): Update {
        if (this.mode === 'shape') return { value: value.sum(), buffers: {} };
        if (this.mode === 'extra') return { value, buffers: { surprise: grad } };
        if (this.mode === 'invalid') {
          return { value: value.sub(grad), buffers: { kept: value.mul(2), bad: 3 as never } };
        }
        return { value: value.sub(grad), buffers: {} };
      }
      protected stateNames(): readonly string[] {
        return this.mode === 'missing' ? ['needed'] : [];
      }
    }
    for (const [mode, message] of [
      ['shape', /Wrong\.update returned a value that does not fit .*: shape \[\]/],
      ['extra', /returned a surprise .*: unexpected/],
      ['missing', /returned a needed .*: missing/],
      ['invalid', /an update returns tensors, not 3/],
    ] as const) {
      using p = param();
      using optimizer = new Wrong(p, mode);
      p.grad = tensor(GRADS[0]!, { dtype: 'f32' });
      t.throws(() => optimizer.step(), message, mode);
      t.deepEqual(await values(p.value), INITIAL, `${mode}: nothing changed`);
    }
  });
});

describe('fino:tensor/optim convergence', () => {
  it('fits a linear regression with each optimizer', async (t) => {
    const makers: [string, (ps: Parameter[]) => Optimizer<never>, number][] = [
      ['SGD', (ps) => new SGD(ps, { lr: 0.1 }) as unknown as Optimizer<never>, 300],
      [
        'SGD Nesterov',
        (ps) =>
          new SGD(ps, { lr: 0.05, momentum: 0.9, nesterov: true }) as unknown as Optimizer<never>,
        150,
      ],
      ['Adam', (ps) => new Adam(ps, { lr: 0.05 }) as unknown as Optimizer<never>, 500],
      [
        'AdamW',
        (ps) => new AdamW(ps, { lr: 0.05, weightDecay: 1e-4 }) as unknown as Optimizer<never>,
        500,
      ],
    ];
    // y = 2 x0 - 3 x1 + 0.5
    const inputs = tensor(
      [
        [0, 0],
        [1, 0],
        [0, 1],
        [1, 1],
        [2, -1],
        [-1, 2],
      ],
      { dtype: 'f32' },
    );
    const targets = tensor([[0.5], [2.5], [-2.5], [-0.5], [7.5], [-7.5]], { dtype: 'f32' });
    for (const [name, make, steps] of makers) {
      using model = new Linear(2, 1, { generator: new Generator(3) });
      using optimizer = make(model.parameters());
      let first = 0;
      let last = 0;
      for (let i = 0; i < steps; i++) {
        using loss = tidy(() => mseLoss(model.forward(inputs), targets));
        loss.backward();
        await optimizer.step({ with: [loss] });
        last = await loss.item();
        if (i === 0) first = last;
      }
      t.ok(last < 1e-3 && last < first / 100, `${name}: loss ${first} fell to ${last}`);
      const [weight, bias] = model.parameters();
      t.equal(close(await values(weight!.value), [2, -3], 2e-2), null, `${name} weight`);
      t.equal(close(await values(bias!.value), [0.5], 5e-2), null, `${name} bias`);
    }
  });

  it('trains a small two-layer network on XOR with AdamW', async (t) => {
    const generator = new Generator(11);
    using model = new Sequential(new Linear(2, 8, { generator }), new Linear(8, 1, { generator }));
    using optimizer = new AdamW(model.parameters(), { lr: 0.05 });
    const inputs = tensor(
      [
        [0, 0],
        [0, 1],
        [1, 0],
        [1, 1],
      ],
      { dtype: 'f32' },
    );
    const targets = tensor([[0], [1], [1], [0]], { dtype: 'f32' });
    // Sequential has no activation between its layers, so compose the forward pass by hand.
    const layers = [...model.parameters()];
    const forward = () =>
      inputs
        .matmul(layers[0]!.value.transpose())
        .add(layers[1]!.value)
        .tanh()
        .matmul(layers[2]!.value.transpose())
        .add(layers[3]!.value);
    let loss = Infinity;
    for (let i = 0; i < 300; i++) {
      using l = tidy(() => mseLoss(forward(), targets));
      l.backward();
      await optimizer.step({ with: [l] });
      loss = await l.item();
    }
    t.ok(loss < 0.01, `XOR loss ${loss}`);
    using prediction = tidy(forward);
    await realize(prediction);
    const got = await values(prediction);
    t.deepEqual(
      got.map((x) => Math.round(x)),
      [0, 1, 1, 0],
    );
  });
});

describe('fino:tensor/optim review fixes', () => {
  it('throws clear errors for bad step options', (t) => {
    using p = param();
    using optimizer = new SGD([p], { lr: 0.1 });
    t.throws(() => optimizer.step(null as never), /step takes an options object, not null/);
    t.throws(() => optimizer.step(5 as never), /step takes an options object, not 5/);
    t.throws(
      () => optimizer.step({ with: 5 as never }),
      /step\(\{ with \}\) takes an iterable of tensors, not 5/,
    );
    t.equal(optimizer.steps, 0);
  });

  it('gives every group its own frozen copy of array hyperparameters', async (t) => {
    using a = param();
    using b = param();
    const betas: [number, number] = [0.8, 0.9];
    using optimizer = new Adam([{ params: [a] }, { params: [b] }], { betas });
    const [first, second] = optimizer.groups;
    t.notEqual(first!.betas, second!.betas, 'groups do not share one array');
    t.notEqual(first!.betas, betas, "nor the caller's");
    betas[0] = 0.1;
    t.deepEqual(first!.betas, [0.8, 0.9], 'changing the options changes no group');
    t.throws(() => {
      (first!.betas as unknown as number[])[0] = 0.5;
    }, TypeError);
    first!.betas = [0.5, 0.5];
    t.deepEqual(second!.betas, [0.8, 0.9], 'assigning one group leaves the other');
    const state = optimizer.stateDict();
    await optimizer.loadStateDict(state);
    t.notEqual(optimizer.groups[0]!.betas, state.groups[0]!.betas, 'a load copies too');
    t.ok(Object.isFrozen(optimizer.groups[0]!.betas));
  });

  it('counts a step in which no parameter had a gradient', async (t) => {
    using p = param();
    using optimizer = new Adam([p], { lr: 0.1 });
    await optimizer.step();
    await optimizer.step();
    t.equal(optimizer.steps, 2, 'steps follows the loop');
    t.deepEqual(optimizer.stateDict().state, {}, 'but no parameter was updated');
    t.deepEqual(await values(p.value), INITIAL);
  });
});
