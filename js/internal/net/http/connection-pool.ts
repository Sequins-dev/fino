/**
 * internal:net/http/connection-pool — a generic keyed connection pool.
 *
 * Every pooled HTTP transport (HTTP/1.1 keep-alive sockets, multiplexed
 * HTTP/2 sessions, and HTTP/3 QUIC sessions) is stored in a `ConnectionPool`
 * keyed by the caller's pool key (origin, security policy, and optional
 * client slot). The pool owns no protocol knowledge; a small policy tells it
 * whether a connection is still alive, whether it can take another request,
 * and how to close it.
 *
 * Contract:
 *
 * - `get()` never returns a dead connection. A connection the policy reports
 *   dead (closed, or idle past its transport's idle timeout) is removed and
 *   closed before anyone can reuse it. A draining connection (open, but
 *   refusing new requests after a GOAWAY) is retired instead: removed without
 *   closing, so the requests still in flight on it finish.
 * - `acquire()` deduplicates concurrent connects per key (single flight): one
 *   connect runs and every waiter shares its result. A waiter's abort signal
 *   abandons only that waiter; the connect keeps running and its connection
 *   is pooled for the next request rather than orphaned. A failed connect is
 *   reported to every waiter and leaves nothing behind. A connect still in
 *   flight when its key is evicted by `evictWhere()` or `closeAll()` is
 *   cancelled: the signal its connect received aborts, so the connect can stop
 *   at once and release what it holds; a connection that arrives anyway is
 *   closed, never pooled, and its waiters reject.
 * - `evict(key, conn)` is identity-checked: it removes the pool entry only when
 *   that exact connection is still the one pooled, so a request failing on an
 *   old connection cannot evict a newer connection other requests are using.
 * - `retire()` stops new requests from reaching a connection without closing
 *   it, so in-flight requests finish. The policy's `retire` hook then owns
 *   closing it once it drains; the same hook runs for draining connections
 *   and for one replaced by `add()`. Retired connections stay tracked under
 *   their key until they close, so `evictWhere()` and `closeAll()` still
 *   close them: shutting the pool down never leaves a draining session open.
 *
 * ```ts no_run
 * import { ConnectionPool } from 'internal:net/http/connection-pool';
 *
 * const pool = new ConnectionPool<{ closed: boolean; close(): void }>({
 *   isAlive: (conn) => !conn.closed,
 *   close: (conn) => conn.close(),
 * });
 * const { conn, created } = await pool.acquire('https://example.test:443', connect);
 * ```
 *
 * @internal
 */
import { withAbort, type AbortSource } from 'internal:abort';

/** Protocol knowledge the pool needs about its connections. */
export interface ConnectionPoolPolicy<C> {
  /** Whether `conn` can still carry traffic. Dead connections are evicted and closed. */
  isAlive(conn: C): boolean;
  /**
   * Whether `conn` can take another request now: an idle HTTP/1.1 socket, or
   * a multiplexed session below its stream limit. Defaults to always.
   */
  canAccept?(conn: C): boolean;
  /**
   * Whether a live `conn` refuses new requests but still carries in-flight
   * ones (HTTP/2 or HTTP/3 GOAWAY). Draining connections are retired, not
   * closed. Defaults to never.
   */
  isDraining?(conn: C): boolean;
  /**
   * Called once the pool stops handing out a still-open `conn` (draining,
   * replaced, or retired). The connection must close itself when its
   * in-flight work ends. Errors are ignored. Defaults to doing nothing.
   */
  retire?(conn: C): void;
  /** Release a connection's resources. Errors are ignored. */
  close(conn: C): void | Promise<void>;
}

/** Result of `ConnectionPool.acquire()`. */
export interface PoolAcquisition<C> {
  /** A live connection for the key. */
  conn: C;
  /** True when this call's connect produced `conn`; false when it was reused or shared. */
  created: boolean;
}

