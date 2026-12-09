/**
 * internal:tensor/quant-wasm - Wasm SIMD kernels for ggml quantized matrix
 * products.
 *
 * {@link buildQuantKernels} emits one module over a shared memory with a
 * kernel per weight type. A product `x · Wᵀ` with `x` in `f32` and `W` in a
 * block format first quantizes each row of `x` to signed bytes in the
 * format ggml's CPU backend pairs with that weight type
 * ({@link ACTIVATION_FORMAT}): `Q8_0` (one scale per 32 values) for `Q4_0`
 * and `Q8_0` weights, `Q8_K` (one scale per 256) for the K-quants, with
 * the byte sums of each 16. The kernels then take integer dot products of
 * the weight blocks against those bytes with
 * `i32x4.relaxed_dot_i8x16_i7x16_add_s` (one `SDOT` on arm64) wherever the
 * weight digits are unsigned 7-bit values, folding the weight's zero point
 * back in through the byte sums. A K-quant's sub-block scales and mins
 * multiply its integer sums in `i32`, as ggml does, so each block meets
 * `f32` once.
 *
 * `F32` and `F16` weights take `f32` products against `x` unquantized, with
 * binary16 widened by integer arithmetic.
 *
 * Every kernel takes the range of weight rows `[j0, j1)` to compute, so a
 * product can be split by output rows across threads that share the memory.
 *
 * Accuracy: quantizing `x` rounds each value by at most half a step of
 * `max|x_block| / 127` (and, for `Q8_0`, by the binary16 rounding of its
 * scale), the error ggml's CPU backend accepts. The quantized bytes and
 * scales are exactly those of ggml's scalar `quantize_row_q8_0` and
 * `quantize_row_q8_K` references, so every integer block sum equals the
 * scalar `ggml_vec_dot_*`'s; only the order of the `f32` arithmetic that
 * scales and adds the blocks differs, by a few roundings. (ggml's arm64 NEON
 * `quantize_row_q8_0` rounds exact ties to even rather than away from zero,
 * so it can differ from both at a tie.) That order is fixed, so results are
 * deterministic on every machine.
 *
 * @internal
 */
import { WasmModule, type WasmCode } from 'internal:wasm/writer';

/** Weight types with a Wasm kernel. */
export const WASM_QUANT_TYPES: readonly string[] = Object.freeze([
  'F32',
  'F16',
  'Q4_0',
  'Q8_0',
  'Q4_K',
  'Q6_K',
]);

/** A ggml activation format: `Q8_0` or `Q8_K`. */
export type ActivationFormat = 'Q8_0' | 'Q8_K';

/**
 * The format each quantized-input kernel reads `x` in: ggml's
 * `vec_dot_type` for that weight type.
 */
export const ACTIVATION_FORMAT: Readonly<Record<string, ActivationFormat>> = Object.freeze({
  Q4_0: 'Q8_0',
  Q8_0: 'Q8_0',
  Q4_K: 'Q8_K',
  Q6_K: 'Q8_K',
});

/** Values per activation scale, by format. */
export const ACTIVATION_SPAN: Readonly<Record<ActivationFormat, number>> = Object.freeze({
  Q8_0: 32,
  Q8_K: 256,
});

/** Bytes and values per block, by type. */
export const BLOCKS: Readonly<Record<string, { readonly values: number; readonly bytes: number }>> =
  Object.freeze({
    F32: { values: 1, bytes: 4 },
    F16: { values: 1, bytes: 2 },
    Q4_0: { values: 32, bytes: 18 },
    Q8_0: { values: 32, bytes: 34 },
    Q4_K: { values: 256, bytes: 144 },
    Q6_K: { values: 256, bytes: 210 },
  });

/**
 * A kernel: `out[r * n + j] = x[r] · W[j]` for `r < rows`, `j0 <= j < j1`.
 * Quantized-input kernels take `(xq, xs, xb, w, out, rows, n, k, j0, j1)`:
 * the bytes, `f32` scales (one per {@link ACTIVATION_SPAN} values), and
 * 16-value byte sums of `x`. Float kernels take
 * `(x, 0, 0, w, out, rows, n, k, j0, j1)`. All arguments are byte offsets or
 * counts.
 */
