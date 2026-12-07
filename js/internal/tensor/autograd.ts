/**
 * internal:tensor/autograd — gradient mode and the gradient rule registry.
 *
 * A rule turns the cotangent of an operation's result into cotangents for
 * its operands, by composing ordinary operations, so a backward pass is just
 * more lazy graph realized with everything else. Rules live beside the
 * operations they differentiate in `internal:tensor/grads`; this module only
 * holds the registry and whether recording is on, and imports nothing that
 * could form a cycle, so it is safe to load first from anywhere.
 *
 * Recording is a plain stack, not async-context state: composing is
 * synchronous, so a mode that survived an `await` would be wrong more often
 * than right.
 *
 * @internal
 */
import type { Attrs } from 'internal:tensor/graph';
import type { Tensor } from 'internal:tensor/tensor';

/** What a gradient rule receives. */
export interface GradContext {
  /** The cotangent of the result, in the result's shape and dtype. */
  readonly g: Tensor;
  /** The operands, as composed: tensors (never disposed handles) and weak scalars. */
  readonly inputs: readonly (Tensor | number)[];
  /** The result, as a handle that can always be composed from. */
  readonly output: Tensor;
  /** The operation's attributes, as its `infer` normalized them. */
  readonly attrs: Attrs;
  /** Whether each operand needs a cotangent. */
  readonly needs: readonly boolean[];
}

/**
 * A rule: one cotangent per operand, or `null` where none is needed. A
 * cotangent may be in the result's broadcast shape and computing dtype; the
 * caller sums it back over broadcast axes and casts it to the operand's.
 */
export type GradRule = (context: GradContext) => readonly (Tensor | null)[];

const rules = new Map<string, GradRule>();
const modes: boolean[] = [];

/** Register the gradient of the operation `op`, which must not already have one. */
export function defineGrad(op: string, rule: GradRule): void {
  if (rules.has(op)) throw new Error(`tensor operation '${op}' already has a gradient`);
  rules.set(op, rule);
}

/** The gradient rule of `op`, if it has one. */
export function gradRule(op: string): GradRule | undefined {
  return rules.get(op);
}

/** The operations that have gradient rules, in registration order. */
export function gradOps(): string[] {
  return [...rules.keys()];
}

/** Whether operations composed now record how to differentiate them. On unless {@link noGrad} is running. */
export function isGradEnabled(): boolean {
  return modes.length === 0 || modes[modes.length - 1]!;
}

/**
 * Run `fn` without recording gradients: tensors it composes have no gradient
 * edge, even from operands that require one. For inference, and for updates
 * such as an optimizer step that must not be differentiated.
 */
export function noGrad<T>(fn: () => T): T {
  return withMode(false, fn);
}

/** Run `fn` recording gradients, even inside {@link noGrad}. */
export function enableGrad<T>(fn: () => T): T {
  return withMode(true, fn);
}

function withMode<T>(on: boolean, fn: () => T): T {
  modes.push(on);
  let result: T;
  try {
    result = fn();
  } finally {
    modes.pop();
  }
  if (typeof (result as { then?: unknown } | null)?.then === 'function') {
    // Whatever it composes after its first await would escape the mode.
    throw new TypeError('a gradient mode cannot run an async function; await outside it');
  }
  return result;
}
