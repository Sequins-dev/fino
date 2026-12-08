/**
 * A stand-in for the Vulkan loader's symbol table, for lifetime and failure
 * tests that no real driver can be made to produce on demand.
 *
 * It reads the same structures a driver reads, keeps buffer contents in host
 * memory, runs a submission's copies when the submission completes, and
 * records every call. It also records misuse a real driver would punish:
 * destroying an object a pending submission or a native wait still uses, or
 * destroying the device while its children live. Tests assert that list is
 * empty.
 *
 * Completion is automatic on the next macrotask unless `hold` is set, in
 * which case `complete()` finishes submissions in order. Waits honour the
 * timeout they are given and reject anything longer than `maxWaitNs`, so an
 * unbounded wait fails the test instead of hanging it.
 */
import { Pointer } from 'fino:ffi';
import type { VulkanLibrary } from 'internal:vulkan';
import {
  MemoryProperty,
  QueueFlags,
  StructureType,
  VkBufferCopy,
  VkBufferCreateInfo,
  VkDeviceCreateInfo,
  VkMemoryAllocateInfo,
  VkSemaphoreTypeCreateInfo,
  VkSemaphoreWaitInfo,
  VkSubmitInfo,
  VkTimelineSemaphoreSubmitInfo,
  makeVersion,
} from 'internal:vulkan/structs';

const SUCCESS = 0;
const NOT_READY = 1;
const TIMEOUT = 2;
const DEVICE_LOST = -4;

/** What the stand-in device reports. */
export interface FakeOptions {
  /** Packed instance and device version; 1.3 by default. */
  apiVersion?: number;
  /** Whether the timeline semaphore feature is supported. */
  timeline?: boolean;
  /** Physical devices; one by default. */
  devices?: number;
  /** Whether the queue family supports compute. */
  compute?: boolean;
  /** Memory types; a discrete GPU's layout by default. */
  memoryTypes?: readonly number[];
  /** Results forced on the named calls. */
  fail?: Readonly<Record<string, number>>;
  /** The longest native wait accepted, in nanoseconds. */
  maxWaitNs?: bigint;
}

interface Copy {
  src: bigint;
  dst: bigint;
  srcOffset: number;
  dstOffset: number;
  size: number;
}

interface Batch {
  commandBuffer: bigint;
  semaphore: bigint;
  value: bigint;
  fence: bigint;
  buffers: Set<bigint>;
}

interface Waiter {
  ready(): boolean;
  resolve(result: number): void;
  objects: bigint[];
  timer: ReturnType<typeof setTimeout>;
}

function handle(id: bigint): ArrayBuffer {
  const out = new ArrayBuffer(8);
  new DataView(out).setBigUint64(0, id, true);
  return out;
}

function idOf(value: unknown): bigint {
  if (value instanceof ArrayBuffer) return new DataView(value).getBigUint64(0, true);
  if (ArrayBuffer.isView(value)) {
    return new DataView(value.buffer, value.byteOffset, 8).getBigUint64(0, true);
  }
  return BigInt(value as number | bigint);
}

