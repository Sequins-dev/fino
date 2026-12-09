/**
 * internal:tensor/reference — the CPU reference backend.
 *
 * The numerical oracle every accelerated backend is compared against. It runs
 * each operation inline on host memory, so its streams and events are inert
 * and a programmer error such as an out-of-bounds descriptor throws at
 * dispatch, with the caller's stack. It favours being obviously right over
 * being fast.
 *
 * @internal
 */
import { encode } from 'internal:tensor/codec';
import {
  DTYPES,
  dtypeInfo,
  fromBf16Bits,
  fromF16Bits,
  isFloat,
  toBf16Bits,
  toF16Bits,
  type DType,
} from 'internal:tensor/dtype';
import {
  BINARY_OPS,
  COMPARE_OPS,
  INDEX_OPS,
  LINE_OPS,
  LOGICAL_OPS,
  REDUCE_OPS,
  UNARY_OPS,
  needsElements,
  reduceTypes,
  type BinaryOp,
  type CompareOp,
  type ElementwiseOp,
  type IndexMode,
  type IndexPer,
  type LogicalOp,
  type NormKind,
  type ReduceOp,
  type UnaryOp,
} from 'internal:tensor/ops';
import {
  applyBinary,
  applyCompare,
  applyLogical,
  applyUnary,
  convert,
  truth,
  wrap,
  type Element,
} from 'internal:tensor/scalar';
import {
  contiguousStrides,
  forEachOffset,
  formatShape,
  lineView,
  numel,
  offsetExtent,
  unravel,
} from 'internal:tensor/shape';
import {
  makeDevice,
  type BackendCaps,
  type BackendProvider,
  type Device,
  type DeviceBackend,
  type DeviceBuffer,
  type DeviceEvent,
  type Operand,
  type QuantKernels,
  type Stream,
  type TensorDesc,
} from 'internal:tensor/backend';
import { referenceQuantKernels } from 'internal:tensor/quant-reference';
import {
  referenceTransformerKernels,
  type TransformerKernels,
} from 'internal:tensor/attention-reference';

/** Host memory standing in for a device allocation. */
/**
 * Where a reference device keeps its buffers. The default gives each buffer
 * its own `ArrayBuffer`; a backend that extends the reference device can
 * place them in memory its native or Wasm code reads in place. Each view must
 * be zero filled and start at a multiple of 16 bytes.
 */
export interface ReferenceMemory {
  allocate(bytes: number): Uint8Array<ArrayBuffer>;
  release(memory: Uint8Array<ArrayBuffer>): void;
}

const HEAP_MEMORY: ReferenceMemory = Object.freeze({
  allocate: (bytes: number) => new Uint8Array(bytes),
  release: () => {},
});

class ReferenceBuffer implements DeviceBuffer {
  readonly byteLength: number;
  readonly #source: ReferenceMemory;
  #memory: Uint8Array<ArrayBuffer> | null;

  constructor(bytes: number, source: ReferenceMemory) {
    this.byteLength = bytes;
    this.#source = source;
    this.#memory = source.allocate(bytes);
  }

