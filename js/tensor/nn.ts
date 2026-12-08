/**
 * fino:tensor/nn — layers, parameters, and losses for building models from tensors.
 *
 * A model is a tree of {@link Module}s. Each module registers its trainable
 * values as {@link Parameter}s and its sub-layers as child modules, under
 * names that make a dot-separated path for every parameter, such as
 * `blocks.0.attention.query.weight`. Layers are compositions of
 * `fino:tensor` operations, so their forward passes are lazy like any other
 * composition, differentiate through the same gradient rules, and run on any
 * device that runs those operations.
 *
 * The surface is deliberately small: `Linear`, `Embedding`, `LayerNorm`,
 * `RMSNorm`, `Dropout`, `Sequential`, `MultiHeadAttention`, and a pre-norm
 * `TransformerBlock`, with the cross-entropy, negative log-likelihood, and
 * mean-squared-error losses and the Xavier and Kaiming initialisers. It is
 * what a transformer needs, not a catalogue.
 *
 * ## Parameters
 *
 * Tensors are immutable, so a parameter is a slot: {@link Parameter.value} is
 * a float leaf tensor that requires gradients, and loading a checkpoint or
 * taking an optimizer step replaces it with another of the same shape, dtype,
 * and device. Layers read `parameter.value` on every forward pass, so they
 * see each replacement. A parameter never takes the tensor it is given: it
 * holds a private view sharing its storage, so the tensor stays yours. A
 * replaced value is disposed once the current value is realized; realize
 * anything you composed from the old value before then, and realize
 * `parameter.value` after each replacement so the values do not chain.
 * Gradients accumulate on the current value: `parameter.grad`, cleared with
 * `module.zeroGrad()`.
 *
 * ## Randomness
 *
 * There is no global random state. Every layer with random initial values, and
 * every `Dropout`, takes a required seeded `Generator` from `fino:tensor`, so
 * a model built twice from the same seed, in the same order, starts from the
 * same values on every device, and draws the same dropout masks.
 *
 * ## Devices and dtypes
 *
 * A layer's `device` and `dtype` options place its parameters, defaulting to
 * `'auto'` and `f32`. `'auto'` resolves synchronously to the device
 * `await device()` reports. Every parameter in one module tree is on one
 * device, checked as each is registered, and a layer refuses an input on a
 * different device, naming both. Nothing moves a module between devices.
 *
 * ## State dictionaries
 *
 * `module.stateDict()` maps every parameter path to its current value.
 * `await module.loadStateDict(state)` is atomic: it checks every entry against
 * the module (missing and unexpected keys, shape, dtype, device, and disposed
 * tensors) and throws a {@link StateDictError} listing every problem from the
 * call itself, then realizes the new values as one graph and replaces
 * parameters only once all of that has succeeded. A failed load leaves the module exactly as it was. Nothing is
 * cast or moved on load.
 *
 * ## Modes and memory
 *
 * `module.train()` and `module.eval()` switch the whole tree; `Dropout` is
 * the identity in evaluation mode. A module owns its parameters:
 * `module.dispose()`, or `using`, disposes every one, with its gradients, and
 * no `tidy` disposes them. Forward passes compose ordinary tensors, so
 * `tidy` around a step disposes its intermediates as usual.
 *
 * Optimizers, which take these steps for you, are in `fino:tensor/optim`,
 * and `fino:tensor/io` saves and loads state dictionaries as safetensors
 * files.
 *
 * ## Example
 *
 * ```ts no_run
 * import { Generator, noGrad, realize, tensor, tidy } from 'fino:tensor';
 * import { Linear, Sequential, crossEntropy } from 'fino:tensor/nn';
 *
 * const generator = new Generator(42);
 * using model = new Sequential(
 *   new Linear(4, 16, { generator }),
 *   new Linear(16, 3, { generator }),
 * );
 *
 * const inputs = tensor([
 *   [0.5, -1.0, 2.0, 0.0],
 *   [1.5, 0.5, -0.5, 1.0],
 * ]);
 * const labels = tensor([2, 0]);
 *
 * const loss = tidy(() => crossEntropy(model.forward(inputs), labels));
 * loss.backward();
 * const parameters = model.parameters();
 * await realize(loss, ...parameters.map((parameter) => parameter.grad!));
 *
 * // A plain gradient-descent step: replace each value, then realize them.
 * for (const parameter of parameters) {
 *   parameter.value = noGrad(() => parameter.value.sub(parameter.grad!.mul(0.1)));
 * }
 * await realize(...parameters.map((parameter) => parameter.value));
 *
 * // Save and restore.
 * const saved = model.stateDict();
 * await model.loadStateDict(saved);
 * ```
 */
export { Parameter } from 'internal:tensor/nn/parameter';
export { Module, StateDictError } from 'internal:tensor/nn/module';
export type {
  LoadStateDictOptions,
  StateDict,
  StateDictProblem,
  StateDictProblemKind,
} from 'internal:tensor/nn/module';
export {
  Dropout,
  Embedding,
  LayerNorm,
  Linear,
  MultiHeadAttention,
  RMSNorm,
  Sequential,
  TransformerBlock,
} from 'internal:tensor/nn/layers';
export type {
  AttentionOptions,
  Layer,
  LayerOptions,
  NormLayerOptions,
  RandomLayerOptions,
  TransformerBlockOptions,
} from 'internal:tensor/nn/layers';
export { crossEntropy, dropout, mseLoss, nllLoss } from 'internal:tensor/nn/functional';
export type { LossOptions, Reduction } from 'internal:tensor/nn/functional';
export {
  fans,
  kaimingNormal,
  kaimingUniform,
  xavierNormal,
  xavierUniform,
} from 'internal:tensor/nn/init';
export type { InitOptions } from 'internal:tensor/nn/init';
