/**
 * fino:net/http/webtransport - WebTransport over HTTP/3.
 *
 * The `WebTransport` class mirrors the W3C WebTransport object model while
 * using Fino's HTTP/3 and QUIC implementation underneath. `WebTransport`,
 * `WebTransportError`, `WebTransportDatagramDuplexStream`,
 * `WebTransportSendStream`, `WebTransportReceiveStream`, and
 * `WebTransportBidirectionalStream` are all real runtime classes installed as
 * globals during bootstrap with WebIDL interface descriptors, so browser-style
 * code referencing these constructors or prototypes works unchanged.
 * Applications may construct `WebTransport` directly with an HTTPS URL or
 * receive an already-connected instance from `HttpClient.webtransport()`,
 * `HttpSession.webtransport()`, or server-side
 * `IncomingWebTransportRequest.accept()`.
 *
 * A directly constructed transport enters its setup flow immediately: it opens
 * an HTTP/3 connection to the URL origin and issues an extended CONNECT
 * request. `ready` resolves with `undefined` after the CONNECT succeeds and
 * any `serverCertificateHashes` pins validate against the peer certificate.
 * `closed` resolves with `{ closeCode, reason }` on clean shutdown and rejects
 * when setup or a transport error aborts the session.
 *
 * Datagrams use the standard `WebTransportDatagramDuplexStream` shape.
 * Outgoing writes are framed as HTTP Datagrams bound to the session's CONNECT
 * stream; incoming datagrams belonging to other sessions on the same QUIC
 * connection are filtered out. Incoming streams arrive with a WebTransport
 * stream-type prefix, are matched to the session, and are exposed as
 * `ReadableStream`s of `WebTransportReceiveStream` and
 * `WebTransportBidirectionalStream` instances.
 *
 * ```ts no_run
 * import { WebTransport } from 'fino:net/http/webtransport';
 *
 * const wt = new WebTransport('https://example.test/session');
 * await wt.ready;
 *
 * const writer = wt.datagrams.createWritable().getWriter();
 * await writer.write(new Uint8Array([1, 2, 3]));
 * writer.releaseLock();
 *
 * const stream = await wt.createBidirectionalStream();
 * await stream.writable.getWriter().write(new Uint8Array([4, 5]));
 *
 * wt.close({ closeCode: 0, reason: 'done' });
 * ```
 *
 * Learn more:
 * - W3C WebTransport: https://w3c.github.io/webtransport/
 * - WebTransport over HTTP/3: https://datatracker.ietf.org/doc/draft-ietf-webtrans-http3/
 * - HTTP Datagrams: https://www.rfc-editor.org/rfc/rfc9297
 * - QUIC DATAGRAM: https://www.rfc-editor.org/rfc/rfc9221
 */
import { DOMException } from 'internal:globals/encoding';
import {
  ReadableStream as WebReadableStream,
  WritableStream as WebWritableStream,
} from 'internal:globals/webstreams';
import { patchWebIdlInterface } from 'internal:globals/webidl';
import {
  decodeHttpDatagram,
  decodeWebTransportStreamPrefix,
  encodeHttpDatagram,
  encodeWebTransportStreamPrefix,
} from '../../internal/net/http/h3/webtransport.ts';

const BaseReadableStream = WebReadableStream as unknown as typeof globalThis.ReadableStream;
const BaseWritableStream = WebWritableStream as unknown as typeof globalThis.WritableStream;
const kInternalConstruct = Symbol('WebTransport.internalConstruct');

/** Clamp a numeric value to WebIDL `[Clamp] unsigned long` (`0..4294967295`, ties to even). */
function clampUnsignedLong(value: unknown): number {
  const num = Number(value);
  if (Number.isNaN(num) || num <= 0) return 0;
  if (num >= 0xffffffff) return 0xffffffff;
  const floor = Math.floor(num);
  const diff = num - floor;
  if (diff < 0.5) return floor;
  if (diff > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
}

/** Convert a value to WebIDL `long long` integer semantics. */
function toWebIdlLongLong(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num === 0) return 0;
  const truncated = Math.trunc(num);
  return truncated === 0 ? 0 : truncated;
}

/**
 * Origin of a `WebTransportError`: either `'stream'` (default) or `'session'`.
 */
export type WebTransportErrorSource = 'stream' | 'session';

/**
 * Options accepted by `new WebTransportError(message, options)`.
 *
 * `source` defaults to `'stream'`, and `streamErrorCode` defaults to `null`.
 * When `streamErrorCode` is a number, it is clamped to the unsigned 32-bit
 * integer range (`0..4294967295`) using WebIDL `[Clamp]` semantics.
 */
export interface WebTransportErrorOptions {
  /** Whether the error originated on a stream or on the session. Defaults to `'stream'`. */
  source?: WebTransportErrorSource;
  /** Application stream error code, or `null` when none applies. */
  streamErrorCode?: number | null;
}

const _wtErrorState = new WeakMap<
  WebTransportError,
  { source: WebTransportErrorSource; streamErrorCode: number | null }
>();

/**
 * W3C WebTransport error extending `DOMException`.
 *
 * Instances always report `name === 'WebTransportError'` and legacy `code === 0`,
 * alongside the WebTransport-specific `source` (`'stream'` or `'session'`) and
 * `streamErrorCode` (`number | null`) readonly accessors.
 *
 * ```ts no_run
 * const err = new WebTransportError('stream reset', {
 *   source: 'stream',
 *   streamErrorCode: 42,
 * });
 * console.log(err.name, err.source, err.streamErrorCode);
 * ```
 */
export class WebTransportError extends DOMException {
  /**
   * Create a `WebTransportError` with an optional message and options dictionary.
   *
   * Throws a `TypeError` when `options` is neither nullish nor an object, or
   * when `options.source` is not `'stream'` or `'session'`.
   */
  constructor(message = '', options?: WebTransportErrorOptions) {
    if (options !== undefined && options !== null && typeof options !== 'object') {
      throw new TypeError(
        "Failed to construct 'WebTransportError': The provided value is not of type 'WebTransportErrorOptions'.",
      );
    }
    const rawSource = options?.source;
    const source: WebTransportErrorSource =
      rawSource === undefined ? 'stream' : (String(rawSource) as WebTransportErrorSource);
    if (source !== 'stream' && source !== 'session') {
      throw new TypeError(
        `Failed to construct 'WebTransportError': The provided value '${source}' is not a valid enum value of type WebTransportErrorSource.`,
      );
    }
    const rawCode = options?.streamErrorCode;
    const streamErrorCode =
      rawCode === undefined || rawCode === null ? null : clampUnsignedLong(rawCode);
    super(message === undefined ? '' : String(message), 'WebTransportError');
    _wtErrorState.set(this, { source, streamErrorCode });
  }

  /** Whether the error originated on a `'stream'` or on the `'session'`. */
  get source(): WebTransportErrorSource {
    const state = _wtErrorState.get(this);
    if (state === undefined) throw new TypeError('Illegal invocation');
    return state.source;
  }

  /** Unsigned 32-bit application stream error code, or `null` when unset. */
  get streamErrorCode(): number | null {
    const state = _wtErrorState.get(this);
    if (state === undefined) throw new TypeError('Illegal invocation');
    return state.streamErrorCode;
  }
}