  get memory(): Uint8Array<ArrayBuffer> {
    if (this.#memory === null) throw new Error('a reference buffer was used after it was freed');
    return this.#memory;
  }

  release(): void {
    if (this.#memory === null) throw new Error('a reference buffer was freed twice');
    this.#source.release(this.#memory);
    this.#memory = null;
  }
}

type RawView = Uint8Array | Uint16Array | Uint32Array | BigUint64Array;

/** `memory` as unsigned integers of `dtype`'s width, for bit-exact moves. */
function rawElements(memory: Uint8Array<ArrayBuffer>, dtype: DType): RawView {
  const width = dtypeInfo(dtype).bytes;
  const length = Math.floor(memory.byteLength / width);
  switch (width) {
    case 1:
      return memory;
    case 2:
      return new Uint16Array(memory.buffer, memory.byteOffset, length);
    case 4:
      return new Uint32Array(memory.buffer, memory.byteOffset, length);
    default:
      return new BigUint64Array(memory.buffer, memory.byteOffset, length);
  }
}

/** The operations this backend implements. */
const OPERATIONS: ReadonlySet<string> = new Set([
  'fill',
  'copyStrided',
  ...UNARY_OPS,
  ...BINARY_OPS,
  ...COMPARE_OPS,
  ...LOGICAL_OPS,
  'where',
  'cast',
  ...REDUCE_OPS,
  ...LINE_OPS,
  ...Object.keys(INDEX_OPS),
  'matmul',
]);

/** The CPU reference backend. */
export class ReferenceBackend implements DeviceBackend {
  readonly device: Device;
  readonly caps: BackendCaps = Object.freeze({
    class: 'kernel',
    dtypes: DTYPES,
    unifiedMemory: true,
  });
  readonly defaultStream: Stream = Object.freeze({ id: 0 });
  #streams = 1;
  #events = 0;
  #buffers = new Set<ReferenceBuffer>();
  readonly #memory: ReferenceMemory;
  /** ggml block-quantized kernels: the oracle every accelerated one is checked against. */
  readonly referenceQuant: QuantKernels = referenceQuantKernels({
    gather: (desc) => this.#gather(desc, desc.shape, numel(desc.shape)),
    scatter: (desc, values) => this.#scatter(desc, values as unknown as readonly Element[]),
  });
  /** The oracle rotary-embedding and attention kernels. */
  readonly referenceTransformer: TransformerKernels = referenceTransformerKernels({
    gather: (desc) => this.#gather(desc, desc.shape, numel(desc.shape)).map(Number),
    scatter: (desc, values) => this.#scatter(desc, Array.from(values)),
  });
  /** Rotary embeddings and causal attention as single operations; a backend that extends this one may replace them. */
  readonly transformer: TransformerKernels = this.referenceTransformer;
  /** The quantized kernels in use; a backend that extends this one may replace them. */
  readonly quant: QuantKernels = this.referenceQuant;

  /**
   * A reference device numbered `index`. `type` names it differently for a
   * backend that extends this one, replacing some operations with a native
   * fast path and inheriting the rest; `memory` places its buffers.
   */
  constructor(index = 0, type = 'cpu', memory: ReferenceMemory = HEAP_MEMORY) {
    this.device = makeDevice(type, index);
    this.#memory = memory;
  }

  alloc(bytes: number, _stream: Stream): DeviceBuffer {
    if (!Number.isSafeInteger(bytes) || bytes < 0)
      throw new RangeError(`invalid allocation size ${bytes}`);
    const buffer = new ReferenceBuffer(bytes, this.#memory);
    this.#buffers.add(buffer);
    return buffer;
  }

  free(buffer: DeviceBuffer, _stream: Stream): void {
    const own = this.#own(buffer);
    own.release();
    this.#buffers.delete(own);
  }

  write(dst: DeviceBuffer, offset: number, src: Uint8Array, _stream: Stream): void {
    const memory = this.#own(dst).memory;
    checkRange(offset, src.byteLength, memory.byteLength);
    memory.set(src, offset);
  }

  copy(
    dst: DeviceBuffer,
    dstOffset: number,
    src: DeviceBuffer,
    srcOffset: number,
    bytes: number,
    _stream: Stream,
  ): void {
    const from = this.#own(src).memory;
    const to = this.#own(dst).memory;
    checkRange(srcOffset, bytes, from.byteLength);
    checkRange(dstOffset, bytes, to.byteLength);
    to.set(from.slice(srcOffset, srcOffset + bytes), dstOffset);
  }

  read(src: DeviceBuffer, offset: number, dst: Uint8Array, _stream: Stream): Promise<void> {
    const memory = this.#own(src).memory;
    checkRange(offset, dst.byteLength, memory.byteLength);
    dst.set(memory.subarray(offset, offset + dst.byteLength));
    return Promise.resolve();
  }

  createStream(): Stream {
    return Object.freeze({ id: this.#streams++ });
  }

  createEvent(): DeviceEvent {
    return Object.freeze({ id: ++this.#events });
  }

  record(_event: DeviceEvent, _stream: Stream): void {}

  wait(_stream: Stream, _event: DeviceEvent): void {}

  sync(_stream: Stream): Promise<void> {
    return Promise.resolve();
  }

  supportsOp(op: string, operands: readonly TensorDesc[]): boolean {
    return (
      OPERATIONS.has(op) && operands.every((operand) => this.caps.dtypes.includes(operand.dtype))
    );
  }

  fill(out: TensorDesc, value: number, _stream: Stream): void {
    const view = this.#view(out);
    const bits = rawElements(encode(out.dtype, [value]), out.dtype)[0]!;
    forEachOffset(out.shape, out.strides, out.offset, (_i, at) => {
      view[at] = bits as never;
    });
  }

  copyStrided(x: TensorDesc, out: TensorDesc, _stream: Stream): void {
    if (x.dtype !== out.dtype) throw new TypeError(`cannot copy ${x.dtype} into ${out.dtype}`);
    if (
      x.shape.length !== out.shape.length ||
      x.shape.some((size, axis) => size !== out.shape[axis])
    ) {
      throw new RangeError(`cannot copy [${x.shape.join(', ')}] into [${out.shape.join(', ')}]`);
    }
    const from = this.#view(x);
    const to = this.#view(out);
    const values: (number | bigint)[] = new Array(numel(x.shape));
    forEachOffset(x.shape, x.strides, x.offset, (i, at) => {
      values[i] = from[at]!;
    });
    forEachOffset(out.shape, out.strides, out.offset, (i, at) => {
      to[at] = values[i]! as never;
    });
  }

  copyAt(x: TensorDesc, starts: TensorDesc, out: TensorDesc, stream: Stream): void {
    const rank = out.shape.length;
    if (x.dtype !== out.dtype) throw new TypeError(`cannot copy ${x.dtype} into ${out.dtype}`);
    if (starts.dtype !== 'i32') throw new TypeError(`copyAt starts are i32, not ${starts.dtype}`);
    if (x.shape.length !== rank || x.shape.some((size, axis) => size > out.shape[axis]!)) {
      throw new RangeError(`cannot copy ${formatShape(x.shape)} into ${formatShape(out.shape)}`);
    }
    const at = this.#gather(starts, [rank], rank).map(Number);
    if (numel(x.shape) === 0) return;
    // The window is a view of out at the starts, so the copy itself is copyStrided's.
    let offset = out.offset;
    for (let axis = 0; axis < rank; axis++) {
      const start = at[axis]!;
      if (start < 0 || start > out.shape[axis]! - x.shape[axis]!) {
        throw new RangeError(
          `copyAt starts [${at.join(', ')}] are out of range for ${formatShape(x.shape)} in ${formatShape(out.shape)}`,
        );
      }
      offset += start * out.strides[axis]!;
    }
    this.copyStrided(x, { ...out, shape: x.shape, offset }, stream);
  }

  elementwise(
    op: ElementwiseOp,
    inputs: readonly Operand[],
    out: TensorDesc,
    compute: DType,
    _stream: Stream,
  ): void {
    const count = numel(out.shape);
    const columns = inputs.map((input) => this.#gather(input, out.shape, count));
    const kinds = inputs.map((input) => (typeof input === 'number' ? compute : input.dtype));
    // Operands in the compute dtype; the condition of `where` stays as it is.
    const at = (k: number, i: number): Element => {
      const value = columns[k]![i]!;
      if (typeof inputs[k] === 'number') return compute === 'i64' ? BigInt(value) : value;
      return convert(value, kinds[k]!, compute);
    };
    const results = new Array<Element>(count);
    for (let i = 0; i < count; i++)
      results[i] = this.#apply(op, compute, out.dtype, inputs.length, at, i, columns);
    this.#scatter(out, results);
  }

  reduce(
    op: ReduceOp,
    x: TensorDesc,
    out: TensorDesc,
    axes: readonly number[],
    _stream: Stream,
  ): void {
    const reduced = new Set(axes);
    const expected = x.shape.map((size, axis) => (reduced.has(axis) ? 1 : size));
    if (
      out.shape.length !== expected.length ||
      out.shape.some((size, axis) => size !== expected[axis])
    ) {
      throw new RangeError(
        `reducing ${formatShape(x.shape)} over ${formatShape(axes)} gives ${formatShape(expected)}, not ${formatShape(out.shape)}`,
      );
    }
    const types = reduceTypes(op, x.dtype);
    if (out.dtype !== types.out)
      throw new TypeError(`${op} of ${x.dtype} stores ${types.out}, not ${out.dtype}`);
    const extent = axes.reduce((product, axis) => product * x.shape[axis]!, 1);
    if (needsElements(op) && extent === 0 && numel(out.shape) > 0) {
      throw new RangeError(`${op} over an empty axis has no result`);
    }
    const values = this.#gather(x, x.shape, numel(x.shape));
    const accumulators = Array.from(
      { length: numel(out.shape) },
      () => new Accumulator(op, x.dtype),
    );
    const outStrides = contiguousStrides(out.shape);
    const reducedShape = axes.map((axis) => x.shape[axis]!);
    const reducedStrides = contiguousStrides(reducedShape);
    for (let i = 0; i < values.length; i++) {
      const coords = unravel(i, x.shape);
      let target = 0;
      let position = 0;
      for (let axis = 0; axis < coords.length; axis++) {
        if (!reduced.has(axis)) target += coords[axis]! * outStrides[axis]!;
      }
      axes.forEach((axis, k) => {
        position += coords[axis]! * reducedStrides[k]!;
      });
      accumulators[target]!.add(values[i]!, position);
    }
    this.#scatter(
      out,
      accumulators.map((accumulator) => accumulator.result(extent, out.dtype)),
    );
  }

  softmax(x: TensorDesc, out: TensorDesc, axis: number, log: boolean, _stream: Stream): void {
    this.#lines(log ? 'logSoftmax' : 'softmax', x, out, axis, (line) => {
      let peak = -Infinity;
      for (const value of line) {
        if (Number.isNaN(value)) return line.map(() => NaN);
        if (value > peak) peak = value;
      }
      const total = new CompensatedSum();
      for (const value of line) total.add(Math.exp(value - peak));
      const logTotal = Math.log(total.value);
      return line.map((value) =>
        log ? value - peak - logTotal : Math.exp(value - peak) / total.value,
      );
    });
  }

  normalize(
    kind: NormKind,
    x: TensorDesc,
    weight: TensorDesc | null,
    bias: TensorDesc | null,
    out: TensorDesc,
    axis: number,
    epsilon: number,
    _stream: Stream,
  ): void {
    if (kind !== 'layer' && kind !== 'rms') {
      throw new TypeError(`normalisation kind must be 'layer' or 'rms', not '${String(kind)}'`);
    }
    const extent = x.shape[axis] ?? 0;
    const affine = (desc: TensorDesc | null, name: string): number[] | null => {
      if (!desc) return null;
      if (desc.dtype !== x.dtype || desc.shape.length !== 1 || desc.shape[0] !== extent) {
        throw new RangeError(
          `the ${name} of a normalisation over ${extent} elements must be [${extent}] ${x.dtype}, not ${formatShape(desc.shape)} ${desc.dtype}`,
        );
      }
      return this.#gather(desc, desc.shape, extent).map(Number);
    };
    const scales = affine(weight, 'weight');
    const shifts = affine(bias, 'bias');
    this.#lines(kind === 'layer' ? 'layerNorm' : 'rmsNorm', x, out, axis, (line) => {
      let mean = 0;
      if (kind === 'layer') {
        const total = new CompensatedSum();
        for (const value of line) total.add(value);
        mean = total.value / line.length;
      }
      const squares = new CompensatedSum();
      for (const value of line) squares.add((value - mean) ** 2);
      const scale = 1 / Math.sqrt(squares.value / line.length + epsilon);
      return line.map((value, c) => {
        const scaled = (value - mean) * scale * (scales ? scales[c]! : 1);
        return shifts ? scaled + shifts[c]! : scaled;
      });
    });
  }

  indexAxis(
    per: IndexPer,
    mode: IndexMode,
    src: TensorDesc,
    index: TensorDesc,
    out: TensorDesc,
    axis: number,
    _stream: Stream,
  ): void {
    if (per !== 'slice' && per !== 'element') {
      throw new TypeError(`index per must be 'slice' or 'element', not '${String(per)}'`);
    }
    if (mode !== 'take' && mode !== 'accumulate' && mode !== 'put') {
      throw new TypeError(
        `index mode must be 'take', 'accumulate', or 'put', not '${String(mode)}'`,
      );
    }
    if (src.dtype !== out.dtype) throw new TypeError(`cannot index ${src.dtype} into ${out.dtype}`);
    if (index.dtype !== 'i32') throw new TypeError(`an index must be i32, not ${index.dtype}`);
    if (mode === 'accumulate' && src.dtype === 'bool') {
      throw new TypeError('cannot accumulate bool; cast it to a number type first');
    }
    const walked = mode === 'take' ? out : src;
    const indexed = mode === 'take' ? src : out;
    const rank = walked.shape.length;
    if (
      !Number.isInteger(axis) ||
      axis < 0 ||
      axis >= rank ||
      indexed.shape.length !== rank ||
      walked.shape.some((size, k) => k !== axis && size !== indexed.shape[k])
    ) {
      throw new RangeError(
        `cannot index ${formatShape(indexed.shape)} along axis ${axis} for ${formatShape(walked.shape)}`,
      );
    }
    const extent = walked.shape[axis]!;
    const axisSize = indexed.shape[axis]!;
    const indexShape = per === 'slice' ? [extent] : walked.shape;
    const positions = this.#gather(index, indexShape, numel(indexShape)).map((raw) => {
      const value = Number(raw);
      const resolved = value < 0 ? value + axisSize : value;
      if (resolved < 0 || resolved >= axisSize) {
        throw new RangeError(`index ${value} is out of range for an axis of ${axisSize}`);
      }
      return resolved;
    });

    const count = numel(walked.shape);
    const { inner } = lineView(walked.shape, [axis]);
    // The flat position in the indexed side that walked element `p` pairs
    // with: both sides are [outer, axis, inner] and differ only along axis.
    const target = (p: number): number => {
      const outer = Math.floor(p / (extent * inner));
      const along = Math.floor(p / inner) % extent;
      const chosen = positions[per === 'slice' ? along : p]!;
      return (outer * axisSize + chosen) * inner + (p % inner);
    };

    if (mode === 'put') {
      // Every index was checked above, so a bad one writes nothing. Only the
      // indexed elements are touched, and their bits are copied unchanged.
      const from = this.#view(src);
      const to = this.#view(out);
      const { strides, offset } = out;
      const rowMajor = contiguousStrides(out.shape);
      forEachOffset(src.shape, src.strides, src.offset, (p, at) => {
        let flat = target(p);
        let into = offset;
        for (let k = 0; k < rowMajor.length; k++) {
          const coord = Math.floor(flat / rowMajor[k]!);
          flat -= coord * rowMajor[k]!;
          into += coord * strides[k]!;
        }
        to[into] = from[at]! as never;
      });
      return;
    }
    if (mode === 'take') {
      const values = this.#gather(src, src.shape, numel(src.shape));
      const results = new Array<Element>(count);
      for (let p = 0; p < count; p++) results[p] = values[target(p)]!;
      this.#scatter(out, results);
      return;
    }
    const float = isFloat(out.dtype);
    const base = this.#gather(out, out.shape, numel(out.shape));
    const sums = base.map((value) => {
      if (!float) return BigInt(value);
      const sum = new CompensatedSum();
      sum.add(Number(value));
      return sum;
    });
    const values = this.#gather(src, src.shape, count);
    for (let p = 0; p < count; p++) {
      const at = target(p);
      const sum = sums[at]!;
      if (sum instanceof CompensatedSum) sum.add(Number(values[p]));
      else sums[at] = sum + BigInt(values[p]!);
    }
    this.#scatter(
      out,
      sums.map((sum) =>
        sum instanceof CompensatedSum ? convert(sum.value, 'f64', out.dtype) : wrap(sum, out.dtype),
      ),
    );
  }

