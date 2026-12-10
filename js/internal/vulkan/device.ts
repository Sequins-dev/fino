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
import { Pointer } from 'fino:ffi';
import type { NativePointer } from 'fino:ffi';
import { env } from 'internal:process';
import { Held } from 'internal:concurrency/held';
import { MAGIC, StorageClass, VERSION_1_3, VERSION_1_4, reflectCompute } from 'internal:spirv';
import { VkResult, VulkanError, check, vulkanLibrary, type VulkanLibrary } from './loader.ts';
import {
  Access,
  Arena,
  BufferUsage,
  CORE_FEATURE,
  DEVICE_TYPES,
  DescriptorType,
  MemoryProperty,
  PipelineBindPoint,
  PipelineStage,
  QueueFlags,
  ShaderStage,
  StructureType,
  VkApplicationInfo,
  VkBufferCopy,
  VkBufferCreateInfo,
  VkCommandBufferAllocateInfo,
  VkCommandBufferBeginInfo,
  VkCommandPoolCreateInfo,
  VkComputePipelineCreateInfo,
  VkDescriptorBufferInfo,
  VkDescriptorPoolCreateInfo,
  VkDescriptorPoolSize,
  VkDescriptorSetAllocateInfo,
  VkDescriptorSetLayoutBinding,
  VkDescriptorSetLayoutCreateInfo,
  VkDeviceCreateInfo,
  VkDeviceQueueCreateInfo,
  VkFenceCreateInfo,
  VkInstanceCreateInfo,
  VkMemoryAllocateInfo,
  VkMemoryBarrier,
  VkMemoryRequirements,
  VkPhysicalDevice16BitStorageFeatures,
  VkPhysicalDevice8BitStorageFeatures,
  VkPhysicalDeviceFeatures2,
  VkPhysicalDeviceDriverProperties,
  VkPhysicalDeviceFloatControlsProperties,
  VkPhysicalDeviceLimits,
  VkPhysicalDeviceMemoryProperties,
  VkPhysicalDeviceProperties,
  VkPhysicalDeviceProperties2,
  VkPhysicalDeviceShaderFloat16Int8Features,
  VkPhysicalDeviceTimelineSemaphoreFeatures,
  VkPipelineLayoutCreateInfo,
  VkPipelineShaderStageCreateInfo,
  VkPushConstantRange,
  VkShaderModuleCreateInfo,
  VkWriteDescriptorSet,
  VkQueueFamilyProperties,
  VkSemaphoreCreateInfo,
  VkSemaphoreTypeCreateInfo,
  VkSemaphoreWaitInfo,
  VkSubmitInfo,
  VkTimelineSemaphoreSubmitInfo,
  makeVersion,
  versionOf,
} from './structs.ts';

export { VkResult, VulkanError, resultName } from './loader.ts';
export type { VulkanLibrary } from './loader.ts';

/** What the chosen device reports. */
export interface VulkanDeviceInfo {
  readonly name: string;
  readonly type: (typeof DEVICE_TYPES)[number];
  readonly vendorId: number;
  /** `major.minor` of the device's Vulkan version. */
  readonly apiVersion: string;
  /** Whether some memory is both device-local and host-visible, as on integrated GPUs. */
  readonly unifiedMemory: boolean;
  /** How completion is detected: timeline semaphores, or one fence per submission. */
  readonly sync: 'timeline' | 'fence';
  /** Whether the driver is a portability implementation, as MoltenVK is. */
  readonly portability: boolean;
  /** The newest SPIR-V version word the device accepts, such as `0x10500` for 1.5. */
  readonly spirvVersion: number;
  readonly limits: VulkanLimits;
  /** Optional features, each enabled where the device supports it. */
  readonly features: VulkanFeatures;
  /** The driver implementing the device. */
  readonly driver: VulkanDriverIdentity;
}

/**
 * Which driver implements a device, for working around a known driver's
 * defects. The id and name need Vulkan 1.2 or `VK_KHR_driver_properties`.
 */
export interface VulkanDriverIdentity {
  /** The registered `VkDriverId`, such as 14 for MoltenVK, or null where it cannot be queried. */
  readonly id: number | null;
  /** The driver's own name, or empty where it cannot be queried. */
  readonly name: string;
  /** `driverVersion`, encoded as the driver chooses. */
  readonly version: number;
}

/**
 * Optional features compute modules may use. Each is enabled when the device
 * is created wherever the device supports it, since a module using a feature
 * that was not enabled is invalid usage rather than a refused module.
 */
export interface VulkanFeatures {
  /** 8-bit integers in storage buffers: `shaderInt8` and `storageBuffer8BitAccess`. */
  readonly int8Storage: boolean;
  /**
   * 16-bit floats and integers in storage buffers: `shaderFloat16`,
   * `shaderInt16`, and `storageBuffer16BitAccess`.
   */
  readonly halfStorage: boolean;
  /**
   * SPIR-V's `StorageBuffer` storage class in a module older than SPIR-V 1.3.
   * Vulkan 1.1 made it core; a Vulkan 1.0 device needs
   * `VK_KHR_storage_buffer_storage_class`.
   */
  readonly storageBufferClass: boolean;
  /**
   * Whether a module may ask, with the `SignedZeroInfNanPreserve` execution
   * mode, that 32-bit float operations keep NaN, infinities, and the sign of
   * zero (`shaderSignedZeroInfNanPreserveFloat32`). Without it a driver may
   * assume no float is NaN or infinite. Needs Vulkan 1.2 or
   * `VK_KHR_shader_float_controls`.
   */
  readonly infNanPreserve32: boolean;
  /** The same for 16-bit floats (`shaderSignedZeroInfNanPreserveFloat16`). */
  readonly infNanPreserve16: boolean;
}

