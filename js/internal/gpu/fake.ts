/**
 * internal:gpu/fake — a GPU driver that runs kernel IR in the interpreter.
 *
 * It takes `kir` programs (a kernel's IR as JSON) and runs each dispatch with
 * `internal:kernel/interpret`, so it keeps the driver contract on any machine
 * and refuses, as a {@link KernelFault}, everything a kernel would do that a
 * real device leaves undefined. It is a deterministic stand-in for tests of
 * the layers above a driver, not a backend: the interpreter is slow by
 * design.
 *
 * Its submissions run asynchronously, one queue's in order, so ordering bugs
 * above it are observable. New buffers are filled with `0xCD`, so reading
 * memory nothing wrote is visible rather than a lucky zero. Hooks can delay
 * or fail compilation and execution, and every command it runs is logged.
 *
 * @internal
 */
import { paramBytes, scalarBytes, validateKernel, type KernelIR } from 'internal:kernel/ir';
import { interpretKernel } from 'internal:kernel/interpret';
import {
  createDriver,
  type GpuDriver,
  type GpuDriverInfo,
  type GpuFeatures,
  type GpuLimits,
  type GpuPipelineLayout,
  type GpuProgram,
  type NativeCommand,
} from './driver.ts';
import { SerialExecutor } from 'internal:serial-executor';
import { decodeKir } from './cache.ts';
import { executeUnified, type UnifiedDispatch } from './unified.ts';

/** The byte new fake buffers are filled with. */
export const POISON = 0xcd;

/** How to build a fake driver. */
export interface FakeDriverOptions {
  name?: string;
  features?: Partial<GpuFeatures>;
  limits?: Partial<GpuLimits>;
  unifiedMemory?: boolean;
  /** Threads per subgroup the interpreter uses. Defaults to 32. */
  subgroupSize?: number;
  /** Runs before each compilation finishes; throw or reject to fail it. */
  onCompile?: (program: GpuProgram) => void | Promise<void>;
  /** Runs before each submission's commands; await to delay them, throw to fault them. */
  onExecute?: (commands: readonly FakeCommand[]) => void | Promise<void>;
}

/** A fake command, as {@link FakeDriverOptions.onExecute} sees it. */
export type FakeCommand = NativeCommand<Uint8Array, FakePipeline>;

/** A compiled fake program. */
export interface FakePipeline {
  readonly ir: KernelIR;
}

/** A fake driver, with the log of everything it has done. */
export interface FakeGpuDriver extends GpuDriver {
  /** One line per compilation, command, and release, in the order they happened. */
  readonly log: string[];
}

const DEFAULT_LIMITS: GpuLimits = {
  maxBufferBytes: 1 << 28,
  maxWorkgroupThreads: 1024,
  maxParamBytes: 128,
  maxGroups: 65535,
  bindingAlignment: 4,
};

/** A driver that interprets kernel IR, for tests above the driver layer. */
export function createFakeDriver(options: FakeDriverOptions = {}): FakeGpuDriver {
  const log: string[] = [];
  const subgroupSize = options.subgroupSize ?? 32;
  const info: GpuDriverInfo = {
    name: options.name ?? 'fake',
    dialect: 'kir',
    unifiedMemory: options.unifiedMemory ?? true,
    features: { f16: true, subgroups: true, atomicFloat: true, ...options.features },
    limits: { ...DEFAULT_LIMITS, ...options.limits },
  };
  const queues = new Map<number, SerialExecutor>();
  const memory = {
    bytes: (buffer: Uint8Array) => buffer,
    trace: (command: FakeCommand) => log.push(describe(command)),
    dispatch: async (batch: readonly UnifiedDispatch<Uint8Array, FakePipeline>[]) => {
      for (const command of batch) dispatch(command, subgroupSize);
    },
  };
  let created = 0;
  const driver = createDriver<Uint8Array, FakePipeline, number, unknown>({
    info,
    createBuffer(byteLength) {
      log.push(`alloc ${byteLength}`);
      return new Uint8Array(byteLength).fill(POISON);
    },
    releaseBuffer(buffer) {
      log.push(`free ${buffer.byteLength}`);
    },
    async compile(program, layout) {
      await options.onCompile?.(program);
      const ir = parse(program, layout);
      log.push(`compile ${ir.name}`);
      return { ir };
    },
    releasePipeline(pipeline) {
      log.push(`release ${pipeline.ir.name}`);
    },
    createQueue() {
      const queue = created++;
      queues.set(queue, new SerialExecutor());
      return queue;
    },
    releaseQueue(queue) {
      queues.delete(queue);
      log.push(`close queue ${queue}`);
    },
    execute(queue, commands) {
      return queues.get(queue)!.run(async () => {
        await options.onExecute?.(commands);
        return executeUnified(commands, memory);
      });
    },
    close() {
      log.push('close');
    },
  });
  return Object.assign(driver, { log });
}

function parse(program: GpuProgram, layout: GpuPipelineLayout): KernelIR {
  if (program.dialect !== 'kir') throw new TypeError(`fake driver cannot run ${program.dialect}`);
  const ir = decodeKir(program.source);
  validateKernel(ir);
  if (ir.name !== program.entry) throw new Error(`no entry point '${program.entry}'`);
  if (
    String(ir.wg) !== String(layout.workgroup) ||
    ir.buffers.length !== layout.bindings ||
    paramBytes(ir.params) !== layout.paramBytes
  ) {
    throw new Error(`${ir.name} does not have the layout it was compiled with`);
  }
  return ir;
}

function describe(command: FakeCommand): string {
  switch (command.kind) {
    case 'dispatch':
      return `dispatch ${command.pipeline.ir.name} ${command.groups.join('x')}`;
    case 'write':
      return `write ${command.data.byteLength}@${command.offset}`;
    case 'copy':
      return `copy ${command.byteLength} ${command.fromOffset}->${command.toOffset}`;
    case 'read':
      return `read ${command.byteLength}@${command.offset}`;
  }
}

function dispatch(command: UnifiedDispatch<Uint8Array, FakePipeline>, subgroupSize: number) {
  const { ir } = command.pipeline;
  // Each binding is its buffer from the offset on, trimmed to whole elements.
  const buffers = Object.fromEntries(
    ir.buffers.map((binding, i) => {
      const bound = command.buffers[i]!;
      const stride = scalarBytes(binding.elem.scalar) * binding.elem.lanes;
      const length = bound.byteLength - (bound.byteLength % stride);
      return [binding.name, bound.buffer.subarray(bound.offset, bound.offset + length)];
    }),
  );
  const view = command.params && new DataView(command.params.buffer);
  const params = Object.fromEntries(
    ir.params.map((param, i) => [
      param.name,
      param.type === 'f32'
        ? view!.getFloat32(i * 4, true)
        : param.type === 'i32'
          ? view!.getInt32(i * 4, true)
          : view!.getUint32(i * 4, true),
    ]),
  );
  interpretKernel(ir, { groups: command.groups, buffers, params, subgroupSize });
}
