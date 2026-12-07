/**
 * Reductions, softmax, and normalisation, as folds along lines.
 *
 * Each template here picks monoids for {@link forEachLine} and decides what to
 * write. The monoids carry typed identities, so an integer maximum starts from
 * the type's least value rather than an infinity it cannot represent, and the
 * float extrema propagate NaN as the elementwise operations do.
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
  type ScalarDType,
} from 'internal:kernel/ir';
import { BINARY, UNARY, computeTypeFor } from './elementwise.ts';
import { forEachLine, type LineStrategy, type Monoid } from './lines.ts';
import { convertValue } from './structural.ts';
import { checkWorkgroup, defineTemplate, type Kernel } from './template.ts';

const F32 = vt('f32');

/** The least and greatest values of a compute type, as identities for max and min. */
export function typeBounds(type: ScalarDType): [number, number] {
  switch (type) {
    case 'i32':
      return [-2147483648, 2147483647];
    case 'u32':
      return [0, 4294967295];
    case 'f32':
      return [-Infinity, Infinity];
    default:
      throw new TypeError(`no reduction computes in ${type}`);
  }
}

/** A one-component monoid over a binary operation. */
function scalarMonoid(type: ScalarDType, identity: number, op: (a: Expr, b: Expr) => Expr): Monoid {
  return {
    types: [type],
    identity: [E.const(vt(type), identity)],
    combine: ([a], [b]) => [op(a!, b!)],
  };
}

/** Reductions to one value per line. */
export type ReduceOp = 'sum' | 'mean' | 'prod' | 'max' | 'min' | 'any' | 'all';

const REDUCE_OPS = new Set<string>(['sum', 'mean', 'prod', 'max', 'min', 'any', 'all']);

/** The monoid for `op`, computing in `compute`. */
export function reduceMonoid(op: ReduceOp, compute: ScalarDType): Monoid {
  const t = vt(compute);
  switch (op) {
    case 'sum':
    case 'mean':
      return scalarMonoid(compute, 0, E.add);
    case 'prod':
      return scalarMonoid(compute, 1, E.mul);
    case 'max':
      return scalarMonoid(compute, typeBounds(compute)[0], (a, b) =>
        BINARY.maximum!.build(a, b, t),
      );
    case 'min':
      return scalarMonoid(compute, typeBounds(compute)[1], (a, b) =>
        BINARY.minimum!.build(a, b, t),
      );
    // Truth values are 0 or 1 in u32, so any is max and all is min.
    case 'any':
      return scalarMonoid('u32', 0, E.max);
    case 'all':
      return scalarMonoid('u32', 1, E.min);
  }
}

function checkStrategy(strategy: LineStrategy | undefined): LineStrategy {
  const resolved = strategy ?? 'thread';
  if (resolved !== 'thread' && resolved !== 'workgroup') {
    throw new TypeError(`line strategy must be 'thread' or 'workgroup', not '${resolved}'`);
  }
  return resolved;
}

function checkLineWorkgroup(strategy: LineStrategy, wg: number): number {
  checkWorkgroup(wg);
  if (strategy === 'workgroup' && !Number.isInteger(Math.log2(wg))) {
    throw new RangeError(`a workgroup per line needs a power-of-two workgroup, not ${wg}`);
  }
  return wg;
}

function checkFloat(what: string, dtype: ScalarDType): void {
  if (!isFloatScalar(dtype))
    throw new TypeError(`${what} needs a floating-point type, not ${dtype}`);
}

/** A line's value at position `c`, converted to `f32`. */
function loadF32(name: string, index: Expr, dtype: ScalarDType): Expr {
  return convertValue(E.load(name, index), dtype, 'f32');
}

/** Specialization of {@link reduce}. */
export interface ReduceSpec {
  op: ReduceOp;
  /** Input storage type. */
  dtype: ScalarDType;
  /**
   * Output storage type. Defaults to `bool` for `any` and `all`; to the input
   * type for `max` and `min`; to `f32` for `mean` of an integer type; and for
   * `sum` and `prod` to the input type, widened to `u32` from `u8` and `bool`.
   */
  out?: ScalarDType;
  /** Defaults to `thread`. */
  strategy?: LineStrategy;
  wg?: number;
}

