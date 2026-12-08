---
weight: 145
---
# Optimizers

`fino:tensor/optim` trains [`fino:tensor/nn`](./nn.md) models. An optimizer
turns each parameter's gradient into its next value; `clipGradNorm` keeps
gradients to a maximum size; and the schedules vary the learning rate over a
run.

It provides what training a transformer needs: `SGD` (with momentum,
dampening, and Nesterov momentum), `Adam`, and `AdamW`, each with weight
decay and parameter groups. Their arithmetic follows PyTorch's `torch.optim`
term for term, so a step matches PyTorch's within rounding. There is no
AMSGrad, no fused update kernel, and no sparse gradient.

## A training loop

```ts no_run
import { Generator, tensor, tidy } from 'fino:tensor';
import { Linear, Sequential, mseLoss } from 'fino:tensor/nn';
import { AdamW } from 'fino:tensor/optim';

const generator = new Generator(7);
using model = new Sequential(new Linear(3, 16, { generator }), new Linear(16, 1, { generator }));
using optimizer = new AdamW(model.parameters(), { lr: 1e-3 });

const inputs = tensor([[0, 0.5, 1], [1, -1, 0.5]]);
const targets = tensor([[0.5], [-1]]);
for (let step = 0; step < 100; step++) {
  using loss = tidy(() => mseLoss(model.forward(inputs), targets));
  loss.backward();
  await optimizer.step({ with: [loss] }); // the loss is realized in the same graph
  console.log(step, await loss.item());
}
```

`optimizer.step()` composes every parameter's update at once, from
`parameter.value` and `parameter.grad`, then realizes the new values and the
optimizer's own state as one graph. Only once that has succeeded does it
assign them, so a step either happens completely or not at all.

Each parameter is handed an already realized value. That matters because
tensors never change: a new value is composed from the old one, and a value
that was never realized would make the next step's value compose from it in
turn, growing the graph and keeping every earlier value alive. Every step
starts from realized values, so a long run holds no more memory after its
millionth step than after its first.

Things to know about a step:

- **It consumes the gradients.** Assigning a value disposes the parameter's
  previous value, with its gradient, so the next backward pass starts from
  none. To clear gradients without stepping, call `optimizer.zeroGrad()`.
- **A parameter without a gradient is skipped**, and its state does not
  advance: Adam's bias correction counts each parameter's own steps.
  `optimizer.steps` still counts every committed `step()`, even one in which
  no parameter had a gradient, so a schedule indexed by it follows the loop.
- **Programmer errors throw from the call.** A disposed parameter or
  optimizer, or a hyperparameter out of range, throws before anything is
  composed.
- **A failed or overlapping step changes nothing.** If realizing fails, the
  promise rejects and every parameter keeps its value. If a second step
  starts before the first has finished, or a load or a direct assignment to a
  parameter lands meanwhile, the step that finishes second rejects.

## Parameter groups

Give a list of groups instead of parameters to use different hyperparameters
for different parameters. Options passed as the second argument are every
group's defaults:

```ts no_run
import type { Parameter } from 'fino:tensor/nn';
import { AdamW } from 'fino:tensor/optim';

declare const decayed: Parameter[]; // weights
declare const exempt: Parameter[]; // biases and norm scales
const optimizer = new AdamW(
  [{ params: decayed }, { params: exempt, weightDecay: 0 }],
  { lr: 3e-4, betas: [0.9, 0.95] },
);
optimizer.groups[1].lr = 1e-4; // hyperparameters can change between steps
```

A parameter may be in only one group. A hyperparameter name the optimizer
does not have, such as `learningRate`, is refused when the optimizer is made.

| optimizer | hyperparameters (defaults) |
|---|---|
| `SGD` | `lr` (0.001), `momentum` (0), `dampening` (0), `weightDecay` (0), `nesterov` (false) |
| `Adam` | `lr` (0.001), `betas` ([0.9, 0.999]), `eps` (1e-8), `weightDecay` (0) |
| `AdamW` | as `Adam`, with `weightDecay` 0.01 |

`Adam` adds weight decay to the gradient (L2 regularisation), so the adaptive
scaling shrinks it. `AdamW` scales the value by `1 - lr * weightDecay` before
the update instead, so the decay is the same for every parameter.

For `f16` parameters, Adam's default `eps` of `1e-8` rounds to zero in `f16`;
choose a larger one.

## Learning-rate schedules

A schedule is a plain function from the step index to a rate. Apply it to
the groups before each step:

