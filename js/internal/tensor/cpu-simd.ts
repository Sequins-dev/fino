/**
 * internal:tensor/cpu-simd - the reference CPU device with Wasm SIMD
 * kernels for quantized weights.
 *
 * Every buffer of a `cpu-simd` device lives in one shared Wasm memory (an
 * {@link WasmArena}), so its Wasm kernels read tensors in place. Products
 * against `F32`, `F16`, `Q4_0`, `Q8_0`, `Q4_K`, and `Q6_K` weights run the
 * kernels of `internal:tensor/quant-wasm`; embedding lookups decode only the
 * rows asked for; every other operation and type is the reference
 * implementation unchanged.
 *
 * It is a fast path, not an oracle: its quantized products round the
 * activations to 8 bits exactly as ggml's scalar `quantize_row_q8_0` and
 * `quantize_row_q8_K` do, so they agree with ggml's quantized dot products
 * up to the order of their final `f32` additions (tests/tensor/fixtures
 * holds ggml's own results), and are checked against the reference with a
 * tolerance derived from that rounding. A product whose activations hold an
 * infinity or NaN takes the reference path instead, so it gives the
 * reference's IEEE result where ggml's quantization would give NaN. Its provider
 * ranks below the reference CPU, so `'auto'` still resolves to the exact
 * oracle; ask for `device: 'cpu-simd'` or set `FINO_TENSOR_DEVICE=cpu-simd`.
 *
 * Kernels run on the calling thread for now; each takes a range of output
 * rows so that worker Realms sharing the memory can split a product.
 *
 * @internal
 */
import { dequantize as decodeBlocks, ggmlTypeByName } from 'internal:format/gguf/quants';
import type {
  BackendProvider,
  Operand,
  QuantKernels,
  Stream,
  TensorDesc,
} from 'internal:tensor/backend';
import { fromF16Bits, toF16Bits } from 'internal:tensor/dtype';
import {
  BINARY_OPS,
  type ElementwiseOp,
  type NormKind,
  UNARY_OPS,
  type BinaryOp,
  type UnaryOp,
} from 'internal:tensor/ops';
import { applyBinary, floatUnary } from 'internal:tensor/scalar';
import {
  BLOCKS,
  buildQuantKernels,
  F16_TABLE_BYTES,
  fillF16Table,
  ACTIVATION_FORMAT,
  ACTIVATION_SPAN,
  type ActivationFormat,
  type QuantKernel,
  WASM_QUANT_TYPES,
} from 'internal:tensor/quant-wasm';
import { ReferenceBackend, type ReferenceMemory } from 'internal:tensor/reference';
import { numel } from 'internal:tensor/shape';
import type { DType } from 'internal:tensor/dtype';
import { WasmArena } from 'internal:wasm/arena';

/** Options for {@link CpuSimdBackend}. */
export interface CpuSimdOptions {
  /** Most Wasm pages the device's memory may grow to. Default 65536 (4 GiB). */
  maximumPages?: number;
}

function arenaMemory(arena: WasmArena): ReferenceMemory {
  const offsets = new WeakMap<Uint8Array, number>();
  return {
    allocate(bytes) {
      const at = arena.allocate(bytes);
      const view = arena.view(at, bytes);
      offsets.set(view, at);
      return view;
    },
    release(view) {
      const at = offsets.get(view);
      if (at === undefined) throw new Error('cpu-simd: a buffer was not allocated by this device');
      arena.free(at);
    },
  };
}

/** The reference device with buffers in Wasm memory and Wasm quantized kernels. */
export class CpuSimdBackend extends ReferenceBackend {
  readonly arena: WasmArena;
  override readonly quant: QuantKernels;
  readonly #kernels: Readonly<Record<string, QuantKernel>>;
  #scratch = -1;
  #scratchBytes = 0;

