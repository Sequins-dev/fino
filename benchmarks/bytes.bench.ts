/**
 * Benchmarks for fino:bytes text encodings and comparison.
 *
 * Run with: fino bench benchmarks/bytes.bench.ts
 */
import {
  compareBytes,
  concatBytes,
  decodeBase64,
  decodeBase64Url,
  decodeHex,
  encodeBase64,
  encodeBase64Url,
  encodeHex,
  equalBytes,
  timingSafeEqualBytes,
} from 'fino:bytes';
import { bench } from 'fino:bench';

const small = Uint8Array.from({ length: 32 }, (_, i) => i * 7);
const large = Uint8Array.from({ length: 64 * 1024 }, (_, i) => (i * 2654435761) >>> 24);
const smallB64 = encodeBase64(small);
const largeB64 = encodeBase64(large);
const smallB64Url = encodeBase64Url(small);
const smallHex = encodeHex(small);
const largeCopy = large.slice();

bench('bytes/encoding', (b) => {
  b.measure('encodeBase64 32 B', () => encodeBase64(small));
  b.measure('decodeBase64 32 B', () => decodeBase64(smallB64));
  b.measure('encodeBase64Url 32 B', () => encodeBase64Url(small));
  b.measure('decodeBase64Url strict 32 B', () => decodeBase64Url(smallB64Url, { strict: true }));
  b.measure('encodeHex 32 B', () => encodeHex(small));
  b.measure('decodeHex 32 B', () => decodeHex(smallHex));
  b.measure('encodeBase64 64 KiB', () => encodeBase64(large));
  b.measure('decodeBase64 64 KiB', () => decodeBase64(largeB64));
});

bench('bytes/compare', (b) => {
  b.measure('equalBytes 64 KiB', () => equalBytes(large, largeCopy));
  b.measure('compareBytes 64 KiB', () => compareBytes(large, largeCopy));
  b.measure('timingSafeEqualBytes 64 KiB', () => timingSafeEqualBytes(large, largeCopy));
  b.measure('concatBytes 3 parts', () => concatBytes([small, small, small]));
});
