/** AbstractCompressionTransform and streaming codec lifecycle conformance. */
import { describe, it } from 'fino:test/test';
import { concatBytes } from 'fino:bytes';
import {
  brotliAvailable,
  compress,
  createCompressor,
  createDecompressor,
  lz4Available,
  snappyAvailable,
  zstdAvailable,
  type CompressionFormat,
} from 'fino:compress';
import { AbstractCompressionTransform, concat } from 'internal:compress/common';

class RecordingTransform extends AbstractCompressionTransform {
  readonly seen: Uint8Array[] = [];
  disposeCount = 0;
  failOnFinish = false;

  protected doWrite(chunk: Uint8Array): Uint8Array[] {
    this.seen.push(chunk.slice());
    return chunk.byteLength > 0 ? [chunk.slice()] : [];
  }

  protected doFinish(): Uint8Array[] {
    if (this.failOnFinish) throw new Error('boom on finish');
    return [new Uint8Array([0xff])];
  }

  protected override dispose(): void {
    this.disposeCount++;
  }
}

async function* chunked(bytes: Uint8Array, step: number): AsyncGenerator<Uint8Array> {
  for (let i = 0; i < bytes.byteLength; i += step) {
    yield bytes.subarray(i, Math.min(i + step, bytes.byteLength));
  }
}

describe('AbstractCompressionTransform', () => {
  it('enforces open state, normalizes ArrayBuffer input, and disposes once on finish/error/close', (t) => {
    const codec = new RecordingTransform();
    const ab = new Uint8Array([1, 2, 3]).buffer;
    const out = codec.write(ab);
    t.equal(out.length, 1);
    t.deepEqual([...out[0]!], [1, 2, 3]);

    const tail = codec.finish();
    t.deepEqual([...tail[0]!], [0xff]);
    t.equal(codec.disposeCount, 1);

    // Idempotent close
    codec.close();
    codec[Symbol.dispose]();
    t.equal(codec.disposeCount, 1);

    t.throws(() => codec.write(new Uint8Array([4])), /closed/i);
    t.throws(() => codec.finish(), /closed/i);

    // Failure during doFinish() must still invoke dispose()
    const failing = new RecordingTransform();
    failing.failOnFinish = true;
    t.throws(() => failing.finish(), /boom on finish/);
    t.equal(failing.disposeCount, 1);
    t.throws(() => failing.write(new Uint8Array([1])), /closed/i);
  });

  it('closes on transform() completion, consumer early break, and source errors', async (t) => {
    const codec = new RecordingTransform();
    const parts: Uint8Array[] = [];
    for await (const chunk of codec.transform(chunked(new Uint8Array([1, 2, 3, 4]), 2))) {
      parts.push(chunk);
    }
    t.deepEqual([...concat(parts)], [1, 2, 3, 4, 0xff]);
    t.equal(codec.disposeCount, 1);

    const early = new RecordingTransform();
    for await (const _chunk of early.transform(chunked(new Uint8Array([1, 2, 3, 4]), 1))) {
      break;
    }
    t.equal(early.disposeCount, 1, 'early break disposes transform');

    const failing = new RecordingTransform();
    async function* broken(): AsyncGenerator<Uint8Array> {
      yield new Uint8Array([1]);
      throw new Error('upstream failure');
    }
    await t.rejects(async () => {
      for await (const _chunk of failing.transform(broken())) {
        // drain
      }
    }, /upstream failure/);
    t.equal(failing.disposeCount, 1, 'source error disposes transform');
  });

  it('streams all available compression codecs across tiny chunk boundaries and flush', async (t) => {
    const formats: CompressionFormat[] = ['gzip', 'deflate', 'deflate-raw'];
    if (brotliAvailable) formats.push('brotli');
    if (zstdAvailable) formats.push('zstd');
    if (lz4Available) formats.push('lz4');
    if (snappyAvailable) formats.push('snappy');

    const payload = new TextEncoder().encode(
      'Fino streaming compression conformance payload! '.repeat(64),
    );

    for (const format of formats) {
      // Stream compress via 7-byte chunks
      const comp = createCompressor({ format });
      const compressedParts: Uint8Array[] = [];
      for await (const part of comp.transform(chunked(payload, 7))) {
        compressedParts.push(part);
      }
      const compressed = concatBytes(compressedParts);
      t.ok(compressed.byteLength > 0, `${format}: produced compressed output`);
      t.throws(
        () => comp.write(new Uint8Array([1])),
        /closed/i,
        `${format}: closed after transform`,
      );

      // Stream decompress via 3-byte chunks
      const decomp = createDecompressor({ format });
      const restoredParts: Uint8Array[] = [];
      for await (const part of decomp.transform(chunked(compressed, 3))) {
        restoredParts.push(part);
      }
      t.deepEqual(concatBytes(restoredParts), payload, `${format}: round-trip matches payload`);
      t.throws(() => decomp.finish(), /closed/i, `${format}: decompressor closed after transform`);

      // Manual write/finish parity with one-shot compress
      const oneShot = compress(payload, { format });
      const dec2 = createDecompressor({ format });
      const manual = concatBytes([
        ...dec2.write(oneShot.subarray(0, 5)),
        ...dec2.write(oneShot.subarray(5)),
        ...dec2.finish(),
      ]);
      t.deepEqual(manual, payload, `${format}: manual split write/finish matches`);
    }
  });
});
