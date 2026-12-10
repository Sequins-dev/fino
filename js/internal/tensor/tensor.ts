/**
 * internal:tensor/tensor — the lazy tensor.
 *
 * A `Tensor` describes a value: composing one, by creating it or applying an
 * operation, is synchronous, checks everything that can be checked without
 * running (shapes, dtypes, devices, attributes), and runs nothing. The work
 * reaches a device when it is realized, either explicitly with
 * {@link realize}, which takes several tensors so one step goes to the
 * device as one graph, or implicitly by reading a value back. Those are the
 * only asynchronous operations: realizing, and reading results.
 *
 * Only a realized tensor holds device memory. `dispose()` frees it; a
 * tensor that was never realized holds nothing but its description, which
 * the garbage collector reclaims as usual.
 *
 * @internal
 */
import { encode, elementAsNumber, type HostValue } from 'internal:tensor/codec';
import { checkScalar, dtypeInfo, isFloat, type DType, type HostArray } from 'internal:tensor/dtype';
import { gradRule, isGradEnabled, noGrad } from 'internal:tensor/autograd';
import { checkShape, formatShape, numel, type SliceSpec } from 'internal:tensor/shape';
import {
  formatDevice,
  requireDType,
  sameDevice,
  type Device,
  type DeviceBackend,
} from 'internal:tensor/backend';
import {
  GraphPlan,
  Node,
  Plan,
  defineOp,
  execute,
  opDef,
  viewNode,
  type GraphNode,
  type Attrs,
  type Meta,
  type Operand,
} from 'internal:tensor/graph';
import {
  fromBytes as uploadBytes,
  full as fillArray,
  type DeviceArray,
} from 'internal:tensor/array';
import { DisposalScopes } from 'internal:tensor/scope';
// The operation modules compose through this one, and these methods call
// them, so the imports form a cycle. It is safe because neither side uses the
// other while it is evaluated: only calls made after loading cross it.
import {
  binary,
  cast,
  compare,
  layerNorm,
  logSoftmax,
  logical,
  reduce,
  rmsNorm,
  softmax,
  unary,
  where,
  type Input,
  type NormOptions,
  type ReduceOptions,
} from 'internal:tensor/dispatch';
import {
  expand,
  gather,
  indexSelect,
  permute,
  reshape,
  scatterAdd,
  scatterAddAt,
  slice,
  transpose,
} from 'internal:tensor/movement';
import { matmul } from 'internal:tensor/linalg';
import { backward } from 'internal:tensor/grads';

/** A lazily computed array of one dtype in a logical shape, on one device. */
export class Tensor {
  /** The graph node this tensor names. */
  readonly node: Node;
  #disposed = false;
  // A borrowed handle names a node some other handle owns, so disposing it
  // frees nothing; gradient rules compose through these.
  #owned: boolean;
  #requiresGrad = false;
  #edge: GradEdge | null = null;
  #grad: Tensor | null = null;
  // Gradients this one was accumulated onto, freed once it is realized.
  #retired: Tensor[] = [];

  /**
   * Name `node`. Use the creation functions and operations rather than this.
   * An unowned handle is not tracked by `tidy` and frees nothing when disposed.
   */
  constructor(node: Node, owned = true) {
    this.node = node;
    this.#owned = owned;
    if (owned) scopes.track(this);
  }

  get dtype(): DType {
    return this.node.dtype;
  }

  get shape(): readonly number[] {
    return this.node.shape;
  }

  /** The device the value is computed on. */
  get device(): Device {
    return this.node.backend.device;
  }

  /** The backend serving {@link device}. */
  get backend(): DeviceBackend {
    return this.node.backend;
  }

  /** The number of elements. */
  get size(): number {
    return numel(this.shape);
  }

  /** The number of axes. */
  get rank(): number {
    return this.shape.length;
  }

  /** Whether the value has been computed and is held on the device. */
  get realized(): boolean {
    return this.node.realized;
  }

  /** Whether {@link dispose} has run. */
  get disposed(): boolean {
    return this.#disposed;
  }