patchWebIdlInterface(WebTransportError, {
  tag: 'WebTransportError',
  constructorLength: 0,
  enumerablePrototypeMembers: ['source', 'streamErrorCode'],
});
/**
 * Information reported when a WebTransport closes cleanly.
 *
 * This is the resolution value of `WebTransport.closed` and the argument shape
 * accepted by `WebTransport.close()`. On a remote close the values come from
 * the underlying connection's close information; on a local `close()` call
 * they echo the caller's arguments.
 *
 * ```ts no_run
 * const { closeCode, reason } = await wt.closed;
 * console.log(`session ended: ${closeCode} ${reason}`);
 * ```
 */
export interface WebTransportCloseInfo {
  /** Application close code. Defaults to `0`. */
  closeCode?: number;
  /** Human-readable close reason. Defaults to the empty string. */
  reason?: string;
}
/**
 * Server certificate hash pin accepted by the standard constructor options.
 *
 * When one or more hashes are supplied via
 * `WebTransportOptions.serverCertificateHashes`, session setup digests the
 * peer's certificate and requires at least one pin to match before `ready`
 * resolves. Only SHA-256 is supported; other algorithms cause setup to fail
 * with a `TypeError`.
 *
 * ```ts no_run
 * const hash: WebTransportHash = {
 *   algorithm: 'sha-256',
 *   value: await crypto.subtle.digest('SHA-256', certificateDer),
 * };
 * ```
 */
export interface WebTransportHash {
  /** Digest algorithm name. Only `'sha-256'` (case/underscore-insensitive) is accepted. */
  algorithm: string;
  /** Expected digest of the peer's DER-encoded certificate. */
  value: BufferSource;
}
/**
 * Options accepted by `new WebTransport()` and Fino HTTP helpers.
 *
 * This matches the standard `WebTransportOptions` dictionary plus Fino's
 * `headers` extension for the CONNECT request. `serverCertificateHashes` is
 * validated during setup, `congestionControl` is recorded and exposed via the
 * `congestionControl` getter, and `protocols` is sent as the
 * `sec-webtransport-protocol` request header so the server can pick an
 * application protocol. The remaining standard members are accepted for
 * compatibility but are currently advisory: they do not change connection
 * behavior.
 *
 * ```ts no_run
 * const wt = new WebTransport('https://example.test/session', {
 *   protocols: ['chat-v2', 'chat-v1'],
 *   congestionControl: 'low-latency',
 *   serverCertificateHashes: [{ algorithm: 'sha-256', value: pinnedHash }],
 * });
 * ```
 */
export interface WebTransportOptions {
  /** Standard pooling hint. Accepted for compatibility; currently advisory. */
  allowPooling?: boolean;
  /** Standard requirement that the connection support datagrams. Accepted for compatibility; currently advisory. */
  requireUnreliable?: boolean;
  /** Extra headers to send on the extended CONNECT request. Fino extension. */
  headers?: Headers | Record<string, string>;
  /** Certificate pins checked against the peer certificate before `ready` resolves. */
  serverCertificateHashes?: readonly WebTransportHash[];
  /** Congestion control preference, surfaced through the `congestionControl` getter. */
  congestionControl?: 'default' | 'throughput' | 'low-latency';
  /** Standard concurrency hint. Accepted for compatibility; currently advisory. */
  anticipatedConcurrentIncomingUnidirectionalStreams?: number | null;
  /** Standard concurrency hint. Accepted for compatibility; currently advisory. */
  anticipatedConcurrentIncomingBidirectionalStreams?: number | null;
  /** Application protocols offered via the `sec-webtransport-protocol` header. */
  protocols?: readonly string[];
  /** Standard datagram readable-type selector. Only `'bytes'` exists; currently advisory. */
  datagramsReadableType?: 'bytes';
}
/**
 * Statistics reported by `WebTransportSendStream.getStats()`.
 *
 * ```ts no_run
 * const { bytesWritten } = await sendStream.getStats();
 * ```
 */
export interface WebTransportSendStreamStats {
  /** Total payload bytes written to the stream so far. */
  bytesWritten: number;
}
/**
 * Statistics reported by `WebTransportReceiveStream.getStats()`.
 *
 * ```ts no_run
 * const { bytesRead } = await receiveStream.getStats();
 * ```
 */
export interface WebTransportReceiveStreamStats {
  /** Total payload bytes read from the stream so far. */
  bytesRead: number;
}
/**
 * Session-level statistics reported by `WebTransport.getStats()`.
 *
 * Values come from the underlying QUIC connection when it exposes stats;
 * otherwise they fall back to counters tracked by the transport itself.
 *
 * ```ts no_run
 * const stats = await wt.getStats();
 * console.log(stats.datagramsSent, stats.bytesReceived);
 * ```
 */
export interface WebTransportStats {
  /** Number of datagrams sent on this session. */
  datagramsSent: number;
  /** Number of datagrams received for this session. */
  datagramsReceived: number;
  /** Bytes sent, when the underlying connection reports it; otherwise `0`. */
  bytesSent: number;
  /** Bytes received in datagrams for this session. */
  bytesReceived: number;
}
const _wtSendStreamState = new WeakMap<
  WebTransportSendStream,
  { sendGroup: string | null; sendOrder: number; getBytesWritten: () => number }
>();

/**
 * Writable side of a WebTransport stream.
 *
 * A `WritableStream<Uint8Array>` subclass exposing the W3C WebTransport
 * `sendGroup` and `sendOrder` properties (currently advisory; send-order
 * prioritization is not applied) and a `getStats()` method reporting bytes
 * written. Instances are created internally by `WebTransport`; calling
 * `new WebTransportSendStream()` directly throws a `TypeError`.
 *
 * ```ts no_run
 * const send = await wt.createUnidirectionalStream();
 * const writer = send.getWriter();
 * await writer.write(new TextEncoder().encode('hello'));
 * await writer.close();
 * console.log(await send.getStats());
 * ```
 */
export class WebTransportSendStream extends BaseWritableStream<Uint8Array> {
  /**
   * Internal constructor; user code cannot instantiate `WebTransportSendStream`
   * directly and receives a `TypeError: Illegal constructor`.
   */
  constructor(
    token?: symbol,
    underlyingSink?: UnderlyingSink<Uint8Array>,
    getBytesWritten?: () => number,
  ) {
    if (token !== kInternalConstruct) {
      throw new TypeError('Illegal constructor');
    }
    super(underlyingSink);
    _wtSendStreamState.set(this, {
      sendGroup: null,
      sendOrder: 0,
      getBytesWritten: getBytesWritten ?? (() => 0),
    });
  }

  /** Send group associated with this stream, or `null` when ungrouped. */
  get sendGroup(): string | null {
    const state = _wtSendStreamState.get(this);
    if (state === undefined) throw new TypeError('Illegal invocation');
    return state.sendGroup;
  }

  set sendGroup(value: string | null) {
    const state = _wtSendStreamState.get(this);
    if (state === undefined) throw new TypeError('Illegal invocation');
    state.sendGroup = value ?? null;
  }