/** The device limits compute work is checked against before it reaches the driver. */
export interface VulkanLimits {
  /** The largest range one storage-buffer binding may span, in bytes. */
  readonly maxStorageBufferRange: number;
  /** The largest push-constant block, in bytes. */
  readonly maxPushConstantsSize: number;
  /** The most storage buffers one compute shader may bind. */
  readonly maxStorageBuffers: number;
  /** The most workgroups along each axis of one dispatch. */
  readonly maxWorkgroupCount: readonly [number, number, number];
  /** The most threads in one workgroup. */
  readonly maxWorkgroupThreads: number;
  /** The most threads along each axis of one workgroup. */
  readonly maxWorkgroupSize: readonly [number, number, number];
  /** Storage-buffer binding offsets must be a multiple of this many bytes. */
  readonly storageBufferAlignment: number;
}

/** Options for {@link openDevice}. */
export interface VulkanDeviceOptions {
  /** A stand-in for the loader; `null` behaves as if none is installed. */
  readonly library?: VulkanLibrary | null;
  /** Use timeline semaphores when the device supports them. Defaults to true. */
  readonly timeline?: boolean;
  /** Physical device index; defaults to `FINO_VULKAN_DEVICE`, then the best-ranked device. */
  readonly deviceIndex?: number;
  /** How long the device may make no progress before it is treated as hung. Defaults to 60 s. */
  readonly waitTimeoutMs?: number;
  /** The longest single native wait. Defaults to 100 ms. */
  readonly waitSliceMs?: number;
  /**
   * Monotonic milliseconds that `waitTimeoutMs` is measured on. Defaults to
   * `performance.now`; tests and simulations inject one to make hang
   * detection independent of how promptly the Realm is scheduled.
   */
  readonly clock?: () => number;
  /**
   * Why the caller cannot use the chosen device, or null if it can. A device
   * refused this way is destroyed before it is returned, and its reason
   * becomes the reason there is no device.
   */
  readonly accept?: (info: VulkanDeviceInfo) => string | null;
}

/** Native objects the device still holds. */
export interface VulkanUsage {
  readonly buffers: number;
  readonly bufferBytes: number;
  readonly pipelines: number;
  readonly queues: number;
  /** Submissions not yet retired. */
  readonly pending: number;
  /** Compilations not yet settled. */
  readonly compiling: number;
  /** Recordings not yet released. */
  readonly recordings: number;
}

/**
 * A compute program for {@link VulkanDevice.compile}. Its storage buffers are
 * bindings `0..bindings-1` of descriptor set 0, and its parameters, if any,
 * one push-constant block of `paramBytes` at offset 0.
 */
export interface VulkanProgram {
  /** The SPIR-V module. It is copied, so the caller may reuse the array at once. */
  readonly words: Uint32Array;
  /** The `GLCompute` entry point to run. */
  readonly entry: string;
  /** Storage buffers each dispatch binds. */
  readonly bindings: number;
  /** Bytes of the push-constant block each dispatch supplies, a multiple of 4. */
  readonly paramBytes: number;
}

/** Where a buffer lives: mapped host-visible memory, or device-local memory. */
export type VulkanMemory = 'host' | 'device';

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

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_SLICE_MS = 100;
const COMMAND_POOL_TRANSIENT = 0x1;
const ONE_TIME_SUBMIT = 0x1;
const SIMULTANEOUS_USE = 0x4;
const INSTANCE_ENUMERATE_PORTABILITY = 0x1;
const SEMAPHORE_TIMELINE = 1;
const EXTENSION_STRIDE = 260;
const RANK: Record<string, number> = { discrete: 4, integrated: 3, virtual: 2, cpu: 1, other: 0 };
// The SPIR-V each core version must accept: 1.0, 1.3, 1.5, then 1.6.
const SPIRV_FOR_MINOR = [0x10000, 0x10300, 0x10500, 0x10600];
// Initial descriptor pool capacity; a pool grows only to fit one submission.
const POOL_SETS = 16;
const POOL_DESCRIPTORS = 64;

function limitsOf(properties: ArrayBuffer): VulkanLimits {
  const base = VkPhysicalDeviceProperties.offsetOf('limits');
  const u32 = (field: string) => VkPhysicalDeviceLimits.u32(properties, field, base);
  const triple = (field: string) =>
    Object.freeze([u32(`${field}0`), u32(`${field}1`), u32(`${field}2`)] as const);
  return Object.freeze({
    maxStorageBufferRange: u32('maxStorageBufferRange'),
    maxPushConstantsSize: u32('maxPushConstantsSize'),
    maxStorageBuffers: u32('maxPerStageDescriptorStorageBuffers'),
    maxWorkgroupCount: triple('maxComputeWorkGroupCount'),
    maxWorkgroupThreads: u32('maxComputeWorkGroupInvocations'),
    maxWorkgroupSize: triple('maxComputeWorkGroupSize'),
    storageBufferAlignment: Math.max(
      1,
      Number(VkPhysicalDeviceLimits.u64(properties, 'minStorageBufferOffsetAlignment', base)),
    ),
  });
}

function slot(bytes = 8): Uint8Array {
  return new Uint8Array(bytes);
}

function readU32(out: Uint8Array): number {
  return new DataView(out.buffer, out.byteOffset, 4).getUint32(0, true);
}

function readU64(out: Uint8Array, at = 0): bigint {
  return new DataView(out.buffer, out.byteOffset, out.byteLength).getBigUint64(at, true);
}

/** A dispatchable handle as the pointer value FFI passes. */
function readPointer(out: Uint8Array, at = 0): NativePointer {
  return out.slice(at, at + 8).buffer;
}

function pointerValue(pointer: NativePointer): bigint {
  if (!pointer) return 0n;
  const view =
    pointer instanceof ArrayBuffer
      ? new DataView(pointer)
      : new DataView(pointer.buffer, pointer.byteOffset, 8);
  return view.getBigUint64(0, true);
}

