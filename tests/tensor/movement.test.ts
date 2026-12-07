/**
 * Movement and indexing on the reference backend: views share storage and
 * launch nothing, copies land in place, indexed operations agree with their
 * definitions and adjoints, and bad indices fail without leaking.
 */
import { describe, it } from 'fino:test/test';
import type { DType } from 'internal:tensor/dtype';
import { binary, reduce } from 'internal:tensor/dispatch';
import { Plan } from 'internal:tensor/graph';
import {
  concat,
  expand,
  gather,
  indexSelect,
  permute,
  reshape,
  scatterAdd,
  scatterAddAt,
  slice,
  transpose,
} from 'internal:tensor/movement';
import { poolFor } from 'internal:tensor/pool';
import { ReferenceBackend } from 'internal:tensor/reference';
import { compose, fromValues, full, realize, type Tensor } from 'internal:tensor/tensor';
import { FakeBackend } from './fake-backend.ts';

const cpu = new ReferenceBackend();
const make = (values: (number | bigint)[], shape: number[], dtype: DType = 'f32') =>
  fromValues(cpu, values, shape, dtype);
const range = (count: number) => Array.from({ length: count }, (_, k) => k);

async function read(tensor: Tensor): Promise<{ shape: number[]; values: number[] }> {
  const data: ArrayLike<number | bigint> = await tensor.data();
  const result = { shape: [...tensor.shape], values: Array.from(data, Number) };
  tensor.dispose();
  return result;
}

/** The launches in a fake backend's log, by kind. */
const launches = (fake: FakeBackend) =>
  fake.log
    .filter((entry) => !entry.startsWith('alloc') && !entry.startsWith('free'))
    .map((entry) => entry.split(' ')[0]);

/** Whether two realized tensors share device storage. */
const shares = (a: Tensor, b: Tensor) => a.node.array!.storage === b.node.array!.storage;

describe('tensor views', () => {
  it('permutes and transposes without copying', async (t) => {
    using x = make(range(24), [2, 3, 4]);
    using p = permute(x, [2, 0, 1]);
    await realize(x, p);
    t.ok(shares(p, x));
    t.notOk(p.node.array!.isContiguous);
    const want = [];
    for (let c = 0; c < 4; c++)
      for (let a = 0; a < 2; a++) for (let b = 0; b < 3; b++) want.push(a * 12 + b * 4 + c);
    t.deepEqual(await read(p), { shape: [4, 2, 3], values: want });
    using m = make(range(6), [2, 3]);
    t.deepEqual(await read(transpose(m)), { shape: [3, 2], values: [0, 3, 1, 4, 2, 5] });
    t.deepEqual(await read(binary('add', transpose(m), 10)), {
      shape: [3, 2],
      values: [10, 13, 11, 14, 12, 15],
    });
    t.throws(() => permute(x, [0, 0, 1]), /permutation \[0, 0, 1\] repeats an axis/);
  });

  it('slices with Python semantics, backwards too', async (t) => {
    using x = make(range(12), [3, 4]);
    t.deepEqual(await read(slice(x, [{ start: 1 }, { start: 1, end: 3 }])), {
      shape: [2, 2],
      values: [5, 6, 9, 10],
    });
    t.deepEqual(await read(slice(x, [{ step: -1 }, { step: -2 }])), {
      shape: [3, 2],
      values: [11, 9, 7, 5, 3, 1],
    });
    t.deepEqual(await read(slice(x, [null, { start: 10 }])), { shape: [3, 0], values: [] });
    using tail = slice(x, [{ start: -1 }]);
    await realize(x, tail);
    t.ok(shares(tail, x));
    t.deepEqual(await read(slice(tail, [null, { start: -2 }])), {
      shape: [1, 2],
      values: [10, 11],
    });
  });

  it('expands size-1 and leading axes by re-reading elements', async (t) => {
    using column = make([1, 2, 3], [3, 1]);
    t.deepEqual(await read(expand(column, [2, -1, 2])), {
      shape: [2, 3, 2],
      values: [1, 1, 2, 2, 3, 3, 1, 1, 2, 2, 3, 3],
    });
    t.throws(() => expand(column, [4, 2]), /cannot expand|expand/);
  });

  it('launches nothing for a view', async (t) => {
    const fake = new FakeBackend();
    using x = fromValues(fake, range(6), [2, 3], 'f32');
    fake.log.length = 0;
    using v = expand(slice(transpose(x), [{ step: 2 }]), [4, 2, 2]);
    await realize(v);
    t.deepEqual(launches(fake), ['write'], 'only the upload');
    t.deepEqual([...v.shape], [4, 2, 2]);
  });
});

