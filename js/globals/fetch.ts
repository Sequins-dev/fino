/**
 * Fetch global and WHATWG Fetch adapter over `internal:net/http/transport`.
 *
 * This module installs the global `fetch()` function. Network transport
 * (H1/H2/H3 connection pooling, Alt-Svc upgrades, redirects, decompression,
 * SRI verification, and abort/timeout wiring) lives in
 * `internal:net/http/transport`; this module provides the WHATWG Fetch API
 * surface, `Request`/URL normalization, `data:` and `blob:` URL resolution,
 * and test-only pool inspection hooks on the default Realm transport.
 *
 * Implements Fino's release-supported server-side Fetch baseline:
 *   - HTTP and HTTPS support over plain TCP and TLS
 *   - HTTP/2 reuse for HTTPS origins that negotiate `h2` through ALPN
 *   - HTTP/3 over QUIC, forced with `protocol: 'h3'` or discovered through
 *     `Alt-Svc` response headers
 *   - Redirect following with configurable `redirect` mode
 *   - AbortSignal cancellation, including during response body streaming
 *   - Full W3C Subresource Integrity checks for buffered response bodies
 *   - Explicit `referrer` and `referrerPolicy` handling
 *   - Response decompression for gzip, deflate, and brotli when available
 *   - `data:` and `blob:` URL fetches resolved without touching the network
 *   - global Request/Response/Headers backed by `internal:net/http/wire`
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
 * Learn more:
 * - WHATWG Fetch Standard: https://fetch.spec.whatwg.org/
 * - W3C Subresource Integrity: https://www.w3.org/TR/SRI/
 */
import { decodeBase64 } from 'fino:bytes';
import { bytesIterable } from 'internal:stream';
import type { QuicConnection } from 'fino:net/quic';
import { Request, Response, Headers, buildWireResponse } from 'internal:net/http/wire';
import {
  defaultHttpTransport,
  computeReferrerHeader,
  getTransportResponseMetadata,
  resolveQuicAddress,
  setGlobalH3HandshakeTimeoutForTest,
  type HttpLookup,
  type HttpQuicOptions,
  type HttpTransportResponseMetadata,
} from '../internal/net/http/transport.ts';
import { _resolveObjectURL } from './url.ts';
import { _getBlobBytes } from './blob.ts';
import type { AbortSignal } from './abort.ts';
import { encodeUtf8 } from 'internal:encoding';
import { ReadableStream, isReadableStreamDisturbed } from './webstreams.ts';

/** Transport metadata attached internally to a fetch response. @internal */
export type FetchResponseMetadata = HttpTransportResponseMetadata;

/** Read transport metadata recorded by the fetch implementation. @internal */
export function _getFetchResponseMetadata(response: Response): FetchResponseMetadata | null {
  return getTransportResponseMetadata(response);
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
   * and sha512 are supported per W3C SRI). The response body is buffered in
   * full and verified against the strongest supported algorithm before the
   * Response is returned; a mismatch throws a TypeError. Silently skipped when
   * libcrypto is unavailable.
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
}

/**
 * Private runtime-only options forwarded for internal callers (such as
 * `fino:ai/sandbox` and transport tests) without exposing them on `FetchInit`.
 */
interface RuntimeFetchExtras {
  poolSlot?: string;
  decompress?: boolean;
  maxBufferedBodyBytes?: number;
  connectTimeoutMs?: number;
  connectTimeout?: number;
  quic?: HttpQuicOptions;
  altSvc?: boolean;
  lookup?: HttpLookup;
}

// ---------------------------------------------------------------------------
// Input normalization and local-scheme (data: / blob:) resolution
// ---------------------------------------------------------------------------

function _fetchBaseLocation(): string | undefined {
  const location = (globalThis as { location?: unknown }).location;
  if (location === undefined || location === null) return undefined;
  return String(location);
}

function _normalizeFetchUrl(input: string): { url: string; parsed: URL } {
  try {
    return { url: input, parsed: new URL(input) };
  } catch {
    const base = _fetchBaseLocation();
    try {
      if (base !== undefined) {
        const parsed = new URL(input, base);
        return { url: parsed.href, parsed };
      }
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

function _parseBlobRange(range: string, size: number): { start: number; end: number } {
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
      body: bytesIterable(body),
      url,
      type: 'basic',
      redirected: false,
    });
  }
  responseHeaders.set('content-length', String(bytes.byteLength));
  return buildWireResponse({
    version: '',
    status: 200,
    statusText: '',
    headers: responseHeaders,
    body: bytesIterable(bytes),
    url,
    type: 'basic',
    redirected: false,
  });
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
  try {
    return decodeBase64(input);
  } catch {
    throw new TypeError('fetch: data URL is not valid base64');
  }
}

