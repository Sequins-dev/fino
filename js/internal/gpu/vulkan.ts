/**
 * internal:gpu/vulkan — the GPU driver contract on Vulkan.
 *
 * The native half of a driver over `internal:vulkan`. Programs are SPIR-V
 * words, compiled off the reactor thread by the device. Buffers are
 * device-local, so a discrete GPU computes on its own memory; the host
 * reaches them only through copies.
 *
 * ## One submission, one command buffer
 *
 * Every submission runs as one Vulkan command buffer, writes and reads
 * included. A `write` is copied by the host into a staging buffer before the
 * submission, then by the device into place; a `read` is copied by the device
 * into staging, then by the host once the submission completes. Staging is
 * host-visible memory each queue keeps a few buffers of, reused once the
 * submission that used one has settled. So the device never waits on the
 * host between commands, and the host can record the next submission while
 * the device runs this one.
 *
 * ## Capture and replay
 *
 * A captured submission is recorded once into a command buffer, with a
 * staging buffer of its own holding its writes' bytes, and a replay submits
 * that command buffer again: one queue submission, with nothing checked or
 * recorded on the host. A recording with reads copies them out of its
 * staging after each replay, so a replay of one whose previous replay has
 * not yet been read back waits for that read before it is issued, and later
 * work on the queue waits behind it, keeping submission order.
 *
 * ## Exact arithmetic
 *
 * The kernel cache lowers with `NoContraction` on every float operation, and
 * `SignedZeroInfNanPreserve` on every entry point, unless fast math is
 * requested. So a driver can neither fuse `a * b + c` into one rounding nor
 * assume a value is never NaN or infinite, as MoltenVK's default fast math
 * otherwise does. Elementwise fusion relies on the first, as it does on
 * Metal's `fp contract(off)`; the tensor contract's NaN promise on the second.
 *
 * ## Requirements
 *
 * The kernel lowering emits SPIR-V 1.3, which needs Vulkan 1.1; `bool` and
 * `u8` tensors need 8-bit storage; and results must keep NaN and infinities,
 * which a module can only demand where the device supports
 * `SignedZeroInfNanPreserve` for 32-bit floats, and whose driver honours it,
 * which MoltenVK before 1.4 claims to but does not. A device lacking any of
 * them is refused with the reason. 16-bit floats are offered where the device
 * has 16-bit storage and arithmetic and preserves them for 16-bit floats too.
 * Subgroup operations and float atomics are not
 * offered: no kernel needs the first, and scatter-add's compare-and-swap
 * loop is portable where the atomic is not (see the design's notes on
 * advertised capability).
 *
 * Limits come from the device: its storage-buffer binding range bounds a
 * buffer, its push-constant block bounds parameters, and binding offsets
 * align to at least 16 bytes, which suits every element and vector type a
 * kernel binds. Groups per axis stop at 65535, as on every other target.
 *
 * @internal
 */
import {
  tryOpenDevice,
  type VulkanBuffer,
  type VulkanCommand,
  type VulkanDevice,
  type VulkanDeviceInfo,
  type VulkanDeviceOptions,
  type VulkanPipeline,
  type VulkanQueue,
  type VulkanRecording,
} from 'internal:vulkan';
import { createDriver, type GpuDriver, type GpuNative, type NativeCommand } from './driver.ts';

/** The SPIR-V version the kernel lowering emits. */
const SPIRV_EMITTED = 0x10300;

/** `VK_DRIVER_ID_MOLTENVK`. */
const DRIVER_MOLTENVK = 14;

/**
 * The first MoltenVK, as its `driverVersion` (`major * 10000 + minor * 100 +
 * patch`), whose shader compiler honours `SignedZeroInfNanPreserve`. Older
 * releases report the float-controls property yet compile with Metal's fast
 * math, so `max(NaN, 2)` is 2; 1.2.5 does, 1.4.2 does not, and 1.4.0 is the
 * release whose notes add SPIR-V fast-math execution modes.
 */