function defaultOut(op: ReduceOp, dtype: ScalarDType): ScalarDType {
  switch (op) {
    case 'any':
    case 'all':
      return 'bool';
    case 'max':
    case 'min':
      return dtype;
    case 'mean':
      return isFloatScalar(dtype) ? dtype : 'f32';
    default:
      return isFloatScalar(dtype) ? dtype : computeTypeFor(dtype);
  }
}

/**
 * Reduce every line to one value.
 *
 * Sums and products of integers wrap. `mean` divides in `f32`, so an empty
 * line's mean is NaN; an empty line's maximum is the type's least value.
 * `max` and `min` of a line holding NaN are NaN. `any` and `all` test for
 * non-zero, so NaN counts as true.
 *
 * Buffers: `in`, and `out` with one element per line. Parameters: `lines`,
 * `extent`, `inner`; see {@link lineParams}.
 */
export const reduce: (spec: ReduceSpec) => Kernel = defineTemplate(
  'reduce',
  (spec: ReduceSpec) => {
    if (!REDUCE_OPS.has(spec.op)) throw new TypeError(`unknown reduction '${spec.op}'`);
    const strategy = checkStrategy(spec.strategy);
    const truth = spec.op === 'any' || spec.op === 'all';
    return {
      op: spec.op,
      dtype: spec.dtype,
      out: spec.out ?? defaultOut(spec.op, spec.dtype),
      compute: truth ? 'u32' : spec.op === 'mean' ? 'f32' : computeTypeFor(spec.dtype),
      strategy,
      wg: checkLineWorkgroup(strategy, spec.wg ?? 256),
    };
  },
  (spec) => {
    const name = `reduce_${spec.op}_${spec.dtype}_${spec.out}_${spec.strategy}`;
    const b = new KernelBuilder(name, [spec.wg, 1, 1]);
    b.buffer('in', vt(spec.dtype), 'read');
    b.buffer('out', vt(spec.out), 'write');
    const source = computeTypeFor(spec.dtype);
    const truth = spec.op === 'any' || spec.op === 'all';
    forEachLine(b, spec.strategy, spec.wg, (line) => {
      const [folded] = line.fold(reduceMonoid(spec.op, spec.compute), (c) => {
        const value = convertValue(E.load('in', line.at(c)), spec.dtype, source);
        if (truth) return [E.select(E.ne(value, E.const(vt(source), 0)), E.u32(1), E.u32(0))];
        return [convertValue(value, source, spec.compute)];
      });
      const result = spec.op === 'mean' ? E.div(folded!, E.cast(F32, E.param('extent'))) : folded!;
      line.once(() => b.store('out', line.index, convertValue(result, spec.compute, spec.out)));
    });
    return b.build();
  },
);

/** Specialization of {@link argReduce}. */
export interface ArgReduceSpec {
  op: 'argmax' | 'argmin';
  dtype: ScalarDType;
  strategy?: LineStrategy;
  wg?: number;
}

/**
 * The monoid behind argmax and argmin: a value and its position.
 *
 * NaN beats every number, and equal values keep the lower position, so the
 * combination is associative and commutative and the result is the first
 * extreme, or the first NaN, however the line is split among threads. The
 * identity's position, `2^32 - 1`, loses every tie.
 */
