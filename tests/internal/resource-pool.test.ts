import { describe, it } from 'fino:test/test';
import { ResourcePool } from 'internal:concurrency/pool';

interface FakeConn {
  id: number;
  healthy: boolean;
  destroyed: boolean;
}

describe('ResourcePool<T>', () => {
  it('validates max option', (t) => {
    t.throws(
      () =>
        new ResourcePool<number>({
          max: 0,
          create: async () => 1,
          destroy: () => {},
        }),
      RangeError,
    );
    t.throws(
      () =>
        new ResourcePool<number>({
          max: 1.5,
          create: async () => 1,
          destroy: () => {},
        }),
      RangeError,
    );
  });

  it('allocates lazily, reuses idle resources, and enforces max capacity', async (t) => {
    let nextId = 0;
    const pool = new ResourcePool<FakeConn>({
      max: 2,
      create: async () => ({ id: ++nextId, healthy: true, destroyed: false }),
      destroy: (conn) => {
        conn.destroyed = true;
      },
    });

    t.equal(pool.size, 0, 'no resources allocated before first acquire');
    const a = await pool.acquire();
    const b = await pool.acquire();
    t.equal(a.id, 1);
    t.equal(b.id, 2);
    t.equal(pool.size, 2);
    t.equal(pool.idleCount, 0);

    pool.release(a);
    t.equal(pool.idleCount, 1);

    const reused = await pool.acquire();
    t.equal(reused, a, 'reused idle resource without allocating a third');
    t.equal(nextId, 2);

    pool.release(reused);
    pool.release(b);
    await pool.close();
    t.equal(a.destroyed, true);
    t.equal(b.destroyed, true);
  });

  it('serves queued waiters in strict FIFO order', async (t) => {
    let nextId = 0;
    const pool = new ResourcePool<FakeConn>({
      max: 1,
      create: async () => ({ id: ++nextId, healthy: true, destroyed: false }),
      destroy: (conn) => {
        conn.destroyed = true;
      },
    });

    const first = await pool.acquire();
    const order: string[] = [];

    const w1 = pool.acquire().then((conn) => {
      order.push('w1');
      return conn;
    });
    const w2 = pool.acquire().then((conn) => {
      order.push('w2');
      return conn;
    });
    const w3 = pool.acquire().then((conn) => {
      order.push('w3');
      return conn;
    });

    t.equal(pool.waitingCount, 3);
    pool.release(first);
    const c1 = await w1;
    t.equal(c1, first);
    pool.release(c1);
    const c2 = await w2;
    pool.release(c2);
    const c3 = await w3;
    pool.release(c3);

    t.deepEqual(order, ['w1', 'w2', 'w3'], 'waiters resolved in FIFO order');
    await pool.close();
  });

  it('evicts unhealthy resources on release and hands waiters a fresh resource', async (t) => {
    let nextId = 0;
    const pool = new ResourcePool<FakeConn>({
      max: 1,
      create: async () => ({ id: ++nextId, healthy: true, destroyed: false }),
      destroy: (conn) => {
        conn.destroyed = true;
      },
      isHealthy: (conn) => conn.healthy,
    });

    const c1 = await pool.acquire();
    const waiting = pool.acquire();
    c1.healthy = false;
    pool.release(c1);

    const c2 = await waiting;
    t.equal(c1.destroyed, true, 'unhealthy resource destroyed on release');
    t.equal(c2.id, 2, 'waiter received freshly allocated replacement');
    t.equal(pool.size, 1);

    pool.release(c2);
    await pool.close();
  });

  it('evicts resources that became unhealthy while parked idle', async (t) => {
    let nextId = 0;
    const pool = new ResourcePool<FakeConn>({
      max: 2,
      create: async () => ({ id: ++nextId, healthy: true, destroyed: false }),
      destroy: (conn) => {
        conn.destroyed = true;
      },
      isHealthy: (conn) => conn.healthy,
    });

    const c1 = await pool.acquire();
    pool.release(c1);
    c1.healthy = false;

    const c2 = await pool.acquire();
    t.equal(c1.destroyed, true, 'unhealthy idle resource evicted on checkout');
    t.equal(c2.id, 2, 'healthy replacement created');
    t.equal(pool.size, 1);

    pool.release(c2);
    await pool.close();
  });

  it('releases slot and wakes next waiter if create() fails', async (t) => {
    let attempts = 0;
    const pool = new ResourcePool<number>({
      max: 1,
      create: async () => {
        attempts++;
        if (attempts === 1) throw new Error('transient dial failure');
        return attempts;
      },
      destroy: () => {},
    });

    const first = pool.acquire();
    const second = pool.acquire();
    await t.rejects(() => first, /transient dial failure/);
    const value = await second;
    t.equal(value, 2, 'queued waiter recovered after first create() failed');
    pool.release(value);
    await pool.close();
  });

  it('use() releases resource on both resolution and rejection', async (t) => {
    let created = 0;
    const pool = new ResourcePool<number>({
      max: 1,
      create: async () => ++created,
      destroy: () => {},
    });

    const out = await pool.use(async (r) => r * 10);
    t.equal(out, 10);
    await t.rejects(
      () =>
        pool.use(async () => {
          throw new Error('boom');
        }),
      /boom/,
    );
    const next = await pool.acquire();
    t.equal(next, 1, 'same resource remained available after fn threw');
    pool.release(next);
    await pool.close();
  });

  it('close() drains idle resources, rejects waiters, destroys late releases, and supports asyncDispose', async (t) => {
    const destroyed: number[] = [];
    let nextId = 0;
    let releaseCreate!: () => void;
    let gateSecond = false;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });

    const pool = new ResourcePool<number>({
      max: 2,
      closedMessage: 'custom closed error',
      create: async () => {
        const id = ++nextId;
        if (gateSecond && id === 2) await createGate;
        return id;
      },
      destroy: (id) => {
        destroyed.push(id);
      },
    });

    const r1 = await pool.acquire();
    gateSecond = true;
    const inFlight = pool.acquire();
    const queued = pool.acquire();
    t.equal(pool.waitingCount, 1);

    const closeP = pool.close();
    await t.rejects(() => queued, /custom closed error/);
    releaseCreate();
    await t.rejects(() => inFlight, /custom closed error/);
    await closeP;

    t.equal(pool.closed, true);
    t.deepEqual(destroyed, [2], 'in-flight creation destroyed when pool closed mid-create');

    pool.release(r1);
    t.deepEqual(destroyed, [2, 1], 'checked-out resource destroyed on release after close');
    await t.rejects(() => pool.acquire(), /custom closed error/);

    // asyncDispose smoke test
    const disposed: number[] = [];
    {
      await using scoped = new ResourcePool<number>({
        max: 1,
        create: async () => 99,
        destroy: (id) => {
          disposed.push(id);
        },
      });
      await scoped.use(async (id) => id);
    }
    t.deepEqual(disposed, [99]);
  });

  it('decrements size only once when close() runs while create() is in flight', async (t) => {
    let releaseCreate!: () => void;
    let releaseDestroyIdle!: () => void;
    let nextId = 0;
    const createGate = new Promise<void>((r) => {
      releaseCreate = r;
    });
    const destroyIdleGate = new Promise<void>((r) => {
      releaseDestroyIdle = r;
    });

    const pool = new ResourcePool<number>({
      max: 3,
      create: async () => {
        const id = ++nextId;
        if (id === 3) await createGate;
        return id;
      },
      destroy: async (id) => {
        if (id === 2) await destroyIdleGate;
      },
    });

    const r1 = await pool.acquire();
    const r2 = await pool.acquire();
    pool.release(r2); // parked idle so close() awaits destroy(2) before setting #total = 0
    // Re-acquire r2 so next acquire creates id=3 while r1 is checked out and r2 is idle.
    const r2Again = await pool.acquire();
    const r3Promise = pool.acquire(); // starts creating id=3 -> size === 3
    pool.release(r2Again); // id=2 parked idle
    t.equal(pool.size, 3);

    // Start close(): #closed = true, awaits destroy(2), #total is still 3 until finally.
    const closePromise = pool.close();
    releaseCreate();
    await t.rejects(() => r3Promise, /resource pool is closed/);
    // Before #close() finishes, #open() must have decremented #total ONCE (3 -> 2), not twice (3 -> 1).
    t.equal(pool.size, 2, 'close-during-open decremented #total exactly once');

    releaseDestroyIdle();
    await closePromise;
    t.equal(pool.size, 0);
    pool.release(r1);
  });

  it('treats throwing isHealthy() as unhealthy on both acquire() and release()', async (t) => {
    let nextId = 0;
    const destroyed: number[] = [];
    let throwOnId: number | null = null;
    const pool = new ResourcePool<number>({
      max: 1,
      create: async () => ++nextId,
      destroy: (id) => {
        destroyed.push(id);
      },
      isHealthy: (id) => {
        if (id === throwOnId) throw new Error('health check failed');
        return true;
      },
    });

    // 1. Throw during release() must destroy resource, decrement size, and wake queued waiter.
    const first = await pool.acquire();
    const waiter = pool.acquire();
    throwOnId = first;
    pool.release(first);
    const second = await waiter;
    t.equal(second, 2, 'queued waiter received fresh replacement after isHealthy threw on release');
    t.deepEqual(destroyed, [1], 'resource destroyed when isHealthy threw on release');
    t.equal(pool.size, 1);

    // 2. Throw during acquire() on idle resource must destroy it, decrement size, and create replacement.
    throwOnId = null;
    pool.release(second);
    throwOnId = second;
    const third = await pool.acquire();
    t.equal(third, 3, 'acquire() allocated replacement after isHealthy threw on idle resource');
    t.deepEqual(destroyed, [1, 2], 'idle resource destroyed when isHealthy threw on acquire');
    t.equal(pool.size, 1);

    throwOnId = null;
    pool.release(third);
    await pool.close();
  });
});
