/**
 * internal:format/gguf/quants — ggml's tensor types and their reference dequantization.
 *
 * ggml stores a quantized row as a run of fixed-size blocks. Each block packs
 * a fixed number of elements as small integers plus one or more scales. This
 * module describes every type a GGUF file can name (the block's element count
 * and byte size), and turns the blocks of the supported types back into
 * `f32` exactly as ggml's scalar `dequantize_row_*` functions do.
 *
 * "Exactly" is literal. Each step rounds to binary32 where ggml's C does, so
 * the output matches ggml bit for bit. The tests check that against vectors
 * produced by libggml itself. This makes it the oracle for every accelerated
 * kernel that reads these blocks.
 *
 * The block layouts are those of `ggml-common.h`. All multi-byte fields are
 * little-endian, and half-precision scales are IEEE binary16.
 *
 * @internal
 */
import { fromF16Bits } from 'internal:tensor/dtype';

/** What ggml calls one tensor storage type. */
export interface GgmlTypeInfo {
  /** ggml's enum value, as GGUF stores it. */
  readonly id: number;
  /** ggml's name for the type, such as `'Q4_K'`. */
  readonly name: string;
  /** Elements per block; 1 for the plain element types. */
  readonly blockSize: number;
  /** Bytes per block. */
  readonly typeSize: number;
  /** Whether {@link dequantizeInto} can decode it. */
  readonly dequantizable: boolean;
}

const QK_K = 256;

function type(
  id: number,
  name: string,
  blockSize: number,
  typeSize: number,
  dequantizable: boolean,
): GgmlTypeInfo {
  return Object.freeze({ id, name, blockSize, typeSize, dequantizable });
}

/**
 * Every ggml type a GGUF file may use, keyed by its enum value.
 *
 * Ids 4, 5, 31–33, and 36–38 were removed from ggml and are refused, as ggml
 * refuses them. NVFP4 (40) is not listed yet; a file using it is refused as
 * an unknown type rather than misread.
 */
export const GGML_TYPES: ReadonlyMap<number, GgmlTypeInfo> = new Map(
  [
    type(0, 'F32', 1, 4, true),
    type(1, 'F16', 1, 2, true),
    type(2, 'Q4_0', 32, 18, true),
    type(3, 'Q4_1', 32, 20, true),
    type(6, 'Q5_0', 32, 22, true),
    type(7, 'Q5_1', 32, 24, true),
    type(8, 'Q8_0', 32, 34, true),
    type(9, 'Q8_1', 32, 36, false),
    type(10, 'Q2_K', QK_K, 84, true),
    type(11, 'Q3_K', QK_K, 110, true),
    type(12, 'Q4_K', QK_K, 144, true),
    type(13, 'Q5_K', QK_K, 176, true),
    type(14, 'Q6_K', QK_K, 210, true),
    type(15, 'Q8_K', QK_K, 292, true),
    type(16, 'IQ2_XXS', QK_K, 66, false),
    type(17, 'IQ2_XS', QK_K, 74, false),
    type(18, 'IQ3_XXS', QK_K, 98, false),
    type(19, 'IQ1_S', QK_K, 50, false),
    type(20, 'IQ4_NL', 32, 18, true),
    type(21, 'IQ3_S', QK_K, 110, false),
    type(22, 'IQ2_S', QK_K, 82, false),
    type(23, 'IQ4_XS', QK_K, 136, true),
    type(24, 'I8', 1, 1, true),
    type(25, 'I16', 1, 2, true),
    type(26, 'I32', 1, 4, true),
    type(27, 'I64', 1, 8, true),
    type(28, 'F64', 1, 8, true),
    type(29, 'IQ1_M', QK_K, 56, false),
    type(30, 'BF16', 1, 2, true),
    type(34, 'TQ1_0', QK_K, 54, false),
    type(35, 'TQ2_0', QK_K, 66, false),
    type(39, 'MXFP4', 32, 17, false),
  ].map((info) => [info.id, info]),
);

const BY_NAME: ReadonlyMap<string, GgmlTypeInfo> = new Map(
  [...GGML_TYPES.values()].map((info) => [info.name, info]),
);

/** The type with ggml enum value `id`, or `undefined` for one ggml does not define. */
export function ggmlType(id: number): GgmlTypeInfo | undefined {
  return GGML_TYPES.get(id);
}

