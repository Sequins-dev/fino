/**
 * Deterministic ggml blocks for dequantization tests: random bytes from a
 * fixed linear congruential stream, with every scale field overwritten by a
 * finite value so the decoded output is finite and comparable bit for bit.
 */
import type { GgmlTypeInfo } from 'fino:format/gguf';

/** Byte offsets of the binary16 scale fields in one block, by type name. */
const HALF_SCALES: Readonly<Record<string, readonly number[]>> = {
  Q4_0: [0],
  Q4_1: [0, 2],
  Q5_0: [0],
  Q5_1: [0, 2],
  Q8_0: [0],
  Q2_K: [80, 82],
  Q3_K: [108],
  Q4_K: [0, 2],
  Q5_K: [0, 2],
  Q6_K: [208],
  IQ4_NL: [0],
  IQ4_XS: [0],
};

/** `blocks` blocks of `info`, from `seed`. */
export function makeBlocks(info: GgmlTypeInfo, blocks: number, seed: number): Uint8Array {
  let state = seed >>> 0;
  const next = (): number => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 16) & 0xff;
  };
  const bytes = new Uint8Array(blocks * info.typeSize);
  for (let i = 0; i < bytes.length; i++) bytes[i] = next();
  const view = new DataView(bytes.buffer);
  for (let b = 0; b < blocks; b++) {
    const at = b * info.typeSize;
    for (const offset of HALF_SCALES[info.name] ?? []) {
      // Sign, an exponent in [5, 20], and a random mantissa: finite, normal.
      const exponent = 5 + (next() % 16);
      view.setUint16(
        at + offset,
        ((next() & 1) << 15) | (exponent << 10) | ((next() << 2) & 0x3ff),
        true,
      );
    }
    if (info.name === 'Q8_K') view.setFloat32(at, (next() - 128) / 977, true);
  }
  return bytes;
}

/** The types the fixture covers: every block type ggml can dequantize. */
export const BLOCK_TYPES = Object.keys(HALF_SCALES).concat('Q8_K');