export type QuantKernel = (
  x: number,
  xs: number,
  xb: number,
  w: number,
  out: number,
  rows: number,
  n: number,
  k: number,
  j0: number,
  j1: number,
) => void;

/** Bytes the binary16-to-binary32 table takes. */
export const F16_TABLE_BYTES = 65536 * 4;

/** Fill `table` (at least {@link F16_TABLE_BYTES} long) with every binary16 value as binary32. */
export function fillF16Table(table: Uint8Array): void {
  const out = new Float32Array(table.buffer, table.byteOffset, 65536);
  const bits = new Uint32Array(out.buffer, out.byteOffset, 65536);
  for (let h = 0; h < 65536; h++) {
    const sign = (h & 0x8000) << 16;
    const exponent = (h >> 10) & 0x1f;
    const mantissa = h & 0x3ff;
    if (exponent === 0x1f) bits[h] = (sign | 0x7f800000 | (mantissa << 13)) >>> 0;
    else if (exponent === 0) out[h] = (sign ? -1 : 1) * mantissa * 2 ** -24;
    else bits[h] = (sign | ((exponent + 112) << 23) | (mantissa << 13)) >>> 0;
  }
}

/**
 * Compile the kernels over `memory` (shared, at most `maximumPages`), with
 * the binary16 table at byte offset `f16Table`.
 */
export function buildQuantKernels(
  memory: WebAssembly.Memory,
  maximumPages: number,
  f16Table: number,
): Readonly<Record<string, QuantKernel>> {
  const instance = new WebAssembly.Instance(
    new WebAssembly.Module(quantKernelModule(maximumPages, f16Table) as BufferSource),
    { env: { memory } },
  );
  return Object.freeze({ ...(instance.exports as Record<string, QuantKernel>) });
}

/**
 * The binary of the module {@link buildQuantKernels} instantiates: one export
 * per type in {@link WASM_QUANT_TYPES}, importing a shared `env.memory`.
 */
export function quantKernelModule(maximumPages: number, f16Table: number): Uint8Array {
  const module = new WasmModule();
  module.importMemory('env', 'memory', { initial: 1, maximum: maximumPages, shared: true });
  const PARAMS = new Array(10).fill('i32') as 'i32'[];
  const kernels: Record<string, BlockBody> = {
    Q4_0: q4_0Block,
    Q8_0: q8_0Block,
    Q4_K: q4KBlock,
    Q6_K: q6KBlock,
  };
  for (const [type, body] of Object.entries(kernels)) {
    const { values, bytes } = BLOCKS[type]!;
    const span = ACTIVATION_SPAN[ACTIVATION_FORMAT[type]!];
    module.function(type, PARAMS, [], (code) =>
      quantizedKernel(code, f16Table, values, bytes, span, body),
    );
  }
  module.function('F32', PARAMS, [], (code) => floatKernel(code, f16Table, false));
  module.function('F16', PARAMS, [], (code) => floatKernel(code, f16Table, true));
  return module.encode();
}

// Parameter indices shared by every kernel.
const X = 0;
const XS = 1;
const XB = 2;
const W = 3;
const OUT = 4;
const ROWS = 5;
const N = 6;
const K = 7;
const J0 = 8;
const J1 = 9;

/** Weight rows computed together, sharing each load of `x`. */
const GROUP = 4;

/**
 * Locals a block body may use; `wb`, `acc`, `fs`, `isum`, and `imin` have one
 * entry per weight row in the group.
 */
