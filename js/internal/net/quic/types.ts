/**
 * internal:net/quic/types — QUIC types, interfaces, internal symbol tables,
 * protocol constants, availability flags, and class registration hooks.
 *
 * @internal
 */
import {
  NGTCP2_DEFAULT_MAX_RECV_UDP_PAYLOAD_SIZE,
  NGTCP2_MAX_CIDLEN,
  NGTCP2_MAX_UDP_PAYLOAD_SIZE,
  Pointer,
  ngtcp2Available,
  ngtcp2ResetStreamAtAvailable,
  readCStr,
  requireNgtcp2,
  sym as ngtcp2Sym,
} from './ngtcp2/bindings.ts';
import {
  cryptoAvailable,
  cryptoBackend as _cryptoBackend,
  requireCrypto,
  type QuicCaOptions,
  type QuicTlsContext,
  type QuicTlsSession,
} from './ngtcp2/crypto.ts';
import type { QuicConnection } from './connection.ts';
import type { QuicEndpoint } from './endpoint.ts';
import type { QuicListener } from './listener.ts';
import type { QuicStream } from './stream.ts';

export type { QuicCaOptions } from './ngtcp2/crypto.ts';
/**
 * A UDP socket address: an IP literal, its port, and its address family.
 *
 * This is the currency of every QUIC path. Endpoints bind to a `QuicAddress`,
 * connections carry a local and remote one, and migration and preferred-address
 * handling exchange them. The `ip` field is an unresolved literal (no DNS is
 * performed here); `family` must agree with the literal — an IPv4 dotted-quad
 * pairs with `'ipv4'` and a bracketless IPv6 literal with `'ipv6'`. A `port` of
 * `0` requests an ephemeral port, and the actual port chosen by the OS is read
 * back from the bound listener or connection address.
 *
 * ```ts no_run
 * const addr: QuicAddress = { family: 'ipv4', ip: '127.0.0.1', port: 4433 };
 * ```
 */
export type QuicAddress = {
  family: 'ipv4' | 'ipv6';
  ip: string;
  port: number;
};
export const _PTR_SIZE = 8;
export const _QUIC_PTR_PATH = 0;
export const _QUIC_PTR_PKT_INFO = 1;
export const _QUIC_PTR_DATA_LEN = 2;
export const _QUIC_PTR_VEC = 3;
/** Local and remote socket addresses associated with a QUIC network path. */
export type QuicPath = {
  /** Local UDP socket address used for the path. */
  localAddress: QuicAddress;
  /** Remote peer UDP socket address used for the path. */
  remoteAddress: QuicAddress;
};
/** Result of an ngtcp2 path-validation attempt. */
export type QuicPathValidationResult = 'success' | 'failure' | 'aborted';
/** Supported QUIC wire versions accepted by public endpoint options. */
export type QuicVersion = 'v1' | 'v2';
/** TLS 1.3 cipher suites that are compatible with QUIC packet protection. */
export type QuicTlsCipherSuite =
  | 'TLS_AES_128_GCM_SHA256'
  | 'TLS_AES_256_GCM_SHA384'
  | 'TLS_CHACHA20_POLY1305_SHA256';
/** Persisted TLS session material for future resumption and 0-RTT support. */
export type QuicSessionState = {
  /** Serialized TLS session ticket bytes, when TLS resumption is available. */
  ticket?: Uint8Array;
  /** Address-validation token received in a NEW_TOKEN frame. */
  addressToken?: Uint8Array;
  /** QUIC transport parameters associated with the session, when available. */
  transportParameters?: Uint8Array;
  /** Maximum remembered early-data bytes associated with this session. */
  earlyDataMax?: number;
  /** Negotiated QUIC version associated with the stored ticket. */
  version?: QuicVersion;
  /** Millisecond epoch expiry; expired sessions should not be reused. */
  expiresAt?: number;
};
/**
 * Storage interface used by resumption and replay-checked 0-RTT policies.
 *
 * Supplied as `sessionStore` in endpoint/connect options. On `connect()` the
 * client loads any state keyed by server name and ALPN; when the server issues
 * a session ticket or address-validation token it is saved back. Every method
 * may be synchronous or async — the driver awaits the result — so a store can
 * be an in-memory `Map` or a shared cache.
 *
 * ```ts no_run
 * import type { QuicSessionStore, QuicSessionState } from 'internal:net/quic/endpoint';
 *
 * const map = new Map<string, QuicSessionState>();
 * const store: QuicSessionStore = {
 *   load: (key) => map.get(key) ?? null,
 *   save: (key, state) => { map.set(key, state); },
 *   delete: (key) => { map.delete(key); },
 * };
 *
 * const conn = await endpoint.connect({ address, sessionStore: store });
 * ```
 */
export interface QuicSessionStore {
  /** Load a session by lookup key, or return `null` when no valid state exists. */
  load(key: string): QuicSessionState | null | Promise<QuicSessionState | null>;
  /** Persist session state for a future connection attempt. */
  save(key: string, state: QuicSessionState): void | Promise<void>;
  /** Delete a session after expiry, incompatibility, or application policy change. */
  delete(key: string): void | Promise<void>;
}
/** Explicit application policy required before sending replayable 0-RTT data. */
export type QuicEarlyDataPolicy = {
  /** Must be `true` to confirm the application has replay-safe semantics. */
  replaySafe: true;
  /** Optional cap on early-data bytes a future implementation may send. */
  maxBytes?: number;
};
/** Server Retry and address-validation configuration. Enabled by default. */
export type QuicRetryOptions =
  | false
  | {
      /** Whether this endpoint should require address validation with Retry. */
      enabled: boolean;
      /** Optional token secret. If omitted, implementations may generate one. */
      tokenSecret?: Uint8Array;
    };
/**
 * Server preferred address advertised to clients for post-handshake migration.
 *
 * A single `QuicAddress` advertises one preferred address whose family matches
 * it; the object form advertises an IPv4 and/or IPv6 preferred address pair so
 * a dual-stack client can migrate to the address in its own family. The server
 * binds an extra UDP socket per advertised address, so these must be addresses
 * the endpoint can actually bind.
 */
export type QuicPreferredAddressOptions =
  | QuicAddress
  | {
      /** IPv4 preferred address to advertise. */
      ipv4?: QuicAddress;
      /** IPv6 preferred address to advertise. */
      ipv6?: QuicAddress;
    };
/** Connection migration policy. Disabled by default. */
export type QuicMigrationOptions = {
  /** Whether active migration APIs may be used. */
  enabled?: boolean;
  /** Optional preferred address or address pair to advertise. */
  preferredAddress?: QuicPreferredAddressOptions;
  /** Whether clients should use an advertised server preferred address. */
  usePreferredAddress?: boolean;
};
/** QUIC DATAGRAM negotiation settings from RFC 9221. */
export type QuicDatagramOptions = {
  /** Whether to advertise and accept DATAGRAM frames. */
  enabled?: boolean;
  /** Maximum DATAGRAM frame size this endpoint is willing to receive. */
  maxFrameSize?: number;
  /** Maximum number of locally queued outgoing DATAGRAM frames. */
  maxPending?: number;
  /** Queue overflow policy. Defaults to dropping the oldest queued datagram. */
  dropPolicy?: 'drop-oldest' | 'drop-newest';
  /** Send attempts before a pending datagram is abandoned. */
  maxSendAttempts?: number;
};
/** Per-connection QUIC transport tuning. */
export type QuicConnectionOptions = {
  /** TLS/QUIC handshake timeout in milliseconds. */
  handshakeTimeoutMs?: number;
  /** Initial RTT estimate in milliseconds; zero uses ngtcp2's default. */
  initialRttMs?: number;
  /** Keep-alive PING timeout in milliseconds; zero disables keep-alive. */
  keepAliveTimeoutMs?: number;
  /** Maximum serialized QUIC packet payload size. */
  maxPayloadSize?: number;
  /** Initial connection-level receive window. */
  maxWindow?: number;
  /** Initial stream-level receive window. */
  maxStreamWindow?: number;
  /** ACK threshold for unacknowledged packets; zero uses ngtcp2's default. */
  unacknowledgedPacketThreshold?: number;
  /** Congestion control algorithm. */
  congestionControl?: 'cubic' | 'reno' | 'bbr';
  /** Draining period PTO multiplier; minimum is 3. */
  drainingPeriodMultiplier?: number;
  /** Peer-initiated stream idle timeout in milliseconds; zero disables it. */
  streamIdleTimeoutMs?: number;
  /** Maximum blocked local stream-open calls queued for peer credit. */
  maxPendingStreamOpens?: number;
  /** Advertised max idle timeout in milliseconds. Zero disables idle timeout. */
  maxIdleTimeoutMs?: number;
  /** Advertised connection-level initial flow-control credit. */
  initialMaxData?: number;
  /** Advertised bidirectional stream receive credit for locally initiated streams. */
  initialMaxStreamDataBidiLocal?: number;
  /** Advertised bidirectional stream receive credit for peer-initiated streams. */
  initialMaxStreamDataBidiRemote?: number;
  /** Advertised unidirectional stream receive credit. */
  initialMaxStreamDataUni?: number;
  /** Advertised peer-created bidirectional stream limit. */
  initialMaxStreamsBidi?: number;
  /** Advertised peer-created unidirectional stream limit. */
  initialMaxStreamsUni?: number;
  /** Advertised active connection ID limit; clamped to 2..8. */
  activeConnectionIdLimit?: number;
  /** Advertised maximum ACK delay in milliseconds. */
  maxAckDelayMs?: number;
  /** Advertised ACK delay exponent. */
  ackDelayExponent?: number;
  /** Whether to advertise disable_active_migration. */
  disableActiveMigration?: boolean;
  /** Length in bytes for locally generated connection IDs. */
  cidLength?: number;
};
/** Token-bucket rate limit configuration for endpoint packet defenses. */
export type QuicRateLimitOptions =
  | false
  | {
      /** Tokens replenished per second. */
      rate?: number;
      /** Maximum burst tokens available before throttling starts. */
      burst?: number;
    };
