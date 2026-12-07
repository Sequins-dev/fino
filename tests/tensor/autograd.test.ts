/**
 * Reverse-mode differentiation: which tensors record, what `backward()`
 * composes and accumulates, how the record is consumed, the gradient modes,
 * `detach()`, and how gradients live alongside `tidy` and disposal. The
 * values of the individual rules are checked against finite differences in
 * gradcheck.test.ts.
 */
import { describe, it } from 'fino:test/test';
import {
  arange,
  enableGrad,
  fromBytes,
  full,
  fullLike,
  linspace,
  ones,
  isGradEnabled,
  noGrad,
  realize,
  tensor,
  tidy,
  zeros,
  type Tensor,
} from 'fino:tensor';
import { defineGrad } from 'internal:tensor/autograd';
import type { DeviceArray } from 'internal:tensor/array';
import { defineOp } from 'internal:tensor/graph';
import { compose, fromValues } from 'internal:tensor/tensor';
import { FakeBackend } from './fake-backend.ts';

const values = async (t: Tensor) => Array.from(await t.data(), Number);
const close = (got: number, want: number) => Math.abs(got - want) <= 1e-5 * Math.abs(want);

// An identity operation with no gradient rule, for the refusal path.
defineOp('test.ungraded', {
  infer: (operands) => operands[0] as never,
  run: (node, operands) => (operands[0] as DeviceArray).reshape(node.shape),
});

describe('autograd: what records', () => {
  it('records float results composed from tensors that require gradients', (t) => {
    const x = tensor([1, 2, 3], { dtype: 'f32', requiresGrad: true });
    const c = tensor([4, 5, 6], { dtype: 'f32' });
    t.ok(x.requiresGrad);
    t.ok(x.isLeaf);
    t.notOk(c.requiresGrad);
    const y = x.mul(c);
    t.ok(y.requiresGrad, 'a result inherits the requirement');
    t.notOk(y.isLeaf);
    t.notOk(c.add(1).requiresGrad, 'nothing records from operands that do not require gradients');
    t.notOk(x.gt(2).requiresGrad, 'a bool result does not record');
    t.notOk(x.argmax().requiresGrad, 'nor an integer one');
  });

  it('only lets a float leaf require gradients', (t) => {
    const x = tensor([1, 2], { dtype: 'f32' });
    t.equal(x.setRequiresGrad(), x, 'returns the tensor');
    t.ok(x.requiresGrad);
    x.setRequiresGrad(false);
    t.notOk(x.requiresGrad);
    t.throws(
      () => tensor([1, 2]).setRequiresGrad(),
      /only a float tensor can require gradients, not i32/,
    );
    t.throws(() => arange(3, { requiresGrad: true }), /not i32/);
    tensor([1, 2]).setRequiresGrad(false);
    const y = x.setRequiresGrad().exp();
    t.throws(() => y.setRequiresGrad(false), /only a leaf tensor can change/);
  });

  it('honours requiresGrad on every creation function', (t) => {
    const options = { requiresGrad: true } as const;
    const made = [
      tensor([1.5], options),
      tensor(new Float32Array([1]), options),
      zeros([2], options),
      arange(0, 1, 0.5, options),
      linspace(0, 1, 3, options),
      ones([2], options),
      full([2], 0.5, options),
      fullLike(zeros([2]), 3, options),
      fromBytes(new Uint8Array(4), [1], 'f32', options),
    ];
    t.ok(made.every((m) => m.requiresGrad && m.isLeaf));
    t.notOk(zeros([2], { requiresGrad: false }).requiresGrad);
    t.notOk(fullLike(made[0]!, 1).requiresGrad, 'a like-function does not copy the requirement');
  });

  it('refuses to record an operation that has no gradient, where it is composed', (t) => {
    const x = tensor([1, 2], { dtype: 'f32', requiresGrad: true });
    t.throws(
      () => compose('test.ungraded', [x]),
      /test\.ungraded has no gradient; compose it inside noGrad\(\)/,
    );
    t.notOk(noGrad(() => compose('test.ungraded', [x])).requiresGrad);
    t.notOk(compose('test.ungraded', [x.detach()]).requiresGrad);
  });
});

