/**
 * Every gradient rule against `f64` central finite differences, including
 * broadcasting, weak scalars, ties, zeros in products, and 1-D matrix
 * operands; a coverage gate derived from the operations the checked cases
 * actually recorded; and the checker catching a deliberately wrong rule.
 */
import { describe, it } from 'fino:test/test';
import { concat, matmul, tensor, where, type Tensor } from 'fino:tensor';
import { defineGrad, gradOps } from 'internal:tensor/autograd';
import type { DeviceArray } from 'internal:tensor/array';
import { defineOp } from 'internal:tensor/graph';
import { gradCheck, type GradCheckOptions, type GradCheckResult } from 'internal:tensor/gradcheck';
import { compose } from 'internal:tensor/tensor';

type Values = number | readonly Values[];

/** An `f32` input; gradCheck copies it to `f64`. */
const f = (values: Values) => tensor(values as never, { dtype: 'f32' });
/** An `i32` index, held constant. */
const index = (values: Values) => tensor(values as never, { dtype: 'i32' });

interface Case {
  name: string;
  inputs: () => Tensor[];
  fn: (...inputs: Tensor[]) => Tensor;
  options?: GradCheckOptions;
}

const x23 = () =>
  f([
    [0.3, -1.2, 0.7],
    [1.6, -0.4, 2.1],
  ]);
const positive23 = () =>
  f([
    [0.3, 1.2, 0.7],
    [1.6, 0.4, 2.1],
  ]);

