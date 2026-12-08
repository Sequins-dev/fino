/**
 * Small compute kernels for the Vulkan tests, lowered to SPIR-V from the
 * kernel IR, with the JS reference each fake dispatch runs instead.
 */
import { E, KernelBuilder, vt } from 'internal:kernel/ir';
import { lowerToSPIRV } from 'internal:kernel/spirv';
import type { VulkanProgram } from 'internal:vulkan';
import type { FakeDispatch, FakeVulkan } from './fake-vulkan.ts';

/** `output[i] = input[i] * k + c` for `i < count`; parameters `count`, `k`, `c`. */
export function scaleProgram(entry = 'scale', workgroup = 64): VulkanProgram {
  const b = new KernelBuilder(entry, [workgroup, 1, 1]);
  b.buffer('input', vt('f32'), 'read');
  b.buffer('output', vt('f32'), 'write');
  const count = b.param('count');
  const k = b.param('k', 'f32');
  const c = b.param('c', 'f32');
  b.gridStride(count, (i) => b.store('output', i, E.add(E.mul(E.load('input', i), k), c)));
  return { words: lowerToSPIRV(b.build()), entry, bindings: 2, paramBytes: 12 };
}

/** The parameter block {@link scaleProgram} takes. */
export function scaleParams(count: number, k: number, c: number): Uint8Array {
  const view = new DataView(new ArrayBuffer(12));
  view.setUint32(0, count, true);
  view.setFloat32(4, k, true);
  view.setFloat32(8, c, true);
  return new Uint8Array(view.buffer);
}

/** `data[i] += 1` for `i < count`, in place; parameter `count`. */
export function incrementProgram(entry = 'increment'): VulkanProgram {
  const b = new KernelBuilder(entry, [64, 1, 1]);
  b.buffer('data', vt('u32'), 'readwrite');
  const count = b.param('count');
  b.gridStride(count, (i) => b.store('data', i, E.add(E.load('data', i), E.u32(1))));
  return { words: lowerToSPIRV(b.build()), entry, bindings: 1, paramBytes: 4 };
}

/** A kernel with no buffers and no parameters, which does nothing. */
export function emptyProgram(entry = 'empty'): VulkanProgram {
  return {
    words: lowerToSPIRV(new KernelBuilder(entry, [1, 1, 1]).build()),
    entry,
    bindings: 0,
    paramBytes: 0,
  };
}

/**
 * A kernel whose body is `steps` dependent statements, so the driver's
 * compiler has real work to do. It computes `output[i] = f(input[i])` for
 * `i < count`, where `f` is {@link heavyReference}.
 */
export function heavyProgram(steps: number, entry = 'heavy'): VulkanProgram {
  const b = new KernelBuilder(entry, [64, 1, 1]);
  b.buffer('input', vt('u32'), 'read');
  b.buffer('output', vt('u32'), 'write');
  const count = b.param('count');
  b.gridStride(count, (i) => {
    b.var('x', vt('u32'), E.load('input', i));
    for (let step = 0; step < steps; step++) {
      // Each step depends on the one before, so none can be folded away.
      const mixed = E.bin('xor', E.mul(E.var('x'), E.u32(2654435761)), E.u32(step));
      b.assign('x', E.add(mixed, E.bin('shr', E.var('x'), E.u32((step % 7) + 1))));
    }
    b.store('output', i, E.var('x'));
  });
  return { words: lowerToSPIRV(b.build()), entry, bindings: 2, paramBytes: 4 };
}

/** What {@link heavyProgram} computes for one element. */
export function heavyReference(value: number, steps: number): number {
  let x = value >>> 0;
  for (let step = 0; step < steps; step++) {
    const mixed = (Math.imul(x, 2654435761) ^ step) >>> 0;
    x = (mixed + (x >>> ((step % 7) + 1))) >>> 0;
  }
  return x;
}

/** One parameter word. */
export function u32Params(value: number): Uint8Array {
  return new Uint8Array(Uint32Array.of(value).buffer);
}

function floats(bytes: Uint8Array): Float32Array {
  return new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

function words(bytes: Uint8Array): Uint32Array {
  return new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4);
}

/** Register JS stand-ins for the kernels above under their default names. */
export function registerFakeKernels(fake: FakeVulkan): void {
  fake.kernels.set('scale', ({ buffers, params }: FakeDispatch) => {
    const view = new DataView(params.buffer, params.byteOffset, params.byteLength);
    const [count, k, c] = [
      view.getUint32(0, true),
      view.getFloat32(4, true),
      view.getFloat32(8, true),
    ];
    const input = floats(buffers[0]!);
    const output = floats(buffers[1]!);
    for (let i = 0; i < count; i++) output[i] = Math.fround(Math.fround(input[i]! * k) + c);
  });
  fake.kernels.set('increment', ({ buffers, params }: FakeDispatch) => {
    const count = words(params)[0]!;
    const data = words(buffers[0]!);
    for (let i = 0; i < count; i++) data[i] = data[i]! + 1;
  });
  fake.kernels.set('empty', () => {});
}
