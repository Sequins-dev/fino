/**
 * internal:net/quic/options — QUIC option normalizers, defaults, snapshots,
 * address/version helpers, and datagram payload codecs.
 *
 * @internal
 */
import { decodeBase64, decodeHex } from 'fino:bytes';
import { quicVarintLength as cursorQuicVarintLength } from 'fino:bytes/cursor';
import { encodeUtf8 } from '../../encoding.ts';
import {
  NGTCP2_DEFAULT_MAX_RECV_UDP_PAYLOAD_SIZE,
  NGTCP2_MAX_CIDLEN,
  NGTCP2_MAX_UDP_PAYLOAD_SIZE,
  NGTCP2_PROTO_VER_V1,
  NGTCP2_PROTO_VER_V2,
  sym as ngtcp2Sym,
} from './ngtcp2/bindings.ts';
import {
  ACTIVE_CONNECTION_ID_LIMIT,
  ADDRESS_VALIDATION_TIMEOUT,
  DEFAULT_ADDRESS_LRU_SIZE,
  DEFAULT_CONNECTION_MAX_PAYLOAD_SIZE,
  DEFAULT_DRAINING_PERIOD_MULTIPLIER,
  DEFAULT_IMMEDIATE_CLOSE_BURST,
  DEFAULT_IMMEDIATE_CLOSE_RATE,
  DEFAULT_MAX_CONNECTIONS,
  DEFAULT_MAX_CONNECTIONS_PER_REMOTE_ADDRESS,
  DEFAULT_MAX_DATAGRAM_SEND_ATTEMPTS,
  DEFAULT_MAX_PENDING_DATAGRAMS,
  DEFAULT_MAX_PENDING_STREAM_OPENS,
  DEFAULT_RETRY_BURST,
  DEFAULT_RETRY_RATE,
  DEFAULT_SESSION_CREATION_BURST,
  DEFAULT_SESSION_CREATION_RATE,
  DEFAULT_STATELESS_RESET_BURST,
  DEFAULT_STATELESS_RESET_RATE,
  DEFAULT_STREAM_IDLE_TIMEOUT,
  DEFAULT_VERSION_NEGOTIATION_BURST,
  DEFAULT_VERSION_NEGOTIATION_RATE,
  HANDSHAKE_TIMEOUT,
  INITIAL_MAX_DATA,
  INITIAL_MAX_STREAM_DATA,
  INITIAL_MAX_STREAMS_BIDI,
  INITIAL_MAX_STREAMS_UNI,
  MAX_IDLE_TIMEOUT,
  MAX_RECEIVE_WINDOW,
  MAX_REGULAR_TOKEN_TIMEOUT,
  MAX_RETRY_TOKEN_TIMEOUT,
  MIN_TOKEN_TIMEOUT,
  NGTCP2_MILLISECONDS,
  QUIC_TLS_CIPHER_SUITES,
  REGULAR_TOKEN_TIMEOUT,
  RETRY_TOKEN_TIMEOUT,
  type QuicAddress,
  type QuicCloseOptions,
  type QuicConnectOptions,
  type QuicConnectionOptions,
  type QuicDatagramBytes,
  type QuicDatagramEncoding,
  type QuicDatagramOptions,
  type QuicDatagramSource,
  type QuicEndpointOptions,
  type QuicKeylogOptions,
  type QuicListenOptions,
  type QuicMigrationOptions,
  type QuicPreferredAddressOptions,
  type QuicQlogOptions,
  type QuicRateLimitOptions,
  type QuicResolvedConnectionOptions,
  type QuicResolvedRateLimitOptions,
  type QuicResolvedTransportOptions,
  type QuicRetryOptions,
  type QuicSocketOptions,
  type QuicTlsCipherSuite,
  type QuicTransportOptions,
  type QuicVersion,
  type ResolvedConnectionOptions,
  type ResolvedDatagramOptions,
  type ResolvedMigrationOptions,
  type ResolvedPreferredAddressOptions,
  type ResolvedQuicOptions,
  type ResolvedRateLimitOptions,
  type ResolvedRetryOptions,
  type ResolvedTransportOptions,
} from './types.ts';

