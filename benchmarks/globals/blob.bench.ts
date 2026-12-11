/**
 * Benchmarks for Blob and File globals.
 *
 * Covers multi-part construction, `Blob.slice()` (small/large/1MiB),
 * `Blob.text()`, `Blob.arrayBuffer()`, `Blob.bytes()`, and `Blob.stream()`.
 *
 * Run with: ./target/release/fino bench benchmarks/globals/blob.bench.ts
 */
import { bench } from 'fino:bench';

const STR_4K = 'hello-blob-data-'.repeat(256);
const STR_64K = 'hello-blob-data-'.repeat(4096);
const BUF_4K = new Uint8Array(4096).fill(0x41);
const BUF_64K = new Uint8Array(65536).fill(0x42);
const BUF_1M = new Uint8Array(1024 * 1024).fill(0x43);

const BLOB_4K = new Blob([STR_4K], { type: 'text/plain' });
const BLOB_64K = new Blob([STR_64K], { type: 'text/plain' });
const BLOB_1M = new Blob([BUF_1M], { type: 'application/octet-stream' });

bench('Blob construction', (b) => {
  b.measure('from 4KiB string', () => new Blob([STR_4K]));
  b.measure('from 64KiB string', () => new Blob([STR_64K]));
  b.measure('from 64KiB Uint8Array', () => new Blob([BUF_64K]));
  b.measure(
    'multi-part mixed (string + Uint8Array + Blob)',
    () => new Blob(['header:', BUF_4K, BLOB_4K, ':footer'], { type: 'application/octet-stream' }),
  );
  b.measure(
    'File 4KiB',
    () => new File([BUF_4K], 'payload.bin', { type: 'application/octet-stream' }),
  );
});

bench('Blob.slice', (b) => {
  b.measure('slice 1KiB from 4KiB', () => BLOB_4K.slice(512, 1536));
  b.measure('slice 32KiB from 64KiB', () => BLOB_64K.slice(4096, 36864));
  b.measure('slice 512KiB from 1MiB', () => BLOB_1M.slice(65536, 589824));
  b.measure('slice 1KiB from 1MiB', () => BLOB_1M.slice(0, 1024));
});

bench('Blob consumption', (b) => {
  b.measure('text() 4KiB', async () => await BLOB_4K.text());
  b.measure('text() 64KiB', async () => await BLOB_64K.text());
  b.measure('arrayBuffer() 64KiB', async () => await BLOB_64K.arrayBuffer());
  b.measure('bytes() 64KiB', async () => await BLOB_64K.bytes());
  b.measure('stream() drain 64KiB', async () => {
    const reader = BLOB_64K.stream().getReader();
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
    }
    return total;
  });
});
