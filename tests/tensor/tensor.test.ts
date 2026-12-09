/**
 * The lazy tensor and its executor: composing runs and allocates nothing,
 * realizing runs each needed node once in dependency order, intermediates
 * are freed as soon as they are used, failures realize nothing and leak
 * nothing, and disposal frees exactly what a realized tensor holds.
 */
import { describe, it } from 'fino:test/test';
import { produce, type DeviceArray } from 'internal:tensor/array';
import { binary, compare, unary } from 'internal:tensor/dispatch';
import { Node, defineOp, execute, schedule } from 'internal:tensor/graph';
import { poolFor } from 'internal:tensor/pool';
import { ReferenceBackend } from 'internal:tensor/reference';
import {
  compose,
  fromBytes,
  fromValues,
  full,
  keep,
  leaf,
  realize,
  tidy,
  type Tensor,
} from 'internal:tensor/tensor';
import { FakeBackend } from './fake-backend.ts';

const cpu = new ReferenceBackend();

/** A float tensor's elements as numbers. */
const floats = async (tensor: Tensor) => Array.from((await tensor.data()) as Float32Array);

/** The launches in the fake's log, named by kind and, for elementwise ones, operation. */
const launches = (fake: FakeBackend) =>
  fake.log
    .filter((entry) => !entry.startsWith('alloc') && !entry.startsWith('free'))
    .map((entry) => {
      const [kind, op] = entry.split(' ');
      return kind === 'elementwise' ? `${kind} ${op}` : kind!;
    });

// A test operation whose run fails, for executor failure paths.
defineOp('test.fail', {
  infer: (operands) => operands[0] as never,
  run: () => {
    throw new Error('the device refused');
  },
});

describe('tensor composition', () => {
  it('runs and allocates nothing until realized', async (t) => {
    const fake = new FakeBackend();
    fake.log.length = 0;
    using x = fromValues(fake, [1, 2, 3], [3], 'f32');
    using y = unary('exp', binary('add', x, 1));
    t.deepEqual(fake.log, []);
    t.notOk(y.realized);
    t.deepEqual([...y.shape], [3]);
    t.equal(y.dtype, 'f32');
    await realize(y);
    t.ok(y.realized);
    t.deepEqual(launches(fake), ['write', 'elementwise add', 'elementwise exp']);
  });

  it('throws programmer errors when composing, before anything runs', (t) => {
    const fake = new FakeBackend();
    using a = fromValues(fake, [1, 2], [2], 'f32');
    using b = fromValues(fake, [1, 2, 3], [3], 'f32');
    fake.log.length = 0;
    t.throws(() => binary('add', a, b), /cannot broadcast \[2\] with \[3\]/);
    t.throws(() => compose('nope', [a]), /unknown tensor operation 'nope'/);
    t.throws(() => leaf('nope', fake, [1], 'f32', {}), /unknown tensor operation 'nope'/);
    t.throws(() => fromValues(fake, [1, 2], [3], 'f32'), /2 values do not fill \[3\]/);
    t.throws(
      () => fromBytes(fake, new Uint8Array(3), [1], 'f32'),
      /3 bytes do not fill \[1\] f32, which takes 4/,
    );
    t.throws(() => full(fake, [2], 300, 'u8'), /300 is outside the u8 range/);
    t.throws(() => full(new FakeBackend('fake', 0, { dtypes: ['f32'] }), [1], 1, 'f64'), /f64/);
    t.deepEqual(fake.log, []);
  });

  it('copies host bytes when composing, so the caller may reuse them', async (t) => {
    const bytes = new Uint8Array(new Float32Array([1, 2]).buffer);
    using x = fromBytes(cpu, bytes, [2], 'f32');
    bytes.fill(0);
    t.deepEqual(await floats(x), [1, 2]);
  });
});

