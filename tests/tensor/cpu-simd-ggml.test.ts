/**
 * The cpu-simd device against ggml itself.
 *
 * `fixtures/ggml-vec-dot.json` holds what ggml 0.9.9's CPU backend (the
 * ggml of llama.cpp 8600) computed from the inputs of
 * `fixtures/ggml-vec-dot.ts`: the activation bytes of `quantize_row_q8_0` and
 * `quantize_row_q8_K`, and the results of `ggml_vec_dot_{q4_0,q8_0}_q8_0` and
 * `ggml_vec_dot_{q4_K,q6_K}_q8_K`, each from its arm64 NEON path and its
 * `_generic` scalar reference. `fixtures/ggml-vec-dot-generate.ts`
 * regenerates it from a ggml build.
 *
 * Below is an independent port of those scalar references, written from
 * ggml's C with every intermediate rounded to `f32` as the C rounds it.
 * That build (Apple clang, arm64) contracts each `a * b + c` within one C
 * expression into a fused multiply-add, as C's default `FP_CONTRACT` lets
 * it, so the port does too ({@link fmaf}). It must reproduce the generic
 * fixture bit for bit, which shows it is faithful; cpu-simd must then quantize activations to exactly its bytes,
 * and its products must equal ggml's up to the `f32` roundings in which the
 * two orders of summation differ.
 */
import { describe, it } from 'fino:test/test';
import { dequantize as decodeBlocks } from 'fino:format/gguf';
import 'internal:tensor/create';
import { CpuSimdBackend, quantizeActivations } from 'internal:tensor/cpu-simd';
import { fromF16Bits, toF16Bits } from 'internal:tensor/dtype';
import { quantMatmul, quantWeight } from 'internal:tensor/quant';
import { ACTIVATION_FORMAT, ACTIVATION_SPAN } from 'internal:tensor/quant-wasm';
import { fromValues } from 'internal:tensor/tensor';
import {
  VEC_DOT_K,
  VEC_DOT_N,
  VEC_DOT_ROWS,
  VEC_DOT_TYPES,
  vecDotActivations,
  vecDotWeights,
} from './fixtures/ggml-vec-dot.ts';

interface Fixture {
  readonly activations: Record<string, { neon: string[]; generic: string[] }>;
  readonly products: Record<string, { neon: number[]; generic: number[] }>;
}

const fixturePath = './fixtures/ggml-vec-dot.json';
const fixture = (await import(fixturePath, { with: { type: 'json' } } as never)).default as Fixture;

// ---- an independent port of ggml's scalar references ----

const f32 = Math.fround;
const fp16 = (view: DataView, at: number) => fromF16Bits(view.getUint16(at, true));

const bits = new DataView(new ArrayBuffer(4));

// The f32 next to f32 `v`, away from zero when `up` matches its sign.
function nextF32(v: number, up: boolean): number {
  if (v === 0) return up ? 2 ** -149 : -(2 ** -149);
  bits.setFloat32(0, v);
  bits.setInt32(0, bits.getInt32(0) + (up === v > 0 ? 1 : -1));
  return bits.getFloat32(0);
}

/**
 * C's `fmaf(a, b, c)`: `a * b + c` rounded to f32 once. The product of two
 * f32s is exact in f64; TwoSum gives the f64 sum and its exact error, which
 * decides the rounding when the f64 sum lands on a tie between two f32s.
 */
function fmaf(a: number, b: number, c: number): number {
  const p = a * b;
  const sum = p + c;
  const bp = sum - p;
  const error = p - (sum - bp) + (c - bp);
  const r = f32(sum);
  if (error === 0 || r === sum) return r;
  const other = nextF32(r, sum > r);
  if ((r + other) / 2 !== sum) return r;
  return error > 0 === other > r ? other : r;
}

// C's roundf: half away from zero.
function roundf(v: number): number {
  return Math.sign(v) * Math.floor(Math.abs(v) + 0.5);
}

// ggml's nearest_int, bit trick and all.
const cell = new DataView(new ArrayBuffer(4));
function nearestInt(fval: number): number {
  cell.setFloat32(0, f32(fval + 12582912));
  return (cell.getInt32(0) & 0x007fffff) - 0x00400000;
}

// quantize_row_q8_0_ref: block_q8_0 { ggml_half d; int8_t qs[32]; }
function quantizeQ8_0Ref(x: Float32Array): Uint8Array {
  const nb = x.length / 32;
  const y = new Uint8Array(nb * 34);
  const view = new DataView(y.buffer);
  for (let i = 0; i < nb; i++) {
    let amax = 0;
    for (let j = 0; j < 32; j++) amax = Math.max(amax, Math.abs(x[i * 32 + j]!));
    const d = f32(amax / 127);
    const id = d ? f32(1 / d) : 0;
    view.setUint16(i * 34, toF16Bits(d), true);
    for (let j = 0; j < 32; j++) view.setInt8(i * 34 + 2 + j, roundf(f32(x[i * 32 + j]! * id)));
  }
  return y;
}

