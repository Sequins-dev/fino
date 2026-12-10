/**
 * Templates that place data rather than compute over it.
 *
 * Fill and arange write a value per element; the strided copy reads any view
 * of a buffer; and one indexed-axis template covers selecting, gathering, and
 * accumulating along an axis by an index tensor.
 *
 * @internal
 *
 * This module is re-exported through `internal:kernel/templates`; import from there.
 */
import {
  E,
  KernelBuilder,
  isFloatScalar,
  vt,
  type Expr,
  type KernelIR,
  type ScalarDType,
  type ScalarParam,
} from 'internal:kernel/ir';
import { checkWorkgroup, defineTemplate, linearGrid, type Kernel } from './template.ts';

const U32 = vt('u32');

/**
 * Convert a loaded value from one storage type to another.
 *
 * One conversion, except that `bf16` only converts to and from `f32`.
 */
export function convertValue(value: Expr, from: ScalarDType, to: ScalarDType): Expr {
  if (from === to) return value;
  if ((from === 'bf16' || to === 'bf16') && from !== 'f32' && to !== 'f32') {
    return E.cast(vt(to), E.cast(vt('f32'), value));
  }
  return E.cast(vt(to), value);
}

/** The parameter type that carries a value of `dtype` exactly. */
function carrierType(dtype: ScalarDType): ScalarParam['type'] {
  if (isFloatScalar(dtype)) return 'f32';
  return dtype === 'i32' ? 'i32' : 'u32';
}

/** Specialization shared by the templates that only vary in dtype. */
export interface DTypeSpec {
  dtype: ScalarDType;
  wg?: number;
}

const resolveDType = (spec: DTypeSpec) => ({
  dtype: spec.dtype,
  wg: checkWorkgroup(spec.wg ?? 256),
});

/**
 * Write one value to every element.
 *
 * Buffers: `out`. Parameters: `n`, then `value`, an `f32` for float dtypes,
 * an `i32` for `i32`, and a `u32` otherwise, so integers fill exactly.
 */
export const fill: (spec: DTypeSpec) => Kernel = defineTemplate('fill', resolveDType, (spec) => {
  const b = new KernelBuilder(`fill_${spec.dtype}`, [spec.wg, 1, 1]);
  b.buffer('out', vt(spec.dtype), 'write');
  const n = b.param('n');
  const carrier = carrierType(spec.dtype);
  const value = b.param('value', carrier);
  b.gridStride(n, (i) => b.store('out', i, convertValue(value, carrier, spec.dtype)));
  return b.build();
});

/**
 * Write `start + i * step` to element `i`.
 *
 * Float dtypes compute in `f32`; integer dtypes in wrapping `i32`. Buffers:
 * `out`. Parameters: `n`, `start`, `step`, typed as {@link fill}'s value is
 * for floats and as `i32` for integers.
 */
export const arange: (spec: DTypeSpec) => Kernel = defineTemplate(
  'arange',
  resolveDType,
  (spec) => {
    const b = new KernelBuilder(`arange_${spec.dtype}`, [spec.wg, 1, 1]);
    b.buffer('out', vt(spec.dtype), 'write');
    const n = b.param('n');
    const compute = isFloatScalar(spec.dtype) ? 'f32' : 'i32';
    const start = b.param('start', compute);
    const step = b.param('step', compute);
    b.gridStride(n, (i) => {
      const value = E.add(start, E.mul(step, E.cast(vt(compute), i)));
      b.store('out', i, convertValue(value, compute, spec.dtype));
    });
    return b.build();
  },
);

/** Specialization of {@link stridedCopy}. */
export interface StridedCopySpec {
  rank: number;
  from: ScalarDType;
  /** Defaults to `from`. */
  to?: ScalarDType;
  /**
   * Walk the output through the strides instead: read a contiguous `in` and
   * write each element to its strided place in `out`. The view must not
   * name any element twice.
   */
  scatter?: boolean;
  wg?: number;
}

/** The largest rank {@link stridedCopy} unrolls. */
export const MAX_STRIDED_RANK = 8;

/**
 * Copy any strided view into a contiguous output, converting on the way, or,
 * with `scatter`, a contiguous input into a strided view.
 *
 * Backs reshape, permute, expand, slice, and making a strided operand
 * contiguous for the elementwise template: a permutation is an ordering of
 * strides, a broadcast a zero stride, and a slice a starting offset, so all
 * of them share one kernel per rank. Shape and strides are parameters, so the
 * kernel serves every shape of its rank.
 *
 * Buffers: `in`, `out`. Parameters: `n`, `base`, `shape0..`, `stride0..`; see
 * {@link stridedCopyParams}.
 */
