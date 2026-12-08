/**
 * Benchmarks for fino:bytes/checksum.
 *
 * Run with: fino bench benchmarks/bytes/checksum.bench.ts
 */
import { crc32, crc32c, fnv1a32, fnv1a64 } from 'fino:bytes/checksum';
import { bench } from 'fino:bench';

const small = Uint8Array.from({ length: 64 }, (_, i) => i);
const large = Uint8Array.from({ length: 1024 * 1024 }, (_, i) => (i * 2654435761) >>> 24);

bench('bytes/checksum', (b) => {
  b.measure('crc32 64 B', () => crc32(small));
  b.measure('crc32c 64 B', () => crc32c(small));
  b.measure('fnv1a32 64 B', () => fnv1a32(small));
  b.measure('fnv1a64 64 B', () => fnv1a64(small));
  b.measure('crc32 1 MiB', () => crc32(large));
  b.measure('crc32c 1 MiB', () => crc32c(large));
});
