/**
 * `fino:tensor/nn` layers, losses, and initialisers on the reference CPU:
 * each forward pass against the composition or host arithmetic it stands
 * for, each backward pass against the explicit composition's gradients or
 * `f64` finite differences, and initialisation and dropout as functions of
 * the generator alone.
 */
import { describe, it } from 'fino:test/test';
import {
  Dropout,
  Embedding,
  LayerNorm,
  Linear,
  MultiHeadAttention,
  RMSNorm,
  Sequential,
  TransformerBlock,
  crossEntropy,
  dropout,
  fans,
  kaimingNormal,
  kaimingUniform,
  mseLoss,
  nllLoss,
  xavierNormal,
  xavierUniform,
  type Layer,
} from 'fino:tensor/nn';
import { Generator, noGrad, realize, tensor, type Tensor } from 'fino:tensor';
import { gradCheck } from 'internal:tensor/gradcheck';

const values = async (t: Tensor) => Array.from(await t.data(), Number);
const near = (got: readonly number[], want: readonly number[], tol = 1e-5) =>
  got.length === want.length &&
  got.every((g, i) => Math.abs(g - want[i]!) <= tol * Math.max(1, Math.abs(want[i]!)));

describe('nn: Linear', () => {
  it('computes x @ weightᵀ + bias, with a [out, in] weight', async (t) => {
    using layer = new Linear(3, 2, { generator: new Generator(1) });
    t.deepEqual(layer.weight.shape, [2, 3]);
    t.deepEqual(layer.bias!.shape, [2]);
    using x = tensor([
      [1, 2, 3],
      [-1, 0.5, 0],
    ]);
    const w = await values(layer.weight.value);
    const b = await values(layer.bias!.value);
    const xs = await values(x);
    const want: number[] = [];
    for (let r = 0; r < 2; r++) {
      for (let o = 0; o < 2; o++) {
        let sum = b[o]!;
        for (let i = 0; i < 3; i++) sum += xs[r * 3 + i]! * w[o * 3 + i]!;
        want.push(sum);
      }
    }
    const y = layer.forward(x);
    t.deepEqual(y.shape, [2, 2]);
    t.ok(near(await values(y), want));
    t.deepEqual(layer.forward(tensor([1, 2, 3], { dtype: 'f32' })).shape, [2], 'a vector input');
    t.deepEqual(layer.forward(new Generator(2).normal([4, 5, 3])).shape, [4, 5, 2], 'batched');
  });

  it('gives the parameters the gradients of the explicit composition', async (t) => {
    using layer = new Linear(3, 2, { generator: new Generator(1) });
    using x = new Generator(2).normal([4, 3]);
    using weight = tensor(await layer.weight.value.data())
      .reshape([2, 3])
      .setRequiresGrad();
    using bias = tensor(await layer.bias!.value.data()).setRequiresGrad();
    const cotangent = new Generator(3).normal([4, 2]);
    layer.forward(x).mul(cotangent).sum().backward();
    x.matmul(weight.transpose()).add(bias).mul(cotangent).sum().backward();
    await realize(layer.weight.grad!, layer.bias!.grad!, weight.grad!, bias.grad!);
    t.ok(near(await values(layer.weight.grad!), await values(weight.grad!)));
    t.ok(near(await values(layer.bias!.grad!), await values(bias.grad!)));
  });

  it('passes gradcheck with respect to its input, in f64', async (t) => {
    using layer = new Linear(3, 2, { generator: new Generator(1), dtype: 'f64' });
    const result = await gradCheck((x) => layer.forward(x), [new Generator(2).normal([2, 3])]);
    t.deepEqual(result.mismatches, []);
    t.ok(result.ok);
  });

  it('can leave out the bias', async (t) => {
    using layer = new Linear(2, 2, { generator: new Generator(1), bias: false });
    t.equal(layer.bias, null);
    t.deepEqual([...layer.namedParameters().keys()], ['weight']);
    using x = tensor([[1, 0]], { dtype: 'f32' });
    const w = await values(layer.weight.value);
    t.deepEqual(await values(layer.forward(x)), [w[0]!, w[2]!]);
  });

  it('draws from ±1/sqrt(inFeatures), PyTorch default', async (t) => {
    using layer = new Linear(16, 8, { generator: new Generator(1) });
    const bound = 1 / 4;
    for (const v of [...(await values(layer.weight.value)), ...(await values(layer.bias!.value))]) {
      t.ok(v >= -bound && v < bound, `${v} within ±${bound}`);
    }
  });

  it('refuses a missing generator, bad sizes, a non-float dtype, and a wrong input width', (t) => {
    t.throws(
      () => new Linear(2, 2, {} as never),
      /Linear needs options\.generator, a seeded Generator; there is no global random state/,
    );
    const generator = new Generator(1);
    t.throws(() => new Linear(-1, 2, { generator }), /inFeatures must be a non-negative integer/);
    t.throws(() => new Linear(2, 1.5, { generator }), /outFeatures must be a non-negative integer/);
    t.throws(() => new Linear(2, 2, { generator, dtype: 'i32' }), /must be a float dtype, not i32/);
    using layer = new Linear(3, 2, { generator });
    t.throws(
      () => layer.forward(tensor([[1, 2]], { dtype: 'f32' })),
      /expects a last axis of 3, not \[1, 2\]/,
    );
  });
});