export function argMonoid(op: 'argmax' | 'argmin', compute: ScalarDType): Monoid {
  const float = isFloatScalar(compute);
  const [least, greatest] = typeBounds(compute);
  return {
    types: [compute, 'u32'],
    identity: [E.const(vt(compute), op === 'argmax' ? least : greatest), E.u32(0xffffffff)],
    combine: ([av, ai], [bv, bi]) => {
      let tie = E.eq(av!, bv!);
      let wins = op === 'argmax' ? E.gt(av!, bv!) : E.lt(av!, bv!);
      if (float) {
        const aNaN = E.ne(av!, av!);
        const bNaN = E.ne(bv!, bv!);
        tie = E.bin('logicalOr', tie, E.bin('logicalAnd', aNaN, bNaN));
        wins = E.bin('logicalOr', wins, E.bin('logicalAnd', aNaN, E.un('not', bNaN)));
      }
      const first = E.bin('logicalOr', wins, E.bin('logicalAnd', tie, E.lt(ai!, bi!)));
      return [E.select(first, av!, bv!), E.select(first, ai!, bi!)];
    },
  };
}

/**
 * The position of each line's first maximum or minimum, as an `i32`.
 *
 * NaN counts as the extreme for both. An empty line gives -1.
 *
 * Buffers: `in`, and `out` (`i32`) with one element per line. Parameters:
 * `lines`, `extent`, `inner`.
 */
export const argReduce: (spec: ArgReduceSpec) => Kernel = defineTemplate(
  'argReduce',
  (spec: ArgReduceSpec) => {
    if (spec.op !== 'argmax' && spec.op !== 'argmin') {
      throw new TypeError(`unknown index reduction '${spec.op}'`);
    }
    const strategy = checkStrategy(spec.strategy);
    return {
      op: spec.op,
      dtype: spec.dtype,
      strategy,
      wg: checkLineWorkgroup(strategy, spec.wg ?? 256),
    };
  },
  (spec) => {
    const compute = computeTypeFor(spec.dtype);
    const b = new KernelBuilder(`${spec.op}_${spec.dtype}_${spec.strategy}`, [spec.wg, 1, 1]);
    b.buffer('in', vt(spec.dtype), 'read');
    b.buffer('out', vt('i32'), 'write');
    forEachLine(b, spec.strategy, spec.wg, (line) => {
      const [, position] = line.fold(argMonoid(spec.op, compute), (c) => [
        convertValue(E.load('in', line.at(c)), spec.dtype, compute),
        c,
      ]);
      line.once(() => b.store('out', line.index, E.cast(vt('i32'), position!)));
    });
    return b.build();
  },
);

/** Specialization of {@link softmax}. */
export interface SoftmaxSpec {
  /** A float storage type; computation is in `f32`. */
  dtype: ScalarDType;
  /** Write log-softmax instead. */
  log?: boolean;
  strategy?: LineStrategy;
  wg?: number;
}

/**
 * Softmax, or log-softmax, along every line.
 *
 * Subtracts the line's maximum before exponentiating, so a large value does
 * not overflow the sum. A line holding NaN, or only negative infinities, is
 * NaN throughout.
 *
 * Buffers: `in`, `out`, the same shape. Parameters: `lines`, `extent`, `inner`.
 */
export const softmax: (spec: SoftmaxSpec) => Kernel = defineTemplate(
  'softmax',
  (spec: SoftmaxSpec) => {
    checkFloat('softmax', spec.dtype);
    const strategy = checkStrategy(spec.strategy);
    return {
      dtype: spec.dtype,
      log: spec.log ?? false,
      strategy,
      wg: checkLineWorkgroup(strategy, spec.wg ?? 256),
    };
  },
  (spec) => {
    const kind = spec.log ? 'log_softmax' : 'softmax';
    const b = new KernelBuilder(`${kind}_${spec.dtype}_${spec.strategy}`, [spec.wg, 1, 1]);
    b.buffer('in', vt(spec.dtype), 'read');
    b.buffer('out', vt(spec.dtype), 'write');
    forEachLine(b, spec.strategy, spec.wg, (line) => {
      const value = (c: Expr) => loadF32('in', line.at(c), spec.dtype);
      const [peak] = line.fold(reduceMonoid('max', 'f32'), (c) => [value(c)]);
      const [total] = line.fold(reduceMonoid('sum', 'f32'), (c) => [
        E.call('exp', E.sub(value(c), peak!)),
      ]);
      const logTotal = spec.log ? b.letTemp(F32, UNARY.log!.build(total!, F32), 'logTotal') : null;
      line.each((c) => {
        const shifted = E.sub(value(c), peak!);
        const result = logTotal ? E.sub(shifted, logTotal) : E.div(E.call('exp', shifted), total!);
        b.store('out', line.at(c), convertValue(result, 'f32', spec.dtype));
      });
    });
    return b.build();
  },
);

