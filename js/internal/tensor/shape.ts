/**
 * internal:tensor/shape — shape validation, broadcasting, and the shapes
 * movement and reduction operations produce.
 *
 * Shapes are arrays of non-negative integers of rank at most {@link MAX_RANK}.
 * Rank 0 is one element, and any axis may be 0. Every function here is pure
 * and throws synchronously on a shape it cannot accept, naming the shapes
 * involved, so an error surfaces where the operation is written rather than
 * where a kernel later runs.
 *
 * @internal
 */
import { contiguousStrides } from 'internal:kernel/layout';

export { contiguousStrides };

/** The largest rank a tensor may have. */
export const MAX_RANK = 8;

/** `shape` written as `[2, 3]`, for error messages. */
export function formatShape(shape: readonly number[]): string {
  return `[${shape.join(', ')}]`;
}

/**
 * Return a copy of `shape` after checking that it is a shape: at most
 * {@link MAX_RANK} non-negative safe integers whose product is also safe.
 */
export function checkShape(shape: readonly number[], what = 'shape'): number[] {
  if (!Array.isArray(shape)) throw new TypeError(`${what} must be an array of sizes`);
  if (shape.length > MAX_RANK) {
    throw new RangeError(
      `${what} ${formatShape(shape)} has rank ${shape.length}; the limit is ${MAX_RANK}`,
    );
  }
  let count = 1;
  for (let axis = 0; axis < shape.length; axis++) {
    const size = shape[axis];
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      throw new RangeError(
        `${what} ${formatShape(shape)} has invalid size ${String(size)} on axis ${axis}`,
      );
    }
    count *= size;
  }
  if (!Number.isSafeInteger(count)) {
    throw new RangeError(`${what} ${formatShape(shape)} has more elements than can be indexed`);
  }
  return [...shape];
}

/** The number of elements in `shape`: 1 for rank 0. */
export function numel(shape: readonly number[]): number {
  let count = 1;
  for (const size of shape) count *= size;
  return count;
}

/**
 * The shape two broadcast operands produce.
 *
 * Shapes align on their last axis and the shorter is padded with leading 1s.
 * On each axis the sizes must match or one must be 1, and the result takes
 * the other size, so 1 against 0 is 0 and an empty operand stays empty.
 */
export function broadcastShapes(a: readonly number[], b: readonly number[]): number[] {
  const rank = Math.max(a.length, b.length);
  const out = new Array<number>(rank);
  for (let axis = 0; axis < rank; axis++) {
    const left = a[axis - rank + a.length] ?? 1;
    const right = b[axis - rank + b.length] ?? 1;
    if (left !== right && left !== 1 && right !== 1) {
      throw new RangeError(
        `cannot broadcast ${formatShape(a)} with ${formatShape(b)}: axis ${axis} of the result has sizes ${left} and ${right}`,
      );
    }
    out[axis] = left === 1 ? right : left;
  }
  return out;
}

/** {@link broadcastShapes} folded over one or more shapes. */
export function broadcastAll(shapes: readonly (readonly number[])[]): number[] {
  if (shapes.length === 0) throw new RangeError('broadcasting needs at least one shape');
  return shapes.reduce<number[]>((out, shape) => broadcastShapes(out, shape), [...shapes[0]!]);
}

/** Whether `from` broadcasts to exactly `to`. */
export function broadcastsTo(from: readonly number[], to: readonly number[]): boolean {
  if (from.length > to.length) return false;
  const offset = to.length - from.length;
  return from.every((size, axis) => size === to[axis + offset] || size === 1);
}

/**
 * An operand's element strides as seen from an output of shape `out`.
 *
 * `shape` and `strides` describe the operand, which must broadcast to `out`.
 * Axes the operand lacks and axes it stretches from size 1 get stride 0, as
 * every output index along them reads the same element. The result feeds
 * `classifyOperands` and the strided-copy template.
 */
