/**
 * internal:tensor/grads — reverse-mode differentiation over the lazy graph.
 *
 * Composing a tensor from operands that require gradients records the
 * operation and its operands on the result. {@link backward} walks that
 * record from a result to its leaves and composes each operand's cotangent
 * from the result's with the operation's rule, using ordinary operations,
 * so the gradients are lazy tensors realized like any others, best in the
 * same `realize` as the loss so the forward work is shared rather than
 * recomputed.
 *
 * Each rule may return a cotangent in the result's broadcast shape and in
 * the dtype it computed in. {@link backward} sums it over the axes
 * broadcasting stretched and casts it to the operand's dtype, once for every
 * rule, which is where a broadcasting gradient bug would otherwise hide.
 *
 * Gradients are first order: the backward pass composes without recording,
 * so it cannot itself be differentiated.
 *
 * @internal
 */
import { defineGrad, gradRule, noGrad, type GradContext } from 'internal:tensor/autograd';
import { autocast } from 'internal:tensor/autocast';
import { arange, full, zeros } from 'internal:tensor/create';
import { broadcastReduceAxes, formatShape, numel } from 'internal:tensor/shape';
import { Tensor, type BackwardOptions } from 'internal:tensor/tensor';

/**
 * Compose the gradient of `root` with respect to every leaf it was composed
 * from that requires gradients, and add it to each leaf's `grad`.
 */
export function backward(
  root: Tensor,
  gradient: Tensor | undefined,
  options: BackwardOptions = {},
): void {
  Tensor.check(root);
  if (!root.requiresGrad) {
    throw new Error('backward() needs a tensor that requires gradients');
  }
  if (gradient === undefined && root.size !== 1) {
    throw new RangeError(
      `backward() of ${formatShape(root.shape)} needs a gradient of that shape; only a one-element tensor is seeded with 1`,
    );
  }
  if (
    gradient !== undefined &&
    (formatShape(gradient.shape) !== formatShape(root.shape) || gradient.dtype !== root.dtype)
  ) {
    throw new TypeError(
      `backward() of ${formatShape(root.shape)} ${root.dtype} needs a gradient of that shape and dtype, not ${formatShape(gradient.shape)} ${gradient.dtype}`,
    );
  }
  const order = topologicalOrder(root);
  // Each rule composes in the dtypes its forward operation saw.
  autocast(null, () =>
    noGrad(() => {
      const cotangents = new Map<Tensor, Tensor>();
      cotangents.set(root, gradient ?? like(root, 1));
      for (let i = order.length - 1; i >= 0; i--) {
        const tensor = order[i]!;
        const g = cotangents.get(tensor);
        cotangents.delete(tensor);
        const edge = Tensor.edge(tensor);
        if (edge === null) {
          if (g !== undefined) Tensor.accumulate(tensor, g);
          continue;
        }
        if (g === undefined) continue;
        const needs = edge.inputs.map((input) => input instanceof Tensor && input.requiresGrad);
        const grads = gradRule(edge.op)!({
          g,
          inputs: edge.inputs.map((input) =>
            input instanceof Tensor ? Tensor.borrow(input) : input,
          ),
          output: Tensor.borrow(tensor),
          attrs: edge.attrs,
          needs,
        });
        edge.inputs.forEach((input, k) => {
          const grad = grads[k];
          if (!needs[k] || grad === null || grad === undefined) return;
          const fitted = fit(grad, input as Tensor);
          const previous = cotangents.get(input as Tensor);
          cotangents.set(input as Tensor, previous === undefined ? fitted : previous.add(fitted));
        });
      }
    }),
  );
  if (!options.retainGraph) {
    for (const tensor of order) {
      const edge = Tensor.edge(tensor);
      if (edge === null) continue;
      edge.consumed = true;
      // Nothing can use the operands now, so let the graph behind them go.
      edge.inputs = [];
    }
  }
}

/**
 * Every tensor `root` was composed from through recorded edges, each after
 * the tensors it was composed from. Iterative, so a long chain cannot
 * overflow the stack.
 */
function topologicalOrder(root: Tensor): Tensor[] {
  const order: Tensor[] = [];
  const seen = new Set<Tensor>([root]);
  const stack: { tensor: Tensor; next: number }[] = [{ tensor: root, next: 0 }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    const edge = Tensor.edge(frame.tensor);
    if (edge?.consumed) {
      throw new Error(
        `the gradient record through ${edge.op} was consumed by an earlier backward(); pass { retainGraph: true } to run backward more than once`,
      );
    }
    const inputs = edge?.inputs ?? [];
    if (frame.next < inputs.length) {
      const input = inputs[frame.next++]!;
      if (input instanceof Tensor && input.requiresGrad && !seen.has(input)) {
        seen.add(input);
        stack.push({ tensor: input, next: 0 });
      }
      continue;
    }
    stack.pop();
    order.push(frame.tensor);
  }
  return order;
}