/** Source-address allow/deny lists for incoming server packets. */
export type QuicSourceAddressOptions = {
  /** Optional exact IP or normalized address keys that are permitted. */
  allow?: string[];
  /** Optional exact IP or normalized address keys that are blocked. */
  deny?: string[];
};
/** Server-side QUIC transport controls and packet-defense tuning. */
export type QuicTransportOptions = {
  /** When true, refuse new server connection Initials without creating sessions. */
  busy?: boolean;
  /** Maximum active server connections accepted by this endpoint. Zero means unlimited. */
  maxConnections?: number;
  /** Maximum active server connections per remote IP address. Zero means unlimited. */
  maxConnectionsPerRemoteAddress?: number;
  /** Source-address allow/deny filtering applied before QUIC packet parsing. */
  sourceAddress?: QuicSourceAddressOptions;
  /** Retry token expiry in milliseconds. */
  retryTokenTimeoutMs?: number;
  /** NEW_TOKEN/address-token expiry in milliseconds. */
  addressTokenTimeoutMs?: number;
  /** Maximum address-validation cache entries. */
  addressValidationCacheSize?: number;
  /** Retry packet rate limit. */
  retryRateLimit?: QuicRateLimitOptions;
  /** Version Negotiation packet rate limit. */
  versionNegotiationRateLimit?: QuicRateLimitOptions;
  /** Stateless reset packet rate limit. */
  statelessResetRateLimit?: QuicRateLimitOptions;
  /** Immediate CONNECTION_CLOSE packet rate limit for refused Initial packets. */
  immediateCloseRateLimit?: QuicRateLimitOptions;
  /** Server session creation rate limit per remote address. */
  sessionCreationRateLimit?: QuicRateLimitOptions;
  /** Disable stateless resets for unknown short-header packets. */
  disableStatelessReset?: boolean;
  /** Whether to exchange ECN packet metadata with ngtcp2. Disabled by default. */
  ecn?: boolean;
};
/** qlog diagnostics configuration. Disabled by default. */
export type QuicQlogOptions =
  | false
  | {
      /** Directory or file path for qlog output, depending on implementation policy. */
      path?: string;
    };
/** TLS keylog diagnostics configuration. Disabled by default. */
export type QuicKeylogOptions =
  | false
  | {
      /** File path for SSLKEYLOGFILE-compatible output. */
      path: string;
    };
/**
 * Endpoint-wide defaults inherited by every `listen()` and `connect()` call.
 *
 * These are the baseline for the endpoint. A `QuicListenOptions` or
 * `QuicConnectOptions` passed to `listen()`/`connect()` is resolved against
 * these defaults, so a value set here applies to every listener and connection
 * on the endpoint unless the per-call options override it. Only `socket` is
 * endpoint-only (it configures the UDP sockets themselves and cannot be
 * overridden per connection).
 *
 * ```ts no_run
 * import { QuicEndpoint } from 'internal:net/quic/endpoint';
 *
 * const endpoint = new QuicEndpoint({
 *   alpnProtocols: ['h3'],
 *   versions: ['v1', 'v2'],
 *   datagrams: { enabled: true },
 *   connection: { maxIdleTimeoutMs: 30_000 },
 *   socket: { reusePort: true },
 * });
 * ```
 */
export interface QuicEndpointOptions {
  /** Default ALPN protocol list offered/accepted; defaults to `['h3', 'fino-hq']`. */
  alpnProtocols?: string[];
  /** QUIC wire versions to enable; order expresses preference. */
  versions?: QuicVersion[];
  /** Restrict the TLS 1.3 cipher suites offered for QUIC packet protection. */
  tlsCipherSuites?: QuicTlsCipherSuite[];
  /** Named key-exchange groups (curves) to offer, in preference order. */
  tlsGroups?: string[];
  /** Server Retry / address-validation policy. Enabled by default. */
  retry?: QuicRetryOptions;
  /** Store used to persist and resume TLS session state for 0-RTT/resumption. */
  sessionStore?: QuicSessionStore;
  /** 0-RTT early-data policy; `false` (default) disables early data. */
  earlyData?: false | QuicEarlyDataPolicy;
  /** Connection migration and preferred-address policy. */
  migration?: QuicMigrationOptions;
  /** RFC 9221 DATAGRAM negotiation and queueing settings. */
  datagrams?: QuicDatagramOptions;
  /** Per-connection transport tuning (windows, timeouts, congestion control). */
  connection?: QuicConnectionOptions;
  /** Server-side packet defenses and connection limits. */
  transport?: QuicTransportOptions;
  /** qlog diagnostics output. Disabled by default. */
  qlog?: QuicQlogOptions;
  /** TLS keylog (SSLKEYLOGFILE) diagnostics. Disabled by default. */
  keylog?: QuicKeylogOptions;
  /** UDP socket tuning applied to every socket this endpoint binds. */
  socket?: QuicSocketOptions;
}
/**
 * Low-level UDP socket tuning applied to every socket an endpoint binds.
 *
 * These map directly onto `setsockopt` calls made when the endpoint binds a
 * datagram socket. They affect all listeners and the ephemeral client sockets
 * alike, and cannot be changed per connection.
 */
export type QuicSocketOptions = {
  /** For IPv6 sockets, refuse IPv4-mapped addresses (sets `IPV6_V6ONLY`). */
  ipv6Only?: boolean;
  /** Enable `SO_REUSEPORT` so multiple endpoints can share a port for load spreading. */
  reusePort?: boolean;
  /** Requested `SO_RCVBUF` receive buffer size in bytes. */
  receiveBufferSize?: number;
  /** Requested `SO_SNDBUF` send buffer size in bytes. */
  sendBufferSize?: number;
  /** Outgoing packet TTL / hop limit. */
  ttl?: number;
};
/**
 * Options for a single `QuicEndpoint.listen()` call.
 *
 * `certificateFile` and `privateKeyFile` are mandatory — `listen()` throws a
 * `TypeError` without them. Every other field is optional and, when omitted,
 * inherits the endpoint's `QuicEndpointOptions` default. The TLS and transport
 * fields shared with the endpoint (`versions`, `retry`, `datagrams`, and so on)
 * override the endpoint default for connections accepted by this listener only.
 *
 * ```ts no_run
 * const listener = await endpoint.listen({
 *   address: { family: 'ipv4', ip: '0.0.0.0', port: 4433 },
 *   certificateFile: '/etc/tls/cert.pem',
 *   privateKeyFile: '/etc/tls/key.pem',
 *   alpnProtocols: ['h3'],
 *   clientAuth: 'request',
 *   sni: {
 *     'api.example.com': {
 *       certificateFile: '/etc/tls/api-cert.pem',
 *       privateKeyFile: '/etc/tls/api-key.pem',
 *     },
 *   },
 * });
 * ```
 */
export interface QuicListenOptions {
  /** Local address to bind; a port of `0` requests an ephemeral port. */
  address?: QuicAddress;
  /** ALPN protocols this listener accepts; overrides the endpoint default. */
  alpnProtocols?: string[];
  /** Path to the PEM server certificate chain. Required. */
  certificateFile?: string;
  /** Path to the PEM server private key. Required. */
  privateKeyFile?: string;
  /** Whether client certificates are requested or required during the handshake. */
  clientAuth?: 'none' | 'request' | 'require';
  /** Request a client certificate; shorthand that maps onto `clientAuth`. */
  verifyClient?: boolean;
  /** Fail the handshake when a presented client certificate does not verify. */
  rejectUnauthorized?: boolean;
  /** Trust anchors used to verify client certificates. */
  ca?: QuicCaOptions;
  /** Per-server-name TLS contexts selected by the client's SNI value. */
  sni?: Record<string, QuicSNIContextOptions>;
  /** QUIC wire versions this listener accepts. */
  versions?: QuicVersion[];
  /** TLS 1.3 cipher suites offered by this listener. */
  tlsCipherSuites?: QuicTlsCipherSuite[];
  /** Named key-exchange groups offered by this listener. */
  tlsGroups?: string[];
  /** Retry / address-validation policy for this listener. */
  retry?: QuicRetryOptions;
  /** Session store used for this listener's resumption state. */
  sessionStore?: QuicSessionStore;
  /** 0-RTT early-data policy for connections accepted by this listener. */
  earlyData?: false | QuicEarlyDataPolicy;
  /** Migration / preferred-address policy advertised to accepted clients. */
  migration?: QuicMigrationOptions;
  /** DATAGRAM negotiation settings for this listener. */
  datagrams?: QuicDatagramOptions;
  /** Per-connection transport tuning for accepted connections. */
  connection?: QuicConnectionOptions;
  /** Server packet defenses and connection limits for this listener. */
  transport?: QuicTransportOptions;
  /** qlog diagnostics for connections accepted by this listener. */
  qlog?: QuicQlogOptions;
  /** TLS keylog diagnostics for connections accepted by this listener. */
  keylog?: QuicKeylogOptions;
}
/**
 * TLS context for one server name, selected by the client's SNI extension.
 *
 * Supplied through `QuicListenOptions.sni` (or `QuicListener.setSNIContexts`),
 * keyed by the server name it serves. `certificateFile` and `privateKeyFile`
 * are required; the remaining fields default to the listener's own values when
 * omitted, so an SNI entry can share the listener's ALPN and client-auth policy
 * while presenting a different certificate.
 */