  matmul(a: TensorDesc, b: TensorDesc, out: TensorDesc, _stream: Stream): void {
    if (a.dtype !== b.dtype || a.dtype !== out.dtype) {
      throw new TypeError(
        `matmul operands must share a dtype, not ${a.dtype}, ${b.dtype}, and ${out.dtype}`,
      );
    }
    if (a.dtype === 'bool') throw new TypeError('matmul is not defined for bool; cast it first');
    const rank = out.shape.length;
    const batch = out.shape.slice(0, -2);
    const [m, k, n] = [a.shape[rank - 2]!, a.shape[rank - 1]!, b.shape[rank - 1]!];
    const fits = (shape: readonly number[], rows: number, columns: number) =>
      shape.length === rank &&
      shape[rank - 2] === rows &&
      shape[rank - 1] === columns &&
      batch.every((size, axis) => shape[axis] === size);
    if (rank < 2 || !fits(a.shape, m, k) || !fits(b.shape, k, n) || !fits(out.shape, m, n)) {
      throw new RangeError(
        `matmul cannot take ${formatShape(a.shape)} by ${formatShape(b.shape)} into ${formatShape(out.shape)}`,
      );
    }
    const left = this.#gather(a, a.shape, numel(a.shape));
    const right = this.#gather(b, b.shape, numel(b.shape));
    const float = isFloat(out.dtype);
    const results = new Array<Element>(numel(out.shape));
    for (let group = 0; group < numel(batch); group++) {
      for (let i = 0; i < m; i++) {
        for (let j = 0; j < n; j++) {
          const at = (group * m + i) * n + j;
          if (float) {
            const sum = new CompensatedSum();
            for (let p = 0; p < k; p++) {
              sum.add(
                Number(left[(group * m + i) * k + p]) * Number(right[(group * k + p) * n + j]),
              );
            }
            results[at] = convert(sum.value, 'f64', out.dtype);
          } else {
            let sum = 0n;
            for (let p = 0; p < k; p++) {
              sum +=
                BigInt(left[(group * m + i) * k + p]!) * BigInt(right[(group * k + p) * n + j]!);
            }
            results[at] = wrap(sum, out.dtype);
          }
        }
      }
    }
    this.#scatter(out, results);
  }