// quantize_row_q8_K_ref: block_q8_K { float d; int8_t qs[256]; int16_t bsums[16]; }
function quantizeQ8_KRef(x: Float32Array): Uint8Array {
  const nb = x.length / 256;
  const y = new Uint8Array(nb * 292);
  const view = new DataView(y.buffer);
  for (let i = 0; i < nb; i++) {
    const at = i * 292;
    const xs = x.subarray(i * 256, i * 256 + 256);
    let max = 0;
    let amax = 0;
    for (let j = 0; j < 256; j++) {
      const ax = Math.abs(xs[j]!);
      if (ax > amax) {
        amax = ax;
        max = xs[j]!;
      }
    }
    if (!amax) continue; // d = 0, qs and bsums zero
    const iscale = f32(-127 / max);
    for (let j = 0; j < 256; j++)
      view.setInt8(at + 4 + j, Math.min(127, nearestInt(f32(iscale * xs[j]!))));
    for (let j = 0; j < 16; j++) {
      let sum = 0;
      for (let ii = 0; ii < 16; ii++) sum += view.getInt8(at + 4 + j * 16 + ii);
      view.setInt16(at + 260 + 2 * j, sum, true);
    }
    view.setFloat32(at, f32(1 / iscale), true);
  }
  return y;
}

// ggml_vec_dot_q8_0_q8_0_generic
function vecDotQ8_0(w: DataView, y: DataView, k: number): number {
  let sumf = 0;
  for (let ib = 0; ib < k / 32; ib++) {
    let sumi = 0;
    for (let j = 0; j < 32; j++) sumi += w.getInt8(ib * 34 + 2 + j) * y.getInt8(ib * 34 + 2 + j);
    sumf = fmaf(sumi, f32(fp16(w, ib * 34) * fp16(y, ib * 34)), sumf);
  }
  return sumf;
}

// ggml_vec_dot_q4_0_q8_0_generic: block_q4_0 { ggml_half d; uint8_t qs[16]; }
function vecDotQ4_0(w: DataView, y: DataView, k: number): number {
  let sumf = 0;
  for (let ib = 0; ib < k / 32; ib++) {
    let sumi0 = 0;
    let sumi1 = 0;
    for (let j = 0; j < 16; j++) {
      const q = w.getUint8(ib * 18 + 2 + j);
      sumi0 += ((q & 0x0f) - 8) * y.getInt8(ib * 34 + 2 + j);
      sumi1 += ((q >> 4) - 8) * y.getInt8(ib * 34 + 2 + j + 16);
    }
    sumf = fmaf(f32((sumi0 + sumi1) * fp16(w, ib * 18)), fp16(y, ib * 34), sumf);
  }
  return sumf;
}

// ggml_vec_dot_q4_K_q8_K_generic:
// block_q4_K { ggml_half d, dmin; uint8_t scales[12]; uint8_t qs[128]; }
function vecDotQ4_K(w: DataView, y: DataView, k: number): number {
  const utmp = new Uint32Array(4);
  const um = new Uint8Array(utmp.buffer);
  const aux8 = new Int8Array(256);
  const aux32 = new Int32Array(8);
  const sums = new Float32Array(8);
  let sumf = 0;
  for (let i = 0; i < k / 256; i++) {
    const xb = i * 144;
    const yb = i * 292;
    for (let j = 0; j < 4; j++) {
      for (let l = 0; l < 32; l++) aux8[64 * j + l] = w.getUint8(xb + 16 + 32 * j + l) & 0xf;
      for (let l = 0; l < 32; l++) aux8[64 * j + 32 + l] = w.getUint8(xb + 16 + 32 * j + l) >> 4;
    }
    for (let j = 0; j < 3; j++) utmp[j] = w.getUint32(xb + 4 + 4 * j, true);
    utmp[3] = ((utmp[2]! >>> 4) & 0x0f0f0f0f) | (((utmp[1]! >>> 6) & 0x03030303) << 4);
    const uaux = utmp[1]! & 0x3f3f3f3f;
    utmp[1] = (utmp[2]! & 0x0f0f0f0f) | (((utmp[0]! >>> 6) & 0x03030303) << 4);
    utmp[2] = uaux;
    utmp[0] = utmp[0]! & 0x3f3f3f3f;
    const scales = um.subarray(0, 8);
    const mins = um.subarray(8, 16);
    let sumi = 0;
    for (let j = 0; j < 16; j++) sumi += y.getInt16(yb + 260 + 2 * j, true) * mins[j >> 1]!;
    aux32.fill(0);
    for (let j = 0; j < 8; j++) {
      const scale = scales[j]!;
      for (let g = 0; g < 4; g++) {
        for (let l = 0; l < 8; l++) {
          const p = 32 * j + 8 * g + l;
          aux32[l]! += scale * (y.getInt8(yb + 4 + p) * aux8[p]!);
        }
      }
    }
    const yd = y.getFloat32(yb, true);
    const d = f32(fp16(w, xb) * yd);
    for (let l = 0; l < 8; l++) sums[l] = fmaf(d, f32(aux32[l]!), sums[l]!);
    const dmin = f32(fp16(w, xb + 2) * yd);
    sumf = fmaf(-dmin, f32(sumi), sumf);
  }
  for (let l = 0; l < 8; l++) sumf = f32(sumf + sums[l]!);
  return sumf;
}

