import { describe, it } from 'fino:test/test';
import { ClusterSendQueue } from 'internal:cluster/webtransport-transport';

describe('ClusterSendQueue', () => {
  it('runs writes one at a time in send order', async (t) => {
    const queue = new ClusterSendQueue();
    const order: string[] = [];
    let active = 0;
    const write = (label: string) => async () => {
      t.equal(active++, 0, `${label} runs alone`);
      order.push(label);
      await Promise.resolve();
      active--;
    };
    await Promise.all([queue.send(write('a')), queue.send(write('b')), queue.send(write('c'))]);
    t.deepEqual(order, ['a', 'b', 'c']);
  });

  it('rejects the failed write to its caller without blocking later writes', async (t) => {
    const queue = new ClusterSendQueue();
    const failure = new Error('stream reset');
    const failed = queue.send(async () => {
      throw failure;
    });
    let laterRan = false;
    const later = queue.send(async () => {
      laterRan = true;
    });
    await t.rejects(
      () => failed,
      (error) => error === failure,
    );
    await later;
    t.ok(laterRan);
  });

  it('does not leak an unhandled rejection when a caller ignores the result', async (t) => {
    const queue = new ClusterSendQueue();
    let unhandled = 0;
    const onUnhandled = () => unhandled++;
    globalThis.addEventListener?.('unhandledrejection', onUnhandled);
    try {
      void queue.send(async () => {
        throw new Error('ignored failure');
      });
      await queue.close();
      for (let i = 0; i < 5; i++) await Promise.resolve();
    } finally {
      globalThis.removeEventListener?.('unhandledrejection', onUnhandled);
    }
    t.equal(unhandled, 0);
  });

  it('close waits for accepted writes and refuses new ones', async (t) => {
    const queue = new ClusterSendQueue();
    const gate = Promise.withResolvers<void>();
    let finished = false;
    void queue.send(async () => {
      await gate.promise;
      finished = true;
    });
    const closed = queue.close();
    gate.resolve();
    await closed;
    t.ok(finished);
    await t.rejects(() => queue.send(async () => {}), /closed/);
  });
});
