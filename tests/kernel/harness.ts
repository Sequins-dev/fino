/** Run one kernel launch in the interpreter or on a Metal device, over host arrays. */
import { packParams, type KernelIR, type ValType } from 'internal:kernel/ir';
import { interpretKernel } from 'internal:kernel/interpret';
import { lowerToMSL } from 'internal:kernel/msl';
import type { openDevice } from 'internal:metal';

export type Typed =
  | Float32Array
  | Float16Array
  | Int32Array
  | Uint32Array
  | Uint16Array
  | Uint8Array;

type Device = NonNullable<ReturnType<typeof openDevice>>;

/** Host storage for `length` elements of `type`; `bf16` as its raw bits. */
export function storage(type: ValType, length: number): Typed {
  const n = length * type.lanes;
  switch (type.scalar) {
    case 'f32':
      return new Float32Array(n);
    case 'f16':
      return new Float16Array(n);
    case 'bf16':
      return new Uint16Array(n);
    case 'i32':
      return new Int32Array(n);
    case 'u32':
      return new Uint32Array(n);
    default:
      return new Uint8Array(n);
  }
}

/** One launch: a kernel, its grid and parameters, and every buffer's starting contents. */
export interface Launch {
  ir: KernelIR;
  groups: [number, number, number];
  params?: Record<string, number>;
  buffers: Record<string, Typed>;
}

function copies(buffers: Record<string, Typed>): Record<string, Typed> {
  return Object.fromEntries(Object.entries(buffers).map(([name, data]) => [name, data.slice()]));
}

/** Run a launch in the interpreter, returning every buffer afterwards. */
export function interpret(launch: Launch): Record<string, Typed> {
  const buffers = copies(launch.buffers);
  interpretKernel(launch.ir, {
    groups: launch.groups,
    buffers,
    params: launch.params ?? {},
  });
  return buffers;
}

/** Run a launch on a Metal device, returning every buffer afterwards. */
export async function onMetal(device: Device, launch: Launch): Promise<Record<string, Typed>> {
  const { ir } = launch;
  const host = copies(launch.buffers);
  const gpu = ir.buffers.map((binding) => {
    const data = host[binding.name];
    if (!data) throw new Error(`no data for buffer '${binding.name}'`);
    // A zero-length allocation is not portable; the kernel never touches the slack.
    const buffer = device.allocate(Math.max(data.byteLength, 16));
    new Uint8Array(buffer.view()).set(
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
    );
    return buffer;
  });
  try {
    using queue = device.createQueue();
    using pipeline = await device.compile(lowerToMSL(ir), ir.name);
    await queue.submit([
      {
        pipeline,
        buffers: gpu,
        ...(ir.params.length > 0 ? { bytes: packParams(ir.params, launch.params ?? {}) } : {}),
        threadgroups: launch.groups,
        threadsPerThreadgroup: ir.wg,
      },
    ]);
    ir.buffers.forEach((binding, i) => {
      const data = host[binding.name]!;
      new Uint8Array(data.buffer, data.byteOffset, data.byteLength).set(
        new Uint8Array(gpu[i]!.view(), 0, data.byteLength),
      );
    });
    return host;
  } finally {
    for (const buffer of gpu) buffer.close();
  }
}

/** How far a float result may stray from its expected value. */
export interface Tolerance {
  /** Relative to the expected magnitude. */
  rel: number;
  /** Absolute, for results near zero. */
  abs: number;
}

export const EXACT: Tolerance = { rel: 0, abs: 0 };

/**
 * Whether `got` matches `want`: NaN matches NaN, an infinity only itself, and
 * a finite value within the tolerance.
 */
export function agree(got: number, want: number, tolerance: Tolerance): boolean {
  if (Number.isNaN(want)) return Number.isNaN(got);
  if (!Number.isFinite(want)) return got === want;
  if (!Number.isFinite(got)) return false;
  return Math.abs(got - want) <= Math.max(tolerance.abs, tolerance.rel * Math.abs(want));
}

/** The first index where `got` and `want` disagree, or -1. */
export function firstMismatch(
  got: ArrayLike<number>,
  want: ArrayLike<number>,
  tolerance: Tolerance,
): number {
  if (got.length !== want.length) return Math.min(got.length, want.length);
  for (let i = 0; i < want.length; i++) {
    if (!agree(got[i]!, want[i]!, tolerance)) return i;
  }
  return -1;
}
