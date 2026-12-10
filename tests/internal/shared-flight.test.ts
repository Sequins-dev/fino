import { describe, it } from 'fino:test/test';
import { SharedOperation as AbortSharedOperation } from 'internal:abort';
import { SharedFlights, SharedOperation } from 'internal:shared-flight';

/** An operation that settles only when told to, recording the signal it got. */
function controllable<V>() {
  const calls: AbortSignal[] = [];
  let settle!: { resolve: (value: V) => void; reject: (error: unknown) => void };
  const start = (signal: AbortSignal) => {
    calls.push(signal);
    return new Promise<V>((resolve, reject) => {
      settle = { resolve, reject };
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  };
  return { calls, start, settle: () => settle };
}

describe('SharedFlights', () => {
  it('runs one operation for concurrent callers of a key and forgets it once settled', async (t) => {
    const flights = new SharedFlights<string>();
    const op = controllable<string>();
    const a = flights.run('k', op.start);
    const b = flights.run('k', op.start, new AbortController().signal);
    await Promise.resolve();
    t.equal(op.calls.length, 1);
    t.equal(flights.size, 1);
    op.settle().resolve('v');
    t.deepEqual(await Promise.all([a, b]), ['v', 'v']);
    t.equal(flights.size, 0);
    const c = flights.run('k', op.start);
    await Promise.resolve();
    t.equal(op.calls.length, 2, 'a later caller starts a fresh operation');
    op.settle().resolve('w');
    t.equal(await c, 'w');
  });

  it('aborts and forgets the operation only when every waiter has aborted', async (t) => {
    const flights = new SharedFlights<string>();
    const op = controllable<string>();
    const first = new AbortController();
    const second = new AbortController();
    const a = flights.run('k', op.start, first.signal);
    const b = flights.run('k', op.start, second.signal);
    await Promise.resolve();
    first.abort(new Error('first'));
    await t.rejects(() => a, /first/);
    t.equal(op.calls[0]!.aborted, false, 'one remaining waiter keeps it running');
    t.equal(flights.size, 1);
    second.abort(new Error('second'));
    await t.rejects(() => b, /second/);
    t.equal(op.calls[0]!.aborted, true);
    t.equal(flights.size, 0, 'forgotten before the aborted operation settles');
    const c = flights.run('k', op.start);
    await Promise.resolve();
    t.equal(op.calls.length, 2, 'a new caller does not join the aborted operation');
    t.equal(op.calls[1]!.aborted, false);
    op.settle().resolve('fresh');
    t.equal(await c, 'fresh');
  });

  it('a waiter without a signal keeps the operation alive', async (t) => {
    const flights = new SharedFlights<string>();
    const op = controllable<string>();
    const abortable = new AbortController();
    const a = flights.run('k', op.start);
    const b = flights.run('k', op.start, abortable.signal);
    await Promise.resolve();
    abortable.abort(new Error('gone'));
    await t.rejects(() => b, /gone/);
    t.equal(op.calls[0]!.aborted, false);
    op.settle().resolve('v');
    t.equal(await a, 'v');
  });

  it('rejects an already-aborted caller without starting or joining', async (t) => {
    const flights = new SharedFlights<string>();
    const op = controllable<string>();
    const aborted = AbortSignal.abort(new Error('early'));
    let returned: Promise<string> | undefined;
    t.doesNotThrow(() => {
      returned = flights.run('k', op.start, aborted);
    });
    await t.rejects(() => returned!, /early/);
    await Promise.resolve();
    t.equal(op.calls.length, 0);
    t.equal(flights.size, 0, 'nothing is left orphaned');
    const waiter = new AbortController();
    const live = flights.run('k', op.start, waiter.signal);
    await t.rejects(() => flights.run('k', op.start, aborted), /early/);
    waiter.abort(new Error('done'));
    await t.rejects(() => live, /done/);
    t.equal(op.calls[0]!.aborted, true, 'the early reject did not count as a waiter');
  });

  it('shares a failure with every waiter and forgets it, including a synchronous throw', async (t) => {
    const flights = new SharedFlights<string>();
    const op = controllable<string>();
    const a = flights.run('k', op.start);
    const b = flights.run('k', op.start);
    await Promise.resolve();
    op.settle().reject(new Error('boom'));
    await t.rejects(() => a, /boom/);
    await t.rejects(() => b, /boom/);
    t.equal(flights.size, 0);
    await t.rejects(
      () =>
        flights.run('k', () => {
          throw new Error('sync');
        }),
      /sync/,
    );
    t.equal(flights.size, 0);
  });

  it('keeps keys independent', async (t) => {
    const flights = new SharedFlights<string>();
    const one = controllable<string>();
    const two = controllable<string>();
    const ac = new AbortController();
    const a = flights.run('a', one.start, ac.signal);
    const b = flights.run('b', two.start);
    await Promise.resolve();
    ac.abort(new Error('a only'));
    await t.rejects(() => a, /a only/);
    t.equal(two.calls[0]!.aborted, false);
    two.settle().resolve('b');
    t.equal(await b, 'b');
  });

  it('re-exports SharedOperation from internal:abort and supports cached flights and generic keys', async (t) => {
    t.equal(SharedOperation, AbortSharedOperation, 'single SharedOperation implementation');

    const cached = new SharedFlights<string, number>({ cache: true });
    const op = controllable<string>();
    const first = cached.run(42, op.start);
    const second = cached.run(42, op.start);
    t.equal(op.calls.length, 1);
    op.settle().resolve('answer');
    t.deepEqual(await Promise.all([first, second]), ['answer', 'answer']);
    t.equal(cached.size, 1, 'cached value stays tracked');
    t.equal(await cached.run(42, op.start), 'answer', 'cached value served without re-running');
    t.equal(op.calls.length, 1);
    await t.rejects(
      () => cached.run(42, op.start, AbortSignal.abort(new Error('pre-aborted'))),
      /pre-aborted/,
      'already-aborted caller rejects even when a cached value exists',
    );

    const failOp = controllable<string>();
    const failRun = cached.run(99, failOp.start);
    failOp.settle().reject(new Error('transient'));
    await t.rejects(() => failRun, /transient/);
    t.equal(cached.size, 1, 'failed key is evicted while cached key remains');
    const retryRun = cached.run(99, failOp.start);
    failOp.settle().resolve('recovered');
    t.equal(await retryRun, 'recovered');
    t.equal(cached.size, 2);
  });
});
