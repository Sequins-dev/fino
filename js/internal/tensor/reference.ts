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
import { DTYPES, dtypeInfo, type DType } from 'internal:tensor/dtype';
import { forEachOffset, numel, offsetExtent } from 'internal:tensor/shape';
import {
  makeDevice,
  type BackendCaps,
  type BackendProvider,
  type Device,
  type DeviceBackend,
  type DeviceBuffer,
  type DeviceEvent,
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
const OPERATIONS: ReadonlySet<string> = new Set(['fill', 'copyStrided']);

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

  dispose(): void {
    for (const buffer of this.#buffers) buffer.release();
    this.#buffers.clear();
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
