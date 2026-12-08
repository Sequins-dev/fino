/**
 * internal:vulkan/structs — Vulkan structure layouts and the arena that keeps
 * their pointees alive.
 *
 * Vulkan takes every structure by pointer, so a structure here is a plain
 * host buffer. Each layout is computed with natural LP64 alignment and checked
 * against the size the specification fixes, so a missing or misordered field
 * fails at import with the structure's name instead of corrupting a driver
 * call later. Fields are written through `DataView`, so 64-bit handles and
 * sizes stay exact as `bigint`.
 *
 * A structure holds raw addresses of other buffers (arrays, strings, chained
 * structures). FFI pins only a call's top-level arguments, so everything a
 * structure points at is built through one {@link Arena}, which the caller
 * keeps reachable until the driver has finished reading it: the call's return
 * for synchronous calls, and settlement for asynchronous ones.
 *
 * References:
 * - [Structure types](https://registry.khronos.org/vulkan/specs/latest/man/html/VkStructureType.html)
 *
 * @internal
 */
import { Pointer } from 'fino:ffi';

type FieldType = 'u32' | 'i32' | 'u64' | 'f32' | 'ptr' | `bytes:${number}`;

/** A field value; a buffer in a `ptr` field stores that buffer's address. */
export type FieldValue = number | bigint | ArrayBuffer | ArrayBufferView | null | undefined;

function widthOf(type: FieldType): number {
  if (type.startsWith('bytes:')) return Number(type.slice(6));
  return type === 'u64' || type === 'ptr' ? 8 : 4;
}

/** One described structure. */
export class VkStruct {
  readonly name: string;
  readonly size: number;
  #fields = new Map<string, { offset: number; type: FieldType }>();

  constructor(name: string, fields: readonly (readonly [string, FieldType])[], size: number) {
    this.name = name;
    let offset = 0;
    let align = 1;
    for (const [field, type] of fields) {
      const fieldAlign = type.startsWith('bytes:') ? 1 : widthOf(type);
      align = Math.max(align, fieldAlign);
      offset = Math.ceil(offset / fieldAlign) * fieldAlign;
      this.#fields.set(field, { offset, type });
      offset += widthOf(type);
    }
    this.size = Math.ceil(offset / align) * align;
    if (this.size !== size) {
      throw new Error(`${name} lays out to ${this.size} bytes; the specification fixes ${size}`);
    }
  }

  /** Byte offset of `field`. */
  offsetOf(field: string): number {
    const found = this.#fields.get(field);
    if (!found) throw new Error(`${this.name} has no field ${field}`);
    return found.offset;
  }

  /** Write `values` into `target` at `base`. Buffers in `ptr` fields must outlive the use. */
  write(target: ArrayBuffer, values: Readonly<Record<string, FieldValue>>, base = 0): void {
    const view = new DataView(target);
    for (const [field, value] of Object.entries(values)) {
      const found = this.#fields.get(field);
      if (!found) throw new Error(`${this.name} has no field ${field}`);
      const at = base + found.offset;
      switch (found.type) {
        case 'u32':
          view.setUint32(at, Number(value ?? 0), true);
          break;
        case 'i32':
          view.setInt32(at, Number(value ?? 0), true);
          break;
        case 'f32':
          view.setFloat32(at, Number(value ?? 0), true);
          break;
        case 'u64':
          view.setBigUint64(at, BigInt((value as number | bigint | null) ?? 0), true);
          break;
        case 'ptr':
          view.setBigUint64(at, address(value), true);
          break;
        default:
          throw new Error(`${this.name}.${field} is read-only`);
      }
    }
  }

  /** Read a 32-bit unsigned field of the structure at `base`. */
  u32(source: ArrayBuffer | ArrayBufferView, field: string, base = 0): number {
    return dataView(source).getUint32(base + this.offsetOf(field), true);
  }

  /** Read a 64-bit unsigned field of the structure at `base`. */
  u64(source: ArrayBuffer | ArrayBufferView, field: string, base = 0): bigint {
    return dataView(source).getBigUint64(base + this.offsetOf(field), true);
  }
}

function dataView(source: ArrayBuffer | ArrayBufferView): DataView {
  return source instanceof ArrayBuffer
    ? new DataView(source)
    : new DataView(source.buffer, source.byteOffset, source.byteLength);
}

