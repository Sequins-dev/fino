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
import { checkScalar, dtypeInfo, type DType, type HostArray } from 'internal:tensor/dtype';
import { checkShape, formatShape, numel } from 'internal:tensor/shape';
import {
  formatDevice,
  requireDType,
  sameDevice,
  type Device,
  type DeviceBackend,
} from 'internal:tensor/backend';
import {
  Node,
  defineOp,
  execute,
  opDef,
  type Attrs,
  type Meta,
  type Operand,
} from 'internal:tensor/graph';
import { fromBytes as uploadBytes, full as fillArray } from 'internal:tensor/array';
import { DisposalScopes } from 'internal:tensor/scope';

/** A lazily computed array of one dtype in a logical shape, on one device. */
export class Tensor {
  /** The graph node this tensor names. */
  readonly node: Node;
  #disposed = false;

  /** Name `node`. Use the creation functions and operations rather than this. */
  constructor(node: Node) {
    this.node = node;
    scopes.track(this);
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

  /**
   * Free the device memory a realized tensor holds; further use of this
   * handle throws. Tensors already composed from this one can still be
   * realized if this one never was, since its description remains; once it
   * was realized and is disposed, they cannot. Disposing again does nothing.
   */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    scopes.untrack(this);
    this.node.release();
  }

  [Symbol.dispose](): void {
    this.dispose();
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

  /** @internal Throw if this handle was disposed. */
  static check(tensor: Tensor): void {
    tensor.#check();
  }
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
  return new Tensor(
    new Node(op, graphOperands, { ...inferred, attrs: inferred.attrs ?? attrs }, first.backend),
  );
}

/** A leaf: a value made on `backend` from nothing but attributes and host bytes. */
function leaf(
  op: string,
  backend: DeviceBackend,
  shape: readonly number[],
  dtype: DType,
  attrs: Attrs,
  payload: Uint8Array | null = null,
): Tensor {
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
