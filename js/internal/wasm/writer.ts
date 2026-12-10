/**
 * internal:wasm/writer - build WebAssembly modules from TypeScript.
 *
 * A {@link WasmModule} collects function types, an imported or defined
 * memory, functions, and exports, and encodes them as a binary module for
 * `new WebAssembly.Module(...)`. Function bodies are written with a
 * {@link WasmCode} emitter that knows every core, SIMD128, and relaxed-SIMD
 * instruction by its text-format name, so kernels read like the `.wat`
 * they stand for:
 *
 * ```ts no_run
 * const module = new WasmModule();
 * module.function('add', ['i32', 'i32'], ['i32'], (code) => {
 *   code.get(0).get(1).op('i32.add');
 * });
 * const { add } = new WebAssembly.Instance(new WebAssembly.Module(module.encode())).exports;
 * ```
 *
 * The writer checks names, local indices, immediates, and block nesting as
 * it goes; whether a body is well typed is left to the engine's validator,
 * which reports it precisely when the module is compiled.
 *
 * @internal
 */

import { ByteWriter } from 'fino:bytes/cursor';

/** A WebAssembly value type. */
export type ValType = 'i32' | 'i64' | 'f32' | 'f64' | 'v128';

const VALTYPE: Record<ValType, number> = { i32: 0x7f, i64: 0x7e, f32: 0x7d, f64: 0x7c, v128: 0x7b };

/** A block's result: nothing, or one value. */
export type BlockType = ValType | null;

// Core instructions without immediates, by text name.
const PLAIN: Record<string, number> = {
  unreachable: 0x00,
  nop: 0x01,
  else: 0x05,
  end: 0x0b,
  return: 0x0f,
  drop: 0x1a,
  select: 0x1b,
  'i32.eqz': 0x45,
  'i32.eq': 0x46,
  'i32.ne': 0x47,
  'i32.lt_s': 0x48,
  'i32.lt_u': 0x49,
  'i32.gt_s': 0x4a,
  'i32.gt_u': 0x4b,
  'i32.le_s': 0x4c,
  'i32.le_u': 0x4d,
  'i32.ge_s': 0x4e,
  'i32.ge_u': 0x4f,
  'i64.eqz': 0x50,
  'i64.eq': 0x51,
  'i64.ne': 0x52,
  'i64.lt_s': 0x53,
  'i64.lt_u': 0x54,
  'i64.gt_s': 0x55,
  'i64.gt_u': 0x56,
  'i64.le_s': 0x57,
  'i64.le_u': 0x58,
  'i64.ge_s': 0x59,
  'i64.ge_u': 0x5a,
  'f32.eq': 0x5b,
  'f32.ne': 0x5c,
  'f32.lt': 0x5d,
  'f32.gt': 0x5e,
  'f32.le': 0x5f,
  'f32.ge': 0x60,
  'f64.eq': 0x61,
  'f64.ne': 0x62,
  'f64.lt': 0x63,
  'f64.gt': 0x64,
  'f64.le': 0x65,
  'f64.ge': 0x66,
  'i32.clz': 0x67,
  'i32.ctz': 0x68,
  'i32.popcnt': 0x69,
  'i32.add': 0x6a,
  'i32.sub': 0x6b,
  'i32.mul': 0x6c,
  'i32.div_s': 0x6d,
  'i32.div_u': 0x6e,
  'i32.rem_s': 0x6f,
  'i32.rem_u': 0x70,
  'i32.and': 0x71,
  'i32.or': 0x72,
  'i32.xor': 0x73,
  'i32.shl': 0x74,
  'i32.shr_s': 0x75,
  'i32.shr_u': 0x76,
  'i32.rotl': 0x77,
  'i32.rotr': 0x78,
  'i64.clz': 0x79,
  'i64.ctz': 0x7a,
  'i64.popcnt': 0x7b,
  'i64.add': 0x7c,
  'i64.sub': 0x7d,
  'i64.mul': 0x7e,
  'i64.div_s': 0x7f,
  'i64.div_u': 0x80,
  'i64.rem_s': 0x81,
  'i64.rem_u': 0x82,
  'i64.and': 0x83,
  'i64.or': 0x84,
  'i64.xor': 0x85,
  'i64.shl': 0x86,
  'i64.shr_s': 0x87,
  'i64.shr_u': 0x88,
  'i64.rotl': 0x89,
  'i64.rotr': 0x8a,
  'f32.abs': 0x8b,
  'f32.neg': 0x8c,
  'f32.ceil': 0x8d,
  'f32.floor': 0x8e,
  'f32.trunc': 0x8f,
  'f32.nearest': 0x90,
  'f32.sqrt': 0x91,
  'f32.add': 0x92,
  'f32.sub': 0x93,
  'f32.mul': 0x94,
  'f32.div': 0x95,
  'f32.min': 0x96,
  'f32.max': 0x97,
  'f32.copysign': 0x98,
  'f64.abs': 0x99,
  'f64.neg': 0x9a,
  'f64.ceil': 0x9b,
  'f64.floor': 0x9c,
  'f64.trunc': 0x9d,
  'f64.nearest': 0x9e,
  'f64.sqrt': 0x9f,
  'f64.add': 0xa0,
  'f64.sub': 0xa1,
  'f64.mul': 0xa2,
  'f64.div': 0xa3,
  'f64.min': 0xa4,
  'f64.max': 0xa5,
  'f64.copysign': 0xa6,
  'i32.wrap_i64': 0xa7,
  'i32.trunc_f32_s': 0xa8,
  'i32.trunc_f32_u': 0xa9,
  'i32.trunc_f64_s': 0xaa,
  'i32.trunc_f64_u': 0xab,
  'i64.extend_i32_s': 0xac,
  'i64.extend_i32_u': 0xad,
  'i64.trunc_f32_s': 0xae,
  'i64.trunc_f32_u': 0xaf,
  'i64.trunc_f64_s': 0xb0,
  'i64.trunc_f64_u': 0xb1,
  'f32.convert_i32_s': 0xb2,
  'f32.convert_i32_u': 0xb3,
  'f32.convert_i64_s': 0xb4,
  'f32.convert_i64_u': 0xb5,
  'f32.demote_f64': 0xb6,
  'f64.convert_i32_s': 0xb7,
  'f64.convert_i32_u': 0xb8,
  'f64.convert_i64_s': 0xb9,
  'f64.convert_i64_u': 0xba,
  'f64.promote_f32': 0xbb,
  'i32.reinterpret_f32': 0xbc,
  'i64.reinterpret_f64': 0xbd,
  'f32.reinterpret_i32': 0xbe,
  'f64.reinterpret_i64': 0xbf,
  'i32.extend8_s': 0xc0,
  'i32.extend16_s': 0xc1,
  'i64.extend8_s': 0xc2,
  'i64.extend16_s': 0xc3,
  'i64.extend32_s': 0xc4,
};

