/**
 * internal:vulkan/loader — the Vulkan loader's symbol table, opened lazily.
 *
 * Core commands are exported by the loader library, so `dlopen` binds them by
 * name. Nothing is opened at import: the first {@link vulkanLibrary} call
 * tries `FINO_VULKAN_LIBRARY` (when set) and then the usual install locations,
 * and caches either the library or the reason none could be opened.
 *
 * Every call here is synchronous except four, which run on Fino's blocking
 * pool so the Realm's event loop keeps running: the two waits,
 * `vkWaitSemaphores` and `vkWaitForFences`, to which callers always pass a
 * finite timeout, and the two calls that compile a shader,
 * `vkCreateShaderModule` and `vkCreateComputePipelines`, which can take long
 * enough on some drivers to stall every Realm sharing a reactor thread.
 * None of them calls back into JavaScript.
 *
 * Handles follow Vulkan's dispatchability: instances, physical devices,
 * devices, queues, and command buffers are pointers; every other handle is a
 * 64-bit integer carried as `u64`, since a `usize` number would lose
 * precision above 2^53.
 *
 * References:
 * - [Loader interface](https://github.com/KhronosGroup/Vulkan-Loader/blob/main/docs/LoaderApplicationInterface.md)
 * - [Return codes](https://registry.khronos.org/vulkan/specs/latest/html/vkspec.html#fundamentals-returncodes)
 *
 * @internal
 */
import { dlopen } from 'fino:ffi';
import type { NativeSymbolMap } from 'fino:ffi';
import { env } from 'internal:process';

/** Where a loader may be installed when `FINO_VULKAN_LIBRARY` is unset. */
const CANDIDATES: readonly string[] = [
  'libvulkan.so.1',
  'libvulkan.1.dylib',
  '/usr/local/lib/libvulkan.1.dylib',
  '/opt/homebrew/lib/libvulkan.1.dylib',
];

/** `VkResult` codes the layer acts on. */
export const VkResult = {
  Success: 0,
  NotReady: 1,
  Timeout: 2,
  Incomplete: 5,
  OutOfHostMemory: -1,
  OutOfDeviceMemory: -2,
  InitializationFailed: -3,
  DeviceLost: -4,
  ExtensionNotPresent: -7,
  FeatureNotPresent: -8,
  IncompatibleDriver: -9,
  FragmentedPool: -12,
  Unknown: -13,
  OutOfPoolMemory: -1000069000,
} as const;

const NAMES: Record<number, string> = {
  0: 'VK_SUCCESS',
  1: 'VK_NOT_READY',
  2: 'VK_TIMEOUT',
  3: 'VK_EVENT_SET',
  4: 'VK_EVENT_RESET',
  5: 'VK_INCOMPLETE',
  [-1]: 'VK_ERROR_OUT_OF_HOST_MEMORY',
  [-2]: 'VK_ERROR_OUT_OF_DEVICE_MEMORY',
  [-3]: 'VK_ERROR_INITIALIZATION_FAILED',
  [-4]: 'VK_ERROR_DEVICE_LOST',
  [-5]: 'VK_ERROR_MEMORY_MAP_FAILED',
  [-6]: 'VK_ERROR_LAYER_NOT_PRESENT',
  [-7]: 'VK_ERROR_EXTENSION_NOT_PRESENT',
  [-8]: 'VK_ERROR_FEATURE_NOT_PRESENT',
  [-9]: 'VK_ERROR_INCOMPATIBLE_DRIVER',
  [-10]: 'VK_ERROR_TOO_MANY_OBJECTS',
  [-11]: 'VK_ERROR_FORMAT_NOT_SUPPORTED',
  [-12]: 'VK_ERROR_FRAGMENTED_POOL',
  [-13]: 'VK_ERROR_UNKNOWN',
  [-1000069000]: 'VK_ERROR_OUT_OF_POOL_MEMORY',
  [-1000072003]: 'VK_ERROR_INVALID_EXTERNAL_HANDLE',
  [-1000161000]: 'VK_ERROR_FRAGMENTATION',
};

/** The specification's name for a `VkResult`, or its number when unrecognised. */
export function resultName(result: number): string {
  return NAMES[result] ?? `VkResult ${result}`;
}

