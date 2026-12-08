---
weight: 144
---
# Tensors

`fino:tensor` provides n-dimensional arrays of numbers, with the usual
arithmetic, reductions, normalisations, movement, indexing, and matrix
products. Its tensors are **lazy**: you describe the computation
synchronously, and the runtime carries it out on a device when you ask for
the results.

This first release runs on the reference CPU device, which is written for
exactness, not speed: every float reduction accumulates in `f64`. It is the
oracle that GPU backends will be tested against. It differentiates
automatically, in reverse mode, and draws reproducible random numbers from
explicit seeds. Layers, parameters, and losses for building models are in
[`fino:tensor/nn`](./tensor/nn.md), optimizers in
[`fino:tensor/optim`](./tensor/optim.md), and saving and loading tensors as
safetensors files in [`fino:tensor/io`](./tensor/io.md). GPU devices are
planned and not yet available.

## Describe, then realize

Creating a tensor and applying operations to it are ordinary synchronous
calls. Each one checks its arguments right away (shapes must broadcast,
dtypes must be compatible, values must fit), so a mistake throws at the line
that made it. None of them computes anything or allocates device memory.

```ts no_run
import { tensor } from 'fino:tensor';

const x = tensor([
  [1.5, -2.0, 0.5],
  [3.0, 0.0, -1.0],
]);
const y = x.relu().mul(2).sum({ axes: 1 }); // nothing has run yet
console.log(y.shape, y.dtype); // [2] 'f32', known without running
```

Work happens when a tensor is **realized**. Reading it back realizes it
implicitly:

```ts no_run
console.log(await y.data()); // Float32Array [4, 6]
console.log(await y.sum().item()); // 10
```

To compute several results of one step, realize them together. They go to
the device as one graph: work they share runs once, and intermediates are
freed as soon as nothing needs them.

```ts no_run
import { realize } from 'fino:tensor';

const hidden = x.matmul(weights).add(bias).gelu();
const logits = hidden.matmul(head);
const loss = logits.logSoftmax().neg().mean();
await realize(logits, loss); // one graph; `hidden` is computed once
```

`realize`, `data`, `item`, and `bytes` are the only asynchronous calls. If
any operation fails while realizing, nothing from that realization is kept.

## Creating tensors

| Call | Result |
|---|---|
| `tensor(values)` | From a number, nested arrays, or a typed array. |
| `zeros(shape)`, `ones(shape)` | Filled with 0 or 1, `f32` by default. |
| `full(shape, value)` | Filled with `value`. |
| `zerosLike(t)`, `onesLike(t)`, `fullLike(t, value)` | Shaped like `t`, with its dtype and device. |
| `arange(end)`, `arange(start, end, step)` | `start`, `start + step`, … up to but excluding `end`. |
| `linspace(start, end, steps)` | `steps` values evenly spaced, both ends included. |
| `fromBytes(bytes, shape, dtype)` | From raw little-endian storage bytes. |

Each takes an optional last argument `{ dtype, device }`. When you leave out
the dtype, it follows what you pass, as in PyTorch: all booleans give `bool`,
all integers give `i32`, and anything fractional gives `f32`. Values must fit
the dtype exactly. `tensor([1.5], { dtype: 'i32' })` throws rather than
truncating.

## Dtypes and promotion

| dtype | Holds | Read back as |
|---|---|---|
| `f64` | 64-bit float | `Float64Array` |
| `f32` | 32-bit float, the default float | `Float32Array` |
| `f16`, `bf16` | 16-bit floats | `Float32Array` (converted) |
| `i64` | 64-bit integer | `BigInt64Array` |
| `i32` | 32-bit integer, the default integer | `Int32Array` |
| `u8` | 8-bit unsigned integer | `Uint8Array` |
| `bool` | 0 or 1, one byte each | `Uint8Array` |

When two tensors meet, the result takes the higher of their dtypes in
`bool < u8 < i32 < i64 < {f16, bf16} < f32 < f64`. The exception is `f16`
with `bf16`, which gives `f32`, because neither can represent the other's
range. A plain JavaScript number is **weak**: it takes the tensor's dtype
instead of widening it, so `halfs.mul(2)` stays `f16`. Only a fraction moves
an integer tensor, and it moves it to `f32`.

Some results have a fixed dtype:

- Comparisons and logical operations give `bool`.
- `argmax` and `argmin` give `i32`.
- Dividing two integer tensors gives `f32`; floor division is
  `a.div(b).floor()`.
- `mean` of integers gives `f32`.

Use `cast(dtype)` to convert explicitly. Floats truncate toward zero when
cast to an integer, saturating at its range.

## Shapes

Shapes broadcast as in NumPy: align them on the right, and size-1 axes
stretch to match. A size-1 axis is re-read, never copied. A rank-0 tensor
(`shape []`) holds one value, which is what a full reduction returns. Ranks
go up to 8, and an axis may be 0.

`permute`, `transpose`, `slice`, `expand`, and `reshape` of contiguous data
are **views**: once realized, they share their source's storage. `slice`
takes one `{ start, end, step }` per axis, with Python's rules for negative
and out-of-range bounds. No operation modifies its inputs.

```ts no_run
import { arange } from 'fino:tensor';

const grid = arange(12).reshape([3, 4]);
const lastColumn = grid.slice([null, { start: -1 }]); // shape [3, 1]
const reversedRows = grid.slice([{ step: -1 }]);
```

`matmul` treats the last two axes as matrices and broadcasts the rest. A 1-D
operand acts as a row vector on the left or a column vector on the right,
and that axis is dropped from the result, as in PyTorch.

