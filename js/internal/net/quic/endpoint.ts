/**
 * internal:net/quic/endpoint — `QuicEndpoint`, `CidRoutingTable`,
 * `QuicTokenBucket`, and `QuicAddressValidationCache`.
 *
 * Also re-exports the historical `internal:net/quic/endpoint` surface
 * (availability flags, internal symbol tables, types, and event classes) for
 * public `fino:net/quic/*` wrappers and internal tests.
 *
 * @internal
 */
import { Event, EventTarget } from '../../../globals/eventtarget.ts';
import { Channel } from '../../stream.ts';
import * as loop from '../../runtime/loop.ts';
import { decodeAddr, EAGAIN, encodeAddr, sendto } from '../../../net/socket.ts';
import {
  NGTCP2_CID_SIZE,
  NGTCP2_CONNECTION_ID_STATUS_TYPE_ACTIVATE,
  NGTCP2_CONNECTION_ID_STATUS_TYPE_DEACTIVATE,
  NGTCP2_ECN_NOT_ECT,
  NGTCP2_ERR_RETRY,
  NGTCP2_ERR_VERSION_NEGOTIATION,
  NGTCP2_MAX_CIDLEN,
  NGTCP2_MAX_UDP_PAYLOAD_SIZE,
  NGTCP2_PKT_HD_SIZE,
  NGTCP2_TOKEN_TYPE_NEW_TOKEN,
  NGTCP2_TOKEN_TYPE_RETRY,
  NGTCP2_TOKEN_TYPE_UNKNOWN,
  NGTCP2_VERSION_CID_SIZE,
  PKT_HD_DCID,
  PKT_HD_SCID,
  PKT_HD_TOKEN,
  PKT_HD_TOKENLEN,
  PKT_HD_VERSION,
  Pointer,
  VERSION_CID_DCID,
  VERSION_CID_DCIDLEN,
  VERSION_CID_SCID,
  VERSION_CID_SCIDLEN,
  VERSION_CID_VERSION,
  ngtcp2PktWriteStatelessReset,
  sym as ngtcp2Sym,
} from './ngtcp2/bindings.ts';
import {
  initCrypto,
  newClientContext,
  sym as cryptoSym,
  type QuicTlsContext,
} from './ngtcp2/crypto.ts';
import type { QuicConnection } from './connection.ts';
import type { QuicListener } from './listener.ts';
import {
  ADDRESS_VALIDATION_TIMEOUT,
  DEFAULT_ALPN_PROTOCOLS,
  MAX_REJECTED_INITIAL_CIDS,
  NGTCP2_CONNECTION_REFUSED,
  NGTCP2_CRYPTO_MAX_RETRY_TOKENLEN2,
  NGTCP2_CRYPTO_TOKEN_MAGIC_RETRY2,
  NGTCP2_MIN_STATELESS_RESET_PACKETLEN,
  NGTCP2_STATELESS_RESET_TOKENLEN,
  STATELESS_RESET_RANDLEN,
  VERSION_NEGOTIATION_GREASE,
  quicConnectionInternals,
  quicEndpointInternals,
  quicListenerInternals,
  quicConnectionClass,
  quicListenerClass,
  requireQuic,
  type PreferredAddressEntry,
  type PreferredAddressParams,
  type QuicAddress,
  type QuicCloseOptions,
  type QuicConnectOptions,
  type QuicDatagramPathMetadata,
  type QuicDatagramTransport,
  type QuicDatagramTransportFactory,
  type QuicEarlyDataPolicy,
  type QuicEndpointInternals,
  type QuicEndpointOptions,
  type QuicEndpointStats,
  type QuicKeylogOptions,
  type QuicListenOptions,
  type QuicQlogOptions,
  type QuicResolvedConnectionOptions,
  type QuicResolvedTransportOptions,
  type QuicRuntime,
  type QuicSessionState,
  type QuicSessionStore,
  type QuicTimerHandle,
  type QuicTlsCipherSuite,
  type QuicVersion,
  type ResolvedDatagramOptions,
  type ResolvedMigrationOptions,
  type ResolvedPreferredAddressOptions,
  type ResolvedQuicOptions,
  type ResolvedRateLimitOptions,
  type ResolvedRetryOptions,
} from './types.ts';
import {
  addressKey,
  freezeConnectionSnapshot,
  freezeTransportSnapshot,
  longHeaderVersion,
  normalizeAddress,
  normalizeCloseOptions,
  normalizeDatagrams,
  normalizeMigration,
  normalizePreferredAddress,
  normalizeQlog,
  normalizeRetry,
  normalizeTlsCipherSuites,
  normalizeTlsGroups,
  normalizeVersions,
  resolveQuicOptions,
  sameAddress,
  selectClientInitialWireVersion,
  selectWireVersion,
  sessionStoreKey,
  versionToWire,
} from './options.ts';
import { QuicConnectionEvent, QuicErrorEvent } from './events.ts';
import {
  RealQuicDatagramTransportFactory,
  appendKeylogLine,
  cidBytes,
  cidFromPacketHeader,
  cidKey,
  copyFromPtr,
  createServerTlsContext,
  deferAfterNativeCallback,
  ensureCallbackTable,
  generateStatelessResetToken,
  inNativeCallback,
  isRetryToken,
  makeCid,
  now,
  packetHeaderFromParsedInitial,
  parseInitialTokenHeader,
  ptrField,
  publishQuicTopic,
  randomBytes,
  randomCid,
  readU32,
  readU64,
  realQuicDatagramTransportFactory,
  realQuicRuntime,
  verifyRegularToken,
  writeU32,
} from './native-structs.ts';

export {
  cryptoBackend,
  quicAvailable,
  quicBytesWriterInternals,
  quicConnectionInternals,
  quicEndpointInternals,
  quicIncomingStreamHook,
  quicListenerInternals,
  quicResetStreamAtAvailable,
  quicStreamInternals,
  quicVersion,
  requireQuic,
} from './types.ts';
export { __inspectQuicCallbackTable, __inspectQuicRuntimeTuning } from './native-structs.ts';
export type {
  QuicAddress,
  QuicCaOptions,
  QuicConnectOptions,
  QuicConnectionOptions,
  QuicConnectionState,
  QuicConnectionStats,
  QuicDatagramOptions,
  QuicDatagramStatus,
  QuicEarlyDataPolicy,
  QuicEndpointInternals,
  QuicEndpointOptions,
  QuicEndpointStats,
  QuicKeylogOptions,
  QuicListenOptions,
  QuicMigrationOptions,
  QuicPath,
  QuicPathValidationResult,
  QuicQlogOptions,
  QuicRateLimitOptions,
  QuicResolvedConnectionOptions,
  QuicResolvedRateLimitOptions,
  QuicResolvedSourceAddressOptions,
  QuicResolvedTransportOptions,
  QuicRetryOptions,
  QuicSNIContextOptions,
  QuicSessionState,
  QuicSessionStore,
  QuicSocketOptions,
  QuicSourceAddressOptions,
  QuicStreamOpenOptions,
  QuicTlsCipherSuite,
  QuicTransportOptions,
  QuicTransportParameterSnapshot,
  QuicVersion,
} from './types.ts';
export {
  QuicConnectionEvent,
  QuicDatagramEvent,
  QuicDatagramStatusEvent,
  QuicEarlyDataEvent,
  QuicErrorEvent,
  QuicNewTokenEvent,
  QuicPathValidationEvent,
  QuicStopSendingEvent,
  QuicStreamBlockedEvent,
  QuicStreamEvent,
  QuicStreamResetEvent,
  QuicVersionNegotiationError,
} from './events.ts';