/** Specialization of {@link normalize}. */
export interface NormSpec {
  /** `layer` subtracts the mean and divides by the deviation; `rms` only divides by the root mean square. */
  kind: 'layer' | 'rms';
  /** A float storage type; computation is in `f32`. */
  dtype: ScalarDType;
  /** Multiply by a per-position weight. */
  weight?: boolean;
  /** Add a per-position bias. */
  bias?: boolean;
  strategy?: LineStrategy;
  wg?: number;
}

/**
 * Layer or RMS normalisation along every line.
 *
 * The variance is the population variance, and the scale `rsqrt(variance +
 * epsilon)`; with a zero epsilon a constant line scales by infinity, as IEEE
 * does, rather than leaving it to the target.
 *
 * Buffers: `in`, then `weight` and `bias` when used, each one element per
 * position along a line, then `out`. Parameters: `lines`, `extent`, `inner`,
 * `epsilon` (`f32`).
 */
export const normalize: (spec: NormSpec) => Kernel = defineTemplate(
  'normalize',
  (spec: NormSpec) => {
    if (spec.kind !== 'layer' && spec.kind !== 'rms') {
      throw new TypeError(`normalisation kind must be 'layer' or 'rms', not '${spec.kind}'`);
    }
    checkFloat('normalisation', spec.dtype);
    const strategy = checkStrategy(spec.strategy);
    return {
      kind: spec.kind,
      dtype: spec.dtype,
      weight: spec.weight ?? false,
      bias: spec.bias ?? false,
      strategy,
      wg: checkLineWorkgroup(strategy, spec.wg ?? 256),
    };
  },
  (spec) => {
    const name = [
      `${spec.kind}_norm`,
      spec.dtype,
      spec.weight ? 'weight' : '',
      spec.bias ? 'bias' : '',
      spec.strategy,
    ]
      .filter(Boolean)
      .join('_');
    const b = new KernelBuilder(name, [spec.wg, 1, 1]);
    b.buffer('in', vt(spec.dtype), 'read');
    if (spec.weight) b.buffer('weight', vt(spec.dtype), 'read');
    if (spec.bias) b.buffer('bias', vt(spec.dtype), 'read');
    b.buffer('out', vt(spec.dtype), 'write');
    const sum = reduceMonoid('sum', 'f32');
    forEachLine(b, spec.strategy, spec.wg, (line) => {
      const epsilon = b.param('epsilon', 'f32');
      const count = b.letTemp(F32, E.cast(F32, E.param('extent')), 'count');
      const value = (c: Expr) => loadF32('in', line.at(c), spec.dtype);
      let mean: Expr | null = null;
      if (spec.kind === 'layer') {
        const [total] = line.fold(sum, (c) => [value(c)]);
        mean = b.letTemp(F32, E.div(total!, count), 'mean');
      }
      const centred = (c: Expr) => (mean ? E.sub(value(c), mean) : value(c));
      const [squares] = line.fold(sum, (c) => {
        const x = centred(c);
        return [E.mul(x, x)];
      });
      const scale = b.letTemp(
        F32,
        UNARY.rsqrt!.build(E.add(E.div(squares!, count), epsilon), F32),
        'scale',
      );
      line.each((c) => {
        let result = E.mul(centred(c), scale);
        if (spec.weight) result = E.mul(result, loadF32('weight', c, spec.dtype));
        if (spec.bias) result = E.add(result, loadF32('bias', c, spec.dtype));
        b.store('out', line.at(c), convertValue(result, 'f32', spec.dtype));
      });
    });
    return b.build();
  },
);
