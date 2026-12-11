/**
 * internal:net/http/h1 — HTTP/1.1 server and client protocol drivers.
 *
 * This module provides the two protocol drivers that read and write HTTP/1.1
 * messages over an already-connected `BytesReader`/`BytesWriter` pair. It sits
 * below the public `serve()` and `fetch()` surfaces: the caller owns DNS, the
 * TCP/TLS connection, redirect following, pooling, and body wrapping, while
 * these drivers own only the on-the-wire framing of one connection.
 *
 * `H1ServerDriver.run()` drives one accepted connection end to end. It parses
 * pipelined requests, runs the handler with bounded concurrency while
 * preserving response order, honours `Connection: keep-alive`/`close` and
 * `Expect: 100-continue`, batches queued responses into a single `writev`, and
 * emits OpenTelemetry runtime events. When `allowH2cUpgrade` is set it detects
 * an `Upgrade: h2c` prior-knowledge upgrade and hands the socket off to the
 * HTTP/2 server driver. Handler-returned `ConnectionTakeover` values (used for
 * WebSocket and other protocol switches) are also honoured.
 *
 * `H1ClientDriver.send()` serialises one `Request`, flushes it, and parses the
 * matching `Response` on the supplied reader/writer. HTTP/1.1 is not
 * multiplexed, so callers must serialise requests per connection; the driver
 * leaves the socket open on success so the caller can pool or reuse it.
 *
 * Both drivers assume the framing rules of RFC 9112 messaging and the semantics
 * of RFC 9110; see those documents for header and body-length behaviour.
 *
 * ```ts no_run
 * import { H1ServerDriver, H1ClientDriver } from 'internal:net/http/h1';
 * import { Response } from 'internal:net/http/wire';
 *
 * // Server: drive one accepted connection.
 * await new H1ServerDriver().run(reader, writer, async () => new Response('ok'), {
 *   maxConcurrent: 32,
 *   allowH2cUpgrade: true,
 * });
 *
 * // Client: send one request over an open socket.
 * const res = await new H1ClientDriver().send(req, reader, writer, { signal: null });
 * ```
 *
 * HTTP/1.1 messaging: https://www.rfc-editor.org/rfc/rfc9112
 * HTTP semantics: https://www.rfc-editor.org/rfc/rfc9110
 *
 * @internal
 */
import {
  Arena,
  serializeResponse,
  serializeRequest,
  parseResponse,
  connectionParser,
  buildWireResponse,
  _buildResponseHead,
  _concat,
  Headers,
  Response,
} from './index.ts';
import { HttpParseError } from '../../internal/net/http/h1-wire.ts';
import type { Request } from './index.ts';
import { TextEncoder as _TextEncoder } from '../../globals/encoding.ts';
import { decodeBase64Url } from 'fino:bytes';
import type { BytesReader, BytesWriter } from '../../internal/stream.ts';
import type {
  ServerDriver,
  ClientDriver,
  ServerDriverOptions,
  ClientDriverOptions,
  ServerHandler,
  CancelSignal,
} from './driver.ts';
import { isConnectionTakeover } from './driver.ts';
import {
  abortableBody,
  beginRequest,
  clientGone,
  type RequestScope,
} from '../../internal/net/http/drain.ts';
import type { AbortSignal } from '../../globals/abort.ts';
import type { ConnectionTakeover } from './driver.ts';
import { h2Available } from '../../internal/net/http/h2/bindings.ts';
import { H2ServerDriver } from '../../internal/net/http/h2/server.ts';
import * as loop from '../../internal/runtime/loop.ts';
import { topic } from '../../context/topic.ts';
import { Scanner } from '../../parsing/scanner.ts';
import {
  runtimeEvent as otelRuntimeEvent,
  runtimeTopicName as otelRuntimeTopic,
} from '../../internal/diagnostics.ts';
import { runtimeLogger } from '../../internal/runtime-log.ts';