  dispose(): void {
    for (const buffer of this.#buffers) buffer.release();
    this.#buffers.clear();
  }
  /** Equivalent to `dispose()`, for `using`. Repeated disposal is harmless. */
  [Symbol.dispose](): void {
    this.dispose();
  }
  /** Equivalent to `dispose()`, for `await using`. Repeated disposal is harmless. */
  async [Symbol.asyncDispose](): Promise<void> {
    this.dispose();
  }

  /**
   * An operand's elements in `shape`'s row-major order: a tensor's read from
   * its view, which must have exactly `shape`, or a scalar repeated.
   */
  #gather(input: Operand, shape: readonly number[], count: number): Element[] {
    if (typeof input === 'number') return new Array<Element>(count).fill(input);
    if (
      input.shape.length !== shape.length ||
      input.shape.some((size, axis) => size !== shape[axis])
    ) {
      throw new RangeError(
        `an operand of ${formatShape(input.shape)} does not have the shape ${formatShape(shape)}`,
      );
    }
    this.#view(input);
    const read = reader(this.#own(input.buffer).memory, input.dtype);
    const values = new Array<Element>(count);
    forEachOffset(input.shape, input.strides, input.offset, (i, at) => {
      values[i] = read(at);
    });
    return values;
  }

  /**
   * Run `each` over every line of float `x` along `axis`, in `f64`, and store
   * its results in `out`, rounding each once.
   */
  #lines(
    op: string,
    x: TensorDesc,
    out: TensorDesc,
    axis: number,
    each: (line: number[]) => number[],
  ): void {
    if (!isFloat(x.dtype)) throw new TypeError(`${op} needs a float tensor, not ${x.dtype}`);
    if (
      out.dtype !== x.dtype ||
      out.shape.length !== x.shape.length ||
      out.shape.some((size, k) => size !== x.shape[k])
    ) {
      throw new RangeError(
        `${op} of ${formatShape(x.shape)} ${x.dtype} cannot store into ${formatShape(out.shape)} ${out.dtype}`,
      );
    }
    if (!Number.isInteger(axis) || axis < 0 || axis >= x.shape.length) {
      throw new RangeError(`axis ${axis} is out of range for ${formatShape(x.shape)}`);
    }
    const count = numel(x.shape);
    const values = this.#gather(x, x.shape, count).map(Number);
    const { outer, extent, inner } = lineView(x.shape, [axis]);
    const results = new Array<Element>(count);
    const line = new Array<number>(extent);
    for (let o = 0; o < outer; o++) {
      for (let i = 0; i < inner; i++) {
        const base = o * extent * inner + i;
        for (let c = 0; c < extent; c++) line[c] = values[base + c * inner]!;
        const computed = each(line);
        for (let c = 0; c < extent; c++) {
          results[base + c * inner] = convert(computed[c]!, 'f64', out.dtype);
        }
      }
    }
    this.#scatter(out, results);
  }

