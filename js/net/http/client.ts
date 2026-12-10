/**
 * fino:net/http/client — reusable HTTP clients and logical sessions.
 *
 * This module provides a lower-level client API for code that needs more
 * control and observability than global `fetch()`. `HttpClient` owns reusable
 * policy such as a base URL, default headers, protocol preferences, and logical
 * sessions. `HttpSession` represents an origin-scoped relationship that can
 * survive transport replacement. `HttpResponse` wraps a Fetch-compatible
 * `Response` with request, session, connection, protocol, trailer, and timing
 * metadata.
 *
 * The first implementation intentionally layers on Fino's existing fetch,
 * EventSource, and WebSocket transports. That preserves current redirect,
 * abort, decompression, integrity, referrer, TLS, and HTTP/2 pool behavior
 * while establishing the public client/session surface. Sessions own bounded
 * physical transport slots: HTTP/1.1 leases one request at a time and reuses a
 * slot after response EOF, while HTTP/2 and HTTP/3 multiplex bounded streams.
 * Connections are isolated by effective trust, verification, client identity,
 * and QUIC options. Request-specific policies remain owned by the session and
 * are all released on reconnect or close. File options identify paths; rotate
 * their contents only after closing the owning client.
 * HTTP/2 and HTTP/3 WebSocket attempts reject with a clear Extended CONNECT
 * error until those transports support it.
 *
 * Without configured `protocols`, sessions negotiate: `https:` connections
 * offer `h2, http/1.1` through TLS ALPN and cleartext stays on HTTP/1.1. The
 * cleartext `Upgrade: h2c` mechanism is deliberately not used because
 * RFC 9113 §3.1 deprecates it (see `HttpSessionProtocol`).
 *
 * ```ts no_run
 * import { HttpClient } from 'fino:net/http/client';
 *
 * const client = new HttpClient({
 *   baseUrl: 'https://api.example.com',
 *   headers: { authorization: 'Bearer token' },
 * });
 *
 * const response = await client.request('/users');
 * console.log(response.status, response.protocol, await response.json());
 *
 * const fetchResponse = await client.fetch('/users');
 * const events = client.sse('/events');
 * const socket = await client.websocket('/chat', { protocols: ['chat.v1'] });
 * ```
 *
 * Learn more:
 * - Fetch: https://fetch.spec.whatwg.org/
 * - HTTP semantics: https://www.rfc-editor.org/rfc/rfc9110
 * - HTTP/2 (protocol discovery, §3): https://www.rfc-editor.org/rfc/rfc9113
 * - TLS ALPN: https://www.rfc-editor.org/rfc/rfc7301
 * - Server-Sent Events: https://html.spec.whatwg.org/multipage/server-sent-events.html
 * - WebSocket: https://www.rfc-editor.org/rfc/rfc6455
 */
import { onAbort, abortScope, idleDeadline, timeoutError } from 'internal:abort';
import { timeout as loopTimeout } from 'internal:runtime/loop';
import { ReadAhead, type ReadAheadSource } from 'internal:stream';
import {
  parseRetryAfter,
  retry as retryOperation,
  type RetryAttempt,
  type RetryJitter,
} from 'fino:retry';
import {
  normalizeHttpClientTimeouts,
  withLegacyTimeoutKeys,
} from '../../internal/net/http/client-timeouts.ts';
import { collectBytes } from 'fino:bytes';
import { Headers, Request, Response, buildWireResponse } from './index.ts';
import {
  HttpTransport,
  defaultHttpTransport,
  computeReferrerHeader,
  getTransportResponseMetadata,
  type HttpQuicOptions,
} from '../../internal/net/http/transport.ts';
import { isIdempotentMethod } from '../../internal/net/http/semantics.ts';
import { EventSource } from '../../globals/eventsource.ts';
import type { EventSourceInit } from '../../globals/eventsource.ts';
import { WebSocketConnection } from './websocket.ts';
import type { WebSocketConnectOptions } from './websocket.ts';
import { WebTransport } from './webtransport.ts';
import type { WebTransportOptions } from './webtransport.ts';
import type { H3FetchInit } from './h3.ts';
import type { QuicConnection } from '../quic/index.ts';
/**
 * Application-level protocol a client or session may speak.
 *
 * `'http/1.1'` uses persistent, non-pipelined connections.
 * `'h2'` multiplexes over persistent HTTP/2 slots. `'h3'` multiplexes over
 * persistent QUIC transports until `reconnect()` or `close()`.
 * The value pins how a session behaves; the actual protocol a given response was
 * served on is reported separately by `HttpResponse.protocol`, which may differ
 * if the peer negotiated down.
 *
 * ```ts no_run
 * import type { HttpClientProtocol } from 'fino:net/http/client';
 *
 * const preferred: readonly HttpClientProtocol[] = ['h3', 'h2', 'http/1.1'];
 * ```
 */
export type HttpClientProtocol = 'http/1.1' | 'h2' | 'h3';
/**
 * How a session chooses its protocol: one pinned `HttpClientProtocol`, or
 * `'auto'` negotiation.
 *
 * `'auto'` is the default for clients that do not configure `protocols`. Every
 * connection starts HTTP/1.1-capable:
 *
 * - `https:` connections offer `h2, http/1.1` through TLS ALPN, so the
 *   server's selection is its advertisement of HTTP/2 support (RFC 9113 §3.2,
 *   RFC 7301). A server that does not select `h2` is spoken to over HTTP/1.1.
 * - `http:` stays on HTTP/1.1. The cleartext `Upgrade: h2c` mechanism is
 *   deliberately not used because RFC 9113 §3.1 deprecates it.
 *
 * `'auto'` sessions do not follow `Alt-Svc` to HTTP/3; pin `'h3'` to use it.
 * The protocol a response was actually served on is reported by
 * `HttpResponse.protocol` and `HttpConnectionInfo.protocol`
 * (`HttpSession.currentConnection`).
 *
 * ```ts no_run
 * import { HttpClient } from 'fino:net/http/client';
 *
 * const client = new HttpClient();
 * const res = await client.request('https://api.example.com/');
 * console.log(res.session.protocol, res.protocol); // 'auto' 'h2'
 * ```
 */
export type HttpSessionProtocol = 'auto' | HttpClientProtocol;
/**
 * Physical transport carrying a connection, reported by `HttpConnectionInfo`.
 *
 * `'tcp'` is cleartext HTTP/1.1, `'tls'` is HTTP/1.1 or HTTP/2 over TLS, and
 * `'quic'` is HTTP/3 over a QUIC datagram flow. The transport is derived from
 * the negotiated protocol and the request URL scheme, not chosen directly.
 */
export type HttpClientTransport = 'tcp' | 'tls' | 'quic';
/**
 * Header collection accepted anywhere the client takes headers.
 *
 * Any form the `Headers` constructor understands is allowed: an existing
 * `Headers` instance, an array of `[name, value]` pairs, or a plain object.
 * `null` and `undefined` mean "no headers" so callers can pass an optional
 * value straight through without branching.
 *
 * ```ts no_run
 * import type { HttpHeadersInit } from 'fino:net/http/client';
 *
 * const a: HttpHeadersInit = { authorization: 'Bearer t0ken' };
 * const b: HttpHeadersInit = [['accept', 'application/json']];
 * const c: HttpHeadersInit = new Headers({ 'x-trace': 'abc' });
 * ```
 */
export type HttpHeadersInit = Headers | string[][] | Record<string, string> | null | undefined;
/**
 * Per-phase request deadlines in milliseconds.
 *
 * Every deadline is named with an `Ms` suffix, matching `timeoutMs` across
 * the rest of Fino. The original unsuffixed keys (`connect`, `headers`,
 * `bodyIdle`, `total`) are still accepted as deprecated aliases; when both
 * spellings are present the `Ms` key wins. Omitted phases are unbounded.
 *
 * ```ts no_run
 * import { HttpClient } from 'fino:net/http/client';
 *
 * const client = new HttpClient({
 *   timeouts: { connectTimeoutMs: 2_000, headersTimeoutMs: 5_000, timeoutMs: 30_000 },
 * });
 * ```
 */
export interface HttpClientTimeouts {
  /** Maximum DNS plus new-connection setup time; ignored for reused connections. */
  connectTimeoutMs?: number;
  /** Maximum time spent waiting for scheduler capacity and final headers. */
  headersTimeoutMs?: number;
  /** Maximum idle gap between response-body chunks. */
  bodyIdleTimeoutMs?: number;
  /**
   * Maximum time a response body may hold its connection slot before the
   * application first reads or takes it (default `60_000`; `Infinity`
   * disables; negative or NaN throws a `RangeError`).
   *
   * The client reads each body up to 64 KiB ahead of the application (less if
   * `maxBufferedResponseBytes` is smaller), so a short body is fully received
   * and frees its slot without being read; an HTTP/2 or HTTP/3 body frees it
   * once it fully arrives, whatever its size. A larger or slower body that nobody
   * claims for this long is cancelled — HTTP/1 closes its connection, HTTP/2
   * and HTTP/3 reset only the stream — its slot is released, and a later read
   * rejects with a `TimeoutError`. Once the body is being read, iterated, or
   * handed to `toFetchResponse()`, this timeout stops; `bodyIdleTimeoutMs` and
   * `timeoutMs` bound a stalled body from then on.
   */
  unreadBodyTimeoutMs?: number;
  /** Maximum time from scheduling until the response body is released. */
  timeoutMs?: number;
  /** @deprecated Use `connectTimeoutMs`. */
  connect?: number;
  /** @deprecated Use `headersTimeoutMs`. */
  headers?: number;
  /** @deprecated Use `bodyIdleTimeoutMs`. */
  bodyIdle?: number;
  /** @deprecated Use `timeoutMs`. */
  total?: number;
}
/**
 * Safe automatic retry policy applied above the selected HTTP transport.
 *
 * Retries only ever replay idempotent methods (`GET`, `HEAD`, `PUT`,
 * `DELETE`, `OPTIONS`, `TRACE`) with a replayable body. Two failures are
 * retried: a transport error before response headers arrive, and a response
 * whose status is in `statuses` (default `429` and `503`). A retried
 * response's body is discarded unread; the final attempt's response is always
 * returned, whatever its status. A policy that sets only the legacy `attempts`
 * field keeps its original contract — immediate transport retries and no
 * status retries — so existing configurations do not change behavior.
 *
 * Waits come from `fino:retry`: exponential backoff with jitter shaped by
 * `baseDelayMs`, `factor`, `maxDelayMs`, and `jitter` (defaults `100`, `2`,
 * `30_000`, `'full'`), except that a retried response's `Retry-After` header
 * (delta-seconds or HTTP-date) replaces the backoff. A `Retry-After` longer
 * than `maxRetryAfterMs` (default `maxDelayMs`) is not waited for — that
 * response is returned instead. Waits run on the Realm timer and end early
 * when the request's `signal` aborts or its `total` timeout expires.
 *
 * ```ts no_run
 * import { HttpClient } from 'fino:net/http/client';
 *
 * const client = new HttpClient({
 *   retry: { maxAttempts: 4, baseDelayMs: 200, statuses: [429, 502, 503, 504] },
 * });
 * ```
 */
