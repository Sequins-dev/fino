/**
 * internal:net/http/connection-pool and internal:net/http/alt-svc: the generic
 * keyed pool shared by HTTP/1.1, HTTP/2, and HTTP/3 (single-flight connects,
 * liveness before reuse, identity-checked eviction, abort isolation) and the
 * RFC 7838 Alt-Svc cache (parsing, max-age, clear, broken-alternative backoff).
 */
import { describe, it } from 'fino:test/test';
import { ConnectionPool } from 'internal:net/http/connection-pool';
import type { AbortSource } from 'internal:abort';
import { AltSvcCache, parseAltSvc } from 'internal:net/http/alt-svc';

interface FakeConn {
  id: number;
  alive: boolean;
  busy: boolean;
  closed: boolean;
}

function fakePool() {
  let seq = 0;
  const closed: number[] = [];
  const pool = new ConnectionPool<FakeConn>({
    isAlive: (conn) => conn.alive,
    canAccept: (conn) => !conn.busy,
    close: (conn) => {
      conn.closed = true;
      closed.push(conn.id);
    },
  });
  const make = (): FakeConn => ({ id: ++seq, alive: true, busy: false, closed: false });
  return { pool, make, closed };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('ConnectionPool', () => {
  it('runs one connect for concurrent acquires of a key and shares it', async (t) => {
    const { pool, make } = fakePool();
    let connects = 0;
    const gate = deferred<FakeConn>();
    const connect = () => {
      connects++;
      return gate.promise;
    };
    const a = pool.acquire('k', connect);
    const b = pool.acquire('k', connect);
    t.ok(pool.connecting('k'));
    const conn = make();
    gate.resolve(conn);
    const [first, second] = await Promise.all([a, b]);
    t.equal(connects, 1, 'one connect');
    t.equal(first.conn, conn);
    t.equal(second.conn, conn, 'the second waiter shares it');
    t.equal(first.created, true);
    t.equal(second.created, false);
    t.equal((await pool.acquire('k', connect)).conn, conn, 'later acquires reuse it');
    t.equal(connects, 1);
  });

  it('an aborted waiter does not cancel or orphan the shared connect', async (t) => {
    const { pool, make } = fakePool();
    const gate = deferred<FakeConn>();
    const controller = new AbortController();
    const waiting = pool.acquire('k', () => gate.promise, controller.signal);
    const reason = new Error('gave up');
    controller.abort(reason);
    await t.rejects(
      () => waiting,
      (error: unknown) => error === reason,
    );
    const conn = make();
    gate.resolve(conn);
    await Promise.resolve();
    await Promise.resolve();
    t.equal(pool.get('k'), conn, 'the connection is pooled for the next request');
    t.equal(conn.closed, false);
  });

  it('reports a failed connect to every waiter and pools nothing', async (t) => {
    const { pool } = fakePool();
    const gate = deferred<FakeConn>();
    const a = pool.acquire('k', () => gate.promise);
    const b = pool.acquire('k', () => gate.promise);
    const failure = new Error('refused');
    gate.reject(failure);
    await t.rejects(
      () => a,
      (error: unknown) => error === failure,
    );
    await t.rejects(
      () => b,
      (error: unknown) => error === failure,
    );
    t.equal(pool.connecting('k'), false);
    t.equal(pool.has('k'), false);
  });

  it('evicts and closes a dead connection before anyone reuses it', async (t) => {
    const { pool, make, closed } = fakePool();
    const old = make();
    pool.add('k', old);
    old.alive = false;
    t.equal(pool.get('k'), undefined, 'a dead connection is never returned');
    t.deepEqual(closed, [old.id], 'and it is closed');
    const fresh = make();
    const { conn, created } = await pool.acquire('k', async () => fresh);
    t.equal(conn, fresh);
    t.equal(created, true, 'acquire connects anew');
  });

  it('identity-checked eviction never removes a newer connection', async (t) => {
    const { pool, make, closed } = fakePool();
    const stale = make();
    const current = make();
    pool.add('k', current);
    await pool.evict('k', stale);
    t.equal(pool.get('k'), current, 'the pooled connection survives');
    t.deepEqual(closed, [stale.id], 'only the failed connection is closed');
    await pool.evict('k', current);
    t.equal(pool.has('k'), false);
  });

  it('retire stops new requests without closing; canAccept gates busy connections', async (t) => {
    const { pool, make, closed } = fakePool();
    const conn = make();
    pool.add('k', conn);
    conn.busy = true;
    t.equal(pool.get('k'), undefined, 'a busy connection is not handed out');
    t.ok(pool.has('k'), 'but it is still pooled');
    conn.busy = false;
    t.equal(pool.retire('k'), conn);
    t.equal(pool.has('k'), false);
    t.deepEqual(closed, [], 'retire leaves in-flight requests running');
  });

  it('evictWhere and closeAll close matching connections', async (t) => {
    const { pool, make, closed } = fakePool();
    const a = make();
    const b = make();
    pool.add('slot-1|x', a);
    pool.add('slot-2|x', b);
    await pool.evictWhere((key) => key.startsWith('slot-1|'));
    t.deepEqual(closed, [a.id]);
    t.ok(pool.hasPrefix('slot-2|x'));
    await pool.closeAll();
    t.deepEqual(closed, [a.id, b.id]);
  });

  it('never pools a connect that finishes after closeAll or a matching evictWhere', async (t) => {
    const { pool, make, closed } = fakePool();
    const pending = deferred<FakeConn>();
    const waiter = pool.acquire('k', () => pending.promise);
    await pool.closeAll();
    const late = make();
    pending.resolve(late);
    await t.rejects(() => waiter, /closed while connecting/);
    t.ok(late.closed, 'the late connection is closed');
    t.deepEqual(closed, [late.id]);
    t.notOk(pool.has('k'), 'nothing was pooled');
    t.notOk(pool.connecting('k'));

    const other = deferred<FakeConn>();
    const kept = pool.acquire('slot-2|x', () => other.promise);
    const dropped = deferred<FakeConn>();
    const evicted = pool.acquire('slot-1|x', () => dropped.promise);
    await pool.evictWhere((key) => key.startsWith('slot-1|'));
    t.notOk(pool.connecting('slot-1|x'));
    t.ok(pool.connecting('slot-2|x'), 'a non-matching connect is left alone');
    const fresh = make();
    other.resolve(fresh);
    t.equal((await kept).conn, fresh);
    t.ok(pool.has('slot-2|x'));
    dropped.resolve(make());
    await t.rejects(() => evicted, /closed while connecting/);
    t.notOk(pool.has('slot-1|x'));
  });
});

describe('ConnectionPool — cancelling connects in flight', () => {
  it('aborts the signal a connect received when closeAll or a matching evictWhere runs', async (t) => {
    const { pool } = fakePool();
    const signals = new Map<string, AbortSource>();
    // A connect that ends only when cancelled, like a QUIC handshake whose
    // endpoint is closed.
    const connect = (key: string) => (cancelled: AbortSource) => {
      signals.set(key, cancelled);
      return new Promise<FakeConn>((_, reject) =>
        cancelled.addEventListener('abort', () => reject(cancelled.reason), { once: true }),
      );
    };
    const one = pool.acquire('slot-1|x', connect('slot-1|x'));
    const two = pool.acquire('slot-2|x', connect('slot-2|x'));
    t.notOk(signals.get('slot-1|x')!.aborted, 'not cancelled before eviction');
    await pool.evictWhere((key) => key.startsWith('slot-1|'));
    t.ok(signals.get('slot-1|x')!.aborted, 'the evicted connect is cancelled');
    t.notOk(signals.get('slot-2|x')!.aborted, 'a non-matching connect is not');
    await t.rejects(() => one, /closed while connecting/);
    await pool.closeAll();
    t.ok(signals.get('slot-2|x')!.aborted, 'closeAll cancels every connect');
    await t.rejects(() => two, /closed while connecting/);
  });

  it('leaves connects running and pools them when evictWhere skips connecting', async (t) => {
    const { pool, make } = fakePool();
    const gate = deferred<FakeConn>();
    let signal!: { aborted: boolean };
    const waiter = pool.acquire('k', (cancelled) => {
      signal = cancelled;
      return gate.promise;
    });
    await pool.evictWhere(() => true, { connecting: false });
    t.notOk(signal.aborted, 'the connect is not cancelled');
    t.ok(pool.connecting('k'), 'and is still in flight');
    const conn = make();
    gate.resolve(conn);
    t.equal((await waiter).conn, conn);
    t.ok(pool.has('k'), 'its connection is pooled');
  });

  it('closes and does not pool a connect that resolves in the same tick as closeAll', async (t) => {
    const { pool, make } = fakePool();
    const gate = deferred<FakeConn>();
    const waiter = pool.acquire('k', () => gate.promise);
    const conn = make();
    // Resolve connect first, then closeAll before the continuation microtask runs.
    gate.resolve(conn);
    await pool.closeAll();
    await t.rejects(() => waiter, /closed while connecting/);
    t.equal(conn.closed, true, 'resolved connection is closed after closeAll');
    t.equal(pool.entries().length, 0, 'pool remains empty');
  });
});

describe('ConnectionPool — draining and retire', () => {
  function drainingPool() {
    const closed: number[] = [];
    const retired: number[] = [];
    const draining = new Set<number>();
    let seq = 0;
    const pool = new ConnectionPool<FakeConn>({
      isAlive: (conn) => conn.alive,
      isDraining: (conn) => draining.has(conn.id),
      close: (conn) => {
        conn.closed = true;
        closed.push(conn.id);
      },
      retire: (conn) => {
        retired.push(conn.id);
      },
    });
    const make = (): FakeConn => ({ id: ++seq, alive: true, busy: false, closed: false });
    return { pool, make, closed, retired, draining };
  }

  it('retires a draining connection from new requests without closing it', async (t) => {
    const { pool, make, closed, retired, draining } = drainingPool();
    const conn = make();
    pool.add('k', conn);
    draining.add(conn.id);
    t.equal(pool.get('k'), undefined, 'a draining connection takes no new requests');
    t.equal(pool.has('k'), false, 'it leaves the pool');
    t.deepEqual(retired, [conn.id], 'the retire hook owns its drain');
    t.deepEqual(closed, [], 'in-flight requests are not cut off');
    const next = make();
    const { conn: acquired, created } = await pool.acquire('k', async () => next);
    t.equal(acquired, next, 'the next acquire dials a fresh connection');
    t.equal(created, true);
    t.deepEqual(retired, [conn.id], 'retired once');
  });

  it('retires a replaced connection instead of closing it', (t) => {
    const { pool, make, closed, retired } = drainingPool();
    const first = make();
    const second = make();
    pool.add('k', first);
    pool.add('k', second);
    t.equal(pool.get('k'), second);
    t.deepEqual(retired, [first.id]);
    t.deepEqual(closed, []);
    pool.add('k', second);
    t.deepEqual(retired, [first.id], 're-adding the same connection retires nothing');
  });

  it('retire() is identity-checked and evict() closes without the retire hook', async (t) => {
    const { pool, make, closed, retired } = drainingPool();
    const conn = make();
    pool.add('k', conn);
    t.equal(pool.retire('k', make()), undefined, 'a stale connection cannot retire the pooled one');
    t.equal(pool.get('k'), conn);
    t.equal(pool.retire('k'), conn);
    t.deepEqual(retired, [conn.id]);
    const other = make();
    pool.add('j', other);
    await pool.evict('j');
    t.deepEqual(closed, [other.id], 'evict closes');
    t.deepEqual(retired, [conn.id], 'evict does not also run the retire hook');
  });

  it('closeAll() and evictWhere() also close retired connections still draining', async (t) => {
    const { pool, make, closed, draining } = drainingPool();
    const a = make();
    const b = make();
    const gone = make();
    pool.add('a#1', a);
    pool.add('b#1', b);
    pool.add('g#1', gone);
    for (const conn of [a, b, gone]) draining.add(conn.id);
    t.equal(pool.get('a#1'), undefined);
    t.equal(pool.get('b#1'), undefined);
    t.equal(pool.get('g#1'), undefined);
    t.deepEqual(
      pool.draining().map((conn) => conn.id),
      [a.id, b.id, gone.id],
      'retired connections stay tracked',
    );
    t.deepEqual(closed, [], 'retiring closes nothing');
    gone.alive = false;
    t.deepEqual(
      pool.draining().map((conn) => conn.id),
      [a.id, b.id],
      'a retired connection that closed itself is dropped',
    );
    await pool.evictWhere((key) => key.startsWith('a#'));
    t.deepEqual(closed, [a.id], 'evictWhere closes only matching retired connections');
    await pool.closeAll();
    t.deepEqual(closed, [a.id, b.id], 'closeAll closes the rest, and never the dead one');
    t.deepEqual(pool.draining(), []);
  });
});

describe('Alt-Svc (RFC 7838)', () => {
  const origin = 'https://example.test:443';

  it('parses alternatives, quoting, default host, ma, and clear', (t) => {
    const parsed = parseAltSvc(
      'h3=":8443"; ma=60, h3="alt.example.test:443"; persist=1, h2=":443", bad, h3=":0"',
      origin,
      1_000,
    );
    t.deepEqual(parsed, [
      { protocol: 'h3', host: 'example.test', port: 8443, expiresAt: 61_000 },
      { protocol: 'h3', host: 'alt.example.test', port: 443, expiresAt: 86_401_000 },
      { protocol: 'h2', host: 'example.test', port: 443, expiresAt: 86_401_000 },
    ]);
    t.equal(parseAltSvc(' Clear ', origin), 'clear');
  });

  it('expires entries after ma and replaces them on the next field', (t) => {
    let now = 0;
    const cache = new AltSvcCache({ now: () => now });
    cache.learn(origin, 'h3=":8443"; ma=10');
    t.equal(cache.lookup(origin)?.port, 8443);
    cache.learn(origin, 'h3=":9443"; ma=10');
    t.equal(cache.lookup(origin)?.port, 9443, 'a new field replaces the old alternatives');
    now = 10_000;
    t.equal(cache.lookup(origin), null, 'expired at ma');
    cache.learn(origin, 'h3=":9443"; ma=0');
    t.equal(cache.lookup(origin), null, 'ma=0 is immediately stale');
    cache.learn(origin, 'h3=":9443"');
    t.equal(cache.learn(origin, 'clear'), 'clear');
    t.equal(cache.lookup(origin), null, 'clear removes the origin');
  });

  it('skips a broken alternative with doubling backoff, even when re-advertised', (t) => {
    let now = 0;
    const cache = new AltSvcCache({ now: () => now, brokenBaseMs: 1_000, brokenMaxMs: 3_000 });
    cache.learn(origin, 'h3=":8443", h3="alt.example.test:443"');
    const first = cache.lookup(origin)!;
    t.equal(cache.markBroken(origin, first), 1_000);
    t.equal(cache.lookup(origin)?.host, 'alt.example.test', 'the next alternative is used');
    cache.learn(origin, 'h3=":8443"');
    t.equal(cache.lookup(origin), null, 're-learning does not clear the broken mark');
    now = 1_000;
    t.equal(cache.lookup(origin)?.port, 8443, 'usable again after the backoff');
    t.equal(cache.markBroken(origin, first), 2_000, 'the next failure doubles the backoff');
    now = 3_000;
    t.equal(cache.markBroken(origin, first), 3_000, 'capped at brokenMaxMs');
    cache.markWorking(origin, first);
    t.equal(cache.lookup(origin)?.port, 8443, 'a success resets the backoff');
  });

  it('counts failures reported during an active backoff once', (t) => {
    let now = 0;
    const cache = new AltSvcCache({ now: () => now, brokenBaseMs: 1_000, brokenMaxMs: 60_000 });
    cache.learn(origin, 'h3=":8443"');
    const alt = cache.lookup(origin)!;
    t.equal(cache.markBroken(origin, alt), 1_000);
    now = 400;
    t.equal(cache.markBroken(origin, alt), 600, 'a concurrent waiter only sees the time left');
    t.equal(cache.markBroken(origin, alt), 600);
    now = 1_000;
    t.equal(cache.markBroken(origin, alt), 2_000, 'the next real failure doubles once');
  });

  it('ignores Alt-Svc alternatives targeting WHATWG blocked ports', (t) => {
    const parsed = parseAltSvc('h3=":53", h3="127.0.0.1:22", h3=":25", h3=":8443"', origin, 0);
    t.ok(Array.isArray(parsed), 'returns an array of allowed alternatives');
    if (Array.isArray(parsed)) {
      t.equal(parsed.length, 1, 'blocked ports 53, 22, 25 are skipped');
      t.equal(parsed[0]!.port, 8443, 'safe port 8443 is retained');
    }
    const cache = new AltSvcCache({ now: () => 0 });
    cache.learn(origin, 'h3=":53"');
    t.equal(cache.lookup(origin), null, 'blocked-port-only Alt-Svc yields no alternative');
  });
});