const MOLTENVK_PRESERVES = 10400;

/** Staging buffers a queue keeps for reuse. */
const POOLED_STAGING = 4;

/** The smallest staging buffer allocated, so small submissions share a few. */
const MIN_STAGING = 4096;

/**
 * The largest staging buffer rounded up to a power of two and pooled, unless
 * `maxPooledStaging` says otherwise. Larger transfers get an exact-size buffer
 * that is closed after use: rounding 1.1 GB to 2 GB can exceed a device's
 * allocation limit, and pooling it would keep that much host memory held.
 */
const MAX_POOLED_STAGING = 64 * 2 ** 20;

/** Options for opening a Vulkan driver. */
export interface VulkanDriverOptions extends Omit<VulkanDeviceOptions, 'accept'> {
  /** Largest staging buffer, in bytes, rounded up and kept for reuse. */
  maxPooledStaging?: number;
}

/** A Vulkan queue, its staging buffers, and what holds back its next submission. */
interface Queue {
  readonly queue: VulkanQueue;
  /** Idle staging buffers, smallest first. */
  readonly staging: VulkanBuffer[];
  /**
   * Settles once the last submission that had to wait has been issued, or
   * null when none is waiting; anything issued meanwhile goes after it.
   */
  gate: Promise<void> | null;
}

/** A captured submission. */
interface Recording {
  readonly recording: VulkanRecording;
  /** Holds the writes' bytes and receives the reads; null without either. */
  readonly staging: VulkanBuffer | null;
  readonly reads: readonly Region[];
  /** Settles once the last replay's reads have been copied out, when there are reads. */
  inFlight: Promise<void> | null;
}

/** A range of a staging buffer. */
interface Region {
  readonly offset: number;
  readonly size: number;
}

type Command = NativeCommand<VulkanBuffer, VulkanPipeline>;

/** Where each write and read of `commands` lives in staging, and the bytes staging needs. */
function stagingLayout(commands: readonly Command[]): {
  regions: Map<Command, Region>;
  bytes: number;
} {
  const regions = new Map<Command, Region>();
  let bytes = 0;
  for (const command of commands) {
    const size =
      command.kind === 'write'
        ? command.data.byteLength
        : command.kind === 'read'
          ? command.byteLength
          : 0;
    if (size === 0) continue;
    regions.set(command, { offset: bytes, size });
    // Aligned, so every region starts where any copy may.
    bytes += Math.ceil(size / 16) * 16;
  }
  return { regions, bytes };
}

/**
 * `commands` as Vulkan commands over `staging`, with each write's bytes put
 * there now and each read's region returned in order.
 */
function translate(
  commands: readonly Command[],
  staging: VulkanBuffer | null,
  regions: Map<Command, Region>,
): { vulkan: VulkanCommand[]; reads: Region[] } {
  const vulkan: VulkanCommand[] = [];
  const reads: Region[] = [];
  for (const command of commands) {
    const region = regions.get(command);
    switch (command.kind) {
      case 'write':
        if (!region) break;
        staging!.write(region.offset, command.data);
        vulkan.push({
          op: 'copy',
          src: staging!,
          srcOffset: region.offset,
          dst: command.buffer,
          dstOffset: command.offset,
          size: region.size,
        });
        break;
      case 'read':
        reads.push(region ?? { offset: 0, size: 0 });
        if (!region) break;
        vulkan.push({
          op: 'copy',
          src: command.buffer,
          srcOffset: command.offset,
          dst: staging!,
          dstOffset: region.offset,
          size: region.size,
        });
        break;
      case 'copy':
        vulkan.push({
          op: 'copy',
          src: command.from,
          srcOffset: command.fromOffset,
          dst: command.to,
          dstOffset: command.toOffset,
          size: command.byteLength,
        });
        break;
      case 'dispatch':
        vulkan.push({
          op: 'dispatch',
          pipeline: command.pipeline,
          bindings: command.buffers.map((binding) => ({
            buffer: binding.buffer,
            offset: binding.offset,
            size: binding.byteLength,
          })),
          params: command.params,
          groups: command.groups,
        });
        break;
    }
  }
  return { vulkan, reads };
}