interface BlockLocals {
  readonly table: number;
  /** Byte offsets of the current block in each weight row. */
  readonly wb: readonly number[];
  /** Byte offset of the current block's first value in the quantized row of `x`. */
  readonly xq: number;
  /** Byte offset of the block's first `x` scale. */
  readonly xs: number;
  /** Byte offset of the block's first 16-value byte sum. */
  readonly xb: number;
  readonly acc: readonly number[];
  readonly fs: readonly number[];
  /** A block's integer sums, before its scale. */
  readonly isum: readonly number[];
  /** A block's integer zero-point or min correction, before its scale. */
  readonly imin: readonly number[];
  readonly v: readonly number[];
  readonly f: readonly number[];
  readonly i: readonly number[];
}

/** Adds one block of every row in a group of `rows` weight rows into their accumulators. */
type BlockBody = (code: WasmCode, l: BlockLocals, rows: number) => void;

const ZERO = new Uint8Array(16);

function splat8(value: number): Uint8Array {
  return new Uint8Array(16).fill(value);
}

// f32 at the binary16 table entry for the u16 at `address + offset`.
function half(code: WasmCode, table: number, address: number, offset: number): void {
  code.get(address).mem('i32.load16_u', { offset, align: 0 }).i32(2).op('i32.shl');
  code.mem('f32.load', { offset: table });
}

// acc += f32(isum on the stack) * scale (the f32 in local `scale`).
function accumulate(code: WasmCode, acc: number, scale: number): void {
  code.op('f32x4.convert_i32x4_s').get(scale).op('f32x4.splat').op('f32x4.mul');
  code.get(acc).op('f32x4.add').set(acc);
}

// fs -= scale * sum, both f32 locals.
function subtract(code: WasmCode, fs: number, scale: number, sum: number): void {
  code.get(fs).get(scale).get(sum).op('f32.mul').op('f32.sub').set(fs);
}

// The i32 sum of `count` i32 byte sums at xb + offset, left on the stack.
function byteSums(code: WasmCode, l: BlockLocals, offset: number, count: number): void {
  code.get(l.xb).mem('i32.load', { offset });
  for (let c = 1; c < count; c++)
    code
      .get(l.xb)
      .mem('i32.load', { offset: offset + 4 * c })
      .op('i32.add');
}

/**
 * The shared loop: for each group of weight rows in [j0, j1) (four at a time,
 * then one at a time), each row r of x, the blocks of the rows; `body` adds
 * one block (of `values` values and `bytes` bytes) into each row's `acc` and
 * `fs`. `x` has one scale per `span` values.
 */
function quantizedKernel(
  code: WasmCode,
  table: number,
  values: number,
  bytes: number,
  span: number,
  body: BlockBody,
): void {
  const j = code.local('i32');
  const r = code.local('i32');
  const b = code.local('i32');
  const blocks = code.local('i32');
  const rowBytes = code.local('i32');
  const last = code.local('i32');
  const perRow = (type: 'i32' | 'f32' | 'v128') =>
    Array.from({ length: GROUP }, () => code.local(type));
  const l: BlockLocals = {
    table,
    wb: perRow('i32'),
    xq: code.local('i32'),
    xs: code.local('i32'),
    xb: code.local('i32'),
    acc: perRow('v128'),
    fs: perRow('f32'),
    isum: perRow('v128'),
    imin: perRow('i32'),
    v: Array.from({ length: 8 }, () => code.local('v128')),
    f: Array.from({ length: 6 }, () => code.local('f32')),
    i: Array.from({ length: 4 }, () => code.local('i32')),
  };
  code.get(K).i32(Math.log2(values)).op('i32.shr_u').set(blocks);
  code.get(blocks).i32(bytes).op('i32.mul').set(rowBytes);
  const group = (rows: number) => {
    code.for(r, 0, { local: ROWS }, 1, () => {
      for (let g = 0; g < rows; g++) {
        code.v128(ZERO).set(l.acc[g]!).f32(0).set(l.fs[g]!);
        code
          .get(W)
          .get(j)
          .i32(g)
          .op('i32.add')
          .get(rowBytes)
          .op('i32.mul')
          .op('i32.add')
          .set(l.wb[g]!);
      }
      // x row r: bytes at X + r*k, scales at XS + r*(k/span)*4, sums at XB + r*(k/16)*4.
      code.get(X).get(r).get(K).op('i32.mul').op('i32.add').set(l.xq);
      code
        .get(XS)
        .get(r)
        .get(K)
        .op('i32.mul')
        .i32(Math.log2(span) - 2)
        .op('i32.shr_u')
        .op('i32.add')
        .set(l.xs);
      code.get(XB).get(r).get(K).op('i32.mul').i32(2).op('i32.shr_u').op('i32.add').set(l.xb);
      code.for(b, 0, { local: blocks }, 1, () => {
        body(code, l, rows);
        for (let g = 0; g < rows; g++) code.get(l.wb[g]!).i32(bytes).op('i32.add').set(l.wb[g]!);
        code.get(l.xq).i32(values).op('i32.add').set(l.xq);
        code
          .get(l.xs)
          .i32((values / span) * 4)
          .op('i32.add')
          .set(l.xs);
        code
          .get(l.xb)
          .i32((values / 16) * 4)
          .op('i32.add')
          .set(l.xb);
      });
      for (let g = 0; g < rows; g++) {
        // out[r * n + j + g] = hsum(acc) + fs
        code.get(OUT).get(r).get(N).op('i32.mul').get(j).op('i32.add').i32(g).op('i32.add');
        code.i32(2).op('i32.shl').op('i32.add');
        hsum(code, l.acc[g]!);
        code.get(l.fs[g]!).op('f32.add').mem('f32.store');
      }
    });
  };
  // Whole groups, then the remaining rows one at a time.
  code.get(J1).get(J0).op('i32.sub').i32(-GROUP).op('i32.and').get(J0).op('i32.add').set(last);
  code.for(j, { local: J0 }, { local: last }, GROUP, () => group(GROUP));
  code.for(j, { local: last }, { local: J1 }, 1, () => group(1));
}