function names(buffer: Uint8Array, count: number): string[] {
  const decoder = new TextDecoder();
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const bytes = buffer.subarray(i * EXTENSION_STRIDE, i * EXTENSION_STRIDE + 256);
    const end = bytes.indexOf(0);
    out.push(decoder.decode(bytes.subarray(0, end < 0 ? 256 : end)));
  }
  return out;
}

/** Enumerate extension names with Vulkan's count-then-fill protocol. */
function extensions(
  call: string,
  enumerate: (count: Uint8Array, out: Uint8Array | null) => number,
) {
  const count = slot(4);
  check(call, enumerate(count, null));
  const n = readU32(count);
  if (n === 0) return [];
  const buffer = new Uint8Array(EXTENSION_STRIDE * n);
  const result = enumerate(count, buffer);
  if (result !== VkResult.Incomplete) check(call, result);
  return names(buffer, Math.min(n, readU32(count)));
}

function positive(value: number | undefined, fallback: number, what: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`Vulkan ${what} must be a positive, finite number of milliseconds`);
  }
  return value;
}

function deviceIndex(option: number | undefined): number | null {
  const raw = option ?? (env.FINO_VULKAN_DEVICE ? Number(env.FINO_VULKAN_DEVICE) : undefined);
  if (raw === undefined) return null;
  if (!Number.isSafeInteger(raw) || raw < 0) {
    throw new RangeError(`Vulkan device index must be a non-negative integer, got ${String(raw)}`);
  }
  return raw;
}

interface Candidate {
  handle: NativePointer;
  index: number;
  type: (typeof DEVICE_TYPES)[number];
  family: number;
  properties: ArrayBuffer;
}

function describe(lib: VulkanLibrary, handle: NativePointer, index: number): Candidate {
  const properties = new ArrayBuffer(VkPhysicalDeviceProperties.size);
  lib.symbols.vkGetPhysicalDeviceProperties(handle, new Uint8Array(properties));
  const count = slot(4);
  lib.symbols.vkGetPhysicalDeviceQueueFamilyProperties(handle, count, null);
  const n = readU32(count);
  const families = new Uint8Array(VkQueueFamilyProperties.size * Math.max(1, n));
  lib.symbols.vkGetPhysicalDeviceQueueFamilyProperties(handle, count, families);
  // A compute family without graphics is usually the dedicated async-compute queue.
  let family = -1;
  for (let i = 0; i < Math.min(n, readU32(count)); i++) {
    const flags = VkQueueFamilyProperties.u32(
      families,
      'queueFlags',
      i * VkQueueFamilyProperties.size,
    );
    if ((flags & QueueFlags.Compute) === 0) continue;
    if (family < 0 || (flags & QueueFlags.Graphics) === 0) family = i;
    if ((flags & QueueFlags.Graphics) === 0) break;
  }
  const type = DEVICE_TYPES[VkPhysicalDeviceProperties.u32(properties, 'deviceType')] ?? 'other';
  return { handle, index, type, family, properties };
}

/** The physical devices, or an empty list when the instance has none. */
function physicalDevices(lib: VulkanLibrary, instance: NativePointer): NativePointer[] {
  const count = slot(4);
  check(
    'vkEnumeratePhysicalDevices',
    lib.symbols.vkEnumeratePhysicalDevices(instance, count, null),
  );
  const n = readU32(count);
  if (n === 0) return [];
  const handles = new Uint8Array(8 * n);
  const result = lib.symbols.vkEnumeratePhysicalDevices(instance, count, handles);
  if (result !== VkResult.Incomplete) check('vkEnumeratePhysicalDevices', result);
  return Array.from({ length: Math.min(n, readU32(count)) }, (_, i) => readPointer(handles, i * 8));
}

/** Pick the requested device, or the best-ranked one with a compute queue. */
function choose(candidates: Candidate[], requested: number | null): Candidate | string {
  if (requested !== null) {
    const chosen = candidates[requested];
    if (!chosen) {
      throw new RangeError(
        `Vulkan device ${requested} does not exist; ${candidates.length} are present`,
      );
    }
    return chosen.family >= 0 ? chosen : `Vulkan device ${requested} has no compute queue`;
  }
  const usable = candidates.filter((candidate) => candidate.family >= 0);
  if (usable.length === 0) return 'no Vulkan device has a compute queue';
  return usable.reduce((best, next) => (RANK[next.type]! > RANK[best.type]! ? next : best));
}

/** Whether the device supports timeline semaphores, queried through `vkGetPhysicalDeviceFeatures2`. */
function supportsTimeline(lib: VulkanLibrary, device: Candidate): boolean {
  const arena = new Arena();
  const timeline = arena.struct(VkPhysicalDeviceTimelineSemaphoreFeatures, {
    sType: StructureType.PhysicalDeviceTimelineSemaphoreFeatures,
  });
  const features = arena.struct(VkPhysicalDeviceFeatures2, {
    sType: StructureType.PhysicalDeviceFeatures2,
    pNext: timeline,
  });
  lib.symbols.vkGetPhysicalDeviceFeatures2(device.handle, new Uint8Array(features));
  return VkPhysicalDeviceTimelineSemaphoreFeatures.u32(timeline, 'timelineSemaphore') !== 0;
}

/** A NUL-terminated string from `size` bytes at `offset` of `buffer`. */
function cString(buffer: ArrayBuffer, offset: number, size: number): string {
  const bytes = new Uint8Array(buffer, offset, size);
  const end = bytes.indexOf(0);
  return new TextDecoder().decode(bytes.subarray(0, end < 0 ? size : end));
}

/**
 * Which driver implements `chosen`, at API minor version `minor`. The
 * driver properties are queried only where Vulkan 1.2 or their extension
 * makes chaining them valid.
 */
