/**
 * The experimental `fino:tensor/graph` surface: a tensor's node carries the
 * contract's stable fields as a read-only view, a realized node drops its
 * operands, a plan lists what one realization would run without running
 * it, and the plan hash is equal for the same work on new inputs and
 * differs for any structural difference.
 */
import { describe, it } from 'fino:test/test';
import * as api from 'fino:tensor/graph';
import { GraphNode, GraphPlan, nodeOf, opNames, planOf } from 'fino:tensor/graph';
import { realize, tensor } from 'fino:tensor';
import { registerDelegating } from './fixtures/out-of-tree-backend.ts';

registerDelegating('graphtestdevice');

describe('fino:tensor/graph: surface', () => {
  it('exports exactly the documented values', (t) => {
    t.deepEqual(Object.keys(api).sort(), ['GraphNode', 'GraphPlan', 'nodeOf', 'opNames', 'planOf']);
  });

  it('lists every registered operation', (t) => {
    const names = opNames();
    for (const op of ['upload', 'add', 'matmul', 'sum', 'softmax', 'cast']) {
      t.ok(names.includes(op), op);
    }
  });
});

describe('fino:tensor/graph: nodes', () => {
  it('carries the documented fields as a read-only view', (t) => {
    const x = tensor([1, 2, 3], { dtype: 'f32' });
    const y = x.mul(2).sum({ axes: 0, keep: true });
    const node = nodeOf(y);
    t.ok(node instanceof GraphNode);
    t.equal(node.op, 'sum');
    t.deepEqual(node.shape, [1]);
    t.equal(node.dtype, 'f32');
    t.deepEqual({ ...node.device }, { type: 'cpu', index: 0 });
    t.deepEqual(node.attrs, { axes: [0], keep: true }, 'as infer normalized them');
    t.equal(node.realized, false);
    const [mul] = node.operands as GraphNode[];
    t.equal(mul!.op, 'mul');
    t.deepEqual(
      mul!.operands.map((o) => (o instanceof GraphNode ? o.op : o)),
      ['upload', 2],
    );
    t.equal(nodeOf(y), node, 'the same node gives the same view');
    t.equal(mul!.operands[0], nodeOf(x), 'an operand view is the operand tensor’s view');
    t.match(String(node), /GraphNode\(\d+: sum \[1\] f32\)/);
    t.equal('settle' in node || 'release' in node, false, 'a view cannot change the graph');
  });

  it('cannot be used to change what a tensor computes, at any depth', async (t) => {
    const x = tensor(
      [
        [1, 2, 3],
        [4, 5, 6],
      ],
      { dtype: 'f32' },
    );
    const y = x.permute([1, 0]);
    const node = nodeOf(y);
    const before = planOf(y).hash;
    const order = node.attrs.order as number[];
    t.deepEqual([...order], [1, 0]);
    t.throws(() => order.reverse(), TypeError, 'nested attribute data is frozen');
    t.throws(() => {
      (order as number[])[0] = 0;
    }, TypeError);
    t.deepEqual([...(nodeOf(y).attrs.order as number[])], [1, 0], 'the attribute is unchanged');
    t.equal(planOf(y).hash, before, 'the plan is unchanged');
    t.deepEqual(Array.from(await y.data(), Number), [1, 4, 2, 5, 3, 6], 'it computes the same');
  });

  it('reports the device a node lives on', (t) => {
    const x = tensor([1, 2], { dtype: 'f32', device: 'graphtestdevice' });
    t.equal(nodeOf(x.add(1)).device.type, 'graphtestdevice');
  });

  it('drops its operands once realized, and reports a released value', async (t) => {
    const y = tensor([1, 2], { dtype: 'f32' }).add(1);
    const node = nodeOf(y);
    t.equal(node.operands.length, 2);
    await realize(y);
    t.equal(node.realized, true);
    t.deepEqual(node.operands, [], 'a realized node lets go of what made it');
    y.dispose();
    t.equal(node.released, true);
    t.equal(node.realized, false);
    t.throws(() => nodeOf(y), /was disposed/);
    t.throws(() => nodeOf(1 as never), /takes a tensor/);
  });
});

describe('fino:tensor/graph: plans', () => {
  const step = (values: number[], factor = 2) =>
    tensor(values, { dtype: 'f32' }).mul(factor).add(1).sum();

  it('lists what realizing would run, in order, without running it', (t) => {
    const y = step([1, 2, 3]);
    const plan = planOf(y);
    t.ok(plan instanceof GraphPlan);
    t.deepEqual(
      plan.nodes.map((node) => node.op),
      ['upload', 'mul', 'add', 'sum'],
    );
    t.deepEqual(plan.targets, [nodeOf(y)]);
    t.equal(y.realized, false, 'planning ran nothing');
  });

  it('skips what is already realized, and lists each target once', async (t) => {
    const x = tensor([1, 2], { dtype: 'f32' });
    await realize(x);
    const y = x.add(1);
    const plan = planOf(y, y);
    t.deepEqual(
      plan.nodes.map((node) => node.op),
      ['add'],
    );
    t.equal(plan.targets.length, 1);
    t.deepEqual(planOf(x).nodes, [], 'a realized target needs no work');
  });

  it('hashes equal for the same work on new inputs', (t) => {
    t.equal(planOf(step([1, 2, 3])).hash, planOf(step([4, 5, 6])).hash);
    t.equal(typeof planOf(step([1])).hash, 'bigint');
  });

  it('hashes differently for any structural difference', (t) => {
    const base = planOf(step([1, 2, 3])).hash;
    const variants: [string, bigint][] = [
      ['shape', planOf(step([1, 2, 3, 4])).hash],
      ['dtype', planOf(tensor([1, 2, 3], { dtype: 'f64' }).mul(2).add(1).sum()).hash],
      [
        'attribute',
        planOf(tensor([1, 2, 3], { dtype: 'f32' }).mul(2).add(1).sum({ keep: true })).hash,
      ],
      ['scalar', planOf(step([1, 2, 3], 3)).hash],
      [
        'device',
        planOf(tensor([1, 2, 3], { dtype: 'f32', device: 'graphtestdevice' }).mul(2).add(1).sum())
          .hash,
      ],
    ];
    for (const [what, hash] of variants) t.notEqual(hash, base, what);
    const x = tensor([1, 2, 3], { dtype: 'f32' });
    const y = tensor([1, 2, 3], { dtype: 'f32' });
    t.notEqual(planOf(x.add(y)).hash, planOf(x.add(x)).hash, 'data flow');
    const a = x.mul(2);
    const b = a.add(1);
    t.notEqual(planOf(b).hash, planOf(a, b).hash, 'targets');
  });

  it('refuses disposed tensors and non-tensors as realizing would', async (t) => {
    const x = tensor([1], { dtype: 'f32' });
    await realize(x);
    const y = x.add(1);
    x.dispose();
    t.throws(() => planOf(y), /was disposed after it was realized/);
    t.throws(() => planOf(x), /was disposed/);
    t.throws(() => planOf({} as never), /takes tensors/);
  });
});
