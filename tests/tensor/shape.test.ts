/**
 * Tensor shapes: validation, broadcasting, and the shapes movement,
 * reduction, and matrix operations produce.
 *
 * Where a shape function also says which element an index reads
 * (broadcast strides, line views, slices), the result is checked against a
 * per-element reference rather than only pinned.
 */
import { describe, it } from 'fino:test/test';
import {
  MAX_RANK,
  TensorLayout,
  broadcastAll,
  broadcastReduceAxes,
  broadcastShapes,
  broadcastStrides,
  broadcastsTo,
  checkPermutation,
  checkShape,
  concatShape,
  contiguousStrides,
  expandShape,
  formatShape,
  lineView,
  matmulShape,
  normalizeAxes,
  normalizeAxis,
  numel,
  permuteShape,
  ravel,
  reduceShape,
  resolveReshape,
  resolveSlices,
  transposeOrder,
  unravel,
  type SliceSpec,
} from 'internal:tensor/shape';

describe('tensor shape validation', () => {
  it('accepts rank 0 to the rank limit and empty axes', (t) => {
    t.deepEqual(checkShape([]), []);
    t.deepEqual(checkShape([2, 0, 3]), [2, 0, 3]);
    const eight = new Array<number>(MAX_RANK).fill(1);
    t.deepEqual(checkShape(eight), eight);
    const input = [4, 5];
    t.ok(checkShape(input) !== input, 'the result is a copy');
    t.deepEqual([numel([]), numel([2, 3, 4]), numel([5, 0])], [1, 24, 0]);
    t.equal(formatShape([2, 3]), '[2, 3]');
  });

  it('refuses what is not a shape', (t) => {
    t.throws(() => checkShape(new Array(9).fill(1)), /has rank 9; the limit is 8/);
    t.throws(() => checkShape([2, -1]), /has invalid size -1 on axis 1/);
    t.throws(() => checkShape([1.5]), /invalid size 1.5 on axis 0/);
    t.throws(() => checkShape([NaN]), /invalid size NaN/);
    t.throws(() => checkShape(['2' as unknown as number]), /invalid size 2/);
    t.throws(() => checkShape([2 ** 30, 2 ** 30]), /more elements than can be indexed/);
    t.throws(() => checkShape('2,3' as unknown as number[], 'size'), /size must be an array/);
  });
});

