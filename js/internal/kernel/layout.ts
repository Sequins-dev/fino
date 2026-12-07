/**
 * internal:kernel/layout — how each operand of an elementwise launch is indexed.
 *
 * A kernel that walks its output by flat index `i` must find the matching
 * element of every operand. When an operand is laid out like the output, that
 * is `i` itself; when it repeats along some axes it is a divide or a modulo; and
 * only an irregular layout needs a per-axis index computation. Classifying
 * operands this way is what keeps the number of distinct kernels small: a
 * contiguous `[2,3,4,5]` operation and a contiguous `[120]` one share a kernel,
 * and a bias added over a tensor of any rank reaches the same broadcast kernel.
 *
 * Operands are described by their strides as seen from the output — an element
 * stride per output axis, zero where the operand repeats — measured from the
 * operand's first element. This layer does not decide what broadcasting means;
 * the caller computes those strides by its own rules, so a transposed view and a
 * broadcast reach the classification the same way.
 *
 * @internal
 */

/** How an operand's element index relates to the output's flat index `i`. */
export type LayoutClass =
  /** The operand index is `i`. */
  | 'contiguous'
  /** The operand index is `floor(i / inner)`: each element repeats over a block. */
  | 'outerBroadcast'
  /** The operand index is `i % inner`: a block repeats, as a row-wise bias does. */
  | 'innerBroadcast'
  /** Every output element reads the operand's first element. */
  | 'scalar'
  /** Anything else, which needs a per-axis divide-and-modulo index. */
  | 'strided';

/** One operand's access pattern relative to the output. */
export interface OperandLayout {
  class: LayoutClass;
  /** Block size for the two broadcast classes; 1 for the others. */
  inner: number;
  /** The jointly collapsed output shape. */
  shape: number[];
  /** This operand's strides over {@link shape}, in elements. */
  strides: number[];
}

/** Every operand's layout, plus the number of output elements. */
export interface OperandLayouts {
  layouts: OperandLayout[];
  count: number;
}

/** Row-major element strides for a contiguous array of `shape`. */
export function contiguousStrides(shape: readonly number[]): number[] {
  const strides = new Array<number>(shape.length);
  let span = 1;
  for (let axis = shape.length - 1; axis >= 0; axis--) {
    strides[axis] = span;
    span *= shape[axis]!;
  }
  return strides;
}

/**
 * Merge adjacent output axes that every operand walks as one run.
 *
 * Axes of size one are dropped first, because no index ever steps along them
 * and their strides are therefore meaningless; keeping them would stop two
 * operands that disagree only there from merging. Two remaining neighbours merge
 * only when *every* operand treats them as one run, so the collapse is computed
 * jointly rather than per operand. The result has at least one axis: a
 * one-element output collapses to `[1]` with zero strides.
 */
export function collapseAxes(
  outShape: readonly number[],
  operandStrides: readonly (readonly number[])[],
): { shape: number[]; strides: number[][] } {
  checkLayout(outShape, operandStrides);
  const shape: number[] = [];
  const strides: number[][] = operandStrides.map(() => []);
  for (let axis = 0; axis < outShape.length; axis++) {
    const size = outShape[axis]!;
    if (size === 1) continue;
    const last = shape.length - 1;
    const merges =
      last >= 0 &&
      operandStrides.every((operand, k) => strides[k]![last] === operand[axis]! * size);
    if (merges) {
      shape[last] = shape[last]! * size;
      for (let k = 0; k < strides.length; k++) strides[k]![last] = operandStrides[k]![axis]!;
      continue;
    }
    shape.push(size);
    for (let k = 0; k < strides.length; k++) strides[k]!.push(operandStrides[k]![axis]!);
  }
  if (shape.length === 0) return { shape: [1], strides: strides.map(() => [0]) };
  return { shape, strides };
}

/**
 * Classify how each operand is indexed relative to the flattened output.
 *
 * An empty output dispatches nothing, so every operand of one is reported
 * `contiguous` over a collapsed shape of `[0]`. A one-element output reports
 * every operand `scalar`, since index zero is the only one read.
 */
export function classifyOperands(
  outShape: readonly number[],
  operandStrides: readonly (readonly number[])[],
): OperandLayouts {
  checkLayout(outShape, operandStrides);
  let count = 1;
  for (const size of outShape) count *= size;
  if (count === 0) {
    return {
      count,
      layouts: operandStrides.map(() => ({
        class: 'contiguous',
        inner: 1,
        shape: [0],
        strides: [1],
      })),
    };
  }
  const collapsed = collapseAxes(outShape, operandStrides);
  const contiguous = contiguousStrides(collapsed.shape);
  const layouts = collapsed.strides.map((strides) =>
    classify(collapsed.shape, contiguous, strides),
  );
  return { layouts, count };
}

function classify(
  shape: number[],
  contiguous: readonly number[],
  strides: number[],
): OperandLayout {
  const layout = (cls: LayoutClass, inner = 1): OperandLayout => ({
    class: cls,
    inner,
    shape,
    strides,
  });
  const rank = shape.length;
  if (strides.every((stride) => stride === 0)) return layout('scalar');
  if (strides.every((stride, axis) => stride === contiguous[axis])) return layout('contiguous');

  // Leading axes walked as their own contiguous block, trailing axes repeated.
  for (let split = 1; split < rank; split++) {
    const inner = contiguous[split - 1]!;
    const leading = strides
      .slice(0, split)
      .every((stride, axis) => stride === contiguous[axis]! / inner);
    if (leading && strides.slice(split).every((stride) => stride === 0)) {
      return layout('outerBroadcast', inner);
    }
  }
  // Leading axes repeated, trailing axes walked like the output's own.
  for (let split = 1; split < rank; split++) {
    const repeated = strides.slice(0, split).every((stride) => stride === 0);
    const trailing = strides
      .slice(split)
      .every((stride, axis) => stride === contiguous[split + axis]);
    if (repeated && trailing) return layout('innerBroadcast', contiguous[split - 1]!);
  }
  return layout('strided');
}

function checkLayout(
  outShape: readonly number[],
  operandStrides: readonly (readonly number[])[],
): void {
  for (const size of outShape) {
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new RangeError(`output shape [${outShape.join(', ')}] has an invalid axis size`);
    }
  }
  operandStrides.forEach((strides, index) => {
    if (strides.length !== outShape.length) {
      throw new RangeError(
        `operand ${index} has ${strides.length} strides for a rank-${outShape.length} output`,
      );
    }
    if (!strides.every(Number.isSafeInteger)) {
      throw new RangeError(`operand ${index} has a non-integer stride`);
    }
  });
}
