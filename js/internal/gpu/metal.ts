/**
 * internal:gpu/metal — the GPU driver contract on Metal.
 *
 * The native half of a driver over `internal:metal`: buffers are shared
 * storage the host reads and writes in place, so only dispatches go to the
 * device, each run of them as one command buffer, and writes, copies, and
 * reads run on the host between them (see `internal:gpu/unified`). Programs
 * are MSL, compiled by `internal:metal` as MSL 3.0 without fast math.
 *
 * Limits are the portable ones rather than everything a device advertises:
 * 1024 threads per threadgroup, Metal's 4 KiB of inline parameter bytes,
 * 65535 groups per axis as on every other target, and binding offsets on a
 * 16-byte boundary, which suits every element and vector type a kernel can
 * bind. A pipeline that cannot run its workgroup on this device is refused
 * when it is compiled.
 *
 * @internal
 */
import { openDevice, type MetalMemoryApi } from 'internal:metal';
import { detachArrayBuffer } from 'internal:serializer';
import { SerialExecutor } from 'internal:serial-executor';
import { createDriver, type GpuDriver, type GpuNative } from './driver.ts';
import { executeUnified, type UnifiedDispatch } from './unified.ts';

type MetalDevice = NonNullable<ReturnType<typeof openDevice>>;
type MetalBuffer = ReturnType<MetalDevice['allocate']>;
type MetalPipeline = Awaited<ReturnType<MetalDevice['compile']>>;
type MetalQueue = ReturnType<MetalDevice['createQueue']>;

/** A Metal buffer and the host view of its shared storage. */
interface Allocation {
  buffer: MetalBuffer;
  view: ArrayBuffer;
  bytes: Uint8Array;
}

/** A Metal queue and the order its submissions run in. */
interface Queue {
  queue: MetalQueue;
  executor: SerialExecutor;
}

/** The native half of a driver on `device`, which it owns from now on. */
export function metalNative(device: MetalDevice): GpuNative<Allocation, MetalPipeline, Queue> {
  const dispatch = (
    queue: MetalQueue,
    batch: readonly UnifiedDispatch<Allocation, MetalPipeline>[],
  ) =>
    queue.submit(
      batch.map((command) => ({
        pipeline: command.pipeline,
        buffers: command.buffers.map((b) => ({ buffer: b.buffer.buffer, offset: b.offset })),
        bytes: command.params,
        threadgroups: command.groups,
        threadsPerThreadgroup: command.layout.workgroup,
      })),
    );
  return {
    info: {
      name: `metal: ${device.info.name}`,
      dialect: 'msl',
      unifiedMemory: device.info.unifiedMemory,
      features: { f16: true, subgroups: true, atomicFloat: true },
      limits: {
        maxBufferBytes: device.info.maxBufferLength,
        maxWorkgroupThreads: 1024,
        maxParamBytes: 4096,
        maxGroups: 65535,
        bindingAlignment: 16,
      },
    },
    createBuffer(byteLength) {
      const buffer = device.allocate(byteLength);
      try {
        const view = buffer.view();
        return { buffer, view, bytes: new Uint8Array(view) };
      } catch (error) {
        buffer.close();
        throw error;
      }
    },
    releaseBuffer(allocation) {
      allocation.buffer.close();
      // The view holds its own reference until collected; let it go now.
      detachArrayBuffer(allocation.view);
    },
    async compile(program, layout) {
      if (program.dialect !== 'msl') throw new TypeError(`Metal cannot run ${program.dialect}`);
      const pipeline = await device.compile(program.source, program.entry);
      const [x, y, z] = layout.workgroup;
      if (x * y * z > pipeline.maxThreadsPerThreadgroup) {
        pipeline.close();
        throw new RangeError(
          `${program.entry} runs ${x * y * z} threads per threadgroup; this device allows ${pipeline.maxThreadsPerThreadgroup} for it`,
        );
      }
      return pipeline;
    },
    releasePipeline(pipeline) {
      pipeline.close();
    },
    createQueue() {
      return { queue: device.createQueue(), executor: new SerialExecutor() };
    },
    releaseQueue(queue) {
      queue.queue.close();
    },
    execute(queue, commands) {
      return queue.executor.run(() =>
        executeUnified(commands, {
          bytes: (allocation) => allocation.bytes,
          dispatch: (batch) => dispatch(queue.queue, batch),
        }),
      );
    },
    close() {
      device.close();
    },
  };
}

/**
 * A driver on the default Metal device, or `null` where there is none. The
 * optional API stands in for the native layer in tests.
 */
export function openMetalDriver(api?: MetalMemoryApi | null): GpuDriver | null {
  const device = api === undefined ? openDevice() : openDevice(api);
  return device ? createDriver(metalNative(device)) : null;
}