// ggml_vec_dot_q6_K_q8_K_generic:
// block_q6_K { uint8_t ql[128]; uint8_t qh[64]; int8_t scales[16]; ggml_half d; }
function vecDotQ6_K(w: DataView, y: DataView, k: number): number {
  const aux8 = new Int8Array(256);
  const aux32 = new Int32Array(8);
  const sums = new Float32Array(8);
  let sumf = 0;
  for (let i = 0; i < k / 256; i++) {
    const xb = i * 210;
    const yb = i * 292;
    for (let j = 0; j < 2; j++) {
      const ql = xb + 64 * j;
      const qh = xb + 128 + 32 * j;
      for (let l = 0; l < 32; l++) {
        const h = w.getUint8(qh + l);
        aux8[128 * j + l] = ((w.getUint8(ql + l) & 0xf) | (((h >> 0) & 3) << 4)) - 32;
        aux8[128 * j + l + 32] = ((w.getUint8(ql + l + 32) & 0xf) | (((h >> 2) & 3) << 4)) - 32;
        aux8[128 * j + l + 64] = ((w.getUint8(ql + l) >> 4) | (((h >> 4) & 3) << 4)) - 32;
        aux8[128 * j + l + 96] = ((w.getUint8(ql + l + 32) >> 4) | (((h >> 6) & 3) << 4)) - 32;
      }
    }
    aux32.fill(0);
    for (let j = 0; j < 16; j++) {
      const scale = w.getInt8(xb + 192 + j);
      for (let g = 0; g < 2; g++) {
        for (let l = 0; l < 8; l++) {
          const p = 16 * j + 8 * g + l;
          aux32[l]! += scale * (y.getInt8(yb + 4 + p) * aux8[p]!);
        }
      }
    }
    const d = f32(fp16(w, xb + 208) * y.getFloat32(yb, true));
    for (let l = 0; l < 8; l++) sums[l] = fmaf(d, f32(aux32[l]!), sums[l]!);
  }
  for (let l = 0; l < 8; l++) sumf = f32(sumf + sums[l]!);
  return sumf;
}

const VEC_DOT: Record<string, (w: DataView, y: DataView, k: number) => number> = {
  Q4_0: vecDotQ4_0,
  Q8_0: vecDotQ8_0,
  Q4_K: vecDotQ4_K,
  Q6_K: vecDotQ6_K,
};

const QUANTIZE: Record<string, (x: Float32Array) => Uint8Array> = {
  Q8_0: quantizeQ8_0Ref,
  Q8_K: quantizeQ8_KRef,
};

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');

const x = vecDotActivations();
const row = (r: number) => x.subarray(r * VEC_DOT_K, (r + 1) * VEC_DOT_K);

/** The values one activation block of `bytes` in `format` decodes to, with its scale and sums. */
function decodeActivations(format: string, bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const span = format === 'Q8_0' ? 32 : 256;
  const stride = format === 'Q8_0' ? 34 : 292;
  const at = format === 'Q8_0' ? 2 : 4;
  const blocks = (bytes.length / stride) | 0;
  const q = new Int8Array(blocks * span);
  const scales = new Float32Array(blocks);
  for (let b = 0; b < blocks; b++) {
    scales[b] = format === 'Q8_0' ? fp16(view, b * stride) : view.getFloat32(b * stride, true);
    for (let i = 0; i < span; i++) q[b * span + i] = view.getInt8(b * stride + at + i);
  }
  return { q, scales };
}