// Core memory instructions: opcode and natural alignment (log2 bytes).
const MEMORY: Record<string, readonly [number, number]> = {
  'i32.load': [0x28, 2],
  'i64.load': [0x29, 3],
  'f32.load': [0x2a, 2],
  'f64.load': [0x2b, 3],
  'i32.load8_s': [0x2c, 0],
  'i32.load8_u': [0x2d, 0],
  'i32.load16_s': [0x2e, 1],
  'i32.load16_u': [0x2f, 1],
  'i64.load8_s': [0x30, 0],
  'i64.load8_u': [0x31, 0],
  'i64.load16_s': [0x32, 1],
  'i64.load16_u': [0x33, 1],
  'i64.load32_s': [0x34, 2],
  'i64.load32_u': [0x35, 2],
  'i32.store': [0x36, 2],
  'i64.store': [0x37, 3],
  'f32.store': [0x38, 2],
  'f64.store': [0x39, 3],
  'i32.store8': [0x3a, 0],
  'i32.store16': [0x3b, 1],
  'i64.store8': [0x3c, 0],
  'i64.store16': [0x3d, 1],
  'i64.store32': [0x3e, 2],
};

// SIMD memory instructions (0xfd prefix): sub-opcode and natural alignment.
const SIMD_MEMORY: Record<string, readonly [number, number]> = {
  'v128.load': [0x00, 4],
  'v128.load8x8_s': [0x01, 3],
  'v128.load8x8_u': [0x02, 3],
  'v128.load16x4_s': [0x03, 3],
  'v128.load16x4_u': [0x04, 3],
  'v128.load32x2_s': [0x05, 3],
  'v128.load32x2_u': [0x06, 3],
  'v128.load8_splat': [0x07, 0],
  'v128.load16_splat': [0x08, 1],
  'v128.load32_splat': [0x09, 2],
  'v128.load64_splat': [0x0a, 3],
  'v128.store': [0x0b, 4],
  'v128.load32_zero': [0x5c, 2],
  'v128.load64_zero': [0x5d, 3],
};