/**
 * A Vulkan call that did not succeed, or a wait that the device never
 * satisfied. `result` is the `VkResult` and `code` its name; a device that
 * stopped making progress reports `VK_TIMEOUT`.
 */
export class VulkanError extends Error {
  readonly call: string;
  readonly result: number;
  readonly code: string;

  constructor(call: string, result: number, detail?: string, options?: ErrorOptions) {
    const code = resultName(result);
    super(detail ? `${call}: ${detail} (${code})` : `${call} failed with ${code}`, options);
    this.name = 'VulkanError';
    this.call = call;
    this.result = result;
    this.code = code;
  }
}

/** Throw a {@link VulkanError} unless `result` is `VK_SUCCESS`. */
export function check(call: string, result: number): void {
  if (result !== VkResult.Success) throw new VulkanError(call, result);
}

const pointerOut = ['pointer', 'buffer', 'pointer', 'buffer'] as const;
const destroy = { parameters: ['pointer', 'u64', 'pointer'], result: 'void' } as const;

/** The commands the layer binds. */
export const SYMBOLS = {
  vkEnumerateInstanceVersion: { parameters: ['buffer'], result: 'i32' },
  vkEnumerateInstanceExtensionProperties: {
    parameters: ['pointer', 'buffer', 'buffer'],
    result: 'i32',
  },
  vkCreateInstance: { parameters: ['buffer', 'pointer', 'buffer'], result: 'i32' },
  vkDestroyInstance: { parameters: ['pointer', 'pointer'], result: 'void' },
  vkEnumeratePhysicalDevices: { parameters: ['pointer', 'buffer', 'buffer'], result: 'i32' },
  vkGetPhysicalDeviceProperties: { parameters: ['pointer', 'buffer'], result: 'void' },
  vkGetPhysicalDeviceQueueFamilyProperties: {
    parameters: ['pointer', 'buffer', 'buffer'],
    result: 'void',
  },
  vkGetPhysicalDeviceMemoryProperties: { parameters: ['pointer', 'buffer'], result: 'void' },
  vkGetPhysicalDeviceFeatures2: { parameters: ['pointer', 'buffer'], result: 'void' },
  vkGetPhysicalDeviceProperties2: { parameters: ['pointer', 'buffer'], result: 'void' },
  vkEnumerateDeviceExtensionProperties: {
    parameters: ['pointer', 'pointer', 'buffer', 'buffer'],
    result: 'i32',
  },
  vkCreateDevice: { parameters: pointerOut, result: 'i32' },
  vkDestroyDevice: { parameters: ['pointer', 'pointer'], result: 'void' },
  vkGetDeviceQueue: { parameters: ['pointer', 'u32', 'u32', 'buffer'], result: 'void' },

  vkCreateBuffer: { parameters: pointerOut, result: 'i32' },
  vkDestroyBuffer: destroy,
  vkGetBufferMemoryRequirements: { parameters: ['pointer', 'u64', 'buffer'], result: 'void' },
  vkAllocateMemory: { parameters: pointerOut, result: 'i32' },
  vkFreeMemory: destroy,
  vkBindBufferMemory: { parameters: ['pointer', 'u64', 'u64', 'u64'], result: 'i32' },
  vkMapMemory: { parameters: ['pointer', 'u64', 'u64', 'u64', 'u32', 'buffer'], result: 'i32' },
  vkUnmapMemory: { parameters: ['pointer', 'u64'], result: 'void' },

  vkCreateShaderModule: { parameters: pointerOut, result: 'i32', async: true },
  vkDestroyShaderModule: destroy,
  vkCreateDescriptorSetLayout: { parameters: pointerOut, result: 'i32' },
  vkDestroyDescriptorSetLayout: destroy,
  vkCreatePipelineLayout: { parameters: pointerOut, result: 'i32' },
  vkDestroyPipelineLayout: destroy,
  vkCreateComputePipelines: {
    parameters: ['pointer', 'u64', 'u32', 'buffer', 'pointer', 'buffer'],
    result: 'i32',
    async: true,
  },
  vkDestroyPipeline: destroy,
  vkCreateDescriptorPool: { parameters: pointerOut, result: 'i32' },
  vkDestroyDescriptorPool: destroy,
  vkResetDescriptorPool: { parameters: ['pointer', 'u64', 'u32'], result: 'i32' },
  vkAllocateDescriptorSets: { parameters: ['pointer', 'buffer', 'buffer'], result: 'i32' },
  vkUpdateDescriptorSets: {
    parameters: ['pointer', 'u32', 'buffer', 'u32', 'pointer'],
    result: 'void',
  },

  vkCreateCommandPool: { parameters: pointerOut, result: 'i32' },
  vkDestroyCommandPool: destroy,
  vkAllocateCommandBuffers: { parameters: ['pointer', 'buffer', 'buffer'], result: 'i32' },
  vkFreeCommandBuffers: { parameters: ['pointer', 'u64', 'u32', 'buffer'], result: 'void' },
  vkBeginCommandBuffer: { parameters: ['pointer', 'buffer'], result: 'i32' },
  vkEndCommandBuffer: { parameters: ['pointer'], result: 'i32' },
  vkCmdBindPipeline: { parameters: ['pointer', 'u32', 'u64'], result: 'void' },
  vkCmdBindDescriptorSets: {
    parameters: ['pointer', 'u32', 'u64', 'u32', 'u32', 'buffer', 'u32', 'pointer'],
    result: 'void',
  },
  vkCmdPushConstants: {
    parameters: ['pointer', 'u64', 'u32', 'u32', 'u32', 'buffer'],
    result: 'void',
  },
  vkCmdDispatch: { parameters: ['pointer', 'u32', 'u32', 'u32'], result: 'void' },
  vkCmdCopyBuffer: { parameters: ['pointer', 'u64', 'u64', 'u32', 'buffer'], result: 'void' },
  vkCmdPipelineBarrier: {
    parameters: [
      'pointer',
      'u32',
      'u32',
      'u32',
      'u32',
      'buffer',
      'u32',
      'pointer',
      'u32',
      'pointer',
    ],
    result: 'void',
  },
  vkQueueSubmit: { parameters: ['pointer', 'u32', 'buffer', 'u64'], result: 'i32' },

  vkCreateFence: { parameters: pointerOut, result: 'i32' },
  vkDestroyFence: destroy,
  vkResetFences: { parameters: ['pointer', 'u32', 'buffer'], result: 'i32' },
  vkGetFenceStatus: { parameters: ['pointer', 'u64'], result: 'i32' },
  vkWaitForFences: {
    parameters: ['pointer', 'u32', 'buffer', 'u32', 'u64'],
    result: 'i32',
    async: true,
  },
  vkCreateSemaphore: { parameters: pointerOut, result: 'i32' },
  vkDestroySemaphore: destroy,
  vkGetSemaphoreCounterValue: { parameters: ['pointer', 'u64', 'buffer'], result: 'i32' },
  vkWaitSemaphores: { parameters: ['pointer', 'buffer', 'u64'], result: 'i32', async: true },
} as const satisfies NativeSymbolMap;

/** One bound command. Arguments follow the C signature; results are `VkResult` or void. */
type Command = (...args: any[]) => any;

/**
 * The bound commands, keyed by name. A stand-in with the same shape replaces
 * the loader in tests, so every result the layer checks can be injected.
 */
export interface VulkanLibrary {
  readonly symbols: { readonly [K in keyof typeof SYMBOLS]: Command };
}

let opened: { library: VulkanLibrary } | { reason: string } | undefined;

function open(): { library: VulkanLibrary } | { reason: string } {
  const override = env.FINO_VULKAN_LIBRARY;
  const paths = override ? [override] : CANDIDATES;
  const failures: string[] = [];
  for (const path of paths) {
    try {
      return { library: dlopen(path, SYMBOLS) as VulkanLibrary };
    } catch (error) {
      failures.push(`${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { reason: `no Vulkan loader could be opened (${failures.join('; ')})` };
}

/**
 * The Realm's loader, or the reason there is none. Never throws: a missing
 * loader is an answer, not an error.
 */
export function vulkanLibrary(): { library: VulkanLibrary } | { reason: string } {
  opened ??= open();
  return opened;
}