describe('nn: deterministic initialisation', () => {
  const build = (seed: number) => {
    const generator = new Generator(seed);
    const model = new Sequential(
      new Embedding(5, 4, { generator }),
      new TransformerBlock(4, 2, { generator }),
      new Linear(4, 3, { generator }),
    );
    return { model, state: generator.state };
  };

  it('starts from the same values, and leaves the generator in the same state, for one seed', async (t) => {
    const a = build(11);
    const b = build(11);
    t.deepEqual(a.state, b.state);
    const left = a.model.stateDict();
    for (const [path, right] of b.model.stateDict()) {
      t.deepEqual(await left.get(path)!.bytes(), await right.bytes(), path);
    }
    a.model.dispose();
    b.model.dispose();
  });

  it('starts elsewhere for another seed, and every layer draws its own values', async (t) => {
    const a = build(11);
    const c = build(12);
    t.notEqual(a.state.seed, c.state.seed);
    const first = await values(a.model.namedParameters().get('2.weight')!.value);
    const other = await values(c.model.namedParameters().get('2.weight')!.value);
    t.ok(
      first.some((v, i) => v !== other[i]),
      'a different seed draws different weights',
    );
    const query = await values(a.model.namedParameters().get('1.attention.query.weight')!.value);
    const key = await values(a.model.namedParameters().get('1.attention.key.weight')!.value);
    t.ok(
      query.some((v, i) => v !== key[i]),
      'two layers of one shape are not copies',
    );
    a.model.dispose();
    c.model.dispose();
  });

  it('draws the same values from a generator rebuilt from a saved state', async (t) => {
    const generator = new Generator(21);
    generator.split(1);
    const saved = generator.state;
    using first = new Linear(3, 3, { generator });
    using second = new Linear(3, 3, { generator: Generator.fromState(saved) });
    t.deepEqual(await first.weight.value.bytes(), await second.weight.value.bytes());
  });
});

describe('nn: Embedding', () => {
  it('looks up rows for ids of any shape', async (t) => {
    using table = new Embedding(4, 3, { generator: new Generator(1) });
    t.deepEqual(table.weight.shape, [4, 3]);
    const rows = await values(table.weight.value);
    using ids = tensor([
      [3, 0],
      [1, 3],
    ]);
    const y = table.forward(ids);
    t.deepEqual(y.shape, [2, 2, 3]);
    const want = [3, 0, 1, 3].flatMap((id) => rows.slice(id * 3, id * 3 + 3));
    t.deepEqual(await values(y), want);
  });

  it('accumulates the gradient of a repeated id', async (t) => {
    using table = new Embedding(3, 2, { generator: new Generator(1) });
    table
      .forward(tensor([2, 0, 2]))
      .sum()
      .backward();
    t.deepEqual(await values(table.weight.grad!), [1, 1, 0, 0, 2, 2]);
  });

  it('refuses non-integer ids', (t) => {
    using table = new Embedding(3, 2, { generator: new Generator(1) });
    t.throws(() => table.forward(tensor([0.5])), /ids must be integers, not f32/);
    t.throws(() => table.forward(tensor([true])), /not bool/);
  });
});