/** Keyed pool of reusable connections. See the module documentation for the contract. */
export class ConnectionPool<C> {
  #entries = new Map<string, C>();
  /** Retired connections still open, with the key they were pooled under. */
  #draining = new Map<C, string>();
  #pending = new Map<string, Promise<C>>();
  /** Cancellation flags of in-flight connects, set when their key is evicted. */
  #pendingCancel = new Map<string, AbortController>();
  #policy: ConnectionPoolPolicy<C>;
  #closed = false;

  /** Create a pool governed by `policy`. */
  constructor(policy: ConnectionPoolPolicy<C>) {
    this.#policy = policy;
  }

  #close(conn: C): Promise<void> {
    try {
      return Promise.resolve(this.#policy.close(conn)).catch(() => {});
    } catch {
      return Promise.resolve();
    }
  }

  #retire(key: string, conn: C): void {
    for (const [old] of this.#draining) {
      if (!this.#policy.isAlive(old)) this.#draining.delete(old);
    }
    this.#draining.set(conn, key);
    try {
      this.#policy.retire?.(conn);
    } catch {}
  }

  #live(key: string): C | undefined {
    const conn = this.#entries.get(key);
    if (conn === undefined) return undefined;
    if (!this.#policy.isAlive(conn)) {
      this.#entries.delete(key);
      void this.#close(conn);
      return undefined;
    }
    if (this.#policy.isDraining?.(conn) !== true) return conn;
    // Closing it would fail the requests it still carries.
    this.#entries.delete(key);
    this.#retire(key, conn);
    return undefined;
  }

