/**
 * internal:tensor/movement — operations that rearrange elements rather than
 * compute new ones.
 *
 * `permute`, `transpose`, `slice`, and `expand` are views: when realized,
 * each is a new handle on its operand's storage with other strides or
 * another offset, so it launches nothing. `reshape` is a view of contiguous
 * storage and a copy otherwise. `concat` copies each operand into its place
 * in a new array. The four indexed operations move elements along one axis
 * by an `i32` index tensor, in the pairs the design names: `indexSelect`
 * takes whole slices and `scatterAdd` is its adjoint; `gather` takes one
 * element per position and `scatterAddAt` is its adjoint. An index out of
 * range is found only by reading it, so it fails when the work is realized.
 *
 * @internal
 */
import { produce, type DeviceArray } from 'internal:tensor/array';
import { INDEX_DTYPE } from 'internal:tensor/dtype';
import { INDEX_OPS } from 'internal:tensor/ops';
import {
  broadcastStrides,
  checkPermutation,
  concatShape,
  expandShape,
  formatShape,
  normalizeAxis,
  permuteShape,
  resolveReshape,
  resolveSlices,
  transposeOrder,
  type SliceSpec,
} from 'internal:tensor/shape';
import { defineOp, type Meta, type Node } from 'internal:tensor/graph';
import { compose, type Tensor } from 'internal:tensor/tensor';

/** `x` with its axes reordered so that result axis `i` is input axis `order[i]`. A view. */
export function permute(x: Tensor, order: readonly number[]): Tensor {
  return compose('permute', [x], { order: [...order] });
}

/** `x` with axes `a` and `b` swapped. A view. */
export function transpose(x: Tensor, a = -2, b = -1): Tensor {
  return permute(x, transposeOrder(x.rank, a, b));
}

/**
 * Part of `x`, sliced per axis as Python slices: negative bounds count from
 * the end, out-of-range bounds clamp, and a negative step walks backwards.
 * Axes past the end of `specs`, or given `null`, are kept whole. A view.
 */
export function slice(x: Tensor, specs: readonly (SliceSpec | null | undefined)[]): Tensor {
  return compose('slice', [x], { specs: Array.from(specs, (spec) => spec ?? null) });
}

/**
 * `x` broadcast to `shape`: size-1 axes stretch, leading axes may be added,
 * and a `-1` keeps the corresponding size. A view; every stretched position
 * reads the same element.
 */
export function expand(x: Tensor, shape: readonly number[]): Tensor {
  return compose('expand', [x], { shape: [...shape] });
}

/**
 * `x` in `shape`, which may hold one `-1` for the size the rest leave. A
 * view of contiguous storage; otherwise the elements are copied first.
 */
export function reshape(x: Tensor, shape: readonly number[]): Tensor {
  return compose('reshape', [x], { shape: [...shape] });
}

/** `tensors` joined along `axis`, which they must all share a dtype and every other size with. */
export function concat(tensors: readonly Tensor[], axis = 0): Tensor {
  if (tensors.length === 0) throw new RangeError('concat needs at least one tensor');
  return compose('concat', tensors, { axis });
}

/**
 * Whole slices of `x` along `axis` at the positions `index` lists. The axis
 * takes `index`'s shape, so an embedding lookup is
 * `indexSelect(table, 0, tokens)`.
 */
export function indexSelect(x: Tensor, axis: number, index: Tensor): Tensor {
  return compose('indexSelect', [x, index], { axis });
}

/**
 * One element of `x` per position of `index`, which has `x`'s shape except
 * along `axis`: `out[..., i, ...] = x[..., index[..., i, ...], ...]`.
 */
export function gather(x: Tensor, axis: number, index: Tensor): Tensor {
  return compose('gather', [x, index], { axis });
}

/**
 * `x` with the slices of `src` added at the positions `index` lists along
 * `axis`; repeated positions sum. `src` has `x`'s shape with the axis
 * replaced by `index`'s shape. The adjoint of {@link indexSelect}.
 */
export function scatterAdd(x: Tensor, axis: number, index: Tensor, src: Tensor): Tensor {
  return compose('scatterAdd', [x, index, src], { axis });
}

/**
 * `x` with each element of `src` added at the position `index` gives for
 * it along `axis`; repeated positions sum. `index` and `src` share a shape,
 * which is `x`'s except along the axis. The adjoint of {@link gather}.
 */
export function scatterAddAt(x: Tensor, axis: number, index: Tensor, src: Tensor): Tensor {
  return compose('scatterAddAt', [x, index, src], { axis });
}