/** The type ggml calls `name` (such as `'Q4_K'`), or `undefined`. */
export function ggmlTypeByName(name: string): GgmlTypeInfo | undefined {
  return BY_NAME.get(name);
}

/**
 * The bytes `elements` values of `info` occupy, or `null` when `elements` is
 * not a whole number of blocks. GGUF requires every row to be whole blocks.
 */
export function ggmlByteLength(info: GgmlTypeInfo, elements: number): number | null {
  if (elements % info.blockSize !== 0) return null;
  return (elements / info.blockSize) * info.typeSize;
}

// One table lookup per half-precision scale keeps dequantization cheap.
let halfTable: Float32Array | undefined;
function halves(): Float32Array {
  if (halfTable) return halfTable;
  halfTable = new Float32Array(65536);
  for (let bits = 0; bits < 65536; bits++) halfTable[bits] = fromF16Bits(bits);
  return halfTable;
}

const f32 = Math.fround;

/** The 4-bit non-linear grid IQ4_NL and IQ4_XS index (`kvalues_iq4nl`). */
const IQ4_VALUES = Int8Array.of(
  -127,
  -104,
  -83,
  -65,
  -49,
  -35,
  -22,
  -10,
  1,
  13,
  25,
  38,
  53,
  69,
  89,
  113,
);

type Decoder = (src: Uint8Array, view: DataView, at: number, out: Float32Array, o: number) => void;

function half(view: DataView, at: number): number {
  return halves()[view.getUint16(at, true)]!;
}

// The 6-bit scale and min of sub-block `j` in a Q4_K or Q5_K block's 12 packed bytes.
function scaleMinK4(src: Uint8Array, q: number, j: number): [number, number] {
  if (j < 4) return [src[q + j]! & 63, src[q + j + 4]! & 63];
  return [
    (src[q + j + 4]! & 0xf) | ((src[q + j - 4]! >> 6) << 4),
    (src[q + j + 4]! >> 4) | ((src[q + j]! >> 6) << 4),
  ];
}

