/**
 * An out-of-tree tensor backend, written against the public, experimental
 * `fino:tensor/backend` surface alone: no `internal:*` import. It implements
 * `DeviceBackend` by delegating every method to a `ReferenceBackend`, counts
 * the calls that reach it, and can declare fewer dtypes than the reference
 * holds. The tests load it in a Realm that blocks `internal:*`, as user code
 * is, so passing proves the public surface is enough to write one.
 */
import {
  ReferenceBackend,
  makeDevice,
  registerProvider,
  type BackendCaps,
  type DType,
  type Device,
  type DeviceBackend,
  type DeviceBuffer,
  type DeviceEvent,
  type ElementwiseOp,
  type IndexMode,
  type IndexPer,
  type NormKind,
  type Operand,
  type QuantKernels,
  type ReduceOp,
  type Stream,
  type TensorDesc,
} from 'fino:tensor/backend';

/** A device that computes through the reference implementation, one method at a time. */
export class DelegatingBackend implements DeviceBackend {
  readonly device: Device;
  readonly caps: BackendCaps;
  /** How many times each method was called. */
  readonly calls = new Map<string, number>();
  #inner = new ReferenceBackend();
  // An optional capability group passes through whole.
  readonly quant: QuantKernels = this.#inner.quant;

  constructor(type: string, dtypes?: readonly DType[]) {
    this.device = makeDevice(type, 0);
    const inner = this.#inner.caps;
    this.caps = Object.freeze({ ...inner, dtypes: Object.freeze([...(dtypes ?? inner.dtypes)]) });
  }

  get defaultStream(): Stream {
    return this.#inner.defaultStream;
  }

  #count(name: string): ReferenceBackend {
    this.calls.set(name, (this.calls.get(name) ?? 0) + 1);
    return this.#inner;
  }

  alloc(bytes: number, stream: Stream): DeviceBuffer {
    return this.#count('alloc').alloc(bytes, stream);
  }
  free(buffer: DeviceBuffer, stream: Stream): void {
    this.#count('free').free(buffer, stream);
  }
  write(dst: DeviceBuffer, offset: number, src: Uint8Array, stream: Stream): void {
    this.#count('write').write(dst, offset, src, stream);
  }
  copy(
    dst: DeviceBuffer,
    dstOffset: number,
    src: DeviceBuffer,
    srcOffset: number,
    bytes: number,
    stream: Stream,
  ): void {
    this.#count('copy').copy(dst, dstOffset, src, srcOffset, bytes, stream);
  }
  read(src: DeviceBuffer, offset: number, dst: Uint8Array, stream: Stream): Promise<void> {
    return this.#count('read').read(src, offset, dst, stream);
  }
  createStream(): Stream {
    return this.#count('createStream').createStream();
  }
  createEvent(): DeviceEvent {
    return this.#count('createEvent').createEvent();
  }
  record(event: DeviceEvent, stream: Stream): void {
    this.#count('record').record(event, stream);
  }
  wait(stream: Stream, event: DeviceEvent): void {
    this.#count('wait').wait(stream, event);
  }
  sync(stream: Stream): Promise<void> {
    return this.#count('sync').sync(stream);
  }
  supportsOp(op: string, operands: readonly TensorDesc[]): boolean {
    return (
      operands.every((operand) => this.caps.dtypes.includes(operand.dtype)) &&
      this.#count('supportsOp').supportsOp(op, operands)
    );
  }
  fill(out: TensorDesc, value: number, stream: Stream): void {
    this.#count('fill').fill(out, value, stream);
  }
  copyStrided(x: TensorDesc, out: TensorDesc, stream: Stream): void {
    this.#count('copyStrided').copyStrided(x, out, stream);
  }
  elementwise(
    op: ElementwiseOp,
    inputs: readonly Operand[],
    out: TensorDesc,
    compute: DType,
    stream: Stream,
  ): void {
    this.#count('elementwise').elementwise(op, inputs, out, compute, stream);
  }
  reduce(
    op: ReduceOp,
    x: TensorDesc,
    out: TensorDesc,
    axes: readonly number[],
    stream: Stream,
  ): void {
    this.#count('reduce').reduce(op, x, out, axes, stream);
  }
  softmax(x: TensorDesc, out: TensorDesc, axis: number, log: boolean, stream: Stream): void {
    this.#count('softmax').softmax(x, out, axis, log, stream);
  }
  normalize(
    kind: NormKind,
    x: TensorDesc,
    weight: TensorDesc | null,
    bias: TensorDesc | null,
    out: TensorDesc,
    axis: number,
    epsilon: number,
    stream: Stream,
  ): void {
    this.#count('normalize').normalize(kind, x, weight, bias, out, axis, epsilon, stream);
  }
  indexAxis(
    per: IndexPer,
    mode: IndexMode,
    src: TensorDesc,
    index: TensorDesc,
    out: TensorDesc,
    axis: number,
    stream: Stream,
  ): void {
    this.#count('indexAxis').indexAxis(per, mode, src, index, out, axis, stream);
  }
  matmul(a: TensorDesc, b: TensorDesc, out: TensorDesc, stream: Stream): void {
    this.#count('matmul').matmul(a, b, out, stream);
  }
  dispose(): void {
    this.#inner.dispose();
  }
}

/**
 * Register a {@link DelegatingBackend} of `type` through the public
 * registry, below the CPU's priority so `'auto'` is unaffected, and return it.
 */
export function registerDelegating(type: string, dtypes?: readonly DType[]): DelegatingBackend {
  const backend = new DelegatingBackend(type, dtypes);
  registerProvider({
    type,
    priority: -1,
    probe: () => Promise.resolve([backend]),
    probeSync: () => [backend],
  });
  return backend;
}