describe('nn: normalisation layers', () => {
  it('LayerNorm is layerNorm with a learned scale and shift that start at 1 and 0', async (t) => {
    using norm = new LayerNorm(3, { epsilon: 1e-3 });
    t.deepEqual(await values(norm.weight!.value), [1, 1, 1]);
    t.deepEqual(await values(norm.bias!.value), [0, 0, 0]);
    using x = new Generator(1).normal([2, 3]);
    t.ok(near(await values(norm.forward(x)), await values(x.layerNorm({ epsilon: 1e-3 }))));
    const result = await gradCheck(
      (input) => new LayerNorm(3, { dtype: 'f64' }).forward(input),
      [x],
    );
    t.ok(result.ok, result.mismatches.join('\n'));
  });

  it('LayerNorm without affine has no parameters', async (t) => {
    using norm = new LayerNorm(2, { affine: false });
    t.equal(norm.weight, null);
    t.equal(norm.bias, null);
    t.equal(norm.parameters().length, 0);
    t.equal(norm.device, null);
    t.ok(near(await values(norm.forward(tensor([1, 3], { dtype: 'f32' }))), [-1, 1]));
  });

  it('RMSNorm is rmsNorm with a learned scale', async (t) => {
    using norm = new RMSNorm(4);
    using x = new Generator(2).normal([3, 4]);
    t.ok(near(await values(norm.forward(x)), await values(x.rmsNorm())));
    t.deepEqual([...norm.namedParameters().keys()], ['weight']);
    using bare = new RMSNorm(4, { affine: false });
    t.equal(bare.weight, null);
    t.throws(
      () => norm.forward(tensor([[1, 2]], { dtype: 'f32' })),
      /RMSNorm expects a last axis of 4/,
    );
  });
});

describe('nn: Dropout', () => {
  it('zeroes with probability p and scales the rest, fixed by the seed', async (t) => {
    using x = tensor(new Float32Array(4000).fill(1));
    const a = await values(new Dropout(0.25, { generator: new Generator(9) }).forward(x));
    const b = await values(new Dropout(0.25, { generator: new Generator(9) }).forward(x));
    t.deepEqual(a, b, 'the same seed draws the same mask');
    t.ok(a.every((v) => v === 0 || v === Math.fround(1 / 0.75)));
    const dropped = a.filter((v) => v === 0).length / a.length;
    t.ok(dropped > 0.2 && dropped < 0.3, `dropped ${dropped}`);
    const layer = new Dropout(0.25, { generator: new Generator(9) });
    const first = await values(layer.forward(x));
    const second = await values(layer.forward(x));
    t.ok(
      first.some((v, i) => v !== second[i]),
      'each pass draws a new mask',
    );
  });

  it('is the identity in evaluation mode and with p = 0', async (t) => {
    using x = tensor([1, 2, 3], { dtype: 'f32' });
    const layer = new Dropout(0.5, { generator: new Generator(1) });
    layer.eval();
    t.equal(layer.forward(x), x);
    t.equal(new Dropout(0, { generator: new Generator(1) }).forward(x), x);
    t.equal(dropout(x, 0, new Generator(1)), x);
  });

  it('passes gradients only through kept elements, scaled', async (t) => {
    using x = tensor([1, 2, 3, 4, 5, 6, 7, 8], { dtype: 'f32', requiresGrad: true });
    const y = dropout(x, 0.5, new Generator(4));
    y.sum().backward();
    const kept = await values(y);
    const grad = await values(x.grad!);
    t.deepEqual(
      grad,
      kept.map((v) => (v === 0 ? 0 : 2)),
    );
  });

  it('refuses a probability outside [0, 1), a missing generator, and integers', (t) => {
    for (const p of [-0.1, 1, Number.NaN]) {
      t.throws(() => new Dropout(p, { generator: new Generator(1) }), /must be in \[0, 1\)/);
    }
    t.throws(() => new Dropout(0.5, {} as never), /Dropout needs options\.generator/);
    t.throws(() => dropout(tensor([1]), 0.5, new Generator(1)), /needs a float tensor, not i32/);
  });
});

/** Row-major host matrix product of [n, k] and [k, m]. */
function hostMatmul(a: number[], b: number[], n: number, k: number, m: number): number[] {
  const out = new Array<number>(n * m).fill(0);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      for (let p = 0; p < k; p++) out[i * m + j]! += a[i * k + p]! * b[p * m + j]!;
    }
  }
  return out;
}

/** x @ wᵀ + b on the host, for a [n, k] x and a [m, k] w. */
function hostLinear(x: number[], w: number[], b: number[], n: number, k: number, m: number) {
  const wt: number[] = [];
  for (let p = 0; p < k; p++) for (let j = 0; j < m; j++) wt.push(w[j * k + p]!);
  return hostMatmul(x, wt, n, k, m).map((v, i) => v + b[i % m]!);
}

