/**
 * Fetch global and server-side transport.
 *
 * This module installs the global `fetch()` function and contains the
 * server-side transport implementation. Some pool-inspection hooks exist for
 * runtime tests, but application code calls the global directly and never
 * imports this module.
 *
 * Implements Fino's release-supported server-side Fetch baseline:
 *   - HTTP and HTTPS support over plain TCP and TLS
 *   - HTTP/2 reuse for HTTPS origins that negotiate `h2` through ALPN
 *   - HTTP/3 over QUIC, forced with `protocol: 'h3'` or discovered through
 *     `Alt-Svc` response headers
 *   - Redirect following with configurable `redirect` mode
 *   - AbortSignal cancellation, including during response body streaming
 *   - Subresource integrity checks for buffered response bodies
 *   - Explicit `referrer` and `referrerPolicy` handling
 *   - Response decompression for gzip, deflate, and brotli when available
 *   - `data:` and `blob:` URL fetches resolved without touching the network
 *   - global Request/Response/Headers backed by `internal:net/http/wire`
 *
 *
 * ## Connection lifecycle
 *
 * Ordinary global HTTP/1 fetches open a fresh TCP or TLS connection per hop.
 * HttpClient-owned pool slots instead use keep-alive and return a connection to
 * its slot only after response EOF; early cancellation closes it. HTTPS
 * requests that negotiate HTTP/2 through ALPN reuse the corresponding
 * origin-and-slot keyed session.
 *
 *
 * ## HTTP/3 and Alt-Svc
 *
 * When libnghttp3 is available, `protocol: 'h3'` forces the request over QUIC.
 * In `'auto'` mode any HTTPS response (h1, h2, or h3) carrying `Alt-Svc`
 * updates an origin-keyed RFC 7838 cache (`ma` max-age, `clear`), and later
 * requests to that origin with replayable bodies (string, `Uint8Array`,
 * `ArrayBuffer`, or none) are first attempted over a pooled H3 session. The
 * QUIC handshake verifies the ORIGIN host and gets a short budget; if the
 * alternative fails, it is marked broken with exponential backoff (a
 * re-advertisement does not revive it) and the request falls back to TCP when
 * that is safe (nothing was sent, or the method is idempotent).
 *
 * H1 keep-alive, H2, and H3 connections live in one generic origin-keyed
 * `ConnectionPool` shared with `HttpClient`: concurrent h3 connects are
 * deduplicated, dead (closed, going-away, or idle-expired) connections are
 * dropped before reuse, and a request's abort never evicts a connection
 * other requests share.
 *
 *
 * ## Redirect handling
 *
 * The `redirect` init option controls redirect behaviour:
 *   - `'follow'` (default) — follow up to 20 redirects, then throw TypeError
 *   - `'error'`            — throw TypeError on any redirect response
 *   - `'manual'`           — return an opaque redirect response
 *                            (status 0, empty headers, null body)
 *
 * Method changes on redirect:
 *   - 301, 302, 303: method → GET, body dropped
 *   - 307, 308:      method kept; body must be replayable — a streaming
 *                    (async-iterable or ReadableStream) body throws TypeError
 *
 * A redirect status without a `Location` header is returned as a normal
 * response. Redirect targets must be `http:` or `https:` URLs; anything else
 * (`javascript:`, `file:`, `data:`, ...) throws TypeError.
 *
 *
 * ## AbortSignal
 *
 * `signal` is raced against every async operation: DNS lookup, TCP connect,
 * TLS handshake, and response parsing. After `fetch()` returns, the wrapped
 * body iterator also checks `signal.aborted` on each `.next()` call so that
 * a long streaming response can be cancelled mid-stream.
 *
 *
 * ## Request safety
 *
 * Requests to a known list of unsafe ports (SMTP, IRC, NFS, ...) are rejected
 * with a TypeError, mirroring the WHATWG bad-port list. The `CONNECT`,
 * `TRACE`, and `TRACK` methods are forbidden. GET and HEAD requests reject
 * when given a body.
 *
 *
 * ## Browser policy non-parity
 *
 * `Authorization`, `Cookie`, and `Cookie2` are stripped when following a
 * redirect to a different origin. Otherwise this is a server-side transport
 * API, not a browser policy engine. `mode`, `credentials`, `cache`, and
 * `keepalive` are accepted as compatibility fields, but they do not enforce
 * CORS, create opaque `no-cors` responses, maintain a browser cookie jar, reuse
 * cached responses, extend upload lifetime after shutdown, or synthesize a
 * default browser referrer. Caller-provided `Cookie` and authorization headers
 * remain explicit request headers until a cross-origin redirect strips them.
 *
 *
 * ## Usage
 *
 * ```ts no_run
 *   const res = await fetch('https://example.com/data');
 *   const json = await res.json();
 *
 *   const posted = await fetch('https://example.com/items', {
 *     method: 'POST',
 *     headers: { 'content-type': 'application/json' },
 *     body: JSON.stringify({ name: 'widget' }),
 *     signal: AbortSignal.timeout(5000),
 *     redirect: 'follow',
 *   });
 * ```
 *
 * WHATWG Fetch Standard: https://fetch.spec.whatwg.org/
 */