```ts no_run
import { cosineDecay, warmup } from 'fino:tensor/optim';

const schedule = warmup(100, cosineDecay({ from: 3e-4, to: 3e-5, steps: 9_900 }));
for (const group of optimizer.groups) group.lr = schedule(optimizer.steps);
await optimizer.step();
```

- `warmup(steps, after)` ramps linearly up to `after` (a schedule or a
  number) over `steps` steps, then follows it, starting it from 0.
- `cosineDecay({ from, to, steps })` follows half a cosine from `from` to `to`
  (default 0), then holds `to`.
- `stepDecay({ from, every, gamma })` multiplies the rate by `gamma` (default
  0.1) every `every` steps.

Schedules keep no state, so one schedule can drive several optimizers.

## Clipping gradients

`clipGradNorm(parameters, maxNorm)` measures the L2 norm of all the gradients
together, as one vector. If it is above `maxNorm`, every gradient is
multiplied by `maxNorm / (norm + 1e-6)`. It resolves to the norm from before
clipping, which is worth logging: a norm that spikes is often the first sign
that a run is diverging.

```ts no_run
import { clipGradNorm } from 'fino:tensor/optim';

using loss = tidy(() => mseLoss(model.forward(inputs), targets));
loss.backward();
const norm = await clipGradNorm(model.parameters(), 1.0);
if (!Number.isFinite(norm)) {
  optimizer.zeroGrad(); // skip this batch
} else {
  await optimizer.step({ with: [loss] });
}
```

- Reading the norm is a synchronisation point: the gradients are realized
  and the norm is read back before anything is scaled.
- A gradient named twice, such as by a parameter and its `value`, counts
  once. So does one gradient tensor assigned to several parameters, and
  each of them is left its own live, clipped gradient.
- Each gradient is divided by its largest magnitude before it is squared, so
  the norm is infinite only when a gradient is, even in `f32` or `f16`.
- Parameters without gradients are skipped. When none has one, the norm is
  0.
- `f16` and `bf16` gradients are squared and summed in `f32`, so the norm
  does not overflow their range.
- A NaN or infinite norm scales nothing, because scaling by it would turn
  every gradient into NaN or zero. Check the result and skip the step, or
  pass `{ errorIfNonfinite: true }` to have the promise reject instead.
- It also takes plain tensors that require gradients.

## Saving and resuming

`optimizer.stateDict()` describes everything a resumed run needs:

```ts no_run
const state = optimizer.stateDict();
// {
//   steps: 1200,
//   groups: [{ lr: 3e-4, betas: [0.9, 0.95], eps: 1e-8, weightDecay: 0.1, params: [0, 1, 2] }, ...],
//   state: { 0: { step: 1200, buffers: { expAvg: Tensor, expAvgSq: Tensor } }, ... },
// }
```

Everything but the buffers is plain data that can be written as JSON. The
buffers are borrowed tensors, like a module's state dictionary: disposing
them frees nothing, and they stay valid until the next step. Save them with
[`fino:tensor/io`](./io.md), which shows a complete optimizer checkpoint. Parameters are named by their position across the groups, in
order, so the state fits an optimizer made over the same parameters in the
same order.

`await optimizer.loadStateDict(state)` restores it, atomically, in the same
way as `Module.loadStateDict`:

1. Everything is checked first, synchronously: the step counts, that the
   groups match in number and parameters, that every hyperparameter is
   present and allowed, and that each buffer is a live tensor with its
   parameter's shape, dtype, and device. Any problem throws one
   `StateDictError` (from `fino:tensor/nn`) that lists them all.
2. The buffers are realized as one graph.
3. Only then are they, the hyperparameters, and the step count swapped in.
   If anything failed, or the optimizer stepped or loaded meanwhile, the
   promise rejects and nothing has changed.

A parameter missing from the loaded state, or whose entry leaves out the
buffers its update rule keeps, starts afresh: its next update is its first,
with zeroed moments and a step count of 1, so bias correction stays
consistent. Nothing is cast or moved, so a checkpoint for another device is
recreated there with `fromBytes` first.

## Memory

An optimizer owns its state, not the parameters. `optimizer.dispose()`, or
`using`, frees every buffer it keeps; the model's parameters are untouched.
A step or load still running when the optimizer is disposed rejects.

## Writing an optimizer

`Optimizer` is the base of all three, and holds everything except the
arithmetic: groups, steps, state, and checkpoints. A subclass passes its
hyperparameters' defaults and rules to the constructor and implements two
methods: `update`, which composes one parameter's next value and buffers
from its value, gradient, previous buffers, and step number; and
`stateNames`, which names the buffers `update` keeps. It may also override
`validate` for rules that span several hyperparameters. The base checks what
`update` returns against the parameter before anything is realized.