export type QuicSNIContextOptions = {
  /** Path to the PEM certificate chain presented for this server name. */
  certificateFile: string;
  /** Path to the PEM private key for this server name. */
  privateKeyFile: string;
  /** ALPN protocols for this server name; defaults to the listener's list. */
  alpnProtocols?: string[];
  /** Named key-exchange groups for this server name. */
  tlsGroups?: string[];
  /** Client-certificate policy for this server name. */
  clientAuth?: 'none' | 'request' | 'require';
  /** Request a client certificate for this server name. */
  verifyClient?: boolean;
  /** Reject unverified client certificates for this server name. */
  rejectUnauthorized?: boolean;
  /** Trust anchors used to verify client certificates for this server name. */
  ca?: QuicCaOptions;
};
/**
 * Options for a single `QuicEndpoint.connect()` call.
 *
 * `address` is the only required field — it names the server to dial. When
 * `serverName` is omitted it defaults to `'localhost'`; it is used both for SNI
 * and for certificate verification when `verifyPeer` is set. Peer verification
 * is opt-in: `verifyPeer` defaults to `false`, so callers dialing untrusted or
 * self-signed servers get a working connection, and production clients should
 * set it to `true` (optionally with `ca` trust anchors). Every non-address
 * field inherits the endpoint default when omitted.
 *
 * ```ts no_run
 * const conn = await endpoint.connect({
 *   address: { family: 'ipv4', ip: '203.0.113.10', port: 4433 },
 *   serverName: 'example.com',
 *   verifyPeer: true,
 *   alpnProtocols: ['h3'],
 * });
 * ```
 */
export interface QuicConnectOptions {
  /** Remote server address to dial. Required. */
  address: QuicAddress;
  /** ALPN protocols offered to the server; overrides the endpoint default. */
  alpnProtocols?: string[];
  /** SNI / certificate-verification hostname; defaults to `'localhost'`. */
  serverName?: string;
  /** Verify the server certificate against the trust store. Defaults to `false`. */
  verifyPeer?: boolean;
  /** Path to a PEM client certificate chain for mutual TLS. */
  certificateFile?: string;
  /** Path to the PEM client private key for mutual TLS. */
  privateKeyFile?: string;
  /** Trust anchors used to verify the server certificate. */
  ca?: QuicCaOptions;
  /** QUIC wire versions offered, in preference order. */
  versions?: QuicVersion[];
  /** TLS 1.3 cipher suites offered to the server. */
  tlsCipherSuites?: QuicTlsCipherSuite[];
  /** Named key-exchange groups offered to the server. */
  tlsGroups?: string[];
  /** Retry-token handling for this connection. */
  retry?: QuicRetryOptions;
  /** Session store consulted for resumption/0-RTT state, keyed by server name and ALPN. */
  sessionStore?: QuicSessionStore;
  /** 0-RTT early-data policy for this connection. */
  earlyData?: false | QuicEarlyDataPolicy;
  /** Migration policy, including whether active migration is permitted. */
  migration?: QuicMigrationOptions;
  /** DATAGRAM negotiation settings for this connection. */
  datagrams?: QuicDatagramOptions;
  /** Per-connection transport tuning. */
  connection?: QuicConnectionOptions;
  /** Transport-level controls (mostly server-side; ECN applies to clients too). */
  transport?: QuicTransportOptions;
  /** qlog diagnostics for this connection. */
  qlog?: QuicQlogOptions;
  /** TLS keylog diagnostics for this connection. */
  keylog?: QuicKeylogOptions;
}
export type QueueResolver<T> = {
  resolve(value: T): void;
  reject(error: Error): void;
};
/** Cancellation controls for opening a locally initiated QUIC stream. */
export type QuicStreamOpenOptions = {
  /** Abort while waiting for peer stream credit. */
  signal?: AbortSignal;
};
export type QuicConnectionState = 'connecting' | 'connected' | 'closing' | 'closed';
/**
 * Parameters for a graceful or immediate QUIC connection close.
 *
 * Passed to `QuicConnection.close()`, `QuicConnection.destroy()`, and
 * `QuicEndpoint.closeGracefully()`. `errorCode` defaults to `0` (no error) and
 * must be a non-negative finite number, or normalization throws a `RangeError`.
 * `type` selects the CONNECTION_CLOSE frame flavor: `'application'` (the
 * default) carries an application error code, `'transport'` a QUIC transport
 * error code. `reason` defaults to the empty string.
 */
export type QuicCloseOptions = {
  /** Non-negative error code sent in the CONNECTION_CLOSE frame; defaults to `0`. */
  errorCode?: number;
  /** Whether the close is an application or transport-level close; defaults to `'application'`. */
  type?: 'transport' | 'application';
  /** Human-readable close reason; defaults to `''`. */
  reason?: string;
};
/**
 * Resolved details of why a connection closed, read from `QuicConnection.closeInfo`.
 *
 * Available once the connection has entered its closing/closed state. `remote`
 * distinguishes a peer-initiated close (a received CONNECTION_CLOSE) from a
 * local one.
 */
export type QuicCloseInfo = {
  /** Error code carried by the CONNECTION_CLOSE frame. */
  errorCode: number;
  /** Human-readable reason, or the empty string when none was given. */
  reason: string;
  /** Whether the code is an application or transport error code. */
  type: 'transport' | 'application';
  /** True when the peer initiated the close; false for a local close. */
  remote: boolean;
};
/**
 * Outcome of TLS certificate verification for the connected peer.
 *
 * Read from `QuicConnection.peerVerification` after the handshake. `verified`
 * is true when the peer presented a certificate that passed verification;
 * otherwise `errorCode`/`reason` describe the verification failure.
 */
export type QuicPeerVerification = {
  /** True when the peer certificate chain verified successfully. */
  verified: boolean;
  /** TLS verification result code; `0` on success. */
  errorCode: number;
  /** Human-readable verification failure reason, or `null` on success. */
  reason: string | null;
};
export type ResolvedRetryOptions =
  | {
      enabled: false;
    }
  | {
      enabled: true;
      tokenSecret?: Uint8Array;
    };
export type ResolvedPreferredAddressOptions = {
  ipv4?: QuicAddress;
  ipv6?: QuicAddress;
};
export type ResolvedMigrationOptions = {
  enabled: boolean;
  preferredAddress?: ResolvedPreferredAddressOptions;
  usePreferredAddress: boolean;
};
/** Delivery state for a locally sent QUIC DATAGRAM frame. */
export type QuicDatagramStatus = 'ack' | 'lost' | 'abandoned';
/**
 * How to decode a string payload passed to `QuicConnection.sendDatagram()`.
 *
 * Only applies when the payload is a string; binary payloads
 * (`ArrayBuffer`/typed array) are sent verbatim. Defaults to `'utf8'`.
 */
export type QuicDatagramEncoding = 'utf8' | 'hex' | 'base64';
export type QuicDatagramBytes = string | ArrayBuffer | ArrayBufferView;
/**
 * Payload accepted by `QuicConnection.sendDatagram()`.
 *
 * A string (decoded per the `QuicDatagramEncoding` argument), raw bytes, or a
 * promise resolving to either — the connection awaits the promise before
 * framing the DATAGRAM, so a value can be produced lazily at send time.
 */
export type QuicDatagramSource = QuicDatagramBytes | PromiseLike<QuicDatagramBytes>;
export type ResolvedDatagramOptions = {
  enabled: boolean;
  maxFrameSize: number;
  maxPending: number;
  dropPolicy: 'drop-oldest' | 'drop-newest';
  maxSendAttempts: number;
};
export type ResolvedConnectionOptions = {
  handshakeTimeout: bigint;
  initialRtt: bigint;
  keepAliveTimeout: bigint;
  maxPayloadSize: number;
  maxWindow: bigint;
  maxStreamWindow: bigint;
  unacknowledgedPacketThreshold: bigint;
  congestionControl: 'cubic' | 'reno' | 'bbr';
  drainingPeriodMultiplier: number;
  streamIdleTimeout: bigint;
  maxPendingStreamOpens: number;
  maxIdleTimeout: bigint;
  initialMaxData: bigint;
  initialMaxStreamDataBidiLocal: bigint;
  initialMaxStreamDataBidiRemote: bigint;
  initialMaxStreamDataUni: bigint;
  initialMaxStreamsBidi: bigint;
  initialMaxStreamsUni: bigint;
  activeConnectionIdLimit: bigint;
  maxAckDelay: bigint;
  ackDelayExponent: bigint;
  disableActiveMigration: boolean;
  cidLength: number;
};
export type ResolvedRateLimitOptions = {
  rate: number;
  burst: number;
};
export type ResolvedTransportOptions = {
  busy: boolean;
  maxConnections: number;
  maxConnectionsPerRemoteAddress: number;
  sourceAddress: {
    allow: Set<string> | null;
    deny: Set<string>;
  };
  retryTokenTimeout: bigint;
  addressTokenTimeout: bigint;
  addressValidationCacheSize: number;
  retryRateLimit: ResolvedRateLimitOptions;
  versionNegotiationRateLimit: ResolvedRateLimitOptions;
  statelessResetRateLimit: ResolvedRateLimitOptions;
  immediateCloseRateLimit: ResolvedRateLimitOptions;
  sessionCreationRateLimit: ResolvedRateLimitOptions;
  disableStatelessReset: boolean;
  ecn: boolean;
};
/**
 * Frozen view of a resolved token-bucket rate limit.
 *
 * Exposed inside `QuicResolvedTransportOptions` so callers can inspect the
 * effective packet-defense limits after endpoint defaults have been applied.
 */
