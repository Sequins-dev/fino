/**
 * WebSocket client and server.
 *
 * Implements RFC 6455 in two composable layers: `WebSocketConnection`, the
 * protocol engine that server handlers and advanced clients drive directly,
 * and `WebSocket`, the WHATWG facade installed as a global for browser-style
 * client code. Both layers are exported from `fino:net/http/websocket`.
 *
 *
 * ## WebSocketConnection (lower-level engine)
 *
 * Extends EventTarget. Handles framing, masking, UTF-8 validation, close
 * handshakes, PING/PONG, and subprotocol negotiation. Used directly by
 * server code or wrapped by the WHATWG `WebSocket` facade.
 *
 * ```ts no_run
 *   import { WebSocketConnection } from 'fino:net/http/websocket';
 *   import { serve } from 'fino:net/http/server';
 *
 *   // CLIENT
 *   const conn = WebSocketConnection.connect('wss://example.com/ws', {
 *     protocols: ['chat.v1'],
 *   });
 *   conn.addEventListener('open',    () => conn.send('hello'));
 *   conn.addEventListener('message', (e) => console.log(e.data));
 *   conn.addEventListener('close',   (e) => console.log(e.code));
 *
 *   // SERVER (inside a serve() handler)
 *
 *   serve({ port: 3000 }, async (incoming) => {
 *     if (incoming.kind === 'websocket') {
 *       const ws = await incoming.accept({ protocol: 'chat.v1' });
 *       ws.addEventListener('message', (e) => ws.send(`echo: ${e.data}`));
 *       return;
 *     }
 *     await incoming.reject(new Response('hello'));
 *   });
 * ```
 *
 *
 * ## WebSocket (WHATWG facade)
 *
 * WHATWG-compatible global facade. Wraps a WebSocketConnection and exposes the
 * browser API surface: constructor validation, `CONNECTING`/`OPEN`/`CLOSING`/
 * `CLOSED` states, `url`, `protocol`, `extensions`, `bufferedAmount`,
 * `binaryType`, event handler properties, `send()`, and `close()`.
 *
 * ```ts no_run
 *   const ws = new WebSocket('wss://example.com/ws', ['chat.v1']);
 *   ws.binaryType = 'arraybuffer';
 *   ws.onopen    = () => ws.send('hello');
 *   ws.onmessage = (e) => console.log(e.data);
 *   ws.onclose   = (e) => console.log('closed', e.code, e.wasClean);
 * ```
 *
 * ### WebSocket API conformance matrix
 *
 * | Area | Baseline | Coverage |
 * | --- | --- | --- |
 * | Constructor | Accepts `ws:` and `wss:` URLs, rejects fragments and duplicate requested protocols synchronously. | `tests/net/websocket.test.ts` |
 * | Lifecycle | Starts at `CONNECTING`, forwards `open`, `message`, `error`, and `close`, and exposes browser ready-state constants. | `tests/net/websocket.test.ts` |
 * | Sending | `send()` accepts strings, binary buffers, typed arrays, and blobs once open; pre-open sends throw because this release does not buffer before `OPEN`. | `tests/net/websocket.test.ts` |
 * | Binary receive | `binaryType` defaults to `blob`; `arraybuffer` switches binary messages to copied ArrayBuffers; invalid assignments throw `TypeError` without changing the previous value. | `tests/net/websocket.test.ts` |
 * | Close | `close()` validates application close codes and the 123-byte UTF-8 reason limit synchronously before starting the close handshake. | `tests/net/websocket.test.ts` |
 * | Negotiation properties | `protocol` reflects the accepted subprotocol, `extensions` reflects accepted server-side permessage-deflate, and `bufferedAmount` is numeric. | `tests/net/websocket.test.ts` |
 * | Extensions | Server-side `permessage-deflate` is negotiated when offered. Unsupported RSV bits still fail protocol validation. | `tests/net/websocket.test.ts` |
 * | HTTP/2 and HTTP/3 | Intentional limit: WebSocket over HTTP/2 (RFC 8441) and HTTP/3 are deferred; this release uses HTTP/1.1 Upgrade only. | `tests/net/http2.test.ts` and research docs |
 *
 *
 * ## Close handshake
 *
 * Both sides share the same handshake: the initiator sends a CLOSE frame,
 * the peer echoes one back, then the underlying socket is closed. A 5-second
 * timeout is applied after the initiator sends its CLOSE — if the peer does
 * not echo within that time, the socket is torn down unilaterally.
 *
 *
 * ## Spec compliance (RFC 6455)
 *
 * Server-side `permessage-deflate` follows RFC 7692 with no context takeover
 * in either direction. The client path does not offer extensions by default
 * and still rejects unsolicited `Sec-WebSocket-Extensions` responses.
 *
 * RFC 8441 WebSocket over HTTP/2 and WebSocket over HTTP/3 are also deferred.
 * `WebSocketConnection` is an HTTP/1.1 Upgrade takeover today; HTTP/2 and
 * HTTP/3 requests that try to hand over a non-H2/H3-compatible takeover are
 * rejected by those protocol drivers.
 *
 * - RSV1 is accepted only for data messages when `permessage-deflate` was
 *   negotiated; all other unexpected RSV bits fail with 1002
 * - Unknown/reserved opcodes → 1002
 * - Control frames must not be fragmented, payload ≤ 125 → 1002
 * - Client→server frames must be masked; server→client must not → 1002
 * - CONTINUATION without an active fragment → 1002
 * - New data frame during an active fragment → 1002
 * - Payload > maxPayloadSize (default 16 MiB) → 1009
 * - Invalid UTF-8 in TEXT messages → 1007
 * - PING → automatic PONG with echoed payload
 *
 *
 * Learn more:
 * - WebSocket API: https://websockets.spec.whatwg.org/
 * - WebSocket Protocol: https://www.rfc-editor.org/rfc/rfc6455
 * - WebSocket Compression Extensions: https://www.rfc-editor.org/rfc/rfc7692
 */
import { SerialExecutor } from 'internal:serial-executor';
import { DOMException, TextDecoder } from '../../globals/encoding.ts';
import { encodeUtf8 } from 'internal:encoding';
import { Headers, _headerTokenList } from './index.ts';
import { Socket } from '../socket.ts';
import { dial } from 'internal:net/connect';
import * as loop from '../../internal/runtime/loop.ts';
import {
  EventTarget,
  Event,
  type EventCallback,
  type AddEventListenerOptions,
} from '../../globals/eventtarget.ts';
import { MessageEvent } from '../../globals/messaging.ts';
import { URL } from '../../globals/url.ts';
import { Blob } from '../../globals/blob.ts';
import { ZlibRawMessageInflater } from '../../internal/compress/zlib.ts';
import { BufferedBytesReader, type BytesReader, type BytesWriter } from '../../internal/stream.ts';
import type { ConnectionTakeover } from 'internal:net/http/driver';
import { BLOCKED_HTTP_PORTS } from '../../internal/net/http/alt-svc.ts';
import {
  CLOSE_TIMEOUT_MS,
  DEFAULT_MAX_PAYLOAD,
  OP_BINARY,
  OP_CLOSE,
  OP_CONTINUATION,
  OP_PING,
  OP_PONG,
  OP_TEXT,
  WS_CLOSED as CLOSED,
  WS_CLOSING as CLOSING,
  WS_CONNECTING as CONNECTING,
  WS_OPEN as OPEN,
  acceptHash,
  encodeFrame,
  handshakeKey,
  hasPerMessageDeflateOffer,
  maskInPlace,
  parseWebSocketUrl,
  perMessageDeflateResponse,
  readUpgradeResponse,
  validApplicationCloseCode,
  validReceivedCloseCode,
  webSocketSyntaxError,
} from '../../internal/net/http/ws-codec.ts';
import { CloseEvent, ErrorEvent } from '../../globals/websocket.ts';