describe('tensor reshape', () => {
  it('views contiguous storage and copies strided storage', async (t) => {
    using x = make(range(6), [2, 3]);
    using flat = reshape(x, [-1]);
    await realize(x, flat);
    t.ok(shares(flat, x), 'a contiguous reshape is a view');
    using columns = reshape(transpose(x), [6]);
    await realize(columns);
    t.notOk(shares(columns, x), 'a strided one is copied');
    t.deepEqual(await read(columns), { shape: [6], values: [0, 3, 1, 4, 2, 5] });
    t.throws(() => reshape(x, [4, -1]), /reshape|cannot/);
  });

  it('keeps a realized view readable after its source is disposed', async (t) => {
    const x = make(range(4), [2, 2]);
    using view = transpose(x);
    await realize(x, view);
    x.dispose();
    t.deepEqual(await read(view), { shape: [2, 2], values: [0, 2, 1, 3] });
  });

  it('checks operands when composed directly', (t) => {
    using x = make(range(4), [2, 2]);
    t.throws(
      () => compose('permute', [x, x], { order: [0, 1] }),
      /permute takes 1 tensor operand\(s\)/,
    );
    t.throws(
      () => compose('expand', [x, 1], { shape: [2, 2] }),
      /expand takes 1 tensor operand\(s\)/,
    );
    t.throws(() => compose('concat', [x, 1], { axis: 0 }), /concat takes only tensor operand\(s\)/);
    t.throws(() => compose('permute', [x], { order: [1] }), /permutation/);
  });
});

describe('tensor concat', () => {
  it('joins along any axis, including strided and empty operands', async (t) => {
    using a = make(range(4), [2, 2]);
    using b = make([10, 11], [1, 2]);
    using none = make([], [0, 2]);
    t.deepEqual(await read(concat([a, none, b])), { shape: [3, 2], values: [0, 1, 2, 3, 10, 11] });
    t.deepEqual(await read(concat([transpose(a), a], 1)), {
      shape: [2, 4],
      values: [0, 2, 0, 1, 1, 3, 2, 3],
    });
    t.deepEqual(await read(concat([a], -1)), { shape: [2, 2], values: [0, 1, 2, 3] });
  });

  it('refuses mismatched operands', (t) => {
    using a = make(range(4), [2, 2]);
    t.throws(() => concat([]), /concat needs at least one tensor/);
    t.throws(
      () => concat([a, make([1, 2], [2], 'i32')]),
      /share a dtype, not f32, i32; cast them first/,
    );
    t.throws(() => concat([a, make([1, 2, 3], [1, 3])]), /concat|axis 1/);
    using elsewhere = fromValues(new ReferenceBackend(1), [1, 2], [1, 2], 'f32');
    t.throws(() => concat([a, elsewhere]), /concat operands are on cpu:0 and cpu:1/);
  });
});