const DECODERS: ReadonlyMap<number, Decoder> = new Map<number, Decoder>([
  // Q4_0: d, qs[16]; x = (q - 8) * d, low nibbles first.
  [
    2,
    (src, view, at, out, o) => {
      const d = half(view, at);
      for (let j = 0; j < 16; j++) {
        const b = src[at + 2 + j]!;
        out[o + j] = f32(((b & 0xf) - 8) * d);
        out[o + j + 16] = f32(((b >> 4) - 8) * d);
      }
    },
  ],
  // Q4_1: d, m, qs[16]; x = q * d + m.
  [
    3,
    (src, view, at, out, o) => {
      const d = half(view, at);
      const m = half(view, at + 2);
      for (let j = 0; j < 16; j++) {
        const b = src[at + 4 + j]!;
        out[o + j] = f32(f32((b & 0xf) * d) + m);
        out[o + j + 16] = f32(f32((b >> 4) * d) + m);
      }
    },
  ],
  // Q5_0: d, qh (u32), qs[16]; the fifth bit of element j is bit j of qh.
  [
    6,
    (src, view, at, out, o) => {
      const d = half(view, at);
      const qh = view.getUint32(at + 2, true);
      for (let j = 0; j < 16; j++) {
        const b = src[at + 6 + j]!;
        const h0 = ((qh >>> j) << 4) & 0x10;
        const h1 = (qh >>> (j + 12)) & 0x10;
        out[o + j] = f32((((b & 0xf) | h0) - 16) * d);
        out[o + j + 16] = f32((((b >> 4) | h1) - 16) * d);
      }
    },
  ],
  // Q5_1: d, m, qh (u32), qs[16].
  [
    7,
    (src, view, at, out, o) => {
      const d = half(view, at);
      const m = half(view, at + 2);
      const qh = view.getUint32(at + 4, true);
      for (let j = 0; j < 16; j++) {
        const b = src[at + 8 + j]!;
        const h0 = ((qh >>> j) << 4) & 0x10;
        const h1 = (qh >>> (j + 12)) & 0x10;
        out[o + j] = f32(f32(((b & 0xf) | h0) * d) + m);
        out[o + j + 16] = f32(f32(((b >> 4) | h1) * d) + m);
      }
    },
  ],
  // Q8_0: d, qs[32] (int8).
  [
    8,
    (src, view, at, out, o) => {
      const d = half(view, at);
      for (let j = 0; j < 32; j++) out[o + j] = f32(view.getInt8(at + 2 + j) * d);
    },
  ],
  // Q2_K: scales[16], qs[64], d, dmin.
  [
    10,
    (src, view, at, out, o) => {
      const d = half(view, at + 80);
      const min = half(view, at + 82);
      let q = at + 16;
      let is = 0;
      for (let n = 0; n < QK_K; n += 128) {
        let shift = 0;
        for (let j = 0; j < 4; j++) {
          let sc = src[at + is++]!;
          let dl = f32(d * (sc & 0xf));
          let ml = f32(min * (sc >> 4));
          for (let l = 0; l < 16; l++) out[o++] = f32(f32(dl * ((src[q + l]! >> shift) & 3)) - ml);
          sc = src[at + is++]!;
          dl = f32(d * (sc & 0xf));
          ml = f32(min * (sc >> 4));
          for (let l = 0; l < 16; l++) {
            out[o++] = f32(f32(dl * ((src[q + l + 16]! >> shift) & 3)) - ml);
          }
          shift += 2;
        }
        q += 32;
      }
    },
  ],
  // Q3_K: hmask[32], qs[64], scales[12], d.
  [
    11,
    (src, view, at, out, o) => {
      const dAll = half(view, at + 108);
      const scales = unpackQ3Scales(view, at + 96);
      let q = at + 32;
      let m = 1;
      let is = 0;
      for (let n = 0; n < QK_K; n += 128) {
        let shift = 0;
        for (let j = 0; j < 4; j++) {
          let dl = f32(dAll * (scales[is++]! - 32));
          for (let l = 0; l < 16; l++) {
            const v = ((src[q + l]! >> shift) & 3) - (src[at + l]! & m ? 0 : 4);
            out[o++] = f32(dl * v);
          }
          dl = f32(dAll * (scales[is++]! - 32));
          for (let l = 0; l < 16; l++) {
            const v = ((src[q + l + 16]! >> shift) & 3) - (src[at + l + 16]! & m ? 0 : 4);
            out[o++] = f32(dl * v);
          }
          shift += 2;
          m <<= 1;
        }
        q += 32;
      }
    },
  ],
  // Q4_K: d, dmin, scales[12], qs[128].
  [
    12,
    (src, view, at, out, o) => {
      const d = half(view, at);
      const min = half(view, at + 2);
      let q = at + 16;
      let is = 0;
      for (let j = 0; j < QK_K; j += 64) {
        let [sc, mn] = scaleMinK4(src, at + 4, is);
        const d1 = f32(d * sc);
        const m1 = f32(min * mn);
        [sc, mn] = scaleMinK4(src, at + 4, is + 1);
        const d2 = f32(d * sc);
        const m2 = f32(min * mn);
        for (let l = 0; l < 32; l++) out[o++] = f32(f32(d1 * (src[q + l]! & 0xf)) - m1);
        for (let l = 0; l < 32; l++) out[o++] = f32(f32(d2 * (src[q + l]! >> 4)) - m2);
        q += 32;
        is += 2;
      }
    },
  ],
  // Q5_K: d, dmin, scales[12], qh[32], qs[128].
  [
    13,
    (src, view, at, out, o) => {
      const d = half(view, at);
      const min = half(view, at + 2);
      const qh = at + 16;
      let ql = at + 48;
      let is = 0;
      let u1 = 1;
      let u2 = 2;
      for (let j = 0; j < QK_K; j += 64) {
        let [sc, mn] = scaleMinK4(src, at + 4, is);
        const d1 = f32(d * sc);
        const m1 = f32(min * mn);
        [sc, mn] = scaleMinK4(src, at + 4, is + 1);
        const d2 = f32(d * sc);
        const m2 = f32(min * mn);
        for (let l = 0; l < 32; l++) {
          const v = (src[ql + l]! & 0xf) + (src[qh + l]! & u1 ? 16 : 0);
          out[o++] = f32(f32(d1 * v) - m1);
        }
        for (let l = 0; l < 32; l++) {
          const v = (src[ql + l]! >> 4) + (src[qh + l]! & u2 ? 16 : 0);
          out[o++] = f32(f32(d2 * v) - m2);
        }
        ql += 32;
        is += 2;
        u1 <<= 2;
        u2 <<= 2;
      }
    },
  ],
  // Q6_K: ql[128], qh[64], scales[16] (int8), d.
  [
    14,
    (src, view, at, out, o) => {
      const d = half(view, at + 208);
      let ql = at;
      let qh = at + 128;
      let sc = at + 192;
      for (let n = 0; n < QK_K; n += 128) {
        for (let l = 0; l < 32; l++) {
          const is = l >> 4;
          const h = src[qh + l]!;
          const q1 = ((src[ql + l]! & 0xf) | ((h & 3) << 4)) - 32;
          const q2 = ((src[ql + l + 32]! & 0xf) | (((h >> 2) & 3) << 4)) - 32;
          const q3 = ((src[ql + l]! >> 4) | (((h >> 4) & 3) << 4)) - 32;
          const q4 = ((src[ql + l + 32]! >> 4) | (((h >> 6) & 3) << 4)) - 32;
          out[o + l] = f32(f32(d * view.getInt8(sc + is)) * q1);
          out[o + l + 32] = f32(f32(d * view.getInt8(sc + is + 2)) * q2);
          out[o + l + 64] = f32(f32(d * view.getInt8(sc + is + 4)) * q3);
          out[o + l + 96] = f32(f32(d * view.getInt8(sc + is + 6)) * q4);
        }
        o += 128;
        ql += 64;
        qh += 32;
        sc += 8;
      }
    },
  ],
  // Q8_K: d (f32), qs[256] (int8), bsums[16] (int16, unused here).
  [
    15,
    (src, view, at, out, o) => {
      const d = view.getFloat32(at, true);
      for (let j = 0; j < QK_K; j++) out[o + j] = f32(d * view.getInt8(at + 4 + j));
    },
  ],
  // IQ4_NL: d, qs[16]; each nibble indexes the non-linear grid.
  [
    20,
    (src, view, at, out, o) => {
      const d = half(view, at);
      for (let j = 0; j < 16; j++) {
        const b = src[at + 2 + j]!;
        out[o + j] = f32(d * IQ4_VALUES[b & 0xf]!);
        out[o + j + 16] = f32(d * IQ4_VALUES[b >> 4]!);
      }
    },
  ],
  // IQ4_XS: d, scales_h (u16), scales_l[4], qs[128]; a 6-bit scale per 32 elements.
  [
    23,
    (src, view, at, out, o) => {
      const d = half(view, at);
      const scalesH = view.getUint16(at + 2, true);
      let qs = at + 8;
      for (let ib = 0; ib < QK_K / 32; ib++) {
        const ls =
          ((src[at + 4 + (ib >> 1)]! >> (4 * (ib & 1))) & 0xf) | (((scalesH >> (2 * ib)) & 3) << 4);
        const dl = f32(d * (ls - 32));
        for (let j = 0; j < 16; j++) {
          const b = src[qs + j]!;
          out[o + j] = f32(dl * IQ4_VALUES[b & 0xf]!);
          out[o + j + 16] = f32(dl * IQ4_VALUES[b >> 4]!);
        }
        o += 32;
        qs += 16;
      }
    },
  ],
]);