/**
 * Web-compatible message event used for WebSocket `message` events.
 *
 * The event data is a string for text messages and binary data for binary
 * messages, with the WHATWG facade applying `binaryType` conversion.
 *
 * ```ts no_run
 * ws.addEventListener('message', (event) => console.log(event.data));
 * ```
 */
export { MessageEvent };
export { CloseEvent, ErrorEvent, WebSocket } from '../../globals/websocket.ts';
/**
 * Error object used by the tentative WebSocket stream API.
 *
 * The class follows the WebSocket close-code validation rules: close codes are
 * either absent, `1000`, or in the application range `3000` through `4999`.
 * A non-empty reason without an explicit close code defaults to `1000`.
 *
 * ```ts no_run
 * const error = new WebSocketError('closed', { closeCode: 3000, reason: 'done' });
 * console.log(error.name, error.closeCode, error.reason);
 * ```
 */
interface WebSocketErrorInit {
  closeCode?: number | null;
  reason?: string;
}
export class WebSocketError extends DOMException {
  #closeCode: number | null;
  #reason: string;
  /**
   * Create a WebSocket stream error.
   *
   * Invalid close codes throw `InvalidAccessError`. Reasons longer than 123
   * UTF-8 bytes throw `SyntaxError`, matching WebSocket close frames.
   *
   * ```ts no_run
   * new WebSocketError('closed', { reason: 'done' });
   * ```
   */
  constructor(message = '', init: WebSocketErrorInit = {}) {
    const reason = init.reason === undefined ? '' : String(init.reason);
    const closeCode =
      init.closeCode === undefined || init.closeCode === null
        ? reason === ''
          ? null
          : 1e3
        : Number(init.closeCode);
    if (closeCode !== null && !validApplicationCloseCode(closeCode)) {
      throw new DOMException('Invalid WebSocket close code: ' + closeCode, 'InvalidAccessError');
    }
    if (encodeUtf8(reason).byteLength > 123) {
      throw webSocketSyntaxError('WebSocket close reason exceeds 123 UTF-8 bytes');
    }
    super(String(message), 'WebSocketError');
    this.#closeCode = closeCode;
    this.#reason = reason;
  }
  /** WebSocket close code, or `null` when no code is attached. */
  get closeCode(): number | null {
    return this.#closeCode;
  }
  /** UTF-8 close reason. */
  get reason(): string {
    return this.#reason;
  }
}
// ---------------------------------------------------------------------------
// Internal: WebSocket message type
// ---------------------------------------------------------------------------
/**
 * Parsed WebSocket message payload used by lower-level connection helpers.
 *
 * Text messages expose a string. Binary messages expose raw bytes and are not
 * converted to Blob by `WebSocketConnection`.
 *
 * ```ts no_run
 * for await (const message of conn) console.log(message.type, message.data);
 * ```
 */
export interface WebSocketMessage {
  /** Message kind.
   *
   * ```ts no_run
   * if (message.type === 'binary') console.log(message.data);
   * ```
   */
  type: 'text' | 'binary';
  /** Message payload.
   *
   * ```ts no_run
   * if (message.type === 'text') console.log(message.data.toUpperCase());
   * ```
   */
  data: string | Uint8Array;
}

// ---------------------------------------------------------------------------
// WebSocketConnection options interfaces
// ---------------------------------------------------------------------------
/**
 * Options used when accepting a WebSocket upgrade from an HTTP handler.
 *
 * If both `protocol` and `selectProtocol` are omitted, no subprotocol is
 * selected. Invalid upgrade requests throw synchronously.
 *
 * ```ts no_run
 * const conn = WebSocketConnection.accept(req, { protocol: 'chat.v1' });
 * ```
 */
export interface WebSocketAcceptOptions {
  /** Single subprotocol to accept; must be offered by the client when present.
   *
   * ```ts no_run
   * WebSocketConnection.accept(req, { protocol: 'chat.v1' });
   * ```
   */
  protocol?: string;
  /** Callback to select a subprotocol from the list offered by the client.
   *
   * Return `null` to accept no subprotocol.
   *
   * ```ts no_run
   * WebSocketConnection.accept(req, { selectProtocol: (offered) => offered[0] ?? null });
   * ```
   */
  selectProtocol?: (offered: string[]) => string | null;
  /** Maximum payload size in bytes; defaults to 16 MiB.
   *
   * Frames exceeding this cause close code 1009.
   *
   * ```ts no_run
   * WebSocketConnection.accept(req, { maxPayloadSize: 1024 * 1024 });
   * ```
   */
  maxPayloadSize?: number;
}
/**
 * Options used when opening a WebSocket client connection.
 *
 * Headers are added to the HTTP upgrade request. Duplicate protocol names throw
 * synchronously.
 *
 * ```ts no_run
 * const conn = WebSocketConnection.connect('wss://example.com/ws', { protocols: ['chat.v1'] });
 * ```
 */
export interface WebSocketConnectOptions {
  /** Requested subprotocols, joined as `Sec-WebSocket-Protocol`.
   *
   * ```ts no_run
   * WebSocketConnection.connect(url, { protocols: ['chat.v1', 'chat.v2'] });
   * ```
   */
  protocols?: string | string[];
  /** Extra request headers sent with the upgrade request.
   *
   * ```ts no_run
   * WebSocketConnection.connect(url, { headers: { authorization: 'Bearer token' } });
   * ```
   */
  headers?: Record<string, string> | Headers;
  /** Maximum incoming payload size in bytes; defaults to 16 MiB.
   *
   * ```ts no_run
   * WebSocketConnection.connect(url, { maxPayloadSize: 1024 * 1024 });
   * ```
   */
  maxPayloadSize?: number;
}
// ---------------------------------------------------------------------------
// WebSocketConnection — the engine
// ---------------------------------------------------------------------------
/**
 * A WebSocket connection, client or server side. Extends EventTarget.
 *
 * Events dispatched: 'open', 'message' (MessageEvent), 'close' (CloseEvent),
 * 'error' (ErrorEvent), 'ping', 'pong'. Instances are also async iterable —
 * `for await (const message of conn)` yields `WebSocketMessage` values until
 * the connection closes — and support `await using` for scoped cleanup.
 *
 * Use the static factories:
 *   - `WebSocketConnection.connect(url, opts)` — client (async via events)
 *   - `WebSocketConnection.accept(req, opts)` — server (from a serve() handler)
 *
 * ```ts no_run
 * import { WebSocketConnection } from 'fino:net/http/websocket';
 *
 * const conn = WebSocketConnection.connect('wss://example.com/ws');
 * conn.onmessage = (event) => console.log(event.data);
 * ```
 */
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });
const EMPTY_BYTES = new Uint8Array(0);

