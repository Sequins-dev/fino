import { describe, it } from 'fino:test/test';
import { FencedReorderMap } from 'internal:fenced-reorder-map';

describe('FencedReorderMap', () => {
  it('releases in-order frames and fires fence immediately once lastSeq is reached', (t) => {
    const map = new FencedReorderMap<string, string, { exited: string }>(1);

    t.deepEqual(map.accept('p1', 1, 'a'), { ready: ['a'], fence: undefined });
    t.equal(map.released('p1'), 1);
    t.deepEqual(map.accept('p1', 2, 'b'), { ready: ['b'], fence: undefined });
    t.equal(map.released('p1'), 2);

    const exit = { exited: 'p1' };
    t.equal(map.fence('p1', 2, exit), exit, 'fence fires immediately when released >= lastSeq');
    t.equal(map.isFenced('p1'), true);
    t.equal(map.activeBuffers, 0, 'buffer is freed once fence fires');
    t.equal(map.pendingFences, 0);
  });

  it('holds fence until out-of-order frames fill the gap, then releases both together', (t) => {
    const map = new FencedReorderMap<string, string, string>(1);

    t.deepEqual(map.accept('p1', 2, 'second'), { ready: [], fence: undefined });
    t.equal(map.fence('p1', 2, 'done'), undefined, 'fence waits for missing seq 1');
    t.equal(map.pendingFences, 1);
    t.equal(map.isFenced('p1'), false);

    t.deepEqual(map.accept('p1', 1, 'first'), {
      ready: ['first', 'second'],
      fence: 'done',
    });
    t.equal(map.isFenced('p1'), true);
    t.equal(map.activeBuffers, 0);
    t.equal(map.pendingFences, 0);
  });

  it('fires fence immediately for zero-message streams', (t) => {
    const map = new FencedReorderMap<string, string, string>(1);
    t.equal(map.fence('empty', 0, 'exit-0'), 'exit-0');
    t.equal(map.isFenced('empty'), true);
  });

  it('drops messages above lastSeq while fenced and after exit', (t) => {
    const map = new FencedReorderMap<string, string, string>(1);

    // Frame 3 arrives even before fence(lastSeq = 2) arrives.
    t.deepEqual(map.accept('p1', 3, 'beyond-early'), { ready: [], fence: undefined });
    t.equal(map.fence('p1', 2, 'exit'), undefined);

    // Frame 4 arrives while fence(lastSeq = 2) is pending — dropped immediately.
    t.deepEqual(map.accept('p1', 4, 'beyond-pending'), { ready: [], fence: undefined });

    // Completing 2 then 1 releases only [1, 2] and fires the fence, never leaking 3.
    t.deepEqual(map.accept('p1', 2, 'two'), { ready: [], fence: undefined });
    t.deepEqual(map.accept('p1', 1, 'one'), { ready: ['one', 'two'], fence: 'exit' });

    // Late frames and duplicate fences after exit are dropped.
    t.deepEqual(map.accept('p1', 3, 'after-exit'), { ready: [], fence: undefined });
    t.deepEqual(map.accept('p1', 1, 'dup-after-exit'), { ready: [], fence: undefined });
    t.equal(map.fence('p1', 2, 'second-exit'), undefined);
  });

  it('isolates independent keys and cleans up via delete, deleteWhere, and clear', (t) => {
    const map = new FencedReorderMap<string, string, string>(1);

    map.accept('node-a/1', 2, 'a2');
    map.fence('node-a/1', 2, 'a-exit');
    map.accept('node-b/1', 1, 'b1');
    map.fence('node-b/1', 1, 'b-exit');
    map.accept('node-a/2', 2, 'a2-other');

    t.equal(map.activeBuffers, 2);
    t.equal(map.pendingFences, 1);
    t.equal(map.isFenced('node-b/1'), true);

    map.deleteWhere((key) => key.startsWith('node-a/'));
    t.equal(map.activeBuffers, 0);
    t.equal(map.pendingFences, 0);
    t.equal(map.isFenced('node-b/1'), true, 'unrelated key stays intact');

    map.delete('node-b/1');
    t.equal(map.isFenced('node-b/1'), false, 'delete clears fenced marker');

    map.accept('k', 2, 'v');
    map.fence('k', 2, 'f');
    map.clear();
    t.equal(map.activeBuffers, 0);
    t.equal(map.pendingFences, 0);
    t.equal(map.isFenced('k'), false);
  });

  it('rejects non-integer sequence bounds', (t) => {
    t.throws(() => new FencedReorderMap(1.5), RangeError);
    const map = new FencedReorderMap<string, string, string>(1);
    t.throws(() => map.accept('k', 1.2, 'x'), RangeError);
    t.throws(() => map.fence('k', Number.NaN, 'f'), RangeError);
  });
});