/** `grad` summed back over the axes `input` was broadcast along, in `input`'s shape and dtype. */
function fit(grad: Tensor, input: Tensor): Tensor {
  let out = grad;
  if (formatShape(out.shape) !== formatShape(input.shape)) {
    const axes = broadcastReduceAxes(input.shape, out.shape);
    if (axes.length > 0) out = out.sum({ axes, keep: true });
    out = out.reshape(input.shape);
  }
  return out.dtype === input.dtype ? out : out.cast(input.dtype);
}

// -- Rule helpers ---------------------------------------------------------

/** A tensor operand of a rule, which only a tensor that needs a cotangent can be. */
const tensorAt = (context: GradContext, index: number) => context.inputs[index] as Tensor;
/** An operand that may be a weak scalar. */
const operandAt = (context: GradContext, index: number) => context.inputs[index]!;

/** `g` with each reduced axis put back as size 1, so it broadcasts against the input. */
function unreduce(g: Tensor, attrs: GradContext['attrs'], inputShape: readonly number[]): Tensor {
  if (attrs.keep === true) return g;
  const axes = new Set(attrs.axes as number[]);
  return g.reshape(inputShape.map((size, axis) => (axes.has(axis) ? 1 : size)));
}

/** `shape` with every axis but `axis` made size 1. */
function along(rank: number, axis: number, size: number): number[] {
  return Array.from({ length: rank }, (_, k) => (k === axis ? size : 1));
}

/** Every axis of a rank-`rank` tensor except `axis`. */
function allBut(rank: number, axis: number): number[] {
  return Array.from({ length: rank }, (_, k) => k).filter((k) => k !== axis);
}

/**
 * A tensor shaped like `t` filled with `value`. Not `t.mul(0).add(value)`,
 * which is NaN wherever `t` is infinite.
 */
function like(t: Tensor, value: number | boolean, dtype = t.dtype): Tensor {
  return full(t.shape, value, { dtype, device: t.device });
}

/** `g` where `condition` holds and 0 elsewhere. */
const only = (g: Tensor, condition: Tensor) => g.where(condition, 0);

const SQRT_2 = Math.SQRT2;
const TWO_OVER_SQRT_PI = 2 / Math.sqrt(Math.PI);
const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);
const GELU_TANH_SCALE = Math.sqrt(2 / Math.PI);
const GELU_TANH_CUBIC = 0.044715;

// -- Elementwise ----------------------------------------------------------

const unaryRules: Record<string, (g: Tensor, x: Tensor, y: Tensor) => Tensor> = {
  neg: (g) => g.neg(),
  abs: (g, x) => g.where(x.gt(0), only(g.neg(), x.lt(0))),
  relu: (g, x) => only(g, x.gt(0)),
  exp: (g, _, y) => g.mul(y),
  log: (g, x) => g.div(x),
  sqrt: (g, _, y) => g.div(y.mul(2)),
  rsqrt: (g, _, y) => g.mul(y.pow(3)).mul(-0.5),
  sin: (g, x) => g.mul(x.cos()),
  cos: (g, x) => g.mul(x.sin()).neg(),
  tanh: (g, _, y) => g.mul(y.mul(y).neg().add(1)),
  // Piecewise constant: zero wherever the derivative exists.
  floor: (g) => like(g, 0),
  ceil: (g) => like(g, 0),
  round: (g) => like(g, 0),
  sigmoid: (g, _, y) => g.mul(y.mul(y.neg().add(1))),
  silu: (g, x) => {
    const s = x.sigmoid();
    return g.mul(s.mul(x.mul(s.neg().add(1)).add(1)));
  },
  erf: (g, x) => g.mul(x.mul(x).neg().exp().mul(TWO_OVER_SQRT_PI)),
  gelu: (g, x) => {
    const cdf = x.div(SQRT_2).erf().add(1).mul(0.5);
    const pdf = x.mul(x).mul(-0.5).exp().mul(INV_SQRT_2PI);
    return g.mul(cdf.add(x.mul(pdf)));
  },
  geluTanh: (g, x) => {
    const x2 = x.mul(x);
    const t = x.add(x2.mul(x).mul(GELU_TANH_CUBIC)).mul(GELU_TANH_SCALE).tanh();
    const inner = x2
      .mul(3 * GELU_TANH_CUBIC)
      .add(1)
      .mul(GELU_TANH_SCALE);
    const slope = x.mul(t.mul(t).neg().add(1)).mul(inner);
    return g.mul(t.add(1).add(slope).mul(0.5));
  },
};
for (const [op, rule] of Object.entries(unaryRules)) {
  defineGrad(op, (c) => [rule(c.g, tensorAt(c, 0), c.output)]);
}

