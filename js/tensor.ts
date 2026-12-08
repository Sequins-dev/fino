/**
 * fino:tensor — lazily composed n-dimensional arrays, realized as graphs.
 *
 * A {@link Tensor} describes a value rather than holding one. Creating a
 * tensor or applying an operation is synchronous: it checks everything that
 * can be checked without running anything (shapes, dtypes, devices, and
 * attributes) and throws at the call that made the mistake, but it allocates
 * nothing and launches nothing. Work reaches a device when a tensor is
 * **realized**:
 *
 * - `await realize(a, b, …)` realizes several tensors as one graph, so work
 *   they share runs once. A training or inference step goes to the device
 *   this way, as a unit.
 * - `await t.data()`, `await t.item()`, and `await t.bytes()` realize `t`
 *   and then read it back.
 *
 * Those are the only asynchronous calls. Realizing runs each node a target
 * needs once, in dependency order, frees each intermediate as soon as its
 * last consumer has run, and checks every result against the shape and dtype
 * composing promised. If anything fails, nothing that realization produced
 * is kept, so a failed step leaks nothing.
 *
 * ## Dtypes
 *
 * `f64`, `f32` (the default float), `f16`, `bf16`, `i64`, `i32` (the default
 * integer), `u8`, and `bool`. Operands promote along
 * `bool < u8 < i32 < i64 < {f16, bf16} < f32 < f64`, except that `f16` with
 * `bf16` gives `f32`. A JavaScript number operand is weak: it adopts the
 * tensor's dtype, so `halfs.mul(2)` stays `f16`, and only a fraction moves an
 * integer tensor to `f32`. `f16` and `bf16` are storage formats: operations
 * compute in `f32` and round once on store. Comparisons give `bool`;
 * `argmax` and `argmin` give `i32`; dividing two integer tensors gives
 * `f32`. A number outside a dtype's range throws rather than wrapping.
 *
 * Shapes broadcast as in NumPy and PyTorch, up to rank 8, and any axis may
 * be 0. `matmul` follows PyTorch, including its treatment of 1-D operands.
 *
 * ## Devices
 *
 * Every creation function takes a `device`: `'auto'` (the default), a type
 * such as `'cpu'`, a `'type:index'` name, or a `Device`. `'auto'` picks the
 * highest-priority provider's first device unless the `FINO_TENSOR_DEVICE`
 * environment variable pins one. The reference CPU device is always
 * available, so `'auto'` cannot fail. Every tensor in one operation must be
 * on the same device. The reference CPU device is the numerical oracle
 * accelerated backends are tested against, and it accumulates every float
 * reduction in `f64`. Where the platform has a BLAS library, an opt-in
 * `'blas'` device is the reference with `f32` and `f64` matrix products
 * done by that library; `'auto'` never chooses it.
 *
 * ## Memory
 *
 * Only a realized tensor holds device memory, and the garbage collector
 * cannot see it, so release tensors explicitly: `using t = …`,
 * `t.dispose()`, or {@link tidy}, which disposes everything composed inside
 * it except what it returns or {@link keep} marks. An unrealized tensor is
 * just a description, which the collector reclaims as usual. Using a
 * disposed tensor throws.
 *
 * Views (`permute`, `transpose`, `slice`, `expand`, and `reshape` of
 * contiguous data) share their operand's storage once realized; `concat`
 * copies. No operation changes its inputs.
 *
 * ## Gradients
 *
 * Reverse-mode differentiation is built in. A float tensor created with
 * `requiresGrad: true`, or marked with {@link Tensor.setRequiresGrad}, makes
 * every float tensor composed from it record how it was made, and
 * {@link Tensor.backward} composes the gradients from that record and adds
 * each to its tensor's {@link Tensor.grad}. The gradients are lazy, so
 * realize them with the loss to share the work. {@link noGrad} composes
 * without recording, and {@link Tensor.detach} stops gradients at a tensor.
 *
 * ## Mixed precision
 *
 * {@link autocast}`(dtype, fn)` composes `fn` with matrix products lowered
 * to `f16` or `bf16` (their `f32` operands are cast down, unless the other
 * operand is `f64`) and with sums, means, products, softmaxes,
 * normalisations, and `fino:tensor/nn`'s losses kept in `f32` (their
 * half-precision operands are cast up); every other operation promotes as
 * usual. An `async` function is refused before it runs. Parameters stay `f32` master weights, gradients reach them as
 * `f32` through the casts, and backward passes compose without the policy.
 * A device that cannot hold the dtype is refused at the call. Pair it with
 * `GradScaler` from `fino:tensor/optim` so small gradients survive.
 *
 * ## Random numbers
 *
 * A seeded {@link Generator} makes every random tensor; there is no global
 * one. Sampling is counter-based Philox4x32-10, so every device computes the
 * same values for the same generator state, and composing a random tensor
 * reserves its counters at once, so realization order never changes them.
 *
 * ## Errors
 *
 * Shape, dtype, device, and range mistakes throw synchronously from the call
 * that composed them. An index out of range in `indexSelect`, `gather`, or
 * the scatters can only be found by reading the index, so it surfaces from
 * the realization that reads it.
 *
 * ## Not yet here
 *
 * GPU devices and moving tensors between devices are planned and not part
 * of this module yet. Layers, parameters, losses, and state dictionaries are
 * in `fino:tensor/nn`, optimizers and loss scaling in `fino:tensor/optim`,
 * and safetensors files in `fino:tensor/io`. The experimental
 * `fino:tensor/backend`, `fino:tensor/graph`, and `fino:tensor/conformance`
 * are for implementing devices, reading the graph, and checking a device
 * against the reference.
 *
 * ## Example
 *
 * ```ts no_run
 * import { arange, realize, tensor, tidy } from 'fino:tensor';
 *
 * const logits = tensor([
 *   [2.0, 1.0, 0.1],
 *   [0.5, 2.5, 0.3],
 * ]);
 * const labels = tensor([0, 1]);
 *
 * // Composing is synchronous and runs nothing.
 * const { probs, best } = tidy(() => {
 *   const probs = logits.softmax();
 *   const best = probs.argmax({ axes: -1 });
 *   return { probs, best };
 * });
 * const correct = best.eq(labels).sum();
 *
 * // One realization computes all three, sharing the softmax.
 * await realize(probs, best, correct);
 * console.log(await probs.data(), await correct.item());
 *
 * using grid = arange(6).reshape([2, 3]).transpose();
 * console.log(grid.shape, await grid.data()); // [3, 2], 0 3 1 4 2 5
 * ```
 */
