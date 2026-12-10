/**
 * internal:vulkan/resources — Vulkan buffer, compute pipeline, and command
 * recording handles plus command descriptor types.
 *
 * Each resource wraps a reference-counted {@link Held} handle so closing it
 * stops new uses while native destruction waits until every in-flight
 * submission referencing it retires.
 *
 * @internal
 */
import { Pointer } from 'fino:ffi';
import type { Held } from 'internal:concurrency/held';
import type {
  BufferHandles,
  CheckedProgram,
  PipelineHandles,
  RecordingHandles,
  VulkanMemory,
} from './probe.ts';

/** A buffer-to-buffer copy. The regions may not overlap within one buffer. */
export interface VulkanCopy {
  readonly op: 'copy';
  readonly src: VulkanBuffer;
  readonly srcOffset?: number;
  readonly dst: VulkanBuffer;
  readonly dstOffset?: number;
  readonly size: number;
}

/** A storage-buffer range a dispatch binds; by default from `offset` to the buffer's end. */
export interface VulkanBinding {
  readonly buffer: VulkanBuffer;
  readonly offset?: number;
  readonly size?: number;
}

/**
 * A compute dispatch. `params` is copied at submission and must be exactly
 * the pipeline's `paramBytes`. A dispatch with no groups along some axis is
 * checked but records nothing.
 */
export interface VulkanDispatch {
  readonly op: 'dispatch';
  readonly pipeline: VulkanPipeline;
  readonly bindings: readonly (VulkanBuffer | VulkanBinding)[];
  readonly params?: ArrayBuffer | ArrayBufferView | null;
  readonly groups: readonly [number, number, number];
}

/** One command in a submission. */
export type VulkanCommand = VulkanCopy | VulkanDispatch;

// Package-private accessors, assigned in each class's static block.
let readBufferState: (buffer: VulkanBuffer) => { device: unknown; held: Held<BufferHandles> };
let readPipelineState: (pipeline: VulkanPipeline) => {
  device: unknown;
  held: Held<PipelineHandles>;
};
let readRecordingState: (recording: VulkanRecording) => {
  queue: unknown;
  held: Held<RecordingHandles>;
};

/** Package-private buffer state accessor for `VulkanQueue`. */
export function bufferState(buffer: VulkanBuffer): { device: unknown; held: Held<BufferHandles> } {
  return readBufferState(buffer);
}

/** Package-private pipeline state accessor for `VulkanQueue`. */
export function pipelineState(pipeline: VulkanPipeline): {
  device: unknown;
  held: Held<PipelineHandles>;
} {
  return readPipelineState(pipeline);
}

/** Package-private recording state accessor for `VulkanQueue`. */
export function recordingState(recording: VulkanRecording): {
  queue: unknown;
  held: Held<RecordingHandles>;
} {
  return readRecordingState(recording);
}

/** A device buffer. Obtain through `VulkanDevice.allocate`. */
export class VulkanBuffer {
  readonly byteLength: number;
  readonly memory: VulkanMemory;
  #device: unknown;
  #checkLive: () => void;
  #held: Held<BufferHandles>;
  #view: ArrayBuffer | null = null;

  static {
    readBufferState = (buffer) => ({ device: buffer.#device, held: buffer.#held });
  }

  constructor(
    device: unknown,
    checkLive: () => void,
    held: Held<BufferHandles>,
    byteLength: number,
    memory: VulkanMemory,
  ) {
    this.#device = device;
    this.#checkLive = checkLive;
    this.#held = held;
    this.byteLength = byteLength;
    this.memory = memory;
  }

  /** Whether the buffer is closed, or its device disposed. */
  get closed(): boolean {
    return this.#held.closed;
  }

  /** Copy `data` into host memory at `offset`. */
  write(offset: number, data: ArrayBuffer | ArrayBufferView): void {
    const bytes =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : null;
    if (!bytes) throw new TypeError('Vulkan buffer data must be an ArrayBuffer or a view of one');
    this.#host(offset, bytes.byteLength).set(bytes);
  }

  /** A copy of `length` bytes of host memory at `offset`. */
  read(offset = 0, length = this.byteLength - offset): Uint8Array {
    return this.#host(offset, length).slice();
  }

  /** Stop new uses; the memory is freed once work using it has completed. */
  close(): void {
    this.#view = null;
    this.#held.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #host(offset: number, length: number): Uint8Array {
    if (this.#held.closed) throw new Error('Vulkan buffer is closed');
    this.#checkLive();
    if (this.memory !== 'host') {
      throw new TypeError(
        'Vulkan device-local memory is not host-visible; copy through a host buffer',
      );
    }
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 0 ||
      offset + length > this.byteLength
    ) {
      throw new RangeError(
        `Vulkan host access of ${length} bytes at ${offset} lies outside a ${this.byteLength}-byte buffer`,
      );
    }
    // Private and dropped at close, so nothing can touch the mapping after unmap.
    this.#view ??= Pointer.view(this.#held.handle.mapped, Math.max(4, this.byteLength));
    return new Uint8Array(this.#view, offset, length);
  }
}

/** A compiled compute pipeline. Obtain through `VulkanDevice.compile`. */
export class VulkanPipeline {
  readonly entry: string;
  /** Threads per workgroup, as the module declares them. */
  readonly workgroup: readonly [number, number, number];
  /** Storage buffers each dispatch binds. */
  readonly bindings: number;
  /** Bytes of the parameter block each dispatch supplies. */
  readonly paramBytes: number;
  #device: unknown;
  #held: Held<PipelineHandles>;

  static {
    readPipelineState = (pipeline) => ({ device: pipeline.#device, held: pipeline.#held });
  }

  constructor(device: unknown, held: Held<PipelineHandles>, program: CheckedProgram) {
    this.#device = device;
    this.#held = held;
    this.entry = program.entry;
    this.workgroup = program.workgroup;
    this.bindings = program.bindings;
    this.paramBytes = program.paramBytes;
  }

  /** Whether the pipeline is closed, or its device disposed. */
  get closed(): boolean {
    return this.#held.closed;
  }

  /** Stop new dispatches; the pipeline is destroyed once work using it has completed. */
  close(): void {
    this.#held.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

/**
 * Commands recorded once for repeated submission. Obtain through
 * `VulkanQueue.record`; submit through `VulkanQueue.replay`.
 */
export class VulkanRecording {
  #queue: unknown;
  #held: Held<RecordingHandles>;

  static {
    readRecordingState = (recording) => ({ queue: recording.#queue, held: recording.#held });
  }

  constructor(queue: unknown, held: Held<RecordingHandles>) {
    this.#queue = queue;
    this.#held = held;
  }

  /** Whether the recording is closed. */
  get closed(): boolean {
    return this.#held.closed;
  }

  /** Stop new replays; native objects are released once pending replays complete. */
  close(): void {
    this.#held.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }
}