export function broadcastStrides(
  shape: readonly number[],
  strides: readonly number[],
  out: readonly number[],
): number[] {
  if (strides.length !== shape.length) {
    throw new RangeError(`${strides.length} strides do not describe ${formatShape(shape)}`);
  }
  if (!broadcastsTo(shape, out)) {
    throw new RangeError(`${formatShape(shape)} does not broadcast to ${formatShape(out)}`);
  }
  const offset = out.length - shape.length;
  return out.map((_, axis) => {
    const own = axis - offset;
    return own < 0 || shape[own] === 1 ? 0 : strides[own]!;
  });
}

/**
 * The axes of `target` an operand of `shape` was stretched along to reach it.
 *
 * Summing a `target`-shaped gradient over these axes and reshaping to `shape`
 * undoes the broadcast, which is what a backward pass needs.
 */
export function broadcastReduceAxes(shape: readonly number[], target: readonly number[]): number[] {
  if (!broadcastsTo(shape, target)) {
    throw new RangeError(`${formatShape(shape)} does not broadcast to ${formatShape(target)}`);
  }
  const offset = target.length - shape.length;
  const axes: number[] = [];
  for (let axis = 0; axis < target.length; axis++) {
    if (axis < offset || (shape[axis - offset] === 1 && target[axis] !== 1)) axes.push(axis);
  }
  return axes;
}

/** Resolve a possibly negative `axis` against `rank`, throwing if it is out of range. */
export function normalizeAxis(axis: number, rank: number): number {
  if (!Number.isInteger(axis) || axis < -rank || axis >= rank) {
    const range = rank === 0 ? 'a rank-0 shape has no axes' : `expected ${-rank} to ${rank - 1}`;
    throw new RangeError(`axis ${axis} is out of range: ${range}`);
  }
  return axis < 0 ? axis + rank : axis;
}

/**
 * Resolve reduction axes against `rank`, in ascending order. Omitted axes
 * mean all of them; a repeated axis throws.
 */
export function normalizeAxes(
  axes: number | readonly number[] | undefined,
  rank: number,
): number[] {
  if (axes === undefined) return Array.from({ length: rank }, (_, axis) => axis);
  const list = typeof axes === 'number' ? [axes] : axes;
  const resolved = list.map((axis) => normalizeAxis(axis, rank)).sort((x, y) => x - y);
  for (let i = 1; i < resolved.length; i++) {
    if (resolved[i] === resolved[i - 1]) throw new RangeError(`axis ${resolved[i]} is repeated`);
  }
  return resolved;
}

/**
 * The shape reducing `shape` over sorted, normalized `axes` produces: the
 * axes become 1 when `keep` is set and are removed otherwise.
 */
export function reduceShape(
  shape: readonly number[],
  axes: readonly number[],
  keep: boolean,
): number[] {
  const reduced = new Set(axes);
  if (keep) return shape.map((size, axis) => (reduced.has(axis) ? 1 : size));
  return shape.filter((_, axis) => !reduced.has(axis));
}

/** A contiguous shape viewed as lines: `outer` blocks of `extent` runs `inner` apart. */
export interface LineView {
  outer: number;
  extent: number;
  inner: number;
}

/**
 * View a contiguous `shape` as lines along a run of adjacent `axes`.
 *
 * Each line walks the run's elements with stride `inner`, the product of the
 * axes after it. A reduction or softmax over those axes is then one fold per
 * line. `axes` must be sorted, normalized, and consecutive; an empty run is
 * a line of length 1.
 */
export function lineView(shape: readonly number[], axes: readonly number[]): LineView {
  for (let i = 1; i < axes.length; i++) {
    if (axes[i] !== axes[i - 1]! + 1) {
      throw new RangeError(`axes ${formatShape(axes)} are not one consecutive run`);
    }
  }
  const first = axes.length === 0 ? shape.length : axes[0]!;
  const end = axes.length === 0 ? shape.length : axes[axes.length - 1]! + 1;
  if (first < 0 || end > shape.length) {
    throw new RangeError(`axes ${formatShape(axes)} do not fit ${formatShape(shape)}`);
  }
  return {
    outer: numel(shape.slice(0, first)),
    extent: numel(shape.slice(first, end)),
    inner: numel(shape.slice(end)),
  };
}