  constructor(index = 0, options: CpuSimdOptions = {}, type = 'cpu-simd') {
    const arena = new WasmArena({
      maximumPages: options.maximumPages ?? 65536,
      reserved: F16_TABLE_BYTES,
    });
    super(index, type, arenaMemory(arena));
    this.arena = arena;
    fillF16Table(arena.view(0, F16_TABLE_BYTES));
    this.#kernels = buildQuantKernels(arena.memory, arena.maximumPages, 0);
    const reference = this.referenceQuant;
    this.quant = Object.freeze({
      types: reference.types,
      matmul: (
        x: TensorDesc,
        w: TensorDesc,
        out: TensorDesc,
        type: string,
        k: number,
        stream: Stream,
      ) => {
        if (!this.#matmul(x, w, out, type, k)) reference.matmul(x, w, out, type, k, stream);
      },
      rows: (
        w: TensorDesc,
        ids: TensorDesc,
        out: TensorDesc,
        type: string,
        k: number,
        stream: Stream,
      ) => {
        if (!this.#rows(w, ids, out, type, k)) reference.rows(w, ids, out, type, k, stream);
      },
      dequantize: reference.dequantize,
    });
  }

  // ---- typed-array fast paths for f32 work, exact where the reference is ----

  #f32 = new Float32Array(0);
  #u16 = new Uint16Array(0);

  #views(): { f32: Float32Array; u16: Uint16Array } {
    const buffer = this.arena.memory.buffer as unknown as ArrayBuffer;
    if (this.#f32.buffer !== buffer) {
      this.#f32 = new Float32Array(buffer);
      this.#u16 = new Uint16Array(buffer);
    }
    return { f32: this.#f32, u16: this.#u16 };
  }

  // Element offsets (in units of the dtype) of `desc` broadcast to `shape`, in row-major order.
  #offsets(desc: TensorDesc, shape: readonly number[], width: number): Int32Array {
    const count = numel(shape);
    const result = new Int32Array(count);
    const rank = shape.length;
    const shift = rank - desc.shape.length;
    const strides = shape.map((_, axis) => {
      const a = axis - shift;
      return a < 0 || desc.shape[a] === 1 ? 0 : desc.strides[a]!;
    });
    const base = this.bytesOf(desc).byteOffset / width + desc.offset;
    const index = new Array<number>(rank).fill(0);
    let at = base;
    for (let i = 0; i < count; i++) {
      result[i] = at;
      for (let axis = rank - 1; axis >= 0; axis--) {
        if (++index[axis]! < shape[axis]!) {
          at += strides[axis]!;
          break;
        }
        at -= strides[axis]! * (shape[axis]! - 1);
        index[axis] = 0;
      }
    }
    return result;
  }

  override elementwise(
    op: ElementwiseOp,
    inputs: readonly Operand[],
    out: TensorDesc,
    compute: DType,
    stream: Stream,
  ): void {
    if (!this.#elementwise(op, inputs, out, compute))
      super.elementwise(op, inputs, out, compute, stream);
  }

  #elementwise(
    op: ElementwiseOp,
    inputs: readonly Operand[],
    out: TensorDesc,
    compute: DType,
  ): boolean {
    const outAt = this.#address(out, out.dtype === 'f16' ? 2 : 4);
    if (outAt === null) return false;
    const count = numel(out.shape);
    const { f32, u16 } = this.#views();
    if (op === 'cast') {
      const x = inputs[0];
      if (typeof x !== 'object') return false;
      if (x.dtype === 'f16' && out.dtype === 'f32') {
        const from = this.#offsets(x, out.shape, 2);
        const to = outAt / 4;
        for (let i = 0; i < count; i++) f32[to + i] = fromF16Bits(u16[from[i]!]!);
        return true;
      }
      if (x.dtype === 'f32' && out.dtype === 'f16') {
        const from = this.#offsets(x, out.shape, 4);
        const to = outAt / 2;
        for (let i = 0; i < count; i++) u16[to + i] = toF16Bits(f32[from[i]!]!);
        return true;
      }
      return false;
    }
    if (compute !== 'f32' || out.dtype !== 'f32') return false;
    if (!inputs.every((x) => typeof x === 'number' || x.dtype === 'f32')) return false;
    const to = outAt / 4;
    const read = inputs.map((x) => (typeof x === 'number' ? x : this.#offsets(x, out.shape, 4)));
    if ((UNARY_OPS as readonly string[]).includes(op) && inputs.length === 1) {
      const f = floatUnary(op as UnaryOp);
      const a = read[0]!;
      if (typeof a === 'number') f32.fill(f(a), to, to + count);
      else for (let i = 0; i < count; i++) f32[to + i] = f(f32[a[i]!]!);
      return true;
    }
    if (!(BINARY_OPS as readonly string[]).includes(op) || inputs.length !== 2) return false;
    const [a, b] = read as [Int32Array | number, Int32Array | number];
    const left = (i: number) => (typeof a === 'number' ? a : f32[a[i]!]!);
    const right = (i: number) => (typeof b === 'number' ? b : f32[b[i]!]!);
    switch (op) {
      case 'add':
        for (let i = 0; i < count; i++) f32[to + i] = left(i) + right(i);
        return true;
      case 'sub':
        for (let i = 0; i < count; i++) f32[to + i] = left(i) - right(i);
        return true;
      case 'mul':
        for (let i = 0; i < count; i++) f32[to + i] = left(i) * right(i);
        return true;
      case 'div':
        for (let i = 0; i < count; i++) f32[to + i] = left(i) / right(i);
        return true;
      default:
        for (let i = 0; i < count; i++)
          f32[to + i] = applyBinary(op as BinaryOp, 'f32', left(i), right(i)) as number;
        return true;
    }
  }

  override softmax(
    x: TensorDesc,
    out: TensorDesc,
    axis: number,
    log: boolean,
    stream: Stream,
  ): void {
    const last = x.shape.length - 1;
    const xAt = this.#address(x, 4);
    const outAt = this.#address(out, 4);
    if (
      x.dtype !== 'f32' ||
      out.dtype !== 'f32' ||
      log ||
      axis !== last ||
      xAt === null ||
      outAt === null
    ) {
      return super.softmax(x, out, axis, log, stream);
    }
    const { f32 } = this.#views();
    const width = x.shape[last]!;
    const lines = width === 0 ? 0 : numel(x.shape) / width;
    for (let line = 0; line < lines; line++) {
      const from = xAt / 4 + line * width;
      const to = outAt / 4 + line * width;
      let peak = -Infinity;
      let nan = false;
      for (let i = 0; i < width; i++) {
        const v = f32[from + i]!;
        if (Number.isNaN(v)) nan = true;
        if (v > peak) peak = v;
      }
      if (nan) {
        f32.fill(NaN, to, to + width);
        continue;
      }
      let total = 0;
      for (let i = 0; i < width; i++) total += Math.exp(f32[from + i]! - peak);
      for (let i = 0; i < width; i++) f32[to + i] = Math.exp(f32[from + i]! - peak) / total;
    }
  }

  override normalize(
    kind: NormKind,
    x: TensorDesc,
    weight: TensorDesc | null,
    bias: TensorDesc | null,
    out: TensorDesc,
    axis: number,
    epsilon: number,
    stream: Stream,
  ): void {
    const last = x.shape.length - 1;
    const width = x.shape[last] ?? 0;
    const xAt = this.#address(x, 4);
    const outAt = this.#address(out, 4);
    const wAt = weight ? this.#address(weight, 4) : -1;
    const fits =
      kind === 'rms' &&
      bias === null &&
      x.dtype === 'f32' &&
      out.dtype === 'f32' &&
      axis === last &&
      xAt !== null &&
      outAt !== null &&
      wAt !== null &&
      (!weight ||
        (weight.dtype === 'f32' && weight.shape.length === 1 && weight.shape[0] === width));
    if (!fits || width === 0)
      return super.normalize(kind, x, weight, bias, out, axis, epsilon, stream);
    const { f32 } = this.#views();
    const lines = numel(x.shape) / width;
    const w = wAt! / 4;
    for (let line = 0; line < lines; line++) {
      const from = xAt / 4 + line * width;
      const to = outAt / 4 + line * width;
      let squares = 0;
      for (let i = 0; i < width; i++) squares += f32[from + i]! ** 2;
      const scale = 1 / Math.sqrt(squares / width + epsilon);
      for (let i = 0; i < width; i++)
        f32[to + i] = f32[from + i]! * scale * (weight ? f32[w + i]! : 1);
    }
  }

  override matmul(a: TensorDesc, b: TensorDesc, out: TensorDesc, stream: Stream): void {
    const rank = out.shape.length;
    const outAt = this.#address(out, 4);
    if (
      a.dtype !== 'f32' ||
      b.dtype !== 'f32' ||
      out.dtype !== 'f32' ||
      rank < 2 ||
      a.shape.length !== rank ||
      b.shape.length !== rank ||
      outAt === null
    ) {
      return super.matmul(a, b, out, stream);
    }
    const [m, k, n] = [a.shape[rank - 2]!, a.shape[rank - 1]!, b.shape[rank - 1]!];
    if (b.shape[rank - 2] !== k || out.shape[rank - 2] !== m || out.shape[rank - 1] !== n) {
      return super.matmul(a, b, out, stream);
    }
    const batch = out.shape.slice(0, -2);
    if (batch.some((size, axis) => a.shape[axis] !== size || b.shape[axis] !== size))
      return super.matmul(a, b, out, stream);
    const { f32 } = this.#views();
    const aBase = this.bytesOf(a).byteOffset / 4 + a.offset;
    const bBase = this.bytesOf(b).byteOffset / 4 + b.offset;
    const [ar, ac] = [a.strides[rank - 2]!, a.strides[rank - 1]!];
    const [br, bc] = [b.strides[rank - 2]!, b.strides[rank - 1]!];
    const groups = numel(batch);
    const row = new Float64Array(n);
    for (let g = 0; g < groups; g++) {
      let aAt = aBase;
      let bAt = bBase;
      let rest = g;
      for (let axis = batch.length - 1; axis >= 0; axis--) {
        const coord = rest % batch[axis]!;
        rest = Math.floor(rest / batch[axis]!);
        aAt += coord * a.strides[axis]!;
        bAt += coord * b.strides[axis]!;
      }
      const to = outAt / 4 + g * m * n;
      for (let i = 0; i < m; i++) {
        row.fill(0);
        for (let p = 0; p < k; p++) {
          const av = f32[aAt + i * ar + p * ac]!;
          const bRow = bAt + p * br;
          for (let j = 0; j < n; j++) row[j]! += av * f32[bRow + j * bc]!;
        }
        for (let j = 0; j < n; j++) f32[to + i * n + j] = row[j]!;
      }
    }
  }

  // The byte address of `desc`'s first element, when it is dense and row-major.
  #address(desc: TensorDesc, width: number): number | null {
    let expected = 1;
    for (let axis = desc.shape.length - 1; axis >= 0; axis--) {
      if (desc.shape[axis] !== 1 && desc.strides[axis] !== expected) return null;
      expected *= desc.shape[axis]!;
    }
    return this.bytesOf(desc).byteOffset + desc.offset * width;
  }

  #scratchAt(bytes: number): number {
    if (bytes > this.#scratchBytes) {
      if (this.#scratch >= 0) this.arena.free(this.#scratch);
      this.#scratchBytes = Math.max(bytes, this.#scratchBytes * 2);
      this.#scratch = this.arena.allocate(this.#scratchBytes);
    }
    return this.#scratch;
  }

  #matmul(x: TensorDesc, w: TensorDesc, out: TensorDesc, type: string, k: number): boolean {
    const kernel = this.#kernels[type];
    const block = BLOCKS[type];
    if (!kernel || !block || !WASM_QUANT_TYPES.includes(type) || k % block.values !== 0)
      return false;
    if (x.dtype !== 'f32' || out.dtype !== 'f32' || w.dtype !== 'u8' || w.shape.length !== 2)
      return false;
    if (x.shape[x.shape.length - 1] !== k || w.shape[1] !== (k / block.values) * block.bytes)
      return false;
    const n = w.shape[0]!;
    const rows = numel(x.shape) / k;
    if (numel(out.shape) !== rows * n || out.shape[out.shape.length - 1] !== n) return false;
    const xAt = this.#address(x, 4);
    const wAt = this.#address(w, 1);
    const outAt = this.#address(out, 4);
    if (xAt === null || wAt === null || outAt === null || rows === 0 || n === 0)
      return rows * n === 0;
    const format = ACTIVATION_FORMAT[type];
    if (format === undefined) {
      kernel(xAt, 0, 0, wAt, outAt, rows, n, k, 0, n);
      return true;
    }
    // Scratch: k bytes per row, then one f32 scale per span, then k/16 i32 byte sums.
    const qBytes = rows * k;
    const sBytes = ((rows * k) / ACTIVATION_SPAN[format]) * 4;
    const scratch = this.#scratchAt(qBytes + sBytes + (rows * k) / 4);
    const buffer = this.arena.memory.buffer as unknown as ArrayBuffer;
    const finite = quantizeActivations(
      format,
      new Float32Array(buffer, xAt, rows * k),
      new Int8Array(buffer, scratch, qBytes),
      new Float32Array(buffer, scratch + qBytes, sBytes / 4),
      new Int32Array(buffer, scratch + qBytes + sBytes, (rows * k) / 16),
    );
    if (!finite) return false;
    kernel(scratch, scratch + qBytes, scratch + qBytes + sBytes, wAt, outAt, rows, n, k, 0, n);
    return true;
  }

  // Decode only the rows looked up, exactly as the reference does.
  #rows(w: TensorDesc, ids: TensorDesc, out: TensorDesc, type: string, k: number): boolean {
    const info = ggmlTypeByName(type);
    if (
      !info ||
      out.dtype !== 'f32' ||
      w.dtype !== 'u8' ||
      w.shape.length !== 2 ||
      ids.dtype !== 'i32'
    )
      return false;
    if (k % info.blockSize !== 0) return false;
    const rowBytes = (k / info.blockSize) * info.typeSize;
    const wAt = this.#address(w, 1);
    const idsAt = this.#address(ids, 4);
    const outAt = this.#address(out, 4);
    if (wAt === null || idsAt === null || outAt === null || w.shape[1] !== rowBytes) return false;
    const count = numel(ids.shape);
    if (numel(out.shape) !== count * k) return false;
    const buffer = this.arena.memory.buffer as unknown as ArrayBuffer;
    const index = new Int32Array(buffer, idsAt, count);
    const n = w.shape[0]!;
    for (let i = 0; i < count; i++) {
      const row = index[i]!;
      if (row < 0 || row >= n)
        throw new RangeError(`quantRows index ${row} is out of range for ${n} rows`);
      const values = decodeBlocks(info, new Uint8Array(buffer, wAt + row * rowBytes, rowBytes), k);
      new Float32Array(buffer, outAt + i * k * 4, k).set(values);
    }
    return true;
  }
}

