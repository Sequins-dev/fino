/**
 * `fino:tensor/optim` gradient clipping and learning-rate schedules:
 * `clipGradNorm` measures the global L2 norm over every gradient, scales
 * only when it exceeds the maximum, skips missing gradients, handles zero
 * and half-precision gradients, never scales by a non-finite norm, and
 * changes nothing when a gradient changes under it; the schedules follow
 * their formulas and compose.
 */
import { describe, it } from 'fino:test/test';
import { realize, tensor, type Tensor } from 'fino:tensor';
import { Parameter } from 'fino:tensor/nn';
import { clipGradNorm, cosineDecay, stepDecay, warmup } from 'fino:tensor/optim';
import { gpuProvider } from 'internal:gpu/backend';
import { createFakeDriver } from 'internal:gpu/fake';
import { defaultRegistry } from 'internal:tensor/registry';

if (!defaultRegistry.types().includes('gpufake')) {
  defaultRegistry.register(gpuProvider('gpufake', () => createFakeDriver(), -50));
}

const values = async (t: Tensor) => Array.from(await t.data(), Number);

function param(values: number[], grad: number[] | null, dtype: 'f32' | 'f16' | 'f64' = 'f32') {
  const p = new Parameter(tensor(values, { dtype }));
  if (grad) p.grad = tensor(grad, { dtype });
  return p;
}

const near = (a: number, b: number, tol = 1e-6) =>
  Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));

