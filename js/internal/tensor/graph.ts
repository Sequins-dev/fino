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
 * Realizing groups what it runs first: on a backend with
 * {@link DeviceBackend.fusion}, a chain or tree of elementwise operations
 * whose interior values nothing else reads runs as one fused program, which
 * stores exactly what running them one at a time would.
 *
 * What one realization runs is a {@link Plan}, whose hash identifies its
 * structure: operations, attributes, shapes, dtypes, devices, and how values
 * flow between them, but not which values they are. Two steps of a training
 * loop that do the same work on new inputs hash equal, which is what lets a
 * backend reuse whatever it prepared for the first.
 *
 * @internal
 */
import { produce, type DeviceArray } from 'internal:tensor/array';
import {
  formatDevice,
  type Device,
  type DeviceBackend,
  type FusedArg,
  type FusedProgram,
  type FusedStep,
} from 'internal:tensor/backend';
import type { DType } from 'internal:tensor/dtype';
import { groupRegions, type Region } from 'internal:tensor/fusion';
import { broadcastStrides, formatShape } from 'internal:tensor/shape';
import { Fnv1a64 } from 'fino:bytes/checksum';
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

/** What the executor grants one run of an operation. */
export interface RunContext {
  /**
   * Whether the operand named by {@link OpDef.consumes} may be overwritten:
   * nothing else can observe its storage, and its elements fill that
   * storage one to one ({@link DeviceArray.dense}), so the result may reuse
   * it as a fresh contiguous array.
   */
  readonly inPlace: boolean;
}

/** The two halves of an operation. */
export interface OpDef {
  /**
   * Check `operands` and `attrs` for an operation on `backend` and decide the
   * result's shape and dtype. Throws on a programmer error.
   */
  infer(operands: readonly (Meta | number)[], attrs: Attrs, backend: DeviceBackend): Inferred;
  /** Produce `node`'s result from its realized `operands`, in operand order. */
  run(node: Node, operands: readonly (DeviceArray | number)[], context: RunContext): DeviceArray;
  /**
   * The index of an operand this node consumes, or null. The node owns a
   * consumed operand that was realized before it: realizing the node releases
   * it once the plan has run or failed, and releasing the node unrealized
   * releases it too. {@link RunContext.inPlace} tells `run` when it may
   * write into the operand's storage instead of copying: the operand has no
   * other consumer in the plan, is not a target, holds the only reference to
   * its storage, and is dense.
   */
  consumes?(node: Node): number | null;
  /**
   * `node` as a step of a fused elementwise program, its operation and the
   * dtype it computes in, or null where it cannot be one.
   */
  fuse?(node: Node): Pick<FusedStep, 'op' | 'compute'> | null;
}

const registry = new Map<string, OpDef>();
const IN_PLACE: RunContext = Object.freeze({ inPlace: true });
const NOT_IN_PLACE: RunContext = Object.freeze({ inPlace: false });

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

/** `value` with every object and array reachable from it frozen. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) {
      deepFreeze((value as Record<PropertyKey, unknown>)[key]);
    }
  }
  return value;
}

/**
 * A frozen copy of attributes already proven plain data. Most operations
 * carry a few numbers or strings, which a shallow copy captures without the
 * cost of a structured clone on every node.
 */