function address(value: FieldValue): bigint {
  if (value == null) return 0n;
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return BigInt(value);
  return Pointer.addr(value);
}

/**
 * Owns every buffer one Vulkan call's structures point at. Keep the arena
 * reachable until the driver has finished reading them.
 */
export class Arena {
  #held: unknown[] = [];

  /** A zeroed structure filled from `values`; buffers it points at are held too. */
  struct(type: VkStruct, values: Readonly<Record<string, FieldValue>> = {}): ArrayBuffer {
    for (const value of Object.values(values)) {
      if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) this.#held.push(value);
    }
    const buffer = new ArrayBuffer(type.size);
    type.write(buffer, values);
    this.#held.push(buffer);
    return buffer;
  }

  /** A contiguous array of `type`, one element per entry of `values`. */
  array(type: VkStruct, values: readonly Readonly<Record<string, FieldValue>>[]): ArrayBuffer {
    const buffer = new ArrayBuffer(type.size * Math.max(1, values.length));
    values.forEach((entry, index) => {
      for (const value of Object.values(entry)) {
        if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) this.#held.push(value);
      }
      type.write(buffer, entry, index * type.size);
    });
    this.#held.push(buffer);
    return buffer;
  }

  /** 64-bit values, such as handles or timeline values, as a held array. */
  u64s(values: readonly bigint[]): BigUint64Array {
    return this.#hold(BigUint64Array.from(values));
  }

  /** 32-bit floats as a held array. */
  f32s(values: readonly number[]): Float32Array {
    return this.#hold(Float32Array.from(values));
  }

  /** A held, NUL-terminated UTF-8 string. */
  cstring(text: string): Uint8Array {
    const encoded = new TextEncoder().encode(text);
    const out = new Uint8Array(encoded.length + 1);
    out.set(encoded);
    return this.#hold(out);
  }

  /** A held array of C string pointers, or null for none. */
  cstrings(values: readonly string[]): BigUint64Array | null {
    if (values.length === 0) return null;
    return this.u64s(values.map((value) => Pointer.addr(this.cstring(value))));
  }

  #hold<T>(value: T): T {
    this.#held.push(value);
    return value;
  }
}

/** `VkStructureType` values used here. */
export const StructureType = {
  ApplicationInfo: 0,
  InstanceCreateInfo: 1,
  DeviceQueueCreateInfo: 2,
  DeviceCreateInfo: 3,
  SubmitInfo: 4,
  MemoryAllocateInfo: 5,
  FenceCreateInfo: 8,
  SemaphoreCreateInfo: 9,
  BufferCreateInfo: 12,
  ShaderModuleCreateInfo: 16,
  PipelineShaderStageCreateInfo: 18,
  ComputePipelineCreateInfo: 29,
  PipelineLayoutCreateInfo: 30,
  DescriptorSetLayoutCreateInfo: 32,
  DescriptorPoolCreateInfo: 33,
  DescriptorSetAllocateInfo: 34,
  WriteDescriptorSet: 35,
  CommandPoolCreateInfo: 39,
  CommandBufferAllocateInfo: 40,
  CommandBufferBeginInfo: 42,
  MemoryBarrier: 46,
  PhysicalDeviceFeatures2: 1000059000,
  PhysicalDeviceProperties2: 1000059001,
  PhysicalDeviceShaderFloat16Int8Features: 1000082000,
  PhysicalDevice16BitStorageFeatures: 1000083000,
  PhysicalDevice8BitStorageFeatures: 1000177000,
  PhysicalDeviceDriverProperties: 1000196000,
  PhysicalDeviceFloatControlsProperties: 1000197000,
  PhysicalDeviceTimelineSemaphoreFeatures: 1000207000,
  SemaphoreTypeCreateInfo: 1000207002,
  TimelineSemaphoreSubmitInfo: 1000207003,
  SemaphoreWaitInfo: 1000207004,
} as const;

/** `VkBufferUsageFlagBits` used here. */
export const BufferUsage = { TransferSrc: 0x1, TransferDst: 0x2, StorageBuffer: 0x20 } as const;

/** `VkMemoryPropertyFlagBits` used here. */
export const MemoryProperty = {
  DeviceLocal: 0x1,
  HostVisible: 0x2,
  HostCoherent: 0x4,
  HostCached: 0x8,
} as const;

