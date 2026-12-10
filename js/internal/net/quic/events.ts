/**
 * internal:net/quic/events — QUIC Event subclasses and version-negotiation error.
 *
 * @internal
 */
import { Event } from '../../../globals/eventtarget.ts';
import type { QuicConnection } from './connection.ts';
import type { QuicStream } from './stream.ts';
import type {
  QuicAddress,
  QuicDatagramStatus,
  QuicPath,
  QuicPathValidationResult,
} from './types.ts';

/**
 * Event carrying a new `QuicConnection`, dispatched on a `QuicEndpoint`.
 *
 * Fired as the `'connection'` event when a server endpoint accepts an incoming
 * connection, giving event-driven code an alternative to awaiting
 * `endpoint.accept()`.
 *
 * ```ts no_run
 * endpoint.addEventListener('connection', (event) => {
 *   const conn = (event as QuicConnectionEvent).connection;
 *   console.log('accepted from', conn.remoteAddress.ip);
 * });
 * ```
 */
export class QuicConnectionEvent extends Event {
  /** The connection this event announces. */
  readonly connection: QuicConnection;
  /** Wrap one `QuicConnection` in an endpoint connection event. */
  constructor(
    type: string,
    init: {
      connection: QuicConnection;
    },
  ) {
    super(type);
    this.connection = init.connection;
  }
}
/**
 * Event carrying a new `QuicStream`, dispatched on a `QuicConnection`.
 *
 * Fired as the `'stream'` event when the peer opens a stream, giving
 * event-driven code an alternative to awaiting `connection.acceptStream()`.
 *
 * ```ts no_run
 * connection.addEventListener('stream', (event) => {
 *   const stream = (event as QuicStreamEvent).stream;
 *   pump(stream.readable);
 * });
 * ```
 */
export class QuicStreamEvent extends Event {
  /** The stream this event announces. */
  readonly stream: QuicStream;
  /** Wrap one `QuicStream` in a connection stream event. */
  constructor(
    type: string,
    init: {
      stream: QuicStream;
    },
  ) {
    super(type);
    this.stream = init.stream;
  }
}
/**
 * Event fired when a stream cannot send because QUIC flow control blocked it.
 *
 * Dispatched as `'blocked'` on the connection when the peer's stream- or
 * connection-level flow-control window is exhausted; the stream resumes
 * automatically once the peer extends credit.
 *
 * ```ts no_run
 * connection.addEventListener('blocked', (event) => {
 *   console.warn('stream flow-control blocked', (event as QuicStreamBlockedEvent).streamId);
 * });
 * ```
 */
export class QuicStreamBlockedEvent extends Event {
  /** Stream that was blocked by QUIC flow control. */
  readonly stream: QuicStream;
  /** Owning QUIC connection. */
  readonly connection: QuicConnection;
  /** Numeric QUIC stream identifier. */
  readonly streamId: number;
  /** Create an event carrying one flow-control blocked stream notification. */
  constructor(
    type: string,
    init: {
      stream: QuicStream;
      connection: QuicConnection;
      streamId?: number;
    },
  ) {
    super(type);
    this.stream = init.stream;
    this.connection = init.connection;
    this.streamId = init.streamId ?? init.stream.id;
  }
}
/**
 * Event fired when the peer aborts a stream's sending side with RESET_STREAM.
 *
 * Dispatched as `'reset'` on the stream; the readable side ends and no further
 * data will arrive. `errorCode` is the peer's application error code.
 *
 * ```ts no_run
 * stream.addEventListener('reset', (event) => {
 *   console.error('peer reset stream', (event as QuicStreamResetEvent).errorCode);
 * });
 * ```
 */
export class QuicStreamResetEvent extends Event {
  /** Peer application error code carried by RESET_STREAM. */
  readonly errorCode: number;
  /** Error object suitable for compatibility with existing error handlers. */
  readonly error: Error;
  /** Create an event carrying one RESET_STREAM application code. */
  constructor(
    type: string,
    init: {
      errorCode: number;
      error?: Error;
    },
  ) {
    super(type);
    this.errorCode = init.errorCode;
    this.error = init.error ?? new Error(`QUIC stream reset: ${init.errorCode}`);
  }
}
/**
 * Event carrying one received unreliable QUIC DATAGRAM payload.
 *
 * Dispatched as `'datagram'` on the connection for each received RFC 9221
 * DATAGRAM frame. Delivery is unreliable and unordered; `earlyData` marks
 * payloads that arrived in 0-RTT packet space. The same payloads are also
 * available through `connection.datagrams` as a `ReadableStream`.
 *
 * ```ts no_run
 * connection.addEventListener('datagram', (event) => {
 *   handle((event as QuicDatagramEvent).data);
 * });
 * ```
 */
