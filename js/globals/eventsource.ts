/**
 * EventSource global for Server-Sent Events (SSE) clients.
 *
 * Implements the browser-shaped EventSource client over Fino's shared
 * `internal:net/http/transport` engine. The global handles connection
 * management, automatic reconnection with Last-Event-ID resumption, and
 * EventTarget-based event dispatch. It extends EventTarget so
 * `addEventListener()` / `removeEventListener()` work as expected.
 *
 * Transport-agnostic SSE parser and formatter primitives are documented in
 * `fino:net/http/eventstream`.
 *
 * Learn more:
 * - EventSource / SSE specification:
 *   https://html.spec.whatwg.org/multipage/server-sent-events.html
 *
 * ## Example
 *
 * ```ts no_run
 *   const es = new EventSource('http://localhost:3000/events');
 *   es.onopen    = () => { ... };
 *   es.onmessage = (e) => { console.log(e.data); };
 *   es.onerror   = (e) => { ... };
 *   es.addEventListener('update', (e) => { ... });
 *   // later:
 *   es.close();
 * ```
 *
 * ## SSE wire format
 *
 * Each event is one or more field lines followed by a blank line:
 *   event: <type>\n       ← optional; defaults to "message"
 *   data: <line1>\n
 *   data: <line2>\n       ← multi-line data: joined with "\n"
 *   id: <id>\n            ← optional; updates lastEventId buffer
 *   retry: <ms>\n         ← optional; integer ms reconnection interval
 *   \n                    ← blank line dispatches the event
 *
 * ## EventSource reconnection (WHATWG spec + pragmatic additions)
 *
 * - Reconnects on: EOF (stream ended normally), network errors, and HTTP
 *   status codes 429, 500, 502, 503, 504 (retriable errors).
 * - Follows HTTP redirects for 301, 302, 303, 307, and 308 responses via
 *   `HttpTransport`, resolving relative `Location` values against the current
 *   request URL. Redirects are capped at 20 hops and fail closed.
 * - Does NOT reconnect on: wrong Content-Type, other HTTP error statuses, or
 *   redirect loop/invalid redirect failures.
 * - HTTP 204 closes the stream gracefully without reconnecting.
 * - Reconnection uses a configurable retry interval (default: 3000ms),
 *   updated dynamically by `retry:` fields in the event stream.
 * - The `Last-Event-ID` header is sent on every reconnect attempt once any
 *   `id:` field has been seen — including an empty `id:` field, which is sent
 *   as an empty header value per the WHATWG spec rather than omitted.
 *
 * ## Credentials, CORS, and TLS
 *
 * This is a server-side EventSource implementation. It supports explicit
 * caller-provided headers for credentials such as bearer tokens or `Cookie`,
 * but it does not implement browser cookie credential modes, an implicit
 * cookie jar, or browser CORS enforcement. `Set-Cookie` response headers are
 * ignored. TLS verification is enabled by default for `https:` URLs.
 */
import { Headers } from '../net/http/index.ts';
import type { SseEvent } from '../net/http/eventstream.ts';
import { EventSourceReader } from '../net/http/eventstream.ts';
import { HttpRedirectError, HttpTransport } from '../internal/net/http/transport.ts';
import * as loop from '../internal/runtime/loop.ts';
import { EventTarget, Event } from './eventtarget.ts';
import { MessageEvent } from './messaging.ts';
import { URL } from './url.ts';
import { DOMException } from './encoding.ts';

/**
 * Options for the EventSource client connection.
 *
 * Headers are sent on the initial request and reconnect attempts. The client
 * also adds `Last-Event-ID` during reconnect when an ID has been seen.
 *
 * ```ts no_run
 * const es = new EventSource('https://example.com/events', {
 *   headers: { authorization: 'Bearer token' },
 * });
 * ```
 */
export interface EventSourceInit {
  /** Reflects the HTML EventSource credential mode flag.
   *
   * Fino does not maintain a browser cookie jar or enforce browser CORS policy;
   * this option is exposed for standards-shaped API compatibility.
   *
   * ```ts no_run
   * new EventSource(url, { withCredentials: true }).withCredentials; // true
   * ```
   */
  withCredentials?: boolean;
  /** Extra HTTP headers for the SSE request.
   *
   * ```ts no_run
   * new EventSource(url, { headers: new Headers({ authorization: 'Bearer t' }) });
   * ```
   */
  headers?: Record<string, string> | Headers;
  /** TLS trust options for `https:` EventSource connections.
   *
   * `rejectUnauthorized` defaults to `true`; `ca` points at a PEM CA file.
   * These options are ignored for `http:` URLs.
   *
   * ```ts no_run
   * new EventSource('https://localhost/events', { tls: { ca: '/tmp/test-ca.pem' } });
   * ```
   */
  tls?: {
    ca?: string;
    rejectUnauthorized?: boolean;
  };
}

// ---------------------------------------------------------------------------
// EventSource — spec-compliant SSE client
// ---------------------------------------------------------------------------

const CONNECTING = 0;
const OPEN = 1;
const CLOSED = 2;