/** The tensor operands of `op`, which must be exactly `count` tensors. */
function tensors(op: string, operands: readonly (Meta | number)[], count: number | null): Meta[] {
  if (
    (count !== null && operands.length !== count) ||
    operands.some((operand) => typeof operand === 'number')
  ) {
    throw new TypeError(`${op} takes ${count ?? 'only'} tensor operand(s)`);
  }
  return operands as Meta[];
}

defineOp('permute', {
  infer(operands, attrs) {
    const [x] = tensors('permute', operands, 1);
    const order = checkPermutation(attrs.order as number[], x!.shape.length);
    return { shape: permuteShape(x!.shape, order), dtype: x!.dtype, attrs: { order } };
  },
  run(node, operands) {
    const x = operands[0] as DeviceArray;
    const { strides, offset } = x.describe();
    const order = node.attrs.order as number[];
    return x.view({ shape: node.shape, strides: order.map((axis) => strides[axis]!), offset });
  },
});

defineOp('slice', {
  infer(operands, attrs) {
    const [x] = tensors('slice', operands, 1);
    const resolved = resolveSlices(x!.shape, attrs.specs as (SliceSpec | null)[]);
    return {
      shape: resolved.map((axis) => axis.size),
      dtype: x!.dtype,
      attrs: { slices: resolved.map(({ start, step, size }) => [start, step, size]) },
    };
  },
  run(node, operands) {
    const x = operands[0] as DeviceArray;
    const { strides, offset } = x.describe();
    const slices = node.attrs.slices as [number, number, number][];
    return x.view({
      shape: node.shape,
      strides: slices.map(([, step], k) => strides[k]! * step),
      offset: slices.reduce((at, [start], k) => at + start * strides[k]!, offset),
    });
  },
});

defineOp('expand', {
  infer(operands, attrs) {
    const [x] = tensors('expand', operands, 1);
    const shape = expandShape(x!.shape, attrs.shape as number[]);
    return { shape, dtype: x!.dtype, attrs: { shape } };
  },
  run(node, operands) {
    const x = operands[0] as DeviceArray;
    const { strides, offset } = x.describe();
    return x.view({
      shape: node.shape,
      strides: broadcastStrides(x.shape, strides, node.shape),
      offset,
    });
  },
});

defineOp('reshape', {
  infer(operands, attrs) {
    const [x] = tensors('reshape', operands, 1);
    const shape = resolveReshape(x!.shape, attrs.shape as number[]);
    return { shape, dtype: x!.dtype, attrs: { shape } };
  },
  run: (node, operands) => (operands[0] as DeviceArray).reshape(node.shape),
});

defineOp('concat', {
  infer(operands, attrs) {
    const parts = tensors('concat', operands, null);
    const first = parts[0]!;
    const dtypes = new Set(parts.map((meta) => meta.dtype));
    if (dtypes.size > 1) {
      throw new TypeError(
        `concat operands must share a dtype, not ${[...dtypes].join(', ')}; cast them first`,
      );
    }
    const axis = normalizeAxis(attrs.axis as number, first.shape.length);
    const shape = concatShape(
      parts.map((meta) => meta.shape),
      axis,
    );
    return { shape, dtype: first.dtype, attrs: { axis } };
  },
  run(node, operands) {
    const { backend } = node;
    const axis = node.attrs.axis as number;
    return produce(backend, node.shape, node.dtype, (out) => {
      const whole = out.describe();
      let start = 0;
      for (const part of operands as DeviceArray[]) {
        if (part.size > 0) {
          backend.copyStrided(
            part.describe(),
            { ...whole, shape: part.shape, offset: whole.offset + start * whole.strides[axis]! },
            backend.defaultStream,
          );
        }
        start += part.shape[axis]!;
      }
    });
  },
});

type IndexOp = keyof typeof INDEX_OPS;

/** `shape` with `axis` replaced by the axes of `by`. */
const spliced = (shape: readonly number[], axis: number, by: readonly number[]) => [
  ...shape.slice(0, axis),
  ...by,
  ...shape.slice(axis + 1),
];

/**
 * Register an indexed operation: `infer` checks operands and decides the
 * result shape; the result keeps `x`'s dtype.
 */
