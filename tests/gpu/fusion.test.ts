/**
 * Elementwise fusion on the GPU backend: a chain of operations realized at
 * once runs as one kernel and stores, bit for bit, what realizing each step
 * on its own does — across interior compares, wrapping integers, broadcast
 * inputs, weak scalars, and repeated reads — while values that are kept,
 * read twice, or held in a 16-bit float stay their own launches. On Metal it
 * also shows a multiply and an add are not contracted into one rounding.
 */
import { describe, it } from 'fino:test/test';
import { GpuBackend } from 'internal:gpu/backend';
import { createFakeDriver, type FakeGpuDriver } from 'internal:gpu/fake';
import { openMetalDriver } from 'internal:gpu/metal';
import type { DeviceBackend, FusedProgram } from 'internal:tensor/backend';
import { binary, cast, compare, unary } from 'internal:tensor/dispatch';
import { ReferenceBackend } from 'internal:tensor/reference';
import { fromValues, realize, type Tensor } from 'internal:tensor/tensor';

const metal = openMetalDriver();
await metal?.dispose();

function fake(): { gpu: GpuBackend; driver: FakeGpuDriver } {
  const driver = createFakeDriver();
  return { gpu: new GpuBackend(driver), driver };
}

/** The kernels `gpu` has dispatched since the log was last cleared, once its work has run. */
async function dispatches(gpu: GpuBackend, driver: FakeGpuDriver): Promise<string[]> {
  await gpu.sync(gpu.defaultStream);
  return driver.log
    .filter((line) => line.startsWith('dispatch '))
    .map((line) => line.split(' ')[1]!.replace(/_[0-9a-f]+$/, ''));
}

/** Values with the awkward cases: signed zeros, NaN, infinities, and large and fractional magnitudes. */
const SPECIAL = [0, -0, 1.5, -2.5, 3e38, -7, NaN, Infinity, -Infinity, 0.1, 255.9, -1e-30];

/**
 * Realize the tensors `build` makes, once all at once and once a step at a
 * time (every intermediate realized before the next is composed), and
 * expect the final values to agree bit for bit.
 */
async function sameAsStepwise(
  t: { deepEqual(a: unknown, b: unknown, message?: string): void },
  backend: DeviceBackend,
  build: (step: (x: Tensor) => Promise<Tensor> | Tensor) => Promise<Tensor>,
  message?: string,
) {
  const fused = await build((x) => x);
  await realize(fused);
  const stepwise = await build(async (x) => {
    await realize(x);
    return x;
  });
  t.deepEqual([...(await fused.bytes())], [...(await stepwise.bytes())], message);
}