  /** Store `values`, already in `out`'s dtype, in row-major order. */
  #scatter(out: TensorDesc, values: readonly Element[]): void {
    this.#view(out);
    const write = writer(this.#own(out.buffer).memory, out.dtype);
    forEachOffset(out.shape, out.strides, out.offset, (i, at) => write(at, values[i]!));
  }

  #apply(
    op: ElementwiseOp,
    compute: DType,
    out: DType,
    arity: number,
    at: (k: number, i: number) => Element,
    i: number,
    columns: readonly Element[][],
  ): Element {
    if (op === 'cast') {
      if (compute !== out)
        throw new TypeError(`a cast to ${out} computes in ${out}, not ${compute}`);
      return at(0, i);
    }
    if (op === 'where') {
      const chosen = truth(columns[0]![i]!) ? at(1, i) : at(2, i);
      return convert(chosen, compute, out);
    }
    if ((LOGICAL_OPS as readonly string[]).includes(op)) {
      const operands = Array.from({ length: arity }, (_, k) => at(k, i));
      return applyLogical(op as LogicalOp, operands);
    }
    if ((COMPARE_OPS as readonly string[]).includes(op)) {
      return applyCompare(op as CompareOp, at(0, i), at(1, i));
    }
    if ((UNARY_OPS as readonly string[]).includes(op)) {
      return convert(applyUnary(op as UnaryOp, compute, at(0, i)), compute, out);
    }
    if ((BINARY_OPS as readonly string[]).includes(op)) {
      return convert(applyBinary(op as BinaryOp, compute, at(0, i), at(1, i)), compute, out);
    }
    throw new TypeError(`the reference backend has no elementwise operation '${op}'`);
  }

  /**
   * @internal The whole buffer `desc` addresses, as its float dtype's typed
   * array, after checking the view stays inside it. For a backend that
   * extends this one to hand storage to native code.
   */
  floatElements(desc: TensorDesc): Float32Array | Float64Array {
    if (desc.dtype !== 'f32' && desc.dtype !== 'f64') {
      throw new TypeError(`floatElements takes f32 or f64, not ${desc.dtype}`);
    }
    this.#view(desc);
    const memory = this.#own(desc.buffer).memory;
    const { buffer, byteOffset, byteLength } = memory;
    return desc.dtype === 'f32'
      ? new Float32Array(buffer, byteOffset, Math.floor(byteLength / 4))
      : new Float64Array(buffer, byteOffset, Math.floor(byteLength / 8));
  }

  /**
   * The bytes of a buffer this device allocated, after checking `desc` stays
   * inside it. For a backend that extends this one to hand storage to native
   * or Wasm code.
   */
  bytesOf(desc: TensorDesc): Uint8Array<ArrayBuffer> {
    this.#view(desc);
    return this.#own(desc.buffer).memory;
  }

  /** The raw elements `desc` addresses, after checking it stays inside its buffer. */
  #view(desc: TensorDesc): RawView {
    const buffer = this.#own(desc.buffer);
    const view = rawElements(buffer.memory, desc.dtype);
    if (desc.strides.length !== desc.shape.length) {
      throw new RangeError(
        `${desc.strides.length} strides do not describe rank ${desc.shape.length}`,
      );
    }
    const extent = offsetExtent(desc.shape, desc.strides, desc.offset);
    if (extent !== null && (extent.min < 0 || extent.max >= view.length)) {
      throw new RangeError(
        `a ${desc.dtype} view reaching elements ${extent.min} to ${extent.max} does not fit a buffer of ${view.length}`,
      );
    }
    return view;
  }

  #own(buffer: DeviceBuffer): ReferenceBuffer {
    if (!(buffer instanceof ReferenceBuffer) || !this.#buffers.has(buffer)) {
      throw new Error('this buffer does not belong to this reference backend, or was freed');
    }
    return buffer;
  }
}