export { Tensor, keep, realize, tidy } from 'internal:tensor/tensor';
export type { BackwardOptions } from 'internal:tensor/tensor';
export { enableGrad, isGradEnabled, noGrad } from 'internal:tensor/autograd';
export { autocast, autocastDType } from 'internal:tensor/autocast';
export type { AutocastDType } from 'internal:tensor/autocast';
export { Generator } from 'internal:tensor/random';
export type {
  BernoulliOptions,
  GeneratorState,
  NormalOptions,
  UniformOptions,
} from 'internal:tensor/random';
export {
  arange,
  device,
  devices,
  fromBytes,
  full,
  fullLike,
  linspace,
  ones,
  onesLike,
  tensor,
  zeros,
  zerosLike,
} from 'internal:tensor/create';
export type { CreateOptions, NestedValues } from 'internal:tensor/create';
export { where } from 'internal:tensor/dispatch';
export type { Input, NormOptions, ReduceOptions } from 'internal:tensor/dispatch';
export { concat } from 'internal:tensor/movement';
export { matmul } from 'internal:tensor/linalg';
export type { DType, HostArray } from 'internal:tensor/dtype';
export type { Device } from 'internal:tensor/backend';
export type { DeviceSpec } from 'internal:tensor/registry';
export type { SliceSpec } from 'internal:tensor/shape';
