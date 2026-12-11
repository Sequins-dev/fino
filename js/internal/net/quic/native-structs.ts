/**
 * internal:net/quic/native-structs — FFI struct/pointer/path/CID/packet-header
 * marshaling, `NativeQuicPath` and `NativeQuicCid` wrappers, ngtcp2 callback
 * table, runtime transport/stream adapters, and qlog/keylog helpers.
 *
 * @internal
 */
import { encodeHex } from 'fino:bytes';
import { ByteReader } from 'fino:bytes/cursor';
import {
  copyFromPtr,
  ptrAddress,
  ptrField,
  readI64,
  readU32,
  readU64,
  writeAddress,
  writeI64,
  writePtr,
  writePtrIfPresent,
  writeU32,
  writeU64,
  writeU8,
} from 'internal:ffi/marshal';
import { encodeUtf8 } from '../../encoding.ts';
import {
  BytesReader,
  BytesWriter,
  type BytesReadableState,
  type BytesWritableState,
  type ReadResult,
} from '../../stream.ts';
import * as loop from '../../runtime/loop.ts';
import { topic } from '../../../context/topic.ts';
import {
  lib as fileLib,
  cstr as fileCstr,
  O_APPEND,
  O_CREAT,
  O_TRUNC,
  O_WRONLY,
} from '../../file/bindings.ts';
import {
  AF_INET,
  AF_INET6,
  EAGAIN,
  IPPROTO_IP,
  IPPROTO_IPV6,
  IPPROTO_UDP,
  IPV6_UNICAST_HOPS,
  IPV6_RECVTCLASS,
  IPV6_V6ONLY,
  IP_RECVTOS,
  IP_TTL,
  SOL_SOCKET,
  SO_RCVBUF,
  SO_REUSEPORT,
  SO_SNDBUF,
  SOCK_DGRAM,
  bind as socketBind,
  close as socketClose,
  createDatagramRecvBatch,
  decodeAddr,
  encodeAddr,
  getsockname,
  recvmsgEcn,
  recvfrom,
  sendmmsgBatch,
  sendmsgEcn,
  sendto,
  setNonblocking,
  setsockopt,
  socket,
  type DatagramRecvBatch,
} from '../../../net/socket.ts';
import { createDatagramSendBatch, type DatagramSendBatch } from '../raw-socket.ts';
import { randBytes } from '../../openssl/crypto.ts';
import {
  ADDR_ADDR,
  ADDR_ADDRLEN,
  CB_ACK_DATAGRAM,
  CB_ACKED_STREAM_DATA_OFFSET,
  CB_BEGIN_PATH_VALIDATION,
  CB_CLIENT_INITIAL,
  CB_DCID_STATUS,
  CB_DCID_STATUS2,
  CB_DECRYPT,
  CB_DELETE_CRYPTO_AEAD_CTX,
  CB_DELETE_CRYPTO_CIPHER_CTX,
  CB_EARLY_DATA_REJECTED,
  CB_ENCRYPT,
  CB_EXTEND_MAX_LOCAL_STREAMS_BIDI,
  CB_EXTEND_MAX_LOCAL_STREAMS_UNI,
  CB_EXTEND_MAX_STREAM_DATA,
  CB_GET_NEW_CONNECTION_ID,
  CB_GET_NEW_CONNECTION_ID2,
  CB_GET_PATH_CHALLENGE_DATA,
  CB_GET_PATH_CHALLENGE_DATA2,
  CB_HANDSHAKE_COMPLETED,
  CB_HANDSHAKE_CONFIRMED,
  CB_HP_MASK,
  CB_LOST_DATAGRAM,
  CB_PATH_VALIDATION,
  CB_RAND,
  CB_RECV_CLIENT_INITIAL,
  CB_RECV_CRYPTO_DATA,
  CB_RECV_DATAGRAM,
  CB_RECV_NEW_TOKEN,
  CB_RECV_RETRY,
  CB_RECV_RX_KEY,
  CB_RECV_STATELESS_RESET,
  CB_RECV_STATELESS_RESET2,
  CB_RECV_STREAM_DATA,
  CB_RECV_TX_KEY,
  CB_RECV_VERSION_NEGOTIATION,
  CB_REMOVE_CONNECTION_ID,
  CB_SELECT_PREFERRED_ADDR,
  CB_STREAM_CLOSE,
  CB_STREAM_OPEN,
  CB_STREAM_RESET,
  CB_STREAM_STOP_SENDING,
  CB_UPDATE_KEY,
  CB_VERSION_NEGOTIATION,
  CID_DATA,
  CID_DATALEN,
  FfiCallback,
  NGTCP2_CALLBACKS_SIZE,
  NGTCP2_CID_SIZE,
  NGTCP2_CRYPTO_ERROR,
  NGTCP2_DATAGRAM_FLAG_0RTT,
  NGTCP2_DEFAULT_MAX_RECV_UDP_PAYLOAD_SIZE,
  NGTCP2_ECN_MASK,
  NGTCP2_ECN_NOT_ECT,
  NGTCP2_ERR_CALLBACK_FAILURE,
  NGTCP2_MAX_CIDLEN,
  NGTCP2_MAX_UDP_PAYLOAD_SIZE,
  NGTCP2_PATH_SIZE,
  NGTCP2_PATH_VALIDATION_RESULT_ABORTED,
  NGTCP2_PATH_VALIDATION_RESULT_FAILURE,
  NGTCP2_PATH_VALIDATION_RESULT_SUCCESS,
  NGTCP2_PKT_HD_SIZE,
  NGTCP2_PKT_INFO_SIZE,
  NGTCP2_SETTINGS_SIZE,
  NGTCP2_SETTINGS_VERSION,
  NGTCP2_TOKEN_TYPE_UNKNOWN,
  NGTCP2_TRANSPORT_PARAMS_SIZE,
  NGTCP2_TRANSPORT_PARAMS_VERSION,
  PATH_LOCAL,
  PATH_REMOTE,
  PATH_USER_DATA,
  PKT_HD_DCID,
  PKT_HD_SCID,
  PKT_HD_TOKEN,
  PKT_HD_TOKENLEN,
  PKT_HD_VERSION,
  PKT_INFO_ECN,
  Pointer,
  SETTINGS_ACK_THRESH,
  SETTINGS_AVAILABLE_VERSIONS,
  SETTINGS_AVAILABLE_VERSIONSLEN,
  SETTINGS_CC_ALGO,
  SETTINGS_HANDSHAKE_TIMEOUT,
  SETTINGS_INITIAL_RTT,
  SETTINGS_INITIAL_TS,
  SETTINGS_MAX_STREAM_WINDOW,
  SETTINGS_MAX_TX_UDP_PAYLOAD_SIZE,
  SETTINGS_MAX_WINDOW,
  SETTINGS_NO_PMTUD,
  SETTINGS_NO_TX_UDP_PAYLOAD_SIZE_SHAPING,
  SETTINGS_ORIGINAL_VERSION,
  SETTINGS_PREFERRED_VERSIONS,
  SETTINGS_PREFERRED_VERSIONSLEN,
  SETTINGS_QLOG_WRITE,
  SETTINGS_TOKEN,
  SETTINGS_TOKENLEN,
  SETTINGS_TOKEN_TYPE,
  TP_ACK_DELAY_EXPONENT,
  TP_ACTIVE_CONNECTION_ID_LIMIT,
  TP_DISABLE_ACTIVE_MIGRATION,
  TP_INITIAL_MAX_DATA,
  TP_INITIAL_MAX_STREAM_DATA_BIDI_LOCAL,
  TP_INITIAL_MAX_STREAM_DATA_BIDI_REMOTE,
  TP_INITIAL_MAX_STREAM_DATA_UNI,
  TP_INITIAL_MAX_STREAMS_BIDI,
  TP_INITIAL_MAX_STREAMS_UNI,
  TP_INITIAL_SCID,
  TP_INITIAL_SCID_PRESENT,
  TP_MAX_ACK_DELAY,
  TP_MAX_DATAGRAM_FRAME_SIZE,
  TP_MAX_IDLE_TIMEOUT,
  TP_MAX_UDP_PAYLOAD_SIZE,
  TP_ORIGINAL_DCID,
  TP_ORIGINAL_DCID_PRESENT,
  TP_PREFERRED_ADDR,
  TP_PREFERRED_ADDR_CID,
  TP_PREFERRED_ADDR_IPV4,
  TP_PREFERRED_ADDR_IPV4_PRESENT,
  TP_PREFERRED_ADDR_IPV6,
  TP_PREFERRED_ADDR_IPV6_PRESENT,
  TP_PREFERRED_ADDR_PRESENT,
  TP_PREFERRED_ADDR_STATELESS_RESET_TOKEN,
  TP_RETRY_SCID,
  TP_RETRY_SCID_PRESENT,
  TP_STATELESS_RESET_TOKEN,
  TP_STATELESS_RESET_TOKEN_PRESENT,
  ptr as ngtcp2Ptr,
  readCStr,
  sym as ngtcp2Sym,
} from './ngtcp2/bindings.ts';
import {
  newServerContext,
  ptr as cryptoPtr,
  sym as cryptoSym,
  type QuicCaOptions,
  type QuicTlsContext,
  type QuicTlsContextOptions,
} from './ngtcp2/crypto.ts';
import type { QuicConnection } from './connection.ts';
import type { QuicStream } from './stream.ts';
import {
  ACTIVE_CONNECTION_ID_LIMIT,
  DEFAULT_CONNECTION_MAX_PAYLOAD_SIZE,
  DEFAULT_IMMEDIATE_CLOSE_BURST,
  DEFAULT_IMMEDIATE_CLOSE_RATE,
  DEFAULT_RETRY_BURST,
  DEFAULT_RETRY_RATE,
  DEFAULT_SESSION_CREATION_BURST,
  DEFAULT_SESSION_CREATION_RATE,
  DEFAULT_STATELESS_RESET_BURST,
  DEFAULT_STATELESS_RESET_RATE,
  DEFAULT_VERSION_NEGOTIATION_BURST,
  DEFAULT_VERSION_NEGOTIATION_RATE,
  INITIAL_MAX_DATA,
  INITIAL_MAX_STREAM_DATA,
  INITIAL_MAX_STREAMS_BIDI,
  INITIAL_MAX_STREAMS_UNI,
  MAX_BATCH_READ_PACKETS_PER_TURN,
  MAX_IDLE_TIMEOUT,
  MAX_READ_PACKETS_PER_TURN,
  MAX_RECEIVE_WINDOW,
  MAX_WRITE_PACKETS_PER_DRAIN,
  NGTCP2_CRYPTO_MAX_REGULAR_TOKENLEN,
  NGTCP2_CRYPTO_TOKEN_MAGIC_RETRY2,
  NGTCP2_MILLISECONDS,
  NGTCP2_STATELESS_RESET_TOKENLEN,
  REGULAR_TOKEN_TIMEOUT,
  SOCKADDR_UNION_SIZE,
  STREAM_DATA_FLAG_FIN,
  getConnPointerSlot,
  quicBytesWriterInternals,
  quicConnectionInternals,
  quicStreamInternals,
  type PreferredAddressParams,
  type QueueResolver,
  type QuicAddress,
  type QuicDatagramPacket,
  type QuicDatagramPacketCallback,
  type QuicDatagramPathMetadata,
  type QuicDatagramTransport,
  type QuicDatagramTransportFactory,
  type QuicKeylogOptions,
  type QuicPath,
  type QuicPathValidationResult,
  type QuicRuntime,
  type QuicSocketOptions,
  type QuicTimerHandle,
  type QuicTransportParameterSnapshot,
  type QuicVersion,
  type ResolvedQuicOptions,
} from './types.ts';
import { normalizeSocketOptions, nsToMs, sameAddress, versionToWire } from './options.ts';

