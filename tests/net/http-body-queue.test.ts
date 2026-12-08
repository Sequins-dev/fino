import { describe, it } from 'fino:test/test';
import { HttpBodyQueue, HttpStreamError } from 'internal:net/http/stream';
import { H3BodyQueue } from 'internal:net/http/h3/body-queue';

const bytes = (n: number) => new Uint8Array(n);

async function collect(body: AsyncIterable<Uint8Array>): Promise<number[]> {
  const sizes: number[] = [];
  for await (const chunk of body) sizes.push(chunk.byteLength);
  return sizes;
}

describe('HttpBodyQueue', () => {
  it('is the queue HTTP/3 bodies use', (t) => {
    t.equal(H3BodyQueue, HttpBodyQueue);
  });

  it('buffers chunks, counts bytes, and resolves closed at EOF', async (t) => {
    const body = new HttpBodyQueue();
    t.ok(body.push(bytes(3)));
    t.ok(body.push(bytes(0)), 'empty chunks are accepted and ignored');
    t.ok(body.push(bytes(2)));
    t.equal(body.receivedBytes, 5);
    t.equal(body.queuedBytes, 5);
    body.close();
    await body.closed;
    t.notOk(body.push(bytes(1)), 'no pushes after close');
    t.deepEqual(await collect(body), [3, 2]);
    t.equal(body.queuedBytes, 0);
  });

  it('hands chunks to a waiting consumer without consulting the byte bound', async (t) => {
    const body = new HttpBodyQueue({ maxBufferedBytes: 4 });
    const iterator = body[Symbol.asyncIterator]();
    const next = iterator.next();
    t.ok(body.push(bytes(16)));
    t.equal((await next).value?.byteLength, 16);
    t.equal(body.queuedBytes, 0);
  });

  it('fails with flow-control when buffering would exceed the bound', async (t) => {
    const body = new HttpBodyQueue({ maxBufferedBytes: 8 });
    t.ok(body.push(bytes(5)));
    t.ok(body.push(bytes(3)), 'exactly at the bound is accepted');
    t.notOk(body.push(bytes(1)));
    t.equal(body.receivedBytes, 8, 'the refused chunk is not counted');
    await t.rejects(
      () => body.closed,
      (error) => error instanceof HttpStreamError && error.code === 'flow-control',
    );
    const iterator = body[Symbol.asyncIterator]();
    t.equal((await iterator.next()).value?.byteLength, 5, 'buffered chunks drain first');
    t.equal((await iterator.next()).value?.byteLength, 3);
    await t.rejects(
      () => iterator.next(),
      (error) => error instanceof HttpStreamError && error.code === 'flow-control',
    );
  });

  it('error() rejects pending reads, closed, and wins over later close()', async (t) => {
    const body = new HttpBodyQueue();
    const iterator = body[Symbol.asyncIterator]();
    const pending = iterator.next();
    const failure = new HttpStreamError('protocol', 'peer reset');
    body.error(failure);
    body.close();
    body.error(new Error('ignored'));
    await t.rejects(
      () => pending,
      (error) => error === failure,
    );
    await t.rejects(
      () => body.closed,
      (error) => error === failure,
    );
    t.notOk(body.push(bytes(1)));
  });

  it('cancels on early consumer exit and invokes onCancel once', async (t) => {
    const reasons: unknown[] = [];
    const body = new HttpBodyQueue({ onCancel: (reason) => void reasons.push(reason) });
    body.push(bytes(1));
    body.push(bytes(2));
    for await (const _chunk of body) break;
    t.equal(reasons.length, 1);
    t.equal(body.queuedBytes, 0, 'unread chunks are released');
    await t.rejects(
      () => body.closed,
      (error) => error instanceof HttpStreamError && error.code === 'cancelled',
    );
    t.notOk(body.push(bytes(1)));
    await t.rejects(
      () => body[Symbol.asyncIterator]().next(),
      (error) => error instanceof HttpStreamError && error.code === 'cancelled',
    );
    await body[Symbol.asyncIterator]().return!();
    t.equal(reasons.length, 1, 'an errored queue does not cancel again');
  });

  it('keeps a clean EOF when the consumer cancels after close', async (t) => {
    let cancelled = false;
    const body = new HttpBodyQueue({ onCancel: () => void (cancelled = true) });
    body.push(bytes(1));
    body.push(bytes(1));
    body.close();
    const iterator = body[Symbol.asyncIterator]();
    await iterator.next();
    await iterator.return!();
    await body.closed;
    t.notOk(cancelled);
    t.equal(body.queuedBytes, 0);
    t.deepEqual(await iterator.next(), { done: true, value: undefined });
  });

  it('passes an HttpStreamError cancellation reason through unchanged', async (t) => {
    const body = new HttpBodyQueue();
    const reason = new HttpStreamError('protocol', 'application reset');
    await body[Symbol.asyncIterator]().return!(reason);
    await t.rejects(
      () => body.closed,
      (error) => error === reason,
    );
  });
});

describe('HttpBodyQueue error reasons', () => {
  for (const [label, reason] of [
    ['undefined', undefined],
    ['null', null],
    ['a string', 'peer went away'],
  ] as const) {
    it(`fails the body when error() receives ${label}`, async (t) => {
      const body = new HttpBodyQueue();
      body.push(bytes(2));
      body.error(reason);
      const isTransport = (error: unknown) =>
        error instanceof HttpStreamError && error.code === 'transport';
      await t.rejects(() => body.closed, isTransport);
      const iterator = body[Symbol.asyncIterator]();
      t.equal((await iterator.next()).value?.byteLength, 2, 'buffered bytes still drain');
      await t.rejects(() => iterator.next(), isTransport, 'a truncated body never reads as EOF');
      body.close();
      t.notOk(body.push(bytes(1)), 'the first terminal signal still wins');
    });
  }
});