export function normalizeCloseOptions(options: QuicCloseOptions = {}): Required<QuicCloseOptions> {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('QUIC close options must be an object');
  }
  const errorCode = options.errorCode ?? 0;
  if (!Number.isFinite(errorCode) || errorCode < 0)
    throw new RangeError('QUIC close errorCode must be a non-negative finite number');
  const type = options.type ?? 'application';
  if (type !== 'application' && type !== 'transport') {
    throw new TypeError('QUIC close type must be "application" or "transport"');
  }
  return {
    errorCode: Math.floor(errorCode),
    type,
    reason: options.reason ?? '',
  };
}
/**
 * Aggregate counters for one `QuicEndpoint`, read from `QuicEndpoint.stats`.
 *
 * Each read returns a frozen snapshot. Alongside packet/byte totals it records
 * how the endpoint's server-side defenses behaved: how many packets were
 * dropped by source-address filtering, rejected while busy or over the
 * connection limit, and how the Retry, Version Negotiation, stateless-reset,
 * immediate-close, and session-creation rate limiters fired. `destroyedAt` is
 * `null` until the endpoint is closed. The `active*` fields are live gauges;
 * the rest are monotonic counters.
 */
export function normalizeSocketOptionInteger(
  input: number | undefined,
  min: number,
  max: number,
  name: string,
): number | undefined {
  if (input === undefined) return undefined;
  if (!Number.isInteger(input) || input < min || input > max) {
    throw new TypeError(`QUIC socket ${name} must be an integer between ${min} and ${max}`);
  }
  return input;
}
export function normalizeSocketOptions(input: QuicSocketOptions | undefined): QuicSocketOptions {
  if (input === undefined) return {};
  const out: QuicSocketOptions = {};
  if (input.ipv6Only !== undefined) out.ipv6Only = input.ipv6Only === true;
  if (input.reusePort !== undefined) out.reusePort = input.reusePort === true;
  if (input.receiveBufferSize !== undefined) {
    const val = normalizeSocketOptionInteger(
      input.receiveBufferSize,
      1,
      2147483647,
      'receiveBufferSize',
    );
    if (val !== undefined) out.receiveBufferSize = val;
  }
  if (input.sendBufferSize !== undefined) {
    const val = normalizeSocketOptionInteger(input.sendBufferSize, 1, 2147483647, 'sendBufferSize');
    if (val !== undefined) out.sendBufferSize = val;
  }
  if (input.ttl !== undefined) {
    const val = normalizeSocketOptionInteger(input.ttl, 0, 255, 'ttl');
    if (val !== undefined) out.ttl = val;
  }
  return out;
}
export function normalizeAddress(address?: QuicAddress): QuicAddress {
  const addr = address ?? {
    family: 'ipv4',
    ip: '127.0.0.1',
    port: 0,
  };
  if (addr.family !== 'ipv4' && addr.family !== 'ipv6') {
    throw new TypeError('QUIC only supports IPv4 and IPv6 UDP addresses');
  }
  return {
    family: addr.family,
    ip: addr.ip,
    port: addr.port,
  };
}
export function addressKey(address: QuicAddress): string {
  return `${address.family}:${address.ip}:${address.port}`;
}
export function sameAddress(a: QuicAddress, b: QuicAddress): boolean {
  return a.family === b.family && a.ip === b.ip && a.port === b.port;
}
export function decodeHexDatagram(input: string): Uint8Array {
  const text = input.trim();
  if (text.length % 2 !== 0) throw new TypeError('QUIC DATAGRAM hex data must have an even length');
  if (!/^[0-9a-fA-F]*$/.test(text))
    throw new TypeError('QUIC DATAGRAM hex data contains invalid characters');
  return decodeHex(text);
}
export function decodeBase64Datagram(input: string): Uint8Array {
  try {
    return decodeBase64(input);
  } catch {
    throw new TypeError('QUIC DATAGRAM base64 data is not valid base64');
  }
}
export function normalizeDatagramSource(
  data: QuicDatagramBytes,
  encoding: QuicDatagramEncoding,
): Uint8Array {
  if (typeof data === 'string') {
    if (encoding === 'utf8') return encodeUtf8(data);
    if (encoding === 'hex') return decodeHexDatagram(data);
    if (encoding === 'base64') return decodeBase64Datagram(data);
    throw new TypeError(`Unsupported QUIC DATAGRAM string encoding: ${encoding}`);
  }
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError('QUIC DATAGRAM data must be a string, ArrayBuffer, or ArrayBufferView');
}
export function normalizeVersions(
  input: QuicVersion[] | undefined,
  base?: ResolvedQuicOptions,
): QuicVersion[] {
  const versions = input?.slice() ?? base?.versions.slice() ?? ['v2', 'v1'];
  if (versions.length === 0) throw new TypeError('QUIC versions must include at least one version');
  for (const version of versions) {
    if (version !== 'v1' && version !== 'v2')
      throw new TypeError(`Unsupported QUIC version option: ${version}`);
  }
  return versions;
}
export function normalizeTlsCipherSuites(
  input: QuicTlsCipherSuite[] | undefined,
  base?: ResolvedQuicOptions,
): QuicTlsCipherSuite[] | null {
  if (input === undefined) return base?.tlsCipherSuites?.slice() ?? null;
  if (input.length === 0) throw new TypeError('QUIC TLS cipher suite list must not be empty');
  for (const suite of input) {
    if (!QUIC_TLS_CIPHER_SUITES.has(suite))
      throw new TypeError(`Unsupported QUIC TLS cipher suite: ${suite}`);
  }
  return input.slice();
}
export function normalizeTlsGroups(
  input: string[] | undefined,
  base?: ResolvedQuicOptions,
): string[] | null {
  if (input === undefined) return base?.tlsGroups?.slice() ?? null;
  if (input.length === 0) throw new TypeError('QUIC TLS group list must not be empty');
  for (const group of input) {
    if (typeof group !== 'string' || group.length === 0)
      throw new TypeError('QUIC TLS groups must be non-empty strings');
  }
  return input.slice();
}
export function normalizeRetry(
  input: QuicRetryOptions | undefined,
  base?: ResolvedQuicOptions,
): ResolvedRetryOptions {
  if (input === undefined) return base?.retry ?? { enabled: true };
  if (input === false) return { enabled: false };
  if (input.enabled !== true) return { enabled: false };
  if (input.tokenSecret !== undefined && !(input.tokenSecret instanceof Uint8Array)) {
    throw new TypeError('QUIC Retry tokenSecret must be a Uint8Array');
  }
  return input.tokenSecret === undefined
    ? { enabled: true }
    : {
        enabled: true,
        tokenSecret: input.tokenSecret.slice(),
      };
}
export function normalizeDatagrams(
  input: QuicDatagramOptions | undefined,
  base?: ResolvedQuicOptions,
): ResolvedDatagramOptions {
  if (input === undefined) {
    return (
      base?.datagrams ?? {
        enabled: true,
        maxFrameSize: NGTCP2_MAX_UDP_PAYLOAD_SIZE,
        maxPending: DEFAULT_MAX_PENDING_DATAGRAMS,
        dropPolicy: 'drop-oldest',
        maxSendAttempts: DEFAULT_MAX_DATAGRAM_SEND_ATTEMPTS,
      }
    );
  }
  if (input.enabled === false) {
    return {
      enabled: false,
      maxFrameSize: 0,
      maxPending: 0,
      dropPolicy: 'drop-oldest',
      maxSendAttempts: DEFAULT_MAX_DATAGRAM_SEND_ATTEMPTS,
    };
  }
  const maxFrameSize =
    input.maxFrameSize ?? base?.datagrams.maxFrameSize ?? NGTCP2_MAX_UDP_PAYLOAD_SIZE;
  if (!Number.isInteger(maxFrameSize) || maxFrameSize <= 0) {
    throw new TypeError('QUIC DATAGRAM maxFrameSize must be a positive integer');
  }
  if (maxFrameSize > NGTCP2_MAX_UDP_PAYLOAD_SIZE) {
    throw new RangeError(`QUIC DATAGRAM maxFrameSize must be <= ${NGTCP2_MAX_UDP_PAYLOAD_SIZE}`);
  }
  const maxPending =
    input.maxPending ?? base?.datagrams.maxPending ?? DEFAULT_MAX_PENDING_DATAGRAMS;
  if (!Number.isInteger(maxPending) || maxPending < 0 || maxPending > 65535) {
    throw new TypeError('QUIC DATAGRAM maxPending must be an integer between 0 and 65535');
  }
  const dropPolicy = input.dropPolicy ?? base?.datagrams.dropPolicy ?? 'drop-oldest';
  if (dropPolicy !== 'drop-oldest' && dropPolicy !== 'drop-newest') {
    throw new TypeError('QUIC DATAGRAM dropPolicy must be "drop-oldest" or "drop-newest"');
  }
  const maxSendAttempts =
    input.maxSendAttempts ?? base?.datagrams.maxSendAttempts ?? DEFAULT_MAX_DATAGRAM_SEND_ATTEMPTS;
  if (!Number.isInteger(maxSendAttempts) || maxSendAttempts < 1 || maxSendAttempts > 255) {
    throw new TypeError('QUIC DATAGRAM maxSendAttempts must be an integer between 1 and 255');
  }
  return {
    enabled: true,
    maxFrameSize,
    maxPending,
    dropPolicy,
    maxSendAttempts,
  };
}
/**
 * Bytes a QUIC varint of `value` occupies: 1, 2, 4, or 8.
 *
 * Delegates to `fino:bytes/cursor`'s `quicVarintLength` for in-range values
 * while clamping peer-supplied transport parameters converted with `Number()`
 * (which can round past `2^62 - 1`) to the eight-byte form without throwing.
 */