describe('tensor indexing', () => {
  it('selects whole slices, with the index shape taking the axis', async (t) => {
    using table = make(range(6), [3, 2]);
    using tokens = make([2, 0, -1], [3], 'i32');
    t.deepEqual(await read(indexSelect(table, 0, tokens)), {
      shape: [3, 2],
      values: [4, 5, 0, 1, 4, 5],
    });
    using grid = make([0, 1, 1, 0], [2, 2], 'i32');
    t.deepEqual(await read(indexSelect(table, 0, grid)), {
      shape: [2, 2, 2],
      values: [0, 1, 2, 3, 2, 3, 0, 1],
    });
    using columns = make([1, 1, 0], [3], 'i32');
    t.deepEqual(await read(indexSelect(table, -1, columns)), {
      shape: [3, 3],
      values: [1, 1, 0, 3, 3, 2, 5, 5, 4],
    });
  });

  it('gathers one element per position', async (t) => {
    using logits = make([0.1, 0.9, 0.7, 0.3], [2, 2]);
    using classes = make([1, 0], [2, 1], 'i32');
    t.deepEqual(await read(gather(logits, 1, classes)), {
      shape: [2, 1],
      values: [Math.fround(0.9), Math.fround(0.7)],
    });
    t.throws(
      () => gather(logits, 1, make([0, 0, 0], [3, 1], 'i32')),
      /gather along axis 1 needs a index shaped like \[2, 2\] on every other axis, not \[3, 1\]/,
    );
  });

  it('accumulates repeated positions and leaves the base unchanged', async (t) => {
    using base = make([1, 1, 1, 1, 1, 1], [3, 2], 'i32');
    using index = make([0, 2, 0], [3], 'i32');
    using rows = make([1, 2, 10, 20, 100, 200], [3, 2], 'i32');
    t.deepEqual(await read(scatterAdd(base, 0, index, rows)), {
      shape: [3, 2],
      values: [102, 203, 1, 1, 11, 21],
    });
    t.deepEqual((await read(base)).values, [1, 1, 1, 1, 1, 1]);
    using at = make([1, 1, 0, 0], [2, 2], 'i32');
    using each = make([5, 6, 7, 8], [2, 2], 'i32');
    t.deepEqual(await read(scatterAddAt(make([0, 0, 0, 0], [2, 2], 'i32'), 1, at, each)), {
      shape: [2, 2],
      values: [0, 11, 15, 0],
    });
  });

  it('rounds an accumulated half-precision sum once', async (t) => {
    // In f16 arithmetic 2048 + 1 rounds back to 2048 each time.
    using base = full(cpu, [1], 2048, 'f16');
    using ones = full(cpu, [2], 1, 'f16');
    using twice = make([0, 0], [2], 'i32');
    t.deepEqual((await read(scatterAdd(base, 0, twice, ones))).values, [2050]);
  });

  it('pairs each taking operation with its adjoint', async (t) => {
    // <take(x), y> = <x, accumulate(0, y)> for every x and y.
    using x = make([3, -1, 4, 1, -5, 9], [3, 2]);
    using index = make([2, 0, 2, 1], [4], 'i32');
    using y = make([2, 7, 1, 8, -2, 8, 1, 8], [4, 2]);
    using zeros = full(cpu, [3, 2], 0, 'f32');
    const inner = async (a: Tensor, b: Tensor) =>
      (await read(reduce('sum', binary('mul', a, b)))).values[0];
    t.equal(
      await inner(indexSelect(x, 0, index), y),
      await inner(x, scatterAdd(zeros, 0, index, y)),
    );
    using picks = make([1, 0, 0, 0, 1, 1], [3, 2], 'i32');
    using z = make([5, 3, 5, 8, 9, 7], [3, 2]);
    t.equal(await inner(gather(x, 1, picks), z), await inner(x, scatterAddAt(zeros, 1, picks, z)));
  });

  it('refuses bad indices when composing, or out-of-range ones when realized, without leaking', async (t) => {
    using table = make(range(6), [3, 2]);
    using three = make([3], [1], 'i32');
    using minusFour = make([-4], [1], 'i32');
    using five = make([5], [1], 'i32');
    using row = make([1, 1], [1, 2]);
    const pool = poolFor(cpu);
    const baseline = pool.stats().live;
    const indexed = indexSelect(table, 0, three);
    await t.rejects(() => indexed.data(), /index 3 is out of range for an axis of 3/);
    t.notOk(indexed.realized);
    await t.rejects(() => indexSelect(table, 0, minusFour).data(), /index -4 is out of range/);
    await t.rejects(() => scatterAdd(table, 0, five, row).data(), /index 5 is out of range/);
    t.equal(pool.stats().live, baseline, 'a failed realization frees everything it made');
    t.throws(
      () => indexSelect(table, 0, make([0], [1], 'i64')),
      /needs an i32 index, not i64; cast it first/,
    );
    t.throws(
      () => scatterAdd(table, 0, make([0], [1], 'i32'), make([1, 1], [2])),
      /needs a source of \[1, 2\], not \[2\]/,
    );
    t.throws(
      () => scatterAdd(table, 0, make([0], [1], 'i32'), make([1, 1], [1, 2], 'i32')),
      /adds a i32 source into f32/,
    );
    t.throws(
      () =>
        scatterAddAt(make([1, 0], [2], 'bool'), 0, make([0], [1], 'i32'), make([1], [1], 'bool')),
      /cannot accumulate bool/,
    );
    using grid = make([0, 1, 1, 0], [2, 2], 'i32');
    t.throws(
      () => scatterAddAt(table, 1, grid, make([1, 2, 3], [3, 1])),
      /scatterAddAt needs an index and source of one shape, not \[2, 2\] and \[3, 1\]/,
    );
    t.throws(
      () => scatterAddAt(table, 1, grid, make([1, 2, 3, 4], [2, 2])),
      /scatterAddAt along axis 1 needs a source shaped like \[3, 2\] on every other axis, not \[2, 2\]/,
    );
  });

  it('composes each operation as one node', (t) => {
    using table = make(range(6), [3, 2]);
    using grid = make([0, 1, 1, 0], [2, 2], 'i32');
    using picked = indexSelect(table, 0, grid);
    using flipped = slice(transpose(picked, 0, 2), [{ step: -1 }]);
    const nodes = new Plan([flipped.node]).nodes.filter((node) => node.op !== 'upload');
    t.deepEqual(
      nodes.map((node) => [node.op, node.attrs]),
      [
        ['indexSelect', { axis: 0 }],
        ['permute', { order: [2, 1, 0] }],
        [
          'slice',
          {
            slices: [
              [1, -1, 2],
              [0, 1, 2],
              [0, 1, 2],
            ],
          },
        ],
      ],
    );
    t.deepEqual([...nodes[0]!.shape], [2, 2, 2]);
    t.equal(flipped.size, 8);
  });
});

describe('tensor indexing launches', () => {
  it('copies the base but launches no index kernel for an empty source', async (t) => {
    const fake = new FakeBackend();
    using base = fromValues(fake, [1, 2], [2], 'f32');
    using index = fromValues(fake, [], [0], 'i32');
    using src = fromValues(fake, [], [0], 'f32');
    fake.log.length = 0;
    using out = scatterAdd(base, 0, index, src);
    await realize(out);
    t.deepEqual(launches(fake), ['write', 'copyStrided']);
    t.equal(out.size, 2);
  });

  it('copies only the non-empty operands of a concat', async (t) => {
    const fake = new FakeBackend();
    using a = fromValues(fake, [1, 2], [2], 'f32');
    using none = fromValues(fake, [], [0], 'f32');
    using joined = concat([none, a, none, a]);
    fake.log.length = 0;
    await realize(joined);
    t.deepEqual(launches(fake), ['write', 'copyStrided', 'copyStrided']);
  });
});