/**
 * Quantize `x` as ggml quantizes activations for a weight type whose
 * `vec_dot_type` is `format`, into the bytes `q`, one `f32` scale per
 * {@link ACTIVATION_SPAN} values in `scales`, and the byte sum of each 16
 * values in `sums`. Returns `false`, leaving the outputs partly written, if
 * `x` holds an infinity or NaN.
 *
 * - `Q8_0` is ggml's `quantize_row_q8_0_ref`: per 32 values,
 *   `d = max|v| / 127` and `q = roundf(v * (1 / d))`, rounding half away from
 *   zero, with `d` stored as binary16 (the scale written here is that
 *   binary16 value, widened).
 * - `Q8_K` is ggml's `quantize_row_q8_K_ref`: per 256 values, `v_max` is the
 *   first value of largest magnitude, `iscale = -127 / v_max`,
 *   `q = min(127, nearest_int(iscale * v))` rounding half to even, and the
 *   scale `1 / iscale` in `f32`; a block of zeros has scale 0.
 *
 * Every step rounds to `f32` as ggml's C does.
 */
export function quantizeActivations(
  format: ActivationFormat,
  x: Float32Array,
  q: Int8Array,
  scales: Float32Array,
  sums: Int32Array,
): boolean {
  if (format === 'Q8_0') {
    if (!quantizeQ8_0(x, q, scales)) return false;
  } else if (!quantizeQ8_K(x, q, scales)) return false;
  for (let g = 0; g < sums.length; g++) {
    let sum = 0;
    for (let i = 16 * g; i < 16 * g + 16; i++) sum += q[i]!;
    sums[g] = sum;
  }
  return true;
}