/** HTTP status codes that trigger reconnection rather than permanent failure. */
const RETRIABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
/** Redirect cap for one connection attempt. */
const MAX_REDIRECTS = 20;
/** Default reconnection interval per WHATWG spec (3 seconds). */
const DEFAULT_RETRY_MS = 3e3;

function eventSourceBaseUrl(): string | undefined {
  const location = (globalThis as { location?: unknown }).location;
  if (location === undefined || location === null) return undefined;
  return String(location);
}

function resolveEventSourceUrl(url: string): string {
  try {
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*[\u0000-\u0020]/.test(url)) {
      throw new Error('invalid URL authority');
    }
    return new URL(url, eventSourceBaseUrl()).href;
  } catch {
    throw new DOMException(`EventSource URL is invalid: ${url}`, 'SyntaxError');
  }
}

/**
 * WHATWG EventSource — a spec-compliant SSE client.
 *
 * Uses `HttpTransport` for TCP/TLS/ALPN connections, redirects, and streaming
 * response bodies, reconnects after stream EOF, network errors, and retriable
 * HTTP statuses, resumes from the last event ID, and dispatches events through
 * the EventTarget interface.
 *
 * ```ts no_run
 * const es = new EventSource('http://localhost:3000/events');
 * es.onopen = () => console.log('connected');
 * es.onmessage = (e) => console.log('message:', e.data);
 * es.onerror = () => console.log('disconnected; will retry');
 * es.addEventListener('update', (e) => console.log('update:', e.data));
 * // later:
 * es.close();
 * ```
 */
export class EventSource extends EventTarget {
  /** Ready state value while connecting or reconnecting. */
  static CONNECTING = CONNECTING;
  /** Ready state value while the stream is open. */
  static OPEN = OPEN;
  /** Ready state value after `close()` or terminal failure. */
  static CLOSED = CLOSED;

  #url: string;
  #readyState: number;
  // null = no id: field ever received; '' = empty id: field received.
  #lastEventId: string | null;
  #retryInterval: number;
  #extraHeaders: Headers;
  #tlsOptions: EventSourceInit['tls'] | undefined;
  #withCredentials: boolean;
  #retryTimer: loop.CancelablePromise | null;
  readonly #closeAbort: AbortController;
  readonly #transport: HttpTransport;
  readonly #ownsTransport: boolean;
  #onopen: ((e: Event) => void) | null;
  #onmessage: ((e: MessageEvent) => void) | null;
  #onerror: ((e: Event) => void) | null;

  /**
   * Create and immediately start an SSE client.
   *
   * Throws a `SyntaxError` DOMException if the URL cannot be parsed.
   */
  constructor(url: string, init?: EventSourceInit) {
    super();
    this.#url = resolveEventSourceUrl(String(url));
    this.#readyState = CONNECTING;
    this.#lastEventId = null;
    this.#retryInterval = DEFAULT_RETRY_MS;
    this.#extraHeaders = init?.headers ? new Headers(init.headers) : new Headers();
    this.#tlsOptions = init?.tls;
    this.#withCredentials = init?.withCredentials === true;
    this.#retryTimer = null;
    this.#closeAbort = new AbortController();
    const injected = (init as (EventSourceInit & { transport?: HttpTransport }) | undefined)
      ?.transport;
    this.#transport = injected ?? new HttpTransport();
    this.#ownsTransport = injected === undefined;
    this.#onopen = null;
    this.#onmessage = null;
    this.#onerror = null;
    // Kick off the connection loop. Errors are handled internally.
    this.#run().catch(function swallowEvtSrcErr() {});
  }

  /** Current ready state: CONNECTING (0), OPEN (1), or CLOSED (2). */
  get readyState() {
    return this.#readyState;
  }

  /** The URL passed to the constructor. */
  get url() {
    return this.#url;
  }

  /** The last event ID received from the server (or `""` before any `id:` field). */
  get lastEventId() {
    return this.#lastEventId ?? '';
  }

  /** Whether the constructor was created with `withCredentials: true`. */
  get withCredentials() {
    return this.#withCredentials;
  }

  /** Callback for `open` events (connection established). */
  get onopen() {
    return this.#onopen;
  }