export interface HttpClientRetryOptions {
  /** Total attempts, including the initial send. Defaults to `1` (no retries). */
  maxAttempts?: number;
  /**
   * Older spelling of `maxAttempts`, used when `maxAttempts` is absent. When it
   * is the only field set, the policy keeps its original behavior: transport
   * failures are replayed immediately and responses are never retried.
   */
  attempts?: number;
  /** Backoff cap in milliseconds after the first failure. Defaults to `100`. */
  baseDelayMs?: number;
  /** Backoff multiplier per further failure. Defaults to `2`. */
  factor?: number;
  /** Ceiling for the backoff cap in milliseconds. Defaults to `30_000`. */
  maxDelayMs?: number;
  /** Backoff jitter strategy from `fino:retry`. Defaults to `'full'`. */
  jitter?: RetryJitter;
  /** Response statuses that trigger a retry. Defaults to `[429, 503]`. */
  statuses?: readonly number[];
  /** Longest `Retry-After` to wait for, in milliseconds. Defaults to `maxDelayMs`. */
  maxRetryAfterMs?: number;
}
const DEFAULT_RETRY_STATUSES: readonly number[] = [429, 503];
/** Fields whose absence (with only `attempts` set) selects the legacy policy. */
const LEGACY_RETRY_UNSET = [
  'maxAttempts',
  'baseDelayMs',
  'factor',
  'maxDelayMs',
  'jitter',
  'statuses',
  'maxRetryAfterMs',
] as const satisfies readonly (keyof HttpClientRetryOptions)[];
/** Internal marker for a response status the retry policy chose to replay. */
class HttpRetryableStatusError extends Error {
  readonly retryAfterMs: number | undefined;
  constructor(status: number, retryAfterMs: number | undefined) {
    super(`HTTP ${status} response scheduled for retry`);
    this.name = 'HttpRetryableStatusError';
    this.retryAfterMs = retryAfterMs;
  }
}
interface MinimalAbortSignal {
  aborted: boolean;
  reason: unknown;
  addEventListener(
    type: string,
    fn: () => void,
    opts?: {
      once?: boolean;
    },
  ): void;
  removeEventListener(type: string, fn: () => void): void;
}
/**
 * Configuration for `new HttpClient()`.
 *
 * Every field is optional; an empty object yields a client that negotiates
 * its protocol (see `HttpSessionProtocol`'s `'auto'`) with no base URL and no
 * default headers, so requests must pass absolute URLs. The
 * base URL resolves relative paths for `request()`, `sse()`, `websocket()`, and
 * `webtransport()`. Default headers are merged into every request and can be
 * overridden per call. `protocols` lists preferences in priority order.
 * Connection/stream/queue limits bound local capacity, while response
 * buffering, deadlines, retries, and decoding are reusable client policies.
 * `tls` is forwarded to the underlying transports.
 *
 * ```ts no_run
 * import { HttpClient } from 'fino:net/http/client';
 *
 * const client = new HttpClient({
 *   baseUrl: 'https://api.example.com/v1',
 *   headers: { authorization: 'Bearer t0ken', accept: 'application/json' },
 *   protocols: ['h2', 'http/1.1'],
 *   tls: { rejectUnauthorized: true },
 * });
 * ```
 */
export interface HttpClientOptions {
  /** Maximum physical connections maintained per origin. Defaults to `1`. */
  connections?: number;
  /** Maximum active H2/H3 streams per physical connection. Defaults to `100`. */
  maxConcurrentStreams?: number;
  /** Maximum requests waiting for local capacity. Defaults to `1024`. */
  maxPendingRequests?: number;
  /**
   * Maximum unread response bytes buffered per H2/H3 stream, and an upper bound
   * on the 64 KiB each response body is read ahead of the application.
   * Defaults to 16 MiB.
   */
  maxBufferedResponseBytes?: number;
  /** Default request deadlines. */
  timeouts?: HttpClientTimeouts;
  /** Safe transport retry policy. */
  retry?: HttpClientRetryOptions;
  /** Whether response content is transparently decoded. Defaults to `true`. */
  decompress?: boolean;
  /**
   * Follow `Alt-Svc` (RFC 7838) advertisements from `'auto'` sessions to
   * HTTP/3. Off by default: `'auto'` speaks HTTP/1.1 or ALPN-negotiated h2
   * unless this is `true`. Alternatives that fail are skipped with backoff
   * and the request falls back to TCP. Pinned `['h3']` sessions always use
   * HTTP/3.
   */
  altSvc?: boolean;
  /**
   * Base URL used to resolve relative request, SSE, WebSocket, and
   * WebTransport paths.
   *
   * When omitted, calls that take paths must use absolute URLs.
   */
  baseUrl?: string | URL;
  /**
   * Headers applied to every request unless overridden.
   *
   * Per-request headers are merged on top with the same names replacing these
   * defaults.
   */
  headers?: HttpHeadersInit;
  /**
   * Preferred protocols, in priority order.
   *
   * The first entry is used for `request()` and for sessions that do not pass an
   * explicit protocol. When omitted or empty, sessions negotiate (`'auto'`):
   * `https:` offers `h2, http/1.1` through TLS ALPN and cleartext stays on
   * HTTP/1.1 (`Upgrade: h2c` is deliberately not used; RFC 9113 §3.1
   * deprecates it). An explicit list pins: `['http/1.1']` never offers `h2`,
   * and `['h3']` always speaks HTTP/3. When the list also contains
   * `'http/1.1'`, `h2` sessions offer both through TLS ALPN and fall back to
   * HTTP/1.1 if the peer does not select h2; without it, an `h2` request fails
   * against a peer that cannot negotiate h2.
   */
  protocols?: readonly HttpClientProtocol[];
  /**
   * TLS options forwarded to the underlying transport, EventSource, and QUIC
   * connections.
   */
  tls?: {
    /**
     * Certificate authority file used to verify peers.
     */
    ca?: string;
    /**
     * Set to `false` to skip peer certificate verification.
     */
    rejectUnauthorized?: boolean;
    /**
     * Client certificate file for mutual TLS.
     */
    cert?: string;
    /**
     * Client private key file for mutual TLS.
     */
    key?: string;
  };
  /**
   * Custom `HttpTransport` instance for isolated connection pooling and
   * Alt-Svc state. Defaults to the Realm's shared `defaultHttpTransport`.
   *
   * @internal
   */
  transport?: HttpTransport;
}
/**
 * Per-request overrides for `HttpClient.request()` and the underlying send.
 *
 * These mirror the familiar Fetch options — `method`, `headers`, `body`,
 * `signal`, `redirect`, `integrity`, and the referrer controls — and add
 * trailers, deadline/retry/decoding policy, plus transport-specific `tls` and
 * `quic` overrides. Headers merge on top of the client's defaults.
 *
 * ```ts no_run
 * import { HttpClient } from 'fino:net/http/client';
 *
 * const client = new HttpClient({ baseUrl: 'https://api.example.com' });
 * const controller = new AbortController();
 * const res = await client.request('/users', {
 *   method: 'POST',
 *   headers: { 'content-type': 'application/json' },
 *   body: JSON.stringify({ name: 'Ada' }),
 *   signal: controller.signal,
 *   redirect: 'error',
 * });
 * ```
 */
export interface HttpRequestInit {
  /** Per-request deadline overrides. */
  timeouts?: HttpClientTimeouts;
  /** Per-request safe retry override. */
  retry?: HttpClientRetryOptions;
  /** Override transparent content decoding for this request. */
  decompress?: boolean;
  /**
   * HTTP method to send. Defaults to `GET`.
   */
  method?: string;
  /**
   * Headers merged on top of the client's defaults for this request.
   */
  headers?: HttpHeadersInit;
  /**
   * Request body forwarded to the selected transport.
   *
   * Streaming bodies are treated as non-replayable in `HttpRequestInfo`.
   */
  body?: unknown;
  /**
   * Request duplex mode, accepted for Fetch compatibility.
   *
   * `HttpClient` always streams request bodies half-duplex (the whole body is
   * sent before the response is consumed), so a `ReadableStream` or async
   * iterable body works with or without this field. The only accepted value is
   * `'half'`; anything else rejects with a `TypeError`.
   */
  duplex?: 'half';
  /**
   * Abort signal observed by the underlying transport.
   */
  signal?: MinimalAbortSignal | null;
  /**
   * Redirect mode forwarded to fetch-backed transports.
   */
  redirect?: 'follow' | 'error' | 'manual';
  /**
   * Subresource integrity metadata forwarded to fetch-backed transports.
   */
  integrity?: string;
  /**
   * Referrer policy forwarded to fetch-backed transports.
   */
  referrerPolicy?:
    | 'no-referrer'
    | 'no-referrer-when-downgrade'
    | 'origin'
    | 'origin-when-cross-origin'
    | 'same-origin'
    | 'strict-origin'
    | 'strict-origin-when-cross-origin'
    | 'unsafe-url'
    | '';
  /**
   * Referrer value forwarded to fetch-backed transports.
   */
  referrer?: string;
  /**
   * Trailer headers, or a function producing trailer headers after the body.
   */
  trailers?: Headers | (() => Headers | Promise<Headers>);
  /**
   * TLS overrides for this request.
   */
  tls?: HttpClientOptions['tls'];
  /**
   * QUIC overrides for HTTP/3 requests.
   */
  quic?: H3FetchInit['quic'];
}
/**
 * Request descriptor accepted by `HttpSession.request()`.
 *
 * Extends `HttpRequestInit` with the target location, since a session already
 * knows its origin. Supply `url` (absolute or relative) or `path` (relative to
 * the session origin); `url` wins if both are present, and when neither is
 * given the request targets `/`.
 *
 * ```ts no_run
 * import { HttpClient } from 'fino:net/http/client';
 *
 * const client = new HttpClient();
 * const session = await client.session('https://api.example.com');
 * const res = await session.request({ path: '/users/42', method: 'GET' });
 * ```
 */
