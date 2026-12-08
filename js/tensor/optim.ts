/**
 * fino:tensor/optim — optimizers, gradient clipping, and learning-rate schedules for `fino:tensor/nn` models.
 *
 * An optimizer updates a model's `Parameter`s from their gradients.
 * `SGD` (with momentum, Nesterov momentum, and dampening), `Adam`, and
 * `AdamW` follow PyTorch's update rules term for term, each with weight
 * decay. `clipGradNorm` scales gradients down to a maximum global norm, and
 * `warmup`, `cosineDecay`, and `stepDecay` are learning-rate schedules. It
 * is what training a transformer needs, not a catalogue: there is no
 * AMSGrad, no fused kernel, and no sparse gradient.
 *
 * ## Steps
 *
 * Tensors are immutable, so a step replaces each parameter's value rather
 * than changing it. `optimizer.step()` composes every update at once, inside
 * `noGrad`, from `parameter.value` and `parameter.grad`; it then realizes the
 * new values and the optimizer's state as one graph, and only once that has
 * succeeded assigns them. Each parameter is handed a realized value, so no
 * value is ever composed from the one before it and a long run keeps a
 * bounded graph and a bounded set of device buffers.
 *
 * Assigning a value disposes the parameter's previous value, with its
 * gradient, so a step consumes the gradients: the next backward pass starts
 * from none. `zeroGrad()` clears them without stepping, such as after a
 * non-finite gradient norm. A parameter without a gradient is skipped and
 * its state does not advance. Pass the loss as `step({ with: [loss] })` to
 * realize it in the same graph as the update.
 *
 * The step is atomic. A disposed parameter or optimizer, or a hyperparameter
 * out of range, throws from the `step()` call itself, as programmer errors
 * do. If realizing fails, or the parameters or the optimizer's state change
 * while the step runs (as when two steps overlap and the first finishes
 * first, or a load overlaps a step), the promise rejects and nothing has
 * changed.
 *
 * ## Groups and hyperparameters
 *
 * An optimizer takes parameters, or groups of them, each with its own
 * hyperparameters overriding the optimizer's options:
 *
 * ```ts no_run
 * import { AdamW } from 'fino:tensor/optim';
 * declare const decayed: Iterable<import('fino:tensor/nn').Parameter>;
 * declare const norms: Iterable<import('fino:tensor/nn').Parameter>;
 * const optimizer = new AdamW(
 *   [{ params: decayed }, { params: norms, weightDecay: 0 }],
 *   { lr: 3e-4 },
 * );
 * ```
 *
 * `optimizer.groups` exposes each group's hyperparameters for assignment
 * between steps, which is how a schedule is applied. Every step checks them
 * again, and an unknown hyperparameter name is refused when the optimizer is
 * made.
 *
 * ## Checkpoints
 *
 * `optimizer.stateDict()` returns the step count, each group's
 * hyperparameters and parameter indices, and each updated parameter's step
 * count and buffers (such as Adam's `expAvg` and `expAvgSq`). Everything but
 * the buffers is plain data; the buffers are borrowed tensors, saved through
 * `bytes()` like a module's. Parameters are named by index across the groups
 * in order, so the state fits an optimizer made over the same parameters in
 * the same order.
 *
 * `await optimizer.loadStateDict(state)` is atomic like
 * `Module.loadStateDict`: it checks everything first, synchronously, and
 * throws one `StateDictError` (from `fino:tensor/nn`) listing every problem;
 * then it realizes the buffers as one graph and swaps them in only once that
 * has succeeded and nothing stepped or loaded meanwhile. Buffers must have
 * their parameter's shape, dtype, and device; nothing is cast or moved.
 *
 * ## Clipping
 *
 * `await clipGradNorm(parameters, maxNorm)` resolves to the gradients' global
 * L2 norm before clipping, which is worth logging. Reading that norm is a
 * synchronisation point. A NaN or infinite norm scales nothing; the promise
 * resolves to it so the loop can skip the step, or rejects with
 * `errorIfNonfinite`.
 *
 * ## Mixed precision
 *
 * A `GradScaler` is the loss scaling that training under `fino:tensor`'s
 * `autocast` needs, over `f32` master weights. `scaler.scale(loss)`
 * multiplies the loss by the current scale before `backward()`, so small
 * gradients survive half precision; `await scaler.unscale(optimizer)`
 * divides the gradients back and checks every element is finite (call it
 * before `clipGradNorm`); `await scaler.step(optimizer)` steps only when
 * they were, otherwise clearing them and counting a skipped step; and
 * `scaler.update()` backs the scale off after an overflow or grows it after
 * `growthInterval` clean steps. Its `stateDict()` is plain data, and
 * `loadStateDict` checks it all and throws one `StateDictError` or changes
 * everything.
 *
 * ## Memory
 *
 * An optimizer owns its state, not the parameters: `optimizer.dispose()`, or
 * `using`, frees every buffer it keeps.
 *
 * ## Example
 *
 * ```ts no_run
 * import { Generator, tensor, tidy } from 'fino:tensor';
 * import { Linear, Sequential, mseLoss } from 'fino:tensor/nn';
 * import { AdamW, clipGradNorm, cosineDecay, warmup } from 'fino:tensor/optim';
 *
 * const generator = new Generator(7);
 * using model = new Sequential(new Linear(2, 8, { generator }), new Linear(8, 1, { generator }));
 * using optimizer = new AdamW(model.parameters(), { lr: 1e-2 });
 * const schedule = warmup(10, cosineDecay({ from: 1e-2, steps: 190 }));
 *
 * const inputs = tensor([[0, 0], [0, 1], [1, 0], [1, 1]]);
 * const targets = tensor([[0], [1], [1], [0]]);
 * for (let i = 0; i < 200; i++) {
 *   using loss = tidy(() => mseLoss(model.forward(inputs).relu(), targets));
 *   loss.backward();
 *   const norm = await clipGradNorm(model.parameters(), 1);
 *   if (!Number.isFinite(norm)) {
 *     optimizer.zeroGrad();
 *     continue;
 *   }
 *   for (const group of optimizer.groups) group.lr = schedule(optimizer.steps);
 *   await optimizer.step({ with: [loss] });
 * }
 * ```
 */
export { Optimizer } from 'internal:tensor/optim/optimizer';
export type {
  GroupStateDict,
  Hyperparameter,
  HyperparameterOptions,
  HyperparameterRule,
  HyperparameterSet,
  Hyperparameters,
  OptimizerParams,
  OptimizerStateDict,
  ParamGroup,
  ParamGroupInit,
  ParameterStateDict,
  StepOptions,
  Update,
} from 'internal:tensor/optim/optimizer';
export { SGD, Adam, AdamW } from 'internal:tensor/optim/rules';
export type { AdamOptions, SGDOptions } from 'internal:tensor/optim/rules';
export { clipGradNorm } from 'internal:tensor/optim/clip';
export type { ClipGradNormOptions } from 'internal:tensor/optim/clip';
export { GradScaler } from 'internal:tensor/optim/scaler';
export type {
  AnyOptimizer,
  GradScalerOptions,
  GradScalerStateDict,
} from 'internal:tensor/optim/scaler';
export { cosineDecay, stepDecay, warmup } from 'internal:tensor/optim/schedule';
export type {
  CosineDecayOptions,
  Schedule,
  StepDecayOptions,
} from 'internal:tensor/optim/schedule';