// SIMD lane instructions: sub-opcode and lane count.
const SIMD_LANE: Record<string, readonly [number, number]> = {
  'i8x16.extract_lane_s': [0x15, 16],
  'i8x16.extract_lane_u': [0x16, 16],
  'i8x16.replace_lane': [0x17, 16],
  'i16x8.extract_lane_s': [0x18, 8],
  'i16x8.extract_lane_u': [0x19, 8],
  'i16x8.replace_lane': [0x1a, 8],
  'i32x4.extract_lane': [0x1b, 4],
  'i32x4.replace_lane': [0x1c, 4],
  'i64x2.extract_lane': [0x1d, 2],
  'i64x2.replace_lane': [0x1e, 2],
  'f32x4.extract_lane': [0x1f, 4],
  'f32x4.replace_lane': [0x20, 4],
  'f64x2.extract_lane': [0x21, 2],
  'f64x2.replace_lane': [0x22, 2],
};

// SIMD instructions without immediates (0xfd prefix), by text name.
const SIMD: Record<string, number> = {
  'i8x16.swizzle': 0x0e,
  'i8x16.splat': 0x0f,
  'i16x8.splat': 0x10,
  'i32x4.splat': 0x11,
  'i64x2.splat': 0x12,
  'f32x4.splat': 0x13,
  'f64x2.splat': 0x14,
  'i8x16.eq': 0x23,
  'i8x16.ne': 0x24,
  'i8x16.lt_s': 0x25,
  'i8x16.lt_u': 0x26,
  'i8x16.gt_s': 0x27,
  'i8x16.gt_u': 0x28,
  'i8x16.le_s': 0x29,
  'i8x16.le_u': 0x2a,
  'i8x16.ge_s': 0x2b,
  'i8x16.ge_u': 0x2c,
  'i16x8.eq': 0x2d,
  'i16x8.ne': 0x2e,
  'i16x8.lt_s': 0x2f,
  'i16x8.lt_u': 0x30,
  'i16x8.gt_s': 0x31,
  'i16x8.gt_u': 0x32,
  'i16x8.le_s': 0x33,
  'i16x8.le_u': 0x34,
  'i16x8.ge_s': 0x35,
  'i16x8.ge_u': 0x36,
  'i32x4.eq': 0x37,
  'i32x4.ne': 0x38,
  'i32x4.lt_s': 0x39,
  'i32x4.lt_u': 0x3a,
  'i32x4.gt_s': 0x3b,
  'i32x4.gt_u': 0x3c,
  'i32x4.le_s': 0x3d,
  'i32x4.le_u': 0x3e,
  'i32x4.ge_s': 0x3f,
  'i32x4.ge_u': 0x40,
  'f32x4.eq': 0x41,
  'f32x4.ne': 0x42,
  'f32x4.lt': 0x43,
  'f32x4.gt': 0x44,
  'f32x4.le': 0x45,
  'f32x4.ge': 0x46,
  'f64x2.eq': 0x47,
  'f64x2.ne': 0x48,
  'f64x2.lt': 0x49,
  'f64x2.gt': 0x4a,
  'f64x2.le': 0x4b,
  'f64x2.ge': 0x4c,
  'v128.not': 0x4d,
  'v128.and': 0x4e,
  'v128.andnot': 0x4f,
  'v128.or': 0x50,
  'v128.xor': 0x51,
  'v128.bitselect': 0x52,
  'v128.any_true': 0x53,
  'f32x4.demote_f64x2_zero': 0x5e,
  'f64x2.promote_low_f32x4': 0x5f,
  'i8x16.abs': 0x60,
  'i8x16.neg': 0x61,
  'i8x16.popcnt': 0x62,
  'i8x16.all_true': 0x63,
  'i8x16.bitmask': 0x64,
  'i8x16.narrow_i16x8_s': 0x65,
  'i8x16.narrow_i16x8_u': 0x66,
  'f32x4.ceil': 0x67,
  'f32x4.floor': 0x68,
  'f32x4.trunc': 0x69,
  'f32x4.nearest': 0x6a,
  'i8x16.shl': 0x6b,
  'i8x16.shr_s': 0x6c,
  'i8x16.shr_u': 0x6d,
  'i8x16.add': 0x6e,
  'i8x16.add_sat_s': 0x6f,
  'i8x16.add_sat_u': 0x70,
  'i8x16.sub': 0x71,
  'i8x16.sub_sat_s': 0x72,
  'i8x16.sub_sat_u': 0x73,
  'f64x2.ceil': 0x74,
  'f64x2.floor': 0x75,
  'i8x16.min_s': 0x76,
  'i8x16.min_u': 0x77,
  'i8x16.max_s': 0x78,
  'i8x16.max_u': 0x79,
  'f64x2.trunc': 0x7a,
  'i8x16.avgr_u': 0x7b,
  'i16x8.extadd_pairwise_i8x16_s': 0x7c,
  'i16x8.extadd_pairwise_i8x16_u': 0x7d,
  'i32x4.extadd_pairwise_i16x8_s': 0x7e,
  'i32x4.extadd_pairwise_i16x8_u': 0x7f,
  'i16x8.abs': 0x80,
  'i16x8.neg': 0x81,
  'i16x8.q15mulr_sat_s': 0x82,
  'i16x8.all_true': 0x83,
  'i16x8.bitmask': 0x84,
  'i16x8.narrow_i32x4_s': 0x85,
  'i16x8.narrow_i32x4_u': 0x86,
  'i16x8.extend_low_i8x16_s': 0x87,
  'i16x8.extend_high_i8x16_s': 0x88,
  'i16x8.extend_low_i8x16_u': 0x89,
  'i16x8.extend_high_i8x16_u': 0x8a,
  'i16x8.shl': 0x8b,
  'i16x8.shr_s': 0x8c,
  'i16x8.shr_u': 0x8d,
  'i16x8.add': 0x8e,
  'i16x8.add_sat_s': 0x8f,
  'i16x8.add_sat_u': 0x90,
  'i16x8.sub': 0x91,
  'i16x8.sub_sat_s': 0x92,
  'i16x8.sub_sat_u': 0x93,
  'f64x2.nearest': 0x94,
  'i16x8.mul': 0x95,
  'i16x8.min_s': 0x96,
  'i16x8.min_u': 0x97,
  'i16x8.max_s': 0x98,
  'i16x8.max_u': 0x99,
  'i16x8.avgr_u': 0x9b,
  'i16x8.extmul_low_i8x16_s': 0x9c,
  'i16x8.extmul_high_i8x16_s': 0x9d,
  'i16x8.extmul_low_i8x16_u': 0x9e,
  'i16x8.extmul_high_i8x16_u': 0x9f,
  'i32x4.abs': 0xa0,
  'i32x4.neg': 0xa1,
  'i32x4.all_true': 0xa3,
  'i32x4.bitmask': 0xa4,
  'i32x4.extend_low_i16x8_s': 0xa7,
  'i32x4.extend_high_i16x8_s': 0xa8,
  'i32x4.extend_low_i16x8_u': 0xa9,
  'i32x4.extend_high_i16x8_u': 0xaa,
  'i32x4.shl': 0xab,
  'i32x4.shr_s': 0xac,
  'i32x4.shr_u': 0xad,
  'i32x4.add': 0xae,
  'i32x4.sub': 0xb1,
  'i32x4.mul': 0xb5,
  'i32x4.min_s': 0xb6,
  'i32x4.min_u': 0xb7,
  'i32x4.max_s': 0xb8,
  'i32x4.max_u': 0xb9,
  'i32x4.dot_i16x8_s': 0xba,
  'i32x4.extmul_low_i16x8_s': 0xbc,
  'i32x4.extmul_high_i16x8_s': 0xbd,
  'i32x4.extmul_low_i16x8_u': 0xbe,
  'i32x4.extmul_high_i16x8_u': 0xbf,
  'i64x2.abs': 0xc0,
  'i64x2.neg': 0xc1,
  'i64x2.all_true': 0xc3,
  'i64x2.bitmask': 0xc4,
  'i64x2.extend_low_i32x4_s': 0xc7,
  'i64x2.extend_high_i32x4_s': 0xc8,
  'i64x2.extend_low_i32x4_u': 0xc9,
  'i64x2.extend_high_i32x4_u': 0xca,
  'i64x2.shl': 0xcb,
  'i64x2.shr_s': 0xcc,
  'i64x2.shr_u': 0xcd,
  'i64x2.add': 0xce,
  'i64x2.sub': 0xd1,
  'i64x2.mul': 0xd5,
  'i64x2.eq': 0xd6,
  'i64x2.ne': 0xd7,
  'i64x2.lt_s': 0xd8,
  'i64x2.gt_s': 0xd9,
  'i64x2.le_s': 0xda,
  'i64x2.ge_s': 0xdb,
  'i64x2.extmul_low_i32x4_s': 0xdc,
  'i64x2.extmul_high_i32x4_s': 0xdd,
  'i64x2.extmul_low_i32x4_u': 0xde,
  'i64x2.extmul_high_i32x4_u': 0xdf,
  'f32x4.abs': 0xe0,
  'f32x4.neg': 0xe1,
  'f32x4.sqrt': 0xe3,
  'f32x4.add': 0xe4,
  'f32x4.sub': 0xe5,
  'f32x4.mul': 0xe6,
  'f32x4.div': 0xe7,
  'f32x4.min': 0xe8,
  'f32x4.max': 0xe9,
  'f32x4.pmin': 0xea,
  'f32x4.pmax': 0xeb,
  'f64x2.abs': 0xec,
  'f64x2.neg': 0xed,
  'f64x2.sqrt': 0xef,
  'f64x2.add': 0xf0,
  'f64x2.sub': 0xf1,
  'f64x2.mul': 0xf2,
  'f64x2.div': 0xf3,
  'f64x2.min': 0xf4,
  'f64x2.max': 0xf5,
  'f64x2.pmin': 0xf6,
  'f64x2.pmax': 0xf7,
  'i32x4.trunc_sat_f32x4_s': 0xf8,
  'i32x4.trunc_sat_f32x4_u': 0xf9,
  'f32x4.convert_i32x4_s': 0xfa,
  'f32x4.convert_i32x4_u': 0xfb,
  'i32x4.trunc_sat_f64x2_s_zero': 0xfc,
  'i32x4.trunc_sat_f64x2_u_zero': 0xfd,
  'f64x2.convert_low_i32x4_s': 0xfe,
  'f64x2.convert_low_i32x4_u': 0xff,
  // Relaxed SIMD.
  'i8x16.relaxed_swizzle': 0x100,
  'i32x4.relaxed_trunc_f32x4_s': 0x101,
  'i32x4.relaxed_trunc_f32x4_u': 0x102,
  'i32x4.relaxed_trunc_f64x2_s_zero': 0x103,
  'i32x4.relaxed_trunc_f64x2_u_zero': 0x104,
  'f32x4.relaxed_madd': 0x105,
  'f32x4.relaxed_nmadd': 0x106,
  'f64x2.relaxed_madd': 0x107,
  'f64x2.relaxed_nmadd': 0x108,
  'i8x16.relaxed_laneselect': 0x109,
  'i16x8.relaxed_laneselect': 0x10a,
  'i32x4.relaxed_laneselect': 0x10b,
  'i64x2.relaxed_laneselect': 0x10c,
  'f32x4.relaxed_min': 0x10d,
  'f32x4.relaxed_max': 0x10e,
  'f64x2.relaxed_min': 0x10f,
  'f64x2.relaxed_max': 0x110,
  'i16x8.relaxed_q15mulr_s': 0x111,
  'i16x8.relaxed_dot_i8x16_i7x16_s': 0x112,
  'i32x4.relaxed_dot_i8x16_i7x16_add_s': 0x113,
};

