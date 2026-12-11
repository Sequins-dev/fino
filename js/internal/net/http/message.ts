/**
 * internal:net/http/message — Fetch-compatible `Request` and `Response`
 * primitives with a shared body-mixin implementation.
 *
 * Both `Request` and `Response` share body initialization (including
 * `FormData`, `URLSearchParams`, `Blob`, `ReadableStream`, `AsyncIterable`,
 * `BufferSource`, and string coercion), body consumption (`text()`,
 * `textStream()`, `json()`, `arrayBuffer()`, `bytes()`, `blob()`,
 * `formData()`), and wire construction (`buildWireRequest`,
 * `buildWireResponse`).
 *
 * Learn more:
 * - WHATWG Fetch Standard: https://fetch.spec.whatwg.org/
 *
 * @internal
 */
import { asByteView, collectBytes, copyBytes } from 'fino:bytes';
import { isBodylessStatus } from './semantics.ts';
import { TextDecoder } from '../../../globals/encoding.ts';
import { decodeUtf8, encodeUtf8 } from 'internal:encoding';
import { AbortController, AbortSignal } from '../../../globals/abort.ts';
import { ReadableStream, isReadableStreamDisturbed } from '../../../globals/webstreams.ts';
import { Blob } from '../../../globals/blob.ts';
import {
  FormData,
  _createMultipartBoundary,
  _serializeFormData,
} from '../../../globals/formdata.ts';
import {
  parseContentDisposition,
  parseHeaderParameter,
  parseMultipart,
} from '../../mime/multipart.ts';
import { URLSearchParams, _resolveObjectURL } from '../../../globals/url.ts';
import { bytesIterable } from 'internal:stream';
import { patchWebIdlInterface, setMemberLength } from '../../globals/webidl.ts';
import {
  Headers,
  _normalizeHeaderName,
  _normalizeHeaderValue,
  type HeadersInit,
} from './headers.ts';

/** Accepted Fetch body initializers. */
export type BodyInit =
  | string
  | ArrayBufferView
  | ArrayBuffer
  | Blob
  | FormData
  | URLSearchParams
  | null;
/** Outbound trailer provider accepted by `RequestInit` and `ResponseInit`. */
export type OutTrailers = Headers | (() => Headers | Promise<Headers>);
/** Options accepted by `new Request(input, init)`. */
export interface RequestInit {
  method?: string;
  headers?: HeadersInit;
  body?: BodyInit;
  trailers?: OutTrailers;
  duplex?: string;
  keepalive?: boolean;
  window?: unknown;
  referrer?: string;
  referrerPolicy?: string;
  mode?: string;
  credentials?: string;
  cache?: string;
  redirect?: string;
  integrity?: string;
  priority?: string;
}
/** Options accepted by `new Response(body, init)`. */
export interface ResponseInit {
  status?: number;
  statusText?: string;
  headers?: HeadersInit;
  trailers?: OutTrailers;
}
/** Internal wire construction options for `buildWireResponse`. */
export interface WireResponseInit {
  version?: string;
  status?: number;
  statusText?: string;
  headers: Headers;
  body: AsyncIterable<Uint8Array> | null;
  url?: string;
  type?: string;
  redirected?: boolean;
  outTrailers?: OutTrailers | null;
  inTrailers?: Promise<Headers> | null;
}
/** Internal wire construction options for `buildWireRequest`. */
export interface WireRequestInit {
  version?: string;
  method: string;
  url: string;
  path?: string;
  headers: Headers;
  body: AsyncIterable<Uint8Array> | null;
  inTrailers?: Promise<Headers> | null;
  signal?: AbortSignal;
}
/** Byte chunk source accepted by wire parsers. */
export type AsyncByteSource = AsyncIterable<Uint8Array | ArrayBuffer>;
/** Async iterable of `Uint8Array` chunks. */
export type AsyncByteIterable = AsyncIterable<Uint8Array>;

/** Sentinel token guarding wire-constructed `Request` and `Response` instances. @internal */
export const HTTP_INTERNAL = Symbol('internal');
const INTERNAL = HTTP_INTERNAL;

/** Shared empty-body sentinel for wire construction. @internal */
export const _emptyBody: AsyncByteIterable = {
  [Symbol.asyncIterator]() {
    return {
      next() {
        return Promise.resolve({ done: true as const, value: undefined });
      },
    };
  },
};

let _parseRequestHook: ((source: AsyncByteSource) => Promise<Request>) | null = null;
let _parseResponseHook: ((source: AsyncByteSource, method?: string) => Promise<Response>) | null =
  null;

