/**
 * internal:vulkan — a Vulkan compute device, its memory, and ordered queues.
 *
 * {@link openDevice} creates one instance and one logical device with a
 * single compute-capable `VkQueue`. Every {@link VulkanQueue} records into
 * its own command pool and submits to that shared `VkQueue`; submissions
 * complete in order and each sees the effects of every earlier submission,
 * because every command buffer opens with a global memory barrier, which
 * Vulkan orders after all work earlier in submission order. Each also ends
 * with a barrier to host reads, so a buffer's bytes are readable once its
 * submission resolves.
 *
 * Completion is detected with a timeline semaphore per queue where the device
 * supports Vulkan 1.2 timelines, and with a fence per submission otherwise.
 * One pump per queue waits on the oldest submission with a finite timeout on
 * Fino's blocking pool, so the event loop never blocks and at most one pool
 * thread waits per queue. Opening a device checks that the Realm can run
 * such a wait; a sandbox Realm cannot, so it gets a reason instead of a device.
 * A device on which no queue completes work for `waitTimeoutMs` is treated as
 * hung. That progress window is measured on the `clock` option, and work a
 * queue's pump has not retired yet still counts, once per submission. Every
 * pending submission then rejects with a `VK_TIMEOUT`
 * {@link VulkanError}. `VK_ERROR_DEVICE_LOST` rejects them the same way, and
 * so does a wait that fails for any other reason. Every failure refuses all
 * later work, and only a lost device frees what its pending work held.
 *
 * Compute: {@link VulkanDevice.compile} turns SPIR-V words into a
 * {@link VulkanPipeline} whose storage buffers are bindings `0..n-1` of
 * descriptor set 0 and whose parameters are one push-constant block at
 * offset 0. The module's interface is read first (`internal:spirv`'s
 * `reflectCompute`) and checked against the pipeline and the device's limits,
 * because a module that disagrees with its pipeline is invalid usage, which a
 * driver may answer by crashing; such a mismatch throws at the call. Shader
 * compilation then runs on Fino's blocking pool, so a slow driver compiler
 * stalls no reactor thread. A dispatch binds buffer ranges through a
 * descriptor set from a pool its queue reuses once the submission retires.
 * A storage buffer may be declared in either of SPIR-V's forms: the
 * `StorageBuffer` class, or a `Uniform` block decorated `BufferBlock`; a
 * module older than SPIR-V 1.3 may use the first only where the device has
 * `VK_KHR_storage_buffer_storage_class`, which Vulkan 1.1 made core.
 *
 * Features: 8-bit and 16-bit storage and arithmetic are enabled when the
 * device is created wherever it supports them, and reported in
 * {@link VulkanDeviceInfo.features}, because a module using a feature that
 * was not enabled is invalid usage, not a refused module. So is whether a
 * module may ask for NaN, infinities, and signed zeros to be preserved.
 *
 * Recordings: {@link VulkanQueue.record} checks and records commands into a
 * command buffer once, and {@link VulkanQueue.replay} submits it again, as
 * one queue submission with no recording on the host. A recording binds
 * buffers, not values, and keeps what it names alive until it is closed.
 *
 * Lifetimes: closing a buffer, pipeline, or queue stops new work using it,
 * and its native objects are released once the submissions using them have
 * completed. `dispose()` refuses new work, waits for every compilation and
 * submission in flight, then destroys what is left in reverse dependency
 * order: queues, pipelines, buffers, the device, and the instance. If hung
 * work never completes, nothing it might touch can be freed safely, so
 * dispose leaks the native objects and rejects instead of hanging.
 *
 * Host-visible buffers are persistently mapped and host coherent. A buffer's
 * bytes must not be read or written while a submission using it is pending.
 *
 * References:
 * - [Synchronization](https://registry.khronos.org/vulkan/specs/latest/html/vkspec.html#synchronization)
 * - [Timeline semaphores](https://registry.khronos.org/vulkan/specs/latest/html/vkspec.html#synchronization-semaphores)
 * - [Lost device](https://registry.khronos.org/vulkan/specs/latest/html/vkspec.html#devsandqueues-lost-device)
 * - [Portability enumeration](https://registry.khronos.org/vulkan/specs/latest/man/html/VK_KHR_portability_enumeration.html)
 * - [Compute pipelines](https://registry.khronos.org/vulkan/specs/latest/html/vkspec.html#pipelines-compute)
 * - [Descriptor sets](https://registry.khronos.org/vulkan/specs/latest/html/vkspec.html#descriptorsets)
 * - [SPIR-V environment](https://registry.khronos.org/vulkan/specs/latest/html/vkspec.html#spirvenv)
 *
 * @internal
 */
