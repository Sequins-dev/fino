/**
 * Deterministic inputs for the ggml quantized dot-product fixture: weight
 * blocks for each type cpu-simd quantizes activations for, and activation
 * rows chosen to reach every branch of ggml's activation quantization.
 *
 * `ggml-vec-dot.json` holds what ggml itself computed from exactly these
 * inputs; `ggml-vec-dot-generate.ts` regenerates it (see its header).
 */
import { ggmlTypeByName } from 'fino:format/gguf';
import { makeBlocks } from '../../format/fixtures/ggml-blocks.ts';

/** Weight types, the seed of their blocks, and the activation format ggml pairs them with. */
export const VEC_DOT_TYPES = [
  { type: 'Q4_0', seed: 21, activation: 'Q8_0' },
  { type: 'Q8_0', seed: 22, activation: 'Q8_0' },
  { type: 'Q4_K', seed: 23, activation: 'Q8_K' },
  { type: 'Q6_K', seed: 24, activation: 'Q8_K' },
] as const;

/** Values per row. Two Q8_K blocks, sixteen Q8_0 blocks. */
export const VEC_DOT_K = 512;
/** Weight rows per type. */
export const VEC_DOT_N = 3;
/** Activation rows. */
export const VEC_DOT_ROWS = 4;

/** `VEC_DOT_N` rows of `type` weights, `VEC_DOT_K` values each. */
export function vecDotWeights(type: string, seed: number): Uint8Array {
  const info = ggmlTypeByName(type)!;
  return makeBlocks(info, (VEC_DOT_N * VEC_DOT_K) / info.blockSize, seed);
}

/**
 * The activation rows:
 *
 * 0. smooth values of mixed magnitude;
 * 1. every 32-value block led by `127` and otherwise `m + 0.5`, so both
 *    Q8_0 (scale 1) and Q8_K (scale -1) meet an exact tie at every value;
 * 2. the same led by `-127`, so Q8_K's signed maximum is negative;
 * 3. a first 256 values of zero (a zero Q8_K block and eight zero Q8_0
 *    blocks), then smooth values.
 */
export function vecDotActivations(): Float32Array {
  const k = VEC_DOT_K;
  const x = new Float32Array(VEC_DOT_ROWS * k);
  for (let i = 0; i < k; i++) {
    const smooth = Math.cos(i * 0.37) * (1 + (i % 7));
    const tie = ((i * 37) % 251) - 125 + 0.5;
    x[i] = smooth;
    x[k + i] = i % 32 === 0 ? 127 : tie;
    x[2 * k + i] = i % 32 === 0 ? -127 : -tie;
    x[3 * k + i] = i < 256 ? 0 : smooth;
  }
  return x;
}