/** Register HTTP/1.x wire parsers used by `Request.from()` and `Response.from()`. @internal */
export function registerWireParsers(
  reqParser: (source: AsyncByteSource) => Promise<Request>,
  resParser: (source: AsyncByteSource, method?: string) => Promise<Response>,
): void {
  _parseRequestHook = reqParser;
  _parseResponseHook = resParser;
}
function _contentTypeEssence(headers: Headers): string {
  return (headers.get('content-type') ?? '').split(';', 1)[0]!.trim().toLowerCase();
}
function _contentTypeParameter(headers: Headers, name: string): string | null {
  return parseHeaderParameter(headers.get('content-type') ?? '', name);
}
function _formDataFromUrlEncoded(body: string): FormData {
  const params = new URLSearchParams(body);
  const form = new FormData();
  for (const [name, value] of params) form.append(name, value);
  return form;
}
function _formDataFromMultipart(bytes: Uint8Array, boundary: string, allowEmpty = false): FormData {
  const parts = parseMultipart(bytes, boundary, { allowEmpty });
  const form = new FormData();
  for (const part of parts) {
    const disposition = parseContentDisposition(part.headers.get('content-disposition') ?? '');
    if (disposition.type !== 'form-data' || disposition.name === null) continue;
    if (disposition.filename === null) {
      form.append(disposition.name, decodeUtf8(part.body, false, false));
    } else {
      const type = part.headers.get('content-type') ?? 'text/plain';
      form.append(disposition.name, new Blob([part.body], { type }), disposition.filename);
    }
  }
  return form;
}
function _normalizeRequestMethod(method: string): string {
  if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(method)) {
    throw new TypeError(`Request method ${method} is invalid`);
  }
  if (/^(connect|trace|track)$/i.test(method)) {
    throw new TypeError(`Request method ${method} is forbidden`);
  }
  return /^(delete|get|head|options|post|put)$/i.test(method) ? method.toUpperCase() : method;
}
function _requestBaseLocation(): string | undefined {
  const location = (
    globalThis as {
      location?: unknown;
    }
  ).location;
  if (location !== undefined && location !== null) return String(location);
  return undefined;
}
function _normalizeRequestUrl(input: string, allowCredentials = false): string {
  let url: URL;
  try {
    url = new URL(input);
  } catch (_) {
    const base = _requestBaseLocation();
    if (base === undefined || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(input)) {
      throw new TypeError(`Invalid URL: ${input}`);
    }
    try {
      url = new URL(input, base);
    } catch {
      throw new TypeError(`Invalid URL: ${input}`);
    }
  }
  if (!allowCredentials && (url.username !== '' || url.password !== '')) {
    throw new TypeError('Request URL cannot include credentials');
  }
  return url.href;
}
function _validateRequestEnum(value: unknown, name: string, allowed: readonly string[]): string {
  const stringValue = String(value);
  if (!allowed.includes(stringValue)) {
    throw new TypeError(`Invalid RequestInit ${name}: ${stringValue}`);
  }
  return stringValue;
}
function _normalizeRequestReferrer(value: unknown): string {
  const referrer = String(value);
  if (referrer === '' || referrer === 'about:client') return referrer;
  try {
    return new URL(referrer).href;
  } catch {
    const base = _requestBaseLocation();
    if (base !== undefined && !/^[A-Za-z][A-Za-z0-9+.-]*:/.test(referrer)) {
      try {
        return new URL(referrer, base).href;
      } catch {}
    }
    throw new TypeError(`Invalid RequestInit referrer: ${referrer}`);
  }
}
interface NormalizedRequestMetadata {
  referrer?: string;
  referrerPolicy?: string;
  mode?: string;
  credentials?: string;
  cache?: string;
  redirect?: string;
  integrity?: string;
}
function _validateRequestInit(
  init: RequestInit | any | undefined,
  method: string,
  inheritedMode: string,
): NormalizedRequestMetadata {
  const out: NormalizedRequestMetadata = {};
  if (!init) return out;
  if ('window' in init && init.window !== undefined && init.window !== null) {
    throw new TypeError('RequestInit window must be null');
  }
  if ('referrer' in init && init.referrer !== undefined) {
    out.referrer = _normalizeRequestReferrer(init.referrer);
  }
  const mode =
    'mode' in init && init.mode !== undefined
      ? _validateRequestEnum(init.mode, 'mode', ['same-origin', 'no-cors', 'cors', 'navigate'])
      : undefined;
  if (mode === 'navigate') {
    throw new TypeError('RequestInit mode cannot be navigate');
  }
  if (mode !== undefined) out.mode = mode;
  if ('referrerPolicy' in init && init.referrerPolicy !== undefined) {
    out.referrerPolicy = _validateRequestEnum(init.referrerPolicy, 'referrerPolicy', [
      '',
      'no-referrer',
      'no-referrer-when-downgrade',
      'same-origin',
      'origin',
      'strict-origin',
      'origin-when-cross-origin',
      'strict-origin-when-cross-origin',
      'unsafe-url',
    ]);
  }
  if ('credentials' in init && init.credentials !== undefined) {
    out.credentials = _validateRequestEnum(init.credentials, 'credentials', [
      'omit',
      'same-origin',
      'include',
    ]);
  }
  const cache =
    'cache' in init && init.cache !== undefined
      ? _validateRequestEnum(init.cache, 'cache', [
          'default',
          'no-store',
          'reload',
          'no-cache',
          'force-cache',
          'only-if-cached',
        ])
      : undefined;
  if (cache !== undefined) out.cache = cache;
  if ('redirect' in init && init.redirect !== undefined) {
    out.redirect = _validateRequestEnum(init.redirect, 'redirect', ['follow', 'error', 'manual']);
  }
  if ('integrity' in init && init.integrity !== undefined) {
    out.integrity = String(init.integrity);
  }
  if ('priority' in init && init.priority !== undefined) {
    _validateRequestEnum(init.priority, 'priority', ['high', 'low', 'auto']);
  }
  const effectiveMode = mode ?? inheritedMode;
  if (effectiveMode === 'no-cors' && !/^(GET|HEAD|POST)$/i.test(method)) {
    throw new TypeError('RequestInit mode no-cors requires a simple method');
  }
  if (cache === 'only-if-cached' && effectiveMode !== 'same-origin') {
    throw new TypeError('RequestInit cache only-if-cached requires mode same-origin');
  }
  return out;
}
function _validateResponseStatus(status: number): void {
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new RangeError(`Response status must be an integer from 200 to 599`);
  }
}
function _validateResponseStatusText(statusText: string): void {
  for (let i = 0; i < statusText.length; i++) {
    const code = statusText.charCodeAt(i);
    if ((code < 32 && code !== 9) || code > 255) {
      throw new TypeError('Response statusText contains invalid characters');
    }
  }
}
function _isNullBodyStatus(status: number): boolean {
  return isBodylessStatus(status);
}
function _readableByteStreamFromIterable(source: AsyncIterable<Uint8Array>): ReadableStream {
  const iterator = source[Symbol.asyncIterator]();
  return new ReadableStream({
    type: 'bytes',
    async pull(controller: any) {
      while (true) {
        const next = await iterator.next();
        if (next.done) {
          controller.close();
          return;
        }
        const chunk =
          next.value instanceof Uint8Array
            ? new Uint8Array(next.value)
            : new Uint8Array(next.value);
        if (chunk.byteLength === 0) {
          continue;
        }
        controller.enqueue(chunk);
        return;
      }
    },
    async cancel(reason: unknown) {
      if (typeof iterator.return === 'function') await iterator.return(reason);
    },
  } as any);
}
function _emptyTextStream(): ReadableStream {
  return new ReadableStream({
    start(controller: ReadableStreamDefaultController<string>) {
      controller.close();
    },
  });
}
function _textStreamFromByteStream(source: ReadableStream): ReadableStream {
  const iterator = source[Symbol.asyncIterator]();
  const decoder = new TextDecoder();
  return new ReadableStream({
    async pull(controller: ReadableStreamDefaultController<string>) {
      while (true) {
        const next = await iterator.next();
        if (next.done) {
          const final = decoder.decode();
          if (final.length > 0) controller.enqueue(final);
          controller.close();
          return;
        }
        const chunk = next.value;
        if (!(chunk instanceof Uint8Array)) {
          throw new TypeError('Body textStream chunks must be Uint8Array');
        }
        const text = decoder.decode(chunk, { stream: true });
        if (text.length > 0) {
          controller.enqueue(text);
          return;
        }
      }
    },
    async cancel(reason: unknown) {
      if (typeof iterator.return === 'function') await iterator.return(reason);
    },
  });
}
/**
 * Convert a body init value to Uint8Array.
 * Accepts: string, ArrayBuffer, Uint8Array.
 */
