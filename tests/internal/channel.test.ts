import { describe, it } from 'fino:test/test';
import { Channel, ChannelCancelledError, UnboundedChannel } from 'fino:stream';

/** Settle state of a promise after pending microtasks run. */
async function state(promise: Promise<unknown>): Promise<'pending' | 'fulfilled' | 'rejected'> {
  let result: 'pending' | 'fulfilled' | 'rejected' = 'pending';
  promise.then(
    () => (result = 'fulfilled'),
    () => (result = 'rejected'),
  );
  for (let i = 0; i < 5; i++) await Promise.resolve();
  return result;
}

describe('Channel', () => {
  it('delivers values and serves receivers in FIFO order', async (t) => {
    const channel = new Channel<number>({ highWaterMark: Infinity });
    const first = channel.receive();
    const second = channel.receive();
    t.equal(channel.waitingReceivers, 2);
    t.ok(channel.trySend(1));
    t.ok(channel.trySend(2));
    t.ok(channel.trySend(3));
    t.deepEqual(await first, { done: false, value: 1 });
    t.deepEqual(await second, { done: false, value: 2 });
    t.deepEqual(await channel.receive(), { done: false, value: 3 });
    t.equal(channel.length, 0);
  });

  it('defaults to a rendezvous where send waits for a receiver', async (t) => {
    const channel = new Channel<string>();
    t.equal(channel.highWaterMark, 0);
    t.notOk(channel.trySend('refused'), 'trySend never parks');
    t.equal(channel.length, 0);
    const send = channel.send('a');
    t.equal(await state(send), 'pending');
    t.equal(channel.length, 1);
    t.deepEqual(await channel.receive(), { done: false, value: 'a' });
    t.equal(await state(send), 'fulfilled');
    const waiting = channel.receive();
    await channel.send('b');
    t.deepEqual(await waiting, { done: false, value: 'b' }, 'a parked receiver takes it directly');
  });

  it('applies count-based backpressure at the high-water mark', async (t) => {
    const channel = new Channel<number>({ highWaterMark: 2 });
    const sends = [channel.send(1), channel.send(2), channel.send(3), channel.send(4)];
    t.deepEqual(await Promise.all(sends.map(state)), [
      'fulfilled',
      'fulfilled',
      'pending',
      'pending',
    ]);
    t.notOk(channel.trySend(5), 'trySend cannot overtake parked sends');
    await channel.receive();
    t.deepEqual(await Promise.all(sends.map(state)), [
      'fulfilled',
      'fulfilled',
      'fulfilled',
      'pending',
    ]);
    t.deepEqual(channel.takeAll(), [2, 3, 4]);
    t.equal(await state(sends[3]!), 'fulfilled', 'takeAll releases parked sends');
  });

  it('measures capacity with a size function', async (t) => {
    const channel = new Channel<Uint8Array>({
      highWaterMark: 10,
      size: (chunk) => chunk.byteLength,
    });
    t.ok(channel.trySend(new Uint8Array(6)));
    t.notOk(channel.trySend(new Uint8Array(5)), '6 + 5 exceeds the byte budget');
    t.ok(channel.trySend(new Uint8Array(4)), '6 + 4 fits exactly');
    t.equal(channel.queuedSize, 10);
    t.equal(channel.length, 2);
    const oversized = channel.send(new Uint8Array(20));
    t.equal(await state(oversized), 'pending');
    t.equal(channel.queuedSize, 30, 'parked values count toward queuedSize');
    await channel.receive();
    t.equal(await state(oversized), 'pending', 'still over budget behind 4 bytes');
    await channel.receive();
    t.equal(await state(oversized), 'pending', 'a value larger than the mark waits for a receiver');
    t.equal((await channel.receive()).value?.byteLength, 20);
    t.equal(await state(oversized), 'fulfilled');
    t.equal(channel.queuedSize, 0);
  });

  it('hands a value to a waiting receiver even when it exceeds the budget', async (t) => {
    const channel = new Channel<Uint8Array>({ highWaterMark: 1, size: (c) => c.byteLength });
    const receive = channel.receive();
    t.ok(channel.trySend(new Uint8Array(64)));
    t.equal((await receive).value?.byteLength, 64);
  });

  it('rejects invalid capacity options and sizes', async (t) => {
    t.throws(() => new Channel({ highWaterMark: -1 }), RangeError);
    t.throws(() => new Channel({ highWaterMark: Number.NaN }), RangeError);
    const channel = new Channel<number>({ highWaterMark: 4, size: (value) => value });
    t.throws(() => channel.trySend(-1), RangeError);
    const invalid = channel.send(Number.NaN); // rejects rather than throwing
    await t.rejects(() => invalid, RangeError);
    t.equal(channel.length, 0);
  });

  it('drains queued values before a clean close reports done', async (t) => {
    const channel = new Channel<number>({ highWaterMark: Infinity });
    channel.trySend(1);
    channel.close();
    t.ok(channel.closed);
    t.notOk(channel.trySend(2));
    await t.rejects(() => channel.send(2), /Writer is closed/);
    t.deepEqual(await channel.receive(), { done: false, value: 1 });
    t.deepEqual(await channel.receive(), { done: true, value: undefined });
    t.deepEqual(await channel.receive(), { done: true, value: undefined });
  });

  it('surfaces a close error after queued values and to parked receivers', async (t) => {
    const failure = new Error('producer failed');
    const buffered = new Channel<number>({ highWaterMark: Infinity });
    buffered.trySend(1);
    buffered.close(failure);
    buffered.close(new Error('ignored'));
    t.deepEqual(await buffered.receive(), { done: false, value: 1 });
    await t.rejects(
      () => buffered.receive(),
      (error) => error === failure,
    );

    const empty = new Channel<number>();
    const parked = empty.receive();
    empty.close(failure);
    await t.rejects(
      () => parked,
      (error) => error === failure,
    );
  });

  it('keeps parked sends in place across close and resolves them as they drain', async (t) => {
    const channel = new Channel<number>();
    const send = channel.send(1);
    channel.close();
    t.equal(await state(send), 'pending');
    t.deepEqual(await channel.receive(), { done: false, value: 1 });
    t.equal(await state(send), 'fulfilled');
    t.deepEqual(await channel.receive(), { done: true, value: undefined });
  });

  it('cancel drops values, rejects parked sends, and refuses new ones', async (t) => {
    const channel = new Channel<number>({ highWaterMark: 1 });
    channel.trySend(1);
    const parked = channel.send(2);
    channel.cancel();
    t.equal(channel.length, 0);
    t.equal(channel.queuedSize, 0);
    t.ok(channel.closed);
    await t.rejects(() => parked, ChannelCancelledError);
    await t.rejects(() => channel.send(3), ChannelCancelledError);
    t.notOk(channel.trySend(3));
    t.deepEqual(await channel.receive(), { done: true, value: undefined });
  });

  it('cancel with a reason rejects parked receivers, sends, and later receives', async (t) => {
    const reason = new Error('consumer failed');
    const channel = new Channel<number>();
    const receive = channel.receive();
    channel.cancel(reason);
    channel.cancel(new Error('ignored'));
    await t.rejects(
      () => receive,
      (error) => error === reason,
    );
    await t.rejects(
      () => channel.receive(),
      (error) => error === reason,
    );
    await t.rejects(
      () => channel.send(1),
      (error) => error === reason,
    );
  });

  it('withdraws an aborted parked send without disturbing its neighbours', async (t) => {
    const channel = new Channel<string>({ highWaterMark: 1 });
    await channel.send('a');
    const controller = new AbortController();
    const b = channel.send('b', { signal: controller.signal });
    const c = channel.send('c');
    controller.abort(new Error('stop b'));
    await t.rejects(() => b, /stop b/);
    t.equal(channel.length, 2);
    t.deepEqual(await channel.receive(), { done: false, value: 'a' });
    t.equal(await state(c), 'fulfilled', 'the next parked send is admitted');
    t.deepEqual(await channel.receive(), { done: false, value: 'c' });
  });

  it('rejects already-aborted operations without changing the channel', async (t) => {
    const channel = new Channel<number>();
    const signal = AbortSignal.abort(new Error('early'));
    await t.rejects(() => channel.send(1, { signal }), /early/);
    await t.rejects(() => channel.receive({ signal }), /early/);
    t.equal(channel.length, 0);
    t.equal(channel.waitingReceivers, 0);
  });

  it('removes an aborted receiver without consuming a value', async (t) => {
    const channel = new Channel<number>({ highWaterMark: Infinity });
    const controller = new AbortController();
    const aborted = channel.receive({ signal: controller.signal });
    const kept = channel.receive();
    controller.abort(new Error('gone'));
    await t.rejects(() => aborted, /gone/);
    t.equal(channel.waitingReceivers, 1);
    channel.trySend(7);
    t.deepEqual(await kept, { done: false, value: 7 });
  });

  it('ignores an abort after the operation completed', async (t) => {
    const channel = new Channel<number>({ highWaterMark: 1 });
    const controller = new AbortController();
    const receive = channel.receive({ signal: controller.signal });
    channel.trySend(1);
    t.deepEqual(await receive, { done: false, value: 1 });
    channel.trySend(2);
    const send = channel.send(3, { signal: controller.signal });
    await channel.receive();
    await send;
    controller.abort();
    t.deepEqual(channel.takeAll(), [3], 'an admitted send keeps its value after a late abort');
  });

  it('exposes reader and writer endpoints over the same state', async (t) => {
    const channel = new Channel<number>({ highWaterMark: 1 });
    t.equal(channel.reader, channel.reader, 'endpoints are stable');
    await channel.writer.write(1);
    const close = channel.writer.close();
    t.equal(await state(close), 'pending', 'writer close waits for queued values');
    const seen: number[] = [];
    for await (const value of channel) seen.push(value);
    t.deepEqual(seen, [1]);
    await close;
  });

  it('rejects a pending writer close when the channel is cancelled', async (t) => {
    const channel = new Channel<number>({ highWaterMark: 1 });
    await channel.send(1);
    const close = channel.writer.close();
    await channel.reader.close();
    await t.rejects(() => close, ChannelCancelledError);
  });

  it('cancels on async dispose', async (t) => {
    const channel = new Channel<number>({ highWaterMark: Infinity });
    channel.trySend(1);
    {
      await using scoped = channel;
      t.equal(scoped.length, 1);
    }
    t.ok(channel.closed);
    t.equal(channel.length, 0);
    t.notOk(channel.trySend(2));
  });

  it('keeps UnboundedChannel as the Infinity specialization', async (t) => {
    const channel = new UnboundedChannel<string>({ size: (value) => value.length });
    t.ok(channel instanceof Channel);
    t.equal(channel.highWaterMark, Infinity);
    for (let i = 0; i < 1000; i++) t.ok(channel.trySend('ab'));
    t.equal(channel.queuedSize, 2000);
    t.equal(channel.takeAll().length, 1000);
  });
});

