/**
 * The GPU driver contract on the fake driver, plus what only the fake can
 * show: device faults, queues that are not ordered with each other, poisoned
 * fresh memory, failed and abandoned compilations, and the order in which
 * the shared layer releases native handles. A scripted native half checks
 * that submissions resolve in order even when the device finishes them out
 * of order.
 */
import { describe, it } from 'fino:test/test';
import { KernelFault } from 'internal:kernel/interpret';
import { createDriver, type GpuDriverInfo, type GpuNative } from 'internal:gpu/driver';
import { POISON, createFakeDriver } from 'internal:gpu/fake';
import { KernelCache, kernelDispatch, layoutOf, programFor } from 'internal:gpu/cache';
import { NEG_IN, NEG_OUT, driverConformance, f32, floats, neg, negLaunch } from './conformance.ts';

driverConformance('fake', () => createFakeDriver());

/** A promise and the functions that settle it. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe('fake driver', () => {
  it('fills new buffers with poison', async (t) => {
    await using driver = createFakeDriver();
    const queue = driver.createQueue();
    const [got] = await queue.submit([
      { kind: 'read', buffer: driver.createBuffer(3), byteLength: 3 },
    ]);
    t.deepEqual(Array.from(got!), [POISON, POISON, POISON]);
  });

  it('rejects a faulting submission, skipping the rest of it but not later ones', async (t) => {
    await using driver = createFakeDriver();
    const cache = new KernelCache(driver);
    const queue = driver.createQueue();
    const pipeline = await cache.pipeline(neg);
    const x = driver.createBuffer(8);
    await queue.submit([{ kind: 'write', buffer: x, data: f32([1, 2]) }]);
    // Three elements of an eight-byte buffer: the third is out of bounds.
    const faulting = queue.submit([
      kernelDispatch(neg, pipeline, { buffers: { [NEG_IN]: x, [NEG_OUT]: x }, ...negLaunch(3) }),
      { kind: 'write', buffer: x, data: f32([7, 7]) },
    ]);
    const after = queue.submit([{ kind: 'read', buffer: x, byteLength: 8 }]);
    await t.rejects(() => faulting, KernelFault);
    const [got] = await after;
    t.notEqual(String(floats(got!)), '7,7', 'the write after the fault was skipped');
    t.equal(driver.usage().pending, 0);
  });

  it('does not order one queue after another', async (t) => {
    const gate = deferred();
    let held = false;
    await using driver = createFakeDriver({
      onExecute: async () => {
        if (held) return;
        held = true;
        await gate.promise;
      },
    });
    const slow = driver.createQueue();
    const fast = driver.createQueue();
    const order: string[] = [];
    const x = driver.createBuffer(4);
    const first = slow.submit([]).then(() => order.push('slow'));
    await fast
      .submit([{ kind: 'write', buffer: x, data: f32([1]) }])
      .then(() => order.push('fast'));
    gate.resolve();
    await first;
    t.deepEqual(order, ['fast', 'slow']);
  });

  it('logs what it ran, and releases each handle once, closing the device last', async (t) => {
    const driver = createFakeDriver();
    const cache = new KernelCache(driver);
    const queue = driver.createQueue();
    const pipeline = await cache.pipeline(neg);
    const x = driver.createBuffer(8);
    await queue.submit([
      { kind: 'write', buffer: x, data: f32([1, 2]) },
      kernelDispatch(neg, pipeline, { buffers: { [NEG_IN]: x, [NEG_OUT]: x }, ...negLaunch(2) }),
      { kind: 'copy', from: x, to: x, fromOffset: 0, toOffset: 4, byteLength: 4 },
      { kind: 'read', buffer: x, byteLength: 8 },
    ]);
    x.close();
    await driver.dispose();
    t.deepEqual(driver.log, [
      `compile ${neg.ir.name}`,
      'alloc 8',
      'write 8@0',
      `dispatch ${neg.ir.name} 1x1x1`,
      'copy 4 0->4',
      'read 8@0',
      'free 8',
      'close queue 0',
      `release ${neg.ir.name}`,
      'close',
    ]);
  });

  it('fails a compilation the device rejects', async (t) => {
    await using driver = createFakeDriver({
      onCompile: () => {
        throw new Error('compiler said no');
      },
    });
    await t.rejects(
      () => driver.compile(programFor(neg.ir, driver.info), layoutOf(neg.ir)),
      /compiler said no/,
    );
    t.equal(driver.usage().pipelines, 0);
  });

  it('fails a program whose layout differs from its kernel', async (t) => {
    await using driver = createFakeDriver();
    await t.rejects(
      () => driver.compile(programFor(neg.ir, driver.info), { ...layoutOf(neg.ir), bindings: 3 }),
      /does not have the layout/,
    );
    await t.rejects(() =>
      driver.compile(
        { dialect: 'kir', source: JSON.stringify({ ...neg.ir, body: 'x' }), entry: neg.ir.name },
        layoutOf(neg.ir),
      ),
    );
  });

  it('releases a pipeline that finishes compiling after dispose began', async (t) => {
    const gate = deferred();
    const driver = createFakeDriver({ onCompile: () => gate.promise });
    const compiling = driver.compile(programFor(neg.ir, driver.info), layoutOf(neg.ir));
    const disposing = driver.dispose();
    gate.resolve();
    await t.rejects(() => compiling, /disposed while compiling/);
    await disposing;
    t.deepEqual(driver.log, [`compile ${neg.ir.name}`, `release ${neg.ir.name}`, 'close']);
  });

  it('binds only whole elements of a buffer', async (t) => {
    await using driver = createFakeDriver();
    const cache = new KernelCache(driver);
    const queue = driver.createQueue();
    const pipeline = await cache.pipeline(neg);
    // Ten bytes hold two f32 elements and two bytes of slack.
    const x = driver.createBuffer(10);
    const [got] = await queue.submit([
      { kind: 'write', buffer: x, data: f32([1, 2]) },
      kernelDispatch(neg, pipeline, { buffers: { [NEG_IN]: x, [NEG_OUT]: x }, ...negLaunch(2) }),
      { kind: 'read', buffer: x, byteLength: 8 },
    ]);
    t.deepEqual(floats(got!), [-1, -2]);
  });

  it('copies a dispatch parameter block at submission', async (t) => {
    await using driver = createFakeDriver();
    const cache = new KernelCache(driver);
    const queue = driver.createQueue();
    const pipeline = await cache.pipeline(neg);
    const x = driver.createBuffer(8);
    const params = new Uint32Array([2]);
    await queue.submit([{ kind: 'write', buffer: x, data: f32([1, 2]) }]);
    const run = queue.submit([
      { kind: 'dispatch', pipeline, buffers: [x, x], params, groups: [1, 1, 1] },
      { kind: 'read', buffer: x, byteLength: 8 },
    ]);
    params[0] = 1;
    t.deepEqual(floats((await run)[0]!), [-1, -2]);
  });
});

/** A native half whose submissions finish when the test says so. */
function scripted() {
  const info: GpuDriverInfo = {
    name: 'scripted',
    dialect: 'kir',
    unifiedMemory: true,
    features: { f16: false, subgroups: false, atomicFloat: false },
    limits: {
      maxBufferBytes: 64,
      maxWorkgroupThreads: 64,
      maxParamBytes: 16,
      maxGroups: 8,
      bindingAlignment: 16,
    },
  };
  const runs: ReturnType<typeof deferred<Uint8Array[]>>[] = [];
  const executed: string[][] = [];
  const released: string[] = [];
  const native: GpuNative<number, number, number> = {
    info,
    createBuffer: (n) => n,
    releaseBuffer: (n) => released.push(`buffer ${n}`),
    compile: () => Promise.resolve(1),
    releasePipeline: () => released.push('pipeline'),
    createQueue: () => 0,
    releaseQueue: () => released.push('queue'),
    execute: (_queue, commands) => {
      executed.push(commands.map((c) => c.kind));
      const run = deferred<Uint8Array[]>();
      runs.push(run);
      return run.promise;
    },
    close: () => void released.push('device'),
  };
  return { native, runs, released, executed };
}