/** Fresh copies of each read's bytes, from `staging` once its submission has completed. */
function readBack(staging: VulkanBuffer | null, reads: readonly Region[]): Uint8Array[] {
  return reads.map((region) =>
    region.size === 0 ? new Uint8Array(0) : staging!.read(region.offset, region.size),
  );
}

/**
 * Start `issue` once everything gated before it on `queue` has been issued,
 * and once `after` (if any) settles; later work on the queue waits for it in
 * turn. Without either, it starts at once.
 */
function issueInOrder<T>(
  queue: Queue,
  after: Promise<void> | null,
  issue: () => Promise<T>,
): Promise<T> {
  const before = queue.gate;
  if (before === null && after === null) return issue();
  const waited = Promise.all([before, after]);
  const issued = waited.then(() => ({ running: issue() }));
  const gate = issued.then(
    () => undefined,
    () => undefined,
  );
  queue.gate = gate;
  void gate.then(() => {
    if (queue.gate === gate) queue.gate = null;
  });
  return issued.then(({ running }) => running);
}

/** Why the driver cannot use a device with `info`, or null if it can. */
export function vulkanRequirements(info: VulkanDeviceInfo): string | null {
  if (info.spirvVersion < SPIRV_EMITTED) {
    return `${info.name} runs Vulkan ${info.apiVersion}, which takes SPIR-V older than the 1.3 its kernels are lowered to`;
  }
  if (!info.features.int8Storage) {
    return `${info.name} has no 8-bit storage buffers, which bool and u8 tensors need`;
  }
  if (!info.features.infNanPreserve32) {
    return `${info.name} cannot be asked to preserve NaN, infinities, and signed zeros in 32-bit floats`;
  }
  const { driver } = info;
  if (driver.id === DRIVER_MOLTENVK && driver.version < MOLTENVK_PRESERVES) {
    const version = [10000, 100, 1].map((unit) => Math.floor(driver.version / unit) % 100);
    return `${info.name} runs MoltenVK ${version.join('.')}, which compiles kernels with fast math whatever they ask; 1.4.0 and later preserve NaN and infinities`;
  }
  return null;
}

