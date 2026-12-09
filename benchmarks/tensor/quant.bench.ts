/**
 * Quantized matrix products: the cpu-simd device's Wasm kernels per weight
 * type at a decode shape (one row) and a prefill shape (64 rows) of a
 * 2048-wide layer, and the reference oracle at a small shape for scale.
 *
 * Run with: ./target/release/fino bench benchmarks/tensor/quant.bench.ts
 */
import { bench } from 'fino:bench';
import { ggmlTypeByName } from 'fino:format/gguf';
import { CpuSimdBackend } from 'internal:tensor/cpu-simd';
import { quantMatmul, quantWeight } from 'internal:tensor/quant';
import { WASM_QUANT_TYPES } from 'internal:tensor/quant-wasm';
import { ReferenceBackend } from 'internal:tensor/reference';
import { fromValues, realize, type Tensor } from 'internal:tensor/tensor';
import type { DeviceBackend } from 'internal:tensor/backend';
import { makeBlocks } from '../../tests/format/fixtures/ggml-blocks.ts';

const simd = new CpuSimdBackend();
const reference = new ReferenceBackend();

function weightBytes(type: string, rows: number, k: number): Uint8Array {
  const info = ggmlTypeByName(type)!;
  if (info.blockSize === 1)
    return new Uint8Array(rows * k * info.typeSize).map((_, i) => (i * 37) & 0x3b);
  return makeBlocks(info, (rows * k) / info.blockSize, 5);
}

async function operands(
  backend: DeviceBackend,
  type: string,
  rows: number,
  n: number,
  k: number,
): Promise<[Tensor, Tensor]> {
  const w = quantWeight(backend, weightBytes(type, n, k), n, { type, k });
  const x = fromValues(
    backend,
    Float32Array.from({ length: rows * k }, (_, i) => Math.sin(i)),
    [rows, k],
    'f32',
  );
  await realize(w, x);
  return [w, x];
}

function product(
  b: Parameters<Parameters<typeof bench>[1]>[0],
  name: string,
  backend: DeviceBackend,
  type: string,
  rows: number,
  n: number,
  k: number,
): void {
  b.measure(name, {
    setup: () => operands(backend, type, rows, n, k),
    fn: async ([w, x]) => {
      using y = quantMatmul(x, w, { type, k });
      await realize(y);
    },
    teardown: ([w, x]) => {
      w.dispose();
      x.dispose();
    },
  });
}

bench('quantMatmul cpu-simd', (b) => {
  for (const type of WASM_QUANT_TYPES) {
    product(b, `${type} 1x2048 by 2048x2048`, simd, type, 1, 2048, 2048);
    product(b, `${type} 64x2048 by 2048x2048`, simd, type, 64, 2048, 2048);
  }
});

bench('quantMatmul reference', (b) => {
  product(b, 'Q8_0 1x256 by 256x256', reference, 'Q8_0', 1, 256, 256);
  product(b, 'Q8_0 1x256 by 256x256 (cpu-simd)', simd, 'Q8_0', 1, 256, 256);
});