  /**
   * The elements as the dtype's host array, in row-major order, realizing
   * the tensor first. `f16` and `bf16` come back as a converted
   * `Float32Array`.
   */
  async data(): Promise<HostArray> {
    await realize(this);
    return this.node.array!.data();
  }

  /** The single element of a one-element tensor, as a number, realizing it first. */
  async item(): Promise<number> {
    this.#check();
    if (this.size !== 1) {
      throw new RangeError(
        `item() needs exactly one element, not shape ${formatShape(this.shape)}`,
      );
    }
    return elementAsNumber(await this.data(), 0);
  }

  /** The elements in their device storage form, row-major, realizing the tensor first. */
  async bytes(): Promise<Uint8Array<ArrayBuffer>> {
    await realize(this);
    return this.node.array!.bytes();
  }

  // -- Gradients. Composing records how each result was made from operands
  // that require gradients; backward() composes the gradients from that
  // record, lazily, like any other operation.

  /**
   * Whether gradients flow to this tensor: set on a leaf with
   * {@link setRequiresGrad} or the `requiresGrad` creation option, and
   * inherited by every float result composed from it outside `noGrad`.
   */
  get requiresGrad(): boolean {
    return this.#requiresGrad;
  }

  /** Whether this tensor was created rather than composed from tensors that require gradients. */
  get isLeaf(): boolean {
    return this.#edge === null;
  }

  /**
   * Make this leaf require gradients, or stop it requiring them, and return
   * it. Only a float leaf can: a composed tensor's requirement follows from
   * its operands, and `detach()` makes a leaf of it.
   */
  setRequiresGrad(value = true): this {
    this.#check();
    if (this.#edge !== null) {
      throw new Error('only a leaf tensor can change whether it requires gradients; detach() it');
    }
    if (value && !isFloat(this.dtype)) {
      throw new TypeError(`only a float tensor can require gradients, not ${this.dtype}`);
    }
    this.#requiresGrad = value;
    return this;
  }

  /**
   * The gradient {@link backward} accumulated into this leaf, or `null`. It is
   * a lazy tensor like any other: realize it with the loss so both come from
   * one graph. The leaf owns it, so disposing the leaf disposes it, and it
   * outlives any `tidy` the backward pass ran in.
   */
  get grad(): Tensor | null {
    return this.#grad;
  }