/**
 * The shape a reshape of `from` to `to` produces, filling in at most one
 * `-1` with whatever size keeps the element count.
 */
export function resolveReshape(from: readonly number[], to: readonly number[]): number[] {
  const total = numel(from);
  let hole = -1;
  let known = 1;
  for (let axis = 0; axis < to.length; axis++) {
    if (to[axis] === -1) {
      if (hole >= 0) throw new RangeError(`reshape to ${formatShape(to)} has more than one -1`);
      hole = axis;
    } else {
      known *= to[axis]!;
    }
  }
  const resolved = [...to];
  if (hole >= 0) {
    // With a zero elsewhere every size fits, so the hole is ambiguous.
    if (known === 0 || total % known !== 0) {
      throw new RangeError(`cannot reshape ${formatShape(from)} to ${formatShape(to)}`);
    }
    resolved[hole] = total / known;
  }
  checkShape(resolved, 'reshape target');
  if (numel(resolved) !== total) {
    throw new RangeError(
      `cannot reshape ${formatShape(from)} (${total} elements) to ${formatShape(to)} (${numel(resolved)} elements)`,
    );
  }
  return resolved;
}

/** Normalize `order` and check that it is a permutation of `rank` axes. */
export function checkPermutation(order: readonly number[], rank: number): number[] {
  if (order.length !== rank) {
    throw new RangeError(`permutation ${formatShape(order)} has ${order.length} axes, not ${rank}`);
  }
  const resolved = order.map((axis) => normalizeAxis(axis, rank));
  const seen = new Set(resolved);
  if (seen.size !== rank) throw new RangeError(`permutation ${formatShape(order)} repeats an axis`);
  return resolved;
}

/** `shape` with its axes reordered so that result axis `i` is input axis `order[i]`. */
export function permuteShape(shape: readonly number[], order: readonly number[]): number[] {
  return checkPermutation(order, shape.length).map((axis) => shape[axis]!);
}

/** The permutation that swaps axes `a` and `b` of a `rank`-axis shape. */
export function transposeOrder(rank: number, a: number, b: number): number[] {
  const order = Array.from({ length: rank }, (_, axis) => axis);
  const i = normalizeAxis(a, rank);
  const j = normalizeAxis(b, rank);
  order[i] = j;
  order[j] = i;
  return order;
}

/** One axis of a slice; `end` is exclusive and omitted fields take the defaults of the step's sign. */
export interface SliceSpec {
  start?: number;
  end?: number;
  step?: number;
}

/** A slice of one axis resolved to the first index read, the stride, and the count. */
export interface ResolvedSlice {
  start: number;
  step: number;
  size: number;
}

/**
 * Resolve per-axis slices of `shape`, as Python and NumPy slice: negative
 * bounds count from the end, out-of-range bounds clamp, and a negative step
 * walks backwards. Axes past the end of `specs`, or given `null`, are kept
 * whole.
 */
export function resolveSlices(
  shape: readonly number[],
  specs: readonly (SliceSpec | null | undefined)[],
): ResolvedSlice[] {
  if (specs.length > shape.length) {
    throw new RangeError(`${specs.length} slices do not fit ${formatShape(shape)}`);
  }
  return shape.map((size, axis) => resolveSlice(size, specs[axis] ?? {}, axis));
}