  /** Relative send priority for this stream; defaults to `0` (advisory). */
  get sendOrder(): number {
    const state = _wtSendStreamState.get(this);
    if (state === undefined) throw new TypeError('Illegal invocation');
    return state.sendOrder;
  }

  set sendOrder(value: number) {
    const state = _wtSendStreamState.get(this);
    if (state === undefined) throw new TypeError('Illegal invocation');
    state.sendOrder = toWebIdlLongLong(value);
  }

  /** Snapshot send-stream statistics (`bytesWritten`). */
  async getStats(): Promise<WebTransportSendStreamStats> {
    const state = _wtSendStreamState.get(this);
    if (state === undefined) throw new TypeError('Illegal invocation');
    return { bytesWritten: state.getBytesWritten() };
  }

  /** Acquire a writer locked to this send stream. */
  override getWriter(): WritableStreamDefaultWriter<Uint8Array> {
    if (!_wtSendStreamState.has(this)) throw new TypeError('Illegal invocation');
    return super.getWriter();
  }

  /**
   * Dispose asynchronously by closing the send stream when unlocked. Repeated
   * disposal or disposal of an already closed/errored stream is a no-op.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    if (!_wtSendStreamState.has(this) || this.locked) return;
    await this.close().catch(() => {});
  }
}

patchWebIdlInterface(WebTransportSendStream, {
  tag: 'WebTransportSendStream',
  constructorLength: 0,
  enumerablePrototypeMembers: ['sendGroup', 'sendOrder', 'getStats', 'getWriter'],
  memberLengths: {
    getStats: 0,
    getWriter: 0,
  },
});

const _wtReceiveStreamState = new WeakMap<
  WebTransportReceiveStream,
  { getBytesRead: () => number }
>();

/**
 * Readable side of a WebTransport stream.
 *
 * A `ReadableStream<Uint8Array>` subclass exposing a `getStats()` method
 * reporting bytes read. The stream closes when the peer finishes the QUIC
 * stream. Instances are created internally by `WebTransport`; calling
 * `new WebTransportReceiveStream()` directly throws a `TypeError`.
 *
 * ```ts no_run
 * for await (const chunk of receiveStream) {
 *   console.log('received', chunk.byteLength, 'bytes');
 * }
 * ```
 */
export class WebTransportReceiveStream extends BaseReadableStream<Uint8Array> {
  /**
   * Internal constructor; user code cannot instantiate
   * `WebTransportReceiveStream` directly and receives a
   * `TypeError: Illegal constructor`.
   */
  constructor(
    token?: symbol,
    underlyingSource?: UnderlyingDefaultSource<Uint8Array>,
    getBytesRead?: () => number,
  ) {
    if (token !== kInternalConstruct) {
      throw new TypeError('Illegal constructor');
    }
    super(underlyingSource as unknown as UnderlyingSource<Uint8Array>);
    _wtReceiveStreamState.set(this, {
      getBytesRead: getBytesRead ?? (() => 0),
    });
  }

  /** Snapshot receive-stream statistics (`bytesRead`). */
  async getStats(): Promise<WebTransportReceiveStreamStats> {
    const state = _wtReceiveStreamState.get(this);
    if (state === undefined) throw new TypeError('Illegal invocation');
    return { bytesRead: state.getBytesRead() };
  }

  /**
   * Dispose asynchronously by canceling the receive stream when unlocked.
   * Repeated disposal or disposal of an already closed/errored stream is a
   * no-op.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    if (!_wtReceiveStreamState.has(this) || this.locked) return;
    await this.cancel().catch(() => {});
  }
}

patchWebIdlInterface(WebTransportReceiveStream, {
  tag: 'WebTransportReceiveStream',
  constructorLength: 0,
  enumerablePrototypeMembers: ['getStats'],
  memberLengths: {
    getStats: 0,
  },
});

const _wtBidiStreamState = new WeakMap<
  WebTransportBidirectionalStream,
  { readable: WebTransportReceiveStream; writable: WebTransportSendStream }
>();

/**
 * Standard bidirectional stream wrapper.
 *
 * Returned by `createBidirectionalStream()` and enqueued on
 * `incomingBidirectionalStreams`. The `readable` and `writable` halves operate
 * independently: closing one direction does not affect the other. Instances
 * are created internally by `WebTransport`; calling
 * `new WebTransportBidirectionalStream()` directly throws a `TypeError`.
 *
 * ```ts no_run
 * const stream = await wt.createBidirectionalStream();
 * const writer = stream.writable.getWriter();
 * await writer.write(new Uint8Array([1]));
 * const reader = stream.readable.getReader();
 * const { value } = await reader.read();
 * ```
 */
export class WebTransportBidirectionalStream {
  /**
   * Internal constructor; user code cannot instantiate
   * `WebTransportBidirectionalStream` directly and receives a
   * `TypeError: Illegal constructor`.
   */
  constructor(
    token?: symbol,
    readable?: WebTransportReceiveStream,
    writable?: WebTransportSendStream,
  ) {
    if (token !== kInternalConstruct || readable === undefined || writable === undefined) {
      throw new TypeError('Illegal constructor');
    }
    _wtBidiStreamState.set(this, { readable, writable });
  }

  /** Data flowing from the peer to this endpoint. */
  get readable(): WebTransportReceiveStream {
    const state = _wtBidiStreamState.get(this);
    if (state === undefined) throw new TypeError('Illegal invocation');
    return state.readable;
  }