const CASES: Case[] = [
  {
    name: 'neg, abs, relu away from 0',
    inputs: () => [x23()],
    fn: (x) => x!.neg().add(x!.abs().mul(x!.relu())),
  },
  { name: 'exp and log', inputs: () => [positive23()], fn: (x) => x!.exp().add(x!.log()) },
  {
    name: 'sqrt and rsqrt',
    inputs: () => [positive23()],
    fn: (x) => x!.sqrt().mul(x!.rsqrt().add(1)),
  },
  {
    name: 'sin, cos, tanh',
    inputs: () => [x23()],
    fn: (x) => x!.sin().mul(x!.cos()).add(x!.tanh()),
  },
  {
    name: 'floor, ceil, round have zero gradient away from steps',
    inputs: () => [x23()],
    fn: (x) => x!.floor().add(x!.ceil()).add(x!.round()).add(x!.mul(0.5)),
  },
  { name: 'sigmoid and silu', inputs: () => [x23()], fn: (x) => x!.sigmoid().add(x!.silu()) },
  { name: 'erf', inputs: () => [x23()], fn: (x) => x!.erf() },
  { name: 'gelu and geluTanh', inputs: () => [x23()], fn: (x) => x!.gelu().mul(x!.geluTanh()) },
  {
    name: 'add and sub, broadcast both ways',
    inputs: () => [x23(), f([[0.5], [-2]]), f([1.5, 0.25, -1])],
    fn: (a, b, c) => a!.add(b!).sub(c!).sub(b!.mul(c!)),
  },
  {
    name: 'mul and div with tensors and weak scalars',
    inputs: () => [x23(), f([1.5, -0.75, 2.5])],
    fn: (a, b) => a!.mul(b!).div(b!.add(3)).mul(2).div(4),
  },
  {
    name: 'pow with a tensor base and exponent',
    inputs: () => [positive23(), f([0.5, 2, -1.5])],
    fn: (a, b) => a!.pow(b!),
  },
  {
    name: 'pow with a weak exponent, on negative bases too',
    inputs: () => [x23()],
    fn: (a) => a!.pow(3).add(a!.pow(2)),
  },
  {
    name: 'pow with a weak base',
    inputs: () => [x23()],
    fn: (b) => compose('pow', [2, b!]),
  },
  {
    name: 'maximum and minimum, with ties sharing the gradient',
    inputs: () => [f([1, -2, 3, 0.5]), f([1, 2, -3, 0.5])],
    fn: (a, b) => a!.maximum(b!).mul(3).add(a!.minimum(b!)),
  },
  {
    name: 'maximum and minimum against weak scalars',
    inputs: () => [f([1, -2, 3, 0.5])],
    fn: (a) => compose('maximum', [0.5, a!]).add(a!.minimum(1)),
  },
  {
    name: 'where with tensors on both sides',
    inputs: () => [x23(), positive23()],
    fn: (a, b) => where(a!.gt(0), a!.mul(b!), b!.exp()),
  },
  {
    // Rounding to f32 moves a value by far more than the default step, so
    // the difference quotient needs a wide one; the product is quadratic,
    // which a central difference measures exactly at any step.
    name: 'cast between floats',
    inputs: () => [x23()],
    fn: (x) => x!.cast('f32').mul(x!),
    options: { eps: 1e-2 },
  },
  {
    name: 'sum and mean over some, all, and kept axes',
    inputs: () => [x23()],
    fn: (x) =>
      x!
        .mul(x!)
        .sum({ axes: 1 })
        .add(x!.mean({ axes: 0, keep: true }).sum())
        .add(x!.sum().mul(x!.mean()).reshape([1])),
  },
  {
    name: 'prod without zeros',
    inputs: () => [x23()],
    fn: (x) => x!.prod({ axes: 1 }).add(x!.prod({ axes: 0, keep: true }).sum()),
  },
  {
    name: 'prod with one zero in a line',
    inputs: () => [
      f([
        [0.5, 0, 2],
        [1.5, -1, 3],
      ]),
    ],
    fn: (x) => x!.prod({ axes: 1 }),
  },
  {
    name: 'prod with two zeros in a line',
    inputs: () => [
      f([
        [0, 0, 2],
        [1.5, 0, 3],
      ]),
    ],
    fn: (x) => x!.prod({ axes: 1 }),
  },
  {
    name: 'max and min, with ties sharing the gradient',
    inputs: () => [
      f([
        [2, 0.5, 2],
        [-1, -3, 0.25],
      ]),
    ],
    fn: (x) => x!.max({ axes: 1 }).add(x!.min({ axes: 1, keep: true }).reshape([2])),
  },
  {
    name: 'softmax and logSoftmax along either axis',
    inputs: () => [x23()],
    fn: (x) => x!.softmax().add(x!.logSoftmax(0)),
  },
  {
    name: 'layerNorm with weight and bias, along the last axis',
    inputs: () => [x23(), f([0.5, 2, -1]), f([0.1, 0.2, 0.3])],
    fn: (x, w, b) => x!.layerNorm({ weight: w!, bias: b! }),
  },
  {
    name: 'layerNorm along the first axis, plain',
    inputs: () => [x23()],
    fn: (x) => x!.layerNorm({ axis: 0 }),
  },
  {
    name: 'layerNorm with only a bias, on a vector',
    inputs: () => [f([0.3, -1.2, 0.7, 2]), f([1, 2, 3, 4])],
    fn: (x, b) => x!.layerNorm({ bias: b! }),
  },
  {
    name: 'rmsNorm with a weight, along the first axis',
    inputs: () => [x23(), f([1.5, -0.5])],
    fn: (x, w) => x!.rmsNorm({ axis: 0, weight: w! }),
  },
  {
    name: 'rmsNorm with weight and bias, on a 3-D tensor',
    inputs: () => [
      f([
        [
          [0.3, -1.2],
          [0.7, 1.1],
        ],
        [
          [1.6, -0.4],
          [2.1, 0.2],
        ],
      ]),
      f([0.5, 2]),
      f([0.1, -0.1]),
    ],
    fn: (x, w, b) => x!.rmsNorm({ axis: 1, weight: w!, bias: b! }),
  },
  {
    name: 'permute, transpose, reshape, expand',
    inputs: () => [x23(), f([[0.5], [1.5]])],
    fn: (x, c) =>
      x!
        .permute([1, 0])
        .reshape([2, 3])
        .mul(c!.expand([2, 3]))
        .add(x!.reshape([3, 2]).transpose()),
  },
  {
    name: 'slice with steps, negative steps, and a whole axis',
    inputs: () => [
      f([
        [0.3, -1.2, 0.7, 1],
        [1.6, -0.4, 2.1, -2],
        [0.9, 0.1, -0.6, 3],
      ]),
    ],
    fn: (x) =>
      x!
        .slice([{ start: 1 }, { step: 2 }])
        .mul(x!.slice([{ end: 2 }, { start: 3, step: -2 }]))
        .add(
          x!
            .slice([null, { start: 1, end: 3 }])
            .sum({ axes: 0 })
            .sum(),
        ),
  },
  {
    name: 'concat along either axis',
    inputs: () => [x23(), f([[0.5], [1.5]]), f([[1, 2, 3, 4]])],
    fn: (a, b, c) => concat([concat([a!, b!], 1), c!], 0).mul(concat([a!, b!.mul(2)], 1).sum()),
  },
  {
    name: 'indexSelect with repeats, and gather',
    inputs: () => [x23()],
    fn: (x) =>
      x!
        .indexSelect(1, index([2, 0, 2]))
        .add(x!.gather(0, index([[1, 0, 1]])).mul(x!.indexSelect(0, index([1])))),
  },
  {
    name: 'scatterAdd into and from tensors that require gradients',
    inputs: () => [
      x23(),
      f([
        [1.5, -2],
        [0.5, 3],
      ]),
    ],
    fn: (x, src) => x!.scatterAdd(1, index([2, 2]), src!).mul(x!),
  },
  {
    name: 'scatterAddAt into and from tensors that require gradients',
    inputs: () => [x23(), f([[1.5, -2, 0.5]])],
    fn: (x, src) => x!.scatterAddAt(0, index([[1, 1, 0]]), src!).mul(x!),
  },
  {
    name: 'matmul of matrices with broadcast batches',
    inputs: () => [
      f([
        [
          [0.3, -1.2, 0.7],
          [1.6, -0.4, 2.1],
        ],
        [
          [1, 0.5, -0.5],
          [0.2, 0.4, 0.6],
        ],
      ]),
      f([
        [0.5, 1],
        [-1, 2],
        [0.25, -0.75],
      ]),
    ],
    fn: (a, b) => matmul(a!, b!),
  },
  {
    name: 'matmul with a 1-D operand on either side, and both',
    inputs: () => [f([0.5, -1, 2]), x23()],
    fn: (v, m) => matmul(v!, m!.transpose()).sum().add(matmul(m!, v!).sum()).add(matmul(v!, v!)),
  },
];