function _toBytes(body: Exclude<BodyInit, null>): Uint8Array {
  if (body instanceof URLSearchParams) return encodeUtf8(String(body));
  if (body instanceof ArrayBuffer) return asByteView(body);
  if (ArrayBuffer.isView(body)) return copyBytes(body);
  return encodeUtf8(String(body));
}
function _isBufferSourceBody(body: unknown): boolean {
  return body instanceof ArrayBuffer || ArrayBuffer.isView(body);
}
function _isReadableStreamBody(body: unknown): body is ReadableStream {
  return typeof ReadableStream !== 'undefined' && body instanceof ReadableStream;
}
function _nonThenableBytes<T extends object>(value: T): T {
  Object.defineProperty(value, 'then', {
    value: undefined,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return value;
}

// ---------------------------------------------------------------------------
// Shared Request/Response body-mixin helpers
// ---------------------------------------------------------------------------
/**
 * Normalize a `BodyInit` value for `Request` or `Response` constructors,
 * applying Fetch default `Content-Type` headers when none is set.
 */
function _initMessageBody(
  body: unknown,
  headers: Headers,
  keepBytesDirect: boolean,
  validateStream: boolean,
): AsyncIterable<Uint8Array> | Uint8Array {
  if (body instanceof FormData) {
    const fd = body;
    const boundary = _createMultipartBoundary();
    if (!headers.has('content-type')) {
      headers.set('content-type', `multipart/form-data; boundary=${boundary}`);
    }
    return {
      [Symbol.asyncIterator]: async function* formDataBodyGenerator() {
        const { body: bytes } = await _serializeFormData(fd, boundary);
        yield bytes;
      },
    };
  }
  if (body instanceof URLSearchParams) {
    if (!headers.has('content-type')) {
      headers.set('content-type', 'application/x-www-form-urlencoded;charset=UTF-8');
    }
    const bytes = _toBytes(body);
    return keepBytesDirect ? bytes : bytesIterable(bytes);
  }
  if (body instanceof Blob) {
    if (body.type !== '' && !headers.has('content-type')) {
      headers.set('content-type', body.type);
    }
    return body.stream() as unknown as AsyncIterable<Uint8Array>;
  }
  if (
    typeof (body as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function' ||
    _isReadableStreamBody(body)
  ) {
    if (
      validateStream &&
      _isReadableStreamBody(body) &&
      (body.locked || isReadableStreamDisturbed(body))
    ) {
      throw new TypeError('Response body stream is disturbed or locked');
    }
    return body as unknown as AsyncIterable<Uint8Array>;
  }
  if (!_isBufferSourceBody(body) && !headers.has('content-type')) {
    headers.set('content-type', 'text/plain;charset=UTF-8');
  }
  const bytes = _toBytes(body as Exclude<BodyInit, null>);
  return keepBytesDirect ? bytes : bytesIterable(bytes);
}

/** Shared `formData()` implementation for both `Request` and `Response`. */
async function _consumeFormData(
  headers: Headers,
  hadBody: boolean,
  consumeBody: () => Promise<Uint8Array>,
): Promise<FormData> {
  const type = _contentTypeEssence(headers);
  if (type === 'application/x-www-form-urlencoded') {
    return _formDataFromUrlEncoded(decodeUtf8(await consumeBody(), false, false));
  }
  if (type === 'multipart/form-data') {
    const boundary = _contentTypeParameter(headers, 'boundary');
    if (boundary === null) throw new TypeError('formData(): missing multipart boundary');
    return _formDataFromMultipart(await consumeBody(), boundary, hadBody);
  }
  await consumeBody();
  throw new TypeError(`formData(): unsupported content-type: ${type || '<none>'}`);
}

/** Copy consumed bytes into a non-thenable `ArrayBuffer`. */
async function _consumeArrayBuffer(consumeBody: () => Promise<Uint8Array>): Promise<ArrayBuffer> {
  const bytes = await consumeBody();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return _nonThenableBytes(copy.buffer);
}

/** Consume body bytes into a `Blob` typed from the `content-type` header. */
async function _consumeBlob(
  headers: Headers,
  consumeArrayBuffer: () => Promise<ArrayBuffer>,
): Promise<Blob> {
  const buf = await consumeArrayBuffer();
  const type = headers.get('content-type') || '';
  return new Blob([buf], { type });
}
// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------
/**
 * Fetch API-compatible Request class.
 *
 * Spec-style constructor: new Request(url, init?)
 *   url  — URL string or another Request
 *   init — { method?, headers?, body? }
 *
 * Wire-parse constructor (internal): new Request(INTERNAL, { method, url, version, headers, body })
 *
 * ```ts no_run
 * const req = new Request('https://example.com/api', {
 *   method: 'POST',
 *   body: JSON.stringify({ ok: true }),
 * });
 * ```
 */
export class Request {
  #bodyUsed: boolean;
  #method: string;
  #url: string;
  #version: string;
  #wirePath: string | null = null;
  #headers: Headers;
  // Null on server (INTERNAL) requests, where it would just duplicate #headers;
  // reads fall back to #headers. The spec path keeps an eager pre-guard copy.
  #unsafeHeaders: Headers | null = null;
  #rawBody: AsyncIterable<Uint8Array> | null;
  #bodyStream: ReadableStream | null = null;
  #inTrailers: Promise<Headers> | null = null;
  #outTrailers: OutTrailers | null = null;
  /**
   * Private property `#blobUrlObject` used by `Request`.
   *
   * This captures the Blob resolved from a `blob:` request URL at construction
   * time so fetch can still use a Request after the object URL is revoked.
   *
   * @internal
   */
  #blobUrlObject: Blob | null = null;
  /**
   * Private property `#keepalive` used by `Request`.
   *
   * Tracks Fetch `Request.keepalive` metadata for constructed requests.
   *
   * @internal
   */
  #keepalive: boolean = false;
  #referrer: string = 'about:client';
  #referrerPolicy: string = '';
  #mode: string = 'cors';
  #credentials: string = 'same-origin';
  #cache: string = 'default';
  #redirect: string = 'follow';
  #integrity: string = '';
  // Lazily created: server-constructed requests never carry an abort source, so
  // the synthetic never-aborted signal is only materialized if `.signal` is read.
  #signal: AbortSignal | null = null;
  /**
   * Create a Request from a URL string, another Request, or the internal parser
   * sentinel.
   *
   * Body values may be strings, bytes, ArrayBuffers, FormData, async iterables,
   * ReadableStreams, or null. GET and HEAD requests reject non-null bodies.
   * Reading the body later marks it used; cloning is only allowed before
   * disturbance.
   *
   * ```ts no_run
   * const req = new Request('https://example.com/submit', { method: 'POST', body: 'hello' });
   * ```
   */
  constructor(input: string | Request | symbol, init?: RequestInit | any) {
    this.#bodyUsed = false;
    if (input === INTERNAL) {
      this.#method = init.method;
      this.#url = init.url;
      this.#wirePath = typeof init.path === 'string' ? init.path : null;
      this.#version = init.version;
      this.#headers = init.headers;
      // Left null: on the server path #unsafeHeaders would just mirror #headers
      // (trusted, unguarded wire headers). _getUnsafeHeader falls back to it.
      this.#unsafeHeaders = null;
      this.#rawBody = init.body === _emptyBody ? null : init.body;
      this.#inTrailers = init.inTrailers ?? null;
      this.#blobUrlObject = init.blobUrlObject ?? null;
      this.#keepalive = Boolean(init.keepalive);
      if (init.referrer !== undefined) this.#referrer = init.referrer;
      if (init.referrerPolicy !== undefined) this.#referrerPolicy = init.referrerPolicy;
      if (init.mode !== undefined) this.#mode = init.mode;
      if (init.credentials !== undefined) this.#credentials = init.credentials;
      if (init.cache !== undefined) this.#cache = init.cache;
      if (init.redirect !== undefined) this.#redirect = init.redirect;
      if (init.integrity !== undefined) this.#integrity = init.integrity;
      this.#signal = init.signal instanceof AbortSignal ? init.signal : null;
      return;
    }
    // Spec-style construction.
    const inputRequest = input instanceof Request ? input : null;
    this.#url = inputRequest !== null ? inputRequest.#url : _normalizeRequestUrl(String(input));
    this.#blobUrlObject =
      inputRequest !== null ? inputRequest.#blobUrlObject : _resolveObjectURL(this.#url);
    const rawMethod =
      init && 'method' in init && init.method !== undefined
        ? String(init.method)
        : inputRequest !== null
          ? inputRequest.#method
          : 'GET';
    this.#method = _normalizeRequestMethod(rawMethod);
    const inheritedMode =
      inputRequest !== null
        ? inputRequest.#mode === 'navigate'
          ? 'same-origin'
          : inputRequest.#mode
        : 'cors';
    const normalized = _validateRequestInit(init, this.#method, inheritedMode);
    this.#referrer =
      normalized.referrer ?? (inputRequest !== null ? inputRequest.#referrer : 'about:client');
    this.#referrerPolicy =
      normalized.referrerPolicy ?? (inputRequest !== null ? inputRequest.#referrerPolicy : '');
    this.#mode = normalized.mode ?? inheritedMode;
    this.#credentials =
      normalized.credentials ?? (inputRequest !== null ? inputRequest.#credentials : 'same-origin');
    this.#cache = normalized.cache ?? (inputRequest !== null ? inputRequest.#cache : 'default');
    this.#redirect =
      normalized.redirect ?? (inputRequest !== null ? inputRequest.#redirect : 'follow');
    this.#integrity =
      normalized.integrity ?? (inputRequest !== null ? inputRequest.#integrity : '');
    const initialHeaders =
      init && init.headers
        ? new Headers(init.headers)
        : inputRequest !== null
          ? new Headers(inputRequest.#headers)
          : new Headers();
    this.#unsafeHeaders = new Headers(initialHeaders);
    this.#headers = initialHeaders;
    this.#headers._setGuard(this.#mode === 'no-cors' ? 'request-no-cors' : 'request');
    this.#version = '';
    this.#outTrailers = init && init.trailers != null ? init.trailers : null;
    this.#keepalive =
      init && 'keepalive' in init
        ? Boolean(init.keepalive)
        : inputRequest !== null
          ? inputRequest.#keepalive
          : false;
    this.#signal =
      init && init.signal instanceof AbortSignal
        ? init.signal
        : inputRequest !== null
          ? inputRequest.#signal
          : null;
    const initHasBody = init && init.body != null;
    const initBodyIsStream = initHasBody && _isReadableStreamBody(init.body);
    const inheritedBody = inputRequest !== null && inputRequest.#rawBody !== null;
    if (init && init.duplex !== undefined && init.duplex !== 'half') {
      throw new TypeError('Request duplex must be "half"');
    }
    if (initBodyIsStream) {
      if (!init || init.duplex !== 'half')
        throw new TypeError('Request with ReadableStream body requires duplex: "half"');
      if (this.#keepalive)
        throw new TypeError('Request with keepalive cannot have a ReadableStream body');
      if (init.body.locked || isReadableStreamDisturbed(init.body)) {
        throw new TypeError('Request body stream is disturbed or locked');
      }
    }
    if ((this.#method === 'GET' || this.#method === 'HEAD') && (initHasBody || inheritedBody)) {
      throw new TypeError(`Request with ${this.#method} method cannot have a body`);
    }
    if (initHasBody) {
      this.#rawBody = _initMessageBody(
        init.body,
        this.#headers,
        false,
        false,
      ) as AsyncIterable<Uint8Array>;
      if (inputRequest !== null && inheritedBody) inputRequest.#bodyUsed = true;
    } else if (inputRequest !== null && inheritedBody) {
      if (inputRequest.bodyUsed)
        throw new TypeError('Cannot construct a Request from a disturbed Request');
      const inputBody = inputRequest.body;
      if (inputBody !== null && inputBody.locked)
        throw new TypeError('Cannot construct a Request from a locked Request body');
      inputRequest.#bodyUsed = true;
      if (inputRequest.#rawBody instanceof ReadableStream) {
        const [, body] = inputRequest.#rawBody.tee();
        this.#rawBody = body;
      } else {
        this.#rawBody = inputRequest.#rawBody;
      }
    } else {
      this.#rawBody = null;
    }
  }
  /** Incoming trailer headers, resolving after a chunked body is fully consumed.
   *
   * For constructed outbound requests with trailer metadata, this resolves that
   * metadata immediately. Otherwise it resolves to an empty `Headers` object.
   *
   * ```ts no_run
   * const trailers = await req.trailers;
   * ```
   */
  get trailers(): Promise<Headers> {
    if (this.#inTrailers !== null) return this.#inTrailers;
    if (this.#outTrailers instanceof Headers) return Promise.resolve(this.#outTrailers);
    if (typeof this.#outTrailers === 'function')
      return Promise.resolve(this.#outTrailers() as Headers | Promise<Headers>);
    return Promise.resolve(new Headers());
  }
  _hasOutTrailers(): boolean {
    return this.#outTrailers !== null;
  }
  _getRawOutTrailers(): OutTrailers | null {
    return this.#outTrailers;
  }
  /**
   * Captured Blob for a `blob:` URL request, if construction resolved one.
   *
   * Fetch uses this to preserve the Blob reference even if the object URL is
   * revoked after `new Request(url)` but before `fetch(request)`.
   *
   * ```ts no_run
   * const blob = req._getBlobURLObject();
   * ```
   *
   * @internal
   */
  _getBlobURLObject(): Blob | null {
    return this.#blobUrlObject;
  }
  /**
   * Mark this request body as consumed by fetch's request-body extraction.
   *
   * Fetch consumes a non-empty `Request` body synchronously when a request is
   * passed to `fetch()`, even before network I/O completes.
   *
   * @internal
   */
  _markBodyUsed(): void {
    if (this.#rawBody !== null) this.#bodyUsed = true;
  }
  /**
   * Append a transport-generated header after public request-header guards run.
   *
   * This is for fetch internals such as computed `Referer` metadata. User
   * supplied headers must go through the normal guarded `headers` object.
   *
   * @internal
   */
  _appendTrustedHeader(name: string, value: string): void {
    const normalizedName = _normalizeHeaderName(name);
    const normalizedValue = _normalizeHeaderValue(value);
    this.#headers._appendTrusted(normalizedName, normalizedValue);
    // When null, #unsafeHeaders mirrors #headers (server path) — the append
    // above is already visible through the _getUnsafeHeader fallback.
    this.#unsafeHeaders?._appendTrusted(normalizedName, normalizedValue);
  }
  /**
   * Give a server-side request its lifetime signal. Server drivers call this
   * before the handler runs, so `request.signal` aborts when the client
   * abandons the request or the server force-closes it.
   *
   * @internal
   */
  _attachSignal(signal: AbortSignal): void {
    this.#signal = signal;
  }
  /** @internal Return an original constructor header hidden by public request guards. */
  _getUnsafeHeader(name: string): string | null {
    return (this.#unsafeHeaders ?? this.#headers).get(name);
  }
  /** The full URL string.
   *
   * Parsed server requests are made absolute from `Host` when possible.
   *
   * ```ts no_run
   * console.log(req.url);
   * ```
   */
  get url() {
    return this.#url;
  }
  /** HTTP method.
   *
   * Common Fetch methods are normalized to uppercase during construction.
   *
   * ```ts no_run
   * if (req.method === 'POST') console.log('has body');
   * ```
   */
  get method() {
    return this.#method;
  }
  /** Mutable request headers.
   *
   * ```ts no_run
   * req.headers.set('authorization', 'Bearer token');
   * ```
   */
  get headers() {
    return this.#headers;
  }
  /** Request destination.
   *
   * Fino does not currently attach requests to browser fetch destinations, so
   * constructed and parsed requests expose the Fetch default empty string.
   *
   * ```ts no_run
   * console.log(req.destination);
   * ```
   */
  get destination() {
    this.#method;
    return '';
  }
  /** Referrer URL metadata.
   *
   * Requests default to `about:client`, matching Fetch's client referrer
   * sentinel. Network requests may still suppress or derive the actual
   * `Referer` header from fetch options.
   *
   * ```ts no_run
   * console.log(req.referrer);
   * ```
   */
  get referrer() {
    return this.#referrer;
  }
  /** Referrer policy metadata.
   *
   * Reflects the `referrerPolicy` member passed to the Request constructor,
   * defaulting to the empty string.
   *
   * ```ts no_run
   * console.log(req.referrerPolicy || 'default policy');
   * ```
   */
  get referrerPolicy() {
    return this.#referrerPolicy;
  }
  /** Fetch mode metadata.
   *
   * Reflects the `mode` member passed to the Request constructor, defaulting to
   * `cors`.
   *
   * ```ts no_run
   * console.log(req.mode);
   * ```
   */
  get mode() {
    return this.#mode;
  }
  /** Credential mode metadata.
   *
   * Reflects the `credentials` member passed to the Request constructor,
   * defaulting to `same-origin`. Fino does not maintain a browser cookie jar
   * for this value.
   *
   * ```ts no_run
   * console.log(req.credentials);
   * ```
   */
  get credentials() {
    return this.#credentials;
  }
  /** Cache mode metadata.
   *
   * Reflects the `cache` member passed to the Request constructor, defaulting
   * to `default`. Fino does not maintain a browser HTTP cache.
   *
   * ```ts no_run
   * console.log(req.cache);
   * ```
   */
  get cache() {
    return this.#cache;
  }
  /** Keepalive request metadata.
   *
   * The value reflects the `keepalive` member passed to the Request
   * constructor, defaulting to `false`. Fino records the metadata for
   * compatibility but does not keep process-lifetime browser beacons alive.
   *
   * ```ts no_run
   * console.log(req.keepalive);
   * ```
   */
  get keepalive() {
    return this.#keepalive;
  }
  /** Redirect mode metadata.
   *
   * Reflects the `redirect` member passed to the Request constructor,
   * defaulting to `follow`.
   *
   * ```ts no_run
   * console.log(req.redirect);
   * ```
   */
  get redirect() {
    return this.#redirect;
  }
  /** Subresource integrity metadata.
   *
   * Reflects the `integrity` member passed to the Request constructor,
   * defaulting to the empty string.
   *
   * ```ts no_run
   * console.log(req.integrity);
   * ```
   */
  get integrity() {
    return this.#integrity;
  }
  /** Reload navigation flag.
   *
   * Fino has no browser navigation context, so requests always expose `false`.
   *
   * ```ts no_run
   * console.log(req.isReloadNavigation);
   * ```
   */
  get isReloadNavigation() {
    this.#method;
    return false;
  }
  /** History navigation flag.
   *
   * Fino has no browser navigation context, so requests always expose `false`.
   *
   * ```ts no_run
   * console.log(req.isHistoryNavigation);
   * ```
   */
  get isHistoryNavigation() {
    this.#method;
    return false;
  }
  /** AbortSignal associated with this request. */
  get signal() {
    if (this.#signal === null) this.#signal = new AbortController().signal;
    return this.#signal;
  }
  /** Streaming request duplex mode.
   *
   * Fetch currently defines `half` as the exposed duplex value for requests.
   *
   * ```ts no_run
   * console.log(req.duplex);
   * ```
   */
  get duplex() {
    this.#method;
    return 'half';
  }
  /**
   * The body as a ReadableStream, or null if no body.
   * Returns the same stream on repeated access (spec: [SameObject]).
   *
   * Accessing the stream does not consume it immediately, but locking or
   * reading it makes `bodyUsed` true.
   *
   * ```ts no_run
   * if (req.body !== null) for await (const chunk of req.body) console.log(chunk);
   * ```
   */
  get body(): ReadableStream | null {
    if (this.#rawBody === null) return null;
    if (this.#rawBody instanceof ReadableStream) return (this.#bodyStream ??= this.#rawBody);
    return (this.#bodyStream ??= ReadableStream.from(this.#rawBody));
  }
  /** True if the body has been read from or canceled.
   *
   * ```ts no_run
   * if (!req.bodyUsed) console.log(await req.text());
   * ```
   */
  get bodyUsed() {
    const stream =
      this.#bodyStream ?? (this.#rawBody instanceof ReadableStream ? this.#rawBody : null);
    return this.#bodyUsed || (stream !== null && isReadableStreamDisturbed(stream));
  }
  /** HTTP version string, a Fino extension for parsed wire requests.
   *
   * Constructed requests use an empty string until serialized.
   *
   * ```ts no_run
   * console.log(req.version || 'not parsed from wire');
   * ```
   */
  get version() {
    return this.#version;
  }
  /**
   * Return the already-parsed wire path when a protocol driver supplied one.
   *
   * @internal
   */
  _trustedPath(): string | null {
    return this.#wirePath;
  }
  /** True if the request has a body.
   *
   * ```ts no_run
   * if (req.hasBody) await req.bytes();
   * ```
   */
  get hasBody() {
    return this.#rawBody !== null;
  }
  async #consumeBody() {
    if (this.#bodyUsed) throw new TypeError('body already consumed');
    if (this.#rawBody === null) return new Uint8Array(0);
    this.#bodyUsed = true;
    const source: AsyncIterable<Uint8Array> =
      (this.#bodyStream as AsyncIterable<Uint8Array> | null) ?? this.#rawBody;
    return _nonThenableBytes(await collectBytes(source));
  }
  /** Consume body and return as a UTF-8 string.
   *
   * Throws `TypeError` if the body has already been consumed.
   *
   * ```ts no_run
   * const text = await req.text();
   * ```
   */
  async text() {
    return decodeUtf8(await this.#consumeBody());
  }
  /** Consume body as a ReadableStream of UTF-8 string chunks.
   *
   * The body is marked used immediately. A null body returns a fresh empty
   * stream each time and does not disturb the request. `Content-Type` charset
   * parameters are ignored; bytes are always decoded as UTF-8.
   *
   * ```ts no_run
   * for await (const chunk of req.textStream()) console.log(chunk);
   * ```
   */
  textStream(): ReadableStream {
    if (this.#rawBody === null) return _emptyTextStream();
    if (this.bodyUsed) throw new TypeError('body already consumed');
    const body = this.body;
    if (body === null) return _emptyTextStream();
    if (body.locked) throw new TypeError('body stream is locked');
    this.#bodyUsed = true;
    return _textStreamFromByteStream(body);
  }
  /** Consume body and parse as JSON.
   *
   * Throws `TypeError` if consumed already and propagates `JSON.parse` errors.
   *
   * ```ts no_run
   * const data = await req.json();
   * ```
   */
  async json() {
    return JSON.parse(await this.text());
  }
  /** Consume body and return as a copied ArrayBuffer.
   *
   * ```ts no_run
   * const buffer = await req.arrayBuffer();
   * ```
   */
  async arrayBuffer() {
    return _consumeArrayBuffer(() => this.#consumeBody());
  }
  /** Consume body and return as Uint8Array.
   *
   * ```ts no_run
   * const bytes = await req.bytes();
   * ```
   */
  async bytes() {
    return this.#consumeBody();
  }
  /** Consume body and return as a Blob.
   *
   * The Blob type is taken from the `content-type` header when present.
   *
   * ```ts no_run
   * const blob = await req.blob();
   * ```
   */
  async blob() {
    return _consumeBlob(this.#headers, () => this.arrayBuffer());
  }
  /** Consume an `application/x-www-form-urlencoded` or `multipart/form-data` body as FormData.
   *
   * Multipart parsing supports standard form-data parts with names, optional
   * filenames, and part content types.
   *
   * ```ts no_run
   * const form = await req.formData();
   * ```
   */
  async formData() {
    return _consumeFormData(this.#headers, this.#rawBody !== null, () => this.#consumeBody());
  }
  /** Create an independent copy of this request.
   *
   * Throws if the body has already been consumed or locked. Streaming bodies are
   * teed so both copies can be read independently.
   *
   * ```ts no_run
   * const clone = req.clone();
   * ```
   */
  clone(): Request {
    if (this.bodyUsed) throw new TypeError('Cannot clone a disturbed Request');
    if (this.body !== null && this.body.locked)
      throw new TypeError('Cannot clone a locked Request body');
    if (this.#rawBody === null) {
      return new Request(INTERNAL, {
        method: this.#method,
        url: this.#url,
        path: this.#wirePath ?? undefined,
        version: this.#version,
        headers: this.#headers._cloneWithGuard(),
        body: _emptyBody,
        blobUrlObject: this.#blobUrlObject,
        keepalive: this.#keepalive,
        referrer: this.#referrer,
        referrerPolicy: this.#referrerPolicy,
        mode: this.#mode,
        credentials: this.#credentials,
        cache: this.#cache,
        redirect: this.#redirect,
        integrity: this.#integrity,
        signal: this.#signal,
      });
    }
    const stream =
      this.#bodyStream ??
      (this.#rawBody instanceof ReadableStream
        ? this.#rawBody
        : ReadableStream.from(this.#rawBody));
    const [a, b] = stream.tee();
    this.#bodyStream = a;
    this.#rawBody = a as any;
    const cloned = new Request(INTERNAL, {
      method: this.#method,
      url: this.#url,
      path: this.#wirePath ?? undefined,
      version: this.#version,
      headers: this.#headers._cloneWithGuard(),
      body: b,
      blobUrlObject: this.#blobUrlObject,
      keepalive: this.#keepalive,
      referrer: this.#referrer,
      referrerPolicy: this.#referrerPolicy,
      mode: this.#mode,
      credentials: this.#credentials,
      cache: this.#cache,
      redirect: this.#redirect,
      integrity: this.#integrity,
      signal: this.#signal,
    });
    return cloned;
  }
  /**
   * Parse an HTTP/1.x request from an async iterable of byte chunks
   * (e.g. a TCP connection).
   *
   * Throws on malformed headers, invalid framing, or stream EOF before the
   * header terminator.
   *
   * ```ts no_run
   * const req = await Request.from(reader);
   * ```
   */
  static from(source: AsyncByteSource) {
    if (_parseRequestHook === null) throw new Error('HTTP/1 wire parser not initialized');
    return _parseRequestHook(source);
  }
}
// ---------------------------------------------------------------------------
// Response
// ---------------------------------------------------------------------------
/**
 * Fetch API-compatible Response class.
 *
 * Spec-style constructor: new Response(body?, init?)
 *   body — string | ArrayBuffer | Uint8Array | null
 *   init — { status?, statusText?, headers? }
 *
 * Wire-parse constructor (internal): new Response(INTERNAL, { version, status, statusText, headers, body })
 *
 * Static factories: Response.json(), Response.redirect(), Response.error()
 *
 * ```ts no_run
 * const res = new Response('hello', { status: 200, headers: { 'content-type': 'text/plain' } });
 * ```
 */
export class Response {
  #bodyUsed: boolean;
  #url: string;
  #type: string;
  #redirected: boolean;
  #version: string;
  #status: number;
  #statusText: string;
  #headers: Headers;
  #rawBody: AsyncIterable<Uint8Array> | Uint8Array | null;
  #bodyStream: ReadableStream | null = null;
  #inTrailers: Promise<Headers> | null = null;
  #outTrailers: OutTrailers | null = null;
  /**
   * Create a response from body data and optional status, headers, and trailers.
   *
   * Status defaults to 200 and statusText defaults to the empty string. Body
   * reads are single-use unless the response is cloned before consumption.
   *
   * ```ts no_run
   * const res = new Response(JSON.stringify({ ok: true }), { status: 201 });
   * ```
   */
  constructor(body: BodyInit | symbol, init?: ResponseInit | any) {
    this.#bodyUsed = false;
    this.#url = '';
    this.#type = 'default';
    this.#redirected = false;
    if (body === INTERNAL) {
      this.#version = init.version;
      this.#status = init.status;
      this.#statusText = init.statusText;
      this.#headers = init.headers;
      this.#rawBody = init.body === _emptyBody ? null : init.body;
      this.#outTrailers = init.outTrailers ?? null;
      this.#inTrailers = init.inTrailers ?? null;
      if (init.type !== undefined) this.#type = init.type;
      if (init.url !== undefined) this.#url = init.url;
      if (init.redirected !== undefined) this.#redirected = init.redirected;
      return;
    }
    // Spec-style construction.
    this.#version = '';
    this.#status = init && init.status != null ? Number(init.status) : 200;
    this.#statusText = init && init.statusText != null ? String(init.statusText) : '';
    _validateResponseStatus(this.#status);
    _validateResponseStatusText(this.#statusText);
    this.#headers = init && init.headers ? new Headers(init.headers) : new Headers();
    this.#headers._setGuard('response');
    this.#outTrailers = init && init.trailers != null ? init.trailers : null;
    if (body != null && _isNullBodyStatus(this.#status)) {
      throw new TypeError(`Response with status ${this.#status} cannot have a body`);
    }
    this.#rawBody = body != null ? _initMessageBody(body, this.#headers, true, true) : null;
  }
  /** True if status is in the 200-299 range.
   *
   * ```ts no_run
   * if (res.ok) console.log(await res.text());
   * ```
   */
  get ok() {
    return this.#status >= 200 && this.#status < 300;
  }
  /** HTTP status code.
   *
   * ```ts no_run
   * console.log(res.status);
   * ```
   */
  get status() {
    return this.#status;
  }
  /** HTTP reason phrase.
   *
   * May be empty for constructed responses.
   *
   * ```ts no_run
   * console.log(res.statusText);
   * ```
   */
  get statusText() {
    return this.#statusText;
  }
  /** Mutable response headers.
   *
   * ```ts no_run
   * res.headers.set('content-type', 'application/json');
   * ```
   */
  get headers() {
    return this.#headers;
  }
  /**
   * The body as a ReadableStream, or null if no body.
   * Returns the same stream on repeated access (spec: [SameObject]).
   *
   * ```ts no_run
   * if (res.body !== null) for await (const chunk of res.body) console.log(chunk);
   * ```
   */
  get body(): ReadableStream | null {
    if (this.#rawBody === null) return null;
    if (this.#rawBody instanceof ReadableStream) return (this.#bodyStream ??= this.#rawBody);
    if (this.#rawBody instanceof Uint8Array) {
      return (this.#bodyStream ??= _readableByteStreamFromIterable(bytesIterable(this.#rawBody)));
    }
    return (this.#bodyStream ??= _readableByteStreamFromIterable(this.#rawBody));
  }
  /** True if the body has been read from or canceled.
   *
   * ```ts no_run
   * if (!res.bodyUsed) console.log(await res.text());
   * ```
   */
  get bodyUsed() {
    const stream =
      this.#bodyStream ?? (this.#rawBody instanceof ReadableStream ? this.#rawBody : null);
    return this.#bodyUsed || (stream !== null && isReadableStreamDisturbed(stream));
  }
  /** Final URL, empty for constructed responses and set by fetch clients.
   *
   * ```ts no_run
   * console.log(res.url);
   * ```
   */
  get url() {
    return this.#url;
  }
  /** Response type, currently `"default"` or `"error"`.
   *
   * ```ts no_run
   * if (res.type === 'error') console.log('network error response');
   * ```
   */
  get type() {
    return this.#type;
  }
  /** True if the response is the result of a redirect.
   *
   * ```ts no_run
   * console.log(res.redirected);
   * ```
   */
  get redirected() {
    return this.#redirected;
  }
  /** HTTP version string, a Fino extension for parsed wire responses.
   *
   * ```ts no_run
   * console.log(res.version || 'constructed response');
   * ```
   */
  get version() {
    return this.#version;
  }
  /** Incoming trailer headers, resolving after a chunked body is fully consumed.
   *
   * Constructed responses with outbound trailers resolve those trailers
   * immediately. Responses without trailers resolve an empty `Headers`.
   *
   * ```ts no_run
   * const trailers = await res.trailers;
   * ```
   */
  get trailers(): Promise<Headers> {
    if (this.#inTrailers !== null) return this.#inTrailers;
    if (this.#outTrailers instanceof Headers) return Promise.resolve(this.#outTrailers);
    if (typeof this.#outTrailers === 'function')
      return Promise.resolve((this.#outTrailers as () => Headers | Promise<Headers>)());
    return Promise.resolve(new Headers());
  }
  _hasOutTrailers(): boolean {
    return this.#outTrailers !== null;
  }
  _getRawOutTrailers(): OutTrailers | null {
    return this.#outTrailers;
  }
  async _getOutTrailers(): Promise<Headers> {
    if (this.#outTrailers instanceof Headers) return this.#outTrailers;
    if (typeof this.#outTrailers === 'function')
      return (this.#outTrailers as () => Headers | Promise<Headers>)();
    return new Headers();
  }
  /**
   * @internal — serve.ts fast path: returns the raw Uint8Array if the body
   * is a pre-buffered byte payload, without allocating a ReadableStream wrapper.
   * Marks bodyUsed = true. Returns null when the body is null or a streaming
   * async iterable.
   *
   * @example
   * ```ts no_run
   * const includePrivateExample = {
   *   _extractBytes() {
   *     return '_extractBytes';
   *   },
   * };
   * includePrivateExample._extractBytes();
   * ```
   */
  _extractBytes(): Uint8Array | null {
    if (this.#rawBody instanceof Uint8Array) {
      this.#bodyUsed = true;
      return this.#rawBody;
    }
    return null;
  }
  async #consumeBody() {
    if (this.#bodyUsed) throw new TypeError('body already consumed');
    if (this.#rawBody === null) return _nonThenableBytes(new Uint8Array(0));
    this.#bodyUsed = true;
    // Fast path: avoid ReadableStream wrapping when body is already bytes.
    if (this.#rawBody instanceof Uint8Array) return _nonThenableBytes(this.#rawBody);
    const source: AsyncIterable<Uint8Array> =
      (this.#bodyStream as AsyncIterable<Uint8Array> | null) ?? this.#rawBody;
    async function* checkedChunks() {
      for await (const chunk of source) {
        if (!(chunk instanceof Uint8Array))
          throw new TypeError('Response body stream chunks must be Uint8Array');
        yield chunk;
      }
    }
    return _nonThenableBytes(await collectBytes(checkedChunks()));
  }
  /** Consume body and return as a UTF-8 string.
   *
   * ```ts no_run
   * const text = await res.text();
   * ```
   */
  async text() {
    return decodeUtf8(await this.#consumeBody());
  }
  /** Consume body as a ReadableStream of UTF-8 string chunks.
   *
   * The body is marked used immediately. A null body returns a fresh empty
   * stream each time and does not disturb the response. `Content-Type` charset
   * parameters are ignored; bytes are always decoded as UTF-8.
   *
   * ```ts no_run
   * for await (const chunk of res.textStream()) console.log(chunk);
   * ```
   */
  textStream(): ReadableStream {
    if (this.#rawBody === null) return _emptyTextStream();
    if (this.bodyUsed) throw new TypeError('body already consumed');
    const body = this.body;
    if (body === null) return _emptyTextStream();
    if (body.locked) throw new TypeError('body stream is locked');
    this.#bodyUsed = true;
    return _textStreamFromByteStream(body);
  }
  /** Consume body and parse as JSON.
   *
   * Throws if the body was already consumed or JSON parsing fails.
   *
   * ```ts no_run
   * const data = await res.json();
   * ```
   */
  async json() {
    return JSON.parse(await this.text());
  }
  /** Consume body and return as a copied ArrayBuffer.
   *
   * ```ts no_run
   * const buffer = await res.arrayBuffer();
   * ```
   */
  async arrayBuffer() {
    return _consumeArrayBuffer(() => this.#consumeBody());
  }
  /** Consume body and return as Uint8Array.
   *
   * ```ts no_run
   * const bytes = await res.bytes();
   * ```
   */
  async bytes() {
    return this.#consumeBody();
  }
  /** Consume body and return as a Blob.
   *
   * The Blob type is derived from `content-type` when present.
   *
   * ```ts no_run
   * const blob = await res.blob();
   * ```
   */
  async blob() {
    return _consumeBlob(this.#headers, () => this.arrayBuffer());
  }
  /** Consume an `application/x-www-form-urlencoded` or `multipart/form-data` body as FormData.
   *
   * Multipart parsing supports standard form-data parts with names, optional
   * filenames, and part content types.
   *
   * ```ts no_run
   * const form = await res.formData();
   * ```
   */
  async formData() {
    return _consumeFormData(this.#headers, this.#rawBody !== null, () => this.#consumeBody());
  }
  /** Create an independent copy of this response.
   *
   * Throws if the body is already consumed. Streaming bodies are teed; byte
   * bodies can be shared without copying.
   *
   * ```ts no_run
   * const copy = res.clone();
   * ```
   */
  clone(): Response {
    if (this.bodyUsed) throw new TypeError('Cannot clone a disturbed Response');
    if (this.body !== null && this.body.locked)
      throw new TypeError('Cannot clone a locked Response body');
    if (this.#rawBody === null) {
      const cloned = new Response(INTERNAL, {
        version: this.#version,
        status: this.#status,
        statusText: this.#statusText,
        headers: this.#headers._cloneWithGuard(),
        body: _emptyBody,
        url: this.#url,
        redirected: this.#redirected,
      });
      cloned.#type = this.#type;
      return cloned;
    }
    // Uint8Array bodies are immutable — both copies can reference the same bytes.
    if (this.#rawBody instanceof Uint8Array) {
      const cloned = new Response(INTERNAL, {
        version: this.#version,
        status: this.#status,
        statusText: this.#statusText,
        headers: this.#headers._cloneWithGuard(),
        body: this.#rawBody,
        url: this.#url,
        redirected: this.#redirected,
      });
      cloned.#type = this.#type;
      return cloned;
    }
    const stream =
      this.#bodyStream ??
      (this.#rawBody instanceof ReadableStream
        ? this.#rawBody
        : ReadableStream.from(this.#rawBody));
    const [a, b] = stream.tee();
    this.#bodyStream = a;
    this.#rawBody = a;
    const cloned = new Response(INTERNAL, {
      version: this.#version,
      status: this.#status,
      statusText: this.#statusText,
      headers: this.#headers._cloneWithGuard(),
      body: b,
      url: this.#url,
      redirected: this.#redirected,
    });
    cloned.#type = this.#type;
    return cloned;
  }
  /**
   * Create a Response with a JSON-serialised body and
   * Content-Type: application/json.
   *
   * ```ts no_run
   * return Response.json({ ok: true }, { status: 201 });
   * ```
   */
  static json(data: unknown, init?: ResponseInit) {
    if (arguments.length < 1) throw new TypeError('Response.json requires 1 argument');
    const body = JSON.stringify(data);
    if (body === undefined) throw new TypeError('Response.json: data is not JSON serializable');
    const headers = new Headers(init && init.headers ? init.headers : {});
    if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    const status = init && init.status != null ? init.status : 200;
    const statusText = init && init.statusText != null ? init.statusText : '';
    if (isBodylessStatus(status)) {
      throw new TypeError('Response.json: status must allow a body');
    }
    return new Response(body, {
      status,
      statusText,
      headers,
    });
  }
  /**
   * Create a redirect Response.
   *
   * The status must be one of 301, 302, 303, 307, or 308, otherwise a
   * `RangeError` is thrown.
   *
   * ```ts no_run
   * return Response.redirect('/login', 302);
   * ```
   */
  static redirect(url: string, status?: number) {
    if (arguments.length < 1) throw new TypeError('Response.redirect requires 1 argument');
    status = status != null ? Number(status) : 302;
    if (![301, 302, 303, 307, 308].includes(status)) {
      throw new RangeError(`Response.redirect: invalid redirect status ${status}`);
    }
    const location = _normalizeRequestUrl(String(url), true);
    const headers = new Headers({ location });
    headers._setGuard('immutable');
    return new Response(INTERNAL, {
      version: '',
      status,
      statusText: '',
      headers,
      body: _emptyBody,
      type: 'default',
    });
  }
  /**
   * Create a network error Response (type "error", status 0).
   *
   * ```ts no_run
   * const res = Response.error();
   * console.log(res.type, res.status);
   * ```
   */
  static error() {
    const res = new Response(INTERNAL, {
      version: '',
      status: 0,
      statusText: '',
      headers: new Headers(),
      body: _emptyBody,
      type: 'error',
    });
    res.#headers._setGuard('immutable');
    return res;
  }
  /**
   * Parse an HTTP/1.x response from an async iterable of byte chunks
   * (e.g. a TCP connection).
   *
   * ```ts no_run
   * const res = await Response.from(reader);
   * ```
   */
  static from(source: AsyncByteSource) {
    if (_parseResponseHook === null) throw new Error('HTTP/1 wire parser not initialized');
    return _parseResponseHook(source);
  }
}
/**
 * Registry-wide brand shared by every loaded copy of this module.
 *
 * The runtime can end up with several instances of these classes (the builtin
 * plus a copy reached through a relative source import), so `instanceof`
 * only recognizes one of them. `Symbol.for` keys are shared across module
 * instances, so a brand on the prototype identifies all of them.
 */
const RESPONSE_BRAND = Symbol.for('fino.net.http.Response');
/**
 * Report whether `value` is a Fino HTTP `Response` from any loaded copy of
 * the HTTP primitives module.
 *
 * Servers and middleware use this instead of `instanceof Response` so a
 * handler may return a `Response` built from a different module instance
 * (for example one imported by relative path) and still be served. The check
 * is structural only to the extent of the shared brand; it does not accept
 * arbitrary response-shaped objects.
 *
 * ```ts no_run
 * import { isResponse } from 'internal:net/http/wire';
 *
 * if (isResponse(result)) console.log(result.status);
 * ```
 *
 * @internal
 */
export function isResponse(value: unknown): value is Response {
  return (
    value !== null &&
    typeof value === 'object' &&
    (value as { [RESPONSE_BRAND]?: unknown })[RESPONSE_BRAND] === true
  );
}

patchWebIdlInterface(Request, {
  tag: 'Request',
  constructorLength: 1,
  enumerablePrototypeMembers: [
    'method',
    'url',
    'headers',
    'destination',
    'referrer',
    'referrerPolicy',
    'mode',
    'credentials',
    'cache',
    'redirect',
    'integrity',
    'keepalive',
    'isReloadNavigation',
    'isHistoryNavigation',
    'signal',
    'duplex',
    'body',
    'bodyUsed',
    'arrayBuffer',
    'blob',
    'bytes',
    'formData',
    'json',
    'text',
    'textStream',
    'clone',
  ],
});
patchWebIdlInterface(Response, {
  tag: 'Response',
  constructorLength: 0,
  enumerableStaticMembers: ['error', 'json', 'redirect'],
  enumerablePrototypeMembers: [
    'type',
    'url',
    'redirected',
    'status',
    'ok',
    'statusText',
    'headers',
    'body',
    'bodyUsed',
    'arrayBuffer',
    'blob',
    'bytes',
    'formData',
    'json',
    'text',
    'textStream',
    'clone',
  ],
});
Object.defineProperty(Response.prototype, RESPONSE_BRAND, { value: true });
setMemberLength(Response, 'json', 1);
setMemberLength(Response, 'redirect', 1);
/**
 * Build a Request from already-prepared wire components.
 * Used by HTTP protocol drivers after request-line or pseudo-header validation
 * so they can bypass spec-style URL and header normalization.
 *
 * Missing `version` defaults to HTTP/1.1, and missing body becomes a bodyless
 * request.
 *
 * ```ts no_run
 * const wire = buildWireRequest({
 *   method: 'GET',
 *   url: 'https://example.test/',
 *   headers: new Headers(),
 *   body: null
 * });
 * ```
 *
 * @internal
 */
export function buildWireRequest({
  version,
  method,
  url,
  path,
  headers,
  body,
  inTrailers,
  signal,
}: WireRequestInit): Request {
  return new Request(INTERNAL, {
    method,
    url,
    path,
    version: version || 'HTTP/1.1',
    headers,
    body: body ?? _emptyBody,
    inTrailers: inTrailers ?? null,
    signal,
  });
}
/**
 * Build a Response from already-prepared wire components.
 * Used by `fino:serve` to inject `Connection` and `Content-Length` headers
 * and set the HTTP version without exposing the `INTERNAL` sentinel publicly.
 *
 * Missing `version` defaults to HTTP/1.1, missing `status` defaults to 200, and
 * missing body becomes a bodyless response.
 *
 * ```ts no_run
 * const wire = buildWireResponse({ headers: new Headers(), body: null, status: 204 });
 * ```
 */
export function buildWireResponse({
  version,
  status,
  statusText,
  headers,
  body,
  url,
  type,
  redirected,
  outTrailers,
  inTrailers,
}: WireResponseInit): Response {
  return new Response(INTERNAL, {
    version: version || 'HTTP/1.1',
    status: status ?? 200,
    statusText: statusText ?? '',
    headers,
    body: body ?? _emptyBody,
    url,
    type,
    redirected,
    outTrailers: outTrailers ?? null,
    inTrailers: inTrailers ?? null,
  });
}