export function hsum(code: WasmCode, v: number): void {
  code.get(v).lane('f32x4.extract_lane', 0);
  code.get(v).lane('f32x4.extract_lane', 1).op('f32.add');
  code.get(v).lane('f32x4.extract_lane', 2).op('f32.add');
  code.get(v).lane('f32x4.extract_lane', 3).op('f32.add');
}

// Q4_0: f16 d, 16 bytes of nibbles; values 0..15 are low nibbles, 16..31 high; value = d * (q - 8).
const q4_0Block: BlockBody = (code, l, rows) => {
  const [x0, x1, q] = l.v;
  const [dx, sum, scale] = l.f;
  code.get(l.xs).mem('f32.load').set(dx!);
  code.get(l.xq).mem('v128.load', { align: 0 }).set(x0!);
  code.get(l.xq).mem('v128.load', { offset: 16, align: 0 }).set(x1!);
  byteSums(code, l, 0, 2);
  code.op('f32.convert_i32_s').f32(8).op('f32.mul').set(sum!);
  for (let g = 0; g < rows; g++) {
    half(code, l.table, l.wb[g]!, 0);
    code.get(dx!).op('f32.mul').set(scale!);
    code.get(l.wb[g]!).mem('v128.load', { offset: 2, align: 0 }).set(q!);
    code.get(x0!).get(q!).v128(splat8(0x0f)).op('v128.and');
    code.get(x1!).get(q!).i32(4).op('i8x16.shr_u');
    code
      .v128(ZERO)
      .op('i32x4.relaxed_dot_i8x16_i7x16_add_s')
      .op('i32x4.relaxed_dot_i8x16_i7x16_add_s');
    accumulate(code, l.acc[g]!, scale!);
    subtract(code, l.fs[g]!, scale!, sum!);
  }
};

