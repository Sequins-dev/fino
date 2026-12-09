/**
 * The cpu-simd device: its Wasm quantized kernels against the exact product
 * of the same 8-bit activations with the decoded weights, its typed-array
 * fast paths against the reference, its fallbacks, its memory, and the
 * conformance suite.
 */
import { describe, it } from 'fino:test/test';
import { dequantize as decodeBlocks, ggmlTypeByName } from 'fino:format/gguf';
import 'internal:tensor/create';
import { formatReport, runConformance } from 'internal:tensor/conformance';
import { CpuSimdBackend, quantizeActivations } from 'internal:tensor/cpu-simd';
import { toF16Bits } from 'internal:tensor/dtype';
import { matmul } from 'internal:tensor/linalg';
import { quantMatmul, quantRows, quantWeight } from 'internal:tensor/quant';
import { ACTIVATION_FORMAT, ACTIVATION_SPAN, WASM_QUANT_TYPES } from 'internal:tensor/quant-wasm';
import { ReferenceBackend } from 'internal:tensor/reference';
import { defaultRegistry } from 'internal:tensor/registry';
import { fromValues, type Tensor } from 'internal:tensor/tensor';
import { rmsNorm } from 'internal:tensor/dispatch';
import { makeBlocks } from '../format/fixtures/ggml-blocks.ts';

const simd = new CpuSimdBackend(0, { maximumPages: 1024 });
const cpu = new ReferenceBackend();

function weightBytes(type: string, rows: number, k: number, seed: number): Uint8Array {
  if (type === 'F32')
    return new Uint8Array(
      Float32Array.from({ length: rows * k }, (_, i) => Math.sin(seed + i)).buffer,
    );
  if (type === 'F16') {
    return new Uint8Array(
      Uint16Array.from({ length: rows * k }, (_, i) => toF16Bits(Math.sin(seed + i))).buffer,
    );
  }
  const info = ggmlTypeByName(type)!;
  return makeBlocks(info, (rows * k) / info.blockSize, seed);
}

function inputs(rows: number, k: number): Float32Array {
  return Float32Array.from({ length: rows * k }, (_, i) => Math.cos(i * 0.37) * (1 + (i % 7)));
}

// The exact product of x, rounded to 8 bits as the kernels round it, with the decoded weights.
function expected(
  type: string,
  bytes: Uint8Array,
  x: Float32Array,
  rows: number,
  n: number,
  k: number,
): Float64Array {
  const w = decodeBlocks(type, bytes, n * k);
  let xs: Float64Array = Float64Array.from(x);
  const format = ACTIVATION_FORMAT[type];
  if (format !== undefined) {
    const span = ACTIVATION_SPAN[format];
    const q = new Int8Array(rows * k);
    const scales = new Float32Array((rows * k) / span);
    quantizeActivations(format, x, q, scales, new Int32Array((rows * k) / 16));
    xs = Float64Array.from(q, (v, i) => v * scales[Math.floor(i / span)]!);
  }
  const out = new Float64Array(rows * n);
  for (let r = 0; r < rows; r++) {
    for (let j = 0; j < n; j++) {
      let s = 0;
      for (let i = 0; i < k; i++) s += xs[r * k + i]! * w[j * k + i]!;
      out[r * n + j] = s;
    }
  }
  return out;
}

async function product(
  backend: CpuSimdBackend | ReferenceBackend,
  type: string,
  bytes: Uint8Array,
  x: Float32Array,
  rows: number,
  n: number,
  k: number,
) {
  const w = quantWeight(backend, bytes, n, { type, k });
  const xt = fromValues(backend, x, [rows, k], 'f32');
  const y = quantMatmul(xt, w, { type, k });
  try {
    return (await y.data()) as Float32Array;
  } finally {
    for (const t of [w, xt, y]) t.dispose();
  }
}