export const stridedCopy: (spec: StridedCopySpec) => Kernel = defineTemplate(
  'stridedCopy',
  (spec: StridedCopySpec) => {
    if (!Number.isInteger(spec.rank) || spec.rank < 1 || spec.rank > MAX_STRIDED_RANK) {
      throw new RangeError(`strided copy rank must be 1 to ${MAX_STRIDED_RANK}, got ${spec.rank}`);
    }
    return {
      rank: spec.rank,
      from: spec.from,
      to: spec.to ?? spec.from,
      wg: checkWorkgroup(spec.wg ?? 256),
      // Only when set, so a gathering kernel keeps the key it always had.
      ...(spec.scatter ? { scatter: true } : {}),
    };
  },
  (spec) => {
    const scatter = 'scatter' in spec;
    const name = scatter ? 'strided_store' : 'strided_copy';
    const b = new KernelBuilder(`${name}_${spec.rank}_${spec.from}_${spec.to}`, [spec.wg, 1, 1]);
    b.buffer('in', vt(spec.from), 'read');
    b.buffer('out', vt(spec.to), 'write');
    const n = b.param('n');
    const base = b.param('base');
    const shape = Array.from({ length: spec.rank }, (_, axis) => b.param(`shape${axis}`));
    const strides = Array.from({ length: spec.rank }, (_, axis) => b.param(`stride${axis}`));
    b.gridStride(n, (i) => {
      // Unravel the output index from the innermost axis out, folding each
      // coordinate into the source offset. Offsets wrap modulo 2^32, so a
      // negative stride passed as its two's complement walks backwards.
      b.var('rest', U32, i);
      b.var('src', U32, base);
      for (let axis = spec.rank - 1; axis >= 0; axis--) {
        const coord = b.letTemp(U32, E.mod(E.var('rest'), shape[axis]!), 'c');
        b.assign('rest', E.div(E.var('rest'), shape[axis]!));
        b.assign('src', E.add(E.var('src'), E.mul(coord, strides[axis]!)));
      }
      if (scatter) {
        b.store('out', E.var('src'), convertValue(E.load('in', i), spec.from, spec.to));
      } else {
        b.store('out', i, convertValue(E.load('in', E.var('src')), spec.from, spec.to));
      }
    });
    return b.build();
  },
);

/**
 * Launch parameters for a {@link stridedCopy} of a view.
 *
 * `base` is the view's first element in the source buffer, and `strides` may
 * be negative or zero. Every element the view names must lie in the buffer.
 */
export function stridedCopyParams(
  shape: readonly number[],
  strides: readonly number[],
  base = 0,
  wg = 256,
): { params: Record<string, number>; groups: [number, number, number] } {
  if (shape.length < 1 || shape.length > MAX_STRIDED_RANK || strides.length !== shape.length) {
    throw new RangeError('a strided copy needs 1 to 8 axes, with one stride per axis');
  }
  let count = 1;
  for (const size of shape) {
    if (!Number.isSafeInteger(size) || size < 0) throw new RangeError(`invalid axis size ${size}`);
    count *= size;
  }
  if (count > 0xffffffff) throw new RangeError(`${count} elements exceed a u32 index`);
  const params: Record<string, number> = { n: count, base: base >>> 0 };
  shape.forEach((size, axis) => {
    params[`shape${axis}`] = size;
    // Two's complement, so the kernel's wrapping arithmetic subtracts.
    params[`stride${axis}`] = strides[axis]! >>> 0;
  });
  return { params, groups: linearGrid(count, wg) };
}

/** Specialization of {@link copyAt}. */
export interface CopyAtSpec {
  rank: number;
  dtype: ScalarDType;
  wg?: number;
}

/**
 * Store a contiguous `in` into the window of a strided `out` that starts at
 * the `i32` coordinates in `at`, read when the kernel runs: a dynamic update
 * slice, so one compiled kernel serves every position.
 *
 * Every invocation checks every start against its axis's `limit` (the
 * output extent less the window's). A start out of range, negative ones
 * included since they wrap far past any limit, stores nothing anywhere, and
 * the first invocation adds one to `status[0]` for the host to raise.
 *
 * Buffers: `in`, `at`, `out`, `status`. Parameters: `n`, `base`, then
 * `shape0..` (the window's extents), `stride0..` (the output's strides), and
 * `limit0..`; see {@link copyAtParams}.
 */