export class WebSocketConnection extends EventTarget implements ConnectionTakeover {
  /** Ready state before the handshake completes.
   *
   * ```ts no_run
   * if (conn.readyState === WebSocketConnection.CONNECTING) console.log('connecting');
   * ```
   */
  static readonly CONNECTING = CONNECTING;
  /** Ready state while messages may be sent.
   *
   * ```ts no_run
   * if (conn.readyState === WebSocketConnection.OPEN) await conn.send('hello');
   * ```
   */
  static readonly OPEN = OPEN;
  /** Ready state after close has started.
   *
   * ```ts no_run
   * if (conn.readyState === WebSocketConnection.CLOSING) console.log('closing');
   * ```
   */
  static readonly CLOSING = CLOSING;
  /** Ready state after the connection is closed.
   *
   * ```ts no_run
   * if (conn.readyState === WebSocketConnection.CLOSED) console.log('closed');
   * ```
   */
  static readonly CLOSED = CLOSED;
  /** HTTP protocols this takeover can run under.
   *
   * WebSocketConnection currently supports HTTP/1.1 upgrade takeovers.
   *
   * ```ts no_run
   * console.log(conn.compatibleProtocols.has('http/1.1'));
   * ```
   */
  readonly compatibleProtocols: ReadonlySet<string> = new Set(['http/1.1']);
  // ── State ──────────────────────────────────────────────────────────────────
  #role: 'client' | 'server' = 'client';
  #readyState: number = CONNECTING;
  #url: string = '';
  #origin: string | null = null;
  #protocol: string = '';
  #extensions: string = '';
  #perMessageDeflate: boolean = false;
  #perMessageInflater: ZlibRawMessageInflater | null = null;
  #maxPayloadSize: number = DEFAULT_MAX_PAYLOAD;
  #ownsSocket: boolean = false;
  // ── I/O ────────────────────────────────────────────────────────────────────
  #rawReader: BufferedBytesReader | null = null;
  /**
   * Cancellation for connect work that precedes a socket -- currently the DNS
   * lookup. `#teardown()` can close a reader, but before one exists a name
   * resolution in flight would keep its UDP socket and retry timer alive for
   * the rest of the resolver's schedule.
   *
   * @internal
   */
  readonly #connectAbort: AbortController = new AbortController();
  #rawWriter: BytesWriter | null = null;
  #socket: Socket | null = null;
  // Serialised write queue: each enqueued fn runs after the previous one.
  #writeQueue = new SerialExecutor();
  // Bytes currently buffered in the write queue (best-effort bufferedAmount).
  #bufferedBytes: number = 0;
  // ── Handshake ──────────────────────────────────────────────────────────────
  #handshakeBytes: Uint8Array | null = null;
  // ── Close state ────────────────────────────────────────────────────────────
  #closeSent: boolean = false;
  #closeReceived: {
    code: number;
    reason: string;
  } | null = null;
  #closeResolve: (() => void) | null = null;
  #closePromise: Promise<void> = Promise.resolve();
  // ── Async iterator ─────────────────────────────────────────────────────────
  #msgQueue: WebSocketMessage[] = [];
  #msgWaiters: Array<(r: IteratorResult<WebSocketMessage>) => void> = [];
  #hasIterator = false;
  #messageListeners = new Map<EventCallback, Set<boolean>>();
  #onceMessageListeners = new Map<EventCallback, Set<boolean>>();
  // ── IDL attribute callbacks ─────────────────────────────────────────────────
  #onopen: ((e: Event) => void) | null = null;
  #onmessage: ((e: MessageEvent) => void) | null = null;
  #onerror: ((e: ErrorEvent) => void) | null = null;
  #onclose: ((e: CloseEvent) => void) | null = null;
  // ---------------------------------------------------------------------------
  // Constructor (private — use static factories)
  // ---------------------------------------------------------------------------
  /**
   * Create an unconnected WebSocketConnection.
   *
   * Prefer `connect()` or `accept()` because the constructor does not perform a
   * handshake or attach I/O.
   *
   * ```ts no_run
   * const conn = new WebSocketConnection();
   * ```
   */
  constructor() {
    super();
  }
  // ---------------------------------------------------------------------------
  // Public state
  // ---------------------------------------------------------------------------
  /** Role: `client` sends masked frames; `server` sends unmasked frames.
   *
   * ```ts no_run
   * console.log(conn.role);
   * ```
   */
  get role(): 'client' | 'server' {
    return this.#role;
  }
  /** Current ready state.
   *
   * ```ts no_run
   * console.log(conn.readyState);
   * ```
   */
  get readyState(): number {
    return this.#readyState;
  }
  /** WebSocket URL string for this connection.
   *
   * ```ts no_run
   * console.log(conn.url);
   * ```
   */
  get url(): string {
    return this.#url;
  }
  /** Negotiated subprotocol, or an empty string.
   *
   * ```ts no_run
   * console.log(conn.protocol || 'none');
   * ```
   */
  get protocol(): string {
    return this.#protocol;
  }
  /** Negotiated extension string.
   *
   * ```ts no_run
   * console.log(conn.extensions);
   * ```
   */
  get extensions(): string {
    return this.#extensions;
  }
  /** Best-effort count of bytes queued for writing.
   *
   * ```ts no_run
   * console.log(conn.bufferedAmount);
   * ```
   */
  get bufferedAmount(): number {
    return this.#bufferedBytes;
  }
  /** The underlying socket, available once `open` fires and `null` before that.
   *
   * ```ts no_run
   * conn.onopen = () => console.log(conn.socket?.fd);
   * ```
   */
  get socket(): Socket | null {
    return this.#socket;
  }
  /** Callback for `open` events.
   *
   * ```ts no_run
   * conn.onopen = () => conn.send('hello');
   * ```
   */
  get onopen() {
    return this.#onopen;
  }
  /** Callback for `message` events.
   *
   * ```ts no_run
   * conn.onmessage = (event) => console.log(event.data);
   * ```
   */
  get onmessage() {
    return this.#onmessage;
  }
  /** Callback for `error` events.
   *
   * ```ts no_run
   * conn.onerror = (event) => console.log(event.error);
   * ```
   */
  get onerror() {
    return this.#onerror;
  }
  /** Callback for `close` events.
   *
   * ```ts no_run
   * conn.onclose = (event) => console.log(event.code);
   * ```
   */
  get onclose() {
    return this.#onclose;
  }
  /** Set the `open` callback, or `null` to clear it.
   *
   * ```ts no_run
   * conn.onopen = null;
   * ```
   */
  set onopen(fn: ((e: Event) => void) | null) {
    if (this.#onopen !== null) this.removeEventListener('open', this.#onopen as any);
    this.#onopen = typeof fn === 'function' ? fn : null;
    if (this.#onopen !== null) this.addEventListener('open', this.#onopen as any);
  }
  /** Set the `message` callback, or `null` to clear it.
   *
   * ```ts no_run
   * conn.onmessage = null;
   * ```
   */
  set onmessage(fn: ((e: MessageEvent) => void) | null) {
    if (this.#onmessage !== null) this.removeEventListener('message', this.#onmessage as any);
    this.#onmessage = typeof fn === 'function' ? fn : null;
    if (this.#onmessage !== null) this.addEventListener('message', this.#onmessage as any);
  }
  /** Set the `error` callback, or `null` to clear it.
   *
   * ```ts no_run
   * conn.onerror = null;
   * ```
   */
  set onerror(fn: ((e: ErrorEvent) => void) | null) {
    if (this.#onerror !== null) this.removeEventListener('error', this.#onerror as any);
    this.#onerror = typeof fn === 'function' ? fn : null;
    if (this.#onerror !== null) this.addEventListener('error', this.#onerror as any);
  }
  /** Set the `close` callback, or `null` to clear it.
   *
   * ```ts no_run
   * conn.onclose = null;
   * ```
   */
  set onclose(fn: ((e: CloseEvent) => void) | null) {
    if (this.#onclose !== null) this.removeEventListener('close', this.#onclose as any);
    this.#onclose = typeof fn === 'function' ? fn : null;
    if (this.#onclose !== null) this.addEventListener('close', this.#onclose as any);
  }
  // ---------------------------------------------------------------------------
  // Public send / close API
  // ---------------------------------------------------------------------------
  /**
   * Send a text, binary, or Blob message.
   * Returns a Promise that resolves when the frame has been written.
   * Throws if readyState is CONNECTING; silently returns if CLOSING or CLOSED.
   *
   * ```ts no_run
   * await conn.send('hello');
   * await conn.send(new Uint8Array([1, 2, 3]));
   * ```
   */
  send(data: string | ArrayBuffer | ArrayBufferView | Blob): Promise<void> {
    if (this.#readyState === CONNECTING) {
      throw new DOMException('WebSocket is not yet open', 'InvalidStateError');
    }
    if (this.#readyState !== OPEN) return Promise.resolve();
    let payload: Uint8Array;
    let opcode: number;
    if (typeof data === 'string') {
      payload = encodeUtf8(data);
      opcode = OP_TEXT;
    } else if (data instanceof Blob) {
      // Queue async blob read, then frame
      return this.#enqueue(async () => {
        const ab = await data.arrayBuffer();
        const pl = new Uint8Array(ab);
        await this.#writeFrame(OP_BINARY, pl);
      }, data.size);
    } else if (data instanceof ArrayBuffer) {
      payload = new Uint8Array(data);
      opcode = OP_BINARY;
    } else if (ArrayBuffer.isView(data)) {
      payload = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      opcode = OP_BINARY;
    } else {
      const err = new Error('send: unsupported data type');
      err.name = 'TypeError';
      throw err;
    }
    return this.#enqueue(() => this.#writeFrame(opcode, payload), payload.byteLength);
  }
  /**
   * Send a PING control frame. The peer should respond with a PONG.
   * Payload must be ≤ 125 bytes.
   *
   * ```ts no_run
   * await conn.ping(new Uint8Array([1]));
   * ```
   */
  ping(data?: Uint8Array): Promise<void> {
    if (this.#readyState !== OPEN) return Promise.resolve();
    const payload = data ?? new Uint8Array(0);
    if (payload.byteLength > 125) throw new Error('ping: payload must be ≤ 125 bytes');
    return this.#enqueue(() => this.#writeFrame(OP_PING, payload));
  }
  /**
   * Send a PONG control frame.
   * Payload must be ≤ 125 bytes.
   *
   * ```ts no_run
   * await conn.pong();
   * ```
   */
  pong(data?: Uint8Array): Promise<void> {
    if (this.#readyState !== OPEN) return Promise.resolve();
    const payload = data ?? new Uint8Array(0);
    if (payload.byteLength > 125) throw new Error('pong: payload must be ≤ 125 bytes');
    return this.#enqueue(() => this.#writeFrame(OP_PONG, payload));
  }
  /**
   * Initiate the WebSocket close handshake.
   *
   * `code` defaults to 1000 and must be 1000 or 3000-4999. `reason` must encode
   * to at most 123 UTF-8 bytes. Resolves when the peer close arrives or the
   * close timeout tears down the socket. Closing while still CONNECTING fails
   * the connection at once: the lookup, connect, or upgrade in flight is
   * abandoned and `close` fires with code 1006.
   *
   * ```ts no_run
   * await conn.close(1000, 'done');
   * ```
   */
  async close(code?: number, reason?: string): Promise<void> {
    if (code !== undefined) {
      code = Number(code);
      if (!validApplicationCloseCode(code)) {
        throw new DOMException('Invalid WebSocket close code: ' + code, 'InvalidAccessError');
      }
    }
    const reasonBytes = reason !== undefined ? encodeUtf8(String(reason)) : new Uint8Array(0);
    if (reasonBytes.byteLength > 123) {
      throw new DOMException(
        'WebSocket close reason too long (max 123 UTF-8 bytes)',
        'SyntaxError',
      );
    }
    if (this.#readyState === CLOSING || this.#readyState === CLOSED) return;
    await this.#closeHandshake(code, reasonBytes);
  }
  /**
   * Start the closing handshake with 1001 Going Away, the code a server sends
   * when it shuts down (RFC 6455 §7.4.1). Applications cannot send 1001
   * through `close()`; `serve()` uses this on shutdown. Resolves like
   * `close()`.
   *
   * @internal
   *
   * ```ts no_run
   * await conn._closeGoingAway('Server shutting down');
   * ```
   */
  async _closeGoingAway(reason: string = ''): Promise<void> {
    if (this.#readyState === CLOSING || this.#readyState === CLOSED) return;
    await this.#closeHandshake(1001, encodeUtf8(reason).subarray(0, 123));
  }
  async #closeHandshake(code: number | undefined, reasonBytes: Uint8Array): Promise<void> {
    // Nothing to hand-shake yet: fail the connection so the lookup, connect,
    // or upgrade in flight is abandoned rather than left running to its end.
    if (this.#readyState === CONNECTING) {
      this.#teardown();
      return;
    }
    this.#readyState = CLOSING;
    this.#closeSent = true;
    let payload: Uint8Array;
    if (code === undefined && reasonBytes.byteLength === 0) {
      payload = new Uint8Array(0);
    } else {
      const effectiveCode = code ?? 1000;
      payload = new Uint8Array(2 + reasonBytes.byteLength);
      payload[0] = (effectiveCode >>> 8) & 255;
      payload[1] = effectiveCode & 255;
      payload.set(reasonBytes, 2);
    }
    await this.#enqueue(() => this.#writeFrame(OP_CLOSE, payload));
    // Wait for peer CLOSE echo (or timeout)
    const closeTimer = loop.timeout(CLOSE_TIMEOUT_MS);
    await Promise.race([
      this.#closePromise,
      closeTimer.then(() => {
        if (this.#readyState !== CLOSED) this.#teardown();
      }),
    ]);
    closeTimer.cancel();
  }
  /**
   * Run the close handshake when leaving an `await using` scope.
   *
   * Equivalent to `close()` with the default code 1000 and no reason.
   *
   * ```ts no_run
   * await using conn = WebSocketConnection.connect('wss://example.com/ws');
   * ```
   */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
  // ---------------------------------------------------------------------------
  // Async iterator (alternative to events)
  // ---------------------------------------------------------------------------
  /**
   * Iterate received WebSocket messages.
   *
   * The iterator completes when the connection reaches CLOSED. Returning from
   * the iterator does not close the WebSocket.
   *
   * ```ts no_run
   * for await (const message of conn) console.log(message.data);
   * ```
   */
  override addEventListener(
    type: string,
    callback: EventCallback | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    super.addEventListener(type, callback, options);
    if (
      String(type) === 'message' &&
      callback !== null &&
      (typeof callback === 'function' || typeof (callback as any)?.handleEvent === 'function')
    ) {
      const signal = options != null && typeof options === 'object' ? options.signal : undefined;
      if (signal != null && signal.aborted) return;
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      const once = typeof options === 'object' && options !== null ? Boolean(options.once) : false;
      const listener = callback;
      let caps = this.#messageListeners.get(listener);
      if (caps === undefined) {
        caps = new Set();
        this.#messageListeners.set(listener, caps);
      }
      if (!caps.has(capture)) {
        caps.add(capture);
        if (once) {
          let onceCaps = this.#onceMessageListeners.get(listener);
          if (onceCaps === undefined) {
            onceCaps = new Set();
            this.#onceMessageListeners.set(listener, onceCaps);
          }
          onceCaps.add(capture);
        }
      }
      // Event-driven consumers do not drain `#msgQueue`; discard any buffered
      // messages if no async iterator has been requested.
      if (!this.#hasIterator) this.#msgQueue.length = 0;
    }
  }
  override removeEventListener(
    type: string,
    callback: EventCallback,
    options?: boolean | AddEventListenerOptions,
  ): void {
    super.removeEventListener(type, callback, options);
    if (String(type) === 'message' && callback != null) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      const caps = this.#messageListeners.get(callback);
      if (caps !== undefined) {
        caps.delete(capture);
        if (caps.size === 0) this.#messageListeners.delete(callback);
      }
      const onceCaps = this.#onceMessageListeners.get(callback);
      if (onceCaps !== undefined) {
        onceCaps.delete(capture);
        if (onceCaps.size === 0) this.#onceMessageListeners.delete(callback);
      }
    }
  }
  [Symbol.asyncIterator](): AsyncIterator<WebSocketMessage> {
    this.#hasIterator = true;
    const self = this;
    return {
      next(): Promise<IteratorResult<WebSocketMessage>> {
        if (self.#msgQueue.length > 0) {
          return Promise.resolve({
            done: false,
            value: self.#msgQueue.shift()!,
          });
        }
        if (self.#readyState === CLOSED) {
          return Promise.resolve({
            done: true,
            value: undefined as unknown as WebSocketMessage,
          });
        }
        return new Promise((resolve) => self.#msgWaiters.push(resolve));
      },
      return(): Promise<IteratorResult<WebSocketMessage>> {
        return Promise.resolve({
          done: true,
          value: undefined as unknown as WebSocketMessage,
        });
      },
    };
  }
  // ---------------------------------------------------------------------------
  // Static factories
  // ---------------------------------------------------------------------------
  /**
   * SERVER FACTORY — Synchronously validate an HTTP upgrade request and return
   * a WebSocketConnection in the CONNECTING state. The 'open' event fires after
   * serve() writes the 101 response and hands over the socket.
   *
   * Throws a plain Error (name='SyntaxError') if the request is not a valid
   * WebSocket upgrade. The handler can catch this and return a 400 Response.
   *
   * ```ts no_run
   * import { serve } from 'fino:net/http/server';
   *
   * serve({ port: 3000 }, async (incoming) => {
   *   if (incoming.kind === 'websocket') {
   *     const ws = await incoming.accept({ protocol: 'chat.v1' });
   *     ws.addEventListener('message', (e) => ws.send(`echo: ${e.data}`));
   *     return;
   *   }
   *   await incoming.reject(new Response('hello'));
   * });
   * ```
   */
  static accept(
    req: {
      method: string;
      url: string;
      headers: Headers;
    },
    opts: WebSocketAcceptOptions = {},
  ): WebSocketConnection {
    // Validate request
    if (req.method !== 'GET') {
      throw Object.assign(new Error('WebSocket upgrade requires GET'), { name: 'SyntaxError' });
    }
    const upgrade = (req.headers.get('upgrade') ?? '').toLowerCase().trim();
    if (upgrade !== 'websocket') {
      throw Object.assign(new Error('Missing or invalid Upgrade: websocket header'), {
        name: 'SyntaxError',
      });
    }
    const connection = req.headers.get('connection');
    if (!_headerTokenList(connection).some((t: string) => t.toLowerCase() === 'upgrade')) {
      throw Object.assign(new Error('Missing Connection: Upgrade header'), { name: 'SyntaxError' });
    }
    const version = req.headers.get('sec-websocket-version') ?? '';
    if (version !== '13') {
      throw Object.assign(new Error('WebSocket version must be 13'), { name: 'SyntaxError' });
    }
    const clientKey = req.headers.get('sec-websocket-key') ?? '';
    if (!clientKey) {
      throw Object.assign(new Error('Missing Sec-WebSocket-Key header'), { name: 'SyntaxError' });
    }
    // Negotiate subprotocol
    const offered = _headerTokenList(req.headers.get('sec-websocket-protocol'));
    let negotiated: string | null = null;
    if (opts.selectProtocol) {
      negotiated = opts.selectProtocol(offered);
    } else if (opts.protocol) {
      if (offered.length > 0 && !offered.includes(opts.protocol)) {
        throw Object.assign(
          new Error('Requested protocol "' + opts.protocol + '" not offered by client'),
          { name: 'SyntaxError' },
        );
      }
      negotiated = opts.protocol;
    }
    // Compute accept hash
    const acceptValue = acceptHash(clientKey);
    const negotiatedExtensions = perMessageDeflateResponse(
      req.headers.get('sec-websocket-extensions'),
    );
    // Build 101 response bytes
    let resp =
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' +
      acceptValue +
      '\r\n';
    if (negotiated) resp += 'Sec-WebSocket-Protocol: ' + negotiated + '\r\n';
    if (negotiatedExtensions) resp += 'Sec-WebSocket-Extensions: ' + negotiatedExtensions + '\r\n';
    resp += '\r\n';
    const conn = new WebSocketConnection();
    conn.#role = 'server';
    conn.#readyState = CONNECTING;
    conn.#url = req.url;
    conn.#protocol = negotiated ?? '';
    conn.#extensions = negotiatedExtensions;
    conn.#perMessageDeflate = negotiatedExtensions !== '';
    conn.#perMessageInflater = conn.#perMessageDeflate ? new ZlibRawMessageInflater() : null;
    conn.#maxPayloadSize = opts.maxPayloadSize ?? DEFAULT_MAX_PAYLOAD;
    conn.#ownsSocket = false;
    conn.#handshakeBytes = encodeUtf8(resp);
    const done = new Promise<void>((resolve) => {
      conn.#closeResolve = resolve;
    });
    conn.#closePromise = done;
    return conn;
  }
  /**
   * CLIENT FACTORY — Open a WebSocket connection to a remote URL.
   * Returns a WebSocketConnection immediately in the CONNECTING state.
   * The 'open' event fires when the handshake completes; 'error' + 'close'
   * fire if the connection fails.
   *
   * ```ts no_run
   * import { WebSocketConnection } from 'fino:net/http/websocket';
   *
   * const ws = WebSocketConnection.connect('wss://example.com/chat', {
   *   protocols: ['chat.v1'],
   * });
   * ws.addEventListener('open',    () => ws.send('hello'));
   * ws.addEventListener('message', (e) => console.log(e.data));
   * ```
   */
  static connect(url: string | URL, opts: WebSocketConnectOptions = {}): WebSocketConnection {
    let parsed: URL;
    try {
      parsed = new URL(String(url));
    } catch {
      throw new DOMException('The WebSocket URL is invalid', 'SyntaxError');
    }
    const isWss = parsed.protocol === 'wss:';
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
      throw new DOMException('WebSocket URL must use ws: or wss: scheme', 'SyntaxError');
    }
    if (parsed.hash !== '') {
      throw new DOMException('WebSocket URL must not have a fragment identifier', 'SyntaxError');
    }
    if (parsed.port !== '' && BLOCKED_HTTP_PORTS.has(Number(parsed.port))) {
      throw new DOMException(`WebSocket port ${parsed.port} is blocked`, 'SecurityError');
    }
    // Normalize protocols and validate RFC 6455 token characters (RFC 9110 §5.6.2).
    const rawProtocols = opts.protocols ?? [];
    const protocols = Array.isArray(rawProtocols)
      ? rawProtocols.map((item) => String(item))
      : [String(rawProtocols)];
    const protoSet = new Set<string>();
    const tokenRe = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
    for (const p of protocols) {
      if (!tokenRe.test(p)) {
        throw new DOMException('Invalid WebSocket subprotocol: ' + p, 'SyntaxError');
      }
      if (protoSet.has(p)) {
        throw new DOMException('Duplicate WebSocket subprotocol: ' + p, 'SyntaxError');
      }
      protoSet.add(p);
    }
    const conn = new WebSocketConnection();
    conn.#role = 'client';
    conn.#readyState = CONNECTING;
    conn.#url = parsed.href;
    conn.#protocol = '';
    conn.#extensions = '';
    conn.#maxPayloadSize = opts.maxPayloadSize ?? DEFAULT_MAX_PAYLOAD;
    conn.#ownsSocket = true;
    const done = new Promise<void>((resolve) => {
      conn.#closeResolve = resolve;
    });
    conn.#closePromise = done;
    // Launch async connection; errors are surfaced as 'error'+'close' events.
    conn.#doConnect(parsed, isWss, protocols, opts).catch(() => {});
    return conn;
  }
  // ---------------------------------------------------------------------------
  // Internal: serve() integration — called by _handleConnection
  // ---------------------------------------------------------------------------
  /**
   * Hand over an existing reader/writer from _handleConnection to this
   * WebSocketConnection. Writes the pre-computed 101 handshake, transitions
   * to OPEN, dispatches 'open', and starts the frame read pump.
   *
   * Returns a Promise that resolves when the WebSocket is fully closed.
   * `serve()` awaits this before running its `finally` (which closes r/w).
   *
   * @internal — not part of the public API surface.
   *
   * ```ts no_run
   * await conn._takeOver(reader, writer);
   * ```
   */
  _takeOver(reader: BytesReader, writer: BytesWriter): Promise<void> {
    const done = this.#closePromise;
    void (async () => {
      try {
        // The application can close the connection before serve() hands the
        // socket over. A 101 would then open a WebSocket nobody serves, so
        // finish closing instead and let serve() close the socket.
        if (this.#readyState !== CONNECTING) {
          this.#teardown();
          return;
        }
        // Write the pre-computed 101 response
        await writer.write(this.#handshakeBytes!);
        await writer.flush();
        this.#handshakeBytes = null;
        if (this.#readyState !== CONNECTING) {
          this.#teardown();
          return;
        }
        this.#rawReader = BufferedBytesReader.fromBytes(reader);
        this.#rawWriter = writer;
        this.#attach();
      } catch (err) {
        this.#fireError(err);
        this.#teardown();
      }
    })();
    return done;
  }
  // ---------------------------------------------------------------------------
  // Private: connection setup
  // ---------------------------------------------------------------------------
  async #doConnect(
    parsed: InstanceType<typeof URL>,
    isWss: boolean,
    protocols: string[],
    opts: WebSocketConnectOptions,
  ): Promise<void> {
    const hostname = parsed.hostname;
    const port = parsed.port ? parseInt(parsed.port, 10) : isWss ? 443 : 80;
    const path = parsed.pathname + parsed.search || '/';
    let reader: BytesReader | null = null;
    let writer: BytesWriter | null = null;
    let sock: Socket | null = null;
    try {
      // DNS, Happy Eyeballs TCP, and TLS
      sock = (await dial({
        hostname,
        port,
        tls: isWss ? {} : null,
        signal: this.#connectAbort.signal,
      })) as Socket;
      if (this.#readyState === CLOSED) {
        sock.close();
        return;
      }
      this.#socket = sock;
      [reader, writer] = sock.split();
      // Build upgrade request
      const key = handshakeKey();
      const hostHeader = parsed.port ? `${hostname}:${parsed.port}` : hostname;
      let reqStr = `GET ${path} HTTP/1.1\r\n`;
      reqStr += `Host: ${hostHeader}\r\n`;
      reqStr += `Upgrade: websocket\r\n`;
      reqStr += `Connection: Upgrade\r\n`;
      reqStr += `Sec-WebSocket-Key: ${key}\r\n`;
      reqStr += `Sec-WebSocket-Version: 13\r\n`;
      if (protocols.length > 0) {
        reqStr += `Sec-WebSocket-Protocol: ${protocols.join(', ')}\r\n`;
      }
      if (opts.headers) {
        const extraHeaders = new Headers(opts.headers);
        for (const [name, value] of extraHeaders) {
          reqStr += `${name}: ${value}\r\n`;
        }
      }
      reqStr += '\r\n';
      await writer.write(encodeUtf8(reqStr));
      await writer.flush();
      if (this.#readyState === CLOSED) return;
      // Parse HTTP 101 response.
      // BufferedBytesReader.readUntil() preserves any bytes arriving in the
      // same TCP segment as the 101 headers for the frame pump.
      const bufferedReader = BufferedBytesReader.fromBytes(reader);
      reader = bufferedReader;
      const { status, headers: respHeaders } = await readUpgradeResponse(bufferedReader);
      if (this.#readyState === CLOSED) return;
      if (status !== 101) {
        throw new Error('WebSocket handshake failed: server returned ' + status);
      }
      const upgradeHdr = (respHeaders.get('upgrade') ?? '').toLowerCase().trim();
      if (upgradeHdr !== 'websocket') {
        throw new Error('WebSocket handshake failed: missing or invalid Upgrade header');
      }
      const connHdr = respHeaders.get('connection') ?? null;
      if (!_headerTokenList(connHdr).some((t: string) => t.toLowerCase() === 'upgrade')) {
        throw new Error('WebSocket handshake failed: missing Connection: Upgrade');
      }
      const acceptHdr = respHeaders.get('sec-websocket-accept') ?? '';
      if (acceptHdr !== acceptHash(key)) {
        throw new Error('WebSocket handshake failed: invalid Sec-WebSocket-Accept');
      }
      const serverProto = (respHeaders.get('sec-websocket-protocol') ?? '').trim();
      if (serverProto && !protocols.includes(serverProto)) {
        throw new Error(
          'WebSocket handshake failed: server offered unrecognized protocol: ' + serverProto,
        );
      }
      const serverExt = (respHeaders.get('sec-websocket-extensions') ?? '').trim();
      if (serverExt) {
        throw new Error(
          'WebSocket handshake failed: server offered unsupported extensions: ' + serverExt,
        );
      }
      this.#protocol = serverProto;
      this.#rawReader = bufferedReader;
      this.#rawWriter = writer;
      this.#attach();
    } catch (err) {
      if (reader)
        try {
          reader.close();
        } catch (_) {}
      if (writer)
        try {
          writer.close();
        } catch (_) {}
      this.#socket = null;
      // A lookup we aborted ourselves is teardown, not a connection error.
      if (!this.#connectAbort.signal.aborted) this.#fireError(err);
      this.#teardown();
    }
  }
  #attach(): void {
    this.#readyState = OPEN;
    queueMicrotask(() => {
      const e = new Event('open');
      this.dispatchEvent(e);
    });
    this.#readPump().catch(() => {});
  }
  // ---------------------------------------------------------------------------
  // Private: write queue
  // ---------------------------------------------------------------------------
  #enqueue(fn: () => Promise<void>, bytes: number = 0): Promise<void> {
    this.#bufferedBytes += bytes;
    return this.#writeQueue.run(async () => {
      try {
        await fn();
      } finally {
        this.#bufferedBytes -= bytes;
      }
    });
  }
  async #writeFrame(opcode: number, payload: Uint8Array, mask?: boolean): Promise<void> {
    const shouldMask = mask !== undefined ? mask : this.#role === 'client';
    const frame = encodeFrame(opcode, payload, shouldMask);
    await this.#rawWriter!.write(frame);
    await this.#rawWriter!.flush();
  }
  // ---------------------------------------------------------------------------
  // Private: read pump
  // ---------------------------------------------------------------------------
  async #readPump(): Promise<void> {
    const reader = this.#rawReader!;
    let buf: Uint8Array = EMPTY_BYTES;
    let pos = 0;
    let end = 0;
    const hdrScratch = new Uint8Array(8);
    const maskScratch = new Uint8Array(4);

    async function fillChunk(): Promise<boolean> {
      if (!reader.closed && reader.buffered > 0) {
        buf = reader.takeBuffered(reader.buffered);
        pos = 0;
        end = buf.byteLength;
        return true;
      }
      while (true) {
        const res = await reader.read();
        if (res.done || res.value === undefined) return false;
        if (res.value.byteLength > 0) {
          buf = res.value;
          pos = 0;
          end = buf.byteLength;
          return true;
        }
      }
    }

    async function readIntoScratch(dst: Uint8Array, n: number): Promise<boolean> {
      let off = 0;
      while (off < n) {
        const avail = end - pos;
        if (avail > 0) {
          const take = Math.min(avail, n - off);
          dst.set(buf.subarray(pos, pos + take), off);
          pos += take;
          off += take;
          if (off === n) return true;
        }
        if (!(await fillChunk())) return false;
      }
      return true;
    }

    // Fragment reassembly state
    let fragOpcode = -1;
    let fragParts: Uint8Array[] = [];
    let fragSize = 0;
    let fragCompressed = false;
    let fragTextDecoder: TextDecoder | null = null;
    let fragTextChunks: string[] = [];
    try {
      while (true) {
        // Read 2-byte frame header (synchronous fast path when buffered)
        let b0: number;
        let b1: number;
        if (end - pos >= 2) {
          b0 = buf[pos]!;
          b1 = buf[pos + 1]!;
          pos += 2;
        } else {
          if (!(await readIntoScratch(hdrScratch, 2))) break;
          b0 = hdrScratch[0]!;
          b1 = hdrScratch[1]!;
        }
        const fin = (b0 & 128) !== 0;
        const rsv = b0 & 112;
        const opcode = b0 & 15;
        const masked = (b1 & 128) !== 0;
        const lenCode = b1 & 127;
        const rsv1 = (rsv & 64) !== 0;
        const unexpectedRsv = rsv & 48;
        if (unexpectedRsv !== 0) {
          await this.#failProtocol(1002, 'Unexpected RSV bits');
          break;
        }
        // Validate opcode: 0x0–0x2 (data), 0x8–0xA (control); others reserved
        const isControl = opcode >= 8;
        if ((opcode > 2 && opcode < 8) || opcode > 10) {
          await this.#failProtocol(1002, 'Unknown opcode: 0x' + opcode.toString(16));
          break;
        }
        // Control frame constraints (RFC 6455 §5.5)
        if (isControl) {
          if (rsv1) {
            await this.#failProtocol(1002, 'Control frames must not set RSV bits');
            break;
          }
          if (!fin) {
            await this.#failProtocol(1002, 'Control frames must not be fragmented');
            break;
          }
          if (lenCode > 125) {
            await this.#failProtocol(1002, 'Control frame payload exceeds 125 bytes');
            break;
          }
        }
        if (opcode === OP_CONTINUATION && rsv1) {
          await this.#failProtocol(1002, 'CONTINUATION frames must not set RSV1');
          break;
        }
        if ((opcode === OP_TEXT || opcode === OP_BINARY) && rsv1 && !this.#perMessageDeflate) {
          await this.#failProtocol(1002, 'RSV1 requires negotiated permessage-deflate');
          break;
        }
        // Masking enforcement
        if (this.#role === 'server' && !masked) {
          await this.#failProtocol(1002, 'Frames from client must be masked');
          break;
        }
        if (this.#role === 'client' && masked) {
          await this.#failProtocol(1002, 'Frames from server must not be masked');
          break;
        }
        // Extended payload length (RFC 6455 §5.2 requires minimal encoding)
        let payloadLen: number;
        if (lenCode <= 125) {
          payloadLen = lenCode;
        } else if (lenCode === 126) {
          if (end - pos >= 2) {
            payloadLen = (buf[pos]! << 8) | buf[pos + 1]!;
            pos += 2;
          } else {
            if (!(await readIntoScratch(hdrScratch, 2))) break;
            payloadLen = (hdrScratch[0]! << 8) | hdrScratch[1]!;
          }
          if (payloadLen < 126) {
            await this.#failProtocol(1002, 'Non-minimal 16-bit payload length encoding');
            break;
          }
        } else {
          // 8-byte length
          let extBuf: Uint8Array;
          let extOff: number;
          if (end - pos >= 8) {
            extBuf = buf;
            extOff = pos;
            pos += 8;
          } else {
            if (!(await readIntoScratch(hdrScratch, 8))) break;
            extBuf = hdrScratch;
            extOff = 0;
          }
          if (extBuf[extOff]! & 128) {
            await this.#failProtocol(1009, 'Payload length most-significant bit is set');
            break;
          }
          payloadLen =
            extBuf[extOff]! * 72057594037927940 +
            extBuf[extOff + 1]! * 281474976710656 +
            extBuf[extOff + 2]! * 1099511627776 +
            extBuf[extOff + 3]! * 4294967296 +
            extBuf[extOff + 4]! * 16777216 +
            extBuf[extOff + 5]! * 65536 +
            extBuf[extOff + 6]! * 256 +
            extBuf[extOff + 7]!;
          if (payloadLen <= 65535) {
            await this.#failProtocol(1002, 'Non-minimal 64-bit payload length encoding');
            break;
          }
        }
        // Enforce max payload size both per frame and cumulatively across fragments
        const nextTotalSize = opcode === OP_CONTINUATION ? fragSize + payloadLen : payloadLen;
        if (payloadLen > this.#maxPayloadSize || nextTotalSize > this.#maxPayloadSize) {
          await this.#failProtocol(
            1009,
            'Payload exceeds maxPayloadSize (' + this.#maxPayloadSize + ' bytes)',
          );
          break;
        }
        // Read mask key
        let maskKey: Uint8Array | null = null;
        if (masked) {
          if (end - pos >= 4) {
            maskScratch[0] = buf[pos]!;
            maskScratch[1] = buf[pos + 1]!;
            maskScratch[2] = buf[pos + 2]!;
            maskScratch[3] = buf[pos + 3]!;
            pos += 4;
          } else {
            if (!(await readIntoScratch(maskScratch, 4))) break;
          }
          maskKey = maskScratch;
        }
        // Read payload
        let payload: Uint8Array;
        if (payloadLen === 0) {
          payload = EMPTY_BYTES;
        } else if (end - pos >= payloadLen) {
          payload = buf.slice(pos, pos + payloadLen);
          pos += payloadLen;
        } else {
          payload = new Uint8Array(payloadLen);
          let off = 0;
          const avail = end - pos;
          if (avail > 0) {
            payload.set(buf.subarray(pos, end), 0);
            off = avail;
            pos = 0;
            end = 0;
          }
          while (off < payloadLen) {
            if (!(await fillChunk())) {
              off = -1;
              break;
            }
            const take = Math.min(end - pos, payloadLen - off);
            payload.set(buf.subarray(pos, pos + take), off);
            pos += take;
            off += take;
          }
          if (off < payloadLen) break;
        }
        // Unmask
        if (maskKey !== null) maskInPlace(payload, maskKey);
        // ── Dispatch by opcode ──────────────────────────────────────────────
        if (opcode === OP_PING) {
          this.dispatchEvent(new Event('ping'));
          // Auto-pong: enqueue but don't await (read pump must not block)
          void this.#enqueue(() => this.#writeFrame(OP_PONG, payload, this.#role === 'client'));
          continue;
        }
        if (opcode === OP_PONG) {
          this.dispatchEvent(new Event('pong'));
          continue;
        }
        if (opcode === OP_CLOSE) {
          let code = 1005;
          let reason = '';
          if (payload.byteLength === 1) {
            await this.#failProtocol(1002, 'CLOSE payload length must be 0 or at least 2 bytes');
            break;
          }
          if (payload.byteLength >= 2) {
            code = (payload[0]! << 8) | payload[1]!;
            if (!validReceivedCloseCode(code)) {
              await this.#failProtocol(1002, 'Invalid WebSocket close code: ' + code);
              break;
            }
            if (payload.byteLength > 2) {
              try {
                reason = UTF8_FATAL_DECODER.decode(payload.subarray(2));
              } catch {
                await this.#failProtocol(1007, 'Invalid UTF-8 in WebSocket close reason');
                break;
              }
            }
          }
          this.#closeReceived = {
            code,
            reason,
          };
          // Echo close frame if we haven't initiated one
          if (!this.#closeSent) {
            this.#closeSent = true;
            const echo = payload.byteLength <= 125 ? payload : payload.subarray(0, 125);
            await this.#enqueue(() => this.#writeFrame(OP_CLOSE, echo, this.#role === 'client'));
          }
          break;
        }
        // Data frames: TEXT, BINARY, CONTINUATION
        if (opcode === OP_CONTINUATION) {
          if (fragOpcode === -1) {
            await this.#failProtocol(1002, 'CONTINUATION frame without a preceding data frame');
            break;
          }
          fragSize += payload.byteLength;
          if (fragTextDecoder !== null) {
            try {
              fragTextChunks.push(fragTextDecoder.decode(payload, { stream: !fin }));
            } catch {
              await this.#failProtocol(1007, 'Invalid UTF-8 in text message');
              break;
            }
          } else {
            fragParts.push(payload);
          }
        } else {
          // TEXT or BINARY — must not be in a fragment
          if (fragOpcode !== -1) {
            await this.#failProtocol(1002, 'New data frame received during fragmented message');
            break;
          }
          fragOpcode = opcode;
          fragCompressed = rsv1;
          fragSize += payload.byteLength;
          if (opcode === OP_TEXT && !rsv1 && !fin) {
            // RFC 6455 §8.1: fail fast on invalid UTF-8 in uncompressed fragmented text.
            fragTextDecoder = new TextDecoder('utf-8', { fatal: true });
            fragTextChunks = [];
            try {
              fragTextChunks.push(fragTextDecoder.decode(payload, { stream: true }));
            } catch {
              await this.#failProtocol(1007, 'Invalid UTF-8 in text message');
              break;
            }
          } else {
            fragParts.push(payload);
          }
        }
        // Assemble on FIN
        if (fin) {
          const msgOpcode = fragOpcode;
          const compressed = fragCompressed;
          const streamedText = fragTextDecoder !== null ? fragTextChunks.join('') : null;
          const parts = fragParts;
          const totalSize = fragSize;
          // Reset fragment state before delivery (in case deliver throws)
          fragOpcode = -1;
          fragCompressed = false;
          fragParts = [];
          fragSize = 0;
          fragTextDecoder = null;
          fragTextChunks = [];
          if (streamedText !== null) {
            this.#deliverMessage({
              type: 'text',
              data: streamedText,
            });
            continue;
          }
          let assembled: Uint8Array;
          if (parts.length === 1) {
            assembled = parts[0]!;
          } else {
            assembled = new Uint8Array(totalSize);
            let pos = 0;
            for (const part of parts) {
              assembled.set(part, pos);
              pos += part.byteLength;
            }
          }
          if (compressed) {
            try {
              assembled = this.#perMessageInflater!.inflateMessage(assembled, this.#maxPayloadSize);
            } catch (err) {
              if (err instanceof RangeError) {
                await this.#failProtocol(
                  1009,
                  'Inflated payload exceeds maxPayloadSize (' + this.#maxPayloadSize + ' bytes)',
                );
              } else {
                // RFC 7692 §7.2.2: invalid deflated data fails with 1007.
                await this.#failProtocol(1007, 'Invalid permessage-deflate payload');
              }
              break;
            }
          }
          if (msgOpcode === OP_TEXT) {
            let text: string;
            try {
              text = UTF8_FATAL_DECODER.decode(assembled);
            } catch {
              await this.#failProtocol(1007, 'Invalid UTF-8 in text message');
              break;
            }
            this.#deliverMessage({
              type: 'text',
              data: text,
            });
          } else {
            this.#deliverMessage({
              type: 'binary',
              data: assembled,
            });
          }
        }
      }
    } catch (_err) {
    } finally {
      this.#teardown();
    }
  }
  // ---------------------------------------------------------------------------
  // Private: close / error helpers
  // ---------------------------------------------------------------------------
  async #failProtocol(code: number, reason: string): Promise<void> {
    if (this.#closeSent || this.#readyState === CLOSED) return;
    this.#closeSent = true;
    this.#readyState = CLOSING;
    const reasonBytes = encodeUtf8(reason.substring(0, 123));
    const payload = new Uint8Array(2 + reasonBytes.byteLength);
    payload[0] = (code >>> 8) & 255;
    payload[1] = code & 255;
    payload.set(reasonBytes, 2);
    try {
      await this.#writeFrame(OP_CLOSE, payload, this.#role === 'client');
    } catch (_) {}
  }
  #deliverMessage(msg: WebSocketMessage): void {
    const hasMessageListener = this.#messageListeners.size > 0;
    if (this.#origin === null) {
      try {
        this.#origin = this.#url ? new URL(this.#url).origin : '';
      } catch {
        this.#origin = '';
      }
    }
    const e = new MessageEvent('message', { data: msg.data, origin: this.#origin });
    this.dispatchEvent(e);
    if (this.#onceMessageListeners.size > 0) {
      for (const [cb, onceCaps] of this.#onceMessageListeners) {
        const caps = this.#messageListeners.get(cb);
        if (caps !== undefined) {
          for (const capture of onceCaps) caps.delete(capture);
          if (caps.size === 0) this.#messageListeners.delete(cb);
        }
      }
      this.#onceMessageListeners.clear();
    }
    if (this.#msgWaiters.length > 0) {
      this.#msgWaiters.shift()!({
        done: false,
        value: msg,
      });
    } else if (this.#hasIterator || !hasMessageListener) {
      this.#msgQueue.push(msg);
    }
  }
  #closeIterators(): void {
    for (const resolve of this.#msgWaiters) {
      resolve({
        done: true,
        value: undefined as unknown as WebSocketMessage,
      });
    }
    this.#msgWaiters = [];
  }
  #fireError(err?: unknown): void {
    const e = new ErrorEvent('error', { error: err });
    this.dispatchEvent(e);
  }
  #teardown(): void {
    const alreadyClosed = this.#readyState === CLOSED;
    this.#readyState = CLOSED;
    this.#connectAbort.abort();
    // Still in the upgrade: the socket has no reader for the close below to
    // release, so close it directly or the handshake read waits on the server.
    if (this.#rawReader === null && this.#socket !== null) {
      try {
        this.#socket.close();
      } catch (_) {}
    }
    this.#closeIterators();
    if (!alreadyClosed) {
      const code = this.#closeReceived?.code ?? 1006;
      const reason = this.#closeReceived?.reason ?? '';
      const wasClean = this.#closeSent && this.#closeReceived !== null;
      const e = new CloseEvent('close', {
        code,
        reason,
        wasClean,
      });
      this.dispatchEvent(e);
    }
    try {
      this.#rawReader?.close();
    } catch (_) {}
    try {
      this.#rawWriter?.close();
    } catch (_) {}
    try {
      this.#perMessageInflater?.close();
    } catch (_) {}
    this.#perMessageInflater = null;
    if (this.#closeResolve) {
      this.#closeResolve();
      this.#closeResolve = null;
    }
  }
}
