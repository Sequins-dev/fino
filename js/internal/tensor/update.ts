/**
 * internal:tensor/update — a tensor with one slice replaced, without copying
 * the rest when nothing else can see it.
 *
 * `sliceUpdate(base, value, offsets)` is a pure operation: it returns a
 * tensor equal to `base` except for the region of `value`'s shape starting at
 * `offsets`, which holds `value`. Composed that way, every call copies all of
 * `base`, which is what a growing key/value cache cannot afford: appending
 * one token would copy the whole cache.
 *
 * ## Donation
 *
 * Donation removes the copy. With `{ donate: true }` the caller hands over
 * `base`: its handle is disposed at once, and the update owns its value from
 * then on. When the executor finds that nothing else can observe `base`'s
 * storage — the update is its only consumer in the plan, it is not also a
 * target, no other handle or view shares the storage, and `base` is dense,
 * filling that storage row-major from its start with no broadcast, slice, or
 * offset — the update writes `value` into that storage and the result takes
 * it over. Otherwise the update copies `base` first. The result is the same
 * either way, and so is what happens to `base`, so immutability still holds.
 * JAX does the same with `dynamic_update_slice` and buffer donation.
 *
 * The donated value is released when realizing the update finishes, whether
 * it succeeds or fails, and also when the update is disposed before it is
 * realized. Anything else composed from `base`, or from an update disposed
 * unrealized, can no longer be realized, as with a realized tensor that was
 * disposed. Inside `tidy`, keep or realize a donating update you go on
 * composing from, since the scope disposes it when it closes.
 *
 * ## Offsets
 *
 * The offsets are a runtime input, not part of the operation: one start per
 * axis, as an `i32` tensor of shape `[rank]`, or as numbers, which are
 * uploaded as that tensor. Updates of the same shapes at different offsets
 * therefore make plans with the same hash, so whatever a backend prepares for
 * one serves every position.
 *
 * A backend with `copyAt` runs the update as one copy into the window,
 * reading the offsets on the device. On any other backend the update
 * computes, on the device, the row of `base` each row of `value` lands in,
 * then stores the rows with `indexAxis`, as it also does for an update of
 * more axes than the backend's `maxCopyAtRank`. Both give the same result
 * and the same errors.
 *
 * Each start must satisfy `0 <= start` and `start + value extent <= base
 * extent`; nothing is clamped. Numbers are checked when the update is
 * composed, which throws a `RangeError`. A tensor's values are checked when it
 * is realized: the reference backend fails the realization with a
 * `RangeError`, and a device reports one at its next synchronisation point,
 * such as reading the result, leaving `base`'s values in place. An empty
 * `value` writes nothing, so its tensor offsets are not checked.
 *
 * Without `copyAt`, the update addresses the rows of `base` — the product
 * of its extents up to the last axis `value` does not span whole — with
 * `i32` positions, so that product times one more than the rank must stay
 * below `2^31`; composing a larger update there throws a `RangeError`.
 *
 * ```ts no_run
 * let cache = zeros([heads, maxTokens, headDim]);
 * for (let position = 0; position < tokens; position++) {
 *   cache = sliceUpdate(cache, nextKeys(position), [0, position, 0], { donate: true });
 * }
 * ```
 *
 * @internal
 */
import { empty, type DeviceArray } from 'internal:tensor/array';
import { defineOp, type Meta } from 'internal:tensor/graph';
import { contiguousStrides, formatShape, numel } from 'internal:tensor/shape';
import { compose, fromValues, Tensor, tidy } from 'internal:tensor/tensor';

/** Options for {@link sliceUpdate}. */
export interface SliceUpdateOptions {
  /**
   * Hand `base` over so its storage can be reused: its handle is disposed
   * now, and its value is released once the update is realized, its
   * realization fails, or it is disposed unrealized.
   */
  donate?: boolean;
}

/** The largest position an `i32` index can hold. */
const MAX_INDEX = 0x7fffffff;

/**
 * `base` with the region of `value`'s shape at `offsets` replaced by
 * `value`. `value` must have `base`'s rank and dtype and fit inside it.
 * `offsets` gives one start per axis, as numbers or as an `i32` tensor of
 * shape `[rank]` on `base`'s device; see the module notes for how each is
 * checked and how donation behaves.
 */