describe('autograd: backward', () => {
  it('composes the gradient of a one-element result, seeded with 1', async (t) => {
    const x = tensor([1, -2, 3], { dtype: 'f32', requiresGrad: true });
    const loss = x.mul(x).sum();
    loss.backward();
    t.notOk(x.grad!.realized, 'the gradient is lazy');
    await realize(loss, x.grad!);
    t.deepEqual(await values(x.grad!), [2, -4, 6]);
    t.equal(await loss.item(), 14);
  });

  it('needs a cotangent of the result shape and dtype for any other result', async (t) => {
    const x = tensor([1, 2], { dtype: 'f32', requiresGrad: true });
    const y = x.mul(3);
    t.throws(() => y.backward(), /backward\(\) of \[2\] needs a gradient of that shape/);
    t.throws(
      () => y.backward(tensor([1, 1, 1], { dtype: 'f32' })),
      /backward\(\) of \[2\] f32 needs a gradient of that shape and dtype, not \[3\] f32/,
    );
    t.throws(() => y.backward(tensor([1, 1])), /not \[2\] i32/);
    y.backward(tensor([1, 10], { dtype: 'f32' }));
    t.deepEqual(await values(x.grad!), [3, 30]);
  });

  it('refuses a tensor that does not require gradients, and a disposed one', (t) => {
    t.throws(
      () => tensor([1], { dtype: 'f32' }).backward(),
      /needs a tensor that requires gradients/,
    );
    const x = tensor([1], { dtype: 'f32', requiresGrad: true });
    const y = x.exp();
    y.dispose();
    t.throws(() => y.backward(), /was disposed/);
  });

  it('gives a leaf the cotangent it is called on', async (t) => {
    const x = tensor([1, 2], { dtype: 'f32', requiresGrad: true });
    x.backward(tensor([5, 6], { dtype: 'f32' }));
    t.deepEqual(await values(x.grad!), [5, 6]);
  });

  it('sums a broadcast operand back to its shape and casts it to its dtype', async (t) => {
    const x = tensor(
      [
        [1, 2],
        [3, 4],
        [5, 6],
      ],
      { dtype: 'f32', requiresGrad: true },
    );
    const w = tensor([0.5, 2], { dtype: 'f16', requiresGrad: true });
    const b = tensor([[1]], { dtype: 'f32', requiresGrad: true });
    const loss = x.mul(w).add(b).sum();
    loss.backward();
    t.deepEqual(w.grad!.shape, [2]);
    t.equal(w.grad!.dtype, 'f16');
    t.deepEqual(b.grad!.shape, [1, 1]);
    await realize(w.grad!, b.grad!, x.grad!);
    t.deepEqual(await values(w.grad!), [9, 12]);
    t.deepEqual(await values(b.grad!), [6]);
    t.deepEqual(await values(x.grad!), [0.5, 2, 0.5, 2, 0.5, 2]);
  });

  it('adds the cotangents of every use of a tensor', async (t) => {
    const x = tensor([3], { dtype: 'f32', requiresGrad: true });
    const y = x.mul(x);
    // z = y + y·x = x² + x³, so dz/dx = 2x + 3x² = 33.
    const z = y.add(y.mul(x));
    z.backward();
    t.deepEqual(await values(x.grad!), [33]);
  });

  it('treats weak scalars and integer operands as constants', async (t) => {
    const x = tensor([1, 2, 4], { dtype: 'f32', requiresGrad: true });
    const index = tensor([2, 0, 2]);
    const picked = x.indexSelect(0, index);
    const loss = picked.pow(2).mul(3).where(picked.gt(1), 0).sum();
    loss.backward();
    // 6·x at each pick above 1: element 2 is picked twice.
    t.deepEqual(await values(x.grad!), [0, 0, 48]);
  });

  it('walks a long chain without recursion', async (t) => {
    const x = tensor([1], { dtype: 'f32', requiresGrad: true });
    let y = x;
    for (let k = 0; k < 20000; k++) y = y.add(1);
    y.backward();
    t.deepEqual(await values(x.grad!), [1]);
  });

  it('composes from a result already realized, recomputing what it needs', async (t) => {
    const x = tensor([2], { dtype: 'f32', requiresGrad: true });
    const y = x.exp();
    const loss = y.mul(y).sum();
    t.ok((await loss.item()) > 0);
    loss.backward();
    t.ok(close((await values(x.grad!))[0]!, 2 * Math.exp(4)));
  });
});

