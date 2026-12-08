/**
 * internal:tensor/nn/init — parameter initialisers scaled by fan-in and fan-out.
 *
 * Each draws from an explicit {@link Generator}, so a model's starting point is
 * fixed by its seed and the order its layers draw in. Fans follow PyTorch: for
 * a weight of shape `[out, in, ...kernel]`, fan-in is `in` times the kernel's
 * size and fan-out is `out` times it.
 *
 * @internal
 */
import type { Generator } from 'internal:tensor/random';
import type { CreateOptions } from 'internal:tensor/create';
import type { Tensor } from 'internal:tensor/tensor';
import { formatShape } from 'internal:tensor/shape';

/** Options for the initialisers: where the tensor is made, and the gain. */
export interface InitOptions extends Omit<CreateOptions, 'requiresGrad'> {
  /**
   * The factor the activation that follows calls for: `Math.SQRT2` for ReLU,
   * `1` for a linear or sigmoid layer, `5 / 3` for tanh. The Kaiming
   * initialisers default to `Math.SQRT2` and the Xavier ones to `1`.
   */
  gain?: number | undefined;
}

/** The fan-in and fan-out of a weight of `shape`, which must have rank 2 or more. */
export function fans(shape: readonly number[]): { fanIn: number; fanOut: number } {
  if (shape.length < 2) {
    throw new RangeError(
      `fan-in and fan-out need a shape of rank 2 or more, not ${formatShape(shape)}`,
    );
  }
  let receptive = 1;
  for (const size of shape.slice(2)) receptive *= size;
  return { fanIn: shape[1]! * receptive, fanOut: shape[0]! * receptive };
}

/**
 * Uniform over `±gain * sqrt(6 / (fanIn + fanOut))` (Glorot and Bengio, 2010),
 * which keeps activation variance steady through layers with a symmetric
 * activation. `gain` defaults to 1.
 */
export function xavierUniform(
  shape: readonly number[],
  generator: Generator,
  options: InitOptions = {},
): Tensor {
  const { fanIn, fanOut } = fans(shape);
  const bound = gainOf(options, 1) * Math.sqrt(6 / nonZero(fanIn + fanOut));
  return generator.uniform(shape, { ...place(options), low: -bound, high: bound });
}

/** Normal with standard deviation `gain * sqrt(2 / (fanIn + fanOut))`; `gain` defaults to 1. */
export function xavierNormal(
  shape: readonly number[],
  generator: Generator,
  options: InitOptions = {},
): Tensor {
  const { fanIn, fanOut } = fans(shape);
  const std = gainOf(options, 1) * Math.sqrt(2 / nonZero(fanIn + fanOut));
  return generator.normal(shape, { ...place(options), std });
}

/**
 * Uniform over `±gain * sqrt(3 / fanIn)` (He et al., 2015), for layers
 * followed by a rectifier. `gain` defaults to `Math.SQRT2`.
 */
export function kaimingUniform(
  shape: readonly number[],
  generator: Generator,
  options: InitOptions = {},
): Tensor {
  const bound = gainOf(options, Math.SQRT2) * Math.sqrt(3 / nonZero(fans(shape).fanIn));
  return generator.uniform(shape, { ...place(options), low: -bound, high: bound });
}

/** Normal with standard deviation `gain / sqrt(fanIn)`; `gain` defaults to `Math.SQRT2`. */
export function kaimingNormal(
  shape: readonly number[],
  generator: Generator,
  options: InitOptions = {},
): Tensor {
  const std = gainOf(options, Math.SQRT2) / Math.sqrt(nonZero(fans(shape).fanIn));
  return generator.normal(shape, { ...place(options), std });
}

function place(options: InitOptions): Omit<CreateOptions, 'requiresGrad'> {
  return { dtype: options.dtype, device: options.device };
}

function gainOf(options: InitOptions, fallback: number): number {
  const gain = options.gain ?? fallback;
  if (typeof gain !== 'number' || !Number.isFinite(gain) || gain <= 0) {
    throw new RangeError(`gain must be a finite number above 0, not ${String(gain)}`);
  }
  return gain;
}

// An empty weight has nothing to scale, and its bound must stay finite.
function nonZero(fan: number): number {
  return Math.max(fan, 1);
}