describe('fino:tensor/optim clipGradNorm', () => {
  it('scales every gradient by maxNorm / (norm + 1e-6) when the norm is above it', async (t) => {
    using a = param([0, 0], [3, 0]);
    using b = param([0, 0, 0], [0, 4, 0]);
    const norm = await clipGradNorm([a, b], 1);
    t.ok(near(norm, 5), `norm ${norm}`);
    const scale = 1 / (5 + 1e-6);
    const [ga, gb] = [await values(a.grad!), await values(b.grad!)];
    t.ok(near(ga[0]!, 3 * scale) && ga[1] === 0, `a.grad ${ga}`);
    t.ok(near(gb[1]!, 4 * scale), `b.grad ${gb}`);
    t.ok(a.grad!.realized && b.grad!.realized, 'the clipped gradients are realized');
    t.ok(near(await clipGradNorm([a, b], 1), 1, 1e-5), 'the clipped norm is maxNorm');
  });

  it('leaves gradients as they are at or below maxNorm', async (t) => {
    using a = param([0, 0], [3, 4]);
    const grad = a.grad!;
    t.ok(near(await clipGradNorm([a], 5), 5));
    t.equal(a.grad, grad, 'the same tensor');
    t.ok(near(await clipGradNorm([a], Infinity), 5));
    t.equal(a.grad, grad);
    t.deepEqual(await values(a.grad!), [3, 4]);
  });

  it('skips parameters without gradients, and is 0 when none has one', async (t) => {
    using a = param([0, 0], null);
    using b = param([0], [-2]);
    t.equal(await clipGradNorm([a], 1), 0);
    t.equal(await clipGradNorm([], 1), 0);
    t.equal(a.grad, null);
    t.ok(near(await clipGradNorm([a, b, b], 1), 2), 'a parameter listed twice counts once');
    t.equal(a.grad, null);
    t.ok(near((await values(b.grad!))[0]!, -2 / (2 + 1e-6)));
  });

  it('clips a gradient tensor two parameters share once, and both keep a live copy', async (t) => {
    using a = param([0, 0], [3, 4]);
    using b = param([0, 0], null);
    const shared = a.grad!;
    b.grad = shared;
    t.ok(near(await clipGradNorm([a, b], 1), 5), 'the shared gradient is measured once');
    t.ok(a.grad !== shared && b.grad !== shared, 'both holders are given the clipped gradient');
    t.ok(!a.grad!.disposed && !b.grad!.disposed, 'neither holder is left a disposed gradient');
    const scale = 1 / (5 + 1e-6);
    for (const [name, p] of [
      ['a', a],
      ['b', b],
    ] as const) {
      const g = await values(p.grad!);
      t.ok(near(g[0]!, 3 * scale) && near(g[1]!, 4 * scale), `${name}.grad ${g} is scaled once`);
    }
    // A step disposes one holder's gradient; the other must stay readable.
    a.grad = null;
    t.ok(!b.grad!.disposed, 'clearing one holder leaves the other gradient alive');
    t.ok(near((await values(b.grad!))[1]!, 4 * scale));
  });

  it('treats a parameter and its value as one gradient slot', async (t) => {
    using a = param([0, 0], [3, 4]);
    t.ok(near(await clipGradNorm([a, a.value], 1), 5));
    t.ok(!a.grad!.disposed, 'the slot keeps a live gradient');
    t.equal(a.grad, a.value.grad);
    const g = await values(a.grad!);
    t.ok(near(Math.hypot(g[0]!, g[1]!), 1, 1e-5), `scaled once: ${g}`);
  });

  it('measures zero gradients as 0 and leaves them', async (t) => {
    using a = param([1, 2], [0, 0]);
    const grad = a.grad!;
    t.equal(await clipGradNorm([a], 0), 0);
    t.equal(a.grad, grad);
    t.deepEqual(await values(a.grad!), [0, 0]);
  });

  it('clips everything to zero with maxNorm 0', async (t) => {
    using a = param([1, 2], [1, -1]);
    t.ok(near(await clipGradNorm([a], 0), Math.SQRT2));
    t.deepEqual(await values(a.grad!), [0, -0]);
  });

  it('never scales by an infinite or NaN norm, and rejects on request', async (t) => {
    for (const bad of [Infinity, -Infinity, Number.NaN]) {
      using a = param([0, 0], [1, bad]);
      using b = param([0], [2]);
      const before = [a.grad, b.grad];
      const norm = await clipGradNorm([a, b], 1);
      t.ok(Number.isNaN(bad) ? Number.isNaN(norm) : norm === Infinity, `norm ${norm} for ${bad}`);
      t.deepEqual([a.grad, b.grad], before, 'the same gradients');
      t.deepEqual(await values(b.grad!), [2]);
      await t.rejects(
        () => clipGradNorm([a, b], 1, { errorIfNonfinite: true }),
        /the total gradient norm is (Infinity|NaN); nothing was clipped/,
      );
      t.deepEqual([a.grad, b.grad], before);
    }
  });

  it('sums half-precision squares in f32, so a large f16 gradient does not overflow', async (t) => {
    // 300² = 90000 is beyond f16's 65504.
    using a = param([0, 0], [300, 400], 'f16');
    const norm = await clipGradNorm([a], 1000);
    t.equal(norm, 500);
    using b = param([0], [1], 'f64');
    t.ok(near(await clipGradNorm([a, b], 1000), Math.sqrt(250001)), 'f16 and f64 together');
    t.equal(a.grad!.dtype, 'f16');
  });

  it('adds norms across devices on the host', async (t) => {
    using a = param([0], [3]);
    using b = new Parameter(tensor([0], { dtype: 'f32', device: 'gpufake' }));
    b.grad = tensor([4], { dtype: 'f32', device: 'gpufake' });
    t.ok(near(await clipGradNorm([a, b], 1), 5));
    t.ok(near((await values(b.grad!))[0]!, 4 / (5 + 1e-6)));
    t.equal(b.grad!.device.type, 'gpufake');
  });

  it('clips plain tensors with gradients too', async (t) => {
    using x = tensor([1, 2], { dtype: 'f32', requiresGrad: true });
    x.grad = tensor([6, 8], { dtype: 'f32' });
    t.ok(near(await clipGradNorm([x], 5), 10));
    t.ok(near((await values(x.grad!))[1]!, 4, 1e-5));
  });

  it('throws synchronously for a bad maxNorm or parameter', (t) => {
    using a = param([0], [1]);
    t.throws(() => clipGradNorm([a], -1), /maxNorm must be a number of at least 0, not -1/);
    t.throws(() => clipGradNorm([a], Number.NaN), /not NaN/);
    t.throws(() => clipGradNorm([a], '1' as never), /maxNorm must be/);
    t.throws(() => clipGradNorm([5 as never], 1), /takes parameters or tensors, not 5/);
    const gone = param([0], [1]);
    gone.dispose();
    t.throws(() => clipGradNorm([a, gone], 1), /was disposed/);
  });

  it('changes nothing when a gradient is replaced while it runs', async (t) => {
    using a = param([0, 0], [30, 40]);
    using b = param([0], [1]);
    const clipping = clipGradNorm([a, b], 1);
    const replacement = tensor([7], { dtype: 'f32' });
    b.grad = replacement;
    await t.rejects(() => clipping, /a gradient was replaced while its norm was measured/);
    t.deepEqual(await values(a.grad!), [30, 40]);
    t.equal(b.grad, replacement);
  });

  it('realizes unrealized gradients once, with the norm', async (t) => {
    using a = param([1, 2], null);
    using base = tensor([3, 4], { dtype: 'f32' });
    await realize(base);
    a.grad = base.mul(2);
    t.notOk(a.grad!.realized);
    t.ok(near(await clipGradNorm([a], 100), 10));
    t.ok(a.grad!.realized);
  });
});

