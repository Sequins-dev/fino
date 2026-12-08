---
weight: 145
---
# Neural-network layers

`fino:tensor/nn` builds models out of [tensors](../tensor.md). A model is a
tree of modules; each module owns its trainable parameters and its
sub-layers, and its `forward` method composes ordinary tensor operations.
Forward passes are therefore lazy, differentiate through the usual gradient
rules, and run on any device that runs those operations.

It provides what a transformer needs and no more: `Linear`, `Embedding`,
`LayerNorm`, `RMSNorm`, `Dropout`, `Sequential`, `MultiHeadAttention`, and a
pre-norm `TransformerBlock`; the `crossEntropy`, `nllLoss`, and `mseLoss`
losses; and the Xavier and Kaiming initialisers. Optimizers are in
[`fino:tensor/optim`](./optim.md).

## Building a model

Layers with random initial values take a seeded `Generator`. There is no
global random state, so building a model twice from the same seed, in the
same order, gives the same starting values on every device:

```ts no_run
import { Generator, tensor } from 'fino:tensor';
import { Linear, Sequential } from 'fino:tensor/nn';

const generator = new Generator(42);
using model = new Sequential(
  new Linear(4, 16, { generator }),
  new Linear(16, 3, { generator }),
);

const logits = model.forward(tensor([[0.5, -1.0, 2.0, 0.0]])); // nothing has run yet
console.log(logits.shape); // [1, 3]
```

Every layer takes `dtype` (a float dtype, `f32` by default) and `device`
(`'auto'` by default, resolving to what `await device()` reports). A layer's
parameters are made on that device and an input on any other device is
refused with an error naming both. Every parameter in one model is on one
device; nothing moves a model between devices.

To write your own layer, extend `Module`, register parameters and children in
the constructor, and add a `forward` method:

```ts no_run
import { Generator, type Tensor } from 'fino:tensor';
import { LayerNorm, Linear, Module } from 'fino:tensor/nn';

class Residual extends Module {
  #norm: LayerNorm;
  #mlp: Linear;
  constructor(dim: number, generator: Generator) {
    super();
    this.#norm = this.registerModule('norm', new LayerNorm(dim));
    this.#mlp = this.registerModule('mlp', new Linear(dim, dim, { generator }));
  }
  forward(x: Tensor): Tensor {
    this.checkInput(x); // a live tensor on this module's device
    return x.add(this.#mlp.forward(this.#norm.forward(x)).gelu());
  }
}
```

Names make paths: the parameters above are `norm.weight`, `norm.bias`,
`mlp.weight`, and `mlp.bias`, and a `Residual` registered as `blocks` in a
bigger model makes `blocks.norm.weight`, and so on. Registering the same
`Parameter` twice shares it, which is how weights are tied.

## Parameters and training

Tensors never change, so a `Parameter` is a slot. `parameter.value` is a float
leaf that requires gradients, and a training step replaces it with a new
tensor of the same shape, dtype, and device:

```ts no_run
import { noGrad, realize, tidy } from 'fino:tensor';
import { crossEntropy } from 'fino:tensor/nn';

const loss = tidy(() => crossEntropy(model.forward(inputs), labels));
loss.backward();
const parameters = model.parameters();
await realize(loss, ...parameters.map((parameter) => parameter.grad!));

for (const parameter of parameters) {
  parameter.value = noGrad(() => parameter.value.sub(parameter.grad!.mul(0.1)));
}
await realize(...parameters.map((parameter) => parameter.value));
```

- Layers read `parameter.value` on every forward pass, so they always use the
  latest value.
- A parameter never takes the tensor you assign: it holds a private view
  that shares its storage, so the tensor stays yours to dispose. Assigning one
  tensor to two parameters gives each its own value.
- A replaced value, and its gradient, are disposed once the current value has
  been realized. Realize anything you composed from the old value first, and
  realize `parameter.value` (not the tensor you assigned) after each step, or
  each new value is composed from the last and the chain keeps growing.
- A new value starts without a gradient. `model.zeroGrad()` clears every
  gradient without replacing values.
- `model.train()` and `model.eval()` switch the whole tree. `Dropout` is the
  identity in evaluation mode, and in training draws its masks from its
  generator, so a run's masks are fixed by its seed too.

## Saving and loading

`model.stateDict()` maps every parameter path to its current value. The
tensors are borrowed: disposing them frees nothing, and they stay valid until
their parameter is replaced. Save them to a safetensors file with
[`fino:tensor/io`](./io.md), and load one back onto the model's device:

```ts no_run
import { loadSafetensors, saveSafetensors } from 'fino:tensor/io';

await saveSafetensors('model.safetensors', model.stateDict());

using loaded = await loadSafetensors('model.safetensors', { device: model.device! });
await model.loadStateDict(loaded.tensors);
```

The values are also available directly: `await value.bytes()` reads a
tensor's storage, and `fromBytes` from `fino:tensor` makes one from bytes.

`loadStateDict` is atomic. It checks every entry before changing anything:

- every parameter path must be present, and no other key, unless you pass
  `{ strict: false }`;
- each tensor must be live and match its parameter's shape, dtype, and device.

If anything is wrong the call itself throws a `StateDictError` (it does not
return a rejected promise), whose `problems` list every mismatch at once,
with the module untouched. Nothing is cast or moved: create
a checkpoint's tensors on the model's device and in its dtype, as the
`device` option above does. The new values are then realized together, and the parameters
are replaced only if that succeeds and nothing replaced or disposed them in
the meantime; otherwise the returned promise rejects, as the later of two
overlapping loads does. A load that fails at any point leaves every
parameter holding exactly what it held before.

Loaded values share the given tensors' storage rather than copying it, so the
tensors you passed may be disposed once the load resolves.

## Freeing memory

A module owns its parameters. `model.dispose()`, or `using`, disposes every
parameter in its tree with its gradient, and no `tidy` disposes them. Forward
passes compose ordinary tensors, so wrap a step in `tidy` to dispose its
intermediates. A model shared between parents is disposed by whichever parent
is disposed first.

## Losses and initialisers

- `crossEntropy(logits, targets)` takes logits of shape `[...batch, classes]`
  and integer class indices of shape `[...batch]`; it goes through
  `logSoftmax`, so it stays finite for large logits. `nllLoss` takes
  log-probabilities instead. `mseLoss(prediction, target)` broadcasts the
  target to the prediction. Each takes `{ reduction: 'mean' | 'sum' | 'none' }`,
  `'mean'` by default.
- `xavierUniform`, `xavierNormal`, `kaimingUniform`, and `kaimingNormal` draw a
  tensor of a given shape from a generator, scaled by `fans(shape)` as in
  PyTorch and by `gain`. They make tensors to register as parameters in your
  own layers.

`Linear` stores its weight as `[out, in]`, as PyTorch does, and draws weight
and bias from `±1 / sqrt(in)`; `Embedding` draws from a standard normal; the
normalisation layers start at a scale of 1 and a shift of 0.
