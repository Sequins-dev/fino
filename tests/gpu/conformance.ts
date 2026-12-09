/**
 * The driver contract every GPU driver must keep, as one suite each driver
 * runs: memory, ordering, snapshots, validation, lifetimes, and disposal,
 * with real template kernels checked against the interpreter. Nothing here
 * depends on a dialect; programs come from the kernel cache.
 */
import { describe, it } from 'fino:test/test';
import { interpretKernel } from 'internal:kernel/interpret';
import {
  binarySpec,
  elementwise,
  elementwiseLaunch,
  unarySpec,
  type Kernel,
} from 'internal:kernel/templates';
import { KernelCache, kernelDispatch, layoutOf, programFor } from 'internal:gpu/cache';
import type { GpuBuffer, GpuDriver } from 'internal:gpu/driver';
import type { DeviceBackend } from 'internal:tensor/backend';
import type { CaseResult, ConformanceReport } from 'internal:tensor/conformance';

/**
 * The skipped cases in `report` that a capability `backend` declares does
 * not explain. A case may be skipped only for a dtype missing from
 * `caps.dtypes` or a quantized type missing from `quant.types`, so a new
 * case on a type the device lacks needs no change here, while a skip naming
 * something the device claims to support is a regression.
 */
export function unexplainedSkips(report: ConformanceReport, backend: DeviceBackend): CaseResult[] {
  const declared = new Set<string>([...backend.caps.dtypes, ...(backend.quant?.types ?? [])]);
  return report.results.filter((result) => {
    if (result.status !== 'skipped') return false;
    const missing = /does not support (\S+?)(?: weights)?;/.exec(String(result.detail))?.[1];
    return missing === undefined || declared.has(missing);
  });
}

/** `-x` over contiguous `f32`. */
export const neg: Kernel = elementwise(
  unarySpec('neg', { dtype: 'f32', layout: 'contiguous' }, 'f32'),
);

/** The names `neg` binds its input and output under. */
export const [NEG_IN, NEG_OUT] = neg.ir.buffers.map((b) => b.name) as [string, string];

/** The dispatch of `neg` over `count` elements of `input` into `output`. */
export function negLaunch(count: number) {
  return elementwiseLaunch(
    unarySpec('neg', { dtype: 'f32', layout: 'contiguous' }, 'f32'),
    [{ class: 'contiguous' } as never],
    count,
  );
}

export const f32 = (values: number[]) => new Uint8Array(new Float32Array(values).buffer);
export const floats = (bytes: Uint8Array) =>
  Array.from(new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4));

