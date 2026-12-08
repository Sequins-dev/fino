/**
 * `autocast` from `fino:tensor`: which operations it lowers to half
 * precision and which it keeps in `f32`, that it leaves everything else and
 * every dtype it does not name alone, how scopes nest and refuse async
 * functions, that gradients reach `f32` master weights as `f32` in the
 * dtypes the forward pass used, that its results equal the explicit casts
 * it composes and stay within the contract's half-precision tolerance of an
 * `f32` baseline, and that a device that cannot hold the dtype is refused
 * by name.
 */
import { describe, it } from 'fino:test/test';
import {
  Generator,
  autocast,
  autocastDType,
  noGrad,
  realize,
  tensor,
  tidy,
  type AutocastDType,
  type Tensor,
} from 'fino:tensor';
import { Linear, Sequential, crossEntropy, mseLoss, nllLoss } from 'fino:tensor/nn';
import { toleranceFor, withinTolerance } from 'fino:tensor/conformance';
import { nodeOf } from 'fino:tensor/graph';
import { registerDelegating } from './fixtures/out-of-tree-backend.ts';

const HALVES: AutocastDType[] = ['f16', 'bf16'];
const values = async (t: Tensor) => Array.from(await t.data(), Number);

registerDelegating('autocastnohalf', ['f32', 'i32', 'bool']);

describe('autocast: policy', () => {
  it('lowers f32 matmul operands, and only inside a scope', (t) => {
    const a = tensor(
      [
        [1, 2],
        [3, 4],
      ],
      { dtype: 'f32' },
    );
    t.equal(a.matmul(a).dtype, 'f32', 'outside a scope nothing changes');
    for (const dtype of HALVES) {
      const product = autocast(dtype, () => a.matmul(a));
      t.equal(product.dtype, dtype);
      const [left, right] = nodeOf(product).operands as ReturnType<typeof nodeOf>[];
      t.deepEqual([left!.op, left!.attrs.dtype, right!.op], ['cast', dtype, 'cast']);
    }
  });

  it('leaves f64, integer, and already-half matmul operands alone', (t) => {
    const wide = tensor(
      [
        [1, 2],
        [3, 4],
      ],
      { dtype: 'f64' },
    );
    const ints = tensor(
      [
        [1, 2],
        [3, 4],
      ],
      { dtype: 'i32' },
    );
    const half = tensor(
      [
        [1, 2],
        [3, 4],
      ],
      { dtype: 'f16' },
    );
    autocast('f16', () => {
      t.equal(wide.matmul(wide).dtype, 'f64');
      t.equal(ints.matmul(ints).dtype, 'i32');
      t.equal(
        nodeOf(half.matmul(half)).operands.every((o) => (o as { op: string }).op === 'upload'),
        true,
      );
    });
    // Under bf16, an f16 operand is not narrowed again, and promotes with the
    // lowered one as the contract says: f16 with bf16 is f32.
    t.equal(autocast('bf16', () => half.matmul(tensor([[1], [2]], { dtype: 'f32' }))).dtype, 'f32');
  });

  it('lowers nothing when the other matmul operand is f64', async (t) => {
    // 1 + 2^-20 is exact in f32 and f64 but rounds to 1 in f16.
    const fine = tensor([[1 + 2 ** -20]], { dtype: 'f32' });
    const wide = tensor([[1]], { dtype: 'f64' });
    for (const dtype of HALVES) {
      for (const [left, right] of [
        [fine, wide],
        [wide, fine],
      ] as const) {
        const product = autocast(dtype, () => left.matmul(right));
        t.equal(product.dtype, 'f64');
        t.equal(
          await product.item(),
          1 + 2 ** -20,
          `the f32 side keeps its precision under ${dtype}`,
        );
      }
    }
  });

  it('keeps losses in f32, so a large difference cannot overflow the square', async (t) => {
    const prediction = tensor([300, -1], { dtype: 'f16' });
    const target = tensor([0, 0], { dtype: 'f16' });
    t.equal(await mseLoss(prediction, target).item(), Infinity, 'in f16 the square overflows');
    const loss = autocast('f16', () => mseLoss(prediction, target));
    t.equal(loss.dtype, 'f32');
    t.equal(await loss.item(), (300 ** 2 + 1) / 2);
    const none = autocast('f16', () => mseLoss(prediction, target, { reduction: 'none' }));
    t.deepEqual(Array.from(await none.data(), Number), [90000, 1], 'unreduced too');
    const logits = tensor([[1, 2, 3]], { dtype: 'f16' });
    const classes = tensor([2], { dtype: 'i32' });
    for (const reduction of ['mean', 'sum', 'none'] as const) {
      t.equal(autocast('bf16', () => crossEntropy(logits, classes, { reduction })).dtype, 'f32');
      t.equal(
        autocast('f16', () => nllLoss(logits, classes, { reduction })).dtype,
        'f32',
        `nllLoss with reduction ${reduction}`,
      );
    }
  });

  it('keeps reductions and line operations in f32', (t) => {
    const x = tensor(
      [
        [1, 2],
        [3, 4],
      ],
      { dtype: 'f16' },
    );
    const ops: [string, (x: Tensor) => Tensor][] = [
      ['sum', (x) => x.sum()],
      ['mean', (x) => x.mean({ axes: -1 })],
      ['prod', (x) => x.prod()],
      ['softmax', (x) => x.softmax()],
      ['logSoftmax', (x) => x.logSoftmax()],
      ['layerNorm', (x) => x.layerNorm()],
      ['rmsNorm', (x) => x.rmsNorm()],
    ];
    for (const [name, op] of ops) {
      t.equal(op(x).dtype, 'f16', `${name} keeps f16 outside a scope`);
      for (const dtype of HALVES)
        t.equal(autocast(dtype, () => op(x)).dtype, 'f32', `${name} under ${dtype}`);
      t.equal(autocast('f16', () => op(x.cast('bf16'))).dtype, 'f32', `${name} widens bf16 too`);
    }
    const weight = tensor([1, 1], { dtype: 'f16' });
    const normed = autocast('f16', () => x.layerNorm({ weight, bias: weight }));
    t.equal(normed.dtype, 'f32', 'a norm widens its weight and bias with its input');
  });

  it('composes every other operation as usual', (t) => {
    const f32 = tensor([1, 2], { dtype: 'f32' });
    const f16 = tensor([1, 2], { dtype: 'f16' });
    autocast('f16', () => {
      t.equal(f32.mul(2).exp().dtype, 'f32');
      t.equal(f16.add(f16).dtype, 'f16');
      t.equal(f16.max().dtype, 'f16', 'max and min hold their input exactly, so they stay');
      t.equal(f32.cast('f16').dtype, 'f16');
      t.equal(tensor([1, 2], { dtype: 'i32' }).sum().dtype, 'i32', 'integers are never touched');
    });
  });
});