const f32 = Math.fround;

function quantizeQ8_0(x: Float32Array, q: Int8Array, scales: Float32Array): boolean {
  for (let b = 0; b < scales.length; b++) {
    const base = b * 32;
    let amax = 0;
    for (let i = base; i < base + 32; i++) {
      const a = Math.abs(x[i]!);
      // Also false for NaN.
      if (!(a < Infinity)) return false;
      if (a > amax) amax = a;
    }
    const d = f32(amax / 127);
    const id = d === 0 ? 0 : f32(1 / d);
    scales[b] = fromF16Bits(toF16Bits(d));
    for (let i = base; i < base + 32; i++) {
      const v = f32(x[i]! * id);
      q[i] = v < 0 ? -Math.floor(0.5 - v) : Math.floor(v + 0.5);
    }
  }
  return true;
}

function quantizeQ8_K(x: Float32Array, q: Int8Array, scales: Float32Array): boolean {
  for (let b = 0; b < scales.length; b++) {
    const base = b * 256;
    let amax = 0;
    let max = 0;
    for (let i = base; i < base + 256; i++) {
      const a = Math.abs(x[i]!);
      if (!(a < Infinity)) return false;
      if (a > amax) {
        amax = a;
        max = x[i]!;
      }
    }
    if (amax === 0) {
      scales[b] = 0;
      q.fill(0, base, base + 256);
      continue;
    }
    const iscale = f32(-127 / max);
    for (let i = base; i < base + 256; i++) {
      // ggml's nearest_int: adding 1.5 * 2^23 in f32 rounds to an integer, ties to even.
      const v = f32(f32(iscale * x[i]!) + 12582912) - 12582912;
      q[i] = Math.min(127, v);
    }
    scales[b] = f32(1 / iscale);
  }
  return true;
}

/**
 * The `cpu-simd` device's provider, ranked below the reference CPU so
 * `'auto'` never picks it. Its device is made on first use.
 */
export function cpuSimdProvider(type = 'cpu-simd'): BackendProvider {
  let devices: CpuSimdBackend[] | null = null;
  const probe = () =>
    (devices ??= typeof WebAssembly === 'object' ? [new CpuSimdBackend(0, {}, type)] : []);
  return {
    type,
    priority: -5,
    probe: () => Promise.resolve(probe()),
    probeSync: probe,
  };
}
