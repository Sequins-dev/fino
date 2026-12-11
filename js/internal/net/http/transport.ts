/**
 * internal:net/http/transport — core HTTP/1.1, HTTP/2, and HTTP/3 transport
 * engine.
 *
 * `HttpTransport` owns per-instance H1 keep-alive, H2 multiplexed, and H3 QUIC
 * connection pools plus an RFC 7838 `Alt-Svc` cache. `HttpClient`
 * (`fino:net/http/client`), global `fetch()` (`internal:globals/fetch`), and
 * `EventSource` (`fino:net/http/eventsource`) all layer on `HttpTransport`
 * rather than coupling to `fetch()`.
 *
 * Each `HttpTransport` instance is self-contained and Realm-isolated; callers
 * that share a Realm's default pools and Alt-Svc cache use
 * `defaultHttpTransport`, while callers that want strict isolation construct
 * their own `new HttpTransport()`.
 *
 * Learn more:
 * - HTTP Semantics: https://www.rfc-editor.org/rfc/rfc9110
 * - HTTP/1.1 Messaging: https://www.rfc-editor.org/rfc/rfc9112
 * - HTTP/2: https://www.rfc-editor.org/rfc/rfc9113
 * - HTTP/3: https://www.rfc-editor.org/rfc/rfc9114
 * - HTTP Alternative Services (Alt-Svc): https://www.rfc-editor.org/rfc/rfc7838
 * - WHATWG Fetch Standard: https://fetch.spec.whatwg.org/
 * - W3C Subresource Integrity: https://www.w3.org/TR/SRI/
 *
 * @internal
 */
import { collectBytes } from 'fino:bytes';
import { lookupAll } from 'fino:net/dns';
import type { Socket } from 'fino:net/socket';
import { dial } from 'internal:net/connect';
import type { TlsSocket } from 'fino:net/tls';
import { QuicEndpoint, type QuicAddress, type QuicConnection } from 'fino:net/quic';
import {
  Request,
  Response,
  Headers,
  buildWireRequest,
  buildWireResponse,
} from 'internal:net/http/wire';
import { H1ClientDriver } from 'internal:net/http/h1';
import { brotliAvailable, createDecompressor } from 'fino:compress';
import { topic } from 'fino:context/topic';
import {
  runtimeEvent as otelRuntimeEvent,
  runtimeTopicName as otelRuntimeTopic,
} from '../../diagnostics.ts';
import * as loop from 'internal:runtime/loop';
import type { CancelablePromise } from 'internal:runtime/loop';
import { timeoutError, withAbort, withDeadline, type AbortSource } from 'internal:abort';
import type { BufferedBytesReader, BytesWriter } from '../../stream.ts';
import { ReadableStream } from '../../../globals/webstreams.ts';
import { AltSvcCache, BLOCKED_HTTP_PORTS, type AltService } from './alt-svc.ts';
import { ConnectionPool } from './connection-pool.ts';
import { h2Available } from './h2/bindings.ts';
import { h3Available } from './h3/bindings.ts';
import { H3ClientSession, isH3PreDispatchError } from './h3/client.ts';
import {
  H2ConnectionPool,
  createPoolEntry,
  connectionSecurityKey,
  multiplexedHeaderFields,
} from './pool.ts';
import {
  hasConnectionClose,
  isIdempotentMethod,
  isRedirectStatus,
  responseHasBody,
} from './semantics.ts';
import { assertFetchIntegrity } from '../../security/sri.ts';

// ---------------------------------------------------------------------------
// Constants & Shared Symbols
// ---------------------------------------------------------------------------

const DEFAULT_MAX_REDIRECTS = 20;
const H1_IDLE_MS = 6e4;
/**
 * Handshake budget for an Alt-Svc-discovered alternative. On networks that
 * drop UDP the QUIC handshake would otherwise stall until its own timeout;
 * this bounds the stall before falling back to TCP and marking it broken.
 */
const H3_ALT_SVC_HANDSHAKE_MS = 1_000;
/**
 * A pooled QUIC connection idle for this close to its negotiated idle
 * timeout is presumed already discarded by the peer and is not reused.
 */
const H3_IDLE_MARGIN_MS = 1_000;
/** Bound on resolving an h3 authority when no connect deadline covers it. */
const H3_DNS_TIMEOUT_MS = 5_000;

/** Shared symbol storing transport metadata on a `Response`. */
export const TRANSPORT_RESPONSE_METADATA = Symbol.for('fino.fetch.response-metadata');
const H3_CONNECT_FAILED = Symbol('http.transport.h3.connectFailed');

let globalH3HandshakeTimeoutMsForTest: number | null = null;
let transportConnectionSeq = 0;
let transportRequestSeq = 0;

// ---------------------------------------------------------------------------
// Public Internal Types
// ---------------------------------------------------------------------------

/** Application protocol selection for an `HttpTransport` request. */
export type HttpTransportProtocol = 'auto' | 'http/1.1' | 'h2' | 'h3';

/** TLS client and trust options accepted by `HttpTransport`. */
export interface HttpTlsOptions {
  ca?: string;
  rejectUnauthorized?: boolean;
  cert?: string;
  key?: string;
}

/** Explicit QUIC options for an HTTP/3 request. */
export type HttpQuicOptions = Record<string, unknown> & {
  serverName?: string;
  verifyPeer?: boolean;
};

/** Custom hostname resolver injected into `HttpTransport`. */
export type HttpLookup = (hostname: string) => Promise<{ address: string; family: number }>;

/** Minimal abort signal shape accepted by `HttpTransport`. */
export interface MinimalAbortSignal {
  aborted: boolean;
  reason: unknown;
  addEventListener(type: string, fn: () => void, opts?: { once?: boolean }): void;
  removeEventListener(type: string, fn: () => void): void;
}

/** Transport metadata attached internally to a response produced by `HttpTransport`. */
export interface HttpTransportResponseMetadata {
  connectionId: string;
  connectedAt: number;
  reused: boolean;
  streamId: number | bigint | null;
  localAddress: unknown | null;
  remoteAddress: unknown | null;
  alpnProtocol: string | null;
  /**
   * Resolves once the transport has delivered the whole body and rejects when
   * its stream or connection fails, without anything reading the body. Absent
   * where the transport only learns that by reading (HTTP/1.1).
   */
  bodyClosed?: Promise<void> | null;
}

/** Connection details for an HTTP/3 session lease (used by WebTransport). */
export interface HttpH3SessionLease {
  session: H3ClientSession;
  connectionId: string;
  connectedAt: number;
  localAddress: unknown;
  remoteAddress: unknown;
  reused: boolean;
}

/** Error raised for redirect policy or redirect target failures (a `TypeError` subclass). */
export class HttpRedirectError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = 'HttpRedirectError';
  }
}

/** Normalized request descriptor executed by `HttpTransport.send()`. */
export interface HttpTransportRequest {
  url: string;
  /** Optional already-parsed URL matching `url` to avoid redundant URL parsing. */
  parsedUrl?: URL | undefined;
  method: string;
  headers: Headers;
  body?: unknown;
  signal?: MinimalAbortSignal | null | undefined;
  redirect?: 'follow' | 'error' | 'manual' | undefined;
  maxRedirects?: number | undefined;
  integrity?: string | undefined;
  trailers?: Headers | (() => Headers | Promise<Headers>) | undefined;
  tls?: HttpTlsOptions | undefined;
  protocol?: HttpTransportProtocol | undefined;
  /** Transport-generated headers (e.g. computed `Referer`) appended past public guards. */
  trustedHeaders?: Record<string, string> | undefined;
  /**
   * Preserve caller headers that Fetch's `'request'` guard would drop (such as
   * explicit `Cookie` headers on `EventSource`). Defaults to `false`.
   */
  bypassRequestHeaderGuard?: boolean | undefined;
  /** Dedicated reusable pool slot key (used by `HttpClient` sessions and sandboxes). */
  poolSlot?: string | undefined;
  /** Enable transparent response decompression (`gzip`, `deflate`, `br`). Defaults to `true`. */
  decompress?: boolean | undefined;
  /** Per-stream unread response body bound for newly-created H2/H3 transports. */
  maxBufferedBodyBytes?: number | undefined;
  /** DNS plus transport setup deadline in milliseconds. */
  connectTimeoutMs?: number | undefined;
  /** Explicit QUIC options for HTTP/3 connections. */
  quic?: HttpQuicOptions | undefined;
  /**
   * Whether an `'auto'` request may follow a cached Alt-Svc h3 alternative.
   * Defaults to `true` when `poolSlot` is unset and `false` when set.
   */
  altSvc?: boolean | undefined;
  /** Custom hostname resolver (requires `poolSlot` and is incompatible with `protocol: 'h3'`). */
  lookup?: HttpLookup | undefined;
  /** Enforce the WHATWG blocked-port list. Defaults to `true`. */
  enforceAllowedPorts?: boolean | undefined;
  /** Error/trace context label (e.g. `'fetch'`). Defaults to `'fetch'`. */
  context?: string | undefined;
}