function resolveSlice(size: number, spec: SliceSpec, axis: number): ResolvedSlice {
  const step = spec.step ?? 1;
  for (const [name, value] of Object.entries(spec)) {
    if (value !== undefined && !Number.isInteger(value)) {
      throw new RangeError(`slice ${name} ${String(value)} on axis ${axis} is not an integer`);
    }
  }
  if (step === 0) throw new RangeError(`slice step on axis ${axis} is zero`);
  // Bounds clamp to [0, size] walking forwards and [-1, size - 1] walking
  // backwards, where -1 stands for "before the first element".
  const low = step > 0 ? 0 : -1;
  const high = step > 0 ? size : size - 1;
  const bound = (value: number | undefined, fallback: number) => {
    if (value === undefined) return fallback;
    return Math.min(Math.max(value < 0 ? value + size : value, low), high);
  };
  const start = bound(spec.start, step > 0 ? 0 : size - 1);
  const end = bound(spec.end, step > 0 ? size : -1);
  const span = step > 0 ? end - start : start - end;
  const count = span > 0 ? Math.ceil(span / Math.abs(step)) : 0;
  return { start: count > 0 ? start : 0, step, size: count };
}

/** The shape concatenating `shapes` along `axis` produces; every other axis must match. */
export function concatShape(shapes: readonly (readonly number[])[], axis: number): number[] {
  if (shapes.length === 0) throw new RangeError('concatenating needs at least one shape');
  const first = shapes[0]!;
  const along = normalizeAxis(axis, first.length);
  const out = [...first];
  for (let i = 1; i < shapes.length; i++) {
    const shape = shapes[i]!;
    const mismatch =
      shape.length !== first.length || shape.some((size, a) => a !== along && size !== first[a]);
    if (mismatch) {
      throw new RangeError(
        `cannot concatenate ${formatShape(shape)} with ${formatShape(first)} along axis ${along}`,
      );
    }
    out[along]! += shape[along]!;
  }
  return checkShape(out, 'concatenation');
}

/**
 * The shape expanding `from` to `to` produces: size-1 axes stretch, leading
 * axes may be added, and a `-1` in `to` keeps the corresponding size.
 */
export function expandShape(from: readonly number[], to: readonly number[]): number[] {
  const offset = to.length - from.length;
  const resolved = to.map((size, axis) => {
    if (size !== -1) return size;
    if (axis < offset)
      throw new RangeError(`expand to ${formatShape(to)} puts -1 on a new axis ${axis}`);
    return from[axis - offset]!;
  });
  checkShape(resolved, 'expand target');
  if (!broadcastsTo(from, resolved)) {
    throw new RangeError(`cannot expand ${formatShape(from)} to ${formatShape(to)}`);
  }
  return resolved;
}

/** How a matrix multiply of two shapes runs. */
export interface MatmulShape {
  /** The result shape, without the axes 1-D promotion added. */
  out: number[];
  /** Rows of each product. */
  m: number;
  /** The shared dimension. */
  k: number;
  /** Columns of each product. */
  n: number;
  /** The shape the leading axes broadcast to. */
  batch: number[];
  /** Whether a 1-D `a` was treated as a single row. */
  promotedA: boolean;
  /** Whether a 1-D `b` was treated as a single column. */
  promotedB: boolean;
}

/**
 * The shape of `a @ b`.
 *
 * The last two axes of each operand are the matrices and the leading axes
 * broadcast. As in PyTorch, a 1-D `a` is a row and a 1-D `b` a column for
 * the multiply, and the axis that added is dropped from the result, so two
 * vectors give a rank-0 dot product.
 */
export function matmulShape(a: readonly number[], b: readonly number[]): MatmulShape {
  if (a.length === 0 || b.length === 0) {
    throw new RangeError(
      `matmul needs operands of rank 1 or more, not ${formatShape(a)} and ${formatShape(b)}`,
    );
  }
  const promotedA = a.length === 1;
  const promotedB = b.length === 1;
  const left = promotedA ? [1, a[0]!] : a;
  const right = promotedB ? [b[0]!, 1] : b;
  const m = left[left.length - 2]!;
  const k = left[left.length - 1]!;
  const kRight = right[right.length - 2]!;
  const n = right[right.length - 1]!;
  if (k !== kRight) {
    throw new RangeError(
      `cannot multiply ${formatShape(a)} by ${formatShape(b)}: the shared dimension is ${k} against ${kRight}`,
    );
  }
  const batch = broadcastShapes(left.slice(0, -2), right.slice(0, -2));
  const out = [...batch];
  if (!promotedA) out.push(m);
  if (!promotedB) out.push(n);
  return { out: checkShape(out, 'matmul result'), m, k, n, batch, promotedA, promotedB };
}