function copyAttrs(attrs: Attrs): Attrs {
  let flat = true;
  for (const key in attrs) {
    const value = attrs[key];
    if (value !== null && typeof value === 'object') {
      flat = false;
      break;
    }
  }
  return flat ? Object.freeze({ ...attrs }) : deepFreeze(structuredClone(attrs));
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
    // Frozen all the way down: attributes decide what `run` computes and
    // what the plan hash says, and graph views hand them out.
    this.attrs = copyAttrs(inferred.attrs);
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

  /**
   * Free the realized result. Nodes composed from this one can no longer be
   * realized. An unrealized node frees nothing of its own, but releases the
   * value it consumes, which only it could still have used, following a
   * chain of unrealized consumers without recursing.
   */
  release(): void {
    if (!this.#array) {
      let operand = consumedOperand(this);
      while (operand !== null && !operand.#array) operand = consumedOperand(operand);
      operand?.release();
      return;
    }
    this.#array.dispose();
    this.#array = null;
    this.#released = true;
  }

  describe(): string {
    return `${this.op} ${formatShape(this.shape)} ${this.dtype}`;
  }
}

/** The operand node `node` consumes, as {@link OpDef.consumes} names it, or null. */
function consumedOperand(node: Node): Node | null {
  const index = opDef(node.op).consumes?.(node) ?? null;
  const operand = index === null ? undefined : node.operands[index];
  return operand instanceof Node ? operand : null;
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
    const fold = new Fnv1a64();
    const value = (node: Node) =>
      position.has(node) ? `@${position.get(node)}` : `x${node.dtype}${formatShape(node.shape)}`;
    this.nodes.forEach((node, index) => {
      position.set(node, index);
      fold
        .updateText(node.op)
        .updateText(node.attrText)
        .updateText(formatDevice(node.backend.device));
      fold.updateText(`${node.dtype}${formatShape(node.shape)}`);
      const operands = this.#operands[index]!;
      const references = operands.map((operand) =>
        operand instanceof Node ? value(operand) : `s${canonicalText(operand)}`,
      );
      fold.updateText(references.join(','));
    });
    fold.updateText(this.targets.map(value).join(','));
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
  const valueOf = (operand: Operand) =>
    operand instanceof Node ? (operand.array ?? results.get(operand)!) : operand;
  // Values realized before this plan that a node consumes. The plan owns
  // them now, so they are released once it has run, or failed.
  const consumed = new Set<Node>();
  for (const node of order) {
    const operand = consumedOperand(node);
    if (operand?.realized && !wanted.has(operand)) consumed.add(operand);
  }
  const contextFor = (node: Node): RunContext => {
    const operand = consumedOperand(node);
    if (operand === null || uses.get(operand) !== 1 || wanted.has(operand)) return NOT_IN_PLACE;
    const array = valueOf(operand) as DeviceArray;
    return array.exclusive && array.dense ? IN_PLACE : NOT_IN_PLACE;
  };
  const batched: DeviceBackend[] = [];
  for (const node of order) {
    const backend = node.backend;
    if (backend.beginBatch && !batched.includes(backend)) {
      batched.push(backend);
      backend.beginBatch(backend.defaultStream);
    }
  }
  try {
    for (const region of fuse(order, wanted)) {
      const node = region.root;
      const array =
        region.members.length === 1
          ? opDef(node.op).run(node, node.operands.map(valueOf), contextFor(node))
          : runFused(region, valueOf);
      results.set(node, array);
      checkResult(node, array);
      for (const member of region.members) {
        for (const operand of member.operands) {
          if (!(operand instanceof Node) || !results.has(operand)) continue;
          const left = uses.get(operand)! - 1;
          uses.set(operand, left);
          if (left === 0 && !wanted.has(operand)) {
            results.get(operand)!.dispose();
            results.delete(operand);
          }
        }
      }
    }
    // Every intermediate was freed after its last consumer, so only targets remain.
    for (const [node, array] of results) node.settle(array);
    for (const node of consumed) node.release();
  } catch (error) {
    for (const array of results.values()) array.dispose();
    // A consumed value may already have been written in place, and nothing
    // else may read it, so a failed plan releases it as a successful one does.
    for (const node of consumed) node.release();
    throw error;
  } finally {
    for (const backend of batched) backend.endBatch?.(backend.defaultStream);
  }
  return plan;
}

/**
 * `order` grouped for its backends: each elementwise node read only by an
 * elementwise consumer of its shape on the same fusing backend joins that
 * consumer, while the backend accepts the program the region makes.
 */
function fuse(order: readonly Node[], wanted: ReadonlySet<Node>): Region<Node>[] {
  const step = (node: Node) => (node.backend.fusion ? (opDef(node.op).fuse?.(node) ?? null) : null);
  return groupRegions(order, {
    operands: (node) => node.operands,
    kept: (node) => wanted.has(node),
    joins: (producer, consumer) =>
      producer.backend === consumer.backend &&
      String(producer.shape) === String(consumer.shape) &&
      step(producer) !== null &&
      step(consumer) !== null,
    accepts: (root, members) => {
      const { program, inputs } = fusedProgram(members, step);
      return root.backend.fusion!.accepts(
        program,
        inputs.map((input) => input.dtype),
      );
    },
  });
}

/** The program a region runs, and the outside values it reads, in input order. */
function fusedProgram(
  members: readonly Node[],
  step: (node: Node) => Pick<FusedStep, 'op' | 'compute'> | null,
): { program: FusedProgram; inputs: Node[] } {
  const index = new Map<Node, number>();
  const inputs: Node[] = [];
  const steps = members.map((member, at): FusedStep => {
    index.set(member, at);
    const args = member.operands.map((operand): FusedArg => {
      if (!(operand instanceof Node)) return { scalar: operand };
      const earlier = index.get(operand);
      if (earlier !== undefined) return { step: earlier };
      let input = inputs.indexOf(operand);
      if (input < 0) input = inputs.push(operand) - 1;
      return { input };
    });
    return { ...step(member)!, args, dtype: member.dtype };
  });
  return { program: { steps }, inputs };
}

/** Run a fused region on its root's backend, reading outside values through `valueOf`. */
function runFused(region: Region<Node>, valueOf: (operand: Operand) => DeviceArray | number) {
  const { root } = region;
  const { program, inputs } = fusedProgram(region.members, (node) => opDef(node.op).fuse!(node));
  const descs = inputs.map((input) => {
    const desc = (valueOf(input) as DeviceArray).describe();
    return {
      ...desc,
      shape: root.shape,
      strides: broadcastStrides(desc.shape, desc.strides, root.shape),
    };
  });
  return produce(root.backend, root.shape, root.dtype, (out) =>
    root.backend.fusion!.run(program, descs, out.describe(), root.backend.defaultStream),
  );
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

/**
 * A read-only view of one graph {@link Node}, for graph consumers: what a
 * tensor will compute, never a way to change or run it. Views are cached,
 * so the same node always gives the same view.
 */
export class GraphNode {
  #node: Node;

  /** @internal Use {@link viewNode}. */
  constructor(node: Node) {
    this.#node = node;
  }

  /** Unique within the Realm; names the value in plans and errors. */
  get id(): number {
    return this.#node.id;
  }

  /** The registered operation, as {@link opNames} lists it. */
  get op(): string {
    return this.#node.op;
  }

  /** The operation's attributes: plain data, frozen at every depth. */
  get attrs(): Attrs {
    return this.#node.attrs;
  }

  /** The shape the result has. */
  get shape(): readonly number[] {
    return this.#node.shape;
  }

  /** The dtype the result has. */
  get dtype(): DType {
    return this.#node.dtype;
  }

  /** The device the result lives on. */
  get device(): Device {
    return this.#node.backend.device;
  }

  /**
   * The operands still needed to compute this node: other nodes and weak
   * scalars, in order. Empty for a leaf, and once the node is realized,
   * since a realized node lets go of what made it.
   */
  get operands(): readonly (GraphNode | number)[] {
    return this.#node.operands.map((operand) =>
      operand instanceof Node ? viewNode(operand) : operand,
    );
  }

  /** Whether the node holds its realized value. */
  get realized(): boolean {
    return this.#node.realized;
  }

  /** Whether the node's realized value was freed, so it can never be computed again. */
  get released(): boolean {
    return this.#node.released;
  }

  /** The node as `GraphNode(id: op shape dtype)`, for logs. */
  toString(): string {
    return `GraphNode(${this.#node.id}: ${this.#node.describe()})`;
  }
}

const views = new WeakMap<Node, GraphNode>();

/** The {@link GraphNode} view of `node`. */
export function viewNode(node: Node): GraphNode {
  let view = views.get(node);
  if (!view) views.set(node, (view = new GraphNode(node)));
  return view;
}

/**
 * A read-only view of a {@link Plan}: the nodes one realization of some
 * targets would run, in the order it would run them, and the structural
 * hash of that work. Making one runs nothing.
 */
export class GraphPlan {
  #plan: Plan;

  /** @internal Use `planOf` in `fino:tensor/graph`. */
  constructor(plan: Plan) {
    this.#plan = plan;
  }

  /** Every unrealized node the targets need, each after its operands, each once. */
  get nodes(): readonly GraphNode[] {
    return this.#plan.nodes.map(viewNode);
  }

  /** The targets, each once, in the order given. */
  get targets(): readonly GraphNode[] {
    return this.#plan.targets.map(viewNode);
  }

  /**
   * A 64-bit FNV-1a hash of the plan's structure: operations, attributes,
   * devices, shapes, dtypes, how values flow between nodes, and which nodes
   * are targets, but never which values. Two steps of a loop doing the same
   * work on new inputs hash equal.
   */
  get hash(): bigint {
    return this.#plan.hash;
  }
}
