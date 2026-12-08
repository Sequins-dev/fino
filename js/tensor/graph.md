---
weight: 148
---
# Reading the tensor graph

A [`fino:tensor`](../tensor.md) tensor describes a value instead of holding
one: it is a node in a graph whose operands are other nodes and numbers.
`fino:tensor/graph` gives read-only views of that graph and of the plans that
realize it, for tools that visualise, export, lower, or cache work. It is
**experimental**, on the same terms as
[`fino:tensor/backend`](./backend.md).

## Nodes

```ts no_run
import { tensor } from 'fino:tensor';
import { nodeOf } from 'fino:tensor/graph';

const y = tensor([1, 2, 3]).mul(2).sum();
const node = nodeOf(y);
console.log(node.op, node.shape, node.dtype); // 'sum' [] 'i32'
for (const operand of node.operands) console.log(operand); // GraphNode(…: mul [3] i32)
```

Every `GraphNode` has the same fields, whatever its operation:

- `op`, the registered operation (`opNames()` lists them all);
- `operands`, other nodes and weak scalars, in order;
- `attrs`, frozen plain data, as the operation's checks normalized them;
- the result's `shape`, `dtype`, and `device`.

The graph *is* the recording; there is no separate tape. A realized node
keeps its value and lets go of its operands, so its `operands` are empty and
the graph behind it can be collected. A node whose value was disposed after
realizing reports `released`, and nothing composed from it can be realized
again.

## Plans

`planOf(...tensors)` gives the plan realizing those tensors would run right
now, without running anything: every unrealized node they need, each after
its operands and each once, then which of them are targets.

```ts no_run
import { tensor } from 'fino:tensor';
import { planOf } from 'fino:tensor/graph';

const step = (values: number[]) => tensor(values).mul(2).add(1).sum();
console.log(planOf(step([1, 2])).nodes.map((n) => n.op)); // ['upload', 'mul', 'add', 'sum']
console.log(planOf(step([1, 2])).hash === planOf(step([3, 4])).hash); // true
```

A plan's `hash` is a 64-bit FNV-1a hash of its structure: each node's
operation, attributes, device, shape, and dtype; each operand as the position
of the node that produces it, an outside value's shape and dtype, or a
scalar; and which nodes are targets. Values never are, so two steps of a loop
that do the same work on new inputs hash equal, and any change in shape,
dtype, attribute, device, data flow, or targets hashes differently. That is
what lets a backend or a tool reuse whatever it prepared for an identical
plan.

## What it does not do

Nodes cannot be built or changed here: operations are composed through
`fino:tensor`, and new operations cannot be registered from outside. The
contract's `partition`, which places a graph's regions on several devices,
is not implemented yet.
