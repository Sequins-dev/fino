import { describe, it } from 'fino:test/test';
import { ReorderBuffer } from 'internal:reorder-buffer';

describe('ReorderBuffer', () => {
  it('releases in-order values immediately', (t) => {
    const buffer = new ReorderBuffer<string>();
    t.deepEqual(buffer.accept(0, 'a'), ['a']);
    t.deepEqual(buffer.accept(1, 'b'), ['b']);
    t.equal(buffer.next, 2);
    t.equal(buffer.released, 1);
  });

  it('holds early values and releases the contiguous run when a gap fills', (t) => {
    const buffer = new ReorderBuffer<string>(1);
    t.equal(buffer.released, 0);
    t.deepEqual(buffer.accept(3, 'c'), []);
    t.deepEqual(buffer.accept(5, 'e'), []);
    t.deepEqual(buffer.accept(2, 'b'), []);
    t.equal(buffer.pending, 3);
    t.deepEqual(buffer.accept(1, 'a'), ['a', 'b', 'c']);
    t.equal(buffer.next, 4);
    t.equal(buffer.pending, 1, 'values past the next gap stay held');
    t.deepEqual(buffer.accept(4, 'd'), ['d', 'e']);
    t.equal(buffer.pending, 0);
  });

  it('ignores stale and duplicate sequences, keeping the first copy', (t) => {
    const buffer = new ReorderBuffer<string>(1);
    t.deepEqual(buffer.accept(1, 'a'), ['a']);
    t.deepEqual(buffer.accept(1, 'a again'), [], 'already released');
    t.deepEqual(buffer.accept(0, 'older'), [], 'before the first sequence');
    t.deepEqual(buffer.accept(3, 'c'), []);
    t.deepEqual(buffer.accept(3, 'c duplicate'), [], 'already held');
    t.deepEqual(buffer.accept(2, 'b'), ['b', 'c']);
  });

  it('releases undefined values held behind a gap', (t) => {
    const buffer = new ReorderBuffer<undefined>();
    t.deepEqual(buffer.accept(1, undefined), []);
    t.deepEqual(buffer.accept(0, undefined), [undefined, undefined]);
    t.equal(buffer.next, 2);
  });

  it('rejects non-integer sequence numbers', (t) => {
    t.throws(() => new ReorderBuffer(1.5), RangeError);
    const buffer = new ReorderBuffer<string>();
    t.throws(() => buffer.accept(Number.NaN, 'x'), RangeError);
    t.throws(() => buffer.accept(0.5, 'x'), RangeError);
    t.equal(buffer.pending, 0);
  });
});