export interface HttpSessionRequest extends HttpRequestInit {
  /**
   * Path or URL resolved against the session origin.
   *
   * Ignored when `url` is also provided.
   */
  path?: string | URL;
  /**
   * Absolute or relative URL to request.
   *
   * Wins over `path`; defaults to `/` when both are omitted.
   */
  url?: string | URL;
}
/**
 * Options for `HttpClient.session()`.
 *
 * `protocol` pins the returned session to a single protocol, or `'auto'` to
 * negotiate; when omitted the session adopts the client's first configured
 * protocol, or `'auto'` when the client configures none. Sessions are cached
 * per `protocol:origin`, so requesting the same origin with a different
 * protocol yields a distinct session.
 *
 * ```ts no_run
 * import { HttpClient } from 'fino:net/http/client';
 *
 * const client = new HttpClient({ protocols: ['h3'] });
 * const session = await client.session('https://api.example.com', { protocol: 'h3' });
 * ```
 */
export interface HttpSessionOptions {
  /**
   * Pin the session to one protocol, or `'auto'` to negotiate.
   *
   * Defaults to the client's first configured protocol, or `'auto'`.
   */
  protocol?: HttpSessionProtocol;
}
/**
 * Options for `HttpSession.reconnect()`.
 *
 * `reason` is an opaque value recorded on the emitted `reconnecting` lifecycle
 * event so observers can attribute the transport replacement (for example, a
 * caught error or a rotation signal).
 *
 * ```ts no_run
 * await session.reconnect({ reason: 'idle timeout' });
 * ```
 */
export interface ReconnectOptions {
  /**
   * Opaque reason attached to the `reconnecting` lifecycle event.
   */
  reason?: unknown;
}
/**
 * Options for `HttpClient.close()` and `HttpSession.close()`.
 *
 * `reason` is an opaque value attached to the emitted `closed` lifecycle event,
 * useful for logging why a session was torn down.
 *
 * ```ts no_run
 * await session.close({ reason: 'shutdown' });
 * ```
 */
export interface CloseOptions {
  /**
   * Opaque reason attached to the `closed` lifecycle event.
   */
  reason?: unknown;
}
/**
 * Snapshot of the request that produced an `HttpResponse`.
 *
 * `method` and `url` are the final, normalized values actually sent. `headers`
 * is the merged header set after client defaults and per-request overrides.
 * `idempotent` reflects whether the method is safe to retry per HTTP semantics
 * (GET, HEAD, OPTIONS, TRACE, PUT, DELETE). `replayable` is `true` only when
 * the body can be re-sent — it is `false` for streaming bodies such as
 * `ReadableStream` or async iterables, which are consumed once. `attempt` is
 * the 1-based try count.
 *
 * ```ts no_run
 * const res = await client.request('/users');
 * if (res.request.idempotent && res.request.replayable) {
 *   // safe to retry this request
 * }
 * ```
 */
export interface HttpRequestInfo {
  /**
   * Final uppercase HTTP method sent on the wire.
   */
  readonly method: string;
  /**
   * Final absolute request URL.
   */
  readonly url: string;
  /**
   * Merged request headers after client defaults and per-call overrides.
   */
  readonly headers: Headers;
  /**
   * Whether the method is considered idempotent for retry decisions.
   */
  readonly idempotent: boolean;
  /**
   * Whether the request body can be sent again.
   */
  readonly replayable: boolean;
  /**
   * One-based attempt number for this send.
   */
  readonly attempt: number;
}
/**
 * Metadata about the transport connection a response was served on.
 *
 * `id` is assigned when a physical connection is created and remains stable
 * across reuse, distinct from the logical `HttpSession.id`. `protocol` and
 * `transport` describe what was negotiated. `connectedAt` and response timing
 * values use the monotonic high-resolution clock.
 *
 * ```ts no_run
 * const res = await client.request('/users');
 * const conn = res.connection;
 * if (conn !== null) {
 *   console.log(conn.protocol, conn.transport, conn.alpnProtocol);
 * }
 * ```
 */
export interface HttpConnectionInfo {
  /**
   * Synthetic per-process connection id.
   */
  readonly id: string;
  /**
   * Negotiated application protocol for this connection.
   */
  readonly protocol: HttpClientProtocol;
  /**
   * Physical transport used by the connection.
   */
  readonly transport: HttpClientTransport;
  /**
   * Local address when the transport exposes one, otherwise `null`.
   */
  readonly localAddress: unknown | null;
  /**
   * Remote address when the transport exposes one, otherwise `null`.
   */
  readonly remoteAddress: unknown | null;
  /**
   * Negotiated ALPN protocol when available.
   */
  readonly alpnProtocol: string | null;
  /**
   * Millisecond timestamp recorded when the connection metadata was created.
   */
  readonly connectedAt: number;
  /** Whether this request reused a connection that had carried an earlier request. */
  readonly reused: boolean;
  /** Multiplexed protocol stream id, or `null` for HTTP/1.1. */
  readonly streamId: number | bigint | null;
}
/**
 * Monotonic timing marks captured while scheduling and reading a request.
 *
 * Values are `performance.now()` milliseconds. Queue entry/acquisition, final
 * headers, first delivered body byte, and body release are recorded without
 * retaining per-chunk measurements.
 *
 * ```ts no_run
 * const res = await client.request('/users');
 * const body = await res.text();
 * const total = (res.timing.bodyEnd ?? performance.now()) - res.timing.scheduledTime;
 * console.log(`request took ${total}ms`);
 * ```
 */
export interface HttpResponseTiming {
  /** Monotonic timestamp at which the request entered the local scheduler. */
  readonly scheduledTime: number;
  /**
   * Millisecond timestamp taken immediately before the request is sent.
   */
  readonly startTime: number;
  /** Time local capacity was acquired; queue delay is this minus `scheduledTime`. */
  readonly queueEnd: number;
  /** DNS lookup start, or `null` for reused/opaque transports. */
  readonly dnsStart: number | null;
  /** DNS lookup completion, or `null` for reused/opaque transports. */
  readonly dnsEnd: number | null;
  /** TCP or QUIC connection attempt start, or `null` when unavailable. */
  readonly connectStart: number | null;
  /** TCP or QUIC connection ready, or `null` when unavailable or reused. */
  readonly connectEnd: number | null;
  /** TLS or QUIC secure-handshake start, or `null` when unavailable. */
  readonly secureConnectStart: number | null;
  /** TLS or QUIC secure-handshake completion, or `null` when unavailable. */
  readonly secureConnectEnd: number | null;
  /** Request header flush completion, or `null` when the transport cannot expose it. */
  readonly requestHeadersEnd: number | null;
  /** Request body flush completion, or `null` for streaming/opaque uploads. */
  readonly requestBodyEnd: number | null;
  /**
   * Millisecond timestamp taken after response status and headers arrive.
   */
  readonly responseHeadersEnd?: number;
  /** Timestamp at which the first response body chunk was delivered. */
  readonly firstResponseByte?: number;
  /**
   * Millisecond timestamp set when the body is consumed or closed.
   */
  readonly bodyEnd?: number;
}
/**
 * Discriminated lifecycle event emitted by a logical HTTP session.
 *
 * A session records these as it moves through its life: `connecting` and
 * `connected` (carrying the new `HttpConnectionInfo`) around establishing a
 * transport, `reconnecting` and `reconnected` around a transport replacement,
 * and `closed` on teardown. Fetch-backed HTTP/1.1 and HTTP/2 paths report the
 * physical transport selected for each response; HTTP/3 emits `connected` when
 * a QUIC slot comes up. Consume the stream via
 * `HttpSession.events` and switch on `type`.
 *
 * ```ts no_run
 * for await (const event of session.events) {
 *   switch (event.type) {
 *     case 'connected':
 *       console.log('up on', event.connection.protocol);
 *       break;
 *     case 'closed':
 *       console.log('down:', event.reason);
 *       break;
 *   }
 * }
 * ```
 */
export type HttpSessionEvent =
  | {
      /**
       * A transport connection attempt is starting.
       */
      type: 'connecting';
      /**
       * Logical session that emitted the event.
       */
      session: HttpSession;
    }
  | {
      /**
       * A transport connection is available.
       */
      type: 'connected';
      /**
       * Logical session that emitted the event.
       */
      session: HttpSession;
      /**
       * Connection metadata for the active or just-used transport.
       */
      connection: HttpConnectionInfo;
    }
  | {
      /**
       * The session is about to replace its transport.
       */
      type: 'reconnecting';
      /**
       * Logical session that emitted the event.
       */
      session: HttpSession;
      /**
       * Opaque reason passed to `reconnect()`.
       */
      reason: unknown;
    }
  | {
      /**
       * A replacement transport is available.
       */
      type: 'reconnected';
      /**
       * Logical session that emitted the event.
       */
      session: HttpSession;
      /**
       * Connection metadata for the replacement transport.
       */
      connection: HttpConnectionInfo;
    }
  | {
      /**
       * The session has been closed.
       */
      type: 'closed';
      /**
       * Logical session that emitted the event.
       */
      session: HttpSession;
      /**
       * Opaque reason passed to `close()`, when any.
       */
      reason?: unknown;
    };
/**
 * Options for `HttpClient.sse()` and `HttpSession.sse()`.
 *
 * Extends the standard `EventSourceInit` with a `headers` field so the stream
 * inherits and can extend the client's default headers (for example, an
 * authorization token). TLS falls back to the client's configuration when not
 * set on the options.
 *
 * ```ts no_run
 * const events = client.sse('/events', {
 *   headers: { 'last-event-id': '42' },
 *   withCredentials: true,
 * });
 * events.addEventListener('message', (e) => console.log(e.data));
 * ```
 */
