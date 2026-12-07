/**
 * Softmax and normalisation along one axis on the reference backend: the
 * f64 oracle's values, the edges a fused kernel must match (overflow, NaN,
 * negative infinities, zero variance), rounding once on store, and the errors
 * composing raises before anything runs.
 */
import { describe, it } from 'fino:test/test';
import type { DType } from 'internal:tensor/dtype';
import { layerNorm, logSoftmax, rmsNorm, softmax } from 'internal:tensor/dispatch';
import { ReferenceBackend } from 'internal:tensor/reference';
import { compose, fromValues, realize, type Tensor } from 'internal:tensor/tensor';
import { FakeBackend } from './fake-backend.ts';

const cpu = new ReferenceBackend();
const make = (values: number[], shape: number[], dtype: DType = 'f64') =>
  fromValues(cpu, values, shape, dtype);

async function values(tensor: Tensor): Promise<number[]> {
  const data: ArrayLike<number | bigint> = await tensor.data();
  tensor.dispose();
  return Array.from(data, Number);
}

const close = (got: number[], want: number[], tolerance = 1e-15) =>
  got.length === want.length &&
  got.every((value, k) =>
    Number.isNaN(want[k]!)
      ? Number.isNaN(value)
      : Math.abs(value - want[k]!) <= tolerance * Math.max(1, Math.abs(want[k]!)),
  );

describe('tensor softmax', () => {
  it('normalises each line along the last axis by default', async (t) => {
    using x = make([1, 2, 3, 0, 0, 0], [2, 3]);
    const total = Math.exp(-2) + Math.exp(-1) + 1;
    const got = await values(softmax(x));
    t.ok(
      close(got, [Math.exp(-2) / total, Math.exp(-1) / total, 1 / total, 1 / 3, 1 / 3, 1 / 3]),
      String(got),
    );
  });

  it('runs along an interior axis', async (t) => {
    using x = make([0, 0, Math.log(3), 0], [2, 2]);
    t.ok(close(await values(softmax(x, 0)), [0.25, 0.5, 0.75, 0.5]));
  });

  it('subtracts the maximum so large values do not overflow', async (t) => {
    using x = make([1000, 1001], [2]);
    const e = Math.E;
    t.ok(close(await values(softmax(x)), [1 / (1 + e), e / (1 + e)]));
    t.ok(close(await values(logSoftmax(make([1000, 1000], [2]))), [-Math.LN2, -Math.LN2]));
  });

  it('makes a line NaN when it holds NaN or only negative infinities', async (t) => {
    using x = make([1, NaN, 0, 0, -Infinity, -Infinity], [3, 2]);
    t.ok(close(await values(softmax(x)), [NaN, NaN, 0.5, 0.5, NaN, NaN]));
    using y = make([0, -Infinity], [2]);
    t.deepEqual(await values(logSoftmax(y)), [0, -Infinity]);
    t.deepEqual(await values(softmax(y)), [1, 0]);
  });

  it('rounds each result once to a half-precision dtype', async (t) => {
    using x = make([0, 1, 2], [3], 'f16');
    const total = 1 + Math.E + Math.E ** 2;
    const want = [1 / total, Math.E / total, Math.E ** 2 / total].map(Math.f16round);
    t.deepEqual(await values(softmax(x)), want);
  });

  it('refuses integers and bad axes, and launches nothing for an empty result', async (t) => {
    using ints = make([1, 2], [2], 'i32');
    t.throws(() => softmax(ints), /softmax needs a float tensor, not i32; cast it first/);
    using x = make([1, 2], [2]);
    t.throws(() => logSoftmax(x, 1), /axis 1 is out of range/);
    t.throws(() => softmax(make([1], [])), /a rank-0 shape has no axes/);
    const fake = new FakeBackend();
    using none = fromValues(fake, [], [2, 0], 'f32');
    fake.log.length = 0;
    using out = softmax(none);
    await realize(out);
    t.deepEqual([...out.shape], [2, 0]);
    t.deepEqual(
      fake.log.filter((entry) => !entry.startsWith('alloc')),
      [],
    );
  });
});