defineGrad('add', ({ g }) => [g, g]);
defineGrad('sub', ({ g }) => [g, g.neg()]);
defineGrad('mul', (c) => [c.g.mul(operandAt(c, 1)), c.g.mul(operandAt(c, 0))]);
defineGrad('div', (c) => {
  const b = operandAt(c, 1);
  return [c.g.div(b), c.needs[1] ? c.g.mul(c.output).div(b).neg() : null];
});
defineGrad('pow', (c) => {
  const a = operandAt(c, 0);
  const b = operandAt(c, 1);
  const da = c.needs[0]
    ? c.g.mul(b).mul((a as Tensor).pow(typeof b === 'number' ? b - 1 : b.sub(1)))
    : null;
  // d(a^b)/db = a^b ln a, defined for a positive base; elsewhere it is taken as 0.
  const db = c.needs[1]
    ? only(
        c.g.mul(c.output).mul(typeof a === 'number' ? Math.log(a) : a.log()),
        positive(a, c.output),
      )
    : null;
  return [da, db];
});
/** Where the base `a` is positive, as a mask in the result's shape. */
function positive(a: Tensor | number, output: Tensor): Tensor {
  return typeof a === 'number' ? like(output, a > 0, 'bool') : a.gt(0);
}
// Ties share the gradient equally, as each side is equally the extreme.
for (const [op, wins] of [
  ['maximum', 'gt'],
  ['minimum', 'lt'],
] as const) {
  defineGrad(op, (c) => {
    const a = operandAt(c, 0);
    const b = operandAt(c, 1);
    const left = typeof a === 'number' ? like(c.output, a) : a;
    const half = c.g.mul(0.5);
    return [
      c.g.where(left[wins](b), only(half, left.eq(b))),
      c.g.where(left[wins === 'gt' ? 'lt' : 'gt'](b), only(half, left.eq(b))),
    ];
  });
}
defineGrad('where', (c) => {
  const condition = tensorAt(c, 0);
  return [null, only(c.g, condition), only(c.g, condition.logicalNot())];
});
defineGrad('cast', ({ g }) => [g]);

// -- Reductions -------------------------------------------------------------

defineGrad('sum', (c) => {
  const x = tensorAt(c, 0);
  return [unreduce(c.g, c.attrs, x.shape).expand(x.shape)];
});
defineGrad('mean', (c) => {
  const x = tensorAt(c, 0);
  const count = numel((c.attrs.axes as number[]).map((axis) => x.shape[axis]!));
  return [unreduce(c.g, c.attrs, x.shape).div(count).expand(x.shape)];
});
defineGrad('prod', (c) => {
  const x = tensorAt(c, 0);
  const axes = c.attrs.axes as number[];
  const g = unreduce(c.g, c.attrs, x.shape);
  const y = unreduce(c.output, c.attrs, x.shape);
  // y / x for each element is the product of the others, unless x is 0.
  // With exactly one zero in a line, that zero's cotangent is the product
  // of the rest; with more, every cotangent is 0.
  const zero = x.eq(0);
  const others = x.where(zero.logicalNot(), 1).prod({ axes, keep: true });
  const lone = zero.cast('i32').sum({ axes, keep: true }).eq(1);
  return [g.mul(only(others, lone).where(zero, y.div(x)))];
});
for (const op of ['max', 'min'] as const) {
  defineGrad(op, (c) => {
    const x = tensorAt(c, 0);
    const axes = c.attrs.axes as number[];
    const hit = x.eq(unreduce(c.output, c.attrs, x.shape));
    // Ties share the gradient equally.
    const count = hit.cast(c.g.dtype).sum({ axes, keep: true });
    return [only(unreduce(c.g, c.attrs, x.shape).div(count), hit)];
  });
}

// -- Whole lines --------------------------------------------------------------

