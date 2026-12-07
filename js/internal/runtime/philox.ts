/**
 * internal:runtime/philox — the Philox4x32-10 counter-based generator.
 *
 * Philox (Salmon et al., "Parallel random numbers: as easy as 1, 2, 3",
 * SC 2011) is a keyed bijection on 128-bit counters: the words for counter
 * `n` depend on nothing but the key and `n`, so any element of a stream can
 * be computed independently, in any order, on any device, and every device
 * computes the same words. That is what makes it the generator for
 * portable, parallel sampling. The output matches the Random123 reference
 * implementation's known-answer vectors.
 *
 * @internal
 */

const MULTIPLIER_0 = 0xd2511f53;
const MULTIPLIER_1 = 0xcd9e8d57;
const WEYL_0 = 0x9e3779b9;
const WEYL_1 = 0xbb67ae85;

/** The high 32 bits of the 64-bit product of two unsigned 32-bit integers. */
export function mulhi32(a: number, b: number): number {
  // Products of 16-bit halves are exact in a double; carry the middle terms by hand.
  const a0 = a & 0xffff;
  const a1 = a >>> 16;
  const b0 = b & 0xffff;
  const b1 = b >>> 16;
  const low = a0 * b0;
  const middle0 = a1 * b0;
  const middle1 = a0 * b1;
  const carry = ((low >>> 16) + (middle0 & 0xffff) + (middle1 & 0xffff)) >>> 16;
  return (a1 * b1 + (middle0 >>> 16) + (middle1 >>> 16) + carry) >>> 0;
}

/**
 * Philox4x32-10 of the counter `c0..c3` (low word first) under the key
 * `k0, k1`, written as four unsigned 32-bit words to `out` from `at`.
 */
export function philox4x32(
  c0: number,
  c1: number,
  c2: number,
  c3: number,
  k0: number,
  k1: number,
  out: Uint32Array,
  at = 0,
): void {
  for (let round = 0; round < 10; round++) {
    if (round > 0) {
      k0 = (k0 + WEYL_0) >>> 0;
      k1 = (k1 + WEYL_1) >>> 0;
    }
    const high0 = mulhi32(MULTIPLIER_0, c0);
    const low0 = Math.imul(MULTIPLIER_0, c0) >>> 0;
    const high1 = mulhi32(MULTIPLIER_1, c2);
    const low1 = Math.imul(MULTIPLIER_1, c2) >>> 0;
    c0 = (high1 ^ c1 ^ k0) >>> 0;
    c1 = low1;
    c2 = (high0 ^ c3 ^ k1) >>> 0;
    c3 = low0;
  }
  out[at] = c0;
  out[at + 1] = c1;
  out[at + 2] = c2;
  out[at + 3] = c3;
}