// Q8_0: f16 d, 32 signed bytes; value = d * q.
const q8_0Block: BlockBody = (code, l, rows) => {
  const [x0, x1, w] = l.v;
  const [dx, scale] = l.f;
  code.get(l.xs).mem('f32.load').set(dx!);
  code.get(l.xq).mem('v128.load', { align: 0 }).set(x0!);
  code.get(l.xq).mem('v128.load', { offset: 16, align: 0 }).set(x1!);
  for (let g = 0; g < rows; g++) {
    half(code, l.table, l.wb[g]!, 0);
    code.get(dx!).op('f32.mul').set(scale!);
    for (const [offset, x] of [
      [2, x0!],
      [18, x1!],
    ] as const) {
      code.get(l.wb[g]!).mem('v128.load', { offset, align: 0 }).set(w!);
      code.get(w!).get(x).op('i16x8.extmul_low_i8x16_s');
      code.get(w!).get(x).op('i16x8.extmul_high_i8x16_s');
      code.op('i16x8.add').op('i32x4.extadd_pairwise_i16x8_s');
    }
    code.op('i32x4.add');
    accumulate(code, l.acc[g]!, scale!);
  }
};

// isum += (i32x4 on the stack) * the i32 in local `scale`.
function scaleInto(code: WasmCode, isum: number, scale: number): void {
  code.get(scale).op('i32x4.splat').op('i32x4.mul');
  code.get(isum).op('i32x4.add').set(isum);
}

// End row g's K-quant block: acc += f32(isum) * scale, fs -= minScale * f32(imin).
function finishBlock(
  code: WasmCode,
  l: BlockLocals,
  g: number,
  scale: number,
  minScale: number,
): void {
  code.get(l.isum[g]!);
  accumulate(code, l.acc[g]!, scale);
  code.get(l.fs[g]!).get(minScale).get(l.imin[g]!).op('f32.convert_i32_s').op('f32.mul');
  code.op('f32.sub').set(l.fs[g]!);
}

// Q4_K: f16 d, f16 dmin, 12 bytes of packed 6-bit scales and mins, 128 bytes of nibbles.
// Sub-block s (32 values) is d * sc[s] * q - dmin * m[s]. As in ggml, the
// scales and mins multiply the integer sums, and d and dmin meet the block's
// Q8_K scale once.
const q4KBlock: BlockBody = (code, l, rows) => {
  const [x0, x1, qa, qb] = l.v;
  const [dx, d, dmin] = l.f;
  const [sc, m, sum] = l.i;
  for (let g = 0; g < rows; g++) code.v128(ZERO).set(l.isum[g]!).i32(0).set(l.imin[g]!);
  for (let s = 0; s < 8; s++) {
    const c = s >> 1;
    const high = (s & 1) === 1;
    code
      .get(l.xq)
      .mem('v128.load', { offset: 32 * s, align: 0 })
      .set(x0!);
    code
      .get(l.xq)
      .mem('v128.load', { offset: 32 * s + 16, align: 0 })
      .set(x1!);
    byteSums(code, l, 8 * s, 2);
    code.set(sum!);
    for (let g = 0; g < rows; g++) {
      const wb = l.wb[g]!;
      const scaleByte = (index: number) => code.get(wb).mem('i32.load8_u', { offset: 4 + index });
      if (s < 4) {
        scaleByte(s).i32(63).op('i32.and').set(sc!);
        scaleByte(s + 4)
          .i32(63)
          .op('i32.and')
          .set(m!);
      } else {
        scaleByte(s + 4)
          .i32(15)
          .op('i32.and');
        scaleByte(s - 4)
          .i32(6)
          .op('i32.shr_u')
          .i32(4)
          .op('i32.shl')
          .op('i32.or')
          .set(sc!);
        scaleByte(s + 4)
          .i32(4)
          .op('i32.shr_u');
        scaleByte(s).i32(6).op('i32.shr_u').i32(4).op('i32.shl').op('i32.or').set(m!);
      }
      code
        .get(wb)
        .mem('v128.load', { offset: 16 + 32 * c, align: 0 })
        .set(qa!);
      code
        .get(wb)
        .mem('v128.load', { offset: 32 + 32 * c, align: 0 })
        .set(qb!);
      const nibbles = (v: number) => {
        code.get(v);
        if (high) code.i32(4).op('i8x16.shr_u');
        else code.v128(splat8(0x0f)).op('v128.and');
      };
      code.get(x0!);
      nibbles(qa!);
      code.get(x1!);
      nibbles(qb!);
      code
        .v128(ZERO)
        .op('i32x4.relaxed_dot_i8x16_i7x16_add_s')
        .op('i32x4.relaxed_dot_i8x16_i7x16_add_s');
      scaleInto(code, l.isum[g]!, sc!);
      // imin += m[s] * (the byte sums of sub-block s's two halves)
      code.get(l.imin[g]!).get(m!).get(sum!).op('i32.mul').op('i32.add').set(l.imin[g]!);
    }
  }
  code.get(l.xs).mem('f32.load').set(dx!);
  for (let g = 0; g < rows; g++) {
    half(code, l.table, l.wb[g]!, 0);
    code.get(dx!).op('f32.mul').set(d!);
    half(code, l.table, l.wb[g]!, 2);
    code.get(dx!).op('f32.mul').set(dmin!);
    finishBlock(code, l, g, d!, dmin!);
  }
};