/** The coordinates of row-major flat `index` in `shape`. */
export function unravel(index: number, shape: readonly number[]): number[] {
  const coords = new Array<number>(shape.length);
  let rest = index;
  for (let axis = shape.length - 1; axis >= 0; axis--) {
    const size = shape[axis]!;
    coords[axis] = rest % size;
    rest = Math.floor(rest / size);
  }
  return coords;
}

/** The element offset of `coords` under `strides`, from `offset`. */
export function ravel(coords: readonly number[], strides: readonly number[], offset = 0): number {
  let at = offset;
  for (let axis = 0; axis < coords.length; axis++) at += coords[axis]! * strides[axis]!;
  return at;
}

/**
 * Call `visit(i, at)` for each element of a `shape` view in row-major order,
 * where `i` is its flat index and `at` its element offset under `strides`
 * from `offset`. An odometer, so it neither divides nor allocates per element.
 */
export function forEachOffset(
  shape: readonly number[],
  strides: readonly number[],
  offset: number,
  visit: (i: number, at: number) => void,
): void {
  const count = numel(shape);
  if (count === 0) return;
  const rank = shape.length;
  const coords = new Array<number>(rank).fill(0);
  let at = offset;
  for (let i = 0; i < count; i++) {
    visit(i, at);
    for (let axis = rank - 1; axis >= 0; axis--) {
      if (++coords[axis]! < shape[axis]!) {
        at += strides[axis]!;
        break;
      }
      at -= strides[axis]! * (shape[axis]! - 1);
      coords[axis] = 0;
    }
  }
}

/**
 * The lowest and highest element offsets a non-empty `shape` view under
 * `strides` from `offset` reaches; `null` for an empty one.
 */
export function offsetExtent(
  shape: readonly number[],
  strides: readonly number[],
  offset: number,
): { min: number; max: number } | null {
  if (numel(shape) === 0) return null;
  let min = offset;
  let max = offset;
  for (let axis = 0; axis < shape.length; axis++) {
    const span = strides[axis]! * (shape[axis]! - 1);
    if (span < 0) min += span;
    else max += span;
  }
  return { min, max };
}

/**
 * Immutable strided tensor layout value object encapsulating `(shape, strides,
 * offset)` together with layout algebra operations.
 *
 * Every transform (`permute`, `transpose`, `reshape`, `expand`, `slice`,
 * `broadcastTo`) validates its arguments synchronously and returns a new
 * `TensorLayout` without mutating the receiver.
 */
export class TensorLayout {
  readonly shape: readonly number[];
  readonly strides: readonly number[];
  readonly offset: number;

