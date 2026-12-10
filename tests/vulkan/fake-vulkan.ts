/**
 * A stand-in for the Vulkan loader's symbol table, for lifetime and failure
 * tests that no real driver can be made to produce on demand.
 *
 * It reads the same structures a driver reads, keeps buffer contents in host
 * memory, runs a submission's copies and dispatches in recorded order when
 * the submission completes, and records every call. A dispatch runs the JS
 * kernel registered under its entry point's name in `kernels`, over the
 * buffer ranges its descriptor set binds. It also records misuse a real
 * driver would punish: destroying an object a pending submission, a native
 * wait, or a compile still uses, recording a dispatch whose bindings or push
 * constants disagree with its pipeline layout, or destroying the device
 * while its children live. Tests assert that list is empty.
 *
 * Completion is automatic on the next macrotask unless `hold` is set, in
 * which case `complete()` finishes submissions in order. Compiles likewise
 * return on the next macrotask unless `holdCompiles` is set, in which case
 * `finishCompiles()` returns them. Waits honour the timeout they are given
 * and reject anything longer than `maxWaitNs`, so an unbounded wait fails
 * the test instead of hanging it.
 */
import { Pointer } from 'fino:ffi';
import type { VulkanLibrary } from 'internal:vulkan';
import {
  MemoryProperty,
  QueueFlags,
  StructureType,
  VkBufferCopy,
  VkBufferCreateInfo,
  VkComputePipelineCreateInfo,
  VkDescriptorBufferInfo,
  VkDescriptorPoolCreateInfo,
  VkDescriptorPoolSize,
  VkDescriptorSetAllocateInfo,
  VkDescriptorSetLayoutCreateInfo,
  VkDeviceCreateInfo,
  VkMemoryAllocateInfo,
  VkPhysicalDeviceLimits,
  VkPhysicalDeviceProperties,
  VkPipelineLayoutCreateInfo,
  VkPipelineShaderStageCreateInfo,
  VkPushConstantRange,
  VkSemaphoreTypeCreateInfo,
  VkSemaphoreWaitInfo,
  VkShaderModuleCreateInfo,
  VkSubmitInfo,
  VkTimelineSemaphoreSubmitInfo,
  VkWriteDescriptorSet,
  makeVersion,
} from 'internal:vulkan/structs';

const SUCCESS = 0;
const NOT_READY = 1;
const TIMEOUT = 2;
const DEVICE_LOST = -4;
const OUT_OF_POOL_MEMORY = -1000069000;

/** What a fake dispatch's kernel sees. */
export interface FakeDispatch {
  /** Each binding's bytes, aliasing the fake's buffer memory. */
  readonly buffers: readonly Uint8Array[];
  readonly params: Uint8Array;
  readonly groups: readonly [number, number, number];
}

/** A JS stand-in for a compiled entry point. */
export type FakeKernel = (dispatch: FakeDispatch) => void;

/** Device limits the stand-in reports; lavapipe's by default. */
export interface FakeLimits {
  maxStorageBufferRange: number;
  maxPushConstantsSize: number;
  maxPerStageDescriptorStorageBuffers: number;
  maxComputeWorkGroupCount: readonly [number, number, number];
  maxComputeWorkGroupInvocations: number;
  maxComputeWorkGroupSize: readonly [number, number, number];
  minStorageBufferOffsetAlignment: number;
}

const DEFAULT_LIMITS: FakeLimits = {
  maxStorageBufferRange: 1 << 27,
  maxPushConstantsSize: 256,
  maxPerStageDescriptorStorageBuffers: 64,
  maxComputeWorkGroupCount: [65535, 65535, 65535],
  maxComputeWorkGroupInvocations: 1024,
  maxComputeWorkGroupSize: [1024, 1024, 64],
  minStorageBufferOffsetAlignment: 16,
};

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
  /** Limits to report instead of the defaults. */
  limits?: Partial<FakeLimits>;
  /** Optional features the device supports; all by default. */
  features?: Partial<Record<FakeFeature, boolean>>;
  /** Device extensions to list; none by default. */
  extensions?: readonly string[];
  /** Float widths whose NaN, infinities, and signed zeros a module may preserve; both by default. */
  infNanPreserve?: { f16: boolean; f32: boolean };
  /**
   * The driver to report: its `VkDriverId`, name, and `driverVersion`. An
   * unnamed driver (id 0) by default.
   */
  driver?: { id: number; name: string; version: number };
}