  /**
   * Replace the gradient, disposing the one this leaf held. `null` clears
   * it, which is how an optimizer starts the next step. A new gradient must
   * match this tensor's shape, dtype, and device.
   */
  set grad(value: Tensor | null) {
    this.#check();
    if (value !== null) {
      value.#check();
      if (
        value.dtype !== this.dtype ||
        formatShape(value.shape) !== formatShape(this.shape) ||
        !sameDevice(value.device, this.device)
      ) {
        throw new TypeError(
          `a gradient for ${this.#describe()} must match it, not ${value.#describe()}`,
        );
      }
      scopes.keep(value);
    }
    if (this.#grad !== value) this.#grad?.dispose();
    this.#grad = value;
  }

  /**
   * Compose the gradient of this tensor with respect to every leaf it was
   * composed from that requires gradients, and add it to each leaf's
   * {@link grad}. Synchronous: nothing runs until the gradients are
   * realized, ideally together with this tensor in one `realize`.
   *
   * A one-element tensor is seeded with 1; any other needs `gradient`, its
   * cotangent. The record is consumed, so a second backward through the same
   * tensors throws unless the first passed `retainGraph`.
   */
  backward(gradient?: Tensor, options: BackwardOptions = {}): void {
    backward(this, gradient, options);
  }

  /**
   * A leaf sharing this tensor's value that does not require gradients and
   * records nothing, so gradients stop here. Realized, it shares storage
   * with this tensor; it launches nothing.
   */
  detach(): Tensor {
    return noGrad(() => compose('detach', [this]));
  }

  // -- Elementwise arithmetic. A number operand is a weak scalar: it adopts
  // this tensor's dtype rather than promoting it.

  /** `this + other`, broadcast. */
  add(other: Input): Tensor {
    return binary('add', this, other);
  }

  /** `this - other`, broadcast. */
  sub(other: Input): Tensor {
    return binary('sub', this, other);
  }

  /** `this * other`, broadcast. */
  mul(other: Input): Tensor {
    return binary('mul', this, other);
  }

  /** `this / other`, broadcast; two integral operands divide in `f32`. */
  div(other: Input): Tensor {
    return binary('div', this, other);
  }

  /** `this ** other`, broadcast, as C's `pow` defines it; integral operands compute in `f32`. */
  pow(other: Input): Tensor {
    return binary('pow', this, other);
  }

  /** The larger of each broadcast pair; NaN wins. */
  maximum(other: Input): Tensor {
    return binary('maximum', this, other);
  }

  /** The smaller of each broadcast pair; NaN wins. */
  minimum(other: Input): Tensor {
    return binary('minimum', this, other);
  }

  /** `-this`. */
  neg(): Tensor {
    return unary('neg', this);
  }

  /** `|this|`. */
  abs(): Tensor {
    return unary('abs', this);
  }

  /** `max(this, 0)`. */
  relu(): Tensor {
    return unary('relu', this);
  }

  /** `e ** this`; an integral input computes in `f32`, as do the other float functions. */
  exp(): Tensor {
    return unary('exp', this);
  }

  /** The natural logarithm. */
  log(): Tensor {
    return unary('log', this);
  }

  /** The square root. */
  sqrt(): Tensor {
    return unary('sqrt', this);
  }

  /** `1 / sqrt(this)`. */
  rsqrt(): Tensor {
    return unary('rsqrt', this);
  }

  /** The sine, in radians. */
  sin(): Tensor {
    return unary('sin', this);
  }

  /** The cosine, in radians. */
  cos(): Tensor {
    return unary('cos', this);
  }

  /** The hyperbolic tangent. */
  tanh(): Tensor {
    return unary('tanh', this);
  }

  /** Rounded down to an integer value, keeping a float dtype. */
  floor(): Tensor {
    return unary('floor', this);
  }

  /** Rounded up to an integer value, keeping a float dtype. */
  ceil(): Tensor {
    return unary('ceil', this);
  }

  /** Rounded to the nearest integer value, halves away from zero, keeping a float dtype. */
  round(): Tensor {
    return unary('round', this);
  }

  /** The logistic function `1 / (1 + e ** -this)`. */
  sigmoid(): Tensor {
    return unary('sigmoid', this);
  }

  /** `this * sigmoid(this)`. */
  silu(): Tensor {
    return unary('silu', this);
  }

  /** The error function. */
  erf(): Tensor {
    return unary('erf', this);
  }

  /** GELU, exactly: `this * (1 + erf(this / sqrt(2))) / 2`. */
  gelu(): Tensor {
    return unary('gelu', this);
  }

  /** GELU by its tanh approximation, as GPT-2 uses. */
  geluTanh(): Tensor {
    return unary('geluTanh', this);
  }

  // -- Comparison and logic, producing `bool`.

  /** Whether each broadcast pair is equal; NaN equals nothing. */
  eq(other: Input): Tensor {
    return compare('eq', this, other);
  }

  /** Whether each broadcast pair differs; NaN differs from everything. */
  ne(other: Input): Tensor {
    return compare('ne', this, other);
  }

  /** Whether each element is less than its pair. */
  lt(other: Input): Tensor {
    return compare('lt', this, other);
  }

  /** Whether each element is at most its pair. */
  le(other: Input): Tensor {
    return compare('le', this, other);
  }

  /** Whether each element is greater than its pair. */
  gt(other: Input): Tensor {
    return compare('gt', this, other);
  }

  /** Whether each element is at least its pair. */
  ge(other: Input): Tensor {
    return compare('ge', this, other);
  }

  /** Whether each element is zero. Any non-zero value, NaN included, is true. */
  logicalNot(): Tensor {
    return logical('logicalNot', this);
  }

  /** Whether both of each broadcast pair are true. */
  logicalAnd(other: Input): Tensor {
    return logical('logicalAnd', this, other);
  }

  /** Whether either of each broadcast pair is true. */
  logicalOr(other: Input): Tensor {
    return logical('logicalOr', this, other);
  }

  /** Whether exactly one of each broadcast pair is true. */
  logicalXor(other: Input): Tensor {
    return logical('logicalXor', this, other);
  }

  /**
   * This tensor where `condition` is true and `other` elsewhere, all three
   * broadcast together, as PyTorch's `x.where(condition, y)`.
   */
  where(condition: Tensor, other: Input): Tensor {
    return where(condition, this, other);
  }

  /**
   * This tensor converted to `dtype`. Floats round to nearest; a float to an
   * integer truncates toward zero and saturates, with NaN becoming 0; a wider
   * integer to a narrower one wraps; anything non-zero becomes `true`.
   */
  cast(dtype: DType): Tensor {
    return cast(this, dtype);
  }

  // -- Reductions. `axes` picks the axes, all of them by default; `keep`
  // keeps each reduced axis with size 1.

  /** The sum; `bool` counts in `i32`, other dtypes keep theirs and may overflow. */
  sum(options?: ReduceOptions): Tensor {
    return reduce('sum', this, options);
  }

  /** The mean; an integral input gives `f32`. */
  mean(options?: ReduceOptions): Tensor {
    return reduce('mean', this, options);
  }

  /** The product, keeping the dtype. */
  prod(options?: ReduceOptions): Tensor {
    return reduce('prod', this, options);
  }

  /** The largest element; NaN wins. The axes must not be empty. */
  max(options?: ReduceOptions): Tensor {
    return reduce('max', this, options);
  }

  /** The smallest element; NaN wins. The axes must not be empty. */
  min(options?: ReduceOptions): Tensor {
    return reduce('min', this, options);
  }

  /** Whether any element is true, as `bool`. */
  any(options?: ReduceOptions): Tensor {
    return reduce('any', this, options);
  }

  /** Whether every element is true, as `bool`. */
  all(options?: ReduceOptions): Tensor {
    return reduce('all', this, options);
  }

  /** The `i32` position of the first largest element (or first NaN), counted over the reduced axes in row-major order. */
  argmax(options?: ReduceOptions): Tensor {
    return reduce('argmax', this, options);
  }

  /** The `i32` position of the first smallest element (or first NaN), counted over the reduced axes in row-major order. */
  argmin(options?: ReduceOptions): Tensor {
    return reduce('argmin', this, options);
  }

  // -- Whole-line operations on a float tensor, keeping its shape and dtype.

  /** Softmax along `axis`, the last by default; each line sums to one. */
  softmax(axis = -1): Tensor {
    return softmax(this, axis);
  }

  /** Log-softmax along `axis`, the last by default, computed without forming the softmax. */
  logSoftmax(axis = -1): Tensor {
    return logSoftmax(this, axis);
  }

  /** Layer normalisation along `options.axis`: each line centred and scaled to unit variance. */
  layerNorm(options?: NormOptions): Tensor {
    return layerNorm(this, options);
  }

  /** RMS normalisation along `options.axis`: each line scaled to a unit root mean square. */
  rmsNorm(options?: NormOptions): Tensor {
    return rmsNorm(this, options);
  }

  // -- Movement. Views share storage once realized; nothing is copied.

  /** This tensor with its axes reordered so that result axis `i` is axis `order[i]`. A view. */
  permute(order: readonly number[]): Tensor {
    return permute(this, order);
  }

  /** This tensor with axes `a` and `b` swapped, the last two by default. A view. */
  transpose(a = -2, b = -1): Tensor {
    return transpose(this, a, b);
  }

  /**
   * Part of this tensor, one `{ start, end, step }` per axis as Python slices
   * them: negative bounds count from the end, out-of-range bounds clamp, and
   * a negative step walks backwards. Axes past the end of `specs`, or given
   * `null`, are kept whole. A view.
   */
  slice(specs: readonly (SliceSpec | null | undefined)[]): Tensor {
    return slice(this, specs);
  }

  /**
   * This tensor broadcast to `shape`: size-1 axes stretch, leading axes may
   * be added, and `-1` keeps a size. A view.
   */
  expand(shape: readonly number[]): Tensor {
    return expand(this, shape);
  }

  /**
   * This tensor's elements in `shape`, which may hold one `-1` for the size
   * the others leave. A view of contiguous storage, a copy otherwise.
   */
  reshape(shape: readonly number[]): Tensor {
    return reshape(this, shape);
  }

  /** Whole slices along `axis` at the `i32` positions `index` lists; the axis takes `index`'s shape. */
  indexSelect(axis: number, index: Tensor): Tensor {
    return indexSelect(this, axis, index);
  }

  /** One element per position of `index`, which has this shape except along `axis`. */
  gather(axis: number, index: Tensor): Tensor {
    return gather(this, axis, index);
  }

  /** This tensor with the slices of `src` added at the positions `index` lists along `axis`. */
  scatterAdd(axis: number, index: Tensor, src: Tensor): Tensor {
    return scatterAdd(this, axis, index, src);
  }

  /** This tensor with each element of `src` added at the position `index` gives it along `axis`. */
  scatterAddAt(axis: number, index: Tensor, src: Tensor): Tensor {
    return scatterAddAt(this, axis, index, src);
  }

  /**
   * The matrix product: the last two axes are the matrices and leading axes
   * broadcast; a 1-D operand is a row on the left or a column on the right.
   */
  matmul(other: Tensor): Tensor {
    return matmul(this, other);
  }

  /**
   * Free the device memory a realized tensor holds; further use of this
   * handle throws. Tensors already composed from this one can still be
   * realized if this one never was, since its description remains; once it
   * was realized and is disposed, they cannot. Disposing again does nothing.
   */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    if (!this.#owned) return;
    scopes.untrack(this);
    this.node.release();
    this.#grad?.dispose();
    this.#grad = null;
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
    const state = this.#disposed ? ', disposed' : this.realized ? ', realized' : '';
    return `Tensor(${formatShape(this.shape)} ${this.dtype}, ${formatDevice(this.device)}${state})`;
  }

  #check(): void {
    if (this.#disposed) {
      throw new Error(
        `tensor ${formatShape(this.shape)} ${this.dtype} was disposed and cannot be used`,
      );
    }
  }

