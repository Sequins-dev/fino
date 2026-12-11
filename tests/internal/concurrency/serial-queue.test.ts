/** Direct unit tests for internal:concurrency/serial-queue. */
import { describe, it } from 'fino:test/test';
import { SerialQueue } from 'internal:concurrency/serial-queue';

describe('SerialQueue', () => {
  it('executes uncontended sync operations inline without staying busy', async (t) => {
    const queue = new SerialQueue();
    let ran = false;
    const p = queue.run(() => {
      ran = true;
      t.equal(queue.busy, true, 'busy while running inline');
      return 42;
    });
    t.equal(ran, true, 'uncontended sync op executed immediately');
    t.equal(queue.busy, false, 'released immediately after sync return');
    t.equal(queue.pending, 0);
    t.equal(await p, 42);

    // Synchronous undefined shares the pre-resolved void promise.
    const v1 = queue.run(() => undefined);
    const v2 = queue.run(() => undefined);
    t.equal(v1, v2, 'uncontended sync void calls reuse resolved Promise');
    await v1;
  });

  it('serializes contended async operations in strict FIFO order', async (t) => {
    const queue = new SerialQueue();
    const order: string[] = [];
    const gate1 = Promise.withResolvers<void>();
    const gate2 = Promise.withResolvers<void>();

    const p1 = queue.run(async () => {
      order.push('start-1');
      await gate1.promise;
      order.push('end-1');
      return 1;
    });
    const p2 = queue.run(async () => {
      order.push('start-2');
      await gate2.promise;
      order.push('end-2');
      return 2;
    });
    const p3 = queue.run(() => {
      order.push('sync-3');
      return 3;
    });

    t.equal(queue.busy, true);
    t.equal(queue.pending, 3);
    t.deepEqual(order, ['start-1']);

    gate1.resolve();
    t.equal(await p1, 1);
    t.deepEqual(order, ['start-1', 'end-1', 'start-2']);

    gate2.resolve();
    t.deepEqual(await Promise.all([p2, p3]), [2, 3]);
    t.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2', 'sync-3']);
    t.equal(queue.busy, false);
    t.equal(queue.pending, 0);
  });

  it('isolates synchronous and asynchronous errors from later operations', async (t) => {
    const queue = new SerialQueue();
    const syncErr = new Error('sync boom');
    const asyncErr = new Error('async boom');

    await t.rejects(
      () =>
        queue.run(() => {
          throw syncErr;
        }),
      (err) => err === syncErr,
    );
    t.equal(queue.busy, false);

    const gate = Promise.withResolvers<void>();
    const p1 = queue.run(async () => {
      await gate.promise;
      throw asyncErr;
    });
    const p2 = queue.run(() => {
      throw syncErr;
    });
    const p3 = queue.run(() => 'ok');

    gate.resolve();
    await t.rejects(
      () => p1,
      (err) => err === asyncErr,
    );
    await t.rejects(
      () => p2,
      (err) => err === syncErr,
    );
    t.equal(await p3, 'ok');
    t.equal(queue.busy, false);
  });

  it('supports pre-aborted and in-queue AbortSignal cancellation', async (t) => {
    const queue = new SerialQueue();
    const preAborted = new AbortController();
    preAborted.abort(new Error('already-aborted'));

    let preRan = false;
    await t.rejects(
      () =>
        queue.run(
          () => {
            preRan = true;
          },
          { signal: preAborted.signal },
        ),
      /already-aborted/,
    );
    t.equal(preRan, false);

    const gate = Promise.withResolvers<void>();
    const p1 = queue.run(async () => {
      await gate.promise;
      return 'first';
    });

    const midAbort = new AbortController();
    let midRan = false;
    const p2 = queue.run(
      () => {
        midRan = true;
        return 'cancelled';
      },
      { signal: midAbort.signal },
    );

    const p3 = queue.run(() => 'third');

    midAbort.abort(new Error('cancelled-while-queued'));
    await t.rejects(() => p2, /cancelled-while-queued/);

    gate.resolve();
    t.equal(await p1, 'first');
    t.equal(await p3, 'third');
    t.equal(midRan, false, 'cancelled task never executed');
  });

  it('drains admitted operations before close callback and rejects later runs', async (t) => {
    const queue = new SerialQueue();
    const events: string[] = [];
    const gate = Promise.withResolvers<void>();

    const p1 = queue.run(async () => {
      events.push('op1-start');
      await gate.promise;
      events.push('op1-end');
    });
    const p2 = queue.run(() => {
      events.push('op2');
    });

    const close1 = queue.close(() => {
      events.push('closed');
    });
    const close2 = queue.close(() => {
      events.push('should-not-run');
    });
    t.equal(close1, close2, 'close is idempotent and returns the same promise');
    t.equal(queue.closed, true);

    await t.rejects(() => queue.run(() => 'late'), /closed/);

    gate.resolve();
    await Promise.all([p1, p2, close1]);
    t.deepEqual(events, ['op1-start', 'op1-end', 'op2', 'closed']);
  });

  it('handles reentrant enqueue during uncontended sync execution', async (t) => {
    const queue = new SerialQueue();
    const order: number[] = [];
    let inner!: Promise<void>;
    const outer = queue.run(() => {
      order.push(1);
      inner = queue.run(() => {
        order.push(2);
      });
    });
    await Promise.all([outer, inner]);
    t.deepEqual(order, [1, 2]);
  });
});