import type { NativePointer } from 'fino:ffi';
import { Held } from 'internal:concurrency/held';
import { MAGIC, StorageClass, VERSION_1_3, VERSION_1_4, reflectCompute } from 'internal:spirv';
import { VkResult, VulkanError, check, vulkanLibrary, type VulkanLibrary } from './loader.ts';
import {
  Arena,
  BufferUsage,
  DescriptorType,
  MemoryProperty,
  ShaderStage,
  StructureType,
  VkBufferCreateInfo,
  VkCommandPoolCreateInfo,
  VkComputePipelineCreateInfo,
  VkDescriptorSetLayoutBinding,
  VkDescriptorSetLayoutCreateInfo,
  VkMemoryAllocateInfo,
  VkMemoryRequirements,
  VkPipelineLayoutCreateInfo,
  VkPipelineShaderStageCreateInfo,
  VkPushConstantRange,
  VkSemaphoreCreateInfo,
  VkSemaphoreTypeCreateInfo,
  VkShaderModuleCreateInfo,
} from './structs.ts';
import {
  DEFAULT_SLICE_MS,
  DEFAULT_TIMEOUT_MS,
  choosePhysicalDevice,
  createDeviceParts,
  createInstance,
  describePhysicalDevice,
  deviceIndex,
  physicalDevices,
  pointerValue,
  positive,
  range,
  readPointer,
  readU64,
  slot,
  within,
  type BufferHandles,
  type CheckedProgram,
  type DeviceParts,
  type PipelineHandles,
  type QueueHandles,
  type VulkanDeviceInfo,
  type VulkanDeviceOptions,
  type VulkanDriverIdentity,
  type VulkanFeatures,
  type VulkanLimits,
  type VulkanMemory,
  type VulkanProgram,
  type VulkanUsage,
} from './probe.ts';
import {
  VulkanBuffer,
  VulkanPipeline,
  VulkanRecording,
  type VulkanBinding,
  type VulkanCommand,
  type VulkanCopy,
  type VulkanDispatch,
} from './resources.ts';
import {
  VulkanQueue,
  queueAbandon,
  queuePending,
  queueShutdown,
  queueUnobservedProgress,
  type VulkanQueueHost,
} from './queue.ts';

export { VkResult, VulkanError, resultName } from './loader.ts';
export type { VulkanLibrary } from './loader.ts';
export type {
  VulkanDeviceInfo,
  VulkanDeviceOptions,
  VulkanDriverIdentity,
  VulkanFeatures,
  VulkanLimits,
  VulkanMemory,
  VulkanProgram,
  VulkanUsage,
};
export { VulkanBuffer, VulkanPipeline, VulkanRecording };
export type { VulkanBinding, VulkanCommand, VulkanCopy, VulkanDispatch };
export { VulkanQueue };

const COMMAND_POOL_TRANSIENT = 0x1;
const SEMAPHORE_TIMELINE = 1;

/**
 * Open a compute device, or explain why there is none. A missing loader,
 * driver, or device is an answer; a failing Vulkan call throws after
 * releasing everything created so far.
 */