describe('Channel.take', () => {
  it('resolves bare values in FIFO order, buffered or parked', async (t) => {
    const channel = new Channel<string>({ highWaterMark: Infinity });
    channel.trySend('a');
    t.equal(await channel.take(), 'a');
    const parked = channel.take();
    channel.trySend('b');
    t.equal(await parked, 'b');
  });

  it('drains before rejecting with the close error, the way QUIC accept queues close', async (t) => {
    const channel = new Channel<string>({ highWaterMark: Infinity });
    channel.trySend('a');
    channel.close(new Error('QUIC endpoint is closed'));
    t.equal(await channel.take(), 'a');
    await t.rejects(() => channel.take(), /QUIC endpoint is closed/);
    const empty = new Channel<string>();
    const parked = empty.take();
    empty.close(new Error('QUIC connection is closed'));
    await t.rejects(() => parked, /QUIC connection is closed/);
  });

  it('rejects at a clean end instead of resolving done', async (t) => {
    const closed = new Channel<number>();
    const parked = closed.take();
    closed.close();
    await t.rejects(() => parked, /Channel is closed/);
    await t.rejects(() => closed.take(), /Channel is closed/);
    const cancelled = new Channel<number>();
    const waiting = cancelled.take();
    cancelled.cancel();
    await t.rejects(() => waiting, /Channel is closed/);
    const reason = new Error('consumer failed');
    const failed = new Channel<number>();
    failed.cancel(reason);
    await t.rejects(
      () => failed.take(),
      (error) => error === reason,
    );
  });

  it('honours abort signals like receive', async (t) => {
    const channel = new Channel<number>({ highWaterMark: Infinity });
    const controller = new AbortController();
    const aborted = channel.take({ signal: controller.signal });
    controller.abort(new Error('gone'));
    await t.rejects(() => aborted, /gone/);
    t.equal(channel.waitingReceivers, 0);
    await t.rejects(() => channel.take({ signal: AbortSignal.abort(new Error('early')) }), /early/);
  });
});

