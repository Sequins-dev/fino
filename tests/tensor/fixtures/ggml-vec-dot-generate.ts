/**
 * Regenerate `ggml-vec-dot.json` from ggml's own CPU kernels. Not a test:
 * it needs a ggml build on the machine and runs only by hand.
 *
 * It was generated with Homebrew's ggml 0.9.9 (the ggml of llama.cpp 8600,
 * 0b6ff4799) on an Apple M5 Max, loading `libggml-cpu-apple_m4.so`:
 *
 *     ./target/debug/fino run tests/tensor/fixtures/ggml-vec-dot-generate.ts \
 *       /opt/homebrew/Cellar/ggml/0.9.9/libexec/libggml-cpu-apple_m4.so
 *
 * For each activation row it records the bytes of `quantize_row_q8_0` /
 * `quantize_row_q8_K` (the arm64 NEON paths) and of their `_generic`
 * scalar references, and for each weight row the `f32` result of
 * `ggml_vec_dot_<type>_q8_<0|K>` (NEON, on the NEON activations) and its
 * `_generic` reference (on the generic activations), called with `nrc = 1`.
 */
import { dlopen } from 'fino:ffi';
import { argv } from 'fino:process';
import { DiskFileSystem } from 'fino:file';
import {
  VEC_DOT_K,
  VEC_DOT_N,
  VEC_DOT_ROWS,
  VEC_DOT_TYPES,
  vecDotActivations,
  vecDotWeights,
} from './ggml-vec-dot.ts';

const path = argv[argv.length - 1]!;
const quantize = { parameters: ['buffer', 'buffer', 'i64'], result: 'void' } as const;
const vecDot = {
  parameters: ['i32', 'buffer', 'usize', 'buffer', 'usize', 'buffer', 'usize', 'i32'],
  result: 'void',
} as const;
const symbols: Record<string, typeof quantize | typeof vecDot> = {
  ggml_cpu_init: { parameters: [], result: 'void' } as never,
};
for (const name of ['quantize_row_q8_0', 'quantize_row_q8_K']) {
  symbols[name] = quantize;
  symbols[`${name}_generic`] = quantize;
}
for (const { type, activation } of VEC_DOT_TYPES) {
  const name = `ggml_vec_dot_${type.toLowerCase().replace('_k', '_K')}_${activation.toLowerCase().replace('_k', '_K')}`;
  symbols[name] = vecDot;
  symbols[`${name}_generic`] = vecDot;
}
const ggml = dlopen(path, symbols as never) as unknown as {
  symbols: Record<string, (...args: unknown[]) => void>;
};
ggml.symbols.ggml_cpu_init!();

const ACTIVATION_BYTES = { Q8_0: (VEC_DOT_K / 32) * 34, Q8_K: (VEC_DOT_K / 256) * 292 };
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

const x = vecDotActivations();
const activations: Record<string, { neon: string[]; generic: string[] }> = {};
const quantized: Record<string, { neon: Uint8Array[]; generic: Uint8Array[] }> = {};
for (const format of ['Q8_0', 'Q8_K'] as const) {
  const name = `quantize_row_${format.toLowerCase().replace('_k', '_K')}`;
  const rows = { neon: [] as Uint8Array[], generic: [] as Uint8Array[] };
  for (let r = 0; r < VEC_DOT_ROWS; r++) {
    const row = x.slice(r * VEC_DOT_K, (r + 1) * VEC_DOT_K);
    for (const [variant, symbol] of [
      ['neon', name],
      ['generic', `${name}_generic`],
    ] as const) {
      const out = new Uint8Array(ACTIVATION_BYTES[format]);
      ggml.symbols[symbol]!(row, out, BigInt(VEC_DOT_K));
      rows[variant].push(out);
    }
  }
  quantized[format] = rows;
  activations[format] = { neon: rows.neon.map(hex), generic: rows.generic.map(hex) };
}

const products: Record<string, { neon: number[]; generic: number[] }> = {};
for (const { type, seed, activation } of VEC_DOT_TYPES) {
  const w = vecDotWeights(type, seed);
  const rowBytes = w.length / VEC_DOT_N;
  const name = `ggml_vec_dot_${type.toLowerCase().replace('_k', '_K')}_${activation.toLowerCase().replace('_k', '_K')}`;
  const result = { neon: [] as number[], generic: [] as number[] };
  for (let r = 0; r < VEC_DOT_ROWS; r++) {
    for (let j = 0; j < VEC_DOT_N; j++) {
      const wrow = w.slice(j * rowBytes, (j + 1) * rowBytes);
      for (const [variant, symbol] of [
        ['neon', name],
        ['generic', `${name}_generic`],
      ] as const) {
        const s = new Float32Array(1);
        const y = quantized[activation]![variant][r]!;
        ggml.symbols[symbol]!(VEC_DOT_K, s, 0, wrow, 0, y, 0, 1);
        result[variant].push(s[0]!);
      }
    }
  }
  products[type] = result;
}

const out = new URL('./ggml-vec-dot.json', import.meta.url).pathname;
await new DiskFileSystem().writeFile(
  out,
  new TextEncoder().encode(
    JSON.stringify(
      {
        source: 'ggml 0.9.9 (llama.cpp 8600, 0b6ff4799), libggml-cpu-apple_m4.so, Apple M5 Max',
        activations,
        products,
      },
      null,
      1,
    ) + '\n',
  ),
);
console.log(`wrote ${out}`);
