/** Deferred, exactly-once release of a native handle shared by the GPU layers. */
import { describe, it } from 'fino:test/test';
import { Held } from 'internal:gpu/held';

describe('gpu held handle', () => {
  it('releases at once when closed unused, and only once', (t) => {
    const released: string[] = [];
    const held = new Held('h', (handle) => released.push(handle));
    t.ok(held.close(), 'the first close reports it closed');
    t.notOk(held.close(), 'a second close is a no-op');
    t.deepEqual(released, ['h']);
    t.ok(held.closed && held.released);
  });

  it('defers the release until the last use is done', (t) => {
    const released: number[] = [];
    const held = new Held(7, (handle) => released.push(handle));
    held.use();
    held.use();
    held.close();
    t.deepEqual(released, [], 'closing while used keeps the handle');
    t.equal(held.handle, 7, 'and it stays readable for the work in flight');
    held.done();
    t.deepEqual(released, []);
    held.done();
    t.deepEqual(released, [7], 'the last done releases it');
  });

  it('never releases a handle that is still open', (t) => {
    let released = false;
    const held = new Held({}, () => (released = true));
    held.use();
    held.done();
    t.notOk(released, 'uses settling do not release an open handle');
    t.notOk(held.released);
  });
});