describe('nn: MultiHeadAttention', () => {
  /** The attention of one batch element of `x` ([tokens, dim]) computed on the host. */
  async function hostAttention(layer: MultiHeadAttention, x: number[], tokens: number) {
    const { dim, heads, headDim } = layer;
    const named = layer.namedParameters();
    const project = async (name: string, input: number[]) =>
      hostLinear(
        input,
        await values(named.get(`${name}.weight`)!.value),
        await values(named.get(`${name}.bias`)!.value),
        tokens,
        dim,
        dim,
      );
    const q = await project('query', x);
    const k = await project('key', x);
    const v = await project('value', x);
    const merged = new Array<number>(tokens * dim).fill(0);
    for (let h = 0; h < heads; h++) {
      for (let i = 0; i < tokens; i++) {
        const scores: number[] = [];
        for (let j = 0; j < tokens; j++) {
          let s = 0;
          for (let d = 0; d < headDim; d++) {
            s += q[i * dim + h * headDim + d]! * k[j * dim + h * headDim + d]!;
          }
          scores.push(layer.causal && j > i ? -Infinity : s / Math.sqrt(headDim));
        }
        const max = Math.max(...scores);
        const exp = scores.map((s) => Math.exp(s - max));
        const total = exp.reduce((a, b) => a + b, 0);
        for (let j = 0; j < tokens; j++) {
          for (let d = 0; d < headDim; d++) {
            merged[i * dim + h * headDim + d]! += (exp[j]! / total) * v[j * dim + h * headDim + d]!;
          }
        }
      }
    }
    return project('out', merged);
  }

  for (const causal of [false, true]) {
    it(`matches host arithmetic${causal ? ', causally masked' : ''}`, async (t) => {
      using layer = new MultiHeadAttention(4, 2, { generator: new Generator(3), causal });
      using x = new Generator(4).normal([2, 3, 4]);
      const y = layer.forward(x);
      t.deepEqual(y.shape, [2, 3, 4]);
      const got = await values(y);
      const xs = await values(x);
      for (let batch = 0; batch < 2; batch++) {
        const want = await hostAttention(layer, xs.slice(batch * 12, batch * 12 + 12), 3);
        t.ok(near(got.slice(batch * 12, batch * 12 + 12), want, 1e-4), `batch ${batch}`);
      }
    });
  }

  it('cannot see later tokens when causal', async (t) => {
    using layer = new MultiHeadAttention(4, 2, { generator: new Generator(3), causal: true });
    using x = new Generator(5).normal([1, 3, 4]);
    using changed = x.slice([null, { start: 0, end: 2 }]);
    const tail = new Generator(6).normal([1, 1, 4]);
    const { concat } = await import('fino:tensor');
    const early = (await values(layer.forward(x))).slice(0, 8);
    const altered = (await values(layer.forward(concat([changed, tail], 1)))).slice(0, 8);
    t.deepEqual(altered, early);
  });

  it('passes gradcheck with respect to its input, in f64', async (t) => {
    for (const causal of [false, true]) {
      using layer = new MultiHeadAttention(4, 2, {
        generator: new Generator(3),
        causal,
        dtype: 'f64',
      });
      const result = await gradCheck((x) => layer.forward(x), [new Generator(4).normal([1, 3, 4])]);
      t.ok(result.ok, result.mismatches.join('\n'));
      t.ok(result.ops.includes('softmax') && result.ops.includes('matmul'));
      if (causal) t.ok(result.ops.includes('where'));
    }
  });

  it('refuses heads that do not divide the channels and a misshapen input', (t) => {
    const generator = new Generator(1);
    t.throws(
      () => new MultiHeadAttention(6, 4, { generator }),
      /6 channels do not divide into 4 heads/,
    );
    t.throws(() => new MultiHeadAttention(4, 0, { generator }), /do not divide into 0 heads/);
    using layer = new MultiHeadAttention(4, 2, { generator });
    t.throws(
      () => layer.forward(tensor([[1, 2, 3, 4]], { dtype: 'f32' })),
      /takes \[batch, tokens, 4\], not \[1, 4\]/,
    );
  });

  it('registers its projections and, with dropout, a Dropout', (t) => {
    using layer = new MultiHeadAttention(4, 2, {
      generator: new Generator(1),
      dropout: 0.1,
      bias: false,
    });
    t.deepEqual(
      [...layer.namedParameters().keys()],
      ['query.weight', 'key.weight', 'value.weight', 'out.weight'],
    );
  });
});

