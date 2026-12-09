/**
 * ggml block-quantized weights in the tensor engine: `quantMatmul`,
 * `quantRows`, and `dequantize` on the reference backend agree with
 * decoding the blocks as ggml does and multiplying in f32, and are refused
 * where a device has no kernel for the type.
 */
import { describe, it } from 'fino:test/test';
import { dequantize as decodeBlocks, ggmlTypeByName } from 'fino:format/gguf';
import { toBf16Bits, toF16Bits } from 'internal:tensor/dtype';
import { matmul } from 'internal:tensor/linalg';
import { transpose } from 'internal:tensor/movement';
import {
  dequantize,
  quantMatmul,
  quantRowBytes,
  quantRows,
  quantWeight,
} from 'internal:tensor/quant';
import { REFERENCE_QUANT_TYPES } from 'internal:tensor/quant-reference';
import { ReferenceBackend } from 'internal:tensor/reference';
import { fromValues, realize, type Tensor } from 'internal:tensor/tensor';
import { FakeBackend } from './fake-backend.ts';
import { makeBlocks } from '../format/fixtures/ggml-blocks.ts';

const cpu = new ReferenceBackend();

// A deterministic quantized matrix of `rows` rows of `k` values.
function weight(type: string, rows: number, k: number, seed = 7): { w: Tensor; bytes: Uint8Array } {
  const info = ggmlTypeByName(type)!;
  const blocks = (rows * k) / info.blockSize;
  const bytes =
    info.blockSize === 1 ? plainBytes(type, rows * k, seed) : makeBlocks(info, blocks, seed);
  return { w: quantWeight(cpu, bytes, rows, { type, k }), bytes };
}

function plainBytes(type: string, count: number, seed: number): Uint8Array {
  const values = Array.from({ length: count }, (_, i) => Math.sin(seed + i) * 2);
  if (type === 'F32') return new Uint8Array(new Float32Array(values).buffer);
  const bits = values.map((v) => (type === 'F16' ? toF16Bits(v) : toBf16Bits(v)));
  return new Uint8Array(new Uint16Array(bits).buffer);
}

function inputs(count: number, seed = 1): number[] {
  return Array.from({ length: count }, (_, i) => Math.cos(seed * 31 + i * 0.7));
}

async function values(tensor: Tensor): Promise<number[]> {
  const data = await tensor.data();
  tensor.dispose();
  return Array.from(data as Float32Array);
}

function close(
  t: { ok(value: unknown, message?: string): void },
  got: number[],
  want: number[],
  k: number,
  label: string,
) {
  const atol = 1e-6 * Math.sqrt(k);
  for (let i = 0; i < want.length; i++) {
    const tolerance = atol + 1e-5 * Math.abs(want[i]!);
    if (!(Math.abs(got[i]! - want[i]!) <= tolerance)) {
      t.ok(false, `${label}: element ${i} is ${got[i]}, want ${want[i]}`);
      return;
    }
  }
  t.ok(true, label);
}

describe('quantized weights — reference kernels', () => {
  it('dequantizes exactly as ggml does, for every reference type', async (t) => {
    for (const type of REFERENCE_QUANT_TYPES) {
      const k = ggmlTypeByName(type)!.blockSize === 256 ? 256 : 64;
      const { w, bytes } = weight(type, 3, k);
      const got = await values(dequantize(w, { type, k }));
      t.deepEqual(got, Array.from(decodeBlocks(type, bytes, 3 * k)), type);
      w.dispose();
    }
  });

  it('multiplies by the decoded matrix, transposed, for every reference type', async (t) => {
    for (const type of REFERENCE_QUANT_TYPES) {
      const k = ggmlTypeByName(type)!.blockSize === 256 ? 512 : 96;
      const { w, bytes } = weight(type, 5, k, 11);
      using x = fromValues(cpu, inputs(4 * k), [4, k], 'f32');
      using decoded = fromValues(cpu, Array.from(decodeBlocks(type, bytes, 5 * k)), [5, k], 'f32');
      const want = await values(matmul(x, transpose(decoded, 0, 1)));
      const got = quantMatmul(x, w, { type, k });
      t.deepEqual([...got.shape], [4, 5], type);
      close(t, await values(got), want, k, type);
      w.dispose();
    }
  });

  it('broadcasts leading axes, accepts a vector, and reads strided inputs', async (t) => {
    const k = 256;
    const { w, bytes } = weight('Q4_K', 3, k);
    using decodedT = transpose(
      fromValues(cpu, Array.from(decodeBlocks('Q4_K', bytes, 3 * k)), [3, k], 'f32'),
      0,
      1,
    );
    using batch = fromValues(cpu, inputs(2 * 2 * k), [2, 2, k], 'f32');
    const batched = quantMatmul(batch, w, { type: 'Q4_K', k });
    t.deepEqual([...batched.shape], [2, 2, 3]);
    close(t, await values(batched), await values(matmul(batch, decodedT)), k, 'batched');
    using vector = fromValues(cpu, inputs(k, 5), [k], 'f32');
    const single = quantMatmul(vector, w, { type: 'Q4_K', k });
    t.deepEqual([...single.shape], [3]);
    close(t, await values(single), await values(matmul(vector, decodedT)), k, 'vector');
    // A transposed view: the input's rows are columns of its storage.
    using stored = fromValues(cpu, inputs(k * 2, 9), [k, 2], 'f32');
    using strided = transpose(stored, 0, 1);
    close(
      t,
      await values(quantMatmul(strided, w, { type: 'Q4_K', k })),
      await values(matmul(strided, decodedT)),
      k,
      'strided',
    );
    w.dispose();
  });

  it('selects whole rows by index, and refuses an index out of range at dispatch', async (t) => {
    const k = 32;
    const { w, bytes } = weight('Q8_0', 4, k);
    const decoded = Array.from(decodeBlocks('Q8_0', bytes, 4 * k));
    using ids = fromValues(cpu, [3, 0, 3, 1], [2, 2], 'i32');
    const rows = quantRows(w, ids, { type: 'Q8_0', k });
    t.deepEqual([...rows.shape], [2, 2, k]);
    const want = [3, 0, 3, 1].flatMap((r) => decoded.slice(r * k, (r + 1) * k));
    t.deepEqual(await values(rows), want);
    using bad = fromValues(cpu, [4], [1], 'i32');
    await t.rejects(
      () => realize(quantRows(w, bad, { type: 'Q8_0', k })),
      /index 4 is out of range for 4 rows/,
    );
    using negative = fromValues(cpu, [-1], [1], 'i32');
    await t.rejects(() => realize(quantRows(w, negative, { type: 'Q8_0', k })), /out of range/);
    w.dispose();
  });

  it('produces empty results without reading the weight', async (t) => {
    const { w } = weight('Q8_0', 2, 32);
    using none = fromValues(cpu, [], [0, 32], 'f32');
    const out = quantMatmul(none, w, { type: 'Q8_0', k: 32 });
    t.deepEqual([...out.shape], [0, 2]);
    t.deepEqual(await values(out), []);
    w.dispose();
  });
});

