/**
 * internal:tensor/optim/clip — scaling gradients down to a maximum global norm.
 *
 * Deciding whether to scale needs the norm as a number, so clipping is a
 * synchronisation point: the gradients and their squared norms are realized
 * as one graph and the norm is read back. Each gradient is reduced on its own
 * device to its largest magnitude and the sum of squares of the gradient
 * divided by it, so no square overflows the dtype, and the host combines
 * them in `f64`, so parameters on different devices clip together.
 *
 * @internal
 */
import { noGrad } from 'internal:tensor/autograd';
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
 * gradient is skipped; when none has one, the norm is 0. A gradient named
 * twice (a parameter and its value, or one parameter listed twice) counts
 * once. Each gradient is divided by its largest magnitude before it is
 * squared, and `f16` and `bf16` ones are widened to `f32`, so no square
 * overflows its dtype: a norm is infinite only when a gradient is. When the norm exceeds `maxNorm`, every gradient is multiplied
 * by `maxNorm / (norm + 1e-6)` (the factor PyTorch's `clip_grad_norm_` uses) and
 * replaced with the realized product; otherwise they are left as they are.
 *
 * A NaN or infinite norm leaves every gradient unchanged: scaling by it
 * would turn every gradient into NaN or zero. The promise resolves to that
 * norm, so check it and skip the step (with `zeroGrad()`); with
 * `errorIfNonfinite`, it rejects with a `RangeError` instead.
 *
 * Throws synchronously when `parameters` is not iterable, `maxNorm` is
 * negative or NaN, or an entry is not a parameter or tensor or is disposed. The promise rejects, changing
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
  if (
    parameters === null ||
    typeof parameters !== 'object' ||
    typeof (parameters as Partial<Iterable<unknown>>)[Symbol.iterator] !== 'function'
  ) {
    throw new TypeError(
      `clipGradNorm takes an iterable of parameters or tensors, not ${describe(parameters)}`,
    );
  }
  // One entry per gradient, not per holder: a parameter and its value name
  // the same leaf, and must be measured and scaled once.
  const measured: { holder: Parameter | Tensor; grad: Tensor }[] = [];
  const seen = new Set<Tensor>();
  for (const holder of parameters) {
    if (!(holder instanceof Parameter) && !(holder instanceof Tensor)) {
      throw new TypeError(`clipGradNorm takes parameters or tensors, not ${describe(holder)}`);
    }
    if (holder.disposed) throw new Error(`${holder} was disposed`);
    const grad = holder.grad;
    if (grad === null || seen.has(grad)) continue;
    seen.add(grad);
    measured.push({ holder, grad });
  }
  if (measured.length === 0) return Promise.resolve(0);

  // Each gradient's norm as its largest magnitude and the sum of squares of
  // the gradient divided by it, so no square overflows the dtype; the host
  // combines them in f64.
  const partials = noGrad(() =>
    tidy(() =>
      measured.map(({ grad }) => {
        const wide = grad.dtype === 'f16' || grad.dtype === 'bf16' ? grad.cast('f32') : grad;
        const largest = wide.abs().max();
        // An all-zero gradient divides by a tiny positive number instead of 0.
        const unit = wide.div(largest.maximum(1e-38));
        return { largest: keep(largest), squares: keep(unit.mul(unit).sum()) };
      }),
    ),
  );
  return clip(measured, partials, maxNorm, options.errorIfNonfinite ?? false);
}

async function clip(
  measured: readonly { holder: Parameter | Tensor; grad: Tensor }[],
  partials: readonly { largest: Tensor; squares: Tensor }[],
  maxNorm: number,
  errorIfNonfinite: boolean,
): Promise<number> {
  const unchanged = () =>
    measured.every(({ holder, grad }) => !holder.disposed && holder.grad === grad);
  const tensors = partials.flatMap(({ largest, squares }) => [largest, squares]);
  const parts: [largest: number, squares: number][] = [];
  try {
    await realize(...measured.map(({ grad }) => grad), ...tensors);
    for (const { largest, squares } of partials) {
      parts.push([await largest.item(), await squares.item()]);
    }
  } finally {
    for (const tensor of tensors) tensor.dispose();
  }
  if (!unchanged()) {
    throw new Error('a gradient was replaced while its norm was measured; nothing was clipped');
  }
  const norm = combine(parts);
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

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (value instanceof Tensor) return `a tensor ${value}`;
  return typeof value === 'number' ? String(value) : typeof value;
}

/**
 * The L2 norm of gradients given as (largest magnitude, sum of squares of
 * the gradient over it) pairs, scaled by the overall largest so nothing
 * overflows before the final product. NaN anywhere gives NaN; otherwise an
 * infinite magnitude gives infinity.
 */
function combine(parts: readonly [number, number][]): number {
  let top = 0;
  for (const [largest] of parts) {
    if (Number.isNaN(largest)) return Number.NaN;
    top = Math.max(top, largest);
  }
  // An infinite element divides to NaN over itself; the norm is infinite.
  if (top === Infinity) return top;
  if (parts.some(([, squares]) => Number.isNaN(squares))) return Number.NaN;
  if (top === 0) return 0;
  let total = 0;
  for (const [largest, squares] of parts) total += (largest / top) ** 2 * squares;
  return top * Math.sqrt(total);
}
