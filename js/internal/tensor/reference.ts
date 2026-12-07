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
  LINE_OPS,
  LOGICAL_OPS,
  REDUCE_OPS,
  UNARY_OPS,
  needsElements,
  reduceTypes,
  type BinaryOp,
  type CompareOp,
  type ElementwiseOp,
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
  type Stream,
  type TensorDesc,
} from 'internal:tensor/backend';

/** Host memory standing in for a device allocation. */
class ReferenceBuffer implements DeviceBuffer {
  readonly byteLength: number;
  #memory: Uint8Array<ArrayBuffer> | null;

  constructor(bytes: number) {
    this.byteLength = bytes;
    this.#memory = new Uint8Array(bytes);
  }

  get memory(): Uint8Array<ArrayBuffer> {
    if (this.#memory === null) throw new Error('a reference buffer was used after it was freed');
    return this.#memory;
  }

  release(): void {
    if (this.#memory === null) throw new Error('a reference buffer was freed twice');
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
      return new Uint16Array(memory.buffer, 0, length);
    case 4:
      return new Uint32Array(memory.buffer, 0, length);
    default:
      return new BigUint64Array(memory.buffer, 0, length);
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

  constructor(index = 0) {
    this.device = makeDevice('cpu', index);
  }

  alloc(bytes: number, _stream: Stream): DeviceBuffer {
    if (!Number.isSafeInteger(bytes) || bytes < 0)
      throw new RangeError(`invalid allocation size ${bytes}`);
    const buffer = new ReferenceBuffer(bytes);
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

  dispose(): void {
    for (const buffer of this.#buffers) buffer.release();
    this.#buffers.clear();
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
      const view = new Float64Array(buffer, 0, length(8));
      return (at) => view[at]!;
    }
    case 'f32': {
      const view = new Float32Array(buffer, 0, length(4));
      return (at) => view[at]!;
    }
    case 'f16':
    case 'bf16': {
      const view = new Uint16Array(buffer, 0, length(2));
      const decode = dtype === 'f16' ? fromF16Bits : fromBf16Bits;
      return (at) => decode(view[at]!);
    }
    case 'i64': {
      const view = new BigInt64Array(buffer, 0, length(8));
      return (at) => view[at]!;
    }
    case 'i32': {
      const view = new Int32Array(buffer, 0, length(4));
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
      const view = new Float64Array(buffer, 0, length(8));
      return (at, value) => void (view[at] = Number(value));
    }
    case 'f32': {
      const view = new Float32Array(buffer, 0, length(4));
      return (at, value) => void (view[at] = Number(value));
    }
    case 'f16':
    case 'bf16': {
      const view = new Uint16Array(buffer, 0, length(2));
      const encode = dtype === 'f16' ? toF16Bits : toBf16Bits;
      return (at, value) => void (view[at] = encode(Number(value)));
    }
    case 'i64': {
      const view = new BigInt64Array(buffer, 0, length(8));
      return (at, value) => void (view[at] = BigInt(value));
    }
    case 'i32': {
      const view = new Int32Array(buffer, 0, length(4));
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