function queryDriver(
  lib: VulkanLibrary,
  chosen: Candidate,
  minor: number,
  available: readonly string[],
  arena: Arena,
): VulkanDriverIdentity {
  const version = VkPhysicalDeviceProperties.u32(chosen.properties, 'driverVersion');
  if (minor < 1 || (minor < 2 && !available.includes('VK_KHR_driver_properties'))) {
    return { id: null, name: '', version };
  }
  const driver = arena.struct(VkPhysicalDeviceDriverProperties, {
    sType: StructureType.PhysicalDeviceDriverProperties,
  });
  const properties = arena.struct(VkPhysicalDeviceProperties2, {
    sType: StructureType.PhysicalDeviceProperties2,
    pNext: driver,
  });
  lib.symbols.vkGetPhysicalDeviceProperties2(chosen.handle, new Uint8Array(properties));
  return {
    id: VkPhysicalDeviceDriverProperties.u32(driver, 'driverID'),
    name: cString(driver, VkPhysicalDeviceDriverProperties.offsetOf('driverName'), 256),
    version,
  };
}

/** What {@link queryFeatures} found, and what device creation must enable to use it. */
interface FeaturePlan {
  readonly features: VulkanFeatures;
  /** Device extensions to enable. */
  readonly extensions: string[];
  /** Feature structures to chain into `VkDeviceCreateInfo`, with what to enable set. */
  readonly chain: ArrayBuffer[];
}

/**
 * The optional features `chosen` supports at API minor version `minor`
 * (the older of the device's and the instance's), and how to enable them.
 * A feature structure is queried only where its version or extension makes
 * it valid to: chaining an unknown structure is itself invalid usage.
 */
function queryFeatures(
  lib: VulkanLibrary,
  chosen: Candidate,
  minor: number,
  available: readonly string[],
  arena: Arena,
): FeaturePlan {
  const extensions: string[] = [];
  const storageBufferClass =
    minor >= 1 || available.includes('VK_KHR_storage_buffer_storage_class');
  if (minor < 1 && storageBufferClass) extensions.push('VK_KHR_storage_buffer_storage_class');
  // vkGetPhysicalDeviceFeatures2 and 16-bit storage are Vulkan 1.1.
  if (minor < 1) {
    return {
      features: {
        int8Storage: false,
        halfStorage: false,
        storageBufferClass,
        infNanPreserve32: false,
        infNanPreserve16: false,
      },
      extensions,
      chain: [],
    };
  }
  const has = (extension: string) => minor >= 2 || available.includes(extension);
  let infNanPreserve32 = false;
  let infNanPreserve16 = false;
  if (has('VK_KHR_shader_float_controls')) {
    const controls = arena.struct(VkPhysicalDeviceFloatControlsProperties, {
      sType: StructureType.PhysicalDeviceFloatControlsProperties,
    });
    const properties = arena.struct(VkPhysicalDeviceProperties2, {
      sType: StructureType.PhysicalDeviceProperties2,
      pNext: controls,
    });
    lib.symbols.vkGetPhysicalDeviceProperties2(chosen.handle, new Uint8Array(properties));
    const preserves = (bits: 16 | 32) =>
      VkPhysicalDeviceFloatControlsProperties.u32(
        controls,
        `shaderSignedZeroInfNanPreserveFloat${bits}`,
      ) !== 0;
    infNanPreserve32 = preserves(32);
    infNanPreserve16 = preserves(16);
    if (minor < 2 && infNanPreserve32) extensions.push('VK_KHR_shader_float_controls');
  }
  const storage16 = arena.struct(VkPhysicalDevice16BitStorageFeatures, {
    sType: StructureType.PhysicalDevice16BitStorageFeatures,
  });
  const storage8 = has('VK_KHR_8bit_storage')
    ? arena.struct(VkPhysicalDevice8BitStorageFeatures, {
        sType: StructureType.PhysicalDevice8BitStorageFeatures,
        pNext: storage16,
      })
    : null;
  const arithmetic = has('VK_KHR_shader_float16_int8')
    ? arena.struct(VkPhysicalDeviceShaderFloat16Int8Features, {
        sType: StructureType.PhysicalDeviceShaderFloat16Int8Features,
        pNext: storage8 ?? storage16,
      })
    : null;
  const core = arena.struct(VkPhysicalDeviceFeatures2, {
    sType: StructureType.PhysicalDeviceFeatures2,
    pNext: arithmetic ?? storage8 ?? storage16,
  });
  lib.symbols.vkGetPhysicalDeviceFeatures2(chosen.handle, new Uint8Array(core));
  const int16Offset = VkPhysicalDeviceFeatures2.offsetOf('features') + CORE_FEATURE.shaderInt16;
  const flag = (
    struct: ArrayBuffer | null,
    type: typeof VkPhysicalDevice16BitStorageFeatures,
    field: string,
  ) => struct !== null && type.u32(struct, field) !== 0;
  const int8Storage =
    flag(arithmetic, VkPhysicalDeviceShaderFloat16Int8Features, 'shaderInt8') &&
    flag(storage8, VkPhysicalDevice8BitStorageFeatures, 'storageBuffer8BitAccess');
  const halfStorage =
    flag(arithmetic, VkPhysicalDeviceShaderFloat16Int8Features, 'shaderFloat16') &&
    flag(storage16, VkPhysicalDevice16BitStorageFeatures, 'storageBuffer16BitAccess') &&
    new DataView(core).getUint32(int16Offset, true) !== 0;
  if (minor < 2) {
    if (int8Storage) extensions.push('VK_KHR_8bit_storage');
    if (int8Storage || halfStorage) extensions.push('VK_KHR_shader_float16_int8');
  }
  // Request exactly the features used, and only from structures whose feature is used.
  const chain: ArrayBuffer[] = [];
  if (int8Storage || halfStorage) {
    chain.push(
      arena.struct(VkPhysicalDeviceShaderFloat16Int8Features, {
        sType: StructureType.PhysicalDeviceShaderFloat16Int8Features,
        shaderFloat16: halfStorage ? 1 : 0,
        shaderInt8: int8Storage ? 1 : 0,
      }),
    );
  }
  if (int8Storage) {
    chain.push(
      arena.struct(VkPhysicalDevice8BitStorageFeatures, {
        sType: StructureType.PhysicalDevice8BitStorageFeatures,
        storageBuffer8BitAccess: 1,
      }),
    );
  }
  if (halfStorage) {
    chain.push(
      arena.struct(VkPhysicalDevice16BitStorageFeatures, {
        sType: StructureType.PhysicalDevice16BitStorageFeatures,
        storageBuffer16BitAccess: 1,
      }),
    );
    const enabled = arena.struct(VkPhysicalDeviceFeatures2, {
      sType: StructureType.PhysicalDeviceFeatures2,
    });
    new DataView(enabled).setUint32(int16Offset, 1, true);
    chain.push(enabled);
  }
  return {
    features: { int8Storage, halfStorage, storageBufferClass, infNanPreserve32, infNanPreserve16 },
    extensions,
    chain,
  };
}