function checkRange(offset: number, bytes: number, capacity: number): void {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(bytes) ||
    bytes < 0 ||
    offset + bytes > capacity
  ) {
    throw new RangeError(
      `bytes ${offset} to ${offset + bytes} are outside a buffer of ${capacity}`,
    );
  }
}

/** Provides the single reference CPU device, which is always available. */
export function referenceProvider(): BackendProvider {
  let backend: ReferenceBackend | null = null;
  const devices = () => [(backend ??= new ReferenceBackend())];
  return {
    type: 'cpu',
    priority: 0,
    probe: () => Promise.resolve(devices()),
    probeSync: devices,
  };
}

/** Reads the element at an element offset of `memory` as `dtype`. */
function reader(memory: Uint8Array<ArrayBuffer>, dtype: DType): (at: number) => Element {
  const { buffer } = memory;
  const length = (width: number) => Math.floor(memory.byteLength / width);
  switch (dtype) {
    case 'f64': {
      const view = new Float64Array(buffer, memory.byteOffset, length(8));
      return (at) => view[at]!;
    }
    case 'f32': {
      const view = new Float32Array(buffer, memory.byteOffset, length(4));
      return (at) => view[at]!;
    }
    case 'f16':
    case 'bf16': {
      const view = new Uint16Array(buffer, memory.byteOffset, length(2));
      const decode = dtype === 'f16' ? fromF16Bits : fromBf16Bits;
      return (at) => decode(view[at]!);
    }
    case 'i64': {
      const view = new BigInt64Array(buffer, memory.byteOffset, length(8));
      return (at) => view[at]!;
    }
    case 'i32': {
      const view = new Int32Array(buffer, memory.byteOffset, length(4));
      return (at) => view[at]!;
    }
    case 'u8':
    case 'bool':
      return (at) => memory[at]!;
  }
}

