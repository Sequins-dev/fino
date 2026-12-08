/**
 * internal:tensor/optim/rules — SGD, Adam, and AdamW as update rules over the shared optimizer.
 *
 * Each class supplies only its arithmetic and its hyperparameters; groups,
 * steps, and state dictionaries are {@link Optimizer}'s. The arithmetic
 * follows PyTorch's `torch.optim` term for term, so a step matches PyTorch's
 * within the tensor contract's rounding tolerance.
 *
 * @internal
 */
import type { Tensor } from 'internal:tensor/tensor';
import {
  Optimizer,
  rules,
  type HyperparameterOptions,
  type OptimizerParams,
  type Update,
} from 'internal:tensor/optim/optimizer';

/** Stochastic gradient descent's hyperparameters. */
export type SGDOptions = {
  /** The learning rate. Default `0.001`. */
  lr: number;
  /** The momentum factor; 0 (the default) keeps no state. */
  momentum: number;
  /** The fraction of each gradient the momentum leaves out after the first step, 0 to 1. Default 0. */
  dampening: number;
  /** L2 weight decay, added to the gradient as `weightDecay * value`. Default 0. */
  weightDecay: number;
  /** Nesterov momentum, which needs a positive `momentum` and no `dampening`. Default `false`. */
  nesterov: boolean;
};

const SGD_DEFAULTS: SGDOptions = Object.freeze({
  lr: 0.001,
  momentum: 0,
  dampening: 0,
  weightDecay: 0,
  nesterov: false,
});

const SGD_RULES = Object.freeze({
  lr: rules.nonNegative,
  momentum: rules.nonNegative,
  dampening: rules.unit,
  weightDecay: rules.nonNegative,
  nesterov: rules.boolean,
});

/**
 * Stochastic gradient descent, optionally with momentum, Nesterov momentum,
 * and L2 weight decay, as PyTorch's `SGD`:
 *
 * ```text
 * g = grad + weightDecay * value
 * buf = g                                  on a parameter's first step
 * buf = momentum * buf + (1 - dampening) * g   after it
 * g = nesterov ? g + momentum * buf : buf      when momentum is not 0
 * value = value - lr * g
 * ```
 *
 * With momentum, each parameter keeps one buffer, `momentum`.
 */
export class SGD extends Optimizer<SGDOptions> {
  /**
   * An SGD optimizer over `params` (parameters, or parameter groups with
   * their own hyperparameters), with `options` as every group's defaults.
   * Throws when a hyperparameter is out of range, or Nesterov momentum is
   * asked for without momentum or with dampening.
   */
  constructor(
    params: OptimizerParams<SGDOptions>,
    options: HyperparameterOptions<SGDOptions> = {},
  ) {
    super(params, options, { ...SGD_DEFAULTS }, SGD_RULES);
  }

  protected override validate(group: Readonly<SGDOptions>): string | null {
    return group.nesterov && (group.momentum <= 0 || group.dampening !== 0)
      ? 'Nesterov momentum needs a positive momentum and no dampening'
      : null;
  }

  protected update(
    value: Tensor,
    grad: Tensor,
    state: Readonly<Record<string, Tensor>> | null,
    _step: number,
    group: Readonly<SGDOptions>,
  ): Update {
    const { lr, momentum, dampening, weightDecay, nesterov } = group;
    let g = weightDecay !== 0 ? grad.add(value.mul(weightDecay)) : grad;
    if (momentum === 0) return { value: value.sub(g.mul(lr)), buffers: {} };
    const previous = state?.momentum;
    const buffer = previous ? previous.mul(momentum).add(g.mul(1 - dampening)) : g;
    g = nesterov ? g.add(buffer.mul(momentum)) : buffer;
    return { value: value.sub(g.mul(lr)), buffers: { momentum: buffer } };
  }

  protected stateNames(group: Readonly<SGDOptions>): readonly string[] {
    return group.momentum !== 0 ? MOMENTUM : NONE;
  }
}

const MOMENTUM = Object.freeze(['momentum']);
const NONE = Object.freeze([] as string[]);

