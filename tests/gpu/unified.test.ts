/**
 * Running a submission over shared memory: consecutive dispatches go to the
 * device as one batch, host operations wait for the batch before them, and a
 * failed batch stops the submission. A scripted device decides when each batch
 * completes.
 */
import { describe, it } from 'fino:test/test';
import type { NativeCommand } from 'internal:gpu/driver';
import { executeUnified } from 'internal:gpu/unified';
import { SerialExecutor } from 'internal:serial-executor';

type Command = NativeCommand<Uint8Array, string>;

const layout = { workgroup: [1, 1, 1] as const, bindings: 0, paramBytes: 0 };
const dispatch = (name: string): Command => ({
  kind: 'dispatch',
  pipeline: name,
  layout,
  buffers: [],
  params: null,
  groups: [1, 1, 1],
});

/** Memory whose device completes each batch only when `finish` is called. */
function scripted() {
  const events: string[] = [];
  const pending: { resolve: () => void; reject: (error: Error) => void }[] = [];
  const memory = {
    bytes: (buffer: Uint8Array) => buffer,
    trace: (command: Command) => events.push(`trace ${command.kind}`),
    dispatch: (batch: readonly { pipeline: string }[]) => {
      events.push(`batch ${batch.map((c) => c.pipeline).join(',')}`);
      return new Promise<void>((resolve, reject) => pending.push({ resolve, reject }));
    },
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  return { events, pending, memory, tick };
}

describe('gpu unified memory', () => {
  it('batches consecutive dispatches and runs host work only after them', async (t) => {
    const { events, pending, memory, tick } = scripted();
    const buffer = new Uint8Array(4);
    const run = executeUnified(
      [
        dispatch('a'),
        dispatch('b'),
        { kind: 'write', buffer, offset: 1, data: new Uint8Array([7]) },
        { kind: 'read', buffer, offset: 0, byteLength: 2 },
        dispatch('c'),
        { kind: 'copy', from: buffer, fromOffset: 1, to: buffer, toOffset: 3, byteLength: 1 },
        { kind: 'read', buffer, offset: 0, byteLength: 4 },
      ],
      memory,
    );
    await tick();
    t.deepEqual(events, ['trace dispatch', 'trace dispatch', 'batch a,b']);
    t.deepEqual(Array.from(buffer), [0, 0, 0, 0], 'the write waits for the batch');
    pending[0]!.resolve();
    await tick();
    t.deepEqual(events.slice(3), ['trace write', 'trace read', 'trace dispatch', 'batch c']);
    pending[1]!.resolve();
    const reads = await run;
    t.deepEqual(
      reads.map((r) => Array.from(r)),
      [
        [0, 7],
        [0, 7, 0, 7],
      ],
    );
    buffer.fill(1);
    t.deepEqual(Array.from(reads[0]!), [0, 7], 'reads are copies');
  });

  it('stops at a failed batch', async (t) => {
    const { events, pending, memory, tick } = scripted();
    const buffer = new Uint8Array(1);
    const run = executeUnified(
      [
        dispatch('a'),
        { kind: 'write', buffer, offset: 0, data: new Uint8Array([9]) },
        dispatch('b'),
      ],
      memory,
    );
    await tick();
    pending[0]!.reject(new Error('device fault'));
    await t.rejects(() => run, /device fault/);
    t.deepEqual(events, ['trace dispatch', 'batch a']);
    t.equal(buffer[0], 0);
  });

  it('runs nothing on the device for a submission without dispatches', async (t) => {
    const { events, memory } = scripted();
    t.deepEqual(await executeUnified([], memory), []);
    t.deepEqual(events, []);
  });
});

describe('gpu serial', () => {
  it('runs each task after the one before has settled, even if it failed', async (t) => {
    const executor = new SerialExecutor();
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const first = executor.run(async () => {
      await gate;
      order.push('first');
      throw new Error('first failed');
    });
    const second = executor.run(async () => {
      order.push('second');
      return 2;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    t.deepEqual(order, []);
    release();
    await t.rejects(() => first, /first failed/);
    t.equal(await second, 2);
    t.deepEqual(order, ['first', 'second']);
  });
});
