import { describe, it } from 'fino:test/test';
import { Held } from 'internal:concurrency/held';
import { Held as GpuHeld } from 'internal:gpu/held';

describe('internal:concurrency/held', () => {
  it('re-exports the identical Held class from internal:gpu/held', (t) => {
    t.equal(GpuHeld, Held);
  });

  it('tracks active users, releases once when idle and closed, and resolves whenReleased()', async (t) => {
    const released: string[] = [];
    const held = new Held('ctx-1', (handle) => {
      released.push(handle);
    });
    t.equal(held.users, 0);
    held.use();
    held.use();
    t.equal(held.users, 2);

    const donePromise = held.whenReleased();
    t.equal(held.close(), true, 'first close returns true');
    t.equal(held.close(), false, 'second close returns false');
    t.ok(held.closed);
    t.notOk(held.released);
    t.deepEqual(released, []);

    held.done();
    t.equal(held.users, 1);
    t.notOk(held.released);

    held.done();
    t.equal(held.users, 0);
    t.ok(held.released);
    t.deepEqual(released, ['ctx-1']);
    await donePromise;
    await held.whenReleased();
  });

  it('awaits asynchronous release callbacks and propagates async release failures', async (t) => {
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    let released = false;
    const held = new Held('async-ctx', async () => {
      await gate;
      released = true;
    });
    const waiting = held.whenReleased();
    held.close();
    t.ok(held.released, 'release callback has been invoked');
    t.notOk(released, 'async release has not settled yet');
    finish();
    await waiting;
    t.ok(released, 'whenReleased resolves after async release completes');

    const failing = new Held('bad-ctx', async () => {
      throw new Error('async close boom');
    });
    const failingDone = failing.whenReleased();
    failing.close();
    await t.rejects(() => failingDone, /async close boom/);
    await t.rejects(() => failing.whenReleased(), /async close boom/);
  });

  it('routes synchronous release errors to whenReleased() when registered, or throws directly', async (t) => {
    const watched = new Held('sync-watched', () => {
      throw new Error('sync watched boom');
    });
    const waiting = watched.whenReleased();
    watched.close();
    await t.rejects(() => waiting, /sync watched boom/);

    const unwatched = new Held('sync-unwatched', () => {
      throw new Error('sync unwatched boom');
    });
    t.throws(() => unwatched.close(), /sync unwatched boom/);
    await t.rejects(() => unwatched.whenReleased(), /sync unwatched boom/);
  });

  it('rejects done() without a matching use()', (t) => {
    const held = new Held('h', () => {});
    t.throws(() => held.done(), RangeError);
  });
});