/** `VkQueueFlagBits` used here. */
export const QueueFlags = { Graphics: 0x1, Compute: 0x2, Transfer: 0x4 } as const;

/** `VkPipelineStageFlagBits` used here. */
export const PipelineStage = { ComputeShader: 0x800, Host: 0x4000, AllCommands: 0x10000 } as const;

/** `VkShaderStageFlagBits` used here. */
export const ShaderStage = { Compute: 0x20 } as const;

/** `VkDescriptorType` used here. */
export const DescriptorType = { StorageBuffer: 7 } as const;

/** `VkPipelineBindPoint` used here. */
export const PipelineBindPoint = { Compute: 1 } as const;

/** `VkAccessFlagBits` used here. */
export const Access = { HostRead: 0x2000, MemoryRead: 0x8000, MemoryWrite: 0x10000 } as const;

/** `VkPhysicalDeviceType`, indexed by value. */
export const DEVICE_TYPES = ['other', 'integrated', 'discrete', 'virtual', 'cpu'] as const;

/** Pack a Vulkan API version. */
export function makeVersion(major: number, minor: number, patch = 0): number {
  return ((major << 22) | (minor << 12) | patch) >>> 0;
}

/** `major.minor` of a packed version, ignoring the variant and patch. */
export function versionOf(packed: number): [number, number] {
  return [(packed >>> 22) & 0x7f, (packed >>> 12) & 0x3ff];
}

export const VkApplicationInfo = new VkStruct(
  'VkApplicationInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['pApplicationName', 'ptr'],
    ['applicationVersion', 'u32'],
    ['pEngineName', 'ptr'],
    ['engineVersion', 'u32'],
    ['apiVersion', 'u32'],
  ],
  48,
);

export const VkInstanceCreateInfo = new VkStruct(
  'VkInstanceCreateInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['flags', 'u32'],
    ['pApplicationInfo', 'ptr'],
    ['enabledLayerCount', 'u32'],
    ['ppEnabledLayerNames', 'ptr'],
    ['enabledExtensionCount', 'u32'],
    ['ppEnabledExtensionNames', 'ptr'],
  ],
  64,
);

/**
 * `VkPhysicalDeviceProperties`, read for its header only. The remaining
 * limits and sparse properties are left to the driver to fill.
 */
export const VkPhysicalDeviceProperties = new VkStruct(
  'VkPhysicalDeviceProperties',
  [
    ['apiVersion', 'u32'],
    ['driverVersion', 'u32'],
    ['vendorID', 'u32'],
    ['deviceID', 'u32'],
    ['deviceType', 'u32'],
    ['deviceName', 'bytes:256'],
    ['pipelineCacheUUID', 'bytes:16'],
    // Byte blobs align to 1, so the padding before the 8-aligned limits and
    // after the sparse properties is explicit.
    ['limitsPad', 'bytes:4'],
    ['limits', 'bytes:504'],
    ['sparseProperties', 'bytes:20'],
    ['tailPad', 'bytes:4'],
  ],
  824,
);

export const VkQueueFamilyProperties = new VkStruct(
  'VkQueueFamilyProperties',
  [
    ['queueFlags', 'u32'],
    ['queueCount', 'u32'],
    ['timestampValidBits', 'u32'],
    ['minImageTransferGranularity', 'bytes:12'],
  ],
  24,
);

/** The memory-type and heap arrays are read by offset: 32 types, then 16 heaps. */
export const VkPhysicalDeviceMemoryProperties = new VkStruct(
  'VkPhysicalDeviceMemoryProperties',
  [
    ['memoryTypeCount', 'u32'],
    ['memoryTypes', 'bytes:256'],
    ['memoryHeapCount', 'u32'],
    ['memoryHeaps', 'bytes:256'],
  ],
  520,
);

/**
 * `VkPhysicalDeviceFeatures2`. Its 55 core feature booleans are one opaque
 * field; {@link CORE_FEATURE} locates the few read or enabled here.
 */
export const VkPhysicalDeviceFeatures2 = new VkStruct(
  'VkPhysicalDeviceFeatures2',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['features', 'bytes:220'],
  ],
  240,
);

/** Byte offsets within `VkPhysicalDeviceFeatures` of the core features used here. */
export const CORE_FEATURE = { shaderInt16: 41 * 4 } as const;

