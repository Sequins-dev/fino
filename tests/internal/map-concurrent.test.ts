import { describe, it } from 'fino:test/test';
import { mapConcurrent } from 'internal:map-concurrent';

function gate<T = void>() {
  return Promise.withResolvers<T>();
}
async function flush(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

describe('mapConcurrent', () => {
  it('bounds in-flight calls, starts in index order, and returns input order', async (t) => {
    const gates = [gate<number>(), gate<number>(), gate<number>(), gate<number>()];
    const started: number[] = [];
    let active = 0;
    let peak = 0;
    const result = mapConcurrent(['a', 'b', 'c', 'd'], 2, async (item, index) => {
      started.push(index);
      peak = Math.max(peak, ++active);
      const value = await gates[index]!.promise;
      active--;
      return `${item}${value}`;
    });
    await flush();
    t.deepEqual(started, [0, 1]);
    gates[1]!.resolve(1);
    await flush();
    t.deepEqual(started, [0, 1, 2], 'a finished slot admits the next item');
    gates[2]!.resolve(2);
    gates[3]!.resolve(3);
    gates[0]!.resolve(0);
    t.deepEqual(await result, ['a0', 'b1', 'c2', 'd3']);
    t.equal(peak, 2);
  });

  it('handles empty input, sync functions, and Infinity concurrency', async (t) => {
    t.deepEqual(await mapConcurrent([], 3, () => 1), []);
    t.deepEqual(await mapConcurrent(new Set([1, 2, 3]), Infinity, (n) => n * 2), [2, 4, 6]);
  });

  it('stops admitting after a failure and rejects once running calls settle', async (t) => {
    const slow = gate();
    const started: number[] = [];
    let slowSettled = false;
    const failure = new Error('item 1 failed');
    const result = mapConcurrent([0, 1, 2, 3], 2, async (n) => {
      started.push(n);
      if (n === 0) {
        await slow.promise;
        slowSettled = true;
      }
      if (n === 1) throw failure;
      if (n === 2) throw new Error('later failure is not reported');
      return n;
    });
    await flush();
    t.deepEqual(started, [0, 1], 'no item starts after the first failure');
    slow.resolve();
    await t.rejects(
      () => result,
      (error) => error === failure,
    );
    t.ok(slowSettled, 'running work settled before the rejection');
  });

  it('stops admitting on abort and rejects with the reason', async (t) => {
    const controller = new AbortController();
    const first = gate();
    const started: number[] = [];
    const result = mapConcurrent(
      [0, 1, 2],
      1,
      async (n) => {
        started.push(n);
        if (n === 0) await first.promise;
        return n;
      },
      { signal: controller.signal },
    );
    await flush();
    controller.abort(new Error('cancelled'));
    first.resolve();
    await t.rejects(() => result, /cancelled/);
    t.deepEqual(started, [0]);
    await t.rejects(
      () => mapConcurrent([1], 1, (n) => n, { signal: AbortSignal.abort(new Error('early')) }),
      /early/,
    );
  });

  it('rejects invalid concurrency', async (t) => {
    for (const concurrency of [0, -1, 1.5, Number.NaN])
      await t.rejects(() => mapConcurrent([1], concurrency, (n) => n), RangeError);
  });
});
