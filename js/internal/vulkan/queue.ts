/**
 * internal:vulkan/queue — ordered command recording, descriptor-pool reuse,
 * staging transfers, and timeline-semaphore / fence submission pumping.
 *
 * Each {@link VulkanQueue} owns a command pool, descriptor-pool cache, and
 * completion pump that waits in bounded slices off the event loop.
 *
 * @internal
 */
import type { NativePointer } from 'fino:ffi';
import { Held } from 'internal:concurrency/held';
import { VkResult, VulkanError, check, type VulkanLibrary } from './loader.ts';
import {
  Access,
  Arena,
  DescriptorType,
  PipelineBindPoint,
  PipelineStage,
  ShaderStage,
  StructureType,
  VkBufferCopy,
  VkCommandBufferAllocateInfo,
  VkCommandBufferBeginInfo,
  VkDescriptorBufferInfo,
  VkDescriptorPoolCreateInfo,
  VkDescriptorPoolSize,
  VkDescriptorSetAllocateInfo,
  VkFenceCreateInfo,
  VkMemoryBarrier,
  VkSemaphoreWaitInfo,
  VkSubmitInfo,
  VkTimelineSemaphoreSubmitInfo,
  VkWriteDescriptorSet,
} from './structs.ts';
import {
  pointerValue,
  range,
  readPointer,
  readU64,
  slot,
  snapshot,
  type BufferHandles,
  type DescriptorPool,
  type DeviceParts,
  type PipelineHandles,
  type QueueHandles,
  type RecordingHandles,
  type VulkanDeviceInfo,
} from './probe.ts';
import {
  VulkanBuffer,
  VulkanPipeline,
  VulkanRecording,
  bufferState,
  pipelineState,
  recordingState,
  type VulkanCommand,
  type VulkanDispatch,
} from './resources.ts';

const ONE_TIME_SUBMIT = 0x1;
const SIMULTANEOUS_USE = 0x4;
// Initial descriptor pool capacity; a pool grows only to fit one submission.
const POOL_SETS = 16;
const POOL_DESCRIPTORS = 64;

/** One submission from record to retirement. */
interface Pending {
  /** Freed at retirement; null for a replay, whose recording owns it. */
  readonly commandBuffer: NativePointer | null;
  readonly value: bigint;
  readonly fence: bigint;
  readonly descriptors: DescriptorPool | null;
  readonly uses: readonly Held<unknown>[];
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  settled: boolean;
  /** Counted as device progress by another queue's pump before this queue retired it. */
  counted?: boolean;
}

/** A validated dispatch over native handles. */
interface DispatchRecord {
  readonly op: 'dispatch';
  readonly pipeline: Held<PipelineHandles>;
  readonly bindings: readonly { buffer: bigint; offset: number; size: number }[];
  readonly params: Uint8Array | null;
  readonly groups: readonly [number, number, number];
}

/** A validated copy over native handles. */
interface CopyRecord {
  readonly op: 'copy';
  readonly src: bigint;
  readonly dst: bigint;
  readonly srcOffset: number;
  readonly dstOffset: number;
  readonly size: number;
}

/** Device-side coordination hooks required by {@link VulkanQueue}. */
export interface VulkanQueueHost {
  readonly device: unknown;
  readonly info: VulkanDeviceInfo;
  readonly parts: DeviceParts;
  readonly recordings: Set<VulkanRecording>;
  failure(): VulkanError | null;
  checkLive(): void;
  fail(error: VulkanError, release: boolean): void;
  isDestroyed(): boolean;
  progress(now?: number): number;
  hasUnobservedProgress(except: VulkanQueue): boolean;
}

let readQueuePending: (queue: VulkanQueue) => number;
let runQueueShutdown: (queue: VulkanQueue) => Promise<void>;
let runQueueAbandon: (queue: VulkanQueue, error: VulkanError, release: boolean) => void;
let readQueueUnobservedProgress: (queue: VulkanQueue) => boolean;

/** Package-private accessor: number of unretired submissions on `queue`. */
export function queuePending(queue: VulkanQueue): number {
  return readQueuePending(queue);
}

/** Package-private hook: drain `queue` during device disposal. */
export function queueShutdown(queue: VulkanQueue): Promise<void> {
  return runQueueShutdown(queue);
}

