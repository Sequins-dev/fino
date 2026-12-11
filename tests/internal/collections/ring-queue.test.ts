/** Direct unit tests for internal:collections/ring-queue. */
import { describe, it } from 'fino:test/test';
import { RingQueue } from 'internal:collections/ring-queue';

describe('RingQueue', () => {
  it('starts empty and returns undefined on shift/peek/at', (t) => {
    const q = new RingQueue<number>();
    t.equal(q.length, 0);
    t.equal(q.isEmpty, true);
    t.equal(q.peek(), undefined);
    t.equal(q.shift(), undefined);
    t.equal(q.at(0), undefined);
    t.equal(q.at(-1), undefined);
    t.deepEqual(q.drain(), []);
    t.deepEqual([...q], []);
  });

  it('preserves FIFO order across wrap-around and dynamic growth', (t) => {
    const q = new RingQueue<number>();
    // Trigger wrap-around before growth.
    for (let i = 0; i < 6; i++) q.push(i);
    t.equal(q.shift(), 0);
    t.equal(q.shift(), 1);
    t.equal(q.shift(), 2);
    // Push enough to wrap and trigger multiple doublings.
    for (let i = 6; i < 100; i++) q.push(i);
    t.equal(q.length, 97);
    t.equal(q.peek(), 3);
    t.equal(q.at(0), 3);
    t.equal(q.at(96), 99);
    t.equal(q.at(97), undefined);

    const out: number[] = [];
    while (!q.isEmpty) out.push(q.shift()!);
    t.equal(out.length, 97);
    t.equal(out[0], 3);
    t.equal(out[96], 99);
    t.equal(q.length, 0);
    t.equal(q.shift(), undefined);
  });

  it('supports unshift, setAt, iteration, remove, drain, and clear', (t) => {
    const q = new RingQueue<string>();
    q.push('b');
    q.push('c');
    q.unshift('a');
    t.deepEqual([...q], ['a', 'b', 'c']);

    q.setAt(1, 'B');
    t.deepEqual([...q], ['a', 'B', 'c']);
    t.throws(() => q.setAt(-1, 'x'), RangeError);
    t.throws(() => q.setAt(3, 'x'), RangeError);

    t.equal(q.remove('missing'), false);
    t.equal(q.remove('B'), true);
    t.deepEqual([...q], ['a', 'c']);
    t.equal(q.remove('a'), true);
    t.deepEqual([...q], ['c']);

    q.push('d');
    q.push('e');
    t.deepEqual(q.drain(), ['c', 'd', 'e']);
    t.equal(q.length, 0);

    q.push('x');
    q.push('y');
    q.clear();
    t.equal(q.length, 0);
    t.equal(q.peek(), undefined);
  });

  it('handles unshift triggering growth on wrapped queue', (t) => {
    const q = new RingQueue<number>();
    for (let i = 0; i < 5; i++) q.push(i);
    for (let i = 0; i < 3; i++) q.shift();
    // Now head=3, tail=5, len=2. Unshift 10 items to wrap and grow.
    for (let i = 1; i <= 10; i++) q.unshift(-i);
    t.deepEqual([...q], [-10, -9, -8, -7, -6, -5, -4, -3, -2, -1, 3, 4]);
  });

  it('handles repeated grow-and-shrink cycles without losing elements', (t) => {
    const q = new RingQueue<number>();
    for (let round = 0; round < 5; round++) {
      for (let i = 0; i < 200; i++) q.push(round * 1000 + i);
      t.equal(q.length, 200);
      for (let i = 0; i < 190; i++) {
        t.equal(q.shift(), round * 1000 + i);
      }
      t.equal(q.length, 10);
      for (let i = 190; i < 200; i++) {
        t.equal(q.shift(), round * 1000 + i);
      }
      t.equal(q.length, 0);
    }
  });
});