export class QuicTokenBucket {
  #tokens: number;
  #lastTimestamp: bigint;
  constructor(
    readonly rate: number,
    readonly burst: number,
    readonly runtime: QuicRuntime = realQuicRuntime,
  ) {
    this.#tokens = burst;
    this.#lastTimestamp = now(runtime);
  }
  consume(timestamp = now(this.runtime)): boolean {
    const elapsedSeconds = Number(timestamp - this.#lastTimestamp) / 1e9;
    this.#lastTimestamp = timestamp;
    this.#tokens = Math.min(this.burst, this.#tokens + elapsedSeconds * this.rate);
    if (this.#tokens < 1) return false;
    this.#tokens -= 1;
    return true;
  }
}
export type QuicAddressValidationInfo = {
  validated: boolean;
  sessionCreationBucket: QuicTokenBucket;
  timestamp: bigint;
};
export class QuicAddressValidationCache {
  #entries = new Map<string, QuicAddressValidationInfo>();
  constructor(
    readonly maxEntries: number,
    readonly sessionCreationRateLimit: ResolvedRateLimitOptions,
    readonly timeout: bigint,
    readonly runtime: QuicRuntime = realQuicRuntime,
  ) {}
  peek(address: QuicAddress): QuicAddressValidationInfo | undefined {
    const key = addressKey(address);
    const info = this.#entries.get(key);
    if (info === undefined) return undefined;
    const timestamp = now(this.runtime);
    if (timestamp - info.timestamp > this.timeout) {
      this.#entries.delete(key);
      return undefined;
    }
    info.timestamp = timestamp;
    return info;
  }
  upsert(address: QuicAddress): QuicAddressValidationInfo {
    const key = addressKey(address);
    const timestamp = now(this.runtime);
    const existing = this.#entries.get(key);
    if (existing !== undefined) {
      this.#entries.delete(key);
      existing.timestamp = timestamp;
      this.#entries.set(key, existing);
      return existing;
    }
    const info: QuicAddressValidationInfo = {
      validated: false,
      sessionCreationBucket: new QuicTokenBucket(
        this.sessionCreationRateLimit.rate,
        this.sessionCreationRateLimit.burst,
        this.runtime,
      ),
      timestamp,
    };
    this.#entries.set(key, info);
    while (this.#entries.size > this.maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
    return info;
  }
  markValidated(address: QuicAddress): void {
    this.upsert(address).validated = true;
  }
  clear(): void {
    this.#entries.clear();
  }
}
/**
 * Routes incoming QUIC packets to a connection by destination connection ID.
 *
 * A QUIC connection is identified not by its 4-tuple but by the connection IDs
 * it advertises, so a single endpoint maps every active (and retiring) CID to
 * its owning connection here. Keys are normalized from either a raw CID byte
 * array or its hex string form, so callers may look up with whichever they
 * hold. The endpoint owns one instance (`endpoint.cidTable`); the default type
 * parameter is `QuicConnection`.
 *
 * ```ts no_run
 * import { CidRoutingTable } from 'internal:net/quic/endpoint';
 *
 * const table = new CidRoutingTable<{ name: string }>();
 * table.add(new Uint8Array([1, 2, 3, 4]), { name: 'conn-a' });
 * table.get('01020304'); // → { name: 'conn-a' }
 * table.delete('01020304');
 * ```
 */
export class CidRoutingTable<T = QuicConnection> {
  #entries = new Map<string, T>();
  #lengthCounts = new Map<number, number>();
  /** Associate a connection ID (bytes or hex) with a value. */
  add(cid: Uint8Array | string, value: T): void {
    const key = cidKey(cid);
    if (!this.#entries.has(key)) {
      const klen = key.length;
      this.#lengthCounts.set(klen, (this.#lengthCounts.get(klen) ?? 0) + 1);
    }
    this.#entries.set(key, value);
  }
  /** Look up the value routed to by a connection ID, or `undefined`. */
  get(cid: Uint8Array | string): T | undefined {
    return this.#entries.get(cidKey(cid));
  }
  /** Remove a connection ID's route; returns whether an entry existed. */
  delete(cid: Uint8Array | string): boolean {
    const key = cidKey(cid);
    const removed = this.#entries.delete(key);
    if (removed) {
      const klen = key.length;
      const next = (this.#lengthCounts.get(klen) ?? 1) - 1;
      if (next <= 0) this.#lengthCounts.delete(klen);
      else this.#lengthCounts.set(klen, next);
    }
    return removed;
  }
  /** Drop every route, for example when the endpoint closes. */
  clear(): void {
    this.#entries.clear();
    this.#lengthCounts.clear();
  }
  /**
   * Byte length shared by every active CID in this table, or `null` when empty
   * or mixed-length. Enables fixed-offset 1-RTT DCID lookup without FFI.
   */
  get uniformByteLength(): number | null {
    if (this.#lengthCounts.size !== 1) return null;
    const hexLen = this.#lengthCounts.keys().next().value;
    return hexLen !== undefined && hexLen > 0 ? hexLen >>> 1 : null;
  }
}
/**
 * A QUIC endpoint: the owner of UDP sockets, listeners, and connections.
 *
 * One endpoint can act as both a server and a client. `listen()` binds a socket
 * and returns a `QuicListener`; accepted connections arrive through `accept()`
 * or the `'connection'` event. `connect()` binds an ephemeral socket and dials
 * a peer, returning a `QuicConnection`. The constructor takes endpoint-wide
 * defaults (`QuicEndpointOptions`) that every listener and connection inherits,
 * plus an optional second `internals` argument used only by deterministic tests
 * to inject a clock and transport factory.
 *
 * The endpoint holds the shared server-side machinery: the connection-ID
 * routing table (`cidTable`), the Retry / Version Negotiation / stateless-reset
 * / immediate-close / session-creation rate limiters, source-address filtering,
 * and address-validation caches. It extends `EventTarget` and emits
 * `'connection'`, `'error'`, and `'close'`. It also implements
 * `Symbol.asyncDispose`, so an `await using` endpoint closes automatically.
 *
 * Call `close()` for an immediate teardown or `closeGracefully()` to let
 * in-flight connections drain first.
 *
 * ```ts no_run
 * import { QuicEndpoint } from 'internal:net/quic/endpoint';
 *
 * await using endpoint = new QuicEndpoint({ alpnProtocols: ['h3'] });
 * const listener = await endpoint.listen({
 *   address: { family: 'ipv4', ip: '127.0.0.1', port: 0 },
 *   certificateFile: '/etc/tls/cert.pem',
 *   privateKeyFile: '/etc/tls/key.pem',
 * });
 * for (;;) {
 *   const conn = await endpoint.accept();
 *   handleConnection(conn);
 * }
 * ```
 */
export class QuicEndpoint extends EventTarget {
  #listeners: QuicListener[] = [];
  #connections = new Set<QuicConnection>();
  // Closed only with an explicit error, so take() drains then rejects with it.
  #acceptQueue = new Channel<QuicConnection>({ highWaterMark: Infinity });
  #rejectedInitialCids = new Set<string>();
  #statelessResetTokens = new Map<string, QuicConnection>();
  #retryBucket: QuicTokenBucket;
  #versionNegotiationBucket: QuicTokenBucket;
  #statelessResetBucket: QuicTokenBucket;
  #immediateCloseBucket: QuicTokenBucket;
  #addressValidation: QuicAddressValidationCache;
  #addressTokens = new Map<string, Uint8Array>();
  #stats = {
    packetsReceived: 0,
    packetsSent: 0,
    bytesReceived: 0,
    bytesSent: 0,
    packetsBlocked: 0,
    sourceBlockedPackets: 0,
    serverBusyCount: 0,
    connectionLimitPackets: 0,
    retrySent: 0,
    retryRateLimited: 0,
    retryTokenAccepted: 0,
    retryTokenRejected: 0,
    addressTokenAccepted: 0,
    addressTokenRejected: 0,
    versionNegotiationSent: 0,
    versionNegotiationRateLimited: 0,
    statelessResetSent: 0,
    statelessResetRateLimited: 0,
    immediateCloseSent: 0,
    immediateCloseRateLimited: 0,
    sessionCreationRateLimited: 0,
    serverConnections: 0,
    clientConnections: 0,
  };
  #transports = new Map<number, QuicDatagramTransport>();
  #transportFactory: QuicDatagramTransportFactory;
  #runtime: QuicRuntime;
  // Reused scratch for per-packet version/CID decoding in _handleDatagram.
  // _handleDatagram runs synchronously per packet and no callee retains these,
  // so a single set of buffers avoids allocating on every received datagram.
  #vcidScratch = new ArrayBuffer(NGTCP2_VERSION_CID_SIZE);
  #vcidView = new DataView(this.#vcidScratch);
  #vcidScratchPtr = new Uint8Array(8);
  #vcidDcidPtrView = new Uint8Array(this.#vcidScratch, VERSION_CID_DCID, 8);
  #dcidScratch = new Uint8Array(NGTCP2_MAX_CIDLEN);
  #receiveBatchDepth = 0;
  #deferredTimerConnections = new Set<QuicConnection>();
  #clientBindAddress?: QuicAddress | undefined;
  #closed = false;
  #createdAt = Date.now();
  #destroyedAt: number | null = null;
  #routeCleanupTimers = new Set<QuicTimerHandle>();
  #options: ResolvedQuicOptions;
  /** Connection-ID routing table mapping every active CID to its connection. */
  readonly cidTable = new CidRoutingTable();
  /** Default ALPN protocol list inherited by listeners and connections. */
  readonly alpnProtocols: string[];
  /** Enabled QUIC wire versions, in preference order. */
  readonly versions: QuicVersion[];
  /** Configured TLS cipher-suite restriction, or `null` for the default set. */
  readonly tlsCipherSuites: QuicTlsCipherSuite[] | null;
  /** Configured key-exchange groups, or `null` for the default set. */
  readonly tlsGroups: string[] | null;
  /** Resolved Retry / address-validation policy. */
  readonly retry: ResolvedRetryOptions;
  /** Session store used for resumption and 0-RTT, when configured. */
  readonly sessionStore?: QuicSessionStore | undefined;
  /** Resolved 0-RTT early-data policy, or `false` when disabled. */
  readonly earlyData: false | QuicEarlyDataPolicy;
  /** Resolved migration and preferred-address policy. */
  readonly migration: ResolvedMigrationOptions;
  /** Resolved DATAGRAM negotiation and queueing settings. */
  readonly datagrams: ResolvedDatagramOptions;
  /** Frozen snapshot of the resolved per-connection transport tuning. */
  readonly connection: QuicResolvedConnectionOptions;
  /** Resolved qlog diagnostics configuration. */
  readonly qlog: QuicQlogOptions;
  /** Resolved TLS keylog diagnostics configuration. */
  readonly keylog: QuicKeylogOptions;
  /** Create an endpoint from endpoint-wide defaults and optional test internals. */
  constructor(options: QuicEndpointOptions = {}, internals: QuicEndpointInternals = {}) {
    super();
    this.#runtime = internals.runtime ?? realQuicRuntime;
    this.#transportFactory =
      internals.transportFactory ??
      (options.socket === undefined
        ? realQuicDatagramTransportFactory
        : new RealQuicDatagramTransportFactory(options.socket));
    this.#clientBindAddress =
      internals.clientBindAddress === undefined
        ? undefined
        : normalizeAddress(internals.clientBindAddress);
    this.alpnProtocols = options.alpnProtocols?.slice() ?? DEFAULT_ALPN_PROTOCOLS.slice();
    this.#options = resolveQuicOptions(options);
    this.#retryBucket = new QuicTokenBucket(
      this.#options.transport.retryRateLimit.rate,
      this.#options.transport.retryRateLimit.burst,
      this.#runtime,
    );
    this.#versionNegotiationBucket = new QuicTokenBucket(
      this.#options.transport.versionNegotiationRateLimit.rate,
      this.#options.transport.versionNegotiationRateLimit.burst,
      this.#runtime,
    );
    this.#statelessResetBucket = new QuicTokenBucket(
      this.#options.transport.statelessResetRateLimit.rate,
      this.#options.transport.statelessResetRateLimit.burst,
      this.#runtime,
    );
    this.#immediateCloseBucket = new QuicTokenBucket(
      this.#options.transport.immediateCloseRateLimit.rate,
      this.#options.transport.immediateCloseRateLimit.burst,
      this.#runtime,
    );
    this.#addressValidation = new QuicAddressValidationCache(
      this.#options.transport.addressValidationCacheSize,
      this.#options.transport.sessionCreationRateLimit,
      ADDRESS_VALIDATION_TIMEOUT,
      this.#runtime,
    );
    this.versions = this.#options.versions.slice();
    this.tlsCipherSuites = this.#options.tlsCipherSuites?.slice() ?? null;
    this.tlsGroups = this.#options.tlsGroups?.slice() ?? null;
    this.retry = this.#options.retry;
    this.sessionStore = this.#options.sessionStore;
    this.earlyData = this.#options.earlyData;
    this.migration = this.#options.migration;
    this.datagrams = this.#options.datagrams;
    this.connection = freezeConnectionSnapshot(this.#options.connection);
    this.qlog = this.#options.qlog;
    this.keylog = this.#options.keylog;
    publishQuicTopic('quic.endpoint.created', {
      endpoint: this,
      options: this.#options,
    });
  }
  #dispatch(event: Event): void {
    deferAfterNativeCallback(() => this.dispatchEvent(event));
  }
  /** Snapshot array of the listeners currently open on this endpoint. */
  get listeners(): ReadonlyArray<QuicListener> {
    return this.#listeners.slice();
  }
  /** Whether the endpoint is refusing new server connections (busy mode). */
  get busy(): boolean {
    return this.#options.transport.busy;
  }
  /** Frozen snapshot of the resolved server-transport controls and packet defenses. */
  get transport(): QuicResolvedTransportOptions {
    return freezeTransportSnapshot(this.#options.transport);
  }
  /**
   * Toggle server busy mode.
   *
   * In busy mode the endpoint refuses new incoming Initial packets without
   * creating sessions, letting a server shed load while keeping existing
   * connections alive. Entering busy mode bumps the `serverBusyCount` stat.
   */
  setBusy(busy: boolean): void {
    const nextBusy = Boolean(busy);
    const previousBusy = this.#options.transport.busy;
    if (!this.#options.transport.busy && nextBusy) this.#stats.serverBusyCount++;
    this.#options = {
      ...this.#options,
      transport: {
        ...this.#options.transport,
        busy: nextBusy,
      },
    };
    if (previousBusy !== nextBusy) {
      publishQuicTopic('quic.endpoint.busy.change', {
        endpoint: this,
        busy: nextBusy,
      });
    }
  }
  /**
   * Return address-validation counters for conformance tests.
   *
   * @internal
   */
  [quicEndpointInternals.inspectAddressValidationStats](): {
    retrySent: number;
    retryTokenAccepted: number;
    addressTokenAccepted: number;
  } {
    return {
      retrySent: this.#stats.retrySent,
      retryTokenAccepted: this.#stats.retryTokenAccepted,
      addressTokenAccepted: this.#stats.addressTokenAccepted,
    };
  }
  /** Frozen snapshot of the endpoint's aggregate counters and live gauges. */
  get stats(): QuicEndpointStats {
    return Object.freeze({
      createdAt: this.#createdAt,
      destroyedAt: this.#destroyedAt,
      ...this.#stats,
      activeServerConnections: this.#activeServerConnectionCount(),
      activeConnections: this.#connections.size,
    });
  }
  async [quicEndpointInternals.bindTransport](
    address: QuicAddress,
    options: {
      ecn?: boolean;
    } = {},
  ): Promise<QuicDatagramTransport> {
    const transport = await this.#transportFactory.bind(address, options);
    this.#transports.set(transport.id, transport);
    return transport;
  }
  [quicEndpointInternals.unregisterTransport](transport: QuicDatagramTransport): void {
    if (this.#transports.get(transport.id) === transport) this.#transports.delete(transport.id);
  }
  [quicEndpointInternals.transportById](id: number): QuicDatagramTransport | undefined {
    return this.#transports.get(id);
  }
  [quicEndpointInternals.runtime](): QuicRuntime {
    return this.#runtime;
  }
  [quicEndpointInternals.recordDatagramSent](bytes: number): void {
    this.#stats.packetsSent++;
    this.#stats.bytesSent += bytes;
  }
  [quicEndpointInternals.recordDatagramReceived](bytes: number): void {
    this.#stats.packetsReceived++;
    this.#stats.bytesReceived += bytes;
  }
  #recordProcessedPacket(): void {
    this.#stats.packetsReceived++;
  }
  #coerceTransport(
    transportOrFd: QuicDatagramTransport | number,
    localAddress: QuicAddress,
  ): QuicDatagramTransport {
    if (typeof transportOrFd !== 'number') return transportOrFd;
    const registered = this.#transports.get(transportOrFd);
    if (registered !== undefined) return registered;
    const fd = transportOrFd;
    return {
      id: fd,
      address: localAddress,
      closed: false,
      recvNow: () => null,
      waitReadable: async () => {
        await loop.readable(fd);
      },
      sendNow: (data: Uint8Array, dest: QuicAddress) => sendto(fd, data, dest),
      waitWritable: async () => {
        await loop.writable(fd);
      },
      close: () => {},
    };
  }
  /**
   * Bind a server socket and start accepting connections on it.
   *
   * Resolves the given `QuicListenOptions` against the endpoint defaults, binds
   * the listen address (and any advertised preferred addresses), builds the TLS
   * server context plus any SNI contexts, and begins the receive loop. The
   * returned `QuicListener` is registered on the endpoint; accepted connections
   * surface through `accept()` / the `'connection'` event.
   *
   * Throws if the endpoint is closed, if QUIC is unavailable, or if
   * `certificateFile`/`privateKeyFile` are missing (`TypeError`). If binding a
   * preferred address or building a TLS context fails, every socket bound for
   * this call is released before the error propagates.
   *
   * ```ts no_run
   * const listener = await endpoint.listen({
   *   address: { family: 'ipv4', ip: '0.0.0.0', port: 4433 },
   *   certificateFile: '/etc/tls/cert.pem',
   *   privateKeyFile: '/etc/tls/key.pem',
   * });
   * ```
   */
  async listen(options: QuicListenOptions = {}): Promise<QuicListener> {
    if (this.#closed) throw new Error('QUIC endpoint is closed');
    requireQuic();
    initCrypto();
    ensureCallbackTable();
    if (options.certificateFile === undefined || options.privateKeyFile === undefined) {
      throw new TypeError('QUIC listen requires explicit certificateFile and privateKeyFile');
    }
    const resolvedOptions = resolveQuicOptions(options, this.#options);
    const input = normalizeAddress(options.address);
    const transport = await this[quicEndpointInternals.bindTransport](input, {
      ecn: resolvedOptions.transport.ecn,
    });
    const bound = transport.address;
    const transports = [transport];
    let listenerOptions = resolvedOptions;
    try {
      const preferredAddress = resolvedOptions.migration.preferredAddress;
      if (preferredAddress !== undefined) {
        const boundPreferred: ResolvedPreferredAddressOptions = {};
        if (preferredAddress.ipv4 !== undefined) {
          const preferredTransport = await this[quicEndpointInternals.bindTransport](
            preferredAddress.ipv4,
            { ecn: resolvedOptions.transport.ecn },
          );
          transports.push(preferredTransport);
          boundPreferred.ipv4 = preferredTransport.address;
        }
        if (preferredAddress.ipv6 !== undefined) {
          const preferredTransport = await this[quicEndpointInternals.bindTransport](
            preferredAddress.ipv6,
            { ecn: resolvedOptions.transport.ecn },
          );
          transports.push(preferredTransport);
          boundPreferred.ipv6 = preferredTransport.address;
        }
        listenerOptions = {
          ...resolvedOptions,
          migration: {
            ...resolvedOptions.migration,
            preferredAddress: boundPreferred,
          },
        };
      }
    } catch (error) {
      for (const candidate of transports) {
        this[quicEndpointInternals.unregisterTransport](candidate);
        candidate.close();
      }
      throw error;
    }
    const protocols = options.alpnProtocols?.slice() ?? this.alpnProtocols;
    let ctx: QuicTlsContext | null = null;
    const sniContexts = new Map<string, QuicTlsContext>();
    try {
      ctx = createServerTlsContext(
        options.certificateFile,
        options.privateKeyFile,
        protocols,
        listenerOptions,
        {
          clientAuth: options.clientAuth,
          verifyClient: options.verifyClient === true,
          rejectUnauthorized: options.rejectUnauthorized,
          ca: options.ca,
          groups: listenerOptions.tlsGroups,
        },
      );
      if (options.sni !== undefined) {
        for (const [servername, sni] of Object.entries(options.sni)) {
          sniContexts.set(
            servername,
            createServerTlsContext(
              sni.certificateFile,
              sni.privateKeyFile,
              sni.alpnProtocols?.slice() ?? protocols,
              listenerOptions,
              {
                clientAuth:
                  sni.clientAuth ??
                  (sni.verifyClient === undefined ? options.clientAuth : undefined),
                verifyClient: sni.verifyClient ?? options.verifyClient,
                rejectUnauthorized: sni.rejectUnauthorized ?? options.rejectUnauthorized,
                ca: sni.ca ?? options.ca,
                groups: sni.tlsGroups ?? listenerOptions.tlsGroups,
              },
            ),
          );
        }
        ctx.setSNIContexts(sniContexts);
      }
    } catch (error) {
      if (ctx !== null) ctx.dispose();
      for (const sniContext of sniContexts.values()) sniContext.dispose();
      for (const candidate of transports) {
        this[quicEndpointInternals.unregisterTransport](candidate);
        candidate.close();
      }
      throw error;
    }
    const listener = new (quicListenerClass())(
      this,
      bound,
      protocols,
      transports,
      ctx,
      listenerOptions,
      sniContexts,
    );
    this.#listeners.push(listener);
    listener[quicListenerInternals.start]();
    publishQuicTopic('quic.endpoint.listen', {
      endpoint: this,
      listener,
      address: bound,
      options: listenerOptions,
    });
    return listener;
  }
  /**
   * Dial a QUIC server and return the client connection.
   *
   * Binds an ephemeral client socket in the remote address family (or the
   * injected `clientBindAddress`), builds the client TLS context and session,
   * consults `sessionStore` for resumption/0-RTT state and any cached address
   * token, then starts the handshake. The returned `QuicConnection` may still be
   * in its `'connecting'` state — await `openBidirectionalStream()` or the
   * connection's readiness before relying on it.
   *
   * Throws if the endpoint is closed or QUIC is unavailable. Peer verification
   * is governed by `verifyPeer` (default `false`).
   *
   * ```ts no_run
   * const conn = await endpoint.connect({
   *   address: { family: 'ipv4', ip: '203.0.113.10', port: 4433 },
   *   serverName: 'example.com',
   *   verifyPeer: true,
   * });
   * ```
   */
  async connect(options: QuicConnectOptions): Promise<QuicConnection> {
    if (this.#closed) throw new Error('QUIC endpoint is closed');
    requireQuic();
    initCrypto();
    ensureCallbackTable();
    const remoteAddress = normalizeAddress(options.address);
    const resolvedOptions = resolveQuicOptions(options, this.#options);
    const bindAddress =
      this.#clientBindAddress ??
      (remoteAddress.family === 'ipv6'
        ? {
            family: 'ipv6',
            ip: '::',
            port: 0,
          }
        : {
            family: 'ipv4',
            ip: '0.0.0.0',
            port: 0,
          });
    const transport = await this[quicEndpointInternals.bindTransport](bindAddress, {
      ecn: resolvedOptions.transport.ecn,
    });
    const local = transport.address;
    const clientProtocols = options.alpnProtocols?.slice() ?? this.alpnProtocols;
    const ctx = newClientContext(
      options.verifyPeer === true,
      resolvedOptions.tlsCipherSuites,
      resolvedOptions.keylog === false
        ? undefined
        : (line) => appendKeylogLine(resolvedOptions.keylog, line),
      {
        certificateFile: options.certificateFile,
        privateKeyFile: options.privateKeyFile,
        ca: options.ca,
        groups: resolvedOptions.tlsGroups,
      },
    );
    const serverName = options.serverName ?? 'localhost';
    const earlyDataMax =
      resolvedOptions.earlyData === false ? 0 : (resolvedOptions.earlyData.maxBytes ?? 4294967295);
    const tls = ctx.newClientSession(
      clientProtocols,
      serverName,
      options.verifyPeer === true,
      earlyDataMax,
    );
    const sessionKey = sessionStoreKey(serverName, clientProtocols);
    const sessionState = await resolvedOptions.sessionStore?.load(sessionKey);
    let resumedSession = false;
    let sessionEarlyDataMax = 0;
    let rememberedTransportParameters: Uint8Array | undefined;
    let rememberedVersion = 0;
    let attemptedEarlyData = false;
    let earlyDataRejectReason: string | null = null;
    let addressToken = this[quicEndpointInternals.loadAddressToken](sessionKey);
    if (sessionState !== undefined && sessionState !== null) {
      if (sessionState.expiresAt !== undefined && sessionState.expiresAt <= Date.now()) {
        if (resolvedOptions.earlyData !== false && sessionState.ticket !== undefined) {
          attemptedEarlyData = true;
          earlyDataRejectReason = 'expired-session';
        }
        await resolvedOptions.sessionStore?.delete(sessionKey);
      } else {
        if (
          sessionState.version !== undefined &&
          resolvedOptions.versions.includes(sessionState.version)
        ) {
          rememberedVersion = versionToWire(sessionState.version);
        }
        if (sessionState.ticket !== undefined && resolvedOptions.earlyData !== false) {
          attemptedEarlyData = true;
          const storedEarlyDataMax =
            sessionState.earlyDataMax ?? resolvedOptions.earlyData.maxBytes ?? 4294967295;
          if (
            sessionState.version !== undefined &&
            !resolvedOptions.versions.includes(sessionState.version)
          ) {
            earlyDataRejectReason = 'version';
          } else {
            try {
              const importedSession = tls.importSession(sessionState.ticket, storedEarlyDataMax);
              resumedSession = importedSession.resumed;
              sessionEarlyDataMax = importedSession.maxEarlyData;
              if (!resumedSession) earlyDataRejectReason = 'invalid-session';
            } catch {
              earlyDataRejectReason = 'invalid-session';
            }
          }
        }
        rememberedTransportParameters = sessionState.transportParameters;
        addressToken = sessionState.addressToken ?? addressToken;
      }
    }
    const connection = new (quicConnectionClass())(
      'client',
      this,
      null,
      local,
      remoteAddress,
      clientProtocols,
      transport,
      ctx,
      tls,
      null,
      resolvedOptions,
      serverName,
    );
    connection[quicConnectionInternals.setSessionStoreKey](sessionKey);
    connection[quicConnectionInternals.setClientSessionOptions](
      options.verifyPeer === true,
      earlyDataMax,
    );
    if (addressToken !== null && addressToken.byteLength > 0) {
      connection[quicConnectionInternals.setAddressValidationToken](
        addressToken,
        NGTCP2_TOKEN_TYPE_NEW_TOKEN,
      );
    }
    connection[quicConnectionInternals.initClient](rememberedVersion);
    const earlyTransportParametersAccepted =
      resolvedOptions.earlyData !== false &&
      resumedSession &&
      sessionEarlyDataMax > 0 &&
      rememberedTransportParameters !== undefined &&
      connection[quicConnectionInternals.setEarlyTransportParameters](
        rememberedTransportParameters,
      );
    const earlyDataReady = earlyTransportParametersAccepted;
    if (attemptedEarlyData && !earlyDataReady && earlyDataRejectReason === null) {
      earlyDataRejectReason =
        rememberedTransportParameters === undefined || !earlyTransportParametersAccepted
          ? 'transport-parameters'
          : 'invalid-session';
    }
    connection[quicConnectionInternals.setEarlyDataDiagnostics](attemptedEarlyData, earlyDataReady);
    connection[quicConnectionInternals.setEarlyDataReady](
      earlyDataReady,
      Math.min(earlyDataMax, sessionEarlyDataMax),
    );
    if (earlyDataReady) connection[quicConnectionInternals.deferHandshakeForEarlyData]();
    this[quicEndpointInternals.track](connection);
    connection[quicConnectionInternals.startSocketLoop]();
    publishQuicTopic('quic.endpoint.connect', {
      endpoint: this,
      connection,
      address: remoteAddress,
      options: resolvedOptions,
    });
    if (!earlyDataReady) connection[quicConnectionInternals.driveWrites]();
    if (earlyDataReady) {
      connection[quicConnectionInternals.scheduleEarlyDataEvent](true, 'accepted');
      connection[quicConnectionInternals.waitHandshake]().then(
        () => {
          if (!clientProtocols.includes(connection.alpnProtocol)) {
            connection.close();
            this.#dispatch(
              new QuicErrorEvent('error', {
                error: new Error(
                  `QUIC ALPN mismatch: client offered ${clientProtocols.join(', ') || '(none)'}`,
                ),
              }),
            );
          }
        },
        () => {},
      );
      return connection;
    }
    const connectSignal = (
      options as {
        signal?: {
          aborted?: boolean;
          reason?: unknown;
          addEventListener?: (t: string, fn: () => void, o?: { once?: boolean }) => void;
          removeEventListener?: (t: string, fn: () => void) => void;
        };
      }
    ).signal;
    if (connectSignal?.aborted) {
      void connection.close().catch(() => {});
      throw connectSignal.reason;
    }
    const onConnectAbort =
      connectSignal === undefined
        ? null
        : () => {
            void connection.close().catch(() => {});
          };
    if (onConnectAbort !== null) {
      connectSignal!.addEventListener?.('abort', onConnectAbort, { once: true });
    }
    try {
      await connection[quicConnectionInternals.waitHandshake]();
    } finally {
      if (onConnectAbort !== null) {
        connectSignal!.removeEventListener?.('abort', onConnectAbort);
      }
    }
    if (earlyDataRejectReason !== null) {
      const reason = earlyDataRejectReason;
      this.#runtime.setTimer(0, () =>
        connection[quicConnectionInternals.scheduleEarlyDataEvent](false, reason),
      );
    }
    if (!clientProtocols.includes(connection.alpnProtocol)) {
      await connection.close();
      throw new Error(
        `QUIC ALPN mismatch: client offered ${clientProtocols.join(', ') || '(none)'}`,
      );
    }
    return connection;
  }
  /**
   * Wait for and return the next accepted server connection.
   *
   * Resolves as soon as a connection has completed enough of the handshake to be
   * handed to the application, in FIFO order. The returned promise rejects if
   * the endpoint is closed while waiting.
   *
   * ```ts no_run
   * for (;;) {
   *   const conn = await endpoint.accept();
   *   handleConnection(conn);
   * }
   * ```
   */
  accept(): Promise<QuicConnection> {
    return this.#acceptQueue.take();
  }
  /**
   * Immediately close the endpoint and destroy every connection.
   *
   * Closes all listeners, destroys active connections (sending CONNECTION_CLOSE
   * where possible), waits for them to settle, releases every socket, and
   * rejects any pending `accept()`. Idempotent. Use `closeGracefully()` instead
   * to let in-flight work drain first. Also invoked by `Symbol.asyncDispose`.
   */
  async close(): Promise<void> {
    if (this.#closed) return;
    publishQuicTopic('quic.endpoint.closing', {
      endpoint: this,
      stats: this.stats,
    });
    this.#closed = true;
    this.#destroyedAt = Date.now();
    this.#clearRouteCleanupTimers();
    for (const listener of this.#listeners.slice()) await listener.close();
    for (const connection of Array.from(this.#connections))
      connection.destroy(new Error('QUIC endpoint is closed'));
    await Promise.allSettled(Array.from(this.#connections, (connection) => connection.closed));
    this.cidTable.clear();
    this.#rejectedInitialCids.clear();
    this.#statelessResetTokens.clear();
    this.#addressValidation.clear();
    for (const transport of this.#transports.values()) transport.close();
    this.#transports.clear();
    this.#acceptQueue.close(new Error('QUIC endpoint is closed'));
    publishQuicTopic('quic.endpoint.closed', {
      endpoint: this,
      stats: this.stats,
    });
    this.#dispatch(new Event('close'));
  }
  /**
   * Close the endpoint after letting active connections drain.
   *
   * Closes all listeners so no new connections are accepted, then asks every
   * active connection to close gracefully with the given `QuicCloseOptions`
   * (flushing pending stream data and exchanging CONNECTION_CLOSE) before
   * releasing sockets. Idempotent.
   *
   * ```ts no_run
   * await endpoint.closeGracefully({ errorCode: 0, reason: 'shutdown' });
   * ```
   */
  async closeGracefully(options: QuicCloseOptions = {}): Promise<void> {
    if (this.#closed) return;
    publishQuicTopic('quic.endpoint.closing', {
      endpoint: this,
      stats: this.stats,
      graceful: true,
    });
    this.#closed = true;
    this.#destroyedAt = Date.now();
    this.#clearRouteCleanupTimers();
    for (const listener of this.#listeners.slice()) await listener.close();
    await Promise.allSettled(
      Array.from(this.#connections, (connection) => connection.close(options)),
    );
    this.cidTable.clear();
    this.#rejectedInitialCids.clear();
    this.#statelessResetTokens.clear();
    this.#addressValidation.clear();
    for (const transport of this.#transports.values()) transport.close();
    this.#transports.clear();
    this.#acceptQueue.close(new Error('QUIC endpoint is closed'));
    publishQuicTopic('quic.endpoint.closed', {
      endpoint: this,
      stats: this.stats,
      graceful: true,
    });
    this.#dispatch(new Event('close'));
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
  [quicEndpointInternals.track](connection: QuicConnection): void {
    this.#connections.add(connection);
    if (connection[quicConnectionInternals.roleForStats]() === 'server')
      this.#stats.serverConnections++;
    else this.#stats.clientConnections++;
    publishQuicTopic(
      connection[quicConnectionInternals.roleForStats]() === 'server'
        ? 'quic.session.created.server'
        : 'quic.session.created.client',
      {
        endpoint: this,
        connection,
        address: connection.remoteAddress,
      },
    );
    for (const cid of connection.routeCids) this.cidTable.add(cid, connection);
    connection.addEventListener('error', (event: any) => {
      const error = event.error instanceof Error ? event.error : new Error(String(event.error));
      publishQuicTopic('quic.endpoint.error', {
        endpoint: this,
        error,
        connection,
      });
      this.#dispatch(
        new QuicErrorEvent('error', {
          error: event.error instanceof Error ? event.error : new Error(String(event.error)),
        }),
      );
    });
    connection.addEventListener(
      'close',
      () => {
        const routeCids = connection.routeCids.slice();
        let timer: QuicTimerHandle | null = null;
        const untrack = () => {
          if (timer !== null) {
            this.#routeCleanupTimers.delete(timer);
            timer = null;
          }
          this.#connections.delete(connection);
          for (const cid of routeCids) {
            if (this.cidTable.get(cid) === connection) this.cidTable.delete(cid);
          }
        };
        if (this.#closed) {
          untrack();
        } else {
          timer = this.#runtime.setTimer(
            connection[quicConnectionInternals.drainingRetentionMsForRouting](),
            untrack,
          );
          this.#routeCleanupTimers.add(timer);
        }
      },
      { once: true },
    );
  }
  #clearRouteCleanupTimers(): void {
    for (const timer of this.#routeCleanupTimers) timer.cancel();
    this.#routeCleanupTimers.clear();
  }
  [quicEndpointInternals.forgetConnectionRoutes](connection: QuicConnection): void {
    this.#connections.delete(connection);
    for (const cid of connection.routeCids.splice(0)) {
      if (this.cidTable.get(cid) === connection) this.cidTable.delete(cid);
    }
  }
  [quicEndpointInternals.accept](connection: QuicConnection): void {
    if (inNativeCallback()) {
      this.#dispatch(new QuicConnectionEvent('connection', { connection }));
      this.#acceptQueue.trySend(connection);
      return;
    }
    this.#acceptQueue.trySend(connection);
    this.#dispatch(new QuicConnectionEvent('connection', { connection }));
  }
  [quicEndpointInternals.removeListener](listener: QuicListener): void {
    this.#listeners = this.#listeners.filter((candidate) => candidate !== listener);
  }
  [quicEndpointInternals.registerStatelessResetToken](
    token: string,
    connection: QuicConnection,
  ): void {
    this.#statelessResetTokens.set(token, connection);
  }
  [quicEndpointInternals.unregisterStatelessResetToken](
    token: string,
    connection: QuicConnection,
  ): void {
    if (this.#statelessResetTokens.get(token) === connection)
      this.#statelessResetTokens.delete(token);
  }
  [quicEndpointInternals.storeAddressToken](key: string, token: Uint8Array): void {
    this.#addressTokens.set(key, token.slice());
  }
  [quicEndpointInternals.loadAddressToken](key: string): Uint8Array | null {
    return this.#addressTokens.get(key)?.slice() ?? null;
  }
  #activeServerConnectionCount(
    listener?: QuicListener,
    remoteAddress?: QuicAddress,
    excluding?: QuicConnection,
  ): number {
    let count = 0;
    for (const connection of this.#connections) {
      if (connection === excluding) continue;
      if (connection[quicConnectionInternals.matchesServerConnection](listener, remoteAddress))
        count++;
    }
    return count;
  }
  #sourceAddressMatches(filter: Set<string>, address: QuicAddress): boolean {
    return (
      filter.has(address.ip) ||
      filter.has(addressKey(address)) ||
      filter.has(`${address.family}:${address.ip}`) ||
      filter.has(`${address.ip}:${address.port}`)
    );
  }
  #sourceAddressFilterNeedsAddress(listener: QuicListener): boolean {
    const filter = listener.options.transport.sourceAddress;
    return filter.deny.size > 0 || filter.allow !== null;
  }
  #allowsSource(listener: QuicListener, remoteAddress: QuicAddress): boolean {
    const filter = listener.options.transport.sourceAddress;
    if (filter.deny.size > 0 && this.#sourceAddressMatches(filter.deny, remoteAddress))
      return false;
    if (filter.allow !== null && !this.#sourceAddressMatches(filter.allow, remoteAddress))
      return false;
    return true;
  }
  #blockPacket(kind: 'source' | 'busy' | 'connection-limit'): void {
    if (kind === 'source') {
      this.#stats.packetsBlocked++;
      this.#stats.sourceBlockedPackets++;
    } else if (kind === 'busy') this.#stats.serverBusyCount++;
    else this.#stats.connectionLimitPackets++;
  }
  #canCreateServerConnection(
    listener: QuicListener,
    remoteAddress: QuicAddress,
    replacing?: QuicConnection,
  ): boolean {
    const transport = listener.options.transport;
    if (this.#options.transport.busy || transport.busy) {
      this.#blockPacket('busy');
      return false;
    }
    if (
      transport.maxConnections > 0 &&
      this.#activeServerConnectionCount(undefined, undefined, replacing) >= transport.maxConnections
    ) {
      this.#blockPacket('connection-limit');
      return false;
    }
    if (
      transport.maxConnectionsPerRemoteAddress > 0 &&
      this.#activeServerConnectionCount(undefined, remoteAddress, replacing) >=
        transport.maxConnectionsPerRemoteAddress
    ) {
      this.#blockPacket('connection-limit');
      return false;
    }
    return true;
  }
  #connectingServerConnection(
    listener: QuicListener,
    remoteAddress: QuicAddress,
  ): QuicConnection | null {
    let match: QuicConnection | null = null;
    for (const connection of this.#connections) {
      if (
        connection.state !== 'connecting' ||
        !connection[quicConnectionInternals.matchesServerConnection](listener, remoteAddress) ||
        connection.remoteAddress.port !== remoteAddress.port
      )
        continue;
      if (match !== null) return null;
      match = connection;
    }
    return match;
  }
  #rememberRejectedInitialCid(key: string): void {
    if (key.length === 0) return;
    if (this.#rejectedInitialCids.has(key)) this.#rejectedInitialCids.delete(key);
    this.#rejectedInitialCids.add(key);
    while (this.#rejectedInitialCids.size > MAX_REJECTED_INITIAL_CIDS) {
      const oldest = this.#rejectedInitialCids.values().next().value;
      if (oldest === undefined) break;
      this.#rejectedInitialCids.delete(oldest);
    }
  }
  [quicEndpointInternals.beginReceiveBatch](): void {
    this.#receiveBatchDepth++;
  }
  [quicEndpointInternals.endReceiveBatch](): void {
    if (this.#receiveBatchDepth <= 0) return;
    this.#receiveBatchDepth--;
    if (this.#receiveBatchDepth === 0 && this.#deferredTimerConnections.size > 0) {
      for (const conn of this.#deferredTimerConnections) {
        conn[quicConnectionInternals.flushDeferredTimer]();
      }
      this.#deferredTimerConnections.clear();
    }
  }
  [quicEndpointInternals.deferTimer](conn: QuicConnection): boolean {
    if (this.#receiveBatchDepth <= 0) return false;
    this.#deferredTimerConnections.add(conn);
    return true;
  }
  [quicEndpointInternals.handleDatagram](
    listener: QuicListener | null,
    transportOrFd: QuicDatagramTransport | number,
    localAddress: QuicAddress,
    packet: Uint8Array,
    remoteAddress: QuicAddress | undefined,
    packetEcn?: number,
    pathMetadata?: QuicDatagramPathMetadata,
  ): void {
    const transport = this.#coerceTransport(transportOrFd, localAddress);
    let decodedRemoteAddress = remoteAddress;
    const decodeRemoteAddress = (): QuicAddress | null => {
      if (decodedRemoteAddress !== undefined) return decodedRemoteAddress;
      if (pathMetadata === undefined) return null;
      const decoded = decodeAddr(
        pathMetadata.remoteSockaddr.slice(0, pathMetadata.remoteSockaddrLen),
      );
      if (decoded.family !== 'ipv4' && decoded.family !== 'ipv6') return null;
      decodedRemoteAddress = decoded as QuicAddress;
      return decodedRemoteAddress;
    };
    const needsSourceAddress = listener !== null && this.#sourceAddressFilterNeedsAddress(listener);
    if (listener !== null && needsSourceAddress) {
      const sourceAddress = decodeRemoteAddress();
      if (sourceAddress === null) return;
      if (!this.#allowsSource(listener, sourceAddress)) {
        this.#blockPacket('source');
        return;
      }
    }
    if (packet.byteLength === 0) return;
    // Fast path: 1-RTT Short Header packets ((byte0 & 0x80) === 0) carry the
    // DCID at fixed offset 1..1+cidLen, avoiding ngtcp2_pkt_decode_version_cid
    // FFI when all active CIDs share one byte length.
    if ((packet[0]! & 128) === 0) {
      const uniformCidLen = this.cidTable.uniformByteLength;
      if (uniformCidLen !== null && packet.byteLength >= 1 + uniformCidLen) {
        const fastKey = cidKey(packet.subarray(1, 1 + uniformCidLen));
        if (this.#rejectedInitialCids.has(fastKey)) return;
        const fastExisting = this.cidTable.get(fastKey);
        if (fastExisting !== undefined) {
          if (
            decodedRemoteAddress === undefined &&
            !needsSourceAddress &&
            fastExisting[quicConnectionInternals.canReceiveWithoutDecodedAddress]()
          ) {
            fastExisting[quicConnectionInternals.receivePacket](
              packet,
              fastExisting.remoteAddress,
              localAddress,
              transport,
              packetEcn,
              pathMetadata,
            );
            return;
          }
          const routedRemoteAddress = decodeRemoteAddress();
          if (routedRemoteAddress === null) return;
          fastExisting[quicConnectionInternals.receivePacket](
            packet,
            routedRemoteAddress,
            localAddress,
            transport,
            packetEcn,
            pathMetadata,
          );
          return;
        }
      }
    }
    if (
      listener !== null &&
      packet.byteLength < 1200 &&
      (packet[0]! & 192) === 192 &&
      (packet[0]! & 48) === 0
    ) {
      return;
    }
    const decoded = this.#vcidScratch;
    Pointer.of(decoded, this.#vcidScratchPtr.buffer, 0);
    const rc = ngtcp2Sym!.ngtcp2_pkt_decode_version_cid(
      this.#vcidScratchPtr,
      packet,
      packet.byteLength,
      NGTCP2_MAX_CIDLEN,
    ) as number;
    if (rc !== 0 && rc !== NGTCP2_ERR_VERSION_NEGOTIATION) {
      this.#handleStatelessReset(packet);
      return;
    }
    const dcidLen = Number(this.#vcidView.getBigUint64(VERSION_CID_DCIDLEN, true));
    const dcid = this.#dcidScratch.subarray(0, dcidLen);
    if (dcidLen > 0) Pointer.copyFromInto(dcid, this.#vcidDcidPtrView, dcidLen);
    const initialKey = cidKey(dcid);
    if (this.#rejectedInitialCids.has(initialKey)) return;
    const existing = this.cidTable.get(initialKey);
    if (existing) {
      if (
        decodedRemoteAddress === undefined &&
        !needsSourceAddress &&
        existing[quicConnectionInternals.canReceiveWithoutDecodedAddress]()
      ) {
        existing[quicConnectionInternals.receivePacket](
          packet,
          existing.remoteAddress,
          localAddress,
          transport,
          packetEcn,
          pathMetadata,
        );
        return;
      }
      const routedRemoteAddress = decodeRemoteAddress();
      if (routedRemoteAddress === null) return;
      const routedVersion = readU32(decoded, VERSION_CID_VERSION);
      if (
        listener !== null &&
        routedVersion !== 0 &&
        (packet[0]! & 64) !== 0 &&
        existing.state === 'connecting' &&
        existing[quicConnectionInternals.roleForStats]() === 'server' &&
        existing[quicConnectionInternals.matchesServerConnection](listener, routedRemoteAddress) &&
        existing[quicConnectionInternals.wireVersionForRouting]() !== routedVersion &&
        ngtcp2Sym!.ngtcp2_is_supported_version(routedVersion) !== 0
      ) {
        if (!this.#canCreateServerConnection(listener, routedRemoteAddress, existing)) {
          this.#writeImmediateConnectionCloseFromInitial(transport, routedRemoteAddress, packet);
          this.#recordProcessedPacket();
          return;
        }
        this.#forgetSupersededValidationStats(existing);
        existing[quicConnectionInternals.closeForCompatibleVersionUpgrade]();
        this.#acceptInitial(
          listener,
          transport,
          localAddress,
          routedRemoteAddress,
          packet,
          decoded,
          packetEcn,
          pathMetadata,
        );
        return;
      }
      existing[quicConnectionInternals.receivePacket](
        packet,
        routedRemoteAddress,
        localAddress,
        transport,
        packetEcn,
        pathMetadata,
      );
      return;
    }
    const routedRemoteAddress = decodeRemoteAddress();
    if (routedRemoteAddress === null) return;
    if (listener !== null) {
      const parsedInitial = parseInitialTokenHeader(packet);
      if (
        parsedInitial !== null &&
        parsedInitial.token.byteLength > 0 &&
        !isRetryToken(parsedInitial.token)
      ) {
        const parsedHd = packetHeaderFromParsedInitial(parsedInitial);
        const addressInfo = this.#addressValidation.peek(routedRemoteAddress);
        const remoteAddressValidated = addressInfo?.validated === true;
        const retry = this.#validateRetryToken(listener, routedRemoteAddress, parsedHd);
        const addressTokenAccepted = verifyRegularToken(
          listener.retryTokenSecret,
          routedRemoteAddress,
          parsedInitial.token,
          this.#runtime,
          listener.options.transport.addressTokenTimeout,
        );
        if (
          !remoteAddressValidated &&
          retry === null &&
          !addressTokenAccepted &&
          listener.options.retry.enabled
        ) {
          if (!this.#canCreateServerConnection(listener, routedRemoteAddress)) {
            this.#writeImmediateConnectionCloseFromInitial(transport, routedRemoteAddress, packet);
            this.#recordProcessedPacket();
            return;
          }
          if (parsedInitial.token.byteLength > 0) this.#stats.addressTokenRejected++;
          this.#writeRetryFromParts(
            listener,
            transport,
            routedRemoteAddress,
            parsedInitial.version,
            parsedInitial.scid,
            parsedInitial.dcid,
            packet.byteLength,
          );
          this.#recordProcessedPacket();
          return;
        }
      }
    }
    if ((packet[0]! & 128) === 0 && this.#handleStatelessReset(packet)) return;
    if (listener === null) {
      this.#handleStatelessReset(packet);
      return;
    }
    const version = readU32(decoded, VERSION_CID_VERSION);
    if (version === 0) {
      if ((packet[0]! & 128) === 0) {
        this.#writeStatelessReset(
          listener,
          transport,
          routedRemoteAddress,
          dcid,
          packet.byteLength,
        );
      }
      return;
    }
    if (version !== 0 && ngtcp2Sym!.ngtcp2_is_supported_version(version) === 0) {
      this.#writeVersionNegotiation(listener, transport, routedRemoteAddress, decoded);
      this.#recordProcessedPacket();
      return;
    }
    if ((packet[0]! & 64) === 0) return;
    const connecting = this.#connectingServerConnection(listener, routedRemoteAddress);
    if (
      connecting !== null &&
      connecting[quicConnectionInternals.wireVersionForRouting]() === version
    ) {
      connecting[quicConnectionInternals.receivePacket](
        packet,
        routedRemoteAddress,
        localAddress,
        transport,
        packetEcn,
        pathMetadata,
      );
      return;
    }
    const replacement =
      connecting !== null && connecting[quicConnectionInternals.wireVersionForRouting]() !== version
        ? connecting
        : null;
    if (!this.#canCreateServerConnection(listener, routedRemoteAddress, replacement ?? undefined)) {
      this.#writeImmediateConnectionCloseFromInitial(transport, routedRemoteAddress, packet);
      this.#recordProcessedPacket();
      return;
    }
    if (replacement !== null) this.#forgetSupersededValidationStats(replacement);
    replacement?.[quicConnectionInternals.closeForCompatibleVersionUpgrade]();
    this.#acceptInitial(
      listener,
      transport,
      localAddress,
      routedRemoteAddress,
      packet,
      decoded,
      packetEcn,
      pathMetadata,
    );
  }
  #forgetSupersededValidationStats(connection: QuicConnection): void {
    const tokenType = connection[quicConnectionInternals.validationTokenTypeForRouting]();
    if (tokenType === NGTCP2_TOKEN_TYPE_RETRY) {
      this.#stats.retryTokenAccepted = Math.max(0, this.#stats.retryTokenAccepted - 1);
    } else if (tokenType === NGTCP2_TOKEN_TYPE_NEW_TOKEN) {
      this.#stats.addressTokenAccepted = Math.max(0, this.#stats.addressTokenAccepted - 1);
    }
  }
  #handleStatelessReset(packet: Uint8Array): boolean {
    if (packet.byteLength < 17 || (packet[0]! & 128) !== 0) return false;
    const token = cidKey(packet.subarray(packet.byteLength - 16));
    const connection = this.#statelessResetTokens.get(token);
    if (connection === undefined) return false;
    connection[quicConnectionInternals.onStatelessReset]();
    return true;
  }
  #writeStatelessReset(
    listener: QuicListener,
    transport: QuicDatagramTransport,
    remoteAddress: QuicAddress,
    dcid: Uint8Array,
    sourcePacketLength: number,
  ): void {
    if (listener.options.transport.disableStatelessReset) return;
    const packetLength = sourcePacketLength - 1;
    if (packetLength < NGTCP2_MIN_STATELESS_RESET_PACKETLEN) return;
    if (dcid.byteLength === 0 || dcid.byteLength > NGTCP2_MAX_CIDLEN) return;
    if (!this.#statelessResetBucket.consume()) {
      this.#stats.statelessResetRateLimited++;
      return;
    }
    const token = generateStatelessResetToken(listener.resetTokenSecret, makeCid(dcid));
    const random = randomBytes(STATELESS_RESET_RANDLEN);
    const out = new Uint8Array(packetLength);
    const n = ngtcp2PktWriteStatelessReset(out, packetLength, token, random, random.byteLength);
    if (n < NGTCP2_MIN_STATELESS_RESET_PACKETLEN) return;
    const sent = transport.sendNow(out.slice(0, n), remoteAddress);
    if (sent < 0 && sent !== EAGAIN) {
      this.#dispatch(
        new QuicErrorEvent('error', { error: new Error(`QUIC UDP sendto failed: ${sent}`) }),
      );
    } else {
      this[quicEndpointInternals.recordDatagramSent](n);
      this.#stats.statelessResetSent++;
    }
  }
  #writeImmediateConnectionCloseFromInitial(
    transport: QuicDatagramTransport,
    remoteAddress: QuicAddress,
    packet: Uint8Array,
  ): void {
    const parsed = parseInitialTokenHeader(packet);
    if (parsed === null) return;
    if (!this.#immediateCloseBucket.consume()) {
      this.#stats.immediateCloseRateLimited++;
      return;
    }
    const out = new Uint8Array(NGTCP2_MAX_UDP_PAYLOAD_SIZE);
    const reason = new Uint8Array(0);
    const n = Number(
      cryptoSym!.ngtcp2_crypto_write_connection_close(
        out,
        out.byteLength,
        parsed.version,
        Pointer.of(parsed.scid),
        Pointer.of(parsed.dcid),
        BigInt(NGTCP2_CONNECTION_REFUSED),
        reason,
        reason.byteLength,
      ),
    );
    if (n <= 0) return;
    const sent = transport.sendNow(out.slice(0, n), remoteAddress);
    if (sent < 0 && sent !== EAGAIN) {
      this.#dispatch(
        new QuicErrorEvent('error', { error: new Error(`QUIC UDP sendto failed: ${sent}`) }),
      );
    } else {
      this[quicEndpointInternals.recordDatagramSent](n);
      this.#stats.immediateCloseSent++;
    }
  }
  #writeVersionNegotiation(
    listener: QuicListener,
    transport: QuicDatagramTransport,
    remoteAddress: QuicAddress,
    decoded: ArrayBuffer,
  ): void {
    if (!this.#versionNegotiationBucket.consume()) {
      this.#stats.versionNegotiationRateLimited++;
      return;
    }
    const clientDcid = copyFromPtr(
      ptrField(decoded, VERSION_CID_DCID),
      Number(readU64(decoded, VERSION_CID_DCIDLEN)),
    );
    const clientScid = copyFromPtr(
      ptrField(decoded, VERSION_CID_SCID),
      Number(readU64(decoded, VERSION_CID_SCIDLEN)),
    );
    const supported = listener.options.versions
      .map(versionToWire)
      .filter((version: number) => ngtcp2Sym!.ngtcp2_is_supported_version(version) !== 0);
    if (supported.length === 0) return;
    const advertised = [VERSION_NEGOTIATION_GREASE, ...supported];
    const versions = new ArrayBuffer(advertised.length * 4);
    for (let i = 0; i < advertised.length; i++) writeU32(versions, i * 4, advertised[i]!);
    const out = new Uint8Array(NGTCP2_MAX_UDP_PAYLOAD_SIZE);
    const n = Number(
      ngtcp2Sym!.ngtcp2_pkt_write_version_negotiation(
        out,
        out.byteLength,
        randomBytes(1)[0],
        clientScid,
        clientScid.byteLength,
        clientDcid,
        clientDcid.byteLength,
        versions,
        advertised.length,
      ),
    );
    if (n <= 0) return;
    const sent = transport.sendNow(out.slice(0, n), remoteAddress);
    if (sent < 0 && sent !== EAGAIN) {
      this.#dispatch(
        new QuicErrorEvent('error', { error: new Error(`QUIC UDP sendto failed: ${sent}`) }),
      );
    } else {
      this[quicEndpointInternals.recordDatagramSent](n);
      this.#stats.versionNegotiationSent++;
    }
  }
  #writeRetry(
    listener: QuicListener,
    transport: QuicDatagramTransport,
    remoteAddress: QuicAddress,
    hd: ArrayBuffer,
    maxPacketLength: number,
  ): void {
    const clientScid = cidFromPacketHeader(hd, PKT_HD_SCID);
    const originalDcid = cidFromPacketHeader(hd, PKT_HD_DCID);
    this.#writeRetryFromParts(
      listener,
      transport,
      remoteAddress,
      readU32(hd, PKT_HD_VERSION),
      clientScid,
      originalDcid,
      maxPacketLength,
    );
  }
  #writeRetryFromParts(
    listener: QuicListener,
    transport: QuicDatagramTransport,
    remoteAddress: QuicAddress,
    version: number,
    clientScid: ArrayBuffer,
    originalDcid: ArrayBuffer,
    maxPacketLength: number,
  ): void {
    if (!this.#retryBucket.consume()) {
      this.#stats.retryRateLimited++;
      return;
    }
    const retryScid = randomCid(listener.options.connection.cidLength);
    const remote = encodeAddr(remoteAddress);
    const token = new Uint8Array(NGTCP2_CRYPTO_MAX_RETRY_TOKENLEN2);
    const tokenLen = Number(
      cryptoSym!.ngtcp2_crypto_generate_retry_token2(
        token,
        listener.retryTokenSecret,
        listener.retryTokenSecret.byteLength,
        version,
        Pointer.of(remote.buf),
        remote.len,
        Pointer.of(retryScid),
        Pointer.of(originalDcid),
        now(this.#runtime),
      ),
    );
    if (tokenLen <= 0) return;
    const out = new Uint8Array(
      Math.min(
        NGTCP2_MAX_UDP_PAYLOAD_SIZE,
        Math.max(NGTCP2_MAX_UDP_PAYLOAD_SIZE, maxPacketLength * 3),
      ),
    );
    const n = Number(
      cryptoSym!.ngtcp2_crypto_write_retry(
        out,
        out.byteLength,
        version,
        Pointer.of(clientScid),
        Pointer.of(retryScid),
        Pointer.of(originalDcid),
        token.subarray(0, tokenLen),
        tokenLen,
      ),
    );
    if (n <= 0) return;
    const sent = transport.sendNow(out.slice(0, n), remoteAddress);
    if (sent < 0 && sent !== EAGAIN) {
      this.#dispatch(
        new QuicErrorEvent('error', { error: new Error(`QUIC UDP sendto failed: ${sent}`) }),
      );
    } else {
      this[quicEndpointInternals.recordDatagramSent](n);
      this.#stats.retrySent++;
    }
  }
  #validateRetryToken(
    listener: QuicListener,
    remoteAddress: QuicAddress,
    hd: ArrayBuffer,
  ): {
    originalDcid: ArrayBuffer;
    retryScid: ArrayBuffer;
    token: Uint8Array;
    tokenType: number;
  } | null {
    const tokenLen = Number(readU64(hd, PKT_HD_TOKENLEN));
    if (tokenLen === 0) return null;
    const token = copyFromPtr(ptrField(hd, PKT_HD_TOKEN), tokenLen);
    if (token[0] !== NGTCP2_CRYPTO_TOKEN_MAGIC_RETRY2) return null;
    const originalDcid = new ArrayBuffer(NGTCP2_CID_SIZE);
    const retryScid = cidFromPacketHeader(hd, PKT_HD_DCID);
    const remote = encodeAddr(remoteAddress);
    const rc = cryptoSym!.ngtcp2_crypto_verify_retry_token2(
      Pointer.of(originalDcid),
      token,
      token.byteLength,
      listener.retryTokenSecret,
      listener.retryTokenSecret.byteLength,
      readU32(hd, PKT_HD_VERSION),
      Pointer.of(remote.buf),
      remote.len,
      Pointer.of(retryScid),
      listener.options.transport.retryTokenTimeout,
      now(this.#runtime),
    ) as number;
    if (rc !== 0) {
      this.#stats.retryTokenRejected++;
      return null;
    }
    return {
      originalDcid,
      retryScid,
      token,
      tokenType: NGTCP2_TOKEN_TYPE_RETRY,
    };
  }
  #validateAddressToken(
    listener: QuicListener,
    remoteAddress: QuicAddress,
    hd: ArrayBuffer,
  ): {
    token: Uint8Array;
    tokenType: number;
  } | null {
    const tokenLen = Number(readU64(hd, PKT_HD_TOKENLEN));
    if (tokenLen === 0) return null;
    const token = copyFromPtr(ptrField(hd, PKT_HD_TOKEN), tokenLen);
    if (
      !verifyRegularToken(
        listener.retryTokenSecret,
        remoteAddress,
        token,
        this.#runtime,
        listener.options.transport.addressTokenTimeout,
      )
    ) {
      this.#stats.addressTokenRejected++;
      return null;
    }
    return {
      token,
      tokenType: NGTCP2_TOKEN_TYPE_NEW_TOKEN,
    };
  }
  #acceptInitial(
    listener: QuicListener,
    transport: QuicDatagramTransport,
    localAddress: QuicAddress,
    remoteAddress: QuicAddress,
    packet: Uint8Array,
    decoded: ArrayBuffer,
    packetEcn?: number,
    pathMetadata?: QuicDatagramPathMetadata,
  ): void {
    const parsedInitial = parseInitialTokenHeader(packet);
    if (
      parsedInitial !== null &&
      parsedInitial.token.byteLength > 0 &&
      !isRetryToken(parsedInitial.token)
    ) {
      const parsedHd = packetHeaderFromParsedInitial(parsedInitial);
      const addressInfo = this.#addressValidation.peek(remoteAddress);
      const remoteAddressValidated = addressInfo?.validated === true;
      const retry =
        parsedInitial.token.byteLength <= 64
          ? null
          : this.#validateRetryToken(listener, remoteAddress, parsedHd);
      const addressTokenAccepted = verifyRegularToken(
        listener.retryTokenSecret,
        remoteAddress,
        parsedInitial.token,
        this.#runtime,
        listener.options.transport.addressTokenTimeout,
      );
      if (
        !remoteAddressValidated &&
        retry === null &&
        !addressTokenAccepted &&
        listener.options.retry.enabled
      ) {
        this.#stats.addressTokenRejected++;
        this.#writeRetryFromParts(
          listener,
          transport,
          remoteAddress,
          parsedInitial.version,
          parsedInitial.scid,
          parsedInitial.dcid,
          packet.byteLength,
        );
        this.#recordProcessedPacket();
        return;
      }
    }
    const hd = new ArrayBuffer(NGTCP2_PKT_HD_SIZE);
    const decodedLen = Number(
      ngtcp2Sym!.ngtcp2_pkt_decode_hd_long(Pointer.of(hd), packet, packet.byteLength),
    );
    if (decodedLen > 0 && Number(readU64(hd, PKT_HD_TOKENLEN)) > 0) {
      const addressInfo = this.#addressValidation.peek(remoteAddress);
      const remoteAddressValidated = addressInfo?.validated === true;
      const retry = this.#validateRetryToken(listener, remoteAddress, hd);
      if (
        retry === null &&
        isRetryToken(copyFromPtr(ptrField(hd, PKT_HD_TOKEN), Number(readU64(hd, PKT_HD_TOKENLEN))))
      ) {
        this.#writeImmediateConnectionCloseFromInitial(transport, remoteAddress, packet);
        this.#recordProcessedPacket();
        return;
      }
      const addressToken =
        retry === null ? this.#validateAddressToken(listener, remoteAddress, hd) : null;
      if (
        !remoteAddressValidated &&
        retry === null &&
        addressToken === null &&
        listener.options.retry.enabled
      ) {
        this.#writeRetry(listener, transport, remoteAddress, hd, packet.byteLength);
        this.#recordProcessedPacket();
        return;
      }
    }
    const acceptRc = ngtcp2Sym!.ngtcp2_accept(Pointer.of(hd), packet, packet.byteLength) as number;
    if (acceptRc !== 0) {
      if (
        decodedLen > 0 &&
        listener.options.retry.enabled &&
        Number(readU64(hd, PKT_HD_TOKENLEN)) > 0
      ) {
        this.#writeRetry(listener, transport, remoteAddress, hd, packet.byteLength);
        this.#recordProcessedPacket();
      }
      return;
    }
    const clientScid = cidFromPacketHeader(hd, PKT_HD_SCID);
    const tokenLen = Number(readU64(hd, PKT_HD_TOKENLEN));
    const addressInfo = this.#addressValidation.peek(remoteAddress);
    const remoteAddressValidated = addressInfo?.validated === true;
    const retry = this.#validateRetryToken(listener, remoteAddress, hd);
    if (
      retry === null &&
      tokenLen > 0 &&
      isRetryToken(copyFromPtr(ptrField(hd, PKT_HD_TOKEN), tokenLen))
    ) {
      this.#writeImmediateConnectionCloseFromInitial(transport, remoteAddress, packet);
      this.#recordProcessedPacket();
      return;
    }
    const addressToken =
      retry === null ? this.#validateAddressToken(listener, remoteAddress, hd) : null;
    if (retry !== null || addressToken !== null) {
      this.#addressValidation.markValidated(remoteAddress);
      if (retry !== null) this.#stats.retryTokenAccepted++;
      else this.#stats.addressTokenAccepted++;
    }
    if (!remoteAddressValidated && retry === null && addressToken === null) {
      if (listener.options.retry.enabled) {
        this.#writeRetry(listener, transport, remoteAddress, hd, packet.byteLength);
        this.#recordProcessedPacket();
        return;
      }
      if (tokenLen > 0) return;
    }
    const sessionInfo = this.#addressValidation.upsert(remoteAddress);
    if (!sessionInfo.sessionCreationBucket.consume()) {
      this.#stats.sessionCreationRateLimited++;
      return;
    }
    const originalDcid = retry?.originalDcid ?? cidFromPacketHeader(hd, PKT_HD_DCID);
    const serverScid = randomCid(listener.options.connection.cidLength);
    const version = readU32(hd, PKT_HD_VERSION) || selectWireVersion(listener.options.versions);
    const earlyDataMax = listener.options.earlyData === false ? 0 : 4294967295;
    const tls = listener[quicListenerInternals.ctx].newServerSession(
      listener.alpnProtocols,
      earlyDataMax,
    );
    const connection = new (quicConnectionClass())(
      'server',
      this,
      listener,
      localAddress,
      remoteAddress,
      listener.alpnProtocols,
      transport,
      null,
      tls,
      originalDcid,
      listener.options,
    );
    connection[quicConnectionInternals.initServer](
      clientScid,
      serverScid,
      version,
      retry?.retryScid ?? null,
      retry?.token ?? addressToken?.token ?? null,
      retry?.tokenType ?? addressToken?.tokenType ?? NGTCP2_TOKEN_TYPE_UNKNOWN,
    );
    this[quicEndpointInternals.track](connection);
    const rc = connection[quicConnectionInternals.receivePacket](
      packet,
      remoteAddress,
      localAddress,
      transport,
      packetEcn,
      pathMetadata,
    );
    if (rc === NGTCP2_ERR_RETRY) {
      this.#writeRetry(listener, transport, remoteAddress, hd, packet.byteLength);
    }
    if (connection[quicConnectionInternals.isClosedForInternalUse]() && rc !== NGTCP2_ERR_RETRY) {
      this.#rememberRejectedInitialCid(cidKey(cidBytes(originalDcid)));
    }
  }
}