export interface SseOptions extends EventSourceInit {
  /**
   * Headers merged with client or session defaults for the stream request.
   */
  headers?: HttpHeadersInit;
}
/**
 * Options for `HttpClient.websocket()` and `HttpSession.websocket()`.
 *
 * Extends the transport's `WebSocketConnectOptions` (subprotocols, and so on)
 * with extra `headers` merged into the upgrade request. WebSocket is only
 * available over HTTP/1.1; attempting it on an `h2` or `h3` session rejects,
 * because Extended CONNECT is not yet supported.
 *
 * ```ts no_run
 * const socket = await client.websocket('/chat', {
 *   protocols: ['chat.v1'],
 *   headers: { authorization: 'Bearer t0ken' },
 * });
 * socket.send('hello');
 * ```
 */
export interface HttpWebSocketOptions extends WebSocketConnectOptions {
  /**
   * Headers merged with client or session defaults for the WebSocket upgrade.
   */
  headers?: Record<string, string> | Headers;
}
/**
 * Options for `HttpClient.webtransport()` and `HttpSession.webtransport()`.
 *
 * Extends `WebTransportOptions` with request `headers` plus `tls`/`quic`
 * overrides for the underlying QUIC connection. Any `protocols` are sent as the
 * `sec-webtransport-protocol` header. WebTransport requires an `h3` session and
 * an `https:` URL.
 *
 * ```ts no_run
 * const wt = await client.webtransport('https://api.example.com/wt', {
 *   protocols: ['app.v1'],
 * });
 * await wt.ready;
 * ```
 */
export interface HttpWebTransportOptions extends WebTransportOptions {
  /**
   * Headers merged with client or session defaults for the CONNECT request.
   */
  headers?: Record<string, string> | Headers;
  /**
   * TLS overrides for the underlying HTTP/3 transport.
   */
  tls?: HttpClientOptions['tls'];
  /**
   * QUIC overrides for the underlying HTTP/3 transport.
   */
  quic?: H3FetchInit['quic'];
}
let sessionSeq = 0;
let connectionSeq = 0;
function nextSessionId(): string {
  return `http-client-session-${++sessionSeq}`;
}
function nextConnectionId(): string {
  return `http-client-connection-${++connectionSeq}`;
}
function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`HttpClient ${name} must be a positive integer`);
  }
  return value;
}
function nonNegativeInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`HttpClient ${name} must be a non-negative integer`);
  }
  return value;
}
function transportFor(url: URL, protocol: HttpClientProtocol): HttpClientTransport {
  if (protocol === 'h3') return 'quic';
  return url.protocol === 'https:' ? 'tls' : 'tcp';
}
// H2 and H3 responses are always stamped with their version; anything else
// was parsed off an HTTP/1.x connection, even when the session preferred h2.
function protocolFromResponse(response: Response): HttpClientProtocol {
  if (response.version === 'HTTP/2') return 'h2';
  if (response.version === 'HTTP/3') return 'h3';
  return 'http/1.1';
}
function isIdempotent(method: string): boolean {
  return isIdempotentMethod(method);
}
function isReplayable(body: unknown): boolean {
  if (body == null) return true;
  const candidate = body as {
    [Symbol.asyncIterator]?: unknown;
  };
  if (typeof candidate[Symbol.asyncIterator] === 'function') return false;
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) return false;
  return true;
}
function mergeHeaders(base: Headers, override: HttpHeadersInit): Headers {
  const headers = new Headers(base);
  if (override !== undefined && override !== null) {
    const extra = new Headers(override);
    for (const [name, value] of extra) headers.set(name, value);
  }
  return headers;
}
function headersToRecord(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of headers) out[name] = value;
  return out;
}
function resolveHttpUrl(baseUrl: string | URL | undefined, input: string | URL): URL {
  const url =
    baseUrl === undefined ? new URL(String(input)) : new URL(String(input), String(baseUrl));
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError(`HttpClient: non-HTTP/S URL is not allowed: '${url.href}'`);
  }
  return url;
}
function resolveWebSocketUrl(baseUrl: string | URL | undefined, input: string | URL): URL {
  const base =
    baseUrl === undefined
      ? undefined
      : String(baseUrl)
          .replace(/^http:/, 'ws:')
          .replace(/^https:/, 'wss:');
  const url = base === undefined ? new URL(String(input)) : new URL(String(input), base);
  if (url.protocol === 'http:') url.protocol = 'ws:';
  if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new TypeError(`HttpClient.websocket: URL must use ws: or wss:, got '${url.href}'`);
  }
  return url;
}
function unsupportedWebSocket(protocol: HttpClientProtocol): Error {
  return new Error(
    `WebSocket over ${protocol} requires Extended CONNECT, which is not supported yet`,
  );
}
function unsupportedWebTransport(protocol: HttpSessionProtocol): Error {
  return new Error(`WebTransport over ${protocol} is not supported; use an h3 session`);
}
function resolveWebTransportUrl(baseUrl: string | URL | undefined, input: string | URL): URL {
  const url = resolveHttpUrl(baseUrl, input);
  if (url.protocol !== 'https:') {
    throw new TypeError(`WebTransport requires https: URLs, got '${url.href}'`);
  }
  return url;
}
async function waitForWebSocketOpen(socket: WebSocketConnection): Promise<WebSocketConnection> {
  if (socket.readyState === WebSocketConnection.OPEN) return socket;
  return new Promise((resolve, reject) => {
    function cleanup(): void {
      socket.removeEventListener('open', onOpen);
      socket.removeEventListener('error', onError);
      socket.removeEventListener('close', onClose);
    }
    function onOpen(): void {
      cleanup();
      resolve(socket);
    }
    function onError(event: unknown): void {
      cleanup();
      reject(event instanceof Error ? event : new Error('WebSocket connection failed'));
    }
    function onClose(): void {
      cleanup();
      reject(new Error('WebSocket connection closed before opening'));
    }
    socket.addEventListener('open', onOpen, { once: true });
    socket.addEventListener('error', onError, { once: true });
    socket.addEventListener('close', onClose, { once: true });
  });
}
/** Default `unreadBodyTimeoutMs`: how long an unread body may hold its slot. */
const DEFAULT_UNREAD_BODY_TIMEOUT_MS = 60_000;
/**
 * Read-ahead bound for a response body (capped by `maxBufferedResponseBytes`).
 *
 * Small on purpose: it is enough for a short body to finish, and its
 * connection or stream to be released, without anyone reading it. Past it,
 * an unread HTTP/1.1 body stops being read from the socket, so TCP
 * backpressure reaches the server. HTTP/2 and HTTP/3 grant flow-control
 * credit as data arrives rather than as the application reads it, so their
 * transport keeps buffering (up to `maxBufferedResponseBytes`) whatever
 * this window holds; their stream reporting its end or failure releases the
 * slot instead.
 */
const RESPONSE_READ_AHEAD_BYTES = 64 * 1024;
function byteLengthOf(chunk: Uint8Array): number {
  return chunk.byteLength;
}
/**
 * Ownership of one response body's connection slot, kept apart from the body
 * iterator so nothing it schedules (timers, the read-ahead pump, the lifecycle
 * listener) keeps that iterator reachable. `responseLeases` watches the
 * iterator, which the `HttpResponse`, a destructured `body`, and a
 * `toFetchResponse()` Response all hold: once none can read it any more, its
 * slot is released.
 */