function bytes(value: ArrayBuffer | ArrayBufferView): Uint8Array {
  return value instanceof ArrayBuffer
    ? new Uint8Array(value)
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

function writeU32(out: Uint8Array, value: number, at = 0) {
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(at, value, true);
}

function writeU64(out: Uint8Array, value: bigint, at = 0) {
  new DataView(out.buffer, out.byteOffset, out.byteLength).setBigUint64(at, value, true);
}

/** Bytes at a raw address that the caller keeps alive. */
function memory(address: bigint, length: number): Uint8Array {
  return Pointer.copyFrom(handle(address), length);
}

function u64At(address: bigint, index = 0): bigint {
  return Pointer.readU64(handle(address), index * 8);
}

/** The Vulkan stand-in. Pass `library` to `openDevice`. */
export class FakeVulkan {
  readonly library: VulkanLibrary;
  /** Every call, by name, in order. */
  readonly calls: string[] = [];
  /** Every timeout handed to a native wait. */
  readonly waits: bigint[] = [];
  /** Misuse a real driver would punish. */
  readonly violations: string[] = [];
  /** Results forced on the named calls; mutable during a test. */
  fail: Record<string, number>;
  /** Whether the device has been lost. */
  lost = false;
  /** Whether the timeline feature was enabled at device creation. */
  timelineEnabled = false;
  /** Hold submissions until `complete()`. */
  hold = false;
  /**
   * Thrown synchronously by every native wait while set, as async FFI does in
   * a sandbox Realm, instead of returning a promise.
   */
  waitError: Error | null = null;

  #options: Required<Omit<FakeOptions, 'fail'>>;
  #next = 1n;
  #buffers = new Map<bigint, { size: number; memory: bigint }>();
  #memory = new Map<bigint, { bytes: Uint8Array; host: boolean }>();
  #pools = new Set<bigint>();
  #commandBuffers = new Map<bigint, { pool: bigint; copies: Copy[]; barriers: number }>();
  #fences = new Map<bigint, boolean>();
  #semaphores = new Map<bigint, { timeline: boolean; value: bigint }>();
  #batches: Batch[] = [];
  #waiters = new Set<Waiter>();
  #devices = 0;

  constructor(options: FakeOptions = {}) {
    this.#options = {
      apiVersion: options.apiVersion ?? makeVersion(1, 3),
      timeline: options.timeline ?? true,
      devices: options.devices ?? 1,
      compute: options.compute ?? true,
      memoryTypes: options.memoryTypes ?? [
        MemoryProperty.DeviceLocal,
        MemoryProperty.HostVisible | MemoryProperty.HostCoherent,
      ],
      maxWaitNs: options.maxWaitNs ?? 1_000_000_000n,
    };
    this.fail = { ...options.fail };
    this.library = { symbols: this.#symbols() as VulkanLibrary['symbols'] };
  }

  /** Native objects still alive: buffers, memory, pools, fences, and semaphores. */
  get live() {
    return {
      buffers: this.#buffers.size,
      memory: this.#memory.size,
      pools: this.#pools.size,
      commandBuffers: this.#commandBuffers.size,
      fences: this.#fences.size,
      semaphores: this.#semaphores.size,
      devices: this.#devices,
    };
  }

  /** Submissions the stand-in has not finished. */
  get pending(): number {
    return this.#batches.length;
  }

  /** Native waits not yet returned. */
  get waiting(): number {
    return this.#waiters.size;
  }

  /** Barriers recorded in the command buffer of every pending submission. */
  barriers(): number[] {
    return this.#batches.map((batch) => this.#commandBuffers.get(batch.commandBuffer)!.barriers);
  }

  /** Finish up to `count` held submissions, in order. */
  complete(count = Infinity): void {
    for (let i = 0; i < count && this.#batches.length > 0 && !this.lost; i++) {
      const batch = this.#batches.shift()!;
      for (const copy of this.#commandBuffers.get(batch.commandBuffer)?.copies ?? []) {
        const src = this.#memory.get(this.#buffers.get(copy.src)!.memory)!.bytes;
        const dst = this.#memory.get(this.#buffers.get(copy.dst)!.memory)!.bytes;
        dst.set(src.subarray(copy.srcOffset, copy.srcOffset + copy.size), copy.dstOffset);
      }
      if (batch.fence) this.#fences.set(batch.fence, true);
      const semaphore = this.#semaphores.get(batch.semaphore);
      if (semaphore) semaphore.value = batch.value;
    }
    this.#wake();
  }

  /**
   * Lose the device. The oldest native wait returns at once; the rest return
   * when their timeouts expire, as real waits on other threads would.
   */
  lose(): void {
    this.lost = true;
    // A lost device has abandoned its work; freeing what it used is allowed.
    this.#batches = [];
    const first = this.#waiters.values().next().value;
    if (first) this.#settle(first, DEVICE_LOST);
  }

  #id(): bigint {
    return this.#next++;
  }

  #forced(name: string): number {
    if (this.lost && name !== 'vkCreateInstance') return DEVICE_LOST;
    const result = this.fail[name] ?? SUCCESS;
    if (result === DEVICE_LOST) {
      this.lost = true;
      this.#batches = [];
    }
    return result;
  }

  #inFlight(kind: 'buffer' | 'commandBuffer', id: bigint): boolean {
    return this.#batches.some((batch) =>
      kind === 'buffer' ? batch.buffers.has(id) : batch.commandBuffer === id,
    );
  }

  #waitedOn(id: bigint): boolean {
    return [...this.#waiters].some((waiter) => waiter.objects.includes(id));
  }

  #settle(waiter: Waiter, result: number) {
    if (!this.#waiters.delete(waiter)) return;
    clearTimeout(waiter.timer);
    waiter.resolve(result);
  }

  #wake() {
    for (const waiter of [...this.#waiters]) {
      if (waiter.ready()) this.#settle(waiter, SUCCESS);
    }
  }

  #wait(name: string, timeout: bigint, objects: bigint[], ready: () => boolean): Promise<number> {
    this.calls.push(name);
    if (this.waitError) throw this.waitError;
    this.waits.push(timeout);
    if (timeout > this.#options.maxWaitNs) {
      return Promise.reject(new Error(`${name} was given an unbounded timeout of ${timeout} ns`));
    }
    if (this.lost) return Promise.resolve(DEVICE_LOST);
    if (ready()) return Promise.resolve(SUCCESS);
    return new Promise((resolve) => {
      const waiter: Waiter = {
        ready,
        resolve,
        objects,
        timer: setTimeout(
          () => this.#settle(waiter, this.lost ? DEVICE_LOST : TIMEOUT),
          Number(timeout / 1_000_000n),
        ),
      };
      this.#waiters.add(waiter);
    });
  }

  #symbols(): Record<string, (...args: any[]) => any> {
    const options = this.#options;
    const log =
      (name: string, fn: (...args: any[]) => any) =>
      (...args: any[]) => {
        this.calls.push(name);
        return fn(...args);
      };
    const create = (name: string, make: (args: any[], id: bigint) => void) =>
      log(name, (...args: any[]) => {
        const result = this.#forced(name);
        if (result !== SUCCESS) return result;
        const id = this.#id();
        make(args, id);
        writeU64(args.at(-1) as Uint8Array, id);
        return SUCCESS;
      });
    const names = (count: Uint8Array, out: Uint8Array | null, list: string[]) => {
      if (out) {
        list.forEach((name, i) => out.set(new TextEncoder().encode(name), i * 260));
      }
      writeU32(count, list.length);
      return SUCCESS;
    };
    return {
      vkEnumerateInstanceVersion: log('vkEnumerateInstanceVersion', (out: Uint8Array) => {
        writeU32(out, options.apiVersion);
        return this.#forced('vkEnumerateInstanceVersion');
      }),
      vkEnumerateInstanceExtensionProperties: log(
        'vkEnumerateInstanceExtensionProperties',
        (_layer: unknown, count: Uint8Array, out: Uint8Array | null) => names(count, out, []),
      ),
      vkCreateInstance: create('vkCreateInstance', () => {}),
      vkDestroyInstance: log('vkDestroyInstance', () => {}),
      vkEnumeratePhysicalDevices: log(
        'vkEnumeratePhysicalDevices',
        (_instance: unknown, count: Uint8Array, out: Uint8Array | null) => {
          if (out) for (let i = 0; i < options.devices; i++) writeU64(out, 100n + BigInt(i), i * 8);
          writeU32(count, options.devices);
          return this.#forced('vkEnumeratePhysicalDevices');
        },
      ),
      vkGetPhysicalDeviceProperties: log(
        'vkGetPhysicalDeviceProperties',
        (_pd: unknown, out: Uint8Array) => {
          writeU32(out, options.apiVersion, 0);
          writeU32(out, 0x1234, 8);
          writeU32(out, 2, 16);
          out.set(new TextEncoder().encode('stand-in'), 20);
        },
      ),
      vkGetPhysicalDeviceQueueFamilyProperties: log(
        'vkGetPhysicalDeviceQueueFamilyProperties',
        (_pd: unknown, count: Uint8Array, out: Uint8Array | null) => {
          if (out) {
            writeU32(
              out,
              options.compute ? QueueFlags.Compute | QueueFlags.Transfer : QueueFlags.Transfer,
              0,
            );
            writeU32(out, 1, 4);
          }
          writeU32(count, 1);
        },
      ),
      vkGetPhysicalDeviceMemoryProperties: log(
        'vkGetPhysicalDeviceMemoryProperties',
        (_pd: unknown, out: Uint8Array) => {
          writeU32(out, options.memoryTypes.length, 0);
          options.memoryTypes.forEach((flags, i) => writeU32(out, flags, 4 + i * 8));
          // One 1 TiB heap, which every type uses.
          writeU32(out, 1, 260);
          writeU64(out, 1n << 40n, 264);
        },
      ),
      vkGetPhysicalDeviceFeatures2: log(
        'vkGetPhysicalDeviceFeatures2',
        (_pd: unknown, out: Uint8Array) => {
          const next = new DataView(out.buffer, out.byteOffset).getBigUint64(8, true);
          if (
            next &&
            Pointer.readU32(handle(next), 0) ===
              StructureType.PhysicalDeviceTimelineSemaphoreFeatures
          ) {
            Pointer.writeU32(handle(next), 16, options.timeline ? 1 : 0);
          }
        },
      ),
      vkEnumerateDeviceExtensionProperties: log(
        'vkEnumerateDeviceExtensionProperties',
        (_pd: unknown, _layer: unknown, count: Uint8Array, out: Uint8Array | null) =>
          names(count, out, []),
      ),
      vkCreateDevice: create('vkCreateDevice', (args) => {
        this.#devices++;
        this.#noteDevice(args[1]);
      }),
      vkDestroyDevice: log('vkDestroyDevice', () => {
        this.#devices--;
        const live = this.live;
        const children = live.buffers + live.memory + live.pools + live.fences + live.semaphores;
        if (children > 0) this.violations.push(`vkDestroyDevice with ${children} live children`);
        if (this.#waiters.size > 0) this.violations.push('vkDestroyDevice during a native wait');
      }),
      vkGetDeviceQueue: log(
        'vkGetDeviceQueue',
        (_d: unknown, _f: number, _i: number, out: Uint8Array) => {
          writeU64(out, 900n);
        },
      ),
      vkCreateBuffer: log(
        'vkCreateBuffer',
        (_d: unknown, info: ArrayBuffer, _a: unknown, out: Uint8Array) => {
          const result = this.#forced('vkCreateBuffer');
          if (result !== SUCCESS) return result;
          const id = this.#id();
          this.#buffers.set(id, { size: Number(VkBufferCreateInfo.u64(info, 'size')), memory: 0n });
          writeU64(out, id);
          return SUCCESS;
        },
      ),
      vkDestroyBuffer: log('vkDestroyBuffer', (_d: unknown, id: bigint) => {
        if (this.#inFlight('buffer', id))
          this.violations.push(`vkDestroyBuffer ${id} while in flight`);
        this.#buffers.delete(id);
      }),
      vkGetBufferMemoryRequirements: log(
        'vkGetBufferMemoryRequirements',
        (_d: unknown, id: bigint, out: Uint8Array) => {
          writeU64(out, BigInt(this.#buffers.get(id)!.size), 0);
          writeU64(out, 16n, 8);
          writeU32(out, (1 << options.memoryTypes.length) - 1, 16);
        },
      ),
      vkAllocateMemory: log(
        'vkAllocateMemory',
        (_d: unknown, info: ArrayBuffer, _a: unknown, out: Uint8Array) => {
          const result = this.#forced('vkAllocateMemory');
          if (result !== SUCCESS) return result;
          const id = this.#id();
          const type = VkMemoryAllocateInfo.u32(info, 'memoryTypeIndex');
          const size = Number(VkMemoryAllocateInfo.u64(info, 'allocationSize'));
          const host = (options.memoryTypes[type]! & MemoryProperty.HostVisible) !== 0;
          this.#memory.set(id, { bytes: new Uint8Array(size), host });
          writeU64(out, id);
          return SUCCESS;
        },
      ),
      vkFreeMemory: log('vkFreeMemory', (_d: unknown, id: bigint) => {
        for (const [buffer, state] of this.#buffers) {
          if (state.memory === id)
            this.violations.push(`vkFreeMemory ${id} under live buffer ${buffer}`);
        }
        this.#memory.delete(id);
      }),
      vkBindBufferMemory: log('vkBindBufferMemory', (_d: unknown, buffer: bigint, mem: bigint) => {
        const result = this.#forced('vkBindBufferMemory');
        if (result === SUCCESS) this.#buffers.get(buffer)!.memory = mem;
        return result;
      }),
      vkMapMemory: log(
        'vkMapMemory',
        (_d: unknown, id: bigint, _o: bigint, _s: bigint, _f: number, out: Uint8Array) => {
          const result = this.#forced('vkMapMemory');
          if (result !== SUCCESS) return result;
          const mem = this.#memory.get(id)!;
          if (!mem.host) return -5;
          writeU64(out, Pointer.addr(mem.bytes));
          return SUCCESS;
        },
      ),
      vkUnmapMemory: log('vkUnmapMemory', () => {}),
      vkCreateCommandPool: create('vkCreateCommandPool', (_args, id) => this.#pools.add(id)),
      vkDestroyCommandPool: log('vkDestroyCommandPool', (_d: unknown, id: bigint) => {
        for (const [cb, state] of this.#commandBuffers) {
          if (state.pool === id && this.#inFlight('commandBuffer', cb)) {
            this.violations.push(`vkDestroyCommandPool ${id} while its work is in flight`);
          }
          if (state.pool === id) this.#commandBuffers.delete(cb);
        }
        this.#pools.delete(id);
      }),
      vkAllocateCommandBuffers: log(
        'vkAllocateCommandBuffers',
        (_d: unknown, info: ArrayBuffer, out: Uint8Array) => {
          const result = this.#forced('vkAllocateCommandBuffers');
          if (result !== SUCCESS) return result;
          const id = this.#id();
          const pool = new DataView(info).getBigUint64(16, true);
          this.#commandBuffers.set(id, { pool, copies: [], barriers: 0 });
          writeU64(out, id);
          return SUCCESS;
        },
      ),
      vkFreeCommandBuffers: log(
        'vkFreeCommandBuffers',
        (_d: unknown, _pool: bigint, count: number, list: BigUint64Array) => {
          for (let i = 0; i < count; i++) {
            if (this.#inFlight('commandBuffer', list[i]!)) {
              this.violations.push(`vkFreeCommandBuffers ${list[i]} while in flight`);
            }
            this.#commandBuffers.delete(list[i]!);
          }
        },
      ),
      vkBeginCommandBuffer: log('vkBeginCommandBuffer', () => this.#forced('vkBeginCommandBuffer')),
      vkEndCommandBuffer: log('vkEndCommandBuffer', () => this.#forced('vkEndCommandBuffer')),
      vkCmdCopyBuffer: log(
        'vkCmdCopyBuffer',
        (cb: ArrayBuffer, src: bigint, dst: bigint, _count: number, region: ArrayBuffer) => {
          this.#commandBuffers.get(idOf(cb))!.copies.push({
            src,
            dst,
            srcOffset: Number(VkBufferCopy.u64(region, 'srcOffset')),
            dstOffset: Number(VkBufferCopy.u64(region, 'dstOffset')),
            size: Number(VkBufferCopy.u64(region, 'size')),
          });
        },
      ),
      vkCmdPipelineBarrier: log('vkCmdPipelineBarrier', (cb: ArrayBuffer) => {
        this.#commandBuffers.get(idOf(cb))!.barriers++;
      }),
      vkQueueSubmit: log(
        'vkQueueSubmit',
        (_q: unknown, _count: number, info: ArrayBuffer, fence: bigint) => {
          const result = this.#forced('vkQueueSubmit');
          if (result !== SUCCESS) return result;
          const commandBuffer = u64At(VkSubmitInfo.u64(info, 'pCommandBuffers'));
          let semaphore = 0n;
          let value = 0n;
          if (VkSubmitInfo.u32(info, 'signalSemaphoreCount') > 0) {
            semaphore = u64At(VkSubmitInfo.u64(info, 'pSignalSemaphores'));
            const timeline = memory(
              VkSubmitInfo.u64(info, 'pNext'),
              VkTimelineSemaphoreSubmitInfo.size,
            );
            value = u64At(VkTimelineSemaphoreSubmitInfo.u64(timeline, 'pSignalSemaphoreValues'));
          }
          if (semaphore && (!this.timelineEnabled || !this.#semaphores.get(semaphore)?.timeline)) {
            this.violations.push(
              'signalled a timeline value without the timeline feature and type',
            );
          }
          const buffers = new Set<bigint>();
          for (const copy of this.#commandBuffers.get(commandBuffer)!.copies) {
            buffers.add(copy.src);
            buffers.add(copy.dst);
          }
          this.#batches.push({ commandBuffer, semaphore, value, fence, buffers });
          if (!this.hold) setTimeout(() => this.complete(1), 0);
          return SUCCESS;
        },
      ),
      vkCreateFence: create('vkCreateFence', (_args, id) => this.#fences.set(id, false)),
      vkDestroyFence: log('vkDestroyFence', (_d: unknown, id: bigint) => {
        if (this.#waitedOn(id)) this.violations.push(`vkDestroyFence ${id} during a native wait`);
        this.#fences.delete(id);
      }),
      vkResetFences: log('vkResetFences', (_d: unknown, count: number, list: BigUint64Array) => {
        const result = this.#forced('vkResetFences');
        if (result !== SUCCESS) return result;
        for (let i = 0; i < count; i++) this.#fences.set(list[i]!, false);
        return SUCCESS;
      }),
      vkGetFenceStatus: log('vkGetFenceStatus', (_d: unknown, id: bigint) => {
        const result = this.#forced('vkGetFenceStatus');
        if (result !== SUCCESS) return result;
        return this.#fences.get(id) ? SUCCESS : NOT_READY;
      }),
      vkWaitForFences: (
        _d: unknown,
        count: number,
        list: BigUint64Array,
        _all: number,
        timeout: bigint,
      ) => {
        const ids = Array.from(list.subarray(0, count));
        return this.#wait('vkWaitForFences', timeout, ids, () =>
          ids.every((id) => this.#fences.get(id)),
        );
      },
      vkCreateSemaphore: create('vkCreateSemaphore', (args, id) =>
        this.#noteSemaphore(args[1], id),
      ),
      vkDestroySemaphore: log('vkDestroySemaphore', (_d: unknown, id: bigint) => {
        if (this.#waitedOn(id))
          this.violations.push(`vkDestroySemaphore ${id} during a native wait`);
        this.#semaphores.delete(id);
      }),
      vkGetSemaphoreCounterValue: log(
        'vkGetSemaphoreCounterValue',
        (_d: unknown, id: bigint, out: Uint8Array) => {
          const result = this.#forced('vkGetSemaphoreCounterValue');
          if (result !== SUCCESS) return result;
          writeU64(out, this.#semaphores.get(id)!.value);
          return SUCCESS;
        },
      ),
      vkWaitSemaphores: (_d: unknown, info: ArrayBuffer, timeout: bigint) => {
        const semaphore = u64At(VkSemaphoreWaitInfo.u64(info, 'pSemaphores'));
        const value = u64At(VkSemaphoreWaitInfo.u64(info, 'pValues'));
        return this.#wait('vkWaitSemaphores', timeout, [semaphore], () => {
          const state = this.#semaphores.get(semaphore);
          return state !== undefined && state.value >= value;
        });
      },
    };
  }

  /** Note whether device creation requested the timeline feature. */
  #noteDevice(info: ArrayBuffer): void {
    const next = VkDeviceCreateInfo.u64(info, 'pNext');
    this.timelineEnabled =
      next !== 0n &&
      Pointer.readU32(handle(next), 0) === StructureType.PhysicalDeviceTimelineSemaphoreFeatures &&
      Pointer.readU32(handle(next), 16) === 1;
  }

  /** Note a created semaphore and whether it is a timeline. */
  #noteSemaphore(info: ArrayBuffer, id: bigint): void {
    const next = new DataView(info).getBigUint64(8, true);
    const timeline =
      next !== 0n &&
      Pointer.readU32(handle(next), 0) === StructureType.SemaphoreTypeCreateInfo &&
      Pointer.readU32(handle(next), VkSemaphoreTypeCreateInfo.offsetOf('semaphoreType')) === 1;
    this.#semaphores.set(id, { timeline, value: 0n });
  }
}
