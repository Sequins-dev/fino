import { describe, it } from 'fino:test/test';
import { memoryStore } from 'fino:store';
import { VectorIndex, vectorScore, type VectorMetric } from 'fino:ml/vector';

describe('fino:ml/vector vectorScore', () => {
  it('scores every metric so that higher is more similar', (t) => {
    t.ok(Math.abs(vectorScore('cosine', [1, 0], [1, 1]) - Math.SQRT1_2) < 1e-12);
    t.equal(vectorScore('cosine', [0, 0], [1, 1]), 0, 'zero vectors have no direction');
    t.equal(vectorScore('dot', [1, 2], [3, 4]), 11);
    t.equal(vectorScore('l2', [0, 0], [3, 4]), -5);
    t.ok(Object.is(vectorScore('l2', [1, 1], [1, 1]), 0), 'identical vectors score +0');
    t.throws(() => vectorScore('dot', [1], [1, 2]), RangeError);
  });
});

describe('fino:ml/vector VectorIndex', () => {
  it('validates options, ids, widths, and finiteness', async (t) => {
    t.throws(() => new VectorIndex({ dimensions: 0 }), RangeError);
    t.throws(() => new VectorIndex({ dimensions: 1.5 }), RangeError);
    t.throws(
      () => new VectorIndex({ dimensions: 2, metric: 'manhattan' as VectorMetric }),
      RangeError,
    );
    const index = new VectorIndex({ dimensions: 2 });
    t.equal(index.metric, 'cosine');
    // Validation failures reject instead of throwing synchronously.
    const bad = [index.add('', [1, 0]), index.add('a', [1, 0, 0]), index.add('a', [NaN, 0])];
    await t.rejects(() => bad[0]!, TypeError);
    await t.rejects(() => bad[1]!, RangeError);
    await t.rejects(() => bad[2]!, RangeError);
    await t.rejects(() => index.add('a', [1e39, 0]), RangeError, 'float32 overflow is non-finite');
    t.throws(() => index.search([1]), RangeError);
    t.equal(index.size, 0, 'rejected adds store nothing');
  });

  it('rejects non-finite queries and never reports a NaN score', async (t) => {
    const index = new VectorIndex({ dimensions: 2 });
    await index.add('a', [1, 0]);
    t.throws(() => index.search([NaN, 0]), RangeError);
    t.throws(() => index.search([Infinity, 0]), RangeError);
    t.throws(() => index.search([1, NaN], { minScore: 0.99 }), RangeError);
    t.deepEqual(
      index.search([1, 0]).map((m) => m.score),
      [1],
    );
  });

  it('keeps memory and store in agreement when a write fails', async (t) => {
    const backing = memoryStore().namespace('vectors');
    let fail = false;
    const store = new Proxy(backing, {
      get(target, prop, receiver) {
        if ((prop === 'set' || prop === 'delete') && fail) {
          return () => Promise.reject(new Error('disk full'));
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const index = await VectorIndex.open({ dimensions: 1, store });
    await index.add('kept', [1]);
    fail = true;
    await t.rejects(() => index.add('lost', [1]), /disk full/);
    t.equal(index.has('lost'), false, 'a failed add leaves memory unchanged');
    await t.rejects(() => index.remove('kept'), /disk full/);
    t.equal(index.has('kept'), true, 'a failed remove keeps the entry');
    fail = false;
    const reopened = await VectorIndex.open({ dimensions: 1, store });
    t.deepEqual(reopened.ids(), index.ids());
  });

  it('drops and reports invalid stored entries when onInvalid is given', async (t) => {
    const store = memoryStore().namespace('vectors');
    const wide = await VectorIndex.open({ dimensions: 2, store });
    await wide.add('old', [1, 2]);
    await store.set('junk', { hello: 'world' });
    await store.set('nan', { v: 'AADAfwAAgD8=' });
    const seen: string[] = [];
    const narrow = await VectorIndex.open({
      dimensions: 3,
      store,
      onInvalid: (key, error) => seen.push(`${key}:${error.name}`),
    });
    t.equal(narrow.size, 0);
    t.deepEqual(seen.sort(), ['junk:TypeError', 'nan:RangeError', 'old:RangeError']);
    t.deepEqual(await store.list(), [], 'invalid entries are deleted');
    await narrow.add('new', [1, 2, 3]);
    t.deepEqual((await VectorIndex.open({ dimensions: 3, store })).ids(), ['new']);
  });

  it('round-trips through a snapshot and lists metadata', async (t) => {
    const index = new VectorIndex<{ n: number } | undefined>({ dimensions: 2, metric: 'l2' });
    await index.add('a', [0.1, -2], { n: 1 });
    await index.add('b', [3, 4]);
    const snapshot = structuredClone(index.snapshot());
    const copy = VectorIndex.fromSnapshot<{ n: number } | undefined>(snapshot);
    t.equal(copy.metric, 'l2');
    t.deepEqual(copy.list(), [
      { id: 'a', metadata: { n: 1 } },
      { id: 'b', metadata: undefined },
    ]);
    t.deepEqual([...copy.get('a')!.vector], [...index.get('a')!.vector]);
    t.throws(
      () => VectorIndex.fromSnapshot({ dimensions: 3, metric: 'l2', entries: snapshot.entries }),
      RangeError,
    );
  });

  it('returns the best matches per metric, ties by id, bounded by limit and minScore', async (t) => {
    const vectors: Record<string, number[]> = { b: [1, 0], a: [1, 0], c: [0, 1], d: [2, 0] };
    const cosine = new VectorIndex<string>({ dimensions: 2 });
    const dot = new VectorIndex<string>({ dimensions: 2, metric: 'dot' });
    const l2 = new VectorIndex<string>({ dimensions: 2, metric: 'l2' });
    for (const [id, v] of Object.entries(vectors)) {
      await cosine.add(id, v, id.toUpperCase());
      await dot.add(id, v, id.toUpperCase());
      await l2.add(id, v, id.toUpperCase());
    }
    t.deepEqual(
      cosine.search([3, 0]).map((m) => m.id),
      ['a', 'b', 'd', 'c'],
      'cosine ignores magnitude; ties break by id',
    );
    t.deepEqual(
      dot.search([1, 0], { limit: 2 }).map((m) => [m.id, m.score]),
      [
        ['d', 2],
        ['a', 1],
      ],
    );
    t.deepEqual(l2.search([2, 0], { limit: 1 }), [{ id: 'd', score: 0, metadata: 'D' }]);
    t.deepEqual(
      cosine.search([1, 0], { minScore: 0.5 }).map((m) => m.id),
      ['a', 'b', 'd'],
    );
    t.deepEqual(cosine.search([1, 0], { limit: 0 }), []);
    t.deepEqual(
      cosine.search([1, 0], { filter: (id, meta) => id !== 'a' && meta !== 'D' }).map((m) => m.id),
      ['b', 'c'],
    );
  });

  it('upserts, copies vectors, removes, and clears', async (t) => {
    const index = new VectorIndex({ dimensions: 2 });
    const source = new Float32Array([1, 0]);
    await index.add('a', source, 1);
    source[0] = 0;
    t.deepEqual([...index.get('a')!.vector], [1, 0], 'add copies the vector');
    const view = index.get('a')!.vector;
    view[0] = 9;
    t.deepEqual([...index.get('a')!.vector], [1, 0], 'get returns a copy');
    await index.add('a', [0, 1], 2);
    t.deepEqual(index.get('a')!.metadata, 2);
    t.equal(index.size, 1);
    t.equal(await index.remove('a'), true);
    t.equal(await index.remove('a'), false);
    t.equal(index.get('a'), null);
    await index.add('x', [1, 1]);
    await index.add('y', [1, 1]);
    t.deepEqual(index.ids(), ['x', 'y']);
    await index.clear();
    t.equal(index.size, 0);
  });

  it('persists exactly through a store and reloads on open', async (t) => {
    const store = memoryStore().namespace('vectors');
    const first = await VectorIndex.open<{ n: number }>({ dimensions: 3, metric: 'dot', store });
    const exact = new Float32Array([0.1, -1e-7, 3.4028234663852886e38]);
    await first.add('a', exact, { n: 1 });
    await first.add('b', [1, 2, 3]);
    await first.add('c', [4, 5, 6], { n: 3 });
    await first.remove('c');
    const second = await VectorIndex.open<{ n: number }>({ dimensions: 3, metric: 'dot', store });
    t.deepEqual(second.ids(), ['a', 'b']);
    t.deepEqual([...second.get('a')!.vector], [...exact], 'float32 values round-trip bit for bit');
    t.deepEqual(second.get('a')!.metadata, { n: 1 });
    t.equal(second.get('b')!.metadata, undefined);
    await second.clear();
    t.deepEqual(await store.list(), []);
  });

  it('refuses to open a store holding foreign or mismatched entries', async (t) => {
    const store = memoryStore().namespace('vectors');
    const index = await VectorIndex.open({ dimensions: 2, store });
    await index.add('a', [1, 2]);
    await t.rejects(() => VectorIndex.open({ dimensions: 3, store }), RangeError);
    await store.set('junk', { hello: 'world' });
    await t.rejects(() => VectorIndex.open({ dimensions: 2, store }), TypeError);
  });

  it('writes through to the store in call order', async (t) => {
    const store = memoryStore().namespace('vectors');
    const index = await VectorIndex.open({ dimensions: 1, store });
    await Promise.all([index.add('k', [1]), index.add('k', [2]), index.add('k', [3])]);
    const reopened = await VectorIndex.open({ dimensions: 1, store });
    t.deepEqual([...reopened.get('k')!.vector], [3]);
  });
});