export function sliceUpdate(
  base: Tensor,
  value: Tensor,
  offsets: readonly number[] | Tensor,
  options: SliceUpdateOptions = {},
): Tensor {
  Tensor.check(base);
  Tensor.check(value);
  const donate = options.donate ?? false;
  checkRegion(base, value);
  const layout = rowLayout(base.shape, value.shape);
  const direct =
    typeof base.backend.copyAt === 'function' &&
    base.rank <= (base.backend.maxCopyAtRank ?? Infinity);
  if (!direct && (base.rank + 1) * layout.rows > MAX_INDEX) {
    throw new RangeError(
      `sliceUpdate cannot address the ${layout.rows} rows of ${formatShape(base.shape)} with an i32 index`,
    );
  }
  if (offsets instanceof Tensor) {
    Tensor.check(offsets);
    if (offsets.dtype !== 'i32' || offsets.rank !== 1 || offsets.shape[0] !== base.rank) {
      throw new TypeError(
        `sliceUpdate offsets for a rank ${base.rank} base are an i32 tensor of shape [${base.rank}], not ${formatShape(offsets.shape)} ${offsets.dtype}`,
      );
    }
  } else {
    checkOffsets(base.shape, value.shape, offsets);
  }
  if (donate && !Tensor.owns(base)) {
    throw new TypeError('a borrowed tensor handle cannot be donated');
  }
  using uploaded =
    offsets instanceof Tensor ? null : fromValues(base.backend, offsets, [base.rank], 'i32');
  const starts = uploaded ?? (offsets as Tensor);
  using rows = direct ? null : tidy(() => rowIndex(base, value, layout, starts));
  const result = compose('sliceUpdate', [base, value, rows ?? starts], {
    donate,
    rows: rows !== null,
  });
  if (donate) Tensor.surrender(base);
  return result;
}

/**
 * How an update addresses `base`: as `rows` rows of `inner` elements, where
 * the rows run over the axes before `split` and `inner` covers the axes from
 * `split` on, which `value` spans whole. `value` is then `count` such rows.
 */
interface RowLayout {
  readonly split: number;
  readonly rows: number;
  readonly inner: number;
  readonly count: number;
}

function rowLayout(base: readonly number[], value: readonly number[]): RowLayout {
  let split = base.length;
  while (split > 0 && value[split - 1] === base[split - 1]) split--;
  return {
    split,
    rows: numel(base.slice(0, split)),
    inner: numel(base.slice(split)),
    count: numel(value.slice(0, split)),
  };
}

/**
 * The `i32` row of `base` each row of `value` lands in, from the `starts`
 * tensor: the row of `value`'s first element shifted by each start times
 * its axis's row stride. A start out of range shifts by `rows` instead,
 * which no valid start reaches, so every row index is out of range and the
 * backend reports it.
 */
function rowIndex(base: Tensor, value: Tensor, layout: RowLayout, starts: Tensor): Tensor {
  const { split, rows, count } = layout;
  const rank = base.rank;
  const prefix = contiguousStrides(base.shape.slice(0, split));
  const strides = base.shape.map((_, axis) => (axis < split ? prefix[axis]! : 0));
  const limits = base.shape.map((size, axis) => size - value.shape[axis]!);
  const upload = (values: number[], length: number) =>
    fromValues(base.backend, values, [length], 'i32');
  const valid = starts.ge(0).logicalAnd(starts.le(upload(limits, rank)));
  const shift = starts.mul(upload(strides, rank)).where(valid, rows).sum();
  return upload(firstRows(value.shape, strides, split, count), count).add(shift);
}

/** For each row of `value`, in order, its row in `base` when every start is zero. */
function firstRows(
  shape: readonly number[],
  strides: readonly number[],
  split: number,
  count: number,
): number[] {
  const out = new Array<number>(count);
  const coords = new Array<number>(split).fill(0);
  let row = 0;
  for (let i = 0; i < count; i++) {
    out[i] = row;
    for (let axis = split - 1; axis >= 0; axis--) {
      if (++coords[axis]! < shape[axis]!) {
        row += strides[axis]!;
        break;
      }
      row -= strides[axis]! * (shape[axis]! - 1);
      coords[axis] = 0;
    }
  }
  return out;
}

