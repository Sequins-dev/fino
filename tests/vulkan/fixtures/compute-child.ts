/**
 * Fixture: one Realm's whole Vulkan compute lifetime. It opens its own
 * device, compiles a heavy kernel off the event loop, dispatches it, and
 * disposes, returning the results so the parent can check them.
 */
import { tryOpenDevice } from 'internal:vulkan';
import { heavyProgram, u32Params } from '../kernels.ts';

export default async function computeInChild(input: {
  seed: number;
  steps: number;
  count: number;
}): Promise<number[]> {
  const opened = tryOpenDevice();
  if (!opened.device) throw new Error(opened.reason);
  await using device = opened.device;
  const pipeline = await device.compile(heavyProgram(input.steps));
  const source = device.allocate(input.count * 4);
  const result = device.allocate(input.count * 4);
  source.write(
    0,
    Uint32Array.from({ length: input.count }, (_, i) => input.seed + i),
  );
  await device.createQueue().submit([
    {
      op: 'dispatch',
      pipeline,
      bindings: [source, result],
      params: u32Params(input.count),
      groups: [Math.ceil(input.count / 64), 1, 1],
    },
  ]);
  return Array.from(new Uint32Array(result.read().buffer));
}