/** The optional features the stand-in can report and have enabled. */
export type FakeFeature =
  | 'shaderInt8'
  | 'storageBuffer8BitAccess'
  | 'shaderFloat16'
  | 'shaderInt16'
  | 'storageBuffer16BitAccess';

/** Where each feature lives: the structure type that holds it, and its offset there. */
const FEATURE_FIELDS: readonly (readonly [FakeFeature, number, number])[] = [
  ['shaderInt8', StructureType.PhysicalDeviceShaderFloat16Int8Features, 20],
  ['shaderFloat16', StructureType.PhysicalDeviceShaderFloat16Int8Features, 16],
  ['storageBuffer8BitAccess', StructureType.PhysicalDevice8BitStorageFeatures, 16],
  ['storageBuffer16BitAccess', StructureType.PhysicalDevice16BitStorageFeatures, 16],
  // shaderInt16 is the 42nd boolean of VkPhysicalDeviceFeatures, at offset 16.
  ['shaderInt16', StructureType.PhysicalDeviceFeatures2, 16 + 41 * 4],
];

/** Each structure in the `pNext` chain starting at `next`, as its type and address. */
function* chainOf(next: bigint): Generator<{ type: number; address: bigint }> {
  for (let at = next; at !== 0n; at = Pointer.readU64(handle(at), 8)) {
    yield { type: Pointer.readU32(handle(at), 0), address: at };
  }
}

interface Copy {
  kind: 'copy';
  src: bigint;
  dst: bigint;
  srcOffset: number;
  dstOffset: number;
  size: number;
}

interface Binding {
  buffer: bigint;
  offset: number;
  range: number;
}

interface Dispatch {
  kind: 'dispatch';
  pipeline: bigint;
  set: bigint;
  bindings: Binding[];
  params: Uint8Array;
  groups: [number, number, number];
}

interface CommandBuffer {
  pool: bigint;
  /** `VkCommandBufferUsageFlags` it was begun with. */
  flags: number;
  /** How many times it has been submitted. */
  submitted: number;
  ops: (Copy | Dispatch)[];
  barriers: number;
  bound: { pipeline: bigint; set: bigint; params: Uint8Array };
}

interface Batch {
  commandBuffer: bigint;
  semaphore: bigint;
  value: bigint;
  fence: bigint;
  /** Every object the submission reads, which must outlive it. */
  objects: Set<bigint>;
}

interface Waiter {
  ready(): boolean;
  resolve(result: number): void;
  objects: bigint[];
  /** Absent for a stalled wait, which returns only through `releaseStalledWaits()`. */
  timer?: ReturnType<typeof setTimeout>;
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

/** The NUL-terminated string at a raw address. */
function cString(address: bigint): string {
  const bytes: number[] = [];
  for (let at = 0; ; at++) {
    const byte = Pointer.readU8(handle(address), at);
    if (byte === 0) return new TextDecoder().decode(Uint8Array.from(bytes));
    bytes.push(byte);
  }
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
  /** Optional features enabled at device creation. */
  readonly enabledFeatures = new Set<FakeFeature>();
  /** Extensions enabled at device creation. */
  readonly enabledExtensions: string[] = [];
  /** Hold submissions until `complete()`. */
  hold = false;
  /** Hold compiles until `finishCompiles()`. */
  holdCompiles = false;
  /**
   * Stall native waits begun while set: they neither time out nor see
   * completions until `releaseStalledWaits()`, as when the waiting thread is
   * never scheduled.
   */
  stallWaits = false;
  /** Every module the stand-in compiled, as it read the words. */
  readonly modules: Uint32Array[] = [];
  /** JS stand-ins for compiled entry points, by name. */
  readonly kernels = new Map<string, FakeKernel>();
  /**
   * Thrown synchronously by every native wait while set, as async FFI does in
   * a sandbox Realm, instead of returning a promise.
   */
  waitError: Error | null = null;

  #options: Required<
    Omit<FakeOptions, 'fail' | 'limits' | 'features' | 'infNanPreserve' | 'driver'>
  > & {
    driver: { id: number; name: string; version: number };
    infNanPreserve: { f16: boolean; f32: boolean };
    limits: FakeLimits;
    features: Record<FakeFeature, boolean>;
  };
  #next = 1n;
  #buffers = new Map<bigint, { size: number; memory: bigint }>();
  #memory = new Map<bigint, { bytes: Uint8Array; host: boolean }>();
  #pools = new Set<bigint>();
  #commandBuffers = new Map<bigint, CommandBuffer>();
  #fences = new Map<bigint, boolean>();
  #semaphores = new Map<bigint, { timeline: boolean; value: bigint }>();
  #modules = new Set<bigint>();
  #setLayouts = new Map<bigint, number>();
  #pipelineLayouts = new Map<bigint, { setLayout: bigint; pushBytes: number }>();
  #pipelines = new Map<bigint, { entry: string; layout: bigint }>();
  #descriptorPools = new Map<bigint, { maxSets: number; descriptors: number; sets: Set<bigint> }>();
  #sets = new Map<bigint, { pool: bigint; layout: bigint; bindings: Map<number, Binding> }>();
  #compiles = new Set<{ objects: bigint[]; finish: () => void }>();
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
      limits: { ...DEFAULT_LIMITS, ...options.limits },
      features: {
        shaderInt8: true,
        storageBuffer8BitAccess: true,
        shaderFloat16: true,
        shaderInt16: true,
        storageBuffer16BitAccess: true,
        ...options.features,
      },
      extensions: options.extensions ?? [],
      infNanPreserve: options.infNanPreserve ?? { f16: true, f32: true },
      driver: options.driver ?? { id: 0, name: '', version: 0 },
    };
    this.fail = { ...options.fail };
    this.library = { symbols: this.#symbols() as VulkanLibrary['symbols'] };
  }

