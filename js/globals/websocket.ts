/**
 * internal:globals/websocket — the WHATWG WebSocket global surface.
 *
 * Implements the browser-compatible `WebSocket` client class along with
 * `CloseEvent` and `ErrorEvent`, delegating framing, handshake, and socket
 * transport to `WebSocketConnection` (`fino:net/http/websocket`) and
 * `internal:net/http/ws-codec`.
 *
 * `internal:globals/global` installs `WebSocket`, `CloseEvent`, and
 * `ErrorEvent` onto `globalThis`, while `fino:net/http/websocket` and
 * `fino:net/http` re-export them so existing module imports continue working
 * with identical class identity.
 *
 * WebSocket API: https://websockets.spec.whatwg.org/
 *
 * ```ts no_run
 * const ws = new WebSocket('wss://example.com/ws', ['chat.v1']);
 * ws.addEventListener('open', () => ws.send('hello'));
 * ws.addEventListener('message', (event) => console.log(event.data));
 * ws.addEventListener('close', (event) => console.log(event.code, event.wasClean));
 * ```
 */
import { patchWebIdlInterface } from 'internal:globals/webidl';
import { encodeUtf8 } from 'internal:encoding';
import { DOMException } from './encoding.ts';
import { EventTarget, Event } from './eventtarget.ts';
import { MessageEvent } from './messaging.ts';
export { MessageEvent } from './messaging.ts';
import { URL } from './url.ts';
import { Blob } from './blob.ts';
import {
  WS_CLOSED as CLOSED,
  WS_CLOSING as CLOSING,
  WS_CONNECTING as CONNECTING,
  WS_OPEN as OPEN,
  parseWebSocketUrl,
  validApplicationCloseCode,
  webSocketSyntaxError,
} from '../internal/net/http/ws-codec.ts';
import { WebSocketConnection } from '../net/http/websocket.ts';

interface CloseEventInit {
  bubbles?: boolean;
  cancelable?: boolean;
  composed?: boolean;
  code?: number;
  reason?: string;
  wasClean?: boolean;
}
interface ErrorEventInit {
  bubbles?: boolean;
  cancelable?: boolean;
  composed?: boolean;
  message?: string;
  filename?: string;
  lineno?: number;
  colno?: number;
  error?: unknown;
}
/**
 * WebSocket close event carrying close code, reason, and cleanliness.
 *
 * Instances are dispatched for both protocol close handshakes and local
 * teardown. Code `1006` may be used internally to report abnormal closure.
 *
 * ```ts no_run
 * ws.onclose = (event) => console.log(event.code, event.reason, event.wasClean);
 * ```
 */
export class CloseEvent extends Event {
  #code: number;
  #reason: string;
  #wasClean: boolean;
  /**
   * Create a close event.
   *
   * Missing fields default to code `0`, empty reason, and `wasClean: false`.
   *
   * ```ts no_run
   * const event = new CloseEvent('close', { code: 1000, reason: 'done', wasClean: true });
   * ```
   */
  constructor(type: string, init?: CloseEventInit) {
    super(type, init);
    this.#code = init?.code !== undefined ? Number(init.code) & 0xffff : 0;
    this.#reason = init?.reason !== undefined ? String(init.reason) : '';
    this.#wasClean = Boolean(init?.wasClean);
  }
  /** Close status code.
   *
   * ```ts no_run
   * console.log(event.code);
   * ```
   */
  get code() {
    return this.#code;
  }
  /** UTF-8 close reason string.
   *
   * ```ts no_run
   * console.log(event.reason);
   * ```
   */
  get reason() {
    return this.#reason;
  }
  /** Whether the close handshake completed cleanly.
   *
   * ```ts no_run
   * console.log(event.wasClean);
   * ```
   */
  get wasClean() {
    return this.#wasClean;
  }
}
/**
 * Error event carrying message, script location, and the underlying error value
 * per HTML §8.1.7.3.1.
 *
 * The `error` value may be any thrown value, or `null` when no concrete error
 * was captured.
 *
 * ```ts no_run
 * ws.onerror = (event) => console.log(event.message, event.error);
 * ```
 */
