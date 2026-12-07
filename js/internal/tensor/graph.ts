/**
 * internal:tensor/graph — the lazy graph tensors compose, and the operations
 * that may appear in it.
 *
 * Every tensor is a {@link Node}: an operation, its operands, its attributes,
 * and the shape and dtype it will have. Composing one runs nothing on a
 * device and holds no device memory; it only checks and records. Realizing
 * runs every node a target needs, in dependency order, and the targets then
 * keep their device arrays and let go of their operands, so the graph behind
 * them can be collected.
 *
 * Each operation is defined once, by name, as an {@link OpDef} with two
 * halves: `infer` checks operands and attributes and decides the result's
 * shape and dtype when the tensor is composed, so a programmer error throws
 * at the call that made it; `run` produces the result from realized operands
 * when the tensor is realized. Composition, scheduling, and execution are
 * therefore generic, and an operation family is one registration.
 *
 * What one realization runs is a {@link Plan}, whose hash identifies its
 * structure: operations, attributes, shapes, dtypes, devices, and how values
 * flow between them, but not which values they are. Two steps of a training
 * loop that do the same work on new inputs hash equal, which is what lets a
 * backend reuse whatever it prepared for the first.
 *
 * @internal
 */
import type { DeviceArray } from 'internal:tensor/array';
import { formatDevice, type DeviceBackend } from 'internal:tensor/backend';
import type { DType } from 'internal:tensor/dtype';
import { formatShape } from 'internal:tensor/shape';
import { Fnv64 } from 'internal:hash/fnv64';
import { canonicalText } from 'internal:value/canonical';

/** An operand: another node, or a weak scalar. */
export type Operand = Node | number;

/** An operation's attributes: plain data, as `internal:value/canonical` defines it. */
export type Attrs = Readonly<Record<string, unknown>>;

/** What `infer` sees of a tensor operand before anything has run. */
export interface Meta {
  readonly shape: readonly number[];
  readonly dtype: DType;
}

/** What `infer` decides. */
export interface Inferred {
  readonly shape: readonly number[];
  readonly dtype: DType;
  /** The attributes to record, when `infer` normalizes or extends those it was given. */
  readonly attrs?: Attrs;
}

/** The two halves of an operation. */
export interface OpDef {
  /**
   * Check `operands` and `attrs` for an operation on `backend` and decide the
   * result's shape and dtype. Throws on a programmer error.
   */
  infer(operands: readonly (Meta | number)[], attrs: Attrs, backend: DeviceBackend): Inferred;
  /** Produce `node`'s result from its realized `operands`, in operand order. */
  run(node: Node, operands: readonly (DeviceArray | number)[]): DeviceArray;
}

const registry = new Map<string, OpDef>();

/** Register `def` as the operation `name`, which must not already exist. */
export function defineOp(name: string, def: OpDef): void {
  if (registry.has(name)) throw new Error(`tensor operation '${name}' is already defined`);
  registry.set(name, def);
}

/** The names of every registered operation, in registration order. */
export function opNames(): string[] {
  return [...registry.keys()];
}

/** The definition of the operation `name`. */
export function opDef(name: string): OpDef {
  const def = registry.get(name);
  if (!def) throw new TypeError(`unknown tensor operation '${name}'`);
  return def;
}

let nextId = 0;

/** One value in the graph: an operation applied to operands, or a realized leaf. */
export class Node {
  /** Unique within the Realm; names the value in plans and errors. */
  readonly id: number = nextId++;
  readonly op: string;
  readonly attrs: Attrs;
  /** {@link attrs} as canonical text, which also proves them plain data. */
  readonly attrText: string;
  readonly shape: readonly number[];
  readonly dtype: DType;
  readonly backend: DeviceBackend;
  #operands: readonly Operand[];
  #payload: Uint8Array | null;
  #array: DeviceArray | null = null;
  #released = false;

  constructor(
    op: string,
    operands: readonly Operand[],
    inferred: Inferred & { readonly attrs: Attrs },
    backend: DeviceBackend,
    payload: Uint8Array | null = null,
  ) {
    this.op = op;
    this.#operands = Object.freeze([...operands]);
    this.attrText = canonicalText(inferred.attrs);
    this.attrs = Object.freeze(structuredClone(inferred.attrs));
    this.shape = Object.freeze([...inferred.shape]);
    this.dtype = inferred.dtype;
    this.backend = backend;
    this.#payload = payload;
  }

  /** The operands still needed to realize this node; none once it is realized. */
  get operands(): readonly Operand[] {
    return this.#operands;
  }

  /** Host bytes a leaf uploads when realized, until it is. */
  get payload(): Uint8Array | null {
    return this.#payload;
  }

  /** The realized result, or null before realization and after release. */
  get array(): DeviceArray | null {
    return this.#array;
  }

  /** Whether this node holds its realized result. */
  get realized(): boolean {
    return this.#array !== null;
  }

  /** Whether this node's realized result was released, so it can never be computed again. */
  get released(): boolean {
    return this.#released;
  }

