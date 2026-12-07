/**
 * Folding along the lines of a tensor, by one thread or one workgroup per line.
 *
 * Reductions, softmax, and normalisation all work on *lines*: the runs of
 * elements along one axis. Viewing the tensor as `[outer, extent, inner]`, with
 * that axis in the middle, gives `outer * inner` lines of `extent` elements,
 * line `l` starting at `(l / inner) * extent * inner + l % inner` with a stride
 * of `inner`. Any axis is addressed this way without a transpose.
 *
 * A line is owned by one thread, which suits many short lines, or by one
 * workgroup, which suits few long ones. Either way the owner folds a monoid
 * over the line; a workgroup folds a strided share per thread and then
 * combines the shares through shared memory. The templates that use this only
 * choose the monoid and what to write.
 *
 * @internal
 *
 * This module is re-exported through `internal:kernel/templates`; import from there.
 */
import { E, KernelBuilder, vt, type Expr, type ScalarDType } from 'internal:kernel/ir';
import { MAX_GROUPS, linearGrid } from './template.ts';

const U32 = vt('u32');

/**
 * An associative, commutative combination over tuples of scalars, with its
 * identity. A tuple carries what a fold needs beyond one value, such as an
 * argmax's position.
 */
export interface Monoid {
  /** Scalar type of each tuple component. */
  types: readonly ScalarDType[];
  /** The identity: combining it with anything leaves that thing unchanged. */
  identity: readonly Expr[];
  combine(a: readonly Expr[], b: readonly Expr[]): Expr[];
}

/** Who owns a line. */
export type LineStrategy = 'thread' | 'workgroup';

/** What a template body may do with the line it owns. */
export interface Line {
  /** Which line this is, from 0 to `lines`; one output per line goes here. */
  index: Expr;
  /** Element index of position `c` along the line. */
  at(c: Expr): Expr;
  /**
   * Fold `monoid` over the whole line, where `lift(c)` is the tuple for
   * position `c`. Every thread of the owner receives the result.
   */
  fold(monoid: Monoid, lift: (c: Expr) => Expr[]): Expr[];
  /** Run `body` for every position, spread over the owner's threads. */
  each(body: (c: Expr) => void): void;
  /** Run `body` on one thread of the owner, as for a per-line store. */
  once(body: () => void): void;
}

/**
 * Emit a kernel body that visits every line.
 *
 * Declares the parameters `lines`, `extent`, and `inner`, in that order; see
 * {@link lineParams}. A workgroup strategy needs a power-of-two workgroup.
 */
export function forEachLine(
  b: KernelBuilder,
  strategy: LineStrategy,
  wg: number,
  body: (line: Line) => void,
): void {
  const lines = b.param('lines');
  const extent = b.param('extent');
  const inner = b.param('inner');
  const visit = (index: Expr, line: Omit<Line, 'at' | 'index'>) => {
    const outer = b.letTemp(U32, E.div(index, inner), 'outer');
    const base = b.letTemp(
      U32,
      E.add(E.mul(E.mul(outer, extent), inner), E.mod(index, inner)),
      'base',
    );
    body({ ...line, index, at: (c) => E.add(base, E.mul(c, inner)) });
  };

  if (strategy === 'thread') {
    b.gridStride(lines, (index) =>
      visit(index, {
        fold: (monoid, lift) => {
          const acc = monoid.types.map((type, k) => {
            const name = b.temp('acc');
            b.var(name, vt(type), monoid.identity[k]!);
            return name;
          });
          b.for(b.temp('c'), E.u32(0), extent, E.u32(1), (c) => {
            const next = settle(
              b,
              monoid,
              monoid.combine(
                acc.map((name) => E.var(name)),
                lift(c),
              ),
            );
            next.forEach((value, k) => b.assign(acc[k]!, value));
          });
          return acc.map((name) => E.var(name));
        },
        each: (fn) => b.for(b.temp('c'), E.u32(0), extent, E.u32(1), fn),
        once: (fn) => fn(),
      }),
    );
    return;
  }

  if (!Number.isInteger(Math.log2(wg))) {
    throw new RangeError(`a workgroup per line needs a power-of-two workgroup, not ${wg}`);
  }
  const lid = E.builtin('localId', 0);
  // Groups stride over the lines, so any number of lines fits the grid. The
  // line is uniform across a group, so every barrier inside is reached by all.
  b.for(b.temp('line'), E.builtin('groupId', 0), lines, E.builtin('numGroups', 0), (index) =>
    visit(index, {
      fold: (monoid, lift) => {
        const acc = monoid.types.map((type, k) => {
          const name = b.temp('acc');
          b.var(name, vt(type), monoid.identity[k]!);
          return name;
        });
        b.for(b.temp('c'), lid, extent, E.u32(wg), (c) => {
          const next = settle(
            b,
            monoid,
            monoid.combine(
              acc.map((name) => E.var(name)),
              lift(c),
            ),
          );
          next.forEach((value, k) => b.assign(acc[k]!, value));
        });
        // Each fold has its own scratch, so no fold overwrites one another
        // thread is still reading.
        const scratch = monoid.types.map((type, k) => {
          const name = b.shared(b.temp('partial'), type, wg);
          b.shstore(name, lid, E.var(acc[k]!));
          return name;
        });
        for (let stride = wg >> 1; stride > 0; stride >>= 1) {
          b.barrier();
          b.if(E.lt(lid, E.u32(stride)), () => {
            const mine = scratch.map((name) => E.shload(name, lid));
            const theirs = scratch.map((name) => E.shload(name, E.add(lid, E.u32(stride))));
            settle(b, monoid, monoid.combine(mine, theirs)).forEach((value, k) =>
              b.shstore(scratch[k]!, lid, value),
            );
          });
        }
        b.barrier();
        const result = scratch.map((name, k) =>
          b.letTemp(vt(monoid.types[k]!), E.shload(name, E.u32(0)), 'folded'),
        );
        // The next line reuses the scratch; nobody may overwrite it until
        // every thread has read this line's result.
        b.barrier();
        return result;
      },
      each: (fn) => b.for(b.temp('c'), lid, extent, E.u32(wg), fn),
      once: (fn) => b.if(E.eq(lid, E.u32(0)), fn),
    }),
  );
}

/**
 * Bind a combined tuple before any component is written back.
 *
 * Every component may read every input component, so writing the first
 * back before the second is computed would feed it a half-updated tuple.
 */
function settle(b: KernelBuilder, monoid: Monoid, values: Expr[]): Expr[] {
  if (values.length === 1) return values;
  return values.map((value, k) => b.letTemp(vt(monoid.types[k]!), value, 'next'));
}

/** The lines of a `[outer, extent, inner]` view, and how to launch over them. */
export function lineParams(
  shape: { outer: number; extent: number; inner: number },
  strategy: LineStrategy,
  wg: number,
): { params: Record<string, number>; groups: [number, number, number] } {
  for (const [name, value] of Object.entries(shape)) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`invalid ${name} ${value}`);
  }
  const { outer, extent, inner } = shape;
  if (outer * extent * inner > 0xffffffff) throw new RangeError('the view exceeds a u32 index');
  const lines = outer * inner;
  // A zero inner extent has no lines; keep the divisor non-zero.
  const params = { lines, extent, inner: Math.max(inner, 1) };
  const groups: [number, number, number] =
    strategy === 'thread'
      ? linearGrid(lines, wg)
      : [Math.min(Math.max(lines, 1), MAX_GROUPS), 1, 1];
  return { params, groups };
}
