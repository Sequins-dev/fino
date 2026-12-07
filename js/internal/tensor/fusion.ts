/**
 * internal:tensor/fusion — grouping a schedule into regions that run as one.
 *
 * {@link groupRegions} walks a dependency-ordered schedule and folds each
 * node that only one consumer reads into that consumer's region, so a chain
 * or tree of operations becomes one unit whose interior values never need
 * memory of their own. Which nodes may join and whether a grown region is
 * still runnable are the caller's questions; this module knows only graphs.
 *
 * @internal
 */

/** How {@link groupRegions} sees a graph. */
export interface RegionGraph<N> {
  /** `node`'s operands; anything not in the schedule is an outside value. */
  operands(node: N): readonly unknown[];
  /** Whether `node`'s value must survive the schedule, so it cannot be interior. */
  kept(node: N): boolean;
  /** Whether `producer` may be computed inside `consumer`'s region. */
  joins(producer: N, consumer: N): boolean;
  /** Whether a region rooted at `root` with `members` (root last, in order) can run. */
  accepts(root: N, members: readonly N[]): boolean;
}

/** Nodes run as one: `members` in schedule order, ending with `root`, whose value it produces. */
export interface Region<N> {
  readonly root: N;
  readonly members: readonly N[];
}

/**
 * The regions `order` runs as, each in the place of its root. A node joins
 * its consumer's region when the consumer is its only reader in `order`
 * (reading it any number of times), it is not kept, `joins` allows it, and
 * the grown region is accepted; otherwise it stays the root of its own.
 * Operands are tried in order, so the result is deterministic.
 */
export function groupRegions<N>(order: readonly N[], graph: RegionGraph<N>): Region<N>[] {
  const position = new Map<N, number>();
  order.forEach((node, index) => position.set(node, index));
  const readers = new Map<N, Set<N>>();
  for (const node of order) {
    for (const operand of graph.operands(node)) {
      if (!position.has(operand as N)) continue;
      let set = readers.get(operand as N);
      if (!set) readers.set(operand as N, (set = new Set()));
      set.add(node);
    }
  }
  const members = new Map<N, N[]>();
  const absorbed = new Set<N>();
  for (const consumer of order) {
    let grown = [consumer];
    for (const operand of new Set(graph.operands(consumer))) {
      const producer = operand as N;
      if (!position.has(producer) || absorbed.has(producer)) continue;
      if (readers.get(producer)!.size !== 1 || graph.kept(producer)) continue;
      if (!graph.joins(producer, consumer)) continue;
      const candidate = [...members.get(producer)!, ...grown].sort(
        (a, b) => position.get(a)! - position.get(b)!,
      );
      if (!graph.accepts(consumer, candidate)) continue;
      grown = candidate;
      absorbed.add(producer);
    }
    members.set(consumer, grown);
  }
  return order
    .filter((node) => !absorbed.has(node))
    .map((root) => ({ root, members: members.get(root)! }));
}