  /** Keep `array` as this node's value and let go of what produced it. */
  settle(array: DeviceArray): void {
    if (this.#array || this.#released)
      throw new Error(`tensor value ${this.id} was already realized`);
    this.#array = array;
    this.#operands = Object.freeze([]);
    this.#payload = null;
  }

  /** Free the realized result. Nodes composed from this one can no longer be realized. */
  release(): void {
    if (!this.#array) return;
    this.#array.dispose();
    this.#array = null;
    this.#released = true;
  }

  describe(): string {
    return `${this.op} ${formatShape(this.shape)} ${this.dtype}`;
  }
}

/**
 * Every unrealized node `targets` need, each after its operands, each once.
 *
 * The walk is iterative, so a long chain of operations cannot overflow the
 * stack. A released node is an error: its value is gone and the operands
 * that made it were dropped when it was realized.
 */
export function schedule(targets: readonly Node[]): Node[] {
  const order: Node[] = [];
  const done = new Set<Node>();
  const stack: { node: Node; next: number }[] = [];
  const visit = (node: Node) => {
    if (node.realized || done.has(node)) return;
    if (node.released) {
      throw new Error(
        `a tensor needed here (${node.describe()}) was disposed after it was realized`,
      );
    }
    done.add(node);
    stack.push({ node, next: 0 });
  };
  for (const target of targets) {
    visit(target);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1]!;
      const operands = frame.node.operands;
      if (frame.next < operands.length) {
        const operand = operands[frame.next++]!;
        if (operand instanceof Node) visit(operand);
        continue;
      }
      stack.pop();
      order.push(frame.node);
    }
  }
  return order;
}

/** The work realizing some targets takes. */
export class Plan {
  /** Every node to run, each after its operands. */
  readonly nodes: readonly Node[];
  /** The targets, each once. */
  readonly targets: readonly Node[];
  // Realizing drops a target's operands, so the hash reads them from here.
  #operands: readonly (readonly Operand[])[];

  /** Schedule `targets`; throws as {@link schedule} does. */
  constructor(targets: readonly Node[]) {
    this.targets = Object.freeze([...new Set(targets)]);
    this.nodes = Object.freeze(schedule(this.targets));
    this.#operands = this.nodes.map((node) => node.operands);
  }

  /**
   * A 64-bit hash of the plan's structure. Each node folds in its operation,
   * attributes, device, shape, and dtype, and each operand as the position
   * of the node in this plan that produces it, an already realized value of
   * some shape and dtype from outside it, or a scalar. Which targets are
   * kept is folded in last. Values and their ids never are, so plans doing
   * the same work on different inputs hash equal. It is computed on each read.
   */
  get hash(): bigint {
    const position = new Map<Node, number>();
    const fold = new Fnv64();
    const value = (node: Node) =>
      position.has(node) ? `@${position.get(node)}` : `x${node.dtype}${formatShape(node.shape)}`;
    this.nodes.forEach((node, index) => {
      position.set(node, index);
      fold.text(node.op).text(node.attrText).text(formatDevice(node.backend.device));
      fold.text(`${node.dtype}${formatShape(node.shape)}`);
      const operands = this.#operands[index]!;
      const references = operands.map((operand) =>
        operand instanceof Node ? value(operand) : `s${canonicalText(operand)}`,
      );
      fold.text(references.join(','));
    });
    fold.text(this.targets.map(value).join(','));
    return fold.value;
  }
}

/**
 * Realize `targets`: run every node they need, then keep the targets'
 * results. Results nothing else needs are freed as soon as their last
 * consumer has run. If any operation throws, everything this call produced
 * is freed and no target is realized. Returns the plan it ran.
 */
export function execute(targets: readonly Node[]): Plan {
  const plan = new Plan(targets);
  const order = plan.nodes;
  if (order.length === 0) return plan;
  const wanted = new Set(targets);
  const uses = new Map<Node, number>();
  for (const node of order) {
    for (const operand of node.operands) {
      if (operand instanceof Node) uses.set(operand, (uses.get(operand) ?? 0) + 1);
    }
  }
  const results = new Map<Node, DeviceArray>();
  try {
    for (const node of order) {
      const operands = node.operands.map((operand) =>
        operand instanceof Node ? (operand.array ?? results.get(operand)!) : operand,
      );
      const array = opDef(node.op).run(node, operands);
      results.set(node, array);
      checkResult(node, array);
      for (const operand of node.operands) {
        if (!(operand instanceof Node) || !results.has(operand)) continue;
        const left = uses.get(operand)! - 1;
        uses.set(operand, left);
        if (left === 0 && !wanted.has(operand)) {
          results.get(operand)!.dispose();
          results.delete(operand);
        }
      }
    }
  } catch (error) {
    for (const array of results.values()) array.dispose();
    throw error;
  }
  // Every intermediate was freed after its last consumer, so only targets remain.
  for (const [node, array] of results) node.settle(array);
  return plan;
}

/** Throw if `array` is not the shape and dtype `node` was inferred to have. */
function checkResult(node: Node, array: DeviceArray): void {
  if (
    array.dtype !== node.dtype ||
    array.shape.length !== node.shape.length ||
    array.shape.some((size, axis) => size !== node.shape[axis])
  ) {
    throw new Error(
      `${node.op} produced ${formatShape(array.shape)} ${array.dtype}, but was inferred to produce ${formatShape(node.shape)} ${node.dtype}`,
    );
  }
}