function worst(a: ArrayLike<number>, b: ArrayLike<number>): { error: number; scale: number } {
  let error = 0;
  let scale = 0;
  for (let i = 0; i < b.length; i++) {
    error = Math.max(error, Math.abs(a[i]! - b[i]!));
    scale = Math.max(scale, Math.abs(b[i]!));
  }
  return { error, scale };
}

describe('internal:tensor/cpu-simd — quantized kernels', () => {
  it('agree with the exact product of the rounded activations for every type', async (t) => {
    for (const type of WASM_QUANT_TYPES) {
      for (const [rows, n, k] of [
        [1, 5, 256],
        [3, 7, 512],
      ] as const) {
        const bytes = weightBytes(type, n, k, 11);
        const x = inputs(rows, k);
        const got = await product(simd, type, bytes, x, rows, n, k);
        const { error, scale } = worst(got, expected(type, bytes, x, rows, n, k));
        // Only the f32 summation order differs: a few ulps of the largest term sum.
        t.ok(
          error <= 2e-6 * scale * Math.sqrt(k),
          `${type} ${rows}x${n}x${k}: error ${error} of ${scale}`,
        );
      }
    }
  });

  it('gives the reference result for activations holding an infinity or NaN', async (t) => {
    // Quantizing such a block would scale every value to zero and give NaN,
    // as ggml does; the reference gives the IEEE sum instead.
    for (const type of ['Q4_0', 'Q8_0', 'Q4_K', 'Q6_K']) {
      for (const bad of [Infinity, -Infinity, NaN]) {
        const k = 256;
        const bytes = weightBytes(type, 3, k, 7);
        const x = inputs(2, k);
        x[k + 5] = bad;
        const got = Array.from(await product(simd, type, bytes, x, 2, 3, k));
        const want = Array.from(await product(cpu, type, bytes, x, 2, 3, k));
        t.deepEqual(got.map(String), want.map(String), `${type} ${bad}`);
        if (Number.isNaN(bad)) continue;
        t.ok(
          want.slice(3).some((v) => Math.abs(v) === Infinity),
          `${type} ${bad}: an infinity, not NaN`,
        );
      }
    }
  });

  it('handles float rows with a tail shorter than one vector step', async (t) => {
    for (const type of ['F32', 'F16']) {
      const k = 13;
      const bytes = weightBytes(type, 3, k, 5);
      const x = inputs(2, k);
      const { error, scale } = worst(
        await product(simd, type, bytes, x, 2, 3, k),
        expected(type, bytes, x, 2, 3, k),
      );
      t.ok(error <= 1e-6 * scale, `${type} k=${k}: ${error}`);
    }
  });

  it('widens every binary16 weight exactly, infinities and NaN included', async (t) => {
    const halves = [
      0x0000, 0x8000, 0x0001, 0x03ff, 0x0400, 0x3c00, 0xc000, 0x7bff, 0x7c00, 0xfc00, 0x7e00,
      0x3555, 0x0000, 0x0000, 0x0000, 0x0000,
    ];
    // Row j holds halves[j] first and zeros after; x picks the first column.
    const k = 8;
    const rows = new Uint16Array(halves.length * k);
    halves.forEach((h, j) => (rows[j * k] = h));
    const x = new Float32Array(k);
    x[0] = 1;
    const got = await product(simd, 'F16', new Uint8Array(rows.buffer), x, 1, halves.length, k);
    const want = decodeBlocks(
      'F16',
      new Uint8Array(Uint16Array.from(halves).buffer),
      halves.length,
    ).map((v) => v + 0);
    t.deepEqual(Array.from(got), Array.from(want));
  });

  it('falls back to the reference for other types and layouts, exactly', async (t) => {
    for (const type of ['Q5_K', 'Q2_K', 'IQ4_NL']) {
      const bytes = weightBytes(type, 2, 256, 3);
      const x = inputs(2, 256);
      t.deepEqual(
        await product(simd, type, bytes, x, 2, 2, 256),
        await product(cpu, type, bytes, x, 2, 2, 256),
        type,
      );
    }
    // A transposed input is not dense; the reference computes it exactly.
    const bytes = weightBytes('Q8_0', 3, 32, 9);
    const run = async (backend: CpuSimdBackend | ReferenceBackend) => {
      const x = fromValues(backend, inputs(32, 2), [32, 2], 'f32').transpose();
      const y = quantMatmul(x, quantWeight(backend, bytes, 3, { type: 'Q8_0', k: 32 }), {
        type: 'Q8_0',
        k: 32,
      });
      return Array.from((await y.data()) as Float32Array);
    };
    t.deepEqual(await run(simd), await run(cpu));
  });

  it('looks up rows by decoding only those rows, exactly', async (t) => {
    for (const type of ['Q4_K', 'Q6_K', 'Q3_K', 'F16']) {
      const bytes = weightBytes(type, 6, 256, 4);
      const run = async (backend: CpuSimdBackend | ReferenceBackend) => {
        const w = quantWeight(backend, bytes, 6, { type, k: 256 });
        const ids = fromValues(backend, [5, 0, 5], [3], 'i32');
        return Array.from((await quantRows(w, ids, { type, k: 256 }).data()) as Float32Array);
      };
      t.deepEqual(await run(simd), await run(cpu), type);
    }
    const w = quantWeight(simd, weightBytes('Q8_0', 2, 32, 1), 2, { type: 'Q8_0', k: 32 });
    await t.rejects(
      () => quantRows(w, fromValues(simd, [2], [1], 'i32'), { type: 'Q8_0', k: 32 }).data(),
      /index 2 is out of range/,
    );
  });
});