describe('nn: TransformerBlock and Sequential', () => {
  it('is the pre-norm composition of its children', async (t) => {
    using block = new TransformerBlock(4, 2, {
      generator: new Generator(7),
      causal: true,
      mlpRatio: 2,
    });
    t.deepEqual(block.namedParameters().get('fc1.weight')!.shape, [8, 4]);
    using x = new Generator(8).normal([2, 3, 4]);
    t.ok(block.namedParameters().has('attention.out.bias'));
    // Rebuilt from the same seed, layer by layer, in the block's draw order.
    const generator = new Generator(7);
    using norm1 = new LayerNorm(4);
    using attention = new MultiHeadAttention(4, 2, { generator, causal: true });
    using norm2 = new LayerNorm(4);
    using fc1 = new Linear(4, 8, { generator });
    using fc2 = new Linear(8, 4, { generator });
    const h = x.add(attention.forward(norm1.forward(x)));
    const want = h.add(fc2.forward(fc1.forward(norm2.forward(h)).gelu()));
    t.ok(near(await values(block.forward(x)), await values(want)));
    const result = await gradCheck(
      (input) =>
        new TransformerBlock(4, 2, { generator: new Generator(7), dtype: 'f64' }).forward(input),
      [new Generator(9).normal([1, 2, 4])],
    );
    t.ok(result.ok, result.mismatches.join('\n'));
  });

  it('refuses a bad mlpRatio', (t) => {
    for (const mlpRatio of [0, -1, Number.POSITIVE_INFINITY]) {
      t.throws(
        () => new TransformerBlock(4, 2, { generator: new Generator(1), mlpRatio }),
        /mlpRatio/,
      );
    }
  });

  it('Sequential applies its layers in order and names them by position', async (t) => {
    const generator = new Generator(1);
    const first = new Linear(2, 3, { generator });
    const second = new Linear(3, 1, { generator });
    using model = new Sequential(first, second);
    t.deepEqual(model.layers, [first, second]);
    t.deepEqual([...model.namedParameters().keys()], ['0.weight', '0.bias', '1.weight', '1.bias']);
    using x = tensor([[1, -1]], { dtype: 'f32' });
    t.deepEqual(await values(model.forward(x)), await values(second.forward(first.forward(x))));
    using empty = new Sequential();
    t.equal(empty.forward(x), x);
  });
});