export class QuicDatagramEvent extends Event {
  /** Datagram payload copied from ngtcp2 receive memory. */
  readonly data: Uint8Array;
  /** True when the datagram arrived in 0-RTT packet space. */
  readonly earlyData: boolean;
  /** Create an event carrying one received QUIC DATAGRAM payload. */
  constructor(
    type: string,
    init: {
      data: Uint8Array;
      earlyData?: boolean;
    },
  ) {
    super(type);
    this.data = init.data;
    this.earlyData = init.earlyData === true;
  }
}
/**
 * Event reporting the delivery outcome of a locally sent QUIC DATAGRAM.
 *
 * Dispatched as `'datagramack'`, `'datagramlost'`, or `'datagramabandoned'` on
 * the connection (also reflected in `status`), keyed by the `id` returned from
 * `sendDatagram()`. Because DATAGRAMs are unreliable, `lost` and `abandoned`
 * are normal outcomes, not errors.
 *
 * ```ts no_run
 * connection.addEventListener('datagramlost', (event) => {
 *   console.log('datagram lost', (event as QuicDatagramStatusEvent).id);
 * });
 * ```
 */
export class QuicDatagramStatusEvent extends Event {
  /** Application-assigned datagram identifier passed to ngtcp2. */
  readonly id: number;
  /** Delivery status reported by ngtcp2 recovery. */
  readonly status: QuicDatagramStatus;
  /** Create an event carrying one QUIC DATAGRAM delivery status update. */
  constructor(
    type: string,
    init: {
      id: number;
      status: QuicDatagramStatus;
    },
  ) {
    super(type);
    this.id = init.id;
    this.status = init.status;
  }
}
/**
 * Event carrying a server-issued NEW_TOKEN address-validation token.
 *
 * Dispatched as `'newtoken'` on a client connection when the server sends a
 * NEW_TOKEN frame. Persisting the token (for example via a session store) lets
 * a later connection to the same address skip the Retry round trip.
 *
 * ```ts no_run
 * connection.addEventListener('newtoken', (event) => {
 *   const e = event as QuicNewTokenEvent;
 *   saveToken(e.address, e.token);
 * });
 * ```
 */
export class QuicNewTokenEvent extends Event {
  /** Address-validation token received from a QUIC NEW_TOKEN frame. */
  readonly token: Uint8Array;
  /** Peer address for which the token is valid. */
  readonly address: QuicAddress;
  /** Create an event carrying a QUIC NEW_TOKEN address-validation token. */
  constructor(
    type: string,
    init: {
      token: Uint8Array;
      address: QuicAddress;
    },
  ) {
    super(type);
    this.token = init.token;
    this.address = { ...init.address };
  }
}
/**
 * Event reporting whether attempted 0-RTT early data was accepted or rejected.
 *
 * Dispatched as `'earlydata'` on a client connection that attempted 0-RTT.
 * When `rejected` is true the early data must be replayed after the handshake;
 * `reason` gives a stable, application-readable cause (for example an expired
 * or incompatible session).
 *
 * ```ts no_run
 * connection.addEventListener('earlydata', (event) => {
 *   const e = event as QuicEarlyDataEvent;
 *   if (e.rejected) replayRequest(e.reason);
 * });
 * ```
 */
export class QuicEarlyDataEvent extends Event {
  /** True when the attempted 0-RTT state is usable for early writes. */
  readonly accepted: boolean;
  /** True when early data was attempted but cannot be used. */
  readonly rejected: boolean;
  /** Stable application-readable reason for the early-data decision. */
  readonly reason: string;
  /** Create an event carrying one 0-RTT early-data decision. */
  constructor(
    type: string,
    init: {
      accepted: boolean;
      rejected: boolean;
      reason: string;
    },
  ) {
    super(type);
    this.accepted = init.accepted;
    this.rejected = init.rejected;
    this.reason = init.reason;
  }
}
/**
 * Event fired when the peer asks us to stop sending on a stream (STOP_SENDING).
 *
 * Dispatched as `'stopsending'` on the stream: the peer no longer wants data on
 * our sending side. `errorCode` is the peer's application code; the usual
 * response is to reset the stream.
 *
 * ```ts no_run
 * stream.addEventListener('stopsending', (event) => {
 *   stream.reset((event as QuicStopSendingEvent).errorCode);
 * });
 * ```
 */