interface ResponseBodyLease {
  /** Set once a body helper, transfer, `close()`, or the end of iteration consumed the body. */
  consumed: boolean;
  readonly ahead: ReadAhead<Uint8Array> | null;
  /** Release the slot once; later calls are no-ops. */
  end(): void;
  /** Mark the body claimed and release the slot. */
  consume(): void;
  /** Stop the transport body, fail later reads with `reason`, and release the slot. */
  cancel(reason?: Error): Promise<void>;
  /**
   * The application took the body (started reading, or transferred it). The
   * unread-body timer stops for good: from here the body idle timeout and the
   * request deadline cover a stalled body, so a slow consumer is not cut off.
   */
  claim(): void;
}
const responseLeases = new FinalizationRegistry<ResponseBodyLease>((lease) => {
  void lease.cancel(new Error('HTTP response body was garbage-collected before it was read'));
});
function createResponseBodyLease(init: {
  response: Response;
  timing: { firstResponseByte?: number };
  markBodyEnd: () => void;
  maxBufferedBytes?: number;
  unreadBodyMs?: number;
  lifecycleSignal?: MinimalAbortSignal | null;
  transportFailure?: Promise<unknown> | null;
}): ResponseBodyLease {
  const body = init.response.body;
  const unreadMs = init.unreadBodyMs ?? DEFAULT_UNREAD_BODY_TIMEOUT_MS;
  const signal = init.lifecycleSignal ?? null;
  let ended = false;
  let claimed = false;
  let unreadTimer: ReturnType<typeof loopTimeout> | null = null;
  const disarm = () => {
    unreadTimer?.cancel();
    unreadTimer = null;
  };
  // The body is pulled a small window ahead of the application, so a short
  // body ending, or the transport failing, is seen even when nobody reads: the
  // slot is released then. A failed body replays what the window had read,
  // followed by the transport's error; bytes the transport still queued past
  // the window are lost with it.
  const ahead =
    body === null
      ? null
      : new ReadAhead<Uint8Array>(body.getReader() as ReadAheadSource<Uint8Array>, {
          highWaterMark: Math.min(init.maxBufferedBytes ?? Infinity, RESPONSE_READ_AHEAD_BYTES),
          size: byteLengthOf,
          onValue: () => {
            if (init.timing.firstResponseByte === undefined)
              init.timing.firstResponseByte = performance.now();
          },
          // h2 and h3 report their stream or connection failing without a read.
          failure: init.transportFailure ?? null,
        });
  const onAbort = () => {
    lease.consumed = true;
    void lease.cancel(signal!.reason instanceof Error ? signal!.reason : undefined);
  };
  // Until the application claims it, an unread body may hold its slot only for
  // `unreadMs`.
  const arm = () => {
    if (ended || claimed || unreadTimer !== null || ahead?.state !== 'pumping') return;
    if (!Number.isFinite(unreadMs)) return;
    const timer = loopTimeout(Math.max(0, unreadMs));
    timer.unref?.();
    unreadTimer = timer;
    void timer.then(() => {
      if (unreadTimer !== timer) return;
      unreadTimer = null;
      void lease.cancel(timeoutError(`HTTP response body unread for ${unreadMs}ms`));
    });
  };
  const lease: ResponseBodyLease = {
    consumed: false,
    ahead,
    end() {
      if (ended) return;
      ended = true;
      disarm();
      signal?.removeEventListener('abort', onAbort);
      responseLeases.unregister(lease);
      init.markBodyEnd();
    },
    consume() {
      lease.consumed = true;
      lease.end();
    },
    cancel(reason) {
      const cancelled = ahead?.cancel(reason);
      lease.end();
      return cancelled ?? Promise.resolve();
    },
    claim() {
      claimed = true;
      disarm();
    },
  };
  if (ahead === null) {
    lease.end();
    return lease;
  }
  void ahead.settled.then(() => lease.end());
  // An h2 or h3 stream that fully arrived frees its slot even while the window
  // is full and the pump has stopped; the rest stays readable in the
  // transport's body queue.
  void init.transportFailure?.then(
    () => lease.end(),
    () => {},
  );
  signal?.addEventListener('abort', onAbort, { once: true });
  if (signal?.aborted) queueMicrotask(onAbort);
  arm();
  return lease;
}
async function* responseBody(
  lease: ResponseBodyLease,
  bodyIdleMs?: number,
): AsyncIterable<Uint8Array> {
  const ahead = lease.ahead;
  if (ahead === null) return;
  // One idle deadline serves every chunk wait of this body.
  const idle =
    bodyIdleMs === undefined
      ? null
      : idleDeadline(Math.max(0, bodyIdleMs), {
          timeoutReason: timeoutError(`HTTP response body idle timeout after ${bodyIdleMs}ms`),
        });
  lease.claim();
  try {
    while (true) {
      const result = await (idle === null ? ahead.receive() : idle.race(ahead.receive()));
      if (result.done) break;
      yield result.value;
    }
  } finally {
    idle?.dispose();
    lease.consume();
    await ahead.cancel();
  }
}
/** Policy used by `HttpResponse.discard()`. */
export type HttpResponseDiscardPolicy = 'consume' | 'cancel';
/**
 * Response returned by `HttpClient.request()` and `HttpSession.request()`.
 *
 * Wraps a Fetch-compatible `Response` and augments it with the request that
 * produced it, the logical `session`, the transport `connection`, the actual
 * `protocol` served, incoming `trailers`, and monotonic `timing` marks. The body
 * helpers (`text()`, `json()`, `bytes()`, `arrayBuffer()`) and the streaming
 * `body` iterable are single-consumption: the first that runs marks the body
 * consumed, and any later read — including `toFetchResponse()` — throws
 * `TypeError('Body already consumed')`. `close()` cancels an unread body
 * without throwing; use `discard('consume')` to black-hole it through EOF.
 *
 * Applications rarely construct this directly; obtain one from a request.
 *
 * ```ts no_run
 * import { HttpClient } from 'fino:net/http/client';
 *
 * const client = new HttpClient({ baseUrl: 'https://api.example.com' });
 * const res = await client.request('/users/42');
 * if (res.status === 200) {
 *   const user = await res.json();
 *   console.log(res.protocol, user);
 * } else {
 *   await res.close();
 * }
 * ```
 */
