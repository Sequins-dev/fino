/**
 * fino:tensor/graph — read-only views of the lazy graph tensors compose, and
 * of the plans that realize it. **Experimental.**
 *
 * A `fino:tensor` tensor describes a value rather than holding one: it is a
 * node in a graph whose operands are other nodes and weak scalars. That
 * graph *is* the recording; there is no separate tape. This module lets a
 * graph consumer (a visualiser, an exporter, an accelerator lowering, a
 * tool that caches work per plan) read it without being able to change or
 * run it.
 *
 * ## Experimental
 *
 * Shares `fino:tensor/backend`'s stability gate: it stops being
 * experimental only when two in-tree backends and one out-of-tree backend
 * pass `fino:tensor/conformance`. Adding an operation name is additive.
 *
 * ## Nodes
 *
 * {@link nodeOf} gives a tensor's {@link GraphNode}. Every node has the same
 * stable fields: `op`, naming a registered operation ({@link opNames});
 * `operands`, other nodes or numbers; `attrs`, frozen plain data; the
 * output `shape` and `dtype`; and its `device`. A realized node keeps its
 * value and lets go of its operands, so `operands` is empty once
 * `realized` is true, and the graph behind it can be collected.
 *
 * ## Plans
 *
 * {@link planOf} gives the {@link GraphPlan} that realizing some tensors
 * would run right now, without running it: every unrealized node they need,
 * each after its operands, and the targets themselves. Its `hash` is a
 * 64-bit FNV-1a hash of the plan's structure (each node's operation,
 * attributes, device, shape, and dtype, and each operand as the position
 * of the node producing it, an outside value's shape and dtype, or a
 * scalar; then which nodes are targets). Values are never hashed, so two
 * steps of a training loop doing the same work on new inputs hash equal,
 * which is what lets a backend or tool reuse whatever it prepared for the
 * first.
 *
 * ## What it does not do
 *
 * There is no way to build or edit a graph here: operations are composed
 * through `fino:tensor`, and new operations cannot be registered from
 * outside. The contract's `partition` (placing a graph's regions on
 * several devices) is not implemented yet, since one realization runs on
 * the devices its tensors already name.
 *
 * ## Example
 *
 * ```ts no_run
 * import { tensor } from 'fino:tensor';
 * import { nodeOf, planOf } from 'fino:tensor/graph';
 *
 * const step = (x: number[]) => tensor(x).mul(2).add(1).sum();
 * const a = step([1, 2, 3]);
 * const b = step([4, 5, 6]);
 * console.log(nodeOf(a).op); // 'sum'
 * console.log(planOf(a).nodes.map((node) => node.op)); // ['upload', 'mul', 'add', 'sum']
 * console.log(planOf(a).hash === planOf(b).hash); // true: same work, new inputs
 * ```
 */
export { GraphNode, GraphPlan, opNames } from 'internal:tensor/graph';
export type { Attrs } from 'internal:tensor/graph';
export { nodeOf, planOf } from 'internal:tensor/tensor';
