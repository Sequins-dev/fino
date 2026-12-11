/**
 * Benchmarks for fino:stream, FdReader/FdWriter, BytesChannel, and WebStreams.
 *
 * Run with: ./target/release/fino bench benchmarks/stream.bench.ts
 */
import {
  BufferedBytesChannel,
  BufferedBytesReader,
  BufferedBytesWriter,
  BytesChannel,
  BytesReader,
  BytesWriter,
  Channel,
  FdReader,
  FdWriter,
  type ReadResult,
  UnboundedChannel,
} from 'fino:stream';
import { bench } from 'fino:bench';
import { os } from 'fino:process';
import { lib as fileLib } from 'internal:io/file';
import { lib as procLib } from 'internal:io/process';

const F_GETFL = 3;
const F_SETFL = 4;
const O_NONBLOCK = os === 'darwin' ? 4 : 2048;

class EmptyReader extends BytesReader {
  protected async doReadInto(_buffer: Uint8Array): Promise<ReadResult<number>> {
    return { done: true, value: undefined };
  }
}

class ChunkSourceReader extends BytesReader {
  #source: Uint8Array;
  #chunkSize: number;
  #offset = 0;

  constructor(source: Uint8Array, chunkSize: number) {
    super();
    this.#source = source;
    this.#chunkSize = chunkSize;
  }