/** `VkPhysicalDeviceProperties2`, whose core properties are read through {@link VkPhysicalDeviceProperties}. */
export const VkPhysicalDeviceProperties2 = new VkStruct(
  'VkPhysicalDeviceProperties2',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['properties', 'bytes:824'],
  ],
  840,
);

/** `VkPhysicalDeviceDriverProperties`: which driver implements the device. */
export const VkPhysicalDeviceDriverProperties = new VkStruct(
  'VkPhysicalDeviceDriverProperties',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['driverID', 'u32'],
    ['driverName', 'bytes:256'],
    ['driverInfo', 'bytes:256'],
    ['conformanceVersion', 'bytes:4'],
  ],
  536,
);

export const VkPhysicalDeviceFloatControlsProperties = new VkStruct(
  'VkPhysicalDeviceFloatControlsProperties',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['denormBehaviorIndependence', 'u32'],
    ['roundingModeIndependence', 'u32'],
    ['shaderSignedZeroInfNanPreserveFloat16', 'u32'],
    ['shaderSignedZeroInfNanPreserveFloat32', 'u32'],
    ['shaderSignedZeroInfNanPreserveFloat64', 'u32'],
    // Denorm preserve, denorm flush, and the two rounding modes, each for 16, 32, and 64 bits.
    ['modes', 'bytes:48'],
  ],
  88,
);

export const VkPhysicalDevice16BitStorageFeatures = new VkStruct(
  'VkPhysicalDevice16BitStorageFeatures',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['storageBuffer16BitAccess', 'u32'],
    ['uniformAndStorageBuffer16BitAccess', 'u32'],
    ['storagePushConstant16', 'u32'],
    ['storageInputOutput16', 'u32'],
  ],
  32,
);

export const VkPhysicalDevice8BitStorageFeatures = new VkStruct(
  'VkPhysicalDevice8BitStorageFeatures',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['storageBuffer8BitAccess', 'u32'],
    ['uniformAndStorageBuffer8BitAccess', 'u32'],
    ['storagePushConstant8', 'u32'],
  ],
  32,
);

export const VkPhysicalDeviceShaderFloat16Int8Features = new VkStruct(
  'VkPhysicalDeviceShaderFloat16Int8Features',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['shaderFloat16', 'u32'],
    ['shaderInt8', 'u32'],
  ],
  24,
);

export const VkPhysicalDeviceTimelineSemaphoreFeatures = new VkStruct(
  'VkPhysicalDeviceTimelineSemaphoreFeatures',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['timelineSemaphore', 'u32'],
  ],
  24,
);

export const VkDeviceQueueCreateInfo = new VkStruct(
  'VkDeviceQueueCreateInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['flags', 'u32'],
    ['queueFamilyIndex', 'u32'],
    ['queueCount', 'u32'],
    ['pQueuePriorities', 'ptr'],
  ],
  40,
);

export const VkDeviceCreateInfo = new VkStruct(
  'VkDeviceCreateInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['flags', 'u32'],
    ['queueCreateInfoCount', 'u32'],
    ['pQueueCreateInfos', 'ptr'],
    ['enabledLayerCount', 'u32'],
    ['ppEnabledLayerNames', 'ptr'],
    ['enabledExtensionCount', 'u32'],
    ['ppEnabledExtensionNames', 'ptr'],
    ['pEnabledFeatures', 'ptr'],
  ],
  72,
);

export const VkBufferCreateInfo = new VkStruct(
  'VkBufferCreateInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['flags', 'u32'],
    ['size', 'u64'],
    ['usage', 'u32'],
    ['sharingMode', 'u32'],
    ['queueFamilyIndexCount', 'u32'],
    ['pQueueFamilyIndices', 'ptr'],
  ],
  56,
);

export const VkMemoryRequirements = new VkStruct(
  'VkMemoryRequirements',
  [
    ['size', 'u64'],
    ['alignment', 'u64'],
    ['memoryTypeBits', 'u32'],
  ],
  24,
);

export const VkMemoryAllocateInfo = new VkStruct(
  'VkMemoryAllocateInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['allocationSize', 'u64'],
    ['memoryTypeIndex', 'u32'],
  ],
  32,
);

export const VkBufferCopy = new VkStruct(
  'VkBufferCopy',
  [
    ['srcOffset', 'u64'],
    ['dstOffset', 'u64'],
    ['size', 'u64'],
  ],
  24,
);

