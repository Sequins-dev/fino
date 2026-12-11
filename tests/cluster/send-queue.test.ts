import { describe, it } from 'fino:test/test';
import { ClusterSendQueue, ClusterSession } from 'internal:cluster/webtransport-transport';
import {
  ClusterStreamFrameReader,
  decodeClusterStreamMetadata,
  type ClusterStreamMetadata,
} from 'internal:cluster/webtransport-framing';
import { decode, type ClusterMessage } from 'internal:cluster/protocol';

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

interface MockStreamRecord {
  metadata: ClusterStreamMetadata | null;
  messages: ClusterMessage[];
  aborted: boolean;
  failNextWrite: Error | null;
}

function createMockWebTransport() {
  const closedGate = Promise.withResolvers<void>();
  const streams: MockStreamRecord[] = [];
  const wt = {
    closed: closedGate.promise,
    close() {
      closedGate.resolve();
    },
    async createBidirectionalStream() {
      const record: MockStreamRecord = {
        metadata: null,
        messages: [],
        aborted: false,
        failNextWrite: null,
      };
      streams.push(record);
      const reader = new ClusterStreamFrameReader();
      return {
        writable: {
          getWriter() {
            return {
              async write(chunk: Uint8Array) {
                if (record.failNextWrite !== null) {
                  const err = record.failNextWrite;
                  record.failNextWrite = null;
                  throw err;
                }
                for (const frame of reader.push(chunk)) {
                  if (record.metadata === null) {
                    record.metadata = decodeClusterStreamMetadata(frame);
                  } else {
                    record.messages.push(decode(frame));
                  }
                }
              },
              async close() {},
              async abort() {
                record.aborted = true;
              },
              releaseLock() {},
            };
          },
        },
        readable: {
          getReader() {
            return {
              async read() {
                await closedGate.promise;
                return { done: true, value: undefined };
              },
              releaseLock() {},
            };
          },
        },
      };
    },
  };
  return { wt, streams };
}

describe('ClusterSession persistent lanes', () => {
  it('reuses one control stream and separate persistent streams per port pair', async (t) => {
    const { wt, streams } = createMockWebTransport();
    const session = new ClusterSession(wt as any, 'seed');

    await session.send({ t: 'HEARTBEAT', ts: 1 });
    await session.send({ t: 'HEARTBEAT', ts: 2 });
    await session.send({ t: 'HEARTBEAT', ts: 3 });
    t.equal(streams.length, 1, 'control messages reuse one persistent bidi stream');
    t.equal(streams[0]!.metadata?.kind, 'control');
    t.equal(streams[0]!.messages.length, 3);

    const payload = [new Uint8Array([1, 2, 3])];
    await session.send({
      t: 'PORT_MSG',
      fromPort: 'a/1',
      toPort: 'b/2',
      seq: 1,
      payload,
    });
    await session.send({
      t: 'PORT_MSG',
      fromPort: 'b/2',
      toPort: 'a/1',
      seq: 2,
      payload,
    });
    t.equal(streams.length, 2, 'same canonical port pair reuses one persistent stream');
    t.equal(streams[1]!.metadata?.kind, 'port');
    t.equal(streams[1]!.messages.length, 2);

    await session.send({
      t: 'PORT_MSG',
      fromPort: 'a/1',
      toPort: 'c/3',
      seq: 1,
      payload,
    });
    t.equal(streams.length, 3, 'distinct port pair gets its own persistent stream');
    t.equal(streams[2]!.messages.length, 1);

    session.closeTransport();
    await session.closeQueue();
  });

  it('recovers cleanly by re-opening a lane stream after a stream-level write error', async (t) => {
    const { wt, streams } = createMockWebTransport();
    const session = new ClusterSession(wt as any, 'worker');
    const payload = [new Uint8Array([4, 5, 6])];

    await session.send({
      t: 'PORT_MSG',
      fromPort: 'w/1',
      toPort: 's/2',
      seq: 1,
      payload,
    });
    t.equal(streams.length, 1);

    // Inject a stream-level reset on the open persistent stream.
    streams[0]!.failNextWrite = new Error('stream is closed');
    await session.send({
      t: 'PORT_MSG',
      fromPort: 'w/1',
      toPort: 's/2',
      seq: 2,
      payload,
    });
    t.equal(streams.length, 2, 're-opened a fresh persistent stream after stream error');
    t.ok(streams[0]!.aborted, 'discarded the failed stream');
    t.equal(streams[1]!.metadata?.kind, 'port');
    t.equal(streams[1]!.messages.length, 1);
    t.equal((streams[1]!.messages[0] as any).seq, 2);

    // Subsequent writes reuse the newly opened stream.
    await session.send({
      t: 'PORT_MSG',
      fromPort: 'w/1',
      toPort: 's/2',
      seq: 3,
      payload,
    });
    t.equal(streams.length, 2, 'reuses the recovered stream');
    t.equal(streams[1]!.messages.length, 2);

    session.closeTransport();
    await session.closeQueue();
  });
});
