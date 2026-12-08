/**
 * internal:tensor/nn/parameter — a trainable value that can be replaced.
 *
 * Tensors are immutable: no operation changes a tensor's value. A layer's
 * weights still change, when a checkpoint is loaded or an optimizer takes a
 * step, so a {@link Parameter} is the one mutable thing: a named slot whose
 * {@link Parameter.value} is a leaf tensor that requires gradients, replaced
 * as a whole by another of the same shape, dtype, and device.
 *
 * The slot owns its value. A value it replaced is still what anything
 * composed from it before the replacement reads, so it is disposed only once
 * a later value has been realized, and every tensor the slot still holds is
 * disposed with it.
 *
 * @internal
 */
import { isFloat, type DType } from 'internal:tensor/dtype';
import { formatDevice, sameDevice, type Device } from 'internal:tensor/backend';
import { formatShape } from 'internal:tensor/shape';
import { Tensor, keep } from 'internal:tensor/tensor';

/**
 * A trainable value: a float leaf tensor that requires gradients, held in a
 * slot so that loading a checkpoint or taking an optimizer step can replace
 * it while the layers that read it keep the same `Parameter`.
 *
 * Replacing the value keeps the shape, dtype, and device fixed, so a layer
 * built for one value works with every later one. Read {@link value} each
 * time you compose with it rather than holding on to the tensor.
 */
export class Parameter {
  #value: Tensor;
  // Values this slot replaced, oldest first. Each is disposed once a later
  // value is realized, since until then the values after it may still read it.
  #retired: Tensor[] = [];
  #disposed = false;

  /**
   * A parameter holding `value`, which it takes ownership of: the parameter
   * disposes it when it is replaced or the parameter is disposed, and no
   * `tidy` disposes it. `value` must be a live float leaf, and is made to
   * require gradients if it does not already.
   */
  constructor(value: Tensor) {
    this.#value = adopt(value);
  }

  /**
   * The current value. Compose with it afresh after a replacement: an
   * earlier value is disposed once its replacement is realized.
   */
  get value(): Tensor {
    this.#check();
    this.#sweep();
    return this.#value;
  }

  /**
   * Replace the value with `next`, a live float leaf of the same shape, dtype,
   * and device, which the parameter takes ownership of. An optimizer step
   * composes `next` from the current value inside `noGrad`, so it is a leaf.
   *
   * The replaced value, and its gradient, are disposed once `next`, or a
   * value that later replaces it, has been realized. Realize anything you
   * composed from the old value before then. `next` starts without a gradient.
   */
  set value(next: Tensor) {
    this.#check();
    if (next === this.#value) return;
    Tensor.check(next);
    const current = this.#value;
    if (
      next.dtype !== current.dtype ||
      formatShape(next.shape) !== formatShape(current.shape) ||
      !sameDevice(next.device, current.device)
    ) {
      throw new TypeError(
        `a new value for ${describe(current)} must match it, not ${describe(next)}`,
      );
    }
    this.#value = adopt(next);
    this.#retired.push(current);
    this.#sweep();
  }

  /** The current value's gradient, as {@link Tensor.grad}; `null` until a backward pass reaches it. */
  get grad(): Tensor | null {
    return this.value.grad;
  }

  /** Replace or clear the current value's gradient, as assigning {@link Tensor.grad} does. */
  set grad(gradient: Tensor | null) {
    this.value.grad = gradient;
  }

  /** The value's shape, fixed for the parameter's life. */
  get shape(): readonly number[] {
    return this.#value.shape;
  }

  /** The value's dtype, fixed for the parameter's life. */
  get dtype(): DType {
    return this.#value.dtype;
  }

  /** The device the value is on, fixed for the parameter's life. */
  get device(): Device {
    return this.#value.device;
  }

  /** The number of elements. */
  get size(): number {
    return this.#value.size;
  }

  /** Whether {@link dispose} has run. */
  get disposed(): boolean {
    return this.#disposed;
  }

  /**
   * Dispose the value, its gradient, and every value this parameter replaced
   * that it has not yet disposed. Further use throws; disposing again does
   * nothing.
   */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const retired of this.#retired) retired.dispose();
    this.#retired = [];
    this.#value.dispose();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }

  toString(): string {
    const state = this.#disposed ? ', disposed' : '';
    return `Parameter(${formatShape(this.shape)} ${this.dtype}, ${formatDevice(this.device)}${state})`;
  }

  #check(): void {
    if (this.#disposed) {
      throw new Error(`parameter ${formatShape(this.shape)} ${this.dtype} was disposed`);
    }
  }

  // A realized value no longer reads anything, so every value replaced before
  // the latest realized one can go, including replacements that were never
  // realized themselves because a later one was realized through them.
  #sweep(): void {
    let latest = this.#value.realized ? this.#retired.length : -1;
    for (let i = this.#retired.length - 1; latest < 0 && i > 0; i--) {
      if (this.#retired[i]!.realized) latest = i;
    }
    if (latest <= 0) return;
    for (const retired of this.#retired.splice(0, latest)) retired.dispose();
  }
}

/** Check that `value` can be a parameter's value, and make it one. */
function adopt(value: Tensor): Tensor {
  if (!(value instanceof Tensor)) {
    throw new TypeError(`a parameter holds a tensor, not ${typeof value}`);
  }
  Tensor.check(value);
  if (!isFloat(value.dtype)) {
    throw new TypeError(`a parameter must be a float tensor, not ${value.dtype}`);
  }
  if (!value.isLeaf) {
    throw new TypeError(
      'a parameter must be a leaf tensor; compose its value inside noGrad() or detach() it',
    );
  }
  if (value.node.released) {
    throw new Error(`a parameter cannot hold ${describe(value)}: its value was disposed`);
  }
  if (!value.requiresGrad) value.setRequiresGrad();
  return keep(value);
}

function describe(tensor: Tensor): string {
  return `${formatShape(tensor.shape)} ${tensor.dtype} on ${formatDevice(tensor.device)}`;
}