describe('autocast: scopes', () => {
  it('nests, turns off with null, and restores after a throw', (t) => {
    t.equal(autocastDType(), null);
    autocast('f16', () => {
      t.equal(autocastDType(), 'f16');
      autocast('bf16', () => t.equal(autocastDType(), 'bf16'));
      autocast(null, () => t.equal(autocastDType(), null));
      t.equal(autocastDType(), 'f16');
    });
    t.throws(() =>
      autocast('f16', () => {
        throw new Error('inside');
      }),
    );
    t.equal(autocastDType(), null, 'a throw closes the scope');
  });

  it('refuses a bad dtype, a non-function, and an async function', (t) => {
    t.throws(() => autocast('f32' as never, () => 0), /lowers to 'f16' or 'bf16'/);
    t.throws(() => autocast('f64' as never, () => 0), /lowers to 'f16' or 'bf16'/);
    t.throws(() => autocast('f16', 1 as never), /needs a function/);
    t.throws(() => autocast('f16', async () => 0), /cannot run an async function/);
    t.equal(autocastDType(), null);
  });

  it('refuses an async function before any of it runs', (t) => {
    let ran = false;
    const a = tensor(
      [
        [1, 2],
        [3, 4],
      ],
      { dtype: 'f32' },
    );
    let composed: Tensor | null = null;
    t.throws(
      () =>
        autocast('f16', async () => {
          ran = true;
          composed = a.matmul(a);
        }),
      /cannot run an async function/,
    );
    t.equal(ran, false, 'its synchronous part never ran under the policy');
    t.equal(composed, null);
  });

  it('handles the rejection of a returned thenable it refuses', (t) => {
    const handlers: unknown[] = [];
    const thenable = {
      then(_onFulfilled: unknown, onRejected: unknown) {
        handlers.push(onRejected);
      },
    };
    t.throws(() => autocast('f16', () => thenable), /returns a promise/);
    t.equal(handlers.length, 1, 'a handler was attached');
    t.equal(typeof handlers[0], 'function', 'so a rejection is never unhandled');
    t.equal(autocastDType(), null);
  });

  it('returns what the function returns, and composes inside noGrad and tidy', (t) => {
    const a = tensor(
      [
        [1, 2],
        [3, 4],
      ],
      { dtype: 'f32' },
    );
    const out = noGrad(() => tidy(() => autocast('f16', () => ({ y: a.matmul(a) }))));
    t.equal(out.y.dtype, 'f16');
  });
});