/** Link `structs` through their `pNext` fields, in order, and return the first. */
function linkChain(structs: readonly ArrayBuffer[]): ArrayBuffer | null {
  structs.forEach((struct, index) => {
    const next = structs[index + 1];
    // Every chained structure starts with sType, then pNext at offset 8.
    new DataView(struct).setBigUint64(8, next ? Pointer.addr(next) : 0n, true);
  });
  return structs[0] ?? null;
}

interface MemoryType {
  readonly flags: number;
  /** Bytes in the type's heap; a larger allocation is invalid usage, not an error result. */
  readonly heapSize: bigint;
}

function memoryTypes(lib: VulkanLibrary, physical: NativePointer): MemoryType[] {
  const properties = new ArrayBuffer(VkPhysicalDeviceMemoryProperties.size);
  lib.symbols.vkGetPhysicalDeviceMemoryProperties(physical, new Uint8Array(properties));
  const count = Math.min(32, VkPhysicalDeviceMemoryProperties.u32(properties, 'memoryTypeCount'));
  const base = VkPhysicalDeviceMemoryProperties.offsetOf('memoryTypes');
  const heaps = VkPhysicalDeviceMemoryProperties.offsetOf('memoryHeaps');
  const view = new DataView(properties);
  return Array.from({ length: count }, (_, i) => ({
    flags: view.getUint32(base + i * 8, true),
    heapSize: view.getBigUint64(
      heaps + Math.min(15, view.getUint32(base + i * 8 + 4, true)) * 16,
      true,
    ),
  }));
}

function createInstance(lib: VulkanLibrary): { instance: NativePointer; api: number } | string {
  const version = slot(4);
  check('vkEnumerateInstanceVersion', lib.symbols.vkEnumerateInstanceVersion(version));
  const [major, minor] = versionOf(readU32(version));
  const api = major > 1 || minor >= 2 ? makeVersion(1, 2) : makeVersion(1, Math.min(minor, 1));
  // MoltenVK is a portability driver, which the loader lists only on request.
  const available = extensions('vkEnumerateInstanceExtensionProperties', (count, out) =>
    lib.symbols.vkEnumerateInstanceExtensionProperties(null, count, out),
  );
  const portability = available.includes('VK_KHR_portability_enumeration');
  const enabled = portability ? ['VK_KHR_portability_enumeration'] : [];
  const arena = new Arena();
  const info = arena.struct(VkInstanceCreateInfo, {
    sType: StructureType.InstanceCreateInfo,
    flags: portability ? INSTANCE_ENUMERATE_PORTABILITY : 0,
    pApplicationInfo: arena.struct(VkApplicationInfo, {
      sType: StructureType.ApplicationInfo,
      pApplicationName: arena.cstring('fino'),
      pEngineName: arena.cstring('fino'),
      apiVersion: api,
    }),
    enabledExtensionCount: enabled.length,
    ppEnabledExtensionNames: arena.cstrings(enabled),
  });
  const out = slot();
  const result = lib.symbols.vkCreateInstance(info, null, out);
  // The loader reports a missing or unusable driver this way.
  if (result === VkResult.IncompatibleDriver || result === VkResult.InitializationFailed) {
    return `vkCreateInstance found no usable Vulkan driver (${new VulkanError('vkCreateInstance', result).code})`;
  }
  check('vkCreateInstance', result);
  return { instance: readPointer(out), api };
}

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
      describe(lib, handle, index),
    );
    if (candidates.length === 0) {
      lib.symbols.vkDestroyInstance(instance, null);
      return { device: null, reason: 'the Vulkan loader found no physical device' };
    }
    const chosen = choose(candidates, requested);
    if (typeof chosen === 'string') {
      lib.symbols.vkDestroyInstance(instance, null);
      return { device: null, reason: chosen };
    }
    const device = createDevice(
      lib,
      instance,
      api,
      chosen,
      options.timeline !== false,
      { waitTimeoutMs, waitSliceMs, clock },
      options.accept,
    );
    if (typeof device === 'string') {
      lib.symbols.vkDestroyInstance(instance, null);
      return { device: null, reason: device };
    }
    return { device, reason: null };
  } catch (error) {
    lib.symbols.vkDestroyInstance(instance, null);
    throw error;
  }
}

/** Open a compute device, or return null when Vulkan or a device is missing. */
export function openDevice(options: VulkanDeviceOptions = {}): VulkanDevice | null {
  return tryOpenDevice(options).device;
}