export class ErrorEvent extends Event {
  #message: string;
  #filename: string;
  #lineno: number;
  #colno: number;
  #error: unknown;
  /**
   * Create an error event.
   *
   * ```ts no_run
   * const event = new ErrorEvent('error', { message: 'failed', error: new Error('failed') });
   * ```
   */
  constructor(type: string, init?: ErrorEventInit) {
    super(type, init);
    this.#message = init?.message !== undefined ? String(init.message) : '';
    this.#filename = init?.filename !== undefined ? String(init.filename) : '';
    this.#lineno = init?.lineno !== undefined ? Number(init.lineno) >>> 0 : 0;
    this.#colno = init?.colno !== undefined ? Number(init.colno) >>> 0 : 0;
    this.#error = init?.error !== undefined ? init.error : null;
  }
  /** Human-readable error message, defaulting to `""`. */
  get message() {
    return this.#message;
  }
  /** URL of the script in which the error occurred, defaulting to `""`. */
  get filename() {
    return this.#filename;
  }
  /** 1-based line number of the error, defaulting to `0`. */
  get lineno() {
    return this.#lineno;
  }
  /** 1-based column number of the error, defaulting to `0`. */
  get colno() {
    return this.#colno;
  }
  /** Underlying error value, or `null`.
   *
   * ```ts no_run
   * console.log(event.error);
   * ```
   */
  get error() {
    return this.#error;
  }
}

// ---------------------------------------------------------------------------
// WebSocket — WHATWG spec-compliant facade
// ---------------------------------------------------------------------------
/**
 * WHATWG-compatible WebSocket facade.
 *
 * For server-side or lower-level control, use `WebSocketConnection` directly.
 * This facade intentionally does not buffer `send()` calls before `OPEN`.
 * Client connections do not offer extensions by default, and use the HTTP/1.1
 * Upgrade path provided by `WebSocketConnection`; HTTP/2 and HTTP/3 WebSocket
 * transports are deferred.
 *
 * ```ts no_run
 * const ws = new WebSocket('wss://example.com/ws', ['chat.v1']);
 * ws.onopen = () => ws.send('hello');
 * ```
 *
 * WebSocket API standard: https://websockets.spec.whatwg.org/
 */
