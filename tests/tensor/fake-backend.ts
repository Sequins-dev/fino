/**
 * A fake device backend that runs every operation inline and logs each call,
 * so tests can assert what a layer above the contract asked of a device and
 * in what order.
 */
import type {
  BackendCaps,
  BackendProvider,
  DeviceBackend,
  DeviceBuffer,
  DeviceEvent,
  ElementwiseOp,
  IndexMode,
  IndexPer,
  NormKind,
  Operand,
  ReduceOp,
  Stream,
  TensorDesc,
} from 'internal:tensor/backend';
import { makeDevice, type Device } from 'internal:tensor/backend';
import { DTYPES, type DType } from 'internal:tensor/dtype';

/** A fake allocation: plain bytes, named for the log. */
export interface FakeBuffer extends DeviceBuffer {
  readonly id: number;
  readonly bytes: Uint8Array;
  freed: boolean;
}

export class FakeBackend implements DeviceBackend {
  readonly device: Device;
  readonly caps: BackendCaps;
  readonly defaultStream: Stream = { id: 0 };
  /** Every call, as `name arg arg…`. */
  readonly log: string[] = [];
  disposed = false;
  #streams = 1;
  #events = 0;
  #buffers = 0;

  constructor(type = 'fake', index = 0, caps: Partial<BackendCaps> = {}) {
    this.device = makeDevice(type, index);
    this.caps = { class: 'kernel', dtypes: DTYPES, unifiedMemory: true, ...caps };
  }

  alloc(bytes: number, stream: Stream): FakeBuffer {
    const buffer = {
      id: ++this.#buffers,
      byteLength: bytes,
      bytes: new Uint8Array(bytes),
      freed: false,
    };
    this.log.push(`alloc b${buffer.id} ${bytes} s${stream.id}`);
    return buffer;
  }

  free(buffer: DeviceBuffer, stream: Stream): void {
    const fake = this.#own(buffer);
    fake.freed = true;
    this.log.push(`free b${fake.id} s${stream.id}`);
  }

  write(dst: DeviceBuffer, offset: number, src: Uint8Array, stream: Stream): void {
    this.#own(dst).bytes.set(src, offset);
    this.log.push(`write b${this.#own(dst).id} s${stream.id}`);
  }

  copy(
    dst: DeviceBuffer,
    dstOffset: number,
    src: DeviceBuffer,
    srcOffset: number,
    bytes: number,
    stream: Stream,
  ): void {
    const from = this.#own(src).bytes.subarray(srcOffset, srcOffset + bytes);
    this.#own(dst).bytes.set(from, dstOffset);
    this.log.push(`copy b${this.#own(dst).id} b${this.#own(src).id} s${stream.id}`);
  }

  read(src: DeviceBuffer, offset: number, dst: Uint8Array, stream: Stream): Promise<void> {
    dst.set(this.#own(src).bytes.subarray(offset, offset + dst.byteLength));
    this.log.push(`read b${this.#own(src).id} s${stream.id}`);
    return Promise.resolve();
  }

  createStream(): Stream {
    return { id: this.#streams++ };
  }

  createEvent(): DeviceEvent {
    return { id: ++this.#events };
  }

  record(event: DeviceEvent, stream: Stream): void {
    this.log.push(`record e${event.id} s${stream.id}`);
  }

  wait(stream: Stream, event: DeviceEvent): void {
    this.log.push(`wait s${stream.id} e${event.id}`);
  }

  sync(stream: Stream): Promise<void> {
    this.log.push(`sync s${stream.id}`);
    return Promise.resolve();
  }

  supportsOp(_op: string, _operands: readonly TensorDesc[]): boolean {
    return true;
  }

  fill(out: TensorDesc, value: number, stream: Stream): void {
    this.log.push(`fill b${this.#own(out.buffer).id} ${value} s${stream.id}`);
  }

  copyStrided(x: TensorDesc, out: TensorDesc, stream: Stream): void {
    this.log.push(
      `copyStrided b${this.#own(out.buffer).id} b${this.#own(x.buffer).id} s${stream.id}`,
    );
  }

  elementwise(
    op: ElementwiseOp,
    _inputs: readonly Operand[],
    out: TensorDesc,
    compute: DType,
    stream: Stream,
  ): void {
    this.log.push(`elementwise ${op} b${this.#own(out.buffer).id} ${compute} s${stream.id}`);
  }

  reduce(
    op: ReduceOp,
    x: TensorDesc,
    out: TensorDesc,
    axes: readonly number[],
    stream: Stream,
  ): void {
    this.log.push(
      `reduce ${op} b${this.#own(out.buffer).id} b${this.#own(x.buffer).id} [${axes.join(', ')}] s${stream.id}`,
    );
  }

  softmax(x: TensorDesc, out: TensorDesc, axis: number, log: boolean, stream: Stream): void {
    this.log.push(
      `${log ? 'logSoftmax' : 'softmax'} b${this.#own(out.buffer).id} b${this.#own(x.buffer).id} ${axis} s${stream.id}`,
    );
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
    const affine = [weight, bias].map((desc) => (desc ? `b${this.#own(desc.buffer).id}` : '-'));
    this.log.push(
      `normalize ${kind} b${this.#own(out.buffer).id} b${this.#own(x.buffer).id} ${affine.join(' ')} ${axis} ${epsilon} s${stream.id}`,
    );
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
    this.log.push(
      `indexAxis ${per} ${mode} b${this.#own(out.buffer).id} b${this.#own(src.buffer).id} b${this.#own(index.buffer).id} ${axis} s${stream.id}`,
    );
  }

  matmul(a: TensorDesc, b: TensorDesc, out: TensorDesc, stream: Stream): void {
    this.log.push(
      `matmul b${this.#own(out.buffer).id} b${this.#own(a.buffer).id} b${this.#own(b.buffer).id} s${stream.id}`,
    );
  }

  dispose(): void {
    this.disposed = true;
  }

  #own(buffer: DeviceBuffer): FakeBuffer {
    const fake = buffer as FakeBuffer;
    if (fake.freed) throw new Error(`buffer b${fake.id} was used after it was freed`);
    return fake;
  }
}

/** A provider of `count` fake devices, counting its probes. */
export function fakeProvider(
  type: string,
  priority: number,
  count: number,
  options: { sync?: boolean; async?: boolean; fail?: Error; caps?: Partial<BackendCaps> } = {},
): BackendProvider & { probes: number; devices: FakeBackend[] } {
  const devices = Array.from(
    { length: count },
    (_, index) => new FakeBackend(type, index, options.caps),
  );
  const discover = () => {
    provider.probes++;
    if (options.fail) throw options.fail;
    return devices;
  };
  const provider: BackendProvider & { probes: number; devices: FakeBackend[] } = {
    type,
    priority,
    probes: 0,
    devices,
    probe: async () => {
      // A real probe would wait on a driver; yield so concurrent callers overlap.
      await Promise.resolve();
      return discover();
    },
  };
  if (options.sync ?? true) provider.probeSync = discover;
  return provider;
}
