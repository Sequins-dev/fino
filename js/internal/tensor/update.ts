/**
 * internal:tensor/update — a tensor with one slice replaced, without copying
 * the rest when nothing else can see it.
 *
 * `sliceUpdate(base, value, starts)` is a pure operation: it returns a tensor
 * equal to `base` except for the region of `value`'s shape at `starts`, which
 * holds `value`. Composed that way, every call copies all of `base`, which is
 * what a growing key/value cache cannot afford: appending one token would
 * copy the whole cache.
 *
 * Donation removes the copy. With `{ donate: true }` the caller hands over
 * `base`: its handle is disposed at once, and its value is released once the
 * update is realized. When the executor finds that nothing else can observe
 * `base`'s storage — the update is its only consumer in the plan, it is not
 * also a target, and no other handle or view shares its storage — the update
 * writes `value` into that storage and the result takes it over. Otherwise
 * the update copies. The result is the same either way, and so is what
 * happens to `base`, so immutability still holds. JAX does the same with
 * `dynamic_update_slice` and buffer donation.
 *
 * @internal
 */
import { empty, type DeviceArray } from 'internal:tensor/array';
import { defineOp, type Attrs } from 'internal:tensor/graph';
import { formatShape } from 'internal:tensor/shape';
import { compose, Tensor } from 'internal:tensor/tensor';

/** Options for {@link sliceUpdate}. */
export interface SliceUpdateOptions {
  /**
   * Hand `base` over so its storage can be reused: its handle is disposed
   * now, and its value is released once the update is realized.
   */
  donate?: boolean;
}

/**
 * `base` with the region of `value`'s shape at `starts` replaced by `value`.
 * `value` must have `base`'s rank and dtype and fit inside it; `starts` gives
 * one non-negative start per axis.
 */
export function sliceUpdate(
  base: Tensor,
  value: Tensor,
  starts: readonly number[],
  options: SliceUpdateOptions = {},
): Tensor {
  const donate = options.donate ?? false;
  const result = compose('sliceUpdate', [base, value], { starts: [...starts], donate });
  if (donate) Tensor.surrender(base);
  return result;
}

defineOp('sliceUpdate', {
  infer(operands, attrs) {
    const [base, value] = operands;
    if (operands.length !== 2 || typeof base !== 'object' || typeof value !== 'object') {
      throw new TypeError('sliceUpdate takes a base tensor and a value tensor');
    }
    if (base.dtype !== value.dtype) {
      throw new TypeError(
        `sliceUpdate needs a value of the base's dtype ${base.dtype}, not ${value.dtype}`,
      );
    }
    const starts = attrs.starts as unknown;
    if (
      !Array.isArray(starts) ||
      starts.length !== base.shape.length ||
      value.shape.length !== base.shape.length
    ) {
      throw new RangeError(
        `sliceUpdate of a rank ${base.shape.length} base needs a value of that rank and one start per axis`,
      );
    }
    starts.forEach((start, axis) => {
      if (
        !Number.isSafeInteger(start) ||
        start < 0 ||
        start + value.shape[axis]! > base.shape[axis]!
      ) {
        throw new RangeError(
          `sliceUpdate cannot place ${formatShape(value.shape)} at [${starts.join(', ')}] in ${formatShape(base.shape)}`,
        );
      }
    });
    return {
      shape: base.shape,
      dtype: base.dtype,
      attrs: { starts, donate: attrs.donate === true },
    };
  },
  consumes: (node) => (node.attrs.donate ? 0 : null),
  run(node, operands, context) {
    const [base, value] = operands as DeviceArray[];
    const { backend } = node;
    let out: DeviceArray;
    if (context.inPlace) {
      out = base!.view(layoutOf(base!));
    } else {
      out = empty(backend, node.shape, node.dtype);
      try {
        if (out.size > 0)
          backend.copyStrided(base!.describe(), out.describe(), backend.defaultStream);
      } catch (error) {
        out.dispose();
        throw error;
      }
    }
    try {
      if (value!.size > 0) {
        using region = out.view(regionOf(out, value!.shape, node.attrs));
        backend.copyStrided(value!.describe(), region.describe(), backend.defaultStream);
      }
    } catch (error) {
      out.dispose();
      throw error;
    }
    return out;
  },
});

function layoutOf(array: DeviceArray) {
  const { shape, strides, offset } = array.describe();
  return { shape, strides, offset };
}

function regionOf(out: DeviceArray, shape: readonly number[], attrs: Attrs) {
  const { strides, offset } = out.describe();
  const starts = attrs.starts as number[];
  return {
    shape,
    strides,
    offset: starts.reduce((at, start, axis) => at + start * strides[axis]!, offset),
  };
}