/** Every instruction name {@link WasmCode.op} accepts. */
export const PLAIN_INSTRUCTIONS: readonly string[] = Object.freeze([
  ...Object.keys(PLAIN),
  ...Object.keys(SIMD),
]);

function fail(message: string): never {
  throw new TypeError(`wasm writer: ${message}`);
}

const UTF8_ENCODER = new TextEncoder();
const WASM_HEADER = Uint8Array.of(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00);

function writeU32(out: ByteWriter, value: number): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) fail(`${value} is not a u32`);
  out.writeVarUint(value);
}

/** Signed LEB128 of an integer that fits `bits` (unsigned spellings wrap as two's complement). */
function writeSigned(out: ByteWriter, value: bigint, bits: number): void {
  const min = -(1n << BigInt(bits - 1));
  const max = (1n << BigInt(bits)) - 1n;
  if (value < min || value > max) fail(`${value} does not fit ${bits} bits`);
  out.writeVarInt(BigInt.asIntN(bits, value));
}

function writeName(out: ByteWriter, text: string): void {
  const encoded = UTF8_ENCODER.encode(text);
  writeU32(out, encoded.byteLength);
  out.writeBytes(encoded);
}

/** Write a length-prefixed copy of `other` into `out`. */
function writeSized(out: ByteWriter, other: ByteWriter): void {
  writeU32(out, other.length);
  out.writeBytes(other.bytes());
}