/** Options for constructing an `HttpTransport`. */
export interface HttpTransportOptions {
  /** Override the Alt-Svc HTTP/3 handshake timeout in milliseconds (primarily for tests). */
  h3HandshakeTimeoutMs?: number | null;
}

// ---------------------------------------------------------------------------
// Internal Pool Types & Helpers
// ---------------------------------------------------------------------------

interface TraceRuntime {
  requestId?: string;
  hop?: number;
}

interface ClosableSocket {
  closed: boolean;
  close(): void;
}

interface H1PoolEntry {
  key: string;
  id: string;
  connectedAt: number;
  sock: Socket | TlsSocket;
  reader: BufferedBytesReader;
  writer: BytesWriter;
  busy: boolean;
  requests: number;
  /** Unreferenced: an idle connection must not keep the Realm alive. */
  idleTimer: CancelablePromise | null;
}

interface H1Lease {
  entry: H1PoolEntry;
  release(reusable: boolean): void;
}

/** One pooled HTTP/3 connection. */
interface H3PoolConnection {
  readonly key: string;
  readonly id: string;
  readonly endpoint: QuicEndpoint;
  readonly conn: QuicConnection;
  readonly session: H3ClientSession;
  readonly connectedAt: number;
  lastActiveAt: number;
  requests: number;
  /** Requests dispatched on this connection whose response has not settled. */
  inflight: number;
  /** Set once the pool stops handing it out; it closes when `inflight` drains. */
  retired: boolean;
}

/** Where an h3 request goes and how it was chosen. */
interface H3Route {
  /** Alt-Svc alternative, or null to use the origin's own authority (pinned h3). */
  alt: AltService | null;
  /** Slot that owns the connection, if any. */
  poolSlot: string | undefined;
  /** Pinned requests may not fall back to TCP. */
  pinned: boolean;
}

interface H3RequestOptions {
  method: string;
  headers: Headers;
  body: unknown;
  signal: MinimalAbortSignal | null;
  tls: HttpTlsOptions | undefined;
  quic: HttpQuicOptions | undefined;
  trailers: Headers | (() => Headers | Promise<Headers>) | undefined;
  connectTimeout: number | undefined;
  maxBufferedBodyBytes: number | undefined;
  trustedHeaders: Record<string, string> | undefined;
  bypassRequestHeaderGuard: boolean;
}

/** Read transport metadata recorded on a response by `HttpTransport`. */
export function getTransportResponseMetadata(
  response: Response,
): HttpTransportResponseMetadata | null {
  return (response as any)[TRANSPORT_RESPONSE_METADATA] ?? null;
}

function setTransportResponseMetadata(
  response: Response,
  metadata: HttpTransportResponseMetadata,
): void {
  Object.defineProperty(response, TRANSPORT_RESPONSE_METADATA, { value: metadata });
}

const _topicFetchStart = topic(otelRuntimeTopic('fetch', 'request', 'start'));
const _topicFetchEnd = topic(otelRuntimeTopic('fetch', 'request', 'end'));
const _topicFetchError = topic(otelRuntimeTopic('fetch', 'request', 'error'));

/** Parse and validate that `url` uses `http:` or `https:`. */
export function parseHttpUrl(url: string | URL, context = 'fetch'): URL {
  const parsed = url instanceof URL ? url : new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`${context}: non-HTTP/S URL is not allowed: '${parsed.href}'`);
  }
  return parsed;
}

/** Throw `TypeError` if `url` targets a WHATWG blocked port. */
export function assertAllowedPort(url: string | URL, context = 'fetch'): void {
  const parsed = url instanceof URL ? url : new URL(url);
  if (parsed.port === '') return;
  const port = Number(parsed.port);
  if (BLOCKED_HTTP_PORTS.has(port)) {
    throw new TypeError(`${context}: URL port ${port} is blocked`);
  }
}

/**
 * Compute the outgoing `Referer` header value from an explicit `referrer` URL
 * and `referrerPolicy`. Returns `null` when no `Referer` header should be sent.
 */
export function computeReferrerHeader(
  referrer: string | undefined,
  policy: string | undefined,
  requestUrl: string | URL,
): string | null {
  if (referrer === 'no-referrer') return null;
  const effectivePolicy = policy ?? 'strict-origin-when-cross-origin';
  const effectiveReferrer =
    typeof referrer === 'string' && referrer !== 'about:client' ? referrer : undefined;
  if (!effectiveReferrer || effectivePolicy === 'no-referrer') return null;
  try {
    const refUrl = new URL(effectiveReferrer);
    const reqUrl = requestUrl instanceof URL ? requestUrl : new URL(requestUrl);
    const sameOrigin = refUrl.origin === reqUrl.origin;
    const isHttps = reqUrl.protocol === 'https:';
    const refIsHttps = refUrl.protocol === 'https:';
    if (effectivePolicy === 'unsafe-url') return effectiveReferrer;
    if (effectivePolicy === 'origin') return refUrl.origin + '/';
    if (effectivePolicy === 'origin-when-cross-origin') {
      return sameOrigin ? effectiveReferrer : refUrl.origin + '/';
    }
    if (effectivePolicy === 'same-origin') {
      return sameOrigin ? effectiveReferrer : null;
    }
    if (effectivePolicy === 'strict-origin') {
      return !isHttps || refIsHttps ? refUrl.origin + '/' : null;
    }
    if (
      effectivePolicy === 'no-referrer-when-downgrade' ||
      effectivePolicy === 'strict-origin-when-cross-origin'
    ) {
      if (!isHttps || refIsHttps) {
        return sameOrigin ? effectiveReferrer : refUrl.origin + '/';
      }
    }
  } catch {}
  return null;
}

/**
 * Override the default HTTP/3 handshake timeout across transports for
 * deterministic tests. Pass `null` to restore the default.
 */
export function setGlobalH3HandshakeTimeoutForTest(ms: number | null): void {
  if (ms !== null && (!Number.isFinite(ms) || ms < 1)) {
    throw new TypeError('fetch H3 handshake timeout must be null or a positive finite number');
  }
  globalH3HandshakeTimeoutMsForTest = ms === null ? null : Math.floor(ms);
}

function originKey(parsed: URL): string {
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  return `${parsed.protocol}//${parsed.hostname}:${port}`;
}

function tlsPoolKey(origin: string, tls: HttpTlsOptions | undefined): string {
  return `${origin}#tls:${connectionSecurityKey({
    verifyPeer: tls?.rejectUnauthorized !== false,
    ca: tls?.ca,
    certificateFile: tls?.cert,
    privateKeyFile: tls?.key,
  })}`;
}

function quicCaFromTls(ca: string | undefined): { file: string } | undefined {
  return ca === undefined ? undefined : { file: ca };
}