/** Throw unless `value` can be placed in `base`: one dtype, one rank, and no axis longer. */
function checkRegion(base: Meta, value: Meta): void {
  if (base.dtype !== value.dtype) {
    throw new TypeError(
      `sliceUpdate needs a value of the base's dtype ${base.dtype}, not ${value.dtype}`,
    );
  }
  if (
    value.shape.length !== base.shape.length ||
    value.shape.some((size, axis) => size > base.shape[axis]!)
  ) {
    throw new RangeError(
      `sliceUpdate cannot place ${formatShape(value.shape)} in ${formatShape(base.shape)}`,
    );
  }
}

/** Throw unless numeric `offsets` place `value` inside `base`. */
function checkOffsets(
  base: readonly number[],
  value: readonly number[],
  offsets: readonly number[],
): void {
  if (!Array.isArray(offsets)) {
    throw new TypeError('sliceUpdate offsets are an array of numbers or an i32 tensor');
  }
  if (offsets.length !== base.length) {
    throw new RangeError(
      `sliceUpdate of a rank ${base.length} base needs one offset per axis, not ${offsets.length}`,
    );
  }
  offsets.forEach((start, axis) => {
    if (!Number.isSafeInteger(start) || start < 0 || start + value[axis]! > base[axis]!) {
      throw new RangeError(
        `sliceUpdate cannot place ${formatShape(value)} at [${offsets.join(', ')}] in ${formatShape(base)}`,
      );
    }
  });
}

defineOp('sliceUpdate', {
  infer(operands, attrs) {
    const [base, value, where] = operands;
    if (
      operands.length !== 3 ||
      typeof base !== 'object' ||
      typeof value !== 'object' ||
      typeof where !== 'object'
    ) {
      throw new TypeError(
        'sliceUpdate takes a base, a value, and its starts or the rows of base it replaces',
      );
    }
    checkRegion(base, value);
    const byRows = attrs.rows === true;
    const count = byRows ? rowLayout(base.shape, value.shape).count : base.shape.length;
    if (where.dtype !== 'i32' || where.shape.length !== 1 || where.shape[0] !== count) {
      throw new TypeError(
        `sliceUpdate of ${formatShape(value.shape)} into ${formatShape(base.shape)} needs ${count} i32 ${byRows ? 'rows' : 'starts'}, not ${formatShape(where.shape)} ${where.dtype}`,
      );
    }
    return {
      shape: base.shape,
      dtype: base.dtype,
      attrs: { donate: attrs.donate === true, rows: byRows },
    };
  },
  consumes: (node) => (node.attrs.donate ? 0 : null),
  run(node, operands, context) {
    const [base, value, where] = operands as DeviceArray[];
    const { backend } = node;
    const stream = backend.defaultStream;
    let out: DeviceArray;
    if (context.inPlace) {
      // Dense, so only the strides of length-one axes can differ from these.
      out = base!.view({ shape: base!.shape, strides: contiguousStrides(base!.shape), offset: 0 });
    } else {
      out = empty(backend, node.shape, node.dtype);
      try {
        if (out.size > 0) backend.copyStrided(base!.describe(), out.describe(), stream);
      } catch (error) {
        out.dispose();
        throw error;
      }
    }
    try {
      if (value!.size > 0 && node.attrs.rows) {
        const { rows: total, inner, count } = rowLayout(base!.shape, value!.shape);
        using target = out.view({ shape: [total, inner], strides: [inner, 1], offset: 0 });
        using source = value!.reshape([count, inner]);
        reportingRange(() =>
          backend.indexAxis(
            'slice',
            'put',
            source.describe(),
            where!.describe(),
            target.describe(),
            0,
            stream,
          ),
        );
      } else if (value!.size > 0) {
        reportingRange(() =>
          backend.copyAt!(value!.describe(), where!.describe(), out.describe(), stream),
        );
      }
    } catch (error) {
      out.dispose();
      throw error;
    }
    return out;
  },
});

/** Run `write`, reporting a backend's out-of-range error as one about the offsets. */
function reportingRange(write: () => void): void {
  try {
    write();
  } catch (error) {
    if (!(error instanceof RangeError) || !/out of range/.test(error.message)) throw error;
    throw new RangeError('sliceUpdate offsets are out of range for the base', { cause: error });
  }
}