export const copyAt: (spec: CopyAtSpec) => Kernel = defineTemplate(
  'copyAt',
  (spec: CopyAtSpec) => {
    if (!Number.isInteger(spec.rank) || spec.rank < 1 || spec.rank > MAX_STRIDED_RANK) {
      throw new RangeError(`copyAt rank must be 1 to ${MAX_STRIDED_RANK}, got ${spec.rank}`);
    }
    return { rank: spec.rank, dtype: spec.dtype, wg: checkWorkgroup(spec.wg ?? 256) };
  },
  (spec) => {
    const b = new KernelBuilder(`copy_at_${spec.rank}_${spec.dtype}`, [spec.wg, 1, 1]);
    b.buffer('in', vt(spec.dtype), 'read');
    b.buffer('at', vt('i32'), 'read');
    b.buffer('out', vt(spec.dtype), 'write');
    b.buffer('status', U32, 'readwrite');
    const n = b.param('n');
    const base = b.param('base');
    const axes = Array.from({ length: spec.rank }, (_, axis) => axis);
    const shape = axes.map((axis) => b.param(`shape${axis}`));
    const strides = axes.map((axis) => b.param(`stride${axis}`));
    const limits = axes.map((axis) => b.param(`limit${axis}`));
    b.gridStride(n, (i) => {
      b.var('dst', U32, base);
      b.var('bad', U32, E.u32(0));
      for (const axis of axes) {
        const start = b.letTemp(U32, E.cast(U32, E.load('at', E.u32(axis))), 's');
        b.if(E.gt(start, limits[axis]!), () => b.assign('bad', E.u32(1)));
        b.assign('dst', E.add(E.var('dst'), E.mul(start, strides[axis]!)));
      }
      // Unravel the window index from the innermost axis out, as stridedCopy does.
      b.var('rest', U32, i);
      for (let axis = spec.rank - 1; axis >= 0; axis--) {
        const coord = b.letTemp(U32, E.mod(E.var('rest'), shape[axis]!), 'c');
        b.assign('rest', E.div(E.var('rest'), shape[axis]!));
        b.assign('dst', E.add(E.var('dst'), E.mul(coord, strides[axis]!)));
      }
      b.if(
        E.eq(E.var('bad'), E.u32(0)),
        () => b.store('out', E.var('dst'), E.load('in', i)),
        () => b.if(E.eq(i, E.u32(0)), () => b.atomicAdd('status', E.u32(0), E.u32(1))),
      );
    });
    return b.build();
  },
);

/**
 * Launch parameters for a {@link copyAt} of a `window` shape into an output
 * of `shape` with `strides`, whose first element is `base` in its buffer.
 */
export function copyAtParams(
  window: readonly number[],
  shape: readonly number[],
  strides: readonly number[],
  base = 0,
  wg = 256,
): { params: Record<string, number>; groups: [number, number, number] } {
  const rank = window.length;
  if (
    rank < 1 ||
    rank > MAX_STRIDED_RANK ||
    shape.length !== rank ||
    strides.length !== rank ||
    window.some((size, axis) => !Number.isSafeInteger(size) || size < 0 || size > shape[axis]!)
  ) {
    throw new RangeError('copyAt needs 1 to 8 axes, a window no larger than the output on each');
  }
  const count = window.reduce((product, size) => product * size, 1);
  if (count > 0xffffffff) throw new RangeError(`${count} elements exceed a u32 index`);
  const params: Record<string, number> = { n: count, base: base >>> 0 };
  window.forEach((size, axis) => {
    params[`shape${axis}`] = size;
    params[`stride${axis}`] = strides[axis]! >>> 0;
    params[`limit${axis}`] = shape[axis]! - size;
  });
  return { params, groups: linearGrid(count, wg) };
}

/** Specialization of {@link indexAxis}. */
export interface IndexAxisSpec {
  /**
   * `slice` reads one index per slice along the axis, so whole slices move
   * together; `element` reads one per element, so each chooses independently.
   */
  per: 'slice' | 'element';
  /**
   * `take` writes each output element from the indexed source position;
   * `accumulate` adds each source element into the indexed output position,
   * atomically, so repeated indices sum; `put` stores each source element at
   * the indexed output position, leaving the rest of the output alone.
   */
  mode: 'take' | 'accumulate' | 'put';
  dtype: ScalarDType;
  wg?: number;
}

const ACCUMULABLE = new Set<ScalarDType>(['f32', 'u32']);