  /** Data flowing from this endpoint to the peer. */
  get writable(): WebTransportSendStream {
    const state = _wtBidiStreamState.get(this);
    if (state === undefined) throw new TypeError('Illegal invocation');
    return state.writable;
  }
}

patchWebIdlInterface(WebTransportBidirectionalStream, {
  tag: 'WebTransportBidirectionalStream',
  constructorLength: 0,
  enumerablePrototypeMembers: ['readable', 'writable'],
});
type DatagramSink = (data: Uint8Array) => Promise<unknown>;
const kDatagramPush = Symbol('WebTransportDatagramDuplexStream.push');
const kDatagramClose = Symbol('WebTransportDatagramDuplexStream.close');
const kDatagramError = Symbol('WebTransportDatagramDuplexStream.error');
const kDatagramStats = Symbol('WebTransportDatagramDuplexStream.stats');
/**
 * Standard datagram duplex stream facade.
 *
 * Exposed as `WebTransport.datagrams` (and installed as a global constructor
 * for API-shape compatibility). Incoming session datagrams are enqueued on
 * `readable`; outgoing datagrams are written through writers created with
 * `createWritable()`. Each write is delivered unreliably as a single QUIC
 * DATAGRAM frame, so payloads must fit in `maxDatagramSize` - oversized
 * writes reject with a `RangeError`.
 *
 * When the owning transport closes, `readable` closes and further writes
 * reject; when the transport fails, `readable` errors with the failure.
 *
 * ```ts no_run
 * const writer = wt.datagrams.createWritable().getWriter();
 * await writer.write(new Uint8Array([1, 2, 3]));
 * writer.releaseLock();
 *
 * const reader = wt.datagrams.readable.getReader();
 * const { value } = await reader.read();
 * ```
 */
export class WebTransportDatagramDuplexStream {
  readonly #readable: ReadableStream<Uint8Array>;
  #controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  #closed = false;
  #send: DatagramSink;
  #maxDatagramSize: number;
  #outgoingCount = 0;
  #incomingMaxAge: number | null = null;
  #outgoingMaxAge: number | null = null;
  #incomingMaxBufferedDatagrams = 16;
  #outgoingMaxBufferedDatagrams = 16;
  /**
   * Create a duplex facade that delivers outgoing datagrams through `send`.
   *
   * Constructed internally by `WebTransport`; calling
   * `new WebTransportDatagramDuplexStream()` directly throws a `TypeError`.
   */
  constructor(token?: symbol, send?: DatagramSink, maxDatagramSize = 65535) {
    if (token !== kInternalConstruct || typeof send !== 'function') {
      throw new TypeError('Illegal constructor');
    }
    this.#send = send;
    this.#maxDatagramSize = maxDatagramSize;
    this.#readable = new BaseReadableStream<Uint8Array>({
      start: (controller) => {
        this.#controller = controller;
      },
    });
  }
  /** Stream of incoming datagram payloads for this session, one `Uint8Array` per datagram. */
  get readable(): ReadableStream<Uint8Array> {
    return this.#readable;
  }
  /** Largest payload, in bytes, accepted by a single datagram write. */
  get maxDatagramSize(): number {
    return this.#maxDatagramSize;
  }
  /** Standard incoming max-age knob in milliseconds. Currently advisory; expiry is not enforced. */
  get incomingMaxAge(): number | null {
    return this.#incomingMaxAge;
  }
  set incomingMaxAge(value: number | null) {
    this.#incomingMaxAge = value === null || value === undefined ? null : Number(value);
  }
  /** Standard outgoing max-age knob in milliseconds. Currently advisory; expiry is not enforced. */
  get outgoingMaxAge(): number | null {
    return this.#outgoingMaxAge;
  }
  set outgoingMaxAge(value: number | null) {
    this.#outgoingMaxAge = value === null || value === undefined ? null : Number(value);
  }
  /** Standard incoming buffer-depth knob. Currently advisory; the queue is not trimmed. */
  get incomingMaxBufferedDatagrams(): number {
    return this.#incomingMaxBufferedDatagrams;
  }
  set incomingMaxBufferedDatagrams(value: number) {
    this.#incomingMaxBufferedDatagrams = clampUnsignedLong(value);
  }
  /** Standard outgoing buffer-depth knob. Currently advisory; writes are delivered immediately. */
  get outgoingMaxBufferedDatagrams(): number {
    return this.#outgoingMaxBufferedDatagrams;
  }
  set outgoingMaxBufferedDatagrams(value: number) {
    this.#outgoingMaxBufferedDatagrams = clampUnsignedLong(value);
  }
  /**
   * Create a writable stream that sends each chunk as one datagram.
   *
   * Writes reject with a `RangeError` when the chunk exceeds
   * `maxDatagramSize`, and with an `Error` after the session has closed. The
   * `sendOrder` option is accepted for standard shape but not currently
   * applied.
   *
   * ```ts no_run
   * const writer = wt.datagrams.createWritable().getWriter();
   * await writer.write(new Uint8Array([0xca, 0xfe]));
   * ```
   */
  createWritable(
    _options: {
      sendOrder?: number;
    } = {},
  ): WritableStream<Uint8Array> {
    if (!(#closed in this)) throw new TypeError('Illegal invocation');
    return new BaseWritableStream<Uint8Array>({
      write: async (chunk) => {
        if (this.#closed) throw new Error('WebTransport datagrams are closed');
        const bytes = toBytes(chunk);
        if (bytes.byteLength > this.#maxDatagramSize) {
          throw new RangeError(
            `WebTransport datagram size ${bytes.byteLength} exceeds maxDatagramSize ${this.#maxDatagramSize}`,
          );
        }
        this.#outgoingCount++;
        await this.#send(bytes);
      },
    });
  }
  /** Enqueue an incoming datagram payload. Called by the owning transport; not part of the standard surface. */
  [kDatagramPush](data: Uint8Array): void {
    if (this.#closed || this.#controller === null) return;
    this.#controller.enqueue(data);
  }
  /** Close the incoming readable and reject further writes. Called by the owning transport on clean close. */
  [kDatagramClose](): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#controller?.close();
  }
  /** Error the incoming readable and reject further writes. Called by the owning transport on failure. */
  [kDatagramError](error: unknown): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#controller?.error(error);
  }
  /** Report locally counted datagram totals, used as a fallback by `WebTransport.getStats()`. */
  [kDatagramStats](): {
    datagramsSent: number;
    datagramsReceived: number;
  } {
    return {
      datagramsSent: this.#outgoingCount,
      datagramsReceived: 0,
    };
  }
}

patchWebIdlInterface(WebTransportDatagramDuplexStream, {
  tag: 'WebTransportDatagramDuplexStream',
  constructorLength: 0,
  enumerablePrototypeMembers: [
    'readable',
    'maxDatagramSize',
    'incomingMaxAge',
    'outgoingMaxAge',
    'incomingMaxBufferedDatagrams',
    'outgoingMaxBufferedDatagrams',
    'createWritable',
  ],
  memberLengths: {
    createWritable: 0,
  },
});
/**
 * Wiring needed to bind a `WebTransport` to an established HTTP/3 CONNECT
 * stream: the event-emitting QUIC connection facade, the CONNECT stream id
 * used to route datagrams and incoming streams, and optional response
 * metadata.
 *
 * @internal
 */
export interface Http3WebTransportInit {
  /** QUIC connection facade emitting `datagram`, `stream`, `close`, and `error` events. */
  connection: EventTarget & {
    sendDatagram(data: Uint8Array): Promise<number>;
    openBidirectionalStream?(): Promise<any>;
    openUnidirectionalStream?(): Promise<any>;
    getStats?(): Promise<any>;
    exportKeyingMaterial?(
      label: string,
      context: Uint8Array,
      length: number,
    ): ArrayBuffer | Promise<ArrayBuffer>;
    peerCertificate?: Uint8Array | null;
    closeInfo?: {
      errorCode?: number;
      reason?: string;
    } | null;
  };
  /** Stream id of the extended CONNECT request this session is bound to. */
  sessionStreamId: bigint | number;
  /** Headers from the CONNECT response, surfaced via `responseHeaders`. */
  responseHeaders?: Headers;
  /** Negotiated application protocol; falls back to the `sec-webtransport-protocol` response header. */
  protocol?: string;
  /** Options to validate against the established connection (certificate pins, congestion control). */
  options?: WebTransportOptions;
  /** Set `false` when the owner routes incoming QUIC streams itself through the internal stream-routing hook. */
  routeIncomingStreams?: boolean;
  /**
   * Terminate the session on the wire after a local `close()`: the HTTP/3
   * driver sends a CLOSE_WEBTRANSPORT_SESSION capsule and FIN on the CONNECT
   * stream. Not called when the peer or the connection ended the session.
   */
  closeSession?: (info: { closeCode: number; reason: string }) => void;
}
type PromiseState<T> = {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
};
const kFromHttp3 = Symbol('WebTransport.fromHttp3');
const kAcceptIncomingQuicStream = Symbol('WebTransport.acceptIncomingQuicStream');
const kPeerClose = Symbol('WebTransport.peerClose');
function deferred<T>(): PromiseState<T> {
  return Promise.withResolvers<T>();
}
/**
 * WebTransport session over HTTP/3.
 *
 * Constructing an instance starts session setup immediately: an HTTP/3 client
 * is opened against the URL origin and an extended CONNECT request is issued
 * for the URL path. `ready` settles when setup completes; `closed` settles
 * when the session ends. Setup failures reject `ready`, `closed`, and
 * `draining` with the same error, and error the datagram and incoming-stream
 * readables, so every consumption path observes the failure.
 *
 * Server code and Fino's HTTP client hand out already-connected instances, so
 * direct construction is mainly for browser-style client code.
 *
 * Throws a `TypeError` from the constructor when the URL is not `https:`.
 *
 * ```ts no_run
 * import { WebTransport } from 'fino:net/http/webtransport';
 *
 * const wt = new WebTransport('https://example.test/session', {
 *   protocols: ['chat-v1'],
 * });
 * await wt.ready;
 * console.log(wt.protocol);
 *
 * const reader = wt.incomingUnidirectionalStreams.getReader();
 * const { value: incoming } = await reader.read();
 *
 * wt.close({ closeCode: 0, reason: 'bye' });
 * ```
 */
export class WebTransport {
  readonly #url: string;
  #state: 'connecting' | 'connected' | 'closed' | 'failed' = 'connecting';
  #ready = deferred<void>();
  #closed = deferred<WebTransportCloseInfo>();
  #draining = deferred<void>();
  #datagrams: WebTransportDatagramDuplexStream;
  #connection: Http3WebTransportInit['connection'] | null = null;
  #sessionStreamId: bigint | null = null;
  #incomingBidirectionalController: ReadableStreamDefaultController<WebTransportBidirectionalStream> | null =
    null;
  #incomingUnidirectionalController: ReadableStreamDefaultController<WebTransportReceiveStream> | null =
    null;
  #incomingBidirectionalStreams: ReadableStream<WebTransportBidirectionalStream>;
  #incomingUnidirectionalStreams: ReadableStream<WebTransportReceiveStream>;
  #responseHeaders: Headers | null = null;
  #protocol = '';
  #reliability: 'pending' | 'reliable-only' | 'supports-unreliable' = 'supports-unreliable';
  #congestionControl: 'default' | 'throughput' | 'low-latency' = 'default';
  #supportsReliableOnly = false;
  #anticipatedConcurrentIncomingUnidirectionalStreams: number | null = null;
  #anticipatedConcurrentIncomingBidirectionalStreams: number | null = null;
  #datagramsReceived = 0;
  #bytesReceived = 0;
  /** Wire-level session termination supplied by the HTTP/3 driver. */
  #closeSession: Http3WebTransportInit['closeSession'] | null = null;
  /** Connected transport this self-connecting instance forwards to. */
  #adopted: WebTransport | null = null;
  /** Info passed to a local `close()`, forwarded to a session adopted afterwards. */
  #localCloseInfo: WebTransportCloseInfo = {};
  /**
   * Create a transport for `url` and begin connecting.
   *
   * The URL must use the `https:` scheme or a `TypeError` is thrown. Passing
   * `connect = false` skips the self-connect flow and leaves the object
   * detached; the internal factories use this to
   * attach state themselves.
   */
  constructor(url: string | URL, options: WebTransportOptions = {}, connect = true) {
    const parsed = new URL(String(url));
    if (parsed.protocol !== 'https:')
      throw new TypeError(`WebTransport requires https: URLs, got '${parsed.href}'`);
    this.#url = parsed.href;
    this.#congestionControl = options.congestionControl ?? 'default';
    this.#anticipatedConcurrentIncomingUnidirectionalStreams =
      options.anticipatedConcurrentIncomingUnidirectionalStreams ?? null;
    this.#anticipatedConcurrentIncomingBidirectionalStreams =
      options.anticipatedConcurrentIncomingBidirectionalStreams ?? null;
    this.#datagrams = new WebTransportDatagramDuplexStream(kInternalConstruct, (data) =>
      this.#sendDatagram(data),
    );
    this.#incomingBidirectionalStreams = new BaseReadableStream<WebTransportBidirectionalStream>({
      start: (controller) => {
        this.#incomingBidirectionalController = controller;
      },
    });
    this.#incomingUnidirectionalStreams = new BaseReadableStream<WebTransportReceiveStream>({
      start: (controller) => {
        this.#incomingUnidirectionalController = controller;
      },
    });
    if (connect) void this.#connect(options);
  }
  /** Standard static flag indicating whether reliable-only fallback transports are supported. */
  static get supportsReliableOnly(): boolean {
    return false;
  }
  /**
   * Create a failed transport object for fail-fast unavailable paths.
   *
   * The returned instance is already in the failed state: `ready`, `closed`,
   * and `draining` reject with an `Error` carrying `reason`, and all stream
   * surfaces are errored. Used where WebTransport support is known to be
   * missing (for example, no HTTP/3 stack) but a standards-shaped object must
   * still be returned.
   *
   * ```ts no_run
   * const wt = WebTransport.unavailable('https://example.test/wt', 'no h3 support');
   * await wt.ready; // rejects with 'no h3 support'
   * ```
   */
  static unavailable(
    url: string | URL,
    reason = 'WebTransport over HTTP/3 is not available',
  ): WebTransport {
    const transport = new WebTransport(String(url), {}, false);
    const error = new Error(reason);
    transport.#fail(error);
    return transport;
  }
  /**
   * Create a connected transport bound to an HTTP/3 CONNECT stream.
   *
   * @internal
   */
  static [kFromHttp3](url: string | URL, init: Http3WebTransportInit): WebTransport {
    const transport = new WebTransport(String(url), {}, false);
    transport.#attachHttp3(init);
    return transport;
  }
  /** @internal */
  [kPeerClose](info: WebTransportCloseInfo): void {
    this.#finishClose(info);
  }
  /** @internal */
  [kAcceptIncomingQuicStream](stream: any, firstChunk: Uint8Array): void {
    void this.#routeIncomingStream(stream, firstChunk);
  }
  /** Normalized session URL this transport was created for. */
  get url(): string {
    return this.#url;
  }
  /**
   * Resolves with `undefined` once the session is established.
   *
   * Establishment requires the extended CONNECT to succeed and any
   * `serverCertificateHashes` pins to validate. Rejects if setup fails or the
   * transport was created via `unavailable()`.
   */
  get ready(): Promise<void> {
    if (!(#ready in this)) return Promise.reject(new TypeError('Illegal invocation'));
    return this.#ready.promise;
  }
  /**
   * Settles when the session ends.
   *
   * Resolves with `WebTransportCloseInfo` on a clean close - whether initiated
   * locally via `close()` or by the peer - and rejects with the failure error
   * when setup fails or the transport errors.
   *
   * ```ts no_run
   * wt.closed.then(
   *   ({ closeCode, reason }) => console.log('closed', closeCode, reason),
   *   (error) => console.error('failed', error),
   * );
   * ```
   */
  get closed(): Promise<WebTransportCloseInfo> {
    if (!(#closed in this)) return Promise.reject(new TypeError('Illegal invocation'));
    return this.#closed.promise;
  }
  /**
   * Resolves when the session begins shutting down.
   *
   * In the current implementation this settles together with `closed`: it
   * resolves on clean close and rejects on transport failure.
   */
  get draining(): Promise<void> {
    if (!(#draining in this)) return Promise.reject(new TypeError('Illegal invocation'));
    return this.#draining.promise;
  }
  /** Datagram duplex stream for unreliable, unordered messaging on this session. */
  get datagrams(): WebTransportDatagramDuplexStream {
    return this.#datagrams;
  }
  /**
   * Stream of bidirectional streams opened by the peer.
   *
   * Each entry is a `WebTransportBidirectionalStream` whose stream-type prefix
   * matched this session. Closes on clean shutdown; errors on failure.
   *
   * ```ts no_run
   * const reader = wt.incomingBidirectionalStreams.getReader();
   * const { value: stream, done } = await reader.read();
   * ```
   */
  get incomingBidirectionalStreams(): ReadableStream<WebTransportBidirectionalStream> {
    return this.#incomingBidirectionalStreams;
  }
  /**
   * Stream of unidirectional receive streams opened by the peer.
   *
   * Closes on clean shutdown; errors on failure.
   */
  get incomingUnidirectionalStreams(): ReadableStream<WebTransportReceiveStream> {
    return this.#incomingUnidirectionalStreams;
  }
  /**
   * Headers from the CONNECT response, or `null` before the session connects.
   *
   * Fino extension beyond the W3C surface; useful for reading negotiated
   * metadata such as `sec-webtransport-http3-draft`.
   */
  get responseHeaders(): Headers | null {
    return this.#responseHeaders;
  }
  /**
   * Application protocol negotiated via `sec-webtransport-protocol`.
   *
   * Empty string when no protocol was offered or the server chose none.
   */
  get protocol(): string {
    return this.#protocol;
  }
  /** Whether the session can carry unreliable datagrams. Fino's HTTP/3 stack reports `'supports-unreliable'`. */
  get reliability(): 'pending' | 'reliable-only' | 'supports-unreliable' {
    return this.#reliability;
  }
  /** Congestion control preference recorded from the constructor options. */
  get congestionControl(): 'default' | 'throughput' | 'low-latency' {
    return this.#congestionControl;
  }
  /** Standard flag indicating a reliable-only transport; always `false` for HTTP/3 sessions. */
  get supportsReliableOnly(): boolean {
    return this.#supportsReliableOnly;
  }
  /** Standard concurrency hint for incoming unidirectional streams (advisory). */
  get anticipatedConcurrentIncomingUnidirectionalStreams(): number | null {
    return this.#anticipatedConcurrentIncomingUnidirectionalStreams;
  }
  set anticipatedConcurrentIncomingUnidirectionalStreams(value: number | null) {
    this.#anticipatedConcurrentIncomingUnidirectionalStreams =
      value === null || value === undefined ? null : Number(value);
  }
  /** Standard concurrency hint for incoming bidirectional streams (advisory). */
  get anticipatedConcurrentIncomingBidirectionalStreams(): number | null {
    return this.#anticipatedConcurrentIncomingBidirectionalStreams;
  }
  set anticipatedConcurrentIncomingBidirectionalStreams(value: number | null) {
    this.#anticipatedConcurrentIncomingBidirectionalStreams =
      value === null || value === undefined ? null : Number(value);
  }
  /**
   * Open a bidirectional stream to the peer.
   *
   * The WebTransport stream-type prefix carrying this session's id is written
   * before the returned stream is handed out, so callers can write payload
   * bytes immediately. Throws if the session is not connected or the
   * underlying connection cannot open bidirectional streams.
   *
   * ```ts no_run
   * const stream = await wt.createBidirectionalStream();
   * const writer = stream.writable.getWriter();
   * await writer.write(new TextEncoder().encode('ping'));
   * const { value } = await stream.readable.getReader().read();
   * ```
   */
  async createBidirectionalStream(): Promise<WebTransportBidirectionalStream> {
    this.#assertConnected();
    if (this.#connection?.openBidirectionalStream === undefined || this.#sessionStreamId === null) {
      throw new Error('WebTransport bidirectional streams are not available on this connection');
    }
    const stream = await this.#connection.openBidirectionalStream();
    await stream.writer.write(
      encodeWebTransportStreamPrefix('bidirectional', this.#sessionStreamId),
    );
    return wrapBidirectionalStream(stream);
  }
  /**
   * Open a send-only stream to the peer.
   *
   * Like `createBidirectionalStream()`, the session prefix is written before
   * the stream is returned. Throws if the session is not connected or the
   * underlying connection cannot open unidirectional streams.
   *
   * ```ts no_run
   * const send = await wt.createUnidirectionalStream();
   * const writer = send.getWriter();
   * await writer.write(new Uint8Array([1, 2, 3]));
   * await writer.close();
   * ```
   */
  async createUnidirectionalStream(): Promise<WebTransportSendStream> {
    this.#assertConnected();
    if (
      this.#connection?.openUnidirectionalStream === undefined ||
      this.#sessionStreamId === null
    ) {
      throw new Error('WebTransport unidirectional streams are not available on this connection');
    }
    const stream = await this.#connection.openUnidirectionalStream();
    await stream.writer.write(
      encodeWebTransportStreamPrefix('unidirectional', this.#sessionStreamId),
    );
    return wrapSendStream(stream.writer);
  }
  /**
   * Close the session cleanly.
   *
   * Terminates the session on the wire, as WebTransport over HTTP/3 specifies:
   * a CLOSE_WEBTRANSPORT_SESSION capsule carrying the close code and reason
   * (truncated to 1024 UTF-8 bytes) is sent on the CONNECT stream, followed by
   * FIN, so the peer's `closed` resolves with the same info. Locally, the
   * datagram readable and both incoming stream queues close, `draining`
   * resolves, and `closed` resolves with the provided info (defaulting to
   * code `0` and an empty reason). Closing before the session is established
   * rejects `ready` and abandons the pending CONNECT. A self-connecting
   * transport also closes the `HttpClient` it created. Calling `close()` on
   * an already-closed or failed transport is a no-op.
   */
  close(info: WebTransportCloseInfo = {}): void {
    if (this.#state === 'closed' || this.#state === 'failed') return;
    const closeInfo = {
      closeCode: info.closeCode ?? 0,
      reason: info.reason ?? '',
    };
    const adopted = this.#adopted;
    const closeSession = this.#closeSession;
    this.#localCloseInfo = closeInfo;
    this.#finishClose(closeInfo);
    if (adopted !== null) {
      adopted.close(closeInfo);
      return;
    }
    try {
      closeSession?.(closeInfo);
    } catch {}
  }
  /**
   * Dispose asynchronously: calls `close()` with the default close info, then
   * waits for `closed` to settle. A transport that already failed disposes
   * without rethrowing its failure, which `ready` and `closed` already
   * reported. Repeated disposal is harmless.
   */
  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
    await this.closed.then(
      () => {},
      () => {},
    );
  }
  /**
   * Snapshot session-level statistics.
   *
   * Prefers counters reported by the underlying QUIC connection; when a field
   * is unavailable it falls back to the transport's own datagram counters
   * (`bytesSent` falls back to `0`).
   */
  async getStats(): Promise<WebTransportStats> {
    const stats = await this.#connection?.getStats?.();
    const datagramStats = this.#datagrams[kDatagramStats]();
    return {
      datagramsSent: Number(stats?.datagramsSent ?? datagramStats.datagramsSent),
      datagramsReceived: Number(stats?.datagramsReceived ?? this.#datagramsReceived),
      bytesSent: Number(stats?.bytesSent ?? 0),
      bytesReceived: Number(stats?.bytesReceived ?? this.#bytesReceived),
    };
  }
  /**
   * Derive keying material from the session's TLS exporter.
   *
   * Waits for the session to be ready, then invokes the TLS exporter
   * (RFC 8446 / RFC 5705) on the QUIC connection. Both peers calling this
   * with the same label, context, and length obtain identical bytes, which
   * makes it useful for binding application-level secrets to the connection.
   * Throws if the QUIC TLS backend does not expose an exporter.
   *
   * ```ts no_run
   * const secret = await wt.exportKeyingMaterial(
   *   'my-app token',
   *   new TextEncoder().encode('context'),
   *   32,
   * );
   * ```
   */
  async exportKeyingMaterial(
    label: string,
    context: BufferSource,
    length: number,
  ): Promise<ArrayBuffer> {
    await this.ready;
    if (this.#connection?.exportKeyingMaterial === undefined) {
      throw new Error(
        'WebTransport exportKeyingMaterial() is not supported by this QUIC TLS backend',
      );
    }
    return this.#connection.exportKeyingMaterial(label, bufferSourceBytes(context), length);
  }
  async #connect(options: WebTransportOptions): Promise<void> {
    try {
      const { HttpClient } = await import('./client.ts');
      // Closed while the client module loaded: there is nothing to connect.
      if (this.#state === 'closed' || this.#state === 'failed') return;
      const parsed = new URL(this.#url);
      const client = new HttpClient({
        baseUrl: parsed.origin,
        protocols: ['h3'],
      });
      // The client exists only for this session; release it however the session ends.
      const release = () => void client.close().catch(() => {});
      this.#closed.promise.then(release, release);
      const connected = await client.webtransport(parsed.pathname + parsed.search, options as any);
      this.#adopt(connected);
      await connected.ready;
    } catch (error) {
      this.#fail(error);
    }
  }
  #adopt(other: WebTransport): void {
    if (this.#state === 'closed' || this.#state === 'failed') {
      // close() won the race with the CONNECT; end the session it produced.
      other.close(this.#localCloseInfo);
      return;
    }
    this.#adopted = other;
    this.#state = other.#state;
    this.#connection = other.#connection;
    this.#sessionStreamId = other.#sessionStreamId;
    this.#datagrams = other.#datagrams;
    this.#incomingBidirectionalStreams = other.#incomingBidirectionalStreams;
    this.#incomingUnidirectionalStreams = other.#incomingUnidirectionalStreams;
    this.#responseHeaders = other.#responseHeaders;
    this.#protocol = other.#protocol;
    this.#reliability = other.#reliability;
    this.#congestionControl = other.#congestionControl;
    this.#supportsReliableOnly = other.#supportsReliableOnly;
    other.ready.then(
      () => this.#ready.resolve(undefined),
      (error) => this.#ready.reject(error),
    );
    other.closed.then(
      (info) => this.#finishClose(info),
      (error) => this.#fail(error),
    );
    other.draining.then(
      () => this.#draining.resolve(undefined),
      (error) => this.#draining.reject(error),
    );
  }
  #attachHttp3(init: Http3WebTransportInit): void {
    if (this.#state === 'closed' || this.#state === 'failed') return;
    this.#closeSession = init.closeSession ?? null;
    this.#connection = init.connection;
    this.#sessionStreamId = BigInt(init.sessionStreamId);
    this.#responseHeaders = init.responseHeaders ?? null;
    this.#protocol = init.protocol ?? this.#responseHeaders?.get('sec-webtransport-protocol') ?? '';
    init.connection.addEventListener('datagram', (event) => {
      if (this.#state !== 'connected' || this.#sessionStreamId === null) return;
      const data = (
        event as Event & {
          data?: Uint8Array;
        }
      ).data;
      if (!(data instanceof Uint8Array)) return;
      let decoded;
      try {
        decoded = decodeHttpDatagram(data);
      } catch {
        return;
      }
      if (decoded.streamId !== this.#sessionStreamId) return;
      this.#datagramsReceived++;
      this.#bytesReceived += decoded.payload.byteLength;
      this.#datagrams[kDatagramPush](decoded.payload);
    });
    if (init.routeIncomingStreams !== false) {
      init.connection.addEventListener('stream', (event) => {
        if (this.#state !== 'connected' || this.#sessionStreamId === null) return;
        const stream = (
          event as Event & {
            stream?: any;
          }
        ).stream;
        if (stream === undefined || stream?.reader?.read === undefined) return;
        void this.#routeIncomingStream(stream);
      });
    }
    init.connection.addEventListener(
      'close',
      () => {
        const closeInfo = init.connection.closeInfo ?? null;
        this.#finishClose({
          closeCode: closeInfo?.errorCode ?? 0,
          reason: closeInfo?.reason ?? '',
        });
      },
      { once: true },
    );
    init.connection.addEventListener(
      'error',
      (event) => {
        const error =
          (
            event as Event & {
              error?: unknown;
            }
          ).error ?? new Error('WebTransport transport error');
        this.#fail(error);
      },
      { once: true },
    );
    void this.#validateConnectionOptions(init.options ?? {}).then(
      () => {
        if (this.#state === 'closed' || this.#state === 'failed') return;
        this.#state = 'connected';
        this.#ready.resolve(undefined);
      },
      (error) => this.#fail(error),
    );
  }
  async #validateConnectionOptions(options: WebTransportOptions): Promise<void> {
    const hashes = options.serverCertificateHashes;
    if (hashes === undefined || hashes.length === 0) return;
    const cert = this.#connection?.peerCertificate ?? null;
    if (!(cert instanceof Uint8Array)) {
      throw new Error(
        'WebTransport serverCertificateHashes validation failed: peer certificate is unavailable',
      );
    }
    for (const hash of hashes) {
      const algorithm = normalizeHashAlgorithm(hash.algorithm);
      const expected = bufferSourceBytes(hash.value);
      const actual = new Uint8Array(await crypto.subtle.digest(algorithm, cert));
      if (bytesEqual(actual, expected)) return;
    }
    throw new Error(
      'WebTransport serverCertificateHashes validation failed: no certificate hash matched',
    );
  }
  async #routeIncomingStream(stream: any, firstChunk?: Uint8Array): Promise<void> {
    const firstResult = firstChunk === undefined ? await stream.reader.read() : null;
    const first = firstChunk ?? (firstResult?.done ? undefined : firstResult?.value);
    if (!(first instanceof Uint8Array) || this.#sessionStreamId === null) return;
    let decoded;
    try {
      decoded = decodeWebTransportStreamPrefix(first);
    } catch {
      return;
    }
    if (decoded.sessionId !== this.#sessionStreamId) return;
    const remainder = first.subarray(decoded.headerLength);
    if (decoded.kind === 'bidirectional') {
      this.#incomingBidirectionalController?.enqueue(wrapBidirectionalStream(stream, remainder));
    } else {
      this.#incomingUnidirectionalController?.enqueue(wrapReceiveStream(stream.reader, remainder));
    }
  }
  async #sendDatagram(data: Uint8Array): Promise<number> {
    this.#assertConnected();
    if (this.#connection === null || this.#sessionStreamId === null) {
      throw new Error('WebTransport datagrams are not available on this connection');
    }
    return this.#connection.sendDatagram(encodeHttpDatagram(this.#sessionStreamId, data));
  }
  #assertConnected(): void {
    if (this.#state !== 'connected')
      throw new Error('WebTransport is closed, unavailable, or not ready');
  }
  #finishClose(info: WebTransportCloseInfo = {}): void {
    if (this.#state === 'closed' || this.#state === 'failed') return;
    const wasConnecting = this.#state === 'connecting';
    this.#state = 'closed';
    if (wasConnecting) {
      // ready never resolved; settle it so awaiting callers do not hang.
      this.#ready.reject(new Error('WebTransport closed before the session was established'));
      this.#ready.promise.catch(() => {});
    }
    const closeInfo = {
      closeCode: info.closeCode ?? 0,
      reason: info.reason ?? '',
    };
    this.#datagrams[kDatagramClose]();
    this.#incomingBidirectionalController?.close();
    this.#incomingUnidirectionalController?.close();
    this.#draining.resolve(undefined);
    this.#closed.resolve(closeInfo);
  }
  #fail(reason: unknown): void {
    if (this.#state === 'failed' || this.#state === 'closed') return;
    const error = reason instanceof Error ? reason : new Error(String(reason));
    this.#state = 'failed';
    this.#datagrams[kDatagramError](error);
    this.#incomingBidirectionalController?.error(error);
    this.#incomingUnidirectionalController?.error(error);
    this.#ready.reject(error);
    this.#closed.reject(error);
    this.#draining.reject(error);
  }
}

patchWebIdlInterface(WebTransport, {
  tag: 'WebTransport',
  constructorLength: 1,
  enumerablePrototypeMembers: [
    'url',
    'ready',
    'closed',
    'draining',
    'datagrams',
    'incomingBidirectionalStreams',
    'incomingUnidirectionalStreams',
    'responseHeaders',
    'protocol',
    'reliability',
    'congestionControl',
    'supportsReliableOnly',
    'anticipatedConcurrentIncomingUnidirectionalStreams',
    'anticipatedConcurrentIncomingBidirectionalStreams',
    'createBidirectionalStream',
    'createUnidirectionalStream',
    'close',
    'getStats',
    'exportKeyingMaterial',
  ],
  enumerableStaticMembers: ['supportsReliableOnly', 'unavailable'],
  memberLengths: {
    createBidirectionalStream: 0,
    createUnidirectionalStream: 0,
    close: 0,
    getStats: 0,
    exportKeyingMaterial: 3,
  },
});
/**
 * Create a connected `WebTransport` bound to an established HTTP/3 CONNECT
 * stream.
 *
 * This is used by Fino's HTTP/3 client and server drivers after the extended
 * CONNECT has completed. Application code should use `new WebTransport()`,
 * `HttpClient.webtransport()`, or `IncomingWebTransportRequest.accept()`.
 *
 * @internal
 */
export function _fromHttp3WebTransport(
  url: string | URL,
  init: Http3WebTransportInit,
): WebTransport {
  return WebTransport[kFromHttp3](url, init);
}
/**
 * End a session because the peer closed it: a CLOSE_WEBTRANSPORT_SESSION
 * capsule or FIN arrived on the CONNECT stream. Nothing is sent back.
 *
 * @internal
 */
export function _closeHttp3WebTransportFromPeer(
  transport: WebTransport,
  info: WebTransportCloseInfo,
): void {
  transport[kPeerClose](info);
}
/**
 * Route an incoming QUIC stream into an existing WebTransport session.
 *
 * This is the HTTP/3 driver's hook for streams whose WebTransport prefix was
 * already read while routing by session id.
 *
 * @internal
 */
export function _acceptIncomingQuicWebTransportStream(
  transport: WebTransport,
  stream: any,
  firstChunk: Uint8Array,
): void {
  transport[kAcceptIncomingQuicStream](stream, firstChunk);
}
function toBytes(data: Uint8Array | ArrayBuffer): Uint8Array {
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}
function bufferSourceBytes(source: BufferSource): Uint8Array {
  if (source instanceof ArrayBuffer) return new Uint8Array(source);
  return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
}
function normalizeHashAlgorithm(algorithm: string): string {
  const normalized = algorithm.toLowerCase().replace(/_/g, '-');
  if (normalized === 'sha-256' || normalized === 'sha256') return 'SHA-256';
  throw new TypeError(`Unsupported WebTransport serverCertificateHashes algorithm: ${algorithm}`);
}
function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}
function wrapReceiveStream(
  reader: {
    read(): Promise<{ done: false; value: Uint8Array } | { done: true; value: undefined }>;
  },
  firstChunk?: Uint8Array,
): WebTransportReceiveStream {
  let bytesRead = 0;
  let pending = firstChunk !== undefined && firstChunk.byteLength > 0 ? firstChunk : null;
  return new WebTransportReceiveStream(
    kInternalConstruct,
    {
      pull: async (controller) => {
        if (pending !== null) {
          const chunk = pending;
          pending = null;
          bytesRead += chunk.byteLength;
          controller.enqueue(chunk);
          return;
        }
        const result = await reader.read();
        if (result.done) {
          controller.close();
          return;
        }
        const chunk = result.value;
        bytesRead += chunk.byteLength;
        controller.enqueue(chunk);
      },
    },
    () => bytesRead,
  );
}
function wrapSendStream(writer: {
  write(chunk: Uint8Array): Promise<void>;
  close(): Promise<void>;
}): WebTransportSendStream {
  let bytesWritten = 0;
  return new WebTransportSendStream(
    kInternalConstruct,
    {
      write: async (chunk) => {
        const bytes = toBytes(chunk);
        bytesWritten += bytes.byteLength;
        await writer.write(bytes);
      },
      close: () => writer.close(),
      abort: async (reason) => {
        if (typeof (writer as any).resetAt === 'function') {
          await (writer as any).resetAt(0, reason);
          return;
        }
        throw new Error('WebTransport stream abort/reset is not supported by this QUIC stream');
      },
    },
    () => bytesWritten,
  );
}
function wrapBidirectionalStream(
  stream: any,
  firstReadableChunk?: Uint8Array,
): WebTransportBidirectionalStream {
  return new WebTransportBidirectionalStream(
    kInternalConstruct,
    wrapReceiveStream(stream.reader, firstReadableChunk),
    wrapSendStream(stream.writer),
  );
}
