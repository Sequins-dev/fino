/**
 * internal:tensor/array — realized device arrays, their storage, and their lifetime.
 *
 * A `DeviceArray` is memory a backend holds: what realizing a lazy tensor
 * produces, and what the executor passes between operations. It is not the
 * user-facing type; that is the lazy `Tensor` of `internal:tensor/tensor`.
 *
 * Device memory is invisible to the garbage collector: an eight-byte handle
 * can pin gigabytes it cannot see. Disposal is therefore explicit: the executor
 * and the tensor holding an array dispose it, and a finalizer is only a
 * backstop that counts what it reclaims so leaks are measurable. Arrays take
 * no part in `tidy` scopes, which track tensors, since the executor rather
 * than the caller decides how long an intermediate lives.
 *
 * Storage is reference-counted, because a view such as a contiguous reshape
 * shares it. Every handle holds exactly one reference, and every way a handle
 * ends (disposal or the finalizer) releases exactly that one, so
 * freeing an alias can never take memory from under another handle.
 *
 * @internal
 */
import { decode, elementAsNumber, encode, type HostValue } from 'internal:tensor/codec';
import { checkScalar, dtypeInfo, type DType, type HostArray } from 'internal:tensor/dtype';
import {
  checkShape,
  contiguousStrides,
  formatShape,
  numel,
  offsetExtent,
  resolveReshape,
} from 'internal:tensor/shape';
import { poolFor, type BufferPool, type Lease } from 'internal:tensor/pool';
import {
  formatDevice,
  requireDType,
  type Device,
  type DeviceBackend,
  type TensorDesc,
} from 'internal:tensor/backend';

/** A reference-counted device allocation behind one or more tensors. */
export class Storage {
  readonly backend: DeviceBackend;
  readonly lease: Lease;
  /** The bytes asked for; the pooled buffer behind them may be larger. */
  readonly byteLength: number;
  #pool: BufferPool;
  #references = 1;

  /** Take `bytes` from `backend`'s pool, holding one reference. */
  constructor(backend: DeviceBackend, bytes: number) {
    this.backend = backend;
    this.byteLength = bytes;
    this.#pool = poolFor(backend);
    this.lease = this.#pool.take(bytes, backend.defaultStream);
  }

  /** Live references; 0 once the buffer has gone back to the pool. */
  get references(): number {
    return this.#references;
  }

