/**
 * internal:tensor/optim/clip — scaling gradients down to a maximum global norm.
 *
 * Deciding whether to scale needs the norm as a number, so clipping is a
 * synchronisation point: the gradients and their squared norms are realized
 * as one graph and the norm is read back. Partial sums are taken per device
 * and added on the host, so parameters on different devices clip together.
 *
 * @internal
 */
import { noGrad } from 'internal:tensor/autograd';
import { formatDevice } from 'internal:tensor/backend';
import { Tensor, keep, realize, tidy } from 'internal:tensor/tensor';
import { Parameter } from 'internal:tensor/nn/parameter';

/** Options for {@link clipGradNorm}. */
export interface ClipGradNormOptions {
  /**
   * Reject when the total norm is NaN or infinite, rather than resolving to
   * it. Off by default. Either way, gradients are never scaled by a
   * non-finite norm.
   */
  errorIfNonfinite?: boolean | undefined;
}

/**
 * Scale the gradients of `parameters` together so that their global L2 norm
 * is at most `maxNorm`, and resolve to the norm they had before.
 *
 * The norm is taken over every gradient as one vector. A parameter without a
 * gradient is skipped; when none has one, the norm is 0. `f16` and `bf16`
 * gradients are squared and summed in `f32`, so the norm does not overflow
 * their range. When the norm exceeds `maxNorm`, every gradient is multiplied
 * by `maxNorm / (norm + 1e-6)` (the factor PyTorch's `clip_grad_norm_` uses) and
 * replaced with the realized product; otherwise they are left as they are.
 *
 * A NaN or infinite norm leaves every gradient unchanged: scaling by it
 * would turn every gradient into NaN or zero. The promise resolves to that
 * norm, so check it and skip the step (with `zeroGrad()`); with
 * `errorIfNonfinite`, it rejects with a `RangeError` instead.
 *
 * Throws synchronously when `maxNorm` is negative or NaN, or a parameter is
 * not a parameter or tensor or is disposed. The promise rejects, changing
 * nothing, if a gradient is replaced while it runs.
 */
export function clipGradNorm(
  parameters: Iterable<Parameter | Tensor>,
  maxNorm: number,
  options: ClipGradNormOptions = {},
): Promise<number> {
  if (typeof maxNorm !== 'number' || Number.isNaN(maxNorm) || maxNorm < 0) {
    throw new RangeError(`maxNorm must be a number of at least 0, not ${String(maxNorm)}`);
  }
  const holders = [...new Set(parameters)];
  const measured: { holder: Parameter | Tensor; grad: Tensor }[] = [];
  for (const holder of holders) {
    if (!(holder instanceof Parameter) && !(holder instanceof Tensor)) {
      throw new TypeError(`clipGradNorm takes parameters or tensors, not ${typeof holder}`);
    }
    if (holder.disposed) throw new Error(`${holder} was disposed`);
    const grad = holder.grad;
    if (grad !== null) measured.push({ holder, grad });
  }
  if (measured.length === 0) return Promise.resolve(0);

  const partials = noGrad(() =>
    tidy(() => {
      const byDevice = new Map<string, Tensor>();
      for (const { grad } of measured) {
        const wide = grad.dtype === 'f16' || grad.dtype === 'bf16' ? grad.cast('f32') : grad;
        const squares = wide.mul(wide).sum();
        const key = formatDevice(grad.device);
        const total = byDevice.get(key);
        byDevice.set(key, total ? total.add(squares) : squares);
      }
      return [...byDevice.values()].map(keep);
    }),
  );
  return clip(measured, partials, maxNorm, options.errorIfNonfinite ?? false);
}

async function clip(
  measured: readonly { holder: Parameter | Tensor; grad: Tensor }[],
  partials: readonly Tensor[],
  maxNorm: number,
  errorIfNonfinite: boolean,
): Promise<number> {
  const unchanged = () =>
    measured.every(({ holder, grad }) => !holder.disposed && holder.grad === grad);
  let total = 0;
  try {
    await realize(...measured.map(({ grad }) => grad), ...partials);
    for (const partial of partials) total += await partial.item();
  } finally {
    for (const partial of partials) partial.dispose();
  }
  if (!unchanged()) {
    throw new Error('a gradient was replaced while its norm was measured; nothing was clipped');
  }
  const norm = Math.sqrt(total);
  if (!Number.isFinite(norm)) {
    if (errorIfNonfinite) {
      throw new RangeError(`the total gradient norm is ${norm}; nothing was clipped`);
    }
    return norm;
  }
  if (norm <= maxNorm) return norm;
  const scale = maxNorm / (norm + 1e-6);

  const scaled = noGrad(() => measured.map(({ grad }) => keep(grad.mul(scale))));
  try {
    await realize(...scaled);
    if (!unchanged()) {
      throw new Error('a gradient was replaced while it was clipped; nothing was clipped');
    }
  } catch (error) {
    for (const tensor of scaled) tensor.dispose();
    throw error;
  }
  // Each product is realized, so replacing (and disposing) its source is safe.
  measured.forEach(({ holder }, i) => {
    holder.grad = scaled[i]!;
  });
  return norm;
}
