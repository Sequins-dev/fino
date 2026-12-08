/**
 * internal:tensor/linalg — matrix products.
 *
 * `matmul` follows PyTorch: the last two axes are the matrices and leading
 * axes broadcast; a 1-D left operand is a row and a 1-D right operand a
 * column, and the axis each adds is dropped from the result. Operands
 * promote, by composing a cast of whichever needs one, so the product itself
 * sees one dtype. The backend receives views shaped `[...batch, m, k]` and
 * `[...batch, k, n]`, with a broadcast batch axis at stride 0, so neither
 * operand is copied to line it up.
 *
 * @internal
 */
import { produce, type DeviceArray } from 'internal:tensor/array';
import { promote } from 'internal:tensor/dtype';
import { broadcastStrides, matmulShape } from 'internal:tensor/shape';
import type { TensorDesc } from 'internal:tensor/backend';
import { autocastOperands } from 'internal:tensor/autocast';
import { cast } from 'internal:tensor/dispatch';
import { defineOp, type Meta } from 'internal:tensor/graph';
import { compose, type Tensor } from 'internal:tensor/tensor';

/** The matrix product `a @ b`, lowered to half precision inside an `autocast` scope. */
export function matmul(left: Tensor, right: Tensor): Tensor {
  const [a, b] = autocastOperands('matmul', [left, right]) as [Tensor, Tensor];
  const dtype = promote(a.dtype, b.dtype);
  if (dtype === 'bool') throw new TypeError('matmul is not defined for bool; cast it first');
  return compose('matmul', [
    a.dtype === dtype ? a : cast(a, dtype),
    b.dtype === dtype ? b : cast(b, dtype),
  ]);
}

defineOp('matmul', {
  infer(operands) {
    const [a, b] = operands;
    if (operands.length !== 2 || typeof a !== 'object' || typeof b !== 'object') {
      throw new TypeError('matmul takes two tensors');
    }
    const left = a as Meta;
    const right = b as Meta;
    if (left.dtype !== right.dtype || left.dtype === 'bool') {
      throw new TypeError(
        `matmul composes operands of one non-bool dtype, not ${left.dtype} and ${right.dtype}`,
      );
    }
    return { shape: matmulShape(left.shape, right.shape).out, dtype: left.dtype };
  },
  run(node, operands) {
    const [a, b] = operands as DeviceArray[];
    const info = matmulShape(a!.shape, b!.shape);
    // A vector on the left already broadcasts as a one-row matrix.
    const lhs = lineUp(a!.describe(), false, [...info.batch, info.m, info.k]);
    const rhs = lineUp(b!.describe(), info.promotedB, [...info.batch, info.k, info.n]);
    const { backend } = node;
    using out = produce(backend, [...info.batch, info.m, info.n], node.dtype, (into) =>
      backend.matmul(lhs, rhs, into.describe(), backend.defaultStream),
    );
    return out.reshape(node.shape);
  },
});

/**
 * `desc` seen as `shape`: a vector on the right first becomes a one-column
 * matrix, then the batch axes broadcast.
 */
function lineUp(desc: TensorDesc, column: boolean, shape: number[]): TensorDesc {
  const own = column ? [desc.shape[0]!, 1] : desc.shape;
  const strides = column ? [desc.strides[0]!, 0] : desc.strides;
  return { ...desc, shape, strides: broadcastStrides(own, strides, shape) };
}