/** Adam's and AdamW's hyperparameters. */
export type AdamOptions = {
  /** The learning rate. Default `0.001`. */
  lr: number;
  /** The decay rates of the first and second moment estimates, each in `[0, 1)`. Default `[0.9, 0.999]`. */
  betas: readonly [number, number];
  /** Added to the denominator for stability. Default `1e-8`. */
  eps: number;
  /**
   * Weight decay. Adam adds it to the gradient as L2 regularisation; AdamW
   * applies it to the value directly. Default 0 for Adam, `0.01` for AdamW.
   */
  weightDecay: number;
};

const ADAM_RULES = Object.freeze({
  lr: rules.nonNegative,
  betas: rules.betas,
  eps: rules.nonNegative,
  weightDecay: rules.nonNegative,
});

const MOMENTS = Object.freeze(['expAvg', 'expAvgSq']);

/**
 * Adam, as PyTorch's `Adam`, with L2 weight decay folded into the gradient:
 *
 * ```text
 * g = grad + weightDecay * value
 * expAvg = beta1 * expAvg + (1 - beta1) * g        (0 before the first step)
 * expAvgSq = beta2 * expAvgSq + (1 - beta2) * g * g
 * value = value - lr / (1 - beta1^t) * expAvg / (sqrt(expAvgSq) / sqrt(1 - beta2^t) + eps)
 * ```
 *
 * where `t` counts this parameter's steps. Each parameter keeps two buffers,
 * `expAvg` and `expAvgSq`. For `f16` parameters, note that the default `eps`
 * rounds to zero in `f16`; raise it.
 */
export class Adam extends Optimizer<AdamOptions> {
  /**
   * An Adam optimizer over `params` (parameters, or parameter groups with
   * their own hyperparameters), with `options` as every group's defaults.
   * Throws when a hyperparameter is out of range.
   */
  constructor(
    params: OptimizerParams<AdamOptions>,
    options: HyperparameterOptions<AdamOptions> = {},
  ) {
    super(params, options, { ...adamDefaults(0) }, ADAM_RULES);
  }

  /** Whether weight decay is applied to the value rather than the gradient: `false` for Adam, `true` for AdamW. */
  protected get decoupled(): boolean {
    return false;
  }

  protected update(
    value: Tensor,
    grad: Tensor,
    state: Readonly<Record<string, Tensor>> | null,
    step: number,
    group: Readonly<AdamOptions>,
  ): Update {
    const { lr, betas, eps, weightDecay } = group;
    const [beta1, beta2] = betas;
    let g = grad;
    let decayed = value;
    if (weightDecay !== 0) {
      if (this.decoupled) decayed = value.mul(1 - lr * weightDecay);
      else g = grad.add(value.mul(weightDecay));
    }
    const expAvg = state ? state.expAvg!.mul(beta1).add(g.mul(1 - beta1)) : g.mul(1 - beta1);
    const expAvgSq = state
      ? state.expAvgSq!.mul(beta2).add(g.mul(g).mul(1 - beta2))
      : g.mul(g).mul(1 - beta2);
    const correction1 = 1 - beta1 ** step;
    const correction2 = 1 - beta2 ** step;
    const denominator = expAvgSq.sqrt().div(Math.sqrt(correction2)).add(eps);
    const next = decayed.sub(expAvg.div(denominator).mul(lr / correction1));
    return { value: next, buffers: { expAvg, expAvgSq } };
  }

  protected stateNames(): readonly string[] {
    return MOMENTS;
  }
}

/**
 * AdamW: Adam with decoupled weight decay, as PyTorch's `AdamW`. Before the
 * Adam update, the value is scaled by `1 - lr * weightDecay`, so the decay
 * does not pass through the adaptive scaling. `weightDecay` defaults to
 * `0.01`.
 */
export class AdamW extends Adam {
  /**
   * An AdamW optimizer over `params` (parameters, or parameter groups with
   * their own hyperparameters), with `options` as every group's defaults.
   */
  constructor(
    params: OptimizerParams<AdamOptions>,
    options: HyperparameterOptions<AdamOptions> = {},
  ) {
    super(params, { weightDecay: 0.01, ...withoutUndefined(options) });
  }

  protected override get decoupled(): boolean {
    return true;
  }
}

function adamDefaults(weightDecay: number): AdamOptions {
  return { lr: 0.001, betas: [0.9, 0.999], eps: 1e-8, weightDecay };
}

function withoutUndefined<T extends object>(options: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(options ?? {}).filter(([, value]) => value !== undefined),
  ) as Partial<T>;
}