import { collectBytes, decodeBase64, encodeBase64 } from 'fino:bytes';
import { lookupAll } from 'fino:net/dns';
import { Socket } from 'fino:net/socket';
import { dial } from 'internal:net/connect';
import { TlsSocket } from 'fino:net/tls';
import { QuicEndpoint } from 'fino:net/quic';
import { Request, Response, Headers, buildWireResponse } from 'internal:net/http/wire';
import { H1ClientDriver } from 'internal:net/http/h1';
import {
  H2ConnectionPool,
  createPoolEntry,
  connectionSecurityKey,
  multiplexedHeaderFields,
} from '../internal/net/http/pool.ts';
import { h2Available } from '../internal/net/http/h2/bindings.ts';
import { ConnectionPool } from 'internal:net/http/connection-pool';
import { AltSvcCache, type AltService } from 'internal:net/http/alt-svc';
import type { QuicAddress, QuicConnection } from 'fino:net/quic';
import { H3ClientSession, isH3PreDispatchError } from '../internal/net/http/h3/client.ts';
import { h3Available } from '../internal/net/http/h3/bindings.ts';
import { brotliAvailable, createDecompressor } from 'fino:compress';
import { topic } from 'fino:context/topic';
import {
  runtimeEvent as otelRuntimeEvent,
  runtimeTopicName as otelRuntimeTopic,
} from '../internal/diagnostics.ts';
import * as loop from 'internal:runtime/loop';
import type { CancelablePromise } from 'internal:runtime/loop';
import * as openssl from '../internal/openssl.ts';
import { _resolveObjectURL } from './url.ts';
import { _getBlobBytes } from './blob.ts';
import { DOMException } from './encoding.ts';
import type { AbortSignal } from './abort.ts';
import { encodeUtf8 } from 'internal:encoding';
import { ReadableStream, isReadableStreamDisturbed } from './webstreams.ts';
import { timeoutError, withAbort, withDeadline, type AbortSource } from 'internal:abort';
import type { BufferedBytesReader, BytesWriter } from '../internal/stream.ts';
// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
const MAX_REDIRECTS = 20;
/**
 *  HTTP status codes that the fetch spec treats as redirects. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
let _fetchRequestSeq = 0;
const FETCH_RESPONSE_METADATA = Symbol.for('fino.fetch.response-metadata');
let _fetchConnectionSeq = 0;
/** Transport metadata attached internally to a fetch response. @internal */
export interface FetchResponseMetadata {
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
/** Read transport metadata recorded by the fetch implementation. @internal */
export function _getFetchResponseMetadata(response: Response): FetchResponseMetadata | null {
  return (response as any)[FETCH_RESPONSE_METADATA] ?? null;
}
type HeadersInput = Headers | string[][] | Record<string, string> | null | undefined;
type FetchBody = unknown;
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
 * Options accepted by the global `fetch()` function.
 *
 * Fino accepts the standard request init fields used by browser and server
 * Fetch implementations, plus transport-specific `tls`, `protocol`, and
 * request `trailers` options for runtime-managed HTTP clients. Fields set
 * here override the corresponding fields of a `Request` passed as `input`.
 *
 * ```ts no_run
 *   const res = await fetch('https://internal.example/report', {
 *     method: 'POST',
 *     headers: { 'content-type': 'application/json' },
 *     body: JSON.stringify({ ok: true }),
 *     signal: AbortSignal.timeout(10_000),
 *     redirect: 'error',
 *     tls: { ca: '/etc/ssl/internal-ca.pem' },
 *     protocol: 'h2',
 *   });
 * ```
 */
export interface FetchInit {
  /**
   * Request method. Common methods are normalized to uppercase before
   * sending; unknown methods are sent verbatim. `CONNECT`, `TRACE`, and
   * `TRACK` throw a TypeError.
   */
  method?: string;
  /**
   * Request headers as a `Headers` instance, an array of `[name, value]`
   * pairs, or a plain name-to-value record. `Host`, `Connection`, and
   * `Accept-Encoding` are auto-injected for HTTP/1 requests when absent.
   */
  headers?: Headers | string[][] | Record<string, string> | null | undefined;
  /**
   * Request body value: a string, byte buffer, `Blob`, `FormData`,
   * `URLSearchParams`, async iterable of `Uint8Array`, or `ReadableStream`.
   * Streaming bodies are one-shot — they cannot be replayed across 307/308
   * redirects and disable automatic Alt-Svc HTTP/3 upgrades. GET and HEAD
   * requests must not have a body.
   */
  body?: unknown;
  /**
   * Request duplex mode. Required as `'half'` when `body` is a
   * `ReadableStream`, exactly as in the Fetch Standard's `Request`
   * constructor; any other value throws a TypeError. Half-duplex means the
   * whole request body is sent before the response body is consumed.
   */
  duplex?: 'half';
  /**
   * Abort signal used to cancel connection setup, redirects, uploads, and
   * streaming response reads. Rejects with `signal.reason`.
   */
  signal?: AbortSignal | null;
  /**
   * Redirect handling mode. `'follow'` (default) chases up to 20 redirects,
   * `'error'` throws a TypeError on any redirect status, and `'manual'`
   * returns an opaque redirect response (status 0, empty headers, null body).
   */
  redirect?: 'follow' | 'error' | 'manual';
  /**
   * Subresource integrity metadata (e.g. `sha256-<base64>`; sha256, sha384,
   * and sha512 are supported). The response body is buffered in full and the
   * digest verified before the Response is returned; a mismatch throws a
   * TypeError. Silently skipped when libcrypto is unavailable.
   */
  integrity?: string;
  /**
   * Referrer policy used when constructing the outgoing `Referer` header
   * from `referrer`. Defaults to `'strict-origin-when-cross-origin'`. Only
   * applies when an explicit `referrer` is provided — Fino never synthesizes
   * a default browser referrer.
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
   * Explicit referrer URL reduced through `referrerPolicy` into a `Referer`
   * header. `'no-referrer'` suppresses the header; `'about:client'` is
   * ignored (no header is sent).
   */
  referrer?: string;
  /**
   * Browser compatibility field. Fino accepts it but does not enforce CORS or
   * synthesize opaque responses.
   */
  mode?: 'cors' | 'no-cors' | 'same-origin' | 'navigate';
  /**
   * Browser compatibility field. Fino does not maintain a browser cookie jar.
   */
  credentials?: 'omit' | 'same-origin' | 'include';
  /**
   * Browser compatibility field. Fino does not maintain an HTTP cache.
   */
  cache?: 'default' | 'no-store' | 'reload' | 'no-cache' | 'force-cache' | 'only-if-cached';
  /**
   * Browser compatibility field. Fino accepts it without extending request
   * lifetime after runtime shutdown.
   */
  keepalive?: boolean;
  /**
   * Request priority hint. Validated (`'high'`, `'low'`, or `'auto'`) but not
   * currently used for scheduling.
   */
  priority?: 'high' | 'low' | 'auto';
  /**
   * HTTP trailers sent after the request body: either a `Headers` instance
   * or a function (sync or async) called after the body is written, so
   * trailer values can be computed from the streamed content.
   */
  trailers?: Headers | (() => Headers | Promise<Headers>);
  /**
   * TLS client and trust options for HTTPS connections. `ca`, `cert`, and
   * `key` are paths to PEM files; `rejectUnauthorized` defaults to `true`.
   * Connections are reused only with the same verification mode, CA path,
   * and client certificate/key paths. Changing file contents at a configured
   * path requires closing the owning client or clearing the pool.
   */
  tls?: {
    ca?: string;
    rejectUnauthorized?: boolean;
    cert?: string;
    key?: string;
  };
  /**
   * Preferred HTTP protocol. `'auto'` (default) negotiates: ALPN picks h2 or
   * HTTP/1.1, and a cached Alt-Svc entry may upgrade to h3. `'h2'` requires
   * ALPN to negotiate h2 and throws otherwise; `'h3'` requires an HTTPS URL
   * and libnghttp3. `'http/1.1'` pins the request to HTTP/1.
   */
  protocol?: 'auto' | 'http/1.1' | 'h2' | 'h3';
  /** HttpClient-only key selecting a dedicated reusable transport slot. @internal */
  poolSlot?: string;
  /** Disable transparent response content decoding. @internal */
  decompress?: boolean;
  /** Per-stream unread response body bound for newly-created H2/H3 transports. @internal */
  maxBufferedBodyBytes?: number;
  /** HttpClient-only DNS plus transport setup deadline in milliseconds. @internal */
  connectTimeoutMs?: number;
  /**
   * Pre-rename spelling of `connectTimeoutMs`, still honoured so branches that
   * set it keep their deadline. @internal @deprecated
   */
  connectTimeout?: number;
  /** HttpClient-only explicit QUIC options for h3 connections. @internal */
  quic?: Record<string, unknown>;
  /**
   * Whether an 'auto' request may follow a cached Alt-Svc h3 alternative.
   * Defaults to true for fetch() and false for HttpClient slots. @internal
   */
  altSvc?: boolean;
  /**
   * Resolver used instead of `fino:net/dns` for every TCP connection this
   * request opens, IP literals included; it may throw to refuse a
   * destination, and the connection targets exactly the address it returns.
   * Requires `poolSlot` (so pooled connections made without it are never
   * reused), is incompatible with `protocol: 'h3'`, and disables Alt-Svc.
   * @internal
   */
  lookup?: (hostname: string) => Promise<{ address: string; family: number }>;
}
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
const _h1Pool = new ConnectionPool<H1PoolEntry>({
  isAlive: (entry) => !entry.sock.closed,
  canAccept: (entry) => !entry.busy,
  close: (entry) => {
    entry.idleTimer?.cancel();
    _closeSocket(entry.sock);
  },
});
function _acquireH1(key: string): H1Lease | null {
  const entry = _h1Pool.get(key);
  if (entry === undefined) return null;
  if (entry.idleTimer !== null) {
    entry.idleTimer.cancel();
    entry.idleTimer = null;
  }
  entry.busy = true;
  return _h1Lease(entry);
}
function _h1Lease(entry: H1PoolEntry): H1Lease {
  return {
    entry,
    release(reusable) {
      if (!reusable || entry.sock.closed) {
        void _h1Pool.evict(entry.key, entry);
        return;
      }
      entry.busy = false;
      const idle = loop.timeout(6e4).unref();
      entry.idleTimer = idle;
      void idle.then(() => {
        if (entry.idleTimer !== idle || entry.busy) return;
        entry.idleTimer = null;
        void _h1Pool.evict(entry.key, entry);
      });
    },
  };
}
function _setFetchResponseMetadata(response: Response, metadata: FetchResponseMetadata): void {
  Object.defineProperty(response, FETCH_RESPONSE_METADATA, { value: metadata });
}
type FetchProtocol = NonNullable<FetchInit['protocol']>;
const BLOCKED_FETCH_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6e3, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);
function _assertAllowedFetchPort(url: string): void {
  const parsed = new URL(url);
  if (parsed.port === '') return;
  const port = Number(parsed.port);
  if (BLOCKED_FETCH_PORTS.has(port)) {
    throw new TypeError(`fetch: URL port ${port} is blocked`);
  }
}
function _fetchBaseLocation(): string | undefined {
  const location = (
    globalThis as {
      location?: unknown;
    }
  ).location;
  if (location === undefined || location === null) return undefined;
  return String(location);
}
function _normalizeFetchUrl(input: string): string {
  try {
    new URL(input);
    return input;
  } catch (_) {
    const base = _fetchBaseLocation();
    try {
      if (base !== undefined) return new URL(input, base).href;
    } catch {}
    throw new TypeError(`Invalid URL: ${input}`);
  }
}
function _normalizeFetchMethod(method: string): string {
  if (/^(connect|trace|track)$/i.test(method)) {
    throw new TypeError(`fetch: method ${method} is forbidden`);
  }
  return /^(delete|get|head|options|post|put)$/i.test(method) ? method.toUpperCase() : method;
}
function _singleChunkBody(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]() {
      let sent = false;
      return {
        next() {
          if (sent)
            return Promise.resolve({
              done: true,
              value: undefined,
            });
          sent = true;
          return Promise.resolve({
            done: false,
            value: bytes,
          });
        },
      };
    },
  };
}
function _parseBlobRange(
  range: string,
  size: number,
): {
  start: number;
  end: number;
} {
  const match = /^bytes[ \t]*=[ \t]*(?:(\d+)[ \t]*-[ \t]*(\d*)|-[ \t]*(\d+))[ \t]*$/.exec(range);
  if (match === null) throw new TypeError('fetch: invalid blob URL Range header');
  if (match[3] !== undefined) {
    const suffixLength = Number(match[3]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0 || size === 0) {
      throw new TypeError('fetch: unsatisfiable blob URL Range header');
    }
    return {
      start: Math.max(size - suffixLength, 0),
      end: size - 1,
    };
  }
  const start = Number(match[1]);
  if (!Number.isSafeInteger(start) || start >= size) {
    throw new TypeError('fetch: unsatisfiable blob URL Range header');
  }
  const end = match[2] === '' ? size - 1 : Number(match[2]);
  if (!Number.isSafeInteger(end) || end < start) {
    throw new TypeError('fetch: invalid blob URL Range header');
  }
  return {
    start,
    end: Math.min(end, size - 1),
  };
}
function _fetchBlobURL(
  url: string,
  method: string,
  headers: Headers,
  capturedBlob: ReturnType<Request['_getBlobURLObject']> = null,
): Response {
  if (method !== 'GET') {
    throw new TypeError(`fetch: blob URL requests only support GET, got ${method}`);
  }
  const blob = capturedBlob ?? _resolveObjectURL(url);
  if (blob === null) {
    throw new TypeError(`fetch: failed to resolve blob URL '${url}'`);
  }
  const bytes = new Uint8Array(_getBlobBytes(blob));
  const responseHeaders = new Headers();
  responseHeaders.set('content-type', blob.type);
  const range = headers.get('range');
  if (range !== null) {
    const { start, end } = _parseBlobRange(range, bytes.byteLength);
    const body = bytes.slice(start, end + 1);
    responseHeaders.set('content-length', String(body.byteLength));
    responseHeaders.set('content-range', `bytes ${start}-${end}/${bytes.byteLength}`);
    return buildWireResponse({
      version: '',
      status: 206,
      statusText: '',
      headers: responseHeaders,
      body: _singleChunkBody(body),
      url,
      type: 'basic',
      redirected: false,
    });
  }
  const finalResponse = buildWireResponse({
    version: '',
    status: 200,
    statusText: '',
    headers: responseHeaders,
    body: _singleChunkBody(bytes),
    url,
    type: 'basic',
    redirected: false,
  });
  return finalResponse;
}
function _percentDecodeDataBytes(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    if (ch === 37) {
      const hex = input.slice(i + 1, i + 3);
      if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
        bytes.push(parseInt(hex, 16));
        i += 2;
        continue;
      }
    }
    if (ch <= 127) bytes.push(ch);
    else bytes.push(...encodeUtf8(input[i]!));
  }
  return new Uint8Array(bytes);
}
function _base64DataBytes(input: string): Uint8Array {
  // Lenient decoding is the WHATWG forgiving-base64 algorithm.
  try {
    return decodeBase64(input);
  } catch {
    throw new TypeError('fetch: data URL is not valid base64');
  }
}
function _fetchDataURL(url: string, method: string): Response {
  const comma = url.indexOf(',');
  if (comma < 0) throw new TypeError(`fetch: invalid data URL '${url}'`);
  const metadata = url.slice(5, comma);
  const data = url.slice(comma + 1);
  const parts = metadata.split(';');
  let mime = parts[0] || 'text/plain;charset=US-ASCII';
  let base64 = false;
  for (let i = 1; i < parts.length; i++) {
    if (parts[i]!.toLowerCase() === 'base64') base64 = true;
    else mime += ';' + parts[i];
  }
  const body =
    method === 'HEAD'
      ? new Uint8Array(0)
      : base64
        ? _base64DataBytes(data)
        : _percentDecodeDataBytes(data);
  const finalResponse = buildWireResponse({
    version: '',
    status: 200,
    statusText: 'OK',
    headers: new Headers({ 'content-type': mime }),
    body: _singleChunkBody(body),
    url,
    type: 'basic',
    redirected: false,
  });
  return finalResponse;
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
/** Explicit QUIC options for an h3 request (HttpClient's `quic` init). */
type FetchQuicOptions = Record<string, unknown> & { serverName?: string; verifyPeer?: boolean };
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
function _h3IdleLimitMs(conn: QuicConnection): number {
  const limits = [
    conn.localTransportParameters?.maxIdleTimeoutMs,
    conn.remoteTransportParameters?.maxIdleTimeoutMs,
  ].filter((value): value is number => typeof value === 'number' && value > 0);
  return limits.length === 0 ? Infinity : Math.min(...limits);
}
function _h3Alive(entry: H3PoolConnection): boolean {
  if (entry.session.closed) return false;
  if (entry.conn.closing || entry.conn.closeInfo !== null || entry.conn.state === 'closed')
    return false;
  if (entry.inflight > 0 || entry.session.activeRequests > 0) return true;
  // A drained GOAWAY connection has nothing left to finish.
  if (entry.session.goingAway) return false;
  const limit = _h3IdleLimitMs(entry.conn);
  return performance.now() - entry.lastActiveAt < limit - Math.min(H3_IDLE_MARGIN_MS, limit / 4);
}
/** Connections already closing: a drained retire and closeAll() may both reach one. */
const _closingH3 = new WeakSet<H3PoolConnection>();
async function _closeH3Connection(entry: H3PoolConnection): Promise<void> {
  if (_closingH3.has(entry)) return;
  _closingH3.add(entry);
  try {
    entry.session.close();
  } catch (_) {}
  try {
    void entry.conn.close().catch(() => {});
  } catch (_) {}
  try {
    await entry.endpoint.close();
  } catch (_) {}
}
/** The realm's one HTTP/3 connection pool, shared by fetch() and HttpClient. */
const _h3Pool = new ConnectionPool<H3PoolConnection>({
  isAlive: _h3Alive,
  // After GOAWAY the session refuses new requests but finishes the ones it
  // carries; closing it here would strand them.
  isDraining: (entry) => entry.session.goingAway,
  retire: (entry) => {
    entry.retired = true;
    if (entry.inflight === 0) void _closeH3Connection(entry);
  },
  close: _closeH3Connection,
});
/** Count a dispatched h3 request as settled; a retired, drained connection closes. */
function _h3Settled(entry: H3PoolConnection): void {
  entry.inflight--;
  entry.lastActiveAt = performance.now();
  if (entry.retired && entry.inflight === 0) void _closeH3Connection(entry);
}
/** The realm's Alt-Svc cache (RFC 7838), shared by fetch() and HttpClient. */
const _altSvc = new AltSvcCache();
let _h3HandshakeTimeoutMsForTest: number | null = null;
// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------
function _parseHttpUrl(url: string, context = 'fetch'): URL {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`${context}: non-HTTP/S URL is not allowed: '${parsed.href}'`);
  }
  return parsed;
}
function _originKey(parsed: URL): string {
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  return `${parsed.protocol}//${parsed.hostname}:${port}`;
}
function _tlsPoolKey(origin: string, tls: FetchInit['tls'] | undefined): string {
  return `${origin}#tls:${connectionSecurityKey({
    verifyPeer: tls?.rejectUnauthorized !== false,
    ca: tls?.ca,
    certificateFile: tls?.cert,
    privateKeyFile: tls?.key,
  })}`;
}
function _quicCaFromTls(ca: string | undefined): { file: string } | undefined {
  return ca === undefined ? undefined : { file: ca };
}
function _urlHostname(url: URL): string {
  const hostname = url.hostname;
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}
/**
 * QUIC options for an h3 connection to `origin`. The TLS server name is always
 * the ORIGIN host (RFC 7838 §2.1: the alternative must be authoritative for
 * the origin), never an Alt-Svc alternative host.
 */
