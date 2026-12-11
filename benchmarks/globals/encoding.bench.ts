/**
 * Benchmarks for Encoding globals and structuredClone.
 *
 * Covers `TextEncoder.encode`/`encodeInto`, `TextDecoder.decode` (ASCII, mixed
 * UTF-8/emoji, `fatal: true`, streaming across multi-byte boundaries, UTF-16LE),
 * `btoa`/`atob`, and `structuredClone` (copy vs `ArrayBuffer` transfer).
 *
 * Run with: ./target/release/fino bench benchmarks/globals/encoding.bench.ts
 */
import { bench } from 'fino:bench';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const fatalDecoder = new TextDecoder('utf-8', { fatal: true });
const utf16Decoder = new TextDecoder('utf-16le');

const ASCII_32 = 'hello-fino-benchmark-payload-123';
const ASCII_4K = 'abcdefgh01234567'.repeat(256);
const ASCII_64K = 'abcdefgh01234567'.repeat(4096);

const UTF8_UNIT = 'Héllo 世界 🚀 café naïve résumé — ';
const UTF8_SMALL = UTF8_UNIT;
const UTF8_4K = UTF8_UNIT.repeat(100);
const UTF8_64K = UTF8_UNIT.repeat(1600);

const ASCII_32_BYTES = encoder.encode(ASCII_32);
const ASCII_4K_BYTES = encoder.encode(ASCII_4K);
const ASCII_64K_BYTES = encoder.encode(ASCII_64K);
const UTF8_SMALL_BYTES = encoder.encode(UTF8_SMALL);
const UTF8_4K_BYTES = encoder.encode(UTF8_4K);
const UTF8_64K_BYTES = encoder.encode(UTF8_64K);

// Build UTF-16LE bytes for a 4KiB code-unit string.
const UTF16_4K_U16 = new Uint16Array(UTF8_4K.length);
for (let i = 0; i < UTF8_4K.length; i++) UTF16_4K_U16[i] = UTF8_4K.charCodeAt(i);
const UTF16_4K_BYTES = new Uint8Array(UTF16_4K_U16.buffer);

// Split UTF8_4K_BYTES into chunks that cut across multi-byte code points.
const STREAM_CHUNKS: Uint8Array[] = [];
for (let offset = 0; offset < UTF8_4K_BYTES.byteLength; offset += 63) {
  STREAM_CHUNKS.push(
    UTF8_4K_BYTES.subarray(offset, Math.min(offset + 63, UTF8_4K_BYTES.byteLength)),
  );
}

const ENCODE_DEST_64K = new Uint8Array(UTF8_64K_BYTES.byteLength + 16);

bench('TextEncoder.encode', (b) => {
  b.measure('ASCII 32B', () => encoder.encode(ASCII_32));
  b.measure('ASCII 4KiB', () => encoder.encode(ASCII_4K));
  b.measure('ASCII 64KiB', () => encoder.encode(ASCII_64K));
  b.measure('UTF-8 mixed small', () => encoder.encode(UTF8_SMALL));
  b.measure('UTF-8 mixed ~4KiB', () => encoder.encode(UTF8_4K));
  b.measure('UTF-8 mixed ~64KiB', () => encoder.encode(UTF8_64K));
});

bench('TextEncoder.encodeInto', (b) => {
  b.measure('encodeInto ASCII 4KiB', () => encoder.encodeInto(ASCII_4K, ENCODE_DEST_64K));
  b.measure('encodeInto ASCII 64KiB', () => encoder.encodeInto(ASCII_64K, ENCODE_DEST_64K));
  b.measure('encodeInto UTF-8 ~4KiB', () => encoder.encodeInto(UTF8_4K, ENCODE_DEST_64K));
  b.measure('encodeInto UTF-8 ~64KiB', () => encoder.encodeInto(UTF8_64K, ENCODE_DEST_64K));
});

bench('TextDecoder.decode', (b) => {
  b.measure('ASCII 32B', () => decoder.decode(ASCII_32_BYTES));
  b.measure('ASCII 4KiB', () => decoder.decode(ASCII_4K_BYTES));
  b.measure('ASCII 64KiB', () => decoder.decode(ASCII_64K_BYTES));
  b.measure('UTF-8 mixed ~4KiB', () => decoder.decode(UTF8_4K_BYTES));
  b.measure('UTF-8 mixed ~64KiB', () => decoder.decode(UTF8_64K_BYTES));
  b.measure('UTF-8 fatal ~4KiB', () => fatalDecoder.decode(UTF8_4K_BYTES));
  b.measure('UTF-8 streaming (63B chunks, ~4KiB)', () => {
    const streamDec = new TextDecoder();
    let out = '';
    for (let i = 0; i < STREAM_CHUNKS.length; i++) {
      out += streamDec.decode(STREAM_CHUNKS[i]!, { stream: true });
    }
    out += streamDec.decode();
    return out;
  });
  b.measure('UTF-16LE ~4KiB chars', () => utf16Decoder.decode(UTF16_4K_BYTES));
});

bench('structuredClone copy vs transfer', (b) => {
  const flatObj = { id: 1, name: 'fino', active: true, score: 99.5 };
  const deepTree = {
    meta: { version: 2, tags: ['perf', 'bench', 'v8'] },
    items: Array.from({ length: 100 }, (_, i) => ({
      id: i,
      label: `item-${i}`,
      nested: { a: i, b: i * 2 },
    })),
  };
  const mapSetObj = {
    map: new Map(Array.from({ length: 32 }, (_, i) => [`k${i}`, i])),
    set: new Set(Array.from({ length: 32 }, (_, i) => `v${i}`)),
  };
  const copyBuf64k = new ArrayBuffer(65536);
  const copyBuf1m = new ArrayBuffer(1024 * 1024);

  b.measure('flat object', () => structuredClone(flatObj));
  b.measure('100-node nested tree', () => structuredClone(deepTree));
  b.measure('Map + Set (32 entries each)', () => structuredClone(mapSetObj));
  b.measure('ArrayBuffer 64KiB copy', () => structuredClone(copyBuf64k));
  b.measure('ArrayBuffer 64KiB transfer', {
    setup() {
      return { buf: new ArrayBuffer(65536) };
    },
    fn(ctx) {
      ctx.buf = structuredClone(ctx.buf, { transfer: [ctx.buf] });
      return ctx.buf.byteLength;
    },
  });
  b.measure('ArrayBuffer 1MiB copy', () => structuredClone(copyBuf1m));
  b.measure('ArrayBuffer 1MiB transfer', {
    setup() {
      return { buf: new ArrayBuffer(1024 * 1024) };
    },
    fn(ctx) {
      ctx.buf = structuredClone(ctx.buf, { transfer: [ctx.buf] });
      return ctx.buf.byteLength;
    },
  });
});
