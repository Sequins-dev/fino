/**
 * Tests for internal:runtime/keyed-waiters — one-shot waiter sets by key.
 */
import { describe, it } from 'fino:test/test';
import { KeyedWaiters } from 'internal:runtime/keyed-waiters';

/** A waiter that records how it settled. */
function waiter(log: string[], name: string) {
  return {
    resolve: (value: unknown) => log.push(`${name}:resolved:${String(value)}`),
    reject: (reason: unknown) => log.push(`${name}:rejected:${String(reason)}`),
  };
}

describe('KeyedWaiters', () => {
  it('resolves every waiter on a key in order and forgets the key', (t) => {
    const table = new KeyedWaiters<number>();
    const log: string[] = [];
    const a = waiter(log, 'a');
    const b = waiter(log, 'b');
    const c = waiter(log, 'c');
    const other = waiter(log, 'other');
    t.equal(table.add(7, a.resolve, a.reject), true, 'the first waiter on a key is reported');
    t.equal(table.add(7, b.resolve, b.reject), false, 'a second waiter is not');
    table.add(7, c.resolve, c.reject);
    table.add(8, other.resolve, other.reject);
    t.equal(table.size, 2, 'size counts keys, not waiters');
    t.equal(table.count(7), 3, 'count reports every waiter on the key');
    t.equal(table.resolve(7, 42), true, 'resolving a pending key reports it');
    t.deepEqual(log, ['a:resolved:42', 'b:resolved:42', 'c:resolved:42'], 'all, in order');
    t.equal(table.has(7), false, 'the key is forgotten');
    t.equal(table.count(7), 0, 'with no waiters left');
    t.equal(table.has(8), true, 'other keys are untouched');
    t.equal(table.resolve(7, 0), false, 'resolving an empty key reports nothing');
    t.deepEqual([...table.keys()], [8], 'keys lists only pending keys');
  });

  it('rejects every waiter with its own fresh reason', (t) => {
    const table = new KeyedWaiters<void>();
    const reasons: unknown[] = [];
    table.add(
      1,
      () => {},
      (reason) => reasons.push(reason),
    );
    table.add(
      1,
      () => {},
      (reason) => reasons.push(reason),
    );
    let made = 0;
    t.equal(
      table.reject(1, () => new Error(`withdrawn ${++made}`)),
      true,
      'rejecting a pending key reports it',
    );
    t.equal(reasons.length, 2, 'both waiters rejected');
    t.notEqual(reasons[0], reasons[1], 'each waiter gets its own reason object');
    t.equal(table.has(1), false, 'the key is forgotten');
    t.equal(
      table.reject(1, () => new Error('unused')),
      false,
      'rejecting an empty key builds no reason and reports nothing',
    );
    t.equal(made, 2, 'no reason was built for the empty key');
  });

  it('removes one waiter by its resolver and reports when the key empties', (t) => {
    const table = new KeyedWaiters<string>();
    const log: string[] = [];
    const a = waiter(log, 'a');
    const b = waiter(log, 'b');
    const c = waiter(log, 'c');
    table.add(3, a.resolve, a.reject);
    table.add(3, b.resolve, b.reject);
    table.add(3, c.resolve, c.reject);
    t.equal(table.remove(3, b.resolve), false, 'removing a middle waiter leaves others');
    t.equal(table.remove(3, a.resolve), false, 'removing the first promotes the next');
    t.equal(table.count(3), 1, 'one waiter remains');
    t.equal(
      table.remove(3, () => {}),
      false,
      'an unknown resolver removes nothing',
    );
    t.equal(table.count(3), 1, 'still one waiter');
    table.resolve(3, 'x');
    t.deepEqual(log, ['c:resolved:x'], 'only the remaining waiter settles; removed ones never do');
    table.add(3, a.resolve, a.reject);
    t.equal(table.remove(3, a.resolve), true, 'removing the only waiter empties the key');
    t.equal(table.has(3), false, 'the key is forgotten');
    t.equal(table.remove(3, a.resolve), false, 'removing from an empty key reports nothing');
  });

  it('keeps the promoted waiter rejectable after the first is removed', (t) => {
    const table = new KeyedWaiters<number>();
    const log: string[] = [];
    const a = waiter(log, 'a');
    const b = waiter(log, 'b');
    table.add(5, a.resolve, a.reject);
    table.add(5, b.resolve, b.reject);
    table.remove(5, a.resolve);
    table.reject(5, () => 'gone');
    t.deepEqual(log, ['b:rejected:gone'], 'the promoted waiter carries its own rejecter');
    t.equal(table.size, 0, 'nothing is left pending');
  });
  it('reports a throwing waiter and still settles the rest', (t) => {
    const table = new KeyedWaiters<number>();
    const log: string[] = [];
    const reported: unknown[] = [];
    const scope = globalThis as { reportError?: ((error: unknown) => void) | undefined };
    const original = scope.reportError;
    scope.reportError = (error) => reported.push(error);
    try {
      const boom = new Error('boom');
      for (const key of [1, 2]) {
        table.add(
          key,
          () => {
            throw boom;
          },
          () => {
            throw boom;
          },
        );
        const after = waiter(log, `after${key}`);
        table.add(key, after.resolve, after.reject);
      }
      table.resolve(1, 9);
      table.reject(2, () => 'gone');
      t.deepEqual(log, ['after1:resolved:9', 'after2:rejected:gone'], 'later waiters settled');
      t.deepEqual(reported, [boom, boom], 'each throw was reported');
      t.equal(table.size, 0, 'both keys were forgotten');
    } finally {
      scope.reportError = original;
    }
  });
});