export type QuicResolvedRateLimitOptions = {
  /** Tokens replenished per second. */
  readonly rate: number;
  /** Maximum burst tokens before throttling engages. */
  readonly burst: number;
};
/**
 * Frozen view of the resolved source-address allow/deny lists.
 *
 * `allow` is `null` when no allow-list was configured (all sources permitted
 * unless denied); otherwise only the listed keys are permitted. `deny` always
 * takes precedence over `allow`.
 */
export type QuicResolvedSourceAddressOptions = {
  /** Permitted source-address keys, or `null` when no allow-list is set. */
  readonly allow: readonly string[] | null;
  /** Source-address keys that are always blocked. */
  readonly deny: readonly string[];
};
/**
 * Frozen snapshot of an endpoint's resolved server-transport controls.
 *
 * Returned by `QuicEndpoint.transport`. Every field reflects the effective
 * value after endpoint defaults and per-call overrides were merged, with
 * millisecond timeouts denormalized back from ngtcp2's nanosecond internals.
 */
export type QuicResolvedTransportOptions = {
  readonly busy: boolean;
  readonly maxConnections: number;
  readonly maxConnectionsPerRemoteAddress: number;
  readonly sourceAddress: QuicResolvedSourceAddressOptions;
  readonly retryTokenTimeoutMs: number;
  readonly addressTokenTimeoutMs: number;
  readonly addressValidationCacheSize: number;
  readonly retryRateLimit: QuicResolvedRateLimitOptions;
  readonly versionNegotiationRateLimit: QuicResolvedRateLimitOptions;
  readonly statelessResetRateLimit: QuicResolvedRateLimitOptions;
  readonly immediateCloseRateLimit: QuicResolvedRateLimitOptions;
  readonly sessionCreationRateLimit: QuicResolvedRateLimitOptions;
  readonly disableStatelessReset: boolean;
  readonly ecn: boolean;
};
/**
 * Frozen snapshot of an endpoint's resolved per-connection transport tuning.
 *
 * Returned by `QuicEndpoint.connection`. It exposes the effective values with
 * timeouts and windows converted back to the millisecond/byte units of
 * `QuicConnectionOptions` (the internal representation is nanosecond/bigint).
 */
export type QuicResolvedConnectionOptions = {
  readonly handshakeTimeoutMs: number;
  readonly initialRttMs: number;
  readonly keepAliveTimeoutMs: number;
  readonly maxPayloadSize: number;
  readonly maxWindow: number;
  readonly maxStreamWindow: number;
  readonly unacknowledgedPacketThreshold: number;
  readonly congestionControl: 'cubic' | 'reno' | 'bbr';
  readonly drainingPeriodMultiplier: number;
  readonly streamIdleTimeoutMs: number;
  readonly maxPendingStreamOpens: number;
  readonly cidLength: number;
};
export type ResolvedQuicOptions = {
  versions: QuicVersion[];
  tlsCipherSuites: QuicTlsCipherSuite[] | null;
  tlsGroups: string[] | null;
  retry: ResolvedRetryOptions;
  sessionStore?: QuicSessionStore | undefined;
  earlyData: false | QuicEarlyDataPolicy;
  migration: ResolvedMigrationOptions;
  datagrams: ResolvedDatagramOptions;
  connection: ResolvedConnectionOptions;
  transport: ResolvedTransportOptions;
  qlog: QuicQlogOptions;
  keylog: QuicKeylogOptions;
};
export type QuicEndpointStats = {
  /** Millisecond epoch when the endpoint was created. */
  createdAt: number;
  /** Millisecond epoch when the endpoint was closed, or `null` while open. */
  destroyedAt: number | null;
  packetsReceived: number;
  packetsSent: number;
  bytesReceived: number;
  bytesSent: number;
  packetsBlocked: number;
  sourceBlockedPackets: number;
  serverBusyCount: number;
  connectionLimitPackets: number;
  retrySent: number;
  retryRateLimited: number;
  retryTokenAccepted: number;
  retryTokenRejected: number;
  addressTokenAccepted: number;
  addressTokenRejected: number;
  versionNegotiationSent: number;
  versionNegotiationRateLimited: number;
  statelessResetSent: number;
  statelessResetRateLimited: number;
  immediateCloseSent: number;
  immediateCloseRateLimited: number;
  sessionCreationRateLimited: number;
  serverConnections: number;
  clientConnections: number;
  activeServerConnections: number;
  activeConnections: number;
};
/**
 * Per-connection counters and recovery metrics, read from `QuicConnection.stats`.
 *
 * Each read returns a frozen snapshot refreshed from ngtcp2's live connection
 * info, so the RTT, congestion-window, bytes-in-flight, and loss fields track
 * the current recovery state rather than lifetime totals. Timestamps are
 * millisecond epochs and are `null` until the corresponding milestone occurs
 * (`connectedAt` on handshake completion, `closingAt`/`destroyedAt` on close).
 * Stream and datagram counts are lifetime totals for the connection.
 */
export type QuicConnectionStats = {
  readonly createdAt: number;
  readonly connectedAt: number | null;
  readonly handshakeConfirmedAt: number | null;
  readonly closingAt: number | null;
  readonly destroyedAt: number | null;
  readonly bytesReceived: number;
  readonly bytesSent: number;
  readonly packetsReceived: number;
  readonly packetsSent: number;
  readonly datagramsReceived: number;
  readonly datagramsSent: number;
  readonly datagramsAcked: number;
  readonly datagramsLost: number;
  readonly datagramsAbandoned: number;
  readonly streamsOpened: number;
  readonly streamsReceived: number;
  readonly bidiIncomingStreams: number;
  readonly bidiOutgoingStreams: number;
  readonly uniIncomingStreams: number;
  readonly uniOutgoingStreams: number;
  readonly streamsClosed: number;
  readonly maxBytesInFlight: number;
  readonly bytesInFlight: number;
  readonly blockCount: number;
  readonly congestionWindow: number;
  readonly latestRttMs: number;
  readonly minRttMs: number;
  readonly rttVarianceMs: number;
  readonly smoothedRttMs: number;
  readonly slowStartThreshold: number;
  readonly packetsLost: number;
  readonly bytesLost: number;
  readonly pingReceived: number;
  readonly packetsDiscarded: number;
  readonly streamsIdleTimedOut: number;
  readonly pendingWriteBytes: number;
  readonly outstandingStreamBytes: number;
  readonly qlogOpenFailed: number;
  readonly qlogWriteFailed: number;
};
/**
 * Per-stream byte and offset counters, read from `QuicStream.stats`.
 *
 * Each read returns a frozen snapshot. `finalSize` is `null` until the stream's
 * final size is known (a FIN was received or the stream was reset). The
 * `maxOffset*` fields track how far each end of the stream has progressed, and
 * `bytesAccumulated`/`maxBytesAccumulated` report current and peak buffered
 * receive bytes so a slow reader's backlog is visible. Closing the local writer
 * only commits a FIN; acknowledgement fields advance later from ngtcp2's peer
 * ACK notifications.
 */
export type QuicStreamStats = {
  readonly createdAt: number;
  readonly openedAt: number | null;
  readonly receivedAt: number | null;
  /** Millisecond epoch of the most recent peer acknowledgement, or `null`. */
  readonly ackedAt: number | null;
  readonly destroyedAt: number | null;
  readonly bytesReceived: number;
  readonly bytesSent: number;
  /** Sent payload bytes acknowledged by the peer transport. */
  readonly bytesAcked: number;
  readonly finalSize: number | null;
  readonly maxOffset: number;
  /** Greatest exclusive stream offset acknowledged by the peer transport. */
  readonly maxOffsetAcked: number;
  readonly maxOffsetReceived: number;
  readonly maxOffsetSent: number;
  readonly bytesAccumulated: number;
  readonly maxBytesAccumulated: number;
};
/**
 * Decoded QUIC transport parameters for one side of a connection.
 *
 * Returned by `QuicConnection.localTransportParameters` and
 * `.remoteTransportParameters` (both `null` before the native connection
 * exists). It exposes the negotiated flow-control limits, idle timeout, ACK
 * tuning, migration flag, advertised preferred address, and the connection-ID
 * fields QUIC uses to bind the handshake — including the byte-array CIDs, each
 * `null` when the peer did not send it.
 */
export type QuicTransportParameterSnapshot = {
  readonly initialMaxStreamDataBidiLocal: number;
  readonly initialMaxStreamDataBidiRemote: number;
  readonly initialMaxStreamDataUni: number;
  readonly initialMaxData: number;
  readonly initialMaxStreamsBidi: number;
  readonly initialMaxStreamsUni: number;
  readonly maxIdleTimeoutMs: number;
  readonly maxUdpPayloadSize: number;
  readonly activeConnectionIdLimit: number;
  readonly ackDelayExponent: number;
  readonly maxAckDelayMs: number;
  readonly maxDatagramFrameSize: number;
  readonly disableActiveMigration: boolean;
  readonly preferredAddress: QuicAddress | null;
  readonly originalDestinationConnectionId: Uint8Array | null;
  readonly initialSourceConnectionId: Uint8Array | null;
  readonly retrySourceConnectionId: Uint8Array | null;
  readonly statelessResetToken: Uint8Array | null;
};
/**
 * Cancelable timer handle returned by an injected QUIC runtime.
 *
 * @internal
 */
