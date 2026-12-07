/**
 * internal:tensor/dispatch — elementwise and reduction operations.
 *
 * Each operation is registered with the graph as two halves. When a tensor
 * is composed, `infer` checks dtypes (weak scalars included), broadcasts
 * shapes, and confirms the device can hold the dtype the operation computes
 * in, so a programmer error throws at the call that made it. When it is
 * realized, `run` allocates the result and hands the backend one launch,
 * skipping the launch entirely when the result is empty.
 *
 * @internal
 */
import { produce, type DeviceArray } from 'internal:tensor/array';
import { promote, scalarDType, type DType } from 'internal:tensor/dtype';
import {
  BINARY_OPS,
  COMPARE_OPS,
  LOGICAL_OPS,
  REDUCE_OPS,
  UNARY_OPS,
  binaryTypes,
  compareTypes,
  logicalTypes,
  needsElements,
  reduceTypes,
  unaryTypes,
  whereTypes,
  type BinaryOp,
  type CompareOp,
  type ElementwiseOp,
  type LogicalOp,
  type OpTypes,
  type ReduceOp,
  type UnaryOp,
} from 'internal:tensor/ops';
import {
  broadcastAll,
  broadcastStrides,
  formatShape,
  normalizeAxes,
  reduceShape,
} from 'internal:tensor/shape';
import { requireDType, type Operand as LaunchOperand } from 'internal:tensor/backend';
import { defineOp, type Attrs, type Meta } from 'internal:tensor/graph';
import { compose, type Tensor } from 'internal:tensor/tensor';

/** A tensor or a weak scalar operand. */
export type Input = Tensor | number;

/** The dtype weak scalars take when no tensor operand gives them one. */
const SCALAR_DEFAULT: DType = 'f32';

/** `op` applied to each element of `x`. */
export function unary(op: UnaryOp, x: Tensor): Tensor {
  return compose(op, [x]);
}

/** `op` applied to each pair of broadcast elements of `a` and `b`. */
export function binary(op: BinaryOp, a: Input, b: Input): Tensor {
  return compose(op, [a, b]);
}

/** A `bool` tensor comparing each pair of broadcast elements. */
export function compare(op: CompareOp, a: Input, b: Input): Tensor {
  return compose(op, [a, b]);
}

/** A `bool` tensor of a logical operation on the operands' truth values. */
export function logical(op: LogicalOp, ...operands: Input[]): Tensor {
  return compose(op, operands);
}

/** `a` where `condition` is true and `b` elsewhere, broadcast together. */
export function where(condition: Tensor, a: Input, b: Input): Tensor {
  return compose('where', [condition, a, b]);
}

/** `x` converted to `dtype`, as `internal:tensor/scalar`'s `convert` defines. */
export function cast(x: Tensor, dtype: DType): Tensor {
  return compose('cast', [x], { dtype });
}

/** Options for {@link reduce}. */
export interface ReduceOptions {
  /** The axes to reduce, negative counting from the end; all of them when omitted. */
  axes?: number | readonly number[];
  /** Keep each reduced axis with size 1 instead of removing it. */
  keep?: boolean;
}

/** `x` reduced by `op` over some axes. */
export function reduce(op: ReduceOp, x: Tensor, options: ReduceOptions = {}): Tensor {
  return compose(op, [x], { axes: options.axes ?? null, keep: options.keep ?? false });
}

/**
 * Register an elementwise operation whose types `types` decides from its
 * operands' dtypes. Operands before `typed` (the condition of `where`) take
 * no part in promotion. Weak scalars among the rest adopt the promoted dtype
 * of the tensors beside them, or {@link SCALAR_DEFAULT} when there are none.
 */
function defineElementwise(
  op: ElementwiseOp,
  arity: number | null,
  types: (dtypes: DType[], attrs: Attrs) => OpTypes,
  typed = 0,
): void {
  defineOp(op, {
    infer(operands, attrs, backend) {
      if (arity !== null && operands.length !== arity) {
        throw new TypeError(`${op} takes ${arity} operand(s), not ${operands.length}`);
      }
      const tensors = operands.filter((operand): operand is Meta => typeof operand !== 'number');
      const promoted = operands
        .slice(typed)
        .filter((operand): operand is Meta => typeof operand !== 'number')
        .map((meta) => meta.dtype);
      const base = promoted.length > 0 ? promoted.reduce(promote) : SCALAR_DEFAULT;
      // scalarDType checks each scalar against the dtype it adopts, and the
      // compute dtype is never narrower than that.
      const dtypes = operands.map((operand, k) =>
        typeof operand !== 'number'
          ? operand.dtype
          : k < typed
            ? 'bool'
            : scalarDType(base, operand),
      );
      const { compute, out } = types(dtypes, attrs);
      requireDType(backend, compute);
      requireDType(backend, out);
      return {
        shape: broadcastAll(tensors.map((meta) => meta.shape)),
        dtype: out,
        attrs: { ...attrs, compute },
      };
    },
    run(node, operands) {
      const { backend, shape } = node;
      return produce(backend, shape, node.dtype, (out) => {
        const inputs: LaunchOperand[] = operands.map((operand) => {
          if (typeof operand === 'number') return operand;
          const desc = operand.describe();
          return { ...desc, shape, strides: broadcastStrides(desc.shape, desc.strides, shape) };
        });
        backend.elementwise(
          op,
          inputs,
          out.describe(),
          node.attrs.compute as DType,
          backend.defaultStream,
        );
      });
    },
  });
}

for (const op of UNARY_OPS) defineElementwise(op, 1, ([x]) => unaryTypes(op, x!));
for (const op of BINARY_OPS) defineElementwise(op, 2, ([a, b]) => binaryTypes(op, a!, b!));
for (const op of COMPARE_OPS) defineElementwise(op, 2, ([a, b]) => compareTypes(op, a!, b!));
for (const op of LOGICAL_OPS) defineElementwise(op, null, (dtypes) => logicalTypes(op, dtypes));
defineElementwise('where', 3, ([, a, b]) => whereTypes(a!, b!), 1);
defineElementwise('cast', 1, (_dtypes, attrs) => {
  const dtype = attrs.dtype as DType;
  return { compute: dtype, out: dtype };
});

for (const op of REDUCE_OPS) {
  defineOp(op, {
    infer(operands, attrs) {
      const x = operands[0];
      if (operands.length !== 1 || x === undefined || typeof x === 'number') {
        throw new TypeError(`${op} reduces one tensor`);
      }
      const axes = normalizeAxes(
        (attrs.axes ?? undefined) as number | readonly number[] | undefined,
        x.shape.length,
      );
      const keep = attrs.keep === true;
      const keepShape = reduceShape(x.shape, axes, true);
      const extent = axes.reduce((product, axis) => product * x.shape[axis]!, 1);
      if (needsElements(op) && extent === 0 && keepShape.every((size) => size > 0)) {
        throw new RangeError(`${op} of ${formatShape(x.shape)} over an empty axis has no result`);
      }
      return {
        shape: keep ? keepShape : reduceShape(x.shape, axes, false),
        dtype: reduceTypes(op, x.dtype).out,
        attrs: { axes, keep },
      };
    },
    run(node, operands) {
      const x = operands[0] as DeviceArray;
      const axes = node.attrs.axes as number[];
      const out = produce(node.backend, reduceShape(x.shape, axes, true), node.dtype, (into) =>
        node.backend.reduce(op, x.describe(), into.describe(), axes, node.backend.defaultStream),
      );
      if (node.attrs.keep) return out;
      const removed = out.reshape(node.shape);
      out.dispose();
      return removed;
    },
  });
}