describe('Channel review regressions', () => {
  it('keeps a close error when cancelled afterwards without a reason', async (t) => {
    const failure = new Error('producer failed');
    const channel = new Channel<number>({ highWaterMark: Infinity });
    channel.trySend(1);
    channel.close(failure);
    channel.cancel();
    await t.rejects(
      () => channel.receive(),
      (error) => error === failure,
    );
    await t.rejects(
      () => channel.take(),
      (error) => error === failure,
    );
    await t.rejects(() => channel.send(2), /Writer is closed/);
  });

  it('treats zero-size values as values on a rendezvous channel', async (t) => {
    const channel = new Channel<string>({ size: () => 0 });
    t.notOk(channel.trySend('free'), 'nothing is admitted without a reader');
    const send = channel.send('free');
    t.equal(await state(send), 'pending');
    t.deepEqual(await channel.receive(), { done: false, value: 'free' });
    t.equal(await state(send), 'fulfilled');
  });

  it('admits zero-size values within a positive mark', async (t) => {
    const channel = new Channel<string>({ highWaterMark: 1, size: (v) => v.length });
    t.ok(channel.trySend('a'));
    t.ok(channel.trySend(''), 'a zero-size value fits a full but positive mark');
    t.notOk(channel.trySend('b'));
  });

  it('leaves unread values queued when a for-await loop exits early', async (t) => {
    const channel = new Channel<number>({ highWaterMark: Infinity });
    for (const value of [1, 2, 3]) channel.trySend(value);
    for await (const value of channel) {
      t.equal(value, 1);
      break;
    }
    t.notOk(channel.closed, 'breaking out does not cancel the channel');
    t.deepEqual(channel.takeAll(), [2, 3]);
  });
});
