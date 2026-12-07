/**
 * Grouping a schedule into regions, over plain graphs: a node joins the one
 * consumer that reads it unless it is kept, read elsewhere, refused by
 * `joins`, or would grow a region `accepts` refuses; regions keep schedule
 * order, and every node lands in exactly one.
 */
import { describe, it } from 'fino:test/test';
import { groupRegions, type RegionGraph } from 'internal:tensor/fusion';

/** A node named `name` reading `inputs`, which may be other nodes or outside values. */
interface G {
  name: string;
  inputs: (G | string)[];
}

const n = (name: string, ...inputs: (G | string)[]): G => ({ name, inputs });

function graph(overrides: Partial<RegionGraph<G>> = {}): RegionGraph<G> {
  return {
    operands: (node) => node.inputs,
    kept: () => false,
    joins: () => true,
    accepts: () => true,
    ...overrides,
  };
}

const show = (regions: { root: G; members: readonly G[] }[]) =>
  regions.map(({ root, members }) => `${root.name}:${members.map((m) => m.name).join('')}`);

describe('groupRegions', () => {
  it('folds a chain into its last node, reading outside values freely', (t) => {
    const a = n('a', 'x');
    const b = n('b', a, 'y');
    const c = n('c', b);
    t.deepEqual(show(groupRegions([a, b, c], graph())), ['c:abc']);
  });

  it('folds a tree, its members in schedule order', (t) => {
    const a = n('a', 'x');
    const b = n('b', 'y');
    const c = n('c', b, a);
    t.deepEqual(show(groupRegions([a, b, c], graph())), ['c:abc']);
  });

  it('folds a node its consumer reads twice, once', (t) => {
    const a = n('a', 'x');
    const b = n('b', a, a);
    t.deepEqual(show(groupRegions([a, b], graph())), ['b:ab']);
  });

  it('keeps a node two consumers read, and one that is kept, as their own roots', (t) => {
    const a = n('a', 'x');
    const b = n('b', a);
    const c = n('c', a, b);
    t.deepEqual(show(groupRegions([a, b, c], graph())), ['a:a', 'c:bc']);
    const d = n('d', 'x');
    const e = n('e', d);
    t.deepEqual(show(groupRegions([d, e], graph({ kept: (node) => node === d }))), ['d:d', 'e:e']);
  });

  it('asks joins about each edge', (t) => {
    const a = n('a', 'x');
    const b = n('b', a);
    const c = n('c', b);
    const asked: string[] = [];
    const regions = groupRegions(
      [a, b, c],
      graph({
        joins: (producer, consumer) => {
          asked.push(`${producer.name}>${consumer.name}`);
          return producer !== a;
        },
      }),
    );
    t.deepEqual(asked, ['a>b', 'b>c']);
    t.deepEqual(show(regions), ['a:a', 'c:bc']);
  });

  it('stops growing a region where accepts refuses, trying operands in order', (t) => {
    const a = n('a', 'x');
    const b = n('b', 'y');
    const c = n('c', a, b);
    const regions = groupRegions(
      [a, b, c],
      graph({ accepts: (_root, members) => members.length <= 2 }),
    );
    t.deepEqual(show(regions), ['b:b', 'c:ac']);
  });

  it('leaves every node alone when nothing joins, and handles an empty schedule', (t) => {
    const a = n('a', 'x');
    const b = n('b', a);
    t.deepEqual(show(groupRegions([a, b], graph({ joins: () => false }))), ['a:a', 'b:b']);
    t.deepEqual(groupRegions([], graph()), []);
  });
});