function _h3QuicOptions(
  origin: URL,
  tls: FetchInit['tls'] | undefined,
  quic: FetchQuicOptions | undefined,
): FetchQuicOptions {
  const base: FetchQuicOptions =
    quic !== undefined
      ? { ...quic, verifyPeer: quic.verifyPeer ?? tls?.rejectUnauthorized !== false }
      : {
          verifyPeer: tls?.rejectUnauthorized !== false,
          ...(tls?.ca !== undefined ? { ca: _quicCaFromTls(tls.ca) } : {}),
          ...(tls?.cert !== undefined ? { certificateFile: tls.cert } : {}),
          ...(tls?.key !== undefined ? { privateKeyFile: tls.key } : {}),
        };
  return { ...base, serverName: quic?.serverName ?? _urlHostname(origin) };
}
/** Bound on resolving an h3 authority when no connect deadline covers it. */
const H3_DNS_TIMEOUT_MS = 5_000;
/**
 * Resolve an h3 authority. `A` and `AAAA` are queried together under a
 * deadline; IPv4 is preferred when both answer (QUIC has no Happy Eyeballs
 * race here), so IPv6-only hosts still resolve. A literal is used as-is.
 *
 * `options` injects the resolver and deadline so tests can prove the bound
 * without real DNS.
 *
 * ```ts no_run
 *   import { _resolveQuicAddress } from 'internal:globals/fetch';
 *
 *   const lookup = () => new Promise<never>(() => {});
 *   await _resolveQuicAddress('stalled.test', 443, { lookup, timeoutMs: 50 });
 * ```
 *
 * @internal
 */
export async function _resolveQuicAddress(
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
function _isReplayableForH3(body: FetchBody | null): boolean {
  return (
    body === null ||
    typeof body === 'string' ||
    body instanceof Uint8Array ||
    body instanceof ArrayBuffer
  );
}
function _describeQuicClose(error: unknown, conn: QuicConnection | null, stage: string): unknown {
  if (!(error instanceof Error) || error.message !== 'QUIC connection is closed') return error;
  const info = conn?.closeInfo;
  const detail =
    info === null || info === undefined
      ? ''
      : ` (${info.type} ${info.errorCode}${info.reason ? `: ${info.reason}` : ''})`;
  const described = new Error(`QUIC connection is closed during ${stage}${detail}`);
  return Object.assign(described, { cause: error });
}
/** Apply an `Alt-Svc` field from any response (h1, h2, or h3) for its origin. */
function _processAltSvc(url: string, response: Response): void {
  const parsed = _parseHttpUrl(url);
  if (parsed.protocol !== 'https:') return;
  const header = response.headers.get('alt-svc');
  if (header === null) return;
  const origin = _originKey(parsed);
  // `clear` stops new requests from using the origin's h3 connections; their
  // in-flight requests (including this response's body) finish normally.
  if (_altSvc.learn(origin, header) === 'clear') {
    for (const [key] of _h3Pool.entries()) {
      if (key.includes(`|${origin}|`) && !key.endsWith(`|origin`)) _h3Pool.retire(key);
    }
  }
}
/** Where an h3 request goes and how it was chosen. */
interface H3Route {
  /** Alt-Svc alternative, or null to use the origin's own authority (pinned h3). */
  alt: AltService | null;
  /** HttpClient slot that owns the connection, if any. */
  poolSlot: string | undefined;
  /** Pinned requests may not fall back to TCP. */
  pinned: boolean;
}
interface H3RequestOptions {
  method: string;
  headers: Headers;
  body: FetchBody;
  signal: MinimalAbortSignal | null;
  tls: FetchInit['tls'] | undefined;
  quic: FetchQuicOptions | undefined;
  trailers: Headers | (() => Headers | Promise<Headers>) | undefined;
  connectTimeout: number | undefined;
  maxBufferedBodyBytes: number | undefined;
  /** Transport-computed headers such as `Referer`, as on the h1/h2 paths. */
  trustedHeaders: Record<string, string> | undefined;
}
function _h3Key(parsed: URL, route: H3Route, quic: FetchQuicOptions): string {
  const authority = route.alt === null ? 'origin' : `${route.alt.host}:${route.alt.port}`;
  return `${route.poolSlot ?? ''}|${_originKey(parsed)}|${connectionSecurityKey(quic)}|${authority}`;
}
const H3_CONNECT_FAILED = Symbol('fetch.h3.connectFailed');
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE', 'PUT', 'DELETE']);
/**
 * Whether an Alt-Svc h3 failure may be retried over TCP: it failed before the
 * request reached the peer, or the method is idempotent.
 */
function _h3SafeToFallback(error: unknown, method: string): boolean {
  return isH3PreDispatchError(error) || _h3ConnectFailed(error) || IDEMPOTENT_METHODS.has(method);
}
/** Whether an h3 request failed because its connection could not be established. */
function _h3ConnectFailed(error: unknown): boolean {
  return error !== null && typeof error === 'object' && H3_CONNECT_FAILED in error;
}
async function _connectH3(
  key: string,
  parsed: URL,
  route: H3Route,
  quic: FetchQuicOptions,
  connectTimeout: number | undefined,
  cancelled: AbortSource,
): Promise<H3PoolConnection> {
  const host = route.alt?.host ?? _urlHostname(parsed);
  const port = route.alt?.port ?? (parsed.port ? Number(parsed.port) : 443);
  const handshakeTimeoutMs =
    _h3HandshakeTimeoutMsForTest ?? (route.pinned ? undefined : H3_ALT_SVC_HANDSHAKE_MS);
  const establish = async (signal: AbortSource): Promise<H3PoolConnection> => {
    const address = await _resolveQuicAddress(host, port);
    // Cancelled during the lookup: a connect not yet started has nothing to end.
    if (signal.aborted) throw signal.reason;
    const endpoint = new QuicEndpoint({ alpnProtocols: ['h3'] });
    // A cancelled pool slot or an expired deadline closes the endpoint, which
    // ends the handshake now instead of when it times out.
    const stop = () => void endpoint.close().catch(() => {});
    signal.addEventListener('abort', stop, { once: true });
    let conn: QuicConnection | null = null;
    let stage = `connect ${address.ip}:${address.port}`;
    try {
      // Merge into the caller's connection options; an explicit handshake
      // timeout of theirs wins over the Alt-Svc budget.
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
        ...(connection !== undefined ? { connection } : {}),
      } as never);
      stage = 'create h3 session';
      const session = await H3ClientSession.create(conn, { origin: parsed.origin });
      const now = performance.now();
      const entry: H3PoolConnection = {
        key,
        id: `fetch-h3-${++_fetchConnectionSeq}`,
        endpoint,
        conn,
        session,
        connectedAt: now,
        lastActiveAt: now,
        requests: 0,
        inflight: 0,
        retired: false,
      };
      conn.addEventListener('close', () => void _h3Pool.evict(key, entry), { once: true });
      return entry;
    } catch (error) {
      try {
        await endpoint.close();
      } catch (_) {}
      throw _describeQuicClose(error, conn, stage);
    } finally {
      signal.removeEventListener('abort', stop);
    }
  };
  return withDeadline(establish, {
    signal: cancelled,
    timeoutMs: connectTimeout === undefined ? undefined : Math.max(0, connectTimeout),
    timeoutReason: timeoutError('HTTP/3 connection timeout'),
    onLate: (entry) => void _closeH3Connection(entry),
  });
}
/**
 * Acquire a live h3 connection for `route`, connecting at most once per pool
 * key at a time. A request's own abort never cancels a shared connect.
 */
