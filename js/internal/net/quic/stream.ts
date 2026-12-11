/**
 * internal:net/quic/stream — QUIC stream class and internal symbols.
 *
 * @internal
 */

import { Event, EventTarget } from '../../../globals/eventtarget.ts';
import { BytesReader, type ReadResult } from '../../stream.ts';
import * as loop from '../../runtime/loop.ts';
import {
  ngtcp2ConnResetStreamAt,
  ngtcp2ResetStreamAtAvailable,
  sym as ngtcp2Sym,
} from './ngtcp2/bindings.ts';
import * as core from './core.ts';
const {
  quicBytesWriterInternals,
  quicConnectionInternals,
  quicStreamInternals,
  deferAfterNativeCallback,
  publishQuicTopic,
  ByteQueue,
  QuicBytesReader,
  QuicBytesWriter,
  now,
  ptrAddress,
  ngtcp2Error,
  QuicStreamBlockedEvent,
  QuicStreamResetEvent,
  QuicStopSendingEvent,
} = core;
import type { QuicConnection } from './connection.ts';
export type IncomingStreamSegment = {
  offset: number;
  data: Uint8Array;
};
/**
 * One QUIC stream multiplexed inside a `QuicConnection`.
 *
 * Obtained from `connection.openBidirectionalStream()` /
 * `openUnidirectionalStream()` or accepted with `connection.acceptStream()` /
 * the `'stream'` event; never constructed directly. A bidirectional stream has
 * both a readable and a writable half; a unidirectional stream has only one,
 * depending on which side opened it. Read and write through the byte-oriented
 * `reader`/`writer`, or through the `readable`/`writable` Web Streams adapters.
 * It extends `EventTarget` and emits `'reset'`, `'stopsending'`, and
 * `'blocked'`.
 *
 * `reset()` abruptly terminates the sending side with an application error
 * code; `stopSending()` asks the peer to stop sending on the receiving side.
 * `resetAt()` resets after reliably delivering a prefix, when the ngtcp2 build
 * supports it.
 *
 * ```ts no_run
 * const stream = await conn.openBidirectionalStream();
 * await stream.writer.write(new TextEncoder().encode('ping'));
 * await stream.writer.close();
 * for await (const chunk of stream.readable) console.log(chunk.length);
 * ```
 */