function createDevice(
  lib: VulkanLibrary,
  instance: NativePointer,
  instanceApi: number,
  chosen: Candidate,
  wantTimeline: boolean,
  waits: { waitTimeoutMs: number; waitSliceMs: number; clock: () => number },
  accept: VulkanDeviceOptions['accept'],
): VulkanDevice | string {
  const deviceApi = VkPhysicalDeviceProperties.u32(chosen.properties, 'apiVersion');
  const [major, minor] = versionOf(deviceApi);
  const modern = (v: number) => {
    const [a, b] = versionOf(v);
    return a > 1 || b >= 2;
  };
  const timeline =
    wantTimeline && modern(instanceApi) && modern(deviceApi) && supportsTimeline(lib, chosen);
  const available = extensions('vkEnumerateDeviceExtensionProperties', (count, out) =>
    lib.symbols.vkEnumerateDeviceExtensionProperties(chosen.handle, null, count, out),
  );
  // A portability driver must have its subset extension enabled explicitly.
  const portability = available.includes('VK_KHR_portability_subset');
  // The device runs at the older of the version it reports and the one requested.
  const [, instanceMinor] = versionOf(instanceApi);
  const effective = major > 1 ? instanceMinor : Math.min(minor, instanceMinor);
  const arena = new Arena();
  const plan = queryFeatures(lib, chosen, effective, available, arena);
  const driver = queryDriver(lib, chosen, effective, available, arena);
  const enabled = [...(portability ? ['VK_KHR_portability_subset'] : []), ...plan.extensions];
  const chain = [...plan.chain];
  if (timeline) {
    chain.push(
      arena.struct(VkPhysicalDeviceTimelineSemaphoreFeatures, {
        sType: StructureType.PhysicalDeviceTimelineSemaphoreFeatures,
        timelineSemaphore: 1,
      }),
    );
  }

  const info = arena.struct(VkDeviceCreateInfo, {
    sType: StructureType.DeviceCreateInfo,
    // An unrequested feature is a validation error at first use, not a fallback.
    pNext: linkChain(chain),
    queueCreateInfoCount: 1,
    pQueueCreateInfos: arena.struct(VkDeviceQueueCreateInfo, {
      sType: StructureType.DeviceQueueCreateInfo,
      queueFamilyIndex: chosen.family,
      queueCount: 1,
      pQueuePriorities: arena.f32s([1]),
    }),
    enabledExtensionCount: enabled.length,
    ppEnabledExtensionNames: arena.cstrings(enabled),
  });
  const out = slot();
  check('vkCreateDevice', lib.symbols.vkCreateDevice(chosen.handle, info, null, out));
  const device = readPointer(out);
  try {
    const queueOut = slot();
    lib.symbols.vkGetDeviceQueue(device, chosen.family, 0, queueOut);
    const types = memoryTypes(lib, chosen.handle);
    const unified =
      MemoryProperty.DeviceLocal | MemoryProperty.HostVisible | MemoryProperty.HostCoherent;
    const info: VulkanDeviceInfo = Object.freeze({
      name:
        cString(chosen.properties, VkPhysicalDeviceProperties.offsetOf('deviceName'), 256) ||
        'Vulkan device',
      type: chosen.type,
      vendorId: VkPhysicalDeviceProperties.u32(chosen.properties, 'vendorID'),
      apiVersion: `${major}.${minor}`,
      unifiedMemory: types.some((type) => (type.flags & unified) === unified),
      sync: timeline ? 'timeline' : 'fence',
      portability,
      spirvVersion: SPIRV_FOR_MINOR[Math.min(effective, SPIRV_FOR_MINOR.length - 1)]!,
      limits: limitsOf(chosen.properties),
      features: Object.freeze(plan.features),
      driver: Object.freeze(driver),
    });
    const refused = accept?.(info) ?? null;
    if (refused !== null) {
      lib.symbols.vkDestroyDevice(device, null);
      return refused;
    }
    // Last, so nothing after it can throw while its wait is outstanding.
    const probe = probeWaits(lib, device);
    if (typeof probe === 'string') {
      lib.symbols.vkDestroyDevice(device, null);
      return probe;
    }
    return new VulkanDevice({
      lib,
      instance,
      device,
      queue: readPointer(queueOut),
      family: chosen.family,
      types,
      info,
      probe,
      ...waits,
    });
  } catch (error) {
    lib.symbols.vkDestroyDevice(device, null);
    throw error;
  }
}

/**
 * Check that this Realm can run a native wait off the event loop before any
 * work depends on one. Async FFI is unavailable in a sandbox Realm, whose
 * thread-local policy does not cover the shared blocking pool, and a device
 * that cannot wait can never tell when its work is done. Returns the reason
 * on refusal; otherwise a promise that settles once the probe has returned
 * and released its fence, which dispose awaits before destroying the device.
 */
function probeWaits(lib: VulkanLibrary, device: NativePointer): Promise<void> | string {
  const out = slot();
  const info = new ArrayBuffer(VkFenceCreateInfo.size);
  VkFenceCreateInfo.write(info, { sType: StructureType.FenceCreateInfo });
  check('vkCreateFence', lib.symbols.vkCreateFence(device, info, null, out));
  const fences = BigUint64Array.of(readU64(out));
  const release = () => lib.symbols.vkDestroyFence(device, fences[0]!, null);
  let waiting: Promise<number>;
  try {
    // An unsignalled fence and a zero timeout: the wait returns VK_TIMEOUT at once.
    waiting = lib.symbols.vkWaitForFences(device, 1, fences, 1, 0n);
  } catch (error) {
    release();
    const detail = error instanceof Error ? error.message : String(error);
    return `Vulkan needs native waits off the event loop, which this Realm cannot run: ${detail}`;
  }
  return waiting.then(release, release);
}