export type QuicTimerHandle = {
  /** Prevent the timer callback from running if it has not fired yet. */
  cancel(): void;
};
/**
 * Clock and scheduling hooks used by the QUIC driver.
 *
 * Real endpoints use `performance.now()`, the native event loop, and
 * microtasks. Simulator tests inject a runtime backed by the simulator clock so
 * ngtcp2 expiry handling, PTO, idle timeout, and write deferral can be advanced
 * deterministically.
 *
 * ```ts no_run
 * import { QuicEndpoint, type QuicRuntime } from 'internal:net/quic/endpoint';
 *
 * let virtualNs = 0n;
 * const runtime: QuicRuntime = {
 *   nowNs: () => virtualNs,
 *   setTimer: (delayMs, cb) => { const id = setTimeout(cb, delayMs); return { cancel: () => clearTimeout(id) }; },
 *   defer: (cb) => { queueMicrotask(cb); },
 * };
 * const endpoint = new QuicEndpoint({}, { runtime });
 * ```
 *
 * @internal
 */
export interface QuicRuntime {
  /** Return the current QUIC timestamp in nanoseconds. */
  nowNs(): bigint;
  /** Schedule a callback after `delayMs` milliseconds in this runtime. */
  setTimer(delayMs: number, callback: () => void): QuicTimerHandle;
  /** Run a callback after the current native callback or scheduling turn. */
  defer(callback: () => void): void;
}
export type QuicDatagramPathMetadata = {
  localSockaddr: ArrayBuffer;
  localSockaddrLen: number;
  remoteSockaddr: ArrayBuffer;
  remoteSockaddrLen: number;
};
export type QuicDatagramPacket = {
  data: Uint8Array;
  addr?: QuicAddress;
  ecn?: number;
  path?: QuicDatagramPathMetadata;
};
export type QuicDatagramPacketCallback = (
  data: Uint8Array,
  addr: QuicAddress | undefined,
  ecn: number | undefined,
  path: QuicDatagramPathMetadata | undefined,
) => void;
/**
 * Bound datagram transport used by the ngtcp2 endpoint driver.
 *
 * Implementations may wrap a real UDP socket or an in-memory simulator
 * datagram endpoint. `recvNow()` is nonblocking and returns `null` when no
 * packet is currently readable; callers use `waitReadable()` to suspend until
 * another packet may be available. The optional `recvBatch`/`recvBatchEach` and
 * `sendBatch` methods let an implementation move several packets per syscall;
 * the driver falls back to the single-packet methods when they are absent.
 *
 * ```ts no_run
 * import type { QuicDatagramTransport } from 'internal:net/quic/endpoint';
 *
 * async function drain(transport: QuicDatagramTransport) {
 *   while (!transport.closed) {
 *     let packet = transport.recvNow(1200);
 *     while (packet !== null) {
 *       handle(packet.data, packet.addr);
 *       packet = transport.recvNow(1200);
 *     }
 *     await transport.waitReadable();
 *   }
 * }
 * ```
 *
 * @internal
 */
export interface QuicDatagramTransport {
  /** Stable transport identifier stored in ngtcp2 path user data. */
  readonly id: number;
  /** Local bound address for this datagram transport. */
  readonly address: QuicAddress;
  /** Whether this transport has been closed. */
  readonly closed: boolean;
  /** Read one packet if available, or return `null` without blocking. */
  recvNow(maxBytes: number): QuicDatagramPacket | null;
  /** Read up to `maxPackets` packets if available, or return an empty array. */
  recvBatch?(maxPackets: number, maxBytes: number): QuicDatagramPacket[];
  /** Read up to `maxPackets` packets and invoke `callback` for each packet. */
  recvBatchEach?(
    maxPackets: number,
    maxBytes: number,
    callback: QuicDatagramPacketCallback,
  ): number;
  /** Resolve once the transport may have data to read. */
  waitReadable(): Promise<void>;
  /** Try to send one datagram immediately, returning bytes written or errno. */
  sendNow(data: Uint8Array, dest: QuicAddress, ecn?: number): number;
  /** Try to send several datagrams immediately, preserving packet order. */
  sendBatch?(
    packets: Array<{
      data: Uint8Array;
      dest: QuicAddress;
      ecn?: number;
    }>,
  ): {
    sent: number;
    errno: number | null;
  };
  /** Resolve once the transport may be writable after send pressure. */
  waitWritable(): Promise<void>;
  /** Close the transport and release its resources. */
  close(): void;
}
/**
 * Factory that binds QUIC datagram transports for an endpoint.
 *
 * The endpoint calls `bind()` for every socket it needs: each listener address,
 * each advertised preferred address, and one ephemeral socket per outgoing
 * client connection. Injecting a factory through `QuicEndpointInternals` lets a
 * test replace the real UDP layer wholesale while the endpoint logic is
 * unchanged.
 *
 * ```ts no_run
 * import { QuicEndpoint, type QuicDatagramTransportFactory } from 'internal:net/quic/endpoint';
 *
 * const transportFactory: QuicDatagramTransportFactory = {
 *   bind: (address) => openSimulatedSocket(address),
 * };
 * const endpoint = new QuicEndpoint({}, { transportFactory });
 * ```
 *
 * @internal
 */
export interface QuicDatagramTransportFactory {
  /** Bind a transport to `address`, resolving with the actual local address (ephemeral ports resolved). */
  bind(
    address: QuicAddress,
    options?: {
      ecn?: boolean;
    },
  ): Promise<QuicDatagramTransport>;
}
/**
 * Optional test-only dependencies for `QuicEndpoint`.
 *
 * These hooks are intentionally not part of the stable public QUIC API. They
 * let deterministic simulator tests replace UDP sockets and wall-clock timers
 * while preserving the public `fino:net/quic` behavior for normal callers.
 * They are passed as the second argument to the `QuicEndpoint` constructor.
 *
 * ```ts no_run
 * import { QuicEndpoint, type QuicEndpointInternals } from 'internal:net/quic/endpoint';
 *
 * const internals: QuicEndpointInternals = {
 *   transportFactory,
 *   runtime,
 *   clientBindAddress: { family: 'ipv4', ip: '127.0.0.1', port: 0 },
 * };
 * const endpoint = new QuicEndpoint({ alpnProtocols: ['h3'] }, internals);
 * ```
 *
 * @internal
 */
