/**
 * Tests for CompressionStream and DecompressionStream globals.
 *
 * Verifies:
 *   - Format support: 'gzip', 'deflate', 'deflate-raw'
 *   - Invalid format rejection
 *   - Roundtrip identity (compress → decompress recovers original data)
 *   - Interop with fino:compress one-shot API
 *   - pipeThrough integration with ReadableStream
 */
import { describe, it } from 'fino:test/test';
import { brotliAvailable, compress, decompress } from 'fino:compress';
/** Encode a string to Uint8Array. */
function enc(str: string): Uint8Array {
  return new TextEncoder().encode(str);
}
/** Decode a Uint8Array to string. */
function dec(u8: ArrayBuffer | Uint8Array): string {
  return new TextDecoder().decode(u8);
}
/** Collect all chunks from a ReadableStream into a single Uint8Array. */
async function collect(readable: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
/** Pipe data through a compression/decompression stream and collect output. */
async function pipe(
  stream: CompressionStream | DecompressionStream,
  data: string | Uint8Array,
): Promise<Uint8Array> {
  const writer = stream.writable.getWriter();
  await writer.write((data instanceof Uint8Array ? data : enc(data)) as any);
  await writer.close();
  return collect(stream.readable);
}
describe('basic shape', () => {
  it('CompressionStream: has .readable and .writable', (t) => {
    const cs = new CompressionStream('gzip');
    t.ok(cs.readable instanceof ReadableStream, 'readable is ReadableStream');
    t.ok(cs.writable instanceof WritableStream, 'writable is WritableStream');
  });
  it('DecompressionStream: has .readable and .writable', (t) => {
    const ds = new DecompressionStream('gzip');
    t.ok(ds.readable instanceof ReadableStream, 'readable is ReadableStream');
    t.ok(ds.writable instanceof WritableStream, 'writable is WritableStream');
  });
  it('CompressionStream: throws TypeError for unknown format', (t) => {
    t.throws(() => new CompressionStream('lz4' as any), /unsupported format/i, 'lz4 rejected');
    t.throws(() => new CompressionStream('' as any), /unsupported format/i, 'empty rejected');
  });
  it('DecompressionStream: throws TypeError for unknown format', (t) => {
    t.throws(() => new DecompressionStream('' as any), /unsupported format/i, 'empty rejected');
  });
});
describe('roundtrips', () => {
  it('CompressionStream / DecompressionStream: gzip roundtrip', async (t) => {
    const original = enc('Hello, gzip world! '.repeat(100));
    const compressed = await pipe(new CompressionStream('gzip'), original);
    const decompressed = await pipe(new DecompressionStream('gzip'), compressed);
    t.equal(decompressed.byteLength, original.byteLength, 'roundtrip length matches');
    t.equal(dec(decompressed), dec(original), 'roundtrip content matches');
    t.ok(compressed.byteLength < original.byteLength, 'compressed is smaller');
  });
  it('CompressionStream / DecompressionStream: deflate roundtrip', async (t) => {
    const original = enc('deflate me! '.repeat(50));
    const compressed = await pipe(new CompressionStream('deflate'), original);
    const decompressed = await pipe(new DecompressionStream('deflate'), compressed);
    t.equal(dec(decompressed), dec(original), 'deflate roundtrip');
  });
  it('CompressionStream / DecompressionStream: deflate-raw roundtrip', async (t) => {
    const original = enc('raw deflate '.repeat(50));
    const compressed = await pipe(new CompressionStream('deflate-raw'), original);
    const decompressed = await pipe(new DecompressionStream('deflate-raw'), compressed);
    t.equal(dec(decompressed), dec(original), 'deflate-raw roundtrip');
  });
  it('CompressionStream / DecompressionStream: brotli roundtrip when available', async (t) => {
    if (!brotliAvailable) {
      t.throws(
        () => new CompressionStream('brotli' as any),
        /brotli library not available/i,
        'brotli construction reports missing backend',
      );
      return;
    }
    const original = enc('brotli stream '.repeat(50));
    const compressed = await pipe(new CompressionStream('brotli' as any), original);
    const decompressed = await pipe(new DecompressionStream('brotli' as any), compressed);
    t.equal(dec(decompressed), dec(original), 'brotli roundtrip');
  });
});
describe('interop', () => {
  it('CompressionStream gzip output is valid gzip (interop with gunzip)', async (t) => {
    const original = enc('interop test data');
    const compressed = await pipe(new CompressionStream('gzip'), original);
    const decompressed = decompress(compressed, { format: 'gzip' });
    t.equal(dec(decompressed), dec(original), 'gunzip() can decode CompressionStream output');
  });
  it('DecompressionStream gzip decodes one-shot gzip() output', async (t) => {
    const original = enc('one-shot gzip then streaming decompress');
    const compressed = compress(original, { format: 'gzip' });
    const decompressed = await pipe(new DecompressionStream('gzip'), compressed);
    t.equal(dec(decompressed), dec(original), 'DecompressionStream can decode gzip() output');
  });
  it('pipeThrough CompressionStream then DecompressionStream', async (t) => {
    const original = enc('pipeThrough test '.repeat(30));
    const source = new ReadableStream({
      start(controller) {
        controller.enqueue(original);
        controller.close();
      },
    });
    const result = await collect(
      source
        .pipeThrough(new CompressionStream('gzip'))
        .pipeThrough(new DecompressionStream('gzip')),
    );
    t.equal(dec(result), dec(original), 'pipeThrough roundtrip');
  });
  it('CompressionStream handles multiple write() calls', async (t) => {
    const parts = ['hello ', 'world', ', this ', 'is ', 'multi-chunk'];
    const original = enc(parts.join(''));
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    for (const part of parts) await writer.write(enc(part) as any);
    await writer.close();
    const compressed = await collect(cs.readable);
    const decompressed = decompress(compressed, { format: 'gzip' });
    t.equal(dec(decompressed), dec(original), 'multi-chunk compress roundtrip');
  });
});
describe('empty input', () => {
  it('CompressionStream: empty input produces valid compressed output that decompresses to empty', async (t) => {
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    await writer.close();
    const compressed = await collect(cs.readable);
    // The compressed output should be valid gzip (non-empty header/footer)
    t.ok(compressed.byteLength > 0, 'compressed output is non-empty');
    // Decompressing should yield empty result
    const decompressed = await pipe(new DecompressionStream('gzip'), compressed);
    t.equal(decompressed.byteLength, 0, 'decompressed is empty');
  });
  it('CompressionStream: deflate-raw empty input roundtrip', async (t) => {
    const cs = new CompressionStream('deflate-raw');
    const writer = cs.writable.getWriter();
    await writer.close();
    const compressed = await collect(cs.readable);
    const decompressed = await pipe(new DecompressionStream('deflate-raw'), compressed);
    t.equal(decompressed.byteLength, 0, 'empty deflate-raw roundtrip');
  });
});
describe('ArrayBuffer input', () => {
  it('CompressionStream accepts ArrayBuffer (not Uint8Array) input', async (t) => {
    const original = enc('ArrayBuffer input test');
    // Pass raw ArrayBuffer instead of Uint8Array
    const ab = original.buffer.slice(
      original.byteOffset,
      original.byteOffset + original.byteLength,
    );
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    await writer.write(ab as any);
    await writer.close();
    const compressed = await collect(cs.readable);
    const decompressed = decompress(compressed, { format: 'gzip' });
    t.equal(dec(decompressed), dec(original), 'ArrayBuffer input roundtrip');
  });
});
describe('invalid/truncated compressed data', () => {
  it('DecompressionStream: non-gzip data propagates an error on readable', async (t) => {
    // Bytes that are clearly not gzip (no 0x1f 0x8b magic number)
    const garbage = new Uint8Array([0, 1, 2, 3, 4, 5]);
    const ds = new DecompressionStream('gzip');
    const writer = ds.writable.getWriter();
    writer.write(garbage as any);
    writer.close();
    let threw = false;
    try {
      await collect(ds.readable);
    } catch (_) {
      threw = true;
    }
    t.ok(threw, 'error propagated for non-gzip data');
  });
});
describe('non-buffer data written to writable side', () => {
  it('writing a string to CompressionStream throws TypeError', async (t) => {
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    await t.rejects(
      () => writer.write('this is a string, not a buffer' as any),
      /BufferSource/,
      'string input throws TypeError',
    );
  });
  it('DataView input is accepted', async (t) => {
    const original = enc('DataView input test');
    const view = new DataView(original.buffer, original.byteOffset, original.byteLength);
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    await writer.write(view as any);
    await writer.close();
    const compressed = await collect(cs.readable);
    const decompressed = decompress(compressed, { format: 'gzip' });
    t.equal(dec(decompressed), dec(original), 'DataView input roundtrip');
  });
  it('Int32Array input is accepted', async (t) => {
    const original = enc('Int32Array input');
    // Pad to multiple of 4 for Int32Array
    const padded = new Uint8Array(Math.ceil(original.byteLength / 4) * 4);
    padded.set(original);
    const i32 = new Int32Array(padded.buffer);
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    await writer.write(i32 as any);
    await writer.close();
    const compressed = await collect(cs.readable);
    const decompressed = decompress(compressed, { format: 'gzip' });
    t.equal(
      dec(decompressed.slice(0, original.byteLength)),
      dec(original),
      'Int32Array input accepted',
    );
  });
});
describe('truncated compressed data', () => {
  it('DecompressionStream: truncated gzip data rejects on readable', async (t) => {
    // Create valid gzip data then truncate it
    const original = enc('some data to truncate');
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    await writer.write(original as any);
    await writer.close();
    const compressed = await collect(cs.readable);
    // Truncate the last 10 bytes (removes end of gzip stream)
    const truncated = compressed.slice(0, Math.max(1, compressed.byteLength - 10));
    const ds = new DecompressionStream('gzip');
    const dsWriter = ds.writable.getWriter();
    dsWriter.write(truncated);
    dsWriter.close();
    let threw = false;
    try {
      await collect(ds.readable);
    } catch (_) {
      threw = true;
    }
    t.equal(threw, true, 'truncated gzip propagates an error');
  });
});
describe('[Symbol.toStringTag]', () => {
  it('CompressionStream has correct toStringTag', (t) => {
    const cs = new CompressionStream('gzip');
    t.equal(
      (cs as unknown as Record<symbol, unknown>)[Symbol.toStringTag],
      'CompressionStream',
      'CompressionStream toStringTag',
    );
  });
  it('DecompressionStream has correct toStringTag', (t) => {
    const ds = new DecompressionStream('gzip');
    t.equal(
      (ds as unknown as Record<symbol, unknown>)[Symbol.toStringTag],
      'DecompressionStream',
      'DecompressionStream toStringTag',
    );
  });
});

describe('backpressure and cancellation', () => {
  it('CompressionStream exerts backpressure when producer outpaces consumer', async (t) => {
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    const bigChunk = new Uint8Array(40 * 1024).fill(97);

    // First 40 KiB fits inside the 64 KiB channel high-water mark.
    await writer.write(bigChunk);
    // Second 40 KiB exceeds 64 KiB and must park until the readable side is drained.
    let secondSettled = false;
    const secondWrite = writer.write(bigChunk).then(() => {
      secondSettled = true;
    });
    await new Promise((r) => setTimeout(r, 15));
    t.equal(secondSettled, false, 'write above channel high-water mark parks for backpressure');

    const closePromise = secondWrite.then(() => writer.close());
    const compressed = await collect(cs.readable);
    await closePromise;
    t.equal(secondSettled, true, 'draining readable unblocks parked write');
    const restored = decompress(compressed, { format: 'gzip' });
    t.equal(restored.byteLength, 80 * 1024, 'all backpressured bytes round-tripped');
  });

  it('cancelling readable unblocks a parked CompressionStream write', async (t) => {
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    const bigChunk = new Uint8Array(40 * 1024).fill(98);

    await writer.write(bigChunk);
    const parked = writer.write(bigChunk);
    await new Promise((r) => setTimeout(r, 10));
    await cs.readable.cancel(new Error('consumer stopped'));
    await t.rejects(() => parked, /consumer stopped/, 'parked write rejects on readable cancel');
  });
});