export function tryOpenDevice(
  options: VulkanDeviceOptions = {},
): { device: VulkanDevice; reason: null } | { device: null; reason: string } {
  const waitTimeoutMs = positive(options.waitTimeoutMs, DEFAULT_TIMEOUT_MS, 'wait timeout');
  const waitSliceMs = Math.min(
    positive(options.waitSliceMs, DEFAULT_SLICE_MS, 'wait slice'),
    waitTimeoutMs,
  );
  if (options.clock !== undefined && typeof options.clock !== 'function') {
    throw new TypeError('Vulkan clock must be a function returning milliseconds');
  }
  const clock = options.clock ?? (() => performance.now());
  const requested = deviceIndex(options.deviceIndex);
  let lib: VulkanLibrary;
  if (options.library === null) return { device: null, reason: 'no Vulkan loader was supplied' };
  if (options.library) {
    lib = options.library;
  } else {
    const opened = vulkanLibrary();
    if ('reason' in opened) return { device: null, reason: opened.reason };
    lib = opened.library;
  }

  const created = createInstance(lib);
  if (typeof created === 'string') return { device: null, reason: created };
  const { instance, api } = created;
  try {
    const candidates = physicalDevices(lib, instance).map((handle, index) =>
      describePhysicalDevice(lib, handle, index),
    );
    if (candidates.length === 0) {
      lib.symbols.vkDestroyInstance(instance, null);
      return { device: null, reason: 'the Vulkan loader found no physical device' };
    }
    const chosen = choosePhysicalDevice(candidates, requested);
    if (typeof chosen === 'string') {
      lib.symbols.vkDestroyInstance(instance, null);
      return { device: null, reason: chosen };
    }
    const parts = createDeviceParts(
      lib,
      instance,
      api,
      chosen,
      options.timeline !== false,
      { waitTimeoutMs, waitSliceMs, clock },
      options.accept,
    );
    if (typeof parts === 'string') {
      lib.symbols.vkDestroyInstance(instance, null);
      return { device: null, reason: parts };
    }
    return { device: new VulkanDevice(parts), reason: null };
  } catch (error) {
    lib.symbols.vkDestroyInstance(instance, null);
    throw error;
  }
}

/** Open a compute device, or return null when Vulkan or a device is missing. */
export function openDevice(options: VulkanDeviceOptions = {}): VulkanDevice | null {
  return tryOpenDevice(options).device;
}

/** A logical device and the instance it came from. Obtain through {@link openDevice}. */
export class VulkanDevice {
  readonly info: VulkanDeviceInfo;
  readonly #parts: DeviceParts;
  readonly #lib: VulkanLibrary;
  readonly #handle: NativePointer;
  readonly #queueHost: VulkanQueueHost;
  #buffers = new Set<Held<BufferHandles>>();
  #bufferBytes = new Map<Held<BufferHandles>, number>();
  #pipelines = new Set<Held<PipelineHandles>>();
  /** Compilations whose native calls have not all returned; never rejects. */
  #compiling = new Set<Promise<void>>();
  /** What each compile's native calls read on another thread, held until they return. */
  #compileArenas = new Set<Arena>();
  #queues = new Set<VulkanQueue>();
  #recordings = new Set<VulkanRecording>();
  #failure: VulkanError | null = null;
  #disposing: Promise<void> | null = null;
  #destroyed = false;
  // When any queue last retired work. Every queue submits to one VkQueue, so
  // a backlog on one delays the rest; progress anywhere shows the device lives.
  #progress: number;