const serveLog = runtimeLogger('fino:serve');
// ---------------------------------------------------------------------------
// Module-level shared state
// ---------------------------------------------------------------------------
const _encoder = new _TextEncoder();
// Single-slot cache for encoded response head bytes.
// HTTP/1.1 servers often serve the same status+headers repeatedly (e.g. 200 OK with
// the same Content-Type). Caching avoids re-encoding the ASCII head string on every
// request via TextEncoder.encodeInto, which shows up at ~3% flat in profiles.
let _cachedHeadStr = '';
let _cachedHeadBytes: Uint8Array | null = null;
// Pre-cache topic instances — avoids encodeSegment() call on every request.
const _topicRequestStart = topic(otelRuntimeTopic('http.server', 'request', 'start'));
const _topicRequestEnd = topic(otelRuntimeTopic('http.server', 'request', 'end'));
const _topicRequestError = topic(otelRuntimeTopic('http.server', 'request', 'error'));
let _serverRequestSeq = 0;
const MAX_PENDING_REQUESTS = 32;
const MAX_BATCH_IOV = 64;
const EMPTY_BYTES = new Uint8Array(0);
// ---------------------------------------------------------------------------
// h2c Upgrade helpers
// ---------------------------------------------------------------------------
function _decodeH2cSettings(req: Request): Uint8Array | null {
  const header = req.headers.get('http2-settings');
  if (header === null) return null;
  try {
    return decodeBase64Url(header.trim());
  } catch {
    return null;
  }
}
function _isH2cUpgrade(req: Request): boolean {
  if ((req.headers.get('upgrade') ?? '').toLowerCase() !== 'h2c') return false;
  const scanner = new Scanner(req.headers.get('connection') ?? '', {
    encoding: 'ascii',
    format: 'http',
  });
  return scanner.readDelimitedList(',').some((token) => token.toLowerCase() === 'http2-settings');
}
// 101 Switching Protocols response written before handing off to the h2 driver.
const _101 = new _TextEncoder().encode(
  'HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n',
);
const _100 = new _TextEncoder().encode('HTTP/1.1 100 Continue\r\n\r\n');
class _H2cUpgradeTakeover implements ConnectionTakeover {
  readonly compatibleProtocols: ReadonlySet<string> = new Set(['http/1.1']);
  readonly #handler: ServerHandler;
  readonly #opts: ServerDriverOptions;
  readonly #req: Request;
  readonly #settingsPayload: Uint8Array;
  readonly #headRequest: boolean;
  constructor(
    handler: ServerHandler,
    opts: ServerDriverOptions,
    req: Request,
    settingsPayload: Uint8Array,
    headRequest: boolean,
  ) {
    this.#handler = handler;
    this.#opts = opts;
    this.#req = req;
    this.#settingsPayload = settingsPayload;
    this.#headRequest = headRequest;
  }
  async _takeOver(reader: BytesReader, writer: BytesWriter): Promise<void> {
    await writer.write(_101);
    await writer.flush();
    const h2Driver = new H2ServerDriver();
    await h2Driver.runFromUpgrade(
      reader as any,
      writer,
      this.#handler,
      this.#opts,
      this.#req,
      this.#settingsPayload,
      this.#headRequest,
    );
  }
}
// ---------------------------------------------------------------------------
// Abort-race helper (used by H1ClientDriver.send())
// ---------------------------------------------------------------------------
function _raceAbort<T>(signal: CancelSignal | null | undefined, promise: Promise<T>): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  const activeSignal = signal;
  return new Promise(function raceAbortExecutor(resolve, reject) {
    function onAbort() {
      reject(activeSignal.reason);
    }
    activeSignal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      function onFulfilled(v) {
        activeSignal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      function onRejected(e) {
        activeSignal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}
// ---------------------------------------------------------------------------
// H1 server-side helpers (moved from serve.ts)
// ---------------------------------------------------------------------------
function _shouldKeepAlive(
  reqHeaders: {
    get(name: string): string | null;
  },
  version: string,
): boolean {
  const conn = (reqHeaders.get('connection') || '').toLowerCase().trim();
  return version === 'HTTP/1.0' ? conn === 'keep-alive' : conn !== 'close';
}
async function _drainBody(req: Request): Promise<void> {
  if (!req.hasBody || req.bodyUsed) return;
  const body = req.body;
  if (body === null) return;
  for await (const _ of body) {
  }
}
interface PreparedResponse {
  wire: InstanceType<typeof Response>;
  rawBytes: Uint8Array | null;
}
type PendingEntry =
  | {
      kind: 'response';
      prepared: PreparedResponse;
      closeAfter: boolean;
      scope?: RequestScope;
    }
  | {
      kind: 'upgrade';
      conn: ConnectionTakeover;
    };
type ParseResult =
  | {
      kind: 'request';
      req: Request | null;
    }
  | {
      kind: 'headers-timeout';
    }
  | {
      kind: 'idle-timeout';
    };
async function _prepareResponse(
  res: Response,
  keepAlive: boolean,
  reqVersion: string,
  head = false,
  signal?: AbortSignal,
): Promise<PreparedResponse> {
  const version = reqVersion || 'HTTP/1.1';
  const connHeader = keepAlive ? 'keep-alive' : 'close';
  const hasOutTrailers = res._hasOutTrailers();
  const alreadyFramed = res.headers.has('content-length') || res.headers.has('transfer-encoding');
  const noBodyStatus = res.status === 204 || (res.status >= 100 && res.status < 200);
  // Out-trailers require streaming via serializeResponse — skip pre-buffering.
  if (!alreadyFramed && !hasOutTrailers) {
    const bodyBytes = res._extractBytes();
    if (bodyBytes !== null) {
      const headers = new Headers(res.headers);
      if (!noBodyStatus) headers.set('content-length', String(bodyBytes.byteLength));
      headers.set('connection', connHeader);
      return {
        wire: buildWireResponse({
          version,
          status: res.status,
          statusText: res.statusText,
          headers,
          body: null,
        }),
        rawBytes: noBodyStatus ? EMPTY_BYTES : bodyBytes,
      };
    }
  }
  // A streamed body stops (and its source is cancelled) when the request is
  // abandoned, instead of being awaited after the client has gone.
  const rawBody =
    res.body !== null && signal !== undefined ? abortableBody(res.body, signal) : res.body;
  // Chunked TE with null body still needs the terminal "0\r\n\r\n" — use slow path.
  const hasChunkedTE = (res.headers.get('transfer-encoding') || '')
    .toLowerCase()
    .includes('chunked');
  if (rawBody === null || (alreadyFramed && !hasOutTrailers)) {
    const headers = new Headers(res.headers);
    if (headers.has('transfer-encoding')) headers.delete('content-length');
    // RFC 9112 section 6.3: an unframed response body runs to connection
    // close, so a kept-alive empty response must say it has no content.
    if (rawBody === null && !alreadyFramed && !noBodyStatus && res.status !== 304 && !head)
      headers.set('content-length', '0');
    headers.set('connection', connHeader);
    return {
      wire: buildWireResponse({
        version,
        status: res.status,
        statusText: res.statusText,
        headers,
        body: rawBody,
      }),
      rawBytes: rawBody === null && !hasChunkedTE ? EMPTY_BYTES : null,
    };
  }
  // Trailers or streaming body: route through serializeResponse (rawBytes = null).
  if (hasOutTrailers) {
    const headers = new Headers(res.headers);
    headers.set('connection', connHeader);
    return {
      wire: buildWireResponse({
        version,
        status: res.status,
        statusText: res.statusText,
        headers,
        body: rawBody,
        outTrailers: res._getRawOutTrailers(),
      }),
      rawBytes: null,
    };
  }
  // HTTP/1.0 has no chunked transfer coding, so retain the compatibility path
  // that buffers an otherwise unframed body and emits Content-Length.
  if (version === 'HTTP/1.0') {
    const parts: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of rawBody) {
      const u8 = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      parts.push(u8);
      total += u8.byteLength;
    }
    const bytes = total === 0 ? EMPTY_BYTES : _concat(parts, total);
    const headers = new Headers(res.headers);
    if (!noBodyStatus) headers.set('content-length', String(bytes.byteLength));
    headers.set('connection', connHeader);
    return {
      wire: buildWireResponse({
        version,
        status: res.status,
        statusText: res.statusText,
        headers,
        body: null,
      }),
      rawBytes: bytes,
    };
  }
  // RFC 9112 sections 6.3 and 7.1: an HTTP/1.1 stream whose size is not
  // known in advance is length-delimited with chunked transfer coding. This
  // sends headers and each body chunk immediately instead of waiting for EOF.
  const headers = new Headers(res.headers);
  headers.set('transfer-encoding', 'chunked');
  headers.set('connection', connHeader);
  return {
    wire: buildWireResponse({
      version,
      status: res.status,
      statusText: res.statusText,
      headers,
      body: rawBody,
    }),
    rawBytes: null,
  };
}
function _getHeadBuf(headStr: string): Uint8Array {
  if (headStr === _cachedHeadStr && _cachedHeadBytes !== null) return _cachedHeadBytes;
  const buf = new Uint8Array(headStr.length);
  _encoder.encodeInto(headStr, buf);
  _cachedHeadStr = headStr;
  _cachedHeadBytes = buf;
  return buf;
}
async function _writeResponse(
  writer: BytesWriter,
  prepared: PreparedResponse,
  arena: Arena,
  vecs: Uint8Array[],
): Promise<void> {
  const { wire, rawBytes } = prepared;
  if (rawBytes !== null) {
    const headBuf = _getHeadBuf(_buildResponseHead(wire));
    vecs[0] = headBuf;
    vecs[1] = rawBytes;
    await writer.writev(vecs, rawBytes.byteLength === 0 ? 1 : 2);
  } else {
    for await (const chunk of serializeResponse(wire, arena)) {
      await writer.write(chunk as Uint8Array);
      await writer.flush();
    }
  }
}
async function _writeResponseBatch(
  writer: BytesWriter,
  batch: PreparedResponse[],
  arena: Arena,
  vecs: Uint8Array[],
): Promise<void> {
  let vecCount = 0;
  let totalBytes = 0;
  async function flushVecs() {
    if (vecCount === 0) return;
    await writer.writev(vecs, vecCount);
    vecCount = 0;
    totalBytes = 0;
    arena.reset();
  }
  for (const prepared of batch) {
    if (prepared.rawBytes === null) {
      await flushVecs();
      await _writeResponse(writer, prepared, arena, vecs);
      arena.reset();
      continue;
    }
    const headStr = _buildResponseHead(prepared.wire);
    const bodyBytes = prepared.rawBytes;
    const responseBytes = headStr.length + bodyBytes.byteLength;
    const neededVecs = bodyBytes.byteLength === 0 ? 1 : 2;
    if (
      vecCount > 0 &&
      (vecCount + neededVecs > MAX_BATCH_IOV || totalBytes + responseBytes > 65536)
    ) {
      await flushVecs();
    }
    const headBuf = _getHeadBuf(headStr);
    vecs[vecCount++] = headBuf;
    totalBytes += headBuf.byteLength;
    if (bodyBytes.byteLength > 0) {
      vecs[vecCount++] = bodyBytes;
      totalBytes += bodyBytes.byteLength;
    }
  }
  await flushVecs();
}
// ---------------------------------------------------------------------------
// H1ServerDriver
// ---------------------------------------------------------------------------
/**
 * HTTP/1.1 server protocol driver for one accepted connection.
 *
 * The driver runs an internal read/flush loop: a read pump parses pipelined
 * requests up to `maxConcurrent` in flight and hands each to the handler, while
 * a flush pump writes completed responses back in request order, coalescing
 * adjacent buffered responses into batched `writev` calls. It transparently
 * handles `Expect: 100-continue` (replying `100 Continue` before reading the
 * body), `Connection` keep-alive/close negotiation, request-body draining
 * before connection reuse, h2c upgrades when `allowH2cUpgrade` is enabled, and
 * handler-returned `ConnectionTakeover` handoffs.
 *
 * A single instance is stateless between connections and may be reused for
 * every accepted socket; all per-connection state lives inside `run()`.
 *
 * ```ts no_run
 * import { H1ServerDriver } from 'internal:net/http/h1';
 * import { Response } from 'internal:net/http/wire';
 *
 * const driver = new H1ServerDriver();
 * for await (const conn of listener) {
 *   void driver.run(conn.reader, conn.writer, async (req) => {
 *     return new Response(`hello ${new URL(req.url).pathname}`);
 *   }, { maxConcurrent: 32, allowH2cUpgrade: true });
 * }
 * ```
 */
export class H1ServerDriver implements ServerDriver {
  /**
   * Process one HTTP/1.1 connection until EOF, close, upgrade, or error.
   *
   * Pipelined requests are parsed and dispatched concurrently up to
   * `opts.maxConcurrent`, but responses are always written in request order.
   * Handler exceptions become a `500 Internal Server Error` and close the
   * connection; a headers-parse timeout produces `408 Request Timeout` and an
   * unsupported `Expect` header produces `417 Expectation Failed`, both of which
   * also close the connection. Request bodies are drained before a connection is
   * reused for keep-alive. An idle timeout between requests closes the connection
   * cleanly with no response.
   *
   * If the handler returns a `ConnectionTakeover` (or an h2c upgrade is
   * detected), the raw reader/writer are handed to that protocol and this driver
   * stops. The returned promise resolves only after both I/O halves have been
   * closed, so awaiting it means the connection is fully torn down.
   *
   * ```ts no_run
   * await new H1ServerDriver().run(reader, writer, async (req) => {
   *   if (req.url.endsWith('/health')) return new Response('ok');
   *   return new Response('not found', { status: 404 });
   * }, { maxConcurrent: 8, idleTimeoutMs: 5000, headersTimeoutMs: 10000 });
   * ```
   */
  async run(
    reader: BytesReader,
    writer: BytesWriter,
    handler: ServerHandler,
    opts: ServerDriverOptions,
  ): Promise<void> {
    const parser = connectionParser(reader);
    const arena = new Arena(65536);
    const vecs: Uint8Array[] = new Array(MAX_BATCH_IOV);
    const pending = new Map<number, PendingEntry>();
    const pendingContinues = new Map<
      number,
      { resolve: () => void; reject: (e: unknown) => void }
    >();
    let nextSeq = 0;
    let nextWriteSeq = 0;
    let inFlight = 0;
    let readPumpActive = false;
    let flushActive = false;
    let parserDone = false;
    let connectionFailed = false;
    let stopAfterSeq = Number.POSITIVE_INFINITY;
    let notifier: (() => void) | null = null;
    let bodyDrainCount = 0;
    const maxConcurrent = opts.maxConcurrent;
    // One scope per request whose response is not yet fully written.
    const scopes = new Map<number, RequestScope>();
    function endScope(seq: number): void {
      scopes.get(seq)?.end();
      scopes.delete(seq);
    }
    // EOF on the read side: a client that left, or one that half-closed after
    // sending its request and still reads the response. TCP cannot tell them
    // apart, so tell handlers (request.signal) but keep writing; a departed
    // client then fails the next write, which aborts the scopes fully.
    function notifyScopes(reason: unknown): void {
      for (const scope of scopes.values()) scope.notify(reason);
    }
    function abortScopes(reason: unknown): void {
      for (const scope of scopes.values()) {
        scope.abort(reason);
        scope.end();
      }
      scopes.clear();
    }
    function abortContinues(reason: unknown): void {
      for (const entry of pendingContinues.values()) entry.reject(reason);
      pendingContinues.clear();
    }
    function sendContinue(seq: number): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        pendingContinues.set(seq, { resolve, reject });
        notify();
      });
    }
    const onForceClose = () => {
      connectionFailed = true;
      abortContinues(opts.signal!.reason);
      abortScopes(opts.signal!.reason);
      notify();
    };
    opts.signal?.addEventListener('abort', onForceClose, { once: true });
    // The server is closing: read no further requests, answer the in-flight
    // ones with `Connection: close`, and close as soon as none remain. An idle
    // connection therefore closes at once.
    let closeRequested = false;
    const stopOnClosing =
      opts.drain?.onClosing(() => {
        closeRequested = true;
        if (nextSeq < stopAfterSeq) stopAfterSeq = nextSeq;
        notify();
      }) ?? (() => {});
    function drainedForClose() {
      return closeRequested && inFlight === 0 && pending.size === 0 && !flushActive;
    }
    function notify() {
      const resolve = notifier;
      notifier = null;
      if (resolve) resolve();
    }
    function queuedCount() {
      return nextSeq - nextWriteSeq;
    }
    function hasReadyResponses() {
      return pendingContinues.has(nextWriteSeq) || pending.has(nextWriteSeq);
    }
    function shouldReadMore() {
      return (
        !parserDone &&
        !connectionFailed &&
        bodyDrainCount === 0 &&
        // Only the active pump may inspect already-buffered pipelined requests
        // while a handler might still transfer reader ownership via takeover.
        (readPumpActive || inFlight === 0) &&
        nextSeq < stopAfterSeq &&
        queuedCount() < maxConcurrent
      );
    }
    function shouldStop() {
      return (
        connectionFailed ||
        drainedForClose() ||
        (parserDone && inFlight === 0 && pending.size === 0 && !readPumpActive && !flushActive)
      );
    }
    async function makeCloseResponse(
      status: number,
      body: string,
      reqVersion = 'HTTP/1.1',
    ): Promise<PreparedResponse> {
      return _prepareResponse(new Response(body, { status }), false, reqVersion);
    }
    async function parseNextWithTimeout(bufferedOnly: boolean): Promise<ParseResult> {
      if (bufferedOnly) {
        return {
          kind: 'request',
          req: parser.parseBufferedNext(),
        };
      }
      const idleMs = opts.idleTimeoutMs ?? 0;
      const headersMs = opts.headersTimeoutMs ?? 0;
      const timeoutMs = nextSeq > 0 && idleMs > 0 ? idleMs : headersMs;
      if (timeoutMs <= 0) {
        return {
          kind: 'request',
          req: await parser.parseNext(),
        };
      }
      const timeoutKind = nextSeq > 0 && idleMs > 0 ? 'idle-timeout' : 'headers-timeout';
      const timer = loop.timeout(timeoutMs);
      const timeoutMarker = {};
      const parsePromise = parser.parseNext();
      parsePromise.catch(() => {});
      const result = await Promise.race([parsePromise, timer.then(() => timeoutMarker)]);
      timer.cancel();
      if (result === timeoutMarker) return { kind: timeoutKind };
      return {
        kind: 'request',
        req: result as Request,
      };
    }
    async function pumpReads() {
      if (readPumpActive || !shouldReadMore()) return;
      readPumpActive = true;
      try {
        let bufferedOnly = false;
        while (shouldReadMore()) {
          let parsed: ParseResult;
          try {
            parsed = await parseNextWithTimeout(bufferedOnly);
          } catch (e) {
            parserDone = true;
            if (e instanceof HttpParseError) {
              const seq = nextSeq++;
              stopAfterSeq = seq;
              const statusText =
                e.status === 431 ? 'Request Header Fields Too Large' : 'Bad Request';
              pending.set(seq, {
                kind: 'response',
                prepared: await makeCloseResponse(e.status, statusText),
                closeAfter: true,
              });
              notify();
            } else {
              notifyScopes(clientGone('http/1.1', 'connection closed'));
            }
            break;
          }
          if (parsed.kind === 'idle-timeout') {
            parserDone = true;
            break;
          }
          if (parsed.kind === 'headers-timeout') {
            const seq = nextSeq++;
            stopAfterSeq = seq;
            parserDone = true;
            pending.set(seq, {
              kind: 'response',
              prepared: await makeCloseResponse(408, 'Request Timeout'),
              closeAfter: true,
            });
            notify();
            break;
          }
          const req = parsed.req;
          if (req === null) break;
          // Parsed after closing began: the connection closes without it.
          if (closeRequested) {
            parserDone = true;
            break;
          }
          // h2c Upgrade: intercept at the protocol layer before calling the handler.
          if (opts.allowH2cUpgrade && h2Available && _isH2cUpgrade(req)) {
            const seq = nextSeq++;
            stopAfterSeq = seq;
            parserDone = true;
            const settingsPayload = _decodeH2cSettings(req);
            if (settingsPayload === null) {
              // RFC 7540 §3.2.1: never upgrade without one valid HTTP2-Settings.
              pending.set(seq, {
                kind: 'response',
                prepared: await makeCloseResponse(400, 'Bad Request', req.version),
                closeAfter: true,
              });
              notify();
              break;
            }
            pending.set(seq, {
              kind: 'upgrade',
              conn: new _H2cUpgradeTakeover(
                handler,
                opts,
                req,
                settingsPayload,
                req.method === 'HEAD',
              ),
            });
            notify();
            break;
          }
          const seq = nextSeq++;
          scopes.set(seq, beginRequest(opts.drain, req, 'http/1.1'));
          const expect = req.headers.get('expect');
          if (expect !== null) {
            if (expect.toLowerCase().trim() === '100-continue') {
              try {
                // Serialize 100 Continue through flushResponses() so it never
                // interleaves into an earlier pipelined response.
                await sendContinue(seq);
              } catch {
                parserDone = true;
                endScope(seq);
                break;
              }
            } else {
              stopAfterSeq = seq;
              parserDone = true;
              pending.set(seq, {
                kind: 'response',
                prepared: await makeCloseResponse(417, 'Expectation Failed', req.version),
                closeAfter: true,
              });
              notify();
              break;
            }
          }
          const otelActive =
            _topicRequestStart.hasSubscribers ||
            _topicRequestEnd.hasSubscribers ||
            _topicRequestError.hasSubscribers;
          const requestId = otelActive ? 'http-server-' + ++_serverRequestSeq : '';
          let keepAlive = _shouldKeepAlive(req.headers, req.version);
          if (!keepAlive && seq < stopAfterSeq) stopAfterSeq = seq;
          inFlight++;
          // Published through runWithValue below so telemetry bound to the
          // start topic (the request span) stays active for the handler.
          let _startEvent: Record<string, unknown> | null = null;
          if (_topicRequestStart.hasSubscribers) {
            let route = '/';
            try {
              route = new URL(req.url).pathname;
            } catch (_) {}
            _startEvent = otelRuntimeEvent('http.server', 'request', 'start', {
              requestId,
              method: req.method,
              route,
              url: req.url,
              protocol: req.version.startsWith('HTTP/') ? req.version.slice(5) : req.version,
              headers: Object.fromEntries(req.headers.entries()),
              timeUnixNano: Date.now() * 1e6,
            });
          }
          if (req.hasBody) bodyDrainCount++;
          const _handleAsync = async () => {
            let res: Response | ConnectionTakeover;
            let handlerError: unknown = null;
            try {
              res = await handler(req);
            } catch (e) {
              res = new Response('Internal Server Error', { status: 500 });
              handlerError = e;
              if (_topicRequestError.hasSubscribers) {
                _topicRequestError.publish(
                  otelRuntimeEvent('http.server', 'request', 'error', {
                    requestId,
                    method: req.method,
                    route: (() => {
                      try {
                        return new URL(req.url).pathname;
                      } catch (_) {
                        return '/';
                      }
                    })(),
                    url: req.url,
                    error: e,
                    timeUnixNano: Date.now() * 1e6,
                  }),
                );
              }
            }
            if (isConnectionTakeover(res)) {
              if (seq < stopAfterSeq) stopAfterSeq = seq;
              parserDone = true;
              readPumpActive = false;
              pending.set(seq, {
                kind: 'upgrade',
                conn: res,
              });
              if (req.hasBody) bodyDrainCount--;
              inFlight--;
              notify();
              return;
            }
            let drainAfterQueue = false;
            if (handlerError !== null && req.hasBody && !req.bodyUsed) {
              drainAfterQueue = true;
            } else {
              try {
                await _drainBody(req);
              } catch (e) {
                keepAlive = false;
              }
              if (req.hasBody) {
                bodyDrainCount--;
                notify();
              }
            }
            try {
              if (
                closeRequested ||
                (res.headers.get('connection') || '').toLowerCase().trim() === 'close'
              ) {
                keepAlive = false;
              }
              if (!keepAlive && seq < stopAfterSeq) stopAfterSeq = seq;
            } catch {
              keepAlive = false;
            }
            let prepared: PreparedResponse;
            try {
              prepared = await _prepareResponse(
                res,
                keepAlive,
                req.version,
                req.method === 'HEAD',
                scopes.get(seq)?.bodySignal,
              );
              if (_topicRequestEnd.hasSubscribers) {
                _topicRequestEnd.publish(
                  otelRuntimeEvent('http.server', 'request', 'end', {
                    requestId,
                    method: req.method,
                    route: (() => {
                      try {
                        return new URL(req.url).pathname;
                      } catch (_) {
                        return '/';
                      }
                    })(),
                    url: req.url,
                    statusCode: res.status,
                    timeUnixNano: Date.now() * 1e6,
                  }),
                );
              }
            } catch (e) {
              prepared = {
                wire: buildWireResponse({
                  version: req.version || 'HTTP/1.1',
                  status: 500,
                  statusText: 'Internal Server Error',
                  headers: new Headers({ connection: 'close' }),
                  body: null,
                }),
                rawBytes: EMPTY_BYTES,
              };
              keepAlive = false;
              if (seq < stopAfterSeq) stopAfterSeq = seq;
              if (_topicRequestError.hasSubscribers) {
                _topicRequestError.publish(
                  otelRuntimeEvent('http.server', 'request', 'error', {
                    requestId,
                    method: req.method,
                    route: (() => {
                      try {
                        return new URL(req.url).pathname;
                      } catch (_) {
                        return '/';
                      }
                    })(),
                    url: req.url,
                    error: e,
                    timeUnixNano: Date.now() * 1e6,
                  }),
                );
              }
            }
            pending.set(seq, {
              kind: 'response',
              prepared,
              closeAfter: !keepAlive,
            });
            if (drainAfterQueue) {
              notify();
              try {
                await _drainBody(req);
              } catch {
                keepAlive = false;
                if (seq < stopAfterSeq) stopAfterSeq = seq;
                const current = pending.get(seq);
                if (current?.kind === 'response') current.closeAfter = true;
              }
              bodyDrainCount--;
              notify();
            }
            inFlight--;
            notify();
          };
          void (_startEvent
            ? _topicRequestStart.runWithValue(_startEvent, _handleAsync)
            : _handleAsync());
          bufferedOnly = !req.hasBody;
          if (req.hasBody) break;
        }
      } finally {
        readPumpActive = false;
        notify();
      }
    }
    // After a `Connection: close` request nothing more is parsed, so a client
    // leaving mid-response would go unseen. Once every handler has returned
    // (so none can still take the connection over), watch the read side for
    // EOF or a reset while responses are still owed.
    let peerWatchStarted = false;
    function shouldWatchPeer() {
      return (
        !peerWatchStarted &&
        !parserDone &&
        !connectionFailed &&
        !readPumpActive &&
        inFlight === 0 &&
        nextSeq >= stopAfterSeq &&
        (pending.size > 0 || flushActive)
      );
    }
    async function watchPeer() {
      peerWatchStarted = true;
      try {
        await parser.parseNext();
      } catch {
        if (!connectionFailed) notifyScopes(clientGone('http/1.1', 'connection closed'));
      }
    }
    async function flushResponses() {
      if (flushActive || !hasReadyResponses()) return;
      flushActive = true;
      try {
        while (hasReadyResponses()) {
          const cont = pendingContinues.get(nextWriteSeq);
          if (cont !== undefined) {
            pendingContinues.delete(nextWriteSeq);
            try {
              await writer.write(_100);
              await writer.flush();
              cont.resolve();
            } catch (e) {
              connectionFailed = true;
              const reason =
                opts.signal?.aborted === true
                  ? opts.signal.reason
                  : clientGone('http/1.1', 'connection reset');
              abortContinues(reason);
              abortScopes(reason);
              cont.reject(e);
              break;
            }
            continue;
          }
          const entrySeq = nextWriteSeq;
          const entry = pending.get(nextWriteSeq);
          if (entry === undefined) break;
          pending.delete(nextWriteSeq);
          nextWriteSeq++;
          if (entry.kind === 'upgrade') {
            abortContinues(clientGone('http/1.1', 'connection upgraded'));
            try {
              await entry.conn._takeOver(reader, writer);
            } catch (err) {
              serveLog.error('fino:serve WebSocket upgrade failed:', { error: err }, true);
            } finally {
              endScope(entrySeq);
            }
            return;
          }
          const batch: PreparedResponse[] = [];
          const batchSeqs = [entrySeq];
          let closeAfter = false;
          batch.push(entry.prepared);
          closeAfter = entry.closeAfter;
          while (
            !closeAfter &&
            !pendingContinues.has(nextWriteSeq) &&
            pending.has(nextWriteSeq) &&
            batch.length < maxConcurrent
          ) {
            const current = pending.get(nextWriteSeq);
            if (current === undefined || current.kind === 'upgrade') break;
            pending.delete(nextWriteSeq);
            batch.push(current.prepared);
            batchSeqs.push(nextWriteSeq);
            closeAfter = current.closeAfter;
            nextWriteSeq++;
            if (closeAfter) break;
          }
          try {
            await _writeResponseBatch(writer, batch, arena, vecs);
            await writer.flush();
          } catch (e) {
            connectionFailed = true;
            // A failed write means the client is gone (or the request was
            // abandoned mid-body): stop every handler still producing for it.
            const reason =
              opts.signal?.aborted === true
                ? opts.signal.reason
                : clientGone('http/1.1', 'connection reset');
            abortContinues(reason);
            abortScopes(reason);
            break;
          } finally {
            arena.reset();
          }
          for (const seq of batchSeqs) endScope(seq);
          if (closeAfter) {
            parserDone = true;
            abortContinues(clientGone('http/1.1', 'connection closed'));
            break;
          }
        }
      } finally {
        flushActive = false;
        notify();
      }
    }
    try {
      while (true) {
        if (!readPumpActive && shouldReadMore()) void pumpReads();
        if (!flushActive && hasReadyResponses()) void flushResponses();
        if (shouldWatchPeer()) void watchPeer();
        if (shouldStop()) break;
        await new Promise<void>((resolve) => {
          notifier = resolve;
          if (
            shouldStop() ||
            (!readPumpActive && shouldReadMore()) ||
            (!flushActive && hasReadyResponses())
          ) {
            notify();
          }
        });
      }
    } finally {
      opts.signal?.removeEventListener('abort', onForceClose);
      stopOnClosing();
      abortContinues(clientGone('http/1.1', 'connection closed'));
      abortScopes(clientGone('http/1.1', 'connection closed'));
      if (opts.signal?.aborted === true) {
        // The socket was force-closed: its pending I/O is stranded, so do not
        // wait on a flush or close that can never finish.
        void writer.close().catch(() => {});
        void reader.close().catch(() => {});
      } else {
        await writer.close();
        await reader.close();
      }
    }
  }
}
// ---------------------------------------------------------------------------
// H1ClientDriver
// ---------------------------------------------------------------------------
/**
 * HTTP/1.1 client protocol driver for one already-connected socket.
 *
 * It serialises a single `Request`, flushes it, and parses the matching
 * `Response` off the same reader/writer pair. Everything around a single
 * exchange — DNS, TCP/TLS connect, connection pooling, redirect following, and
 * retries — is the caller's responsibility. Because HTTP/1.1 has no
 * multiplexing, one instance handles exactly one in-flight request at a time
 * over a given connection.
 *
 * ```ts no_run
 * import { H1ClientDriver } from 'internal:net/http/h1';
 *
 * const driver = new H1ClientDriver();
 * const res = await driver.send(req, reader, writer, { signal: null });
 * console.log(res.status, await res.text());
 * ```
 */
