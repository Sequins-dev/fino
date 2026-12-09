/**
 * Benchmarks for fino:format/gguf: header parsing with a vocabulary-sized
 * string array, and reference dequantization throughput per block type.
 *
 * Run with: ./target/release/fino bench benchmarks/format/gguf.bench.ts
 */
import { bench } from 'fino:bench';
import { dequantize, ggmlTypeByName, parseGguf, writeGguf } from 'fino:format/gguf';

const VOCAB = Array.from({ length: 32000 }, (_, i) => `token_${i}`);
const HEADER = writeGguf({
  'general.architecture': { type: 'string', value: 'llama' },
  'llama.context_length': { type: 'u32', value: 2048 },
  'tokenizer.ggml.tokens': { type: 'array', itemType: 'string', value: VOCAB },
  'tokenizer.ggml.scores': {
    type: 'array',
    itemType: 'f32',
    value: new Float32Array(VOCAB.length),
  },
});

bench('parseGguf', (b) => {
  b.measure('32k-token vocabulary header', () => parseGguf(HEADER));
});

// 64 Ki elements per type: random bytes with finite half-precision scales.
const ELEMENTS = 65536;
function blocks(name: string): Uint8Array {
  const info = ggmlTypeByName(name)!;
  const bytes = new Uint8Array((ELEMENTS / info.blockSize) * info.typeSize);
  let seed = 1;
  for (let i = 0; i < bytes.length; i++) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    bytes[i] = seed >>> 24;
  }
  // Clear the exponent's top bit of every byte pair so no scale is NaN or infinite.
  for (let i = 1; i < bytes.length; i += 2) bytes[i]! &= 0x3b;
  return bytes;
}

bench('dequantize 64Ki elements', (b) => {
  for (const name of ['F16', 'Q8_0', 'Q4_0', 'Q4_K', 'Q5_K', 'Q6_K']) {
    const data = blocks(name);
    b.measure(name, () => dequantize(name, data, ELEMENTS));
  }
});