export class HttpResponse {
  readonly #response: Response;
  readonly #lease: ResponseBodyLease;
  /**
   * HTTP status code copied from the underlying response.
   */
  readonly status: number;
  /**
   * HTTP reason phrase copied from the underlying response.
   */
  readonly statusText: string;
  /**
   * Response headers.
   */
  readonly headers: Headers;
  /**
   * Final response URL after redirect handling.
   */
  readonly url: string;
  /**
   * Whether the underlying transport followed at least one redirect.
   */
  readonly redirected: boolean;
  /**
   * Metadata for the request that produced this response.
   */
  readonly request: HttpRequestInfo;
  /**
   * Logical session used for the request.
   */
  readonly session: HttpSession;
  /**
   * Transport connection metadata, or `null` when unavailable.
   */
  readonly connection: HttpConnectionInfo | null;
  /**
   * Protocol that served this response.
   */
  readonly protocol: HttpClientProtocol;
  /**
   * Incoming trailer headers.
   *
   * The promise resolves after the response body has been read when the
   * transport supports trailers.
   */
  readonly trailers: Promise<Headers>;
  /**
   * Request/response timing metadata.
   */
  readonly timing: HttpResponseTiming;
  /**
   * Streaming response body.
   *
   * Iterating this consumes the body and prevents later use of body helper
   * methods or `toFetchResponse()`.
   */
  readonly body: AsyncIterable<Uint8Array> | null;
  /**
   * Wrap a Fetch-compatible `Response` together with client-level metadata.
   *
   * Called by the client machinery; applications receive ready-made
   * `HttpResponse` values from `request()` and do not build them by hand.
   */
  constructor(init: {
    response: Response;
    request: HttpRequestInfo;
    session: HttpSession;
    connection: HttpConnectionInfo | null;
    protocol: HttpClientProtocol;
    timing: HttpResponseTiming;
    markBodyEnd: () => void;
    bodyIdleMs?: number;
    unreadBodyMs?: number;
    maxBufferedBytes?: number;
    lifecycleSignal?: MinimalAbortSignal | null;
    transportFailure?: Promise<unknown> | null;
  }) {
    this.#response = init.response;
    this.#lease = createResponseBodyLease(init);
    this.status = init.response.status;
    this.statusText = init.response.statusText;
    this.headers = init.response.headers;
    this.url = init.response.url;
    this.redirected = init.response.redirected;
    this.request = init.request;
    this.session = init.session;
    this.connection = init.connection;
    this.protocol = init.protocol;
    this.trailers = init.response.trailers;
    this.timing = init.timing;
    this.body = this.#lease.ahead === null ? null : responseBody(this.#lease, init.bodyIdleMs);
    // Watch the body iterator, not this response: a destructured `body` or a
    // `toFetchResponse()` Response can outlive it and still read the body.
    if (this.body !== null) responseLeases.register(this.body, this.#lease, this.#lease);
  }
  #assertUnused(): void {
    if (this.#lease.consumed) throw new TypeError('Body already consumed');
  }
  async #collectBody(): Promise<Uint8Array> {
    this.#assertUnused();
    this.#lease.consumed = true;
    this.#lease.claim();
    if (this.body === null) return new Uint8Array(0);
    return collectBytes(this.body);
  }
  /**
   * Consume the body and return an `ArrayBuffer`.
   */
  async arrayBuffer(): Promise<ArrayBuffer> {
    const bytes = await this.#collectBody();
    return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }
  /**
   * Consume the body and return bytes.
   */
  async bytes(): Promise<Uint8Array> {
    return this.#collectBody();
  }
  /**
   * Consume the body and decode it as UTF-8 text.
   */
  async text(): Promise<string> {
    return new TextDecoder().decode(await this.#collectBody());
  }
  /**
   * Consume the body and parse it as JSON.
   *
   * Throws `TypeError('Body already consumed')` if any body helper, `body`
   * iteration, `toFetchResponse()`, or `close()` already ran, and rejects if the
   * payload is not valid JSON.
   */
  async json(): Promise<unknown> {
    return JSON.parse(await this.text());
  }
  /**
   * Hand back the underlying Fetch-compatible `Response`.
   *
   * Marks this `HttpResponse` consumed and transfers body ownership to the
   * returned `Response`, so read the body through that object afterward. Throws
   * `TypeError('Body already consumed')` if the body was already read here.
   */
  toFetchResponse(): Response {
    this.#assertUnused();
    this.#lease.consumed = true;
    this.#lease.claim();
    return buildWireResponse({
      version: this.#response.version,
      status: this.status,
      statusText: this.statusText,
      headers: this.headers,
      body: this.body as any,
      url: this.url,
      redirected: this.redirected,
      inTrailers: this.trailers,
    });
  }
  /**
   * Release the response without reading it.
   *
   * Marks the body consumed and cancels the underlying stream if it is still
   * open. Safe to call more than once and never throws, making it the right way
   * to discard a response you do not intend to read (for example, on a status
   * you do not handle).
   */
  async close(): Promise<void> {
    if (this.#lease.consumed) return;
    this.#lease.consumed = true;
    this.#lease.claim();
    await this.#lease.cancel();
  }
  /**
   * Dispose asynchronously: equivalent to `close()`, so the value works with
   * `await using`. Repeated disposal is harmless.
   */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
  /**
   * Drop a response with explicit wire semantics.
   *
   * `consume` (the default) reads each chunk, counts its bytes, and immediately
   * releases it so the connection remains reusable. `cancel` stops after
   * headers: HTTP/1 closes its connection while HTTP/2 and HTTP/3 reset only
   * the stream. The returned number is the body bytes consumed in `consume`
   * mode and zero in `cancel` mode.
   */
  async discard(policy: HttpResponseDiscardPolicy = 'consume'): Promise<number> {
    if (policy === 'cancel') {
      await this.close();
      return 0;
    }
    this.#assertUnused();
    this.#lease.consumed = true;
    this.#lease.claim();
    let bytes = 0;
    if (this.body !== null) {
      for await (const chunk of this.body) bytes += chunk.byteLength;
    }
    return bytes;
  }
}
/** Point-in-time local scheduler state for an HTTP session. */
export interface HttpSessionCapacity {
  /** Number of configured physical connection slots. */
  readonly connections: number;
  /** Requests or streams currently holding a slot. */
  readonly active: number;
  /** Requests waiting for a slot. */
  readonly pending: number;
  /**
   * Maximum simultaneous operations the slots currently admit.
   *
   * A slot admits one operation until its connection serves h2 or h3, then up to
   * `maxConcurrentStreams`; HTTP/1.1 slots, including h2 sessions that
   * negotiated down, always admit one.
   */
  readonly limit: number;
}
interface CapacityWaiter {
  resolve(slot: number): void;
  reject(reason: unknown): void;
  signal: MinimalAbortSignal | null;
  onAbort: (() => void) | null;
}
/**
 * Logical, origin-scoped relationship with a server.
 *
 * A session pins one origin and one protocol and carries the client's default
 * headers, giving a stable identity (`id`) that outlives any single transport
 * connection. Each session owns a configured number of transport slots and a
 * bounded FIFO acquisition queue. HTTP/1.1 slots are leased exclusively;
 * HTTP/2 and HTTP/3 slots multiplex configured stream concurrency.
 * Sessions expose their lifecycle through the `events` async iterable and can
 * additionally open SSE streams, WebSockets, and WebTransport bound to the same
 * origin and headers.
 *
 * Obtain sessions from `HttpClient.session()` rather than constructing them.
 *
 * ```ts no_run
 * import { HttpClient } from 'fino:net/http/client';
 *
 * const client = new HttpClient({ protocols: ['h3'] });
 * const session = await client.session('https://api.example.com', { protocol: 'h3' });
 * try {
 *   const a = await session.request({ path: '/a' });
 *   const b = await session.request({ path: '/b' });
 *   console.log(a.session.id === b.session.id); // true — stable identity
 * } finally {
 *   await session.close();
 * }
 * ```
 */
export class HttpSession {
  readonly #client: HttpClient;
  readonly #headers: Headers;
  readonly #baseUrl: URL;
  #state: 'connecting' | 'ready' | 'draining' | 'closed' = 'ready';
  #currentConnection: HttpConnectionInfo | null = null;
  #events: HttpSessionEvent[] = [];
  #activeBySlot: number[];
  // Whether each slot's live connection was observed to multiplex (h2/h3).
  // Unknown or HTTP/1.1 slots admit one request at a time so a negotiated-down
  // slot never opens extra connections behind the configured limit.
  #slotMultiplexed: boolean[];
  readonly #fallback: boolean;
  #capacityWaiters: CapacityWaiter[] = [];
  /**
   * Stable logical session identity.
   *
   * This differs from `HttpConnectionInfo.id`; it remains stable across
   * reconnects and multiple requests on the same logical session.
   */
  readonly id: string;
  /**
   * Origin URL for the session, such as `https://api.example.com`.
   */
  readonly origin: string;
  /**
   * Protocol pinned for every request sent through this session.
   *
   * An `h2` session created by a client whose `protocols` also list
   * `'http/1.1'` offers both through TLS ALPN and serves requests over
   * HTTP/1.1 when the peer does not select h2. An `'auto'` session negotiates
   * HTTP/1.1 or `h2`. `HttpResponse.protocol` and
   * `currentConnection.protocol` report what was actually negotiated.
   */
  readonly protocol: HttpSessionProtocol;
  /**
   * Bind a session to a client, origin, protocol, and default headers.
   *
   * Applications should call `HttpClient.session()` instead, which caches and
   * reuses sessions per `protocol:origin`. `fallback` lets an `h2` session
   * negotiate down to HTTP/1.1 when the peer does not select h2.
   */
  constructor(
    client: HttpClient,
    origin: URL,
    protocol: HttpSessionProtocol,
    headers: Headers,
    fallback = false,
  ) {
    this.#client = client;
    this.#fallback = fallback && protocol === 'h2';
    this.#baseUrl = origin;
    this.#headers = headers;
    this.id = nextSessionId();
    this.origin = origin.origin;
    this.protocol = protocol;
    this.#activeBySlot = Array.from({ length: client.connections }, () => 0);
    this.#slotMultiplexed = Array.from({ length: client.connections }, () => false);
  }
  #slotLimit(slot: number): number {
    return this.protocol !== 'http/1.1' && this.#slotMultiplexed[slot]
      ? this.#client.maxConcurrentStreams
      : 1;
  }
  /** Snapshot current local connection/stream capacity and queue depth. */
  get capacity(): HttpSessionCapacity {
    let limit = 0;
    for (let slot = 0; slot < this.#activeBySlot.length; slot++) limit += this.#slotLimit(slot);
    return {
      connections: this.#activeBySlot.length,
      active: this.#activeBySlot.reduce((sum, count) => sum + count, 0),
      pending: this.#capacityWaiters.length,
      limit,
    };
  }
  /**
   * Current lifecycle state.
   *
   * `ready` sessions can send requests. `closed` sessions reject new requests.
   * `connecting` and `draining` are reserved lifecycle states for transport
   * transitions.
   */
  get state(): 'connecting' | 'ready' | 'draining' | 'closed' {
    return this.#state;
  }
  /**
   * Current transport connection, if one is active or last used.
   *
   * HTTP/3 sessions keep this as the active QUIC connection. HTTP/1.1 and HTTP/2
   * sessions update it with the most recent request's connection metadata.
   */
  get currentConnection(): HttpConnectionInfo | null {
    return this.#currentConnection;
  }
  /**
   * Async iterable replaying the lifecycle events recorded so far.
   *
   * Iterating yields the buffered `HttpSessionEvent` history and completes; it
   * is a snapshot, not a live subscription, so re-iterate to observe events
   * appended after the loop finished.
   */
  get events(): AsyncIterable<HttpSessionEvent> {
    const events = this.#events;
    return {
      async *[Symbol.asyncIterator]() {
        for (const event of events) yield event;
      },
    };
  }
  #availableSlot(): number {
    let selected = -1;
    for (let slot = 0; slot < this.#activeBySlot.length; slot++) {
      if (this.#activeBySlot[slot]! >= this.#slotLimit(slot)) continue;
      if (selected === -1 || this.#activeBySlot[slot]! < this.#activeBySlot[selected]!) {
        selected = slot;
      }
    }
    return selected;
  }
  #acquire(signal: MinimalAbortSignal | null): Promise<number> {
    const slot = this.#availableSlot();
    if (slot !== -1) {
      this.#activeBySlot[slot]!++;
      return Promise.resolve(slot);
    }
    if (this.#capacityWaiters.length >= this.#client.maxPendingRequests) {
      return Promise.reject(new Error('HTTP session pending request queue is full'));
    }
    return new Promise<number>((resolve, reject) => {
      const waiter: CapacityWaiter = { resolve, reject, signal, onAbort: null };
      if (signal !== null) {
        const onAbort = () => {
          const index = this.#capacityWaiters.indexOf(waiter);
          if (index !== -1) this.#capacityWaiters.splice(index, 1);
          reject(signal.reason);
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      this.#capacityWaiters.push(waiter);
    });
  }
  #release(slot: number): void {
    if (this.#activeBySlot[slot]! > 0) this.#activeBySlot[slot]!--;
    this.#wakeCapacityWaiter();
  }
  #wakeCapacityWaiter(): boolean {
    while (this.#capacityWaiters.length > 0) {
      const waiter = this.#capacityWaiters.shift()!;
      if (waiter.signal?.aborted) continue;
      const available = this.#availableSlot();
      if (available === -1) {
        this.#capacityWaiters.unshift(waiter);
        return false;
      }
      waiter.signal?.removeEventListener('abort', waiter.onAbort!);
      this.#activeBySlot[available]!++;
      waiter.resolve(available);
      return true;
    }
    return false;
  }
  /** Pool a connected QUIC connection as this session's h3 transport (tests). @internal */
  async _attachH3TransportForTest(conn: QuicConnection): Promise<void> {
    await this.#client._transport.closePoolSlot(this.origin, `${this.id}:0`);
    await this.#client._transport.adoptH3ConnectionForTest(this.origin, conn, {
      tls: this.#client.tls,
      poolSlot: `${this.id}:0`,
    });
  }
  async _request(input: string | URL, init: HttpRequestInit = {}): Promise<HttpResponse> {
    if (this.#state === 'closed') throw new Error('HTTP session closed');
    const url = resolveHttpUrl(this.#baseUrl, input);
    const method = init.method !== undefined ? String(init.method).toUpperCase() : 'GET';
    const headers = mergeHeaders(this.#headers, init.headers);
    const scheduledTime = performance.now();
    const timeouts = {
      ...this.#client.timeouts,
      ...normalizeHttpClientTimeouts(init.timeouts),
    };
    const retry = { ...this.#client.retry, ...init.retry };
    const attempts = positiveInteger(
      retry.maxAttempts ?? retry.attempts ?? 1,
      retry.maxAttempts !== undefined ? 'retry.maxAttempts' : 'retry.attempts',
    );
    // The legacy { attempts } shape keeps its original contract: immediate
    // transport retries and never a status retry. Any newer field opts in.
    const legacyRetry = LEGACY_RETRY_UNSET.every((key) => retry[key] === undefined);
    const retryStatuses = new Set(legacyRetry ? [] : (retry.statuses ?? DEFAULT_RETRY_STATUSES));
    const maxRetryAfterMs = retry.maxRetryAfterMs ?? retry.maxDelayMs ?? 3e4;
    if (init.duplex !== undefined && init.duplex !== 'half') {
      throw new TypeError('HttpClient request duplex must be "half"');
    }
    const replayable = isReplayable(init.body);
    const userSignal = init.signal ?? null;
    if (userSignal?.aborted) throw userSignal.reason;
    const controller = abortScope({
      signal: userSignal,
      ...(timeouts.timeoutMs === undefined
        ? {}
        : {
            timeoutMs: timeouts.timeoutMs,
            timeoutReason: timeoutError(`HTTP request total timeout after ${timeouts.timeoutMs}ms`),
          }),
    });
    let headersDeadline: ReturnType<typeof abortScope>;
    try {
      headersDeadline = abortScope(
        timeouts.headersTimeoutMs === undefined
          ? {}
          : {
              timeoutMs: timeouts.headersTimeoutMs,
              timeoutReason: timeoutError(
                `HTTP response headers timeout after ${timeouts.headersTimeoutMs}ms`,
              ),
            },
      );
    } catch (error) {
      controller.dispose();
      throw error;
    }
    const stopHeaders = onAbort(headersDeadline.signal, controller.abort);
    const cleanupHeaders = () => {
      stopHeaders();
      headersDeadline.dispose();
    };
    const cleanupDeadline = () => {
      cleanupHeaders();
      controller.dispose();
    };
    const timing: {
      scheduledTime: number;
      startTime: number;
      queueEnd: number;
      responseHeadersEnd?: number;
      firstResponseByte?: number;
      bodyEnd?: number;
      dnsStart: number | null;
      dnsEnd: number | null;
      connectStart: number | null;
      connectEnd: number | null;
      secureConnectStart: number | null;
      secureConnectEnd: number | null;
      requestHeadersEnd: number | null;
      requestBodyEnd: number | null;
    } = {
      scheduledTime,
      startTime: scheduledTime,
      queueEnd: scheduledTime,
      dnsStart: null,
      dnsEnd: null,
      connectStart: null,
      connectEnd: null,
      secureConnectStart: null,
      secureConnectEnd: null,
      requestHeadersEnd: null,
      requestBodyEnd: null,
    };
    let response!: Response;
    let connection: HttpConnectionInfo | null = null;
    let slot = -1;
    let attempt = 0;
    const canRetry = isIdempotent(method) && replayable;
    const sendOnce = async ({ attempt: current }: RetryAttempt): Promise<void> => {
      attempt = current - 1;
      try {
        slot = await this.#acquire(controller.signal);
        timing.queueEnd = performance.now();
        timing.startTime = timing.queueEnd;
        const computedReferer = computeReferrerHeader(init.referrer, init.referrerPolicy, url.href);
        const sendHeaders = new Headers(headers)._setGuard('request');
        if ((method === 'GET' || method === 'HEAD') && init.body != null) {
          throw new TypeError('HttpClient: GET and HEAD requests cannot have a body');
        }
        response = await this.#client._transport.send({
          url: url.href,
          method,
          headers: sendHeaders,
          body: init.body ?? null,
          signal: controller.signal,
          redirect: init.redirect,
          integrity: init.integrity,
          trailers: init.trailers,
          tls: init.tls ?? this.#client.tls,
          // h3 sessions pin HTTP/3; 'auto' offers h2 then http/1.1 through
          // ALPN (cleartext stays h1) and follows Alt-Svc only when the
          // client opted in with `altSvc: true`.
          protocol: this.#fallback || this.protocol === 'auto' ? 'auto' : this.protocol,
          trustedHeaders: computedReferer === null ? undefined : { referer: computedReferer },
          poolSlot: `${this.id}:${slot}`,
          altSvc: this.#client.altSvc,
          quic: init.quic as HttpQuicOptions | undefined,
          decompress: init.decompress ?? this.#client.decompress,
          maxBufferedBodyBytes: this.#client.maxBufferedResponseBytes,
          connectTimeoutMs: timeouts.connectTimeoutMs,
          context: 'HttpClient',
        });
        const metadata = getTransportResponseMetadata(response);
        const servedProtocol = protocolFromResponse(response);
        connection = {
          id: metadata?.connectionId ?? nextConnectionId(),
          protocol: servedProtocol,
          transport: transportFor(url, servedProtocol),
          localAddress: metadata?.localAddress ?? null,
          remoteAddress: metadata?.remoteAddress ?? null,
          alpnProtocol:
            metadata?.alpnProtocol ?? (servedProtocol === 'http/1.1' ? null : servedProtocol),
          connectedAt: metadata?.connectedAt ?? timing.startTime,
          reused: metadata?.reused ?? false,
          streamId: metadata?.streamId ?? null,
        };
        const multiplexed = connection.protocol !== 'http/1.1';
        if (this.#slotMultiplexed[slot] !== multiplexed) {
          this.#slotMultiplexed[slot] = multiplexed;
          if (multiplexed) while (this.#wakeCapacityWaiter()) {}
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const connectionFailed =
          /connection|session closed|GOAWAY|going away|transport/i.test(message) &&
          !/body idle|response headers|total timeout/i.test(message);
        if (slot !== -1 && connectionFailed) this.#slotMultiplexed[slot] = false;
        if (slot !== -1) this.#release(slot);
        slot = -1;
        throw error;
      }
      if (current >= attempts || !canRetry || !retryStatuses.has(response.status)) return;
      const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'));
      // A server asking for a longer pause than the policy allows gets its response back.
      if (
        retryAfterMs !== undefined &&
        (retryAfterMs > maxRetryAfterMs || !Number.isFinite(retryAfterMs))
      )
        return;
      await response.body?.cancel(undefined).catch(() => {});
      this.#release(slot);
      slot = -1;
      throw new HttpRetryableStatusError(response.status, retryAfterMs);
    };
    try {
      await retryOperation(sendOnce, {
        name: 'fino:net/http/client',
        maxAttempts: attempts,
        baseDelayMs: legacyRetry ? 0 : retry.baseDelayMs,
        factor: retry.factor,
        maxDelayMs: retry.maxDelayMs,
        jitter: retry.jitter,
        signal: controller.signal,
        retryOn: () => canRetry,
      });
    } catch (error) {
      cleanupDeadline();
      // The status marker is internal; an abort that raced it surfaces as the abort.
      if (error instanceof HttpRetryableStatusError) throw controller.signal.reason;
      throw error;
    }
    cleanupHeaders();
    timing.responseHeadersEnd = performance.now();
    const protocol = protocolFromResponse(response);
    this.#currentConnection = connection;
    this.#events.push({ type: 'connected', session: this, connection });
    return new HttpResponse({
      response,
      request: {
        method,
        url: url.href,
        headers,
        idempotent: isIdempotent(method),
        replayable,
        attempt: attempt + 1,
      },
      session: this,
      connection,
      protocol,
      timing,
      markBodyEnd: () => {
        if (timing.bodyEnd !== undefined) return;
        timing.bodyEnd = performance.now();
        cleanupDeadline();
        this.#release(slot);
      },
      bodyIdleMs: timeouts.bodyIdleTimeoutMs,
      unreadBodyMs: timeouts.unreadBodyTimeoutMs,
      maxBufferedBytes: this.#client.maxBufferedResponseBytes,
      lifecycleSignal: controller.signal,
      transportFailure: getTransportResponseMetadata(response)?.bodyClosed ?? null,
    });
  }
  /**
   * Send a request over this session and resolve to a rich `HttpResponse`.
   *
   * Resolves the target from `init.url` or `init.path` against the session
   * origin (defaulting to `/`), merges the session's default headers, and sends
   * on the session's pinned protocol. Throws if the session has been closed.
   */
  request(init: HttpSessionRequest = {}): Promise<HttpResponse> {
    return this._request(init.url ?? init.path ?? '/', init);
  }
  /**
   * Open an EventSource pinned to this session's origin and headers.
   *
   * The returned EventSource uses merged session and per-call headers and
   * inherits the client's TLS policy unless `options.tls` overrides it.
   */
  sse(path: string | URL, options: SseOptions = {}): EventSource {
    const url = resolveHttpUrl(this.#baseUrl, path);
    const headers = mergeHeaders(this.#headers, options.headers);
    return new EventSource(url.href, {
      ...options,
      headers,
      tls: options.tls ?? this.#client.tls,
    });
  }
  /**
   * Open a WebSocket pinned to this session's origin and headers.
   *
   * Rewrites the URL scheme to `ws:`/`wss:`, merges session headers into the
   * upgrade request, and resolves once the socket is open. Only HTTP/1.1 and
   * `'auto'` sessions are supported (both upgrade over HTTP/1.1); an `h2` or
   * `h3` session throws because WebSocket
   * over those protocols needs Extended CONNECT, which is not yet implemented.
   */
  async websocket(
    path: string | URL,
    options: HttpWebSocketOptions = {},
  ): Promise<WebSocketConnection> {
    if (this.protocol === 'h2' || this.protocol === 'h3') throw unsupportedWebSocket(this.protocol);
    const url = resolveWebSocketUrl(this.#baseUrl, path);
    const headers = mergeHeaders(this.#headers, options.headers);
    const socket = WebSocketConnection.connect(url, {
      ...options,
      headers: headersToRecord(headers),
    });
    return waitForWebSocketOpen(socket);
  }
  /**
   * Open a WebTransport session over this session's QUIC transport.
   *
   * Reuses the session's H3 transport (establishing it on first use), sends any
   * `protocols` as `sec-webtransport-protocol`, and resolves once the transport
   * is ready. Requires an `h3` session and an `https:` URL; other protocols
   * throw.
   */
  async webtransport(
    path: string | URL,
    options: HttpWebTransportOptions = {},
  ): Promise<WebTransport> {
    if (this.#state === 'closed') throw new Error('HTTP session closed');
    if (this.protocol !== 'h3') throw unsupportedWebTransport(this.protocol);
    const url = resolveWebTransportUrl(this.#baseUrl, path);
    const headers = mergeHeaders(this.#headers, options.headers);
    if (options.protocols !== undefined && options.protocols.length > 0) {
      headers.set('sec-webtransport-protocol', options.protocols.join(', '));
    }
    const lease = await this.#client._transport.acquireH3Session(url.href, {
      tls: options.tls ?? this.#client.tls,
      quic: options.quic as HttpQuicOptions | undefined,
      poolSlot: `${this.id}:0`,
      connectTimeoutMs: this.#client.timeouts.connectTimeoutMs,
    });
    const webtransport = await lease.session.webtransport(url.href, {
      headers,
      webTransportOptions: options,
    } as H3FetchInit);
    await webtransport.ready;
    return webtransport;
  }
  /**
   * Drop the current transport while keeping the session's logical identity.
   *
   * Emits a `reconnecting` event carrying `options.reason`, tears down any live
   * H3 transport, and clears the current connection so the next request
   * re-establishes one. The session `id` and origin are unchanged. Throws if the
   * session is already closed.
   */
  async reconnect(options: ReconnectOptions = {}): Promise<void> {
    if (this.#state === 'closed') throw new Error('HTTP session closed');
    this.#events.push({
      type: 'reconnecting',
      session: this,
      reason: options.reason,
    });
    // Only close() ends connects in flight; one the reconnect did not start
    // finishes and becomes the replacement connection.
    await Promise.all(
      this.#activeBySlot.map((_, slot) =>
        this.#client._transport.closePoolSlot(this.origin, `${this.id}:${slot}`, {
          connecting: false,
        }),
      ),
    );
    // Replacement connections renegotiate, so admit one request per slot until
    // the new connection proves it multiplexes.
    this.#slotMultiplexed.fill(false);
    this.#currentConnection = null;
  }
  /**
   * Close the session and release its transport.
   *
   * Transitions to the `closed` state, tears down any H3 transport, evicts the
   * shared HTTP/2 pool entry for the origin when the session is `h2`, and emits
   * a final `closed` event with `options.reason`. Idempotent: closing an
   * already-closed session is a no-op. After closing, `request()` throws.
   */
  async close(options: CloseOptions = {}): Promise<void> {
    if (this.#state === 'closed') return;
    this.#state = 'closed';
    for (const waiter of this.#capacityWaiters.splice(0)) {
      waiter.signal?.removeEventListener('abort', waiter.onAbort!);
      waiter.reject(new Error('HTTP session closed'));
    }
    await Promise.all(
      this.#activeBySlot.map((_, slot) =>
        this.#client._transport.closePoolSlot(this.origin, `${this.id}:${slot}`),
      ),
    );
    this.#events.push({
      type: 'closed',
      session: this,
      reason: options.reason,
    });
  }
  /**
   * Dispose asynchronously: equivalent to `close()`, so the value works with
   * `await using`. Repeated disposal is harmless.
   */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
/**
 * Reusable HTTP client that owns shared policy and logical sessions.
 *
 * An `HttpClient` bundles a base URL, default headers, protocol preferences,
 * and TLS settings, then applies them across `request()`, `fetch()`, `sse()`,
 * `websocket()`, and `webtransport()`. It transparently manages a pool of
 * `HttpSession` objects keyed by `protocol:origin`, creating one on demand and
 * reusing it for subsequent requests to the same origin, which is what lets
 * HTTP/2 and HTTP/3 keep their multiplexed transports warm. Use it instead of
 * global `fetch()` when you want reuse, protocol control, or the request,
 * connection, and timing metadata carried on `HttpResponse`.
 *
 * Close the client when done to release every session and pooled connection.
 *
 * ```ts no_run
 * import { HttpClient } from 'fino:net/http/client';
 *
 * const client = new HttpClient({
 *   baseUrl: 'https://api.example.com',
 *   headers: { authorization: 'Bearer t0ken' },
 *   protocols: ['h2', 'http/1.1'],
 * });
 * try {
 *   const res = await client.request('/users');
 *   console.log(res.status, await res.json());
 * } finally {
 *   await client.close();
 * }
 * ```
 */
export class HttpClient {
  readonly #baseUrl?: URL;
  readonly #headers: Headers;
  readonly #protocols: readonly HttpSessionProtocol[];
  readonly #sessions = new Map<string, HttpSession>();
  readonly #transport: HttpTransport;
  #closed = false;
  /**
   * TLS options inherited by requests, SSE helpers, and HTTP/3 sessions.
   */
  readonly tls?: HttpClientOptions['tls'];
  /** Configured physical connections per origin. */
  readonly connections: number;
  /** Configured active stream ceiling for each H2/H3 connection. */
  readonly maxConcurrentStreams: number;
  /** Configured local acquisition queue bound. */
  readonly maxPendingRequests: number;
  /** Configured unread response bound for multiplexed streams. */
  readonly maxBufferedResponseBytes: number;
  /** Default request deadlines, normalized to the canonical `...TimeoutMs` keys. */
  readonly timeouts: HttpClientTimeouts;
  /** Default safe retry policy. */
  readonly retry: HttpClientRetryOptions;
  /** Default transparent content decoding policy. */
  readonly decompress: boolean;
  /** Whether 'auto' sessions follow Alt-Svc to HTTP/3. */
  readonly altSvc: boolean;
  /**
   * Create a client with the given default policy.
   *
   * All options are optional; the defaults are no base URL, no headers, and
   * `'auto'` protocol negotiation. Throws `TypeError` if `baseUrl` is not an
   * `http:` or `https:` URL.
   */
  constructor(options: HttpClientOptions = {}) {
    this.#baseUrl =
      options.baseUrl !== undefined ? resolveHttpUrl(undefined, options.baseUrl) : undefined;
    this.#headers = new Headers(options.headers);
    this.#protocols =
      options.protocols === undefined || options.protocols.length === 0
        ? ['auto']
        : options.protocols;
    this.tls = options.tls;
    this.connections = positiveInteger(options.connections ?? 1, 'connections');
    this.maxConcurrentStreams = positiveInteger(
      options.maxConcurrentStreams ?? 100,
      'maxConcurrentStreams',
    );
    this.maxPendingRequests = nonNegativeInteger(
      options.maxPendingRequests ?? 1024,
      'maxPendingRequests',
    );
    this.maxBufferedResponseBytes = positiveInteger(
      options.maxBufferedResponseBytes ?? 16 * 1024 * 1024,
      'maxBufferedResponseBytes',
    );
    this.timeouts = withLegacyTimeoutKeys(normalizeHttpClientTimeouts(options.timeouts));
    this.retry = options.retry ?? { attempts: 1 };
    this.decompress = options.decompress !== false;
    this.altSvc = options.altSvc === true;
    this.#transport = options.transport ?? defaultHttpTransport;
  }
  /**
   * Underlying `HttpTransport` owned or shared by this client.
   *
   * @internal
   */
  get _transport(): HttpTransport {
    return this.#transport;
  }
  #assertOpen(): void {
    if (this.#closed) throw new Error('HTTP client closed');
  }
  async #sessionFor(url: URL, protocol?: HttpSessionProtocol): Promise<HttpSession> {
    const selected = protocol ?? this.#protocols[0]!;
    const key = `${selected}:${url.origin}`;
    let session = this.#sessions.get(key);
    if (session === undefined || session.state === 'closed') {
      session = new HttpSession(
        this,
        new URL(url.origin + '/'),
        selected,
        this.#headers,
        this.#protocols.includes('http/1.1'),
      );
      this.#sessions.set(key, session);
    }
    return session;
  }
  /**
   * Send a request and resolve to a rich `HttpResponse`.
   *
   * Accepts a string, `URL`, or Fetch `Request`; a `Request` contributes its
   * method, headers, and body, which `init` can still override. The target is
   * resolved against the client base URL, routed through the pooled session for
   * its origin, and sent on the client's first protocol (negotiated by default).
   * Throws `TypeError` for
   * non-HTTP(S) URLs and throws if the client has been closed.
   *
   * ```ts no_run
   * const res = await client.request('/users', { method: 'POST', body: '{}' });
   * console.log(res.status, res.protocol, res.connection?.transport);
   * ```
   */
  async request(input: string | URL | Request, init: HttpRequestInit = {}): Promise<HttpResponse> {
    this.#assertOpen();
    const url =
      input instanceof Request
        ? resolveHttpUrl(this.#baseUrl, input.url)
        : resolveHttpUrl(this.#baseUrl, input);
    const requestInit =
      input instanceof Request
        ? {
            ...init,
            method: input.method,
            headers: mergeHeaders(input.headers, init.headers),
            body: init.body !== undefined ? init.body : input.hasBody ? input.body : undefined,
          }
        : init;
    const session = await this.#sessionFor(url);
    return session._request(url, requestInit);
  }
  /**
   * Send a request and return a plain Fetch-compatible `Response`.
   *
   * A convenience wrapper over `request()` for code that only wants the standard
   * `Response` and none of the extra client metadata. The returned `Response`
   * owns the body, so read it from that object.
   *
   * ```ts no_run
   * const res = await client.fetch('/health');
   * console.log(await res.text());
   * ```
   */
  async fetch(input: string | URL | Request, init: HttpRequestInit = {}): Promise<Response> {
    const response = await this.request(input, init);
    return response.toFetchResponse();
  }
  /**
   * Get the pooled logical session for an origin, creating it if needed.
   *
   * The origin is resolved against the base URL and the session is cached per
   * `protocol:origin`; passing an explicit `options.protocol` selects (and keys)
   * a distinct session. Reuse the returned session to send correlated requests
   * and to observe lifecycle events. Throws for non-HTTP(S) URLs or if the
   * client is closed.
   */
  async session(origin: string | URL, options: HttpSessionOptions = {}): Promise<HttpSession> {
    this.#assertOpen();
    const url = resolveHttpUrl(this.#baseUrl, origin);
    return this.#sessionFor(url, options.protocol);
  }
  /**
   * Open an EventSource using this client's base URL and default headers.
   *
   * The stream is not pooled as an `HttpSession`, but it shares client headers
   * and TLS options.
   */
  sse(input: string | URL, options: SseOptions = {}): EventSource {
    this.#assertOpen();
    const url = resolveHttpUrl(this.#baseUrl, input);
    const headers = mergeHeaders(this.#headers, options.headers);
    return new EventSource(url.href, {
      ...options,
      headers,
      tls: options.tls ?? this.tls,
    });
  }
  /**
   * Open a WebSocket using this client's base URL and default headers.
   *
   * Resolves once the socket reaches `OPEN`. Client-level WebSockets use the
   * HTTP/1.1 WebSocket transport; use session helpers when protocol pinning is
   * important.
   */
  async websocket(
    input: string | URL,
    options: HttpWebSocketOptions = {},
  ): Promise<WebSocketConnection> {
    this.#assertOpen();
    const url = resolveWebSocketUrl(this.#baseUrl, input);
    const headers = mergeHeaders(this.#headers, options.headers);
    const socket = WebSocketConnection.connect(url, {
      ...options,
      headers: headersToRecord(headers),
    });
    return waitForWebSocketOpen(socket);
  }
  /**
   * Open a WebTransport session using this client's base URL and default
   * headers.
   *
   * This uses or creates an HTTP/3 session for the target origin and rejects
   * non-HTTPS URLs.
   */
  async webtransport(
    input: string | URL,
    options: HttpWebTransportOptions = {},
  ): Promise<WebTransport> {
    this.#assertOpen();
    const url = resolveWebTransportUrl(this.#baseUrl, input);
    const session = await this.#sessionFor(url, 'h3');
    return session.webtransport(url, options);
  }
  /**
   * Close pooled sessions and drop them from the cache.
   *
   * Currently closes every logical session the client holds, releasing their
   * transports. The client itself stays usable and will lazily recreate sessions
   * on the next request.
   */
  async closeIdleSessions(): Promise<void> {
    for (const session of this.#sessions.values()) await session.close();
    this.#sessions.clear();
  }
  /**
   * Close the client and every session it owns.
   *
   * Idempotent. After closing, `request()`, `session()`, and the SSE/WebSocket/
   * WebTransport helpers throw. Always call this when finished to avoid leaking
   * pooled HTTP/2 and HTTP/3 connections.
   */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.closeIdleSessions();
  }
  /**
   * Dispose asynchronously: equivalent to `close()`, so the value works with
   * `await using`. Repeated disposal is harmless.
   */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