describe('tensor broadcasting', () => {
  it('broadcasts as NumPy does', (t) => {
    const cases: [number[], number[], number[]][] = [
      [[], [], []],
      [[], [2, 3], [2, 3]],
      [[3], [2, 3], [2, 3]],
      [
        [2, 1],
        [1, 3],
        [2, 3],
      ],
      [
        [5, 1, 4],
        [3, 1],
        [5, 3, 4],
      ],
      [[1], [0], [0]],
      [
        [0, 1],
        [1, 4],
        [0, 4],
      ],
      [
        [2, 0],
        [2, 1],
        [2, 0],
      ],
    ];
    for (const [a, b, out] of cases) {
      t.deepEqual(broadcastShapes(a, b), out, `${formatShape(a)} with ${formatShape(b)}`);
      t.deepEqual(broadcastShapes(b, a), out, 'in either order');
      t.ok(broadcastsTo(a, out) && broadcastsTo(b, out));
    }
    t.deepEqual(broadcastAll([[3], [2, 1], [4, 1, 1]]), [4, 2, 3]);
    t.deepEqual(broadcastAll([[2, 3]]), [2, 3]);
    t.throws(() => broadcastAll([]), /at least one shape/);
  });

  it('names both shapes and the result axis when they do not broadcast', (t) => {
    t.throws(
      () => broadcastShapes([2, 3], [4, 3, 2]),
      /cannot broadcast \[2, 3\] with \[4, 3, 2\]: axis 1 of the result has sizes 2 and 3/,
    );
    t.throws(() => broadcastShapes([0], [2]), /axis 0 of the result has sizes 0 and 2/);
    t.throws(() => broadcastAll([[3], [1], [4]]), /cannot broadcast \[3\] with \[4\]/);
    t.notOk(broadcastsTo([2, 3], [3]));
    t.notOk(broadcastsTo([2], [3]));
    t.notOk(broadcastsTo([3], [0]));
  });

  it('gives strides that read the element broadcasting names', (t) => {
    const cases: [number[], number[], number[]][] = [
      [
        [3, 1],
        [1, 1],
        [2, 3, 4],
      ],
      [[4], [1], [2, 3, 4]],
      [
        [2, 1, 4],
        [4, 4, 1],
        [2, 3, 4],
      ],
      [
        [1, 3],
        [3, 1],
        [5, 3],
      ],
      [[], [], [2, 2]],
      // A transposed operand: its own strides are not contiguous.
      [
        [4, 3],
        [1, 4],
        [2, 4, 3],
      ],
    ];
    for (const [shape, strides, out] of cases) {
      const seen = broadcastStrides(shape, strides, out);
      const offset = out.length - shape.length;
      const wrong: number[] = [];
      for (let i = 0; i < numel(out); i++) {
        const coords = unravel(i, out);
        const own = shape.map((size, axis) => (size === 1 ? 0 : coords[axis + offset]!));
        if (ravel(coords, seen) !== ravel(own, strides)) wrong.push(i);
      }
      t.deepEqual(wrong, [], `${formatShape(shape)} to ${formatShape(out)}`);
    }
    t.deepEqual(broadcastStrides([3, 1], [1, 1], [2, 3, 4]), [0, 1, 0]);
    t.throws(() => broadcastStrides([3], [1], [4]), /\[3\] does not broadcast to \[4\]/);
    t.throws(() => broadcastStrides([3], [1, 1], [3]), /2 strides do not describe \[3\]/);
  });

  it('finds the axes a broadcast stretched', (t) => {
    t.deepEqual(broadcastReduceAxes([3, 1], [2, 3, 4]), [0, 2]);
    t.deepEqual(broadcastReduceAxes([2, 3], [2, 3]), []);
    t.deepEqual(broadcastReduceAxes([], [2, 3]), [0, 1]);
    t.deepEqual(
      broadcastReduceAxes([1, 1], [1, 5]),
      [1],
      'a size-1 axis that stays 1 is not stretched',
    );
    t.throws(() => broadcastReduceAxes([2], [3]), /does not broadcast/);
  });
});

describe('tensor axes and reductions', () => {
  it('resolves negative axes and rejects the rest', (t) => {
    t.deepEqual([normalizeAxis(0, 3), normalizeAxis(-1, 3), normalizeAxis(-3, 3)], [0, 2, 0]);
    t.throws(() => normalizeAxis(3, 3), /axis 3 is out of range: expected -3 to 2/);
    t.throws(() => normalizeAxis(-4, 3), /axis -4 is out of range/);
    t.throws(() => normalizeAxis(0.5, 3), /axis 0.5 is out of range/);
    t.throws(() => normalizeAxis(0, 0), /a rank-0 shape has no axes/);
    t.deepEqual(normalizeAxes(undefined, 3), [0, 1, 2]);
    t.deepEqual(normalizeAxes(undefined, 0), []);
    t.deepEqual(normalizeAxes(-1, 3), [2]);
    t.deepEqual(normalizeAxes([2, -3], 3), [0, 2]);
    t.throws(() => normalizeAxes([1, -2], 3), /axis 1 is repeated/);
  });

  it('shapes reductions with and without kept axes', (t) => {
    t.deepEqual(reduceShape([2, 3, 4], [1], false), [2, 4]);
    t.deepEqual(reduceShape([2, 3, 4], [1], true), [2, 1, 4]);
    t.deepEqual(reduceShape([2, 3, 4], [0, 1, 2], false), [], 'a full reduction is rank 0');
    t.deepEqual(reduceShape([2, 3, 4], [0, 2], true), [1, 3, 1]);
    t.deepEqual(reduceShape([2, 0], [1], false), [2]);
    t.deepEqual(reduceShape([], [], true), []);
  });

  it('views a contiguous shape as lines along a run of axes', (t) => {
    const cases: [number[], number[], [number, number, number]][] = [
      [[2, 3, 4], [1], [2, 3, 4]],
      [[2, 3, 4], [2], [6, 4, 1]],
      [[2, 3, 4], [0], [1, 2, 12]],
      [
        [2, 3, 4],
        [1, 2],
        [2, 12, 1],
      ],
      [[2, 3, 4], [], [24, 1, 1]],
      [[], [], [1, 1, 1]],
      [[2, 0, 3], [1], [2, 0, 3]],
    ];
    for (const [shape, axes, [outer, extent, inner]] of cases) {
      const view = lineView(shape, axes);
      t.deepEqual(
        view,
        { outer, extent, inner },
        `${formatShape(shape)} along ${formatShape(axes)}`,
      );
      // Every element is on exactly one line, at the place the view says.
      const strides = contiguousStrides(shape);
      const lineShape = [outer, extent, inner];
      const wrong: number[] = [];
      for (let i = 0; i < numel(shape); i++) {
        const [o, e, n] = unravel(i, lineShape) as [number, number, number];
        if (o * extent * inner + e * inner + n !== ravel(unravel(i, shape), strides)) wrong.push(i);
      }
      t.deepEqual(wrong, []);
    }
    t.throws(() => lineView([2, 3, 4], [0, 2]), /axes \[0, 2\] are not one consecutive run/);
    t.throws(() => lineView([2, 3], [2]), /do not fit \[2, 3\]/);
  });
});