  /** Native objects still alive. */
  get live() {
    return {
      buffers: this.#buffers.size,
      memory: this.#memory.size,
      pools: this.#pools.size,
      commandBuffers: this.#commandBuffers.size,
      fences: this.#fences.size,
      semaphores: this.#semaphores.size,
      modules: this.#modules.size,
      setLayouts: this.#setLayouts.size,
      pipelineLayouts: this.#pipelineLayouts.size,
      pipelines: this.#pipelines.size,
      descriptorPools: this.#descriptorPools.size,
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

  /** Compile calls not yet returned. */
  get compiling(): number {
    return this.#compiles.size;
  }

  /** Descriptor sets currently allocated from any pool. */
  get descriptorSets(): number {
    return this.#sets.size;
  }

  /** Barriers recorded in the command buffer of every pending submission. */
  barriers(): number[] {
    return this.#batches.map((batch) => this.#commandBuffers.get(batch.commandBuffer)!.barriers);
  }

  /** The kinds of operation recorded in every pending submission, in order. */
  recorded(): string[][] {
    return this.#batches.map((batch) =>
      this.#commandBuffers.get(batch.commandBuffer)!.ops.map((op) => op.kind),
    );
  }

  /** Return up to `count` held compile calls, oldest first. */
  finishCompiles(count = Infinity): void {
    for (const compile of [...this.#compiles].slice(0, count)) compile.finish();
  }

  /**
   * Finish up to `count` held submissions, in order. With `wake: false`, the
   * native waits on them return only when their timeouts expire, as when the
   * GPU finishes while the waiting thread has not yet been scheduled.
   */
  complete(count = Infinity, { wake = true }: { wake?: boolean } = {}): void {
    for (let i = 0; i < count && this.#batches.length > 0 && !this.lost; i++) {
      const batch = this.#batches.shift()!;
      for (const op of this.#commandBuffers.get(batch.commandBuffer)?.ops ?? []) {
        if (op.kind === 'copy') {
          const src = this.#bytes(op.src);
          this.#bytes(op.dst).set(src.subarray(op.srcOffset, op.srcOffset + op.size), op.dstOffset);
          continue;
        }
        const entry = this.#pipelines.get(op.pipeline)?.entry ?? '';
        const kernel = this.kernels.get(entry);
        if (!kernel) {
          this.violations.push(`dispatched ${entry}, which has no fake kernel`);
          continue;
        }
        kernel({
          buffers: op.bindings.map((b) =>
            this.#bytes(b.buffer).subarray(b.offset, b.offset + b.range),
          ),
          params: op.params,
          groups: op.groups,
        });
      }
      if (batch.fence) this.#fences.set(batch.fence, true);
      const semaphore = this.#semaphores.get(batch.semaphore);
      if (semaphore) semaphore.value = batch.value;
    }
    if (wake) this.#wake();
  }

  /** Return every stalled native wait, each as if its timeout expired. */
  releaseStalledWaits(): void {
    for (const waiter of [...this.#waiters]) {
      if (waiter.timer === undefined) this.#settle(waiter, this.lost ? DEVICE_LOST : TIMEOUT);
    }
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

  #bytes(buffer: bigint): Uint8Array {
    return this.#memory.get(this.#buffers.get(buffer)!.memory)!.bytes;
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

  /** Whether a pending submission uses `id`, or records into it. */
  #inFlight(id: bigint): boolean {
    return this.#batches.some((batch) => batch.commandBuffer === id || batch.objects.has(id));
  }

  /** Destroying `id` while a submission or compile uses it is a violation. */
  #checkFree(call: string, id: bigint): void {
    if (this.#inFlight(id)) this.violations.push(`${call} ${id} while in flight`);
    for (const compile of this.#compiles) {
      if (compile.objects.includes(id)) this.violations.push(`${call} ${id} during a compile`);
    }
  }

  /** An asynchronous compile call: returns on a later macrotask, or when released. */
  #compile(name: string, objects: bigint[], run: () => number): Promise<number> {
    this.calls.push(name);
    return new Promise((resolve) => {
      const compile = {
        objects,
        finish: () => {
          if (!this.#compiles.delete(compile)) return;
          resolve(run());
        },
      };
      this.#compiles.add(compile);
      if (!this.holdCompiles) setTimeout(compile.finish, 0);
    });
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
      if (waiter.timer !== undefined && waiter.ready()) this.#settle(waiter, SUCCESS);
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
      const waiter: Waiter = { ready, resolve, objects };
      if (!this.stallWaits) {
        waiter.timer = setTimeout(
          () => this.#settle(waiter, this.lost ? DEVICE_LOST : TIMEOUT),
          Number(timeout / 1_000_000n),
        );
      }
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
          writeU32(out, options.driver.version, 4);
          writeU32(out, 0x1234, 8);
          writeU32(out, 2, 16);
          out.set(new TextEncoder().encode('stand-in'), 20);
          const l = options.limits;
          VkPhysicalDeviceLimits.write(
            out.buffer as ArrayBuffer,
            {
              maxStorageBufferRange: l.maxStorageBufferRange,
              maxPushConstantsSize: l.maxPushConstantsSize,
              maxPerStageDescriptorStorageBuffers: l.maxPerStageDescriptorStorageBuffers,
              maxComputeWorkGroupCount0: l.maxComputeWorkGroupCount[0],
              maxComputeWorkGroupCount1: l.maxComputeWorkGroupCount[1],
              maxComputeWorkGroupCount2: l.maxComputeWorkGroupCount[2],
              maxComputeWorkGroupInvocations: l.maxComputeWorkGroupInvocations,
              maxComputeWorkGroupSize0: l.maxComputeWorkGroupSize[0],
              maxComputeWorkGroupSize1: l.maxComputeWorkGroupSize[1],
              maxComputeWorkGroupSize2: l.maxComputeWorkGroupSize[2],
              minStorageBufferOffsetAlignment: BigInt(l.minStorageBufferOffsetAlignment),
            },
            out.byteOffset + VkPhysicalDeviceProperties.offsetOf('limits'),
          );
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
          const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
          const shaderInt16 = FEATURE_FIELDS.find(([name]) => name === 'shaderInt16')![2];
          view.setUint32(shaderInt16, options.features.shaderInt16 ? 1 : 0, true);
          for (const { type, address } of chainOf(view.getBigUint64(8, true))) {
            if (type === StructureType.PhysicalDeviceTimelineSemaphoreFeatures) {
              Pointer.writeU32(handle(address), 16, options.timeline ? 1 : 0);
            }
            for (const [name, holder, offset] of FEATURE_FIELDS) {
              if (holder === type) {
                Pointer.writeU32(handle(address), offset, options.features[name] ? 1 : 0);
              }
            }
          }
        },
      ),
      vkGetPhysicalDeviceProperties2: log(
        'vkGetPhysicalDeviceProperties2',
        (_pd: unknown, out: Uint8Array) => {
          const next = new DataView(out.buffer, out.byteOffset, out.byteLength).getBigUint64(
            8,
            true,
          );
          for (const { type, address } of chainOf(next)) {
            if (type === StructureType.PhysicalDeviceDriverProperties) {
              Pointer.writeU32(handle(address), 16, options.driver.id);
              Pointer.copyTo(
                handle(address + 20n),
                new TextEncoder().encode(`${options.driver.name}\0`),
              );
            }
            if (type !== StructureType.PhysicalDeviceFloatControlsProperties) continue;
            Pointer.writeU32(handle(address), 24, options.infNanPreserve.f16 ? 1 : 0);
            Pointer.writeU32(handle(address), 28, options.infNanPreserve.f32 ? 1 : 0);
          }
        },
      ),
      vkEnumerateDeviceExtensionProperties: log(
        'vkEnumerateDeviceExtensionProperties',
        (_pd: unknown, _layer: unknown, count: Uint8Array, out: Uint8Array | null) =>
          names(count, out, [...options.extensions]),
      ),
      vkCreateDevice: create('vkCreateDevice', (args) => {
        this.#devices++;
        this.#noteDevice(args[1]);
      }),
      vkDestroyDevice: log('vkDestroyDevice', () => {
        this.#devices--;
        const live = this.live;
        const children = Object.entries(live)
          .filter(([kind]) => kind !== 'devices' && kind !== 'commandBuffers')
          .reduce((sum, [, n]) => sum + n, 0);
        if (children > 0) this.violations.push(`vkDestroyDevice with ${children} live children`);
        if (this.#waiters.size > 0) this.violations.push('vkDestroyDevice during a native wait');
        if (this.#compiles.size > 0) this.violations.push('vkDestroyDevice during a compile');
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
        if (this.#inFlight(id)) this.violations.push(`vkDestroyBuffer ${id} while in flight`);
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
          if (state.pool === id && this.#inFlight(cb)) {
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
          this.#commandBuffers.set(id, {
            pool,
            flags: 0,
            submitted: 0,
            ops: [],
            barriers: 0,
            bound: { pipeline: 0n, set: 0n, params: new Uint8Array(0) },
          });
          writeU64(out, id);
          return SUCCESS;
        },
      ),
      vkFreeCommandBuffers: log(
        'vkFreeCommandBuffers',
        (_d: unknown, _pool: bigint, count: number, list: BigUint64Array) => {
          for (let i = 0; i < count; i++) {
            if (this.#inFlight(list[i]!)) {
              this.violations.push(`vkFreeCommandBuffers ${list[i]} while in flight`);
            }
            this.#commandBuffers.delete(list[i]!);
          }
        },
      ),
      vkBeginCommandBuffer: log('vkBeginCommandBuffer', (cb: ArrayBuffer, info: ArrayBuffer) => {
        const state = this.#commandBuffers.get(idOf(cb));
        if (state) state.flags = new DataView(info).getUint32(16, true);
        return this.#forced('vkBeginCommandBuffer');
      }),
      vkEndCommandBuffer: log('vkEndCommandBuffer', () => this.#forced('vkEndCommandBuffer')),
      vkCmdCopyBuffer: log(
        'vkCmdCopyBuffer',
        (cb: ArrayBuffer, src: bigint, dst: bigint, _count: number, region: ArrayBuffer) => {
          this.#commandBuffers.get(idOf(cb))!.ops.push({
            kind: 'copy',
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
          const state = this.#commandBuffers.get(commandBuffer);
          if (state) {
            // ONE_TIME_SUBMIT forbids a second submission; without SIMULTANEOUS_USE
            // a buffer may not be submitted again while it is pending.
            if (state.submitted > 0 && state.flags & 0x1) {
              this.violations.push(
                `vkQueueSubmit of one-time command buffer ${commandBuffer} again`,
              );
            }
            if (this.#inFlight(commandBuffer) && !(state.flags & 0x4)) {
              this.violations.push(`vkQueueSubmit of pending command buffer ${commandBuffer}`);
            }
            state.submitted++;
          }
          const objects = this.#usedBy(commandBuffer);
          this.#batches.push({ commandBuffer, semaphore, value, fence, objects });
          if (!this.hold) setTimeout(() => this.complete(1), 0);
          return SUCCESS;
        },
      ),
      vkCreateShaderModule: (_d: unknown, info: ArrayBuffer, _a: unknown, out: Uint8Array) =>
        this.#compile('vkCreateShaderModule', [], () => {
          // Read as the blocking-pool thread would: after the call has returned to JS.
          const words = new Uint32Array(
            memory(
              VkShaderModuleCreateInfo.u64(info, 'pCode'),
              Number(VkShaderModuleCreateInfo.u64(info, 'codeSize')),
            ).buffer,
          );
          this.modules.push(words);
          const result = this.#forced('vkCreateShaderModule');
          if (result !== SUCCESS) return result;
          const id = this.#id();
          this.#modules.add(id);
          writeU64(out, id);
          return SUCCESS;
        }),
      vkDestroyShaderModule: log('vkDestroyShaderModule', (_d: unknown, id: bigint) => {
        this.#checkFree('vkDestroyShaderModule', id);
        this.#modules.delete(id);
      }),
      vkCreateDescriptorSetLayout: create('vkCreateDescriptorSetLayout', (args, id) => {
        this.#setLayouts.set(id, VkDescriptorSetLayoutCreateInfo.u32(args[1], 'bindingCount'));
      }),
      vkDestroyDescriptorSetLayout: log(
        'vkDestroyDescriptorSetLayout',
        (_d: unknown, id: bigint) => {
          this.#checkFree('vkDestroyDescriptorSetLayout', id);
          this.#setLayouts.delete(id);
        },
      ),
      vkCreatePipelineLayout: create('vkCreatePipelineLayout', (args, id) => {
        const info = args[1] as ArrayBuffer;
        const sets = VkPipelineLayoutCreateInfo.u32(info, 'setLayoutCount');
        const ranges = VkPipelineLayoutCreateInfo.u32(info, 'pushConstantRangeCount');
        const setLayout = sets ? u64At(VkPipelineLayoutCreateInfo.u64(info, 'pSetLayouts')) : 0n;
        if (setLayout && !this.#setLayouts.has(setLayout)) {
          this.violations.push(`vkCreatePipelineLayout with unknown set layout ${setLayout}`);
        }
        const range = ranges
          ? memory(VkPipelineLayoutCreateInfo.u64(info, 'pPushConstantRanges'), 12)
          : null;
        this.#pipelineLayouts.set(id, {
          setLayout,
          pushBytes: range ? VkPushConstantRange.u32(range, 'size') : 0,
        });
      }),
      vkDestroyPipelineLayout: log('vkDestroyPipelineLayout', (_d: unknown, id: bigint) => {
        this.#checkFree('vkDestroyPipelineLayout', id);
        this.#pipelineLayouts.delete(id);
      }),
      vkCreateComputePipelines: (
        _d: unknown,
        cache: bigint,
        count: number,
        info: ArrayBuffer,
        _a: unknown,
        out: BigUint64Array,
      ) => {
        if (cache !== 0n || count !== 1) this.violations.push('vkCreateComputePipelines batch');
        const base = VkComputePipelineCreateInfo.offsetOf('stage');
        const module = VkPipelineShaderStageCreateInfo.u64(info, 'module', base);
        const layout = VkComputePipelineCreateInfo.u64(info, 'layout');
        const nameAt = VkPipelineShaderStageCreateInfo.u64(info, 'pName', base);
        return this.#compile('vkCreateComputePipelines', [module, layout], () => {
          const raw = memory(nameAt, 64);
          const entry = new TextDecoder().decode(raw.subarray(0, raw.indexOf(0)));
          out[0] = 0n;
          if (!this.#modules.has(module)) {
            this.violations.push('vkCreateComputePipelines with a destroyed module');
          }
          const result = this.#forced('vkCreateComputePipelines');
          if (result !== SUCCESS) return result;
          const id = this.#id();
          this.#pipelines.set(id, { entry, layout });
          out[0] = id;
          return SUCCESS;
        });
      },
      vkDestroyPipeline: log('vkDestroyPipeline', (_d: unknown, id: bigint) => {
        this.#checkFree('vkDestroyPipeline', id);
        this.#pipelines.delete(id);
      }),
      vkCreateDescriptorPool: create('vkCreateDescriptorPool', (args, id) => {
        const info = args[1] as ArrayBuffer;
        const size = memory(VkDescriptorPoolCreateInfo.u64(info, 'pPoolSizes'), 8);
        this.#descriptorPools.set(id, {
          maxSets: VkDescriptorPoolCreateInfo.u32(info, 'maxSets'),
          descriptors: VkDescriptorPoolSize.u32(size, 'descriptorCount'),
          sets: new Set(),
        });
      }),
      vkDestroyDescriptorPool: log('vkDestroyDescriptorPool', (_d: unknown, id: bigint) => {
        this.#checkFree('vkDestroyDescriptorPool', id);
        for (const set of this.#descriptorPools.get(id)?.sets ?? []) this.#sets.delete(set);
        this.#descriptorPools.delete(id);
      }),
      vkResetDescriptorPool: log('vkResetDescriptorPool', (_d: unknown, id: bigint) => {
        this.#checkFree('vkResetDescriptorPool', id);
        const result = this.#forced('vkResetDescriptorPool');
        if (result !== SUCCESS) return result;
        const pool = this.#descriptorPools.get(id)!;
        for (const set of pool.sets) this.#sets.delete(set);
        pool.sets.clear();
        return SUCCESS;
      }),
      vkAllocateDescriptorSets: log(
        'vkAllocateDescriptorSets',
        (_d: unknown, info: ArrayBuffer, out: BigUint64Array) => {
          const result = this.#forced('vkAllocateDescriptorSets');
          if (result !== SUCCESS) return result;
          const poolId = VkDescriptorSetAllocateInfo.u64(info, 'descriptorPool');
          const pool = this.#descriptorPools.get(poolId)!;
          const count = VkDescriptorSetAllocateInfo.u32(info, 'descriptorSetCount');
          const layouts = Array.from({ length: count }, (_, i) =>
            u64At(VkDescriptorSetAllocateInfo.u64(info, 'pSetLayouts'), i),
          );
          let used = 0;
          for (const set of pool.sets) used += this.#setLayouts.get(this.#sets.get(set)!.layout)!;
          const wanted = layouts.reduce((sum, layout) => sum + this.#setLayouts.get(layout)!, 0);
          if (pool.sets.size + count > pool.maxSets || used + wanted > pool.descriptors) {
            return OUT_OF_POOL_MEMORY;
          }
          layouts.forEach((layout, i) => {
            const id = this.#id();
            this.#sets.set(id, { pool: poolId, layout, bindings: new Map() });
            pool.sets.add(id);
            out[i] = id;
          });
          return SUCCESS;
        },
      ),
      vkUpdateDescriptorSets: log(
        'vkUpdateDescriptorSets',
        (_d: unknown, count: number, writes: ArrayBuffer) => {
          for (let i = 0; i < count; i++) {
            const at = i * VkWriteDescriptorSet.size;
            const set = this.#sets.get(VkWriteDescriptorSet.u64(writes, 'dstSet', at));
            if (!set) {
              this.violations.push('vkUpdateDescriptorSets on a freed set');
              continue;
            }
            const n = VkWriteDescriptorSet.u32(writes, 'descriptorCount', at);
            const info = VkWriteDescriptorSet.u64(writes, 'pBufferInfo', at);
            for (let j = 0; j < n; j++) {
              const one = memory(info + BigInt(j * VkDescriptorBufferInfo.size), 24);
              const binding = {
                buffer: VkDescriptorBufferInfo.u64(one, 'buffer'),
                offset: Number(VkDescriptorBufferInfo.u64(one, 'offset')),
                range: Number(VkDescriptorBufferInfo.u64(one, 'range')),
              };
              const state = this.#buffers.get(binding.buffer);
              if (!state || binding.offset + binding.range > state.size) {
                this.violations.push('vkUpdateDescriptorSets with a range outside its buffer');
              }
              if (binding.offset % options.limits.minStorageBufferOffsetAlignment !== 0) {
                this.violations.push('vkUpdateDescriptorSets with a misaligned offset');
              }
              set.bindings.set(VkWriteDescriptorSet.u32(writes, 'dstBinding', at) + j, binding);
            }
          }
        },
      ),
      vkCmdBindPipeline: log('vkCmdBindPipeline', (cb: ArrayBuffer, _point: number, id: bigint) => {
        this.#commandBuffers.get(idOf(cb))!.bound.pipeline = id;
      }),
      vkCmdBindDescriptorSets: log(
        'vkCmdBindDescriptorSets',
        (
          cb: ArrayBuffer,
          _p: number,
          _l: bigint,
          first: number,
          n: number,
          sets: BigUint64Array,
        ) => {
          if (first !== 0 || n !== 1) this.violations.push('bound sets other than set 0 alone');
          this.#commandBuffers.get(idOf(cb))!.bound.set = sets[0]!;
        },
      ),
      vkCmdPushConstants: log(
        'vkCmdPushConstants',
        (
          cb: ArrayBuffer,
          layout: bigint,
          _s: number,
          offset: number,
          size: number,
          data: Uint8Array,
        ) => {
          const declared = this.#pipelineLayouts.get(layout)?.pushBytes ?? 0;
          if (offset !== 0 || size > declared) {
            this.violations.push(`pushed ${size} bytes into a ${declared}-byte range`);
          }
          this.#commandBuffers.get(idOf(cb))!.bound.params = bytes(data).slice(0, size);
        },
      ),
      vkCmdDispatch: log('vkCmdDispatch', (cb: ArrayBuffer, x: number, y: number, z: number) => {
        const buffer = this.#commandBuffers.get(idOf(cb))!;
        const { pipeline, set, params } = buffer.bound;
        const layout = this.#pipelineLayouts.get(this.#pipelines.get(pipeline)?.layout ?? 0n);
        if (!layout) {
          this.violations.push('vkCmdDispatch without a live pipeline');
          return;
        }
        const state = this.#sets.get(set);
        const expected = this.#setLayouts.get(layout.setLayout) ?? 0;
        if (expected > 0 && (!state || state.layout !== layout.setLayout)) {
          this.violations.push('vkCmdDispatch without a matching descriptor set');
        }
        const bindings = Array.from({ length: expected }, (_, i) => state?.bindings.get(i));
        if (bindings.some((binding) => !binding)) {
          this.violations.push('vkCmdDispatch with an unwritten binding');
        }
        if (params.byteLength !== layout.pushBytes) {
          this.violations.push(
            `vkCmdDispatch with ${params.byteLength} of ${layout.pushBytes} parameter bytes`,
          );
        }
        buffer.ops.push({
          kind: 'dispatch',
          pipeline,
          set: expected > 0 ? set : 0n,
          bindings: bindings.filter((binding): binding is Binding => binding !== undefined),
          params,
          groups: [x, y, z],
        });
      }),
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

  /** Every object a recorded command buffer reads when it runs. */
  #usedBy(commandBuffer: bigint): Set<bigint> {
    const objects = new Set<bigint>();
    for (const op of this.#commandBuffers.get(commandBuffer)!.ops) {
      if (op.kind === 'copy') {
        objects.add(op.src).add(op.dst);
        continue;
      }
      const pipeline = this.#pipelines.get(op.pipeline);
      const layout = this.#pipelineLayouts.get(pipeline?.layout ?? 0n);
      objects.add(op.pipeline).add(pipeline?.layout ?? 0n);
      if (layout?.setLayout) objects.add(layout.setLayout);
      if (op.set) objects.add(op.set).add(this.#sets.get(op.set)!.pool);
      for (const binding of op.bindings) objects.add(binding.buffer);
    }
    objects.delete(0n);
    return objects;
  }

  /** Note whether device creation requested the timeline feature. */
  #noteDevice(info: ArrayBuffer): void {
    this.timelineEnabled = false;
    this.enabledFeatures.clear();
    for (const { type, address } of chainOf(VkDeviceCreateInfo.u64(info, 'pNext'))) {
      if (type === StructureType.PhysicalDeviceTimelineSemaphoreFeatures) {
        this.timelineEnabled = Pointer.readU32(handle(address), 16) === 1;
      }
      for (const [name, holder, offset] of FEATURE_FIELDS) {
        if (holder !== type || Pointer.readU32(handle(address), offset) === 0) continue;
        if (!this.#options.features[name]) this.violations.push(`enabled unsupported ${name}`);
        this.enabledFeatures.add(name);
      }
    }
    const count = VkDeviceCreateInfo.u32(info, 'enabledExtensionCount');
    const list = VkDeviceCreateInfo.u64(info, 'ppEnabledExtensionNames');
    this.enabledExtensions.length = 0;
    for (let i = 0; i < count; i++) {
      this.enabledExtensions.push(cString(u64At(list, i)));
    }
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