/** Options for a memory access: a constant byte offset and an alignment hint. */
export interface MemArg {
  offset?: number;
  /** log2 of the alignment hint; at most the access's natural alignment. */
  align?: number;
}

/**
 * The body of one function. Every method appends one instruction and
 * returns the emitter, so instructions chain in program order.
 */
export class WasmCode {
  readonly #bytes = new ByteWriter();
  readonly #locals: ValType[];
  readonly #params: number;
  #depth = 0;

  /** @internal Use {@link WasmModule.function}. */
  constructor(params: readonly ValType[]) {
    this.#locals = [...params];
    this.#params = params.length;
  }

  /** Declare a local of `type` and return its index. */
  local(type: ValType): number {
    if (!(type in VALTYPE)) fail(`unknown value type '${type}'`);
    this.#locals.push(type);
    return this.#locals.length - 1;
  }

  /** An instruction without immediates, such as `'i32.add'` or `'f32x4.mul'`. */
  op(name: string): this {
    const plain = PLAIN[name];
    if (plain !== undefined) {
      if (name === 'end') this.#close();
      if (name === 'else' && this.#depth === 0) fail('else outside a block');
      this.#bytes.writeUint8(plain);
      return this;
    }
    const simd = SIMD[name];
    if (simd === undefined) fail(`unknown instruction '${name}'`);
    this.#bytes.writeUint8(0xfd);
    writeU32(this.#bytes, simd);
    return this;
  }

  /** Several immediate-free instructions in order. */
  ops(...names: string[]): this {
    for (const name of names) this.op(name);
    return this;
  }

  get(index: number): this {
    return this.#local(0x20, index);
  }

  set(index: number): this {
    return this.#local(0x21, index);
  }

  tee(index: number): this {
    return this.#local(0x22, index);
  }

  i32(value: number): this {
    if (!Number.isInteger(value)) fail(`i32.const ${value} is not an integer`);
    this.#bytes.writeUint8(0x41);
    writeSigned(this.#bytes, BigInt(value), 32);
    return this;
  }

  i64(value: bigint | number): this {
    this.#bytes.writeUint8(0x42);
    writeSigned(this.#bytes, BigInt(value), 64);
    return this;
  }

  f32(value: number): this {
    this.#bytes.writeUint8(0x43);
    this.#bytes.writeFloat32(value, true);
    return this;
  }

  f64(value: number): this {
    this.#bytes.writeUint8(0x44);
    this.#bytes.writeFloat64(value, true);
    return this;
  }

  /** `v128.const` from 16 bytes. */
  v128(bytes: ArrayLike<number>): this {
    if (bytes.length !== 16) fail('v128.const takes 16 bytes');
    this.#bytes.writeUint8(0xfd);
    writeU32(this.#bytes, 0x0c);
    this.#bytes.writeBytes(Uint8Array.from(bytes));
    return this;
  }

  /** `i8x16.shuffle` with 16 lane indices below 32. */
  shuffle(lanes: ArrayLike<number>): this {
    if (
      lanes.length !== 16 ||
      Array.from(lanes).some((l) => !Number.isInteger(l) || l < 0 || l > 31)
    ) {
      fail('i8x16.shuffle takes 16 lane indices in 0..31');
    }
    this.#bytes.writeUint8(0xfd);
    writeU32(this.#bytes, 0x0d);
    this.#bytes.writeBytes(Uint8Array.from(lanes));
    return this;
  }

  /** A load or store, core or SIMD, such as `'f32.load'` or `'v128.store'`. */
  mem(name: string, arg: MemArg = {}): this {
    const core = MEMORY[name];
    const simd = SIMD_MEMORY[name];
    const natural = (core ?? simd ?? fail(`unknown memory instruction '${name}'`))[1];
    const align = arg.align ?? natural;
    const offset = arg.offset ?? 0;
    if (!Number.isInteger(align) || align < 0 || align > natural) {
      fail(`${name} alignment 2^${align} exceeds its natural 2^${natural}`);
    }
    if (core) this.#bytes.writeUint8(core[0]);
    else {
      this.#bytes.writeUint8(0xfd);
      writeU32(this.#bytes, simd![0]);
    }
    writeU32(this.#bytes, align);
    writeU32(this.#bytes, offset);
    return this;
  }

  /** A SIMD lane access, such as `'f32x4.extract_lane'`. */
  lane(name: string, index: number): this {
    const entry = SIMD_LANE[name] ?? fail(`unknown lane instruction '${name}'`);
    if (!Number.isInteger(index) || index < 0 || index >= entry[1])
      fail(`${name} lane ${index} is out of range`);
    this.#bytes.writeUint8(0xfd);
    writeU32(this.#bytes, entry[0]);
    this.#bytes.writeUint8(index);
    return this;
  }

  block(type: BlockType = null): this {
    return this.#open(0x02, type);
  }

  loop(type: BlockType = null): this {
    return this.#open(0x03, type);
  }

  if(type: BlockType = null): this {
    return this.#open(0x04, type);
  }

  end(): this {
    return this.op('end');
  }

  /** Branch to the label `depth` blocks out (0 is the innermost). */
  br(depth: number): this {
    return this.#branch(0x0c, depth);
  }

  brIf(depth: number): this {
    return this.#branch(0x0d, depth);
  }

  call(index: number): this {
    this.#bytes.writeUint8(0x10);
    writeU32(this.#bytes, index);
    return this;
  }

  /**
   * `for (i = start; i < end; i += step) body()`, with `i` a local and
   * `end`, `step` either constants or locals named by `{ local }`. The loop
   * runs zero times when `start >= end`.
   */
  for(
    i: number,
    start: number | { local: number },
    end: number | { local: number },
    step: number,
    body: () => void,
  ): this {
    const push = (value: number | { local: number }) =>
      typeof value === 'number' ? this.i32(value) : this.get(value.local);
    push(start).set(i);
    this.block().loop();
    this.get(i);
    push(end);
    this.op('i32.ge_s').brIf(1);
    body();
    this.get(i).i32(step).op('i32.add').set(i).br(0);
    this.end().end();
    return this;
  }

  /** @internal The encoded body with its local declarations. */
  encode(): ByteWriter {
    if (this.#depth !== 0) fail(`a function body has ${this.#depth} unclosed blocks`);
    const body = new ByteWriter();
    const extra = this.#locals.slice(this.#params);
    const groups: [ValType, number][] = [];
    for (const type of extra) {
      const last = groups.at(-1);
      if (last && last[0] === type) last[1]++;
      else groups.push([type, 1]);
    }
    writeU32(body, groups.length);
    for (const [type, count] of groups) {
      writeU32(body, count);
      body.writeUint8(VALTYPE[type]);
    }
    body.writeBytes(this.#bytes.bytes());
    body.writeUint8(0x0b);
    return body;
  }

  #local(opcode: number, index: number): this {
    if (!Number.isInteger(index) || index < 0 || index >= this.#locals.length)
      fail(`local ${index} is not declared`);
    this.#bytes.writeUint8(opcode);
    writeU32(this.#bytes, index);
    return this;
  }

  #open(opcode: number, type: BlockType): this {
    this.#bytes.writeUint8(opcode);
    this.#bytes.writeUint8(
      type === null ? 0x40 : (VALTYPE[type] ?? fail(`unknown block type '${type}'`)),
    );
    this.#depth++;
    return this;
  }

  #close(): void {
    if (this.#depth === 0) fail('end without a block; the function body closes itself');
    this.#depth--;
  }

  #branch(opcode: number, depth: number): this {
    if (!Number.isInteger(depth) || depth < 0 || depth > this.#depth)
      fail(`branch depth ${depth} is out of range`);
    this.#bytes.writeUint8(opcode);
    writeU32(this.#bytes, depth);
    return this;
  }
}

/** A linear memory's limits, in 64 KiB pages. */
export interface MemoryLimits {
  initial: number;
  maximum?: number;
  shared?: boolean;
}

interface FunctionEntry {
  readonly type: number;
  readonly code: WasmCode;
}

/** A module under construction. */
export class WasmModule {
  readonly #types: string[] = [];
  readonly #typeBytes: ByteWriter[] = [];
  readonly #imports: ByteWriter[] = [];
  #importedFunctions = 0;
  #memory: MemoryLimits | null = null;
  #memoryImported = false;
  readonly #functions: FunctionEntry[] = [];
  readonly #exports = new Map<string, readonly [kind: number, index: number]>();

  /** The index of the function type `(params) -> (results)`, added once. */
  type(params: readonly ValType[], results: readonly ValType[]): number {
    const key = `${params.join(',')}->${results.join(',')}`;
    const known = this.#types.indexOf(key);
    if (known >= 0) return known;
    const bytes = new ByteWriter();
    bytes.writeUint8(0x60);
    writeU32(bytes, params.length);
    for (const p of params) bytes.writeUint8(VALTYPE[p] ?? fail(`unknown value type '${p}'`));
    writeU32(bytes, results.length);
    for (const r of results) bytes.writeUint8(VALTYPE[r] ?? fail(`unknown value type '${r}'`));
    this.#types.push(key);
    this.#typeBytes.push(bytes);
    return this.#types.length - 1;
  }

  /** Import the module's memory as `module.name`. */
  importMemory(module: string, name: string, limits: MemoryLimits): this {
    if (this.#memory) fail('the module already has a memory');
    this.#memory = limits;
    this.#memoryImported = true;
    const entry = new ByteWriter();
    writeName(entry, module);
    writeName(entry, name);
    entry.writeUint8(0x02);
    entry.writeBytes(encodeLimits(limits).bytes());
    this.#imports.push(entry);
    return this;
  }

  /** Import a function; returns its index. Imports must precede defined functions. */
  importFunction(
    module: string,
    name: string,
    params: readonly ValType[],
    results: readonly ValType[],
  ): number {
    if (this.#functions.length) fail('functions must be imported before any is defined');
    const type = this.type(params, results);
    const entry = new ByteWriter();
    writeName(entry, module);
    writeName(entry, name);
    entry.writeUint8(0x00);
    writeU32(entry, type);
    this.#imports.push(entry);
    return this.#importedFunctions++;
  }

  /** Define the module's own memory, exported as `exportName` when given. */
  memory(limits: MemoryLimits, exportName?: string): this {
    if (this.#memory) fail('the module already has a memory');
    encodeLimits(limits);
    this.#memory = limits;
    if (exportName !== undefined) this.#export(exportName, 0x02, 0);
    return this;
  }

  /**
   * Define a function, exported as `name` unless it is null, and return its
   * index. `body` writes the instructions; the closing `end` is added.
   */
  function(
    name: string | null,
    params: readonly ValType[],
    results: readonly ValType[],
    body: (code: WasmCode) => void,
  ): number {
    const code = new WasmCode(params);
    body(code);
    const index = this.#importedFunctions + this.#functions.length;
    this.#functions.push({ type: this.type(params, results), code });
    if (name !== null) this.#export(name, 0x00, index);
    return index;
  }

  /** The binary module. */
  encode(): Uint8Array {
    const out = new ByteWriter();
    out.writeBytes(WASM_HEADER);
    const section = (id: number, entries: readonly ByteWriter[]) => {
      if (!entries.length) return;
      const content = new ByteWriter();
      writeU32(content, entries.length);
      for (const entry of entries) content.writeBytes(entry.bytes());
      out.writeUint8(id);
      writeSized(out, content);
    };
    section(1, this.#typeBytes);
    section(2, this.#imports);
    section(
      3,
      this.#functions.map((f) => {
        const entry = new ByteWriter();
        writeU32(entry, f.type);
        return entry;
      }),
    );
    if (this.#memory && !this.#memoryImported) section(5, [encodeLimits(this.#memory)]);
    section(
      7,
      [...this.#exports].map(([name, [kind, index]]) => {
        const entry = new ByteWriter();
        writeName(entry, name);
        entry.writeUint8(kind);
        writeU32(entry, index);
        return entry;
      }),
    );
    section(
      10,
      this.#functions.map((f) => {
        const entry = new ByteWriter();
        writeSized(entry, f.code.encode());
        return entry;
      }),
    );
    return out.bytes().slice();
  }

  #export(name: string, kind: number, index: number): void {
    if (this.#exports.has(name)) fail(`'${name}' is exported twice`);
    this.#exports.set(name, [kind, index]);
  }
}

function encodeLimits(limits: MemoryLimits): ByteWriter {
  const { initial, maximum, shared = false } = limits;
  if (shared && maximum === undefined) fail('a shared memory needs a maximum');
  if (maximum !== undefined && maximum < initial)
    fail(`memory maximum ${maximum} is below its initial ${initial}`);
  const flags = (maximum !== undefined ? 1 : 0) | (shared ? 2 : 0);
  const bytes = new ByteWriter();
  bytes.writeUint8(flags);
  writeU32(bytes, initial);
  if (maximum !== undefined) writeU32(bytes, maximum);
  return bytes;
}