describe('gradcheck: every rule against finite differences', () => {
  const results: GradCheckResult[] = [];
  for (const c of CASES) {
    it(c.name, async (t) => {
      const result = await gradCheck(c.fn, c.inputs(), c.options);
      results.push(result);
      t.ok(result.ok, result.mismatches.slice(0, 5).join('\n'));
    });
  }

  it('checked every operation that has a gradient rule', (t) => {
    t.equal(results.length, CASES.length, 'every case ran');
    const covered = new Set(results.flatMap((result) => result.ops));
    const missing = gradOps().filter((op) => !op.startsWith('test.') && !covered.has(op));
    t.deepEqual(missing, []);
  });
});

// An identity whose registered rule is deliberately wrong.
defineOp('test.gradWrong', {
  infer: (operands) => operands[0] as never,
  run: (node, operands) => (operands[0] as DeviceArray).reshape(node.shape),
});
defineGrad('test.gradWrong', ({ g }) => [g.mul(2)]);

describe('gradcheck: the checker', () => {
  it('catches a wrong rule, naming the input and element', async (t) => {
    const result = await gradCheck((x) => compose('test.gradWrong', [x!]).exp(), [f([0.5, 1])]);
    t.notOk(result.ok);
    t.deepEqual(result.ops, ['exp', 'test.gradWrong']);
    t.equal(result.mismatches.length, 2);
    t.match(result.mismatches[0]!, /^input 0 \[2\] element 0: analytic -?[\d.]+, numeric -?[\d.]+/);
  });

  it('refuses a result that is not a float or does not depend on an input', async (t) => {
    await t.rejects(
      () => gradCheck((x) => x!.gt(0), [f([1])]),
      /gradCheck needs a float result, not bool/,
    );
    await t.rejects(
      () => gradCheck((_x, i) => i!.cast('f32'), [f([1]), index([1])]),
      /the result does not depend on any float input/,
    );
  });

  it('holds integer inputs constant and gives an unused float input zero', async (t) => {
    const result = await gradCheck(
      (x, _unused, i) => x!.indexSelect(0, i!),
      [f([1, 2, 3]), f([4]), index([2, 2])],
    );
    t.ok(result.ok, result.mismatches.join('\n'));
    t.deepEqual(result.ops, ['indexSelect']);
  });
});