## Freeing memory

A realized tensor holds device memory that the garbage collector cannot
see, so release it when you are done. An unrealized tensor holds nothing
but its description.

- `using t = …` or `t.dispose()` frees one tensor.
- `tidy(fn)` disposes every tensor created inside `fn` except those it
  returns (in arrays, plain objects, maps, or sets) and those passed to
  `keep()`. `fn` must be synchronous.

```ts no_run
import { realize, tidy } from 'fino:tensor';

const probs = tidy(() => logits.softmax().mul(mask).div(temperature));
await realize(probs); // the intermediates were disposed by tidy
```

Disposing a tensor that was never realized is harmless: tensors already
built from it still work. Using a disposed tensor throws.

## Gradients

Mark a float tensor with `requiresGrad: true` when you create it, or with
`t.setRequiresGrad()`, and every float tensor composed from it records how
it was made. `backward()` on a one-element result then composes the
gradient of that result with respect to each such tensor and adds it to the
tensor's `grad`:

```ts no_run
import { noGrad, realize, tensor } from 'fino:tensor';

const w = tensor([0.5, -1.5], { requiresGrad: true });
const x = tensor([
  [1, 2],
  [3, 4],
]);
const loss = x.mul(w).sum({ axes: 1 }).tanh().mean();

loss.backward();
await realize(loss, w.grad!); // the forward and backward work, as one graph
console.log(await loss.item(), await w.grad!.data());

// Update without recording, then clear the gradient for the next step.
const updated = noGrad(() => w.sub(w.grad!.mul(0.1)));
await realize(updated);
w.grad = null;
```

Gradients are lazy tensors like any others, so `backward()` is synchronous
and runs nothing. Realize the gradients together with the loss and the work
they share runs once.

- `backward()` seeds a one-element result with 1. For any other result, pass
  its cotangent: `y.backward(cotangent)`.
- Gradients **accumulate**: a second `backward()` adds to `grad`. Assign
  `t.grad = null` to clear it. That disposes the old gradient, so realize
  anything composed from it first.
- `backward()` consumes the record it walks, so the graph behind it can be
  collected. A second pass through the same tensors throws unless the first
  passed `{ retainGraph: true }`.
- `noGrad(fn)` composes without recording, for inference and parameter
  updates; `enableGrad(fn)` records again inside it. Both take a synchronous
  function.
- `t.detach()` is a leaf that shares `t`'s value and stops gradients.
- A gradient belongs to its tensor: it survives the `tidy` the backward pass
  ran in, and disposing the tensor disposes it.
- Composing an operation that has no gradient from a tensor that requires
  one throws where it is composed. Gradients are first order: a backward pass
  cannot itself be differentiated.

Every gradient rule is checked against `f64` finite differences on the
reference CPU device.

## Random numbers

Random tensors come from a `Generator` you seed yourself. There is no
global generator, so a program's randomness is always explicit and
repeatable:

```ts no_run
import { Generator } from 'fino:tensor';

const rng = new Generator(1234);
const weights = rng.normal([256, 64], { std: 0.02, requiresGrad: true });
const noise = rng.uniform([8], { low: -1, high: 1 });
const tokens = rng.randint(0, 50_000, [4, 128]);
const keep = rng.bernoulli(0.9, [4, 128]); // bool

const [left, right] = rng.split(2); // independent streams
```

- `uniform` draws from `[0, 1)` by default, or `[low, high)`, and
  `normal` from a normal distribution with `mean` and `std`. Both make
  floats, `f32` by default.
- `randint(low, high, shape)` draws integers from `[low, high)` evenly, with
  no modulo bias; the range may span up to `2**32` values.
- `bernoulli(p, shape)` is `true` with probability `p`, and
  `bernoulli(probabilities)` draws one trial per element of a float tensor.
- `split(n)` returns `n` independent generators, for streams that must not
  depend on how much each other draws, such as one per worker.
- `rng.state` is the generator's seed and offset, and
  `Generator.fromState(state)` rebuilds it, for checkpoints.

Sampling is counter-based: each element is computed from the generator's
key and its own position, with Philox4x32-10. Every device computes the same
values for the same state, element for element. Composing a random tensor
reserves its counters immediately, so the values do not depend on when, or in
what order, tensors are realized.

## Devices

Every creation function takes a `device` option: `'auto'` (the default), a
type such as `'cpu'`, or a `'type:index'` name. `await device()` tells you
what `'auto'` resolves to, and `await devices()` lists everything available.
Set `FINO_TENSOR_DEVICE` to pin `'auto'` to a particular device. All the
tensors in one operation must be on the same device.

Where the platform has a BLAS library (Accelerate on macOS; OpenBLAS or a
CBLAS library on Linux), there is also a `'blas'` device. It is the
reference CPU device with `f32` and `f64` matrix products handed to that
library, which is much faster for large matrices. Its products are close to
the reference's but not identical, since a BLAS accumulates in the operands'
own precision, so it is opt-in: `'auto'` never chooses it. Ask for
`device: 'blas'`, or set `FINO_TENSOR_DEVICE=blas`. `FINO_TENSOR_BLAS` names
a different library to load, or `off` to disable the device.

## Errors

Programmer errors throw synchronously, from the call that made them: shapes
that do not broadcast, a dtype an operation does not accept, a value outside
a dtype's range, a disposed tensor, or `item()` on a tensor with more than
one element. An index out of range in `indexSelect`, `gather`, `scatterAdd`,
or `scatterAddAt` can only be found by reading the index, so it surfaces when
the tensor is realized instead.