  /** Return the pooled connection for `key` if it is alive and can accept a request. */
  get(key: string): C | undefined {
    const conn = this.#live(key);
    if (conn === undefined) return undefined;
    if (this.#policy.canAccept !== undefined && !this.#policy.canAccept(conn)) return undefined;
    return conn;
  }

  /** Whether a live connection is pooled under `key` (busy or not). */
  has(key: string): boolean {
    return this.#live(key) !== undefined;
  }

  /** Whether a live connection is pooled under `key` or a `key#…` sub-key. */
  hasPrefix(key: string): boolean {
    for (const entry of [...this.#entries.keys()]) {
      if ((entry === key || entry.startsWith(`${key}#`)) && this.#live(entry) !== undefined)
        return true;
    }
    return false;
  }

  /** Live pooled entries, for diagnostics and tests. */
  entries(): Array<[string, C]> {
    const out: Array<[string, C]> = [];
    for (const key of [...this.#entries.keys()]) {
      const conn = this.#live(key);
      if (conn !== undefined) out.push([key, conn]);
    }
    return out;
  }

  /**
   * Pool `conn` under `key`. A connection it replaces is retired, not closed,
   * because requests may still be in flight on it.
   */
  add(key: string, conn: C): void {
    if (this.#closed) {
      void this.#close(conn);
      return;
    }
    const replaced = this.#entries.get(key);
    this.#entries.set(key, conn);
    if (replaced !== undefined && replaced !== conn) this.#retire(key, replaced);
  }

  /**
   * Return a live, accepting connection for `key`, connecting at most once per
   * key at a time. See the module documentation for abort and failure rules.
   */
  async acquire(
    key: string,
    connect: (cancelled: AbortSource) => Promise<C>,
    signal?: AbortSource | null,
  ): Promise<PoolAcquisition<C>> {
    if (signal?.aborted) throw signal.reason;
    const existing = this.get(key);
    if (existing !== undefined) return { conn: existing, created: false };
    let pending = this.#pending.get(key);
    const created = pending === undefined;
    if (pending === undefined) {
      const cancel = new AbortController();
      this.#pendingCancel.set(key, cancel);
      const connecting: Promise<C> = (async () => {
        const conn = await connect(cancel.signal);
        if (cancel.signal.aborted || this.#closed) {
          void this.#close(conn);
          throw cancel.signal.aborted && cancel.signal.reason instanceof Error
            ? cancel.signal.reason
            : new Error('Connection pool was closed while connecting');
        }
        return conn;
      })();
      // Registered before any waiter continuation, so the connection is pooled
      // (or closed if cancelled/evicted before the microtask ran) by the time
      // waiters resume, even if every waiter has aborted.
      const pendingPromise: Promise<C> = connecting.then(
        (conn) => {
          if (this.#pending.get(key) === pendingPromise) {
            this.#pending.delete(key);
            this.#pendingCancel.delete(key);
          }
          if (cancel.signal.aborted || this.#closed) {
            void this.#close(conn);
            throw cancel.signal.aborted && cancel.signal.reason instanceof Error
              ? cancel.signal.reason
              : new Error('Connection pool was closed while connecting');
          }
          this.add(key, conn);
          return conn;
        },
        (err) => {
          if (this.#pending.get(key) === pendingPromise) {
            this.#pending.delete(key);
            this.#pendingCancel.delete(key);
          }
          throw err;
        },
      );
      // Avoid unhandled rejection if all waiters abort before connecting settles.
      pendingPromise.catch(() => {});
      pending = pendingPromise;
      this.#pending.set(key, pendingPromise);
    }
    const conn = await withAbort(() => pending, signal);
    return { conn, created };
  }

  /**
   * Forget `conn` without closing or retiring it, if it is still the one
   * pooled under `key`. For a caller that already owns and closes the
   * connection, so a second, later close cannot reach a descriptor number
   * since reused.
   */
  remove(key: string, conn: C): void {
    if (this.#entries.get(key) === conn) this.#entries.delete(key);
  }

  /** Retired connections that are still open, for diagnostics and tests. */
  draining(): C[] {
    const out: C[] = [];
    for (const [conn] of this.#draining) {
      if (this.#policy.isAlive(conn)) out.push(conn);
      else this.#draining.delete(conn);
    }
    return out;
  }

  /** Whether a connect for `key` is in flight. */
  connecting(key: string): boolean {
    return this.#pending.has(key);
  }

  /**
   * Stop new requests from reaching `conn` (or whatever `key` holds) without
   * closing it. Identity-checked when `conn` is given.
   */
  retire(key: string, conn?: C): C | undefined {
    const pooled = this.#entries.get(key);
    if (pooled === undefined || (conn !== undefined && pooled !== conn)) return undefined;
    this.#entries.delete(key);
    this.#retire(key, pooled);
    return pooled;
  }

  /**
   * Remove and close a connection. With `conn`, the pool entry is removed only
   * if it is still that connection, and `conn` itself is closed either way.
   */
  evict(key: string, conn?: C): Promise<void> {
    const pooled = this.#entries.get(key);
    const matches = pooled !== undefined && (conn === undefined || pooled === conn);
    if (matches) this.#entries.delete(key);
    const target = conn ?? (matches ? pooled : undefined);
    if (target !== undefined) this.#draining.delete(target);
    return target === undefined ? Promise.resolve() : this.#close(target);
  }

  /**
   * Close and remove every connection whose key matches `predicate`,
   * including retired connections still draining, and cancel matching
   * connects still in flight. Pass `{ connecting: false }` to leave those
   * connects running so their connections are pooled when they arrive.
   */
  async evictWhere(
    predicate: (key: string) => boolean,
    options: { connecting?: boolean } = {},
  ): Promise<void> {
    for (const key of options.connecting === false ? [] : [...this.#pending.keys()]) {
      if (!predicate(key)) continue;
      this.#pendingCancel.get(key)?.abort(new Error('Connection pool was closed while connecting'));
      this.#pending.delete(key);
      this.#pendingCancel.delete(key);
    }
    const closes: Promise<void>[] = [];
    for (const [key, conn] of [...this.#entries]) {
      if (!predicate(key)) continue;
      this.#entries.delete(key);
      closes.push(this.#close(conn));
    }
    for (const [conn, key] of [...this.#draining]) {
      if (!predicate(key)) continue;
      this.#draining.delete(conn);
      if (this.#policy.isAlive(conn)) closes.push(this.#close(conn));
    }
    await Promise.allSettled(closes);
  }

  /** Close and remove every pooled connection. The pool remains usable. */
  async closeAll(): Promise<void> {
    await this.evictWhere(() => true);
  }
}