describe('internal:tensor/cpu-simd — typed-array fast paths', () => {
  async function both(
    build: (backend: CpuSimdBackend | ReferenceBackend) => Tensor,
  ): Promise<[number[], number[]]> {
    const a = Array.from((await build(simd).data()) as ArrayLike<number>, Number);
    const b = Array.from((await build(cpu).data()) as ArrayLike<number>, Number);
    return [a, b];
  }
  const values = (n: number, seed = 1) =>
    Array.from({ length: n }, (_, i) => Math.sin(seed * 7 + i * 1.3) * 3);

  it('elementwise operations and casts match the reference bit for bit', async (t) => {
    const cases: [string, (b: CpuSimdBackend | ReferenceBackend) => Tensor][] = [
      [
        'broadcast add',
        (b) =>
          fromValues(b, values(12), [3, 4], 'f32').add(fromValues(b, values(4, 2), [4], 'f32')),
      ],
      [
        'broadcast of a leading-ones operand',
        (b) =>
          fromValues(b, values(24), [2, 3, 4], 'f32').mul(
            fromValues(b, values(12, 6), [1, 3, 4], 'f32'),
          ),
      ],
      [
        'broadcast along a middle axis',
        (b) =>
          fromValues(b, values(24), [2, 3, 4], 'f32').sub(
            fromValues(b, values(8, 7), [2, 1, 4], 'f32'),
          ),
      ],
      [
        'broadcast of a size-one operand',
        (b) => fromValues(b, values(6), [2, 3], 'f32').add(fromValues(b, [0.5], [1, 1], 'f32')),
      ],
      ['scalar mul', (b) => fromValues(b, values(6), [6], 'f32').mul(0.1)],
      [
        'strided sub',
        (b) =>
          fromValues(b, values(6), [2, 3], 'f32')
            .transpose()
            .sub(fromValues(b, values(6, 3), [3, 2], 'f32')),
      ],
      [
        'div',
        (b) => fromValues(b, values(5), [5], 'f32').div(fromValues(b, values(5, 4), [5], 'f32')),
      ],
      [
        'maximum',
        (b) =>
          fromValues(b, values(5), [5], 'f32').maximum(fromValues(b, values(5, 5), [5], 'f32')),
      ],
      ['silu', (b) => fromValues(b, values(9), [9], 'f32').silu()],
      ['exp', (b) => fromValues(b, values(9), [9], 'f32').exp()],
      ['to f16', (b) => fromValues(b, [...values(7), 70000, -1e-8], [9], 'f32').cast('f16')],
      ['from f16', (b) => fromValues(b, values(8), [2, 4], 'f16').transpose().cast('f32')],
    ];
    for (const [name, build] of cases) {
      const [a, b] = await both(build);
      t.deepEqual(a, b, name);
    }
  });

  it('softmax, RMS normalization, and matmul agree closely with the reference', async (t) => {
    const close = (a: number[], b: number[], name: string) => {
      t.deepEqual(a.map(Number.isNaN), b.map(Number.isNaN), `${name}: NaN positions`);
      const keep = (v: number[]) => v.map((x) => (Number.isNaN(x) ? 0 : x));
      const { error, scale } = worst(keep(a), keep(b));
      t.ok(error <= 1e-6 * Math.max(1, scale), `${name}: ${error}`);
    };
    close(...(await both((b) => fromValues(b, values(24), [4, 6], 'f32').softmax(-1))), 'softmax');
    close(
      ...(await both((b) =>
        fromValues(b, [0, -Infinity, 1, NaN, 2, 3], [2, 3], 'f32').softmax(-1),
      )),
      'softmax edges',
    );
    close(
      ...(await both((b) =>
        rmsNorm(fromValues(b, values(24), [4, 6], 'f32'), {
          weight: fromValues(b, values(6, 9), [6], 'f32'),
        }),
      )),
      'rmsNorm',
    );
    close(
      ...(await both((b) =>
        matmul(
          fromValues(b, values(24), [2, 3, 4], 'f32'),
          fromValues(b, values(40, 2), [2, 5, 4], 'f32').transpose(),
        ),
      )),
      'batched matmul',
    );
    close(
      ...(await both((b) => fromValues(b, values(12), [3, 4], 'f32').softmax(0))),
      'softmax over another axis (reference)',
    );
  });
});