function _acquireH3(
  parsed: URL,
  route: H3Route,
  quic: FetchQuicOptions,
  connectTimeout: number | undefined,
  signal: MinimalAbortSignal | null,
) {
  const key = _h3Key(parsed, route, quic);
  return _h3Pool
    .acquire(
      key,
      (cancelled) => _connectH3(key, parsed, route, quic, connectTimeout, cancelled),
      signal,
    )
    .catch((error: unknown) => {
      if (error !== null && typeof error === 'object' && !signal?.aborted) {
        try {
          Object.defineProperty(error, H3_CONNECT_FAILED, { value: true });
        } catch (_) {}
      }
      throw error;
    });
}
/**
 * Send one request over h3. A failure before the request reached the peer on a
 * reused connection (it died after its idle timeout, was closed, or went away)
 * evicts only that connection and retries once on a fresh one. The caller
 * decides whether other failures fall back to TCP.
 */
async function _singleFetchH3(
  url: string,
  route: H3Route,
  options: H3RequestOptions,
): Promise<Response> {
  const parsed = _parseHttpUrl(url);
  const quic = _h3QuicOptions(parsed, options.tls, options.quic);
  for (let attempt = 0; ; attempt++) {
    const { conn: entry, created } = await _acquireH3(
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
      _h3Settled(entry);
    };
    try {
      const h3Headers: Array<[string, string]> = [
        [':authority', parsed.host],
        ...multiplexedHeaderFields(_outgoingRequest(url, options)),
      ];
      const response = await entry.session.request(url, {
        method: options.method,
        headers: h3Headers,
        body: options.body !== null ? (options.body as any) : undefined,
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
        headers: response.headers,
        body: _trackH3Body(response, settle),
        url,
        redirected: false,
        inTrailers: response.trailers,
      });
      _setFetchResponseMetadata(built, {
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
      // A request's own abort or timeout leaves the shared connection alone.
      if (options.signal?.aborted) throw error;
      if (!isH3PreDispatchError(error) && !entry.conn.closing && entry.conn.closeInfo === null)
        throw error;
      void _h3Pool.evict(entry.key, entry);
      if (isH3PreDispatchError(error) && !created && attempt === 0) continue;
      throw _describeQuicClose(error, entry.conn, 'request');
    }
  }
}
/**
 * The request as the h1/h2 paths build it — guarded user headers, the body's
 * implied `Content-Type`, trusted transport headers such as `Referer`, and
 * the default `Accept-Encoding` — used to derive h3 header fields. The body
 * itself is sent from the replayable original, not from this Request.
 */
function _outgoingRequest(url: string, options: H3RequestOptions): Request {
  const request = new Request(url, {
    method: options.method,
    headers: options.headers,
    body: options.body !== null ? (options.body as any) : undefined,
    // fetch() already enforced the caller's duplex opt-in; this Request only
    // derives header fields and never reads the body.
    duplex: 'half',
  } as any);
  _appendTrustedHeaders(request, options.trustedHeaders);
  // Accept-Encoding is a forbidden request header, so the Request guard drops
  // it; the h1 serializer adds it on the wire, and h3 adds it here.
  if (!request.headers.has('accept-encoding')) {
    request._appendTrustedHeader(
      'accept-encoding',
      brotliAvailable ? 'gzip, deflate, br' : 'gzip, deflate',
    );
  }
  return request;
}
/**
 * The response body of a pooled h3 request, calling `settle` once when it
 * ends, fails, or is cancelled (or at once for a bodyless response).
 *
 * A plain iterator rather than an async generator: a generator queues
 * `return()` behind a pending `next()`, so cancelling a body mid-read (an SSE
 * or long-poll consumer closing) would wait for another peer chunk and never
 * reset the stream. Here `return()` cancels the raw body queue at once, which
 * also settles the pending read.
 */
function _trackH3Body(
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
/**
 *  Close a socket if it is open. Idempotent. */
function _closeSocket(
  sock:
    | {
        closed: boolean;
        close(): void;
      }
    | null
    | undefined,
): void {
  if (sock && !sock.closed) {
    try {
      sock.close();
    } catch (_) {}
  }
}
/**
 * Race `promise` against an AbortSignal, if one is provided.
 * Removes the abort listener when the promise settles to avoid leaks.
 */
function _raceAbort<T>(
  signal: MinimalAbortSignal | null | undefined,
  promise: Promise<T>,
): Promise<T> {
  return signal ? withAbort(() => promise, signal) : promise;
}
/**
 * Wrap a body async iterable with socket cleanup on completion or error.
 * Also checks the AbortSignal on each `.next()` call, so long-running
 * streaming bodies respect cancellation.
 */
function _wrapBody(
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
    else _closeSocket(sock);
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
              } catch (_) {}
            }
            throw signal.reason;
          }
          try {
            // Race iter.next() against the abort signal so that mid-stream
            // cancellation interrupts a blocking network read immediately.
            const result = await _raceAbort(signal, iter.next());
            if (result.done) release(true);
            return result;
          } catch (e) {
            release(false);
            if (typeof iter.return === 'function') {
              try {
                await iter.return();
              } catch (_) {}
            }
            throw e;
          }
        },
        async return(): Promise<IteratorResult<Uint8Array>> {
          release(false);
          if (typeof iter.return === 'function') {
            try {
              await iter.return();
            } catch (_) {}
          }
          return {
            done: true,
            value: undefined,
          };
        },
      };
    },
  };
}
/**
 * Determine whether the response is expected to have a body.
 * Mirrors the internal HTTP wire _bodyFraming helper without importing it.
 */
function _hasBody(status: number, method?: string): boolean {
  if (method && method.toUpperCase() === 'HEAD') return false;
  if (status >= 100 && status < 200) return false;
  if (status === 204 || status === 304) return false;
  return true;
}
/**
 * Execute a single HTTP request hop and return the raw parsed response plus
 * the open socket.
 *
 * Tries transports in order: forced or Alt-Svc-discovered HTTP/3, the pooled
 * HTTP/2 fast path, then a fresh TCP/TLS connection (H2 via ALPN or the H1
 * driver with auto-injected `Host`, `Connection: close`, and
 * `Accept-Encoding` headers). `sock` is `null` for pooled H2/H3 responses.
 * The caller is responsible for closing the socket on error paths.
 */