  #describe(): string {
    return `${formatShape(this.shape)} ${this.dtype} on ${formatDevice(this.device)}`;
  }

  /** @internal Throw if this handle was disposed. */
  static check(tensor: Tensor): void {
    tensor.#check();
  }

  /** @internal A handle on `tensor`'s node that owns nothing, so it stays usable after `tensor` is disposed. */
  static borrow(tensor: Tensor): Tensor {
    return new Tensor(tensor.node, false);
  }

  /** @internal Whether `tensor` owns its node, so it could be given up with {@link surrender}. */
  static owns(tensor: Tensor): boolean {
    return tensor.#owned;
  }

  /**
   * @internal Give up `tensor`'s handle without freeing its value, so an
   * operation that consumes it can take its storage: the handle is disposed,
   * and the node consuming it owns the value from then on (see
   * `OpDef.consumes`). Throws for a borrowed handle, which has nothing to give.
   */
  static surrender(tensor: Tensor): void {
    tensor.#check();
    if (!tensor.#owned) throw new TypeError('a borrowed tensor handle cannot be donated');
    tensor.#disposed = true;
    scopes.untrack(tensor);
    tensor.#grad?.dispose();
    tensor.#grad = null;
  }

  /** @internal How `tensor` was composed from operands that require gradients, or `null` for a leaf. */
  static edge(tensor: Tensor): GradEdge | null {
    return tensor.#edge;
  }

  /**
   * @internal Whether a `dtype` result of `op` on `operands` must record how
   * it was made: gradients are being recorded, it is a float, and an operand
   * requires gradients. Throws when `op` has no gradient rule, so the mistake
   * surfaces where it was composed, before the result exists.
   */
  static recording(op: string, dtype: DType, operands: readonly (Tensor | number)[]): boolean {
    if (!isGradEnabled() || !isFloat(dtype)) return false;
    if (!operands.some((operand) => operand instanceof Tensor && operand.#requiresGrad)) {
      return false;
    }
    if (!gradRule(op)) {
      throw new TypeError(
        `${op} has no gradient; compose it inside noGrad() or from detach()ed operands`,
      );
    }
    return true;
  }

  /** @internal Record that `tensor` is `op` of `operands`, which {@link recording} approved. */
  static record(tensor: Tensor, op: string, operands: readonly (Tensor | number)[]): void {
    tensor.#edge = { op, attrs: tensor.node.attrs, inputs: operands, consumed: false };
    tensor.#requiresGrad = true;
  }

  /** @internal Add `gradient` to a leaf's {@link grad}; a disposed leaf takes nothing. */
  static accumulate(leaf: Tensor, gradient: Tensor): void {
    if (leaf.#disposed) return;
    scopes.keep(gradient);
    const previous = leaf.#grad;
    if (previous === null) {
      leaf.#grad = gradient;
      return;
    }
    const total = previous.add(gradient);
    scopes.keep(total);
    total.#retired.push(previous);
    leaf.#grad = total;
  }

  /** @internal Free the gradients `tensor` was accumulated onto, once it holds its own value. */
  static retire(tensor: Tensor): void {
    if (!tensor.node.realized) return;
    for (const previous of tensor.#retired) previous.dispose();
    tensor.#retired = [];
  }
}

/** How a tensor was composed, kept so its gradient can be composed later. */
export interface GradEdge {
  readonly op: string;
  readonly attrs: Attrs;
  /** The operands as composed; holding them is what keeps a recorded graph alive. */
  inputs: readonly (Tensor | number)[];
  /** Set once a backward pass that did not retain the graph has used it. */
  consumed: boolean;
}

/** Options for {@link Tensor.backward}. */
export interface BackwardOptions {
  /**
   * Keep the record so another backward pass can run through the same
   * tensors. Off by default: a pass consumes the record and lets the graph
   * behind it be collected.
   */
  retainGraph?: boolean;
}

const scopes = new DisposalScopes<Tensor>((value): value is Tensor => value instanceof Tensor);

/**
 * Run `fn`, disposing every tensor composed inside it except those reachable
 * from its result and those passed to {@link keep}. Surviving tensors pass to
 * the enclosing `tidy`. If `fn` throws, everything it composed is disposed.
 *
 * Disposing frees what a realized tensor holds. An unrealized one holds
 * nothing, and its description stays usable by the survivors composed from it.
 */
export function tidy<R>(fn: () => R): R {
  return scopes.run(fn);
}

/** Exempt `tensor` from every open {@link tidy}; disposing it becomes the caller's job. */
export function keep<T extends Tensor>(tensor: T): T {
  return scopes.keep(tensor);
}

/**
 * Compute every given tensor that is not yet realized, as one graph: shared
 * work runs once, and results only an intermediate needs are freed as soon as
 * they are used. Resolves once the work is on the device and every error the
 * device can detect at submission has been reported; a failure realizes
 * none of them.
 */
export async function realize(...tensors: Tensor[]): Promise<void> {
  tensors.forEach(Tensor.check);
  execute(tensors.map((tensor) => tensor.node));
  tensors.forEach(Tensor.retire);
}

/**
 * Compose the operation `op` on `operands`. Every tensor operand must be live
 * and on one device; the operation's `infer` then checks the rest and decides
 * the result's shape and dtype.
 */
export function compose(
  op: string,
  operands: readonly (Tensor | number)[],
  attrs: Attrs = {},
): Tensor {
  const def = opDef(op);
  let first: Tensor | null = null;
  for (const operand of operands) {
    if (operand instanceof Tensor) {
      Tensor.check(operand);
      first ??= operand;
      if (!sameDevice(operand.device, first.device)) {
        throw new Error(
          `${op} operands are on ${formatDevice(first.device)} and ${formatDevice(operand.device)}; move one first`,
        );
      }
    } else if (typeof operand !== 'number') {
      throw new TypeError(`${op} takes tensors and numbers, not ${typeof operand}`);
    }
  }
  if (!first) throw new TypeError(`${op} needs at least one tensor operand`);
  const metas = operands.map((operand): Meta | number =>
    operand instanceof Tensor ? { shape: operand.shape, dtype: operand.dtype } : operand,
  );
  const inferred = def.infer(metas, attrs, first.backend);
  const graphOperands = operands.map(
    (operand): Operand => (operand instanceof Tensor ? operand.node : operand),
  );
  const recording = Tensor.recording(op, inferred.dtype, operands);
  const tensor = new Tensor(
    new Node(op, graphOperands, { ...inferred, attrs: inferred.attrs ?? attrs }, first.backend),
  );
  if (recording) Tensor.record(tensor, op, operands);
  return tensor;
}

/**
 * Compose a leaf: a value made on `backend` from nothing but `attrs` and,
 * for an upload, host bytes. `op` must be registered, and its `run` makes
 * the value; its `infer` is never called, since a leaf has no operands.
 */
export function leaf(
  op: string,
  backend: DeviceBackend,
  shape: readonly number[],
  dtype: DType,
  attrs: Attrs,
  payload: Uint8Array | null = null,
): Tensor {
  opDef(op);
  const checked = checkShape(shape);
  requireDType(backend, dtype);
  return new Tensor(new Node(op, [], { shape: checked, dtype, attrs }, backend, payload));
}

defineOp('upload', {
  infer: () => {
    throw new TypeError('upload is a creation operation; use fromBytes or fromValues');
  },
  run: (node) => uploadBytes(node.backend, node.payload!, node.shape, node.dtype),
});

defineOp('full', {
  infer: () => {
    throw new TypeError('full is a creation operation; use full()');
  },
  run: (node) => fillArray(node.backend, node.shape, node.attrs.value as number, node.dtype),
});

/**
 * A tensor on `backend` holding `bytes`, which must be the dtype's storage
 * form, row-major. The bytes are copied now, so the caller may reuse them.
 */
export function fromBytes(
  backend: DeviceBackend,
  bytes: Uint8Array,
  shape: readonly number[],
  dtype: DType,
): Tensor {
  const checked = checkShape(shape);
  const expected = numel(checked) * dtypeInfo(dtype).bytes;
  if (bytes.byteLength !== expected) {
    throw new RangeError(
      `${bytes.byteLength} bytes do not fill ${formatShape(checked)} ${dtype}, which takes ${expected}`,
    );
  }
  return leaf('upload', backend, checked, dtype, {}, bytes.slice());
}

/** A tensor on `backend` holding `values` in row-major order, each checked to fit `dtype`. */
export function fromValues(
  backend: DeviceBackend,
  values: ArrayLike<HostValue>,
  shape: readonly number[],
  dtype: DType,
): Tensor {
  const checked = checkShape(shape);
  if (values.length !== numel(checked)) {
    throw new RangeError(`${values.length} values do not fill ${formatShape(checked)}`);
  }
  return leaf('upload', backend, checked, dtype, {}, encode(dtype, values));
}

/** A tensor on `backend` of `shape` with every element `value`. */
export function full(
  backend: DeviceBackend,
  shape: readonly number[],
  value: number,
  dtype: DType,
): Tensor {
  checkScalar(dtype, value);
  return leaf('full', backend, shape, dtype, { value });
}

defineOp('detach', {
  infer(operands) {
    const [x] = operands;
    if (operands.length !== 1 || x === undefined || typeof x === 'number') {
      throw new TypeError('detach takes one tensor');
    }
    return { shape: x.shape, dtype: x.dtype };
  },
  run: (_, operands) => {
    const x = operands[0] as DeviceArray;
    const { shape, strides, offset } = x.describe();
    return x.view({ shape, strides, offset });
  },
});

/** The read-only graph view of the value `tensor` names. Throws if `tensor` was disposed. */
export function nodeOf(tensor: Tensor): GraphNode {
  if (!(tensor instanceof Tensor)) throw new TypeError('nodeOf takes a tensor');
  Tensor.check(tensor);
  return viewNode(tensor.node);
}

/**
 * The plan realizing `tensors` would run now, without running it. Throws if
 * a tensor was disposed, or needs a value that was disposed after it was
 * realized, as realizing would.
 */
export function planOf(...tensors: Tensor[]): GraphPlan {
  for (const tensor of tensors) {
    if (!(tensor instanceof Tensor)) throw new TypeError('planOf takes tensors');
    Tensor.check(tensor);
  }
  return new GraphPlan(new Plan(tensors.map((tensor) => tensor.node)));
}
