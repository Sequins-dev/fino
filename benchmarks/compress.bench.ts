/**
 * Benchmarks for fino:compress
 *
 * Covers gzip, deflate, deflate-raw, brotli, zstd, lz4, and snappy across
 * 1KiB, 64KiB, and 1MiB payloads (one-shot and streaming), gating optional
 * native codecs cleanly on their availability flags.
 *
 * Run with: ./target/release/fino bench benchmarks/compress.bench.ts
 */
import {
  brotliAvailable,
  compress,
  createCompressor,
  createDecompressor,
  decompress,
  lz4Available,
  snappyAvailable,
  zstdAvailable,
  type CompressionFormat,
} from 'fino:compress';
import { bench } from 'fino:bench';

const encoder = new TextEncoder();

function buildJsonPayload(targetBytes: number): Uint8Array {
  const record =
    '{"id":42,"service":"fino-runtime","region":"us-east-1","status":"healthy","latencyMs":1.23,"tags":["http","v8","perf"]}\n';
  const repeats = Math.max(1, Math.ceil(targetBytes / record.length));
  return encoder.encode(record.repeat(repeats)).subarray(0, targetBytes);
}

const PAYLOAD_1K = buildJsonPayload(1024);
const PAYLOAD_64K = buildJsonPayload(65536);
const PAYLOAD_1M = buildJsonPayload(1024 * 1024);

const formats: CompressionFormat[] = ['gzip', 'deflate', 'deflate-raw'];
if (brotliAvailable) formats.push('brotli');
if (zstdAvailable) formats.push('zstd');
if (lz4Available) formats.push('lz4');
if (snappyAvailable) formats.push('snappy');

const compressed1k = new Map<CompressionFormat, Uint8Array>(
  formats.map((format) => [format, compress(PAYLOAD_1K, { format })]),
);
const compressed64k = new Map<CompressionFormat, Uint8Array>(
  formats.map((format) => [format, compress(PAYLOAD_64K, { format })]),
);
const compressed1m = new Map<CompressionFormat, Uint8Array>(
  formats.map((format) => [format, compress(PAYLOAD_1M, { format })]),
);

function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

bench('compress 1KiB (one-shot & streaming)', (b) => {
  for (const format of formats) {
    const comp = compressed1k.get(format)!;
    b.measure(`${format} compress 1KiB`, () => compress(PAYLOAD_1K, { format }));
    b.measure(`${format} decompress 1KiB`, () => decompress(comp, { format }));
    b.measure(`${format} stream compress 1KiB`, () => {
      const compressor = createCompressor({ format });
      try {
        return concat([
          ...compressor.write(PAYLOAD_1K.subarray(0, 512)),
          ...compressor.write(PAYLOAD_1K.subarray(512)),
          ...compressor.finish(),
        ]);
      } finally {
        compressor.close();
      }
    });
    b.measure(`${format} stream decompress 1KiB`, () => {
      const decompressor = createDecompressor({ format });
      const mid = comp.byteLength >> 1;
      try {
        return concat([
          ...decompressor.write(comp.subarray(0, mid)),
          ...decompressor.write(comp.subarray(mid)),
          ...decompressor.finish(),
        ]);
      } finally {
        decompressor.close();
      }
    });
  }
});

bench('compress 64KiB (one-shot)', (b) => {
  for (const format of formats) {
    const comp = compressed64k.get(format)!;
    b.measure(`${format} compress 64KiB`, () => compress(PAYLOAD_64K, { format }));
    b.measure(`${format} decompress 64KiB`, () => decompress(comp, { format }));
  }
});

bench('compress 1MiB (one-shot)', (b) => {
  for (const format of formats) {
    const comp = compressed1m.get(format)!;
    b.measure(`${format} compress 1MiB`, () => compress(PAYLOAD_1M, { format }));
    b.measure(`${format} decompress 1MiB`, () => decompress(comp, { format }));
  }
});
