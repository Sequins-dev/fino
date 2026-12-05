/**
 * Metal device, shared-buffer, pipeline, and queue ownership, built on
 * `internal:objc` and FFI.
 *
 * Each wrapper owns one native reference and supports idempotent disposal.
 * Closing a device prevents new allocations; existing buffers remain valid.
 * Each zero-copy view owns another buffer reference, released by Pointer.view
 * when V8 releases its backing store. Closing a buffer prevents new views but
 * leaves existing views usable. Dispose wrappers explicitly; view reclamation
 * follows V8 backing-store lifetime and can be delayed until GC.
 *
 * Shared storage does not synchronize CPU and GPU access. A queue submission
 * resolves only after the GPU has finished every dispatch in it; touch the
 * bytes of buffers it writes only after that. Views are ordinary ArrayBuffers,
 * not SharedArrayBuffers: this does not expose concurrent cross-Realm shared
 * memory. Native wrappers belong to one Realm.
 *
 * References:
 * - [Metal buffers](https://developer.apple.com/documentation/metal/buffers)
 * - [Shared storage synchronization](https://developer.apple.com/documentation/metal/mtlstoragemode/shared)
 *
 * @internal
 */
import { Pointer } from 'fino:ffi';
import type { ObjectHandle } from 'internal:objc';
import { nativeMemoryApi } from './native.ts';

/** Immutable device properties used to choose storage and allocation sizes. */
export interface MetalDeviceInfo {
  readonly name: string;
  readonly unifiedMemory: boolean;
  readonly maxBufferLength: number;
}

/** Owned native compilation result; metadata is pipeline-specific. */
export interface CompiledMetalPipeline {
  readonly pointer: ObjectHandle;
  readonly threadExecutionWidth: number;
  readonly maxThreadsPerThreadgroup: number;
  close(): void;
}

/** Three-dimensional launch extent, each a positive integer. */
export type MetalSize = readonly [number, number, number];

/**
 * One validated dispatch with borrowed native handles. Buffers bind at indices
 * `0..n-1` and inline `bytes`, when present, at index `n`.
 */
export interface NativeDispatch {
  readonly pipeline: ObjectHandle;
  readonly buffers: readonly { readonly buffer: ObjectHandle; readonly offset: number }[];
  readonly bytes: Uint8Array | null;
  readonly threadgroups: MetalSize;
  readonly threadsPerThreadgroup: MetalSize;
}

/**
 * Native operations used by the ownership layer, injectable for lifecycle tests.
 * Create methods return owned references or null; contents returns a borrowed
 * pointer valid while its buffer lives. A native buffer or queue keeps its
 * device alive. `submit` encodes synchronously before its first await, keeps
 * referenced objects alive until the GPU finishes, and rejects on GPU failure.
 */
export interface MetalMemoryApi {
  compile(device: ObjectHandle, source: string, entry: string): Promise<CompiledMetalPipeline>;
  createDevice(): ObjectHandle | null;
  info(device: ObjectHandle): MetalDeviceInfo;
  createBuffer(device: ObjectHandle, byteLength: number): ObjectHandle | null;
  createQueue(device: ObjectHandle): ObjectHandle | null;
  submit(queue: ObjectHandle, dispatches: readonly NativeDispatch[]): Promise<void>;
  contents(buffer: ObjectHandle): ArrayBuffer | null;
  retain(object: ObjectHandle): ObjectHandle;
  release(object: ObjectHandle): void;
}

/** A buffer binding: the whole buffer, or the buffer starting at a byte offset. */
export type MetalBinding = MetalBuffer | { readonly buffer: MetalBuffer; readonly offset: number };

/**
 * One kernel launch. `threadgroups` counts groups in the grid, not threads, and
 * the product of `threadsPerThreadgroup` may not exceed the pipeline's limit.
 * Inline `bytes` are copied at submission and limited to 4 KiB.
 */
export interface MetalDispatch {
  readonly pipeline: MetalPipeline;
  readonly buffers?: readonly MetalBinding[];
  readonly bytes?: ArrayBuffer | ArrayBufferView | null;
  readonly threadgroups: MetalSize;
  readonly threadsPerThreadgroup: MetalSize;
}

/** Metal's documented limit for `setBytes:length:atIndex:`. */
const MAX_INLINE_BYTES = 4096;

// Module-private native handle accessors, assigned by each class's static block.
let pipelineHandle: (pipeline: MetalPipeline) => ObjectHandle | null;
let bufferHandle: (buffer: MetalBuffer) => ObjectHandle | null;

/**
 * Open the default device, or return null on unsupported platforms/no device.
 * Unexpected framework and metadata errors propagate after releasing owned state.
 * The optional adapter implements the same native ownership contract for tests.
 */