/** Native objects behind one buffer. */
interface BufferHandles {
  buffer: bigint;
  memory: bigint;
  mapped: NativePointer;
}

/** Native objects behind one pipeline. */
interface PipelineHandles {
  pipeline: bigint;
  layout: bigint;
  /** Zero when the pipeline binds no buffers. */
  setLayout: bigint;
}

/** A descriptor pool and what it can hold; reset and reused once its submission retires. */
interface DescriptorPool {
  readonly pool: bigint;
  readonly sets: number;
  readonly descriptors: number;
}

/** Native objects behind one queue. */
interface QueueHandles {
  pool: bigint;
  semaphore: bigint;
  fences: bigint[];
  /** Descriptor pools no pending submission uses. */
  descriptorPools: DescriptorPool[];
}

/** Native objects behind one recording, and the buffers and pipelines it names. */
interface RecordingHandles {
  readonly commandBuffer: NativePointer;
  readonly descriptors: DescriptorPool | null;
  readonly uses: readonly Held<unknown>[];
}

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

/** A program checked against its module and the device. */
interface CheckedProgram {
  readonly words: Uint32Array;
  readonly entry: string;
  readonly bindings: number;
  readonly paramBytes: number;
  readonly workgroup: readonly [number, number, number];
}

/** Whether `work` settles within `ms`; the timer never outlives the answer. */
async function within(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([work.then(() => true), expired]);
  } finally {
    clearTimeout(timer);
  }
}

// Module-private accessors, assigned in each class's static block.
let bufferState: (buffer: VulkanBuffer) => { device: VulkanDevice; held: Held<BufferHandles> };
let pipelineState: (pipeline: VulkanPipeline) => {
  device: VulkanDevice;
  held: Held<PipelineHandles>;
};
let queueShutdown: (queue: VulkanQueue) => Promise<void>;
let queueAbandon: (queue: VulkanQueue, error: VulkanError, release: boolean) => void;
let queuePending: (queue: VulkanQueue) => number;
let deviceLive: (device: VulkanDevice) => void;
let deviceParts: (device: VulkanDevice) => DeviceParts;
let deviceFail: (device: VulkanDevice, error: VulkanError, release: boolean) => void;
let deviceDestroyed: (device: VulkanDevice) => boolean;
let deviceProgress: (device: VulkanDevice, now?: number) => number;
let deviceUnobservedProgress: (device: VulkanDevice, except: VulkanQueue) => boolean;
let queueUnobservedProgress: (queue: VulkanQueue) => boolean;
let deviceRecordings: (device: VulkanDevice) => Set<VulkanRecording>;
let recordingState: (recording: VulkanRecording) => {
  queue: VulkanQueue;
  held: Held<RecordingHandles>;
};

interface DeviceParts {
  lib: VulkanLibrary;
  instance: NativePointer;
  device: NativePointer;
  queue: NativePointer;
  family: number;
  types: MemoryType[];
  info: VulkanDeviceInfo;
  /** Settles once the open-time wait probe has returned and released its fence. */
  probe: Promise<void>;
  waitTimeoutMs: number;
  waitSliceMs: number;
  /** Monotonic milliseconds for hang detection. */
  clock: () => number;
}