  /** Take another reference. */
  retain(): void {
    if (this.#references === 0)
      throw new Error('tensor storage was retained after it was released');
    this.#references++;
  }

  /** Drop one reference, returning the buffer to the pool at the last. */
  release(): void {
    if (this.#references === 0)
      throw new Error('tensor storage was released more often than retained');
    if (--this.#references > 0) return;
    this.#pool.give(this.lease, this.backend.defaultStream);
  }

  /**
   * Drop the one reference of a handle the collector reclaimed, and count
   * it as a leak. Exactly one: the storage may be shared, and freeing it
   * outright would pull it from under every other live handle.
   */
  releaseLeaked(): void {
    this.#pool.noteLeak();
    this.release();
  }
}

const finalizer = new FinalizationRegistry<Storage>((storage) => storage.releaseLeaked());

/** How a tensor's elements sit in its storage. */
export interface Layout {
  shape: readonly number[];
  strides: readonly number[];
  offset: number;
}

/** A handle on device memory holding elements of one dtype in a logical shape. */
export class DeviceArray {
  readonly dtype: DType;
  readonly shape: readonly number[];
  #storage: Storage;
  #strides: readonly number[];
  #offset: number;
  #disposed = false;

  /**
   * Wrap `storage`, taking over one reference to it that the caller holds.
   * Use the creation functions rather than this.
   */
  constructor(storage: Storage, dtype: DType, layout: Layout) {
    this.#storage = storage;
    this.dtype = dtype;
    this.shape = Object.freeze([...layout.shape]);
    this.#strides = Object.freeze([...layout.strides]);
    this.#offset = layout.offset;
    finalizer.register(this, storage, this);
  }

  /** The device the elements live on. */
  get device(): Device {
    return this.#storage.backend.device;
  }

  /** The backend serving {@link device}. */
  get backend(): DeviceBackend {
    return this.#storage.backend;
  }

  /** The number of elements. */
  get size(): number {
    return numel(this.shape);
  }

  /** The number of axes. */
  get rank(): number {
    return this.shape.length;
  }

  /** Whether {@link dispose} has run. */
  get disposed(): boolean {
    return this.#disposed;
  }

  /** Whether the elements are laid out row-major from the start of the storage view. */
  get isContiguous(): boolean {
    if (this.size === 0) return true;
    const expected = contiguousStrides(this.shape);
    return this.shape.every((size, axis) => size === 1 || this.#strides[axis] === expected[axis]);
  }

  /** Whether this handle holds the only reference to its storage, so no other handle can see a write. */
  get exclusive(): boolean {
    this.#check();
    return this.#storage.references === 1;
  }

  /**
   * Whether the elements fill the whole storage, row-major from its start:
   * each element has its own position and no position is left over. A
   * broadcast view, which reads one position for many elements, is not
   * dense, nor is a slice, a transpose, or a view at an offset.
   */
  get dense(): boolean {
    this.#check();
    return (
      this.#offset === 0 &&
      this.isContiguous &&
      this.size * dtypeInfo(this.dtype).bytes === this.#storage.byteLength
    );
  }

  /** The storage, for tests that need to see sharing. */
  get storage(): Storage {
    this.#check();
    return this.#storage;
  }

  /** The descriptor a backend operation receives for this tensor. */
  describe(): TensorDesc {
    this.#check();
    return {
      buffer: this.#storage.lease.buffer,
      dtype: this.dtype,
      shape: this.shape,
      strides: this.#strides,
      offset: this.#offset,
    };
  }

  /**
   * The same elements in `shape`, where one `-1` is inferred. A contiguous
   * tensor shares its storage and launches nothing; any other is copied first.
   */
  reshape(shape: readonly number[]): DeviceArray {
    this.#check();
    const resolved = resolveReshape(this.shape, shape);
    if (!this.isContiguous) {
      using copy = this.contiguous();
      return copy.reshape(resolved);
    }
    return this.#alias({
      shape: resolved,
      strides: contiguousStrides(resolved),
      offset: this.#offset,
    });
  }

  /**
   * Another handle on the same storage with `layout`, which must address
   * only elements inside it: the building block of movement operations,
   * which launches nothing.
   */
  view(layout: Layout): DeviceArray {
    this.#check();
    const capacity = Math.floor(this.#storage.byteLength / dtypeInfo(this.dtype).bytes);
    const shape = checkShape(layout.shape);
    if (layout.strides.length !== shape.length || !layout.strides.every(Number.isSafeInteger)) {
      throw new RangeError(
        `strides ${formatShape(layout.strides)} do not describe ${formatShape(shape)}`,
      );
    }
    const extent = offsetExtent(shape, layout.strides, layout.offset);
    if (extent !== null && (extent.min < 0 || extent.max >= capacity)) {
      throw new RangeError(
        `a view reaching elements ${extent.min} to ${extent.max} does not fit storage of ${capacity}`,
      );
    }
    return this.#alias({ shape, strides: layout.strides, offset: layout.offset });
  }

  /** A contiguous tensor with these elements: a new handle sharing storage when already contiguous. */
  contiguous(): DeviceArray {
    this.#check();
    if (this.isContiguous) {
      return this.#alias({
        shape: this.shape,
        strides: contiguousStrides(this.shape),
        offset: this.#offset,
      });
    }
    return this.clone();
  }

  /** A contiguous copy in new storage. */
  clone(): DeviceArray {
    this.#check();
    const out = empty(this.backend, this.shape, this.dtype);
    if (this.size > 0)
      this.backend.copyStrided(this.describe(), out.describe(), this.backend.defaultStream);
    return out;
  }

  /**
   * The elements as the dtype's host array, in row-major order. `f16` and
   * `bf16` come back as a converted `Float32Array`. This waits for the device.
   */
  async data(): Promise<HostArray> {
    return decode(this.dtype, await this.bytes());
  }

  /** The single element of a one-element tensor, as a number. */
  async item(): Promise<number> {
    this.#check();
    if (this.size !== 1) {
      throw new RangeError(
        `item() needs exactly one element, not shape ${formatShape(this.shape)}`,
      );
    }
    return elementAsNumber(await this.data(), 0);
  }

  /** The elements in their device storage form, row-major. This waits for the device. */
  async bytes(): Promise<Uint8Array<ArrayBuffer>> {
    this.#check();
    const out = new Uint8Array(this.size * dtypeInfo(this.dtype).bytes);
    if (out.byteLength === 0) return out;
    // A held handle keeps the storage alive across the wait, even if this
    // tensor is disposed or collected meanwhile.
    using source = this.contiguous();
    const width = dtypeInfo(this.dtype).bytes;
    await this.backend.read(
      source.#storage.lease.buffer,
      source.#offset * width,
      out,
      this.backend.defaultStream,
    );
    return out;
  }

  /** Release this handle's reference to its storage. Further use throws; disposing again does nothing. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    finalizer.unregister(this);
    this.#storage.release();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  toString(): string {
    const state = this.#disposed ? ', disposed' : '';
    return `DeviceArray(${formatShape(this.shape)} ${this.dtype}, ${formatDevice(this.device)}${state})`;
  }

  #alias(layout: Layout): DeviceArray {
    this.#storage.retain();
    return new DeviceArray(this.#storage, this.dtype, layout);
  }

  #check(): void {
    if (this.#disposed) {
      throw new Error(
        `tensor ${formatShape(this.shape)} ${this.dtype} was disposed and cannot be used`,
      );
    }
  }
}

/** A new contiguous tensor of `shape` and `dtype` whose elements are unspecified. */
export function empty(backend: DeviceBackend, shape: readonly number[], dtype: DType): DeviceArray {
  const checked = checkShape(shape);
  requireDType(backend, dtype);
  const storage = new Storage(backend, numel(checked) * dtypeInfo(dtype).bytes);
  return new DeviceArray(storage, dtype, {
    shape: checked,
    strides: contiguousStrides(checked),
    offset: 0,
  });
}

/** A new tensor holding `bytes`, which must be the dtype's storage form, row-major. */
export function fromBytes(
  backend: DeviceBackend,
  bytes: Uint8Array,
  shape: readonly number[],
  dtype: DType,
): DeviceArray {
  const out = empty(backend, shape, dtype);
  const expected = out.size * dtypeInfo(dtype).bytes;
  if (bytes.byteLength !== expected) {
    out.dispose();
    throw new RangeError(
      `${bytes.byteLength} bytes do not fill ${formatShape(shape)} ${dtype}, which takes ${expected}`,
    );
  }
  if (expected > 0) backend.write(out.storage.lease.buffer, 0, bytes, backend.defaultStream);
  return out;
}

/** A new tensor holding `values` in row-major order, each checked to fit `dtype`. */
export function fromValues(
  backend: DeviceBackend,
  values: ArrayLike<HostValue>,
  shape: readonly number[],
  dtype: DType,
): DeviceArray {
  const checked = checkShape(shape);
  if (values.length !== numel(checked)) {
    throw new RangeError(`${values.length} values do not fill ${formatShape(checked)}`);
  }
  return fromBytes(backend, encode(dtype, values), checked, dtype);
}

/** A new tensor of `shape` with every element `value`. */
export function full(
  backend: DeviceBackend,
  shape: readonly number[],
  value: number,
  dtype: DType,
): DeviceArray {
  checkScalar(dtype, value);
  const out = empty(backend, shape, dtype);
  if (out.size > 0) backend.fill(out.describe(), value, backend.defaultStream);
  return out;
}

/**
 * A new array of `shape` and `dtype`, filled by `run` unless it is empty.
 * If `run` throws, the array is disposed before the error propagates.
 */
export function produce(
  backend: DeviceBackend,
  shape: readonly number[],
  dtype: DType,
  run: (out: DeviceArray) => void,
): DeviceArray {
  const out = empty(backend, shape, dtype);
  if (out.size === 0) return out;
  try {
    run(out);
  } catch (error) {
    out.dispose();
    throw error;
  }
  return out;
}