/** Writes an element already in `dtype`'s domain at an element offset of `memory`. */
function writer(
  memory: Uint8Array<ArrayBuffer>,
  dtype: DType,
): (at: number, value: Element) => void {
  const { buffer } = memory;
  const length = (width: number) => Math.floor(memory.byteLength / width);
  switch (dtype) {
    case 'f64': {
      const view = new Float64Array(buffer, memory.byteOffset, length(8));
      return (at, value) => void (view[at] = Number(value));
    }
    case 'f32': {
      const view = new Float32Array(buffer, memory.byteOffset, length(4));
      return (at, value) => void (view[at] = Number(value));
    }
    case 'f16':
    case 'bf16': {
      const view = new Uint16Array(buffer, memory.byteOffset, length(2));
      const encode = dtype === 'f16' ? toF16Bits : toBf16Bits;
      return (at, value) => void (view[at] = encode(Number(value)));
    }
    case 'i64': {
      const view = new BigInt64Array(buffer, memory.byteOffset, length(8));
      return (at, value) => void (view[at] = BigInt(value));
    }
    case 'i32': {
      const view = new Int32Array(buffer, memory.byteOffset, length(4));
      return (at, value) => void (view[at] = Number(value));
    }
    case 'u8':
    case 'bool':
      return (at, value) => void (memory[at] = Number(value));
  }
}