export class H1ClientDriver implements ClientDriver {
  /**
   * Always `false`: HTTP/1.1 cannot interleave requests on one connection.
   *
   * Pooling layers read this to decide whether a connection may carry a second
   * request before the first response has been fully consumed. For this driver
   * it never can, so a connection must be serialised or returned to the pool
   * between requests.
   *
   * ```ts no_run
   * if (!driver.multiplexed) {
   *   // Serialise: only borrow this connection for one exchange at a time.
   * }
   * ```
   */
  readonly multiplexed = false;
  /**
   * Send one HTTP request and parse its response.
   *
   * The write, flush, and response-parse steps are each raced against
   * `opts.signal` when one is supplied, so an abort rejects the returned promise
   * with the signal's reason even if the peer is slow or unresponsive. On
   * success the reader and writer are left open so the caller can pool or reuse
   * the connection; on abort or parse failure the promise rejects and the caller
   * is responsible for discarding the socket.
   *
   * ```ts no_run
   * const controller = new AbortController();
   * const res = await driver.send(req, reader, writer, { signal: controller.signal });
   * const body = await res.text();
   * ```
   */
  async send(
    req: Request,
    reader: BytesReader,
    writer: BytesWriter,
    opts: ClientDriverOptions,
  ): Promise<Response> {
    const signal = opts.signal;
    // A chunked body has no known length: it is a stream whose producer may
    // pause between chunks, so each framed chunk is flushed as it is written
    // rather than buffered until EOF. Length-delimited bodies keep the single
    // coalesced flush.
    const chunked = req._hasOutTrailers() || (req.hasBody && !req.headers.has('content-length'));
    if (chunked) {
      for await (const chunk of serializeRequest(req)) {
        await _raceAbort(signal, writer.write(chunk));
        await _raceAbort(signal, writer.flush());
      }
    } else {
      await _raceAbort(signal, writer.pipe(serializeRequest(req)));
      await _raceAbort(signal, writer.flush());
    }
    return _raceAbort(signal, parseResponse(reader, req.method));
  }
}
