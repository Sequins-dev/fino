/**
 * internal:tensor/nn/functional — losses and dropout as plain functions of tensors.
 *
 * Each is a composition of existing tensor operations, so each is
 * differentiable through their gradient rules and runs on any device that
 * runs those operations.
 *
 * @internal
 */
import { autocastOperands } from 'internal:tensor/autocast';
import { isFloat } from 'internal:tensor/dtype';
import type { Generator } from 'internal:tensor/random';
import { formatShape } from 'internal:tensor/shape';
import { Tensor } from 'internal:tensor/tensor';

/** How a loss combines its per-element values. */
export type Reduction = 'mean' | 'sum' | 'none';

/** Options for the losses. */
export interface LossOptions {
  /** `'mean'` (the default) or `'sum'` give a rank-0 tensor; `'none'` keeps one value per element. */
  reduction?: Reduction | undefined;
}

/**
 * Inverted dropout: each element of `x` is zeroed with probability `p` and the
 * survivors are scaled by `1 / (1 - p)`, so the expected value is unchanged
 * and evaluation needs no rescaling. The mask comes from `generator`, so it
 * is fixed by the generator's state. `p` must be in `[0, 1)`; 0 returns `x`
 * itself.
 */
export function dropout(x: Tensor, p: number, generator: Generator): Tensor {
  checkFloat('dropout', x);
  if (typeof p !== 'number' || !(p >= 0 && p < 1)) {
    throw new RangeError(`dropout probability must be in [0, 1), not ${String(p)}`);
  }
  if (p === 0) return x;
  const kept = generator.bernoulli(1 - p, x.shape, { device: x.device });
  return x.where(kept, 0).mul(1 / (1 - p));
}

/** The squared difference between `prediction` and `target`, which must broadcast to `prediction`'s shape. */
export function mseLoss(prediction: Tensor, target: Tensor, options: LossOptions = {}): Tensor {
  checkFloat('mseLoss', prediction);
  // Under autocast, a half-precision square overflows above a difference of 256.
  const [predicted, wanted] = autocastOperands('mseLoss', [prediction, target]) as [Tensor, Tensor];
  const difference = predicted.sub(wanted);
  if (formatShape(difference.shape) !== formatShape(prediction.shape)) {
    throw new RangeError(
      `mseLoss target ${formatShape(target.shape)} must broadcast to the prediction's ${formatShape(prediction.shape)}`,
    );
  }
  return reduce(difference.mul(difference), options);
}

/**
 * Cross-entropy between `logits`, of shape `[...batch, classes]`, and integer
 * class indices `targets`, of shape `[...batch]`: the negative log-softmax of
 * each target class. Computed through `logSoftmax`, which stays finite for
 * large logits where the log of a softmax would not. An index outside
 * `[0, classes)` surfaces when the loss is realized.
 */
export function crossEntropy(logits: Tensor, targets: Tensor, options: LossOptions = {}): Tensor {
  checkFloat('crossEntropy', logits);
  return nllLoss(logits.logSoftmax(-1), targets, options);
}

/**
 * Negative log-likelihood: the negated entry of `logProbabilities`, of shape
 * `[...batch, classes]`, at each integer class index in `targets`, of shape
 * `[...batch]`.
 */
export function nllLoss(
  logProbabilities: Tensor,
  targets: Tensor,
  options: LossOptions = {},
): Tensor {
  checkFloat('nllLoss', logProbabilities);
  Tensor.check(targets);
  const batch = logProbabilities.shape.slice(0, -1);
  if (logProbabilities.rank < 1 || formatShape(targets.shape) !== formatShape(batch)) {
    throw new RangeError(
      `class targets ${formatShape(targets.shape)} must have the shape of the scores ` +
        `${formatShape(logProbabilities.shape)} without its last axis`,
    );
  }
  if (isFloat(targets.dtype) || targets.dtype === 'bool') {
    throw new TypeError(`class targets must be integers, not ${targets.dtype}`);
  }
  const [scores] = autocastOperands('nllLoss', [logProbabilities]) as [Tensor];
  const picked = scores.gather(-1, targets.reshape([...batch, 1])).reshape(batch);
  return reduce(picked.neg(), options);
}

function reduce(losses: Tensor, options: LossOptions): Tensor {
  const reduction = options.reduction ?? 'mean';
  if (reduction === 'mean') return losses.mean();
  if (reduction === 'sum') return losses.sum();
  if (reduction === 'none') return losses;
  throw new TypeError(`reduction must be 'mean', 'sum', or 'none', not ${String(reduction)}`);
}

function checkFloat(op: string, x: Tensor): void {
  if (!(x instanceof Tensor)) throw new TypeError(`${op} takes a tensor, not ${typeof x}`);
  Tensor.check(x);
  if (!isFloat(x.dtype)) throw new TypeError(`${op} needs a float tensor, not ${x.dtype}`);
}