function urlHostname(url: URL): string {
  const hostname = url.hostname;
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

/**
 * QUIC options for an h3 connection to `origin`. The TLS server name is always
 * the ORIGIN host (RFC 7838 §2.1: the alternative must be authoritative for
 * the origin), never an Alt-Svc alternative host.
 */
function h3QuicOptions(
  origin: URL,
  tls: HttpTlsOptions | undefined,
  quic: HttpQuicOptions | undefined,
): HttpQuicOptions {
  const base: HttpQuicOptions =
    quic !== undefined
      ? { ...quic, verifyPeer: quic.verifyPeer ?? tls?.rejectUnauthorized !== false }
      : {
          verifyPeer: tls?.rejectUnauthorized !== false,
          ...(tls?.ca !== undefined ? { ca: quicCaFromTls(tls.ca) } : {}),
          ...(tls?.cert !== undefined ? { certificateFile: tls.cert } : {}),
          ...(tls?.key !== undefined ? { privateKeyFile: tls.key } : {}),
        };
  return { ...base, serverName: quic?.serverName ?? urlHostname(origin) };
}

/**
 * Resolve an h3 authority. `A` and `AAAA` are queried together under a
 * deadline; IPv4 is preferred when both answer, so IPv6-only hosts still
 * resolve. An IP literal is returned directly.
 */
export async function resolveQuicAddress(
  host: string,
  port: number,
  options: {
    lookup?: (
      hostname: string,
      opts: NonNullable<Parameters<typeof lookupAll>[1]>,
    ) => Promise<{ address: string }[]>;
    timeoutMs?: number;
  } = {},
): Promise<QuicAddress> {
  const lookup = options.lookup ?? lookupAll;
  const hostname = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (hostname.includes(':')) return { family: 'ipv6', ip: hostname, port };
  const [v4, v6] = await withDeadline(
    (signal) =>
      Promise.allSettled([
        lookup(hostname, { family: 4, signal }),
        lookup(hostname, { family: 6, signal }),
      ]),
    {
      timeoutMs: options.timeoutMs ?? H3_DNS_TIMEOUT_MS,
      timeoutReason: timeoutError(`HTTP/3 DNS lookup for ${hostname} timed out`),
    },
  );
  const first = (result: PromiseSettledResult<{ address: string }[]>) =>
    result.status === 'fulfilled' ? (result.value[0]?.address ?? null) : null;
  const ipv4 = first(v4);
  if (ipv4 !== null) return { family: 'ipv4', ip: ipv4, port };
  const ipv6 = first(v6);
  if (ipv6 !== null) return { family: 'ipv6', ip: ipv6, port };
  throw v4.status === 'rejected'
    ? v4.reason
    : Object.assign(new Error(`dns: no addresses for '${hostname}'`), {
        code: 'ENOTFOUND',
        hostname,
      });
}

function isReplayableForH3(body: unknown): boolean {
  return (
    body === null ||
    body === undefined ||
    typeof body === 'string' ||
    body instanceof Uint8Array ||
    body instanceof ArrayBuffer
  );
}

function describeQuicClose(error: unknown, conn: QuicConnection | null, stage: string): unknown {
  if (!(error instanceof Error) || error.message !== 'QUIC connection is closed') return error;
  const info = conn?.closeInfo;
  const detail =
    info === null || info === undefined
      ? ''
      : ` (${info.type} ${info.errorCode}${info.reason ? `: ${info.reason}` : ''})`;
  const described = new Error(`QUIC connection is closed during ${stage}${detail}`);
  return Object.assign(described, { cause: error });
}

function h3Key(parsed: URL, route: H3Route, quic: HttpQuicOptions): string {
  const authority = route.alt === null ? 'origin' : `${route.alt.host}:${route.alt.port}`;
  return `${route.poolSlot ?? ''}|${originKey(parsed)}|${connectionSecurityKey(quic)}|${authority}`;
}

function h3ConnectFailed(error: unknown): boolean {
  return error !== null && typeof error === 'object' && H3_CONNECT_FAILED in error;
}

function h3SafeToFallback(error: unknown, method: string): boolean {
  return isH3PreDispatchError(error) || h3ConnectFailed(error) || isIdempotentMethod(method);
}

function h3IdleLimitMs(conn: QuicConnection): number {
  const limits = [
    conn.localTransportParameters?.maxIdleTimeoutMs,
    conn.remoteTransportParameters?.maxIdleTimeoutMs,
  ].filter((value): value is number => typeof value === 'number' && value > 0);
  return limits.length === 0 ? Infinity : Math.min(...limits);
}

function h3Alive(entry: H3PoolConnection): boolean {
  if (entry.session.closed) return false;
  if (entry.conn.closing || entry.conn.closeInfo !== null || entry.conn.state === 'closed') {
    return false;
  }
  if (entry.inflight > 0 || entry.session.activeRequests > 0) return true;
  if (entry.session.goingAway) return false;
  const limit = h3IdleLimitMs(entry.conn);
  return performance.now() - entry.lastActiveAt < limit - Math.min(H3_IDLE_MARGIN_MS, limit / 4);
}

function closeSocket(sock: ClosableSocket | null | undefined): void {
  if (sock && !sock.closed) {
    try {
      sock.close();
    } catch {}
  }
}

function raceAbort<T>(
  signal: MinimalAbortSignal | null | undefined,
  promise: Promise<T>,
): Promise<T> {
  return signal ? withAbort(() => promise, signal) : promise;
}

function appendTrustedHeaders(request: Request, headers?: Record<string, string>): void {
  if (headers === undefined) return;
  for (const [name, value] of Object.entries(headers)) {
    request._appendTrustedHeader(name, value);
  }
}

function preserveGuardedHeaders(request: Request, source: Headers): void {
  source.forEach((value, name) => {
    if (!request.headers.has(name)) {
      request._appendTrustedHeader(name, value);
    }
  });
}

function bytesToIterable(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      let done = false;
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          if (done) return { done: true, value: undefined };
          done = true;
          return { done: false, value: bytes };
        },
      };
    },
  };
}

/**
 * Bind a streaming upload to the request's abort signal so aborting cancels a
 * parked `ReadableStream` producer immediately.
 */
function abortableUpload(body: unknown, signal: MinimalAbortSignal | null): unknown {
  if (signal === null || !(body instanceof ReadableStream)) return body;
  const reader = body.getReader() as {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel(reason?: unknown): Promise<void>;
  };
  const onAbort = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  const detach = () => signal.removeEventListener('abort', onAbort);
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  const source = {
    async pull(controller: { enqueue(chunk: Uint8Array): void; close(): void }) {
      try {
        const result = await reader.read();
        if (result.done) {
          detach();
          controller.close();
        } else controller.enqueue(result.value!);
      } catch (error) {
        detach();
        throw error;
      }
    },
    cancel(reason: unknown) {
      detach();
      return reader.cancel(reason);
    },
  };
  return new ReadableStream(source as never, { highWaterMark: 0 } as never);
}

/**
 * Wrap a body async iterable with socket/lease cleanup on completion, error,
 * or abort. Checks `signal` before and during each `.next()` call.
 */
function wrapBody(
  rawBody: AsyncIterable<Uint8Array>,
  sock: ClosableSocket | null,
  signal: MinimalAbortSignal | null | undefined,
  lease: H1Lease | null = null,
  reusable = true,
): AsyncIterable<Uint8Array> {
  let released = false;
  const release = (keep: boolean) => {
    if (released) return;
    released = true;
    if (lease !== null) lease.release(keep && reusable);
    else closeSocket(sock);
  };
  return {
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      const iter = rawBody[Symbol.asyncIterator]();
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          if (signal?.aborted) {
            release(false);
            if (typeof iter.return === 'function') {
              try {
                await iter.return();
              } catch {}
            }
            throw signal.reason;
          }
          try {
            const result = await raceAbort(signal, iter.next());
            if (result.done) release(true);
            return result;
          } catch (e) {
            release(false);
            if (typeof iter.return === 'function') {
              try {
                await iter.return();
              } catch {}
            }
            throw e;
          }
        },
        async return(): Promise<IteratorResult<Uint8Array>> {
          release(false);
          if (typeof iter.return === 'function') {
            try {
              await iter.return();
            } catch {}
          }
          return { done: true, value: undefined };
        },
      };
    },
  };
}

/**
 * Wrap a pooled H3 response body so `settle` runs once when the stream ends,
 * fails, or is cancelled. Uses a plain iterator (not an async generator) so
 * cancellation settles a pending read immediately.
 */
function trackH3Body(
  response: { readonly body: unknown },
  settle: () => void,
): AsyncIterable<Uint8Array> | null {
  const marked = (response as any).__h3Body as AsyncIterable<Uint8Array> | null | undefined;
  const raw = marked !== undefined ? marked : (response.body as AsyncIterable<Uint8Array> | null);
  if (raw === null) {
    settle();
    return null;
  }
  return {
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      const inner = raw[Symbol.asyncIterator]();
      return {
        async next() {
          try {
            const result = await inner.next();
            if (result.done) settle();
            return result;
          } catch (error) {
            settle();
            throw error;
          }
        },
        async return(reason?: unknown) {
          settle();
          await inner.return?.(reason);
          return { done: true, value: undefined };
        },
      };
    },
  };
}

