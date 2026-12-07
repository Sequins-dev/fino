/**
 * Operand layout classification for elementwise launches.
 *
 * The property that matters is that a class's index formula reads the same
 * element the operand's strides name, for every output index. The generated
 * cases check exactly that against a per-axis reference; the named cases pin
 * which class common shapes reach, since that decides how many kernels exist.
 */
import { describe, it } from 'fino:test/test';
import {
  classifyOperands,
  collapseAxes,
  contiguousStrides,
  type OperandLayout,
} from 'internal:kernel/layout';

/** Element offset an operand's own strides name for output flat index `i`. */
function referenceIndex(i: number, shape: readonly number[], strides: readonly number[]): number {
  let offset = 0;
  for (let axis = shape.length - 1; axis >= 0; axis--) {
    const size = shape[axis]!;
    offset += (i % size) * strides[axis]!;
    i = Math.floor(i / size);
  }
  return offset;
}

/** Element offset the classified layout computes for output flat index `i`. */
function classIndex(layout: OperandLayout, i: number): number {
  switch (layout.class) {
    case 'contiguous':
      return i;
    case 'scalar':
      return 0;
    case 'outerBroadcast':
      return Math.floor(i / layout.inner);
    case 'innerBroadcast':
      return i % layout.inner;
    case 'strided':
      return referenceIndex(i, layout.shape, layout.strides);
  }
}

/** Strides of an operand of `shape` broadcast against `outShape`. */
function broadcastStrides(shape: readonly number[], outShape: readonly number[]): number[] {
  const own = contiguousStrides(shape);
  const pad = outShape.length - shape.length;
  return outShape.map((_, axis) => {
    if (axis < pad) return 0;
    return shape[axis - pad] === 1 ? 0 : own[axis - pad]!;
  });
}

function classes(outShape: number[], operands: number[][]) {
  const { layouts } = classifyOperands(outShape, operands);
  return layouts.map((layout) => [layout.class, layout.inner]);
}