describe('quantized weights — composition checks', () => {
  it('sizes rows and refuses unknown types and partial blocks', (t) => {
    t.equal(quantRowBytes({ type: 'Q4_K', k: 512 }), 288);
    t.equal(quantRowBytes({ type: 'F16', k: 3 }), 6);
    t.throws(() => quantRowBytes({ type: 'Q9', k: 32 }), /unknown ggml type/);
    t.throws(() => quantRowBytes({ type: 'Q4_0', k: 48 }), /not a whole number of Q4_0 blocks/);
    t.throws(() => quantRowBytes({ type: 'Q4_0', k: 0 }), RangeError);
    t.throws(
      () => quantWeight(cpu, new Uint8Array(33), 1, { type: 'Q8_0', k: 32 }),
      /take 34 bytes, not 33/,
    );
  });

  it('refuses operands of the wrong dtype or shape when composed', (t) => {
    const { w } = weight('Q8_0', 2, 32);
    using x = fromValues(cpu, inputs(32), [1, 32], 'f32');
    using x64 = fromValues(cpu, inputs(64), [1, 64], 'f32');
    using xi = fromValues(cpu, new Array(32).fill(1), [1, 32], 'i32');
    using notBytes = fromValues(cpu, new Array(68).fill(0), [2, 34], 'i32');
    using wrongWidth = fromValues(cpu, new Array(66).fill(0), [2, 33], 'u8');
    t.throws(() => quantMatmul(x64, w, { type: 'Q8_0', k: 32 }), /f32 input of \[\.\.\., 32\]/);
    t.throws(() => quantMatmul(xi, w, { type: 'Q8_0', k: 32 }), /f32 input/);
    t.throws(
      () => quantMatmul(x, notBytes, { type: 'Q8_0', k: 32 }),
      /as u8 \[rows, 34\], not i32/,
    );
    t.throws(() => quantMatmul(x, wrongWidth, { type: 'Q8_0', k: 32 }), /not u8 \[2, 33\]/);
    t.throws(() => quantMatmul(x, w, { type: 'Q4_0', k: 32 }), /as u8 \[rows, 18\]/);
    t.throws(() => quantRows(w, x, { type: 'Q8_0', k: 32 }), /i32 indices, not f32/);
    t.throws(() => quantMatmul(x, w, { type: 'IQ2_XXS', k: 256 }), TypeError);
    w.dispose();
  });

  it('refuses a device without kernels for the type, naming what it supports', (t) => {
    const fake = new FakeBackend();
    using w = quantWeight(fake, new Uint8Array(34), 1, { type: 'Q8_0', k: 32 });
    using x = fromValues(fake, inputs(32), [32], 'f32');
    t.throws(
      () => quantMatmul(x, w, { type: 'Q8_0', k: 32 }),
      /device fake:0 does not support Q8_0 weights; it supports no quantized types/,
    );
    t.throws(() => dequantize(w, { type: 'Q8_0', k: 32 }), /does not support Q8_0 weights/);
    t.throws(
      () =>
        quantMatmul(
          fromValues(cpu, inputs(256), [256], 'f32'),
          quantWeight(cpu, new Uint8Array(66), 1, { type: 'IQ2_XXS', k: 256 }),
          { type: 'IQ2_XXS', k: 256 },
        ),
      /cpu:0 does not support IQ2_XXS weights; it supports F32, F16/,
    );
  });
});