// Q3_K's twelve scale bytes hold sixteen 6-bit scales: four low-nibble pairs
// and the high two bits of each, rearranged as ggml's kmask shuffle does.
function unpackQ3Scales(view: DataView, at: number): Int8Array {
  const aux = new Uint32Array(4);
  aux[0] = view.getUint32(at, true);
  aux[1] = view.getUint32(at + 4, true);
  aux[2] = view.getUint32(at + 8, true);
  const kmask1 = 0x03030303;
  const kmask2 = 0x0f0f0f0f;
  const tmp = aux[2]!;
  aux[2] = ((aux[0]! >>> 4) & kmask2) | (((tmp >>> 4) & kmask1) << 4);
  aux[3] = ((aux[1]! >>> 4) & kmask2) | (((tmp >>> 6) & kmask1) << 4);
  aux[0] = (aux[0]! & kmask2) | (((tmp >>> 0) & kmask1) << 4);
  aux[1] = (aux[1]! & kmask2) | (((tmp >>> 2) & kmask1) << 4);
  // ggml reads these words as bytes in host order; GGUF is little-endian.
  const bytes = new Int8Array(16);
  const words = new DataView(bytes.buffer);
  for (let i = 0; i < 4; i++) words.setUint32(i * 4, aux[i]!, true);
  return bytes;
}