function defineIndexOp(
  op: IndexOp,
  arity: number,
  shapeOf: (x: Meta, index: Meta, src: Meta | undefined, axis: number) => number[],
  run: (node: Node, operands: DeviceArray[]) => DeviceArray,
): void {
  defineOp(op, {
    infer(operands, attrs) {
      const [x, index, src] = tensors(op, operands, arity);
      if (index!.dtype !== INDEX_DTYPE) {
        throw new TypeError(
          `${op} needs an ${INDEX_DTYPE} index, not ${index!.dtype}; cast it first`,
        );
      }
      if (src) {
        if (src.dtype !== x!.dtype) {
          throw new TypeError(`${op} adds a ${src.dtype} source into ${x!.dtype}; cast it first`);
        }
        if (x!.dtype === 'bool') throw new TypeError(`${op} cannot accumulate bool; cast it first`);
      }
      const axis = normalizeAxis(attrs.axis as number, x!.shape.length);
      return { shape: shapeOf(x!, index!, src, axis), dtype: x!.dtype, attrs: { axis } };
    },
    run: (node, operands) => run(node, operands as DeviceArray[]),
  });
}

/** Throw unless `shape` matches `of` on every axis but `axis`. */
function checkAlongAxis(
  op: string,
  shape: readonly number[],
  of: readonly number[],
  axis: number,
  name: string,
): void {
  if (shape.length !== of.length || shape.some((size, k) => k !== axis && size !== of[k])) {
    throw new RangeError(
      `${op} along axis ${axis} needs a ${name} shaped like ${formatShape(of)} on every other axis, not ${formatShape(shape)}`,
    );
  }
}

/** Launch a taking index operation from `src` into a new array of `shape`. */
function take(
  op: IndexOp,
  src: DeviceArray,
  index: DeviceArray,
  shape: readonly number[],
  axis: number,
): DeviceArray {
  const [per, mode] = INDEX_OPS[op];
  const { backend } = src;
  return produce(backend, shape, src.dtype, (out) =>
    backend.indexAxis(
      per,
      mode,
      src.describe(),
      index.describe(),
      out.describe(),
      axis,
      backend.defaultStream,
    ),
  );
}

/** A copy of `x` with `src` accumulated into it at `index`. */
function accumulate(
  op: IndexOp,
  x: DeviceArray,
  index: DeviceArray,
  src: DeviceArray,
  axis: number,
): DeviceArray {
  const [per, mode] = INDEX_OPS[op];
  const { backend } = x;
  return produce(backend, x.shape, x.dtype, (out) => {
    const into = out.describe();
    backend.copyStrided(x.describe(), into, backend.defaultStream);
    if (src.size === 0) return;
    backend.indexAxis(
      per,
      mode,
      src.describe(),
      index.describe(),
      into,
      axis,
      backend.defaultStream,
    );
  });
}

defineIndexOp(
  'indexSelect',
  2,
  (x, index, _src, axis) => spliced(x.shape, axis, index.shape),
  (node, [x, index]) => {
    const axis = node.attrs.axis as number;
    using positions = index!.reshape([index!.size]);
    using out = take('indexSelect', x!, positions, spliced(x!.shape, axis, [index!.size]), axis);
    return out.reshape(node.shape);
  },
);

defineIndexOp(
  'gather',
  2,
  (x, index, _src, axis) => {
    checkAlongAxis('gather', index.shape, x.shape, axis, 'index');
    return [...index.shape];
  },
  (node, [x, index]) => take('gather', x!, index!, node.shape, node.attrs.axis as number),
);

defineIndexOp(
  'scatterAdd',
  3,
  (x, index, src, axis) => {
    const expected = spliced(x.shape, axis, index.shape);
    if (formatShape(src!.shape) !== formatShape(expected)) {
      throw new RangeError(
        `scatterAdd along axis ${axis} of ${formatShape(x.shape)} by an index of ${formatShape(index.shape)} needs a source of ${formatShape(expected)}, not ${formatShape(src!.shape)}`,
      );
    }
    return [...x.shape];
  },
  (node, [x, index, src]) => {
    const axis = node.attrs.axis as number;
    using positions = index!.reshape([index!.size]);
    using values = src!.reshape(spliced(x!.shape, axis, [index!.size]));
    return accumulate('scatterAdd', x!, positions, values, axis);
  },
);

defineIndexOp(
  'scatterAddAt',
  3,
  (x, index, src, axis) => {
    if (formatShape(index.shape) !== formatShape(src!.shape)) {
      throw new RangeError(
        `scatterAddAt needs an index and source of one shape, not ${formatShape(index.shape)} and ${formatShape(src!.shape)}`,
      );
    }
    checkAlongAxis('scatterAddAt', src!.shape, x.shape, axis, 'source');
    return [...x.shape];
  },
  (node, [x, index, src]) =>
    accumulate('scatterAddAt', x!, index!, src!, node.attrs.axis as number),
);