export function quicVarintLength(value: number): 1 | 2 | 4 | 8 {
  if (value >= 0x40000000) return 8;
  return cursorQuicVarintLength(value <= 0 ? 0 : Math.trunc(value));
}
export function maxDatagramPayload(maxFrameSize: number): number {
  // A DATAGRAM frame is one type byte, a varint length, then the payload
  // (RFC 9221 §4). Take the first length width whose payload still fits it.
  if (!(maxFrameSize >= 2)) return 0;
  for (const width of [1, 2, 4, 8] as const) {
    const payload = maxFrameSize - 1 - width;
    if (payload < 0) return 0;
    if (quicVarintLength(payload) <= width) return payload;
  }
  return 0;
}
export function normalizePreferredAddress(
  input: QuicPreferredAddressOptions | undefined,
): ResolvedPreferredAddressOptions | undefined {
  if (input === undefined) return undefined;
  if ('family' in input) {
    const address = normalizeAddress(input);
    return address.family === 'ipv4' ? { ipv4: address } : { ipv6: address };
  }
  const preferred: ResolvedPreferredAddressOptions = {};
  if (input.ipv4 !== undefined) {
    const address = normalizeAddress(input.ipv4);
    if (address.family !== 'ipv4')
      throw new TypeError('QUIC preferredAddress.ipv4 must be an IPv4 address');
    preferred.ipv4 = address;
  }
  if (input.ipv6 !== undefined) {
    const address = normalizeAddress(input.ipv6);
    if (address.family !== 'ipv6')
      throw new TypeError('QUIC preferredAddress.ipv6 must be an IPv6 address');
    preferred.ipv6 = address;
  }
  return preferred.ipv4 === undefined && preferred.ipv6 === undefined ? undefined : preferred;
}
export function normalizeMigration(
  input: QuicMigrationOptions | undefined,
  base?: ResolvedQuicOptions,
): ResolvedMigrationOptions {
  if (input === undefined)
    return (
      base?.migration ?? {
        enabled: false,
        usePreferredAddress: false,
      }
    );
  const preferredAddress =
    normalizePreferredAddress(input.preferredAddress) ?? base?.migration.preferredAddress;
  return {
    enabled: input.enabled === true,
    usePreferredAddress: input.usePreferredAddress === true,
    ...(preferredAddress === undefined ? {} : { preferredAddress }),
  };
}
export function normalizeQlog(
  input: QuicQlogOptions | undefined,
  base?: ResolvedQuicOptions,
): QuicQlogOptions {
  if (input === undefined) return base?.qlog ?? false;
  if (input === false) return false;
  if ('events' in input) {
    throw new TypeError('QUIC qlog does not support event filtering; omit qlog.events');
  }
  return {
    ...(input.path === undefined ? {} : { path: String(input.path) }),
  };
}
export function normalizeKeylog(
  input: QuicKeylogOptions | undefined,
  base?: ResolvedQuicOptions,
): QuicKeylogOptions {
  if (input === undefined) return base?.keylog ?? false;
  if (input === false) return false;
  const path = String(input.path ?? '');
  if (path.length === 0) throw new TypeError('QUIC keylog path must be a non-empty string');
  return { path };
}
export function normalizeRateLimit(
  input: QuicRateLimitOptions | undefined,
  base: ResolvedRateLimitOptions | undefined,
  defaults: ResolvedRateLimitOptions,
  name: string,
): ResolvedRateLimitOptions {
  if (input === undefined) return base ?? defaults;
  if (input === false)
    return {
      rate: 0,
      burst: 0,
    };
  const rate = input.rate ?? base?.rate ?? defaults.rate;
  const burst = input.burst ?? base?.burst ?? defaults.burst;
  if (!Number.isFinite(rate) || rate < 0)
    throw new TypeError(`QUIC ${name} rate must be a non-negative number`);
  if (!Number.isInteger(burst) || burst < 0)
    throw new TypeError(`QUIC ${name} burst must be a non-negative integer`);
  return {
    rate,
    burst,
  };
}
export function normalizeLimit(
  input: number | undefined,
  base: number | undefined,
  defaults: number,
  name: string,
): number {
  const value = input ?? base ?? defaults;
  if (value !== Number.POSITIVE_INFINITY && (!Number.isInteger(value) || value < 0)) {
    throw new TypeError(`QUIC ${name} must be a non-negative integer`);
  }
  return value;
}
export function normalizeTimeoutMs(
  input: number | undefined,
  base: bigint | undefined,
  defaults: bigint,
  min: bigint,
  max: bigint,
  name: string,
): bigint {
  if (input === undefined) return clampBigint(base ?? defaults, min, max);
  if (!Number.isFinite(input) || input < 0)
    throw new TypeError(`QUIC ${name} must be a non-negative number of milliseconds`);
  return clampBigint(BigInt(Math.floor(input * 1e6)), min, max);
}
export function normalizeDurationMs(
  input: number | undefined,
  base: bigint | undefined,
  defaults: bigint,
  name: string,
): bigint {
  if (input === undefined) return base ?? defaults;
  if (!Number.isFinite(input) || input < 0)
    throw new TypeError(`QUIC ${name} must be a non-negative number of milliseconds`);
  return BigInt(Math.floor(input * 1e6));
}
export function normalizeInteger(
  input: number | undefined,
  base: number | undefined,
  defaults: number,
  min: number,
  max: number,
  name: string,
): number {
  const value = input ?? base ?? defaults;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TypeError(`QUIC ${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}
export function normalizeClampedInteger(
  input: number | undefined,
  base: number | undefined,
  defaults: number,
  min: number,
  max: number,
  name: string,
): number {
  const value = input ?? base ?? defaults;
  if (!Number.isInteger(value)) {
    throw new TypeError(`QUIC ${name} must be an integer`);
  }
  if (value < min) return min;
  if (value > max) return max;
  return value;
}
export function normalizeTransportVarint(
  input: number | undefined,
  base: bigint | undefined,
  defaults: bigint,
  name: string,
): bigint {
  if (input === undefined) return base ?? defaults;
  if (!Number.isInteger(input) || input < 0)
    throw new TypeError(`QUIC ${name} must be a non-negative integer`);
  return BigInt(input);
}
export function normalizeConnection(
  input: QuicConnectionOptions | undefined,
  base?: ResolvedQuicOptions,
): ResolvedConnectionOptions {
  const baseConnection = base?.connection;
  const maxPayloadSize = normalizeInteger(
    input?.maxPayloadSize,
    baseConnection?.maxPayloadSize,
    DEFAULT_CONNECTION_MAX_PAYLOAD_SIZE,
    DEFAULT_CONNECTION_MAX_PAYLOAD_SIZE,
    65527,
    'maxPayloadSize',
  );
  const congestionControl =
    input?.congestionControl ?? baseConnection?.congestionControl ?? 'cubic';
  if (
    congestionControl !== 'cubic' &&
    congestionControl !== 'reno' &&
    congestionControl !== 'bbr'
  ) {
    throw new TypeError('QUIC congestionControl must be "cubic", "reno", or "bbr"');
  }
  return {
    handshakeTimeout: normalizeDurationMs(
      input?.handshakeTimeoutMs,
      baseConnection?.handshakeTimeout,
      HANDSHAKE_TIMEOUT,
      'handshakeTimeoutMs',
    ),
    initialRtt: normalizeDurationMs(
      input?.initialRttMs,
      baseConnection?.initialRtt,
      0n,
      'initialRttMs',
    ),
    keepAliveTimeout: normalizeDurationMs(
      input?.keepAliveTimeoutMs,
      baseConnection?.keepAliveTimeout,
      0n,
      'keepAliveTimeoutMs',
    ),
    maxPayloadSize,
    maxWindow: BigInt(
      normalizeLimit(
        input?.maxWindow,
        baseConnection === undefined ? undefined : Number(baseConnection.maxWindow),
        0,
        'maxWindow',
      ),
    ),
    maxStreamWindow: BigInt(
      normalizeLimit(
        input?.maxStreamWindow,
        baseConnection === undefined ? undefined : Number(baseConnection.maxStreamWindow),
        0,
        'maxStreamWindow',
      ),
    ),
    unacknowledgedPacketThreshold: BigInt(
      normalizeLimit(
        input?.unacknowledgedPacketThreshold,
        baseConnection === undefined
          ? undefined
          : Number(baseConnection.unacknowledgedPacketThreshold),
        0,
        'unacknowledgedPacketThreshold',
      ),
    ),
    congestionControl,
    drainingPeriodMultiplier: normalizeInteger(
      input?.drainingPeriodMultiplier,
      baseConnection?.drainingPeriodMultiplier,
      DEFAULT_DRAINING_PERIOD_MULTIPLIER,
      DEFAULT_DRAINING_PERIOD_MULTIPLIER,
      255,
      'drainingPeriodMultiplier',
    ),
    streamIdleTimeout: normalizeDurationMs(
      input?.streamIdleTimeoutMs,
      baseConnection?.streamIdleTimeout,
      DEFAULT_STREAM_IDLE_TIMEOUT,
      'streamIdleTimeoutMs',
    ),
    maxPendingStreamOpens: normalizeInteger(
      input?.maxPendingStreamOpens,
      baseConnection?.maxPendingStreamOpens,
      DEFAULT_MAX_PENDING_STREAM_OPENS,
      0,
      65535,
      'maxPendingStreamOpens',
    ),
    maxIdleTimeout: normalizeDurationMs(
      input?.maxIdleTimeoutMs,
      baseConnection?.maxIdleTimeout,
      MAX_IDLE_TIMEOUT,
      'maxIdleTimeoutMs',
    ),
    initialMaxData: normalizeTransportVarint(
      input?.initialMaxData,
      baseConnection?.initialMaxData,
      INITIAL_MAX_DATA,
      'initialMaxData',
    ),
    initialMaxStreamDataBidiLocal: normalizeTransportVarint(
      input?.initialMaxStreamDataBidiLocal,
      baseConnection?.initialMaxStreamDataBidiLocal,
      INITIAL_MAX_STREAM_DATA,
      'initialMaxStreamDataBidiLocal',
    ),
    initialMaxStreamDataBidiRemote: normalizeTransportVarint(
      input?.initialMaxStreamDataBidiRemote,
      baseConnection?.initialMaxStreamDataBidiRemote,
      INITIAL_MAX_STREAM_DATA,
      'initialMaxStreamDataBidiRemote',
    ),
    initialMaxStreamDataUni: normalizeTransportVarint(
      input?.initialMaxStreamDataUni,
      baseConnection?.initialMaxStreamDataUni,
      INITIAL_MAX_STREAM_DATA,
      'initialMaxStreamDataUni',
    ),
    initialMaxStreamsBidi: normalizeTransportVarint(
      input?.initialMaxStreamsBidi,
      baseConnection?.initialMaxStreamsBidi,
      INITIAL_MAX_STREAMS_BIDI,
      'initialMaxStreamsBidi',
    ),
    initialMaxStreamsUni: normalizeTransportVarint(
      input?.initialMaxStreamsUni,
      baseConnection?.initialMaxStreamsUni,
      INITIAL_MAX_STREAMS_UNI,
      'initialMaxStreamsUni',
    ),
    activeConnectionIdLimit: BigInt(
      normalizeClampedInteger(
        input?.activeConnectionIdLimit,
        baseConnection === undefined ? undefined : Number(baseConnection.activeConnectionIdLimit),
        Number(ACTIVE_CONNECTION_ID_LIMIT),
        2,
        8,
        'activeConnectionIdLimit',
      ),
    ),
    maxAckDelay: normalizeDurationMs(
      input?.maxAckDelayMs,
      baseConnection?.maxAckDelay,
      25n * NGTCP2_MILLISECONDS,
      'maxAckDelayMs',
    ),
    ackDelayExponent: BigInt(
      normalizeInteger(
        input?.ackDelayExponent,
        baseConnection === undefined ? undefined : Number(baseConnection.ackDelayExponent),
        3,
        0,
        20,
        'ackDelayExponent',
      ),
    ),
    disableActiveMigration:
      input?.disableActiveMigration ?? baseConnection?.disableActiveMigration ?? false,
    cidLength: normalizeInteger(
      input?.cidLength,
      baseConnection?.cidLength,
      NGTCP2_MAX_CIDLEN,
      8,
      NGTCP2_MAX_CIDLEN,
      'cidLength',
    ),
  };
}
export function clampBigint(value: bigint, min: bigint, max: bigint): bigint {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}
export function nsToMs(value: bigint): number {
  return Number(value / NGTCP2_MILLISECONDS);
}
export function normalizeAddressSet(input: string[] | undefined): Set<string> {
  const out = new Set<string>();
  if (input === undefined) return out;
  for (const entry of input) out.add(String(entry));
  return out;
}
export function normalizeTransport(
  input: QuicTransportOptions | undefined,
  base?: ResolvedQuicOptions,
): ResolvedTransportOptions {
  const baseTransport = base?.transport;
  const addressValidationCacheSize =
    input?.addressValidationCacheSize ??
    baseTransport?.addressValidationCacheSize ??
    DEFAULT_ADDRESS_LRU_SIZE;
  if (!Number.isInteger(addressValidationCacheSize) || addressValidationCacheSize < 1) {
    throw new TypeError('QUIC addressValidationCacheSize must be a positive integer');
  }
  const allow =
    input?.sourceAddress?.allow === undefined
      ? (baseTransport?.sourceAddress.allow ?? null)
      : normalizeAddressSet(input.sourceAddress.allow);
  const deny =
    input?.sourceAddress?.deny === undefined
      ? new Set(baseTransport?.sourceAddress.deny ?? [])
      : normalizeAddressSet(input.sourceAddress.deny);
  return {
    busy: input?.busy ?? baseTransport?.busy ?? false,
    maxConnections: normalizeLimit(
      input?.maxConnections,
      baseTransport?.maxConnections,
      DEFAULT_MAX_CONNECTIONS,
      'maxConnections',
    ),
    maxConnectionsPerRemoteAddress: normalizeLimit(
      input?.maxConnectionsPerRemoteAddress,
      baseTransport?.maxConnectionsPerRemoteAddress,
      DEFAULT_MAX_CONNECTIONS_PER_REMOTE_ADDRESS,
      'maxConnectionsPerRemoteAddress',
    ),
    sourceAddress: {
      allow,
      deny,
    },
    retryTokenTimeout: normalizeTimeoutMs(
      input?.retryTokenTimeoutMs,
      baseTransport?.retryTokenTimeout,
      RETRY_TOKEN_TIMEOUT,
      MIN_TOKEN_TIMEOUT,
      MAX_RETRY_TOKEN_TIMEOUT,
      'retryTokenTimeoutMs',
    ),
    addressTokenTimeout: normalizeTimeoutMs(
      input?.addressTokenTimeoutMs,
      baseTransport?.addressTokenTimeout,
      REGULAR_TOKEN_TIMEOUT,
      MIN_TOKEN_TIMEOUT,
      MAX_REGULAR_TOKEN_TIMEOUT,
      'addressTokenTimeoutMs',
    ),
    addressValidationCacheSize,
    retryRateLimit: normalizeRateLimit(
      input?.retryRateLimit,
      baseTransport?.retryRateLimit,
      {
        rate: DEFAULT_RETRY_RATE,
        burst: DEFAULT_RETRY_BURST,
      },
      'retryRateLimit',
    ),
    versionNegotiationRateLimit: normalizeRateLimit(
      input?.versionNegotiationRateLimit,
      baseTransport?.versionNegotiationRateLimit,
      {
        rate: DEFAULT_VERSION_NEGOTIATION_RATE,
        burst: DEFAULT_VERSION_NEGOTIATION_BURST,
      },
      'versionNegotiationRateLimit',
    ),
    statelessResetRateLimit: normalizeRateLimit(
      input?.statelessResetRateLimit,
      baseTransport?.statelessResetRateLimit,
      {
        rate: DEFAULT_STATELESS_RESET_RATE,
        burst: DEFAULT_STATELESS_RESET_BURST,
      },
      'statelessResetRateLimit',
    ),
    immediateCloseRateLimit: normalizeRateLimit(
      input?.immediateCloseRateLimit,
      baseTransport?.immediateCloseRateLimit,
      {
        rate: DEFAULT_IMMEDIATE_CLOSE_RATE,
        burst: DEFAULT_IMMEDIATE_CLOSE_BURST,
      },
      'immediateCloseRateLimit',
    ),
    sessionCreationRateLimit: normalizeRateLimit(
      input?.sessionCreationRateLimit,
      baseTransport?.sessionCreationRateLimit,
      {
        rate: DEFAULT_SESSION_CREATION_RATE,
        burst: DEFAULT_SESSION_CREATION_BURST,
      },
      'sessionCreationRateLimit',
    ),
    disableStatelessReset:
      input?.disableStatelessReset ?? baseTransport?.disableStatelessReset ?? false,
    ecn: input?.ecn ?? baseTransport?.ecn ?? false,
  };
}
export function resolveQuicOptions(
  options: QuicEndpointOptions | QuicListenOptions | QuicConnectOptions = {},
  base?: ResolvedQuicOptions,
): ResolvedQuicOptions {
  const sessionStore = options.sessionStore ?? base?.sessionStore;
  const earlyData = options.earlyData ?? base?.earlyData ?? false;
  if (earlyData !== false) {
    if (sessionStore === undefined)
      throw new TypeError('QUIC 0-RTT earlyData requires a sessionStore');
    if (earlyData.replaySafe !== true)
      throw new TypeError('QUIC 0-RTT earlyData requires an explicit replay-safe policy');
  }
  return {
    versions: normalizeVersions(options.versions, base),
    tlsCipherSuites: normalizeTlsCipherSuites(options.tlsCipherSuites, base),
    tlsGroups: normalizeTlsGroups(options.tlsGroups, base),
    retry: normalizeRetry(options.retry, base),
    sessionStore,
    earlyData,
    migration: normalizeMigration(options.migration, base),
    datagrams: normalizeDatagrams(options.datagrams, base),
    connection: normalizeConnection(options.connection, base),
    transport: normalizeTransport(options.transport, base),
    qlog: normalizeQlog(options.qlog, base),
    keylog: normalizeKeylog(options.keylog, base),
  };
}
export function freezeRateLimitSnapshot(
  input: ResolvedRateLimitOptions,
): QuicResolvedRateLimitOptions {
  return Object.freeze({
    rate: input.rate,
    burst: input.burst,
  });
}
export function freezeTransportSnapshot(
  input: ResolvedTransportOptions,
): QuicResolvedTransportOptions {
  return Object.freeze({
    busy: input.busy,
    maxConnections: input.maxConnections,
    maxConnectionsPerRemoteAddress: input.maxConnectionsPerRemoteAddress,
    sourceAddress: Object.freeze({
      allow:
        input.sourceAddress.allow === null
          ? null
          : Object.freeze(Array.from(input.sourceAddress.allow)),
      deny: Object.freeze(Array.from(input.sourceAddress.deny)),
    }),
    retryTokenTimeoutMs: nsToMs(input.retryTokenTimeout),
    addressTokenTimeoutMs: nsToMs(input.addressTokenTimeout),
    addressValidationCacheSize: input.addressValidationCacheSize,
    retryRateLimit: freezeRateLimitSnapshot(input.retryRateLimit),
    versionNegotiationRateLimit: freezeRateLimitSnapshot(input.versionNegotiationRateLimit),
    statelessResetRateLimit: freezeRateLimitSnapshot(input.statelessResetRateLimit),
    immediateCloseRateLimit: freezeRateLimitSnapshot(input.immediateCloseRateLimit),
    sessionCreationRateLimit: freezeRateLimitSnapshot(input.sessionCreationRateLimit),
    disableStatelessReset: input.disableStatelessReset,
    ecn: input.ecn,
  });
}
export function freezeConnectionSnapshot(
  input: ResolvedConnectionOptions,
): QuicResolvedConnectionOptions {
  return Object.freeze({
    handshakeTimeoutMs: nsToMs(input.handshakeTimeout),
    initialRttMs: nsToMs(input.initialRtt),
    keepAliveTimeoutMs: nsToMs(input.keepAliveTimeout),
    maxPayloadSize: input.maxPayloadSize,
    maxWindow: Number(input.maxWindow),
    maxStreamWindow: Number(input.maxStreamWindow),
    unacknowledgedPacketThreshold: Number(input.unacknowledgedPacketThreshold),
    congestionControl: input.congestionControl,
    drainingPeriodMultiplier: input.drainingPeriodMultiplier,
    streamIdleTimeoutMs: nsToMs(input.streamIdleTimeout),
    maxPendingStreamOpens: input.maxPendingStreamOpens,
    cidLength: input.cidLength,
  });
}
export function versionToWire(version: QuicVersion): number {
  return version === 'v2' ? NGTCP2_PROTO_VER_V2 : NGTCP2_PROTO_VER_V1;
}
export function wireVersionToName(version: number): QuicVersion {
  return version === NGTCP2_PROTO_VER_V2 ? 'v2' : 'v1';
}
export function selectWireVersion(versions: readonly QuicVersion[]): number {
  for (const version of versions) {
    const wireVersion = versionToWire(version);
    if (ngtcp2Sym!.ngtcp2_is_supported_version(wireVersion) !== 0) return wireVersion;
  }
  throw new Error(
    `Installed ngtcp2 does not support requested QUIC versions: ${versions.join(', ')}`,
  );
}
export function selectClientInitialWireVersion(versions: readonly QuicVersion[]): number {
  if (
    versions.includes('v1') &&
    ngtcp2Sym!.ngtcp2_is_supported_version(NGTCP2_PROTO_VER_V1) !== 0
  ) {
    return NGTCP2_PROTO_VER_V1;
  }
  return selectWireVersion(versions);
}
export function longHeaderVersion(packet: Uint8Array): number | null {
  if (packet.byteLength < 5 || (packet[0]! & 128) === 0) return null;
  return new DataView(packet.buffer, packet.byteOffset, packet.byteLength).getUint32(1, false);
}
export function sessionStoreKey(serverName: string, alpnProtocols: readonly string[]): string {
  return `${serverName}|${alpnProtocols.join(',')}`;
}