/**
 * Decode `elements` values of type `info` from `src` into `out` (from index
 * `outOffset`) as `f32`, bit for bit as ggml's `dequantize_row_*` does.
 *
 * `src` must hold exactly the blocks for `elements` values starting at its
 * first byte, and `elements` must be a whole number of blocks. `elements`
 * and `outOffset` must be non-negative integers, and `out` must have room
 * for `elements` values from `outOffset`; otherwise this throws a
 * `RangeError`. Integer types
 * are converted to the nearest `f32`, as ggml's `to_float` would. A type
 * whose blocks are not decodable here (Q8_1, which ggml uses only for
 * activations and gives no `to_float`; the grid-based IQ types; TQ; MXFP4)
 * throws a `TypeError` naming it.
 */
export function dequantizeInto(
  info: GgmlTypeInfo,
  src: Uint8Array,
  elements: number,
  out: Float32Array,
  outOffset = 0,
): void {
  // A negative or fractional index would write to the wrong slots (or none)
  // of a typed array without any error, so refuse it.
  if (!Number.isSafeInteger(elements) || elements < 0) {
    throw new RangeError(`elements must be a non-negative integer; got ${elements}`);
  }
  if (!Number.isSafeInteger(outOffset) || outOffset < 0) {
    throw new RangeError(`outOffset must be a non-negative integer; got ${outOffset}`);
  }
  const bytes = ggmlByteLength(info, elements);
  if (bytes === null) {
    throw new RangeError(
      `${elements} elements is not a whole number of ${info.name} blocks of ${info.blockSize}`,
    );
  }
  if (src.byteLength < bytes) {
    throw new RangeError(
      `${info.name} needs ${bytes} bytes for ${elements} elements; got ${src.byteLength}`,
    );
  }
  if (out.length - outOffset < elements) {
    throw new RangeError(`output has room for ${out.length - outOffset} of ${elements} elements`);
  }
  const view = new DataView(src.buffer, src.byteOffset, src.byteLength);
  if (info.blockSize === 1) {
    plainInto(info, view, elements, out, outOffset);
    return;
  }
  const decode = DECODERS.get(info.id);
  if (!decode) throw new TypeError(`dequantizing ${info.name} is not supported`);
  const blocks = elements / info.blockSize;
  for (let b = 0; b < blocks; b++) {
    decode(src, view, b * info.typeSize, out, outOffset + b * info.blockSize);
  }
}

function plainInto(
  info: GgmlTypeInfo,
  view: DataView,
  elements: number,
  out: Float32Array,
  o: number,
): void {
  switch (info.id) {
    case 0:
      for (let i = 0; i < elements; i++) out[o + i] = view.getFloat32(i * 4, true);
      return;
    case 1: {
      const table = halves();
      for (let i = 0; i < elements; i++) out[o + i] = table[view.getUint16(i * 2, true)]!;
      return;
    }
    case 30:
      // bf16 is the high half of a binary32, so widening is exact.
      for (let i = 0; i < elements; i++) out[o + i] = bf16ToF32(view.getUint16(i * 2, true));
      return;
    case 24:
      for (let i = 0; i < elements; i++) out[o + i] = view.getInt8(i);
      return;
    case 25:
      for (let i = 0; i < elements; i++) out[o + i] = view.getInt16(i * 2, true);
      return;
    case 26:
      for (let i = 0; i < elements; i++) out[o + i] = view.getInt32(i * 4, true);
      return;
    case 27:
      for (let i = 0; i < elements; i++) out[o + i] = Number(view.getBigInt64(i * 8, true));
      return;
    case 28:
      for (let i = 0; i < elements; i++) out[o + i] = view.getFloat64(i * 8, true);
      return;
  }
  throw new TypeError(`dequantizing ${info.name} is not supported`);
}

const bf16Scratch = new DataView(new ArrayBuffer(4));
function bf16ToF32(bits: number): number {
  bf16Scratch.setUint32(0, bits << 16, true);
  return bf16Scratch.getFloat32(0, true);
}

/** {@link dequantizeInto} into a new `Float32Array` of `elements` values. */
export function dequantize(info: GgmlTypeInfo, src: Uint8Array, elements: number): Float32Array {
  const out = new Float32Array(elements);
  dequantizeInto(info, src, elements, out);
  return out;
}