describe('GPU elementwise fusion', () => {
  it('runs a chain as one kernel', async (t) => {
    const { gpu, driver } = fake();
    const x = fromValues(gpu, [1, -2, 3, -4], [4], 'f32');
    await realize(x);
    driver.log.length = 0;
    const y = unary('exp', binary('add', binary('mul', unary('neg', x), 0.5), 1));
    await realize(y);
    t.deepEqual(await dispatches(gpu, driver), ['ew_fused']);
    const reference = new ReferenceBackend();
    const r = fromValues(reference, [1, -2, 3, -4], [4], 'f32');
    const expected = unary('exp', binary('add', binary('mul', unary('neg', r), 0.5), 1));
    t.deepEqual(await y.data(), await expected.data(), 'what the reference computes');
    gpu.dispose();
  });

  it('stores what running each step does, bit for bit', async (t) => {
    const { gpu } = fake();
    const values = fromValues(gpu, SPECIAL, [SPECIAL.length], 'f32');
    const ints = fromValues(
      gpu,
      [0, 1, -1, 2147483647, -2147483648, 77, 200, -5, 9, 3, 4, 5],
      [12],
      'i32',
    );
    const bytes = fromValues(gpu, [0, 1, 2, 250, 255, 128, 7, 9, 64, 3, 30, 31], [12], 'u8');
    const row = fromValues(gpu, [2, -0, 0.25], [1, 3], 'f32');
    await realize(values, ints, bytes, row);
    await sameAsStepwise(
      t,
      gpu,
      async (step) => {
        const gt = await step(compare('gt', values, 0));
        return binary('mul', values, gt);
      },
      'an interior compare read back as a number',
    );
    await sameAsStepwise(
      t,
      gpu,
      async (step) => {
        const wrapped = await step(binary('add', bytes, 200));
        return binary('mul', wrapped, 3);
      },
      'an interior u8 that wraps',
    );
    await sameAsStepwise(
      t,
      gpu,
      async (step) => {
        const sum = await step(binary('add', ints, ints));
        const max = await step(binary('maximum', sum, -3));
        return unary('neg', max);
      },
      'wrapping i32 arithmetic',
    );
    await sameAsStepwise(
      t,
      gpu,
      async (step) => {
        const grid = values.reshape([4, 3]);
        const scaled = await step(binary('mul', grid, row));
        const shifted = await step(binary('sub', scaled, 1.1));
        return binary('minimum', shifted, row);
      },
      'broadcast inputs, scalars, and a signed-zero minimum',
    );
    await sameAsStepwise(
      t,
      gpu,
      async (step) => {
        const e = await step(unary('tanh', values));
        return binary('mul', e, e);
      },
      'a step read twice by the next',
    );
    gpu.dispose();
  });

  it('leaves kept, shared, and 16-bit values in launches of their own', async (t) => {
    const { gpu, driver } = fake();
    const x = fromValues(gpu, [1, 2, 3, 4], [4], 'f32');
    await realize(x);
    driver.log.length = 0;
    const kept = unary('neg', x);
    const final = unary('exp', kept);
    await realize(kept, final);
    t.equal((await dispatches(gpu, driver)).length, 2, 'a kept value is stored');
    driver.log.length = 0;
    const shared = unary('neg', x);
    await realize(binary('add', unary('exp', shared), unary('abs', shared)));
    t.equal(
      (await dispatches(gpu, driver)).length,
      2,
      'a value two operations read is stored once, and the rest fuse',
    );
    driver.log.length = 0;
    const half = cast(x, 'f16');
    await realize(unary('neg', unary('abs', half)));
    t.equal(
      (await dispatches(gpu, driver)).length,
      3,
      'a cast runs alone, and an f16 interior value is rounded by storing it',
    );
    gpu.dispose();
  });

  it('accepts only programs one kernel runs exactly', (t) => {
    const { gpu } = fake();
    const program = (steps: FusedProgram['steps']): FusedProgram => ({ steps });
    const neg = { op: 'neg', args: [{ input: 0 }], compute: 'f32', dtype: 'f32' } as const;
    t.ok(gpu.fusion.accepts(program([neg, { ...neg, args: [{ step: 0 }] }]), ['f32']));
    t.equal(gpu.fusion.accepts(program([]), ['f32']), false, 'no steps');
    t.equal(gpu.fusion.accepts(program([neg]), []), false, 'no inputs');
    t.equal(gpu.fusion.accepts(program([neg]), ['f64']), false, 'an input it cannot hold');
    t.equal(
      gpu.fusion.accepts(
        program([{ ...neg, op: 'where', args: [{ input: 0 }, { input: 0 }, { input: 0 }] }]),
        ['f32'],
      ),
      false,
      'where',
    );
    t.equal(
      gpu.fusion.accepts(
        program([
          { ...neg, compute: 'i32', dtype: 'i32' },
          { ...neg, args: [{ step: 0 }] },
        ]),
        ['f32'],
      ),
      false,
      'steps in two kernel types',
    );
    t.equal(
      gpu.fusion.accepts(
        program([
          { ...neg, compute: 'f16', dtype: 'f16' },
          { ...neg, args: [{ step: 0 }] },
        ]),
        ['f32'],
      ),
      false,
      'an f16 interior',
    );
    t.equal(
      gpu.fusion.accepts(program([{ ...neg, args: [{ step: 0 }] }]), ['f32']),
      false,
      'a forward reference',
    );
    t.equal(
      gpu.fusion.accepts(program([{ ...neg, args: [{ input: 1 }] }]), ['f32']),
      false,
      'a missing input',
    );
    t.equal(
      gpu.fusion.accepts(
        program(
          Array.from({ length: 9 }, () => ({
            ...neg,
            op: 'add',
            args: [{ scalar: 1 }, { scalar: 2 }],
          })),
        ),
        ['f32'],
      ),
      false,
      'too many scalars',
    );
    t.throws(
      () =>
        gpu.fusion.run(
          program([]),
          [],
          { buffer: null!, dtype: 'f32', shape: [1], strides: [1], offset: 0 },
          gpu.defaultStream,
        ),
      /cannot run this fused program/,
    );
    gpu.dispose();
  });

  if (metal) {
    it('keeps a multiply and an add as two roundings on Metal', async (t) => {
      const gpu = new GpuBackend(openMetalDriver()!);
      const a = 1 + 2 ** -12;
      const x = fromValues(gpu, [a, a, 2, 3], [4], 'f32');
      await realize(x);
      const fused = binary('add', binary('mul', x, x), -1);
      t.deepEqual(
        [...(await fused.data())],
        [Math.fround(Math.fround(a * a) - 1), Math.fround(Math.fround(a * a) - 1), 3, 8],
      );
      gpu.dispose();
    });
  }
});