export const VkMemoryBarrier = new VkStruct(
  'VkMemoryBarrier',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['srcAccessMask', 'u32'],
    ['dstAccessMask', 'u32'],
  ],
  24,
);

export const VkCommandPoolCreateInfo = new VkStruct(
  'VkCommandPoolCreateInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['flags', 'u32'],
    ['queueFamilyIndex', 'u32'],
  ],
  24,
);

export const VkCommandBufferAllocateInfo = new VkStruct(
  'VkCommandBufferAllocateInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['commandPool', 'u64'],
    ['level', 'u32'],
    ['commandBufferCount', 'u32'],
  ],
  32,
);

export const VkCommandBufferBeginInfo = new VkStruct(
  'VkCommandBufferBeginInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['flags', 'u32'],
    ['pInheritanceInfo', 'ptr'],
  ],
  32,
);

export const VkSubmitInfo = new VkStruct(
  'VkSubmitInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['waitSemaphoreCount', 'u32'],
    ['pWaitSemaphores', 'ptr'],
    ['pWaitDstStageMask', 'ptr'],
    ['commandBufferCount', 'u32'],
    ['pCommandBuffers', 'ptr'],
    ['signalSemaphoreCount', 'u32'],
    ['pSignalSemaphores', 'ptr'],
  ],
  72,
);

export const VkTimelineSemaphoreSubmitInfo = new VkStruct(
  'VkTimelineSemaphoreSubmitInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['waitSemaphoreValueCount', 'u32'],
    ['pWaitSemaphoreValues', 'ptr'],
    ['signalSemaphoreValueCount', 'u32'],
    ['pSignalSemaphoreValues', 'ptr'],
  ],
  48,
);

export const VkFenceCreateInfo = new VkStruct(
  'VkFenceCreateInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['flags', 'u32'],
  ],
  24,
);

export const VkSemaphoreCreateInfo = new VkStruct(
  'VkSemaphoreCreateInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['flags', 'u32'],
  ],
  24,
);

export const VkSemaphoreTypeCreateInfo = new VkStruct(
  'VkSemaphoreTypeCreateInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['semaphoreType', 'u32'],
    ['initialValue', 'u64'],
  ],
  32,
);

export const VkSemaphoreWaitInfo = new VkStruct(
  'VkSemaphoreWaitInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['flags', 'u32'],
    ['semaphoreCount', 'u32'],
    ['pSemaphores', 'ptr'],
    ['pValues', 'ptr'],
  ],
  40,
);

/**
 * The prefix of `VkPhysicalDeviceLimits` that compute reads, then the rest as
 * bytes. Offsets follow the specification's field order; unused fields are
 * grouped into blobs whose sizes are the fields they stand for.
 */
export const VkPhysicalDeviceLimits = new VkStruct(
  'VkPhysicalDeviceLimits',
  [
    // maxImageDimension1D .. maxUniformBufferRange: seven u32s.
    ['imagePrefix', 'bytes:28'],
    ['maxStorageBufferRange', 'u32'],
    ['maxPushConstantsSize', 'u32'],
    ['maxMemoryAllocationCount', 'u32'],
    ['maxSamplerAllocationCount', 'u32'],
    ['bufferImageGranularity', 'u64'],
    ['sparseAddressSpaceSize', 'u64'],
    ['maxBoundDescriptorSets', 'u32'],
    ['maxPerStageDescriptorSamplers', 'u32'],
    ['maxPerStageDescriptorUniformBuffers', 'u32'],
    ['maxPerStageDescriptorStorageBuffers', 'u32'],
    // maxPerStageDescriptorSampledImages .. maxComputeSharedMemorySize: 35 u32s.
    ['graphicsLimits', 'bytes:140'],
    ['maxComputeWorkGroupCount0', 'u32'],
    ['maxComputeWorkGroupCount1', 'u32'],
    ['maxComputeWorkGroupCount2', 'u32'],
    ['maxComputeWorkGroupInvocations', 'u32'],
    ['maxComputeWorkGroupSize0', 'u32'],
    ['maxComputeWorkGroupSize1', 'u32'],
    ['maxComputeWorkGroupSize2', 'u32'],
    // subPixelPrecisionBits .. viewportSubPixelBits: 13 four-byte fields.
    ['viewportLimits', 'bytes:52'],
    ['minMemoryMapAlignment', 'u64'],
    ['minTexelBufferOffsetAlignment', 'u64'],
    ['minUniformBufferOffsetAlignment', 'u64'],
    ['minStorageBufferOffsetAlignment', 'u64'],
    // minTexelOffset .. nonCoherentAtomSize.
    ['rest', 'bytes:168'],
  ],
  504,
);