describe('autograd: accumulation and the record', () => {
  it('accumulates across passes and frees the gradient it replaced once realized', async (t) => {
    const x = tensor([1, 2], { dtype: 'f32', requiresGrad: true });
    x.mul(2).sum().backward();
    const first = x.grad!;
    await realize(first);
    x.mul(x).sum().backward();
    const total = x.grad!;
    t.notEqual(total, first);
    t.notOk(first.disposed, 'the replaced gradient is still needed to realize the total');
    await realize(total);
    t.ok(first.disposed, 'and freed once the total holds its own value');
    t.deepEqual(await values(total), [4, 6]);
  });

  it('frees a replaced gradient when the total is read back', async (t) => {
    const x = tensor([1], { dtype: 'f32', requiresGrad: true });
    x.mul(1).sum().backward();
    const first = x.grad!;
    x.mul(1).sum().backward();
    t.deepEqual(await values(x.grad!), [2]);
    t.ok(first.disposed);
  });

  it('consumes the record unless asked to retain it', async (t) => {
    const x = tensor([1, 2], { dtype: 'f32', requiresGrad: true });
    const loss = x.exp().sum();
    loss.backward(undefined, { retainGraph: true });
    loss.backward(undefined, { retainGraph: true });
    loss.backward();
    t.throws(
      () => loss.backward(),
      /the gradient record through sum was consumed by an earlier backward\(\); pass \{ retainGraph: true \}/,
    );
    const shared = x.exp();
    shared.sum().backward();
    t.throws(() => shared.mul(2).sum().backward(), /record through exp was consumed/);
    const grad = await values(x.grad!);
    t.ok(close(grad[0]!, 4 * Math.E), 'three passes, then one more through the shared exp');
  });

  it('replaces and clears a gradient through the setter, checking it matches', async (t) => {
    const x = tensor([1, 2], { dtype: 'f32', requiresGrad: true });
    x.sum().backward();
    const old = x.grad!;
    x.grad = null;
    t.ok(old.disposed, 'clearing disposes the old gradient');
    t.equal(x.grad, null);
    const mine = tensor([7, 8], { dtype: 'f32' });
    x.grad = mine;
    x.grad = mine;
    t.notOk(mine.disposed, 'assigning the same gradient again keeps it');
    x.sum().backward();
    t.deepEqual(await values(x.grad!), [8, 9]);
    t.throws(
      () => (x.grad = tensor([1, 2])),
      /a gradient for \[2\] f32 on .* must match it, not \[2\] i32 on /,
    );
    t.throws(() => (x.grad = tensor([1], { dtype: 'f32' })), /must match it/);
  });

  it('keeps gradients through tidy, and disposes them with their leaf', async (t) => {
    const x = tensor([1, 2], { dtype: 'f32', requiresGrad: true });
    tidy(() => {
      x.mul(x).sum().backward();
    });
    t.notOk(x.grad!.disposed, 'the gradient outlives the scope the pass ran in');
    t.deepEqual(await values(x.grad!), [2, 4]);
    const grad = x.grad!;
    x.dispose();
    t.ok(grad.disposed);
  });

  it('gives a disposed leaf nothing, while the others still get theirs', async (t) => {
    const a = tensor([1], { dtype: 'f32', requiresGrad: true });
    const b = tensor([2], { dtype: 'f32', requiresGrad: true });
    const loss = a.mul(b).sum();
    a.dispose();
    loss.backward();
    t.equal(a.grad, null);
    t.deepEqual(await values(b.grad!), [1]);
  });
});

describe('autograd: modes', () => {
  it('records nothing inside noGrad, and again inside enableGrad', (t) => {
    const x = tensor([1], { dtype: 'f32', requiresGrad: true });
    t.ok(isGradEnabled());
    const [plain, nested, inner] = noGrad(() => {
      t.notOk(isGradEnabled());
      const nested = enableGrad(() => {
        t.ok(isGradEnabled());
        return x.exp();
      });
      return [x.exp(), nested, noGrad(() => x.exp())];
    });
    t.ok(isGradEnabled(), 'the mode is restored');
    t.notOk(plain!.requiresGrad);
    t.ok(nested!.requiresGrad);
    t.notOk(inner!.requiresGrad);
  });

  it('restores the mode when the function throws', (t) => {
    t.throws(
      () =>
        noGrad(() => {
          throw new Error('boom');
        }),
      /boom/,
    );
    t.ok(isGradEnabled());
  });

  it('refuses an async function, whose later work would escape the mode', async (t) => {
    t.throws(() => noGrad(async () => 1), /a gradient mode cannot run an async function/);
    t.throws(() => enableGrad(() => Promise.resolve(1)), /cannot run an async function/);
    t.ok(isGradEnabled());
    t.equal(
      noGrad(() => null),
      null,
    );
  });
});

describe('autograd: detach', () => {
  it('makes a leaf that stops gradients', async (t) => {
    const x = tensor([2, 3], { dtype: 'f32', requiresGrad: true });
    const d = x.mul(2).detach();
    t.notOk(d.requiresGrad);
    t.ok(d.isLeaf);
    const loss = x.mul(d).sum();
    loss.backward();
    t.deepEqual(await values(x.grad!), [4, 6], 'the detached factor is a constant');
    t.deepEqual(await values(d), [4, 6]);
  });

  it('shares storage once realized, launching and allocating nothing', async (t) => {
    const fake = new FakeBackend();
    const x = fromValues(fake, [1, 2, 3, 4], [2, 2], 'f32');
    const strided = x.transpose();
    await realize(strided);
    fake.log.length = 0;
    const d = strided.detach();
    await realize(d);
    t.deepEqual(fake.log, []);
    t.ok(d.realized);
    const real = tensor([
      [1, 2],
      [3, 4],
    ]);
    t.deepEqual(await values(real.transpose().detach()), [1, 3, 2, 4]);
  });
});

describe('autograd: rule registry', () => {
  it('refuses a second rule for one operation', (t) => {
    t.throws(() => defineGrad('add', () => []), /tensor operation 'add' already has a gradient/);
  });
});
