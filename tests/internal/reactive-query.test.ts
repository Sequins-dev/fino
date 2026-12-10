import { describe, it } from 'fino:test/test';
import { reactiveQuery } from 'internal:signals/reactive-query';

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 10));
}

describe('reactiveQuery', () => {
  it('activates lazily, refreshes on invalidation, and cleans up on unsubscribe', async (t) => {
    let reads = 0;
    let trigger: (() => void) | null = null;
    let disposed = false;

    const signal = reactiveQuery<string | null>({
      initial: null,
      read: async () => `v${++reads}`,
      subscribe: (refresh) => {
        trigger = refresh;
        return {
          dispose() {
            disposed = true;
            trigger = null;
          },
        };
      },
    });

    t.equal(reads, 0, 'no read before first subscriber');
    t.equal(signal.get(), null, 'initial value returned synchronously');

    const observed: Array<string | null> = [];
    const unsubscribe = signal.subscribe((value) => observed.push(value));
    await tick();

    t.equal(reads, 1);
    t.equal(signal.get(), 'v1');

    (trigger as (() => void) | null)?.();
    await tick();
    t.equal(reads, 2);
    t.equal(signal.get(), 'v2');

    unsubscribe();
    t.equal(disposed, true, 'subscription disposed when last subscriber leaves');
    t.deepEqual(observed, ['v1', 'v2']);
  });

  it('ignores stale out-of-order reads when a newer read finishes first', async (t) => {
    let call = 0;
    let resolveFirst!: (value: string) => void;
    let trigger!: () => void;

    const signal = reactiveQuery<string>({
      initial: 'init',
      read: () => {
        call++;
        if (call === 1) {
          return new Promise<string>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve('fresh');
      },
      subscribe: (refresh) => {
        trigger = refresh;
        return () => {};
      },
    });

    const unsub = signal.subscribe(() => {});
    trigger();
    await tick();
    t.equal(signal.get(), 'fresh');

    resolveFirst('stale');
    await tick();
    t.equal(signal.get(), 'fresh', 'late stale resolution did not overwrite newer value');
    unsub();
  });

  it('supports reconcileMs polling and stops timer after unsubscribe', async (t) => {
    let count = 0;
    let cleaned = false;

    const signal = reactiveQuery<number>({
      initial: 0,
      read: async () => ++count,
      subscribe: () => () => {
        cleaned = true;
      },
      reconcileMs: 20,
    });

    const unsub = signal.subscribe(() => {});
    await new Promise((resolve) => setTimeout(resolve, 75));
    const afterPoll = count;
    t.ok(afterPoll >= 2, `reconcile timer polled reads (${afterPoll})`);

    unsub();
    t.equal(cleaned, true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    t.equal(count, afterPoll, 'no reads after unsubscribe');
  });

  it('isolates read failures, preserves last good value, and notifies onError', async (t) => {
    let fail = false;
    let version = 0;
    let trigger!: () => void;
    const errors: unknown[] = [];

    const signal = reactiveQuery<string>({
      initial: 'empty',
      read: async () => {
        if (fail) throw new Error('store unavailable');
        return `ok-${++version}`;
      },
      subscribe: (refresh) => {
        trigger = refresh;
        return () => {};
      },
      onError: (err) => errors.push(err),
    });

    const unsub = signal.subscribe(() => {});
    await tick();
    t.equal(signal.get(), 'ok-1');

    fail = true;
    trigger();
    await tick();
    t.equal(signal.get(), 'ok-1', 'last good value retained after failure');
    t.equal(errors.length, 1);

    fail = false;
    trigger();
    await tick();
    t.equal(signal.get(), 'ok-2', 'recovered on next refresh');
    unsub();
  });
});