function buildOutgoingRequest(
  url: string,
  parsed: URL,
  method: string,
  headers: Headers,
  body: unknown,
  options: {
    trailers?: Headers | (() => Headers | Promise<Headers>) | undefined;
    trustedHeaders?: Record<string, string> | undefined;
    bypassRequestHeaderGuard?: boolean | undefined;
  },
  signal: MinimalAbortSignal | null,
  extraHeaders?: {
    host?: string;
    connection?: string;
    acceptEncoding?: string;
  },
): Request {
  if (body == null && options.trailers === undefined) {
    const reqHeaders = new Headers(headers);
    if (!options.bypassRequestHeaderGuard) reqHeaders._setGuard('request');
    if (extraHeaders?.host !== undefined && !reqHeaders.has('host')) {
      reqHeaders._appendTrusted('host', extraHeaders.host);
    }
    if (extraHeaders?.acceptEncoding !== undefined && !reqHeaders.has('accept-encoding')) {
      reqHeaders._appendTrusted('accept-encoding', extraHeaders.acceptEncoding);
    }
    if (extraHeaders?.connection !== undefined && !headers.has('connection')) {
      reqHeaders._appendTrusted('connection', extraHeaders.connection);
    }
    if (options.trustedHeaders !== undefined) {
      for (const [name, value] of Object.entries(options.trustedHeaders)) {
        if (!reqHeaders.has(name)) reqHeaders._appendTrusted(name.toLowerCase(), value);
      }
    }
    return buildWireRequest({
      version: '',
      method,
      url,
      path: parsed.pathname,
      headers: reqHeaders,
      body: null,
      signal: (signal ?? undefined) as any,
    });
  }
  const reqHeaders = new Headers(headers);
  if (extraHeaders?.host !== undefined && !reqHeaders.has('host')) {
    reqHeaders.set('host', extraHeaders.host);
  }
  if (extraHeaders?.acceptEncoding !== undefined && !reqHeaders.has('accept-encoding')) {
    reqHeaders.set('accept-encoding', extraHeaders.acceptEncoding);
  }
  const outReq = new Request(url, {
    method,
    headers: reqHeaders,
    body: body != null ? (abortableUpload(body, signal) as any) : undefined,
    trailers: options.trailers ?? undefined,
    duplex: 'half',
    signal,
  } as any);
  if (options.bypassRequestHeaderGuard) preserveGuardedHeaders(outReq, headers);
  appendTrustedHeaders(outReq, options.trustedHeaders);
  if (extraHeaders?.connection !== undefined && !headers.has('connection')) {
    outReq._appendTrustedHeader('connection', extraHeaders.connection);
  }
  return outReq;
}

function outgoingH3Request(url: string, parsed: URL, options: H3RequestOptions): Request {
  return buildOutgoingRequest(
    url,
    parsed,
    options.method,
    options.headers,
    options.body,
    {
      trailers: options.trailers,
      trustedHeaders: options.trustedHeaders,
      bypassRequestHeaderGuard: options.bypassRequestHeaderGuard,
    },
    null,
    {
      acceptEncoding: brotliAvailable ? 'gzip, deflate, br' : 'gzip, deflate',
    },
  );
}

function buildFinalResponse(
  response: Response,
  sock: Socket | TlsSocket | null,
  url: string,
  redirected: boolean,
  signal: MinimalAbortSignal | null,
  method: string | undefined,
  lease: H1Lease | null = null,
  decompress = true,
): Response {
  const status = response.status;
  const statusText = response.statusText;
  const headers = response.headers;
  const version = response.version;
  const reusable = !hasConnectionClose(response.headers.get('connection'));
  const release = (keep: boolean) => {
    if (lease !== null) lease.release(keep && reusable);
    else closeSocket(sock);
  };
  if (!responseHasBody(status, method)) {
    release(true);
    const finalResponse = buildWireResponse({
      version,
      status,
      statusText,
      headers,
      body: null,
      url,
      redirected,
    });
    const metadata = getTransportResponseMetadata(response);
    if (metadata !== null) setTransportResponseMetadata(finalResponse, metadata);
    return finalResponse;
  }
  const rawBody = response.body;
  if (rawBody === null) {
    release(true);
    const finalResponse = buildWireResponse({
      version,
      status,
      statusText,
      headers,
      body: null,
      url,
      redirected,
    });
    const metadata = getTransportResponseMetadata(response);
    if (metadata !== null) setTransportResponseMetadata(finalResponse, metadata);
    return finalResponse;
  }
  const rawEncoding = decompress ? headers.get('content-encoding') : null;
  const encoding = rawEncoding ? rawEncoding.trim().toLowerCase() : '';
  let responseHeaders = headers;
  let bodyIterable: AsyncIterable<Uint8Array> = rawBody as unknown as AsyncIterable<Uint8Array>;
  if (decompress && encoding && encoding !== 'identity') {
    let decompressor;
    if (encoding === 'gzip' || encoding === 'x-gzip') {
      decompressor = createDecompressor({ format: 'gzip' });
    } else if (encoding === 'deflate') {
      decompressor = createDecompressor({ format: 'deflate' });
    } else if (encoding === 'deflate-raw') {
      decompressor = createDecompressor({ format: 'deflate-raw' });
    } else if (encoding === 'br' && brotliAvailable) {
      decompressor = createDecompressor({ format: 'brotli' });
    }
    if (decompressor) {
      responseHeaders = new Headers(headers);
      bodyIterable = decompressor.transform(rawBody as unknown as AsyncIterable<Uint8Array>);
      responseHeaders.delete('content-encoding');
      responseHeaders.delete('content-length');
    }
  }
  const wrappedBody = wrapBody(bodyIterable, sock, signal, lease, reusable);
  const finalResponse = buildWireResponse({
    version,
    status,
    statusText,
    headers: responseHeaders,
    body: wrappedBody,
    url,
    redirected,
    inTrailers: response.trailers,
  });
  const metadata = getTransportResponseMetadata(response);
  if (metadata !== null) setTransportResponseMetadata(finalResponse, metadata);
  return finalResponse;
}

async function buildFinalResponseWithIntegrity(
  response: Response,
  sock: Socket | TlsSocket | null,
  url: string,
  redirected: boolean,
  signal: MinimalAbortSignal | null,
  method: string | undefined,
  integrity: string | undefined,
  lease: H1Lease | null = null,
  decompress = true,
): Promise<Response> {
  const built = buildFinalResponse(
    response,
    sock,
    url,
    redirected,
    signal,
    method,
    lease,
    decompress,
  );
  if (!integrity || !responseHasBody(response.status, method)) {
    return built;
  }
  const rawBody = built.body;
  if (rawBody === null) return built;
  const bytes = await collectBytes(rawBody as unknown as AsyncIterable<Uint8Array>);
  assertFetchIntegrity(bytes, integrity);
  const finalHeaders = new Headers(built.headers);
  const finalResponse = buildWireResponse({
    version: response.version,
    status: built.status,
    statusText: built.statusText,
    headers: finalHeaders,
    body: bytesToIterable(bytes),
    url,
    redirected,
    inTrailers: built.trailers,
  });
  const metadata = getTransportResponseMetadata(built);
  if (metadata !== null) setTransportResponseMetadata(finalResponse, metadata);
  return finalResponse;
}

// ---------------------------------------------------------------------------
// HttpTransport
// ---------------------------------------------------------------------------

/**
 * Self-contained HTTP/1.1, HTTP/2, and HTTP/3 transport engine.
 *
 * Owns isolated H1/H2/H3 connection pools and an RFC 7838 `Alt-Svc` cache.
 * Handles ALPN negotiation, HTTP/3 upgrades and safe fallback, redirects,
 * decompression, W3C SRI verification, abort/timeout cancellation, and
 * OpenTelemetry runtime request events.
 */
