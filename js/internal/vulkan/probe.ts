/**
 * internal:vulkan/probe — Vulkan instance creation, physical-device discovery,
 * driver identity, pNext feature probing, and shared handle/type definitions.
 *
 * Isolates instance/device enumeration and feature/limit queries from logical
 * device ownership (`internal:vulkan`), resource handles (`internal:vulkan/resources`),
 * and queue submission (`internal:vulkan/queue`).
 *
 * @internal
 */
import { Pointer } from 'fino:ffi';
import type { NativePointer } from 'fino:ffi';
import { env } from 'internal:process';
import type { Held } from 'internal:concurrency/held';
import { VkResult, VulkanError, check, type VulkanLibrary } from './loader.ts';
import {
  Arena,
  CORE_FEATURE,
  DEVICE_TYPES,
  MemoryProperty,
  QueueFlags,
  StructureType,
  VkApplicationInfo,
  VkDeviceCreateInfo,
  VkDeviceQueueCreateInfo,
  VkFenceCreateInfo,
  VkInstanceCreateInfo,
  VkPhysicalDevice16BitStorageFeatures,
  VkPhysicalDevice8BitStorageFeatures,
  VkPhysicalDeviceDriverProperties,
  VkPhysicalDeviceFeatures2,
  VkPhysicalDeviceFloatControlsProperties,
  VkPhysicalDeviceLimits,
  VkPhysicalDeviceMemoryProperties,
  VkPhysicalDeviceProperties,
  VkPhysicalDeviceProperties2,
  VkPhysicalDeviceShaderFloat16Int8Features,
  VkPhysicalDeviceTimelineSemaphoreFeatures,
  VkQueueFamilyProperties,
  makeVersion,
  versionOf,
} from './structs.ts';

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

/** Options for `openDevice` and `tryOpenDevice`. */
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
 * A compute program for `VulkanDevice.compile`. Its storage buffers are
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

/** Native objects behind one buffer. */
export interface BufferHandles {
  buffer: bigint;
  memory: bigint;
  mapped: NativePointer;
}

/** Native objects behind one pipeline. */
export interface PipelineHandles {
  pipeline: bigint;
  layout: bigint;
  /** Zero when the pipeline binds no buffers. */
  setLayout: bigint;
}

/** A descriptor pool and what it can hold; reset and reused once its submission retires. */
export interface DescriptorPool {
  readonly pool: bigint;
  readonly sets: number;
  readonly descriptors: number;
}

/** Native objects behind one queue. */
export interface QueueHandles {
  pool: bigint;
  semaphore: bigint;
  fences: bigint[];
  /** Descriptor pools no pending submission uses. */
  descriptorPools: DescriptorPool[];
}

/** Native objects behind one recording, and the buffers and pipelines it names. */
export interface RecordingHandles {
  readonly commandBuffer: NativePointer;
  readonly descriptors: DescriptorPool | null;
  readonly uses: readonly Held<unknown>[];
}

/** A program checked against its module and the device. */
export interface CheckedProgram {
  readonly words: Uint32Array;
  readonly entry: string;
  readonly bindings: number;
  readonly paramBytes: number;
  readonly workgroup: readonly [number, number, number];
}

/** One physical device candidate discovered on an instance. */
export interface Candidate {
  handle: NativePointer;
  index: number;
  type: (typeof DEVICE_TYPES)[number];
  family: number;
  properties: ArrayBuffer;
}

/** What {@link queryFeatures} found, and what device creation must enable to use it. */
export interface FeaturePlan {
  readonly features: VulkanFeatures;
  /** Device extensions to enable. */
  readonly extensions: string[];
  /** Feature structures to chain into `VkDeviceCreateInfo`, with what to enable set. */
  readonly chain: ArrayBuffer[];
}

/** Memory type flags and heap capacity for one physical-device memory type. */
export interface MemoryType {
  readonly flags: number;
  /** Bytes in the type's heap; a larger allocation is invalid usage, not an error result. */
  readonly heapSize: bigint;
}

/** All native handles and configuration needed to construct a `VulkanDevice`. */
export interface DeviceParts {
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

export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_SLICE_MS = 100;

const INSTANCE_ENUMERATE_PORTABILITY = 0x1;
const EXTENSION_STRIDE = 260;
const RANK: Record<string, number> = { discrete: 4, integrated: 3, virtual: 2, cpu: 1, other: 0 };
// The SPIR-V each core version must accept: 1.0, 1.3, 1.5, then 1.6.
const SPIRV_FOR_MINOR = [0x10000, 0x10300, 0x10500, 0x10600];

export function slot(bytes = 8): Uint8Array {
  return new Uint8Array(bytes);
}

export function readU32(out: Uint8Array): number {
  return new DataView(out.buffer, out.byteOffset, 4).getUint32(0, true);
}

export function readU64(out: Uint8Array, at = 0): bigint {
  return new DataView(out.buffer, out.byteOffset, out.byteLength).getBigUint64(at, true);
}

/** A dispatchable handle as the pointer value FFI passes. */
export function readPointer(out: Uint8Array, at = 0): NativePointer {
  return out.slice(at, at + 8).buffer;
}

export function pointerValue(pointer: NativePointer): bigint {
  if (!pointer) return 0n;
  const view =
    pointer instanceof ArrayBuffer
      ? new DataView(pointer)
      : new DataView(pointer.buffer, pointer.byteOffset, 8);
  return view.getBigUint64(0, true);
}

export function range(value: unknown, what: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new RangeError(`Vulkan ${what} must be a non-negative integer, got ${String(value)}`);
  }
  return value as number;
}