/** Register the shared driver suite for drivers made by `make`. */
export function driverConformance(name: string, make: () => GpuDriver | Promise<GpuDriver>) {
  const fresh = async () => {
    const driver = await make();
    return { driver, cache: new KernelCache(driver), queue: driver.createQueue() };
  };

  describe(`${name}: memory`, () => {
    it('writes and reads back bytes, at offsets', async (t) => {
      const { driver, queue } = await fresh();
      const buffer = driver.createBuffer(16);
      const [whole, tail] = await queue.submit([
        { kind: 'write', buffer, data: new Uint8Array(16).fill(1) },
        { kind: 'write', buffer, offset: 4, data: new Uint8Array([7, 8, 9]) },
        { kind: 'read', buffer, byteLength: 16 },
        { kind: 'read', buffer, offset: 14, byteLength: 2 },
      ]);
      t.deepEqual(Array.from(whole!), [1, 1, 1, 1, 7, 8, 9, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
      t.deepEqual(Array.from(tail!), [1, 1]);
      t.deepEqual(await queue.submit([{ kind: 'read', buffer, byteLength: 0 }]), [
        new Uint8Array(0),
      ]);
      await driver.dispose();
    });

    it('snapshots written bytes and returns fresh copies', async (t) => {
      const { driver, queue } = await fresh();
      const buffer = driver.createBuffer(4);
      const data = new Uint8Array([1, 2, 3, 4]);
      const written = queue.submit([{ kind: 'write', buffer, data: data.subarray(1, 3) }]);
      data.fill(0);
      await written;
      const [first] = await queue.submit([{ kind: 'read', buffer, offset: 0, byteLength: 2 }]);
      first!.fill(9);
      const [second] = await queue.submit([{ kind: 'read', buffer, byteLength: 2 }]);
      t.deepEqual(Array.from(second!), [2, 3], 'neither the source nor a result aliases it');
      await driver.dispose();
    });

    it('copies between buffers and within one', async (t) => {
      const { driver, queue } = await fresh();
      const a = driver.createBuffer(8);
      const b = driver.createBuffer(8);
      const [got, self] = await queue.submit([
        { kind: 'write', buffer: a, data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) },
        { kind: 'write', buffer: b, data: new Uint8Array(8) },
        { kind: 'copy', from: a, fromOffset: 2, to: b, toOffset: 4, byteLength: 3 },
        { kind: 'read', buffer: b, byteLength: 8 },
        { kind: 'copy', from: a, to: a, toOffset: 4, byteLength: 4 },
        { kind: 'read', buffer: a, byteLength: 8 },
      ]);
      t.deepEqual(Array.from(got!), [0, 0, 0, 0, 3, 4, 5, 0]);
      t.deepEqual(Array.from(self!), [1, 2, 3, 4, 1, 2, 3, 4]);
      await driver.dispose();
    });

    it('refuses buffers it cannot allocate', async (t) => {
      const { driver } = await fresh();
      t.throws(() => driver.createBuffer(0), /at least 1/);
      t.throws(() => driver.createBuffer(1.5), /integer/);
      t.throws(
        () => driver.createBuffer(driver.info.limits.maxBufferBytes + 1),
        /exceeds the device limit/,
      );
      t.equal(driver.usage().buffers, 0);
      await driver.dispose();
    });
  });

  describe(`${name}: kernels`, () => {
    it('runs a template kernel as the interpreter does', async (t) => {
      const { driver, cache, queue } = await fresh();
      const input = [1.5, -2, 0, -0, Infinity, Number.NaN, 3e38];
      const pipeline = await cache.pipeline(neg);
      const x = driver.createBuffer(input.length * 4);
      const y = driver.createBuffer(input.length * 4);
      const launch = negLaunch(input.length);
      const [got] = await queue.submit([
        { kind: 'write', buffer: x, data: f32(input) },
        kernelDispatch(neg, pipeline, { buffers: { [NEG_IN]: x, [NEG_OUT]: y }, ...launch }),
        { kind: 'read', buffer: y, byteLength: input.length * 4 },
      ]);
      const want = new Float32Array(input.length);
      interpretKernel(neg.ir, {
        groups: launch.groups,
        buffers: { [NEG_IN]: new Float32Array(input), [NEG_OUT]: want },
        params: launch.params,
      });
      t.deepEqual(
        floats(got!).map((v) => (Object.is(v, -0) ? '-0' : String(v))),
        Array.from(want, (v) => (Object.is(v, -0) ? '-0' : String(v))),
      );
      await driver.dispose();
    });

    it('runs a kernel with several parameters as the interpreter does', async (t) => {
      const { driver, cache, queue } = await fresh();
      const spec = binarySpec(
        'mul',
        [
          { dtype: 'f32', layout: 'contiguous' },
          { dtype: 'f32', layout: 'outerBroadcast' },
        ],
        'f32',
      );
      const kernel = elementwise(spec);
      const launch = elementwiseLaunch(
        spec,
        [{ class: 'contiguous' }, { class: 'outerBroadcast', inner: 3 }] as never,
        12,
      );
      const a = Array.from({ length: 12 }, (_, i) => i - 5.5);
      // Each of the four values of b repeats over a block of three elements.
      const b = [2, -0.5, 3, 7];
      const [left, right, out] = kernel.ir.buffers.map((binding) => binding.name) as [
        string,
        string,
        string,
      ];
      const bufA = driver.createBuffer(48);
      const bufB = driver.createBuffer(16);
      const bufOut = driver.createBuffer(48);
      const [got] = await queue.submit([
        { kind: 'write', buffer: bufA, data: f32(a) },
        { kind: 'write', buffer: bufB, data: f32(b) },
        kernelDispatch(kernel, await cache.pipeline(kernel), {
          buffers: { [left]: bufA, [right]: bufB, [out]: bufOut },
          ...launch,
        }),
        { kind: 'read', buffer: bufOut, byteLength: 48 },
      ]);
      const want = new Float32Array(12);
      interpretKernel(kernel.ir, {
        groups: launch.groups,
        buffers: { [left]: new Float32Array(a), [right]: new Float32Array(b), [out]: want },
        params: launch.params,
      });
      t.ok(Object.keys(launch.params).length > 1, 'the block has several fields');
      t.deepEqual(floats(got!), Array.from(want));
      await driver.dispose();
    });

    it('binds buffers from an offset', async (t) => {
      const { driver, cache, queue } = await fresh();
      const pipeline = await cache.pipeline(neg);
      // The output starts at the first aligned offset past the input.
      const at =
        Math.ceil(16 / driver.info.limits.bindingAlignment) * driver.info.limits.bindingAlignment;
      const buffer = driver.createBuffer(at + 16);
      const [got] = await queue.submit([
        { kind: 'write', buffer, data: new Uint8Array(at + 16) },
        { kind: 'write', buffer, data: f32([1, 2, 3, 4]) },
        kernelDispatch(neg, pipeline, {
          buffers: { [NEG_IN]: buffer, [NEG_OUT]: { buffer, offset: at } },
          ...negLaunch(4),
        }),
        { kind: 'read', buffer, offset: at, byteLength: 16 },
      ]);
      t.deepEqual(floats(got!), [-1, -2, -3, -4]);
      await driver.dispose();
    });

    it('does nothing for a dispatch with no groups', async (t) => {
      const { driver, cache, queue } = await fresh();
      const pipeline = await cache.pipeline(neg);
      const x = driver.createBuffer(4);
      const [got] = await queue.submit([
        { kind: 'write', buffer: x, data: f32([5]) },
        kernelDispatch(neg, pipeline, {
          buffers: { [NEG_IN]: x, [NEG_OUT]: x },
          params: { n: 1 },
          groups: [0, 1, 1],
        }),
        { kind: 'read', buffer: x, byteLength: 4 },
      ]);
      t.deepEqual(floats(got!), [5]);
      await driver.dispose();
    });

    it('refuses programs and layouts it cannot compile', async (t) => {
      const { driver } = await fresh();
      const program = programFor(neg.ir, driver.info);
      const layout = layoutOf(neg.ir);
      const other = driver.info.dialect === 'kir' ? 'msl' : 'kir';
      t.throws(
        () => driver.compile({ dialect: other, source: '', entry: 'x' } as never, layout),
        /takes .* programs/,
      );
      t.throws(() => driver.compile({ ...program, entry: '1x' }, layout), /identifier/);
      const most = driver.info.limits.maxWorkgroupThreads;
      t.throws(
        () => driver.compile(program, { ...layout, workgroup: [most + 1, 1, 1] }),
        /exceeds the device limit/,
      );
      t.throws(() => driver.compile(program, { ...layout, workgroup: [0, 1, 1] }), /at least 1/);
      t.throws(() => driver.compile(program, { ...layout, paramBytes: 6 }), /multiple of 4/);
      await t.rejects(() => driver.compile({ ...program, entry: 'missing' }, layout));
      t.equal(driver.usage().pipelines, 0);
      await driver.dispose();
    });
  });

  describe(`${name}: ordering`, () => {
    it('orders commands within a submission and submissions on a queue', async (t) => {
      const { driver, cache, queue } = await fresh();
      const pipeline = await cache.pipeline(neg);
      const x = driver.createBuffer(8);
      const y = driver.createBuffer(8);
      const order: string[] = [];
      const negate = (from: GpuBuffer, to: GpuBuffer) =>
        kernelDispatch(neg, pipeline, {
          buffers: { [NEG_IN]: from, [NEG_OUT]: to },
          ...negLaunch(2),
        });
      const first = queue
        .submit([{ kind: 'write', buffer: x, data: f32([1, 2]) }, negate(x, y)])
        .then(() => order.push('first'));
      const second = queue
        .submit([negate(y, x), { kind: 'copy', from: x, to: y, byteLength: 8 }, negate(y, x)])
        .then(() => order.push('second'));
      const fence = queue.submit([]).then(() => order.push('fence'));
      const read = queue.submit([{ kind: 'read', buffer: x, byteLength: 8 }]);
      const [got] = await read;
      await Promise.all([first, second, fence]);
      t.deepEqual(floats(got!), [-1, -2], 'each step saw the one before it');
      t.deepEqual(order, ['first', 'second', 'fence'], 'they resolved in submission order');
      await driver.dispose();
    });
  });

  describe(`${name}: validation`, () => {
    it('throws at submission, running none of the commands', async (t) => {
      const { driver, cache, queue } = await fresh();
      const pipeline = await cache.pipeline(neg);
      const x = driver.createBuffer(8);
      const closed = driver.createBuffer(8);
      closed.close();
      const spare = await driver.compile(programFor(neg.ir, driver.info), layoutOf(neg.ir));
      spare.close();
      const foreign = await make();
      const alien = foreign.createBuffer(8);
      await queue.submit([{ kind: 'write', buffer: x, data: new Uint8Array(8) }]);
      const marker = { kind: 'write', buffer: x, data: new Uint8Array(8).fill(1) } as const;
      const dispatch = (over: object) =>
        ({
          ...kernelDispatch(neg, pipeline, {
            buffers: { [NEG_IN]: x, [NEG_OUT]: x },
            ...negLaunch(2),
          }),
          ...over,
        }) as never;
      const cases: [string, object, RegExp][] = [
        [
          'a write past the end',
          { kind: 'write', buffer: x, offset: 6, data: new Uint8Array(4) },
          /lie outside/,
        ],
        ['a negative offset', { kind: 'read', buffer: x, offset: -1, byteLength: 1 }, /at least 0/],
        ['a fractional length', { kind: 'read', buffer: x, byteLength: 0.5 }, /integer/],
        ['a closed buffer', { kind: 'read', buffer: closed, byteLength: 1 }, /closed/],
        [
          "another driver's buffer",
          { kind: 'read', buffer: alien, byteLength: 1 },
          /not from this driver/,
        ],
        [
          'a copy past the end',
          { kind: 'copy', from: x, to: x, toOffset: 4, byteLength: 5 },
          /lie outside/,
        ],
        [
          'an overlapping copy',
          { kind: 'copy', from: x, to: x, toOffset: 2, byteLength: 4 },
          /overlap/,
        ],
        ['bad data', { kind: 'write', buffer: x, data: [1, 2] }, /ArrayBuffer/],
        ['an unknown command', { kind: 'fill', buffer: x }, /unknown command/],
        ['too few bindings', dispatch({ buffers: [x] }), /binds 2 buffers, got 1/],
        [
          'a misaligned binding',
          dispatch({ buffers: [x, { buffer: x, offset: 2 }] }),
          /multiple of/,
        ],
        [
          'a binding past the end',
          dispatch({ buffers: [x, { buffer: x, offset: 8 }] }),
          /lie within/,
        ],
        [
          'a short parameter block',
          dispatch({ params: new Uint8Array(2) }),
          /takes 4 parameter bytes, got 2/,
        ],
        ['no parameter block', dispatch({ params: null }), /got 0/],
        [
          'too many groups',
          dispatch({ groups: [driver.info.limits.maxGroups + 1, 1, 1] }),
          /exceed the device limit/,
        ],
        ['a negative group count', dispatch({ groups: [-1, 1, 1] }), /at least 0/],
        ['two group counts', dispatch({ groups: [1, 1] }), /three integers/],
        ['a foreign pipeline', dispatch({ pipeline: {} }), /not from this driver/],
        ['a closed pipeline', dispatch({ pipeline: spare }), /pipeline is closed/],
      ];
      for (const [what, command, error] of cases) {
        t.throws(() => queue.submit([marker, command as never]), error, what);
      }
      t.throws(() => queue.submit('nope' as never), /array/);
      const [got] = await queue.submit([{ kind: 'read', buffer: x, byteLength: 8 }]);
      t.deepEqual(Array.from(got!), [0, 0, 0, 0, 0, 0, 0, 0], 'no refused submission ran');
      t.equal(driver.usage().pending, 0);
      await foreign.dispose();
      await driver.dispose();
    });
  });

  describe(`${name}: capture and replay`, () => {
    /** A recording of `y = -x` over two elements, read back. */
    const negate = async () => {
      const { driver, cache, queue } = await fresh();
      const pipeline = await cache.pipeline(neg);
      const x = driver.createBuffer(8);
      const y = driver.createBuffer(8);
      const recording = queue.capture([
        kernelDispatch(neg, pipeline, { buffers: { [NEG_IN]: x, [NEG_OUT]: y }, ...negLaunch(2) }),
        { kind: 'read', buffer: y, byteLength: 8 },
      ]);
      return { driver, cache, queue, pipeline, x, y, recording };
    };

    it('replays over whatever its buffers hold, and captures without running', async (t) => {
      const { driver, queue, x, y, recording } = await negate();
      await queue.submit([
        { kind: 'write', buffer: x, data: f32([1, 2]) },
        { kind: 'write', buffer: y, data: f32([9, 9]) },
      ]);
      const [unrun] = await queue.submit([{ kind: 'read', buffer: y, byteLength: 8 }]);
      t.deepEqual(floats(unrun!), [9, 9], 'capturing ran nothing');
      t.deepEqual(floats((await queue.replay(recording))[0]!), [-1, -2]);
      await queue.submit([{ kind: 'write', buffer: x, data: f32([5, -6]) }]);
      t.deepEqual(floats((await queue.replay(recording))[0]!), [-5, 6], 'the new values');
      t.equal(driver.usage().recordings, 1);
      recording.close();
      recording.close();
      t.ok(recording.closed);
      t.equal(driver.usage().recordings, 0);
      await driver.dispose();
    });

    it('snapshots written bytes at capture and writes them on every replay', async (t) => {
      const { driver, cache, queue } = await fresh();
      const pipeline = await cache.pipeline(neg);
      const x = driver.createBuffer(8);
      const data = f32([7, 8]);
      const recording = queue.capture([
        { kind: 'write', buffer: x, data },
        kernelDispatch(neg, pipeline, { buffers: { [NEG_IN]: x, [NEG_OUT]: x }, ...negLaunch(2) }),
        { kind: 'read', buffer: x, byteLength: 8 },
        { kind: 'read', buffer: x, offset: 4, byteLength: 0 },
      ]);
      data.fill(0);
      const first = await queue.replay(recording);
      const second = await queue.replay(recording);
      t.deepEqual(floats(first[0]!), [-7, -8]);
      t.deepEqual(floats(second[0]!), [-7, -8], 'the write ran again before the kernel');
      t.equal(first[1]!.byteLength, 0);
      first[0]!.fill(1);
      t.deepEqual(
        floats((await queue.replay(recording))[0]!),
        [-7, -8],
        'results are fresh copies',
      );
      await driver.dispose();
    });

    it('orders replays with submissions, even while one is in flight', async (t) => {
      const { driver, queue, x, recording } = await negate();
      const order: string[] = [];
      const track = <T>(name: string, work: Promise<T>) =>
        work.then((value) => {
          order.push(name);
          return value;
        });
      const write = (values: number[]) =>
        queue.submit([{ kind: 'write', buffer: x, data: f32(values) }]);
      void track('w1', write([1, 1]));
      const first = track('r1', queue.replay(recording));
      void track('w2', write([2, 3]));
      const second = track('r2', queue.replay(recording));
      void track('w3', write([4, 5]));
      const third = track('r3', queue.replay(recording));
      const results = await Promise.all([first, second, third]);
      t.deepEqual(
        results.map((reads) => floats(reads[0]!)),
        [
          [-1, -1],
          [-2, -3],
          [-4, -5],
        ],
        'each replay saw the writes made before it, and no later one',
      );
      t.deepEqual(order, ['w1', 'r1', 'w2', 'r2', 'w3', 'r3']);
      await driver.dispose();
    });

    it('refuses what it could not submit, and recordings it cannot run', async (t) => {
      const { driver, cache, queue, pipeline, x, y, recording } = await negate();
      const other = driver.createQueue();
      const spare = driver.createBuffer(4);
      spare.close();
      t.throws(() => queue.capture([{ kind: 'read', buffer: spare, byteLength: 1 }]), /closed/);
      t.throws(() => queue.capture([{ kind: 'read', buffer: x, byteLength: 9 }]), /lie outside/);
      t.throws(() => queue.capture('nope' as never), /capture requires an array/);
      t.throws(() => other.replay(recording), /another queue/);
      t.throws(() => queue.replay({} as never), /not from this driver/);
      t.equal(driver.usage().recordings, 1, 'no refused capture was kept');
      const mine = await cache.pipeline(neg);
      const z = driver.createBuffer(8);
      const naming = queue.capture([
        kernelDispatch(neg, mine, { buffers: { [NEG_IN]: z, [NEG_OUT]: y }, ...negLaunch(2) }),
      ]);
      z.close();
      t.throws(() => queue.replay(naming), /names a buffer or pipeline that has been closed/);
      recording.close();
      t.throws(() => queue.replay(recording), /recording is closed/);
      other.close();
      t.throws(() => other.capture([]), /queue is closed/);
      queue.close();
      t.throws(() => queue.replay(naming), /queue is closed/);
      t.equal(driver.usage().pending, 0, 'nothing refused was submitted');
      naming.close();
      pipeline.close();
      await driver.dispose();
    });

    it('keeps its queue, buffers, and pipelines until it is closed', async (t) => {
      const { driver, queue, pipeline, x, y, recording } = await negate();
      const replaying = queue.replay(recording);
      x.close();
      y.close();
      pipeline.close();
      queue.close();
      recording.close();
      await replaying;
      t.deepEqual(driver.usage(), {
        buffers: 0,
        bufferBytes: 0,
        pipelines: 0,
        queues: 0,
        recordings: 0,
        pending: 0,
      });
      const kept = await negate();
      kept.x.close();
      kept.pipeline.close();
      kept.queue.close();
      t.equal(kept.driver.usage().buffers, 2, 'a closed buffer it names is kept');
      t.equal(kept.driver.usage().pipelines, 1, 'and a closed pipeline');
      t.equal(kept.driver.usage().queues, 1, 'and its closed queue');
      kept.recording.close();
      t.deepEqual(
        [kept.driver.usage().buffers, kept.driver.usage().pipelines, kept.driver.usage().queues],
        [1, 0, 0],
        'released with the recording, all but the open buffer',
      );
      await driver.dispose();
      await kept.driver.dispose();
    });

    it('is released by dispose, after replays in flight', async (t) => {
      const { driver, queue, x, recording } = await negate();
      await queue.submit([{ kind: 'write', buffer: x, data: f32([3, 4]) }]);
      const replaying = queue.replay(recording);
      const disposing = driver.dispose();
      t.throws(() => queue.replay(recording), /disposed/);
      t.throws(() => queue.capture([]), /disposed/);
      t.deepEqual(floats((await replaying)[0]!), [-3, -4], 'the replay in flight completed');
      await disposing;
      t.ok(recording.closed);
      t.equal(driver.usage().recordings, 0);
      t.equal(driver.usage().buffers, 0);
    });
  });

  describe(`${name}: lifetimes`, () => {
    it('keeps closed buffers and pipelines until submitted work settles', async (t) => {
      const { driver, cache, queue } = await fresh();
      const pipeline = await cache.pipeline(neg);
      const x = driver.createBuffer(8);
      const pending = queue.submit([
        { kind: 'write', buffer: x, data: f32([3, 4]) },
        kernelDispatch(neg, pipeline, { buffers: { [NEG_IN]: x, [NEG_OUT]: x }, ...negLaunch(2) }),
        { kind: 'read', buffer: x, byteLength: 8 },
      ]);
      x.close();
      pipeline.close();
      x.close();
      t.ok(x.closed && pipeline.closed);
      t.throws(() => queue.submit([{ kind: 'read', buffer: x, byteLength: 1 }]), /closed/);
      const [got] = await pending;
      t.deepEqual(floats(got!), [-3, -4], 'the submitted work still ran');
      t.equal(driver.usage().buffers, 0);
      t.equal(driver.usage().pipelines, 0);
      await driver.dispose();
    });

    it('refuses work on a closed queue but finishes what it has', async (t) => {
      const { driver, queue } = await fresh();
      const x = driver.createBuffer(4);
      const pending = queue.submit([
        { kind: 'write', buffer: x, data: new Uint8Array([1, 2, 3, 4]) },
        { kind: 'read', buffer: x, byteLength: 4 },
      ]);
      queue.close();
      t.ok(queue.closed);
      t.throws(() => queue.submit([]), /queue is closed/);
      t.deepEqual(Array.from((await pending)[0]!), [1, 2, 3, 4]);
      t.equal(driver.usage().queues, 0, 'released once its work settled');
      await driver.dispose();
    });

    it('drains work in flight on dispose, then releases everything', async (t) => {
      const { driver, cache, queue } = await fresh();
      const pipeline = await cache.pipeline(neg);
      const x = driver.createBuffer(8);
      driver.createBuffer(16);
      const pending = queue.submit([
        { kind: 'write', buffer: x, data: f32([1, 2]) },
        kernelDispatch(neg, pipeline, { buffers: { [NEG_IN]: x, [NEG_OUT]: x }, ...negLaunch(2) }),
        { kind: 'read', buffer: x, byteLength: 8 },
      ]);
      t.deepEqual(driver.usage(), {
        buffers: 2,
        bufferBytes: 24,
        pipelines: 1,
        queues: 1,
        recordings: 0,
        pending: 1,
      });
      const disposing = driver.dispose();
      t.equal(driver.dispose(), disposing, 'dispose is idempotent');
      t.ok(driver.disposed);
      t.throws(() => driver.createBuffer(4), /disposed/);
      t.throws(() => driver.createQueue(), /disposed/);
      t.throws(() => driver.compile(programFor(neg.ir, driver.info), layoutOf(neg.ir)), /disposed/);
      t.throws(() => queue.submit([]), /disposed/);
      t.deepEqual(floats((await pending)[0]!), [-1, -2], 'work in flight completed');
      await disposing;
      t.deepEqual(driver.usage(), {
        buffers: 0,
        bufferBytes: 0,
        pipelines: 0,
        queues: 0,
        recordings: 0,
        pending: 0,
      });
      t.ok(x.closed && pipeline.closed && queue.closed);
    });
  });
}