  constructor(shape: readonly number[], strides?: readonly number[], offset = 0) {
    const checked = checkShape(shape);
    const resolvedStrides = strides ? [...strides] : contiguousStrides(checked);
    if (resolvedStrides.length !== checked.length) {
      throw new RangeError(
        `${resolvedStrides.length} strides do not describe ${formatShape(checked)}`,
      );
    }
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new RangeError(`layout offset must be a non-negative integer, got ${String(offset)}`);
    }
    this.shape = Object.freeze(checked);
    this.strides = Object.freeze(resolvedStrides);
    this.offset = offset;
  }

  /** Build a row-major contiguous layout for `shape` starting at `offset`. */
  static contiguous(shape: readonly number[], offset = 0): TensorLayout {
    return new TensorLayout(shape, undefined, offset);
  }

  /** Number of axes in this layout. */
  get rank(): number {
    return this.shape.length;
  }

  /** Total element count (`1` for rank 0). */
  get numel(): number {
    return numel(this.shape);
  }

  /** Whether elements lie contiguously in row-major order (ignoring size-1 axes). */
  get isContiguous(): boolean {
    if (this.numel === 0) return true;
    const expected = contiguousStrides(this.shape);
    return this.shape.every((size, axis) => size === 1 || this.strides[axis] === expected[axis]);
  }

  /** Reorder axes so that result axis `i` is input axis `order[i]`. */
  permute(order: readonly number[]): TensorLayout {
    const perm = checkPermutation(order, this.shape.length);
    return new TensorLayout(
      perm.map((axis) => this.shape[axis]!),
      perm.map((axis) => this.strides[axis]!),
      this.offset,
    );
  }

  /** Swap axes `a` and `b`. */
  transpose(a: number, b: number): TensorLayout {
    return this.permute(transposeOrder(this.shape.length, a, b));
  }

  /**
   * Reshape a contiguous layout to `to` (allowing at most one `-1`). Throws
   * `RangeError` if this layout is not contiguous or element counts differ.
   */
  reshape(to: readonly number[]): TensorLayout {
    if (!this.isContiguous) {
      throw new RangeError(
        `cannot reshape non-contiguous layout ${formatShape(this.shape)} without copying`,
      );
    }
    return TensorLayout.contiguous(resolveReshape(this.shape, to), this.offset);
  }

  /** Expand size-1 axes and prepend axes to reach `to` (allowing `-1` to keep axis size). */
  expand(to: readonly number[]): TensorLayout {
    const nextShape = expandShape(this.shape, to);
    return new TensorLayout(
      nextShape,
      broadcastStrides(this.shape, this.strides, nextShape),
      this.offset,
    );
  }

  /** Broadcast this layout to `target`, setting broadcast axes to stride 0. */
  broadcastTo(target: readonly number[]): TensorLayout {
    return new TensorLayout(
      target,
      broadcastStrides(this.shape, this.strides, target),
      this.offset,
    );
  }

  /** Apply per-axis slices, adjusting offset, shape, and strides. */
  slice(specs: readonly (SliceSpec | null | undefined)[]): TensorLayout {
    const resolved = resolveSlices(this.shape, specs);
    let nextOffset = this.offset;
    const nextShape: number[] = [];
    const nextStrides: number[] = [];
    for (let axis = 0; axis < resolved.length; axis++) {
      const s = resolved[axis]!;
      nextOffset += s.start * this.strides[axis]!;
      nextShape.push(s.size);
      nextStrides.push(this.strides[axis]! * s.step);
    }
    if (numel(nextShape) === 0) nextOffset = this.offset;
    return new TensorLayout(nextShape, nextStrides, nextOffset);
  }

  /** Compute the element offset of `coords` in this layout. */
  ravel(coords: readonly number[]): number {
    return ravel(coords, this.strides, this.offset);
  }

  /** Compute the row-major coordinates of flat `index`. */
  unravel(index: number): number[] {
    return unravel(index, this.shape);
  }

  /** Visit every element in row-major order as `(flatIndex, elementOffset)`. */
  forEachOffset(visit: (i: number, at: number) => void): void {
    forEachOffset(this.shape, this.strides, this.offset, visit);
  }

  /** Lowest and highest element offsets reached, or `null` when empty. */
  offsetExtent(): { min: number; max: number } | null {
    return offsetExtent(this.shape, this.strides, this.offset);
  }

  /** View this layout's shape as lines along a consecutive run of `axes`. */
  lineView(axes: readonly number[]): LineView {
    return lineView(this.shape, axes);
  }

  /** Format the shape as `[d0, d1, ...]`. */
  format(): string {
    return formatShape(this.shape);
  }
}
