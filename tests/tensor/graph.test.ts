/**
 * Plans over the lazy graph: what a realization runs, and the structural
 * hash that names it, equal for the same work on new inputs and different
 * for any change in operations, attributes, shapes, dtypes, devices, data
 * flow, or which targets are kept. Attributes must be plain data.
 */
import { describe, it } from 'fino:test/test';
import { binary, reduce, softmax } from 'internal:tensor/dispatch';
import { Plan, execute } from 'internal:tensor/graph';
import { ReferenceBackend } from 'internal:tensor/reference';
import { compose, full, fromValues, realize, type Tensor } from 'internal:tensor/tensor';

const cpu = new ReferenceBackend();

/** Options varying one part of {@link step}. */
interface Variation {
  rows?: number;
  values?: number[];
  scale?: number;
  keep?: boolean;
}

/**
 * One training-like step on fresh input, with a weight that lives across
 * steps, on the weight's device.
 */
function step(
  weight: Tensor,
  { rows = 2, values = [1, 2, 3, 4, 5, 6], scale = 1, keep = false }: Variation = {},
): Tensor {
  const x = fromValues(weight.backend, values.slice(0, rows * 3), [rows, 3], 'f32');
  const z = binary('add', binary('mul', x, weight), scale);
  return reduce('sum', softmax(z), { axes: 1, keep });
}

/** A weight already realized on `backend`. */
async function realized(backend = cpu): Promise<Tensor> {
  const weight = full(backend, [3], 2, 'f32');
  await realize(weight);
  return weight;
}

const hashOf = (...targets: Tensor[]) => new Plan(targets.map((tensor) => tensor.node)).hash;

describe('tensor plans', () => {
  it('schedules each target once', (t) => {
    const a = full(cpu, [2], 1, 'f32');
    const b = binary('add', a, 1);
    const plan = new Plan([b.node, b.node, a.node]);
    t.deepEqual(
      plan.targets.map((node) => node.op),
      ['add', 'full'],
    );
    t.deepEqual(
      plan.nodes.map((node) => node.op),
      ['full', 'add'],
    );
  });

  it('hashes the same work on new inputs equal', async (t) => {
    using weight = await realized();
    const first = step(weight);
    const second = step(weight, { values: [6, 5, 4, 3, 2, 1] });
    t.notEqual(first.node.id, second.node.id);
    t.equal(hashOf(first), hashOf(second), 'input values and node ids are not structure');
    const ran = execute([first.node]);
    t.equal(ran.hash, hashOf(second), 'a plan hashes what it ran, after running it');
    first.dispose();
  });

  it('hashes any structural difference differently', async (t) => {
    using weight = await realized();
    using elsewhere = await realized(new ReferenceBackend(1));
    const base = hashOf(step(weight));
    const variants: Record<string, bigint> = {
      scalar: hashOf(step(weight, { scale: 2 })),
      shape: hashOf(step(weight, { rows: 1 })),
      device: hashOf(step(elsewhere)),
      'unrealized weight': hashOf(step(full(cpu, [3], 2, 'f32'))),
      'kept axes': hashOf(step(weight, { keep: true })),
    };
    for (const [name, hash] of Object.entries(variants)) t.notEqual(hash, base, name);
    const fill = (value: number) => hashOf(binary('add', full(cpu, [2], value, 'f32'), 1));
    t.notEqual(fill(1), fill(2), 'an attribute alone differs');
  });

  it('distinguishes a reused operand from two equal ones', (t) => {
    const a = full(cpu, [2], 1, 'f32');
    const b = full(cpu, [2], 1, 'f32');
    t.notEqual(hashOf(binary('add', a, a)), hashOf(binary('add', a, b)));
  });

  it('distinguishes an external operand by its shape and dtype', async (t) => {
    const small = full(cpu, [2], 1, 'f32');
    const large = full(cpu, [3], 1, 'f32');
    const wide = full(cpu, [2], 1, 'f64');
    await realize(small, large, wide);
    const sum = (x: Tensor) => reduce('sum', x);
    t.notEqual(hashOf(sum(small)), hashOf(sum(large)));
    t.notEqual(hashOf(sum(small)), hashOf(sum(wide)));
    using other = full(cpu, [2], 5, 'f32');
    await realize(other);
    t.equal(hashOf(sum(small)), hashOf(sum(other)), 'which realized value it is is not structure');
    small.dispose();
    large.dispose();
    wide.dispose();
  });

  it('folds in which targets are kept', (t) => {
    const a = full(cpu, [2], 1, 'f32');
    const b = binary('add', a, 1);
    t.notEqual(hashOf(b), hashOf(b, a));
    t.equal(hashOf(b, b), hashOf(b));
  });

  it('refuses attributes that are not plain data, when composing', (t) => {
    const x = full(cpu, [1], 0, 'f32');
    t.throws(
      () => compose('add', [x, 1], { at: new Date(0) }),
      /is a Date, which is not plain data/,
    );
  });

  it('keeps attributes from changing after composing', (t) => {
    const axes = [0];
    const x = full(cpu, [2], 1, 'f32');
    const custom = compose('cast', [x], { dtype: 'f64', axes });
    axes.push(1);
    t.deepEqual(custom.node.attrs.axes, [0]);
    t.ok(Object.isFrozen(custom.node.attrs));
  });

  it('copies flat attributes too, keeping -0 and NaN', (t) => {
    const attrs: Record<string, unknown> = { dtype: 'f64', scale: -0, offset: NaN };
    const x = full(cpu, [2], 1, 'f32');
    const custom = compose('cast', [x], attrs);
    attrs.dtype = 'i32';
    t.equal(custom.node.attrs.dtype, 'f64');
    t.ok(Object.is(custom.node.attrs.scale, -0));
    t.ok(Number.isNaN(custom.node.attrs.offset));
    t.ok(Object.isFrozen(custom.node.attrs));
    t.ok(custom.node.attrs !== attrs, 'the node holds its own copy');
  });
});