describe('tensor realization', () => {
  it('runs shared work once and realizes several targets together', async (t) => {
    const fake = new FakeBackend();
    using x = fromValues(fake, [1, 2], [2], 'f32');
    const shared = unary('exp', x);
    using a = binary('add', shared, 1);
    using b = binary('mul', shared, 2);
    fake.log.length = 0;
    await realize(a, b, a);
    t.deepEqual(launches(fake), ['write', 'elementwise exp', 'elementwise add', 'elementwise mul']);
    t.ok(a.realized && b.realized);
    t.notOk(shared.realized, 'an intermediate is not kept');
    fake.log.length = 0;
    await realize(a, b);
    t.deepEqual(launches(fake), [], 'realizing again does nothing');
  });

  it('frees each intermediate after its last use and holds only the targets', async (t) => {
    const pool = poolFor(cpu);
    const baseline = pool.stats().live;
    using x = fromValues(cpu, [1, 2, 3], [3], 'f32');
    let y = x;
    for (let k = 0; k < 10; k++) y = binary('add', y, 1);
    using result = y;
    await realize(result);
    t.equal(pool.stats().live, baseline + 1);
    t.deepEqual(await floats(result), [11, 12, 13]);
    t.equal(result.node.operands.length, 0, 'a realized node lets go of its operands');
    t.equal(result.node.payload, null);
    result.dispose();
    t.equal(pool.stats().live, baseline);
  });

  it('reads back by realizing implicitly', async (t) => {
    using x = fromValues(cpu, [1, 4], [2], 'f32');
    using y = unary('sqrt', x);
    using sum = binary('add', y, 1);
    t.equal(
      await sum.item().catch((error: Error) => error.message),
      'item() needs exactly one element, not shape [2]',
    );
    t.deepEqual(await floats(y), [1, 2]);
    t.ok(y.realized);
    t.deepEqual(
      Array.from(await y.bytes()),
      Array.from(new Uint8Array(new Float32Array([1, 2]).buffer)),
    );
    // Disposed, not left to the collector: a later test's buffer count would
    // change whenever garbage collection happened to free it.
    using seven = full(cpu, [], 7, 'i32');
    t.equal(await seven.item(), 7);
  });

  it('realizes nothing and leaks nothing when an operation fails', async (t) => {
    const pool = poolFor(cpu);
    // Buffers taken and not returned by disposal. The collector freeing an
    // earlier test's leftover moves a buffer from live to leaked, so the sum
    // does not depend on when garbage collection runs.
    const held = () => pool.stats().live + pool.stats().leaked;
    const baseline = held();
    using x = fromValues(cpu, [1, 2], [2], 'f32');
    const good = unary('exp', x);
    using bad = compose('test.fail', [good]);
    await t.rejects(() => realize(good, bad), /the device refused/);
    t.notOk(good.realized, 'a failure realizes none of the targets');
    t.equal(held(), baseline);
    await realize(good);
    t.ok(good.realized);
    good.dispose();
  });

  it('frees an intermediate before later operations run', async (t) => {
    const pool = poolFor(cpu);
    const seen: number[] = [];
    defineOp('test.live', {
      infer: (operands) => operands[0] as never,
      run: (node, operands) => {
        seen.push(pool.stats().live);
        return (operands[0] as DeviceArray).reshape(node.shape);
      },
    });
    const baseline = pool.stats().live;
    let y = full(cpu, [8], 0, 'f32');
    for (let k = 0; k < 10; k++) y = binary('add', y, 1);
    using last = compose('test.live', [y]);
    await realize(last);
    t.deepEqual(seen, [baseline + 1], 'only the operand of the last operation is alive');
  });

  it('checks each result against what composing inferred', async (t) => {
    defineOp('test.liar', {
      infer: (operands) => operands[0] as never,
      run: (node) => produce(node.backend, [1, 1], 'i32', () => {}),
    });
    using x = full(cpu, [2], 1, 'f32');
    await t.rejects(
      () => compose('test.liar', [x]).data(),
      /test\.liar produced \[1, 1\] i32, but was inferred to produce \[2\] f32/,
    );
  });

  it('checks the dtype an operation computes in against the device', (t) => {
    const narrow = new FakeBackend('fake', 0, { dtypes: ['i32', 'bool'] });
    using x = fromValues(narrow, [1, 2], [2], 'i32');
    t.throws(() => compare('lt', x, 2.5), /f32/);
    t.throws(() => binary('div', x, x), /f32/);
  });

  it('handles a chain deeper than the call stack', async (t) => {
    let y = full(cpu, [1], 0, 'i32');
    for (let k = 0; k < 50_000; k++) y = binary('add', y, 1);
    t.equal(await y.item(), 50_000);
    y.dispose();
  });
});