describe('kernel operand layouts', () => {
  it('computes row-major strides', (t) => {
    t.deepEqual(contiguousStrides([2, 3, 4]), [12, 4, 1]);
    t.deepEqual(contiguousStrides([5]), [1]);
    t.deepEqual(contiguousStrides([]), []);
  });

  it('collapses a contiguous operand of any rank to one axis', (t) => {
    const out = [2, 3, 4, 5];
    const { layouts, count } = classifyOperands(out, [contiguousStrides(out)]);
    t.equal(count, 120);
    t.equal(layouts[0]!.class, 'contiguous');
    t.deepEqual(layouts[0]!.shape, [120], 'one axis, so it shares the rank-1 kernel');
  });

  it('reaches the broadcast classes from any rank', (t) => {
    t.deepEqual(classes([4, 3], [broadcastStrides([4, 1], [4, 3])]), [['outerBroadcast', 3]]);
    t.deepEqual(classes([2, 3, 4], [broadcastStrides([2, 3, 1], [2, 3, 4])]), [
      ['outerBroadcast', 4],
    ]);
    t.deepEqual(classes([8, 16], [broadcastStrides([16], [8, 16])]), [['innerBroadcast', 16]]);
    t.deepEqual(classes([2, 3, 4, 5], [broadcastStrides([5], [2, 3, 4, 5])]), [
      ['innerBroadcast', 5],
    ]);
    t.deepEqual(classes([2, 3], [broadcastStrides([1], [2, 3])]), [['scalar', 1]]);
  });

  it('collapses jointly, so one operand can stop another merging', (t) => {
    const out = [2, 3, 4];
    const { layouts } = classifyOperands(out, [
      contiguousStrides(out),
      broadcastStrides([3, 4], out),
    ]);
    t.deepEqual(layouts[0]!.shape, [2, 12]);
    t.equal(layouts[0]!.class, 'contiguous');
    t.deepEqual([layouts[1]!.class, layouts[1]!.inner], ['innerBroadcast', 12]);
  });

  it('falls back to strided for irregular layouts', (t) => {
    t.deepEqual(classes([2, 3, 4], [broadcastStrides([2, 1, 4], [2, 3, 4])]), [['strided', 1]]);
    t.deepEqual(classes([3, 4], [[1, 3]]), [['strided', 1]], 'a transposed view');
    t.deepEqual(classes([4], [[-1]]), [['strided', 1]], 'a reversed view');
    t.deepEqual(classes([4], [[2]]), [['strided', 1]], 'every other element');
  });

  it('ignores the strides of size-one axes', (t) => {
    const { layouts } = classifyOperands(
      [4, 1, 3],
      [
        [3, 99, 1],
        [3, 0, 1],
      ],
    );
    t.deepEqual(
      layouts.map((layout) => [layout.class, layout.shape]),
      [
        ['contiguous', [12]],
        ['contiguous', [12]],
      ],
    );
  });

  it('reports one-element and empty outputs without a per-axis layout', (t) => {
    const single = classifyOperands(
      [1, 1],
      [
        [5, 7],
        [0, 0],
      ],
    );
    t.equal(single.count, 1);
    t.deepEqual(
      single.layouts.map((layout) => layout.class),
      ['scalar', 'scalar'],
    );
    const rank0 = classifyOperands([], [[]]);
    t.deepEqual([rank0.count, rank0.layouts[0]!.class], [1, 'scalar']);
    const empty = classifyOperands([3, 0], [[0, 1]]);
    t.equal(empty.count, 0);
    t.deepEqual([empty.layouts[0]!.class, empty.layouts[0]!.shape], ['contiguous', [0]]);
  });

  it('rejects malformed shapes and strides', (t) => {
    t.throws(() => classifyOperands([2, 3], [[1]]), /operand 0 has 1 strides for a rank-2/);
    t.throws(() => classifyOperands([2, -1], [[1, 1]]), /invalid axis size/);
    t.throws(() => classifyOperands([2.5], [[1]]), /invalid axis size/);
    t.throws(() => classifyOperands([2], [[0.5]]), /non-integer stride/);
    t.throws(() => collapseAxes([2], [[1, 1]]), /operand 0 has 2 strides/);
  });

  it('indexes every element the strides name, for every class', (t) => {
    // A small deterministic generator, so a failure reproduces exactly.
    let state = 0x2545f491;
    const next = (bound: number) => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return state % bound;
    };
    const seen = new Set<string>();
    for (let trial = 0; trial < 400; trial++) {
      const rank = 1 + next(4);
      const out = Array.from({ length: rank }, () => 1 + next(4));
      const operands = Array.from({ length: 1 + next(3) }, () => {
        const kind = next(3);
        if (kind === 0) {
          // Broadcast: some trailing-aligned axes kept, the rest repeated.
          const kept = out.slice(next(rank)).map((size) => (next(2) === 0 ? 1 : size));
          return broadcastStrides(kept, out);
        }
        if (kind === 1) return contiguousStrides(out);
        // A permuted view of a contiguous buffer.
        const order = out.map((_, axis) => axis).sort(() => next(3) - 1);
        const own = contiguousStrides(order.map((axis) => out[axis]!));
        return out.map((_, axis) => own[order.indexOf(axis)]!);
      });
      const { layouts, count } = classifyOperands(out, operands);
      layouts.forEach((layout, k) => {
        seen.add(layout.class);
        for (let i = 0; i < count; i++) {
          const want = referenceIndex(i, out, operands[k]!);
          const got = classIndex(layout, i);
          if (got !== want) {
            t.fail(
              `out [${out}] strides [${operands[k]}] as ${layout.class}: index ${i} read ${got}, want ${want}`,
            );
            return;
          }
        }
      });
    }
    t.deepEqual(
      [...seen].sort(),
      ['contiguous', 'innerBroadcast', 'outerBroadcast', 'scalar', 'strided'],
      'the generated cases reached every class',
    );
  });
});