/** A logical device and the instance it came from. Obtain through {@link openDevice}. */
export class VulkanDevice {
  readonly info: VulkanDeviceInfo;
  readonly #parts: DeviceParts;
  readonly #lib: VulkanLibrary;
  readonly #handle: NativePointer;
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
      return new VulkanBuffer(this, held, byteLength, memory);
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
    const queue = new VulkanQueue(this, lib, handles, () => this.#queues.delete(queue));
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
      deviceFail(this, lost, true);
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

  static {
    deviceLive = (device) => device.#live();
    deviceRecordings = (device) => device.#recordings;
    deviceParts = (device) => device.#parts;
    deviceFail = (device, error, release) => {
      if (device.#failure) return;
      device.#failure = error;
      for (const queue of device.#queues) queueAbandon(queue, error, release);
    };
    deviceDestroyed = (device) => device.#destroyed;
    deviceProgress = (device, now) => {
      if (now !== undefined) device.#progress = now;
      return device.#progress;
    };
    deviceUnobservedProgress = (device, except) => {
      for (const queue of device.#queues) {
        if (queue !== except && queueUnobservedProgress(queue)) return true;
      }
      return false;
    };
  }
}

/** A device buffer. Obtain through {@link VulkanDevice.allocate}. */
export class VulkanBuffer {
  readonly byteLength: number;
  readonly memory: VulkanMemory;
  #device: VulkanDevice;
  #held: Held<BufferHandles>;
  #view: ArrayBuffer | null = null;

  static {
    bufferState = (buffer) => ({ device: buffer.#device, held: buffer.#held });
  }

  constructor(
    device: VulkanDevice,
    held: Held<BufferHandles>,
    byteLength: number,
    memory: VulkanMemory,
  ) {
    this.#device = device;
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
    deviceLive(this.#device);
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

/** A compiled compute pipeline. Obtain through {@link VulkanDevice.compile}. */
export class VulkanPipeline {
  readonly entry: string;
  /** Threads per workgroup, as the module declares them. */
  readonly workgroup: readonly [number, number, number];
  /** Storage buffers each dispatch binds. */
  readonly bindings: number;
  /** Bytes of the parameter block each dispatch supplies. */
  readonly paramBytes: number;
  #device: VulkanDevice;
  #held: Held<PipelineHandles>;

  static {
    pipelineState = (pipeline) => ({ device: pipeline.#device, held: pipeline.#held });
  }

  constructor(device: VulkanDevice, held: Held<PipelineHandles>, program: CheckedProgram) {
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

/** A copy of `data`, so the caller may reuse its memory once the call returns. */
function snapshot(data: ArrayBuffer | ArrayBufferView, what: string): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  }
  throw new TypeError(`${what} must be an ArrayBuffer or a view of one`);
}

function range(value: unknown, what: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new RangeError(`Vulkan ${what} must be a non-negative integer, got ${String(value)}`);
  }
  return value as number;
}

/**
 * Commands recorded once for repeated submission. Obtain through
 * {@link VulkanQueue.record}; submit through {@link VulkanQueue.replay}.
 */
export class VulkanRecording {
  #queue: VulkanQueue;
  #held: Held<RecordingHandles>;

  static {
    recordingState = (recording) => ({ queue: recording.#queue, held: recording.#held });
  }

  constructor(queue: VulkanQueue, held: Held<RecordingHandles>) {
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

/**
 * Ordered submission to the device's compute queue. Obtain through
 * {@link VulkanDevice.createQueue}.
 */
export class VulkanQueue {
  #device: VulkanDevice;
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
    queuePending = (queue) => queue.#pending.length;
    queueShutdown = (queue) => queue.#shutdown();
    queueAbandon = (queue, error, release) => queue.#abandon(error, release);
    queueUnobservedProgress = (queue) => queue.#unobservedProgress();
  }

  constructor(device: VulkanDevice, lib: VulkanLibrary, handles: QueueHandles, forget: () => void) {
    this.#device = device;
    this.#lib = lib;
    const native = deviceParts(device).device;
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
    deviceLive(this.#device);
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
        deviceFail(this.#device, error, true);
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
    deviceLive(this.#device);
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
        deviceFail(this.#device, error, true);
      }
      throw error;
    }
    for (const held of uses) held.use();
    this.#held.use();
    const recordings = deviceRecordings(this.#device);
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
    deviceLive(this.#device);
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
        deviceFail(this.#device, error, true);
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
    const { limits } = this.#device.info;
    if (!(command.pipeline instanceof VulkanPipeline)) {
      throw new TypeError(`${at}: the pipeline is not a Vulkan pipeline`);
    }
    const { device, held: pipeline } = pipelineState(command.pipeline);
    if (device !== this.#device)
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
    if (device !== this.#device) throw new TypeError(`${at} belongs to another device`);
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
    const native = deviceParts(this.#device).device;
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
      const timeline = this.#device.info.sync === 'timeline';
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
      check(
        'vkQueueSubmit',
        lib.symbols.vkQueueSubmit(deviceParts(this.#device).queue, 1, info, fence),
      );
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
        deviceParts(this.#device).device,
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
    const native = deviceParts(this.#device).device;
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
    const native = deviceParts(this.#device).device;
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
      this.#lib.symbols.vkCreateFence(deviceParts(this.#device).device, info, null, out),
    );
    return readU64(out);
  }

  #freeCommandBuffer(commandBuffer: NativePointer): void {
    const native = deviceParts(this.#device).device;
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
    const { waitTimeoutMs, waitSliceMs, clock } = deviceParts(this.#device);
    // The clock runs from whichever is later: this pump starting, or the last
    // retirement on any queue of the device.
    const started = clock();
    const idle = () => clock() - Math.max(started, deviceProgress(this.#device));
    try {
      while (this.#pending.length > 0) {
        if (!salvage && this.#device.failure) return;
        const remaining = waitTimeoutMs - idle();
        const slice = BigInt(Math.max(1, Math.ceil(Math.min(waitSliceMs, remaining)))) * 1_000_000n;
        let result: number;
        let call = 'vkWaitSemaphores';
        try {
          this.#waiting = true;
          try {
            if (this.#device.info.sync === 'timeline') {
              result = await this.#waitTimeline(this.#pending[0]!.value, slice);
            } else {
              call = 'vkWaitForFences';
              result = await this.#waitFence(this.#pending[0]!.fence, slice);
            }
          } finally {
            this.#waiting = false;
          }
          const failed = this.#device.failure;
          if (failed && !salvage) {
            // Another queue failed the device during the wait, which deferred this release.
            this.#abandon(failed, failed.result === VkResult.DeviceLost);
            return;
          }
          if (result !== VkResult.Success && result !== VkResult.Timeout) {
            throw new VulkanError(call, result, 'the device failed while work was pending');
          }
          if (this.#retire() > 0) {
            deviceProgress(this.#device, clock());
          } else if (idle() >= waitTimeoutMs) {
            // Another queue's pump may not have run since its work completed:
            // after a stalled turn, this continuation can run first. Work the
            // device finished is progress whether or not its pump has seen it.
            if (deviceUnobservedProgress(this.#device, this)) {
              deviceProgress(this.#device, clock());
              continue;
            }
            if (salvage) return;
            throw new VulkanError(
              call,
              VkResult.Timeout,
              `${this.#device.info.name} made no progress for ${waitTimeoutMs} ms; it is treated as hung`,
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
          deviceFail(this.#device, failure, lost);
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
      return await this.#lib.symbols.vkWaitSemaphores(
        deviceParts(this.#device).device,
        info,
        timeout,
      );
    } finally {
      this.#waitArena = null;
    }
  }

  async #waitFence(fence: bigint, timeout: bigint): Promise<number> {
    const fences = BigUint64Array.of(fence);
    return await this.#lib.symbols.vkWaitForFences(
      deviceParts(this.#device).device,
      1,
      fences,
      1,
      timeout,
    );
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
    const native = deviceParts(this.#device).device;
    if (this.#device.info.sync === 'timeline') {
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
    const native = deviceParts(this.#device).device;
    let reached = -1n;
    if (this.#device.info.sync === 'timeline') {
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
      else this.#lib.symbols.vkDestroyFence(deviceParts(this.#device).device, entry.fence, null);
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
    if (this.#pending.length > 0 && !deviceDestroyed(this.#device)) await this.#drive(true);
  }
}