export class HttpTransport {
  readonly #h1Driver = new H1ClientDriver();
  readonly #h1Pool: ConnectionPool<H1PoolEntry>;
  readonly #h2Pool = new H2ConnectionPool();
  readonly #h3Pool: ConnectionPool<H3PoolConnection>;
  readonly #clientQuicEndpoints = new Map<'ipv4' | 'ipv6', QuicEndpoint>();
  readonly #altSvc = new AltSvcCache();
  readonly #closingH3 = new WeakSet<H3PoolConnection>();
  readonly #h3HandshakeTimeoutMs: number | null;

  constructor(options: HttpTransportOptions = {}) {
    this.#h3HandshakeTimeoutMs = options.h3HandshakeTimeoutMs ?? null;
    this.#h1Pool = new ConnectionPool<H1PoolEntry>({
      isAlive: (entry) => !entry.sock.closed,
      canAccept: (entry) => !entry.busy,
      close: (entry) => {
        entry.idleTimer?.cancel();
        closeSocket(entry.sock);
      },
    });
    this.#h3Pool = new ConnectionPool<H3PoolConnection>({
      isAlive: h3Alive,
      isDraining: (entry) => entry.session.goingAway,
      retire: (entry) => {
        entry.retired = true;
        if (entry.inflight === 0) void this.#closeH3Connection(entry);
      },
      close: (entry) => this.#closeH3Connection(entry),
    });
  }

  #acquireH1(key: string): H1Lease | null {
    const entry = this.#h1Pool.get(key);
    if (entry === undefined) return null;
    if (entry.idleTimer !== null) {
      entry.idleTimer.cancel();
      entry.idleTimer = null;
    }
    entry.busy = true;
    return this.#h1Lease(entry);
  }

  #h1Lease(entry: H1PoolEntry): H1Lease {
    return {
      entry,
      release: (reusable) => {
        if (!reusable || entry.sock.closed) {
          void this.#h1Pool.evict(entry.key, entry);
          return;
        }
        entry.busy = false;
        const idle = loop.timeout(H1_IDLE_MS).unref();
        entry.idleTimer = idle;
        void idle.then(() => {
          if (entry.idleTimer !== idle || entry.busy) return;
          entry.idleTimer = null;
          void this.#h1Pool.evict(entry.key, entry);
        });
      },
    };
  }

  #getClientQuicEndpoint(family: 'ipv4' | 'ipv6'): QuicEndpoint {
    let endpoint = this.#clientQuicEndpoints.get(family);
    if (endpoint === undefined) {
      endpoint = new QuicEndpoint({ alpnProtocols: ['h3'] });
      this.#clientQuicEndpoints.set(family, endpoint);
    }
    return endpoint;
  }

  async #closeSharedQuicEndpoints(): Promise<void> {
    if (this.#clientQuicEndpoints.size === 0) return;
    const endpoints = [...this.#clientQuicEndpoints.values()];
    this.#clientQuicEndpoints.clear();
    await Promise.all(endpoints.map((ep) => ep.close().catch(() => {})));
  }

  async #closeH3Connection(entry: H3PoolConnection): Promise<void> {
    if (this.#closingH3.has(entry)) return;
    this.#closingH3.add(entry);
    try {
      entry.session.close();
    } catch {}
    try {
      await entry.conn.close();
    } catch {}
    // Close non-shared endpoints (e.g. test-injected ones); shared endpoints
    // are owned by HttpTransport and closed on HttpTransport.close()/resetH3Pool().
    if (
      entry.endpoint !== this.#clientQuicEndpoints.get('ipv4') &&
      entry.endpoint !== this.#clientQuicEndpoints.get('ipv6')
    ) {
      try {
        await entry.endpoint.close();
      } catch {}
    }
  }

  #h3Settled(entry: H3PoolConnection): void {
    entry.inflight--;
    entry.lastActiveAt = performance.now();
    if (entry.retired && entry.inflight === 0) void this.#closeH3Connection(entry);
  }

  #processAltSvc(parsed: URL, response: Response): void {
    if (parsed.protocol !== 'https:') return;
    const header = response.headers.get('alt-svc');
    if (header === null) return;
    const origin = originKey(parsed);
    if (this.#altSvc.learn(origin, header) === 'clear') {
      for (const [key] of this.#h3Pool.entries()) {
        if (key.includes(`|${origin}|`) && !key.endsWith(`|origin`)) this.#h3Pool.retire(key);
      }
    }
  }

  async #connectH3(
    key: string,
    parsed: URL,
    route: H3Route,
    quic: HttpQuicOptions,
    connectTimeout: number | undefined,
    cancelled: AbortSource,
  ): Promise<H3PoolConnection> {
    const host = route.alt?.host ?? urlHostname(parsed);
    const port = route.alt?.port ?? (parsed.port ? Number(parsed.port) : 443);
    if (route.alt !== null && BLOCKED_HTTP_PORTS.has(port)) {
      throw new TypeError(`fetch: Alt-Svc port ${port} is blocked`);
    }
    const configuredTimeout = this.#h3HandshakeTimeoutMs ?? globalH3HandshakeTimeoutMsForTest;
    const handshakeTimeoutMs =
      configuredTimeout ?? (route.pinned ? undefined : H3_ALT_SVC_HANDSHAKE_MS);
    const establish = async (signal: AbortSource): Promise<H3PoolConnection> => {
      const address = await resolveQuicAddress(host, port);
      if (signal.aborted) throw signal.reason;
      const endpoint = this.#getClientQuicEndpoint(address.family === 'ipv6' ? 'ipv6' : 'ipv4');
      let conn: QuicConnection | null = null;
      let stage = `connect ${address.ip}:${address.port}`;
      try {
        const callerConnection = (quic.connection ?? undefined) as
          | (Record<string, unknown> & { handshakeTimeoutMs?: number })
          | undefined;
        const connection =
          handshakeTimeoutMs === undefined || callerConnection?.handshakeTimeoutMs !== undefined
            ? callerConnection
            : { ...callerConnection, handshakeTimeoutMs };
        conn = await endpoint.connect({
          ...quic,
          address,
          alpnProtocols: ['h3'],
          signal,
          ...(connection !== undefined ? { connection } : {}),
        } as never);
        if (signal.aborted) {
          void conn.close().catch(() => {});
          throw signal.reason;
        }
        stage = 'create h3 session';
        const session = await H3ClientSession.create(conn, { origin: parsed.origin });
        const now = performance.now();
        const entry: H3PoolConnection = {
          key,
          id: `fetch-h3-${++transportConnectionSeq}`,
          endpoint,
          conn,
          session,
          connectedAt: now,
          lastActiveAt: now,
          requests: 0,
          inflight: 0,
          retired: false,
        };
        conn.addEventListener('close', () => void this.#h3Pool.evict(key, entry), { once: true });
        return entry;
      } catch (error) {
        if (conn !== null) {
          try {
            await conn.close();
          } catch {}
        }
        throw describeQuicClose(error, conn, stage);
      }
    };
    return withDeadline(establish, {
      signal: cancelled,
      timeoutMs: connectTimeout === undefined ? undefined : Math.max(0, connectTimeout),
      timeoutReason: timeoutError('HTTP/3 connection timeout'),
      onLate: (entry) => void this.#closeH3Connection(entry),
    });
  }

  #acquireH3(
    parsed: URL,
    route: H3Route,
    quic: HttpQuicOptions,
    connectTimeout: number | undefined,
    signal: MinimalAbortSignal | null,
  ) {
    const key = h3Key(parsed, route, quic);
    return this.#h3Pool
      .acquire(
        key,
        (cancelled) => this.#connectH3(key, parsed, route, quic, connectTimeout, cancelled),
        signal,
      )
      .catch((error: unknown) => {
        if (error !== null && typeof error === 'object' && !signal?.aborted) {
          try {
            Object.defineProperty(error, H3_CONNECT_FAILED, { value: true });
          } catch {}
        }
        throw error;
      });
  }

  async #singleFetchH3(
    url: string,
    parsed: URL,
    route: H3Route,
    options: H3RequestOptions,
  ): Promise<Response> {
    const quic = h3QuicOptions(parsed, options.tls, options.quic);
    for (let attempt = 0; ; attempt++) {
      const { conn: entry, created } = await this.#acquireH3(
        parsed,
        route,
        quic,
        options.connectTimeout,
        options.signal,
      );
      entry.lastActiveAt = performance.now();
      entry.inflight++;
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        this.#h3Settled(entry);
      };
      try {
        const h3Headers: Array<[string, string]> = [
          [':authority', parsed.host],
          ...multiplexedHeaderFields(outgoingH3Request(url, parsed, options)),
        ];
        const response = await entry.session.request(url, {
          method: options.method,
          headers: h3Headers,
          body: options.body != null ? (options.body as any) : undefined,
          trailers: options.trailers as any,
          signal: options.signal,
          maxBufferedBodyBytes: options.maxBufferedBodyBytes,
        } as any);
        entry.lastActiveAt = performance.now();
        const streamId = (response as any).__h3StreamId as bigint | undefined;
        const built = buildWireResponse({
          version: 'HTTP/3',
          status: response.status,
          statusText: response.statusText,
          headers: response.headers as unknown as Headers,
          body: trackH3Body(response, settle),
          url,
          redirected: false,
          inTrailers: (response as unknown as Response).trailers,
        });
        setTransportResponseMetadata(built, {
          connectionId: entry.id,
          connectedAt: entry.connectedAt,
          reused: entry.requests++ > 0,
          streamId: streamId === undefined ? null : Number(streamId),
          localAddress: entry.conn.localAddress,
          remoteAddress: entry.conn.remoteAddress,
          alpnProtocol: 'h3',
          bodyClosed:
            ((response as any).__h3Body as { closed?: Promise<void> } | null | undefined)?.closed ??
            null,
        });
        return built;
      } catch (error) {
        settle();
        if (options.signal?.aborted) throw error;
        if (!isH3PreDispatchError(error) && !entry.conn.closing && entry.conn.closeInfo === null) {
          throw error;
        }
        void this.#h3Pool.evict(entry.key, entry);
        if (isH3PreDispatchError(error) && !created && attempt === 0) continue;
        throw describeQuicClose(error, entry.conn, 'request');
      }
    }
  }

  async #singleHop(
    url: string,
    parsed: URL,
    method: string,
    headers: Headers,
    body: unknown,
    signal: MinimalAbortSignal | null,
    runtime: TraceRuntime,
    options: {
      trailers?: Headers | (() => Headers | Promise<Headers>) | undefined;
      tls?: HttpTlsOptions | undefined;
      protocol: HttpTransportProtocol;
      trustedHeaders?: Record<string, string> | undefined;
      bypassRequestHeaderGuard: boolean;
      poolSlot?: string | undefined;
      maxBufferedBodyBytes?: number | undefined;
      connectTimeout?: number | undefined;
      quic?: HttpQuicOptions | undefined;
      altSvc: boolean;
      lookup?: HttpLookup | undefined;
      context: string;
    },
  ): Promise<{
    response: Response;
    sock: Socket | TlsSocket | null;
    lease: H1Lease | null;
  }> {
    const isHttps = parsed.protocol === 'https:';
    const hostname = parsed.hostname;
    const portStr = parsed.port;
    const port = portStr ? parseInt(portStr, 10) : isHttps ? 443 : 80;
    const isDefaultPort = (isHttps && port === 443) || (!isHttps && port === 80);
    const origin = originKey(parsed);
    const poolKey = tlsPoolKey(origin, options.tls);
    const effectivePoolKey =
      options.poolSlot === undefined ? poolKey : `${origin}#${options.poolSlot}#${poolKey}`;
    const h3Options: H3RequestOptions = {
      method,
      headers,
      body,
      signal,
      tls: options.tls,
      quic: options.quic,
      trailers: options.trailers,
      connectTimeout: options.connectTimeout,
      maxBufferedBodyBytes: options.maxBufferedBodyBytes,
      trustedHeaders: options.trustedHeaders,
      bypassRequestHeaderGuard: options.bypassRequestHeaderGuard,
    };

    if (options.protocol === 'h3') {
      if (!isHttps) throw new TypeError(`${options.context}: protocol h3 requires an HTTPS URL`);
      if (!h3Available) throw new Error(`${options.context}: protocol h3 requires libnghttp3`);
      const pinnedAlt = this.#altSvc.lookup(origin, 'h3');
      try {
        const response = await this.#singleFetchH3(
          url,
          parsed,
          { alt: pinnedAlt, poolSlot: options.poolSlot, pinned: true },
          h3Options,
        );
        if (pinnedAlt !== null) this.#altSvc.markWorking(origin, pinnedAlt);
        return { response, sock: null, lease: null };
      } catch (error) {
        if (pinnedAlt !== null && !signal?.aborted && h3ConnectFailed(error)) {
          this.#altSvc.markBroken(origin, pinnedAlt);
        }
        throw error;
      }
    }

    const alt =
      options.protocol === 'auto' &&
      options.altSvc &&
      isHttps &&
      h3Available &&
      isReplayableForH3(body)
        ? this.#altSvc.lookup(origin, 'h3')
        : null;
    if (alt !== null) {
      try {
        const response = await this.#singleFetchH3(
          url,
          parsed,
          { alt, poolSlot: options.poolSlot, pinned: false },
          h3Options,
        );
        this.#altSvc.markWorking(origin, alt);
        return { response, sock: null, lease: null };
      } catch (error) {
        if (signal?.aborted) throw error;
        this.#altSvc.markBroken(origin, alt);
        if (!h3SafeToFallback(error, method)) throw error;
      }
    }

    // ---- H2 pool fast-path (HTTPS only) ------------------------------------
    if (options.protocol !== 'http/1.1' && isHttps && h2Available) {
      const poolEntry = this.#h2Pool.get(effectivePoolKey);
      if (poolEntry) {
        const outReq = buildOutgoingRequest(url, parsed, method, headers, body, options, signal);
        const response = await poolEntry.send(outReq);
        return { response, sock: null, lease: null };
      }
    }

    // ---- H1 keep-alive pool fast-path (dedicated slots) --------------------
    if (options.poolSlot !== undefined && options.protocol !== 'h2') {
      const lease = this.#acquireH1(effectivePoolKey);
      if (lease !== null) {
        const outReq = buildOutgoingRequest(url, parsed, method, headers, body, options, signal, {
          host: isDefaultPort ? hostname : `${hostname}:${portStr}`,
          acceptEncoding: brotliAvailable ? 'gzip, deflate, br' : 'gzip, deflate',
          connection: 'keep-alive',
        });
        try {
          const response = await this.#h1Driver.send(
            outReq,
            lease.entry.reader,
            lease.entry.writer,
            {
              signal,
            },
          );
          setTransportResponseMetadata(response, {
            connectionId: lease.entry.id,
            connectedAt: lease.entry.connectedAt,
            reused: lease.entry.requests++ > 0,
            streamId: null,
            localAddress: null,
            remoteAddress: null,
            alpnProtocol: isHttps ? 'http/1.1' : null,
          });
          return { response, sock: lease.entry.sock, lease };
        } catch (error) {
          lease.release(false);
          throw error;
        }
      }
    }

    // ---- DNS, Happy Eyeballs TCP, and TLS ----------------------------------
    const tlsHostname = urlHostname(parsed);
    const connectStart = performance.now();
    const dialHostname =
      options.lookup === undefined
        ? tlsHostname
        : (
            await withDeadline(() => options.lookup!(tlsHostname), {
              signal,
              ...(options.connectTimeout === undefined
                ? {}
                : { timeoutMs: Math.max(0, options.connectTimeout) }),
              timeoutReason: timeoutError('HTTP connection timeout'),
            })
          ).address;
    const connectRemaining =
      options.connectTimeout === undefined
        ? undefined
        : Math.max(0, options.connectTimeout - (performance.now() - connectStart));
    const sock: Socket | TlsSocket = await dial({
      hostname: dialHostname,
      port,
      tls: isHttps
        ? {
            hostname: tlsHostname,
            alpn:
              options.protocol === 'h2'
                ? ['h2']
                : options.protocol === 'http/1.1'
                  ? ['http/1.1']
                  : h2Available
                    ? ['h2', 'http/1.1']
                    : undefined,
            ca: options.tls?.ca,
            rejectUnauthorized: options.tls?.rejectUnauthorized,
            cert: options.tls?.cert,
            key: options.tls?.key,
          }
        : null,
      signal,
      ...(connectRemaining === undefined ? {} : { timeoutMs: connectRemaining }),
      timeoutMessage: 'HTTP connection timeout',
      trace: {
        id: `${runtime.requestId || 'fetch'}-${runtime.hop || 0}`,
        requestId: runtime.requestId,
        hop: runtime.hop,
      },
    });
    try {
      const [reader, writer] = sock.split();
      // ---- H2 via negotiated ALPN ------------------------------------------
      if (isHttps && h2Available && (sock as TlsSocket).negotiatedProtocol === 'h2') {
        const entry = createPoolEntry(reader, writer, {
          ...(options.maxBufferedBodyBytes === undefined
            ? {}
            : { maxBufferedBodyBytes: options.maxBufferedBodyBytes }),
          liveness: sock,
        });
        this.#h2Pool.add(effectivePoolKey, entry);
        const outReq = buildOutgoingRequest(url, parsed, method, headers, body, options, signal);
        let response: Response;
        try {
          response = await entry.send(outReq);
        } catch (error) {
          this.#h2Pool.remove(effectivePoolKey, entry);
          throw error;
        }
        return { response, sock: null, lease: null };
      }
      if (options.protocol === 'h2') {
        throw new Error(
          `${options.context}: protocol h2 was requested but TLS ALPN did not negotiate h2`,
        );
      }

      // ---- Build request with auto-injected Host ---------------------------
      const outReq = buildOutgoingRequest(url, parsed, method, headers, body, options, signal, {
        host: isDefaultPort ? hostname : `${hostname}:${portStr}`,
        acceptEncoding: brotliAvailable ? 'gzip, deflate, br' : 'gzip, deflate',
        connection: options.poolSlot !== undefined ? 'keep-alive' : 'close',
      });

      // ---- Send + parse via H1 driver --------------------------------------
      const response = await this.#h1Driver.send(outReq, reader, writer, { signal });
      if (options.poolSlot !== undefined) {
        const entry: H1PoolEntry = {
          key: effectivePoolKey,
          id: `fetch-connection-${++transportConnectionSeq}`,
          connectedAt: performance.now(),
          sock,
          reader,
          writer,
          busy: true,
          requests: 1,
          idleTimer: null,
        };
        this.#h1Pool.add(effectivePoolKey, entry);
        setTransportResponseMetadata(response, {
          connectionId: entry.id,
          connectedAt: entry.connectedAt,
          reused: false,
          streamId: null,
          localAddress: null,
          remoteAddress: null,
          alpnProtocol: isHttps ? 'http/1.1' : null,
        });
        return { response, sock, lease: this.#h1Lease(entry) };
      }
      return { response, sock, lease: null };
    } catch (e) {
      closeSocket(sock);
      throw e;
    }
  }

  /**
   * Execute an HTTP/HTTPS request across H1/H2/H3 with redirect handling,
   * transparent decompression, W3C SRI verification, and Alt-Svc learning.
   */
  async send(request: HttpTransportRequest): Promise<Response> {
    const context = request.context ?? 'fetch';
    const signal = request.signal ?? null;
    const redirect = request.redirect ?? 'follow';
    const maxRedirects = request.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
    const protocol = request.protocol ?? 'auto';
    const decompress = request.decompress !== false;
    const enforceAllowedPorts = request.enforceAllowedPorts !== false;
    const bypassRequestHeaderGuard = request.bypassRequestHeaderGuard === true;

    if (request.lookup !== undefined && (protocol === 'h3' || request.poolSlot === undefined)) {
      throw new TypeError(
        `${context}: lookup requires poolSlot and is incompatible with protocol 'h3'`,
      );
    }
    if (redirect !== 'follow' && redirect !== 'error' && redirect !== 'manual') {
      throw new TypeError(`${context}: invalid redirect mode '${redirect}'`);
    }
    if (protocol !== 'auto' && protocol !== 'http/1.1' && protocol !== 'h2' && protocol !== 'h3') {
      throw new TypeError(`${context}: invalid protocol '${protocol}'`);
    }
    if (signal?.aborted) throw signal.reason;

    let currentUrl = request.url;
    let currentParsed: URL = request.parsedUrl ?? new URL(currentUrl);
    let currentMethod = request.method;
    let currentHeaders = request.headers;
    let currentBody: unknown = request.body ?? null;
    const currentTrailers = request.trailers;
    let redirected = false;
    let currentOrigin: string | null = currentParsed.origin;
    const requestId = `${context}-${++transportRequestSeq}`;

    const altSvcEnabled =
      request.lookup === undefined && (request.altSvc ?? request.poolSlot === undefined);

    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (enforceAllowedPorts) assertAllowedPort(currentParsed, context);
      currentParsed = parseHttpUrl(currentParsed, context);
      if (_topicFetchStart.hasSubscribers) {
        _topicFetchStart.publish(
          otelRuntimeEvent('fetch', 'request', 'start', {
            requestId,
            hop,
            method: currentMethod,
            url: currentUrl,
            headers: currentHeaders,
            timeUnixNano: Date.now() * 1e6,
          }),
        );
      }
      let response: Response;
      let sock: Socket | TlsSocket | null;
      let lease: H1Lease | null;
      try {
        ({ response, sock, lease } = await this.#singleHop(
          currentUrl,
          currentParsed,
          currentMethod,
          currentHeaders,
          currentBody,
          signal,
          { requestId, hop },
          {
            trailers: currentTrailers,
            tls: request.tls,
            protocol,
            trustedHeaders: request.trustedHeaders,
            bypassRequestHeaderGuard,
            poolSlot: request.poolSlot,
            maxBufferedBodyBytes: request.maxBufferedBodyBytes,
            connectTimeout: request.connectTimeoutMs,
            quic: request.quic,
            altSvc: altSvcEnabled,
            lookup: request.lookup,
            context,
          },
        ));
      } catch (error) {
        if (_topicFetchError.hasSubscribers) {
          _topicFetchError.publish(
            otelRuntimeEvent('fetch', 'request', 'error', {
              requestId,
              hop,
              method: currentMethod,
              url: currentUrl,
              error,
              timeUnixNano: Date.now() * 1e6,
            }),
          );
        }
        throw error;
      }

      const status = response.status;
      this.#processAltSvc(currentParsed, response);

      // ---- Redirect handling -----------------------------------------------
      if (isRedirectStatus(status)) {
        if (redirect === 'manual') {
          if (lease !== null) lease.release(false);
          else closeSocket(sock);
          if (_topicFetchEnd.hasSubscribers) {
            _topicFetchEnd.publish(
              otelRuntimeEvent('fetch', 'request', 'end', {
                requestId,
                hop,
                method: currentMethod,
                url: currentUrl,
                statusCode: 0,
                timeUnixNano: Date.now() * 1e6,
              }),
            );
          }
          return buildWireResponse({
            version: response.version,
            status: 0,
            statusText: '',
            headers: new Headers(),
            body: null,
            url: '',
            redirected: false,
          });
        }
        if (redirect === 'error') {
          if (lease !== null) lease.release(false);
          else closeSocket(sock);
          const err = new HttpRedirectError(`${context}: redirect response with status ${status}`);
          if (_topicFetchError.hasSubscribers) {
            _topicFetchError.publish(
              otelRuntimeEvent('fetch', 'request', 'error', {
                requestId,
                hop,
                method: currentMethod,
                url: currentUrl,
                error: err,
                statusCode: status,
                timeUnixNano: Date.now() * 1e6,
              }),
            );
          }
          throw err;
        }
        const location = response.headers.get('location');
        if (!location) {
          return buildFinalResponseWithIntegrity(
            response,
            sock,
            currentUrl,
            redirected,
            signal,
            currentMethod,
            request.integrity,
            lease,
            decompress,
          );
        }
        if (lease !== null) lease.release(false);
        else closeSocket(sock);
        if (hop >= maxRedirects) {
          throw new HttpRedirectError(`${context}: too many redirects`);
        }
        let nextParsed: URL;
        try {
          nextParsed = new URL(location, currentUrl);
        } catch {
          throw new HttpRedirectError(`${context}: invalid Location header: '${location}'`);
        }
        const resolvedUrl = nextParsed.href;
        if (nextParsed.protocol !== 'http:' && nextParsed.protocol !== 'https:') {
          throw new HttpRedirectError(
            `${context}: redirect to non-HTTP/S URL is not allowed: '${resolvedUrl}'`,
          );
        }
        const newOrigin: string | null = nextParsed.origin;
        const nextHeaders = new Headers(currentHeaders);
        if (newOrigin && currentOrigin && newOrigin !== currentOrigin) {
          nextHeaders.delete('authorization');
          nextHeaders.delete('cookie');
          nextHeaders.delete('cookie2');
        }
        if (status === 301 || status === 302 || status === 303) {
          currentMethod = 'GET';
          currentBody = null;
          nextHeaders.delete('content-type');
          nextHeaders.delete('content-length');
          nextHeaders.delete('transfer-encoding');
        }
        if ((status === 307 || status === 308) && currentBody !== null) {
          const b = currentBody as any;
          if (
            typeof b[Symbol.asyncIterator] === 'function' ||
            (typeof ReadableStream !== 'undefined' && b instanceof ReadableStream)
          ) {
            throw new HttpRedirectError(
              `${context}: cannot follow 307/308 redirect with a streaming (non-replayable) request body`,
            );
          }
        }
        currentUrl = resolvedUrl;
        currentParsed = nextParsed;
        currentHeaders = nextHeaders;
        currentOrigin = newOrigin;
        redirected = true;
        continue;
      }

      // ---- Final response --------------------------------------------------
      topic(otelRuntimeTopic('fetch', 'request', 'end')).publish(
        otelRuntimeEvent('fetch', 'request', 'end', {
          requestId,
          hop,
          method: currentMethod,
          url: currentUrl,
          statusCode: status,
          timeUnixNano: Date.now() * 1e6,
        }),
      );
      return buildFinalResponseWithIntegrity(
        response,
        sock,
        currentUrl,
        redirected,
        signal,
        currentMethod,
        request.integrity,
        lease,
        decompress,
      );
    }
    throw new HttpRedirectError(`${context}: too many redirects`);
  }

  /**
   * Acquire the pooled HTTP/3 session for `url` (used by WebTransport layered
   * over `HttpClient`). Shares the pool, single-flight connect, liveness
   * checks, and origin-host SNI with `send()`.
   */
  async acquireH3Session(
    url: string,
    options: {
      tls?: HttpTlsOptions | undefined;
      quic?: HttpQuicOptions | undefined;
      poolSlot?: string | undefined;
      connectTimeoutMs?: number | undefined;
      signal?: MinimalAbortSignal | null | undefined;
    } = {},
  ): Promise<HttpH3SessionLease> {
    const parsed = parseHttpUrl(url);
    const quic = h3QuicOptions(parsed, options.tls, options.quic);
    const origin = originKey(parsed);
    const route: H3Route = {
      alt: this.#altSvc.lookup(origin, 'h3'),
      poolSlot: options.poolSlot,
      pinned: true,
    };
    let entry: H3PoolConnection;
    try {
      ({ conn: entry } = await this.#acquireH3(
        parsed,
        route,
        quic,
        options.connectTimeoutMs,
        options.signal ?? null,
      ));
    } catch (error) {
      if (route.alt !== null && !options.signal?.aborted && h3ConnectFailed(error)) {
        this.#altSvc.markBroken(origin, route.alt);
      }
      throw error;
    }
    entry.lastActiveAt = performance.now();
    return {
      session: entry.session,
      connectionId: entry.id,
      connectedAt: entry.connectedAt,
      localAddress: entry.conn.localAddress,
      remoteAddress: entry.conn.remoteAddress,
      reused: entry.requests++ > 0,
    };
  }

  /**
   * Close one dedicated H1/H2/H3 pool slot for `origin`. In-flight connects
   * are cancelled unless `options.connecting` is false.
   */
  async closePoolSlot(
    origin: string,
    slot: string,
    options: { connecting?: boolean } = {},
  ): Promise<void> {
    const normalizedOrigin = originKey(new URL(origin));
    const prefix = `${normalizedOrigin}#${slot}#`;
    await Promise.all([
      this.#h1Pool.evictWhere((key) => key.startsWith(prefix), options),
      this.#h2Pool.evictPrefix(prefix),
      this.#h3Pool.evictWhere((key) => key.startsWith(`${slot}|${normalizedOrigin}|`), options),
    ]);
  }

  /** Close every pooled H1, H2, and H3 connection and clear the Alt-Svc cache. */
  async close(): Promise<void> {
    this.#altSvc.clear();
    await Promise.all([this.#h1Pool.closeAll(), this.#h2Pool.closeAll(), this.#h3Pool.closeAll()]);
    await this.#closeSharedQuicEndpoints();
  }

  /** Dispose asynchronously, closing all pooled connections. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }

  // -------------------------------------------------------------------------
  // Pool inspection and deterministic test helpers
  // -------------------------------------------------------------------------

  /** Whether the H2 pool holds a live entry for `origin`. */
  hasH2Entry(origin: string): boolean {
    return this.#h2Pool.hasPrefix(origin);
  }

  /** Gracefully close an H2 pool entry for `origin`. */
  async closeH2Entry(origin: string): Promise<boolean> {
    const entry = this.#h2Pool.get(origin);
    if (entry !== undefined) {
      await entry.close();
      return true;
    }
    if (!this.#h2Pool.hasPrefix(origin)) return false;
    await this.#h2Pool.evictPrefix(`${origin}#`);
    return true;
  }

  /** Close and clear all H2 pool entries. */
  resetH2Pool(): Promise<void> {
    return this.#h2Pool.closeAll();
  }

  /** Snapshot H1 pool entries for focused tests. */
  h1PoolState(): Array<{ key: string; busy: boolean; closed: boolean }> {
    return this.#h1Pool.entries().map(([, entry]) => ({
      key: entry.key,
      busy: entry.busy,
      closed: entry.sock.closed,
    }));
  }

  /** Whether the H3 pool holds a live entry for `origin`. */
  hasH3Entry(origin: string): boolean {
    return this.#h3Pool.entries().some(([key]) => key.includes(`|${origin}|`));
  }

  /** Pooled QUIC connections for `origin`. */
  h3Connections(origin: string): QuicConnection[] {
    return this.#h3Pool
      .entries()
      .filter(([key]) => key.includes(`|${origin}|`))
      .map(([, entry]) => entry.conn);
  }

  /** Close and clear all H3 pool entries. */
  async resetH3Pool(): Promise<void> {
    await this.#h3Pool.closeAll();
    await this.#closeSharedQuicEndpoints();
  }

  /** Whether the Alt-Svc cache holds a usable h3 alternative for `origin`. */
  hasAltSvc(origin: string): boolean {
    return this.#altSvc.lookup(origin, 'h3') !== null;
  }

  /** Clear the Alt-Svc cache and close all pooled H3 sessions. */
  async resetAltSvc(): Promise<void> {
    this.#altSvc.clear();
    await this.#h3Pool.closeAll();
  }

  /** Pool an already-connected QUIC connection for deterministic H3 tests. */
  async adoptH3ConnectionForTest(
    url: string,
    conn: QuicConnection,
    options: {
      tls?: HttpTlsOptions | undefined;
      quic?: HttpQuicOptions | undefined;
      poolSlot?: string | undefined;
    } = {},
  ): Promise<void> {
    const parsed = parseHttpUrl(url);
    const quic = h3QuicOptions(parsed, options.tls, options.quic);
    const route: H3Route = { alt: null, poolSlot: options.poolSlot, pinned: true };
    const key = h3Key(parsed, route, quic);
    const session = await H3ClientSession.create(conn, { origin: parsed.origin });
    const now = performance.now();
    this.#h3Pool.add(key, {
      key,
      id: `fetch-h3-${++transportConnectionSeq}`,
      endpoint: { close: async () => {} } as QuicEndpoint,
      conn,
      session,
      connectedAt: now,
      lastActiveAt: now,
      requests: 0,
      inflight: 0,
      retired: false,
    });
  }
}

/**
 * The Realm's default shared `HttpTransport`, used by global `fetch()` and by
 * `HttpClient` instances that do not inject a custom transport.
 */
export const defaultHttpTransport = new HttpTransport();