  constructor(parts: DeviceParts) {
    this.#parts = parts;
    this.#progress = parts.clock();
    this.#lib = parts.lib;
    this.#handle = parts.device;
    this.info = parts.info;
    this.#queueHost = {
      device: this,
      info: this.info,
      parts: this.#parts,
      recordings: this.#recordings,
      failure: () => this.#failure,
      checkLive: () => this.#live(),
      fail: (error, release) => this.#fail(error, release),
      isDestroyed: () => this.#destroyed,
      progress: (now) => {
        if (now !== undefined) this.#progress = now;
        return this.#progress;
      },
      hasUnobservedProgress: (except) => {
        for (const queue of this.#queues) {
          if (queue !== except && queueUnobservedProgress(queue)) return true;
        }
        return false;
      },
    };
  }

  /** Whether dispose has begun. */
  get disposed(): boolean {
    return this.#disposing !== null;
  }

  /** Why the device refuses work after a hang or loss, or null while it is healthy. */
  get failure(): VulkanError | null {
    return this.#failure;
  }

  /**
   * Allocate a buffer. `host` memory is mapped and host coherent, preferring a
   * device-local type where one is host-visible; `device` memory is
   * device-local and reached only through copies. Zero bytes allocate the
   * smallest buffer Vulkan allows.
   */
  allocate(byteLength: number, options: { memory?: VulkanMemory } = {}): VulkanBuffer {
    this.#live();
    if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
      throw new RangeError('Vulkan buffer length must be a non-negative safe integer');
    }
    const memory = options.memory ?? 'host';
    if (memory !== 'host' && memory !== 'device') {
      throw new TypeError(`Vulkan buffer memory must be 'host' or 'device', got ${String(memory)}`);
    }
    const lib = this.#lib;
    const device = this.#handle;
    const arena = new Arena();
    const out = slot();
    check(
      'vkCreateBuffer',
      lib.symbols.vkCreateBuffer(
        device,
        arena.struct(VkBufferCreateInfo, {
          sType: StructureType.BufferCreateInfo,
          size: BigInt(Math.max(4, byteLength)),
          usage: BufferUsage.StorageBuffer | BufferUsage.TransferSrc | BufferUsage.TransferDst,
        }),
        null,
        out,
      ),
    );
    const buffer = readU64(out);
    let memoryHandle = 0n;
    try {
      const requirements = new Uint8Array(VkMemoryRequirements.size);
      lib.symbols.vkGetBufferMemoryRequirements(device, buffer, requirements);
      const size = VkMemoryRequirements.u64(requirements, 'size');
      const type = this.#memoryType(
        VkMemoryRequirements.u32(requirements, 'memoryTypeBits'),
        memory,
        size,
      );
      check(
        'vkAllocateMemory',
        lib.symbols.vkAllocateMemory(
          device,
          arena.struct(VkMemoryAllocateInfo, {
            sType: StructureType.MemoryAllocateInfo,
            allocationSize: size,
            memoryTypeIndex: type,
          }),
          null,
          out,
        ),
      );
      memoryHandle = readU64(out);
      check('vkBindBufferMemory', lib.symbols.vkBindBufferMemory(device, buffer, memoryHandle, 0n));
      let mapped: NativePointer = null;
      if (memory === 'host') {
        check('vkMapMemory', lib.symbols.vkMapMemory(device, memoryHandle, 0n, size, 0, out));
        mapped = readPointer(out);
        if (pointerValue(mapped) === 0n) {
          lib.symbols.vkUnmapMemory(device, memoryHandle);
          throw new VulkanError('vkMapMemory', VkResult.OutOfHostMemory, 'returned a null mapping');
        }
      }
      const held = new Held<BufferHandles>({ buffer, memory: memoryHandle, mapped }, (handles) => {
        this.#buffers.delete(held);
        this.#bufferBytes.delete(held);
        if (handles.mapped) lib.symbols.vkUnmapMemory(device, handles.memory);
        lib.symbols.vkDestroyBuffer(device, handles.buffer, null);
        lib.symbols.vkFreeMemory(device, handles.memory, null);
      });
      this.#buffers.add(held);
      this.#bufferBytes.set(held, byteLength);
      return new VulkanBuffer(this, () => this.#live(), held, byteLength, memory);
    } catch (error) {
      lib.symbols.vkDestroyBuffer(device, buffer, null);
      if (memoryHandle) lib.symbols.vkFreeMemory(device, memoryHandle, null);
      throw error;
    }
  }

  /** Create a queue with its own command pool and completion tracking. */
  createQueue(): VulkanQueue {
    this.#live();
    const lib = this.#lib;
    const device = this.#handle;
    const arena = new Arena();
    const out = slot();
    check(
      'vkCreateCommandPool',
      lib.symbols.vkCreateCommandPool(
        device,
        arena.struct(VkCommandPoolCreateInfo, {
          sType: StructureType.CommandPoolCreateInfo,
          flags: COMMAND_POOL_TRANSIENT,
          queueFamilyIndex: this.#parts.family,
        }),
        null,
        out,
      ),
    );
    const handles: QueueHandles = {
      pool: readU64(out),
      semaphore: 0n,
      fences: [],
      descriptorPools: [],
    };
    if (this.info.sync === 'timeline') {
      const result = lib.symbols.vkCreateSemaphore(
        device,
        arena.struct(VkSemaphoreCreateInfo, {
          sType: StructureType.SemaphoreCreateInfo,
          pNext: arena.struct(VkSemaphoreTypeCreateInfo, {
            sType: StructureType.SemaphoreTypeCreateInfo,
            semaphoreType: SEMAPHORE_TIMELINE,
            initialValue: 0n,
          }),
        }),
        null,
        out,
      );
      if (result !== VkResult.Success) {
        lib.symbols.vkDestroyCommandPool(device, handles.pool, null);
        check('vkCreateSemaphore', result);
      }
      handles.semaphore = readU64(out);
    }
    const queue = new VulkanQueue(this.#queueHost, lib, handles, () => this.#queues.delete(queue));
    this.#queues.add(queue);
    return queue;
  }

  /**
   * Compile `program` into a compute pipeline. A program whose module is
   * malformed, lacks the entry point, or disagrees with its bindings,
   * parameter bytes, or the device's limits throws here, before any driver
   * call. Compilation itself runs off the event loop; the promise rejects
   * with a {@link VulkanError} if the driver refuses the module, or if the
   * device is disposed or fails before the pipeline is ready.
   */
  compile(program: VulkanProgram): Promise<VulkanPipeline> {
    this.#live();
    const checked = this.#checkProgram(program);
    const { promise: done, resolve: finish } = Promise.withResolvers<void>();
    this.#compiling.add(done);
    // Settles the bookkeeping before the caller's continuation runs.
    return this.#build(checked).finally(() => {
      this.#compiling.delete(done);
      finish();
    });
  }

  /** Native objects not yet released, and work not yet settled. */
  usage(): VulkanUsage {
    let bufferBytes = 0;
    for (const bytes of this.#bufferBytes.values()) bufferBytes += bytes;
    let pending = 0;
    for (const queue of this.#queues) pending += queuePending(queue);
    return {
      buffers: this.#buffers.size,
      bufferBytes,
      pipelines: this.#pipelines.size,
      queues: this.#queues.size,
      pending,
      compiling: this.#compiling.size,
      recordings: this.#recordings.size,
    };
  }

  /**
   * Refuse new work, wait for work in flight, and destroy every native object.
   * Calling it again returns the same promise. Rejects, leaking the native
   * objects, if hung work does not complete within the wait timeout.
   */
  dispose(): Promise<void> {
    this.#disposing ??= this.#drain();
    return this.#disposing;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }

  async #drain(): Promise<void> {
    await this.#parts.probe;
    // A native compile reads the device on another thread; none may outlive it.
    const compiled = await within(Promise.all([...this.#compiling]), this.#parts.waitTimeoutMs);
    if (!compiled) {
      this.#destroyed = true;
      throw new VulkanError(
        'dispose',
        VkResult.Timeout,
        `${this.info.name} did not finish compiling within ${this.#parts.waitTimeoutMs} ms; its native objects were leaked rather than freed under the compiler`,
      );
    }
    // Pumps stop on their own when work retires or the device fails.
    await Promise.all([...this.#queues].map((queue) => queueShutdown(queue)));
    if ([...this.#queues].some((queue) => queuePending(queue) > 0)) {
      this.#destroyed = true;
      throw new VulkanError(
        'dispose',
        VkResult.Timeout,
        `${this.info.name} did not finish its work within ${this.#parts.waitTimeoutMs} ms; its native objects were leaked rather than freed under the device`,
      );
    }
    // A recording holds its queue, buffers, and pipelines, so it goes first.
    for (const recording of [...this.#recordings]) recording.close();
    for (const queue of [...this.#queues]) queue.close();
    for (const held of [...this.#pipelines]) held.close();
    for (const held of [...this.#buffers]) held.close();
    this.#lib.symbols.vkDestroyDevice(this.#handle, null);
    this.#lib.symbols.vkDestroyInstance(this.#parts.instance, null);
    this.#destroyed = true;
  }

  #live(): void {
    if (this.#disposing) throw new Error(`Vulkan device ${this.info.name} is disposed`);
    if (this.#failure) throw this.#failure;
  }

  #fail(error: VulkanError, release: boolean): void {
    if (this.#failure) return;
    this.#failure = error;
    for (const queue of this.#queues) queueAbandon(queue, error, release);
  }

  /** Check `program` against its own module and the device, before any driver call. */
  #checkProgram(program: VulkanProgram): CheckedProgram {
    const { limits, spirvVersion } = this.info;
    const words = program?.words;
    if (!(words instanceof Uint32Array) || words.length < 5 || words[0] !== MAGIC) {
      throw new TypeError('Vulkan program words must be a SPIR-V module in a Uint32Array');
    }
    const entry = program.entry;
    if (typeof entry !== 'string' || entry.length === 0 || entry.includes('\0')) {
      throw new TypeError(`Vulkan entry point must be a non-empty string, got ${String(entry)}`);
    }
    const bindings = range(program.bindings, 'program binding count');
    const paramBytes = range(program.paramBytes, 'program parameter bytes');
    if (bindings > limits.maxStorageBuffers) {
      throw new RangeError(
        `Vulkan program binds ${bindings} storage buffers; ${this.info.name} allows ${limits.maxStorageBuffers}`,
      );
    }
    if (paramBytes % 4 !== 0 || paramBytes > limits.maxPushConstantsSize) {
      throw new RangeError(
        `Vulkan parameter block of ${paramBytes} bytes must be a multiple of 4 up to ${limits.maxPushConstantsSize}`,
      );
    }
    const version = words[1]! & 0x00ffff00;
    if (version > spirvVersion) {
      throw new RangeError(
        `SPIR-V ${version >>> 16}.${(version >>> 8) & 0xff} is newer than ${this.info.name} accepts (${spirvVersion >>> 16}.${(spirvVersion >>> 8) & 0xff})`,
      );
    }
    let shape;
    try {
      shape = reflectCompute(words, entry);
    } catch (error) {
      throw new TypeError(`Vulkan program: ${error instanceof Error ? error.message : error}`, {
        cause: error,
      });
    }
    for (const { set, binding, storageBuffer, storageClass } of shape.descriptors) {
      if (set !== 0 || binding >= bindings || !storageBuffer) {
        throw new TypeError(
          `Vulkan program ${entry} declares a resource at set ${set}, binding ${binding} that is not one of its ${bindings} storage buffers in set 0`,
        );
      }
      // SPIR-V 1.4 removed the BufferBlock decoration that marks a Uniform storage buffer.
      if (storageClass === StorageClass.Uniform && version >= VERSION_1_4) {
        throw new TypeError(
          `Vulkan program ${entry} declares a Uniform buffer decorated BufferBlock, which SPIR-V 1.4 and later removed; declare storage buffers in the StorageBuffer class`,
        );
      }
      // Before 1.3, the StorageBuffer class needs an extension a Vulkan 1.0 device may lack.
      if (
        storageClass === StorageClass.StorageBuffer &&
        version < VERSION_1_3 &&
        !this.info.features.storageBufferClass
      ) {
        throw new TypeError(
          `Vulkan program ${entry} declares a StorageBuffer-class buffer, which SPIR-V ${version >>> 16}.${(version >>> 8) & 0xff} allows only through VK_KHR_storage_buffer_storage_class, and ${this.info.name} lacks it; declare storage buffers as Uniform variables decorated BufferBlock`,
        );
      }
    }
    if (shape.pushConstantBytes > paramBytes) {
      throw new RangeError(
        `Vulkan program ${entry} reads ${shape.pushConstantBytes} parameter bytes; its pipeline supplies ${paramBytes}`,
      );
    }
    const [x, y, z] = shape.workgroup;
    const size = limits.maxWorkgroupSize;
    if (x > size[0] || y > size[1] || z > size[2] || x * y * z > limits.maxWorkgroupThreads) {
      throw new RangeError(
        `Vulkan program ${entry} runs ${x}x${y}x${z} threads per workgroup; ${this.info.name} allows ${size.join('x')} and ${limits.maxWorkgroupThreads} in all`,
      );
    }
    // A copy, so the caller may reuse its words while the driver reads these.
    return { words: words.slice(), entry, bindings, paramBytes, workgroup: shape.workgroup };
  }

  /**
   * Create the layouts on this thread (they are cheap), then the shader module
   * and pipeline on the blocking pool. Every object made is destroyed on any
   * failure, and on success the module, which the pipeline no longer needs.
   */
  async #build(program: CheckedProgram): Promise<VulkanPipeline> {
    const lib = this.#lib;
    const device = this.#handle;
    const made: PipelineHandles = { pipeline: 0n, layout: 0n, setLayout: 0n };
    let module = 0n;
    // The blocking-pool calls read these from another thread. A local is not
    // enough: one unused after the last await may be collected during it.
    const arena = new Arena();
    this.#compileArenas.add(arena);
    const destroyAll = () => {
      if (made.pipeline) lib.symbols.vkDestroyPipeline(device, made.pipeline, null);
      if (made.layout) lib.symbols.vkDestroyPipelineLayout(device, made.layout, null);
      if (made.setLayout) lib.symbols.vkDestroyDescriptorSetLayout(device, made.setLayout, null);
    };
    try {
      const out = slot();
      if (program.bindings > 0) {
        check(
          'vkCreateDescriptorSetLayout',
          lib.symbols.vkCreateDescriptorSetLayout(
            device,
            arena.struct(VkDescriptorSetLayoutCreateInfo, {
              sType: StructureType.DescriptorSetLayoutCreateInfo,
              bindingCount: program.bindings,
              pBindings: arena.array(
                VkDescriptorSetLayoutBinding,
                Array.from({ length: program.bindings }, (_, binding) => ({
                  binding,
                  descriptorType: DescriptorType.StorageBuffer,
                  descriptorCount: 1,
                  stageFlags: ShaderStage.Compute,
                })),
              ),
            }),
            null,
            out,
          ),
        );
        made.setLayout = readU64(out);
      }
      check(
        'vkCreatePipelineLayout',
        lib.symbols.vkCreatePipelineLayout(
          device,
          arena.struct(VkPipelineLayoutCreateInfo, {
            sType: StructureType.PipelineLayoutCreateInfo,
            setLayoutCount: made.setLayout ? 1 : 0,
            pSetLayouts: made.setLayout ? arena.u64s([made.setLayout]) : null,
            pushConstantRangeCount: program.paramBytes > 0 ? 1 : 0,
            pPushConstantRanges:
              program.paramBytes > 0
                ? arena.struct(VkPushConstantRange, {
                    stageFlags: ShaderStage.Compute,
                    offset: 0,
                    size: program.paramBytes,
                  })
                : null,
          }),
          null,
          out,
        ),
      );
      made.layout = readU64(out);

      const moduleOut = arena.u64s([0n]);
      const moduleResult: number = await lib.symbols.vkCreateShaderModule(
        device,
        arena.struct(VkShaderModuleCreateInfo, {
          sType: StructureType.ShaderModuleCreateInfo,
          codeSize: BigInt(program.words.byteLength),
          pCode: program.words,
        }),
        null,
        moduleOut,
      );
      // Taken before the result is checked, so a module made as dispose began is destroyed.
      if (moduleResult === VkResult.Success) module = moduleOut[0]!;
      this.#afterCompileCall('vkCreateShaderModule', moduleResult);

      const pipelineInfo = arena.struct(VkComputePipelineCreateInfo, {
        sType: StructureType.ComputePipelineCreateInfo,
        layout: made.layout,
        basePipelineIndex: -1,
      });
      VkPipelineShaderStageCreateInfo.write(
        pipelineInfo,
        {
          sType: StructureType.PipelineShaderStageCreateInfo,
          stage: ShaderStage.Compute,
          module,
          pName: arena.cstring(program.entry),
        },
        VkComputePipelineCreateInfo.offsetOf('stage'),
      );
      const pipelineOut = arena.u64s([0n]);
      const pipelineResult: number = await lib.symbols.vkCreateComputePipelines(
        device,
        0n,
        1,
        pipelineInfo,
        null,
        pipelineOut,
      );
      // Written even on failure, as VK_NULL_HANDLE; anything else is ours to destroy.
      made.pipeline = pipelineOut[0]!;
      this.#afterCompileCall('vkCreateComputePipelines', pipelineResult);
    } catch (error) {
      if (module) lib.symbols.vkDestroyShaderModule(device, module, null);
      destroyAll();
      throw error;
    } finally {
      this.#compileArenas.delete(arena);
    }
    lib.symbols.vkDestroyShaderModule(device, module, null);

    const held = new Held<PipelineHandles>(made, () => {
      this.#pipelines.delete(held);
      destroyAll();
    });
    this.#pipelines.add(held);
    return new VulkanPipeline(this, held, program);
  }

  /** After a compile call returns: fail on its result, or on dispose or failure meanwhile. */
  #afterCompileCall(call: string, result: number): void {
    if (result === VkResult.DeviceLost) {
      const lost = new VulkanError(call, result, 'the device was lost while compiling');
      this.#fail(lost, true);
      throw lost;
    }
    check(call, result);
    if (this.#disposing) {
      throw new Error(`Vulkan device ${this.info.name} was disposed while compiling`);
    }
    if (this.#failure) throw this.#failure;
  }

  #memoryType(bits: number, memory: VulkanMemory, size: bigint): number {
    const host = MemoryProperty.HostVisible | MemoryProperty.HostCoherent;
    const eligible = this.#parts.types
      .map((type, index) => ({ ...type, index }))
      .filter((type) => (bits & (1 << type.index)) !== 0);
    const allowed = eligible.filter((type) => type.heapSize >= size);
    if (allowed.length === 0 && eligible.length > 0) {
      throw new VulkanError(
        'vkAllocateMemory',
        VkResult.OutOfDeviceMemory,
        `a ${size}-byte allocation exceeds every eligible memory heap`,
      );
    }
    const has = (flags: number) => allowed.filter((type) => (type.flags & flags) === flags);
    const found =
      memory === 'host'
        ? (has(host | MemoryProperty.DeviceLocal)[0] ?? has(host)[0])
        : (has(MemoryProperty.DeviceLocal)[0] ?? allowed[0]);
    if (!found) {
      throw new VulkanError(
        'vkAllocateMemory',
        VkResult.OutOfDeviceMemory,
        `no ${memory === 'host' ? 'host-visible, coherent' : 'usable'} memory type for this buffer`,
      );
    }
    return found.index;
  }
}