  protected async doReadInto(buffer: Uint8Array): Promise<ReadResult<number>> {
    if (this.#offset >= this.#source.byteLength) {
      return { done: true, value: undefined };
    }
    const remaining = this.#source.byteLength - this.#offset;
    const count = Math.min(buffer.byteLength, this.#chunkSize, remaining);
    buffer.set(this.#source.subarray(this.#offset, this.#offset + count));
    this.#offset += count;
    return { done: false, value: count };
  }
}

class SinkWriter extends BytesWriter {
  bytes = 0;
  writes = 0;

  protected async doWrite(buf: Uint8Array): Promise<void> {
    this.bytes += buf.byteLength;
    this.writes++;
  }

  protected async doWritev(buffers: readonly Uint8Array[]): Promise<void> {
    for (const buf of buffers) this.bytes += buf.byteLength;
    this.writes++;
  }
}

function createNonblockingPipe(): { readFd: number; writeFd: number; close: () => void } {
  const fds = new Int32Array(2);
  const rc = procLib.symbols.pipe(fds) as number;
  if (rc !== 0) throw new Error('pipe() failed');
  const readFd = fds[0]!;
  const writeFd = fds[1]!;
  for (const fd of [readFd, writeFd]) {
    const flags = procLib.symbols.fcntl(fd, F_GETFL, 0) as number;
    procLib.symbols.fcntl(fd, F_SETFL, flags | O_NONBLOCK);
  }
  let closed = false;
  return {
    readFd,
    writeFd,
    close() {
      if (closed) return;
      closed = true;
      fileLib.symbols.close(readFd);
      fileLib.symbols.close(writeFd);
    },
  };
}

const PAYLOAD_64K = new Uint8Array(65536);
for (let i = 0; i < PAYLOAD_64K.byteLength; i++) PAYLOAD_64K[i] = i & 0xff;
const PAYLOAD_128K = new Uint8Array(131072).fill(0x5a);
const SMALL_64B = new Uint8Array(64).fill(0x61);
const CHUNK_4K = new Uint8Array(4096).fill(0x62);
const WRITEV_PARTS = [
  new Uint8Array(32).fill(0x41),
  new Uint8Array(64).fill(0x42),
  new Uint8Array(128).fill(0x43),
  new Uint8Array(256).fill(0x44),
];

const LINES_256 = new TextEncoder().encode(
  Array.from({ length: 256 }, (_, i) => `header-${i}: value-${i}-payload-data\r\n`).join(''),
);
const CRLF2 = new TextEncoder().encode('\r\n\r\n');
const DELIM_DOC = new TextEncoder().encode(
  Array.from(
    { length: 64 },
    (_, i) => `GET /path/${i} HTTP/1.1\r\nHost: example.test\r\n\r\n`,
  ).join(''),
);

bench('stream construction', (b) => {
  b.measure('BytesReader subclass construction', () => new EmptyReader());
  b.measure('BytesWriter subclass construction', () => new SinkWriter());
  b.measure('BufferedBytesReader.over', () => BufferedBytesReader.over(new EmptyReader()));
  b.measure('BufferedBytesWriter.over', () => BufferedBytesWriter.over(new SinkWriter()));
});

bench('BufferedBytesReader throughput', (b) => {
  const scratch4k = new Uint8Array(4096);

  b.measure('read() 64KiB (4KiB source chunks)', async () => {
    const reader = BufferedBytesReader.over(new ChunkSourceReader(PAYLOAD_64K, 4096));
    let total = 0;
    while (true) {
      const res = await reader.read(4096);
      if (res.done) break;
      total += res.value.byteLength;
    }
    return total;
  });

  b.measure('readInto() 64KiB (4KiB scratch)', async () => {
    const reader = BufferedBytesReader.over(new ChunkSourceReader(PAYLOAD_64K, 4096));
    let total = 0;
    while (true) {
      const res = await reader.readInto(scratch4k);
      if (res.done) break;
      total += res.value;
    }
    return total;
  });

  b.measure('readExactly(9B) x512 (H2-style frame headers)', async () => {
    const reader = BufferedBytesReader.over(new ChunkSourceReader(PAYLOAD_64K, 4096));
    let total = 0;
    for (let i = 0; i < 512; i++) {
      const frame = await reader.readExactly(9);
      if (frame === null) break;
      total += frame.byteLength;
    }
    return total;
  });

  b.measure('readExactly(16KiB) x4', async () => {
    const reader = BufferedBytesReader.over(new ChunkSourceReader(PAYLOAD_64K, 4096));
    let total = 0;
    for (let i = 0; i < 4; i++) {
      const frame = await reader.readExactly(16384);
      if (frame === null) break;
      total += frame.byteLength;
    }
    return total;
  });

  b.measure('readLine() 256 CRLF lines', async () => {
    const reader = BufferedBytesReader.over(new ChunkSourceReader(LINES_256, 1024));
    let count = 0;
    while ((await reader.readLine()) !== null) count++;
    return count;
  });

  b.measure('readUntil(CRLFCRLF) x64 across chunks', async () => {
    const reader = BufferedBytesReader.over(new ChunkSourceReader(DELIM_DOC, 256));
    let count = 0;
    while ((await reader.readUntil(CRLF2)) !== null) count++;
    return count;
  });
});

bench('BufferedBytesWriter throughput', (b) => {
  b.measure('coalesce small writes (64B x 256 + flush)', async () => {
    const sink = new SinkWriter();
    const writer = BufferedBytesWriter.over(sink);
    for (let i = 0; i < 256; i++) await writer.write(SMALL_64B);
    await writer.flush();
    return sink.bytes;
  });

  b.measure('large bypass write (128KiB)', async () => {
    const sink = new SinkWriter();
    const writer = BufferedBytesWriter.over(sink);
    await writer.write(PAYLOAD_128K);
    return sink.bytes;
  });

  b.measure('writev (4 parts x 64 + flush)', async () => {
    const sink = new SinkWriter();
    const writer = BufferedBytesWriter.over(sink);
    for (let i = 0; i < 64; i++) await writer.writev(WRITEV_PARTS);
    await writer.flush();
    return sink.bytes;
  });
});

bench('FdReader / FdWriter pipe throughput', (b) => {
  const scratch = new Uint8Array(65536);

  b.measure('pipe 4KiB round-trip', {
    setup() {
      const pipe = createNonblockingPipe();
      return {
        pipe,
        reader: new FdReader(pipe.readFd, () => {}),
        writer: new FdWriter(pipe.writeFd, () => {}),
      };
    },
    async fn({ reader, writer }) {
      const writing = (async () => {
        await writer.write(CHUNK_4K);
        await writer.flush();
      })();
      let remaining = CHUNK_4K.byteLength;
      while (remaining > 0) {
        const res = await reader.readInto(scratch.subarray(0, remaining));
        if (res.done) break;
        remaining -= res.value;
      }
      await writing;
      return CHUNK_4K.byteLength - remaining;
    },
    async teardown({ pipe, reader, writer }) {
      await reader.close();
      await writer.close();
      pipe.close();
    },
  });

  b.measure('pipe 64KiB transfer (4KiB chunks)', {
    setup() {
      const pipe = createNonblockingPipe();
      return {
        pipe,
        reader: new FdReader(pipe.readFd, () => {}),
        writer: new FdWriter(pipe.writeFd, () => {}),
      };
    },
    async fn({ reader, writer }) {
      const producer = (async () => {
        for (let i = 0; i < 16; i++) await writer.write(CHUNK_4K);
        await writer.flush();
      })();
      let remaining = 65536;
      while (remaining > 0) {
        const res = await reader.readInto(scratch.subarray(0, Math.min(remaining, 4096)));
        if (res.done) break;
        remaining -= res.value;
      }
      await producer;
    },
    async teardown({ pipe, reader, writer }) {
      await reader.close();
      await writer.close();
      pipe.close();
    },
  });
});

bench('BytesChannel throughput', (b) => {
  const scratch = new Uint8Array(4096);

  b.measure('BytesChannel rendezvous 64KiB (16x4KiB)', async () => {
    const ch = new BytesChannel();
    const consumer = (async () => {
      let total = 0;
      while (true) {
        const res = await ch.reader.readInto(scratch);
        if (res.done) break;
        total += res.value;
      }
      return total;
    })();
    for (let i = 0; i < 16; i++) await ch.writer.write(CHUNK_4K);
    await ch.writer.close();
    return consumer;
  });

  b.measure('BufferedBytesChannel 64KiB (16x4KiB)', async () => {
    const ch = new BufferedBytesChannel(16384);
    const consumer = (async () => {
      let total = 0;
      while (true) {
        const res = await ch.reader.read(4096);
        if (res.done) break;
        total += res.value.byteLength;
      }
      return total;
    })();
    for (let i = 0; i < 16; i++) await ch.writer.write(CHUNK_4K);
    await ch.writer.close();
    return consumer;
  });
});

bench('WebStreams pipeTo & CompressionStream', (b) => {
  b.measure('ReadableStream.pipeTo (256 x 4KiB)', async () => {
    let sent = 0;
    const readable = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ >= 256) {
          controller.close();
          return;
        }
        controller.enqueue(CHUNK_4K);
      },
    });
    let total = 0;
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        total += chunk.byteLength;
      },
    });
    await readable.pipeTo(writable);
    return total;
  });

  b.measure('pipeThrough CompressionStream(gzip) 64KiB', async () => {
    let sent = 0;
    const readable = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ >= 16) {
          controller.close();
          return;
        }
        controller.enqueue(CHUNK_4K);
      },
    });
    let compressedBytes = 0;
    const writable = new WritableStream<Uint8Array>({
      write(chunk) {
        compressedBytes += chunk.byteLength;
      },
    });
    await readable
      .pipeThrough(
        new CompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
      )
      .pipeTo(writable);
    return compressedBytes;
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