/**
 * Move data along one axis by an `i32` index tensor.
 *
 * Both sides are viewed as `[outer, extent, inner]`, with the indexed axis in
 * the middle, so any axis is addressed without a transpose. The side the
 * kernel walks has `extent` along the axis and the indexed side `axisSize`:
 *
 * | per     | mode       | operation          | walks  |
 * | ------- | ---------- | ------------------ | ------ |
 * | slice   | take       | index select       | out    |
 * | slice   | accumulate | index add          | src    |
 * | element | take       | gather             | out    |
 * | element | accumulate | scatter add        | src    |
 * | slice   | put        | index copy         | src    |
 * | element | put        | scatter            | src    |
 *
 * A negative index counts from the end. An index still outside the axis
 * leaves that element alone, or writes zero when taking, and adds one to
 * `status[0]`, so the host can raise an error when it next reads the status.
 *
 * Buffers: `src`, `idx`, `out` (read-write unless taking), `status`.
 * Parameters: `n` (elements walked), `extent`, `inner`, `axisSize`.
 */
export const indexAxis: (spec: IndexAxisSpec) => Kernel = defineTemplate(
  'indexAxis',
  (spec: IndexAxisSpec) => {
    if (spec.per !== 'slice' && spec.per !== 'element') {
      throw new TypeError(`index per must be 'slice' or 'element', not '${spec.per}'`);
    }
    if (spec.mode !== 'take' && spec.mode !== 'accumulate' && spec.mode !== 'put') {
      throw new TypeError(
        `index mode must be 'take', 'accumulate', or 'put', not '${String(spec.mode)}'`,
      );
    }
    if (spec.mode === 'accumulate' && !ACCUMULABLE.has(spec.dtype)) {
      throw new TypeError(`cannot accumulate ${spec.dtype} atomically; use f32 or u32`);
    }
    return {
      per: spec.per,
      mode: spec.mode,
      dtype: spec.dtype,
      wg: checkWorkgroup(spec.wg ?? 256),
    };
  },
  (spec) => {
    const take = spec.mode === 'take';
    const b = new KernelBuilder(`index_${spec.per}_${spec.mode}_${spec.dtype}`, [spec.wg, 1, 1]);
    b.buffer('src', vt(spec.dtype), 'read');
    b.buffer('idx', vt('i32'), 'read');
    b.buffer('out', vt(spec.dtype), take ? 'write' : 'readwrite');
    b.buffer('status', U32, 'readwrite');
    const n = b.param('n');
    const extent = b.param('extent');
    const inner = b.param('inner');
    const axisSize = b.param('axisSize');

    b.gridStride(n, (i) => {
      const span = E.mul(extent, inner);
      const outer = b.letTemp(U32, E.div(i, span), 'outer');
      const offset = b.letTemp(U32, E.mod(i, inner), 'offset');
      const at = spec.per === 'slice' ? E.div(E.mod(i, span), inner) : i;
      const raw = b.letTemp(vt('i32'), E.load('idx', at), 'raw');
      // A negative index counts from the end; one still negative wraps far
      // past the axis and fails the bounds check with everything else.
      const index = b.letTemp(
        U32,
        E.cast(U32, E.select(E.lt(raw, E.i32(0)), E.add(raw, E.cast(vt('i32'), axisSize)), raw)),
        'index',
      );
      const indexed = E.add(E.mul(E.add(E.mul(outer, axisSize), index), inner), offset);
      b.if(
        E.lt(index, axisSize),
        () => {
          if (take) b.store('out', i, E.load('src', indexed));
          else if (spec.mode === 'put') b.store('out', indexed, E.load('src', i));
          else b.atomicAdd('out', indexed, E.load('src', i));
        },
        () => {
          if (take) b.store('out', i, E.const(vt(spec.dtype), 0));
          b.atomicAdd('status', E.u32(0), E.u32(1));
        },
      );
    });
    return b.build();
  },
);

/** Launch parameters for an {@link indexAxis} kernel. */
export function indexAxisParams(
  shape: { outer: number; extent: number; inner: number; axisSize: number },
  wg = 256,
): { params: Record<string, number>; groups: [number, number, number] } {
  const { outer, extent, inner, axisSize } = shape;
  for (const [name, value] of Object.entries(shape)) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`invalid ${name} ${value}`);
  }
  const n = outer * extent * inner;
  if (outer * axisSize * inner > 0xffffffff || n > 0xffffffff) {
    throw new RangeError('indexed tensors exceed a u32 index');
  }
  if (axisSize > 0x7fffffff) throw new RangeError(`axis size ${axisSize} exceeds an i32 index`);
  // A zero inner extent means nothing is walked; keep the divisor non-zero.
  return {
    params: { n, extent: Math.max(extent, 1), inner: Math.max(inner, 1), axisSize },
    groups: linearGrid(n, wg),
  };
}