describe('tensor movement shapes', () => {
  it('resolves reshapes, filling in one -1', (t) => {
    t.deepEqual(resolveReshape([2, 3, 4], [6, 4]), [6, 4]);
    t.deepEqual(resolveReshape([2, 3, 4], [-1, 4]), [6, 4]);
    t.deepEqual(resolveReshape([2, 3, 4], [2, -1]), [2, 12]);
    t.deepEqual(resolveReshape([1, 1], []), [], 'one element reshapes to rank 0');
    t.deepEqual(resolveReshape([], [-1]), [1]);
    t.deepEqual(resolveReshape([0, 3], [-1, 3]), [0, 3]);
    t.throws(() => resolveReshape([2, 3], [-1, -1]), /more than one -1/);
    t.throws(() => resolveReshape([2, 3], [4, -1]), /cannot reshape \[2, 3\] to \[4, -1\]/);
    t.throws(
      () => resolveReshape([0, 3], [0, -1]),
      /cannot reshape/,
      'the hole is ambiguous beside a zero',
    );
    t.throws(() => resolveReshape([2, 3], [5]), /\[2, 3\] \(6 elements\) to \[5\] \(5 elements\)/);
    t.throws(() => resolveReshape([2, 3], [-2, -3]), /invalid size -2/);
  });

  it('permutes and transposes axes', (t) => {
    t.deepEqual(permuteShape([2, 3, 4], [2, 0, 1]), [4, 2, 3]);
    t.deepEqual(permuteShape([2, 3, 4], [-1, 0, 1]), [4, 2, 3]);
    t.deepEqual(permuteShape([], []), []);
    t.deepEqual(checkPermutation([1, -3, 2], 3), [1, 0, 2]);
    t.throws(() => permuteShape([2, 3], [0]), /has 1 axes, not 2/);
    t.throws(() => permuteShape([2, 3], [1, -1]), /\[1, -1\] repeats an axis/);
    t.throws(() => permuteShape([2, 3], [0, 2]), /axis 2 is out of range/);
    t.deepEqual(transposeOrder(4, 1, -1), [0, 3, 2, 1]);
    t.deepEqual(transposeOrder(2, 0, 0), [0, 1]);
  });

  it('slices as Python does, in both directions', (t) => {
    const indices = (size: number, spec: SliceSpec) => {
      const [slice] = resolveSlices([size], [spec]);
      return Array.from({ length: slice!.size }, (_, i) => slice!.start + i * slice!.step);
    };
    const cases: [number, SliceSpec, number[]][] = [
      [5, {}, [0, 1, 2, 3, 4]],
      [5, { start: 1, end: 4 }, [1, 2, 3]],
      [5, { start: -2 }, [3, 4]],
      [5, { end: 100 }, [0, 1, 2, 3, 4]],
      [5, { start: -100, end: 2 }, [0, 1]],
      [5, { step: 2 }, [0, 2, 4]],
      [5, { start: 1, step: 3 }, [1, 4]],
      [5, { start: 3, end: 0 }, []],
      [5, { start: 1, end: 1 }, []],
      [5, { step: -1 }, [4, 3, 2, 1, 0]],
      [5, { start: 3, step: -2 }, [3, 1]],
      [5, { start: 10, step: -1 }, [4, 3, 2, 1, 0]],
      [5, { end: -10, step: -1 }, [4, 3, 2, 1, 0]],
      [5, { start: -10, step: -1 }, []],
      [5, { start: 4, end: 1, step: -1 }, [4, 3, 2]],
      [5, { start: -1, end: -3, step: -1 }, [4, 3]],
      [5, { start: 1, end: 4, step: -1 }, []],
      [0, {}, []],
      [0, { step: -1 }, []],
    ];
    for (const [size, spec, expected] of cases) {
      t.deepEqual(indices(size, spec), expected, `${size} sliced by ${JSON.stringify(spec)}`);
    }
    t.deepEqual(
      resolveSlices([4, 6, 2], [null, { start: 1, step: 2 }]),
      [
        { start: 0, step: 1, size: 4 },
        { start: 1, step: 2, size: 3 },
        { start: 0, step: 1, size: 2 },
      ],
      'axes without a slice are kept whole',
    );
    t.throws(() => resolveSlices([4], [{ step: 0 }]), /slice step on axis 0 is zero/);
    t.throws(
      () => resolveSlices([4], [{ start: 0.5 }]),
      /slice start 0.5 on axis 0 is not an integer/,
    );
    t.throws(() => resolveSlices([4], [{}, {}]), /2 slices do not fit \[4\]/);
  });

  it('concatenates along one axis', (t) => {
    t.deepEqual(
      concatShape(
        [
          [2, 3],
          [4, 3],
          [0, 3],
        ],
        0,
      ),
      [6, 3],
    );
    t.deepEqual(
      concatShape(
        [
          [2, 3],
          [2, 1],
        ],
        -1,
      ),
      [2, 4],
    );
    t.deepEqual(concatShape([[2, 3]], 1), [2, 3]);
    t.throws(
      () =>
        concatShape(
          [
            [2, 3],
            [3, 3],
          ],
          1,
        ),
      /cannot concatenate \[3, 3\] with \[2, 3\] along axis 1/,
    );
    t.throws(
      () =>
        concatShape(
          [
            [2, 3],
            [2, 3, 1],
          ],
          0,
        ),
      /cannot concatenate/,
    );
    t.throws(() => concatShape([[], []], 0), /out of range/);
    t.throws(() => concatShape([], 0), /at least one shape/);
  });

  it('expands size-1 axes and adds leading ones', (t) => {
    t.deepEqual(expandShape([3, 1], [2, 3, 4]), [2, 3, 4]);
    t.deepEqual(expandShape([3, 1], [-1, 5]), [3, 5]);
    t.deepEqual(expandShape([1], [0]), [0]);
    t.deepEqual(expandShape([], [2, 2]), [2, 2]);
    t.throws(() => expandShape([3, 1], [-1, 3, 4]), /puts -1 on a new axis 0/);
    t.throws(() => expandShape([3, 1], [4, 4]), /cannot expand \[3, 1\] to \[4, 4\]/);
    t.throws(() => expandShape([3], [-2, 3]), /invalid size -2/);
  });
});