defineGrad('softmax', (c) => {
  const axis = c.attrs.axis as number;
  const gy = c.g.mul(c.output);
  return [gy.sub(c.output.mul(gy.sum({ axes: axis, keep: true })))];
});
defineGrad('logSoftmax', (c) => {
  const axis = c.attrs.axis as number;
  return [c.g.sub(c.output.exp().mul(c.g.sum({ axes: axis, keep: true })))];
});
for (const op of ['layerNorm', 'rmsNorm'] as const) {
  defineGrad(op, (c) => {
    const x = tensorAt(c, 0);
    const axis = c.attrs.axis as number;
    const epsilon = c.attrs.epsilon as number;
    const extent = x.shape[axis]!;
    const lines = { axes: axis, keep: true };
    const weight = c.attrs.weight === true ? tensorAt(c, 1) : null;
    const centred = op === 'layerNorm' ? x.sub(x.mean(lines)) : x;
    const rstd = centred.mul(centred).mean(lines).add(epsilon).rsqrt();
    const normal = centred.mul(rstd);
    const dNormal = weight ? c.g.mul(weight.reshape(along(x.rank, axis, extent))) : c.g;
    let dx = dNormal.sub(normal.mul(dNormal.mul(normal).mean(lines)));
    if (op === 'layerNorm') dx = dx.sub(dNormal.mean(lines));
    const grads: (Tensor | null)[] = [dx.mul(rstd)];
    const across = allBut(x.rank, axis);
    const perPosition = (t: Tensor) =>
      (across.length > 0 ? t.sum({ axes: across }) : t).reshape([extent]);
    if (weight) grads.push(c.needs[1] ? perPosition(c.g.mul(normal)) : null);
    if (c.attrs.bias === true) grads.push(c.needs[grads.length] ? perPosition(c.g) : null);
    return grads;
  });
}

// -- Movement and indexing ------------------------------------------------------

defineGrad('permute', (c) => {
  const order = c.attrs.order as number[];
  const inverse: number[] = [];
  order.forEach((axis, k) => (inverse[axis] = k));
  return [c.g.permute(inverse)];
});
defineGrad('reshape', (c) => [c.g.reshape(tensorAt(c, 0).shape)]);
// Broadcasting the result back is fit's job.
defineGrad('expand', ({ g }) => [g]);
defineGrad('slice', (c) => {
  const x = tensorAt(c, 0);
  const slices = c.attrs.slices as [number, number, number][];
  let g = c.g;
  slices.forEach(([start, step, size], axis) => {
    const full = x.shape[axis]!;
    if (start === 0 && step === 1 && size === full) return;
    // Put this axis's slice back in place among zeros, one axis at a time.
    const shape = g.shape.map((extent, k) => (k === axis ? full : extent));
    const positions = arange(start, start + step * size, step, { device: g.device, dtype: 'i32' });
    g = zeros(shape, { dtype: g.dtype, device: g.device }).scatterAdd(axis, positions, g);
  });
  return [g];
});
defineGrad('concat', (c) => {
  const axis = c.attrs.axis as number;
  let offset = 0;
  return c.inputs.map((input, k) => {
    const size = (input as Tensor).shape[axis]!;
    const start = offset;
    offset += size;
    if (!c.needs[k]) return null;
    return c.g.slice(c.g.shape.map((_, a) => (a === axis ? { start, end: start + size } : null)));
  });
});
defineGrad('indexSelect', (c) => {
  const x = tensorAt(c, 0);
  const axis = c.attrs.axis as number;
  return [
    zeros(x.shape, { dtype: c.g.dtype, device: x.device }).scatterAdd(axis, tensorAt(c, 1), c.g),
    null,
  ];
});
defineGrad('gather', (c) => {
  const x = tensorAt(c, 0);
  const axis = c.attrs.axis as number;
  return [
    zeros(x.shape, { dtype: c.g.dtype, device: x.device }).scatterAddAt(axis, tensorAt(c, 1), c.g),
    null,
  ];
});
defineGrad('scatterAdd', (c) => [
  c.g,
  null,
  c.needs[2] ? c.g.indexSelect(c.attrs.axis as number, tensorAt(c, 1)) : null,
]);
defineGrad('scatterAddAt', (c) => [
  c.g,
  null,
  c.needs[2] ? c.g.gather(c.attrs.axis as number, tensorAt(c, 1)) : null,
]);

// -- Matrix products ------------------------------------------------------------

defineGrad('matmul', (c) => {
  const a = tensorAt(c, 0);
  const b = tensorAt(c, 1);
  // Restore the axes a 1-D operand dropped, so both products are of matrices.
  const left = a.rank === 1 ? a.reshape([1, a.shape[0]!]) : a;
  const right = b.rank === 1 ? b.reshape([b.shape[0]!, 1]) : b;
  let g = c.g;
  if (a.rank === 1 && b.rank === 1) g = g.reshape([1, 1]);
  else if (a.rank === 1) g = g.reshape([...g.shape.slice(0, -1), 1, g.shape.at(-1)!]);
  else if (b.rank === 1) g = g.reshape([...g.shape, 1]);
  let da = c.needs[0] ? g.matmul(right.transpose()) : null;
  let db = c.needs[1] ? left.transpose().matmul(g) : null;
  // A 1-D operand's restored axis goes again before fit sums any batch axes.
  if (da && a.rank === 1) da = da.reshape([...da.shape.slice(0, -2), da.shape.at(-1)!]);
  if (db && b.rank === 1) db = db.reshape(db.shape.slice(0, -1));
  return [da, db];
});
