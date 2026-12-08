/**
 * Benchmarks for fino:stream
 *
 * Run with: cargo run -- bench benchmarks/stream.bench.ts
 */
import {
  BufferedBytesReader,
  BufferedBytesWriter,
  BytesReader,
  BytesWriter,
  Channel,
  type ReadResult,
  UnboundedChannel,
} from 'fino:stream';
import { bench } from 'fino:bench';
class MemoryReader extends BytesReader {
  protected async doReadInto(_buffer: Uint8Array): Promise<ReadResult<number>> {
    return { done: true, value: undefined };
  }
}
class MemoryWriter extends BytesWriter {
  protected async doWrite(buf: Uint8Array): Promise<void> {
    void buf;
  }
}
bench('stream', (b) => {
  b.measure('BytesReader subclass construction', () => {
    new MemoryReader();
  });
  b.measure('BytesWriter subclass construction', () => {
    new MemoryWriter();
  });
  b.measure('BufferedBytesReader.over', () => {
    BufferedBytesReader.over(new MemoryReader());
  });
  b.measure('BufferedBytesWriter.over', () => {
    BufferedBytesWriter.over(new MemoryWriter());
  });
});
const CHANNEL_VALUES = 1000;
bench('stream channels', (b) => {
  b.measure('Channel rendezvous 1k writer/reader', async () => {
    const ch = new Channel<number>();
    const consume = (async () => {
      let n = 0;
      for await (const v of ch.reader) n += v;
      return n;
    })();
    for (let i = 0; i < CHANNEL_VALUES; i++) await ch.writer.write(i);
    await ch.writer.close();
    return consume;
  });
  b.measure('UnboundedChannel buffered 1k writer/reader', async () => {
    const ch = new UnboundedChannel<number>();
    for (let i = 0; i < CHANNEL_VALUES; i++) void ch.writer.write(i);
    void ch.writer.close();
    let n = 0;
    for await (const v of ch.reader) n += v;
    return n;
  });
  b.measure('Channel trySend/receive buffered 1k', async () => {
    const ch = new Channel<number>({ highWaterMark: Infinity });
    for (let i = 0; i < CHANNEL_VALUES; i++) ch.trySend(i);
    let n = 0;
    for (let i = 0; i < CHANNEL_VALUES; i++) n += (await ch.receive()).value!;
    return n;
  });
  b.measure('Channel receive/trySend hand-off 1k', async () => {
    const ch = new Channel<number>({ highWaterMark: Infinity });
    let n = 0;
    for (let i = 0; i < CHANNEL_VALUES; i++) {
      const next = ch.receive();
      ch.trySend(i);
      n += (await next).value!;
    }
    return n;
  });
  b.measure('Channel bounded send 1k (highWaterMark 16)', async () => {
    const ch = new Channel<number>({ highWaterMark: 16 });
    const consume = (async () => {
      let n = 0;
      for await (const v of ch) n += v;
      return n;
    })();
    for (let i = 0; i < CHANNEL_VALUES; i++) await ch.send(i);
    ch.close();
    return consume;
  });
});