// Q6_K: 128 bytes of low nibbles, 64 bytes of high bit pairs, 16 signed scales, f16 d.
// Each 16 values share a scale; value = d * sc * (q - 32) with q six bits.
const q6KBlock: BlockBody = (code, l, rows) => {
  const [qa, qb, qh, q] = l.v;
  const [d] = l.f;
  const [sc] = l.i;
  const mask = (value: number) => code.v128(splat8(value)).op('v128.and');
  for (let g = 0; g < rows; g++) {
    const wb = l.wb[g]!;
    code.v128(ZERO).set(l.isum[g]!).i32(0).set(l.imin[g]!);
    for (const h of [0, 1]) {
      for (const l0 of [0, 16]) {
        code
          .get(wb)
          .mem('v128.load', { offset: 64 * h + l0, align: 0 })
          .set(qa!);
        code
          .get(wb)
          .mem('v128.load', { offset: 64 * h + 32 + l0, align: 0 })
          .set(qb!);
        code
          .get(wb)
          .mem('v128.load', { offset: 128 + 32 * h + l0, align: 0 })
          .set(qh!);
        for (let part = 0; part < 4; part++) {
          // Low four bits from qa or qb, high two from qh.
          code.get(part % 2 === 0 ? qa! : qb!);
          if (part < 2) mask(0x0f);
          else code.i32(4).op('i8x16.shr_u');
          code.get(qh!);
          if (part > 0) code.i32(2 * part).op('i8x16.shr_u');
          mask(0x03);
          code.i32(4).op('i8x16.shl').op('v128.or').set(q!);
          const e0 = 128 * h + 32 * part + l0;
          code
            .get(wb)
            .mem('i32.load8_s', { offset: 192 + 8 * h + l0 / 16 + 2 * part })
            .set(sc!);
          code.get(l.xq).mem('v128.load', { offset: e0, align: 0 }).get(q!).v128(ZERO);
          code.op('i32x4.relaxed_dot_i8x16_i7x16_add_s');
          scaleInto(code, l.isum[g]!, sc!);
          // imin += 32 * sc * (the byte sum of these 16 values)
          code.get(l.imin[g]!).get(sc!);
          code.get(l.xb).mem('i32.load', { offset: 4 * (e0 / 16) });
          code.op('i32.mul').i32(5).op('i32.shl').op('i32.add').set(l.imin[g]!);
        }
      }
    }
    half(code, l.table, wb, 208);
    code.get(l.xs).mem('f32.load').op('f32.mul').set(d!);
    finishBlock(code, l, g, d!, d!);
  }
};

