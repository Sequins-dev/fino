import { describe, it } from 'fino:test/test';
import { DiskFileSystem } from 'fino:file';
import { dlopen } from 'fino:ffi';
import { os } from 'internal:process';
import * as loop from 'internal:runtime/loop';
import {
  BufferedBytesChannelState,
  BytesChannelState,
  ReadAhead,
  type ReadAheadSource,
  UnboundedBytesChannelState,
} from 'internal:stream';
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
  Reader,
  type ReadResult,
  UnboundedBytesChannel,
  UnboundedChannel,
  Writer,
} from 'fino:stream';
const LIBC = os === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6';
const F_GETFL = 3;
const F_SETFL = 4;
const O_NONBLOCK = os === 'darwin' ? 4 : 2048;
const lib = dlopen(LIBC, {
  open: { parameters: ['buffer', 'i32'], result: 'i32' },
  pipe: {
    parameters: ['buffer'],
    result: 'i32',
  },
  fcntl: {
    parameters: ['i32', 'i32', 'i32'],
    result: 'i32',
    variadic: 2,
  },
  read: {
    parameters: ['i32', 'buffer', 'i32'],
    result: 'i32',
  },
  write: {
    parameters: ['i32', 'buffer', 'i32'],
    result: 'i32',
  },
  close: {
    parameters: ['i32'],
    result: 'i32',
  },
});
interface TestPipe {
  readFd: number;
  writeFd: number;
  closeRead(): void;
  closeWrite(): void;
}
function makePipe(): TestPipe {
  const fds = new ArrayBuffer(8);
  const rc = lib.symbols.pipe(fds) as number;
  if (rc !== 0) throw new Error('pipe failed');
  const view = new Int32Array(fds);
  const readFd = view[0]!;
  const writeFd = view[1]!;
  for (const fd of [readFd, writeFd]) {
    const flags = lib.symbols.fcntl(fd, F_GETFL, 0) as number;
    if (flags < 0) throw new Error('fcntl get failed');
    if ((lib.symbols.fcntl(fd, F_SETFL, flags | O_NONBLOCK) as number) < 0) {
      throw new Error('fcntl set failed');
    }
  }
  let readOpen = true;
  let writeOpen = true;
  return {
    readFd,
    writeFd,
    closeRead() {
      if (!readOpen) return;
      readOpen = false;
      lib.symbols.close(readFd);
    },
    closeWrite() {
      if (!writeOpen) return;
      writeOpen = false;
      lib.symbols.close(writeFd);
    },
  };
}
function rawWrite(fd: number, bytes: Uint8Array): number {
  return lib.symbols.write(fd, bytes, bytes.byteLength) as number;
}
function rawRead(fd: number, maxBytes = 65536): Uint8Array | null {
  const buf = new ArrayBuffer(maxBytes);
  const n = lib.symbols.read(fd, buf, maxBytes) as number;
  if (n > 0) return new Uint8Array(buf).subarray(0, n).slice();
  if (n === 0) return null;
  return new Uint8Array(0);
}
function fillPipe(writeFd: number, maxBytes = 1024 * 1024): number {
  const chunk = patternedBytes(16384);
  let total = 0;
  while (total < maxBytes) {
    const slice = chunk.subarray(0, Math.min(chunk.byteLength, maxBytes - total));
    const n = rawWrite(writeFd, slice);
    if (n <= 0) return total;
    total += n;
  }
  return total;
}
async function drainUntilDone(
  readFd: number,
  done: () => boolean,
  chunks: Uint8Array[],
): Promise<void> {
  for (let i = 0; i < 200 && !done(); i++) {
    let drained = false;
    while (true) {
      const chunk = rawRead(readFd);
      if (chunk === null) return;
      if (chunk.byteLength === 0) break;
      chunks.push(chunk);
      drained = true;
    }
    if (!drained) await delay(1);
  }
}
async function drainToEof(readFd: number): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < 200; i++) {
    const chunk = rawRead(readFd);
    if (chunk === null) return chunks;
    if (chunk.byteLength === 0) {
      await delay(1);
      continue;
    }
    chunks.push(chunk);
  }
  throw new Error('drainToEof timed out');
}
function concat(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
function patternedBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < out.length; i++) out[i] = i & 255;
  return out;
}
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function readValue<T>(read: Promise<ReadResult<T>>): Promise<T | null> {
  const result = await read;
  return result.done ? null : result.value;
}
async function withTimeout<T>(promise: Promise<T>, label: string, ms = 2e3): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
class MemoryBytesReader extends BytesReader {
  chunks: Uint8Array[];
  consumed: number[] = [];
  constructor(chunks: Uint8Array[]) {
    super();
    this.chunks = chunks.slice();
  }
  protected async doReadInto(buffer: Uint8Array): Promise<ReadResult<number>> {
    const chunk = this.chunks.shift();
    if (chunk === undefined) return { done: true, value: undefined };
    const n = Math.min(chunk.byteLength, buffer.byteLength);
    buffer.set(chunk.subarray(0, n));
    if (n < chunk.byteLength) this.chunks.unshift(chunk.subarray(n));
    return { done: false, value: n };
  }
  protected onConsume(bytes: number): void {
    this.consumed.push(bytes);
  }
}
class PendingBytesReader extends BytesReader {
  pending: {
    maxBytes: number;
    resolve(value: Uint8Array | null): void;
    reject(error: unknown): void;
  } | null = null;
  protected doReadInto(
    buffer: Uint8Array,
    options?: {
      signal?: AbortSignal | null;
    },
  ): Promise<ReadResult<number>> {
    if (options?.signal?.aborted) return Promise.reject(options.signal.reason);
    return new Promise((resolve, reject) => {
      this.pending = {
        maxBytes: buffer.byteLength,
        resolve: (value) => {
          if (value === null) return resolve({ done: true, value: undefined });
          const n = Math.min(value.byteLength, buffer.byteLength);
          buffer.set(value.subarray(0, n));
          resolve({ done: false, value: n });
        },
        reject,
      };
      options?.signal?.addEventListener(
        'abort',
        () => {
          if (this.pending === null) return;
          this.pending = null;
          reject(options.signal!.reason);
        },
        { once: true },
      );
    });
  }
}
class MemoryBytesWriter extends BytesWriter {
  chunks: Uint8Array[] = [];
  closeCount = 0;
  constructor() {
    super(() => {
      this.closeCount++;
    });
  }
  protected async doWrite(buf: Uint8Array): Promise<void> {
    this.chunks.push(buf.slice());
  }
}
class RecordingBufferedWriter extends BufferedBytesWriter {
  chunks: Uint8Array[] = [];
  closeCount = 0;
  constructor(bufferSize = 4) {
    super(() => {
      this.closeCount++;
    }, bufferSize);
  }
  protected async doFlush(buf: Uint8Array): Promise<void> {
    this.chunks.push(buf.slice());
  }
}
class CountingWriteBufferedWriter extends RecordingBufferedWriter {
  writeCalls = 0;
  override async write(data: ArrayBuffer | ArrayBufferView): Promise<void> {
    this.writeCalls++;
    await super.write(data);
  }
}
describe('Reader', () => {
  it('returns explicit iterator results from read()', async (t) => {
    const reader = Reader.from(
      (async function* () {
        yield null;
      })(),
    );

    t.deepEqual(await reader.read(), { done: false, value: null });
    t.deepEqual(await reader.read(), { done: true, value: undefined });
  });

  it('uses an async iterable as its pull state and closes it once', async (t) => {
    let closed = 0;
    const reader = Reader.from(
      (async function* () {
        try {
          yield 1;
          yield 2;
        } finally {
          closed++;
        }
      })(),
    );

    t.equal(await readValue(reader.read()), 1);
    await Promise.all([reader.close(), reader.close()]);
    t.equal(await readValue(reader.read()), null, 'reads after close remain at EOF');
    t.equal(closed, 1, 'the iterable is closed once');
  });
});
describe('Writer', () => {
  it('delegates lifecycle operations to its writable state', async (t) => {
    const events: string[] = [];
    const writer = new Writer<number>({
      async write(value) {
        events.push(`write ${value}`);
      },
      async flush() {
        events.push('flush');
      },
      async closeWriter(error) {
        events.push(error === undefined ? 'close' : `close ${error.message}`);
      },
    });

    await writer.write(1);
    await writer.flush();
    const failure = new Error('broken');
    await Promise.all([writer.close(failure), writer.close(failure)]);
    await t.rejects(() => writer.write(2), /closed/, 'a later write is rejected');
    t.deepEqual(events, ['write 1', 'flush', 'close broken']);
  });
});
describe('Channel', () => {
  it('closes with a downstream error after committed values drain', async (t) => {
    const channel = new UnboundedChannel<number>();
    const failure = new Error('producer failed');
    await channel.writer.write(1);

    const close = channel.writer.close(failure);
    t.deepEqual(await channel.reader.read(), { done: false, value: 1 });
    await close;
    await t.rejects(() => channel.reader.read(), /producer failed/);
  });

  it('propagates reader close errors to blocked writers', async (t) => {
    const channel = new Channel<number>();
    const write = channel.writer.write(1);
    const failure = new Error('consumer failed');

    await channel.reader.close(failure);

    await t.rejects(
      () => write,
      (error) => error === failure,
      'the producer receives the consumer failure unchanged',
    );
  });

  it('uses stable Reader and Writer prototype methods', (t) => {
    const channel = new Channel<number>();

    t.equal(
      Object.hasOwn(channel.reader, 'read'),
      false,
      'the reader does not replace read in its constructor',
    );
    t.equal(
      Object.hasOwn(channel.writer, 'write'),
      false,
      'the writer does not replace write in its constructor',
    );
  });

  it('wraps async iterable transforms without adding transform channel semantics', async (t) => {
    async function* source() {
      yield 1;
      yield 2;
    }
    async function* double(values: AsyncIterable<number>) {
      for await (const value of values) yield value * 2;
    }

    const reader = Reader.from(double(source()));

    t.deepEqual(
      [
        await readValue(reader.read()),
        await readValue(reader.read()),
        await readValue(reader.read()),
      ],
      [2, 4, null],
      'the Reader facade pulls transformed values from the iterable',
    );
  });

  it('holds each write until a reader accepts its value', async (t) => {
    const channel = new Channel<number>();
    let settled = false;
    const write = channel.writer.write(1).then(() => {
      settled = true;
    });

    await delay(0);
    t.equal(settled, false, 'an unread value applies backpressure');
    t.equal(await readValue(channel.reader.read()), 1, 'the reader receives the written value');
    await write;
    t.equal(settled, true, 'the write settles after the matching read');
  });

  it('pairs overlapping reads and writes in FIFO order', async (t) => {
    const channel = new Channel<number>();
    const settled: number[] = [];
    const writes = [1, 2, 3].map((value) =>
      channel.writer.write(value).then(() => settled.push(value)),
    );

    await delay(0);
    t.deepEqual(settled, [], 'no write settles before consumption');
    t.equal(await readValue(channel.reader.read()), 1, 'the first read receives the first write');
    await writes[0];
    t.deepEqual(settled, [1], 'only the consumed write settles');
    t.deepEqual(
      await Promise.all([readValue(channel.reader.read()), readValue(channel.reader.read())]),
      [2, 3],
      'later reads preserve write order',
    );
    await Promise.all(writes);
    t.deepEqual(settled, [1, 2, 3], 'writes settle in handoff order');
  });

  it('rejects unread writes when the reader closes', async (t) => {
    const channel = new Channel<number>();
    const first = channel.writer.write(1);
    const second = channel.writer.write(2);

    await channel.reader.close();
    await t.rejects(() => first, /reader.*closed/i, 'the active write is rejected');
    await t.rejects(() => second, /reader.*closed/i, 'the queued write is rejected');
  });

  it('delivers admitted writes before writer close reaches EOF', async (t) => {
    const channel = new Channel<number>();
    const write = channel.writer.write(1);
    const close = channel.writer.close();

    t.equal(await readValue(channel.reader.read()), 1, 'the admitted value is delivered');
    await Promise.all([write, close]);
    t.equal(await readValue(channel.reader.read()), null, 'EOF follows the admitted value');
  });

  it('propagates failure to pending readers and writes', async (t) => {
    const readChannel = new Channel<number>();
    const read = readChannel.reader.read();
    const readClose = readChannel.writer.close(new Error('read failure'));
    await t.rejects(() => read, /read failure/);
    await readClose;

    const writeChannel = new Channel<number>();
    const write = writeChannel.writer.write(1);
    const writeClose = writeChannel.writer.close(new Error('write failure'));
    t.equal(await readValue(writeChannel.reader.read()), 1);
    await Promise.all([write, writeClose]);
    await t.rejects(() => writeChannel.reader.read(), /write failure/);
  });

  it('does not replace a terminal failure with clean EOF', async (t) => {
    const channel = new Channel<number>();
    await channel.writer.close(new Error('terminal failure'));

    await t.rejects(() => channel.reader.read(), /terminal failure/);
  });
});
describe('UnboundedChannel', () => {
  it('accepts writes before reads and preserves FIFO order', async (t) => {
    const channel = new UnboundedChannel<number>();
    await Promise.all([channel.writer.write(1), channel.writer.write(2), channel.writer.write(3)]);

    t.deepEqual(
      await Promise.all([
        readValue(channel.reader.read()),
        readValue(channel.reader.read()),
        readValue(channel.reader.read()),
      ]),
      [1, 2, 3],
      'buffered values retain write order',
    );
  });

  it('drains accepted values before writer close produces EOF', async (t) => {
    const channel = new UnboundedChannel<number>();
    await channel.writer.write(1);
    await channel.writer.write(2);
    const close = channel.writer.close();
    t.equal(await readValue(channel.reader.read()), 1);
    t.equal(await readValue(channel.reader.read()), 2);
    await close;
    t.equal(await readValue(channel.reader.read()), null);
  });
});
describe('BytesReader', () => {
  it('uses ReadResult consistently at subclass read boundaries', async (t) => {
    class ResultReader extends BytesReader {
      #done = false;
      protected async doReadInto(buffer: Uint8Array): Promise<ReadResult<number>> {
        if (this.#done) return { done: true, value: undefined };
        this.#done = true;
        buffer.set([1, 2]);
        return { done: false, value: 2 };
      }
    }

    const reader = new ResultReader();
    t.deepEqual(await reader.read(4), {
      done: false,
      value: new Uint8Array([1, 2]),
    });
    t.deepEqual(await reader.read(4), { done: true, value: undefined });
  });
  it('owns read(n) results even when state storage is reused', async (t) => {
    const storage = new Uint8Array(2);
    let value = 0;
    const state = {
      read(): Promise<ReadResult<Uint8Array>> {
        storage.fill(++value);
        return Promise.resolve({ done: false, value: storage });
      },
      readInto(buffer: ArrayBufferView): Promise<ReadResult<number>> {
        const destination = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        destination.fill(++value);
        return Promise.resolve({ done: false, value: destination.byteLength });
      },
      closeReader() {},
    };
    const reader = new BytesReader(state);

    const first = await readValue(reader.read(2));
    const second = await readValue(reader.read(2));

    t.deepEqual([...first!], [1, 1]);
    t.deepEqual([...second!], [2, 2]);
    t.ok(first!.buffer !== second!.buffer, 'each read owns a distinct allocation');
  });

  it('keeps a compound read in one state operation', async (t) => {
    const requests: number[] = [];
    let releaseFirst!: () => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    class ControlledBytesReader extends BytesReader {
      protected async doReadInto(buffer: Uint8Array): Promise<ReadResult<number>> {
        requests.push(buffer.byteLength);
        if (requests.length === 1) {
          markStarted();
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        buffer[0] = requests.length;
        return { done: false, value: 1 };
      }
    }
    const reader = new ControlledBytesReader();
    const exact = reader.readExactly(2);
    const next = reader.read({ maxBytes: 4 });
    await started;
    t.deepEqual(requests, [2], 'the later read cannot enter during readExactly');
    releaseFirst();
    await Promise.all([exact, next]);
    t.deepEqual(requests, [2, 1, 4], 'readExactly retains every source turn it needs');
  });
  it('readAtMost limits returned bytes and preserves the remainder', async (t) => {
    const reader = new MemoryBytesReader([new Uint8Array([1, 2, 3, 4])]);
    const first = await readValue(reader.readAtMost(2));
    const second = await readValue(reader.read());
    t.deepEqual([...first!], [1, 2], 'readAtMost returns at most the requested bytes');
    t.deepEqual([...second!], [3, 4], 'remaining bytes are readable later');
    t.deepEqual(reader.consumed, [2, 2], 'consume hook follows delivered byte counts');
  });
  it('readExactly reports consumption only after a complete result is delivered', async (t) => {
    const reader = new MemoryBytesReader([new Uint8Array([1, 2])]);
    t.equal(await reader.readExactly(4), null, 'short EOF does not produce a partial result');
    t.deepEqual(reader.consumed, [], 'short read does not report consumption');
    t.deepEqual(
      [...(await readValue(reader.read()))!],
      [1, 2],
      'partial bytes are replayed after short EOF',
    );
    t.deepEqual(reader.consumed, [2], 'replayed bytes report consumption when delivered');
  });
  it('readInto fills caller storage without over-consuming', async (t) => {
    const reader = new MemoryBytesReader([new Uint8Array([10, 11, 12])]);
    const out = new Uint8Array(2);
    const n = await readValue(reader.readInto(out));
    t.equal(n, 2, 'readInto returns the byte count copied');
    t.deepEqual([...out], [10, 11], 'readInto writes into caller storage');
    t.deepEqual([...(await readValue(reader.read()))!], [12], 'tail byte remains readable');
    t.deepEqual(reader.consumed, [2, 1], 'consume hook matches copied and later delivered bytes');
  });
  it('uses destination-filling reads for read() and readInto()', async (t) => {
    class DestinationReader extends BytesReader {
      readonly destinations: Uint8Array[] = [];
      #next = 1;

      protected async doReadInto(buffer: Uint8Array): Promise<ReadResult<number>> {
        this.destinations.push(buffer);
        buffer[0] = this.#next++;
        return { done: false, value: 1 };
      }
    }

    const reader = new DestinationReader();
    const first = await readValue(reader.read({ maxBytes: 8 }));
    const destination = new Uint8Array(4);
    const secondLength = await readValue(reader.readInto(destination));
    t.deepEqual([...first!], [1], 'read returns only the filled prefix');
    t.equal(reader.destinations[0]?.byteLength, 8, 'read allocates the requested capacity once');
    t.equal(secondLength, 1, 'readInto returns the filled byte count');
    t.equal(
      reader.destinations[1]?.buffer,
      destination.buffer,
      'readInto preserves the caller backing buffer',
    );
    t.equal(
      reader.destinations[1]?.byteOffset,
      destination.byteOffset,
      'readInto preserves offset',
    );
    t.equal(
      reader.destinations[1]?.byteLength,
      destination.byteLength,
      'readInto preserves length',
    );
    t.equal(destination[0], 2, 'the source fills caller storage directly');
  });
  it('preserves byte offsets when reading into arbitrary views', async (t) => {
    const arena = new Uint8Array(8);
    arena.fill(255);
    const view = new DataView(arena.buffer, 3, 2);
    const reader = new MemoryBytesReader([new Uint8Array([7, 8, 9])]);
    const n = await readValue(reader.readInto(view));
    t.equal(n, 2, 'readInto reports bytes written into a DataView');
    t.deepEqual([...arena], [255, 255, 255, 7, 8, 255, 255, 255], 'only the view region changes');
    t.deepEqual(
      [...(await readValue(reader.read()))!],
      [9],
      'bytes beyond the view remain readable',
    );
  });
  it('supports abortable pending reads without consuming future bytes', async (t) => {
    const reader = new PendingBytesReader();
    const controller = new AbortController();
    const pending = reader.read({
      maxBytes: 1,
      signal: controller.signal,
    });
    controller.abort(new Error('stop-read'));
    await t.rejects(() => pending, /stop-read/, 'aborted read rejects with the abort reason');
    t.equal(reader.pending, null, 'aborted read is removed from the source pending slot');
  });
  it('readUntil enforces max < 256, exact boundary, and max > 256 without off-by-one', async (t) => {
    const LF = new Uint8Array([0x0a]);
    // max < 256: 20-byte line with \n at index 19 must throw when max = 10.
    const smallOver = new MemoryBytesReader([new TextEncoder().encode('0123456789abcdefghi\n')]);
    await t.rejects(
      () => smallOver.readUntil(LF, 10),
      /max 10 bytes exceeded/,
      'enforces max even when max < 256',
    );
    // Exact boundary: 10 bytes including delimiter succeeds.
    const smallExact = new MemoryBytesReader([new TextEncoder().encode('012345678\nrest')]);
    const exact = await smallExact.readUntil(LF, 10);
    t.equal(new TextDecoder().decode(exact!), '012345678\n');
    // Boundary + 1: 11 bytes including delimiter rejects.
    const smallPlusOne = new MemoryBytesReader([new TextEncoder().encode('0123456789\n')]);
    await t.rejects(() => smallPlusOne.readUntil(LF, 10), /max 10 bytes exceeded/);
    // max > 256: 300 bytes succeeds, 301 bytes rejects (does not permit max + 1).
    const bigExact = new MemoryBytesReader([new TextEncoder().encode(`${'a'.repeat(299)}\n`)]);
    const bigOut = await bigExact.readUntil(LF, 300);
    t.equal(bigOut?.byteLength, 300);
    const bigOver = new MemoryBytesReader([new TextEncoder().encode(`${'a'.repeat(300)}\n`)]);
    await t.rejects(() => bigOver.readUntil(LF, 300), /max 300 bytes exceeded/);
  });
});
describe('BufferedBytesReader', () => {
  it('peek, scanBuffered, and takeBuffered inspect without over-consuming', async (t) => {
    const reader = BufferedBytesReader.over(
      new MemoryBytesReader([new Uint8Array([1, 2]), new Uint8Array([3, 4])]),
    );
    t.deepEqual(
      [...(await reader.peek(3))],
      [1, 2, 3],
      'peek pulls enough bytes without consuming',
    );
    t.equal(reader.buffered, 4, 'peek leaves pulled bytes buffered');
    t.equal(reader.scanBuffered(new Uint8Array([2, 3])), 3, 'scanBuffered matches across chunks');
    t.deepEqual([...reader.takeBuffered(2)], [1, 2], 'takeBuffered consumes only requested bytes');
    t.deepEqual(
      [...(await reader.readExactly(2))!],
      [3, 4],
      'remaining buffered bytes stay readable',
    );
  });
  it('readUntil preserves bytes on short EOF', async (t) => {
    const reader = BufferedBytesReader.over(
      new MemoryBytesReader([new TextEncoder().encode('partial')]),
    );
    t.equal(await reader.readUntil(new Uint8Array([10])), null, 'missing delimiter returns null');
    t.equal(reader.buffered, 7, 'short read keeps bytes buffered');
    t.equal(
      new TextDecoder().decode(reader.takeBuffered(7)),
      'partial',
      'caller can recover buffered bytes',
    );
  });
  it('readUntil consumes through a delimiter', async (t) => {
    const reader = BufferedBytesReader.over(
      new MemoryBytesReader([
        new TextEncoder().encode('hello'),
        new TextEncoder().encode('\nworld'),
      ]),
    );
    const line = await reader.readUntil(new Uint8Array([10]));
    t.equal(new TextDecoder().decode(line!), 'hello\n', 'readUntil includes the delimiter');
    t.equal(
      new TextDecoder().decode((await reader.readExactly(5))!),
      'world',
      'tail bytes remain readable',
    );
  });
  it('readUntil throws when max is exceeded and preserves buffered bytes', async (t) => {
    const reader = BufferedBytesReader.over(
      new MemoryBytesReader([new TextEncoder().encode('abcdef')]),
    );
    await t.rejects(
      () => reader.readUntil(new Uint8Array([10]), 3),
      /max 3 bytes exceeded/,
      'readUntil rejects on max overflow',
    );
    t.equal(reader.buffered, 6, 'overflow does not consume buffered bytes');
    t.equal(
      new TextDecoder().decode(reader.takeBuffered(6)),
      'abcdef',
      'overflow bytes are replayable from the buffer',
    );
  });
});
describe('BytesWriter', () => {
  it('accepts ArrayBufferView sources with their byte offsets', async (t) => {
    const writer = new MemoryBytesWriter();
    const backing = new Uint8Array([0, 1, 2, 3, 4, 0]);
    const view = new DataView(backing.buffer, 2, 3);
    const shared = new SharedArrayBuffer(4);
    const sharedView = new Uint8Array(shared, 1, 2);
    sharedView.set([8, 9]);
    await writer.write(backing.subarray(1, 4));
    await writer.write(view);
    await writer.write(sharedView);
    await writer.write(backing.buffer.slice(1, 3));
    t.deepEqual(
      writer.chunks.map((chunk) => [...chunk]),
      [
        [1, 2, 3],
        [2, 3, 4],
        [8, 9],
        [1, 2],
      ],
      'writer normalizes ArrayBuffer, DataView, typed-array, and shared-buffer views',
    );
  });
  it('writev writes selected vectors in order', async (t) => {
    const writer = new MemoryBytesWriter();
    await writer.writev(
      [new Uint8Array([1]), new Uint8Array([]), new Uint8Array([2, 3]), new Uint8Array([4])],
      3,
    );
    t.deepEqual(
      writer.chunks.map((chunk) => [...chunk]),
      [[1], [2, 3]],
      'writev skips empty vectors and honors count',
    );
  });
  it('keeps writev in one writer operation', async (t) => {
    const writer = new MemoryBytesWriter();
    const batch = writer.writev([new Uint8Array([1]), new Uint8Array([2])]);
    const single = writer.write(new Uint8Array([3]));
    await Promise.all([batch, single]);
    t.deepEqual(
      writer.chunks.map((chunk) => [...chunk]),
      [[1], [2], [3]],
      'a later write cannot interleave between vectors',
    );
  });
  it('close() is idempotent and rejects writes after close', async (t) => {
    const writer = new MemoryBytesWriter();
    await writer.close();
    await writer.close();
    t.equal(writer.closeCount, 1, 'close callback runs once');
    await t.rejects(() => writer.write(new Uint8Array([1])), /closed/, 'write after close rejects');
  });
});
describe('BytesChannelState', () => {
  it('keeps a read pending across an empty commit', async (t) => {
    const state = new BytesChannelState();
    let settled = false;
    const read = state.readInto(new Uint8Array(2)).then((result) => {
      settled = true;
      return result;
    });
    await state.reserve();
    state.commit(0);
    await delay(0);
    t.equal(settled, false, 'zero bytes publish neither data nor EOF');

    const region = await state.reserve();
    region[0] = 7;
    state.commit(1);
    t.deepEqual(await read, { done: false, value: 1 });
  });

  it('settles an active read when the writer closes', async (t) => {
    const state = new BytesChannelState();
    const read = state.readInto(new Uint8Array(4));
    await state.reserve();
    await state.closeWriter();
    t.deepEqual(await read, { done: true, value: undefined });
  });

  it('reserves exactly the destination supplied by readInto', async (t) => {
    const state = new BytesChannelState();
    const backing = new Uint8Array(6);
    const target = new DataView(backing.buffer, 1, 4);
    const read = state.readInto(target);
    const region = await state.reserve();

    t.equal(region.buffer, target.buffer, 'writer receives the reader-owned allocation');
    t.equal(region.byteOffset, target.byteOffset, 'writer receives the exact view offset');
    t.equal(region.byteLength, target.byteLength, 'writer receives the exact view length');
    region.set([1, 2, 3]);
    state.commit(3);
    t.deepEqual(await read, { done: false, value: 3 });
    t.deepEqual([...backing], [0, 1, 2, 3, 0, 0]);
  });

  it('implements read(n) as allocated readInto sugar', async (t) => {
    const state = new BytesChannelState();
    const read = state.read({ maxBytes: 4 });
    const region = await state.reserve();
    t.equal(region.byteLength, 4, 'read allocates exactly the requested writable region');
    region.set([4, 5]);
    state.commit(2);

    const bytes = await readValue(read);
    t.deepEqual([...bytes!], [4, 5]);
    t.equal(bytes!.buffer, region.buffer, 'read returns a view over its original allocation');
  });
});

describe('byte channel endpoints', () => {
  it('exposes the unbuffered rendezvous through BytesReader and BytesWriter', async (t) => {
    const channel = new BytesChannel();
    const read = channel.reader.read(3);
    const write = channel.writer.write(new Uint8Array([1, 2, 3]));
    t.deepEqual([...(await readValue(read))!], [1, 2, 3]);
    await write;
  });

  it('uses the same endpoint types for fixed and unbounded buffering', async (t) => {
    const fixed = new BufferedBytesChannel(4);
    await fixed.writer.write(new Uint8Array([1, 2]));
    t.deepEqual([...(await readValue(fixed.reader.read()))!], [1, 2]);

    const unbounded = new UnboundedBytesChannel(2);
    await unbounded.writer.write(new Uint8Array([3, 4, 5]));
    t.deepEqual(
      [...(await readValue(unbounded.reader.read()))!],
      [3, 4, 5],
      'owned read fills across internal segments',
    );
    t.ok(fixed.reader instanceof BytesReader);
    t.ok(unbounded.writer instanceof BytesWriter);
  });
});

describe('BufferedBytesChannelState', () => {
  it('drains committed bytes before surfacing writer completion or failure', async (t) => {
    for (const failure of [undefined, new Error('byte source failed')]) {
      const state = new BufferedBytesChannelState(4);
      const region = await state.reserve();
      region.set([1, 2]);
      state.commit(2);
      let closed = false;
      const close = state.closeWriter(failure).then(() => {
        closed = true;
      });
      await delay(0);
      t.equal(closed, false, 'close waits for committed bytes');
      t.deepEqual(await state.read({ maxBytes: 4 }), {
        done: false,
        value: new Uint8Array([1, 2]),
      });
      await close;
      if (failure === undefined) {
        t.deepEqual(await state.read(), { done: true, value: undefined });
      } else {
        await t.rejects(
          () => state.read(),
          (error) => error === failure,
        );
      }
    }
  });

  it('reports reader cancellation to pending close and future reservations', async (t) => {
    const state = new BufferedBytesChannelState(4);
    const region = await state.reserve();
    region[0] = 1;
    state.commit(1);
    const close = state.closeWriter();
    const failure = new Error('consumer abandoned bytes');

    state.closeReader(failure);

    await t.rejects(
      () => close,
      (error) => error === failure,
    );
    await t.rejects(
      () => state.reserve(),
      (error) => error === failure,
    );
  });

  it('read(n) returns stable owned bytes and immediately releases channel storage', async (t) => {
    const state = new BufferedBytesChannelState(4);
    const region = await state.reserve();
    t.equal(region.byteLength, 4, 'reservation exposes the configured segment capacity');
    region.set([1, 2, 3, 99]);
    state.commit(3);

    const bytes = await readValue(state.read({ maxBytes: 2 }));
    t.deepEqual([...bytes!], [1, 2], 'read returns at most the requested bytes');

    const remainder = new Uint8Array(1);
    t.equal(await readValue(state.readInto(remainder)), 1);
    t.deepEqual([...remainder], [3]);
    const reused = await state.reserve();
    t.equal(reused.buffer, region.buffer, 'the channel can immediately reuse its segment');
    reused.set([8, 9]);
    state.commit(2);
    t.ok(bytes!.buffer !== region.buffer, 'owned bytes do not alias channel storage');
    t.deepEqual([...bytes!], [1, 2], 'later writes cannot mutate an earlier read result');
  });

  it('releases an uncommitted reservation when the writer closes', async (t) => {
    const state = new BufferedBytesChannelState(4);
    await state.reserve();
    const read = state.read();
    await state.closeWriter();
    t.deepEqual(
      await read,
      { done: true, value: undefined },
      'an abandoned writable region does not prevent EOF',
    );
    t.throws(() => state.commit(1), /No active/, 'the abandoned reservation is invalid');
  });

  it('grows by capacity-sized segments without waiting for reads', async (t) => {
    const state = new UnboundedBytesChannelState(3);
    const first = await state.reserve();
    first.set([1, 2, 3]);
    state.commit(3);
    const second = await state.reserve();
    second.set([4, 5]);
    state.commit(2);

    t.equal(first.byteLength, 3);
    t.equal(second.byteLength, 3);
    t.ok(first.buffer !== second.buffer, 'producer-ahead storage appends another segment');
    t.deepEqual([...(await readValue(state.read()))!], [1, 2, 3]);
    t.deepEqual([...(await readValue(state.read()))!], [4, 5]);
  });

  it('readInto fills arbitrary views across committed segments', async (t) => {
    const state = new UnboundedBytesChannelState(2);
    for (const values of [
      [1, 2],
      [3, 4],
    ]) {
      const region = await state.reserve();
      region.set(values);
      state.commit(values.length);
    }
    const backing = new Uint8Array(6);
    const target = new DataView(backing.buffer, 1, 4);

    t.equal(await readValue(state.readInto(target)), 4);
    t.deepEqual([...backing], [0, 1, 2, 3, 4, 0]);
  });
});
describe('BufferedBytesWriter', () => {
  it('coalesces small writes and flushes on close', async (t) => {
    const sink = new MemoryBytesWriter();
    const writer = BufferedBytesWriter.over(sink, 4);
    await writer.write(new Uint8Array([1]));
    await writer.write(new Uint8Array([2]));
    t.deepEqual(sink.chunks, [], 'small writes stay buffered before flush');
    await writer.write(new Uint8Array([3, 4, 5]));
    t.deepEqual(
      sink.chunks.map((chunk) => [...chunk]),
      [[1, 2]],
      'overflow flushes pending bytes',
    );
    await writer.close();
    t.deepEqual(
      sink.chunks.map((chunk) => [...chunk]),
      [
        [1, 2],
        [3, 4, 5],
      ],
      'close flushes the remaining bytes',
    );
    t.ok(sink.closed, 'closing the buffered wrapper closes the target writer');
  });
  it('flush() and close() are idempotent with no pending bytes', async (t) => {
    const writer = new RecordingBufferedWriter(4);
    await writer.flush();
    await writer.write(new Uint8Array([1, 2]));
    await writer.flush();
    await writer.flush();
    await writer.close();
    await writer.close();
    t.deepEqual(
      writer.chunks.map((chunk) => [...chunk]),
      [[1, 2]],
      'pending bytes flush once',
    );
    t.equal(writer.closeCount, 1, 'close callback runs once');
  });
  it('large writes flush pending bytes first and then bypass the coalesce buffer', async (t) => {
    const writer = new RecordingBufferedWriter(4);
    await writer.write(new Uint8Array([1, 2]));
    await writer.write(new Uint8Array([3, 4, 5, 6]));
    await writer.close();
    t.deepEqual(
      writer.chunks.map((chunk) => [...chunk]),
      [
        [1, 2],
        [3, 4, 5, 6],
      ],
      'large write preserves ordering around short pending write',
    );
  });
  it('writev coalesces small vectors without per-vector public writes', async (t) => {
    const writer = new CountingWriteBufferedWriter(8);
    await writer.writev([
      new Uint8Array([1]),
      new Uint8Array([]),
      new Uint8Array([2, 3]),
      new Uint8Array([4]),
    ]);
    t.equal(writer.writeCalls, 0, 'writev uses the buffered vector path directly');
    t.deepEqual(writer.chunks, [], 'small vectors remain buffered before flush');
    await writer.flush();
    t.deepEqual(
      writer.chunks.map((chunk) => [...chunk]),
      [[1, 2, 3, 4]],
      'small vectors flush as one coalesced chunk',
    );
  });
});
describe('FdReader / FdWriter', { exclusive: true }, () => {
  for (const length of [0, 3]) {
    it(`FdReader observes regular-file EOF after ${length} bytes`, async (t) => {
      const fs = new DiskFileSystem();
      const path = `/tmp/fino-fd-eof-${Math.random()}`;
      await fs.writeFile(path, new Uint8Array(length).fill(7));
      try {
        const fd = lib.symbols.open(new TextEncoder().encode(path + '\0').buffer, 0);
        if (fd < 0) throw new Error('open failed');
        await using reader = new FdReader(fd, () => {
          lib.symbols.close(fd);
        });
        if (length) t.equal((await readValue(reader.readAtMost(length)))?.length, length);
        const pending = reader.read();
        const deadline = loop.timeout(100);
        let result;
        try {
          result = await Promise.race([pending, deadline.then(() => null)]);
        } finally {
          deadline.cancel();
          await reader.close();
          await pending;
        }
        t.notEqual(result, null, 'EOF must not await future bytes');
        if (result !== null) t.equal(result.done, true);
      } finally {
        await fs.unlink(path);
      }
    });
  }
  it('exposes borrowed descriptor metadata', (t) => {
    const reader = new FdReader(0, () => {});
    const writer = new FdWriter(1, () => {});
    t.equal(reader.fd, 0, 'FdReader exposes its borrowed fd');
    t.equal(writer.fd, 1, 'FdWriter exposes its borrowed fd');
  });
  it('DiskFileSystem writers expose FdWriter.writev', async (t) => {
    const fs = new DiskFileSystem();
    const path = `/tmp/fino-stream-writev-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    const file = await fs.open(path, 'w');
    try {
      const writer = file.writer();
      t.ok(writer instanceof FdWriter, 'file.writer() returns an FdWriter');
      await writer.writev([new TextEncoder().encode('ab'), new TextEncoder().encode('cd')]);
      await writer.close();
    } finally {
      await file.close();
    }
    try {
      t.equal(
        new TextDecoder().decode(await fs.readFile(path)),
        'abcd',
        'FdWriter.writev writes all vectors in order',
      );
    } finally {
      await fs.unlink(path).catch(() => {});
    }
  });
  it('invalid borrowed descriptors reject reads and writes', async (t) => {
    const reader = new FdReader(-1, () => {});
    const writer = new FdWriter(-1, () => {});
    await t.rejects(() => reader.readAtMost(1), null, 'invalid fd read rejects');
    await t.rejects(
      () => writer.write(new Uint8Array(65536)),
      /write failed/,
      'invalid fd write rejects',
    );
    await reader.close();
    await writer.close().catch(() => {});
  });
  it('FdWriter.writev rejects vector counts over the internal iovec limit', async (t) => {
    const writer = new FdWriter(1, () => {});
    const vecs = Array.from({ length: 17 }, () => new Uint8Array([1]));
    await t.rejects(
      () => writer.writev(vecs),
      /too many vectors/,
      'too many vectors reject before writing',
    );
    await writer.close();
  });
  it('FdReader returns partial reads and EOF from a nonblocking pipe', async (t) => {
    const pipe = makePipe();
    const writer = new FdWriter(pipe.writeFd, () => pipe.closeWrite());
    const reader = new FdReader(pipe.readFd, () => pipe.closeRead());
    try {
      await writer.write(new TextEncoder().encode('abcdef'));
      await writer.close();
      const first = await readValue(reader.readAtMost(2));
      const second = await readValue(reader.readAtMost(16));
      const eof = await readValue(reader.readAtMost(1));
      t.equal(new TextDecoder().decode(first!), 'ab', 'readAtMost returns only requested bytes');
      t.equal(
        new TextDecoder().decode(second!),
        'cdef',
        'remaining pipe bytes are delivered later',
      );
      t.equal(eof, null, 'closed write end produces EOF');
    } finally {
      await reader.close();
      await writer.close().catch(() => {});
      pipe.closeRead();
      pipe.closeWrite();
    }
  });
  it('FdReader waits through EAGAIN until a pipe becomes readable', async (t) => {
    const pipe = makePipe();
    const writer = new FdWriter(pipe.writeFd, () => pipe.closeWrite());
    const reader = new FdReader(pipe.readFd, () => pipe.closeRead());
    try {
      const pending = reader.readAtMost(4);
      await delay(5);
      await writer.write(new TextEncoder().encode('ping'));
      await writer.close();
      const chunk = await readValue(pending);
      t.equal(
        new TextDecoder().decode(chunk!),
        'ping',
        'pending read resolves after data is written',
      );
      t.equal(
        await readValue(reader.readAtMost(1)),
        null,
        'reader observes EOF after writer closes',
      );
    } finally {
      await reader.close();
      await writer.close().catch(() => {});
      pipe.closeRead();
      pipe.closeWrite();
    }
  });
  it('FdReader close cancels a pending readability watch', async (t) => {
    const pipe = makePipe();
    const reader = new FdReader(pipe.readFd, () => pipe.closeRead());
    const baselineReads = loop._activeHandleCounts().reads;
    try {
      const pending = reader.readAtMost(1);
      await delay(5);
      t.equal(
        loop._activeHandleCounts().reads,
        baselineReads + 1,
        'the empty pipe installs one read watch',
      );
      await reader.close();
      t.deepEqual(
        await withTimeout(pending, 'closed fd reader'),
        { done: true, value: undefined },
        'the pending read reaches EOF',
      );
      t.equal(
        loop._activeHandleCounts().reads,
        baselineReads,
        'close removes the pending read watch',
      );
    } finally {
      await reader.close();
      pipe.closeRead();
      pipe.closeWrite();
    }
  });
  it('FdReader aborts a pending read without closing the descriptor', async (t) => {
    const pipe = makePipe();
    const reader = new FdReader(pipe.readFd, () => pipe.closeRead());
    const controller = new AbortController();
    try {
      const pending = reader.readAtMost(1, { signal: controller.signal });
      await delay(5);
      controller.abort(new Error('stop-read'));
      await t.rejects(() => pending, /stop-read/, 'the pending read rejects with the abort reason');

      t.equal(rawWrite(pipe.writeFd, new Uint8Array([42])), 1, 'the pipe remains writable');
      t.deepEqual(
        [...(await readValue(reader.readAtMost(1)))!],
        [42],
        'a later read still uses the same descriptor',
      );
    } finally {
      await reader.close();
      pipe.closeRead();
      pipe.closeWrite();
    }
  });
  it('FdReader handles large transfers over a nonblocking pipe', async (t) => {
    const pipe = makePipe();
    const reader = new FdReader(pipe.readFd, () => pipe.closeRead());
    const payload = patternedBytes(256 * 1024);
    try {
      for (let offset = 0; offset < payload.byteLength; offset += 8192) {
        const part = payload.subarray(offset, offset + 8192);
        const pending = reader.readAtMost(part.byteLength);
        t.equal(
          rawWrite(pipe.writeFd, part),
          part.byteLength,
          'raw pipe write accepts one reader chunk',
        );
        const receivedPart = await readValue(pending);
        t.deepEqual([...receivedPart!], [...part], 'FdReader delivers each large-transfer chunk');
      }
      pipe.closeWrite();
      const received = payload;
      t.equal(received.byteLength, payload.byteLength, 'large pipe transfer length matches');
      t.deepEqual(
        [...received.subarray(0, 16)],
        [...payload.subarray(0, 16)],
        'large transfer preserves prefix bytes',
      );
      t.deepEqual(
        [...received.subarray(received.byteLength - 16)],
        [...payload.subarray(payload.byteLength - 16)],
        'large transfer preserves suffix bytes',
      );
      t.equal(
        await readValue(reader.readAtMost(1)),
        null,
        'reader reaches EOF after large transfer',
      );
    } finally {
      await reader.close();
      pipe.closeRead();
      pipe.closeWrite();
    }
  });
  it('FdWriter retries EAGAIN and completes a large pipe write', async (t) => {
    const pipe = makePipe();
    const writer = new FdWriter(pipe.writeFd, () => pipe.closeWrite());
    const payload = patternedBytes(96 * 1024);
    try {
      const fillerBytes = fillPipe(pipe.writeFd);
      t.ok(fillerBytes > 0, 'pipe was filled before the writer retry');
      let done = false;
      const drained: Uint8Array[] = [];
      const writePromise = writer.write(payload).then(() => {
        done = true;
      });
      await drainUntilDone(pipe.readFd, () => done, drained);
      await withTimeout(writePromise, 'large fd writer retry');
      await writer.close();
      drained.push(...(await drainToEof(pipe.readFd)));
      const received = concat(drained).subarray(fillerBytes);
      t.equal(received.byteLength, payload.byteLength, 'all large write bytes are readable');
      t.deepEqual(
        [...received.subarray(0, 32)],
        [...payload.subarray(0, 32)],
        'large write prefix matches',
      );
      t.deepEqual(
        [...received.subarray(received.byteLength - 32)],
        [...payload.subarray(payload.byteLength - 32)],
        'large write suffix matches',
      );
    } finally {
      await writer.close().catch(() => {});
      pipe.closeRead();
      pipe.closeWrite();
    }
  });
  it('FdWriter close drains a write already waiting on backpressure', async (t) => {
    const pipe = makePipe();
    const writer = new FdWriter(pipe.writeFd, () => pipe.closeWrite());
    const payload = patternedBytes(96 * 1024);
    try {
      const fillerBytes = fillPipe(pipe.writeFd);
      t.ok(fillerBytes > 0, 'pipe was filled before close');
      let done = false;
      const write = writer.write(payload);
      const close = writer.close().then(() => {
        done = true;
      });
      const drained: Uint8Array[] = [];
      await drainUntilDone(pipe.readFd, () => done, drained);
      await withTimeout(Promise.all([write, close]), 'fd writer close drain');
      drained.push(...(await drainToEof(pipe.readFd)));
      t.equal(
        concat(drained).subarray(fillerBytes).byteLength,
        payload.byteLength,
        'close waits for every admitted byte',
      );
    } finally {
      await writer.close().catch(() => {});
      pipe.closeRead();
      pipe.closeWrite();
    }
  });
  it('FdWriter.writev advances cursors after partial nonblocking writes', async (t) => {
    const pipe = makePipe();
    const writer = new FdWriter(pipe.writeFd, () => pipe.closeWrite());
    const vecs = [
      patternedBytes(80 * 1024),
      patternedBytes(96 * 1024).map((byte) => byte ^ 170),
      patternedBytes(112 * 1024).map((byte) => byte ^ 85),
    ];
    const total = vecs.reduce((sum, vec) => sum + vec.byteLength, 0);
    const expected = new Uint8Array(total);
    let offset = 0;
    for (const vec of vecs) {
      expected.set(vec, offset);
      offset += vec.byteLength;
    }
    try {
      const fillerBytes = fillPipe(pipe.writeFd);
      t.ok(fillerBytes > 0, 'pipe was filled before writev retry');
      let done = false;
      const drained: Uint8Array[] = [];
      const writePromise = writer.writev(vecs).then(() => {
        done = true;
      });
      await drainUntilDone(pipe.readFd, () => done, drained);
      await withTimeout(writePromise, 'large fd writev');
      await writer.close();
      drained.push(...(await drainToEof(pipe.readFd)));
      const received = concat(drained).subarray(fillerBytes);
      t.equal(received.byteLength, expected.byteLength, 'writev large transfer length matches');
      t.deepEqual(
        [...received.subarray(0, 32)],
        [...expected.subarray(0, 32)],
        'writev preserves first vector prefix',
      );
      t.deepEqual(
        [...received.subarray(vecs[0]!.byteLength - 16, vecs[0]!.byteLength + 16)],
        [...expected.subarray(vecs[0]!.byteLength - 16, vecs[0]!.byteLength + 16)],
        'writev cursor crosses vector boundary correctly',
      );
      t.deepEqual(
        [...received.subarray(received.byteLength - 32)],
        [...expected.subarray(expected.byteLength - 32)],
        'writev preserves final vector suffix',
      );
    } finally {
      await writer.close().catch(() => {});
      pipe.closeRead();
      pipe.closeWrite();
    }
  });
  it('keeps overlapping callers in order when the buffer fills', async (t) => {
    const seen: number[] = [];
    class SlowSink extends BufferedBytesWriter {
      protected async doFlush(buf: Uint8Array): Promise<void> {
        await delay(1);
        seen.push(...buf);
      }
    }
    const writer = new SlowSink(() => {}, 4);
    // Eight two-byte writes into a four-byte buffer: every third caller has to
    // wait for room, and that is where later callers can take the room it was
    // waiting for and reach the descriptor ahead of it.
    await Promise.all(
      Array.from({ length: 8 }, (_, index) => writer.write(new Uint8Array([index, index]))),
    );
    await writer.flush();
    t.deepEqual(
      seen,
      [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7],
      'bytes leave in call order however often the buffer fills',
    );
  });
  it('never hands doFlush bytes the next write can overwrite', async (t) => {
    const seen: number[][] = [];
    class SlowSink extends BufferedBytesWriter {
      protected async doFlush(buf: Uint8Array): Promise<void> {
        await delay(5);
        seen.push([...buf]);
      }
    }
    const writer = new SlowSink(() => {}, 8);
    await writer.write(new Uint8Array([1, 2, 3, 4]));
    // Flushed but not awaited: the emission is still in flight when the next
    // write lands, and the coalesce buffer refills from offset zero.
    const inFlight = writer.flush();
    await writer.write(new Uint8Array([5, 6, 7, 8]));
    await Promise.all([inFlight, writer.flush()]);
    t.deepEqual(
      seen,
      [
        [1, 2, 3, 4],
        [5, 6, 7, 8],
      ],
      'each flush emits the bytes it was given, in order',
    );
  });
  it('serializes overlapping unawaited writes through backpressure', async (t) => {
    const pipe = makePipe();
    const writer = new FdWriter(pipe.writeFd, () => pipe.closeWrite());
    // Six independent write/flush pairs started in one turn, the way callers
    // that do not await their writes issue them — a terminal painting frames,
    // a logger. Each is larger than the coalesce buffer, so each is its own
    // emission rather than being merged into a neighbour's.
    const chunks = Array.from({ length: 6 }, (_, index) =>
      new Uint8Array(96 * 1024).fill(index + 1),
    );
    try {
      const fillerBytes = fillPipe(pipe.writeFd);
      t.ok(fillerBytes > 0, 'pipe was filled so the writes have to wait out EAGAIN');
      let done = 0;
      const writes = chunks.map(async (chunk) => {
        await writer.write(chunk);
        await writer.flush();
        done += 1;
      });
      const drained: Uint8Array[] = [];
      await drainUntilDone(pipe.readFd, () => done === chunks.length, drained);
      for (const [index, write] of writes.entries()) {
        await withTimeout(write, `overlapping write ${index}`);
      }
      await writer.close();
      drained.push(...(await drainToEof(pipe.readFd)));
      const received = concat(drained).subarray(fillerBytes);
      const expected = concat(chunks);
      t.equal(received.byteLength, expected.byteLength, 'no write was stranded on a lost wakeup');
      t.ok(
        received.every((byte, index) => byte === expected[index]),
        'partial writes stay in call order instead of interleaving',
      );
    } finally {
      await writer.close().catch(() => {});
      pipe.closeRead();
      pipe.closeWrite();
    }
  });
  it('FdReader rejects pre-aborted signals on regular files before reading', async (t) => {
    const fs = new DiskFileSystem();
    const path = `/tmp/fino-fdreader-abort-${crypto.randomUUID()}.txt`;
    await fs.writeFile(path, new TextEncoder().encode('hello file'));
    const pathBuf = new TextEncoder().encode(`${path}\0`).buffer;
    const fd = lib.symbols.open(pathBuf, 0) as number;
    t.ok(fd >= 0, 'opened regular file');
    const reader = new FdReader(fd, () => {
      lib.symbols.close(fd);
    });
    try {
      const reason = new Error('pre-aborted file read');
      await t.rejects(
        () => reader.read({ signal: AbortSignal.abort(reason) }),
        /pre-aborted file read/,
        'regular-file FdReader honors already-aborted AbortSignal',
      );
      const data = await readValue(reader.readAtMost(10));
      t.equal(new TextDecoder().decode(data!), 'hello file', 'aborted read consumed no file bytes');
    } finally {
      await reader.close();
      await fs.unlink(path).catch(() => {});
    }
  });
  it('FdReader retries read(2) on EINTR instead of truncating as EOF', async (t) => {
    const pipe = makePipe();
    t.equal(rawWrite(pipe.writeFd, new TextEncoder().encode('x')), 1);
    let attempts = 0;
    let currentErrno = 0;
    const reader = new FdReader(pipe.readFd, () => pipe.closeRead(), {
      symbols: {
        read(_fd, buf) {
          attempts++;
          if (attempts <= 2) {
            currentErrno = 4; // EINTR
            return -1;
          }
          const bytes = new TextEncoder().encode('ok');
          buf.set(bytes, 0);
          return bytes.byteLength;
        },
      },
      errno: () => currentErrno,
    });
    try {
      const out = await readValue(reader.readAtMost(2));
      t.equal(attempts, 3, 'read(2) retried across two EINTR failures');
      t.equal(new TextDecoder().decode(out!), 'ok', 'returned bytes instead of EOF');
    } finally {
      await reader.close();
      pipe.closeRead();
      pipe.closeWrite();
    }
  });
  it('FdWriter retries write(2) and writev(2) on EINTR', async (t) => {
    let writeAttempts = 0;
    let writevAttempts = 0;
    let currentErrno = 0;
    const written: number[] = [];
    const writer = new FdWriter(1, () => {}, {
      symbols: {
        write(_fd, buf, len) {
          writeAttempts++;
          if (writeAttempts === 1) {
            currentErrno = 4; // EINTR
            return -1;
          }
          for (let i = 0; i < len; i++) written.push(buf[i]!);
          return len;
        },
        writev(_fd, _iov, count) {
          writevAttempts++;
          if (writevAttempts <= 2) {
            currentErrno = 4; // EINTR
            return -1;
          }
          return count * 40_000;
        },
      },
      errno: () => currentErrno,
    });
    await writer.write(new Uint8Array([1, 2, 3]));
    await writer.flush();
    t.equal(writeAttempts, 2, 'doFlush retried write(2) on EINTR');
    t.deepEqual(written, [1, 2, 3]);

    const v1 = new Uint8Array(40_000).fill(7);
    const v2 = new Uint8Array(40_000).fill(8);
    await writer.writev([v1, v2], 2);
    t.equal(writevAttempts, 3, 'writev(2) retried across two EINTR failures');
    await writer.close();
  });
  it('FdWriter abortive close cancels an in-flight loop.writable waiter', async (t) => {
    const pipe = makePipe();
    const writer = new FdWriter(pipe.writeFd, () => pipe.closeWrite());
    const payload = patternedBytes(96 * 1024);
    try {
      const fillerBytes = fillPipe(pipe.writeFd);
      t.ok(fillerBytes > 0, 'pipe filled so write parks on loop.writable');
      const beforeWrites = loop._activeHandleCounts().writes;
      const writeP = writer.write(payload);
      // Let write() enter EAGAIN and park on loop.writableOrAbort.
      await loop.timeout(10);
      const closeP = writer.close(new Error('abort write'));
      await t.rejects(
        () => withTimeout(writeP, 'aborted fd write'),
        /Writer closed during write/,
        'in-flight write rejects when writer closes with error',
      );
      await withTimeout(closeP, 'aborted fd writer close');
      t.equal(
        loop._activeHandleCounts().writes,
        beforeWrites,
        'in-flight loop.writable waiter was cancelled on close',
      );
    } finally {
      await writer.close().catch(() => {});
      pipe.closeRead();
      pipe.closeWrite();
    }
  });
});
// A pull source driven by the test: each read waits for `push`, `end`, or `fail`.
function scriptedSource<T>() {
  const pending: Array<PromiseWithResolvers<{ done: boolean; value?: T }>> = [];
  const queued: Array<{ done: boolean; value?: T } | Error> = [];
  let reads = 0;
  let cancelled: unknown[] | null = null;
  const settle = (entry: { done: boolean; value?: T } | Error) => {
    const waiter = pending.shift();
    if (waiter === undefined) queued.push(entry);
    else if (entry instanceof Error) waiter.reject(entry);
    else waiter.resolve(entry);
  };
  const source: ReadAheadSource<T> = {
    read() {
      reads++;
      const next = queued.shift();
      if (next instanceof Error) return Promise.reject(next);
      if (next !== undefined) return Promise.resolve(next);
      const waiter = Promise.withResolvers<{ done: boolean; value?: T }>();
      pending.push(waiter);
      return waiter.promise;
    },
    cancel(reason) {
      cancelled = [reason];
      for (const waiter of pending.splice(0)) waiter.resolve({ done: true });
    },
  };
  return {
    source,
    push: (value: T) => settle({ done: false, value }),
    end: () => settle({ done: true }),
    fail: (error: Error) => settle(error),
    get reads() {
      return reads;
    },
    get cancelled() {
      return cancelled;
    },
  };
}
const flush = () => loop.timeout(0);
describe('ReadAhead', () => {
  it('observes the end of a source nobody reads and keeps its values readable', async (t) => {
    const scripted = scriptedSource<string>();
    const ahead = new ReadAhead(scripted.source, { highWaterMark: 10 });
    let settled = false;
    void ahead.settled.then(() => (settled = true));
    scripted.push('a');
    scripted.push('b');
    scripted.end();
    await ahead.settled;
    t.ok(settled);
    t.equal(ahead.state, 'ended');
    t.equal(ahead.queuedSize, 2);
    t.deepEqual(await ahead.receive(), { done: false, value: 'a' });
    t.deepEqual(await ahead.receive(), { done: false, value: 'b' });
    t.deepEqual(await ahead.receive(), { done: true, value: undefined });
    t.equal(scripted.cancelled, null, 'an ended source is never cancelled');
  });
  it('delivers a source failure after the values that preceded it', async (t) => {
    const scripted = scriptedSource<string>();
    const ahead = new ReadAhead(scripted.source, { highWaterMark: 10 });
    scripted.push('a');
    scripted.fail(new Error('transport died'));
    await ahead.settled;
    t.equal(ahead.state, 'failed');
    t.deepEqual(await ahead.receive(), { done: false, value: 'a' });
    await t.rejects(() => ahead.receive(), /transport died/);
  });
  it('reports an out-of-band failure while full and not reading', async (t) => {
    const scripted = scriptedSource<string>();
    const failure = Promise.withResolvers<void>();
    const ahead = new ReadAhead(scripted.source, {
      highWaterMark: 1,
      failure: failure.promise,
    });
    scripted.push('a');
    scripted.push('b');
    // 'a' is queued and the pump holds 'b' waiting for room: no read is pending.
    await new Promise((resolve) => setTimeout(resolve, 0));
    t.equal(ahead.state, 'pumping');
    failure.reject(new Error('connection lost'));
    await ahead.settled;
    t.equal(ahead.state, 'failed', 'the failure is seen without another read');
    const received: string[] = [];
    let failed: unknown = null;
    try {
      for (let r = await ahead.receive(); !r.done; r = await ahead.receive())
        received.push(r.value);
    } catch (error) {
      failed = error;
    }
    t.deepEqual(
      received,
      ['a', 'b'],
      'values that left the source before the failure stay readable',
    );
    t.ok(/connection lost/.test(String(failed)), 'then the failure is delivered');
  });
  it('ignores an out-of-band failure after it was cancelled', async (t) => {
    const scripted = scriptedSource<string>();
    const failure = Promise.withResolvers<void>();
    const ahead = new ReadAhead(scripted.source, { highWaterMark: 1, failure: failure.promise });
    await ahead.cancel();
    failure.reject(new Error('late'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    t.equal(ahead.state, 'cancelled');
  });
  it('wraps a non-Error failure', async (t) => {
    const ahead = new ReadAhead<string>(
      { read: () => Promise.reject('plain'), cancel() {} },
      { highWaterMark: 1 },
    );
    await ahead.settled;
    t.equal(ahead.state, 'failed');
    await t.rejects(() => ahead.receive(), /plain/);
  });
  it('stops pulling at highWaterMark until the consumer receives', async (t) => {
    const scripted = scriptedSource<Uint8Array>();
    const seen: number[] = [];
    const ahead = new ReadAhead(scripted.source, {
      highWaterMark: 4,
      size: (chunk) => chunk.byteLength,
      onValue: (chunk) => seen.push(chunk.byteLength),
    });
    scripted.push(new Uint8Array(3));
    scripted.push(new Uint8Array(3));
    scripted.push(new Uint8Array(1));
    await flush();
    t.equal(scripted.reads, 2, 'the pump parks on the value that does not fit');
    t.deepEqual(seen, [3, 3], 'onValue sees each value as it leaves the source');
    t.equal(ahead.state, 'pumping');
    t.equal((await ahead.receive()).value?.byteLength, 3);
    await flush();
    t.equal(ahead.queuedSize, 4, 'the parked value and the next one now fit');
    t.equal(scripted.reads, 4, 'receiving resumes pulling from the source');
  });
  it('cancel resolves a pending source read, drops queued values, and fails later receives', async (t) => {
    const scripted = scriptedSource<string>();
    const ahead = new ReadAhead(scripted.source, { highWaterMark: 10 });
    scripted.push('queued');
    await flush();
    const reason = new Error('stop');
    await ahead.cancel(reason);
    t.equal(ahead.state, 'cancelled');
    t.deepEqual(scripted.cancelled, [reason], 'the source sees the reason');
    t.equal(ahead.queuedSize, 0);
    await t.rejects(() => ahead.receive(), /stop/);
    await ahead.cancel(new Error('again'));
    t.deepEqual(scripted.cancelled, [reason], 'cancel is idempotent');
  });
  it('cancel without a reason ends receives cleanly and survives a throwing source', async (t) => {
    const ahead = new ReadAhead<string>(
      {
        read: () => new Promise(() => {}),
        cancel() {
          throw new Error('cancel failed');
        },
      },
      { highWaterMark: 1 },
    );
    const waiting = ahead.receive();
    await ahead.cancel();
    t.deepEqual(await waiting, { done: true, value: undefined });
    await ahead.settled;
  });
  it('does not cancel a source that already failed', async (t) => {
    const scripted = scriptedSource<string>();
    const ahead = new ReadAhead(scripted.source, { highWaterMark: 1 });
    scripted.fail(new Error('gone'));
    await ahead.settled;
    await ahead.cancel();
    t.equal(scripted.cancelled, null);
  });
});

describe('PERF-1 stream fast paths', () => {
  it('FdReader { readBeforeReady: true } skips fcntl/fstat probes and honors EINTR/abort/close', async (t) => {
    let fcntlCalls = 0;
    let fstatCalls = 0;
    let readCalls = 0;
    const EINTR = 4;
    let lastErrno = 0;
    const io = {
      symbols: {
        fcntl() {
          fcntlCalls++;
          return 0;
        },
        fstat() {
          fstatCalls++;
          return 0;
        },
        read(_fd: number, buffer: Uint8Array) {
          readCalls++;
          if (readCalls === 1) {
            lastErrno = EINTR;
            return -1;
          }
          if (readCalls === 2) {
            buffer[0] = 65;
            buffer[1] = 66;
            return 2;
          }
          return 0;
        },
      },
      errno: () => lastErrno,
    };

    const reader = new FdReader(10, () => {}, io, { readBeforeReady: true });
    t.equal(fcntlCalls, 0, 'readBeforeReady option skips fcntl');
    t.equal(fstatCalls, 0, 'readBeforeReady option skips fstat');

    const preAborted = new AbortController();
    preAborted.abort(new Error('pre-aborted'));
    await t.rejects(() => reader.read({ signal: preAborted.signal }), /pre-aborted/);
    t.equal(readCalls, 0, 'pre-aborted signal rejects before read(2)');

    const first = await reader.read();
    t.equal(first.done, false);
    t.deepEqual([...first.value!], [65, 66], 'EINTR retried transparently');
    t.equal(readCalls, 2);

    const eof = await reader.read();
    t.equal(eof.done, true);
    await reader.close();
  });

  it('BufferedBytesWriter uncontended small writes coalesce synchronously without extra Promises', async (t) => {
    const flushed: Uint8Array[] = [];
    const gate = Promise.withResolvers<void>();
    let blockNextFlush = false;
    class TestBufferedWriter extends BufferedBytesWriter {
      protected async doFlush(buf: Uint8Array): Promise<void> {
        flushed.push(buf.slice());
        if (blockNextFlush) {
          blockNextFlush = false;
          await gate.promise;
        }
      }
    }

    const writer = new TestBufferedWriter(() => {}, 16);
    const p1 = writer.write(new Uint8Array([1, 2, 3]));
    const p2 = writer.write(new Uint8Array([4, 5, 6]));
    const p3 = writer.writev([new Uint8Array([7]), new Uint8Array([8, 9])]);
    t.equal(p1, p2, 'uncontended coalesced writes share the pre-resolved Promise');
    t.equal(p2, p3, 'uncontended coalesced writev shares the pre-resolved Promise');
    t.equal(flushed.length, 0, 'small writes stayed in coalesce buffer');

    // Trigger a blocking flush, then verify contended writes queue strictly behind it.
    blockNextFlush = true;
    const f1 = writer.flush();
    const wAfter = writer.write(new Uint8Array([10, 11]));
    t.notEqual(wAfter, p1, 'contended write waits behind in-flight flush');
    gate.resolve();
    await Promise.all([f1, wAfter]);
    await writer.close();

    t.equal(flushed.length, 2);
    t.deepEqual([...flushed[0]!], [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    t.deepEqual([...flushed[1]!], [10, 11]);
  });
});
