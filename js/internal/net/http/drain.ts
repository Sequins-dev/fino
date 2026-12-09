/**
 * internal:net/http/drain — request lifetimes and bounded server shutdown,
 * shared by the HTTP/1.1, HTTP/2, and HTTP/3 server drivers.
 *
 * Two mechanisms, each protocol-agnostic:
 *
 * - A `RequestScope` gives one server request a real `request.signal`. The
 *   driver aborts it when the peer abandons the request (an HTTP/1.1
 *   connection closing, an HTTP/2 `RST_STREAM`, an HTTP/3 `RESET_STREAM` or
 *   `STOP_SENDING`), and `abortableBody()` ties the response body to the same
 *   signal, so a stalled response stream is cancelled instead of being awaited
 *   forever.
 * - A `DrainGroup` tracks a server's live request scopes, handlers, and
 *   connections. `drain()` first aborts the group's `closing` signal, on
 *   which every driver winds down gracefully: idle connections close at once,
 *   HTTP/1.1 answers in-flight requests with `Connection: close`, HTTP/2 and
 *   HTTP/3 send GOAWAY and refuse new streams, and WebSockets send a 1001
 *   close frame. It waits for that up to a grace deadline, then aborts every
 *   remaining request, force-closes every remaining connection, and reports
 *   what it had to force. Nothing it waits on is unbounded.
 *
 * Drivers stay thin adapters: open a scope per request, report peer resets to
 * it, wrap the response body, and end the scope when the exchange is done.
 *
 * ```ts no_run
 * import { DrainGroup } from 'internal:net/http/drain';
 *
 * const drain = new DrainGroup();
 * const report = await drain.drain(allConnectionsDone, { timeoutMs: 10_000 });
 * if (report.forced.length > 0) console.warn(report.forced);
 * ```
 *
 * @internal
 */
import { AbortController, AbortSignal } from '../../../globals/abort.ts';
import { ReadableStream } from '../../../globals/webstreams.ts';
import { timeoutError } from 'internal:abort';
import type { Request } from '../../../net/http/index.ts';

/** What `drain()` had to force once the grace deadline passed. */
export interface ForcedWork {
  /** A request whose handler had not finished, or a connection still open. */
  kind: 'request' | 'connection';
  /** HTTP protocol of the request or connection. */
  protocol: string;
  /** Human-readable identity: `GET /path` for requests, the peer address for connections. */
  detail: string;
}

/** Outcome of `DrainGroup.drain()`. */
export interface DrainReport {
  /** True when the grace deadline passed with work still running. */
  timedOut: boolean;
  /** Requests aborted and connections force-closed after the deadline. */
  forced: ForcedWork[];
  /**
   * True when a handler or connection was still running `settleMs` after it
   * was aborted and closed (a handler ignoring its signal). `drain()`
   * resolves anyway; the stuck work is abandoned, not awaited.
   */
  abandoned: boolean;
}

/** Options for `DrainGroup.drain()`. */
export interface DrainOptions {
  /** Grace period for in-flight work to finish on its own. */
  timeoutMs: number;
  /**
   * How long to wait for work to wind down after it has been aborted and its
   * connections closed. Defaults to 1000 ms.
   */
  settleMs?: number;
}

/** A connection registered with a `DrainGroup`. */
export interface DrainConnection {
  /** Aborted when the connection is force-closed; drivers stop on it. */
  readonly signal: AbortSignal;
  /** Unregister once the connection has closed normally. */
  done(): void;
}

interface TrackedConnection {
  protocol: string;
  detail: string;
  controller: AbortController;
  close: () => void;
}

/**
 * The lifetime of one server request: its `request.signal`, and the work that
 * must stop when the request is abandoned.
 */
export class RequestScope {
  readonly #controller = new AbortController();
  readonly #body = new AbortController();
  readonly #group: DrainGroup | null;
  readonly protocol: string;
  readonly detail: string;
  #ended = false;

  /** Prefer `beginRequest()`, which also attaches the signal to the request. */
  constructor(group: DrainGroup | null, protocol: string, detail: string) {
    this.#group = group;
    this.protocol = protocol;
    this.detail = detail;
  }

  /** Aborted when the peer abandons the request or the server force-closes it. */
  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  /**
   * Aborted when the response body must stop: by `abort()`, but not by
   * `notify()`. Pass it to `abortableBody()`.
   */
  get bodySignal(): AbortSignal {
    return this.#body.signal;
  }