/** `x` in f32 against `F32` or `F16` rows, eight values per step with a scalar tail. */
function floatKernel(code: WasmCode, table: number, f16: boolean): void {
  const j = code.local('i32');
  const r = code.local('i32');
  const i = code.local('i32');
  const wrow = code.local('i32');
  const xrow = code.local('i32');
  const wp = code.local('i32');
  const xp = code.local('i32');
  const main = code.local('i32');
  const acc0 = code.local('v128');
  const acc1 = code.local('v128');
  const h = code.local('v128');
  const tail = code.local('f32');
  const t = code.local('v128');
  const width = f16 ? 2 : 4;
  code.get(K).i32(~7).op('i32.and').set(main);
  code.for(j, { local: J0 }, { local: J1 }, 1, () => {
    code.get(W).get(j).get(K).op('i32.mul').i32(width).op('i32.mul').op('i32.add').set(wrow);
    code.for(r, 0, { local: ROWS }, 1, () => {
      code.get(X).get(r).get(K).op('i32.mul').i32(2).op('i32.shl').op('i32.add').set(xrow);
      code.v128(ZERO).tee(acc0).set(acc1);
      code.get(wrow).set(wp).get(xrow).set(xp);
      code.for(i, 0, { local: main }, 8, () => {
        if (f16) {
          code.get(wp).mem('v128.load', { align: 0 }).set(h);
          code.get(xp).mem('v128.load', { align: 0 });
          code.get(h).op('i32x4.extend_low_i16x8_u');
          widenHalves(code, t);
          code.op('f32x4.mul').get(acc0).op('f32x4.add').set(acc0);
          code.get(xp).mem('v128.load', { offset: 16, align: 0 });
          code.get(h).op('i32x4.extend_high_i16x8_u');
          widenHalves(code, t);
          code.op('f32x4.mul').get(acc1).op('f32x4.add').set(acc1);
        } else {
          code.get(xp).mem('v128.load', { align: 0 }).get(wp).mem('v128.load', { align: 0 });
          code.op('f32x4.mul').get(acc0).op('f32x4.add').set(acc0);
          code
            .get(xp)
            .mem('v128.load', { offset: 16, align: 0 })
            .get(wp)
            .mem('v128.load', { offset: 16, align: 0 });
          code.op('f32x4.mul').get(acc1).op('f32x4.add').set(acc1);
        }
        code
          .get(wp)
          .i32(8 * width)
          .op('i32.add')
          .set(wp);
        code.get(xp).i32(32).op('i32.add').set(xp);
      });
      code.f32(0).set(tail);
      code.for(i, { local: main }, { local: K }, 1, () => {
        code.get(tail).get(xp).mem('f32.load', { align: 0 });
        if (f16) {
          code
            .get(wp)
            .mem('i32.load16_u', { align: 0 })
            .i32(2)
            .op('i32.shl')
            .mem('f32.load', { offset: table });
        } else {
          code.get(wp).mem('f32.load', { align: 0 });
        }
        code.op('f32.mul').op('f32.add').set(tail);
        code.get(wp).i32(width).op('i32.add').set(wp);
        code.get(xp).i32(4).op('i32.add').set(xp);
      });
      code.get(acc0).get(acc1).op('f32x4.add').set(acc0);
      code
        .get(OUT)
        .get(r)
        .get(N)
        .op('i32.mul')
        .get(j)
        .op('i32.add')
        .i32(2)
        .op('i32.shl')
        .op('i32.add');
      hsum(code, acc0);
      code.get(tail).op('f32.add').mem('f32.store');
    });
  });
}

// i32x4 of binary16 bits on the stack -> f32x4: shift into place, rescale the
// exponent by a multiply (which also normalizes subnormals), and restore
// infinities, NaNs, and the sign. `t` is a scratch v128 local.
export function widenHalves(code: WasmCode, t: number): void {
  const splat = (value: number) => code.i32(value).op('i32x4.splat');
  code.tee(t);
  splat(0x7fff);
  code.op('v128.and').i32(13).op('i32x4.shl');
  code
    .f32(2 ** 112)
    .op('f32x4.splat')
    .op('f32x4.mul');
  code.get(t);
  splat(0x7c00);
  code.op('v128.and');
  splat(0x7c00);
  code.op('i32x4.eq');
  splat(0x7f800000);
  code.op('v128.and').op('v128.or');
  code.get(t);
  splat(0x8000);
  code.op('v128.and').i32(16).op('i32x4.shl').op('v128.or');
}