export interface QuicEndpointInternals {
  /** Datagram transport factory to use instead of real UDP sockets. */
  transportFactory?: QuicDatagramTransportFactory;
  /** Clock and scheduler to use instead of the real runtime. */
  runtime?: QuicRuntime;
  /**
   * Local client UDP address to bind for new outgoing connections.
   *
   * @internal
   */
  clientBindAddress?: QuicAddress;
}
export type PreferredAddressEntry = {
  cid: ArrayBuffer;
  statelessResetToken: Uint8Array;
};
export type PreferredAddressParams = {
  ipv4?: PreferredAddressEntry & {
    address: QuicAddress;
  };
  ipv6?: PreferredAddressEntry & {
    address: QuicAddress;
  };
};
export const quicIncomingStreamHook = Symbol('fino.quic.incomingStreamHook');
const _quicBytesWriterInternals_closeFromStopSending: unique symbol = Symbol(
  'fino.quic.bytesWriter.closeFromStopSending',
);
export const quicBytesWriterInternals = {
  closeFromStopSending: _quicBytesWriterInternals_closeFromStopSending,
} as const;
const _quicEndpointInternals_inspectAddressValidationStats: unique symbol = Symbol(
  'fino.quic.endpoint.inspectAddressValidationStats',
);
const _quicEndpointInternals_bindTransport: unique symbol = Symbol(
  'fino.quic.endpoint.bindTransport',
);
const _quicEndpointInternals_unregisterTransport: unique symbol = Symbol(
  'fino.quic.endpoint.unregisterTransport',
);
const _quicEndpointInternals_transportById: unique symbol = Symbol(
  'fino.quic.endpoint.transportById',
);
const _quicEndpointInternals_runtime: unique symbol = Symbol('fino.quic.endpoint.runtime');
const _quicEndpointInternals_recordDatagramSent: unique symbol = Symbol(
  'fino.quic.endpoint.recordDatagramSent',
);
const _quicEndpointInternals_recordDatagramReceived: unique symbol = Symbol(
  'fino.quic.endpoint.recordDatagramReceived',
);
const _quicEndpointInternals_track: unique symbol = Symbol('fino.quic.endpoint.track');
const _quicEndpointInternals_forgetConnectionRoutes: unique symbol = Symbol(
  'fino.quic.endpoint.forgetConnectionRoutes',
);
const _quicEndpointInternals_accept: unique symbol = Symbol('fino.quic.endpoint.accept');
const _quicEndpointInternals_removeListener: unique symbol = Symbol(
  'fino.quic.endpoint.removeListener',
);
const _quicEndpointInternals_registerStatelessResetToken: unique symbol = Symbol(
  'fino.quic.endpoint.registerStatelessResetToken',
);
const _quicEndpointInternals_unregisterStatelessResetToken: unique symbol = Symbol(
  'fino.quic.endpoint.unregisterStatelessResetToken',
);
const _quicEndpointInternals_storeAddressToken: unique symbol = Symbol(
  'fino.quic.endpoint.storeAddressToken',
);
const _quicEndpointInternals_loadAddressToken: unique symbol = Symbol(
  'fino.quic.endpoint.loadAddressToken',
);
const _quicEndpointInternals_handleDatagram: unique symbol = Symbol(
  'fino.quic.endpoint.handleDatagram',
);
const _quicEndpointInternals_beginReceiveBatch: unique symbol = Symbol(
  'fino.quic.endpoint.beginReceiveBatch',
);
const _quicEndpointInternals_endReceiveBatch: unique symbol = Symbol(
  'fino.quic.endpoint.endReceiveBatch',
);
const _quicEndpointInternals_deferTimer: unique symbol = Symbol('fino.quic.endpoint.deferTimer');
export const quicEndpointInternals = {
  inspectAddressValidationStats: _quicEndpointInternals_inspectAddressValidationStats,
  bindTransport: _quicEndpointInternals_bindTransport,
  unregisterTransport: _quicEndpointInternals_unregisterTransport,
  transportById: _quicEndpointInternals_transportById,
  runtime: _quicEndpointInternals_runtime,
  recordDatagramSent: _quicEndpointInternals_recordDatagramSent,
  recordDatagramReceived: _quicEndpointInternals_recordDatagramReceived,
  track: _quicEndpointInternals_track,
  forgetConnectionRoutes: _quicEndpointInternals_forgetConnectionRoutes,
  accept: _quicEndpointInternals_accept,
  removeListener: _quicEndpointInternals_removeListener,
  registerStatelessResetToken: _quicEndpointInternals_registerStatelessResetToken,
  unregisterStatelessResetToken: _quicEndpointInternals_unregisterStatelessResetToken,
  storeAddressToken: _quicEndpointInternals_storeAddressToken,
  loadAddressToken: _quicEndpointInternals_loadAddressToken,
  handleDatagram: _quicEndpointInternals_handleDatagram,
  beginReceiveBatch: _quicEndpointInternals_beginReceiveBatch,
  endReceiveBatch: _quicEndpointInternals_endReceiveBatch,
  deferTimer: _quicEndpointInternals_deferTimer,
} as const;
const _quicListenerInternals_ctx: unique symbol = Symbol('fino.quic.listener.ctx');
const _quicListenerInternals_start: unique symbol = Symbol('fino.quic.listener.start');
export const quicListenerInternals = {
  ctx: _quicListenerInternals_ctx,
  start: _quicListenerInternals_start,
} as const;
const _quicConnectionInternals_isClosedForInternalUse: unique symbol = Symbol(
  'fino.quic.connection.isClosedForInternalUse',
);
const _quicConnectionInternals_roleForStats: unique symbol = Symbol(
  'fino.quic.connection.roleForStats',
);
const _quicConnectionInternals_wireVersionForRouting: unique symbol = Symbol(
  'fino.quic.connection.wireVersionForRouting',
);
const _quicConnectionInternals_validationTokenTypeForRouting: unique symbol = Symbol(
  'fino.quic.connection.validationTokenTypeForRouting',
);
const _quicConnectionInternals_drainingRetentionMsForRouting: unique symbol = Symbol(
  'fino.quic.connection.drainingRetentionMsForRouting',
);
const _quicConnectionInternals_canReceiveWithoutDecodedAddress: unique symbol = Symbol(
  'fino.quic.connection.canReceiveWithoutDecodedAddress',
);
const _quicConnectionInternals_matchesServerConnection: unique symbol = Symbol(
  'fino.quic.connection.matchesServerConnection',
);
const _quicConnectionInternals_inspectLastDatagramEvent: unique symbol = Symbol(
  'fino.quic.connection.inspectLastDatagramEvent',
);
const _quicConnectionInternals_inspectSendState: unique symbol = Symbol(
  'fino.quic.connection.inspectSendState',
);
const _quicConnectionInternals_injectTransportCloseForTest: unique symbol = Symbol(
  'fino.quic.connection.injectTransportCloseForTest',
);
const _quicConnectionInternals_isLocalUnidirectionalStream: unique symbol = Symbol(
  'fino.quic.connection.isLocalUnidirectionalStream',
);
const _quicConnectionInternals_openBidirectionalStreamSync: unique symbol = Symbol(
  'fino.quic.connection.openBidirectionalStreamSync',
);
const _quicConnectionInternals_openUnidirectionalStreamSync: unique symbol = Symbol(
  'fino.quic.connection.openUnidirectionalStreamSync',
);
const _quicConnectionInternals_setSessionStoreKey: unique symbol = Symbol(
  'fino.quic.connection.setSessionStoreKey',
);
const _quicConnectionInternals_setClientSessionOptions: unique symbol = Symbol(
  'fino.quic.connection.setClientSessionOptions',
);
const _quicConnectionInternals_closeForCompatibleVersionUpgrade: unique symbol = Symbol(
  'fino.quic.connection.closeForCompatibleVersionUpgrade',
);
const _quicConnectionInternals_setAddressValidationToken: unique symbol = Symbol(
  'fino.quic.connection.setAddressValidationToken',
);
const _quicConnectionInternals_setEarlyDataDiagnostics: unique symbol = Symbol(
  'fino.quic.connection.setEarlyDataDiagnostics',
);
const _quicConnectionInternals_setEarlyDataReady: unique symbol = Symbol(
  'fino.quic.connection.setEarlyDataReady',
);
const _quicConnectionInternals_deferHandshakeForEarlyData: unique symbol = Symbol(
  'fino.quic.connection.deferHandshakeForEarlyData',
);
const _quicConnectionInternals_scheduleEarlyDataEvent: unique symbol = Symbol(
  'fino.quic.connection.scheduleEarlyDataEvent',
);
const _quicConnectionInternals_onSessionTicket: unique symbol = Symbol(
  'fino.quic.connection.onSessionTicket',
);
const _quicConnectionInternals_setEarlyTransportParameters: unique symbol = Symbol(
  'fino.quic.connection.setEarlyTransportParameters',
);
const _quicConnectionInternals_initClient: unique symbol = Symbol(
  'fino.quic.connection.initClient',
);
const _quicConnectionInternals_initServer: unique symbol = Symbol(
  'fino.quic.connection.initServer',
);
const _quicConnectionInternals_registerIssuedCid: unique symbol = Symbol(
  'fino.quic.connection.registerIssuedCid',
);
const _quicConnectionInternals_unregisterIssuedCid: unique symbol = Symbol(
  'fino.quic.connection.unregisterIssuedCid',
);
const _quicConnectionInternals_onDestinationCidStatus: unique symbol = Symbol(
  'fino.quic.connection.onDestinationCidStatus',
);
const _quicConnectionInternals_onStatelessReset: unique symbol = Symbol(
  'fino.quic.connection.onStatelessReset',
);
const _quicConnectionInternals_waitHandshake: unique symbol = Symbol(
  'fino.quic.connection.waitHandshake',
);
const _quicConnectionInternals_onHandshakeCompleted: unique symbol = Symbol(
  'fino.quic.connection.onHandshakeCompleted',
);
const _quicConnectionInternals_onHandshakeConfirmed: unique symbol = Symbol(
  'fino.quic.connection.onHandshakeConfirmed',
);
const _quicConnectionInternals_startSocketLoop: unique symbol = Symbol(
  'fino.quic.connection.startSocketLoop',
);
const _quicConnectionInternals_receivePacket: unique symbol = Symbol(
  'fino.quic.connection.receivePacket',
);
const _quicConnectionInternals_reserveStreamData: unique symbol = Symbol(
  'fino.quic.connection.reserveStreamData',
);
const _quicConnectionInternals_queueStreamData: unique symbol = Symbol(
  'fino.quic.connection.queueStreamData',
);
const _quicConnectionInternals_driveWrites: unique symbol = Symbol(
  'fino.quic.connection.driveWrites',
);
const _quicConnectionInternals_scheduleWrites: unique symbol = Symbol(
  'fino.quic.connection.scheduleWrites',
);
const _quicConnectionInternals_scheduleStreamWriterFlush: unique symbol = Symbol(
  'fino.quic.connection.scheduleStreamWriterFlush',
);
const _quicConnectionInternals_onRemoteStreamOpen: unique symbol = Symbol(
  'fino.quic.connection.onRemoteStreamOpen',
);
const _quicConnectionInternals_onLocalStreamCredit: unique symbol = Symbol(
  'fino.quic.connection.onLocalStreamCredit',
);
const _quicConnectionInternals_onStreamData: unique symbol = Symbol(
  'fino.quic.connection.onStreamData',
);
const _quicConnectionInternals_onStreamDataCredit: unique symbol = Symbol(
  'fino.quic.connection.onStreamDataCredit',
);
const _quicConnectionInternals_extendStreamReceiveCredit: unique symbol = Symbol(
  'fino.quic.connection.extendStreamReceiveCredit',
);
const _quicConnectionInternals_extendConnectionReceiveCredit: unique symbol = Symbol(
  'fino.quic.connection.extendConnectionReceiveCredit',
);
const _quicConnectionInternals_onStreamClose: unique symbol = Symbol(
  'fino.quic.connection.onStreamClose',
);
const _quicConnectionInternals_onStreamReset: unique symbol = Symbol(
  'fino.quic.connection.onStreamReset',
);
const _quicConnectionInternals_onStreamStopSending: unique symbol = Symbol(
  'fino.quic.connection.onStreamStopSending',
);
const _quicConnectionInternals_onDatagram: unique symbol = Symbol(
  'fino.quic.connection.onDatagram',
);
const _quicConnectionInternals_onDatagramStatus: unique symbol = Symbol(
  'fino.quic.connection.onDatagramStatus',
);
const _quicConnectionInternals_onKeyInstalled: unique symbol = Symbol(
  'fino.quic.connection.onKeyInstalled',
);
const _quicConnectionInternals_onVersionNegotiation: unique symbol = Symbol(
  'fino.quic.connection.onVersionNegotiation',
);
const _quicConnectionInternals_onVersionNegotiationForTest: unique symbol = Symbol(
  'fino.quic.connection.onVersionNegotiationForTest',
);
const _quicConnectionInternals_onNewToken: unique symbol = Symbol(
  'fino.quic.connection.onNewToken',
);
const _quicConnectionInternals_onQlogWrite: unique symbol = Symbol(
  'fino.quic.connection.onQlogWrite',
);
const _quicConnectionInternals_onEarlyDataRejected: unique symbol = Symbol(
  'fino.quic.connection.onEarlyDataRejected',
);
const _quicConnectionInternals_onPathValidationStarted: unique symbol = Symbol(
  'fino.quic.connection.onPathValidationStarted',
);
const _quicConnectionInternals_onPathValidationFinished: unique symbol = Symbol(
  'fino.quic.connection.onPathValidationFinished',
);
const _quicConnectionInternals_selectPreferredAddress: unique symbol = Symbol(
  'fino.quic.connection.selectPreferredAddress',
);
const _quicConnectionInternals_removeStream: unique symbol = Symbol(
  'fino.quic.connection.removeStream',
);
const _quicConnectionInternals_onAckedStreamDataOffset: unique symbol = Symbol(
  'fino.quic.connection.onAckedStreamDataOffset',
);
const _quicConnectionInternals_flushDeferredTimer: unique symbol = Symbol(
  'fino.quic.connection.flushDeferredTimer',
);
export const quicConnectionInternals = {
  isClosedForInternalUse: _quicConnectionInternals_isClosedForInternalUse,
  roleForStats: _quicConnectionInternals_roleForStats,
  wireVersionForRouting: _quicConnectionInternals_wireVersionForRouting,
  validationTokenTypeForRouting: _quicConnectionInternals_validationTokenTypeForRouting,
  drainingRetentionMsForRouting: _quicConnectionInternals_drainingRetentionMsForRouting,
  canReceiveWithoutDecodedAddress: _quicConnectionInternals_canReceiveWithoutDecodedAddress,
  matchesServerConnection: _quicConnectionInternals_matchesServerConnection,
  inspectLastDatagramEvent: _quicConnectionInternals_inspectLastDatagramEvent,
  inspectSendState: _quicConnectionInternals_inspectSendState,
  injectTransportCloseForTest: _quicConnectionInternals_injectTransportCloseForTest,
  isLocalUnidirectionalStream: _quicConnectionInternals_isLocalUnidirectionalStream,
  openBidirectionalStreamSync: _quicConnectionInternals_openBidirectionalStreamSync,
  openUnidirectionalStreamSync: _quicConnectionInternals_openUnidirectionalStreamSync,
  setSessionStoreKey: _quicConnectionInternals_setSessionStoreKey,
  setClientSessionOptions: _quicConnectionInternals_setClientSessionOptions,
  closeForCompatibleVersionUpgrade: _quicConnectionInternals_closeForCompatibleVersionUpgrade,
  setAddressValidationToken: _quicConnectionInternals_setAddressValidationToken,
  setEarlyDataDiagnostics: _quicConnectionInternals_setEarlyDataDiagnostics,
  setEarlyDataReady: _quicConnectionInternals_setEarlyDataReady,
  deferHandshakeForEarlyData: _quicConnectionInternals_deferHandshakeForEarlyData,
  scheduleEarlyDataEvent: _quicConnectionInternals_scheduleEarlyDataEvent,
  onSessionTicket: _quicConnectionInternals_onSessionTicket,
  setEarlyTransportParameters: _quicConnectionInternals_setEarlyTransportParameters,
  initClient: _quicConnectionInternals_initClient,
  initServer: _quicConnectionInternals_initServer,
  registerIssuedCid: _quicConnectionInternals_registerIssuedCid,
  unregisterIssuedCid: _quicConnectionInternals_unregisterIssuedCid,
  onDestinationCidStatus: _quicConnectionInternals_onDestinationCidStatus,
  onStatelessReset: _quicConnectionInternals_onStatelessReset,
  waitHandshake: _quicConnectionInternals_waitHandshake,
  onHandshakeCompleted: _quicConnectionInternals_onHandshakeCompleted,
  onHandshakeConfirmed: _quicConnectionInternals_onHandshakeConfirmed,
  startSocketLoop: _quicConnectionInternals_startSocketLoop,
  receivePacket: _quicConnectionInternals_receivePacket,
  reserveStreamData: _quicConnectionInternals_reserveStreamData,
  queueStreamData: _quicConnectionInternals_queueStreamData,
  driveWrites: _quicConnectionInternals_driveWrites,
  scheduleWrites: _quicConnectionInternals_scheduleWrites,
  scheduleStreamWriterFlush: _quicConnectionInternals_scheduleStreamWriterFlush,
  onRemoteStreamOpen: _quicConnectionInternals_onRemoteStreamOpen,
  onLocalStreamCredit: _quicConnectionInternals_onLocalStreamCredit,
  onStreamData: _quicConnectionInternals_onStreamData,
  onStreamDataCredit: _quicConnectionInternals_onStreamDataCredit,
  extendStreamReceiveCredit: _quicConnectionInternals_extendStreamReceiveCredit,
  extendConnectionReceiveCredit: _quicConnectionInternals_extendConnectionReceiveCredit,
  onStreamClose: _quicConnectionInternals_onStreamClose,
  onStreamReset: _quicConnectionInternals_onStreamReset,
  onStreamStopSending: _quicConnectionInternals_onStreamStopSending,
  onDatagram: _quicConnectionInternals_onDatagram,
  onDatagramStatus: _quicConnectionInternals_onDatagramStatus,
  onKeyInstalled: _quicConnectionInternals_onKeyInstalled,
  onVersionNegotiation: _quicConnectionInternals_onVersionNegotiation,
  onVersionNegotiationForTest: _quicConnectionInternals_onVersionNegotiationForTest,
  onNewToken: _quicConnectionInternals_onNewToken,
  onQlogWrite: _quicConnectionInternals_onQlogWrite,
  onEarlyDataRejected: _quicConnectionInternals_onEarlyDataRejected,
  onPathValidationStarted: _quicConnectionInternals_onPathValidationStarted,
  onPathValidationFinished: _quicConnectionInternals_onPathValidationFinished,
  selectPreferredAddress: _quicConnectionInternals_selectPreferredAddress,
  removeStream: _quicConnectionInternals_removeStream,
  onAckedStreamDataOffset: _quicConnectionInternals_onAckedStreamDataOffset,
  flushDeferredTimer: _quicConnectionInternals_flushDeferredTimer,
} as const;
const _quicStreamInternals_reserveWrite: unique symbol = Symbol('fino.quic.stream.reserveWrite');
const _quicStreamInternals_queueWrite: unique symbol = Symbol('fino.quic.stream.queueWrite');
const _quicStreamInternals_hasWritableSide: unique symbol = Symbol(
  'fino.quic.stream.hasWritableSide',
);
const _quicStreamInternals_readFinReceived: unique symbol = Symbol(
  'fino.quic.stream.readFinReceived',
);
const _quicStreamInternals_assertWritableSide: unique symbol = Symbol(
  'fino.quic.stream.assertWritableSide',
);
const _quicStreamInternals_scheduleWriterFlush: unique symbol = Symbol(
  'fino.quic.stream.scheduleWriterFlush',
);
const _quicStreamInternals_readIncoming: unique symbol = Symbol('fino.quic.stream.readIncoming');
const _quicStreamInternals_extendStreamReceiveCredit: unique symbol = Symbol(
  'fino.quic.stream.extendStreamReceiveCredit',
);
const _quicStreamInternals_extendConnectionReceiveCredit: unique symbol = Symbol(
  'fino.quic.stream.extendConnectionReceiveCredit',
);
const _quicStreamInternals_pushIncoming: unique symbol = Symbol('fino.quic.stream.pushIncoming');
const _quicStreamInternals_resetFromConnection: unique symbol = Symbol(
  'fino.quic.stream.resetFromConnection',
);
const _quicStreamInternals_blockedFromConnection: unique symbol = Symbol(
  'fino.quic.stream.blockedFromConnection',
);
const _quicStreamInternals_stopSendingFromConnection: unique symbol = Symbol(
  'fino.quic.stream.stopSendingFromConnection',
);
const _quicStreamInternals_stopSendingSentFromConnection: unique symbol = Symbol(
  'fino.quic.stream.stopSendingSentFromConnection',
);
const _quicStreamInternals_writerClosed: unique symbol = Symbol('fino.quic.stream.writerClosed');
const _quicStreamInternals_recordQueuedWrite: unique symbol = Symbol(
  'fino.quic.stream.recordQueuedWrite',
);
const _quicStreamInternals_recordAck: unique symbol = Symbol('fino.quic.stream.recordAck');
const _quicStreamInternals_closeFromConnection: unique symbol = Symbol(
  'fino.quic.stream.closeFromConnection',
);
export const quicStreamInternals = {
  reserveWrite: _quicStreamInternals_reserveWrite,
  queueWrite: _quicStreamInternals_queueWrite,
  hasWritableSide: _quicStreamInternals_hasWritableSide,
  readFinReceived: _quicStreamInternals_readFinReceived,
  assertWritableSide: _quicStreamInternals_assertWritableSide,
  scheduleWriterFlush: _quicStreamInternals_scheduleWriterFlush,
  readIncoming: _quicStreamInternals_readIncoming,
  extendStreamReceiveCredit: _quicStreamInternals_extendStreamReceiveCredit,
  extendConnectionReceiveCredit: _quicStreamInternals_extendConnectionReceiveCredit,
  pushIncoming: _quicStreamInternals_pushIncoming,
  resetFromConnection: _quicStreamInternals_resetFromConnection,
  blockedFromConnection: _quicStreamInternals_blockedFromConnection,
  stopSendingFromConnection: _quicStreamInternals_stopSendingFromConnection,
  stopSendingSentFromConnection: _quicStreamInternals_stopSendingSentFromConnection,
  writerClosed: _quicStreamInternals_writerClosed,
  recordQueuedWrite: _quicStreamInternals_recordQueuedWrite,
  recordAck: _quicStreamInternals_recordAck,
  closeFromConnection: _quicStreamInternals_closeFromConnection,
} as const;
export const getConnPointerSlot = Symbol('fino.quic.callbackTable.getConnPointer');
export const STREAM_DATA_FLAG_FIN = 1;
export const TLS_ALERT_NO_APPLICATION_PROTOCOL = 120;
export const NGTCP2_CRYPTO_TOKEN_MAGIC_RETRY2 = 183;
export const NGTCP2_CRYPTO_MAX_RETRY_TOKENLEN2 = 256;
export const NGTCP2_CRYPTO_MAX_REGULAR_TOKENLEN = 41;
export const NGTCP2_STATELESS_RESET_TOKENLEN = 16;
export const NGTCP2_MIN_STATELESS_RESET_RANDLEN = 22;
export const NGTCP2_MIN_STATELESS_RESET_PACKETLEN = 41;
export const STATELESS_RESET_RANDLEN = NGTCP2_MIN_STATELESS_RESET_RANDLEN * 5;
export const DEFAULT_ADDRESS_LRU_SIZE = 1024;
export const DEFAULT_RETRY_RATE = 100;
export const DEFAULT_RETRY_BURST = 200;
export const DEFAULT_VERSION_NEGOTIATION_RATE = 100;
export const DEFAULT_VERSION_NEGOTIATION_BURST = 200;
export const DEFAULT_STATELESS_RESET_RATE = 100;
export const DEFAULT_STATELESS_RESET_BURST = 200;
export const DEFAULT_IMMEDIATE_CLOSE_RATE = 100;
export const DEFAULT_IMMEDIATE_CLOSE_BURST = 200;
export const DEFAULT_SESSION_CREATION_RATE = 50;
export const DEFAULT_SESSION_CREATION_BURST = 100;
export const DEFAULT_MAX_CONNECTIONS = 1e4;
export const DEFAULT_MAX_CONNECTIONS_PER_REMOTE_ADDRESS = 100;
export const DEFAULT_MAX_PENDING_DATAGRAMS = 128;
export const DEFAULT_MAX_DATAGRAM_SEND_ATTEMPTS = 5;
export const DEFAULT_DRAINING_PERIOD_MULTIPLIER = 3;
export const DEFAULT_CONNECTION_MAX_PAYLOAD_SIZE = 1200;
export const NGTCP2_QLOG_WRITE_FLAG_FIN = 1;
export const NGTCP2_ENCRYPTION_LEVEL_1RTT = 2;
export const NGTCP2_MILLISECONDS = 1000000n;
export const NGTCP2_SECONDS = 1000000000n;
export const DEFAULT_STREAM_IDLE_TIMEOUT = 30n * NGTCP2_SECONDS;
export const DEFAULT_MAX_PENDING_STREAM_OPENS = 1024;
export const ADDRESS_VALIDATION_TIMEOUT = 60n * NGTCP2_SECONDS;
export const NGTCP2_NO_EXPIRY = (1n << 64n) - 1n;
export const MIGRATION_KEEP_ALIVE_TIMEOUT = NGTCP2_SECONDS / 2n;
export const MAX_RECEIVE_WINDOW = 16n * 1024n * 1024n;
export const INITIAL_MAX_STREAM_DATA = 256n * 1024n;
export const INITIAL_MAX_DATA = 1024n * 1024n;
export const INITIAL_MAX_STREAMS_BIDI = 100n;
export const INITIAL_MAX_STREAMS_UNI = 3n;
export const ACTIVE_CONNECTION_ID_LIMIT = 2n;
export const MAX_IDLE_TIMEOUT = 10n * NGTCP2_SECONDS;
export const HANDSHAKE_TIMEOUT = 10n * NGTCP2_SECONDS;
export const RETRY_TOKEN_TIMEOUT = 10n * NGTCP2_SECONDS;
export const REGULAR_TOKEN_TIMEOUT = 10n * NGTCP2_SECONDS;
export const MIN_TOKEN_TIMEOUT = 1n * NGTCP2_SECONDS;
export const MAX_RETRY_TOKEN_TIMEOUT = 60n * NGTCP2_SECONDS;
export const MAX_REGULAR_TOKEN_TIMEOUT = 5n * 60n * NGTCP2_SECONDS;
export const CONNECTION_DRAINING_TIMEOUT_MS = 3e3;
export const MAX_REJECTED_INITIAL_CIDS = 4096;
export const MAX_WRITE_PACKETS_PER_DRAIN = 32;
export const MAX_READ_PACKETS_PER_TURN = 5;
export const MAX_BATCH_READ_PACKETS_PER_TURN = 32;
export const NGTCP2_CONNECTION_REFUSED = 2;
export const VERSION_NEGOTIATION_GREASE = 168430090;
export const SOCKADDR_UNION_SIZE = 128;
export const DEFAULT_ALPN_PROTOCOLS = ['h3', 'fino-hq'];
export const QUIC_TLS_CIPHER_SUITES = new Set<string>([
  'TLS_AES_128_GCM_SHA256',
  'TLS_AES_256_GCM_SHA384',
  'TLS_CHACHA20_POLY1305_SHA256',
]);
/**
 * Whether this build can run QUIC at all.
 *
 * True only when both an ngtcp2 library and a working TLS crypto backend were
 * found. Guard endpoint construction with this (or call `requireQuic()`, which
 * throws) before using anything else in the module.
 *
 * ```ts no_run
 * import { quicAvailable, QuicEndpoint } from 'internal:net/quic/endpoint';
 * if (!quicAvailable) throw new Error('QUIC unavailable in this build');
 * const endpoint = new QuicEndpoint();
 * ```
 */
