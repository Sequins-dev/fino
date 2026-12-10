/**
 * The public `fino:tensor` surface: what it exports, a method for every
 * composable operation that composes that operation, PyTorch's argument
 * forms where the two differ from the functions, and the module cycle
 * between the tensor and its operations loading in either order.
 */
import { describe, it } from 'fino:test/test';
import { Realm } from 'fino:realm';
import * as api from 'fino:tensor';
import { arange, matmul, realize, tensor, tidy, where, type Tensor } from 'fino:tensor';
import { opNames } from 'internal:tensor/graph';
import { BINARY_OPS, COMPARE_OPS, LOGICAL_OPS, REDUCE_OPS, UNARY_OPS } from 'internal:tensor/ops';

const values = async (t: Tensor) => Array.from(await t.data(), Number);

/** Operations that create a value rather than act on a tensor. */
const CREATION_OPS = ['upload', 'full', 'arange', 'linspace', 'random'];
// Engine operations deliberately kept off the public Tensor surface.
const INTERNAL_OPS = ['quantMatmul', 'quantRows', 'dequantize', 'sliceUpdate', 'rope', 'attention'];

type Method = (this: Tensor, ...args: unknown[]) => Tensor;
const method = (name: string) =>
  (api.Tensor.prototype as unknown as Record<string, Method | undefined>)[name];

describe('fino:tensor: surface', () => {
  it('exports exactly the documented values', (t) => {
    t.deepEqual(Object.keys(api).sort(), [
      'Generator',
      'Tensor',
      'arange',
      'autocast',
      'autocastDType',
      'concat',
      'device',
      'devices',
      'enableGrad',
      'fromBytes',
      'full',
      'fullLike',
      'isGradEnabled',
      'keep',
      'linspace',
      'matmul',
      'noGrad',
      'ones',
      'onesLike',
      'realize',
      'tensor',
      'tidy',
      'where',
      'zeros',
      'zerosLike',
    ]);
  });

  it('has a method for every operation on a tensor, except the n-ary concat', (t) => {
    const missing = opNames().filter(
      (name) =>
        !name.includes('.') &&
        !CREATION_OPS.includes(name) &&
        !INTERNAL_OPS.includes(name) &&
        name !== 'concat' &&
        typeof method(name) !== 'function',
    );
    t.deepEqual(missing, []);
  });

  it('composes the operation each method is named for', (t) => {
    const x = tensor([0.5, 1.5]);
    const composed = (name: string, ...args: unknown[]) => method(name)!.apply(x, args).node.op;
    for (const op of UNARY_OPS) t.equal(composed(op), op, op);
    for (const op of [...BINARY_OPS, ...COMPARE_OPS]) t.equal(composed(op, 2), op, op);
    for (const op of LOGICAL_OPS) {
      t.equal(op === 'logicalNot' ? composed(op) : composed(op, x), op, op);
    }
    for (const op of REDUCE_OPS) t.equal(composed(op), op, op);
    for (const op of ['softmax', 'logSoftmax', 'layerNorm', 'rmsNorm']) {
      t.equal(composed(op), op, op);
    }
  });
});