/** A copy of `data`, so the caller may reuse its memory once the call returns. */
export function snapshot(data: ArrayBuffer | ArrayBufferView, what: string): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
  }
  throw new TypeError(`${what} must be an ArrayBuffer or a view of one`);
}

/** Whether `work` settles within `ms`; the timer never outlives the answer. */
export async function within(work: Promise<unknown>, ms: number): Promise<boolean> {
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

export function positive(value: number | undefined, fallback: number, what: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new RangeError(`Vulkan ${what} must be a positive, finite number of milliseconds`);
  }
  return value;
}

export function deviceIndex(option: number | undefined): number | null {
  const raw = option ?? (env.FINO_VULKAN_DEVICE ? Number(env.FINO_VULKAN_DEVICE) : undefined);
  if (raw === undefined) return null;
  if (!Number.isSafeInteger(raw) || raw < 0) {
    throw new RangeError(`Vulkan device index must be a non-negative integer, got ${String(raw)}`);
  }
  return raw;
}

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
export function extensions(
  call: string,
  enumerate: (count: Uint8Array, out: Uint8Array | null) => number,
): string[] {
  const count = slot(4);
  check(call, enumerate(count, null));
  const n = readU32(count);
  if (n === 0) return [];
  const buffer = new Uint8Array(EXTENSION_STRIDE * n);
  const result = enumerate(count, buffer);
  if (result !== VkResult.Incomplete) check(call, result);
  return names(buffer, Math.min(n, readU32(count)));
}

/** Read properties and locate the best compute queue family for one physical device. */
export function describePhysicalDevice(
  lib: VulkanLibrary,
  handle: NativePointer,
  index: number,
): Candidate {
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
export function physicalDevices(lib: VulkanLibrary, instance: NativePointer): NativePointer[] {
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
export function choosePhysicalDevice(
  candidates: Candidate[],
  requested: number | null,
): Candidate | string {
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
export function queryDriver(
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

/**
 * The optional features `chosen` supports at API minor version `minor`
 * (the older of the device's and the instance's), and how to enable them.
 * A feature structure is queried only where its version or extension makes
 * it valid to: chaining an unknown structure is itself invalid usage.
 */
export function queryFeatures(
  lib: VulkanLibrary,
  chosen: Candidate,
  minor: number,
  available: readonly string[],
  arena: Arena,
): FeaturePlan {
  const enabledExtensions: string[] = [];
  const storageBufferClass =
    minor >= 1 || available.includes('VK_KHR_storage_buffer_storage_class');
  if (minor < 1 && storageBufferClass)
    enabledExtensions.push('VK_KHR_storage_buffer_storage_class');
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
      extensions: enabledExtensions,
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
    if (minor < 2 && infNanPreserve32) enabledExtensions.push('VK_KHR_shader_float_controls');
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
    if (int8Storage) enabledExtensions.push('VK_KHR_8bit_storage');
    if (int8Storage || halfStorage) enabledExtensions.push('VK_KHR_shader_float16_int8');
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
    extensions: enabledExtensions,
    chain,
  };
}

/** Link `structs` through their `pNext` fields, in order, and return the first. */
export function linkChain(structs: readonly ArrayBuffer[]): ArrayBuffer | null {
  structs.forEach((struct, index) => {
    const next = structs[index + 1];
    // Every chained structure starts with sType, then pNext at offset 8.
    new DataView(struct).setBigUint64(8, next ? Pointer.addr(next) : 0n, true);
  });
  return structs[0] ?? null;
}

export function memoryTypes(lib: VulkanLibrary, physical: NativePointer): MemoryType[] {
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

export function createInstance(
  lib: VulkanLibrary,
): { instance: NativePointer; api: number } | string {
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
 * Create the logical device for `chosen`, query its memory types and
 * capabilities, check `accept`, and verify off-loop waits. Returns the
 * assembled {@link DeviceParts} or a human-readable refusal reason.
 */
export function createDeviceParts(
  lib: VulkanLibrary,
  instance: NativePointer,
  instanceApi: number,
  chosen: Candidate,
  wantTimeline: boolean,
  waits: { waitTimeoutMs: number; waitSliceMs: number; clock: () => number },
  accept: VulkanDeviceOptions['accept'],
): DeviceParts | string {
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
    const deviceInfo: VulkanDeviceInfo = Object.freeze({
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
    const refused = accept?.(deviceInfo) ?? null;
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
    return {
      lib,
      instance,
      device,
      queue: readPointer(queueOut),
      family: chosen.family,
      types,
      info: deviceInfo,
      probe,
      ...waits,
    };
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
export function probeWaits(lib: VulkanLibrary, device: NativePointer): Promise<void> | string {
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