describe('tensor disposal', () => {
  it('frees what a realized tensor holds and refuses further use', async (t) => {
    const pool = poolFor(cpu);
    const baseline = pool.stats().live;
    const x = full(cpu, [4], 1, 'f32');
    await realize(x);
    t.equal(pool.stats().live, baseline + 1);
    x.dispose();
    x.dispose();
    t.equal(pool.stats().live, baseline);
    t.ok(x.disposed);
    t.throws(() => unary('exp', x), /was disposed and cannot be used/);
    await t.rejects(() => x.data(), /was disposed/);
    t.equal(String(x), 'Tensor([4] f32, cpu:0, disposed)');
  });

  it('keeps an unrealized description usable by tensors composed from it', async (t) => {
    const x = full(cpu, [2], 3, 'f32');
    using y = binary('mul', x, 2);
    x.dispose();
    t.deepEqual(await floats(y), [6, 6]);
  });

  it('refuses to realize from a realized value that was disposed', async (t) => {
    const x = full(cpu, [2], 3, 'f32');
    await realize(x);
    using y = binary('mul', x, 2);
    x.dispose();
    await t.rejects(
      () => y.data(),
      /a tensor needed here \(full \[2\] f32\) was disposed after it was realized/,
    );
  });
});

describe('tensor tidy', () => {
  it('disposes what it composed except the result, and frees what was realized', async (t) => {
    const pool = poolFor(cpu);
    const baseline = pool.stats().live;
    let scratch!: Tensor;
    const result = tidy(() => {
      const a = full(cpu, [4], 1, 'f32');
      scratch = binary('add', a, 1);
      void realize(scratch);
      return { b: binary('mul', a, 3) };
    });
    t.ok(scratch.disposed);
    t.equal(pool.stats().live, baseline, 'the realized scratch tensor was freed');
    t.deepEqual(await floats(result.b), [3, 3, 3, 3], 'a survivor still realizes');
    t.notOk(result.b.disposed);
    result.b.dispose();
    t.equal(pool.stats().live, baseline);
  });

  it('leaves a tensor realized inside it to whoever holds it', async (t) => {
    const x = full(cpu, [2], 2, 'f32');
    tidy(() => {
      void realize(x);
      return null;
    });
    t.ok(x.realized && !x.disposed, 'arrays are not scoped; the tensor owns its array');
    t.deepEqual(await floats(x), [2, 2]);
    x.dispose();
  });

  it('keeps a tensor kept in an outer scope through an inner one', (t) => {
    let kept!: Tensor;
    tidy(() => {
      kept = keep(full(cpu, [1], 3, 'i32'));
      tidy(() => full(cpu, [1], 4, 'i32'));
      return null;
    });
    t.notOk(kept.disposed);
    kept.dispose();
  });

  it('disposes what it composed when the function throws', (t) => {
    let made!: Tensor;
    t.throws(
      () =>
        tidy(() => {
          made = full(cpu, [2], 0, 'f32');
          throw new Error('step failed');
        }),
      /step failed/,
    );
    t.ok(made.disposed);
  });
});

describe('tensor graph scheduling', () => {
  it('orders each needed node after its operands, once', (t) => {
    const a = full(cpu, [1], 1, 'f32');
    const b = binary('add', a, a);
    const c = binary('mul', b, a);
    const order = schedule([c.node, b.node]);
    t.deepEqual(
      order.map((node) => node.op),
      ['full', 'add', 'mul'],
    );
    t.deepEqual(schedule([]), []);
  });

  it('runs operations through their registered definitions', (t) => {
    const ran: number[] = [];
    defineOp('test.record', {
      infer: (operands) => operands[0] as never,
      run: (node, operands) => {
        ran.push(node.id);
        return produce(node.backend, node.shape, node.dtype, () => {
          t.equal(operands.length, 1);
        });
      },
    });
    t.throws(
      () =>
        defineOp('test.record', {
          infer: () => ({ shape: [], dtype: 'f32' }),
          run: () => null as never,
        }),
      /already defined/,
    );
    const x = full(cpu, [1], 1, 'f32');
    const y = compose('test.record', [x]);
    execute([y.node]);
    t.deepEqual(ran, [y.node.id]);
    t.ok(y.node instanceof Node && y.realized);
    t.throws(() => y.node.settle(y.node.array!), /was already realized/);
    y.dispose();
  });
});