describe('fino:tensor: methods', () => {
  it('treats a number operand as a weak scalar', (t) => {
    const halves = tensor([1, 2], { dtype: 'f16' });
    t.equal(halves.mul(2).dtype, 'f16');
    t.equal(tensor([1, 2]).add(0.5).dtype, 'f32', 'a fraction moves an integer tensor to f32');
    t.equal(tensor([1, 2]).div(tensor([2, 2])).dtype, 'f32');
    t.throws(() => tensor([1], { dtype: 'u8' }).add(300), /300 is outside the u8 range/);
  });

  it('chains arithmetic, comparison, and logic', async (t) => {
    const x = tensor([-2, -0.5, 0, 1.5]);
    t.deepEqual(await values(x.abs().sub(1).relu()), [1, 0, 0, 0.5]);
    t.deepEqual(await values(x.gt(0).logicalOr(x.lt(-1))), [1, 0, 0, 1]);
    t.deepEqual(await values(x.maximum(0).minimum(1)), [0, 0, 0, 1]);
    t.deepEqual(await values(x.round()), [-2, -1, 0, 2], 'halves round away from zero');
    t.deepEqual(await values(x.cast('i32')), [-2, 0, 0, 1], 'a cast truncates toward zero');
  });

  it('selects as PyTorch: x.where(condition, other)', async (t) => {
    const x = tensor([1, 2, 3]);
    const y = tensor([10, 20, 30]);
    const keep = tensor([true, false, true]);
    t.deepEqual(await values(x.where(keep, y)), [1, 20, 3]);
    t.deepEqual(await values(where(keep, x, y)), [1, 20, 3], 'and where(condition, a, b)');
    t.deepEqual(await values(x.where(keep, 0)), [1, 0, 3], 'other may be a scalar');
  });

  it('reduces over chosen axes, optionally keeping them', async (t) => {
    const x = arange(6).reshape([2, 3]);
    t.equal(await x.sum().item(), 15);
    t.deepEqual(await values(x.sum({ axes: 1 })), [3, 12]);
    t.deepEqual(x.sum({ axes: 1, keep: true }).shape, [2, 1]);
    t.deepEqual(await values(x.max({ axes: 0 })), [3, 4, 5]);
    t.deepEqual(await values(x.argmin({ axes: -1 })), [0, 0]);
    t.equal(x.mean().dtype, 'f32');
    t.equal(await x.mean().item(), 2.5);
    t.equal(await x.gt(4).any().item(), 1);
    t.equal(await x.gt(-1).all().item(), 1);
    t.equal(await arange(1, 5).prod().item(), 24);
  });

  it('normalises whole lines of a float tensor', async (t) => {
    const x = tensor(
      [
        [1, 2, 3],
        [0, 0, 0],
      ],
      { dtype: 'f32' },
    );
    const sums = await values(x.softmax().sum({ axes: -1 }));
    t.ok(Math.abs(sums[0]! - 1) < 1e-6 && Math.abs(sums[1]! - 1) < 1e-6, 'softmax lines sum to 1');
    t.deepEqual(await values(x.logSoftmax(0).exp().sum({ axes: 0 })), [1, 1, 1].map(Math.fround));
    const ln = await values(x.layerNorm({ epsilon: 0 }).slice([{ end: 1 }]));
    t.ok(Math.abs(ln[0]! + Math.sqrt(1.5)) < 1e-5, 'layerNorm centres and scales');
    const rms = await values(tensor([[3, 4]], { dtype: 'f32' }).rmsNorm({ epsilon: 0 }));
    t.ok(Math.abs(rms[0]! - 3 / Math.sqrt(12.5)) < 1e-6, 'rmsNorm scales by the root mean square');
    t.throws(() => arange(3).softmax(), /float/);
  });

  it('moves elements as views and copies', async (t) => {
    const x = arange(6).reshape([2, 3]);
    t.deepEqual(await values(x.transpose()), [0, 3, 1, 4, 2, 5]);
    t.deepEqual(await values(x.permute([1, 0]).reshape([-1])), [0, 3, 1, 4, 2, 5]);
    t.deepEqual(await values(x.slice([null, { step: -1 }])), [2, 1, 0, 5, 4, 3]);
    t.deepEqual(await values(tensor([[1], [2]]).expand([2, 2])), [1, 1, 2, 2]);
    t.deepEqual(await values(api.concat([x, x], 1).slice([{ start: 1 }])), [3, 4, 5, 3, 4, 5]);
  });

  it('indexes along an axis', async (t) => {
    const table = arange(6).reshape([3, 2]);
    const rows = tensor([2, 0]);
    t.deepEqual(await values(table.indexSelect(0, rows)), [4, 5, 0, 1]);
    t.deepEqual(await values(table.gather(1, tensor([[1], [0], [1]]))), [1, 2, 5]);
    const zeros = api.zeros([3, 2], { dtype: 'i32' });
    t.deepEqual(
      await values(
        zeros.scatterAdd(
          0,
          tensor([0, 0]),
          tensor([
            [1, 1],
            [2, 2],
          ]),
        ),
      ),
      [3, 3, 0, 0, 0, 0],
    );
    t.deepEqual(
      await values(zeros.scatterAddAt(1, tensor([[1], [1], [0]]), tensor([[7], [8], [9]]))),
      [0, 7, 0, 8, 9, 0],
    );
    await t.rejects(() => table.indexSelect(0, tensor([3])).data(), /out of range|outside/);
  });

  it('multiplies matrices with PyTorch broadcasting', async (t) => {
    const a = arange(6).reshape([2, 3]);
    const b = arange(3, { dtype: 'f32' });
    const product = a.matmul(b);
    t.deepEqual(
      [product.shape, product.dtype],
      [[2], 'f32'],
      'promoted, and the column axis dropped',
    );
    t.deepEqual(await values(product), [5, 14]);
    t.deepEqual(await values(matmul(b, a.transpose())), [5, 14]);
  });
});

describe('fino:tensor: the module example', () => {
  it('runs as documented', async (t) => {
    const logits = tensor([
      [2.0, 1.0, 0.1],
      [0.5, 2.5, 0.3],
    ]);
    const labels = tensor([0, 1]);
    const { probs, best } = tidy(() => {
      const probs = logits.softmax();
      const best = probs.argmax({ axes: -1 });
      return { probs, best };
    });
    const correct = best.eq(labels).sum();
    await realize(probs, best, correct);
    t.ok(probs.realized && best.realized && correct.realized, 'one realize computes all three');
    t.equal(await correct.item(), 2);
    using grid = arange(6).reshape([2, 3]).transpose();
    t.deepEqual(grid.shape, [3, 2]);
    t.deepEqual(await values(grid), [0, 3, 1, 4, 2, 5]);
  });
});

describe('fino:tensor: loading', () => {
  for (const entry of ['public-first', 'internal-first']) {
    it(`loads with ${entry.replace('-', ' modules ')}`, async (t) => {
      using realm = new Realm<() => Promise<number[]>>({
        entry: new URL(`./fixtures/${entry}.ts`, import.meta.url).pathname,
      });
      t.deepEqual(await realm.call(), [4, 6]);
    });
  }
});