  /** Whether the exchange is still running. */
  get active(): boolean {
    return !this.#ended;
  }

  /**
   * Abandon the request: abort its signal, which also cancels a response body
   * wrapped with `abortableBody()`. No-op once the scope has ended.
   */
  abort(reason: unknown): void {
    if (this.#ended) return;
    if (!this.#controller.signal.aborted) this.#controller.abort(reason);
    if (!this.#body.signal.aborted) this.#body.abort(reason);
  }

  /**
   * Tell the handler the client has probably gone (abort `signal`) while
   * letting the response keep flowing. For an HTTP/1.1 EOF, which a
   * half-closing client also sends: if the client really left, the next write
   * fails and the driver then calls `abort()`. No-op once the scope has ended.
   */
  notify(reason: unknown): void {
    if (this.#ended || this.#controller.signal.aborted) return;
    this.#controller.abort(reason);
  }

  /** Mark the exchange finished. A later `abort()` does nothing. Idempotent. */
  end(): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#group?._release(this);
  }
}

/**
 * Open a scope for a server request and make its signal the request's
 * `request.signal`. `group` may be null for a driver run outside a server.
 */
export function beginRequest(
  group: DrainGroup | null | undefined,
  request: Request,
  protocol: string,
): RequestScope {
  let path = request.url;
  try {
    const url = new URL(request.url);
    path = url.pathname + url.search;
  } catch {}
  const scope = new RequestScope(group ?? null, protocol, `${request.method} ${path}`);
  request._attachSignal(scope.signal);
  group?._track(scope);
  return scope;
}

/** The reason a request is aborted when its client goes away. */
export function clientGone(protocol: string, how: string): Error {
  return Object.assign(new Error(`HTTP client abandoned the request (${how})`), {
    name: 'AbortError',
    protocol,
  });
}

/**
 * The live requests and connections of one server, and its bounded shutdown.
 */
export class DrainGroup {
  readonly #scopes = new Set<RequestScope>();
  readonly #connections = new Set<TrackedConnection>();
  readonly #handlers = new Set<Promise<unknown>>();
  readonly #closing = new AbortController();

  /**
   * Aborted when the server starts closing. Drivers observe it to stop
   * accepting new work and close connections as soon as they are idle.
   */
  get closing(): AbortSignal {
    return this.#closing.signal;
  }

  /** Abort `closing`. Idempotent; `drain()` calls it first. */
  beginClose(): void {
    if (this.#closing.signal.aborted) return;
    const reason = new Error('HTTP server is closing');
    reason.name = 'AbortError';
    this.#closing.abort(reason);
  }

  /**
   * Run `fn` once the server starts closing (at once if it already has).
   * Returns a function that cancels the registration.
   */
  onClosing(fn: () => void): () => void {
    const signal = this.#closing.signal;
    if (signal.aborted) {
      fn();
      return () => {};
    }
    signal.addEventListener('abort', fn, { once: true });
    return () => signal.removeEventListener('abort', fn);
  }

  /**
   * Track a running request handler so `drain()` can tell whether it stopped
   * after being aborted. Returns `handler` unchanged.
   */
  trackHandler<T>(handler: Promise<T>): Promise<T> {
    this.#handlers.add(handler);
    const forget = () => {
      this.#handlers.delete(handler);
    };
    handler.then(forget, forget);
    return handler;
  }

  /** Number of request handlers that have not returned. */
  get activeHandlers(): number {
    return this.#handlers.size;
  }

  /** @internal Called by `beginRequest()`. */
  _track(scope: RequestScope): void {
    this.#scopes.add(scope);
  }

  /** @internal Called by `RequestScope.end()`. */
  _release(scope: RequestScope): void {
    this.#scopes.delete(scope);
  }

  /** Number of requests whose exchange has not finished. */
  get activeRequests(): number {
    return this.#scopes.size;
  }

  /** Number of registered connections still open. */
  get activeConnections(): number {
    return this.#connections.size;
  }

  /**
   * Register a connection. `close` must release it at once (close the socket
   * or QUIC connection); the returned signal is aborted first so the driver
   * stops waiting on I/O that the close strands.
   */
  connection(protocol: string, detail: string, close: () => void): DrainConnection {
    const tracked: TrackedConnection = {
      protocol,
      detail,
      controller: new AbortController(),
      close,
    };
    this.#connections.add(tracked);
    return {
      signal: tracked.controller.signal,
      done: () => {
        this.#connections.delete(tracked);
      },
    };
  }

  /**
   * Begin closing, then wait for `work` (the server's in-flight connections)
   * up to `timeoutMs`. If it is still running then, abort every live request,
   * force-close every live connection, and wait at most `settleMs` more for
   * the connections and tracked handlers to stop. Always resolves.
   */
  async drain(work: Promise<unknown>, options: DrainOptions): Promise<DrainReport> {
    this.beginClose();
    const finished = work.then(
      () => true,
      () => true,
    );
    if (await within(finished, options.timeoutMs)) {
      return { timedOut: false, forced: [], abandoned: false };
    }
    const reason = timeoutError(
      `HTTP server closed before the request finished (closeTimeoutMs ${options.timeoutMs})`,
    );
    const forced: ForcedWork[] = [];
    for (const scope of [...this.#scopes]) {
      forced.push({ kind: 'request', protocol: scope.protocol, detail: scope.detail });
      scope.abort(reason);
      scope.end();
    }
    for (const conn of [...this.#connections]) {
      forced.push({ kind: 'connection', protocol: conn.protocol, detail: conn.detail });
      this.#connections.delete(conn);
      conn.controller.abort(reason);
      try {
        conn.close();
      } catch {}
    }
    const handlers = Promise.allSettled([...this.#handlers]);
    const settled = await within(
      Promise.all([finished, handlers]).then(() => true),
      options.settleMs ?? 1_000,
    );
    return { timedOut: true, forced, abandoned: !settled };
  }
}

/** Resolve true if `promise` settles within `ms`, false otherwise. */
function within(promise: Promise<boolean>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), Math.max(0, ms));
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Race `promise` against `signal`: reject with `signal.reason` on abort.
 * For a driver waiting on I/O that a forced close would strand.
 */
export function raceAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | null | undefined,
): Promise<T> {
  if (signal === null || signal === undefined) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Wrap a response body so that aborting `signal` stops it at once: a pending
 * read rejects with `signal.reason` and the underlying stream is cancelled, so
 * the handler producing it is told to stop. The writer then fails the response
 * instead of terminating it as if it were complete.
 */
export function abortableBody(
  body: ReadableStream | AsyncIterable<Uint8Array>,
  signal: AbortSignal,
): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      let finished = false;
      let cancelUnderlying: (reason: unknown) => void;
      let nextChunk: () => Promise<IteratorResult<Uint8Array>>;
      let release: () => void;
      if (body instanceof ReadableStream) {
        const reader = body.getReader() as {
          read(): Promise<IteratorResult<Uint8Array>>;
          cancel(reason?: unknown): Promise<void>;
          releaseLock(): void;
        };
        cancelUnderlying = (reason) => void reader.cancel(reason).catch(() => {});
        nextChunk = () => reader.read();
        release = () => {
          try {
            reader.releaseLock();
          } catch {}
        };
      } else {
        const iterator = body[Symbol.asyncIterator]();
        cancelUnderlying = (reason) =>
          void Promise.resolve(iterator.return?.(reason)).catch(() => {});
        nextChunk = () => iterator.next();
        release = () => {};
      }
      let rejectPending: ((reason: unknown) => void) | null = null;
      const onAbort = () => {
        if (finished) return;
        finished = true;
        cancelUnderlying(signal.reason);
        rejectPending?.(signal.reason);
        rejectPending = null;
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
      const finish = () => {
        if (finished) return;
        finished = true;
        signal.removeEventListener('abort', onAbort);
        release();
      };
      return {
        next(): Promise<IteratorResult<Uint8Array>> {
          if (signal.aborted) return Promise.reject(signal.reason);
          if (finished) return Promise.resolve({ done: true, value: undefined });
          return new Promise<IteratorResult<Uint8Array>>((resolve, reject) => {
            rejectPending = reject;
            nextChunk().then(
              (result) => {
                rejectPending = null;
                if (signal.aborted) return reject(signal.reason);
                if (result.done) finish();
                resolve(result);
              },
              (error: unknown) => {
                rejectPending = null;
                finish();
                reject(error);
              },
            );
          });
        },
        return(value?: unknown): Promise<IteratorResult<Uint8Array>> {
          if (!finished) {
            finished = true;
            signal.removeEventListener('abort', onAbort);
            cancelUnderlying(value);
          }
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };
}