/** Package-private hook: fail all pending submissions on `queue`. */
export function queueAbandon(queue: VulkanQueue, error: VulkanError, release: boolean): void {
  runQueueAbandon(queue, error, release);
}

/** Package-private hook: check whether `queue` has retired work its pump hasn't observed yet. */
export function queueUnobservedProgress(queue: VulkanQueue): boolean {
  return readQueueUnobservedProgress(queue);
}

/**
 * Ordered submission to the device's compute queue. Obtain through
 * `VulkanDevice.createQueue`.
 */
export class VulkanQueue {
  #host: VulkanQueueHost;
  #lib: VulkanLibrary;
  #held: Held<QueueHandles>;
  #pending: Pending[] = [];
  #counter = 0n;
  #pumping: Promise<void> = Promise.resolve();
  // Cleared synchronously as the pump exits, before any submission it resolved
  // can continue; a flag cleared later would strand a submission made then.
  #pumpActive = false;
  // Set while a native wait reads this queue's semaphore or a pending fence.
  #waiting = false;
  // The waiting call reads these from another thread; keep them reachable until it returns.
  #waitArena: Arena | null = null;

  static {
    readQueuePending = (queue) => queue.#pending.length;
    runQueueShutdown = (queue) => queue.#shutdown();
    runQueueAbandon = (queue, error, release) => queue.#abandon(error, release);
    readQueueUnobservedProgress = (queue) => queue.#unobservedProgress();
  }