const _quicIdState = {
  connectionId: 1,
  nativeUserDataId: 1,
};
export const _nativeConnections = new Map<number, QuicConnection>();
export function allocateQuicConnectionId(role: 'client' | 'server'): string {
  return `${role}-${_quicIdState.connectionId++}`;
}
export function allocateNativeUserDataId(): number {
  return _quicIdState.nativeUserDataId++;
}
export let _nativeCallbackDepth = 0;
export let _deferredNativeTasks: Array<() => void> = [];
export let _deferredNativeFlushScheduled = false;
export function inNativeCallback(): boolean {
  return _nativeCallbackDepth > 0;
}
export function scheduleDeferredNativeTasks(): void {
  if (_deferredNativeFlushScheduled) return;
  _deferredNativeFlushScheduled = true;
  Promise.resolve().then(flushDeferredNativeTasks);
}
export function flushDeferredNativeTasks(): void {
  _deferredNativeFlushScheduled = false;
  if (_nativeCallbackDepth > 0) {
    scheduleDeferredNativeTasks();
    return;
  }
  const tasks = _deferredNativeTasks.splice(0);
  for (const task of tasks) task();
  if (_deferredNativeTasks.length > 0) scheduleDeferredNativeTasks();
}
export function deferAfterNativeCallback(task: () => void): void {
  if (_nativeCallbackDepth === 0) {
    task();
    return;
  }
  _deferredNativeTasks.push(task);
  scheduleDeferredNativeTasks();
}
export function publishQuicTopic(name: string, event: Record<string, unknown>): void {
  publishNetworkTopic(name, () => event);
}
export function publishNetworkTopic(
  name: string,
  createEvent: () => Record<string, unknown>,
): void {
  const channel = topic(name);
  if (!channel.hasSubscribers) return;
  channel.publish(Object.freeze({ ...createEvent() }));
}
export function runtimeDelay(runtime: QuicRuntime, delayMs: number): Promise<void> {
  return new Promise((resolve) => {
    runtime.setTimer(delayMs, resolve);
  });
}
export function withNativeCallback<T>(fn: () => T): T {
  _nativeCallbackDepth++;
  try {
    return fn();
  } finally {
    _nativeCallbackDepth--;
    if (_nativeCallbackDepth === 0 && _deferredNativeTasks.length > 0) {
      scheduleDeferredNativeTasks();
    }
  }
}
export const realQuicRuntime: QuicRuntime = {
  nowNs(): bigint {
    return BigInt(Math.floor(performance.now() * 1e6));
  },
  setTimer(delayMs: number, callback: () => void): QuicTimerHandle {
    const timer = loop.timeout(delayMs);
    // The endpoint's UDP readiness owns transport liveness. Protocol clocks
    // should still fire while that transport is active, but must not keep a
    // Realm alive after its endpoint and sockets are gone.
    timer.unref();
    timer.then(callback, () => {});
    return {
      cancel() {
        timer.cancel?.();
      },
    };
  },
  defer(callback: () => void): void {
    Promise.resolve().then(callback);
  },
};
export class RealQuicDatagramTransport implements QuicDatagramTransport {
  readonly id: number;
  readonly address: QuicAddress;
  #fd: number;
  #ecn: boolean;
  #closed = false;
  #localSockaddr: ArrayBuffer;
  #localSockaddrLen: number;
  #recvPath: QuicDatagramPathMetadata;
  #recvBatch: DatagramRecvBatch | null = null;
  #recvBatchPackets = 0;
  #recvBatchBytes = 0;
  #sendBatch: DatagramSendBatch | null | undefined = undefined;
  constructor(fd: number, address: QuicAddress, ecn = false) {
    this.#fd = fd;
    this.#ecn = ecn;
    this.id = fd;
    this.address = address;
    const encoded = encodeAddr(address);
    this.#localSockaddr = encoded.buf;
    this.#localSockaddrLen = encoded.len;
    this.#recvPath = {
      localSockaddr: this.#localSockaddr,
      localSockaddrLen: this.#localSockaddrLen,
      remoteSockaddr: this.#localSockaddr,
      remoteSockaddrLen: this.#localSockaddrLen,
    };
  }
  get closed(): boolean {
    return this.#closed;
  }
  recvNow(maxBytes: number): QuicDatagramPacket | null {
    if (this.#closed) return null;
    const received = this.#ecn ? recvmsgEcn(this.#fd, maxBytes) : recvfrom(this.#fd, maxBytes);
    if (typeof received === 'number') {
      if (received === EAGAIN) return null;
      throw new Error(`QUIC UDP recvfrom failed: ${received}`);
    }
    const addr = received.addr;
    if (addr.family !== 'ipv4' && addr.family !== 'ipv6') return null;
    const quicAddr: QuicAddress = addr as QuicAddress;
    const ecn = 'ecn' in received && typeof received.ecn === 'number' ? received.ecn : undefined;
    return ecn === undefined
      ? {
          data: received.data,
          addr: quicAddr,
        }
      : {
          data: received.data,
          addr: quicAddr,
          ecn,
        };
  }
  recvBatch(maxPackets: number, maxBytes: number): QuicDatagramPacket[] {
    if (this.#closed) return [];
    if (
      this.#recvBatch === null ||
      this.#recvBatchPackets !== maxPackets ||
      this.#recvBatchBytes !== maxBytes
    ) {
      this.#recvBatch = createDatagramRecvBatch(maxPackets, maxBytes);
      this.#recvBatchPackets = maxPackets;
      this.#recvBatchBytes = maxBytes;
    }
    const received = this.#recvBatch?.recvRaw(this.#fd) ?? null;
    if (received !== null) {
      if (typeof received === 'number') {
        if (received === EAGAIN) return [];
        throw new Error(`QUIC UDP recvmmsg failed: ${received}`);
      }
      const packets: QuicDatagramPacket[] = [];
      for (const packet of received) {
        const path = {
          localSockaddr: this.#localSockaddr,
          localSockaddrLen: this.#localSockaddrLen,
          remoteSockaddr: packet.addrBuffer,
          remoteSockaddrLen: packet.addrLen,
        };
        packets.push(
          packet.ecn === undefined
            ? {
                data: packet.data,
                path,
              }
            : {
                data: packet.data,
                ecn: packet.ecn,
                path,
              },
        );
      }
      return packets;
    }
    const packets: QuicDatagramPacket[] = [];
    for (let i = 0; i < maxPackets; i++) {
      const packet = this.recvNow(maxBytes);
      if (packet === null) break;
      packets.push(packet);
    }
    return packets;
  }
  recvBatchEach(
    maxPackets: number,
    maxBytes: number,
    callback: QuicDatagramPacketCallback,
  ): number {
    if (this.#closed) return 0;
    if (
      this.#recvBatch === null ||
      this.#recvBatchPackets !== maxPackets ||
      this.#recvBatchBytes !== maxBytes
    ) {
      this.#recvBatch = createDatagramRecvBatch(maxPackets, maxBytes);
      this.#recvBatchPackets = maxPackets;
      this.#recvBatchBytes = maxBytes;
    }
    const received =
      this.#recvBatch?.recvRawEach(this.#fd, (data, addrBuffer, addrLen, ecn) => {
        this.#recvPath.remoteSockaddr = addrBuffer;
        this.#recvPath.remoteSockaddrLen = addrLen;
        callback(data, undefined, ecn, this.#recvPath);
      }) ?? null;
    if (received !== null) {
      if (received < 0) {
        if (received === EAGAIN) return 0;
        throw new Error(`QUIC UDP recvmmsg failed: ${received}`);
      }
      return received;
    }
    let packets = 0;
    for (; packets < maxPackets; packets++) {
      const packet: QuicDatagramPacket | null = this.recvNow(maxBytes);
      if (packet === null) break;
      callback(packet.data, packet.addr, packet.ecn, packet.path);
    }
    return packets;
  }
  async waitReadable(): Promise<void> {
    if (this.#closed) throw new Error('QUIC datagram transport is closed');
    await loop.readable(this.#fd);
  }
  sendNow(data: Uint8Array, dest: QuicAddress, ecn?: number): number {
    if (this.#closed) return EAGAIN;
    if (ecn !== undefined) return sendmsgEcn(this.#fd, data, dest, ecn & NGTCP2_ECN_MASK);
    return sendto(this.#fd, data, dest);
  }
  sendBatch(
    packets: Array<{
      data: Uint8Array;
      dest: QuicAddress;
      ecn?: number;
    }>,
  ): {
    sent: number;
    errno: number | null;
  } {
    if (this.#closed) return { sent: 0, errno: EAGAIN };
    if (this.#sendBatch === undefined) {
      this.#sendBatch = createDatagramSendBatch(64);
    }
    const batchResult =
      this.#sendBatch !== null
        ? this.#sendBatch.send(this.#fd, packets)
        : sendmmsgBatch(this.#fd, packets);
    if (batchResult !== null) return batchResult;
    let sent = 0;
    for (const packet of packets) {
      const rc = this.sendNow(packet.data, packet.dest, packet.ecn);
      if (rc < 0)
        return {
          sent,
          errno: rc,
        };
      sent++;
    }
    return {
      sent,
      errno: null,
    };
  }
  waitWritable(): Promise<void> {
    if (this.#closed) return Promise.reject(new Error('QUIC datagram transport is closed'));
    return loop.writable(this.#fd);
  }
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    loop.removeRead(this.#fd);
    loop.removeWrite(this.#fd);
    socketClose(this.#fd);
  }
}
export class RealQuicDatagramTransportFactory implements QuicDatagramTransportFactory {
  #socketOptions: QuicSocketOptions;
  constructor(socketOptions: QuicSocketOptions = {}) {
    this.#socketOptions = normalizeSocketOptions(socketOptions);
  }
  async bind(
    address: QuicAddress,
    options: {
      ecn?: boolean;
    } = {},
  ): Promise<QuicDatagramTransport> {
    const fd = socket(address.family === 'ipv6' ? AF_INET6 : AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    let bound = false;
    try {
      setNonblocking(fd);
      this.#applySocketOptions(fd, address.family, options.ecn === true);
      socketBind(fd, address);
      const local = getsockname(fd);
      if (local.family !== 'ipv4' && local.family !== 'ipv6') {
        throw new Error('QUIC UDP socket bound to unsupported address family');
      }
      const quicLocal: QuicAddress = local as QuicAddress;
      bound = true;
      return new RealQuicDatagramTransport(fd, quicLocal, options.ecn === true);
    } finally {
      if (!bound) socketClose(fd);
    }
  }
  #applySocketOptions(fd: number, family: 'ipv4' | 'ipv6', ecn: boolean): void {
    if (this.#socketOptions.reusePort !== undefined)
      setsockopt(fd, SOL_SOCKET, SO_REUSEPORT, this.#socketOptions.reusePort);
    if (this.#socketOptions.receiveBufferSize !== undefined)
      setsockopt(fd, SOL_SOCKET, SO_RCVBUF, this.#socketOptions.receiveBufferSize);
    if (this.#socketOptions.sendBufferSize !== undefined)
      setsockopt(fd, SOL_SOCKET, SO_SNDBUF, this.#socketOptions.sendBufferSize);
    if (family === 'ipv6' && this.#socketOptions.ipv6Only !== undefined)
      setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, this.#socketOptions.ipv6Only);
    if (ecn)
      setsockopt(
        fd,
        family === 'ipv6' ? IPPROTO_IPV6 : IPPROTO_IP,
        family === 'ipv6' ? IPV6_RECVTCLASS : IP_RECVTOS,
        true,
      );
    if (this.#socketOptions.ttl !== undefined) {
      setsockopt(
        fd,
        family === 'ipv6' ? IPPROTO_IPV6 : IPPROTO_IP,
        family === 'ipv6' ? IPV6_UNICAST_HOPS : IP_TTL,
        this.#socketOptions.ttl,
      );
    }
  }
}
export const realQuicDatagramTransportFactory = new RealQuicDatagramTransportFactory();
export class ByteQueue {
  #chunks: Uint8Array[] = [];
  #waiters: (QueueResolver<ReadResult<Uint8Array>> & {
    maxBytes: number;
    cleanup(): void;
  })[] = [];
  #closed = false;
  #error: Error | null = null;
  #take(maxBytes: number): Uint8Array | null {
    const first = this.#chunks[0];
    if (first === undefined) return null;
    if (first.byteLength >= maxBytes) {
      if (first.byteLength === maxBytes) return this.#chunks.shift()!;
      this.#chunks[0] = first.subarray(maxBytes);
      return first.subarray(0, maxBytes);
    }
    let total = 0;
    let fullChunks = 0;
    while (fullChunks < this.#chunks.length) {
      const chunk = this.#chunks[fullChunks]!;
      if (total + chunk.byteLength > maxBytes) break;
      total += chunk.byteLength;
      fullChunks++;
    }
    const partial = fullChunks < this.#chunks.length ? maxBytes - total : 0;
    const outLen = total + partial;
    if (fullChunks === 1 && partial === 0) return this.#chunks.shift()!;
    const out = new Uint8Array(outLen);
    let offset = 0;
    for (let i = 0; i < fullChunks; i++) {
      const chunk = this.#chunks[i]!;
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    this.#chunks.splice(0, fullChunks);
    if (partial > 0) {
      const chunk = this.#chunks[0]!;
      out.set(chunk.subarray(0, partial), offset);
      this.#chunks[0] = chunk.subarray(partial);
    }
    return out;
  }
  push(chunk: Uint8Array): void {
    if (this.#closed) return;
    // The chunk is already a private, immutable JS buffer (materialized by
    // copyFromPtr in the ngtcp2 recv_stream_data callback); nothing mutates it
    // after this point, so store it by reference instead of copying again.
    const waiter = this.#waiters.shift();
    if (waiter) {
      this.#chunks.push(chunk);
      waiter.cleanup();
      waiter.resolve({ done: false, value: this.#take(waiter.maxBytes)! });
    } else {
      this.#chunks.push(chunk);
    }
  }
  read(maxBytes = 65536, signal?: AbortSignal | null): Promise<ReadResult<Uint8Array>> {
    if (maxBytes <= 0) return Promise.resolve({ done: false, value: new Uint8Array(0) });
    const chunk = this.#take(maxBytes);
    if (chunk !== null) return Promise.resolve({ done: false, value: chunk });
    if (this.#error !== null) return Promise.reject(this.#error);
    if (this.#closed) return Promise.resolve({ done: true, value: undefined });
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      let cleanup = () => {};
      const waiter = {
        resolve,
        reject,
        maxBytes,
        cleanup: () => cleanup(),
      };
      const onAbort = () => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        cleanup();
        reject(signal!.reason);
      };
      if (signal !== undefined && signal !== null) {
        signal.addEventListener('abort', onAbort, { once: true });
        cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      this.#waiters.push(waiter);
    });
  }
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    const waiters = this.#waiters.splice(0);
    for (const waiter of waiters) {
      waiter.cleanup();
      waiter.resolve({ done: true, value: undefined });
    }
  }
  error(error: Error): void {
    if (this.#closed) return;
    if (this.#closed && this.#error !== null) return;
    this.#closed = true;
    this.#error = error;
    const waiters = this.#waiters.splice(0);
    for (const waiter of waiters) {
      waiter.cleanup();
      waiter.reject(error);
    }
  }
}
export class QuicBytesReader extends BytesReader {
  #stream: QuicStream;
  constructor(stream: QuicStream, onClose: () => void | Promise<void>) {
    const state: BytesReadableState = {
      read(options) {
        const maxBytes = typeof options === 'number' ? options : (options?.maxBytes ?? 65536);
        const signal = typeof options === 'number' ? undefined : options?.signal;
        return stream[quicStreamInternals.readIncoming](maxBytes, signal);
      },
      async readInto(buffer, options) {
        const destination = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        const result = await stream[quicStreamInternals.readIncoming](
          destination.byteLength,
          options?.signal,
        );
        if (result.done) return result;
        destination.set(result.value);
        return { done: false, value: result.value.byteLength };
      },
      closeReader: onClose,
    };
    super(state);
    this.#stream = stream;
  }
  protected onConsume(bytes: number): void {
    this.#stream[quicStreamInternals.extendStreamReceiveCredit](bytes);
    this.#stream[quicStreamInternals.extendConnectionReceiveCredit](bytes);
  }
}
class QuicBytesWritableState implements BytesWritableState {
  #stream: QuicStream;
  #onClose: () => void | Promise<void>;
  #pending: Uint8Array[] = [];
  #flushScheduled = false;
  #fin = false;
  #stopped = false;
  #reservation: Uint8Array | null = null;
  #error: unknown = null;
  constructor(stream: QuicStream, onClose: () => void | Promise<void>) {
    this.#stream = stream;
    this.#onClose = onClose;
  }
  write(data: ArrayBuffer | ArrayBufferView): Promise<void> {
    if (this.#error !== null) return Promise.reject(this.#error);
    this.#stream[quicStreamInternals.assertWritableSide]();
    const buf = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    this.#writeChunk(buf, false);
    return Promise.resolve();
  }
  writeSync(data: ArrayBuffer | ArrayBufferView, owned = false): void {
    if (this.#error !== null) throw this.#error;
    this.#stream[quicStreamInternals.assertWritableSide]();
    const buf =
      data instanceof Uint8Array
        ? data
        : ArrayBuffer.isView(data)
          ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
          : new Uint8Array(data);
    // `owned` means the caller handed us a fresh buffer it will not reuse (the
    // H3 drain allocates one per write), so we can retain it without slicing.
    this.#writeChunk(buf, owned);
    this.#flushPending();
  }
  reserve(): Promise<Uint8Array> {
    if (this.#error !== null) return Promise.reject(this.#error);
    if (this.#reservation !== null) return Promise.reject(new Error('Write already reserved'));
    this.#reservation = new Uint8Array(65536);
    return Promise.resolve(this.#reservation);
  }
  commit(bytesWritten: number): void {
    const reservation = this.#reservation;
    if (reservation === null) throw new Error('No active write reservation');
    if (
      !Number.isInteger(bytesWritten) ||
      bytesWritten < 0 ||
      bytesWritten > reservation.byteLength
    )
      throw new RangeError('commit exceeds reserved capacity');
    this.#reservation = null;
    this.#writeChunk(reservation.subarray(0, bytesWritten), true);
  }
  #writeChunk(buf: Uint8Array, owned: boolean): void {
    const chunk = owned ? buf : buf.slice();
    this.#stream[quicStreamInternals.reserveWrite](chunk);
    this.#pending.push(chunk);
    this.#scheduleFlush();
  }
  closeFromStopSending(): void {
    this.#pending = [];
    this.#fin = false;
    this.#stopped = true;
  }
  async closeWriter(): Promise<void> {
    if (!this.#stopped && this.#stream[quicStreamInternals.hasWritableSide]()) {
      this.#fin = true;
    }
    if (this.#fin) this.#flushPending();
    await this.#onClose();
  }
  flush(): Promise<void> {
    return Promise.resolve();
  }
  #scheduleFlush(): void {
    if (this.#flushScheduled) return;
    this.#flushScheduled = true;
    this.#stream[quicStreamInternals.scheduleWriterFlush](() => this.#flushPending());
  }
  #flushPending(): void {
    this.#flushScheduled = false;
    if (this.#pending.length === 0) {
      if (this.#fin) {
        try {
          this.#stream[quicStreamInternals.queueWrite](new Uint8Array(), true);
        } catch (error) {
          if (!(error instanceof Error) || !/QUIC stream is closed/.test(error.message))
            throw error;
        }
        this.#fin = false;
      }
      return;
    }
    let total = 0;
    for (const chunk of this.#pending) total += chunk.byteLength;
    const data =
      this.#pending.length === 1
        ? this.#pending[0]!
        : (() => {
            const combined = new Uint8Array(total);
            let offset = 0;
            for (const chunk of this.#pending) {
              combined.set(chunk, offset);
              offset += chunk.byteLength;
            }
            return combined;
          })();
    this.#pending = [];
    const fin = this.#fin;
    this.#fin = false;
    try {
      this.#stream[quicStreamInternals.queueWrite](data, fin, true);
    } catch (error) {
      if (!(error instanceof Error) || !/QUIC stream is closed/.test(error.message)) throw error;
    }
  }
}
export class QuicBytesWriter extends BytesWriter {
  #state: QuicBytesWritableState;
  constructor(stream: QuicStream, onClose: () => void | Promise<void>) {
    const state = new QuicBytesWritableState(stream, onClose);
    super(state);
    this.#state = state;
  }
  writeSync(data: ArrayBuffer | ArrayBufferView, owned = false): void {
    this.#state.writeSync(data, owned);
  }
  [quicBytesWriterInternals.closeFromStopSending](): void {
    this.#state.closeFromStopSending();
    void this.close();
  }
  closeSync(): void {
    void this.close();
  }
}
export function now(runtime: QuicRuntime = realQuicRuntime): bigint {
  return runtime.nowNs();
}
export {
  copyFromPtr,
  ptrAddress,
  ptrField,
  readI64,
  readU32,
  readU64,
  writeAddress,
  writeI64,
  writePtr,
  writePtrIfPresent,
  writeU32,
  writeU64,
  writeU8,
};
export const _compatibleVersionLists = new Map<string, Uint8Array>();
export function compatibleVersionList(versions: readonly QuicVersion[]): Uint8Array {
  const key = versions.slice().sort().join(',');
  const cached = _compatibleVersionLists.get(key);
  if (cached !== undefined) return cached;
  const wireVersions: number[] = [];
  const allowed = new Set(versions);
  for (const version of ['v2', 'v1'] as const) {
    if (!allowed.has(version)) continue;
    const wireVersion = versionToWire(version);
    if (ngtcp2Sym!.ngtcp2_is_supported_version(wireVersion) !== 0) wireVersions.push(wireVersion);
  }
  const out = new Uint8Array(wireVersions.length * 4);
  const view = new DataView(out.buffer);
  for (let i = 0; i < wireVersions.length; i++) view.setUint32(i * 4, wireVersions[i]!, true);
  _compatibleVersionLists.set(key, out);
  return out;
}
/**
 * Cohesive native `ngtcp2_cid` wrapper collocating CID encoding, decoding,
 * hex keying, packet-header extraction, and transport-parameter reading.
 *
 * @internal
 */
export class NativeQuicCid {
  readonly buffer: ArrayBuffer;

  private constructor(buffer: ArrayBuffer) {
    this.buffer = buffer;
  }

  /** Build a `NativeQuicCid` from raw connection-ID bytes (truncated to `NGTCP2_MAX_CIDLEN`). */
  static fromBytes(bytes: Uint8Array): NativeQuicCid {
    const cid = new ArrayBuffer(NGTCP2_CID_SIZE);
    writeU64(cid, CID_DATALEN, BigInt(bytes.byteLength));
    new Uint8Array(cid, CID_DATA, Math.min(bytes.byteLength, NGTCP2_MAX_CIDLEN)).set(
      bytes.subarray(0, NGTCP2_MAX_CIDLEN),
    );
    return new NativeQuicCid(cid);
  }

  /** Generate a random `NativeQuicCid` of `len` bytes. */
  static random(len = NGTCP2_MAX_CIDLEN): NativeQuicCid {
    return NativeQuicCid.fromBytes(randomBytes(len));
  }

  /** Extract a `NativeQuicCid` embedded in an `ngtcp2_pkt_hd` buffer at `off`. */
  static fromPacketHeader(hd: ArrayBuffer, off: number): NativeQuicCid {
    return NativeQuicCid.fromBytes(
      new Uint8Array(hd, off + CID_DATA, Number(readU64(hd, off + CID_DATALEN))).slice(),
    );
  }

  /** Wrap an existing `ngtcp2_cid` buffer (or copy from a native pointer handle). */
  static fromBuffer(cid: ArrayBuffer): NativeQuicCid {
    if (cid.byteLength >= NGTCP2_CID_SIZE) return new NativeQuicCid(cid);
    const copied = Pointer.copyFrom(cid, NGTCP2_CID_SIZE) as Uint8Array;
    return new NativeQuicCid(
      copied.buffer.slice(copied.byteOffset, copied.byteOffset + copied.byteLength) as ArrayBuffer,
    );
  }

  /** Read raw CID bytes from a native `ngtcp2_cid` buffer, pointer, or wrapper. */
  static bytesFrom(cid: ArrayBuffer | NativeQuicCid | null): Uint8Array {
    if (cid === null) return new Uint8Array();
    if (cid instanceof NativeQuicCid) return cid.bytes;
    const bytes =
      cid.byteLength >= NGTCP2_CID_SIZE
        ? new Uint8Array(cid)
        : (Pointer.copyFrom(cid, NGTCP2_CID_SIZE) as Uint8Array);
    const len = Number(readU64(bytes.buffer as ArrayBuffer, bytes.byteOffset + CID_DATALEN));
    return bytes.subarray(CID_DATA, CID_DATA + len).slice();
  }

  /** Read an optional CID field from a native `ngtcp2_transport_params*`. */
  static fromTransportParams(
    params: ArrayBuffer,
    offset: number,
    presentOffset: number,
  ): Uint8Array | null {
    if (Pointer.readU8(params, presentOffset) === 0) return null;
    const bytes = Pointer.copyFrom(Pointer.offset(params, offset), NGTCP2_CID_SIZE) as Uint8Array;
    return NativeQuicCid.bytesFrom(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    );
  }

  /** Normalize a CID byte slice, wrapper, or hex string to its lowercase hex routing key. */
  static key(cid: Uint8Array | NativeQuicCid | string): string {
    if (typeof cid === 'string') return cid;
    return encodeHex(cid instanceof NativeQuicCid ? cid.bytes : cid);
  }

  /** Byte length stored in this `ngtcp2_cid`. */
  get length(): number {
    return Number(readU64(this.buffer, CID_DATALEN));
  }

  /** Fresh copy of the raw connection-ID bytes. */
  get bytes(): Uint8Array {
    return new Uint8Array(this.buffer, CID_DATA, this.length).slice();
  }

  /** Lowercase hex routing key for this CID. */
  get key(): string {
    return encodeHex(this.bytes);
  }

  /** Native pointer to the underlying `ngtcp2_cid` struct. */
  pointer(): ArrayBuffer {
    return Pointer.of(this.buffer)!;
  }
}

export function cidKey(cid: Uint8Array | string): string {
  return NativeQuicCid.key(cid);
}
export function makeCid(bytes: Uint8Array): ArrayBuffer {
  return NativeQuicCid.fromBytes(bytes).buffer;
}
export function randomBytes(len: number): Uint8Array {
  const out = new Uint8Array(len);
  randBytes(out.buffer, len);
  return out;
}
export function randomCid(len = NGTCP2_MAX_CIDLEN): ArrayBuffer {
  return NativeQuicCid.random(len).buffer;
}
export function generateStatelessResetToken(secret: Uint8Array, cid: ArrayBuffer): Uint8Array {
  const token = new Uint8Array(NGTCP2_STATELESS_RESET_TOKENLEN);
  const rc = cryptoSym!.ngtcp2_crypto_generate_stateless_reset_token(
    token,
    secret,
    secret.byteLength,
    Pointer.of(cid),
  ) as number;
  if (rc !== 0) throw new Error('ngtcp2_crypto_generate_stateless_reset_token failed');
  return token;
}
export function generateRegularToken(
  secret: Uint8Array,
  remoteAddress: QuicAddress,
  runtime: QuicRuntime,
): Uint8Array | null {
  const remote = encodeAddr(remoteAddress);
  const token = new Uint8Array(NGTCP2_CRYPTO_MAX_REGULAR_TOKENLEN);
  const tokenLen = Number(
    cryptoSym!.ngtcp2_crypto_generate_regular_token(
      token,
      secret,
      secret.byteLength,
      Pointer.of(remote.buf),
      remote.len,
      now(runtime),
    ),
  );
  return tokenLen <= 0 ? null : token.slice(0, tokenLen);
}
export function verifyRegularToken(
  secret: Uint8Array,
  remoteAddress: QuicAddress,
  token: Uint8Array,
  runtime: QuicRuntime,
  timeout: bigint = REGULAR_TOKEN_TIMEOUT,
): boolean {
  const remote = encodeAddr(remoteAddress);
  const rc = cryptoSym!.ngtcp2_crypto_verify_regular_token(
    token,
    token.byteLength,
    secret,
    secret.byteLength,
    Pointer.of(remote.buf),
    remote.len,
    timeout,
    now(runtime),
  ) as number;
  return rc === 0;
}
export function isRetryToken(token: Uint8Array): boolean {
  return token.byteLength > 0 && token[0] === NGTCP2_CRYPTO_TOKEN_MAGIC_RETRY2;
}
export function cidBytes(cid: ArrayBuffer | null): Uint8Array {
  return NativeQuicCid.bytesFrom(cid);
}
export function cidFromPacketHeader(hd: ArrayBuffer, off: number): ArrayBuffer {
  return NativeQuicCid.fromPacketHeader(hd, off).buffer;
}
export function readPacketVarint(
  packet: Uint8Array,
  offset: number,
): {
  value: number;
  offset: number;
} | null {
  if (!Number.isInteger(offset) || offset < 0 || offset >= packet.byteLength) return null;
  try {
    const reader = new ByteReader(packet, offset);
    const value = reader.readQuicVarint();
    return { value, offset: reader.position };
  } catch {
    return null;
  }
}
export function parseInitialTokenHeader(packet: Uint8Array): {
  version: number;
  dcid: ArrayBuffer;
  scid: ArrayBuffer;
  token: Uint8Array;
} | null {
  if (packet.byteLength < 7 || (packet[0]! & 128) === 0 || (packet[0]! & 48) !== 0) return null;
  const version = new DataView(packet.buffer, packet.byteOffset, packet.byteLength).getUint32(
    1,
    false,
  );
  let offset = 5;
  const dcidLen = packet[offset++]!;
  if (dcidLen > NGTCP2_MAX_CIDLEN || offset + dcidLen >= packet.byteLength) return null;
  const dcid = makeCid(packet.slice(offset, offset + dcidLen));
  offset += dcidLen;
  const scidLen = packet[offset++]!;
  if (scidLen > NGTCP2_MAX_CIDLEN || offset + scidLen > packet.byteLength) return null;
  const scid = makeCid(packet.slice(offset, offset + scidLen));
  offset += scidLen;
  const tokenLen = readPacketVarint(packet, offset);
  if (tokenLen === null || tokenLen.offset + tokenLen.value > packet.byteLength) return null;
  const token = packet.slice(tokenLen.offset, tokenLen.offset + tokenLen.value);
  return {
    version,
    dcid,
    scid,
    token,
  };
}
export function packetHeaderFromParsedInitial(parsed: {
  version: number;
  dcid: ArrayBuffer;
  scid: ArrayBuffer;
  token: Uint8Array;
}): ArrayBuffer {
  const hd = new ArrayBuffer(NGTCP2_PKT_HD_SIZE);
  new Uint8Array(hd, PKT_HD_DCID, NGTCP2_CID_SIZE).set(new Uint8Array(parsed.dcid));
  new Uint8Array(hd, PKT_HD_SCID, NGTCP2_CID_SIZE).set(new Uint8Array(parsed.scid));
  writeAddress(hd, PKT_HD_TOKEN, Pointer.addr(parsed.token) as bigint);
  writeU64(hd, PKT_HD_TOKENLEN, BigInt(parsed.token.byteLength));
  writeU32(hd, PKT_HD_VERSION, parsed.version);
  return hd;
}
export type NativePath = {
  path: ArrayBuffer;
  local: ArrayBuffer;
  remote: ArrayBuffer;
  userData: ArrayBuffer;
  fd: number;
};
export type PathSnapshot = {
  localAddress: QuicAddress;
  remoteAddress: QuicAddress;
  fd: number;
};

/**
 * Cohesive native `ngtcp2_path` wrapper collocating path construction,
 * sockaddr/address encoding & decoding, fd extraction, snapshot comparison,
 * validation result mapping, and in-place native path mutation.
 *
 * Implements the `NativePath` shape (`path`, `local`, `remote`, `userData`,
 * `fd`) so it retains all backing buffers that ngtcp2 references by pointer.
 *
 * @internal
 */
export class NativeQuicPath implements NativePath {
  readonly path: ArrayBuffer;
  readonly local: ArrayBuffer;
  readonly remote: ArrayBuffer;
  readonly userData: ArrayBuffer;
  readonly fd: number;

  private constructor(
    path: ArrayBuffer,
    local: ArrayBuffer,
    remote: ArrayBuffer,
    userData: ArrayBuffer,
    fd: number,
  ) {
    this.path = path;
    this.local = local;
    this.remote = remote;
    this.userData = userData;
    this.fd = fd;
  }

  /** Build a `NativeQuicPath` from local and remote `QuicAddress` values. */
  static fromAddresses(
    localAddress: QuicAddress,
    remoteAddress: QuicAddress,
    fd = 0,
  ): NativeQuicPath {
    const encodedLocal = encodeAddr(localAddress);
    const encodedRemote = encodeAddr(remoteAddress);
    const local = new ArrayBuffer(SOCKADDR_UNION_SIZE);
    const remote = new ArrayBuffer(SOCKADDR_UNION_SIZE);
    const userData = new ArrayBuffer(8);
    new Uint8Array(local).set(new Uint8Array(encodedLocal.buf));
    new Uint8Array(remote).set(new Uint8Array(encodedRemote.buf));
    writeU64(userData, 0, BigInt(Math.max(0, fd)));
    const path = new ArrayBuffer(NGTCP2_PATH_SIZE);
    writeAddress(path, PATH_LOCAL + ADDR_ADDR, Pointer.addr(local));
    writeU32(path, PATH_LOCAL + ADDR_ADDRLEN, encodedLocal.len);
    writeAddress(path, PATH_REMOTE + ADDR_ADDR, Pointer.addr(remote));
    writeU32(path, PATH_REMOTE + ADDR_ADDRLEN, encodedRemote.len);
    writeAddress(path, PATH_USER_DATA, Pointer.addr(userData));
    return new NativeQuicPath(path, local, remote, userData, fd);
  }

  /** Build a `NativeQuicPath` from raw sockaddr buffers, returning `null` on invalid lengths. */
  static fromSockaddrs(
    localSockaddr: ArrayBuffer,
    localSockaddrLen: number,
    remoteSockaddr: ArrayBuffer,
    remoteSockaddrLen: number,
    fd = 0,
  ): NativeQuicPath | null {
    if (
      localSockaddrLen <= 0 ||
      localSockaddrLen > SOCKADDR_UNION_SIZE ||
      remoteSockaddrLen <= 0 ||
      remoteSockaddrLen > SOCKADDR_UNION_SIZE
    ) {
      return null;
    }
    const local = new ArrayBuffer(SOCKADDR_UNION_SIZE);
    const remote = new ArrayBuffer(SOCKADDR_UNION_SIZE);
    const userData = new ArrayBuffer(8);
    new Uint8Array(local).set(new Uint8Array(localSockaddr, 0, localSockaddrLen));
    new Uint8Array(remote).set(new Uint8Array(remoteSockaddr, 0, remoteSockaddrLen));
    writeU64(userData, 0, BigInt(Math.max(0, fd)));
    const path = new ArrayBuffer(NGTCP2_PATH_SIZE);
    writeAddress(path, PATH_LOCAL + ADDR_ADDR, Pointer.addr(local));
    writeU32(path, PATH_LOCAL + ADDR_ADDRLEN, localSockaddrLen);
    writeAddress(path, PATH_REMOTE + ADDR_ADDR, Pointer.addr(remote));
    writeU32(path, PATH_REMOTE + ADDR_ADDRLEN, remoteSockaddrLen);
    writeAddress(path, PATH_USER_DATA, Pointer.addr(userData));
    return new NativeQuicPath(path, local, remote, userData, fd);
  }

  /** Build a writable output `NativeQuicPath` initialized with local and remote addresses. */
  static forOutput(localAddress: QuicAddress, remoteAddress: QuicAddress, fd = 0): NativeQuicPath {
    return NativeQuicPath.fromAddresses(localAddress, remoteAddress, fd);
  }

  static #decodeEndpoint(path: ArrayBuffer, endpointOffset: number): QuicAddress | null {
    const addrPtr = ptrField(path, endpointOffset + ADDR_ADDR);
    const addrLen = readU32(path, endpointOffset + ADDR_ADDRLEN);
    if (addrPtr === null || addrLen === 0 || addrLen > SOCKADDR_UNION_SIZE) return null;
    const bytes = Pointer.copyFrom(addrPtr, addrLen) as Uint8Array;
    const decoded = decodeAddr(
      bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
    );
    return decoded.family === 'ipv4' || decoded.family === 'ipv6' ? (decoded as QuicAddress) : null;
  }

  /** Decode the remote address from an `ngtcp2_path` buffer. */
  static remoteAddress(path: ArrayBuffer): QuicAddress | null {
    return NativeQuicPath.#decodeEndpoint(path, PATH_REMOTE);
  }

  /** Decode the local address from an `ngtcp2_path` buffer. */
  static localAddress(path: ArrayBuffer): QuicAddress | null {
    return NativeQuicPath.#decodeEndpoint(path, PATH_LOCAL);
  }

  /** Read the socket/transport id stored in `path.user_data`, or `fallback`. */
  static fd(path: ArrayBuffer, fallback: number): number {
    const userData = ptrField(path, PATH_USER_DATA);
    if (userData === null) return fallback;
    const fd = Number(Pointer.readU64(userData, 0));
    return Number.isSafeInteger(fd) && fd > 0 ? fd : fallback;
  }

  /** Read the socket/transport id from a native `ngtcp2_path*` pointer, or `fallback`. */
  static fdFromPointer(path: ArrayBuffer | null, fallback: number): number {
    if (path === null) return fallback;
    const pathBytes = Pointer.copyFrom(path, NGTCP2_PATH_SIZE) as Uint8Array;
    return NativeQuicPath.fd(
      pathBytes.buffer.slice(
        pathBytes.byteOffset,
        pathBytes.byteOffset + pathBytes.byteLength,
      ) as ArrayBuffer,
      fallback,
    );
  }

  /** Snapshot local/remote addresses and fd from a native `ngtcp2_path*` pointer. */
  static snapshotFromPointer(path: ArrayBuffer | null, fallbackFd: number): PathSnapshot | null {
    if (path === null) return null;
    const pathBytes = Pointer.copyFrom(path, NGTCP2_PATH_SIZE) as Uint8Array;
    const copy = pathBytes.buffer.slice(
      pathBytes.byteOffset,
      pathBytes.byteOffset + pathBytes.byteLength,
    ) as ArrayBuffer;
    const remoteAddress = NativeQuicPath.remoteAddress(copy);
    const localAddress = NativeQuicPath.localAddress(copy);
    if (remoteAddress === null || localAddress === null) return null;
    return {
      localAddress,
      remoteAddress,
      fd: NativeQuicPath.fd(copy, fallbackFd),
    };
  }

  /** Project a `PathSnapshot` into a public `QuicPath`. */
  static toQuicPath(snapshot: PathSnapshot | null): QuicPath | null {
    if (snapshot === null) return null;
    return {
      localAddress: snapshot.localAddress,
      remoteAddress: snapshot.remoteAddress,
    };
  }

  /** Return true when two non-null snapshots differ in fd, local, or remote address. */
  static snapshotsDiffer(a: PathSnapshot | null, b: PathSnapshot | null): boolean {
    if (a === null || b === null) return false;
    return (
      a.fd !== b.fd ||
      !sameAddress(a.localAddress, b.localAddress) ||
      !sameAddress(a.remoteAddress, b.remoteAddress)
    );
  }

  /** Map an ngtcp2 path-validation result enum to its string name. */
  static validationResultName(result: number): QuicPathValidationResult {
    if (result === NGTCP2_PATH_VALIDATION_RESULT_SUCCESS) return 'success';
    if (result === NGTCP2_PATH_VALIDATION_RESULT_FAILURE) return 'failure';
    if (result === NGTCP2_PATH_VALIDATION_RESULT_ABORTED) return 'aborted';
    return 'failure';
  }

  /** Copy `address` into the sockaddr pointed to by `destPath` at `pathOffset`. */
  static writeAddress(destPath: ArrayBuffer, pathOffset: number, address: QuicAddress): boolean {
    const addrPtr = Pointer.readPointer(destPath, pathOffset + ADDR_ADDR) as ArrayBuffer | null;
    if (addrPtr === null) return false;
    const encoded = encodeAddr(address);
    Pointer.copyTo(addrPtr, new Uint8Array(encoded.buf));
    Pointer.writeU32(destPath, pathOffset + ADDR_ADDRLEN, encoded.len);
    return true;
  }

  /** Write a `userData` pointer into a native `ngtcp2_path*`. */
  static writeUserData(destPath: ArrayBuffer, userData: ArrayBuffer): void {
    Pointer.writeU64(destPath, PATH_USER_DATA, Pointer.addr(userData));
  }

  /** Decoded local address currently stored in this path. */
  get localAddress(): QuicAddress | null {
    return NativeQuicPath.localAddress(this.path);
  }

  /** Decoded remote address currently stored in this path. */
  get remoteAddress(): QuicAddress | null {
    return NativeQuicPath.remoteAddress(this.path);
  }

  /** Snapshot this path's local/remote addresses and fd. */
  snapshot(fallbackFd = this.fd): PathSnapshot | null {
    const localAddress = this.localAddress;
    const remoteAddress = this.remoteAddress;
    if (localAddress === null || remoteAddress === null) return null;
    return {
      localAddress,
      remoteAddress,
      fd: NativeQuicPath.fd(this.path, fallbackFd),
    };
  }

  /** Native pointer to the underlying `ngtcp2_path` struct. */
  pointer(): ArrayBuffer {
    return Pointer.of(this.path)!;
  }
}

export function makePath(
  localAddress: QuicAddress,
  remoteAddress: QuicAddress,
  fd = 0,
): NativePath {
  return NativeQuicPath.fromAddresses(localAddress, remoteAddress, fd);
}
export function makePathFromSockaddrs(
  localSockaddr: ArrayBuffer,
  localSockaddrLen: number,
  remoteSockaddr: ArrayBuffer,
  remoteSockaddrLen: number,
  fd = 0,
): NativePath | null {
  return NativeQuicPath.fromSockaddrs(
    localSockaddr,
    localSockaddrLen,
    remoteSockaddr,
    remoteSockaddrLen,
    fd,
  );
}
export function makeOutputPath(
  localAddress: QuicAddress,
  remoteAddress: QuicAddress,
  fd = 0,
): NativePath {
  return NativeQuicPath.forOutput(localAddress, remoteAddress, fd);
}
export function remoteAddressFromPath(path: ArrayBuffer): QuicAddress | null {
  return NativeQuicPath.remoteAddress(path);
}
export function localAddressFromPath(path: ArrayBuffer): QuicAddress | null {
  return NativeQuicPath.localAddress(path);
}
export function fdFromPath(path: ArrayBuffer, fallback: number): number {
  return NativeQuicPath.fd(path, fallback);
}
export function fdFromNativePath(path: ArrayBuffer | null, fallback: number): number {
  return NativeQuicPath.fdFromPointer(path, fallback);
}
export function pathSnapshotFromNative(
  path: ArrayBuffer | null,
  fallbackFd: number,
): PathSnapshot | null {
  return NativeQuicPath.snapshotFromPointer(path, fallbackFd);
}
export function pathFromSnapshot(snapshot: PathSnapshot | null): QuicPath | null {
  return NativeQuicPath.toQuicPath(snapshot);
}
export function pathSnapshotsDiffer(a: PathSnapshot | null, b: PathSnapshot | null): boolean {
  return NativeQuicPath.snapshotsDiffer(a, b);
}
export function pathValidationResultName(result: number): QuicPathValidationResult {
  return NativeQuicPath.validationResultName(result);
}
export function preferredAddressFromNative(
  paddr: ArrayBuffer | null,
  family: 'ipv4' | 'ipv6',
): QuicAddress | null {
  if (paddr === null) return null;
  const presentOffset =
    family === 'ipv4' ? TP_PREFERRED_ADDR_IPV4_PRESENT : TP_PREFERRED_ADDR_IPV6_PRESENT;
  if (Pointer.readU8(paddr, presentOffset) === 0) return null;
  const offset = family === 'ipv4' ? TP_PREFERRED_ADDR_IPV4 : TP_PREFERRED_ADDR_IPV6;
  const len = family === 'ipv4' ? 16 : 28;
  const bytes = Pointer.copyFrom(Pointer.offset(paddr, offset), len) as Uint8Array;
  const decoded = decodeAddr(
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
  );
  return decoded.family === family ? (decoded as QuicAddress) : null;
}
export function cidFromTransportParams(
  params: ArrayBuffer,
  offset: number,
  presentOffset: number,
): Uint8Array | null {
  return NativeQuicCid.fromTransportParams(params, offset, presentOffset);
}
export function transportParameterSnapshot(
  params: ArrayBuffer | null,
): QuicTransportParameterSnapshot | null {
  if (params === null || ptrAddress(params) === 0n) return null;
  const preferred =
    Pointer.readU8(params, TP_PREFERRED_ADDR_PRESENT) === 0
      ? null
      : (preferredAddressFromNative(
          Pointer.offset(params, TP_PREFERRED_ADDR) as ArrayBuffer | null,
          'ipv4',
        ) ??
        preferredAddressFromNative(
          Pointer.offset(params, TP_PREFERRED_ADDR) as ArrayBuffer | null,
          'ipv6',
        ));
  const statelessResetToken =
    Pointer.readU8(params, TP_STATELESS_RESET_TOKEN_PRESENT) === 0
      ? null
      : (Pointer.copyFrom(
          Pointer.offset(params, TP_STATELESS_RESET_TOKEN),
          NGTCP2_STATELESS_RESET_TOKENLEN,
        ) as Uint8Array);
  return Object.freeze({
    initialMaxStreamDataBidiLocal: Number(
      Pointer.readU64(params, TP_INITIAL_MAX_STREAM_DATA_BIDI_LOCAL),
    ),
    initialMaxStreamDataBidiRemote: Number(
      Pointer.readU64(params, TP_INITIAL_MAX_STREAM_DATA_BIDI_REMOTE),
    ),
    initialMaxStreamDataUni: Number(Pointer.readU64(params, TP_INITIAL_MAX_STREAM_DATA_UNI)),
    initialMaxData: Number(Pointer.readU64(params, TP_INITIAL_MAX_DATA)),
    initialMaxStreamsBidi: Number(Pointer.readU64(params, TP_INITIAL_MAX_STREAMS_BIDI)),
    initialMaxStreamsUni: Number(Pointer.readU64(params, TP_INITIAL_MAX_STREAMS_UNI)),
    maxIdleTimeoutMs: nsToMs(Pointer.readU64(params, TP_MAX_IDLE_TIMEOUT)),
    maxUdpPayloadSize: Number(Pointer.readU64(params, TP_MAX_UDP_PAYLOAD_SIZE)),
    activeConnectionIdLimit: Number(Pointer.readU64(params, TP_ACTIVE_CONNECTION_ID_LIMIT)),
    ackDelayExponent: Number(Pointer.readU64(params, TP_ACK_DELAY_EXPONENT)),
    maxAckDelayMs: nsToMs(Pointer.readU64(params, TP_MAX_ACK_DELAY)),
    maxDatagramFrameSize: Number(Pointer.readU64(params, TP_MAX_DATAGRAM_FRAME_SIZE)),
    disableActiveMigration: Pointer.readU8(params, TP_DISABLE_ACTIVE_MIGRATION) !== 0,
    preferredAddress: preferred,
    originalDestinationConnectionId: cidFromTransportParams(
      params,
      TP_ORIGINAL_DCID,
      TP_ORIGINAL_DCID_PRESENT,
    ),
    initialSourceConnectionId: cidFromTransportParams(
      params,
      TP_INITIAL_SCID,
      TP_INITIAL_SCID_PRESENT,
    ),
    retrySourceConnectionId: cidFromTransportParams(params, TP_RETRY_SCID, TP_RETRY_SCID_PRESENT),
    statelessResetToken,
  });
}
export function writeNativePathAddress(
  destPath: ArrayBuffer,
  pathOffset: number,
  address: QuicAddress,
): boolean {
  return NativeQuicPath.writeAddress(destPath, pathOffset, address);
}
export function writeNativePathUserData(destPath: ArrayBuffer, userData: ArrayBuffer): void {
  NativeQuicPath.writeUserData(destPath, userData);
}
export function makePacketInfo(ecn = NGTCP2_ECN_NOT_ECT): ArrayBuffer {
  const info = new ArrayBuffer(NGTCP2_PKT_INFO_SIZE);
  writeU8(info, PKT_INFO_ECN, ecn & NGTCP2_ECN_MASK);
  return info;
}
export function packetInfoEcn(info: ArrayBuffer | null): number | undefined {
  if (info === null) return undefined;
  return new Uint8Array(info)[PKT_INFO_ECN]! & NGTCP2_ECN_MASK;
}
export function qlogOutputPath(
  basePath: string | undefined,
  connectionId: string,
): {
  path: string;
  directory?: string;
} {
  if (basePath === undefined || basePath.length === 0) return { path: `${connectionId}.sqlog` };
  if (basePath.endsWith('/'))
    return {
      directory: basePath.slice(0, -1),
      path: `${basePath}${connectionId}.sqlog`,
    };
  const last = basePath.slice(basePath.lastIndexOf('/') + 1);
  if (last.includes('.')) return { path: basePath };
  return {
    directory: basePath,
    path: `${basePath}/${connectionId}.sqlog`,
  };
}
export function writeAllFd(fd: number, data: Uint8Array): void {
  let offset = 0;
  while (offset < data.byteLength) {
    const chunk = data.subarray(offset);
    const written = Number(fileLib.symbols.write(fd, chunk, chunk.byteLength));
    if (written <= 0) throw new Error(`qlog write failed: ${written}`);
    offset += written;
  }
}
export function appendKeylogLine(options: QuicKeylogOptions, line: string): void {
  if (options === false) return;
  const fd = Number(
    fileLib.symbols.open(fileCstr(options.path), O_WRONLY | O_CREAT | O_APPEND, 384),
  );
  if (fd < 0) return;
  try {
    fileLib.symbols.fchmod(fd, 384);
    const data = encodeUtf8(`${line}\n`);
    writeAllFd(fd, data);
  } finally {
    fileLib.symbols.close(fd);
  }
}
export function createServerTlsContext(
  certificateFile: string,
  privateKeyFile: string,
  alpnProtocols: string[],
  options: Pick<ResolvedQuicOptions, 'tlsCipherSuites' | 'tlsGroups' | 'keylog'>,
  tlsOptions: {
    clientAuth?: 'none' | 'request' | 'require' | undefined;
    verifyClient?: boolean | undefined;
    rejectUnauthorized?: boolean | undefined;
    ca?: QuicCaOptions | undefined;
    groups?: readonly string[] | null | undefined;
  },
): QuicTlsContext {
  return newServerContext(
    certificateFile,
    privateKeyFile,
    alpnProtocols,
    options.tlsCipherSuites,
    options.keylog === false ? undefined : (line) => appendKeylogLine(options.keylog, line),
    {
      ...tlsOptions,
      groups: tlsOptions.groups ?? options.tlsGroups,
    },
  );
}
export let _qlogWriteCallback: InstanceType<typeof FfiCallback> | null = null;
export function qlogWriteCallbackPointer(): ArrayBuffer {
  if (_qlogWriteCallback === null) {
    _qlogWriteCallback = new FfiCallback(
      {
        parameters: ['pointer', 'u32', 'pointer', 'usize'],
        result: 'void',
      },
      (userData: ArrayBuffer | null, flags: number, data: ArrayBuffer | null, datalen: bigint) =>
        withNativeCallback(() => {
          connectionFromUserData(userData)?.[quicConnectionInternals.onQlogWrite](
            flags,
            copyFromPtr(data, Number(datalen)),
          );
        }),
    );
    _callbackRefs.push(_qlogWriteCallback);
  }
  return _qlogWriteCallback.pointer;
}
export function congestionControlValue(value: 'cubic' | 'reno' | 'bbr'): number {
  if (value === 'reno') return 0;
  if (value === 'bbr') return 2;
  return 1;
}
export function makeSettings(
  options: ResolvedQuicOptions,
  runtime: QuicRuntime,
  token: Uint8Array | null = null,
  tokenType = NGTCP2_TOKEN_TYPE_UNKNOWN,
  originalVersion = 0,
): ArrayBuffer {
  const settings = new ArrayBuffer(NGTCP2_SETTINGS_SIZE);
  ngtcp2Sym!.ngtcp2_settings_default_versioned(NGTCP2_SETTINGS_VERSION, Pointer.of(settings));
  const versions = compatibleVersionList(options.versions);
  if (options.qlog !== false) writePtr(settings, SETTINGS_QLOG_WRITE, qlogWriteCallbackPointer());
  if (options.connection.congestionControl !== 'cubic') {
    writeU32(
      settings,
      SETTINGS_CC_ALGO,
      congestionControlValue(options.connection.congestionControl),
    );
  }
  writeU64(settings, SETTINGS_INITIAL_TS, now(runtime));
  if (options.connection.initialRtt > 0n)
    writeU64(settings, SETTINGS_INITIAL_RTT, options.connection.initialRtt);
  writeU64(
    settings,
    SETTINGS_MAX_TX_UDP_PAYLOAD_SIZE,
    BigInt(
      options.connection.maxPayloadSize === DEFAULT_CONNECTION_MAX_PAYLOAD_SIZE
        ? NGTCP2_MAX_UDP_PAYLOAD_SIZE
        : options.connection.maxPayloadSize,
    ),
  );
  writeU64(
    settings,
    SETTINGS_MAX_WINDOW,
    options.connection.maxWindow === 0n ? MAX_RECEIVE_WINDOW : options.connection.maxWindow,
  );
  writeU64(
    settings,
    SETTINGS_MAX_STREAM_WINDOW,
    options.connection.maxStreamWindow === 0n
      ? MAX_RECEIVE_WINDOW
      : options.connection.maxStreamWindow,
  );
  if (options.connection.unacknowledgedPacketThreshold > 0n) {
    writeU64(settings, SETTINGS_ACK_THRESH, options.connection.unacknowledgedPacketThreshold);
  }
  writeU8(settings, SETTINGS_NO_TX_UDP_PAYLOAD_SIZE_SHAPING, 1);
  writeU64(settings, SETTINGS_HANDSHAKE_TIMEOUT, options.connection.handshakeTimeout);
  if (originalVersion !== 0) writeU32(settings, SETTINGS_ORIGINAL_VERSION, originalVersion);
  writeAddress(settings, SETTINGS_PREFERRED_VERSIONS, Pointer.addr(versions) as bigint);
  writeU64(settings, SETTINGS_PREFERRED_VERSIONSLEN, BigInt(versions.byteLength / 4));
  writeAddress(settings, SETTINGS_AVAILABLE_VERSIONS, Pointer.addr(versions) as bigint);
  writeU64(settings, SETTINGS_AVAILABLE_VERSIONSLEN, BigInt(versions.byteLength / 4));
  writeU8(settings, SETTINGS_NO_PMTUD, 1);
  if (token !== null && token.byteLength > 0) {
    writeAddress(settings, SETTINGS_TOKEN, Pointer.addr(token) as bigint);
    writeU64(settings, SETTINGS_TOKENLEN, BigInt(token.byteLength));
    writeU32(settings, SETTINGS_TOKEN_TYPE, tokenType);
  }
  return settings;
}
export function makeTransportParams(
  originalDcid: ArrayBuffer | null = null,
  options?: ResolvedQuicOptions,
  retryScid: ArrayBuffer | null = null,
  preferredAddress?: PreferredAddressParams | null,
  statelessResetToken?: Uint8Array | null,
): ArrayBuffer {
  const params = new ArrayBuffer(NGTCP2_TRANSPORT_PARAMS_SIZE);
  ngtcp2Sym!.ngtcp2_transport_params_default_versioned(
    NGTCP2_TRANSPORT_PARAMS_VERSION,
    Pointer.of(params),
  );
  const connection = options?.connection;
  writeU64(
    params,
    TP_INITIAL_MAX_STREAM_DATA_BIDI_LOCAL,
    connection?.initialMaxStreamDataBidiLocal ?? INITIAL_MAX_STREAM_DATA,
  );
  writeU64(
    params,
    TP_INITIAL_MAX_STREAM_DATA_BIDI_REMOTE,
    connection?.initialMaxStreamDataBidiRemote ?? INITIAL_MAX_STREAM_DATA,
  );
  writeU64(
    params,
    TP_INITIAL_MAX_STREAM_DATA_UNI,
    connection?.initialMaxStreamDataUni ?? INITIAL_MAX_STREAM_DATA,
  );
  writeU64(params, TP_INITIAL_MAX_DATA, connection?.initialMaxData ?? INITIAL_MAX_DATA);
  writeU64(
    params,
    TP_INITIAL_MAX_STREAMS_BIDI,
    connection?.initialMaxStreamsBidi ?? INITIAL_MAX_STREAMS_BIDI,
  );
  writeU64(
    params,
    TP_INITIAL_MAX_STREAMS_UNI,
    connection?.initialMaxStreamsUni ?? INITIAL_MAX_STREAMS_UNI,
  );
  writeU64(params, TP_MAX_IDLE_TIMEOUT, connection?.maxIdleTimeout ?? MAX_IDLE_TIMEOUT);
  writeU64(params, TP_MAX_UDP_PAYLOAD_SIZE, BigInt(NGTCP2_DEFAULT_MAX_RECV_UDP_PAYLOAD_SIZE));
  writeU64(
    params,
    TP_ACTIVE_CONNECTION_ID_LIMIT,
    connection?.activeConnectionIdLimit ?? ACTIVE_CONNECTION_ID_LIMIT,
  );
  writeU64(params, TP_ACK_DELAY_EXPONENT, connection?.ackDelayExponent ?? 3n);
  writeU64(params, TP_MAX_ACK_DELAY, connection?.maxAckDelay ?? 25n * NGTCP2_MILLISECONDS);
  writeU8(params, TP_DISABLE_ACTIVE_MIGRATION, connection?.disableActiveMigration === true ? 1 : 0);
  if (options?.datagrams.enabled === true) {
    writeU64(params, TP_MAX_DATAGRAM_FRAME_SIZE, BigInt(options.datagrams.maxFrameSize));
  }
  if (statelessResetToken !== undefined && statelessResetToken !== null) {
    new Uint8Array(params, TP_STATELESS_RESET_TOKEN, NGTCP2_STATELESS_RESET_TOKENLEN).set(
      statelessResetToken.subarray(0, NGTCP2_STATELESS_RESET_TOKENLEN),
    );
    writeU8(params, TP_STATELESS_RESET_TOKEN_PRESENT, 1);
  }
  if (originalDcid !== null) {
    new Uint8Array(params, TP_ORIGINAL_DCID, NGTCP2_CID_SIZE).set(new Uint8Array(originalDcid));
    writeU8(params, TP_ORIGINAL_DCID_PRESENT, 1);
  }
  if (retryScid !== null) {
    new Uint8Array(params, TP_RETRY_SCID, NGTCP2_CID_SIZE).set(new Uint8Array(retryScid));
    writeU8(params, TP_RETRY_SCID_PRESENT, 1);
  }
  if (preferredAddress !== undefined && preferredAddress !== null) {
    const firstEntry = preferredAddress.ipv4 ?? preferredAddress.ipv6;
    if (firstEntry === undefined) return params;
    new Uint8Array(params, TP_PREFERRED_ADDR + TP_PREFERRED_ADDR_CID, NGTCP2_CID_SIZE).set(
      new Uint8Array(firstEntry.cid),
    );
    if (preferredAddress.ipv4 !== undefined) {
      const encoded = encodeAddr(preferredAddress.ipv4.address);
      new Uint8Array(params, TP_PREFERRED_ADDR + TP_PREFERRED_ADDR_IPV4, encoded.len).set(
        new Uint8Array(encoded.buf),
      );
      writeU8(params, TP_PREFERRED_ADDR + TP_PREFERRED_ADDR_IPV4_PRESENT, 1);
    }
    if (preferredAddress.ipv6 !== undefined) {
      const encoded = encodeAddr(preferredAddress.ipv6.address);
      new Uint8Array(params, TP_PREFERRED_ADDR + TP_PREFERRED_ADDR_IPV6, encoded.len).set(
        new Uint8Array(encoded.buf),
      );
      writeU8(params, TP_PREFERRED_ADDR + TP_PREFERRED_ADDR_IPV6_PRESENT, 1);
    }
    new Uint8Array(params, TP_PREFERRED_ADDR + TP_PREFERRED_ADDR_STATELESS_RESET_TOKEN, 16).set(
      firstEntry.statelessResetToken.subarray(0, 16),
    );
    writeU8(params, TP_PREFERRED_ADDR_PRESENT, 1);
  }
  return params;
}
export function readUserDataId(userData: ArrayBuffer | null): number {
  if (userData === null) return 0;
  return Number(Pointer.readU64(userData, 0));
}
export function connectionFromUserData(userData: ArrayBuffer | null): QuicConnection | undefined {
  return _nativeConnections.get(readUserDataId(userData));
}
export let _callbackTable: ArrayBuffer | null = null;
export let _callbackRefs: Array<{
  close(): void;
}> = [];
export function ensureCallbackTable(): ArrayBuffer {
  if (_callbackTable !== null) return _callbackTable;
  if (cryptoPtr === null || ngtcp2Ptr === null)
    throw new Error('ngtcp2 callback symbols are unavailable');
  const cbs = new ArrayBuffer(NGTCP2_CALLBACKS_SIZE);
  const retain = (cb: { pointer: ArrayBuffer; close(): void }) => {
    _callbackRefs.push(cb);
    return cb.pointer;
  };
  const getConn = new FfiCallback(
    {
      parameters: ['pointer'],
      result: 'pointer',
    },
    (connRef: ArrayBuffer) =>
      withNativeCallback(() => {
        const userData = Pointer.readPointer(connRef, 8) as ArrayBuffer | null;
        return connectionFromUserData(userData)?.nativeHandle ?? null;
      }),
  );
  const handshakeCompleted = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'pointer'],
      result: 'i32',
    },
    (_conn: ArrayBuffer, userData: ArrayBuffer | null) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onHandshakeCompleted]();
        return 0;
      }),
  );
  const handshakeConfirmed = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'pointer'],
      result: 'i32',
    },
    (_conn: ArrayBuffer, userData: ArrayBuffer | null) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onHandshakeConfirmed]();
        return 0;
      }),
  );
  const recvStreamData = new FfiCallback(
    {
      parameters: [
        'ignoredPointer',
        'u32',
        'i64',
        'u64',
        'pointer',
        'usize',
        'pointer',
        'ignoredPointer',
      ],
      result: 'i32',
    },
    (
      _conn: ArrayBuffer,
      flags: number,
      streamId: bigint,
      offset: bigint,
      data: ArrayBuffer | null,
      datalen: bigint,
      userData: ArrayBuffer | null,
    ) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onStreamData](
          Number(streamId),
          Number(offset),
          copyFromPtr(data, Number(datalen)),
          (flags & STREAM_DATA_FLAG_FIN) !== 0,
        );
        return 0;
      }),
  );
  const recvDatagram = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'u32', 'pointer', 'usize', 'pointer'],
      result: 'i32',
    },
    (
      _conn: ArrayBuffer,
      flags: number,
      data: ArrayBuffer | null,
      datalen: bigint,
      userData: ArrayBuffer | null,
    ) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onDatagram](
          copyFromPtr(data, Number(datalen)),
          (flags & NGTCP2_DATAGRAM_FLAG_0RTT) !== 0,
        );
        return 0;
      }),
  );
  const streamOpen = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'i64', 'pointer'],
      result: 'i32',
    },
    (_conn: ArrayBuffer, streamId: bigint, userData: ArrayBuffer | null) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onRemoteStreamOpen](
          Number(streamId),
        );
        return 0;
      }),
  );
  const streamClose = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'u32', 'i64', 'u64', 'pointer', 'ignoredPointer'],
      result: 'i32',
    },
    (_conn, flags, streamId, appCode, userData) =>
      withNativeCallback(() => {
        // NGTCP2_STREAM_CLOSE_FLAG_APP_ERROR_CODE_SET: the stream ended through
        // RESET_STREAM/STOP_SENDING rather than two clean FINs. ngtcp2 has no
        // callback for a received STOP_SENDING, so this is often the only
        // report that the peer abandoned the stream.
        const appErrorCode = (Number(flags) & 0x01) !== 0 ? Number(appCode) : null;
        connectionFromUserData(userData)?.[quicConnectionInternals.onStreamClose](
          Number(streamId),
          appErrorCode,
        );
        return 0;
      }),
  );
  const streamReset = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'i64', 'u64', 'u64', 'pointer', 'ignoredPointer'],
      result: 'i32',
    },
    (_conn, streamId, _finalSize, appCode, userData) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onStreamReset](
          Number(streamId),
          Number(appCode),
        );
        return 0;
      }),
  );
  const acked = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'i64', 'u64', 'u64', 'pointer', 'ignoredPointer'],
      result: 'i32',
    },
    (_conn, streamId, offset, datalen, userData) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onAckedStreamDataOffset](
          Number(streamId),
          Number(offset),
          Number(datalen),
        );
        return 0;
      }),
  );
  const extendStreamsBidi = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'u64', 'pointer'],
      result: 'i32',
    },
    (_conn, _maxStreams, userData) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onLocalStreamCredit](
          'bidirectional',
        );
        return 0;
      }),
  );
  const extendStreamsUni = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'u64', 'pointer'],
      result: 'i32',
    },
    (_conn, _maxStreams, userData) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onLocalStreamCredit](
          'unidirectional',
        );
        return 0;
      }),
  );
  const extendMaxStreamData = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'i64', 'u64', 'pointer', 'ignoredPointer'],
      result: 'i32',
    },
    (_conn, streamId, maxData, userData) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onStreamDataCredit](
          Number(streamId),
          Number(maxData),
        );
        return 0;
      }),
  );
  const stopSending = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'i64', 'u64', 'pointer', 'ignoredPointer'],
      result: 'i32',
    },
    (_conn, streamId, appCode, userData) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onStreamStopSending](
          Number(streamId),
          Number(appCode),
        );
        return 0;
      }),
  );
  const rand = new FfiCallback(
    {
      parameters: ['pointer', 'usize', 'ignoredPointer'],
      result: 'void',
    },
    (dest: ArrayBuffer | null, len: bigint) =>
      withNativeCallback(() => {
        if (dest !== null) Pointer.copyTo(dest, randomBytes(Number(len)));
      }),
  );
  const getPathChallengeData = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'pointer', 'ignoredPointer'],
      result: 'i32',
    },
    (_conn, data) =>
      withNativeCallback(() => {
        if (data === null) return NGTCP2_ERR_CALLBACK_FAILURE;
        Pointer.copyTo(data, randomBytes(8));
        return 0;
      }),
  );
  const getNewConnectionId = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'pointer', 'pointer', 'usize', 'pointer'],
      result: 'i32',
    },
    (_conn, cid, token, cidlen, userData) =>
      withNativeCallback(() => {
        const bytes = randomBytes(Number(cidlen));
        Pointer.writeU64(cid, CID_DATALEN, cidlen);
        Pointer.copyTo(Pointer.offset(cid, CID_DATA), bytes);
        Pointer.copyTo(token, randomBytes(16));
        connectionFromUserData(userData)?.[quicConnectionInternals.registerIssuedCid](
          makeCid(bytes),
        );
        return 0;
      }),
  );
  const removeConnectionId = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'pointer', 'pointer'],
      result: 'i32',
    },
    (_conn, cid, userData) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.unregisterIssuedCid](cid);
        return 0;
      }),
  );
  const dcidStatus = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'i32', 'u64', 'pointer', 'pointer', 'pointer'],
      result: 'i32',
    },
    (_conn, type, _seq, cid, token, userData) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onDestinationCidStatus](
          type,
          cid,
          token,
        );
        return 0;
      }),
  );
  const recvNewToken = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'pointer', 'usize', 'pointer'],
      result: 'i32',
    },
    (_conn, token, tokenlen, userData) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onNewToken](
          copyFromPtr(token, Number(tokenlen)),
        );
        return 0;
      }),
  );
  const ackDatagram = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'u64', 'pointer'],
      result: 'i32',
    },
    (_conn, dgramId, userData) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onDatagramStatus](
          Number(dgramId),
          'ack',
        );
        return 0;
      }),
  );
  const lostDatagram = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'u64', 'pointer'],
      result: 'i32',
    },
    (_conn, dgramId, userData) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onDatagramStatus](
          Number(dgramId),
          'lost',
        );
        return 0;
      }),
  );
  const recvKey = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'i32', 'pointer'],
      result: 'i32',
    },
    (_conn, level, userData) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onKeyInstalled](level);
        return 0;
      }),
  );
  const recvVersionNegotiation = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'pointer', 'pointer', 'usize', 'pointer'],
      result: 'i32',
    },
    (_conn, hd, sv, nsv, userData) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onVersionNegotiation](
          hd,
          sv,
          Number(nsv),
        );
        return 0;
      }),
  );
  const earlyDataRejected = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'pointer'],
      result: 'i32',
    },
    (_conn, userData) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onEarlyDataRejected]();
        return 0;
      }),
  );
  const recvStatelessReset = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'ignoredPointer', 'pointer'],
      result: 'i32',
    },
    (_conn, _sr, userData) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onStatelessReset]();
        return 0;
      }),
  );
  const beginPathValidation = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'u32', 'pointer', 'pointer', 'pointer'],
      result: 'i32',
    },
    (_conn, flags, path, fallbackPath, userData) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onPathValidationStarted](
          path,
          fallbackPath,
          flags,
        );
        return 0;
      }),
  );
  const pathValidation = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'u32', 'pointer', 'pointer', 'i32', 'pointer'],
      result: 'i32',
    },
    (_conn, flags, path, fallbackPath, result, userData) =>
      withNativeCallback(() => {
        connectionFromUserData(userData)?.[quicConnectionInternals.onPathValidationFinished](
          path,
          fallbackPath,
          result,
          flags,
        );
        return 0;
      }),
  );
  const selectPreferredAddress = new FfiCallback(
    {
      parameters: ['ignoredPointer', 'pointer', 'pointer', 'pointer'],
      result: 'i32',
    },
    (_conn, dest, paddr, userData) =>
      withNativeCallback(() => {
        return (
          connectionFromUserData(userData)?.[quicConnectionInternals.selectPreferredAddress](
            dest,
            paddr,
          ) ?? 0
        );
      }),
  );
  const recvStatelessResetPtr = retain(recvStatelessReset);
  const getNewConnectionIdPtr = retain(getNewConnectionId);
  const dcidStatusPtr = retain(dcidStatus);
  const getPathChallengeDataPtr = retain(getPathChallengeData);
  writePtr(cbs, CB_CLIENT_INITIAL, cryptoPtr.ngtcp2_crypto_client_initial_cb);
  writePtr(cbs, CB_RECV_CLIENT_INITIAL, cryptoPtr.ngtcp2_crypto_recv_client_initial_cb);
  writePtr(cbs, CB_RECV_CRYPTO_DATA, cryptoPtr.ngtcp2_crypto_recv_crypto_data_cb);
  writePtr(cbs, CB_RECV_VERSION_NEGOTIATION, retain(recvVersionNegotiation));
  writePtr(cbs, CB_RECV_RETRY, cryptoPtr.ngtcp2_crypto_recv_retry_cb);
  writePtr(cbs, CB_ENCRYPT, cryptoPtr.ngtcp2_crypto_encrypt_cb);
  writePtr(cbs, CB_DECRYPT, cryptoPtr.ngtcp2_crypto_decrypt_cb);
  writePtr(cbs, CB_HP_MASK, cryptoPtr.ngtcp2_crypto_hp_mask_cb);
  writePtr(cbs, CB_UPDATE_KEY, cryptoPtr.ngtcp2_crypto_update_key_cb);
  writePtr(cbs, CB_DELETE_CRYPTO_AEAD_CTX, cryptoPtr.ngtcp2_crypto_delete_crypto_aead_ctx_cb);
  writePtr(cbs, CB_DELETE_CRYPTO_CIPHER_CTX, cryptoPtr.ngtcp2_crypto_delete_crypto_cipher_ctx_cb);
  writePtr(cbs, CB_RECV_DATAGRAM, retain(recvDatagram));
  writePtr(cbs, CB_ACK_DATAGRAM, retain(ackDatagram));
  writePtr(cbs, CB_LOST_DATAGRAM, retain(lostDatagram));
  writePtr(cbs, CB_VERSION_NEGOTIATION, cryptoPtr.ngtcp2_crypto_version_negotiation_cb);
  writePtr(cbs, CB_HANDSHAKE_COMPLETED, retain(handshakeCompleted));
  writePtr(cbs, CB_HANDSHAKE_CONFIRMED, retain(handshakeConfirmed));
  writePtr(cbs, CB_RECV_NEW_TOKEN, retain(recvNewToken));
  writePtr(cbs, CB_RECV_STREAM_DATA, retain(recvStreamData));
  writePtr(cbs, CB_ACKED_STREAM_DATA_OFFSET, retain(acked));
  writePtr(cbs, CB_STREAM_OPEN, retain(streamOpen));
  writePtr(cbs, CB_STREAM_CLOSE, retain(streamClose));
  writePtr(cbs, CB_STREAM_RESET, retain(streamReset));
  writePtr(cbs, CB_STREAM_STOP_SENDING, retain(stopSending));
  writePtr(cbs, CB_EXTEND_MAX_STREAM_DATA, retain(extendMaxStreamData));
  writePtr(cbs, CB_RECV_RX_KEY, retain(recvKey));
  writePtr(cbs, CB_RECV_TX_KEY, retain(recvKey));
  writePtr(cbs, CB_EARLY_DATA_REJECTED, retain(earlyDataRejected));
  writePtrIfPresent(cbs, CB_BEGIN_PATH_VALIDATION, retain(beginPathValidation));
  writePtr(cbs, CB_PATH_VALIDATION, retain(pathValidation));
  writePtr(cbs, CB_SELECT_PREFERRED_ADDR, retain(selectPreferredAddress));
  writePtr(cbs, CB_EXTEND_MAX_LOCAL_STREAMS_BIDI, retain(extendStreamsBidi));
  writePtr(cbs, CB_EXTEND_MAX_LOCAL_STREAMS_UNI, retain(extendStreamsUni));
  writePtr(cbs, CB_RAND, retain(rand));
  writePtr(cbs, CB_RECV_STATELESS_RESET, recvStatelessResetPtr);
  writePtrIfPresent(cbs, CB_RECV_STATELESS_RESET2, recvStatelessResetPtr);
  writePtr(cbs, CB_GET_NEW_CONNECTION_ID, getNewConnectionIdPtr);
  writePtrIfPresent(cbs, CB_GET_NEW_CONNECTION_ID2, getNewConnectionIdPtr);
  writePtr(cbs, CB_REMOVE_CONNECTION_ID, retain(removeConnectionId));
  writePtr(cbs, CB_DCID_STATUS, dcidStatusPtr);
  writePtrIfPresent(cbs, CB_DCID_STATUS2, dcidStatusPtr);
  writePtr(cbs, CB_GET_PATH_CHALLENGE_DATA, getPathChallengeDataPtr);
  writePtrIfPresent(cbs, CB_GET_PATH_CHALLENGE_DATA2, getPathChallengeDataPtr);
  _callbackRefs.push(getConn);
  (ensureCallbackTable as any)[getConnPointerSlot] = getConn.pointer;
  _callbackTable = cbs;
  return cbs;
}
export function getConnRefPointer(): ArrayBuffer {
  ensureCallbackTable();
  return (ensureCallbackTable as any)[getConnPointerSlot];
}
/**
 * Return the process-wide ngtcp2 callback table for QUIC ABI tests.
 *
 * The table is built lazily and cached; this returns the same backing
 * `ArrayBuffer` the native connections use, so tests can assert its size and
 * layout match the ngtcp2 ABI.
 *
 * ```ts no_run
 * import { __inspectQuicCallbackTable } from 'internal:net/quic/endpoint';
 * const table = __inspectQuicCallbackTable();
 * console.log(table.byteLength);
 * ```
 *
 * @internal
 */