export const VkShaderModuleCreateInfo = new VkStruct(
  'VkShaderModuleCreateInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['flags', 'u32'],
    ['codeSize', 'u64'],
    ['pCode', 'ptr'],
  ],
  40,
);

export const VkDescriptorSetLayoutBinding = new VkStruct(
  'VkDescriptorSetLayoutBinding',
  [
    ['binding', 'u32'],
    ['descriptorType', 'u32'],
    ['descriptorCount', 'u32'],
    ['stageFlags', 'u32'],
    ['pImmutableSamplers', 'ptr'],
  ],
  24,
);

export const VkDescriptorSetLayoutCreateInfo = new VkStruct(
  'VkDescriptorSetLayoutCreateInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['flags', 'u32'],
    ['bindingCount', 'u32'],
    ['pBindings', 'ptr'],
  ],
  32,
);

export const VkPushConstantRange = new VkStruct(
  'VkPushConstantRange',
  [
    ['stageFlags', 'u32'],
    ['offset', 'u32'],
    ['size', 'u32'],
  ],
  12,
);

export const VkPipelineLayoutCreateInfo = new VkStruct(
  'VkPipelineLayoutCreateInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['flags', 'u32'],
    ['setLayoutCount', 'u32'],
    ['pSetLayouts', 'ptr'],
    ['pushConstantRangeCount', 'u32'],
    ['pPushConstantRanges', 'ptr'],
  ],
  48,
);

export const VkPipelineShaderStageCreateInfo = new VkStruct(
  'VkPipelineShaderStageCreateInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['flags', 'u32'],
    ['stage', 'u32'],
    ['module', 'u64'],
    ['pName', 'ptr'],
    ['pSpecializationInfo', 'ptr'],
  ],
  48,
);

/**
 * `VkComputePipelineCreateInfo`. Its stage is a `VkPipelineShaderStageCreateInfo`
 * embedded by value at `stage`, written with that structure's layout. A byte
 * blob aligns to 1, so the padding that 8-aligns the stage is explicit; without
 * it the total would still be 96 while every stage field sat four bytes low.
 */
export const VkComputePipelineCreateInfo = new VkStruct(
  'VkComputePipelineCreateInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['flags', 'u32'],
    ['stagePad', 'bytes:4'],
    ['stage', 'bytes:48'],
    ['layout', 'u64'],
    ['basePipelineHandle', 'u64'],
    ['basePipelineIndex', 'i32'],
  ],
  96,
);

export const VkDescriptorPoolSize = new VkStruct(
  'VkDescriptorPoolSize',
  [
    ['type', 'u32'],
    ['descriptorCount', 'u32'],
  ],
  8,
);

export const VkDescriptorPoolCreateInfo = new VkStruct(
  'VkDescriptorPoolCreateInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['flags', 'u32'],
    ['maxSets', 'u32'],
    ['poolSizeCount', 'u32'],
    ['pPoolSizes', 'ptr'],
  ],
  40,
);

export const VkDescriptorSetAllocateInfo = new VkStruct(
  'VkDescriptorSetAllocateInfo',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['descriptorPool', 'u64'],
    ['descriptorSetCount', 'u32'],
    ['pSetLayouts', 'ptr'],
  ],
  40,
);

export const VkDescriptorBufferInfo = new VkStruct(
  'VkDescriptorBufferInfo',
  [
    ['buffer', 'u64'],
    ['offset', 'u64'],
    ['range', 'u64'],
  ],
  24,
);

export const VkWriteDescriptorSet = new VkStruct(
  'VkWriteDescriptorSet',
  [
    ['sType', 'u32'],
    ['pNext', 'ptr'],
    ['dstSet', 'u64'],
    ['dstBinding', 'u32'],
    ['dstArrayElement', 'u32'],
    ['descriptorCount', 'u32'],
    ['descriptorType', 'u32'],
    ['pImageInfo', 'ptr'],
    ['pBufferInfo', 'ptr'],
    ['pTexelBufferView', 'ptr'],
  ],
  64,
);