export class WebSocket extends EventTarget {
  /** Ready state before the handshake completes.
   *
   * ```ts no_run
   * if (ws.readyState === WebSocket.CONNECTING) console.log('connecting');
   * ```
   */
  static readonly CONNECTING = CONNECTING;
  /** Ready state while messages can be sent.
   *
   * ```ts no_run
   * if (ws.readyState === WebSocket.OPEN) ws.send('hello');
   * ```
   */
  static readonly OPEN = OPEN;
  /** Ready state after close has started.
   *
   * ```ts no_run
   * if (ws.readyState === WebSocket.CLOSING) console.log('closing');
   * ```
   */
  static readonly CLOSING = CLOSING;
  /** Ready state after the connection is closed.
   *
   * ```ts no_run
   * if (ws.readyState === WebSocket.CLOSED) console.log('closed');
   * ```
   */
  static readonly CLOSED = CLOSED;
  #conn: WebSocketConnection;
  #binaryType: 'blob' | 'arraybuffer' = 'blob';
  #onopen: ((e: Event) => void) | null = null;
  #onmessage: ((e: MessageEvent) => void) | null = null;
  #onerror: ((e: ErrorEvent) => void) | null = null;
  #onclose: ((e: CloseEvent) => void) | null = null;
  /**
   * Create a WebSocket and immediately start connecting.
   *
   * `http:` and `https:` inputs are converted to `ws:` and `wss:`. Relative URLs
   * resolve against `globalThis.location`. URL parse failures, unsupported
   * schemes, fragments, and duplicate requested protocols throw synchronously.
   *
   * ```ts no_run
   * const ws = new WebSocket('wss://example.com/chat', 'chat.v1');
   * ```
   */
  constructor(url: string | URL, protocols?: string | string[]) {
    super();
    const parsed = parseWebSocketUrl(url);
    const origin = parsed.origin;
    this.#conn = WebSocketConnection.connect(parsed, protocols !== undefined ? { protocols } : {});
    // Forward events from the underlying connection
    const self = this;
    this.#conn.addEventListener('open', function wsOpen(e: Event) {
      const fwd = new Event('open');
      self.dispatchEvent(fwd);
    });
    this.#conn.addEventListener('message', function wsMessage(e: Event) {
      const me = e as MessageEvent;
      let data = me.data;
      // Apply binaryType conversion for binary (Uint8Array) data.
      // Default binaryType is 'blob'; 'arraybuffer' delivers a plain ArrayBuffer.
      if (data instanceof Uint8Array) {
        if (self.#binaryType === 'blob') {
          data = new Blob([data]);
        } else {
          // 'arraybuffer': copy into an independent ArrayBuffer
          data = data.slice().buffer as ArrayBuffer;
        }
      }
      const fwd = new MessageEvent('message', { data, origin });
      self.dispatchEvent(fwd);
    });
    this.#conn.addEventListener('error', function wsError(e: Event) {
      const fwd = new ErrorEvent('error', { error: (e as ErrorEvent).error });
      self.dispatchEvent(fwd);
    });
    this.#conn.addEventListener('close', function wsClose(e: Event) {
      const ce = e as CloseEvent;
      const fwd = new CloseEvent('close', {
        code: ce.code,
        reason: ce.reason,
        wasClean: ce.wasClean,
      });
      self.dispatchEvent(fwd);
    });
  }
  // ── Getters ──────────────────────────────────────────────────────────────────
  /** WebSocket URL string.
   *
   * ```ts no_run
   * console.log(ws.url);
   * ```
   */
  get url(): string {
    return this.#conn.url;
  }
  /** Current ready state.
   *
   * ```ts no_run
   * console.log(ws.readyState);
   * ```
   */
  get readyState(): number {
    return this.#conn.readyState;
  }
  /** Best-effort bytes queued for sending.
   *
   * ```ts no_run
   * console.log(ws.bufferedAmount);
   * ```
   */
  get bufferedAmount(): number {
    return this.#conn.bufferedAmount;
  }
  /** Negotiated extensions, currently an empty string.
   *
   * ```ts no_run
   * console.log(ws.extensions);
   * ```
   */
  get extensions(): string {
    return this.#conn.extensions;
  }
  /** Negotiated subprotocol, or an empty string.
   *
   * ```ts no_run
   * console.log(ws.protocol);
   * ```
   */
  get protocol(): string {
    return this.#conn.protocol;
  }
  /** Binary message conversion mode.
   *
   * Defaults to `blob`. Set to `arraybuffer` to receive binary messages as
   * ArrayBuffer values.
   *
   * ```ts no_run
   * ws.binaryType = 'arraybuffer';
   * ```
   */
  get binaryType(): 'blob' | 'arraybuffer' {
    return this.#binaryType;
  }
  /** Set binary message conversion mode.
   *
   * Per WHATWG WebSockets §9.3 / WebIDL enum semantics, invalid values are
   * silently ignored without modifying the current value.
   *
   * ```ts no_run
   * ws.binaryType = 'blob';
   * ```
   */
  set binaryType(v: 'blob' | 'arraybuffer') {
    // Brand check: throws TypeError when called on a non-WebSocket receiver.
    void this.#binaryType;
    if (v !== 'blob' && v !== 'arraybuffer') return;
    this.#binaryType = v;
  }
  /** Callback for `open` events.
   *
   * ```ts no_run
   * ws.onopen = () => ws.send('hello');
   * ```
   */
  get onopen() {
    return this.#onopen;
  }
  /** Callback for `message` events.
   *
   * ```ts no_run
   * ws.onmessage = (event) => console.log(event.data);
   * ```
   */
  get onmessage() {
    return this.#onmessage;
  }
  /** Callback for `error` events.
   *
   * ```ts no_run
   * ws.onerror = (event) => console.log(event.error);
   * ```
   */
  get onerror() {
    return this.#onerror;
  }
  /** Callback for `close` events.
   *
   * ```ts no_run
   * ws.onclose = (event) => console.log(event.code);
   * ```
   */
  get onclose() {
    return this.#onclose;
  }
  /** Set the `open` callback, or `null` to clear it.
   *
   * ```ts no_run
   * ws.onopen = null;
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
   * ws.onmessage = null;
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
   * ws.onerror = null;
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
   * ws.onclose = null;
   * ```
   */
  set onclose(fn: ((e: CloseEvent) => void) | null) {
    if (this.#onclose !== null) this.removeEventListener('close', this.#onclose as any);
    this.#onclose = typeof fn === 'function' ? fn : null;
    if (this.#onclose !== null) this.addEventListener('close', this.#onclose as any);
  }
  // ── send / close (WHATWG spec: synchronous, fire-and-forget) ─────────────────
  /**
   * Queue data to be sent. Throws InvalidStateError if CONNECTING;
   * silently drops if CLOSING or CLOSED.
   *
   * Errors after queuing are surfaced through `error` events, matching the
   * fire-and-forget WHATWG API shape.
   *
   * ```ts no_run
   * ws.send('hello');
   * ws.send(new Uint8Array([1, 2, 3]));
   * ```
   */
  send(data: string | ArrayBuffer | ArrayBufferView | Blob): void {
    if (arguments.length < 1) throw new TypeError('WebSocket.send requires 1 argument');
    if (this.#conn.readyState === CONNECTING) {
      throw new DOMException(
        'WebSocket is not yet open: buffering not supported',
        'InvalidStateError',
      );
    }
    if (this.#conn.readyState !== OPEN) return;
    // Fire and forget — errors are surfaced as 'error' events
    this.#conn.send(data).catch(() => {});
  }
  /**
   * Initiate the close handshake.
   *
   * When `code` is omitted (`undefined`), an empty 0-byte close frame is sent
   * per WHATWG WebSockets §9.3. When provided, `code` must be 1000 or
   * 3000-4999. `reason` must encode to at most 123 UTF-8 bytes. Validation
   * throws synchronously even when `readyState` is `CLOSING` or `CLOSED`.
   *
   * ```ts no_run
   * ws.close(1000, 'done');
   * ```
   */
  close(code?: number, reason?: string): void {
    // Brand check: throws TypeError when called on a non-WebSocket receiver.
    const conn = this.#conn;
    // Validate synchronously before checking readyState (WHATWG WebSockets §9.3).
    if (code !== undefined) {
      code = Number(code);
      if (!validApplicationCloseCode(code)) {
        throw new DOMException('Invalid WebSocket close code: ' + code, 'InvalidAccessError');
      }
    }
    if (reason !== undefined) {
      reason = String(reason);
      const reasonBytes = encodeUtf8(reason);
      if (reasonBytes.byteLength > 123) {
        throw webSocketSyntaxError('WebSocket close reason exceeds 123 UTF-8 bytes');
      }
    }
    const state = conn.readyState;
    if (state === CLOSING || state === CLOSED) return;
    // Fire and forget — close event will fire through the forwarded listener
    conn.close(code, reason).catch(() => {});
  }
  /**
   * Start the close handshake when leaving a `using` scope.
   *
   * Equivalent to `close()` with the default code 1000 and no reason; the
   * handshake completes in the background after the scope exits.
   *
   * ```ts no_run
   * using ws = new WebSocket('wss://example.com/ws');
   * ```
   */
  [Symbol.dispose](): void {
    this.close();
  }
  /**
   * Dispose asynchronously: equivalent to `close()` (through
   * `[Symbol.dispose]()`), so the value also works with `await using`.
   * Repeated disposal is harmless.
   * Like `close()`, it starts the close handshake and does not wait for it.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    this[Symbol.dispose]();
  }
}
patchWebIdlInterface(CloseEvent, {
  tag: 'CloseEvent',
  constructorLength: 1,
  enumerablePrototypeMembers: ['code', 'reason', 'wasClean'],
});
patchWebIdlInterface(ErrorEvent, {
  tag: 'ErrorEvent',
  constructorLength: 1,
  enumerablePrototypeMembers: ['message', 'filename', 'lineno', 'colno', 'error'],
});
patchWebIdlInterface(WebSocket, {
  tag: 'WebSocket',
  constructorLength: 1,
  enumerablePrototypeMembers: [
    'url',
    'readyState',
    'bufferedAmount',
    'extensions',
    'protocol',
    'binaryType',
    'onopen',
    'onmessage',
    'onerror',
    'onclose',
    'send',
    'close',
  ],
  memberLengths: {
    send: 1,
    close: 0,
  },
  constants: [
    ['CONNECTING', CONNECTING],
    ['OPEN', OPEN],
    ['CLOSING', CLOSING],
    ['CLOSED', CLOSED],
  ],
});