export const quicAvailable = ngtcp2Available && cryptoAvailable;
/**
 * Whether the loaded ngtcp2 supports the reliable stream reset extension.
 *
 * When false, `QuicStream.resetAt()` throws because the native
 * `ngtcp2_conn_reset_stream_at` symbol is missing. `reset()` is always
 * available.
 */
export const quicResetStreamAtAvailable = ngtcp2ResetStreamAtAvailable;
/**
 * Identifier of the active TLS crypto backend, or `null` when QUIC is unavailable.
 *
 * Reports which ngtcp2 crypto helper is in use (for example the OpenSSL or
 * GnuTLS backend), useful for diagnostics and backend-specific test skips.
 */
export const cryptoBackend = quicAvailable ? _cryptoBackend : null;
/** The QUIC transport engine backing this module. Always `'ngtcp2'`. */
export const transportEngine = 'ngtcp2';
/**
 * Human-readable version string of the loaded ngtcp2 library, or `null` when
 * QUIC is unavailable.
 *
 * Resolves from `ngtcp2_version()` at module load; falls back to the bare
 * string `'ngtcp2'` when the library reports no readable version.
 */
export const quicVersion: string | null = (() => {
  if (!quicAvailable || ngtcp2Sym === null) return null;
  try {
    const infoPtr = ngtcp2Sym.ngtcp2_version(0) as ArrayBuffer | null;
    if (infoPtr === null) return 'ngtcp2';
    const versionPtr = Pointer.readPointer(infoPtr, 8) as ArrayBuffer | null;
    if (versionPtr !== null) {
      const version = readCStr(versionPtr);
      if (version.length > 0) return version;
    }
    const versionNumber = Pointer.readI32(infoPtr, 4) as number;
    return versionNumber > 0 ? String(versionNumber) : 'ngtcp2';
  } catch {
    return 'ngtcp2';
  }
})();
/**
 * Assert that QUIC is usable, throwing a descriptive error otherwise.
 *
 * Verifies both the ngtcp2 library and the TLS crypto backend are present.
 * `listen()` and `connect()` call this internally, so most callers rely on the
 * check indirectly; use it directly to fail fast before doing setup work.
 *
 * Throws when ngtcp2 or the crypto backend is missing from the build.
 *
 * ```ts no_run
 * import { requireQuic } from 'internal:net/quic/endpoint';
 * requireQuic(); // throws here if QUIC is unavailable
 * ```
 */