describe('tensor matrix multiply shapes', () => {
  it('promotes vectors and broadcasts batches as PyTorch does', (t) => {
    const cases: [number[], number[], number[], number[], boolean, boolean][] = [
      [[3], [3], [], [], true, true],
      [[2, 3], [3], [2], [], false, true],
      [[3], [3, 4], [4], [], true, false],
      [[2, 3], [3, 4], [2, 4], [], false, false],
      [[5, 1, 2, 3], [4, 3, 6], [5, 4, 2, 6], [5, 4], false, false],
      [[7, 2, 3], [3], [7, 2], [7], false, true],
      [[3], [7, 3, 4], [7, 4], [7], true, false],
      [[2, 0], [0, 3], [2, 3], [], false, false],
      [[0, 2, 3], [3, 4], [0, 2, 4], [0], false, false],
    ];
    for (const [a, b, out, batch, promotedA, promotedB] of cases) {
      const shape = matmulShape(a, b);
      t.deepEqual(
        [shape.out, shape.batch, shape.promotedA, shape.promotedB],
        [out, batch, promotedA, promotedB],
        `${formatShape(a)} @ ${formatShape(b)}`,
      );
    }
    t.deepEqual((({ m, k, n }) => [m, k, n])(matmulShape([5, 1, 2, 3], [4, 3, 6])), [2, 3, 6]);
    t.deepEqual((({ m, k, n }) => [m, k, n])(matmulShape([3], [3])), [1, 3, 1]);
  });

  it('names the disagreement when the shapes do not multiply', (t) => {
    t.throws(
      () => matmulShape([2, 3], [4, 5]),
      /cannot multiply \[2, 3\] by \[4, 5\]: the shared dimension is 3 against 4/,
    );
    t.throws(() => matmulShape([3], [4]), /the shared dimension is 3 against 4/);
    t.throws(() => matmulShape([2, 2, 3], [3, 3, 4]), /cannot broadcast \[2\] with \[3\]/);
    t.throws(() => matmulShape([], [3]), /rank 1 or more/);
  });
});