export function openDevice(api: MetalMemoryApi | null = nativeMemoryApi()): MetalDevice | null {
  if (!api) return null;
  const handle = api.createDevice();
  if (!handle) return null;
  try {
    return new MetalDevice(api, handle, Object.freeze({ ...api.info(handle) }));
  } catch (error) {
    api.release(handle);
    throw error;
  }
}

/** Device owner. Construct through {@link openDevice}. */
class MetalDevice {
  #api: MetalMemoryApi;
  #handle: ObjectHandle | null;
  readonly info: MetalDeviceInfo;
  constructor(api: MetalMemoryApi, handle: ObjectHandle, info: MetalDeviceInfo) {
    this.#api = api;
    this.#handle = handle;
    this.info = info;
  }

  /**
   * Compile MSL 3.0 with fast math disabled, without blocking the Realm loop.
   * Closing this device while compilation is pending discards the resulting
   * pipeline and rejects after native completion; it does not cancel Metal work.
   */
  async compile(source: string, entry: string): Promise<MetalPipeline> {
    if (!this.#handle) throw new Error('Metal device is closed');
    if (typeof source !== 'string' || typeof entry !== 'string' || !entry || entry.includes('\0')) {
      throw new TypeError(
        'Metal compilation requires source text and a non-empty entry name without NUL',
      );
    }
    const result = await this.#api.compile(this.#handle, source, entry);
    if (!this.#handle) {
      result.close();
      throw new Error('Metal device closed during compilation');
    }
    return new MetalPipeline(result, entry);
  }

  /** Allocate shared storage. Zero logical bytes use a one-byte native allocation. */
  allocate(byteLength: number): MetalBuffer {
    if (!this.#handle) throw new Error('Metal device is closed');
    if (
      !Number.isSafeInteger(byteLength) ||
      byteLength < 0 ||
      byteLength > this.info.maxBufferLength
    ) {
      throw new RangeError(
        'Metal buffer length must be a non-negative safe integer within the device limit',
      );
    }
    const handle = this.#api.createBuffer(this.#handle, Math.max(1, byteLength));
    if (!handle) throw new Error(`Metal buffer allocation failed for ${byteLength} bytes`);
    return new MetalBuffer(this.#api, handle, byteLength);
  }

  /** Create a command queue that submits work to this device. */
  createQueue(): MetalQueue {
    if (!this.#handle) throw new Error('Metal device is closed');
    const handle = this.#api.createQueue(this.#handle);
    if (!handle) throw new Error('Metal command queue creation failed');
    return new MetalQueue(this.#api, handle);
  }

  /** Release this device reference once; buffers and queues retain their native device. */
  close(): void {
    const handle = this.#handle;
    this.#handle = null;
    if (handle) this.#api.release(handle);
  }
  /** Dispose this device owner. */
  [Symbol.dispose](): void {
    this.close();
  }
}

/** Shared allocation owner. Obtain through {@link MetalDevice.allocate}. */
class MetalBuffer {
  static {
    bufferHandle = (buffer) => buffer.#handle;
  }
  #api: MetalMemoryApi;
  #handle: ObjectHandle | null;
  readonly byteLength: number;
  constructor(api: MetalMemoryApi, handle: ObjectHandle, byteLength: number) {
    this.#api = api;
    this.#handle = handle;
    this.byteLength = byteLength;
  }

  /**
   * Alias the allocation without copying. Each returned view has an independent
   * lifetime; closing the wrapper does not invalidate it. An empty view owns no
   * native reference. Ordinary structured cloning copies the bytes.
   */
  view(): ArrayBuffer {
    if (!this.#handle) throw new Error('Metal buffer is closed');
    if (this.byteLength === 0) return new ArrayBuffer(0);
    const api = this.#api;
    const contents = api.contents(this.#handle);
    if (contents == null) throw new Error('Metal buffer contents are unavailable');
    const owned = api.retain(this.#handle);
    try {
      return Pointer.view(contents, this.byteLength, { onRelease: () => api.release(owned) });
    } catch (error) {
      api.release(owned);
      throw error;
    }
  }

  /** Release the wrapper's reference once; existing views keep their own references. */
  close(): void {
    const handle = this.#handle;
    this.#handle = null;
    if (handle) this.#api.release(handle);
  }
  /** Dispose this buffer owner. */
  [Symbol.dispose](): void {
    this.close();
  }
}

/** Owned compiled pipeline. Obtain from the device that will submit it. */
class MetalPipeline {
  static {
    pipelineHandle = (pipeline) => pipeline.#owned?.pointer ?? null;
  }
  #owned: CompiledMetalPipeline | null;
  readonly entry: string;
  readonly threadExecutionWidth: number;
  readonly maxThreadsPerThreadgroup: number;
  constructor(owned: CompiledMetalPipeline, entry: string) {
    this.#owned = owned;
    this.entry = entry;
    this.threadExecutionWidth = owned.threadExecutionWidth;
    this.maxThreadsPerThreadgroup = owned.maxThreadsPerThreadgroup;
  }
  /** Release once; submitted work keeps its own native reference until it completes. */
  close(): void {
    const owned = this.#owned;
    this.#owned = null;
    owned?.close();
  }
  /** Dispose this pipeline owner. */
  [Symbol.dispose](): void {
    this.close();
  }
}

function positiveSize(value: unknown, label: string): MetalSize {
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    value.some((n) => !Number.isSafeInteger(n) || n < 1 || n > 0xffff_ffff)
  ) {
    throw new RangeError(`Metal ${label} must be three positive 32-bit integers`);
  }
  return [value[0], value[1], value[2]];
}

function inlineBytes(value: MetalDispatch['bytes']): Uint8Array | null {
  if (value == null) return null;
  const view = ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : value instanceof ArrayBuffer
      ? new Uint8Array(value)
      : null;
  if (!view) throw new TypeError('Metal dispatch bytes must be an ArrayBuffer or view');
  if (view.byteLength > MAX_INLINE_BYTES) {
    throw new RangeError(`Metal dispatch bytes exceed ${MAX_INLINE_BYTES} bytes`);
  }
  return view.byteLength === 0 ? null : view.slice();
}

/** Validate one dispatch and snapshot its native handles and inline bytes. */
function nativeDispatch(entry: MetalDispatch): NativeDispatch {
  if (!(entry?.pipeline instanceof MetalPipeline)) {
    throw new TypeError('Metal dispatch requires a pipeline from MetalDevice.compile');
  }
  const pipeline = pipelineHandle(entry.pipeline);
  if (!pipeline) throw new Error('Metal pipeline is closed');
  const threadgroups = positiveSize(entry.threadgroups, 'threadgroups');
  const threadsPerThreadgroup = positiveSize(entry.threadsPerThreadgroup, 'threadsPerThreadgroup');
  const threads = threadsPerThreadgroup[0] * threadsPerThreadgroup[1] * threadsPerThreadgroup[2];
  if (threads > entry.pipeline.maxThreadsPerThreadgroup) {
    throw new RangeError(
      `Metal threadgroup of ${threads} threads exceeds the pipeline limit of ${entry.pipeline.maxThreadsPerThreadgroup}`,
    );
  }
  const buffers = (entry.buffers ?? []).map((binding, index) => {
    const [buffer, offset] =
      binding instanceof MetalBuffer ? [binding, 0] : [binding?.buffer, binding?.offset];
    if (!(buffer instanceof MetalBuffer)) {
      throw new TypeError(`Metal binding ${index} requires a buffer from MetalDevice.allocate`);
    }
    if (!Number.isSafeInteger(offset) || offset! < 0 || offset! > buffer.byteLength) {
      throw new RangeError(`Metal binding ${index} offset must lie within its buffer`);
    }
    const handle = bufferHandle(buffer);
    if (!handle) throw new Error(`Metal binding ${index} buffer is closed`);
    return { buffer: handle, offset: offset! };
  });
  return {
    pipeline,
    buffers,
    bytes: inlineBytes(entry.bytes),
    threadgroups,
    threadsPerThreadgroup,
  };
}

/** Command queue owner. Obtain through {@link MetalDevice.createQueue}. */
class MetalQueue {
  #api: MetalMemoryApi;
  #handle: ObjectHandle | null;
  constructor(api: MetalMemoryApi, handle: ObjectHandle) {
    this.#api = api;
    this.#handle = handle;
  }

  /**
   * Encode dispatches into one command buffer, in order, and resolve once the
   * GPU has completed all of them. Everything is validated and snapshotted
   * before any native work, so a rejected argument submits nothing. Dispatches
   * in one submission run in order with no CPU round trip between them; Metal
   * may overlap dispatches that do not depend on each other's buffers. Closing
   * the queue or any referenced owner does not cancel work already submitted.
   */
  async submit(dispatches: readonly MetalDispatch[]): Promise<void> {
    if (!this.#handle) throw new Error('Metal queue is closed');
    if (!Array.isArray(dispatches)) throw new TypeError('Metal submit requires an array');
    const native = dispatches.map(nativeDispatch);
    if (native.length === 0) return;
    await this.#api.submit(this.#handle, native);
  }

  /** Release this queue reference once; pending submissions still complete. */
  close(): void {
    const handle = this.#handle;
    this.#handle = null;
    if (handle) this.#api.release(handle);
  }
  /** Dispose this queue owner. */
  [Symbol.dispose](): void {
    this.close();
  }
}