export function requireQuic(): void {
  requireNgtcp2();
  requireCrypto();
}

export type QuicListenerConstructor = new (
  endpoint: QuicEndpoint,
  address: QuicAddress,
  alpnProtocols: string[],
  transports: QuicDatagramTransport[],
  ctx: QuicTlsContext,
  options: ResolvedQuicOptions,
  sniContexts?: Map<string, QuicTlsContext>,
) => QuicListener;
export type QuicConnectionConstructor = new (
  role: 'client' | 'server',
  endpoint: QuicEndpoint,
  listener: QuicListener | null,
  localAddress: QuicAddress,
  remoteAddress: QuicAddress,
  alpnProtocols: string[],
  transport: QuicDatagramTransport,
  ctx: QuicTlsContext | null,
  tls: QuicTlsSession,
  originalDcid: ArrayBuffer | null,
  options: ResolvedQuicOptions,
  serverName?: string | null,
) => QuicConnection;
let registeredQuicListenerClass: QuicListenerConstructor | null = null;
let registeredQuicConnectionClass: QuicConnectionConstructor | null = null;
export function registerQuicListenerClass(ctor: QuicListenerConstructor): void {
  registeredQuicListenerClass = ctor;
}
export function registerQuicConnectionClass(ctor: QuicConnectionConstructor): void {
  registeredQuicConnectionClass = ctor;
}
export function quicListenerClass(): QuicListenerConstructor {
  if (registeredQuicListenerClass === null)
    throw new Error('QUIC listener class has not been registered');
  return registeredQuicListenerClass;
}
export function quicConnectionClass(): QuicConnectionConstructor {
  if (registeredQuicConnectionClass === null)
    throw new Error('QUIC connection class has not been registered');
  return registeredQuicConnectionClass;
}
