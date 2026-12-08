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
 * A device on which no queue retires work for `waitTimeoutMs` is treated as
 * hung: every pending submission rejects with a `VK_TIMEOUT`
 * {@link VulkanError}. `VK_ERROR_DEVICE_LOST` rejects them the same way, and
 * so does a wait that fails for any other reason. Every failure refuses all
 * later work, and only a lost device frees what its pending work held.
 *
 * Lifetimes: closing a buffer or queue stops new work using it, and its
 * native objects are released once the submissions using them have
 * completed. `dispose()` refuses new work, waits for every submission in
 * flight, then destroys what is left in reverse dependency order: queues,
 * buffers, the device, and the instance. If hung work never completes,
 * nothing it might touch can be freed safely, so dispose leaks the native
 * objects and rejects instead of hanging.
 *
 * Host-visible buffers are persistently mapped and host coherent. A buffer's
 * bytes must not be read or written while a submission using it is pending.
 *
 * References:
 * - [Synchronization](https://registry.khronos.org/vulkan/specs/latest/html/vkspec.html#synchronization)
 * - [Timeline semaphores](https://registry.khronos.org/vulkan/specs/latest/html/vkspec.html#synchronization-semaphores)
 * - [Lost device](https://registry.khronos.org/vulkan/specs/latest/html/vkspec.html#devsandqueues-lost-device)
 * - [Portability enumeration](https://registry.khronos.org/vulkan/specs/latest/man/html/VK_KHR_portability_enumeration.html)
 *
 * @internal
 */
import { Pointer } from 'fino:ffi';
import type { NativePointer } from 'fino:ffi';
import { env } from 'internal:process';
import { Held } from 'internal:gpu/held';
import { VkResult, VulkanError, check, vulkanLibrary, type VulkanLibrary } from './loader.ts';
import {
  Access,
  Arena,
  BufferUsage,
  DEVICE_TYPES,
  MemoryProperty,
  PipelineStage,
  QueueFlags,
  StructureType,
  VkApplicationInfo,
  VkBufferCopy,
  VkBufferCreateInfo,
  VkCommandBufferAllocateInfo,
  VkCommandBufferBeginInfo,
  VkCommandPoolCreateInfo,
  VkDeviceCreateInfo,
  VkDeviceQueueCreateInfo,
  VkFenceCreateInfo,
  VkInstanceCreateInfo,
  VkMemoryAllocateInfo,
  VkMemoryBarrier,
  VkMemoryRequirements,
  VkPhysicalDeviceFeatures2,
  VkPhysicalDeviceMemoryProperties,
  VkPhysicalDeviceProperties,
  VkPhysicalDeviceTimelineSemaphoreFeatures,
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
}

/** Native objects the device still holds. */
export interface VulkanUsage {
  readonly buffers: number;
  readonly bufferBytes: number;
  readonly queues: number;
  readonly pending: number;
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

/** One command in a submission. Dispatches arrive with compute pipelines. */
export type VulkanCommand = VulkanCopy;

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_SLICE_MS = 100;
const COMMAND_POOL_TRANSIENT = 0x1;
const ONE_TIME_SUBMIT = 0x1;
const INSTANCE_ENUMERATE_PORTABILITY = 0x1;
const SEMAPHORE_TIMELINE = 1;
const EXTENSION_STRIDE = 260;
const RANK: Record<string, number> = { discrete: 4, integrated: 3, virtual: 2, cpu: 1, other: 0 };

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
    const device = createDevice(lib, instance, api, chosen, options.timeline !== false, {
      waitTimeoutMs,
      waitSliceMs,
    });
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
  waits: { waitTimeoutMs: number; waitSliceMs: number },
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
  const enabled = portability ? ['VK_KHR_portability_subset'] : [];

  const arena = new Arena();
  const info = arena.struct(VkDeviceCreateInfo, {
    sType: StructureType.DeviceCreateInfo,
    // An unrequested feature is a validation error at first use, not a fallback.
    pNext: timeline
      ? arena.struct(VkPhysicalDeviceTimelineSemaphoreFeatures, {
          sType: StructureType.PhysicalDeviceTimelineSemaphoreFeatures,
          timelineSemaphore: 1,
        })
      : null,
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
    const nameBytes = new Uint8Array(
      chosen.properties,
      VkPhysicalDeviceProperties.offsetOf('deviceName'),
      256,
    );
    const end = nameBytes.indexOf(0);
    const info: VulkanDeviceInfo = Object.freeze({
      name: new TextDecoder().decode(nameBytes.subarray(0, end < 0 ? 256 : end)) || 'Vulkan device',
      type: chosen.type,
      vendorId: VkPhysicalDeviceProperties.u32(chosen.properties, 'vendorID'),
      apiVersion: `${major}.${minor}`,
      unifiedMemory: types.some((type) => (type.flags & unified) === unified),
      sync: timeline ? 'timeline' : 'fence',
      portability,
    });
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

/** Native objects behind one queue. */
interface QueueHandles {
  pool: bigint;
  semaphore: bigint;
  fences: bigint[];
}

/** One submission from record to retirement. */
interface Pending {
  readonly commandBuffer: NativePointer;
  readonly value: bigint;
  readonly fence: bigint;
  readonly uses: readonly Held<unknown>[];
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
  settled: boolean;
}

// Module-private accessors, assigned in each class's static block.
let bufferState: (buffer: VulkanBuffer) => { device: VulkanDevice; held: Held<BufferHandles> };
let queueShutdown: (queue: VulkanQueue) => Promise<void>;
let queueAbandon: (queue: VulkanQueue, error: VulkanError, release: boolean) => void;
let queuePending: (queue: VulkanQueue) => number;
let deviceLive: (device: VulkanDevice) => void;
let deviceParts: (device: VulkanDevice) => DeviceParts;
let deviceFail: (device: VulkanDevice, error: VulkanError, release: boolean) => void;
let deviceDestroyed: (device: VulkanDevice) => boolean;
let deviceProgress: (device: VulkanDevice, now?: number) => number;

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
}

/** A logical device and the instance it came from. Obtain through {@link openDevice}. */
export class VulkanDevice {
  readonly info: VulkanDeviceInfo;
  readonly #parts: DeviceParts;
  readonly #lib: VulkanLibrary;
  readonly #handle: NativePointer;
  #buffers = new Set<Held<BufferHandles>>();
  #bufferBytes = new Map<Held<BufferHandles>, number>();
  #queues = new Set<VulkanQueue>();
  #failure: VulkanError | null = null;
  #disposing: Promise<void> | null = null;
  #destroyed = false;
  // When any queue last retired work. Every queue submits to one VkQueue, so
  // a backlog on one delays the rest; progress anywhere shows the device lives.
  #progress = performance.now();

  constructor(parts: DeviceParts) {
    this.#parts = parts;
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
    const handles: QueueHandles = { pool: readU64(out), semaphore: 0n, fences: [] };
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

  /** Native objects not yet released, and submissions not yet retired. */
  usage(): VulkanUsage {
    let bufferBytes = 0;
    for (const bytes of this.#bufferBytes.values()) bufferBytes += bytes;
    let pending = 0;
    for (const queue of this.#queues) pending += queuePending(queue);
    return { buffers: this.#buffers.size, bufferBytes, queues: this.#queues.size, pending };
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
    for (const queue of [...this.#queues]) queue.close();
    for (const held of [...this.#buffers]) held.close();
    this.#lib.symbols.vkDestroyDevice(this.#handle, null);
    this.#lib.symbols.vkDestroyInstance(this.#parts.instance, null);
    this.#destroyed = true;
  }

  #live(): void {
    if (this.#disposing) throw new Error(`Vulkan device ${this.info.name} is disposed`);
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

function range(value: unknown, what: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new RangeError(`Vulkan ${what} must be a non-negative integer, got ${String(value)}`);
  }
  return value as number;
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
  }

  constructor(device: VulkanDevice, lib: VulkanLibrary, handles: QueueHandles, forget: () => void) {
    this.#device = device;
    this.#lib = lib;
    const native = deviceParts(device).device;
    this.#held = new Held(handles, (owned) => {
      forget();
      for (const fence of owned.fences) lib.symbols.vkDestroyFence(native, fence, null);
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
    const copies = commands.map((command, index) => this.#copy(command, index, uses));
    for (const held of uses) held.use();
    this.#held.use();
    try {
      return this.#record(copies, [...uses]);
    } catch (error) {
      for (const held of uses) held.done();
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

  #copy(command: VulkanCommand, index: number, uses: Set<Held<unknown>>) {
    const at = `Vulkan command ${index}`;
    if (command?.op !== 'copy') throw new TypeError(`${at}: unknown op ${String(command?.op)}`);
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
    return { src: src.handle.buffer, dst: dst.handle.buffer, srcOffset, dstOffset, size };
  }

  #buffer(value: unknown, at: string, uses: Set<Held<unknown>>): Held<BufferHandles> {
    if (!(value instanceof VulkanBuffer)) throw new TypeError(`${at} is not a Vulkan buffer`);
    const { device, held } = bufferState(value);
    if (device !== this.#device) throw new TypeError(`${at} belongs to another device`);
    if (held.closed) throw new Error(`${at} is closed`);
    uses.add(held as Held<unknown>);
    return held;
  }

  #record(
    copies: { src: bigint; dst: bigint; srcOffset: number; dstOffset: number; size: number }[],
    uses: Held<unknown>[],
  ): Promise<void> {
    const lib = this.#lib;
    const native = deviceParts(this.#device).device;
    const handles = this.#held.handle;
    const arena = new Arena();
    const out = slot();
    check(
      'vkAllocateCommandBuffers',
      lib.symbols.vkAllocateCommandBuffers(
        native,
        arena.struct(VkCommandBufferAllocateInfo, {
          sType: StructureType.CommandBufferAllocateInfo,
          commandPool: handles.pool,
          commandBufferCount: 1,
        }),
        out,
      ),
    );
    const commandBuffer = readPointer(out);
    let fence = 0n;
    try {
      check(
        'vkBeginCommandBuffer',
        lib.symbols.vkBeginCommandBuffer(
          commandBuffer,
          arena.struct(VkCommandBufferBeginInfo, {
            sType: StructureType.CommandBufferBeginInfo,
            flags: ONE_TIME_SUBMIT,
          }),
        ),
      );
      const memory = Access.MemoryRead | Access.MemoryWrite;
      // Orders this submission after everything earlier on the VkQueue.
      this.#barrier(commandBuffer, PipelineStage.AllCommands, Access.MemoryWrite, memory);
      copies.forEach((copy, index) => {
        if (index > 0)
          this.#barrier(commandBuffer, PipelineStage.AllCommands, Access.MemoryWrite, memory);
        if (copy.size === 0) return;
        const region = arena.struct(VkBufferCopy, {
          srcOffset: BigInt(copy.srcOffset),
          dstOffset: BigInt(copy.dstOffset),
          size: BigInt(copy.size),
        });
        lib.symbols.vkCmdCopyBuffer(commandBuffer, copy.src, copy.dst, 1, region);
      });
      // Makes device writes available to host reads once the submission completes.
      this.#barrier(commandBuffer, PipelineStage.Host, Access.MemoryWrite, Access.HostRead);
      check('vkEndCommandBuffer', lib.symbols.vkEndCommandBuffer(commandBuffer));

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
        this.#pending.push({ commandBuffer, value, fence, uses, resolve, reject, settled: false });
        this.#pump();
      });
    } catch (error) {
      if (fence) handles.fences.push(fence);
      this.#freeCommandBuffer(commandBuffer);
      throw error;
    }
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
    const { waitTimeoutMs, waitSliceMs } = deviceParts(this.#device);
    // The clock runs from whichever is later: this pump starting, or the last
    // retirement on any queue of the device.
    const started = performance.now();
    const idle = () => performance.now() - Math.max(started, deviceProgress(this.#device));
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
            deviceProgress(this.#device, performance.now());
          } else if (idle() >= waitTimeoutMs) {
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
    this.#freeCommandBuffer(entry.commandBuffer);
    if (entry.fence) {
      if (reusable) this.#held.handle.fences.push(entry.fence);
      else this.#lib.symbols.vkDestroyFence(deviceParts(this.#device).device, entry.fence, null);
    }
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