export function __inspectQuicCallbackTable(): ArrayBuffer {
  return ensureCallbackTable();
}
/**
 * Return transport-loop tuning values that are intentionally kept close to
 * Node's ngtcp2 driver for regression tests.
 *
 * Exposes the per-turn packet read caps and the default rate-limiter rate/burst
 * pairs as plain numbers so tests can pin them against expected constants.
 *
 * ```ts no_run
 * import { __inspectQuicRuntimeTuning } from 'internal:net/quic/endpoint';
 * const tuning = __inspectQuicRuntimeTuning();
 * console.log(tuning.maxReadPacketsPerTurn, tuning.retryRate);
 * ```
 *
 * @internal
 */
export function __inspectQuicRuntimeTuning(): {
  maxReadPacketsPerTurn: number;
  maxBatchReadPacketsPerTurn: number;
  retryRate: number;
  retryBurst: number;
  versionNegotiationRate: number;
  versionNegotiationBurst: number;
  statelessResetRate: number;
  statelessResetBurst: number;
  sessionCreationRate: number;
  sessionCreationBurst: number;
} {
  return {
    maxReadPacketsPerTurn: MAX_READ_PACKETS_PER_TURN,
    maxBatchReadPacketsPerTurn: MAX_BATCH_READ_PACKETS_PER_TURN,
    retryRate: DEFAULT_RETRY_RATE,
    retryBurst: DEFAULT_RETRY_BURST,
    versionNegotiationRate: DEFAULT_VERSION_NEGOTIATION_RATE,
    versionNegotiationBurst: DEFAULT_VERSION_NEGOTIATION_BURST,
    statelessResetRate: DEFAULT_STATELESS_RESET_RATE,
    statelessResetBurst: DEFAULT_STATELESS_RESET_BURST,
    sessionCreationRate: DEFAULT_SESSION_CREATION_RATE,
    sessionCreationBurst: DEFAULT_SESSION_CREATION_BURST,
  };
}
export function ngtcp2Error(code: number, context: string): Error {
  let text = String(code);
  try {
    const ptr = ngtcp2Sym!.ngtcp2_strerror(code) as ArrayBuffer | null;
    if (ptr !== null) text = readCStr(ptr);
  } catch {}
  return new Error(`${context}: ${text} (${code})`);
}