describe('nn: losses', () => {
  it('crossEntropy is the mean negative log-softmax of each target class', async (t) => {
    using logits = tensor([
      [2, 1, 0.1],
      [0.5, 2.5, 0.3],
    ]);
    using targets = tensor([0, 2]);
    const rows = [
      [2, 1, 0.1],
      [0.5, 2.5, 0.3],
    ];
    const per = rows.map((row, r) => {
      const lse = Math.log(row.reduce((a, v) => a + Math.exp(v), 0));
      return lse - row[[0, 2][r]!]!;
    });
    t.ok(near([await crossEntropy(logits, targets).item()], [(per[0]! + per[1]!) / 2]));
    t.ok(
      near([await crossEntropy(logits, targets, { reduction: 'sum' }).item()], [per[0]! + per[1]!]),
    );
    t.ok(near(await values(crossEntropy(logits, targets, { reduction: 'none' })), per));
    t.ok(near([await nllLoss(logits.logSoftmax(), targets).item()], [(per[0]! + per[1]!) / 2]));
  });

  it('crossEntropy takes any leading batch shape and passes gradcheck', async (t) => {
    using logits = new Generator(1).normal([2, 3, 4]);
    using targets = tensor([
      [0, 3, 1],
      [2, 2, 0],
    ]);
    t.deepEqual(crossEntropy(logits, targets, { reduction: 'none' }).shape, [2, 3]);
    const result = await gradCheck((x, y) => crossEntropy(x, y), [logits, targets]);
    t.ok(result.ok, result.mismatches.join('\n'));
    t.ok(result.ops.includes('gather'));
  });

  it('mseLoss is the mean squared difference and passes gradcheck', async (t) => {
    using prediction = tensor([1, 2, 4], { dtype: 'f32' });
    using target = tensor([1, 0, 1], { dtype: 'f32' });
    t.ok(near([await mseLoss(prediction, target).item()], [13 / 3]));
    t.equal(await mseLoss(prediction, target, { reduction: 'sum' }).item(), 13);
    t.deepEqual(await values(mseLoss(prediction, target, { reduction: 'none' })), [0, 4, 9]);
    t.equal(
      await mseLoss(prediction, tensor(1, { dtype: 'f32' }), { reduction: 'sum' }).item(),
      10,
      'a broadcast target',
    );
    const result = await gradCheck((x, y) => mseLoss(x, y), [prediction, target]);
    t.ok(result.ok, result.mismatches.join('\n'));
  });

  it('refuses misshapen targets, float classes, integer scores, and an unknown reduction', (t) => {
    using logits = tensor([[0.5, 1.5]]);
    t.throws(
      () => crossEntropy(logits, tensor([0, 1])),
      /targets \[2\] must have the shape of the scores \[1, 2\] without its last axis/,
    );
    t.throws(() => crossEntropy(logits, tensor([0.5])), /class targets must be integers, not f32/);
    t.throws(() => crossEntropy(tensor([[1, 2]]), tensor([0])), /needs a float tensor, not i32/);
    t.throws(() => mseLoss(logits, tensor([[1, 2, 3]], { dtype: 'f32' })), /broadcast|target/);
    t.throws(
      () => mseLoss(logits, tensor([[[1], [2]]], { dtype: 'f32' })),
      /must broadcast to the prediction's \[1, 2\]/,
    );
    t.throws(
      () => crossEntropy(logits, tensor([0]), { reduction: 'max' as never }),
      /reduction must be/,
    );
  });

  it('surfaces an out-of-range class when the loss is realized', async (t) => {
    using logits = tensor([[0.5, 1.5]]);
    const loss = crossEntropy(logits, tensor([2]));
    await t.rejects(() => loss.item(), /out of range|outside/);
  });
});

describe('nn: initialisers', () => {
  it('computes fans as PyTorch does', (t) => {
    t.deepEqual(fans([8, 4]), { fanIn: 4, fanOut: 8 });
    t.deepEqual(fans([8, 4, 3, 3]), { fanIn: 36, fanOut: 72 });
    t.throws(() => fans([4]), /rank 2 or more, not \[4\]/);
  });

  it('scales each distribution by its fans and gain', async (t) => {
    const shape = [64, 128];
    const spread = async (x: Tensor) => {
      const v = await values(x);
      const mean = v.reduce((a, b) => a + b, 0) / v.length;
      return {
        max: Math.max(...v.map(Math.abs)),
        std: Math.sqrt(v.reduce((a, b) => a + (b - mean) ** 2, 0) / v.length),
      };
    };
    const generator = new Generator(1);
    const xu = await spread(xavierUniform(shape, generator));
    t.ok(xu.max <= Math.sqrt(6 / 192) && xu.max > 0.9 * Math.sqrt(6 / 192));
    const ku = await spread(kaimingUniform(shape, generator));
    t.ok(ku.max <= Math.sqrt(6 / 128) && ku.max > 0.9 * Math.sqrt(6 / 128));
    const kuLinear = await spread(kaimingUniform(shape, generator, { gain: 1 }));
    t.ok(kuLinear.max <= Math.sqrt(3 / 128));
    const xn = await spread(xavierNormal(shape, generator, { gain: 2 }));
    t.ok(Math.abs(xn.std / (2 * Math.sqrt(2 / 192)) - 1) < 0.05, `xavierNormal std ${xn.std}`);
    const kn = await spread(kaimingNormal(shape, generator));
    t.ok(Math.abs(kn.std / Math.sqrt(2 / 128) - 1) < 0.05, `kaimingNormal std ${kn.std}`);
  });

  it('places the result and draws deterministically', async (t) => {
    const a = kaimingNormal([3, 2], new Generator(4), { dtype: 'f64' });
    const b = kaimingNormal([3, 2], new Generator(4), { dtype: 'f64' });
    t.equal(a.dtype, 'f64');
    t.deepEqual(await a.bytes(), await b.bytes());
    t.notOk(a.requiresGrad);
  });

  it('refuses a bad gain', (t) => {
    for (const gain of [0, -1, Number.NaN]) {
      t.throws(
        () => xavierUniform([2, 2], new Generator(1), { gain }),
        /gain must be a finite number above 0/,
      );
    }
  });
});