  /** Set the `open` event callback, or `null` to clear it. */
  set onopen(fn: ((e: Event) => void) | null) {
    if (this.#onopen !== null) this.removeEventListener('open', this.#onopen as any);
    this.#onopen = typeof fn === 'function' ? fn : null;
    if (this.#onopen !== null) this.addEventListener('open', this.#onopen as any);
  }

  /** Callback for `message` events (default-type SSE events). */
  get onmessage() {
    return this.#onmessage;
  }

  /** Set the `message` event callback, or `null` to clear it. */
  set onmessage(fn: ((e: MessageEvent) => void) | null) {
    if (this.#onmessage !== null) this.removeEventListener('message', this.#onmessage as any);
    this.#onmessage = typeof fn === 'function' ? fn : null;
    if (this.#onmessage !== null) this.addEventListener('message', this.#onmessage as any);
  }

  /** Callback for `error` events (connection errors and fatal failures). */
  get onerror() {
    return this.#onerror;
  }

  /** Set the `error` event callback, or `null` to clear it. */
  set onerror(fn: ((e: Event) => void) | null) {
    if (this.#onerror !== null) this.removeEventListener('error', this.#onerror as any);
    this.#onerror = typeof fn === 'function' ? fn : null;
    if (this.#onerror !== null) this.addEventListener('error', this.#onerror as any);
  }

  /**
   * Close the connection and prevent any further reconnection.
   * Idempotent — safe to call multiple times.
   */
  close() {
    if (this.#readyState === CLOSED) return;
    this.#readyState = CLOSED;
    if (this.#retryTimer !== null) {
      this.#retryTimer.cancel();
      this.#retryTimer = null;
    }
    this.#closeAbort.abort();
    if (this.#ownsTransport) {
      void this.#transport.close().catch(() => {});
    }
  }

  /** Closes the source when disposed, enabling `using` declarations. */
  [Symbol.dispose](): void {
    this.close();
  }

  /** Dispose asynchronously: equivalent to `close()`, for `await using`. */
  async [Symbol.asyncDispose](): Promise<void> {
    this[Symbol.dispose]();
  }

  // ---------------------------------------------------------------------------
  // Internal: connection and reconnection loop
  // ---------------------------------------------------------------------------

  async #run() {
    while (this.#readyState !== CLOSED) {
      this.#readyState = CONNECTING;
      let response: Awaited<ReturnType<HttpTransport['send']>> | null = null;
      try {
        const parsed = new URL(this.#url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new Error('EventSource URL must use http: or https:');
        }
        const headers = new Headers(this.#extraHeaders);
        headers.set('accept', 'text/event-stream');
        headers.set('cache-control', 'no-store');
        if (this.#lastEventId !== null) {
          headers.set('last-event-id', this.#lastEventId);
        }

        response = await this.#transport.send({
          url: this.#url,
          method: 'GET',
          headers,
          bypassRequestHeaderGuard: true,
          signal: this.#closeAbort.signal,
          redirect: 'follow',
          maxRedirects: MAX_REDIRECTS,
          tls: this.#tlsOptions,
          protocol: 'auto',
          context: 'EventSource',
        });

        if (this.#readyState === CLOSED) return;

        const status = response.status;
        const ct = response.headers.get('content-type') ?? '';
        const origin = new URL(response.url || this.#url).origin;

        // ---- HTTP 204: graceful server-side close --------------------------
        if (status === 204) {
          this.#readyState = CLOSED;
          return;
        }

        // ---- Retriable server error (429, 5xx) -----------------------------
        if (RETRIABLE_STATUSES.has(status)) {
          await response.body?.cancel(undefined).catch(() => {});
          response = null;
          this.#fireError();
          if (this.#readyState === CLOSED) return;
          if (!(await this.#waitForRetry())) return;
          continue;
        }

        // ---- Fatal: wrong status or content-type ---------------------------
        if (status !== 200 || !ct.includes('text/event-stream')) {
          this.#readyState = CLOSED;
          this.#fireError();
          return;
        }

        // ---- Connection established — begin reading events -----------------
        this.#readyState = OPEN;
        this.#fireOpen();
        if (this.#readyState === CLOSED) return;

        if (response.body === null) {
          this.#readyState = CONNECTING;
          this.#fireError();
          if (!(await this.#waitForRetry())) return;
          continue;
        }

        const esReader = new EventSourceReader(
          response.body as unknown as AsyncIterable<Uint8Array>,
        );
        for await (const event of esReader) {
          if (this.#readyState === CLOSED) return;
          if (event.retry !== null) this.#retryInterval = event.retry;
          if (event.id !== null) this.#lastEventId = event.id;
          this.#fireMessage(event, origin);
        }

        // ---- Normal EOF: server closed the stream — reconnect per spec -----
        if (this.#readyState === CLOSED) return;
        this.#readyState = CONNECTING;
        this.#fireError();
        if (!(await this.#waitForRetry())) return;
      } catch (err) {
        if (this.#readyState === CLOSED) return;
        if (err instanceof HttpRedirectError) {
          this.#readyState = CLOSED;
          this.#fireError();
          return;
        }
        this.#readyState = CONNECTING;
        this.#fireError();
        if (!(await this.#waitForRetry())) return;
      } finally {
        if (response !== null) {
          void response.body?.cancel(undefined).catch(() => {});
        }
      }
    }
  }

  async #waitForRetry(): Promise<boolean> {
    const timer = loop.timeout(this.#retryInterval);
    this.#retryTimer = timer;
    try {
      await timer;
    } finally {
      if (this.#retryTimer === timer) this.#retryTimer = null;
    }
    return this.#readyState !== CLOSED;
  }

  #fireOpen() {
    const e = new Event('open');
    this.dispatchEvent(e);
  }

  #fireMessage(event: SseEvent, origin: string) {
    const e = new MessageEvent(event.type, {
      data: event.data,
      lastEventId: this.#lastEventId ?? '',
      origin,
    });
    this.dispatchEvent(e);
  }

  #fireError() {
    const e = new Event('error');
    this.dispatchEvent(e);
  }
}