async function _singleFetch(
  url: string,
  method: string,
  headers: Headers,
  body: FetchBody,
  signal: MinimalAbortSignal | null,
  runtime: TraceRuntime = {},
  trailers?: Headers | (() => Headers | Promise<Headers>),
  tls?: FetchInit['tls'],
  protocol: FetchProtocol = 'auto',
  trustedHeaders?: Record<string, string>,
  poolSlot?: string,
  maxBufferedBodyBytes?: number,
  connectTimeout?: number,
  quic?: FetchQuicOptions,
  altSvc = poolSlot === undefined,
  resolve?: (hostname: string) => Promise<{ address: string; family: number }>,
): Promise<{
  response: Response;
  sock: Socket | TlsSocket | null;
  lease: H1Lease | null;
}> {
  const parsed = _parseHttpUrl(url);
  const isHttps = parsed.protocol === 'https:';
  const hostname = parsed.hostname;
  const portStr = parsed.port;
  const port = portStr ? parseInt(portStr, 10) : isHttps ? 443 : 80;
  const isDefaultPort = (isHttps && port === 443) || (!isHttps && port === 80);
  const origin = _originKey(parsed);
  const poolKey = _tlsPoolKey(origin, tls);
  const effectivePoolKey = poolSlot === undefined ? poolKey : `${origin}#${poolSlot}#${poolKey}`;
  const h3Options: H3RequestOptions = {
    method,
    headers,
    body,
    signal,
    tls,
    quic,
    trailers,
    connectTimeout,
    maxBufferedBodyBytes,
    trustedHeaders,
  };
  if (protocol === 'h3') {
    if (!isHttps) throw new TypeError('fetch: protocol h3 requires an HTTPS URL');
    if (!h3Available) throw new Error('fetch: protocol h3 requires libnghttp3');
    const pinnedAlt = _altSvc.lookup(origin, 'h3');
    try {
      const response = await _singleFetchH3(
        url,
        { alt: pinnedAlt, poolSlot, pinned: true },
        h3Options,
      );
      if (pinnedAlt !== null) _altSvc.markWorking(origin, pinnedAlt);
      return { response, sock: null, lease: null };
    } catch (error) {
      // A dead alternative is skipped next time (the origin's own authority is
      // used instead); a pinned request still does not fall back to TCP.
      if (pinnedAlt !== null && !signal?.aborted && _h3ConnectFailed(error)) {
        _altSvc.markBroken(origin, pinnedAlt);
      }
      throw error;
    }
  }
  // Alt-Svc (RFC 7838) upgrades 'auto' requests to h3. HttpClient slots only
  // take part when the client opted in, and then on slot-owned connections.
  const alt =
    protocol === 'auto' && altSvc && isHttps && h3Available && _isReplayableForH3(body)
      ? _altSvc.lookup(origin, 'h3')
      : null;
  if (alt !== null) {
    try {
      const response = await _singleFetchH3(url, { alt, poolSlot, pinned: false }, h3Options);
      _altSvc.markWorking(origin, alt);
      return { response, sock: null, lease: null };
    } catch (error) {
      if (signal?.aborted) throw error;
      // The alternative failed: skip it for a growing backoff so later
      // responses re-advertising it do not stall every request on it.
      _altSvc.markBroken(origin, alt);
      if (!_h3SafeToFallback(error, method)) throw error;
    }
  }
  // ---- H2 pool fast-path (HTTPS only) --------------------------------------
  if (protocol !== 'http/1.1' && isHttps && h2Available) {
    const poolEntry = _h2Pool.get(effectivePoolKey);
    if (poolEntry) {
      const outReq = new Request(url, {
        method,
        headers: new Headers(headers),
        body: body !== null ? (_abortableUpload(body, signal) as any) : undefined,
        trailers: trailers ?? undefined,
        duplex: 'half',
        signal,
      } as any);
      _appendTrustedHeaders(outReq, trustedHeaders);
      const response = await poolEntry.send(outReq);
      return {
        response,
        sock: null,
        lease: null,
      };
    }
  }
  if (poolSlot !== undefined && protocol !== 'h2') {
    const lease = _acquireH1(effectivePoolKey);
    if (lease !== null) {
      const reqHeaders = new Headers(headers);
      if (!reqHeaders.has('host')) {
        const hostHeader = isDefaultPort ? hostname : `${hostname}:${portStr}`;
        reqHeaders.set('host', hostHeader);
      }
      if (!reqHeaders.has('accept-encoding')) {
        reqHeaders.set('accept-encoding', brotliAvailable ? 'gzip, deflate, br' : 'gzip, deflate');
      }
      const outReq = new Request(url, {
        method,
        headers: reqHeaders,
        body: body !== null ? (_abortableUpload(body, signal) as any) : undefined,
        trailers: trailers ?? undefined,
        duplex: 'half',
        signal,
      } as any);
      _appendTrustedHeaders(outReq, trustedHeaders);
      if (!headers.has('connection')) outReq._appendTrustedHeader('connection', 'keep-alive');
      try {
        const response = await _h1Driver.send(outReq, lease.entry.reader, lease.entry.writer, {
          signal,
        });
        _setFetchResponseMetadata(response, {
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
  const tlsHostname = _urlHostname(parsed);
  const connectStart = performance.now();
  // A caller's resolver vets every destination, literals included (dial()
  // skips resolution for those), so the dial targets exactly the address it
  // approved and no second lookup can answer differently.
  const dialHostname =
    resolve === undefined
      ? tlsHostname
      : (
          await withDeadline(() => resolve(tlsHostname), {
            signal,
            ...(connectTimeout === undefined ? {} : { timeoutMs: Math.max(0, connectTimeout) }),
            timeoutReason: timeoutError('HTTP connection timeout'),
          })
        ).address;
  const connectRemaining =
    connectTimeout === undefined
      ? undefined
      : Math.max(0, connectTimeout - (performance.now() - connectStart));
  const sock: Socket | TlsSocket = await dial({
    hostname: dialHostname,
    port,
    tls: isHttps
      ? {
          hostname: tlsHostname,
          alpn:
            protocol === 'h2'
              ? ['h2']
              : protocol === 'http/1.1'
                ? ['http/1.1']
                : h2Available
                  ? ['h2', 'http/1.1']
                  : undefined,
          ca: tls?.ca,
          rejectUnauthorized: tls?.rejectUnauthorized,
          cert: tls?.cert,
          key: tls?.key,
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
    // ---- H2 via negotiated ALPN ----------------------------------------------
    if (isHttps && h2Available && (sock as TlsSocket).negotiatedProtocol === 'h2') {
      const entry = createPoolEntry(reader, writer, { maxBufferedBodyBytes, liveness: sock });
      _h2Pool.add(effectivePoolKey, entry);
      const outReq = new Request(url, {
        method,
        headers: new Headers(headers),
        body: body !== null ? (_abortableUpload(body, signal) as any) : undefined,
        trailers: trailers ?? undefined,
        duplex: 'half',
        signal,
      } as any);
      _appendTrustedHeaders(outReq, trustedHeaders);
      let response: Response;
      try {
        response = await entry.send(outReq);
      } catch (error) {
        // The socket closes below, so the entry pooled for it must go too or
        // the next request to this origin is sent on a dead connection. Only
        // forget it: the socket close is the one close of this descriptor.
        _h2Pool.remove(effectivePoolKey, entry);
        throw error;
      }
      return {
        response,
        sock: null,
        lease: null,
      };
    }
    if (protocol === 'h2') {
      throw new Error('fetch: protocol h2 was requested but TLS ALPN did not negotiate h2');
    }
    // ---- Build request with auto-injected Host ----------------------------
    const reqHeaders = new Headers(headers);
    if (!reqHeaders.has('host')) {
      const hostHeader = isDefaultPort ? hostname : `${hostname}:${portStr}`;
      reqHeaders.set('host', hostHeader);
    }
    if (poolSlot === undefined && !reqHeaders.has('connection')) {
      reqHeaders.set('connection', 'close');
    }
    // Signal compression support to the server.
    if (!reqHeaders.has('accept-encoding')) {
      reqHeaders.set('accept-encoding', brotliAvailable ? 'gzip, deflate, br' : 'gzip, deflate');
    }
    // Build the Request for serialization. body may be null (for GET etc.)
    // or any value accepted by the Request constructor.
    const outReq = new Request(url, {
      method,
      headers: reqHeaders,
      body: body !== null ? (_abortableUpload(body, signal) as any) : undefined,
      trailers: trailers ?? undefined,
      duplex: 'half',
      signal,
    } as any);
    _appendTrustedHeaders(outReq, trustedHeaders);
    if (poolSlot !== undefined && !headers.has('connection')) {
      outReq._appendTrustedHeader('connection', 'keep-alive');
    }
    // ---- Send + parse via H1 driver -----------------------------------------
    const response = await _h1Driver.send(outReq, reader, writer, { signal });
    if (poolSlot !== undefined) {
      const entry: H1PoolEntry = {
        key: effectivePoolKey,
        id: `fetch-connection-${++_fetchConnectionSeq}`,
        connectedAt: performance.now(),
        sock,
        reader,
        writer,
        busy: true,
        requests: 1,
        idleTimer: null,
      };
      _h1Pool.add(effectivePoolKey, entry);
      _setFetchResponseMetadata(response, {
        connectionId: entry.id,
        connectedAt: entry.connectedAt,
        reused: false,
        streamId: null,
        localAddress: null,
        remoteAddress: null,
        alpnProtocol: isHttps ? 'http/1.1' : null,
      });
      return { response, sock, lease: _h1Lease(entry) };
    }
    return {
      response,
      sock,
      lease: null,
    };
  } catch (e) {
    _closeSocket(sock);
    throw e;
  }
}
const _h1Driver = new H1ClientDriver();
const _h2Pool = new H2ConnectionPool();
function _appendTrustedHeaders(request: Request, headers?: Record<string, string>): void {
  if (headers === undefined) return;
  for (const [name, value] of Object.entries(headers)) {
    request._appendTrustedHeader(name, value);
  }
}
/**
 * Build the final Response object returned to the caller.
 * Wraps the body (if any) so that socket cleanup happens automatically when
 * the body is fully consumed or the iterator is closed early.
 *
 * For bodyless responses (204, 304, 1xx) the socket is closed immediately.
 */
function _buildFinalResponse(
  response: Response,
  sock: Socket | TlsSocket | null,
  url: string,
  redirected: boolean,
  signal: MinimalAbortSignal | null,
  method?: string,
  lease: H1Lease | null = null,
  decompress = true,
): Response {
  const status = response.status;
  const statusText = response.statusText;
  const headers = response.headers;
  const version = response.version;
  const reusable = response.headers.get('connection')?.toLowerCase() !== 'close';
  const release = (keep: boolean) => {
    if (lease !== null) lease.release(keep && reusable);
    else _closeSocket(sock);
  };
  if (!_hasBody(status, method)) {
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
    const metadata = _getFetchResponseMetadata(response);
    if (metadata !== null) _setFetchResponseMetadata(finalResponse, metadata);
    return finalResponse;
  }
  // Access the raw body (marks bodyUsed = true on the intermediate Response).
  const rawBody = response.body;
  if (rawBody === null) {
    // Server sent a body-eligible status but no body data; close immediately.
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
    const metadata = _getFetchResponseMetadata(response);
    if (metadata !== null) _setFetchResponseMetadata(finalResponse, metadata);
    return finalResponse;
  }
  // Auto-decompress Content-Encoding responses (gzip, deflate, br).
  // Use the async-iterable streaming API directly — rawBody is already an
  // async iterable so no TransformStream overhead is needed.
  const responseHeaders = new Headers(headers);
  const encoding = (responseHeaders.get('content-encoding') || '').trim().toLowerCase();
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
      bodyIterable = decompressor.transform(rawBody as unknown as AsyncIterable<Uint8Array>);
      // Remove framing headers that no longer apply after decompression.
      responseHeaders.delete('content-encoding');
      responseHeaders.delete('content-length');
    }
  }
  const wrappedBody = _wrapBody(bodyIterable, sock, signal, lease, reusable);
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
  const metadata = _getFetchResponseMetadata(response);
  if (metadata !== null) _setFetchResponseMetadata(finalResponse, metadata);
  return finalResponse;
}
/**
 * Collect all chunks of an async iterable body into a single Uint8Array.
 */
async function _collectBody(body: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  return collectBytes(body);
}
/**
 * Wrap a Uint8Array as a single-chunk async iterable (for buildWireResponse).
 */
function _bytesToIterable(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      let done = false;
      return {
        async next(): Promise<IteratorResult<Uint8Array>> {
          if (done)
            return {
              done: true,
              value: undefined,
            };
          done = true;
          return {
            done: false,
            value: bytes,
          };
        },
      };
    },
  };
}
/**
 * Verify SRI integrity of a response body.
 * Supports sha256, sha384, sha512 hash algorithms.
 * Throws TypeError if the hash does not match.
 */
function _checkIntegrity(bytes: Uint8Array, integrity: string): void {
  if (!integrity || !openssl.cryptoAvailable) return;
  // Support space-separated list of tokens (take the first)
  const token = integrity.trim().split(/\s+/)[0]!;
  const dashIdx = token.indexOf('-');
  if (dashIdx < 0) return;
  const hashAlias = token.slice(0, dashIdx).toLowerCase();
  const expectedB64 = token.slice(dashIdx + 1);
  const algMap: Record<string, string> = {
    sha256: 'sha-256',
    sha384: 'sha-384',
    sha512: 'sha-512',
  };
  const alg = algMap[hashAlias];
  if (!alg) throw new TypeError(`integrity: unsupported hash algorithm "${hashAlias}"`);
  if (encodeBase64(openssl.digest(alg, bytes)) !== expectedB64) {
    throw new TypeError(`integrity check failed: expected ${token}`);
  }
}
/**
 * Like _buildFinalResponse but additionally enforces SRI integrity when
 * `integrity` is a non-empty string. Collects the full body eagerly so the
 * hash can be verified before the Response is handed to the caller.
 *
 * For bodyless responses (204, 304, etc.) the check is skipped.
 */
async function _buildFinalResponseWithIntegrity(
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
  const built = _buildFinalResponse(
    response,
    sock,
    url,
    redirected,
    signal,
    method,
    lease,
    decompress,
  );
  if (!integrity || !_hasBody(response.status, method)) {
    return built;
  }
  // Collect body for integrity verification.
  const rawBody = built.body;
  if (rawBody === null) return built;
  const bytes = await _collectBody(rawBody as unknown as AsyncIterable<Uint8Array>);
  _checkIntegrity(bytes, integrity);
  // Re-wrap bytes as a streaming response so the caller gets a normal Response.
  const finalHeaders = new Headers(built.headers);
  const finalResponse = buildWireResponse({
    version: response.version,
    status: built.status,
    statusText: built.statusText,
    headers: finalHeaders,
    body: _bytesToIterable(bytes),
    url,
    redirected,
    inTrailers: built.trailers,
  });
  const metadata = _getFetchResponseMetadata(built);
  if (metadata !== null) _setFetchResponseMetadata(finalResponse, metadata);
  return finalResponse;
}
// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
/**
 * Bind a streaming upload to the request's abort signal.
 *
 * Aborting a fetch must cancel its `ReadableStream` body with the signal's
 * reason even while the transport is parked on a pending read (a producer
 * that never yields again). The drivers iterate the body deep inside their
 * serializers where that read cannot be interrupted, so the stream is wrapped
 * here, once, in a pull-through stream (`highWaterMark: 0`, so upload
 * backpressure is unchanged) whose reader the signal can cancel.
 */
function _abortableUpload(body: unknown, signal: MinimalAbortSignal | null): unknown {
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
 * Apply the Fetch Standard Request-constructor duplex checks to `init`.
 * The wire requests built below always pass `duplex: 'half'`, so the caller's
 * opt-in has to be enforced here, once, at the public boundary.
 */
function _validateDuplex(init: FetchInit): void {
  if (init.duplex !== undefined && init.duplex !== 'half') {
    throw new TypeError('fetch: Request duplex must be "half"');
  }
  if (!(init.body instanceof ReadableStream)) return;
  if (init.duplex !== 'half') {
    throw new TypeError('fetch: Request with ReadableStream body requires duplex: "half"');
  }
  if (init.body.locked || isReadableStreamDisturbed(init.body)) {
    throw new TypeError('fetch: Request body stream is disturbed or locked');
  }
}
/**
 * Fetch a resource over HTTP or HTTPS.
 *
 * Follows the WHATWG Fetch API core flow with Fino Request, Response, and
 * Headers objects. `input` is a URL string (resolved against
 * `globalThis.location` when relative and a location is set) or a `Request`
 * whose fields serve as defaults for `init`. `data:` and `blob:` URLs are
 * resolved in-process without network I/O; `blob:` fetches support GET only,
 * including `Range` requests. The returned Response carries the final URL
 * after redirects and `redirected` metadata.
 *
 * Redirect mode defaults to `'follow'`, up to 20 hops, and cross-origin
 * redirects strip `Authorization` and `Cookie` headers. GET and HEAD requests
 * reject when given a body. Requests to unsafe ports and the `CONNECT`,
 * `TRACE`, and `TRACK` methods throw a TypeError. AbortSignal cancellation is
 * checked before the request starts, during DNS/connect/TLS/parse, and while
 * reading the response body.
 *
 * The returned Response may have a streamed body. If the body is not consumed
 * or closed, the underlying HTTP/1 socket can remain open until the runtime
 * tears it down. HTTPS requests may reuse an HTTP/2 session when ALPN
 * negotiates h2, or an HTTP/3 session when `protocol: 'h3'` is set or a
 * cached Alt-Svc entry exists. Integrity checks buffer the full body before
 * returning a Response. Compressed bodies (gzip, deflate, brotli) are
 * transparently decompressed and the `Content-Encoding`/`Content-Length`
 * headers removed.
 *
 * Browser policy knobs are intentionally limited in this release: CORS,
 * credentials, cache, cookies, keepalive lifetime, and default referrer
 * behavior are not enforced by the runtime. `mode: "no-cors"` still returns a
 * normal response, `credentials` never creates an implicit cookie jar, `cache`
 * never reuses a prior response, and `keepalive` does not extend work beyond
 * normal runtime lifetime. Explicit `referrer` and `referrerPolicy` values are
 * converted to a `Referer` header when supported.
 *
 * ```ts no_run
 * const response = await fetch('https://example.com/data.json', {
 *   headers: { accept: 'application/json' },
 *   signal: AbortSignal.timeout(5000),
 *   redirect: 'follow',
 * });
 * if (response.ok) {
 *   const payload = await response.json();
 *   console.log(payload);
 * }
 *
 * // Stream a large download, cancellable mid-body:
 * const controller = new AbortController();
 * const download = await fetch('https://example.com/archive.bin', {
 *   signal: controller.signal,
 * });
 * let received = 0;
 * for await (const chunk of download.body!) {
 *   received += chunk.byteLength;
 *   if (received > 100_000_000) controller.abort(new Error('too large'));
 * }
 * ```
 */
export async function fetch(input: string | Request, init?: FetchInit): Promise<Response> {
  // ---- Normalize input -------------------------------------------------------
  let baseUrl: string;
  let baseMethod: string;
  let baseHeaders: Headers;
  let baseBody: FetchBody | null;
  let baseBlobUrlObject: ReturnType<Request['_getBlobURLObject']> = null;
  let computedReferer: string | null = null;
  if (input instanceof Request) {
    baseUrl = input.url;
    baseMethod = input.method;
    baseHeaders = new Headers(input.headers);
    baseBlobUrlObject = input._getBlobURLObject();
    // If input is a Request with an unread body, use it. But since the body
    // is a one-shot iterable, this only works once. If init.body overrides it,
    // use that instead.
    baseBody = init && init.body !== undefined ? init.body : input.hasBody ? input.body : null;
    if (init?.body === undefined && input.hasBody) input._markBodyUsed();
  } else {
    baseUrl = _normalizeFetchUrl(String(input));
    baseMethod = 'GET';
    baseHeaders = new Headers();
    baseBody = null;
  }
  // Apply init overrides
  if (init) {
    _validateDuplex(init);
    if (init.method !== undefined) baseMethod = _normalizeFetchMethod(String(init.method));
    if (init.headers !== undefined) baseHeaders = new Headers(init.headers)._setGuard('request');
    if (init.body !== undefined) baseBody = init.body;
  }
  const signal = init && init.signal ? init.signal : null;
  const redirect = init && init.redirect ? init.redirect : 'follow';
  const protocol = init?.protocol ?? 'auto';
  if (init?.lookup !== undefined && (protocol === 'h3' || init.poolSlot === undefined)) {
    throw new TypeError("fetch: lookup requires poolSlot and is incompatible with protocol 'h3'");
  }
  if (redirect !== 'follow' && redirect !== 'error' && redirect !== 'manual') {
    throw new TypeError(`fetch: invalid redirect mode '${redirect}'`);
  }
  if (
    init?.priority !== undefined &&
    init.priority !== 'high' &&
    init.priority !== 'low' &&
    init.priority !== 'auto'
  ) {
    throw new TypeError(`fetch: invalid priority '${init.priority}'`);
  }
  if (protocol !== 'auto' && protocol !== 'http/1.1' && protocol !== 'h2' && protocol !== 'h3') {
    throw new TypeError(`fetch: invalid protocol '${protocol}'`);
  }
  // Per spec: GET and HEAD requests must not have a body
  if ((baseMethod === 'GET' || baseMethod === 'HEAD') && baseBody != null) {
    throw new TypeError('fetch: GET and HEAD requests cannot have a body');
  }
  // ---- Initial abort check ---------------------------------------------------
  if (signal?.aborted) throw signal.reason;
  // ---- Referrer policy (applied once, before redirect loop) -----------------
  if (init?.referrer !== 'no-referrer') {
    const policy = init?.referrerPolicy ?? 'strict-origin-when-cross-origin';
    const referrer =
      typeof init?.referrer === 'string' && init.referrer !== 'about:client'
        ? init.referrer
        : undefined;
    if (referrer && policy !== 'no-referrer') {
      try {
        const refUrl = new URL(referrer);
        const reqUrl = new URL(typeof input === 'string' ? input : (input as Request).url);
        const sameOrigin = refUrl.origin === reqUrl.origin;
        const isHttps = reqUrl.protocol === 'https:';
        const refIsHttps = refUrl.protocol === 'https:';
        let refValue: string | null = null;
        if (policy === 'unsafe-url') {
          refValue = referrer;
        } else if (policy === 'origin') {
          refValue = refUrl.origin + '/';
        } else if (policy === 'origin-when-cross-origin') {
          refValue = sameOrigin ? referrer : refUrl.origin + '/';
        } else if (policy === 'same-origin') {
          if (sameOrigin) refValue = referrer;
        } else if (policy === 'strict-origin') {
          if (!isHttps || refIsHttps) refValue = refUrl.origin + '/';
        } else if (
          policy === 'no-referrer-when-downgrade' ||
          policy === 'strict-origin-when-cross-origin'
        ) {
          if (!isHttps || refIsHttps) refValue = sameOrigin ? referrer : refUrl.origin + '/';
        }
        if (refValue !== null) computedReferer = refValue;
      } catch {}
    }
  }
  // ---- Redirect loop ---------------------------------------------------------
  let currentUrl = baseUrl;
  let currentMethod = baseMethod;
  let currentHeaders = baseHeaders;
  let currentBody = baseBody;
  let currentTrailers = init && init.trailers ? init.trailers : undefined;
  let redirected = false;
  let currentOrigin: string | null = null;
  const requestId = 'fetch-' + ++_fetchRequestSeq;
  try {
    currentOrigin = new URL(baseUrl).origin;
  } catch (_) {}
  if (new URL(baseUrl).protocol === 'data:') {
    return _fetchDataURL(baseUrl, currentMethod);
  }
  if (new URL(baseUrl).protocol === 'blob:') {
    return _fetchBlobURL(baseUrl, currentMethod, currentHeaders, baseBlobUrlObject);
  }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (hop === MAX_REDIRECTS) {
      throw new TypeError('fetch: too many redirects');
    }
    _assertAllowedFetchPort(currentUrl);
    topic(otelRuntimeTopic('fetch', 'request', 'start')).publish(
      otelRuntimeEvent('fetch', 'request', 'start', {
        requestId,
        hop,
        method: currentMethod,
        url: currentUrl,
        headers: currentHeaders,
        timeUnixNano: Date.now() * 1e6,
      }),
    );
    let response: Response;
    let sock: Socket | TlsSocket | null;
    let lease: H1Lease | null;
    try {
      ({ response, sock, lease } = await _singleFetch(
        currentUrl,
        currentMethod,
        currentHeaders,
        currentBody,
        signal,
        {
          requestId,
          hop,
        },
        currentTrailers,
        init?.tls,
        protocol,
        computedReferer === null ? undefined : { referer: computedReferer },
        init?.poolSlot,
        init?.maxBufferedBodyBytes,
        init?.connectTimeoutMs ?? init?.connectTimeout,
        init?.quic as FetchQuicOptions | undefined,
        // An Alt-Svc h3 alternative would connect without the caller's resolver.
        init?.lookup === undefined && (init?.altSvc ?? init?.poolSlot === undefined),
        init?.lookup,
      ));
    } catch (error) {
      topic(otelRuntimeTopic('fetch', 'request', 'error')).publish(
        otelRuntimeEvent('fetch', 'request', 'error', {
          requestId,
          hop,
          method: currentMethod,
          url: currentUrl,
          error,
          timeUnixNano: Date.now() * 1e6,
        }),
      );
      throw error;
    }
    const status = response.status;
    _processAltSvc(currentUrl, response);
    // ---- Redirect handling ---------------------------------------------------
    if (REDIRECT_STATUSES.has(status)) {
      if (redirect === 'manual') {
        // Per spec: return an opaque redirect response (status 0, empty headers, null body).
        if (lease !== null) lease.release(false);
        else _closeSocket(sock);
        topic(otelRuntimeTopic('fetch', 'request', 'end')).publish(
          otelRuntimeEvent('fetch', 'request', 'end', {
            requestId,
            hop,
            method: currentMethod,
            url: currentUrl,
            statusCode: 0,
            timeUnixNano: Date.now() * 1e6,
          }),
        );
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
      // redirect === 'error'
      if (redirect === 'error') {
        if (lease !== null) lease.release(false);
        else _closeSocket(sock);
        topic(otelRuntimeTopic('fetch', 'request', 'error')).publish(
          otelRuntimeEvent('fetch', 'request', 'error', {
            requestId,
            hop,
            method: currentMethod,
            url: currentUrl,
            error: new TypeError(`fetch: redirect response with status ${status}`),
            statusCode: status,
            timeUnixNano: Date.now() * 1e6,
          }),
        );
        throw new TypeError(`fetch: redirect response with status ${status}`);
      }
      // redirect === 'follow' — check Location before closing the socket so we
      // can return the response as-is if there is no Location header.
      const location = response.headers.get('location');
      if (!location) {
        // No Location header — treat as a normal (non-redirect) response.
        return _buildFinalResponseWithIntegrity(
          response,
          sock,
          currentUrl,
          redirected,
          signal,
          currentMethod,
          init?.integrity,
          lease,
          init?.decompress !== false,
        );
      }
      // Have a Location — consume/discard the redirect response body.
      if (lease !== null) lease.release(false);
      else _closeSocket(sock);
      // Resolve Location relative to current URL
      let resolvedUrl: string;
      try {
        resolvedUrl = new URL(location, currentUrl).href;
      } catch (_) {
        throw new TypeError(`fetch: invalid Location header: '${location}'`);
      }
      // Validate that the redirect target uses http: or https: — silently
      // following javascript:, file:, data:, or other schemes is a security risk.
      const redirectProtocol = new URL(resolvedUrl).protocol;
      if (redirectProtocol !== 'http:' && redirectProtocol !== 'https:') {
        throw new TypeError(`fetch: redirect to non-HTTP/S URL is not allowed: '${resolvedUrl}'`);
      }
      // Compute new origin for cross-origin header stripping
      let newOrigin: string | null = null;
      try {
        newOrigin = new URL(resolvedUrl).origin;
      } catch (_) {}
      const nextHeaders = new Headers(currentHeaders);
      // Strip origin-bound credentials on cross-origin redirects.
      if (newOrigin && currentOrigin && newOrigin !== currentOrigin) {
        nextHeaders.delete('authorization');
        nextHeaders.delete('cookie');
        nextHeaders.delete('cookie2');
      }
      // 301, 302, 303 → GET + drop body
      if (status === 301 || status === 302 || status === 303) {
        currentMethod = 'GET';
        currentBody = null;
        nextHeaders.delete('content-type');
        nextHeaders.delete('content-length');
        nextHeaders.delete('transfer-encoding');
      }
      // 307, 308 → keep method; body must still be replayable.
      // ReadableStream and async iterables are one-shot — throw rather than
      // silently sending an empty body on the redirected request.
      if ((status === 307 || status === 308) && currentBody !== null) {
        const b = currentBody as any;
        if (
          typeof b[Symbol.asyncIterator] === 'function' ||
          (typeof ReadableStream !== 'undefined' && b instanceof ReadableStream)
        ) {
          throw new TypeError(
            'fetch: cannot follow 307/308 redirect with a streaming (non-replayable) request body',
          );
        }
      }
      // (currentBody is the raw init value — string/Uint8Array/Blob are replayable)
      currentUrl = resolvedUrl;
      currentHeaders = nextHeaders;
      currentOrigin = newOrigin;
      redirected = true;
      continue;
    }
    // ---- Final response --------------------------------------------------------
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
    return _buildFinalResponseWithIntegrity(
      response,
      sock,
      currentUrl,
      redirected,
      signal,
      currentMethod,
      init?.integrity,
      lease,
      init?.decompress !== false,
    );
  }
  // Unreachable (the loop always returns or throws), but satisfies the linter.
  throw new TypeError('fetch: internal error');
}
Object.defineProperty(fetch, 'length', {
  value: 1,
  configurable: true,
});
/**
 * Return whether the internal global fetch HTTP/2 pool has a live entry.
 *
 * This hook exists for runtime tests that need to assert ALPN pooling behavior
 * without exposing pool state through a public `fino:*` API. Origin keys are
 * `protocol//hostname:port` with the port always explicit, e.g.
 * `https://example.test:443`.
 *
 * ```ts no_run
 *   import { _fetchH2PoolHas } from 'internal:globals/fetch';
 *
 *   await fetch(`https://localhost:${port}/`);
 *   t.ok(_fetchH2PoolHas(`https://localhost:${port}`), 'pooled after ALPN h2');
 * ```
 *
 * @internal
 */
export function _fetchH2PoolHas(origin: string): boolean {
  return _h2Pool.hasPrefix(origin);
}
/**
 * Gracefully close one internal global fetch HTTP/2 pool entry for tests.
 *
 * Resolves `true` if an entry existed for `origin` and was closed, `false` if
 * the pool had no entry. The entry remains in the pool map until normal
 * liveness checks evict it, so `_fetchH2PoolHas()` observes the same
 * `goingAway` state used by production acquisition.
 *
 * ```ts no_run
 *   import { _closeFetchH2PoolEntry } from 'internal:globals/fetch';
 *
 *   const closed = await _closeFetchH2PoolEntry(`https://localhost:${port}`);
 *   t.ok(closed, 'existing session was drained');
 * ```
 *
 * @internal
 */
export async function _closeFetchH2PoolEntry(origin: string): Promise<boolean> {
  const entry = _h2Pool.get(origin);
  if (entry !== undefined) {
    await entry.close();
    return true;
  }
  if (!_h2Pool.hasPrefix(origin)) return false;
  await _h2Pool.evictPrefix(`${origin}#`);
  return true;
}
/**
 * Alias of `_closeFetchH2PoolEntry` kept for tests that import the
 * `ForTest`-suffixed name.
 *
 * ```ts no_run
 *   import { _closeFetchH2PoolEntryForTest } from 'internal:globals/fetch';
 *
 *   await _closeFetchH2PoolEntryForTest(`https://localhost:${port}`);
 * ```
 *
 * @internal
 */
export function _closeFetchH2PoolEntryForTest(origin: string): Promise<boolean> {
  return _closeFetchH2PoolEntry(origin);
}
/**
 * Close and clear all internal global fetch HTTP/2 pool entries.
 *
 * Use this only in tests to isolate origin-keyed pool state between cases.
 *
 * ```ts no_run
 *   import { _resetFetchH2Pool } from 'internal:globals/fetch';
 *
 *   // Test teardown: drop any pooled H2 sessions before the next case.
 *   await _resetFetchH2Pool();
 * ```
 *
 * @internal
 */
export function _resetFetchH2Pool(): Promise<void> {
  return _h2Pool.closeAll();
}
/**
 * Close one HttpClient-owned H1/H2/H3 transport slot. Connects in flight are
 * cancelled unless `options.connecting` is false. @internal
 */
export async function _closeFetchPoolSlot(
  origin: string,
  slot: string,
  options: { connecting?: boolean } = {},
): Promise<void> {
  const prefix = `${_originKey(new URL(origin))}#${slot}#`;
  await Promise.all([
    _h1Pool.evictWhere((key) => key.startsWith(prefix), options),
    _h2Pool.evictPrefix(prefix),
    _h3Pool.evictWhere((key) => key.startsWith(`${slot}|${_originKey(new URL(origin))}|`), options),
  ]);
}
/** Inspect an HttpClient-owned H1 slot for focused pool tests. @internal */
export function _fetchH1PoolState(): Array<{ key: string; busy: boolean; closed: boolean }> {
  return _h1Pool.entries().map(([, entry]) => ({
    key: entry.key,
    busy: entry.busy,
    closed: entry.sock.closed,
  }));
}
/**
 * Return whether the internal global fetch HTTP/3 pool has a live entry.
 *
 * Uses the same `protocol//hostname:port` origin keys as the HTTP/2 pool.
 *
 * ```ts no_run
 *   import { _fetchH3PoolHas } from 'internal:globals/fetch';
 *
 *   await fetch(url, { protocol: 'h3' });
 *   t.ok(_fetchH3PoolHas(`https://localhost:${port}`), 'H3 session pooled');
 * ```
 *
 * @internal
 */
export function _fetchH3PoolHas(origin: string): boolean {
  return _h3Pool.entries().some(([key]) => key.includes(`|${origin}|`));
}
/**
 * The QUIC connections pooled for `origin` (an `https://host:port` key).
 * Test helper for asserting negotiated connection options.
 *
 * @internal
 */
export function _fetchH3PoolConnectionsForTest(origin: string): QuicConnection[] {
  return _h3Pool
    .entries()
    .filter(([key]) => key.includes(`|${origin}|`))
    .map(([, entry]) => entry.conn);
}
/**
 * Close and clear all internal global fetch HTTP/3 pool entries.
 *
 * Closes every pooled H3 session, QUIC connection, and endpoint, waiting for
 * all closes to settle. Use in tests to isolate QUIC session state between
 * cases.
 *
 * ```ts no_run
 *   import { _resetFetchH3Pool } from 'internal:globals/fetch';
 *
 *   await _resetFetchH3Pool();
 * ```
 *
 * @internal
 */
export async function _resetFetchH3Pool(): Promise<void> {
  await _h3Pool.closeAll();
}
/**
 * Override the fetch HTTP/3 handshake timeout for deterministic tests.
 *
 * Passing `null` restores the runtime default. Existing H3 pool entries keep
 * the timeout they were created with, so tests should reset the H3 pool after
 * changing this value. Throws TypeError if `ms` is neither `null` nor a
 * positive finite number; fractional values are floored.
 *
 * ```ts no_run
 *   import { _resetFetchH3Pool, _setFetchH3HandshakeTimeoutForTest } from 'internal:globals/fetch';
 *
 *   _setFetchH3HandshakeTimeoutForTest(250);
 *   await _resetFetchH3Pool();
 *   // ... exercise a handshake that should time out quickly ...
 *   _setFetchH3HandshakeTimeoutForTest(null);
 * ```
 *
 * @internal
 */
export function _setFetchH3HandshakeTimeoutForTest(ms: number | null): void {
  if (ms !== null && (!Number.isFinite(ms) || ms < 1)) {
    throw new TypeError('fetch H3 handshake timeout must be null or a positive finite number');
  }
  _h3HandshakeTimeoutMsForTest = ms === null ? null : Math.floor(ms);
}
/**
 * Return whether the internal global fetch Alt-Svc cache has a usable h3
 * alternative for `origin`: unexpired (`ma`) and not marked broken.
 *
 * ```ts no_run
 *   import { _fetchAltSvcHas } from 'internal:globals/fetch';
 *
 *   await fetch(url); // response advertised Alt-Svc: h3=":443"; ma=60
 *   t.ok(_fetchAltSvcHas(`https://localhost:${port}`), 'h3 endpoint cached');
 * ```
 *
 * @internal
 */
export function _fetchAltSvcHas(origin: string): boolean {
  return _altSvc.lookup(origin, 'h3') !== null;
}
/**
 * Clear the internal global fetch Alt-Svc cache and dependent H3 sessions.
 *
 * Combines an Alt-Svc cache wipe with `_resetFetchH3Pool()` so no stale
 * upgrade hints or pooled QUIC sessions leak into the next test case.
 *
 * ```ts no_run
 *   import { _resetFetchAltSvc } from 'internal:globals/fetch';
 *
 *   await _resetFetchAltSvc();
 * ```
 *
 * @internal
 */
export async function _resetFetchAltSvc(): Promise<void> {
  _altSvc.clear();
  await _resetFetchH3Pool();
}
/** Connection details for an h3 session handed to HttpClient. @internal */
export interface FetchH3SessionLease {
  session: H3ClientSession;
  connectionId: string;
  connectedAt: number;
  localAddress: unknown;
  remoteAddress: unknown;
  reused: boolean;
}
/**
 * Acquire the pooled h3 session that `fetch(url, { protocol: 'h3', poolSlot })`
 * would use, for protocols layered on it (WebTransport). Shares the pool,
 * single-flight connect, liveness checks, and origin-host SNI with fetch.
 *
 * @internal
 */
export async function _acquireFetchH3Session(
  url: string,
  options: {
    tls?: FetchInit['tls'];
    quic?: Record<string, unknown>;
    poolSlot?: string;
    connectTimeout?: number;
    signal?: MinimalAbortSignal | null;
  } = {},
): Promise<FetchH3SessionLease> {
  const parsed = _parseHttpUrl(url);
  const quic = _h3QuicOptions(parsed, options.tls, options.quic as FetchQuicOptions | undefined);
  const origin = _originKey(parsed);
  const route: H3Route = {
    alt: _altSvc.lookup(origin, 'h3'),
    poolSlot: options.poolSlot,
    pinned: true,
  };
  let entry: H3PoolConnection;
  try {
    ({ conn: entry } = await _acquireH3(
      parsed,
      route,
      quic,
      options.connectTimeout,
      options.signal ?? null,
    ));
  } catch (error) {
    if (route.alt !== null && !options.signal?.aborted && _h3ConnectFailed(error)) {
      _altSvc.markBroken(origin, route.alt);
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
 * Pool an already-connected QUIC connection as the h3 connection
 * `_acquireFetchH3Session()` and pinned h3 fetches would use. Test-only.
 *
 * @internal
 */
export async function _adoptFetchH3ConnectionForTest(
  url: string,
  conn: QuicConnection,
  options: { tls?: FetchInit['tls']; quic?: Record<string, unknown>; poolSlot?: string } = {},
): Promise<void> {
  const parsed = _parseHttpUrl(url);
  const quic = _h3QuicOptions(parsed, options.tls, options.quic as FetchQuicOptions | undefined);
  const route: H3Route = { alt: null, poolSlot: options.poolSlot, pinned: true };
  const key = _h3Key(parsed, route, quic);
  const session = await H3ClientSession.create(conn, { origin: parsed.origin });
  const now = performance.now();
  _h3Pool.add(key, {
    key,
    id: `fetch-h3-${++_fetchConnectionSeq}`,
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