function _fetchDataURL(url: string, method: string): Response {
  const hashIdx = url.indexOf('#');
  const withoutFragment = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
  const comma = withoutFragment.indexOf(',');
  if (comma < 0) throw new TypeError(`fetch: invalid data URL '${url}'`);
  let mimeType = withoutFragment.slice(5, comma).replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '');
  const data = withoutFragment.slice(comma + 1);
  let base64 = false;
  const base64Match = /;[\t\n\f\r ]*base64$/i.exec(mimeType);
  if (base64Match !== null) {
    base64 = true;
    mimeType = mimeType.slice(0, base64Match.index);
  }
  if (mimeType.startsWith(';')) {
    mimeType = 'text/plain' + mimeType;
  }
  const mime = mimeType === '' ? 'text/plain;charset=US-ASCII' : mimeType;
  const body =
    method === 'HEAD'
      ? new Uint8Array(0)
      : base64
        ? _base64DataBytes(data)
        : _percentDecodeDataBytes(data);
  return buildWireResponse({
    version: '',
    status: 200,
    statusText: 'OK',
    headers: new Headers({ 'content-type': mime }),
    body: bytesIterable(body),
    url: withoutFragment,
    type: 'basic',
    redirected: false,
  });
}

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

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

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
 * returning a Response and follow W3C Subresource Integrity strongest-algorithm
 * semantics. Compressed bodies (gzip, deflate, brotli) are transparently
 * decompressed and the `Content-Encoding`/`Content-Length` headers removed.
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
 * ```
 */
export async function fetch(input: string | URL | Request, init?: FetchInit): Promise<Response> {
  let baseUrl: string;
  let parsedBaseUrl: URL | null = null;
  let baseMethod: string;
  let baseHeaders: Headers;
  let baseBody: unknown;
  let baseBlobUrlObject: ReturnType<Request['_getBlobURLObject']> = null;
  const inputRequest = input instanceof Request ? input : null;
  if (inputRequest !== null) {
    if (init?.body === undefined && inputRequest.hasBody) {
      if (inputRequest.bodyUsed) {
        throw new TypeError('fetch: cannot fetch a Request whose body has already been used');
      }
      if (inputRequest.body !== null && inputRequest.body.locked) {
        throw new TypeError('fetch: cannot fetch a Request whose body stream is locked');
      }
    }
    baseUrl = inputRequest.url;
    baseMethod = inputRequest.method;
    baseHeaders = new Headers(inputRequest.headers);
    baseBlobUrlObject = inputRequest._getBlobURLObject();
    baseBody =
      init && init.body !== undefined ? init.body : inputRequest.hasBody ? inputRequest.body : null;
    if (init?.body === undefined && inputRequest.hasBody) inputRequest._markBodyUsed();
  } else {
    if (input instanceof URL) {
      parsedBaseUrl = input;
      baseUrl = input.href;
    } else {
      const normalized = _normalizeFetchUrl(String(input));
      parsedBaseUrl = normalized.parsed;
      baseUrl = normalized.url;
    }
    baseMethod = 'GET';
    baseHeaders = new Headers();
    baseBody = null;
  }
  if (init) {
    _validateDuplex(init);
    if (init.method !== undefined) baseMethod = _normalizeFetchMethod(String(init.method));
    if (init.headers !== undefined) baseHeaders = new Headers(init.headers)._setGuard('request');
    if (init.body !== undefined) baseBody = init.body;
  }
  const signal =
    init && init.signal !== undefined
      ? init.signal
      : inputRequest !== null
        ? inputRequest.signal
        : null;
  const redirect =
    init && init.redirect !== undefined
      ? init.redirect
      : inputRequest !== null
        ? (inputRequest.redirect as 'follow' | 'error' | 'manual')
        : 'follow';
  const integrity =
    init && init.integrity !== undefined
      ? init.integrity
      : inputRequest !== null && inputRequest.integrity !== ''
        ? inputRequest.integrity
        : undefined;
  const referrer =
    init && init.referrer !== undefined
      ? init.referrer
      : inputRequest !== null
        ? inputRequest.referrer
        : undefined;
  const referrerPolicy =
    init && init.referrerPolicy !== undefined
      ? init.referrerPolicy
      : inputRequest !== null
        ? inputRequest.referrerPolicy
        : undefined;
  const protocol = init?.protocol ?? 'auto';
  const extras = init as (FetchInit & RuntimeFetchExtras) | undefined;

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
  if ((baseMethod === 'GET' || baseMethod === 'HEAD') && baseBody != null) {
    throw new TypeError('fetch: GET and HEAD requests cannot have a body');
  }
  if (signal?.aborted) throw signal.reason;

  const parsedUrl = parsedBaseUrl ?? new URL(baseUrl);
  const parsedProtocol = parsedUrl.protocol;
  if (parsedProtocol === 'data:') {
    return _fetchDataURL(baseUrl, baseMethod);
  }
  if (parsedProtocol === 'blob:') {
    return _fetchBlobURL(baseUrl, baseMethod, baseHeaders, baseBlobUrlObject);
  }

  const computedReferer = computeReferrerHeader(referrer, referrerPolicy || undefined, parsedUrl);

  return defaultHttpTransport.send({
    url: baseUrl,
    parsedUrl,
    method: baseMethod,
    headers: baseHeaders,
    body: baseBody,
    signal,
    redirect,
    integrity,
    trailers: init?.trailers,
    tls: init?.tls,
    protocol,
    trustedHeaders: computedReferer === null ? undefined : { referer: computedReferer },
    poolSlot: extras?.poolSlot,
    decompress: extras?.decompress,
    maxBufferedBodyBytes: extras?.maxBufferedBodyBytes,
    connectTimeoutMs: extras?.connectTimeoutMs ?? extras?.connectTimeout,
    quic: extras?.quic,
    altSvc: extras?.altSvc,
    lookup: extras?.lookup,
    context: 'fetch',
  });
}

Object.defineProperty(fetch, 'length', {
  value: 1,
  configurable: true,
});

// ---------------------------------------------------------------------------
// Internal pool inspection and test hooks (delegating to defaultHttpTransport)
// ---------------------------------------------------------------------------

/** Resolve an h3 authority with deadline and IPv4 preference. @internal */
export const _resolveQuicAddress = resolveQuicAddress;

/** Return whether the default HTTP/2 pool has a live entry for `origin`. @internal */
export function _fetchH2PoolHas(origin: string): boolean {
  return defaultHttpTransport.hasH2Entry(origin);
}

/** Gracefully close one default HTTP/2 pool entry for tests. @internal */
export function _closeFetchH2PoolEntry(origin: string): Promise<boolean> {
  return defaultHttpTransport.closeH2Entry(origin);
}

/** Alias of `_closeFetchH2PoolEntry` kept for tests. @internal */
export function _closeFetchH2PoolEntryForTest(origin: string): Promise<boolean> {
  return defaultHttpTransport.closeH2Entry(origin);
}

/** Close and clear all default HTTP/2 pool entries. @internal */
export function _resetFetchH2Pool(): Promise<void> {
  return defaultHttpTransport.resetH2Pool();
}

/** Close one dedicated H1/H2/H3 transport slot on the default transport. @internal */
export function _closeFetchPoolSlot(
  origin: string,
  slot: string,
  options: { connecting?: boolean } = {},
): Promise<void> {
  return defaultHttpTransport.closePoolSlot(origin, slot, options);
}

/** Inspect dedicated H1 pool entries on the default transport for tests. @internal */
export function _fetchH1PoolState(): Array<{ key: string; busy: boolean; closed: boolean }> {
  return defaultHttpTransport.h1PoolState();
}

/** Return whether the default HTTP/3 pool has a live entry for `origin`. @internal */
export function _fetchH3PoolHas(origin: string): boolean {
  return defaultHttpTransport.hasH3Entry(origin);
}

/** Pooled QUIC connections for `origin` on the default transport. @internal */
export function _fetchH3PoolConnectionsForTest(origin: string): QuicConnection[] {
  return defaultHttpTransport.h3Connections(origin);
}

/** Close and clear all default HTTP/3 pool entries. @internal */
export function _resetFetchH3Pool(): Promise<void> {
  return defaultHttpTransport.resetH3Pool();
}

/** Override the HTTP/3 handshake timeout for deterministic tests. @internal */
export function _setFetchH3HandshakeTimeoutForTest(ms: number | null): void {
  setGlobalH3HandshakeTimeoutForTest(ms);
}

/** Return whether the default Alt-Svc cache has a usable h3 alternative. @internal */
export function _fetchAltSvcHas(origin: string): boolean {
  return defaultHttpTransport.hasAltSvc(origin);
}

/** Clear the default Alt-Svc cache and dependent H3 sessions. @internal */
export function _resetFetchAltSvc(): Promise<void> {
  return defaultHttpTransport.resetAltSvc();
}