describe('nn: review follow-ups', () => {
  it('crossEntropy stays finite for logits whose softmax underflows', async (t) => {
    using logits = tensor(
      [
        [1000, 0, -1000],
        [-1000, 0, 1000],
      ],
      { dtype: 'f32' },
    );
    const losses = await values(crossEntropy(logits, tensor([0, 0]), { reduction: 'none' }));
    t.ok(near(losses, [0, 2000]), `got ${losses}`);
  });

  it('refuses a dropout probability outside [0, 1) on attention and blocks', (t) => {
    const generator = new Generator(1);
    for (const dropout of [-0.1, 1, Number.NaN]) {
      t.throws(
        () => new MultiHeadAttention(4, 2, { generator, dropout }),
        /dropout probability must be in \[0, 1\)/,
      );
      t.throws(
        () => new TransformerBlock(4, 2, { generator, dropout }),
        /dropout probability must be in \[0, 1\)/,
      );
    }
  });

  it('refuses a normalisation epsilon that is negative or not finite', (t) => {
    for (const epsilon of [-1e-5, Number.NaN, Number.POSITIVE_INFINITY]) {
      t.throws(
        () => new LayerNorm(4, { epsilon }),
        /LayerNorm epsilon must be a finite number of at least 0/,
      );
      t.throws(
        () => new RMSNorm(4, { epsilon }),
        /RMSNorm epsilon must be a finite number of at least 0/,
      );
    }
    t.throws(
      () => new TransformerBlock(4, 2, { generator: new Generator(1), epsilon: -1 }),
      /epsilon/,
    );
  });

  it('applies bias to every linear layer of a block', (t) => {
    using block = new TransformerBlock(4, 2, { generator: new Generator(1), bias: false });
    t.deepEqual(
      [...block.namedParameters().keys()].filter((path) => path.endsWith('.bias')),
      ['norm1.bias', 'norm2.bias'],
    );
  });

  /** Every parameter gradient of `module` on `x` against `f64` central differences. */
  async function parameterGradCheck(module: Layer, x: Tensor): Promise<string[]> {
    const cotangent = new Generator(99).normal(noGrad(() => module.forward(x)).shape, {
      dtype: 'f64',
    });
    const objective = () => noGrad(() => module.forward(x).mul(cotangent).sum());
    module.zeroGrad();
    const loss = module.forward(x).mul(cotangent).sum();
    loss.backward();
    const named = [...module.namedParameters()];
    await realize(loss, ...named.map(([, parameter]) => parameter.grad!));
    const mismatches: string[] = [];
    const eps = 1e-6;
    for (const [path, parameter] of named) {
      const analytic = await values(parameter.grad!);
      const base = await values(parameter.value);
      const set = (data: number[]) => {
        parameter.value = tensor(Float64Array.from(data)).reshape(parameter.shape);
      };
      for (let i = 0; i < base.length; i++) {
        const bumped = [...base];
        bumped[i] = base[i]! + eps;
        set(bumped);
        const up = await objective().item();
        bumped[i] = base[i]! - eps;
        set(bumped);
        const down = await objective().item();
        const numeric = (up - down) / (2 * eps);
        if (!(Math.abs(analytic[i]! - numeric) <= 1e-5 + 1e-3 * Math.abs(numeric))) {
          mismatches.push(`${path}[${i}]: ${analytic[i]} against ${numeric}`);
        }
      }
      set(base);
    }
    return mismatches;
  }

  it('MultiHeadAttention passes gradcheck with respect to every parameter, in f64', async (t) => {
    for (const causal of [false, true]) {
      using layer = new MultiHeadAttention(4, 2, {
        generator: new Generator(3),
        causal,
        dtype: 'f64',
      });
      using x = new Generator(4).normal([1, 3, 4], { dtype: 'f64' });
      t.deepEqual(await parameterGradCheck(layer, x), [], causal ? 'causal' : 'full');
    }
  });

  it('TransformerBlock passes gradcheck with respect to every parameter, in f64', async (t) => {
    using block = new TransformerBlock(4, 2, {
      generator: new Generator(7),
      causal: true,
      mlpRatio: 1,
      dtype: 'f64',
    });
    using x = new Generator(8).normal([1, 2, 4], { dtype: 'f64' });
    t.deepEqual(await parameterGradCheck(block, x), []);
  });
});