export class QuicStopSendingEvent extends Event {
  /** Peer application error code carried by STOP_SENDING. */
  readonly errorCode: number;
  /** Error object suitable for compatibility with existing error handlers. */
  readonly error: Error;
  /** Create an event carrying one peer STOP_SENDING application code. */
  constructor(
    type: string,
    init: {
      errorCode: number;
      error?: Error;
    },
  ) {
    super(type);
    this.errorCode = init.errorCode;
    this.error = init.error ?? new Error(`QUIC stream stop sending: ${init.errorCode}`);
  }
}
/**
 * Event reporting the result of a QUIC path validation.
 *
 * Dispatched as `'pathvalidation'` on the connection when ngtcp2 finishes
 * probing a network path — during connection migration or when adopting a
 * server preferred address. `result` is `'success'`, `'failure'`, or
 * `'aborted'`; `path` is the path that was validated (or failed) and
 * `previousPath` the one it may fall back to.
 *
 * ```ts no_run
 * connection.addEventListener('pathvalidation', (event) => {
 *   const e = event as QuicPathValidationEvent;
 *   if (e.result === 'success') console.log('migrated to', e.path?.localAddress.ip);
 * });
 * ```
 */
export class QuicPathValidationEvent extends Event {
  /** Path-validation result reported by ngtcp2. */
  readonly result: QuicPathValidationResult;
  /** Newly validated path, or the failed path when validation failed. */
  readonly path: QuicPath | null;
  /** Fallback or previous path reported by ngtcp2, when available. */
  readonly previousPath: QuicPath | null;
  /** True when validation was for a server preferred address. */
  readonly preferredAddress: boolean;
  /** True when validation requested NEW_TOKEN generation for the new path. */
  readonly newToken: boolean;
  /** Create an event carrying path-validation result and path details. */
  constructor(
    type: string,
    init: {
      result: QuicPathValidationResult;
      path: QuicPath | null;
      previousPath?: QuicPath | null;
      preferredAddress?: boolean;
      newToken?: boolean;
    },
  ) {
    super(type);
    this.result = init.result;
    this.path = init.path;
    this.previousPath = init.previousPath ?? null;
    this.preferredAddress = init.preferredAddress === true;
    this.newToken = init.newToken === true;
  }
}
/**
 * Event carrying a connection-level error, dispatched as `'error'`.
 *
 * Fired on the connection (and re-surfaced on the owning endpoint) when a
 * connection fails — a handshake error, transport error, or unexpected native
 * failure. The connection is closing or closed by the time it fires.
 *
 * ```ts no_run
 * connection.addEventListener('error', (event) => {
 *   console.error('quic connection failed', (event as QuicErrorEvent).error);
 * });
 * ```
 */
export class QuicErrorEvent extends Event {
  /** The error that caused the connection to fail. */
  readonly error: Error;
  /** Wrap one `Error` in a connection error event. */
  constructor(
    type: string,
    init: {
      error: Error;
    },
  ) {
    super(type);
    this.error = init.error;
  }
}
/**
 * Error thrown when QUIC Version Negotiation finds no mutually supported version.
 *
 * A server offered a set of versions in a Version Negotiation packet, but none
 * of them intersects the client's enabled `versions`, so the handshake cannot
 * proceed. Both version lists are exposed as raw wire numbers for diagnostics.
 *
 * ```ts no_run
 * try {
 *   await endpoint.connect({ address, versions: ['v2'] });
 * } catch (err) {
 *   if (err instanceof QuicVersionNegotiationError) {
 *     console.error('no common version', err.requestedVersions, err.supportedVersions);
 *   }
 * }
 * ```
 */
export class QuicVersionNegotiationError extends Error {
  /** Wire version numbers the client offered. */
  readonly requestedVersions: readonly number[];
  /** Wire version numbers the server advertised as supported. */
  readonly supportedVersions: readonly number[];
  /** Build the error from the offered and advertised version lists. */
  constructor(requestedVersions: readonly number[], supportedVersions: readonly number[]) {
    super('QUIC Version Negotiation did not include a mutually supported retry version');
    this.requestedVersions = requestedVersions;
    this.supportedVersions = supportedVersions;
  }
}
