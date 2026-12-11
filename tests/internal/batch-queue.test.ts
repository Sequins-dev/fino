import { describe, it } from 'fino:test/test';
import { BatchQueue } from 'internal:batch-queue';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('BatchQueue<T>', () => {
  it('enforces maxQueueSize, tracks droppedCount, and accepts again after flush', async (t) => {
    const exported: number[][] = [];
    const queue = new BatchQueue<number>(
      async (batch) => {
        exported.push(batch);
      },
      { maxQueueSize: 3, maxExportBatchSize: 10 },
    );

    t.equal(queue.enqueue(1), true);
    t.equal(queue.enqueue(2), true);
    t.equal(queue.enqueue(3), true);
    t.equal(queue.enqueue(4), false);
    t.equal(queue.enqueue(5), false);
    t.equal(queue.size, 3);
    t.equal(queue.droppedCount, 2);

    await queue.forceFlush();
    t.equal(queue.size, 0);
    t.deepEqual(exported, [[1, 2, 3]]);

    t.equal(queue.enqueue(6), true);
    await queue.forceFlush();
    t.deepEqual(exported, [[1, 2, 3], [6]]);
    t.equal(queue.droppedCount, 2);
  });

  it('chunks queued items into FIFO slices of maxExportBatchSize', async (t) => {
    const batches: string[][] = [];
    const queue = new BatchQueue<string>(
      async (batch) => {
        batches.push(batch);
      },
      { maxQueueSize: 20, maxExportBatchSize: 2 },
    );

    for (const item of ['a', 'b', 'c', 'd', 'e']) queue.enqueue(item);
    await queue.forceFlush();

    t.deepEqual(batches, [['a', 'b'], ['c', 'd'], ['e']]);
  });

  it('flushes automatically after scheduledDelayMillis and re-arms on later enqueues', async (t) => {
    const batches: number[][] = [];
    const queue = new BatchQueue<number>(
      async (batch) => {
        batches.push(batch);
      },
      { scheduledDelayMillis: 20, maxExportBatchSize: 4 },
    );

    queue.enqueue(10);
    queue.enqueue(20);
    t.equal(batches.length, 0, 'not flushed synchronously');

    await delay(60);
    t.deepEqual(batches, [[10, 20]], 'first scheduled flush drained queue');

    queue.enqueue(30);
    await delay(60);
    t.deepEqual(batches, [[10, 20], [30]], 'timer re-armed for subsequent enqueue');
    await queue.shutdown();
  });

  it('serializes concurrent forceFlush calls without duplicating or losing items', async (t) => {
    const batches: number[][] = [];
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;

    const queue = new BatchQueue<number>(
      async (batch) => {
        calls++;
        if (calls === 1) await firstBlocked;
        batches.push(batch);
      },
      { maxExportBatchSize: 2 },
    );

    queue.enqueue(1);
    queue.enqueue(2);
    const flush1 = queue.forceFlush();
    // Enqueue while batch 1 is in flight, then start a concurrent forceFlush.
    queue.enqueue(3);
    const flush2 = queue.forceFlush();

    releaseFirst();
    await Promise.all([flush1, flush2]);

    t.deepEqual(batches, [[1, 2], [3]]);
    t.equal(queue.size, 0);
  });

  it('supports shutdown and Symbol.asyncDispose', async (t) => {
    const exported: number[][] = [];
    {
      await using queue = new BatchQueue<number>(
        async (batch) => {
          exported.push(batch);
        },
        { scheduledDelayMillis: 5000 },
      );
      queue.enqueue(7);
      queue.enqueue(8);
    }
    t.deepEqual(exported, [[7, 8]], 'asyncDispose flushed pending batch and cleared timer');
  });

  it('isolates exporter errors across chunks and timer-triggered flushes', async (t) => {
    const delivered: number[][] = [];
    const errors: string[] = [];
    let call = 0;

    const queue = new BatchQueue<number>(
      async (batch) => {
        call++;
        if (call === 1) throw new Error('chunk 1 failed');
        delivered.push(batch);
      },
      {
        maxExportBatchSize: 2,
        scheduledDelayMillis: 15,
        onError(error) {
          errors.push((error as Error).message);
        },
      },
    );

    queue.enqueue(1);
    queue.enqueue(2);
    queue.enqueue(3);
    queue.enqueue(4);

    await delay(60);

    t.deepEqual(errors, ['chunk 1 failed'], 'onError received rejected chunk error');
    t.deepEqual(delivered, [[3, 4]], 'subsequent chunk still exported after earlier failure');
    t.equal(queue.size, 0);
    await queue.shutdown();
  });

  it('drops post-shutdown enqueues without re-arming timers or calling the exporter', async (t) => {
    const exported: number[][] = [];
    const queue = new BatchQueue<number>(
      async (batch) => {
        exported.push(batch);
      },
      { scheduledDelayMillis: 15, maxExportBatchSize: 4 },
    );

    t.equal(queue.enqueue(1), true);
    await queue.shutdown();
    t.deepEqual(exported, [[1]]);

    t.equal(queue.enqueue(2), false, 'post-shutdown enqueue is rejected');
    t.equal(queue.size, 0, 'post-shutdown item is not buffered');
    await delay(40);
    t.deepEqual(exported, [[1]], 'no timer fired or exporter called after shutdown');
  });
});
