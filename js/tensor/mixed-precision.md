---
weight: 145
---
# Mixed precision

Half precision halves the memory a tensor takes and, on hardware with 16-bit
matrix units, multiplies matrix throughput. It also keeps about three decimal
digits, and `f16` overflows above 65504 and flushes anything below about
6e-8 to zero. Mixed precision spends that trade only where it is affordable:

- [`fino:tensor`](../tensor.md)'s `autocast` runs matrix products in `f16`
  or `bf16` while parameters stay `f32` master weights, and keeps the
  operations half precision would ruin in `f32`.
- [`fino:tensor/optim`](./optim.md)'s `GradScaler` keeps the gradients
  flowing back through those half-precision values inside the range they
  can represent.

Training usually needs both. Autocast without scaling silently loses small
gradients; scaling without autocast costs a multiply for nothing.

## A mixed-precision training loop

```ts no_run
import { Generator, autocast, tensor } from 'fino:tensor';
import { Linear, Sequential, mseLoss } from 'fino:tensor/nn';
import { AdamW, GradScaler, clipGradNorm } from 'fino:tensor/optim';

const generator = new Generator(7);
using model = new Sequential(new Linear(3, 16, { generator }), new Linear(16, 1, { generator }));
using optimizer = new AdamW(model.parameters(), { lr: 1e-3 });
const scaler = new GradScaler();

const inputs = tensor([[0, 0.5, 1], [1, -1, 0.5]]);
const targets = tensor([[0.5], [-1]]);
for (let step = 0; step < 100; step++) {
  using loss = autocast('f16', () => mseLoss(model.forward(inputs), targets));
  using scaled = scaler.scale(loss);
  scaled.backward();
  await scaler.unscale(optimizer); // only needed before clipping or reading gradients
  await clipGradNorm(model.parameters(), 1);
  const stepped = await scaler.step(optimizer, { with: [loss] });
  scaler.update();
  if (!stepped) console.log(`step ${step} overflowed; the scale is now ${scaler.lossScale}`);
}
```

## What autocast changes

`autocast(dtype, fn)` runs `fn` and returns what it returns. Tensors compose
synchronously, so the policy applies to every operation `fn` composes, at the
moment it is composed:

| Operations | Inside the scope |
|---|---|
| `matmul` (and so `Linear`, attention) | `f32` operands are cast to `dtype`; integer operands are left alone, and nothing is lowered when either operand is `f64`. |
| `sum`, `mean`, `prod`, `softmax`, `logSoftmax`, `layerNorm`, `rmsNorm`, and `fino:tensor/nn`'s `mseLoss`, `nllLoss`, and `crossEntropy` | `f16` and `bf16` operands are cast to `f32`. |
| everything else | composed as usual, so operands promote as always. |

The second list is there because those results either overflow half
precision (a sum of a few thousand ordinary values, or a squared difference
above 256, passes 65504) or lose the precision a loss depends on. A product
with an `f64` operand promotes to `f64` anyway, so lowering its other
operand would only throw away precision. Everything else promotes normally, so a lowered
product added to an `f32` bias is `f32` again, which is why a `Linear` layer
with a bias returns `f32` under autocast.

The casts autocast adds are ordinary graph operations. Gradients flow back
through them, so parameters receive `f32` gradients, and `backward()` always
composes with the policy off, so each gradient rule works in the dtypes its
forward operation did. A result under autocast equals the same program with
those casts written out, bit for bit.

Scopes nest, and `autocast(null, fn)` turns the policy off inside one. An
`async` `fn` is refused before it runs: whatever it composed after its first
`await` would escape the scope. A plain function that returns a promise is
refused too, after it has run; the promise gets a rejection handler, so its
failure is never reported as unhandled. A device that cannot hold `dtype` is refused when a product
is composed, with an error naming the device and the dtypes it holds.

`f16` and `bf16` are storage formats in Fino: operations compute in `f32` and
round once on store. Half precision therefore never makes a result *less*
accurate than storing it would, but it does not make the reference CPU device
faster either. The speed is a property of devices with half-precision matrix
units.

## Loss scaling

A `GradScaler` multiplies the loss by a large factor (2^16 at first) before
`backward()`, which moves every gradient up into the representable range,
and divides the gradients by the same factor before the optimizer uses them.
Scaling by a power of two and back is exact, so when nothing overflows, a
scaled step is bit-identical to an unscaled one.

The factor adapts:

- `unscale(optimizer)` divides each gradient and checks every element is
  finite. That reads one value back per device, so it is a synchronisation
  point, like `clipGradNorm`.
- `step(optimizer)` steps only when they were. Otherwise it clears the
  gradients, leaves the parameters and the optimizer's state alone, and
  counts a skipped step (`skippedSteps`).
- `update()` ends the iteration: after any overflow the scale is multiplied
  by `backoffFactor` (0.5); after `growthInterval` (2000) clean steps in a row
  it is multiplied by `growthFactor` (2). An iteration in which an
  optimizer's step rejected leaves both alone. The scale always stays a
  normal, finite `f32` value, so `1 / scale` is finite too.

Each optimizer is unscaled and stepped at most once per iteration (a step
that rejected may be retried), and `update()` must follow. Parameters that
hold one gradient tensor are divided once, and each keeps a handle on the
quotient. A scaler expects `f32` master weights: it refuses a
half-precision gradient, which would already have overflowed.

## Checkpoints

`scaler.stateDict()` is plain data: the scale, the three factors, and how
many clean steps have run since the scale last changed. Save it beside the
model's and optimizer's. `scaler.loadStateDict(state)` checks every field and
throws one `StateDictError` (from `fino:tensor/nn`) listing everything wrong,
or replaces the whole state. It is synchronous, since there is nothing to
realize, and it refuses to run between an `unscale()` and its `update()`.