/**
 * A float sum in `f64` with Neumaier's compensation, which keeps the error of
 * a long sum near one rounding however the magnitudes are ordered.
 */
class CompensatedSum {
  #sum = 0;
  #compensation = 0;

  add(value: number): void {
    const total = this.#sum + value;
    if (Math.abs(this.#sum) >= Math.abs(value)) this.#compensation += this.#sum - total + value;
    else this.#compensation += value - total + this.#sum;
    this.#sum = total;
  }

  get value(): number {
    // Once the sum is infinite or NaN it stays so, and its compensation is a
    // meaningless inf - inf; the sum alone is the answer.
    return Number.isFinite(this.#sum) ? this.#sum + this.#compensation : this.#sum;
  }
}

/**
 * One output element of a reduction.
 *
 * Float sums accumulate in `f64` with Neumaier's compensation; integer sums
 * and products accumulate exactly, wrapped to 64 bits, which agrees with
 * wrapping to any narrower width at the end.
 */
class Accumulator {
  #op: ReduceOp;
  #dtype: DType;
  #float: boolean;
  #sum = new CompensatedSum();
  #integer = 0n;
  #product = 1;
  #best: Element | null = null;
  #index = -1;
  #flag: boolean;
  #nan = false;

  constructor(op: ReduceOp, dtype: DType) {
    this.#op = op;
    this.#dtype = dtype;
    this.#float = isFloat(dtype);
    this.#flag = op === 'all';
    if (op === 'prod') this.#integer = 1n;
  }

  add(value: Element, position: number): void {
    switch (this.#op) {
      case 'sum':
      case 'mean':
        if (this.#float || this.#op === 'mean') this.#sum.add(Number(value));
        else this.#integer = BigInt.asIntN(64, this.#integer + BigInt(value));
        return;
      case 'prod':
        if (this.#float) this.#product *= Number(value);
        else this.#integer = BigInt.asIntN(64, this.#integer * BigInt(value));
        return;
      case 'any':
        this.#flag ||= truth(value);
        return;
      case 'all':
        this.#flag &&= truth(value);
        return;
      case 'max':
      case 'argmax':
        this.#extreme(value, position, (a, b) => a > b);
        return;
      case 'min':
      case 'argmin':
        this.#extreme(value, position, (a, b) => a < b);
        return;
    }
  }

  result(count: number, out: DType): Element {
    switch (this.#op) {
      case 'sum':
        return this.#float ? convert(this.#sum.value, 'f64', out) : wrap(this.#integer, out);
      case 'mean':
        return convert(this.#sum.value / count, 'f64', out);
      case 'prod':
        return this.#float ? convert(this.#product, 'f64', out) : wrap(this.#integer, out);
      case 'any':
      case 'all':
        return this.#flag ? 1 : 0;
      case 'max':
      case 'min':
        return convert(this.#best!, this.#dtype, out);
      case 'argmax':
      case 'argmin':
        return this.#index;
    }
  }

  /** Keep the first winner; the first NaN wins outright and stays. */
  #extreme(value: Element, position: number, better: (a: Element, b: Element) => boolean): void {
    if (this.#nan) return;
    if (typeof value === 'number' && Number.isNaN(value)) {
      this.#nan = true;
      this.#best = value;
      this.#index = position;
      return;
    }
    if (this.#best === null || better(value, this.#best)) {
      this.#best = value;
      this.#index = position;
    }
  }
}
