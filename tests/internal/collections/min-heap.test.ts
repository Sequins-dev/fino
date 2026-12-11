import { describe, it } from 'fino:test/test';
import { MinHeap, type MinHeapIndexHooks } from 'internal:collections/min-heap';

interface Entry {
  key: number;
  seq: number;
  heapIndex: number;
}

const ENTRY_HOOKS: MinHeapIndexHooks<Entry> = {
  getIndex: (e) => e.heapIndex,
  setIndex: (e, idx) => {
    e.heapIndex = idx;
  },
};

const compareEntries = (a: Entry, b: Entry) => a.key - b.key || a.seq - b.seq;

describe('MinHeap', () => {
  it('maintains min ordering for push, peek, pop, and duplicate keys (intrusive hooks)', (t) => {
    const heap = new MinHeap<Entry>(compareEntries, ENTRY_HOOKS);
    t.equal(heap.size, 0);
    t.equal(heap.referencedCount, 0);
    t.equal(heap.peek(), undefined);
    t.equal(heap.pop(), undefined);

    const keys = [30, 10, 50, 10, 20, 40, 10, 5, 60];
    const entries: Entry[] = keys.map((key, seq) => ({ key, seq, heapIndex: -1 }));
    for (const e of entries) heap.push(e);

    t.equal(heap.size, keys.length);
    t.equal(heap.referencedCount, keys.length);
    t.equal(heap.peek()?.key, 5);
    t.equal(heap.has(entries[0]!), true);

    const popped: Array<[number, number]> = [];
    while (heap.size > 0) {
      const top = heap.peek()!;
      const item = heap.pop()!;
      t.equal(item, top, 'peek matches pop');
      t.equal(item.heapIndex, -1, 'popped item index reset to -1');
      t.equal(heap.has(item), false);
      popped.push([item.key, item.seq]);
    }
    t.deepEqual(popped, [
      [5, 7],
      [10, 1],
      [10, 3],
      [10, 6],
      [20, 4],
      [30, 0],
      [40, 5],
      [50, 2],
      [60, 8],
    ]);
    t.equal(heap.referencedCount, 0);
  });

  it('supports O(log n) indexed delete of root, middle, last, and missing items', (t) => {
    const heap = new MinHeap<Entry>(compareEntries, ENTRY_HOOKS);
    const items: Entry[] = Array.from({ length: 15 }, (_, i) => ({
      key: (i * 7) % 15,
      seq: i,
      heapIndex: -1,
    }));
    for (const item of items) heap.push(item);

    const ghost: Entry = { key: 99, seq: 99, heapIndex: -1 };
    t.equal(heap.delete(ghost), false, 'deleting absent item returns false');

    // Delete current root, a middle node, and the last item.
    const root = heap.peek()!;
    t.equal(heap.delete(root), true);
    t.equal(root.heapIndex, -1);
    t.equal(heap.delete(root), false, 'double delete returns false');

    const mid = items[7]!;
    t.equal(heap.delete(mid), true);
    const last = items[14]!;
    t.equal(heap.delete(last), true);

    t.equal(heap.size, 12);
    t.equal(heap.referencedCount, 12);

    let prev = -Infinity;
    let count = 0;
    while (heap.size > 0) {
      const next = heap.pop()!;
      t.ok(next.key >= prev, `heap order maintained (${prev} <= ${next.key})`);
      prev = next.key;
      count++;
    }
    t.equal(count, 12);
    t.equal(heap.referencedCount, 0);
  });

  it('tracks referencedCount across push, setReferenced, delete, pop, and clear', (t) => {
    const heap = new MinHeap<Entry>(compareEntries, ENTRY_HOOKS);
    const a: Entry = { key: 1, seq: 0, heapIndex: -1 };
    const b: Entry = { key: 2, seq: 1, heapIndex: -1 };
    const c: Entry = { key: 3, seq: 2, heapIndex: -1 };

    heap.push(a, true);
    heap.push(b, false);
    heap.push(c, true);
    t.equal(heap.referencedCount, 2);
    t.equal(heap.isReferenced(a), true);
    t.equal(heap.isReferenced(b), false);
    t.equal(heap.isReferenced(c), true);

    // Idempotent toggles do not corrupt referencedCount.
    t.equal(heap.setReferenced(a, true), true);
    t.equal(heap.referencedCount, 2);
    t.equal(heap.setReferenced(a, false), true);
    t.equal(heap.referencedCount, 1);
    t.equal(heap.setReferenced(a, false), true);
    t.equal(heap.referencedCount, 1);
    t.equal(heap.setReferenced(b, true), true);
    t.equal(heap.referencedCount, 2);

    // Delete unreferenced item does not change referencedCount.
    t.equal(heap.delete(a), true);
    t.equal(heap.referencedCount, 2);
    t.equal(heap.isReferenced(a), false);
    t.equal(heap.setReferenced(a, true), false, 'setReferenced returns false after removal');

    // Pop referenced item decrements referencedCount.
    t.equal(heap.pop(), b);
    t.equal(heap.referencedCount, 1);

    heap.clear();
    t.equal(heap.size, 0);
    t.equal(heap.referencedCount, 0);
    t.equal(c.heapIndex, -1);
  });

  it('re-orders items when priorities change via update() and works without hooks', (t) => {
    const heap = new MinHeap<{ id: string; prio: number }>((a, b) => a.prio - b.prio);
    const a = { id: 'a', prio: 10 };
    const b = { id: 'b', prio: 20 };
    const c = { id: 'c', prio: 30 };
    const d = { id: 'd', prio: 40 };

    heap.push(a);
    heap.push(b);
    heap.push(c);
    heap.push(d);

    // Decrease key -> sifts up to root.
    d.prio = 5;
    t.equal(heap.update(d), true);
    t.equal(heap.peek(), d);

    // Increase key -> sifts down past children.
    d.prio = 50;
    t.equal(heap.update(d), true);
    t.equal(heap.peek(), a);

    // Delete and update absent item.
    t.equal(heap.delete(b), true);
    t.equal(heap.update(b), false);

    const out: string[] = [];
    while (heap.size > 0) out.push(heap.pop()!.id);
    t.deepEqual(out, ['a', 'c', 'd']);
  });

  it('preserves heap invariants under randomized interleaved operations', (t) => {
    const heap = new MinHeap<Entry>(compareEntries, ENTRY_HOOKS);
    const active = new Set<Entry>();
    let state = 0x12345678;
    const nextRand = () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state;
    };

    const pool: Entry[] = [];
    for (let i = 0; i < 1000; i++) {
      const entry: Entry = { key: nextRand() % 500, seq: i, heapIndex: -1 };
      const ref = (i & 1) === 0;
      heap.push(entry, ref);
      active.add(entry);
      pool.push(entry);

      if (i % 3 === 0 && pool.length > 0) {
        const victim = pool[nextRand() % pool.length]!;
        if (active.delete(victim)) {
          t.equal(heap.delete(victim), true);
        }
      }
      if (i % 5 === 0 && heap.size > 0) {
        const top = heap.pop()!;
        t.equal(active.delete(top), true);
      }
    }

    t.equal(heap.size, active.size);
    let prevKey = -Infinity;
    let prevSeq = -Infinity;
    while (heap.size > 0) {
      const next = heap.pop()!;
      t.ok(
        next.key > prevKey || (next.key === prevKey && next.seq > prevSeq),
        'strict comparator order preserved',
      );
      prevKey = next.key;
      prevSeq = next.seq;
      t.equal(active.delete(next), true);
    }
    t.equal(active.size, 0);
    t.equal(heap.referencedCount, 0);
  });
});