describe('tensor normalisation', () => {
  const epsilon = Math.fround(1e-5);

  it('centres and scales each line for layer normalisation', async (t) => {
    using x = make([1, 2, 3, 4], [4]);
    const scale = 1 / Math.sqrt(1.25 + epsilon);
    t.ok(
      close(
        await values(layerNorm(x)),
        [-1.5, -0.5, 0.5, 1.5].map((c) => c * scale),
      ),
    );
  });

  it('applies a weight and bias per position along the axis', async (t) => {
    using x = make([1, 3, 10, 30], [2, 2]);
    using weight = make([2, 3], [2]);
    using bias = make([0.5, -0.5], [2]);
    const scale = 1 / Math.sqrt(1 + epsilon);
    const scaleTen = 1 / Math.sqrt(100 + epsilon);
    t.ok(
      close(await values(layerNorm(x, { weight, bias })), [
        -scale * 2 + 0.5,
        scale * 3 - 0.5,
        -10 * scaleTen * 2 + 0.5,
        10 * scaleTen * 3 - 0.5,
      ]),
    );
    using columns = make([2, 3], [2]);
    // Along axis 0 the lines are the columns [1, 10] and [3, 30].
    const first = 4.5 / Math.sqrt(4.5 ** 2 + epsilon);
    const second = 13.5 / Math.sqrt(13.5 ** 2 + epsilon);
    t.ok(
      close(await values(layerNorm(x, { axis: 0, weight: columns })), [
        -first * 2,
        -second * 2,
        first * 3,
        second * 3,
      ]),
    );
  });

  it('scales by the root mean square without centring', async (t) => {
    using x = make([3, 4], [2]);
    const scale = 1 / Math.sqrt(12.5 + epsilon);
    t.ok(close(await values(rmsNorm(x)), [3 * scale, 4 * scale]));
    t.ok(close(await values(rmsNorm(x, { epsilon: 0.5 })), [3 / Math.sqrt(13), 4 / Math.sqrt(13)]));
  });

  it('follows IEEE when a line has no spread and epsilon is zero', async (t) => {
    using constant = make([2, 2], [2]);
    t.ok(close(await values(layerNorm(constant, { epsilon: 0 })), [NaN, NaN]));
    t.ok(close(await values(rmsNorm(make([0, 0], [2]), { epsilon: 0 })), [NaN, NaN]));
    t.ok(close(await values(layerNorm(constant)), [0, 0]));
  });

  it('hands every backend the f32 epsilon and the operands it was given', async (t) => {
    const fake = new FakeBackend();
    using x = fromValues(fake, [1, 2], [1, 2], 'f32');
    using weight = fromValues(fake, [1, 1], [2], 'f32');
    fake.log.length = 0;
    using out = rmsNorm(x, { weight, epsilon: 1e-6 });
    await realize(out);
    const launch = fake.log.find((entry) => entry.startsWith('normalize')) ?? '';
    // The weight is passed, the absent bias is not, along axis 1.
    t.ok(/^normalize rms b\d+ b\d+ b\d+ - 1 /.test(launch), launch);
    t.ok(launch.endsWith(` ${Math.fround(1e-6)} s0`), launch);
    t.deepEqual([...out.shape], [1, 2]);
  });

  it('checks its operands before launching', (t) => {
    using x = make([1, 2], [2]);
    t.throws(() => layerNorm(make([1, 2], [2], 'i32')), /layerNorm needs a float tensor/);
    t.throws(
      () => layerNorm(x, { weight: make([1, 2, 3], [3]) }),
      /layerNorm over an axis of 2 takes \[2\] f64 weights and biases, not \[3\] f64/,
    );
    t.throws(() => rmsNorm(x, { bias: make([1, 2], [2], 'f32') }), /not \[2\] f32/);
    t.throws(() => rmsNorm(x, { weight: make([1, 2], [2, 1]) }), /not \[2, 1\] f64/);
    const gone = make([1, 1], [2]);
    gone.dispose();
    t.throws(() => layerNorm(x, { weight: gone }), /was disposed/);
    using elsewhere = fromValues(new ReferenceBackend(1), [1, 1], [2], 'f64');
    t.throws(() => layerNorm(x, { weight: elsewhere }), /on cpu:0 and cpu:1/);
    t.throws(
      () => layerNorm(x, { epsilon: -1 }),
      /epsilon must be a finite number of at least 0, not -1/,
    );
    t.throws(() => rmsNorm(x, { epsilon: NaN }), /not NaN/);
    // Composed directly, the operands must agree with the weight and bias attributes.
    const attrs = { axis: -1, epsilon: 0, weight: true, bias: false };
    t.throws(() => compose('layerNorm', [x], attrs), /takes 1 weight and bias operand\(s\), not 0/);
    t.throws(
      () => compose('softmax', [x, x]),
      /softmax takes 0 weight and bias operand\(s\), not 1/,
    );
    t.throws(() => compose('rmsNorm', [x, 2], attrs), /not 2$/);
    t.throws(() => compose('softmax', [2, x]), /softmax takes a tensor/);
  });
});