describe('internal:tensor/cpu-simd — against ggml', () => {
  it('ports ggml’s scalar activation quantization bit for bit', (t) => {
    for (const format of ['Q8_0', 'Q8_K']) {
      for (let r = 0; r < VEC_DOT_ROWS; r++) {
        t.equal(
          hex(QUANTIZE[format]!(row(r))),
          fixture.activations[format]!.generic[r],
          `${format} row ${r}`,
        );
      }
    }
  });

  it('ports ggml’s scalar quantized dot products bit for bit', (t) => {
    for (const { type, seed, activation } of VEC_DOT_TYPES) {
      const w = vecDotWeights(type, seed);
      const rowBytes = w.length / VEC_DOT_N;
      for (let r = 0; r < VEC_DOT_ROWS; r++) {
        const y = QUANTIZE[activation]!(row(r));
        for (let j = 0; j < VEC_DOT_N; j++) {
          const got = VEC_DOT[type]!(
            new DataView(w.buffer, j * rowBytes, rowBytes),
            new DataView(y.buffer),
            VEC_DOT_K,
          );
          t.ok(
            Object.is(got, fixture.products[type]!.generic[r * VEC_DOT_N + j]),
            `${type} [${r}, ${j}]: ${got}`,
          );
        }
      }
    }
  });

  it('quantizes activations to exactly ggml’s bytes, scales, and sums', (t) => {
    for (const format of ['Q8_0', 'Q8_K'] as const) {
      const span = ACTIVATION_SPAN[format];
      for (let r = 0; r < VEC_DOT_ROWS; r++) {
        const want = decodeActivations(
          format,
          Uint8Array.from(fixture.activations[format]!.generic[r]!.match(/../g)!, (h) =>
            parseInt(h, 16),
          ),
        );
        const q = new Int8Array(VEC_DOT_K);
        const scales = new Float32Array(VEC_DOT_K / span);
        const sums = new Int32Array(VEC_DOT_K / 16);
        t.equal(quantizeActivations(format, row(r), q, scales, sums), true);
        t.deepEqual(Array.from(q), Array.from(want.q), `${format} row ${r} bytes`);
        t.deepEqual(Array.from(scales), Array.from(want.scales), `${format} row ${r} scales`);
        const wantSums = Array.from({ length: VEC_DOT_K / 16 }, (_, g) =>
          want.q.subarray(16 * g, 16 * g + 16).reduce((a, b) => a + b, 0),
        );
        t.deepEqual(Array.from(sums), wantSums, `${format} row ${r} sums`);
      }
    }
  });

  it('computes ggml’s quantized products up to the order of the f32 sums', async (t) => {
    const simd = new CpuSimdBackend(0, { maximumPages: 256 });
    try {
      for (const { type, seed, activation } of VEC_DOT_TYPES) {
        t.equal(ACTIVATION_FORMAT[type], activation, `${type} reads ${activation}`);
        const bytes = vecDotWeights(type, seed);
        const wt = quantWeight(simd, bytes, VEC_DOT_N, { type, k: VEC_DOT_K });
        const xt = fromValues(simd, x, [VEC_DOT_ROWS, VEC_DOT_K], 'f32');
        const got = (await quantMatmul(xt, wt, { type, k: VEC_DOT_K }).data()) as Float32Array;
        const weights = decodeBlocks(type, bytes, VEC_DOT_N * VEC_DOT_K);
        const blocks = VEC_DOT_K / ACTIVATION_SPAN[activation];
        for (let r = 0; r < VEC_DOT_ROWS; r++) {
          const ya = decodeActivations(activation, QUANTIZE[activation]!(row(r)));
          for (let j = 0; j < VEC_DOT_N; j++) {
            // Each side's f32 roundings (a few per block, a few to finish)
            // are each at most 2^-24 of a partial sum bounded by m.
            let m = 0;
            for (let i = 0; i < VEC_DOT_K; i++) {
              const xv = ya.q[i]! * ya.scales[Math.floor(i / ACTIVATION_SPAN[activation])]!;
              m += Math.abs(xv * weights[j * VEC_DOT_K + i]!);
            }
            const want = fixture.products[type]!.generic[r * VEC_DOT_N + j]!;
            const error = Math.abs(got[r * VEC_DOT_N + j]! - want);
            t.ok(
              error <= (12 * blocks + 24) * 2 ** -24 * m,
              `${type} [${r}, ${j}]: ${got[r * VEC_DOT_N + j]} vs ggml ${want} (sum of |terms| ${m})`,
            );
          }
        }
        wt.dispose();
        xt.dispose();
      }
    } finally {
      simd.dispose();
    }
  });
});