  constructor(
    host: VulkanQueueHost,
    lib: VulkanLibrary,
    handles: QueueHandles,
    forget: () => void,
  ) {
    this.#host = host;
    this.#lib = lib;
    const native = host.parts.device;
    this.#held = new Held(handles, (owned) => {
      forget();
      for (const fence of owned.fences) lib.symbols.vkDestroyFence(native, fence, null);
      for (const { pool } of owned.descriptorPools) {
        lib.symbols.vkDestroyDescriptorPool(native, pool, null);
      }
      if (owned.semaphore) lib.symbols.vkDestroySemaphore(native, owned.semaphore, null);
      lib.symbols.vkDestroyCommandPool(native, owned.pool, null);
    });
  }

  /** Whether the queue is closed. */
  get closed(): boolean {
    return this.#held.closed;
  }

  /**
   * Record `commands` into one command buffer and submit it. Resolves once
   * the device has completed it and every earlier submission to this queue.
   * Invalid arguments, a closed queue or buffer, or a disposed or failed
   * device throw before anything is recorded.
   */
  submit(commands: readonly VulkanCommand[]): Promise<void> {
    if (this.#held.closed) throw new Error('Vulkan queue is closed');
    this.#host.checkLive();
    if (!Array.isArray(commands))
      throw new TypeError('Vulkan submit requires an array of commands');
    const uses = new Set<Held<unknown>>();
    const records = commands.map((command, index) => this.#command(command, index, uses));
    for (const held of uses) held.use();
    this.#held.use();
    try {
      return this.#record(records, [...uses]);
    } catch (error) {
      for (const held of uses) held.done();
      this.#held.done();
      if (error instanceof VulkanError && error.result === VkResult.DeviceLost) {
        this.#host.fail(error, true);
      }
      return Promise.reject(error);
    }
  }

  /**
   * Record `commands` once, as a command buffer {@link replay} can submit any
   * number of times, so repeating the same work costs one queue submission
   * and no recording. The commands are checked, and their parameters copied,
   * as `submit` does. What a recording binds is buffers, not their contents:
   * each replay runs over whatever they hold then. The recording keeps this
   * queue and every buffer and pipeline it names from being released until
   * it is closed and its replays have completed.
   */
  record(commands: readonly VulkanCommand[]): VulkanRecording {
    if (this.#held.closed) throw new Error('Vulkan queue is closed');
    this.#host.checkLive();
    if (!Array.isArray(commands)) {
      throw new TypeError('Vulkan record requires an array of commands');
    }
    const uses = new Set<Held<unknown>>();
    const records = commands.map((command, index) => this.#command(command, index, uses));
    let encoded;
    try {
      encoded = this.#encode(records, true);
    } catch (error) {
      if (error instanceof VulkanError && error.result === VkResult.DeviceLost) {
        this.#host.fail(error, true);
      }
      throw error;
    }
    for (const held of uses) held.use();
    this.#held.use();
    const recordings = this.#host.recordings;
    const recording: VulkanRecording = new VulkanRecording(
      this,
      new Held<RecordingHandles>({ ...encoded, uses: [...uses] }, (owned) => {
        recordings.delete(recording);
        this.#freeCommandBuffer(owned.commandBuffer);
        if (owned.descriptors) this.#returnDescriptorPool(owned.descriptors, true);
        for (const held of owned.uses) held.done();
        this.#held.done();
      }),
    );
    recordings.add(recording);
    return recording;
  }

  /**
   * Submit `recording`, made by this queue's {@link record}. Ordered and
   * resolved exactly as a `submit` of its commands would be. Throws, having
   * submitted nothing, if the recording or a buffer or pipeline it names has
   * been closed, or the queue or device refuses work.
   */
  replay(recording: VulkanRecording): Promise<void> {
    if (this.#held.closed) throw new Error('Vulkan queue is closed');
    this.#host.checkLive();
    if (!(recording instanceof VulkanRecording)) {
      throw new TypeError('Vulkan replay requires a recording');
    }
    const { queue, held } = recordingState(recording);
    if (queue !== this) throw new TypeError('the Vulkan recording belongs to another queue');
    if (held.closed) throw new Error('Vulkan recording is closed');
    if (held.handle.uses.some((use) => use.closed)) {
      throw new Error('Vulkan recording names a buffer or pipeline that has been closed');
    }
    held.use();
    this.#held.use();
    try {
      return this.#enqueue(held.handle.commandBuffer, null, [held as Held<unknown>], false);
    } catch (error) {
      held.done();
      this.#held.done();
      if (error instanceof VulkanError && error.result === VkResult.DeviceLost) {
        this.#host.fail(error, true);
      }
      return Promise.reject(error);
    }
  }

  /** Stop new submissions; native objects are released once pending work completes. */
  close(): void {
    this.#held.close();
  }

  [Symbol.dispose](): void {
    this.close();
  }

  #command(
    command: VulkanCommand,
    index: number,
    uses: Set<Held<unknown>>,
  ): CopyRecord | DispatchRecord {
    const at = `Vulkan command ${index}`;
    if (command?.op === 'dispatch') return this.#dispatch(command, at, uses);
    if (command?.op !== 'copy') {
      throw new TypeError(`${at}: unknown op ${String((command as { op?: unknown } | null)?.op)}`);
    }
    const src = this.#buffer(command.src, `${at} source`, uses);
    const dst = this.#buffer(command.dst, `${at} destination`, uses);
    const srcOffset = range(command.srcOffset ?? 0, `${at} source offset`);
    const dstOffset = range(command.dstOffset ?? 0, `${at} destination offset`);
    const size = range(command.size, `${at} size`);
    if (srcOffset + size > command.src.byteLength || dstOffset + size > command.dst.byteLength) {
      throw new RangeError(`${at}: a ${size}-byte copy runs past the end of a buffer`);
    }
    if (src === dst && srcOffset < dstOffset + size && dstOffset < srcOffset + size && size > 0) {
      throw new RangeError(`${at}: source and destination overlap within one buffer`);
    }
    return {
      op: 'copy',
      src: src.handle.buffer,
      dst: dst.handle.buffer,
      srcOffset,
      dstOffset,
      size,
    };
  }

  #dispatch(command: VulkanDispatch, at: string, uses: Set<Held<unknown>>): DispatchRecord {
    const { limits } = this.#host.info;
    if (!(command.pipeline instanceof VulkanPipeline)) {
      throw new TypeError(`${at}: the pipeline is not a Vulkan pipeline`);
    }
    const { device, held: pipeline } = pipelineState(command.pipeline);
    if (device !== this.#host.device)
      throw new TypeError(`${at}: the pipeline belongs to another device`);
    if (pipeline.closed) throw new Error(`${at}: the pipeline is closed`);
    const { entry, bindings: expected, paramBytes } = command.pipeline;
    if (!Array.isArray(command.bindings) || command.bindings.length !== expected) {
      throw new TypeError(
        `${at}: ${entry} binds ${expected} buffers, got ${Array.isArray(command.bindings) ? command.bindings.length : 'none'}`,
      );
    }
    const bindings = command.bindings.map((binding, i) => {
      const where = `${at} binding ${i}`;
      const buffer = binding instanceof VulkanBuffer ? binding : binding?.buffer;
      const held = this.#buffer(buffer, where, uses);
      const length = buffer.byteLength;
      const offset = range(
        binding instanceof VulkanBuffer ? 0 : (binding.offset ?? 0),
        `${where} offset`,
      );
      const size = range(
        binding instanceof VulkanBuffer ? length - offset : (binding.size ?? length - offset),
        `${where} size`,
      );
      if (offset % limits.storageBufferAlignment !== 0) {
        throw new RangeError(
          `${where}: offset ${offset} is not a multiple of ${limits.storageBufferAlignment}`,
        );
      }
      if (size === 0 || offset + size > length) {
        throw new RangeError(
          `${where}: bytes ${offset}..${offset + size} must be a non-empty range of a ${length}-byte buffer`,
        );
      }
      if (size > limits.maxStorageBufferRange) {
        throw new RangeError(
          `${where}: ${size} bytes exceed the device's binding range of ${limits.maxStorageBufferRange}`,
        );
      }
      return { buffer: held.handle.buffer, offset, size };
    });
    const params = command.params == null ? null : snapshot(command.params, `${at} parameters`);
    if ((params?.byteLength ?? 0) !== paramBytes) {
      throw new RangeError(
        `${at}: ${entry} takes ${paramBytes} parameter bytes, got ${params?.byteLength ?? 0}`,
      );
    }
    const groups = command.groups;
    if (!Array.isArray(groups) || groups.length !== 3) {
      throw new TypeError(`${at}: groups must be three integers`);
    }
    groups.forEach((n, axis) => {
      if (range(n, `${at} group count`) > limits.maxWorkgroupCount[axis]!) {
        throw new RangeError(
          `${at}: ${n} groups along axis ${axis} exceed the device limit of ${limits.maxWorkgroupCount[axis]}`,
        );
      }
    });
    uses.add(pipeline as Held<unknown>);
    return {
      op: 'dispatch',
      pipeline,
      bindings,
      params: params && params.byteLength > 0 ? params : null,
      groups: [groups[0]!, groups[1]!, groups[2]!],
    };
  }

  #buffer(value: unknown, at: string, uses: Set<Held<unknown>>): Held<BufferHandles> {
    if (!(value instanceof VulkanBuffer)) throw new TypeError(`${at} is not a Vulkan buffer`);
    const { device, held } = bufferState(value);
    if (device !== this.#host.device) throw new TypeError(`${at} belongs to another device`);
    if (held.closed) throw new Error(`${at} is closed`);
    uses.add(held as Held<unknown>);
    return held;
  }

  /**
   * Record `records` into a new command buffer, with descriptor sets from a
   * pool it then owns. On failure everything made is released and the error
   * thrown. A reusable buffer may be submitted again, even while pending.
   */
  #encode(
    records: readonly (CopyRecord | DispatchRecord)[],
    reusable: boolean,
  ): { commandBuffer: NativePointer; descriptors: DescriptorPool | null } {
    const lib = this.#lib;
    const native = this.#host.parts.device;
    const arena = new Arena();
    const out = slot();
    // A dispatch with no groups records nothing, so it needs no descriptor set.
    const dispatches = records.filter(
      (record): record is DispatchRecord => record.op === 'dispatch' && !record.groups.includes(0),
    );
    const bound = dispatches.filter((dispatch) => dispatch.bindings.length > 0);
    const descriptors = bound.length > 0 ? this.#descriptorPool(bound) : null;
    let commandBuffer: NativePointer = null;
    try {
      const sets = descriptors ? this.#descriptorSets(descriptors, bound, arena) : new Map();
      check(
        'vkAllocateCommandBuffers',
        lib.symbols.vkAllocateCommandBuffers(
          native,
          arena.struct(VkCommandBufferAllocateInfo, {
            sType: StructureType.CommandBufferAllocateInfo,
            commandPool: this.#held.handle.pool,
            commandBufferCount: 1,
          }),
          out,
        ),
      );
      commandBuffer = readPointer(out);
      check(
        'vkBeginCommandBuffer',
        lib.symbols.vkBeginCommandBuffer(
          commandBuffer,
          arena.struct(VkCommandBufferBeginInfo, {
            sType: StructureType.CommandBufferBeginInfo,
            flags: reusable ? SIMULTANEOUS_USE : ONE_TIME_SUBMIT,
          }),
        ),
      );
      const memory = Access.MemoryRead | Access.MemoryWrite;
      // Orders this submission after everything earlier on the VkQueue, and
      // each command after the one before it, whichever stage either ran in.
      this.#barrier(commandBuffer, PipelineStage.AllCommands, Access.MemoryWrite, memory);
      records.forEach((record, index) => {
        if (index > 0) {
          this.#barrier(commandBuffer, PipelineStage.AllCommands, Access.MemoryWrite, memory);
        }
        if (record.op === 'dispatch') {
          if (!record.groups.includes(0))
            this.#recordDispatch(commandBuffer, record, sets.get(record));
          return;
        }
        if (record.size === 0) return;
        const region = arena.struct(VkBufferCopy, {
          srcOffset: BigInt(record.srcOffset),
          dstOffset: BigInt(record.dstOffset),
          size: BigInt(record.size),
        });
        lib.symbols.vkCmdCopyBuffer(commandBuffer, record.src, record.dst, 1, region);
      });
      // Makes device writes available to host reads once the submission completes.
      this.#barrier(commandBuffer, PipelineStage.Host, Access.MemoryWrite, Access.HostRead);
      check('vkEndCommandBuffer', lib.symbols.vkEndCommandBuffer(commandBuffer));
      return { commandBuffer, descriptors };
    } catch (error) {
      if (commandBuffer) this.#freeCommandBuffer(commandBuffer);
      if (descriptors) this.#returnDescriptorPool(descriptors, true);
      throw error;
    }
  }

  /**
   * Submit a recorded command buffer and track it until it retires. `owned`
   * objects are released at retirement; a recording's are not. Throws, having
   * submitted nothing, if the submission fails.
   */
  #enqueue(
    commandBuffer: NativePointer,
    descriptors: DescriptorPool | null,
    uses: Held<unknown>[],
    owned: boolean,
  ): Promise<void> {
    const lib = this.#lib;
    const handles = this.#held.handle;
    const arena = new Arena();
    let fence = 0n;
    try {
      const value = this.#counter + 1n;
      const timeline = this.#host.info.sync === 'timeline';
      if (!timeline) fence = this.#fence();
      const info = arena.struct(VkSubmitInfo, {
        sType: StructureType.SubmitInfo,
        pNext: timeline
          ? arena.struct(VkTimelineSemaphoreSubmitInfo, {
              sType: StructureType.TimelineSemaphoreSubmitInfo,
              signalSemaphoreValueCount: 1,
              pSignalSemaphoreValues: arena.u64s([value]),
            })
          : null,
        commandBufferCount: 1,
        pCommandBuffers: arena.u64s([pointerValue(commandBuffer)]),
        signalSemaphoreCount: timeline ? 1 : 0,
        pSignalSemaphores: timeline ? arena.u64s([handles.semaphore]) : null,
      });
      check('vkQueueSubmit', lib.symbols.vkQueueSubmit(this.#host.parts.queue, 1, info, fence));
      this.#counter = value;
      return new Promise<void>((resolve, reject) => {
        this.#pending.push({
          commandBuffer: owned ? commandBuffer : null,
          value,
          fence,
          descriptors: owned ? descriptors : null,
          uses,
          resolve,
          reject,
          settled: false,
        });
        this.#pump();
      });
    } catch (error) {
      if (fence) handles.fences.push(fence);
      throw error;
    }
  }

  #record(records: (CopyRecord | DispatchRecord)[], uses: Held<unknown>[]): Promise<void> {
    const { commandBuffer, descriptors } = this.#encode(records, false);
    try {
      return this.#enqueue(commandBuffer, descriptors, uses, true);
    } catch (error) {
      this.#freeCommandBuffer(commandBuffer);
      if (descriptors) this.#returnDescriptorPool(descriptors, true);
      throw error;
    }
  }

  #recordDispatch(
    commandBuffer: NativePointer,
    dispatch: DispatchRecord,
    set: bigint | undefined,
  ): void {
    const lib = this.#lib;
    const { pipeline, layout } = dispatch.pipeline.handle;
    lib.symbols.vkCmdBindPipeline(commandBuffer, PipelineBindPoint.Compute, pipeline);
    if (set !== undefined) {
      lib.symbols.vkCmdBindDescriptorSets(
        commandBuffer,
        PipelineBindPoint.Compute,
        layout,
        0,
        1,
        BigUint64Array.of(set),
        0,
        null,
      );
    }
    if (dispatch.params) {
      lib.symbols.vkCmdPushConstants(
        commandBuffer,
        layout,
        ShaderStage.Compute,
        0,
        dispatch.params.byteLength,
        dispatch.params,
      );
    }
    const [x, y, z] = dispatch.groups;
    lib.symbols.vkCmdDispatch(commandBuffer, x, y, z);
  }

  /** A descriptor pool for one submission's dispatches: a free one that fits, or a new one. */
  #descriptorPool(dispatches: readonly DispatchRecord[]): DescriptorPool {
    const sets = dispatches.length;
    const descriptors = dispatches.reduce((sum, dispatch) => sum + dispatch.bindings.length, 0);
    const free = this.#held.handle.descriptorPools;
    const fit = free.findIndex((pool) => pool.sets >= sets && pool.descriptors >= descriptors);
    if (fit >= 0) return free.splice(fit, 1)[0]!;
    const capacity = {
      sets: Math.max(POOL_SETS, sets),
      descriptors: Math.max(POOL_DESCRIPTORS, descriptors),
    };
    const arena = new Arena();
    const out = slot();
    check(
      'vkCreateDescriptorPool',
      this.#lib.symbols.vkCreateDescriptorPool(
        this.#host.parts.device,
        arena.struct(VkDescriptorPoolCreateInfo, {
          sType: StructureType.DescriptorPoolCreateInfo,
          maxSets: capacity.sets,
          poolSizeCount: 1,
          pPoolSizes: arena.struct(VkDescriptorPoolSize, {
            type: DescriptorType.StorageBuffer,
            descriptorCount: capacity.descriptors,
          }),
        }),
        null,
        out,
      ),
    );
    return { pool: readU64(out), ...capacity };
  }

  /** Allocate and write one descriptor set per dispatch. */
  #descriptorSets(
    pool: DescriptorPool,
    dispatches: readonly DispatchRecord[],
    arena: Arena,
  ): Map<DispatchRecord, bigint> {
    const lib = this.#lib;
    const native = this.#host.parts.device;
    const sets = new BigUint64Array(dispatches.length);
    check(
      'vkAllocateDescriptorSets',
      lib.symbols.vkAllocateDescriptorSets(
        native,
        arena.struct(VkDescriptorSetAllocateInfo, {
          sType: StructureType.DescriptorSetAllocateInfo,
          descriptorPool: pool.pool,
          descriptorSetCount: dispatches.length,
          pSetLayouts: arena.u64s(dispatches.map((dispatch) => dispatch.pipeline.handle.setLayout)),
        }),
        sets,
      ),
    );
    const writes: Record<string, bigint | number | ArrayBuffer>[] = [];
    dispatches.forEach((dispatch, index) => {
      dispatch.bindings.forEach((binding, dstBinding) => {
        writes.push({
          sType: StructureType.WriteDescriptorSet,
          dstSet: sets[index]!,
          dstBinding,
          descriptorCount: 1,
          descriptorType: DescriptorType.StorageBuffer,
          pBufferInfo: arena.struct(VkDescriptorBufferInfo, {
            buffer: binding.buffer,
            offset: BigInt(binding.offset),
            range: BigInt(binding.size),
          }),
        });
      });
    });
    lib.symbols.vkUpdateDescriptorSets(
      native,
      writes.length,
      arena.array(VkWriteDescriptorSet, writes),
      0,
      null,
    );
    return new Map(dispatches.map((dispatch, index) => [dispatch, sets[index]!]));
  }

  /** Reset `pool` for reuse, or destroy it when its work was abandoned or the reset fails. */
  #returnDescriptorPool(pool: DescriptorPool, reusable: boolean): void {
    const native = this.#host.parts.device;
    if (
      reusable &&
      this.#lib.symbols.vkResetDescriptorPool(native, pool.pool, 0) === VkResult.Success
    ) {
      this.#held.handle.descriptorPools.push(pool);
      return;
    }
    this.#lib.symbols.vkDestroyDescriptorPool(native, pool.pool, null);
  }

  #barrier(commandBuffer: NativePointer, dstStage: number, srcAccess: number, dstAccess: number) {
    const barrier = new ArrayBuffer(VkMemoryBarrier.size);
    VkMemoryBarrier.write(barrier, {
      sType: StructureType.MemoryBarrier,
      srcAccessMask: srcAccess,
      dstAccessMask: dstAccess,
    });
    this.#lib.symbols.vkCmdPipelineBarrier(
      commandBuffer,
      PipelineStage.AllCommands,
      dstStage,
      0,
      1,
      barrier,
      0,
      null,
      0,
      null,
    );
  }

  /** An unsignalled fence from the pool, or a new one. */
  #fence(): bigint {
    const pooled = this.#held.handle.fences.pop();
    if (pooled !== undefined) return pooled;
    const out = slot();
    const info = new ArrayBuffer(VkFenceCreateInfo.size);
    VkFenceCreateInfo.write(info, { sType: StructureType.FenceCreateInfo });
    check(
      'vkCreateFence',
      this.#lib.symbols.vkCreateFence(this.#host.parts.device, info, null, out),
    );
    return readU64(out);
  }

  #freeCommandBuffer(commandBuffer: NativePointer): void {
    const native = this.#host.parts.device;
    this.#lib.symbols.vkFreeCommandBuffers(
      native,
      this.#held.handle.pool,
      1,
      BigUint64Array.of(pointerValue(commandBuffer)),
    );
  }

  #pump(): void {
    if (this.#pumpActive) return;
    this.#pumpActive = true;
    this.#pumping = this.#drive(false);
  }

  /**
   * Wait on the oldest submission in finite slices and retire whatever has
   * completed, until nothing is pending, the device fails, or (after a
   * failure, when `salvage` is set) the wait timeout passes again.
   */
  async #drive(salvage: boolean): Promise<void> {
    const { waitTimeoutMs, waitSliceMs, clock } = this.#host.parts;
    // The clock runs from whichever is later: this pump starting, or the last
    // retirement on any queue of the device.
    const started = clock();
    const idle = () => clock() - Math.max(started, this.#host.progress());
    try {
      while (this.#pending.length > 0) {
        if (!salvage && this.#host.failure()) return;
        const remaining = waitTimeoutMs - idle();
        const slice = BigInt(Math.max(1, Math.ceil(Math.min(waitSliceMs, remaining)))) * 1_000_000n;
        let result: number;
        let call = 'vkWaitSemaphores';
        try {
          this.#waiting = true;
          try {
            if (this.#host.info.sync === 'timeline') {
              result = await this.#waitTimeline(this.#pending[0]!.value, slice);
            } else {
              call = 'vkWaitForFences';
              result = await this.#waitFence(this.#pending[0]!.fence, slice);
            }
          } finally {
            this.#waiting = false;
          }
          const failed = this.#host.failure();
          if (failed && !salvage) {
            // Another queue failed the device during the wait, which deferred this release.
            this.#abandon(failed, failed.result === VkResult.DeviceLost);
            return;
          }
          if (result !== VkResult.Success && result !== VkResult.Timeout) {
            throw new VulkanError(call, result, 'the device failed while work was pending');
          }
          if (this.#retire() > 0) {
            this.#host.progress(clock());
          } else if (idle() >= waitTimeoutMs) {
            // Another queue's pump may not have run since its work completed:
            // after a stalled turn, this continuation can run first. Work the
            // device finished is progress whether or not its pump has seen it.
            if (this.#host.hasUnobservedProgress(this)) {
              this.#host.progress(clock());
              continue;
            }
            if (salvage) return;
            throw new VulkanError(
              call,
              VkResult.Timeout,
              `${this.#host.info.name} made no progress for ${waitTimeoutMs} ms; it is treated as hung`,
            );
          }
        } catch (error) {
          // Only a device that reports itself lost has abandoned its work. After
          // any other failure the GPU may still be using what the work holds, so
          // it is kept, as after a hang, and dispose leaks it.
          const failure =
            error instanceof VulkanError
              ? error
              : new VulkanError(call, VkResult.Unknown, `the wait failed: ${String(error)}`, {
                  cause: error,
                });
          const lost = failure.result === VkResult.DeviceLost;
          this.#host.fail(failure, lost);
          this.#abandon(failure, lost);
          return;
        }
      }
    } finally {
      if (!salvage) this.#pumpActive = false;
    }
  }

  async #waitTimeline(value: bigint, timeout: bigint): Promise<number> {
    const arena = new Arena();
    const info = arena.struct(VkSemaphoreWaitInfo, {
      sType: StructureType.SemaphoreWaitInfo,
      semaphoreCount: 1,
      pSemaphores: arena.u64s([this.#held.handle.semaphore]),
      pValues: arena.u64s([value]),
    });
    this.#waitArena = arena;
    try {
      return await this.#lib.symbols.vkWaitSemaphores(this.#host.parts.device, info, timeout);
    } finally {
      this.#waitArena = null;
    }
  }

  async #waitFence(fence: bigint, timeout: bigint): Promise<number> {
    const fences = BigUint64Array.of(fence);
    return await this.#lib.symbols.vkWaitForFences(this.#host.parts.device, 1, fences, 1, timeout);
  }

  /**
   * Whether the oldest submission has completed but this queue's pump has not
   * retired it yet, the first time that is asked about it. Counting each
   * submission once keeps hang detection bounded even if this queue's pump
   * never runs again. This only reads status, so it is safe while this
   * queue's own native wait reads the same objects.
   */
  #unobservedProgress(): boolean {
    const head = this.#pending[0];
    if (head === undefined || head.counted) return false;
    head.counted = this.#headDone(head);
    return head.counted;
  }

  #headDone(head: Pending): boolean {
    const lib = this.#lib;
    const native = this.#host.parts.device;
    if (this.#host.info.sync === 'timeline') {
      const out = slot();
      const result = lib.symbols.vkGetSemaphoreCounterValue(
        native,
        this.#held.handle.semaphore,
        out,
      );
      // A failing query is this queue's pump's to report; it is not progress.
      return result === VkResult.Success && readU64(out) >= head.value;
    }
    return lib.symbols.vkGetFenceStatus(native, head.fence) === VkResult.Success;
  }

  /** Retire completed submissions in order; returns how many. */
  #retire(): number {
    const lib = this.#lib;
    const native = this.#host.parts.device;
    let reached = -1n;
    if (this.#host.info.sync === 'timeline') {
      const out = slot();
      check(
        'vkGetSemaphoreCounterValue',
        lib.symbols.vkGetSemaphoreCounterValue(native, this.#held.handle.semaphore, out),
      );
      reached = readU64(out);
    }
    let retired = 0;
    while (this.#pending.length > 0) {
      const head = this.#pending[0]!;
      if (reached >= 0n) {
        if (head.value > reached) break;
      } else {
        const status = lib.symbols.vkGetFenceStatus(native, head.fence);
        if (status === VkResult.NotReady) break;
        check('vkGetFenceStatus', status);
        check('vkResetFences', lib.symbols.vkResetFences(native, 1, BigUint64Array.of(head.fence)));
      }
      this.#pending.shift();
      this.#release(head, true);
      retired++;
    }
    return retired;
  }

  /** Free a retired submission's objects, then settle it. */
  #release(entry: Pending, reusable: boolean): void {
    if (entry.commandBuffer) this.#freeCommandBuffer(entry.commandBuffer);
    if (entry.fence) {
      if (reusable) this.#held.handle.fences.push(entry.fence);
      else this.#lib.symbols.vkDestroyFence(this.#host.parts.device, entry.fence, null);
    }
    if (entry.descriptors) this.#returnDescriptorPool(entry.descriptors, reusable);
    for (const held of entry.uses) held.done();
    if (!entry.settled) {
      entry.settled = true;
      entry.resolve();
    }
    this.#held.done();
  }

  /** Reject every pending submission; on a lost device, also free what it held. */
  #abandon(error: VulkanError, release: boolean): void {
    for (const entry of this.#pending) {
      if (entry.settled) continue;
      entry.settled = true;
      entry.reject(error);
    }
    // Never free a semaphore or fence that a native wait is reading; the pump releases after it.
    if (!release || this.#waiting) return;
    const entries = this.#pending.splice(0);
    for (const entry of entries) this.#release(entry, false);
  }

  /** For dispose: let the pump finish, then give failed work one more bounded chance. */
  async #shutdown(): Promise<void> {
    while (this.#pumpActive) await this.#pumping;
    if (this.#pending.length > 0 && !this.#host.isDestroyed()) await this.#drive(true);
  }
}