describe('fino:tensor/optim schedules', () => {
  it('decays along a cosine, then holds', (t) => {
    const schedule = cosineDecay({ from: 1, to: 0.1, steps: 10 });
    t.equal(schedule(0), 1);
    t.ok(near(schedule(5), 0.55));
    t.ok(near(schedule(10), 0.1));
    t.ok(near(schedule(1000), 0.1));
    t.ok(near(cosineDecay({ from: 2, steps: 4 })(2), 1));
  });

  it('decays in steps', (t) => {
    const schedule = stepDecay({ from: 1, every: 3 });
    t.deepEqual(
      [0, 2, 3, 5, 6].map(schedule).map((x) => +x.toPrecision(12)),
      [1, 1, 0.1, 0.1, 0.01],
    );
    t.equal(stepDecay({ from: 8, every: 1, gamma: 0.5 })(3), 1);
  });

  it('warms up linearly into any schedule, or a constant', (t) => {
    const constant = warmup(4, 0.8);
    [0.2, 0.4, 0.6, 0.8, 0.8, 0.8].forEach((want, i) =>
      t.ok(near(constant([0, 1, 2, 3, 4, 100][i]!), want), `step ${i}`),
    );
    const composed = warmup(2, cosineDecay({ from: 1, steps: 4 }));
    t.deepEqual([0, 1].map(composed), [0.5, 1]);
    t.equal(composed(2), 1, 'the wrapped schedule starts where warmup ends');
    t.ok(near(composed(4), 0.5));
    t.ok(near(composed(6), 0));
    t.equal(warmup(0, 0.3)(0), 0.3);
  });

  it('refuses bad options and step indices', (t) => {
    t.throws(
      () => cosineDecay({ from: 1, steps: 0 }),
      /steps must be a whole number of at least 1/,
    );
    t.throws(() => cosineDecay({ from: -1, steps: 3 }), /from must be a finite number/);
    t.throws(() => stepDecay({ from: 1, every: 1.5 }), /every must be a whole number/);
    t.throws(() => stepDecay({ from: 1, every: 2, gamma: -1 }), /gamma must be/);
    t.throws(() => warmup(-1, 1), /warmup steps must be/);
    t.throws(() => warmup(2, 'x' as never), /a schedule is a function/);
    t.throws(() => warmup(2, -1), /rate must be/);
    const schedule = cosineDecay({ from: 1, steps: 3 });
    t.throws(() => schedule(-1), /a step index is a whole number of at least 0, not -1/);
    t.throws(() => schedule(0.5), /not 0\.5/);
    t.throws(() => warmup(2, 1)(Number.NaN), /not NaN/);
  });
});

describe('fino:tensor/optim clipGradNorm review fixes', () => {
  it('throws synchronously when parameters is not iterable', (t) => {
    t.throws(
      () => clipGradNorm(undefined as never, 1),
      /iterable of parameters or tensors, not undefined/,
    );
    t.throws(() => clipGradNorm(null as never, 1), /iterable of parameters or tensors, not null/);
    t.throws(() => clipGradNorm(5 as never, 1), /iterable of parameters or tensors, not 5/);
  });

  it('measures and scales a gradient named by two holders once', async (t) => {
    using a = param([0, 0], [3, 4]);
    t.ok(near(await clipGradNorm([a, a.value], 1), 5), 'a parameter and its value count once');
    const got = await values(a.grad!);
    t.ok(near(got[0]!, 3 / (5 + 1e-6)) && near(got[1]!, 4 / (5 + 1e-6)), `scaled once: ${got}`);
    t.ok(near(await clipGradNorm([a, a, a.value], 10), 1, 1e-5));
  });

  it('measures f32 gradients whose squares overflow f32 without overflowing', async (t) => {
    using a = param([0, 0], [3e20, 4e20]);
    using b = param([0], [1]);
    const norm = await clipGradNorm([a, b], 1);
    t.ok(Number.isFinite(norm) && near(norm, 5e20, 1e-6), `norm ${norm}`);
    const got = await values(a.grad!);
    t.ok(near(got[0]!, 0.6, 1e-5) && near(got[1]!, 0.8, 1e-5), `clipped: ${got}`);
    // The largest magnitude itself overflowing is still infinite.
    using c = param([0], [Infinity]);
    t.equal(await clipGradNorm([b, c], 1), Infinity);
  });

  it('changes nothing when a gradient is replaced while the scaled ones realize', async (t) => {
    class Swapping extends Parameter {
      reads = 0;
      replacement: Tensor | null = null;
      override get grad(): Tensor | null {
        // Read 1 collects, read 2 checks after measuring, read 3 checks after scaling.
        if (++this.reads === 3) super.grad = this.replacement;
        return super.grad;
      }
      override set grad(value: Tensor | null) {
        super.grad = value;
      }
    }
    using a = param([0, 0], [30, 40]);
    using b = new Swapping(tensor([0], { dtype: 'f32' }));
    b.grad = tensor([1], { dtype: 'f32' });
    b.reads = 0;
    const replacement = tensor([7], { dtype: 'f32' });
    b.replacement = replacement;
    const aGrad = a.grad;
    await t.rejects(
      () => clipGradNorm([a, b], 1),
      /a gradient was replaced while it was clipped; nothing was clipped/,
    );
    t.equal(b.reads, 3, 'the replacement landed in the scaling phase');
    t.equal(a.grad, aGrad, 'a keeps its unclipped gradient');
    t.deepEqual(await values(a.grad!), [30, 40]);
    t.equal(b.grad, replacement);
  });
});