describe('tensor index arithmetic', () => {
  it('unravels and ravels row-major indices', (t) => {
    const shape = [2, 3, 4];
    const strides = contiguousStrides(shape);
    const wrong: number[] = [];
    for (let i = 0; i < numel(shape); i++)
      if (ravel(unravel(i, shape), strides) !== i) wrong.push(i);
    t.deepEqual(wrong, []);
    t.deepEqual(unravel(23, shape), [1, 2, 3]);
    t.deepEqual(unravel(0, []), []);
    t.equal(ravel([1, 2], [-2, 1], 6), 6, 'a negative stride counts back from the offset');
  });
});

describe('TensorLayout', () => {
  it('encapsulates shape, strides, offset and layout transforms', (t) => {
    const base = TensorLayout.contiguous([2, 3, 4], 5);
    t.equal(base.rank, 3);
    t.equal(base.numel, 24);
    t.equal(base.isContiguous, true);
    t.equal(base.format(), '[2, 3, 4]');
    t.deepEqual(base.strides, [12, 4, 1]);
    t.equal(base.ravel([1, 2, 3]), 5 + 23);
    t.deepEqual(base.unravel(23), [1, 2, 3]);
    t.deepEqual(base.offsetExtent(), { min: 5, max: 28 });
    t.deepEqual(base.lineView([1]), { outer: 2, extent: 3, inner: 4 });

    const perm = base.permute([2, 0, 1]);
    t.deepEqual(perm.shape, [4, 2, 3]);
    t.deepEqual(perm.strides, [1, 12, 4]);
    t.equal(perm.offset, 5);
    t.equal(perm.isContiguous, false);
    t.throws(() => perm.reshape([24]), /non-contiguous/);

    const trans = base.transpose(0, 2);
    t.deepEqual(trans.shape, [4, 3, 2]);
    t.deepEqual(trans.strides, [1, 4, 12]);

    const reshaped = base.reshape([6, -1]);
    t.deepEqual(reshaped.shape, [6, 4]);
    t.deepEqual(reshaped.strides, [4, 1]);
    t.equal(reshaped.offset, 5);

    const sliced = base.slice([{ start: 1 }, { start: 0, end: 3, step: 2 }, { step: -1 }]);
    t.deepEqual(sliced.shape, [1, 2, 4]);
    t.deepEqual(sliced.strides, [12, 8, -1]);
    t.equal(sliced.offset, 5 + 12 + 3);
    t.deepEqual(sliced.offsetExtent(), { min: 5 + 12, max: 5 + 12 + 8 + 3 });

    const visited: [number, number][] = [];
    TensorLayout.contiguous([2, 2], 10).forEachOffset((i, at) => visited.push([i, at]));
    t.deepEqual(visited, [
      [0, 10],
      [1, 11],
      [2, 12],
      [3, 13],
    ]);

    const expanded = TensorLayout.contiguous([1, 3]).expand([4, 3]);
    t.deepEqual(expanded.shape, [4, 3]);
    t.deepEqual(expanded.strides, [0, 1]);
    t.deepEqual(TensorLayout.contiguous([3]).broadcastTo([2, 3]).strides, [0, 1]);
    t.equal(TensorLayout.contiguous([2, 0]).offsetExtent(), null);
  });
});