describe('gpu driver: the shared layer', () => {
  it('resolves submissions in order when the device finishes them out of order', async (t) => {
    const { native, runs } = scripted();
    const driver = createDriver(native);
    const queue = driver.createQueue();
    const order: string[] = [];
    const first = queue.submit([]).then(() => order.push('first'));
    const second = queue.submit([]).then(() => order.push('second'));
    const third = queue.submit([]).catch(() => order.push('third failed'));
    runs[2]!.reject(new Error('device lost'));
    runs[1]!.resolve([]);
    await new Promise((resolve) => setTimeout(resolve, 1));
    t.deepEqual(order, [], 'nothing resolves before the first submission');
    runs[0]!.resolve([]);
    await Promise.all([first, second, third]);
    t.deepEqual(order, ['first', 'second', 'third failed']);
    await driver.dispose();
  });

  it('holds dispose until the device finishes, then releases in order', async (t) => {
    const { native, runs, released } = scripted();
    const driver = createDriver(native);
    const queue = driver.createQueue();
    const buffer = driver.createBuffer(32);
    const pending = queue.submit([{ kind: 'read', buffer, byteLength: 4 }]);
    let disposed = false;
    const disposing = driver.dispose().then(() => (disposed = true));
    await new Promise((resolve) => setTimeout(resolve, 1));
    t.notOk(disposed, 'dispose waits for the device');
    t.deepEqual(released, [], 'and releases nothing under it');
    runs[0]!.resolve([new Uint8Array(4)]);
    await pending;
    await disposing;
    t.deepEqual(released, ['queue', 'buffer 32', 'device']);
  });

  it('releases a closed buffer and pipeline only once work using them settles', async (t) => {
    const { native, runs, released } = scripted();
    const driver = createDriver(native);
    const queue = driver.createQueue();
    const pipeline = await driver.compile(
      { dialect: 'kir', source: '', entry: 'k' },
      { workgroup: [1, 1, 1], bindings: 1, paramBytes: 0 },
    );
    const buffer = driver.createBuffer(16);
    const pending = queue.submit([
      { kind: 'dispatch', pipeline, buffers: [buffer], groups: [1, 1, 1] },
    ]);
    buffer.close();
    pipeline.close();
    t.deepEqual(released, [], 'nothing is released under the device');
    runs[0]!.resolve([]);
    await pending;
    t.deepEqual([...released].sort(), ['buffer 16', 'pipeline']);
    const unused = driver.createBuffer(32);
    unused.close();
    t.deepEqual(released.at(-1), 'buffer 32', 'an unused buffer is released at once');
    await driver.dispose();
  });

  it('turns a synchronous device failure into a rejection and releases its holds', async (t) => {
    const { native } = scripted();
    const driver = createDriver({
      ...native,
      execute: () => {
        throw new Error('encoder failed');
      },
    });
    const queue = driver.createQueue();
    const buffer = driver.createBuffer(16);
    await t.rejects(
      () => queue.submit([{ kind: 'read', buffer, byteLength: 1 }]),
      /encoder failed/,
    );
    buffer.close();
    t.equal(driver.usage().buffers, 0);
    await driver.dispose();
  });

  it('enforces the device alignment and limits it reports', async (t) => {
    const { native, runs, executed } = scripted();
    await using driver = createDriver(native);
    t.ok(Object.isFrozen(driver.info.limits), 'its info is frozen');
    const queue = driver.createQueue();
    const pipeline = await driver.compile(
      { dialect: 'kir', source: '', entry: 'k' },
      { workgroup: [8, 8, 1], bindings: 1, paramBytes: 16 },
    );
    const buffer = driver.createBuffer(64);
    const dispatch = (offset: number, groups: [number, number, number]) => [
      {
        kind: 'dispatch' as const,
        pipeline,
        buffers: [{ buffer, offset }],
        params: new Uint8Array(16),
        groups,
      },
    ];
    t.throws(() => queue.submit(dispatch(8, [1, 1, 1])), /multiple of 16/);
    t.throws(() => queue.submit(dispatch(0, [1, 9, 1])), /9 groups exceed/);
    t.doesNotThrow(() => queue.submit(dispatch(48, [8, 8, 8])));
    t.throws(
      () =>
        driver.compile(
          { dialect: 'kir', source: '', entry: 'k' },
          { workgroup: [8, 8, 2], bindings: 1, paramBytes: 0 },
        ),
      /128 threads exceeds/,
    );
    t.throws(
      () =>
        driver.compile(
          { dialect: 'kir', source: '', entry: 'k' },
          { workgroup: [1, 1, 1], bindings: 1, paramBytes: 20 },
        ),
      /up to 16/,
    );
    const empty = queue.submit([
      ...dispatch(0, [2, 0, 1]),
      { kind: 'read', buffer, byteLength: 1 },
    ]);
    t.deepEqual(executed, [['dispatch'], ['read']], 'an empty dispatch never reaches the device');
    runs[0]!.resolve([]);
    runs[1]!.resolve([new Uint8Array(1)]);
    await empty;
  });
});
