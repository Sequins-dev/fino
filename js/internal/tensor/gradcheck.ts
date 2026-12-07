/**
 * internal:tensor/gradcheck — gradient rules checked against finite differences.
 *
 * {@link gradCheck} runs a function of tensors twice over: once forward and
 * backward for the analytic gradient, and once per input element at each
 * side of it for the central difference, all in `f64` on the reference CPU,
 * where a finite difference is accurate enough to compare with. It contracts
 * the output with a fixed pseudo-random cotangent first, so every output
 * element contributes with a distinct weight and a rule that transposes,
 * swaps, or drops elements cannot cancel out.
 *
 * It also reports which operations the forward pass recorded, so a suite
 * can show that every registered rule was checked.
 *
 * @internal
 */
import { noGrad } from 'internal:tensor/autograd';
import { backendFor } from 'internal:tensor/create';
import { isFloat } from 'internal:tensor/dtype';
import type { HostValue } from 'internal:tensor/codec';
import { formatShape } from 'internal:tensor/shape';
import { Tensor, fromValues, realize } from 'internal:tensor/tensor';

/** Tolerances for {@link gradCheck}. */
export interface GradCheckOptions {
  /** The finite-difference step. Defaults to `1e-6`. */
  eps?: number;
  /** The absolute tolerance. Defaults to `1e-5`. */
  atol?: number;
  /** The tolerance relative to the numeric gradient. Defaults to `1e-3`. */
  rtol?: number;
}

/** What {@link gradCheck} found. */
export interface GradCheckResult {
  /** Whether every analytic gradient element matched its finite difference. */
  ok: boolean;
  /** The operations the forward pass recorded, sorted. */
  ops: string[];
  /** One line per mismatched element, naming the input and element. */
  mismatches: string[];
}

/**
 * Check the gradients of `fn` with respect to each float input against
 * central differences. Inputs are copied to `f64` on the reference CPU, so
 * their dtype and device do not matter; other inputs, such as indices, are
 * copied unchanged and held constant. `fn` must return a float tensor and
 * compose the same graph on every call.
 */
export async function gradCheck(
  fn: (...inputs: Tensor[]) => Tensor,
  inputs: readonly Tensor[],
  options: GradCheckOptions = {},
): Promise<GradCheckResult> {
  const { eps = 1e-6, atol = 1e-5, rtol = 1e-3 } = options;
  const hosts = await Promise.all(inputs.map(async (input) => hostValues(input)));
  const make = (k: number, values: readonly HostValue[]) => {
    const input = inputs[k]!;
    const float = isFloat(input.dtype);
    return fromValues(backendFor('cpu'), values, input.shape, float ? 'f64' : input.dtype);
  };

  const leaves = hosts.map((values, k) => {
    const leaf = make(k, values);
    return isFloat(leaf.dtype) ? leaf.setRequiresGrad() : leaf;
  });
  const out = fn(...leaves);
  if (!isFloat(out.dtype)) {
    throw new TypeError(`gradCheck needs a float result, not ${out.dtype}`);
  }
  if (!out.requiresGrad)
    throw new Error('gradCheck: the result does not depend on any float input');
  const cotangent = fromValues(backendFor('cpu'), weights(out.size), out.shape, out.dtype);
  const ops = recordedOps(out);
  const loss = out.mul(cotangent).sum();
  loss.backward();
  const grads = leaves.map((leaf) => leaf.grad);
  await realize(loss, ...grads.filter((grad): grad is Tensor => grad !== null));
  const analytic = await Promise.all(
    grads.map(async (grad, k) =>
      grad === null
        ? new Float64Array(leaves[k]!.size)
        : Float64Array.from(await grad.data(), Number),
    ),
  );

  const objective = async (k: number, values: readonly HostValue[]): Promise<number> => {
    const args = leaves.map((leaf, j) => (j === k ? make(k, values) : leaf.detach()));
    const result = noGrad(() =>
      fn(...args)
        .mul(cotangent)
        .sum(),
    );
    try {
      return await result.item();
    } finally {
      result.dispose();
    }
  };

  const mismatches: string[] = [];
  for (let k = 0; k < leaves.length; k++) {
    if (!leaves[k]!.requiresGrad) continue;
    const base = hosts[k]! as number[];
    for (let i = 0; i < base.length; i++) {
      const plus = base.slice();
      const minus = base.slice();
      plus[i] = base[i]! + eps;
      minus[i] = base[i]! - eps;
      const numeric = ((await objective(k, plus)) - (await objective(k, minus))) / (2 * eps);
      const got = analytic[k]![i]!;
      if (!(Math.abs(got - numeric) <= atol + rtol * Math.abs(numeric))) {
        mismatches.push(
          `input ${k} ${formatShape(leaves[k]!.shape)} element ${i}: analytic ${got}, numeric ${numeric}`,
        );
      }
    }
  }
  for (const leaf of leaves) leaf.dispose();
  out.dispose();
  loss.dispose();
  return { ok: mismatches.length === 0, ops, mismatches };
}

/** `input`'s elements as host values: numbers for floats, so they can be perturbed. */
async function hostValues(input: Tensor): Promise<HostValue[]> {
  const data = await input.data();
  return isFloat(input.dtype) ? Array.from(data, Number) : Array.from(data as ArrayLike<HostValue>);
}

/**
 * `count` fixed weights in [0.5, 1.5) with alternating signs, from a small
 * linear congruential generator, so a check is the same on every run.
 */
function weights(count: number): number[] {
  let state = 0x2545f491;
  return Array.from({ length: count }, (_, i) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    const magnitude = 0.5 + state / 2 ** 32;
    return i % 2 === 0 ? magnitude : -magnitude;
  });
}

/** Every operation recorded on the way from `out` back to its leaves. */
function recordedOps(out: Tensor): string[] {
  const ops = new Set<string>();
  const seen = new Set<Tensor>();
  const stack = [out];
  while (stack.length > 0) {
    const edge = Tensor.edge(stack.pop()!);
    if (edge === null) continue;
    ops.add(edge.op);
    for (const input of edge.inputs) {
      if (input instanceof Tensor && !seen.has(input)) {
        seen.add(input);
        stack.push(input);
      }
    }
  }
  return [...ops].sort();
}
