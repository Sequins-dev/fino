/**
 * internal:tensor/nn/parameter — a trainable value that can be replaced.
 *
 * Tensors are immutable: no operation changes a tensor's value. A layer's
 * weights still change, when a checkpoint is loaded or an optimizer takes a
 * step, so a {@link Parameter} is the one mutable thing: a named slot whose
 * {@link Parameter.value} is a leaf tensor that requires gradients, replaced
 * as a whole by another of the same shape, dtype, and device.
 *
 * The slot owns its value, and only its value. A tensor given to it is
 * never adopted: the slot holds a private `detach()` of it, which shares its
 * storage, so two slots given one tensor, a slot given back a value it held
 * before, or a slot given another module's state-dictionary handle each hold
 * a handle nothing else can dispose. When the given tensor is already
 * realized, the view is made at once, so it outlives the tensor it came from.
 *
 * A value the slot replaced is still what anything composed from it before
 * the replacement reads, so it is disposed only once the current value has
 * been realized, and every tensor the slot still holds is disposed with it.
 * An optimizer must therefore realize the new values (`parameter.value`, not
 * the tensors it assigned) as targets of each step; otherwise each step's
 * value is composed from the previous one and the chain, and the replaced
 * values it reads, grow every step.
 *
 * @internal
 */
import { isFloat, type DType } from 'internal:tensor/dtype';
import { formatDevice, sameDevice, type Device } from 'internal:tensor/backend';
import { formatShape } from 'internal:tensor/shape';
import { execute } from 'internal:tensor/graph';
import { Tensor, keep } from 'internal:tensor/tensor';

/**
 * A trainable value: a float leaf tensor that requires gradients, held in a
 * slot so that loading a checkpoint or taking an optimizer step can replace
 * it while the layers that read it keep the same `Parameter`.
 *
 * Replacing the value keeps the shape, dtype, and device fixed, so a layer
 * built for one value works with every later one. Read {@link value} each
 * time you compose with it rather than holding on to the tensor.
 *
 * The parameter never takes the tensors it is given: it holds a private view
 * of each, sharing storage, so the caller still owns and disposes what it
 * passed. An optimizer step assigns a new value and then realizes
 * `parameter.value` with the rest of the step; until the current value is
 * realized, the values it replaced are kept alive for it.
 */
export class Parameter {
  #value: Tensor;
  // Values this slot replaced, oldest first, never including #value. They
  // are disposed once #value is realized, since until then it may read them.
  #retired: Tensor[] = [];
  #disposed = false;

  /**
   * A parameter holding a private view of `value`, a live float leaf. The
   * view requires gradients and no `tidy` disposes it; `value` itself is
   * left as it was, and stays the caller's to dispose. If `value` is not
   * realized yet, realize the parameter before disposing `value`.
   */
  constructor(value: Tensor) {
    this.#value = adopt(value);
  }

  /**
   * The current value, a handle the parameter owns. Compose with it afresh
   * after a replacement: an earlier value is disposed once the current one is
   * realized. Do not dispose it; dispose the parameter.
   */
  get value(): Tensor {
    this.#check();
    this.#sweep();
    return this.#value;
  }

  /**
   * Replace the value with a private view of `next`, a live float leaf of the
   * same shape, dtype, and device, which stays the caller's. An optimizer step
   * composes `next` from the current value inside `noGrad`, so it is a leaf,
   * then realizes `parameter.value`.
   *
   * The replaced value, and its gradient, are disposed once the new value has
   * been realized. Realize anything you composed from the old value before
   * then. The new value starts without a gradient.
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
  /**
   * Dispose asynchronously: equivalent to `dispose()`, for `await using`.
   * Repeated disposal is harmless.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    this[Symbol.dispose]();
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

  // A realized value reads nothing, so once the current one is realized every
  // replaced value can go. An earlier realized one proves nothing: the current
  // value may have been composed from a value older than it.
  #sweep(): void {
    if (!this.#value.realized || this.#retired.length === 0) return;
    for (const retired of this.#retired.splice(0)) retired.dispose();
  }
}

/**
 * Check that `value` can be a parameter's value, and return a private view of
 * it that requires gradients. The view of a realized value is realized now,
 * which launches nothing, so it no longer depends on `value`'s handle.
 */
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
  const view = keep(value.detach()).setRequiresGrad();
  if (value.realized) execute([view.node]);
  return view;
}

function describe(tensor: Tensor): string {
  return `${formatShape(tensor.shape)} ${tensor.dtype} on ${formatDevice(tensor.device)}`;
}
