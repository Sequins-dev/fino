/** BufferedBytesReader — chunk-boundary reads, peek, readUntil, readLine, skip, and EOF. */
import { describe, it } from 'fino:test/test';
import { BufferedBytesReader, BytesReader, type ReadResult } from 'internal:stream';

const enc = new TextEncoder();
const dec = new TextDecoder();

async function* asyncChunks(chunks: Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const chunk of chunks) {
    yield chunk;
  }
}

describe('BufferedBytesReader', () => {
  it('supports from() over Uint8Array, ArrayBuffer, sync/async iterables, and BytesReader', async (t) => {
    const r1 = BufferedBytesReader.fromBytes(new Uint8Array([1, 2, 3]));
    t.equal(
      BufferedBytesReader.fromBytes(r1),
      r1,
      'existing BufferedBytesReader returned unchanged',
    );
    t.deepEqual([...(await r1.readExactly(3))!], [1, 2, 3]);
    t.equal(await r1.readExactly(1), null);

    const r2 = BufferedBytesReader.fromBytes(new Uint8Array([4, 5]).buffer);
    t.deepEqual([...(await r2.readExactly(2))!], [4, 5]);

    const r3 = BufferedBytesReader.fromBytes([new Uint8Array([6]), new Uint8Array([7, 8])]);
    t.deepEqual([...(await r3.readExactly(3))!], [6, 7, 8]);

    let pushed = false;
    class TinyReader extends BytesReader {
      protected async doReadInto(buf: Uint8Array): Promise<ReadResult<number>> {
        if (pushed) return { done: true, value: undefined };
        pushed = true;
        buf[0] = 9;
        return { done: false, value: 1 };
      }
    }
    const r4 = BufferedBytesReader.fromBytes(new TinyReader());
    t.deepEqual([...(await r4.readExactly(1))!], [9]);
  });

  it('handles exact reads, short reads at EOF without losing buffered bytes, and peek', async (t) => {
    const reader = BufferedBytesReader.fromBytes(
      asyncChunks([new Uint8Array([1, 2]), new Uint8Array([]), new Uint8Array([3, 4, 5])]),
    );

    t.deepEqual([...(await reader.peek(3))], [1, 2, 3]);
    t.equal(reader.buffered, 5, 'peek pulled full second chunk');
    t.deepEqual([...(await reader.readExactly(0))!], []);
    t.deepEqual([...(await reader.readExactly(4))!], [1, 2, 3, 4]);
    t.equal(reader.buffered, 1);

    // Requesting 2 bytes when only 1 remains returns null and keeps that 1 byte buffered.
    t.equal(await reader.readExactly(2), null);
    t.equal(reader.buffered, 1);
    t.deepEqual([...(await reader.readExactly(1))!], [5]);
    t.equal(reader.eof, true);
  });

  it('finds multi-byte delimiters with readUntil() split across chunk boundaries', async (t) => {
    const delim = enc.encode('\r\n\r\n');
    const reader = BufferedBytesReader.fromBytes(
      asyncChunks([
        enc.encode('HTTP/1.1 101 Switching Protocols\r'),
        enc.encode('\n\r'),
        enc.encode('\nTRAILING'),
      ]),
    );

    const header = await reader.readUntil(delim, 1024);
    t.ok(header !== null);
    t.equal(dec.decode(header!), 'HTTP/1.1 101 Switching Protocols\r\n\r\n');
    t.equal(dec.decode((await reader.readExactly(8))!), 'TRAILING');
    t.equal(await reader.readUntil(delim, 1024), null);
  });

  it('reads LF, CRLF across chunk boundaries, empty lines, and final unterminated lines with readLine()', async (t) => {
    const reader = BufferedBytesReader.fromBytes(
      asyncChunks([
        enc.encode('first\r'),
        enc.encode('\nsecond\n'),
        enc.encode('\r\nlast-without-newline'),
      ]),
    );

    t.equal(await reader.readLine(), 'first');
    t.equal(await reader.readLine(), 'second');
    t.equal(await reader.readLine(), '');
    t.equal(await reader.readLine(), 'last-without-newline');
    t.equal(await reader.readLine(), null);

    const bounded = BufferedBytesReader.fromBytes(enc.encode('123456\n'));
    await t.rejects(() => bounded.readLine(4), /max 4 bytes exceeded/);
    t.equal(bounded.buffered, 7, 'failed max check does not consume buffered bytes');
  });

  it('skips across buffered and large upstream chunks and closes underlying iterators', async (t) => {
    const big = new Uint8Array(100_000);
    for (let i = 0; i < big.byteLength; i++) big[i] = i & 0xff;
    const reader = BufferedBytesReader.fromBytes(
      asyncChunks([big.subarray(0, 10), big.subarray(10)]),
    );

    await reader.peek(4);
    t.equal(await reader.skip(70_000), 70_000);
    const tail = await reader.readExactly(4);
    t.deepEqual([...tail!], [big[70_000], big[70_001], big[70_002], big[70_003]]);
    t.equal(await reader.skip(50_000), 100_000 - 70_004, 'short skip at EOF returns actual count');

    let returned = false;
    const closable: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            return { done: false, value: new Uint8Array([1, 2, 3]) };
          },
          async return() {
            returned = true;
            return { done: true, value: undefined };
          },
        };
      },
    };
    const r = BufferedBytesReader.fromBytes(closable);
    await r.readExactly(1);
    await r.close();
    t.equal(returned, true, 'close() calls underlying iterator.return()');
  });

  it('rejects non-Uint8Array chunks from iterable sources', async (t) => {
    const bad = BufferedBytesReader.fromBytes(['not-bytes' as unknown as Uint8Array]);
    await t.rejects(() => bad.readExactly(1), TypeError);
  });

  it('reuses its 64 KiB read slab for small reads and avoids pinning oversized ArrayBuffers', async (t) => {
    const seenBuffers: ArrayBufferLike[] = [];
    const payloads = [
      new Uint8Array(64).fill(1),
      new Uint8Array(128).fill(2),
      new Uint8Array(20_000).fill(3),
      new Uint8Array(32).fill(4),
    ];
    let idx = 0;
    class SlabReader extends BufferedBytesReader {
      protected async doPullInto(buffer: Uint8Array): Promise<ReadResult<number>> {
        seenBuffers.push(buffer.buffer);
        const next = payloads[idx++];
        if (!next) return { done: true, value: undefined };
        buffer.set(next);
        return { done: false, value: next.byteLength };
      }
    }

    const reader = new SlabReader();
    // Pull all 4 payloads into the buffer.
    const peeked = await reader.peek(64 + 128 + 20_000 + 32);
    t.equal(peeked.byteLength, 64 + 128 + 20_000 + 32);
    // Small pulls 0 and 1 reuse the same 64 KiB slab; pull 2 hands off the slab (>= 16 KiB),
    // so pull 3 allocates a fresh slab.
    t.equal(seenBuffers[0], seenBuffers[1], 'small pulls reuse the same 64 KiB slab');
    t.equal(seenBuffers[1], seenBuffers[2], 'slab is reused into the large pull');
    t.notEqual(seenBuffers[2], seenBuffers[3], 'large pull (>= 16 KiB) replaces the slab');

    const small1 = await reader.readExactly(64);
    t.equal(small1!.buffer.byteLength, 64, 'small read does not pin a 64 KiB ArrayBuffer');
    t.equal(small1![0], 1);
    const small2 = await reader.readExactly(128);
    t.equal(small2!.buffer.byteLength, 128, 'second small read is right-sized');
    t.equal(small2![0], 2);
    const large = await reader.readExactly(20_000);
    t.equal(large!.byteLength, 20_000);
    t.equal(large![0], 3);
    const small3 = await reader.readExactly(32);
    t.equal(small3!.buffer.byteLength, 32);
    t.equal(small3![0], 4);
  });

  it('supports scanBuffered(delim, startOffset) across chunk boundaries', async (t) => {
    const reader = BufferedBytesReader.fromBytes(
      asyncChunks([enc.encode('aa\r'), enc.encode('\nbb\r'), enc.encode('\ncc')]),
    );
    await reader.peek(12);
    const crlf = enc.encode('\r\n');
    t.equal(reader.scanBuffered(crlf, 0), 4, 'finds first CRLF from offset 0');
    t.equal(reader.scanBuffered(crlf, 3), 8, 'finds second CRLF when startOffset skips first');
    t.equal(reader.scanBuffered(crlf, 7), -1, 'returns -1 when no match at or after startOffset');
    t.equal(
      reader.scanBuffered(enc.encode('\n'), 4),
      8,
      'single-byte delimiter honors startOffset',
    );
  });
});
