/**
 * internal:tensor/autocast — which operations run in half precision, and
 * which are kept out of it, inside an {@link autocast} scope.
 *
 * Mixed precision keeps parameters (the master weights) in `f32` and runs
 * the operations where half precision pays off on `f16` or `bf16` copies of
 * their operands. Because tensors compose synchronously, the policy is
 * applied when an operation is composed: the operation's entry point asks
 * {@link autocastOperands} for the operands it should compose instead, and
 * the casts it adds are ordinary graph operations, so gradients flow back
 * through them to the `f32` leaves like through any other cast.
 *
 * The policy is two short lists, each entry a claim about numerics:
 *
 * - **Lowered**: `matmul`. It is where a device's throughput is, and its
 *   error is averaged over a reduction that accumulates in `f32` (or wider)
 *   whatever it reads, rather than compounded through a chain. `f32`
 *   operands are cast down; integer operands are left alone, and nothing is
 *   lowered when an operand is `f64`, since the product promotes to `f64`
 *   anyway and lowering would only discard the other operand's precision.
 * - **Kept in `f32`**: the reductions `sum`, `mean`, and `prod`; the
 *   line operations `softmax`, `logSoftmax`, `layerNorm`, and `rmsNorm`;
 *   and the losses `mseLoss` and `nllLoss` (and so `crossEntropy`) of
 *   `fino:tensor/nn`. Their results either overflow half precision (a sum
 *   or product of ordinary values, or a squared difference above 256,
 *   passes 65504 in `f16`) or lose the precision a loss and its gradients
 *   depend on. `f16` and `bf16` operands are cast up.
 *
 * Every other operation composes as usual, so its operands promote as the
 * contract says: a lowered product added to an `f32` bias is `f32` again.
 * Backward passes compose with autocast off, so each gradient rule sees the
 * dtypes its forward operation did.
 *
 * Lowering checks the operand's device: a device that cannot hold the
 * dtype is refused with an error naming the device and the dtypes it can
 * hold, at the call that composed the operation.
 *
 * @internal
 */
import { requireDType } from 'internal:tensor/backend';
import type { DType } from 'internal:tensor/dtype';
import { compose, Tensor } from 'internal:tensor/tensor';

/** The half-precision dtypes an {@link autocast} scope can lower to. */
export type AutocastDType = 'f16' | 'bf16';

/** Operations whose `f32` operands an autocast scope lowers. */
export const AUTOCAST_LOWERED: readonly string[] = Object.freeze(['matmul']);

/** Operations whose half-precision operands an autocast scope widens to `f32`. */
export const AUTOCAST_F32: readonly string[] = Object.freeze([
  'sum',
  'mean',
  'prod',
  'softmax',
  'logSoftmax',
  'layerNorm',
  'rmsNorm',
  'mseLoss',
  'nllLoss',
]);

const lowered = new Set(AUTOCAST_LOWERED);
const widened = new Set(AUTOCAST_F32);
const scopes: (AutocastDType | null)[] = [];
const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as FunctionConstructor;

/** The dtype the innermost {@link autocast} scope lowers to, or `null` outside one. */
export function autocastDType(): AutocastDType | null {
  return scopes.length === 0 ? null : scopes[scopes.length - 1]!;
}

/**
 * Run `fn` with the autocast policy lowering to `dtype`, and return what it
 * returns. Scopes nest, and `autocast(null, fn)` turns the policy off
 * inside an enclosing scope.
 *
 * Throws a `TypeError` when `dtype` is not `'f16'`, `'bf16'`, or `null`,
 * and when `fn` is an `async` function, before calling it: whatever it
 * composed after its first `await` would escape the scope, so await
 * outside it instead. A plain function that returns a promise or other
 * thenable has already run by then; that also throws, after a rejection
 * handler is attached to the thenable so its failure is not reported as
 * unhandled (the caller never receives it to handle).
 */
export function autocast<T>(dtype: AutocastDType | null, fn: () => T): T {
  if (dtype !== null && dtype !== 'f16' && dtype !== 'bf16') {
    throw new TypeError(
      `autocast lowers to 'f16' or 'bf16', or null for none, not ${String(dtype)}`,
    );
  }
  if (typeof fn !== 'function') throw new TypeError('autocast needs a function to run');
  if ((fn as unknown) instanceof AsyncFunction) {
    throw new TypeError('autocast cannot run an async function; await outside it');
  }
  scopes.push(dtype);
  let result: T;
  try {
    result = fn();
  } finally {
    scopes.pop();
  }
  const then = (result as { then?: unknown } | null)?.then;
  if (typeof then === 'function') {
    then.call(result, undefined, () => {});
    throw new TypeError('autocast cannot run a function that returns a promise; await outside it');
  }
  return result;
}

/**
 * The operands `op` should compose under the current scope: `operands`
 * itself when nothing changes (always, outside a scope), otherwise a copy
 * with the tensors the policy casts replaced by their casts.
 */
export function autocastOperands<T extends Tensor | number>(
  op: string,
  operands: readonly T[],
): readonly T[] {
  const dtype = autocastDType();
  if (dtype === null) return operands;
  let from: readonly DType[];
  let to: DType;
  if (lowered.has(op)) {
    from = ['f32'];
    to = dtype;
    // An f64 operand promotes the product to f64, so lowering the others
    // would only lose their precision.
    if (operands.some((operand) => operand instanceof Tensor && operand.dtype === 'f64')) {
      return operands;
    }
  } else if (widened.has(op)) {
    from = ['f16', 'bf16'];
    to = 'f32';
  } else {
    return operands;
  }
  let changed = false;
  const cast = operands.map((operand) => {
    if (!(operand instanceof Tensor) || !from.includes(operand.dtype)) return operand;
    Tensor.check(operand);
    requireDType(operand.backend, to);
    changed = true;
    return compose('cast', [operand], { dtype: to }) as T;
  });
  return changed ? cast : operands;
}