describe('autocast: gradients', () => {
  it('reaches f32 leaves as f32, through the casts it composed', async (t) => {
    const w = tensor(
      [
        [0.5, -1],
        [2, 0.25],
      ],
      { dtype: 'f32' },
    ).setRequiresGrad();
    const x = tensor(
      [
        [1, 2],
        [3, 4],
      ],
      { dtype: 'f32' },
    );
    const loss = autocast('f16', () => x.matmul(w).sum());
    t.equal(loss.dtype, 'f32');
    loss.backward();
    t.equal(w.grad!.dtype, 'f32');
    // d(sum(x @ w))/dw = xᵀ·1, exact in f16 for these values.
    t.deepEqual(await values(w.grad!), [4, 4, 6, 6]);
  });

  it('composes backward without the policy, even inside a scope', async (t) => {
    const make = () =>
      tensor(
        [
          [0.5, -1],
          [2, 0.25],
        ],
        { dtype: 'f32' },
      ).setRequiresGrad();
    const outside = make();
    const inside = make();
    const forward = (w: Tensor) => autocast('bf16', () => w.matmul(w).softmax().sum());
    forward(outside).backward();
    autocast('f16', () => forward(inside).backward());
    await realize(outside.grad!, inside.grad!);
    t.deepEqual(await values(inside.grad!), await values(outside.grad!));
  });
});

describe('autocast: numerics', () => {
  /** A small MLP and an input, both from one seed. */
  function model(seed: number) {
    const generator = new Generator(seed);
    const net = new Sequential(new Linear(16, 32, { generator }), new Linear(32, 8, { generator }));
    const input = generator.uniform([4, 16], { low: 0.25, high: 1 });
    return { net, input };
  }

  for (const dtype of HALVES) {
    it(`is the explicit ${dtype} cast, and within ${dtype} tolerance of f32`, async (t) => {
      const { net, input } = model(7);
      using baseline = noGrad(() => net.forward(input));
      using mixed = noGrad(() => autocast(dtype, () => net.forward(input)));
      t.equal(mixed.dtype, 'f32', 'the f32 bias promotes each product back');
      // What autocast means, written out: each product's operands cast down.
      using explicit = noGrad(() => {
        const [w1, b1, w2, b2] = net.parameters().map((p) => p.value);
        const h = input.cast(dtype).matmul(w1!.transpose().cast(dtype)).add(b1!);
        return h.cast(dtype).matmul(w2!.transpose().cast(dtype)).add(b2!);
      });
      t.deepEqual(await values(mixed), await values(explicit), 'bit for bit');
      const want = await values(baseline);
      const got = await values(mixed);
      // The contract's tolerance, scaled for the longest product's 32 terms.
      const tolerance = toleranceFor(dtype, 32);
      const outside = got.filter((v, i) => !withinTolerance(v, want[i]!, tolerance));
      t.deepEqual(outside, [], `rtol ${tolerance.rtol}, atol ${tolerance.atol}`);
      net.dispose();
      input.dispose();
    });
  }
});

describe('autocast: devices', () => {
  it('refuses a device that cannot hold the dtype, naming it and what it holds', (t) => {
    const a = tensor(
      [
        [1, 2],
        [3, 4],
      ],
      { dtype: 'f32', device: 'autocastnohalf' },
    );
    t.throws(
      () => autocast('f16', () => a.matmul(a)),
      /device autocastnohalf:0 does not support f16; it supports bool, i32, f32/,
    );
    t.throws(() => autocast('bf16', () => a.matmul(a)), /does not support bf16/);
    t.equal(a.matmul(a).dtype, 'f32', 'outside a scope the device computes as usual');
    t.equal(autocast('f16', () => a.sum()).dtype, 'f32', 'widening needs nothing it lacks');
  });
});