export class QuicStream extends EventTarget {
  /** Numeric QUIC stream identifier, encoding initiator and directionality. */
  readonly id: number;
  /** Whether the stream is bidirectional or send/receive-only. */
  readonly direction: 'bidirectional' | 'unidirectional';
  /** Byte-oriented reader for the receiving half (closed on send-only streams). */
  readonly reader: BytesReader;
  /** Byte-oriented writer for the sending half (throws on receive-only streams). */
  readonly writer: QuicBytesWriter;
  #connection: QuicConnection;
  #readableSide: boolean;
  #writableSide: boolean;
  #incoming = new ByteQueue();
  #incomingSegments: IncomingStreamSegment[] = [];
  #incomingOffset = 0;
  #incomingFinOffset: number | null = null;
  #readStopped = false;
  #writeStopped = false;
  #closed = false;
  #readable: ReadableStream<Uint8Array> | null = null;
  #writable: WritableStream<Uint8Array> | null = null;
  #stats = {
    createdAt: Date.now(),
    openedAt: Date.now() as number | null,
    receivedAt: null as number | null,
    ackedAt: null as number | null,
    destroyedAt: null as number | null,
    bytesReceived: 0,
    bytesSent: 0,
    bytesAcked: 0,
    finalSize: null as number | null,
    maxOffset: 0,
    maxOffsetAcked: 0,
    maxOffsetReceived: 0,
    maxOffsetSent: 0,
    bytesAccumulated: 0,
    maxBytesAccumulated: 0,
  };
  constructor(
    id: number,
    direction: 'bidirectional' | 'unidirectional',
    connection: QuicConnection,
    incoming = false,
  ) {
    super();
    this.id = id;
    this.direction = direction;
    this.#connection = connection;
    this.#readableSide = direction === 'bidirectional' || incoming;
    this.#writableSide = direction === 'bidirectional' || !incoming;
    this.reader = new QuicBytesReader(this, () => this.#closeReadable());
    this.writer = new QuicBytesWriter(this, () => this.#closeWritable());
    if (!this.#readableSide) this.#incoming.close();
  }
  /**
   * Web `ReadableStream` view of the receiving half.
   *
   * Lazily created and cached. Cancelling the stream issues `stopSending(0)`.
   * Prefer `reader` for lower-level byte access.
   */
  get readable(): ReadableStream<Uint8Array> {
    if (this.#readable !== null) return this.#readable;
    this.#readable = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        const result = await this.reader.read();
        if (result.done) controller.close();
        else controller.enqueue(result.value);
      },
      cancel: () => this.stopSending(0),
    });
    return this.#readable;
  }
  /**
   * Web `WritableStream` view of the sending half.
   *
   * Lazily created and cached. Closing it sends FIN; aborting it resets the
   * stream (with the abort reason as the error code when it is a number). Prefer
   * `writer` for lower-level byte access.
   */
  get writable(): WritableStream<Uint8Array> {
    if (this.#writable !== null) return this.#writable;
    this.#writable = new WritableStream<Uint8Array>({
      write: (chunk) => this.writer.write(chunk),
      close: () => this.writer.close(),
      abort: (reason) => this.reset(typeof reason === 'number' ? reason : 0),
    });
    return this.#writable;
  }
  #closeErrorCode: number | null = null;
  /**
   * Whether this side has stopped reading the stream with `stopSending()`.
   *
   * A peer answers STOP_SENDING by resetting its sending side, so a later
   * `'reset'` event on such a stream was requested by this side rather than
   * being the peer abandoning the exchange.
   *
   * ```ts no_run
   * stream.addEventListener('reset', () => {
   *   if (!stream.readStopped) console.log('the peer aborted its request');
   * });
   * ```
   */
  get readStopped(): boolean {
    return this.#readStopped;
  }
  /**
   * Application error code the stream closed with, once it has closed through
   * RESET_STREAM or STOP_SENDING in either direction.
   *
   * The code is not necessarily the peer's: once this side has stopped reading
   * with `stopSending()`, the close reports this side's own code. A local
   * `reset()` alone, on a stream whose incoming side then ends with FIN,
   * reports `null`. `null` is also reported while the stream is open, after a
   * clean close where both sides finished with FIN, and when the stream closed
   * because its whole connection closed. Callers that must tell a peer abort
   * from a local one should track their own resets and stop-sending calls.
   *
   * ```ts no_run
   * stream.addEventListener('close', () => {
   *   if (stream.closeErrorCode !== null) console.log('aborted', stream.closeErrorCode);
   * });
   * ```
   */
  get closeErrorCode(): number | null {
    return this.#closeErrorCode;
  }
  /** Frozen snapshot of this stream's byte and offset counters. */
  get stats(): QuicStreamStats {
    return Object.freeze({ ...this.#stats });
  }
  /**
   * Abruptly terminate the sending half with an application error code.
   *
   * Sends RESET_STREAM to the peer; any unacknowledged outgoing data is
   * discarded. Throws if the owning connection is already closed.
   *
   * ```ts no_run
   * stream.reset(0x101); // abort with an application-defined code
   * ```
   */
  reset(errorCode: number): void {
    if (this.writer.closed) return;
    this.#assertConnectionOpen();
    ngtcp2Sym!.ngtcp2_conn_shutdown_stream(
      this.#connection.nativeHandle,
      0,
      BigInt(this.id),
      BigInt(errorCode),
    );
    this[quicStreamInternals.resetFromConnection](errorCode);
    this.#connection[quicConnectionInternals.scheduleWrites]();
  }
  /**
   * Reset the stream after reliably delivering bytes up to `finalSize`.
   *
   * This requires ngtcp2 support for the QUIC reliable reset extension. Builds
   * without that native symbol throw a clear unsupported error.
   */
  resetAt(errorCode: number, finalSize: number | bigint): void {
    this.#assertConnectionOpen();
    if (!ngtcp2ResetStreamAtAvailable) {
      throw new Error('ngtcp2 reset_stream_at is not supported by the loaded library');
    }
    if (!Number.isFinite(errorCode) || errorCode < 0) {
      throw new RangeError('QUIC stream resetAt errorCode must be a non-negative finite number');
    }
    const reliableSize = typeof finalSize === 'bigint' ? finalSize : BigInt(finalSize);
    if (reliableSize < 0n)
      throw new RangeError('QUIC stream resetAt finalSize must be non-negative');
    const rc = ngtcp2ConnResetStreamAt(
      this.#connection.nativeHandle,
      0,
      BigInt(this.id),
      BigInt(Math.floor(errorCode)),
      reliableSize,
    );
    if (rc !== 0) throw ngtcp2Error(rc, 'ngtcp2 reset_stream_at');
    this[quicStreamInternals.resetFromConnection](errorCode);
    this.#connection[quicConnectionInternals.scheduleWrites]();
  }
  /**
   * Ask the peer to stop sending on the receiving half.
   *
   * Sends STOP_SENDING with the given application error code and closes the
   * local receive side. No-op on a locally opened unidirectional stream (which
   * has no receiving half). Throws if the owning connection is already closed.
   *
   * ```ts no_run
   * stream.stopSending(0); // we no longer want incoming data
   * ```
   */
  stopSending(errorCode: number): void {
    this.#assertConnectionOpen();
    if (
      !this.#readableSide ||
      this.#connection[quicConnectionInternals.isLocalUnidirectionalStream](this.id)
    )
      return;
    this.#incoming.close();
    this.#readStopped = true;
    const rc = ngtcp2Sym!.ngtcp2_conn_shutdown_stream_read(
      this.#connection.nativeHandle,
      0,
      BigInt(this.id),
      BigInt(errorCode),
    ) as number;
    if (rc !== 0) throw ngtcp2Error(rc, 'ngtcp2_conn_shutdown_stream_read');
    this.#connection[quicConnectionInternals.scheduleWrites]();
  }
  #assertConnectionOpen(): void {
    if (
      this.#connection[quicConnectionInternals.isClosedForInternalUse]() ||
      ptrAddress(this.#connection.nativeHandle) === 0n
    ) {
      throw new Error('QUIC connection is closed');
    }
  }
  [quicStreamInternals.reserveWrite](buf: Uint8Array): void {
    if (this.#closed) throw new Error('QUIC stream is closed');
    this[quicStreamInternals.assertWritableSide]();
    if (typeof this.#connection[quicConnectionInternals.reserveStreamData] === 'function') {
      this.#connection[quicConnectionInternals.reserveStreamData](buf);
    }
  }
  [quicStreamInternals.queueWrite](buf: Uint8Array, fin: boolean, earlyDataReserved = false): void {
    if (this.#closed) throw new Error('QUIC stream is closed');
    this[quicStreamInternals.assertWritableSide]();
    this.#connection[quicConnectionInternals.queueStreamData](this, buf, fin, earlyDataReserved);
  }
  [quicStreamInternals.hasWritableSide](): boolean {
    return this.#writableSide;
  }
  [quicStreamInternals.readFinReceived](): boolean {
    return this.#incomingFinOffset !== null;
  }
  [quicStreamInternals.assertWritableSide](): void {
    if (!this.#writableSide) throw new Error('QUIC unidirectional stream is receive-only');
  }
  [quicStreamInternals.scheduleWriterFlush](callback: () => void): void {
    if (typeof this.#connection[quicConnectionInternals.scheduleStreamWriterFlush] === 'function') {
      this.#connection[quicConnectionInternals.scheduleStreamWriterFlush](callback);
    } else {
      const timer = loop.timeout(0);
      timer.unref();
      timer.then(callback, () => {});
    }
  }
  [quicStreamInternals.readIncoming](
    maxBytes = 65536,
    signal?: AbortSignal | null,
  ): Promise<ReadResult<Uint8Array>> {
    return this.#incoming.read(maxBytes, signal);
  }
  [quicStreamInternals.extendStreamReceiveCredit](bytes: number): void {
    this.#connection?.[quicConnectionInternals.extendStreamReceiveCredit]?.(this.id, bytes);
  }
  [quicStreamInternals.extendConnectionReceiveCredit](bytes: number): void {
    this.#connection?.[quicConnectionInternals.extendConnectionReceiveCredit]?.(bytes);
  }
  [quicStreamInternals.pushIncoming](offset: number, data: Uint8Array, fin: boolean): void {
    if (this.#stats.receivedAt === null) this.#stats.receivedAt = Date.now();
    this.#stats.bytesReceived += data.byteLength;
    this.#stats.maxOffsetReceived = Math.max(
      this.#stats.maxOffsetReceived,
      offset + data.byteLength,
    );
    if (fin) this.#stats.finalSize = offset + data.byteLength;
    if (fin) this.#incomingFinOffset = offset + data.byteLength;
    if (data.byteLength > 0) {
      this.#insertIncomingSegment(offset, data);
      this.#refreshAccumulatedStats();
    }
    this.#flushIncomingSegments();
    this.#refreshAccumulatedStats();
  }
  #insertIncomingSegment(offset: number, data: Uint8Array): number {
    const end = offset + data.byteLength;
    if (end <= this.#incomingOffset) return 0;
    const start = Math.max(offset, this.#incomingOffset);
    const accepted = this.#countNewIncomingBytes(start, end);
    const segments = this.#incomingSegments.concat({
      offset: start,
      data: start === offset ? data : data.subarray(start - offset),
    });
    segments.sort((a, b) => a.offset - b.offset);
    const normalized: IncomingStreamSegment[] = [];
    for (const segment of segments) {
      const segmentStart = Math.max(segment.offset, this.#incomingOffset);
      const segmentEnd = segment.offset + segment.data.byteLength;
      if (segmentEnd <= segmentStart) continue;
      const last = normalized[normalized.length - 1];
      const coveredUntil =
        last === undefined ? this.#incomingOffset : last.offset + last.data.byteLength;
      if (segmentEnd <= coveredUntil) continue;
      const appendOffset = Math.max(segmentStart, coveredUntil);
      normalized.push({
        offset: appendOffset,
        data:
          appendOffset === segment.offset
            ? segment.data
            : segment.data.subarray(appendOffset - segment.offset),
      });
    }
    this.#incomingSegments = normalized;
    return accepted;
  }
  #countNewIncomingBytes(start: number, end: number): number {
    let cursor = start;
    let accepted = 0;
    for (const segment of this.#incomingSegments) {
      const segmentStart = Math.max(segment.offset, this.#incomingOffset);
      const segmentEnd = segment.offset + segment.data.byteLength;
      if (segmentEnd <= cursor) continue;
      if (segmentStart > cursor) {
        const gapEnd = Math.min(segmentStart, end);
        if (gapEnd > cursor) accepted += gapEnd - cursor;
      }
      cursor = Math.max(cursor, segmentEnd);
      if (cursor >= end) break;
    }
    if (cursor < end) accepted += end - cursor;
    return accepted;
  }
  #flushIncomingSegments(): void {
    for (;;) {
      const segment = this.#incomingSegments[0];
      if (segment === undefined || segment.offset > this.#incomingOffset) break;
      this.#incomingSegments.shift();
      const skip = this.#incomingOffset - segment.offset;
      if (skip >= segment.data.byteLength) continue;
      const chunk = skip === 0 ? segment.data : segment.data.subarray(skip);
      this.#incoming.push(chunk);
      this.#incomingOffset += chunk.byteLength;
    }
    if (this.#incomingFinOffset !== null && this.#incomingOffset >= this.#incomingFinOffset) {
      this.#incoming.close();
      this.#maybeClose();
    }
  }
  #refreshAccumulatedStats(): void {
    let bytes = 0;
    for (const segment of this.#incomingSegments) bytes += segment.data.byteLength;
    this.#stats.bytesAccumulated = bytes;
    this.#stats.maxBytesAccumulated = Math.max(this.#stats.maxBytesAccumulated, bytes);
  }
  [quicStreamInternals.resetFromConnection](errorCode: number): void {
    const error = new Error(`QUIC stream reset: ${errorCode}`);
    if (!this.#readStopped) this.#incoming.error(error);
    publishQuicTopic('quic.stream.reset', {
      stream: this,
      connection: this.#connection,
      error,
      errorCode,
    });
    deferAfterNativeCallback(() =>
      this.dispatchEvent(
        new QuicStreamResetEvent('reset', {
          error,
          errorCode,
        }),
      ),
    );
    if (this.#readStopped) {
      this.#maybeClose();
      return;
    }
    this.#finish(error);
  }
  [quicStreamInternals.blockedFromConnection](): void {
    deferAfterNativeCallback(() =>
      this.dispatchEvent(
        new QuicStreamBlockedEvent('blocked', {
          stream: this,
          connection: this.#connection,
          streamId: this.id,
        }),
      ),
    );
  }
  [quicStreamInternals.stopSendingFromConnection](errorCode: number): void {
    this.#writeStopped = true;
    this.writer[quicBytesWriterInternals.closeFromStopSending]();
    deferAfterNativeCallback(() =>
      this.dispatchEvent(new QuicStopSendingEvent('stopsending', { errorCode })),
    );
  }
  [quicStreamInternals.stopSendingSentFromConnection](errorCode: number): void {
    deferAfterNativeCallback(() =>
      this.dispatchEvent(new QuicStopSendingEvent('stopsending', { errorCode })),
    );
  }
  [quicStreamInternals.writerClosed](): boolean {
    return this.writer.closed;
  }
  [quicStreamInternals.recordQueuedWrite](bytes: number): void {
    this.#stats.bytesSent += bytes;
    this.#stats.maxOffsetSent += bytes;
    this.#stats.maxOffset = this.#stats.maxOffsetSent;
  }
  [quicStreamInternals.recordAck](offset: number, datalen: number): void {
    this.#stats.ackedAt = Date.now();
    this.#stats.bytesAcked += datalen;
    this.#stats.maxOffsetAcked = Math.max(this.#stats.maxOffsetAcked, offset + datalen);
  }
  [quicStreamInternals.closeFromConnection](
    error?: Error,
    appErrorCode: number | null = null,
  ): void {
    this.#closeErrorCode ??= appErrorCode;
    if (
      error !== undefined &&
      (this.#incomingFinOffset === null || this.#incomingOffset < this.#incomingFinOffset)
    ) {
      this.#incoming.error(error);
    } else {
      this.#incoming.close();
    }
    this.#finish(error);
  }
  #closeReadable(): void {
    this.#incoming.close();
    this.#maybeClose();
  }
  #closeWritable(): void {
    this.#maybeClose();
  }
  #readEofConsumed(): boolean {
    return this.#incomingFinOffset !== null && this.#incomingOffset >= this.#incomingFinOffset;
  }
  #maybeClose(): void {
    if (this.#writeStopped) return;
    const readClosed = !this.#readableSide || this.reader.closed || this.#readEofConsumed();
    const writeClosed = !this.#writableSide || this.writer.closed;
    if (readClosed && writeClosed) this.#finish();
  }
  #finish(error?: Error): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#stats.destroyedAt = Date.now();
    this.#connection[quicConnectionInternals.removeStream](this);
    publishQuicTopic('quic.stream.closed', {
      stream: this,
      connection: this.#connection,
      error,
      stats: this.stats,
    });
    deferAfterNativeCallback(() => this.dispatchEvent(new Event('close')));
  }
}

export { quicBytesWriterInternals, quicStreamInternals } from './core.ts';
export type { QuicStreamStats } from './core.ts';