/** The native half of a driver on `device`, which it owns from now on. */
export function vulkanNative(
  device: VulkanDevice,
  maxPooledStaging = MAX_POOLED_STAGING,
): GpuNative<VulkanBuffer, VulkanPipeline, Queue, Recording> {
  const { limits, features } = device.info;

  /** An idle staging buffer of at least `bytes`, from `queue`'s pool or new. */
  const takeStaging = (queue: Queue, bytes: number): VulkanBuffer => {
    const fit = queue.staging.findIndex((buffer) => buffer.byteLength >= bytes);
    if (fit >= 0) return queue.staging.splice(fit, 1)[0]!;
    const size =
      bytes > maxPooledStaging ? bytes : Math.max(MIN_STAGING, 2 ** Math.ceil(Math.log2(bytes)));
    return device.allocate(size, { memory: 'host' });
  };

  /** Keep `buffer` for `queue`'s later submissions, or close it if the pool is full or gone. */
  const returnStaging = (queue: Queue, buffer: VulkanBuffer) => {
    if (
      queue.queue.closed ||
      queue.staging.length >= POOLED_STAGING ||
      buffer.byteLength > maxPooledStaging
    ) {
      buffer.close();
      return;
    }
    queue.staging.push(buffer);
    queue.staging.sort((a, b) => a.byteLength - b.byteLength);
  };

  return {
    info: {
      name: `vulkan: ${device.info.name}`,
      dialect: 'spirv',
      unifiedMemory: device.info.unifiedMemory,
      features: {
        // A kernel storing f16 must also keep its NaN and infinities.
        f16: features.halfStorage && features.infNanPreserve16,
        subgroups: false,
        atomicFloat: false,
      },
      limits: {
        maxBufferBytes: Math.min(limits.maxStorageBufferRange, Number.MAX_SAFE_INTEGER),
        maxWorkgroupThreads: limits.maxWorkgroupThreads,
        maxParamBytes: limits.maxPushConstantsSize,
        maxGroups: Math.min(65535, ...limits.maxWorkgroupCount),
        bindingAlignment: Math.max(16, limits.storageBufferAlignment),
      },
    },
    createBuffer(byteLength) {
      return device.allocate(byteLength, { memory: 'device' });
    },
    releaseBuffer(buffer) {
      buffer.close();
    },
    async compile(program, layout) {
      if (program.dialect !== 'spirv') throw new TypeError(`Vulkan cannot run ${program.dialect}`);
      const pipeline = await device.compile({
        words: program.words,
        entry: program.entry,
        bindings: layout.bindings,
        paramBytes: layout.paramBytes,
      });
      // The module bakes its workgroup in; dispatches are planned with the layout's.
      if (pipeline.workgroup.some((n, axis) => n !== layout.workgroup[axis])) {
        pipeline.close();
        throw new RangeError(
          `${program.entry} runs ${pipeline.workgroup.join('x')} threads per workgroup; its layout says ${layout.workgroup.join('x')}`,
        );
      }
      return pipeline;
    },
    releasePipeline(pipeline) {
      pipeline.close();
    },
    createQueue() {
      return { queue: device.createQueue(), staging: [], gate: null };
    },
    releaseQueue(queue) {
      queue.queue.close();
      for (const buffer of queue.staging.splice(0)) buffer.close();
    },
    execute(queue, commands) {
      return issueInOrder(queue, null, async () => {
        const { regions, bytes } = stagingLayout(commands);
        const staging = bytes > 0 ? takeStaging(queue, bytes) : null;
        try {
          const { vulkan, reads } = translate(commands, staging, regions);
          await queue.queue.submit(vulkan);
          return readBack(staging, reads);
        } finally {
          if (staging) returnStaging(queue, staging);
        }
      });
    },
    capture(queue, commands) {
      const { regions, bytes } = stagingLayout(commands);
      const staging = bytes > 0 ? device.allocate(bytes, { memory: 'host' }) : null;
      try {
        const { vulkan, reads } = translate(commands, staging, regions);
        return { recording: queue.queue.record(vulkan), staging, reads, inFlight: null };
      } catch (error) {
        staging?.close();
        throw error;
      }
    },
    replay(queue, recording) {
      // Reads share one staging region per recording, so a replay may not
      // overwrite them before the previous replay's have been copied out.
      const running = issueInOrder(queue, recording.inFlight, async () => {
        await queue.queue.replay(recording.recording);
        return readBack(recording.staging, recording.reads);
      });
      if (recording.reads.length > 0) {
        recording.inFlight = running.then(
          () => undefined,
          () => undefined,
        );
      }
      return running;
    },
    releaseRecording(recording) {
      recording.recording.close();
      recording.staging?.close();
    },
    close() {
      return device.dispose();
    },
  };
}

/**
 * A driver on the chosen Vulkan device, or the reason there is none: no
 * loader, driver, or device, or a device that cannot run the kernels.
 */
export function tryOpenVulkanDriver(
  options: VulkanDriverOptions = {},
): { driver: GpuDriver; reason: null } | { driver: null; reason: string } {
  const { maxPooledStaging, ...deviceOptions } = options;
  const opened = tryOpenDevice({ ...deviceOptions, accept: vulkanRequirements });
  if (opened.device === null) return { driver: null, reason: opened.reason };
  return { driver: createDriver(vulkanNative(opened.device, maxPooledStaging)), reason: null };
}

/** A driver on the chosen Vulkan device, or `null` where there is none it can use. */
export function openVulkanDriver(options: VulkanDriverOptions = {}): GpuDriver | null {
  return tryOpenVulkanDriver(options).driver;
}