describe('internal:tensor/cpu-simd — device', () => {
  it('keeps buffers in its arena and returns them', (t) => {
    const device = new CpuSimdBackend(1, { maximumPages: 64 });
    const before = device.arena.used;
    const buffer = device.alloc(4000, device.defaultStream);
    t.equal(device.arena.used, before + 4000, 'the buffer lives in Wasm memory');
    device.free(buffer, device.defaultStream);
    t.equal(device.arena.used, before);
    t.throws(
      () => device.free(buffer, device.defaultStream),
      /does not belong to this reference backend, or was freed/,
    );
  });

  it('gives bit-identical products on any number of threads', async (t) => {
    const threaded = new CpuSimdBackend(2, { maximumPages: 1024, threads: 3 });
    try {
      for (let round = 0; round < 3; round++) {
        for (const type of WASM_QUANT_TYPES) {
          const [rows, n, k] = [2, 61, 256];
          const bytes = weightBytes(type, n, k, 5 + round);
          const x = inputs(rows, k);
          const one = await product(simd, type, bytes, x, rows, n, k);
          const three = await product(threaded, type, bytes, x, rows, n, k);
          t.deepEqual(Array.from(three), Array.from(one), `${type} round ${round}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      t.ok(threaded.poolStats!.chunks > 0, 'the products were split across threads');
      t.equal(simd.poolStats, null, 'a one-thread device has no pool');
    } finally {
      threaded.dispose();
    }
    t.throws(
      () => new CpuSimdBackend(3, { threads: 0 }),
      /threads must be a positive whole number, not 0/,
    );
    t.throws(
      () => new CpuSimdBackend(3, { threads: 2.5 }),
      /threads must be a positive whole number/,
    );
  });

  it('is an opt-in device that passes the conformance suite', async (t) => {
    t.ok(defaultRegistry.types().includes('cpu-simd'));
    const report = await runConformance('cpu-simd');
    t.equal(report.failed, 0, formatReport(report));
    t.equal(report.skipped, 0);
  });
});

function values(n: number, seed = 1): number[] {
  return Array.from({ length: n }, (_, i) => Math.sin(seed * 7 + i * 1.3) * 3);
}
