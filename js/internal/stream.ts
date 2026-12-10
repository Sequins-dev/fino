/**
 * fino:stream — channel-backed readers, writers, and byte I/O endpoints.
 *
 * Three public endpoint levels share the same delivery model:
 *
 *   Reader<T> / Writer<T>
 *     Generic async producers/consumers of any value type T. They are stable
 *     facades over state that owns ordering, back-pressure, closure, and error
 *     propagation. Reader also implements the async iterator protocol.
 *     Channel is the one in-memory value queue behind both endpoints. Its
 *     `highWaterMark` and `size()` choose the policy: the default `0` is a
 *     rendezvous where each write waits for a read, a finite mark bounds queued
 *     values or bytes, and UnboundedChannel (`Infinity`) lets producers run
 *     ahead. Channel also exposes direct `send`/`trySend`/`receive` with
 *     abort signals for protocol code that needs synchronous admission.
 *
 *   BytesReader extends Reader<Uint8Array>
 *   BytesWriter extends Writer<ArrayBuffer | ArrayBufferView>
 *     Byte specializations. BytesReader adds structural read primitives and
 *     direct reads into caller-owned views. `read(n)` returns stable owned
 *     bytes; `readInto(view)` borrows the exact caller view until settlement.
 *     A byte write need not correspond to one byte read: state preserves a
 *     continuous byte sequence while satisfying independently sized operations.
 *
 *   BytesChannel / BufferedBytesChannel / UnboundedBytesChannel
 *     One byte endpoint contract with different storage policies. BytesChannel
 *     is a storage-free rendezvous: reserve returns exactly the reader's
 *     readInto view. BufferedBytesChannel owns one capacity-sized segment.
 *     UnboundedBytesChannel appends capacity-sized segments as needed.
 *
 *   FdReader / FdWriter   — libc read(2) / write(2)
 *   TlsReader / TlsWriter — SSL_read / SSL_write (in fino:tls)
 *     Concrete I/O implementations extending the buffered variants. Each
 *     implements one template method (doPullInto / doFlush) with the syscall loop.
 *
 *
 * ## Transforms are external
 *
 * Channels deliver values; they do not map one type to another. Mapping,
 * filtering, framing, and decoding use ordinary async iterables. Reader.from()
 * wraps a transformed iterable when another Reader endpoint is useful.
 *
 * ## The close() contract
 *
 * Reader.close() stops new source operations immediately, invokes onClose to
 * cancel an active read, and resolves queued reads without entering the source.
 * Writer.close() stops new writes immediately, drains operations admitted before
 * close in FIFO order, flushes buffered writers, and then invokes onClose. Both
 * methods are idempotent and every caller observes the same cleanup promise.
 * All close() call sites must use await.
 *
 * ## The fd and split-socket pattern
 *
 * FdReader and FdWriter do not own their fd — they borrow it. The onClose
 * callback handles fd cleanup. Socket.split() wires the callbacks so that:
 *   - FdReader's close calls shutdown(fd, SHUT_RD)
 *   - FdWriter's close calls shutdown(fd, SHUT_WR) + flush
 *   - When both have closed, the fd is close()'d
 *
 * ## Contributing
 *
 * I/O backends own their scenario-specific state and expose only the relevant
 * public endpoint. Incoming I/O exposes a Reader; outgoing I/O exposes a
 * Writer; duplex resources compose one state in each direction.
 *
 * ```ts no_run
 * import { BufferedBytesReader } from 'fino:stream';
 * console.log(typeof BufferedBytesReader.over);
 * ```
 *
 * @internal
 */
import { Pointer } from 'fino:ffi';
import { decodeUtf8 } from 'internal:encoding';
import { lib as streamLib } from 'internal:io/stream';
import { readErrno } from 'internal:io/platform';
import { os } from 'internal:process';
import { Stat } from 'internal:file/stat';
import * as loop from 'internal:runtime/loop';
const LF_DELIMITER = new Uint8Array([10]);
const SKIP_CHUNK_SIZE = 65536;
const EAGAIN = os === 'darwin' ? 35 : 11;
const lib = streamLib;
// iovec layout on 64-bit: { void *iov_base (8 bytes), size_t iov_len (8 bytes) }
const IOVEC_SIZE = 16;
const MAX_IOV = 16;
const F_GETFL = 3;
const O_NONBLOCK = os === 'darwin' ? 4 : 2048;
function getErrno(): number {
  return readErrno(lib);
}
// ---------------------------------------------------------------------------
// Reader<T> — generic async producer of values
// ---------------------------------------------------------------------------
/**
 * Cleanup callback invoked when a `Reader` closes.
 *
 * The callback may perform synchronous or asynchronous cleanup. `Reader`
 * invokes it at most once, and `close()` rejects if the callback throws or
 * returns a rejected promise.
 */
/** Result of a reader pull: either one delivered value or clean end-of-stream. */
export type ReadResult<T> = { done: false; value: T } | { done: true; value: undefined };
const READ_DONE: ReadResult<never> = Object.freeze({ done: true, value: undefined });
function readResult<T>(value: T): ReadResult<T> {
  return { done: false, value };
}
/** Error reported to a producer when its paired reader terminates early. */
export class ChannelCancelledError extends Error {
  constructor(message = 'Channel reader closed before delivery completed') {
    super(message);
    this.name = 'ChannelCancelledError';
  }
}
export type ReaderCloseCallback = (error?: Error) => void | Promise<void>;
/** Cleanup callback invoked when a `Writer` closes. */
export type WriterCloseCallback = (error?: Error) => void | Promise<void>;
/**
 * Options for byte-reader pull operations.
 *
 * `maxBytes` bounds the returned chunk size. `signal` lets backends cancel a
 * pending source read without consuming future bytes for an abandoned caller.
 * Every structural read method (`read`, `readAtMost`, `readExactly`, `readByte`,
 * `readUntil`) accepts this object; a bare number is shorthand for `maxBytes`.
 *
 * ```ts no_run
 * import { FdReader } from 'fino:stream';
 *
 * const reader = new FdReader(0, () => {});
 * const controller = new AbortController();
 * setTimeout(() => controller.abort(new Error('slow input')), 1000);
 * const result = await reader.read({ maxBytes: 4096, signal: controller.signal });
 * console.log(result.done ? 'eof' : result.value.byteLength);
 * ```
 */
export interface BytesReadOptions {
  /**
   * Upper bound on the number of bytes a single read may return.
   *
   * The reader is free to return fewer bytes, and never returns more. Omitting
   * it lets each method choose its own default: 64 KiB for `read`, one byte for
   * `readByte`, and the exact requested count for `readExactly`.
   */
  maxBytes?: number;
  /**
   * Abort signal that cancels the read.
   *
   * The signal is checked before each underlying source pull, so an
   * already-aborted signal rejects before any bytes are touched and an abort
   * that lands between chunks stops a multi-chunk structural read. The rejection
   * carries the signal's `reason`. Passing `null` is equivalent to omitting it.
   */
  signal?: AbortSignal | null;
}
function normalizeMaxBytes(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 0)
    throw new RangeError(`${label} must be a non-negative integer`);
  return value;
}
function normalizeReadOptions(input?: number | BytesReadOptions): BytesReadOptions {
  if (input === undefined) return {};
  if (typeof input === 'number') return { maxBytes: normalizeMaxBytes(input, 'maxBytes') };
  const out: BytesReadOptions = {};
  if (input.maxBytes !== undefined) out.maxBytes = normalizeMaxBytes(input.maxBytes, 'maxBytes');
  if (input.signal !== undefined) out.signal = input.signal;
  return out;
}
interface ReaderQueueState {
  queue: ChannelSequence;
  closed: () => boolean;
}
const readerQueues = new WeakMap<object, ReaderQueueState>();
function queueReaderOperation<R>(
  reader: object,
  operation: () => Promise<R>,
  closedValue: () => R,
): Promise<R> {
  const state = readerQueues.get(reader)!;
  if (state.closed()) return Promise.resolve(closedValue());
  return state.queue.run(() => (state.closed() ? Promise.resolve(closedValue()) : operation()));
}
interface WriterQueueState {
  queue: ChannelSequence;
  closed: () => boolean;
  pending: number;
}
const writerQueues = new WeakMap<object, WriterQueueState>();
function queueWriterOperation<R>(writer: object, operation: () => Promise<R>): Promise<R> {
  const state = writerQueues.get(writer)!;
  if (state.closed()) return Promise.reject(new Error('Writer is closed'));
  state.pending++;
  return state.queue.run(operation).then(
    (value) => {
      state.pending--;
      return value;
    },
    (error) => {
      state.pending--;
      throw error;
    },
  );
}
function queueWriterClose(writer: object, operation: () => Promise<void>): Promise<void> {
  return writerQueues.get(writer)!.queue.run(operation);
}

/**
 * Channel-backed operation sequence used by subclass-defined endpoints.
 *
 * State-backed endpoints put ordering in their state directly. Subclass-defined
 * endpoints feed their operations through a rendezvous channel so they retain
 * the same ordering contract without a parallel queue implementation.
 */
class ChannelSequence {
  #channel = new Channel<() => Promise<void>>();
  constructor() {
    void this.#consume();
  }
  run<T>(operation: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const accepted = this.#channel.writer.write(async () => {
        try {
          resolve(await operation());
        } catch (error) {
          reject(error);
        }
      });
      void accepted.catch(reject);
    });
  }
  async #consume(): Promise<void> {
    for await (const operation of this.#channel.reader) await operation();
  }
}
/** Internal state consumed by the public `Reader` facade. */
export interface ReadableState<T, Options = void> {
  read(options?: Options): Promise<ReadResult<T>>;
  closeReader(error?: Error): void | Promise<void>;
}
/** Internal state consumed by the public `Writer` facade. */
export interface WritableState<T> {
  write(value: T): Promise<void>;
  flush(): Promise<void>;
  closeWriter(error?: Error): Promise<void>;
}
/** Internal byte-readable state used by `BytesReader`. */
export interface BytesReadableState extends ReadableState<Uint8Array, number | BytesReadOptions> {
  readInto(
    buffer: ArrayBufferView,
    options?: Omit<BytesReadOptions, 'maxBytes'>,
  ): Promise<ReadResult<number>>;
}
/** Internal byte-writable state with direct writable-region acquisition. */
export interface BytesWritableState extends WritableState<ArrayBuffer | ArrayBufferView> {
  reserve(): Promise<Uint8Array>;
  commit(bytesWritten: number): void;
}

interface ByteReadRequest {
  buffer: Uint8Array;
  returnsBytes: boolean;
  resolve(value: ReadResult<Uint8Array | number>): void;
  reject(error: unknown): void;
}

/**
 * Zero-capacity byte rendezvous used between a byte producer and consumer.
 *
 * `readInto()` supplies the storage. `reserve()` waits for the oldest read and
 * returns that exact region to the producer; `commit()` publishes its filled
 * prefix. The state never allocates or retains a byte buffer of its own.
 *
 * @internal
 */
export class BytesChannelState implements BytesReadableState, BytesWritableState {
  #reads: ByteReadRequest[] = [];
  #reserves: Array<{
    resolve(buffer: Uint8Array): void;
    reject(error: unknown): void;
  }> = [];
  #active: ByteReadRequest | null = null;
  #readerClosed = false;
  #readerError: Error | null = null;
  #writerClosed = false;
  #writerError: Error | null = null;

  read(options?: number | BytesReadOptions): Promise<ReadResult<Uint8Array>> {
    const maxBytes = normalizeReadOptions(options).maxBytes ?? 65536;
    if (maxBytes === 0) return Promise.resolve(readResult(new Uint8Array(0)));
    const buffer = new Uint8Array(maxBytes);
    return new Promise((resolve, reject) => {
      this.#enqueue({
        buffer,
        returnsBytes: true,
        resolve: (value) => resolve(value as ReadResult<Uint8Array>),
        reject,
      });
    });
  }

  readInto(buffer: ArrayBufferView): Promise<ReadResult<number>> {
    if (!ArrayBuffer.isView(buffer))
      return Promise.reject(new TypeError('readInto buffer must be a view'));
    const destination = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    if (destination.byteLength === 0) return Promise.resolve(readResult(0));
    return new Promise((resolve, reject) => {
      this.#enqueue({
        buffer: destination,
        returnsBytes: false,
        resolve: (value) => resolve(value as ReadResult<number>),
        reject,
      });
    });
  }

  #enqueue(request: ByteReadRequest): void {
    if (this.#writerError !== null) return request.reject(this.#writerError);
    if (this.#readerClosed || this.#writerClosed)
      return request.resolve(READ_DONE as ReadResult<Uint8Array | number>);
    this.#reads.push(request);
    this.#pump();
  }

  reserve(): Promise<Uint8Array> {
    if (this.#writerError !== null) return Promise.reject(this.#writerError);
    if (this.#readerClosed) return Promise.reject(this.#readerError ?? new ChannelCancelledError());
    if (this.#writerClosed) return Promise.reject(new Error('Writer is closed'));
    return new Promise((resolve, reject) => {
      this.#reserves.push({ resolve, reject });
      this.#pump();
    });
  }

  commit(bytesWritten: number): void {
    const request = this.#active;
    if (request === null) throw new Error('No active byte reservation');
    bytesWritten = normalizeMaxBytes(bytesWritten, 'bytesWritten');
    if (bytesWritten > request.buffer.byteLength)
      throw new RangeError('commit exceeds reserved capacity');
    this.#active = null;
    if (bytesWritten === 0) {
      this.#reads.unshift(request);
      this.#pump();
      return;
    }
    request.resolve(
      readResult(request.returnsBytes ? request.buffer.subarray(0, bytesWritten) : bytesWritten),
    );
    this.#pump();
  }

  #pump(): void {
    if (this.#active !== null) return;
    const read = this.#reads.shift();
    const reserve = this.#reserves.shift();
    if (read === undefined || reserve === undefined) {
      if (read !== undefined) this.#reads.unshift(read);
      if (reserve !== undefined) this.#reserves.unshift(reserve);
      return;
    }
    this.#active = read;
    reserve.resolve(read.buffer);
  }

  async write(value: ArrayBuffer | ArrayBufferView): Promise<void> {
    const source = ArrayBuffer.isView(value)
      ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      : new Uint8Array(value);
    let offset = 0;
    while (offset < source.byteLength) {
      const region = await this.reserve();
      const n = Math.min(region.byteLength, source.byteLength - offset);
      region.set(source.subarray(offset, offset + n));
      this.commit(n);
      offset += n;
    }
  }

  flush(): Promise<void> {
    return Promise.resolve();
  }

  closeReader(error?: Error): void {
    if (this.#readerClosed) return;
    this.#readerClosed = true;
    this.#readerError = error ?? null;
    const reason = error ?? new ChannelCancelledError();
    for (const request of this.#reads.splice(0)) {
      if (error === undefined) request.resolve(READ_DONE);
      else request.reject(error);
    }
    for (const reserve of this.#reserves.splice(0)) reserve.reject(reason);
    if (this.#active !== null) {
      this.#active.reject(reason);
      this.#active = null;
    }
  }

  closeWriter(error?: Error): Promise<void> {
    if (this.#writerClosed) return Promise.resolve();
    this.#writerClosed = true;
    this.#writerError = error ?? null;
    const reason = error ?? new Error('Writer is closed');
    for (const reserve of this.#reserves.splice(0)) reserve.reject(reason);
    if (this.#active !== null) {
      const request = this.#active;
      this.#active = null;
      if (error === undefined) request.resolve(READ_DONE);
      else request.reject(error);
    }
    for (const request of this.#reads.splice(0)) {
      if (error === undefined) request.resolve(READ_DONE);
      else request.reject(error);
    }
    return Promise.resolve();
  }
}

interface ByteSegment {
  buffer: Uint8Array;
  committed: number;
  offset: number;
}

/** Byte-buffered channel state with capacity measured in bytes. @internal */
export class BufferedBytesChannelState implements BytesReadableState, BytesWritableState {
  protected readonly capacity: number;
  protected readonly growable: boolean;
  #available: ByteSegment[] = [];
  #committed: ByteSegment[] = [];
  #reads: ByteReadRequest[] = [];
  #reserves: Array<{ resolve(buffer: Uint8Array): void; reject(error: unknown): void }> = [];
  #reservation: ByteSegment | null = null;
  #readerClosed = false;
  #readerError: Error | null = null;
  #writerClosed = false;
  #writerError: Error | null = null;
  #closeWaiters: Array<{ resolve(): void; reject(error: unknown): void }> = [];

  constructor(capacity: number = 65536, options: { growable?: boolean } = {}) {
    capacity = normalizeMaxBytes(capacity, 'capacity');
    if (capacity === 0) throw new RangeError('capacity must be greater than zero');
    this.capacity = capacity;
    this.growable = options.growable ?? false;
    if (!this.growable) this.#available.push(this.#allocate());
  }

  #allocate(): ByteSegment {
    return { buffer: new Uint8Array(this.capacity), committed: 0, offset: 0 };
  }

  #recycle(segment: ByteSegment): void {
    segment.committed = 0;
    segment.offset = 0;
    if (!this.growable) this.#available.push(segment);
    this.#pumpReserves();
  }

  read(options?: number | BytesReadOptions): Promise<ReadResult<Uint8Array>> {
    const maxBytes = normalizeReadOptions(options).maxBytes ?? 65536;
    if (maxBytes === 0) return Promise.resolve(readResult(new Uint8Array(0)));
    if (this.#readerClosed) return Promise.resolve(READ_DONE);
    return new Promise((resolve, reject) => {
      this.#reads.push({
        buffer: new Uint8Array(maxBytes),
        returnsBytes: true,
        resolve: (value) => resolve(value as ReadResult<Uint8Array>),
        reject,
      });
      this.#pumpReads();
    });
  }

  readInto(buffer: ArrayBufferView): Promise<ReadResult<number>> {
    if (!ArrayBuffer.isView(buffer))
      return Promise.reject(new TypeError('readInto buffer must be a view'));
    const destination = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    if (destination.byteLength === 0) return Promise.resolve(readResult(0));
    if (this.#readerClosed) return Promise.resolve(READ_DONE);
    return new Promise((resolve, reject) => {
      this.#reads.push({
        buffer: destination,
        returnsBytes: false,
        resolve: (value) => resolve(value as ReadResult<number>),
        reject,
      });
      this.#pumpReads();
    });
  }

  reserve(): Promise<Uint8Array> {
    if (this.#writerError !== null) return Promise.reject(this.#writerError);
    if (this.#readerClosed) return Promise.reject(this.#readerError ?? new ChannelCancelledError());
    if (this.#writerClosed) return Promise.reject(new Error('Writer is closed'));
    return new Promise((resolve, reject) => {
      this.#reserves.push({ resolve, reject });
      this.#pumpReserves();
    });
  }

  #pumpReserves(): void {
    if (this.#reservation !== null || this.#reserves.length === 0) return;
    const segment = this.growable ? this.#allocate() : this.#available.shift();
    if (segment === undefined) return;
    this.#reservation = segment;
    this.#reserves.shift()!.resolve(segment.buffer);
  }

  commit(bytesWritten: number): void {
    const segment = this.#reservation;
    if (segment === null) throw new Error('No active byte reservation');
    bytesWritten = normalizeMaxBytes(bytesWritten, 'bytesWritten');
    if (bytesWritten > segment.buffer.byteLength)
      throw new RangeError('commit exceeds reserved capacity');
    this.#reservation = null;
    if (bytesWritten === 0) this.#recycle(segment);
    else {
      segment.committed = bytesWritten;
      this.#committed.push(segment);
      this.#pumpReads();
    }
    this.#pumpReserves();
  }

  #pumpReads(): void {
    while (this.#reads.length > 0 && this.#committed.length > 0) {
      const request = this.#reads.shift()!;
      if (request.returnsBytes) {
        const segment = this.#committed[0]!;
        const n = Math.min(request.buffer.byteLength, segment.committed - segment.offset);
        request.buffer.set(segment.buffer.subarray(segment.offset, segment.offset + n));
        segment.offset += n;
        if (segment.offset === segment.committed) {
          this.#committed.shift();
          this.#recycle(segment);
        }
        request.resolve(readResult(request.buffer.subarray(0, n)));
        continue;
      }
      let written = 0;
      while (written < request.buffer.byteLength && this.#committed.length > 0) {
        const segment = this.#committed[0]!;
        const n = Math.min(request.buffer.byteLength - written, segment.committed - segment.offset);
        request.buffer.set(segment.buffer.subarray(segment.offset, segment.offset + n), written);
        written += n;
        segment.offset += n;
        if (segment.offset === segment.committed) {
          this.#committed.shift();
          this.#recycle(segment);
        }
      }
      request.resolve(readResult(written));
    }
    if (this.#writerClosed && this.#reservation === null && this.#committed.length === 0) {
      for (const request of this.#reads.splice(0)) {
        if (this.#writerError === null) request.resolve(READ_DONE);
        else request.reject(this.#writerError);
      }
      for (const waiter of this.#closeWaiters.splice(0)) waiter.resolve();
    }
  }

  async write(value: ArrayBuffer | ArrayBufferView): Promise<void> {
    const source = ArrayBuffer.isView(value)
      ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
      : new Uint8Array(value);
    let offset = 0;
    while (offset < source.byteLength) {
      const region = await this.reserve();
      const n = Math.min(region.byteLength, source.byteLength - offset);
      region.set(source.subarray(offset, offset + n));
      this.commit(n);
      offset += n;
    }
  }

  flush(): Promise<void> {
    return Promise.resolve();
  }

  closeReader(error?: Error): void {
    if (this.#readerClosed) return;
    this.#readerClosed = true;
    this.#readerError = error ?? null;
    const reason = error ?? new ChannelCancelledError();
    for (const request of this.#reads.splice(0)) {
      if (error === undefined) request.resolve(READ_DONE);
      else request.reject(error);
    }
    for (const reserve of this.#reserves.splice(0)) reserve.reject(reason);
    if (this.#reservation !== null) {
      const segment = this.#reservation;
      this.#reservation = null;
      this.#recycle(segment);
    }
    this.#committed = [];
    for (const waiter of this.#closeWaiters.splice(0)) waiter.reject(reason);
  }

  closeWriter(error?: Error): Promise<void> {
    if (this.#writerClosed) return Promise.resolve();
    this.#writerClosed = true;
    this.#writerError = error ?? null;
    for (const reserve of this.#reserves.splice(0))
      reserve.reject(error ?? new Error('Writer is closed'));
    if (this.#reservation !== null) {
      const segment = this.#reservation;
      this.#reservation = null;
      this.#recycle(segment);
    }
    this.#pumpReads();
    if (this.#committed.length === 0) return Promise.resolve();
    return new Promise((resolve, reject) => this.#closeWaiters.push({ resolve, reject }));
  }
}

/** Producer-ahead buffered byte state backed by capacity-sized segments. @internal */
export class UnboundedBytesChannelState extends BufferedBytesChannelState {
  constructor(capacity: number = 65536) {
    super(capacity, { growable: true });
  }
}
/**
 * Pull endpoint for an asynchronous value source.
 *
 * Reader delegates delivery, ordering, and closure to shared state and exposes
 * the async iterator protocol. `Reader.from()` adapts an async iterable without
 * adding transformation semantics to channels.
 *
 * ```js
 * import { Reader } from 'fino:stream';
 * class OnceReader extends Reader {
 *   value = 'hello';
 *   async read() {
 *     const value = this.value;
 *     this.value = null;
 *     return value === null
 *       ? { done: true, value: undefined }
 *       : { done: false, value };
 *   }
 * }
 * const reader = new OnceReader();
 * for await (const value of reader) console.log(value);
 * ```
 *
 * @typeParam T Value type produced by `read()`.
 */
export class Reader<T, Options = void> implements AsyncIterator<T> {
  /**
   * Private property `#closed` used by `Reader`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #closed = undefined;
   *
   *   readInternalState() {
   *     return this.#closed;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #closed = false;
  #closePromise: Promise<void> | null = null;
  /**
   * Private property `#onClose` used by `Reader`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #onClose = undefined;
   *
   *   readInternalState() {
   *     return this.#onClose;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #onClose: ReaderCloseCallback;
  #state: ReadableState<T, Options> | null;
  /**
   * Create a reader with an optional close callback.
   *
   * The callback defaults to a no-op and is invoked at most once, the first time
   * `close()` is awaited or when iteration reaches EOF. Callback errors reject
   * the close operation.
   *
   * ```js
   * import { Reader } from 'fino:stream';
   * const reader = new Reader(() => console.log('closed'));
   * await reader.close();
   * ```
   *
   * @param stateOrClose Shared state or an optional cleanup callback.
   */
  constructor(stateOrClose: ReadableState<T, Options> | ReaderCloseCallback = () => {}) {
    this.#state = typeof stateOrClose === 'function' ? null : stateOrClose;
    this.#onClose =
      typeof stateOrClose === 'function'
        ? stateOrClose
        : (error) => stateOrClose.closeReader(error);
    if (this.#state === null)
      readerQueues.set(this, { queue: new ChannelSequence(), closed: () => this.#closed });
  }
  /** Wrap an async iterable in the standard pull-based reader facade. */
  static from<T>(source: AsyncIterable<T>): Reader<T> {
    const iterator = source[Symbol.asyncIterator]();
    return new Reader<T>({
      async read() {
        const result = await iterator.next();
        return result.done ? READ_DONE : readResult(result.value);
      },
      async closeReader(error) {
        if (error !== undefined) await iterator.throw?.(error);
        else await iterator.return?.();
      },
    });
  }
  /**
   * Whether the reader has been closed.
   *
   * The flag flips before the close callback is awaited. It remains false while
   * the reader is open, even if EOF has not yet been checked.
   *
   * ```js
   * import { Reader } from 'fino:stream';
   * const reader = Reader.from((async function* () {})());
   * console.log(reader.closed);
   * await reader.close();
   * console.log(reader.closed);
   * ```
   *
   * @returns True after `close()` starts.
   */
  get closed(): boolean {
    return this.#closed;
  }
  /**
   * Pull the next value from the state as an explicit iterator result.
   *
   * ```js
   * import { Reader } from 'fino:stream';
   * const reader = Reader.from((async function* () {})());
   * console.log(await reader.read());
   * ```
   *
   * @returns A value result, or a result with `done: true` at clean EOF.
   */
  read(options?: Options): Promise<ReadResult<T>> {
    if (this.#closed) return Promise.resolve(READ_DONE);
    if (this.#state === null) return Promise.reject(new Error('Reader has no channel state'));
    return this.#state.read(options);
  }
  /**
   * Close the reader and run its close callback once.
   *
   * Multiple calls are safe; only the first one invokes `onClose`. The method
   * does not call `read()` and does not require EOF. Callback failures reject
   * the returned promise. On channel-backed readers, an omitted error is clean
   * early cancellation; providing an error propagates that error upstream.
   *
   * ```js
   * import { Reader } from 'fino:stream';
   * const reader = Reader.from((async function* () {})());
   * await reader.close();
   * await reader.close();
   * ```
   *
   * @param error Optional consumer failure to propagate to the writer.
   * @returns A promise that resolves after cleanup.
   */
  close(error?: Error): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    this.#closed = true;
    try {
      this.#closePromise = Promise.resolve(this.#onClose(error));
    } catch (error) {
      this.#closePromise = Promise.reject(error);
    }
    return this.#closePromise;
  }
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
  /**
   * Advance the async iterator.
   *
   * `next()` calls `read()`. When `read()` returns a done result, the reader is
   * closed. Source errors or close callback
   * errors reject the returned promise.
   *
   * ```js
   * import { Reader } from 'fino:stream';
   * const reader = Reader.from((async function* () {})());
   * const result = await reader.next();
   * console.log(result.done);
   * ```
   *
   * @returns The next iterator result.
   */
  async next(): Promise<IteratorResult<T>> {
    const result = await this.read();
    if (result.done) {
      await this.close();
    }
    return result;
  }
  /**
   * Return this reader as its own async iterator.
   *
   * This enables `for await` consumption without allocating a wrapper iterator.
   *
   * ```js
   * import { Reader } from 'fino:stream';
   * const reader = Reader.from((async function* () {})());
   * console.log(reader[Symbol.asyncIterator]() === reader);
   * ```
   *
   * @returns This reader.
   */
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return this;
  }
}
// ---------------------------------------------------------------------------
// BytesReader extends Reader<Uint8Array> — structural byte read API
// ---------------------------------------------------------------------------
/**
 * Abstract byte-stream reader with structural read helpers.
 *
 * Subclasses implement `doReadInto(buffer, options)` and fill caller-provided
 * storage, returning the written byte count as a `ReadResult` or a done result
 * on EOF.
 * `readExactly()`, `readUntil()`, and `readByte()` are
 * built on that hook and avoid over-fetching. If EOF interrupts an unbuffered
 * structural read, partially consumed bytes are stashed and replayed on the
 * next read operation. `onConsume(bytes)` is invoked only after bytes are
 * delivered to the caller, which lets transports such as QUIC return receive
 * credit when application code actually pulls buffered data.
 *
 * ```js
 * import { BytesReader } from 'fino:stream';
 * class MemoryReader extends BytesReader {
 *   data = new Uint8Array([65, 10]);
 *   async doReadInto(buffer) {
 *     if (this.data.byteLength === 0) return { done: true, value: undefined };
 *     const n = Math.min(buffer.byteLength, this.data.byteLength);
 *     buffer.set(this.data.subarray(0, n));
 *     this.data = this.data.subarray(n);
 *     return { done: false, value: n };
 *   }
 * }
 * console.log(await new MemoryReader().readByte());
 * ```
 */
export class BytesReader extends Reader<Uint8Array> {
  // Bytes stashed by readExactly/readUntil on EOF before their condition was
  // met. Returned on the next read call so no data is lost. BufferedBytesReader
  // overrides readExactly/readUntil with peek-based semantics that don't need
  // this, but the stash ensures correctness for any unbuffered BytesReader subclass.
  /**
   * Private property `#stash` used by `BytesReader`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #stash = undefined;
   *
   *   readInternalState() {
   *     return this.#stash;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #stash: Uint8Array | null = null;
  #byteState: BytesReadableState | null;
  constructor(stateOrClose: BytesReadableState | ReaderCloseCallback = () => {}) {
    super(
      typeof stateOrClose === 'function'
        ? stateOrClose
        : (error) => stateOrClose.closeReader(error),
    );
    this.#byteState = typeof stateOrClose === 'function' ? null : stateOrClose;
  }
  /**
   * Read bytes from the underlying source.
   *
   * Implementations fill at most `buffer.byteLength` bytes, may fill fewer, and
   * return the number written in a value result or a done result on EOF.
   * Backends should avoid returning zero when possible because structural
   * helpers may need to retry.
   *
   * ```js
   * import { BytesReader } from 'fino:stream';
   * class EmptyBytes extends BytesReader {
   *   async doReadInto(_buffer) { return { done: true, value: undefined }; }
   * }
   * console.log(await new EmptyBytes().read());
   * ```
   *
   * @param buffer Destination storage supplied by the caller.
   * @returns A written-byte-count result, or a done result on EOF.
   */
  protected async doReadInto(
    buffer: Uint8Array,
    options?: BytesReadOptions,
  ): Promise<ReadResult<number>> {
    if (this.#byteState !== null) return this.#byteState.readInto(buffer, options);
    throw new Error('BytesReader has no byte state');
  }
  /**
   * Called after bytes are delivered to the public reader caller.
   *
   * The default implementation is a no-op. Protocol adapters can override this
   * to report backpressure progress, for example by extending QUIC stream and
   * connection flow-control credit. The hook is not called for bytes pulled
   * internally and then stashed after an incomplete structural read.
   *
   * @param bytes Number of bytes consumed by the caller-facing read operation.
   */
  protected onConsume(_bytes: number): void {}
  // Internal: drain the stash before calling doReadInto. Used by all structural
  // read methods so that bytes saved on a previous partial failure are replayed.
  /**
   * Private method `#fetch` used by `BytesReader`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #fetch() {
   *     return 'fetch';
   *   }
   *
   *   useInternalMethod() {
   *     return this.#fetch();
   *   }
   * }
   * ```
   *
   * @internal
   */
  #fetchInto(buffer: Uint8Array, options?: BytesReadOptions): Promise<ReadResult<number>> {
    if (options?.signal?.aborted) return Promise.reject(options.signal.reason);
    if (this.#stash !== null) {
      const s = this.#stash;
      const n = Math.min(s.byteLength, buffer.byteLength);
      buffer.set(s.subarray(0, n));
      if (n === s.byteLength) {
        this.#stash = null;
      } else {
        this.#stash = s.subarray(n);
      }
      return Promise.resolve(readResult(n));
    }
    return this.doReadInto(buffer, options);
  }
  async #fetch(maxBytes: number, options?: BytesReadOptions): Promise<Uint8Array | null> {
    const buffer = new Uint8Array(maxBytes);
    const result = await this.#fetchInto(buffer, options);
    if (result.done) return null;
    const n = result.value;
    if (n < 0 || n > buffer.byteLength) throw new RangeError('doReadInto returned invalid length');
    return buffer.subarray(0, n);
  }
  /**
   * Read one byte chunk.
   *
   * The default request size is 64 KiB, but subclasses may return fewer bytes.
   * Any bytes stashed by an earlier partial structural read are returned before
   * the underlying `doReadInto()` hook is called. The returned allocation is
   * owned by the caller and remains stable across later reads. A result with
   * `done: true` means EOF.
   *
   * ```js
   * import { BytesReader } from 'fino:stream';
   * class EmptyBytes extends BytesReader {
   *   async doReadInto(_buffer) { return { done: true, value: undefined }; }
   * }
   * console.log(await new EmptyBytes().read());
   * ```
   *
   * @returns An owned byte chunk result, or a done result on EOF.
   */
  read(options?: number | BytesReadOptions): Promise<ReadResult<Uint8Array>> {
    return queueReaderOperation(
      this,
      () => this.#readBytes(options),
      () => READ_DONE,
    );
  }
  async #readBytes(options?: number | BytesReadOptions): Promise<ReadResult<Uint8Array>> {
    const readOptions = normalizeReadOptions(options);
    const maxBytes = readOptions.maxBytes ?? 65536;
    if (maxBytes === 0) return readResult(new Uint8Array(0));
    const buffer = new Uint8Array(maxBytes);
    const result = await this.#fetchInto(buffer, readOptions);
    if (result.done) return READ_DONE;
    const n = result.value;
    if (n > 0) this.onConsume(n);
    return readResult(buffer.subarray(0, n));
  }
  /**
   * Read at most `maxBytes` bytes.
   *
   * This is a named convenience around `read({ maxBytes })` for protocols that
   * need explicit bounded consumption.
   *
   * @param maxBytes Maximum returned byte count.
   * @param options Optional abort signal.
   * @returns An owned byte chunk result, or a done result on EOF.
   */
  readAtMost(
    maxBytes: number,
    options: Omit<BytesReadOptions, 'maxBytes'> = {},
  ): Promise<ReadResult<Uint8Array>> {
    return this.read({
      ...options,
      maxBytes,
    });
  }
  /**
   * Read bytes directly into caller-provided view storage.
   *
   * The reader borrows the exact view, including its offset and length, until
   * the returned promise settles. The caller must not mutate or reuse that
   * region while the read is pending; the reader does not retain it afterward.
   * Returns the number of bytes written in a value result, or a done result on
   * EOF, and never writes
   * more than `buffer.byteLength`.
   *
   * The view's byte offset and length are preserved, allowing slices of pooled
   * or arena-allocated buffers to be filled without an intermediate copy.
   *
   * @param buffer Destination buffer view.
   * @param options Optional abort signal.
   * @returns A written-byte-count result, or a done result on EOF.
   */
  readInto(
    buffer: ArrayBufferView,
    options: Omit<BytesReadOptions, 'maxBytes'> = {},
  ): Promise<ReadResult<number>> {
    if (!ArrayBuffer.isView(buffer)) throw new TypeError('readInto buffer must be a view');
    const destination = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    if (destination.byteLength === 0) return Promise.resolve(readResult(0));
    return queueReaderOperation(
      this,
      async () => {
        const result = await this.#fetchInto(destination, options);
        if (!result.done) {
          const n = result.value;
          if (n < 0 || n > destination.byteLength)
            throw new RangeError('doReadInto returned invalid length');
          if (n > 0) this.onConsume(n);
        }
        return result;
      },
      () => READ_DONE,
    );
  }
  /**
   * Read exactly `n` bytes.
   *
   * Returns an empty array for `n === 0`. If EOF arrives before `n` bytes are
   * available, returns `null` and stashes bytes already read so the next read
   * operation can replay them. Buffered readers override this with atomic,
   * non-consuming failure semantics.
   *
   * ```js
   * import { BytesReader } from 'fino:stream';
   * class MemoryReader extends BytesReader {
   *   data = new Uint8Array([1, 2]);
   *   async doReadInto(buffer) {
   *     if (!this.data.byteLength) return { done: true, value: undefined };
   *     const n = Math.min(buffer.byteLength, this.data.byteLength);
   *     buffer.set(this.data.subarray(0, n));
   *     this.data = this.data.subarray(n);
   *     return { done: false, value: n };
   *   }
   * }
   * const reader = new MemoryReader();
   * console.log((await reader.readExactly(2))?.byteLength);
   * ```
   *
   * @param n Number of bytes required.
   * @returns Exactly `n` bytes, or `null` if EOF arrives first.
   */
  readExactly(n: number, options?: BytesReadOptions): Promise<Uint8Array | null> {
    return queueReaderOperation(
      this,
      () => this.#readExactly(n, options),
      () => null,
    );
  }
  async #readExactly(n: number, options?: BytesReadOptions): Promise<Uint8Array | null> {
    n = normalizeMaxBytes(n, 'n');
    if (n === 0) return new Uint8Array(0);
    const out = new Uint8Array(n);
    let off = 0;
    const readOptions = normalizeReadOptions(options);
    while (off < n) {
      const chunk = await this.#fetch(n - off, readOptions);
      if (chunk === null) {
        // Stash whatever was read so the caller can still see it on the next read.
        if (off > 0) this.#stash = out.subarray(0, off).slice();
        return null;
      }
      out.set(chunk, off);
      off += chunk.byteLength;
    }
    this.onConsume(n);
    return out;
  }
  /**
   * Read a single byte.
   *
   * The returned number is in the range 0 through 255. `null` indicates EOF.
   * Stashed bytes from a previous partial structural read are consumed before
   * the underlying source is queried.
   *
   * ```js
   * import { BytesReader } from 'fino:stream';
   * class OneByte extends BytesReader {
   *   done = false;
   *   async doReadInto(buffer) {
   *     if (this.done) return { done: true, value: undefined };
   *     this.done = true;
   *     buffer[0] = 97;
   *     return { done: false, value: 1 };
   *   }
   * }
   * console.log(await new OneByte().readByte());
   * ```
   *
   * @returns One byte as a number, or `null` on EOF.
   */
  readByte(options?: BytesReadOptions): Promise<number | null> {
    return queueReaderOperation(
      this,
      () => this.#readByte(options),
      () => null,
    );
  }
  async #readByte(options?: BytesReadOptions): Promise<number | null> {
    const readOptions = normalizeReadOptions(options);
    const c = await this.#fetch(1, readOptions);
    if (c === null || c.byteLength === 0) return null;
    this.onConsume(1);
    return c[0]!;
  }
  /**
   * Read through the first delimiter occurrence.
   *
   * The returned bytes include `delim`. An empty delimiter throws. EOF before
   * the delimiter returns `null`; bytes scanned before EOF are stashed for the
   * next read. Scanning more than `max` bytes without a delimiter throws.
   *
   * ```js
   * import { BytesReader } from 'fino:stream';
   * class MemoryReader extends BytesReader {
   *   data = new TextEncoder().encode('ok\\nrest');
   *   async doReadInto(buffer) {
   *     if (!this.data.byteLength) return { done: true, value: undefined };
   *     const n = Math.min(buffer.byteLength, this.data.byteLength);
   *     buffer.set(this.data.subarray(0, n));
   *     this.data = this.data.subarray(n);
   *     return { done: false, value: n };
   *   }
   * }
   * const line = await new MemoryReader().readUntil(new Uint8Array([10]));
   * console.log(new TextDecoder().decode(line));
   * ```
   *
   * @param delim Delimiter bytes to include in the returned chunk.
   * @param max Maximum bytes to scan before throwing. Defaults to 1 MiB.
   * @returns Bytes through the delimiter, or `null` on EOF before a match.
   */
  readUntil(
    delim: Uint8Array,
    max: number = 1 << 20,
    options?: BytesReadOptions,
  ): Promise<Uint8Array | null> {
    return queueReaderOperation(
      this,
      () => this.#readUntil(delim, max, options),
      () => null,
    );
  }
  async #readUntil(
    delim: Uint8Array,
    max: number,
    options?: BytesReadOptions,
  ): Promise<Uint8Array | null> {
    if (delim.byteLength === 0) throw new Error('readUntil: empty delimiter');
    max = normalizeMaxBytes(max, 'max');
    const readOptions = normalizeReadOptions(options);
    // Growable accumulator — starts at 256, doubles up to max.
    let buf = new Uint8Array(256);
    let len = 0;
    while (true) {
      const chunk = await this.#fetch(1, readOptions);
      if (chunk === null || chunk.byteLength === 0) {
        // Stash whatever was read so the caller can still see it on the next read.
        if (len > 0) this.#stash = buf.subarray(0, len).slice();
        return null;
      }
      const b = chunk[0]!;
      if (len >= buf.byteLength) {
        if (len >= max) throw new Error(`readUntil: max ${max} bytes exceeded`);
        const grown = new Uint8Array(Math.min(buf.byteLength * 2, max + 1));
        grown.set(buf);
        buf = grown;
      }
      buf[len++] = b;
      // Tail-match: compare the last delim.byteLength bytes against delim.
      if (len >= delim.byteLength) {
        const start = len - delim.byteLength;
        let match = true;
        for (let i = 0; i < delim.byteLength; i++) {
          if (buf[start + i] !== delim[i]) {
            match = false;
            break;
          }
        }
        if (match) {
          this.onConsume(len);
          return buf.subarray(0, len);
        }
      }
    }
  }
  /**
   * Bytes already held by this reader before another source pull is required.
   *
   * For the base unbuffered reader this only includes bytes stashed after a
   * partial structural read. Buffered readers include their chunk-list buffer.
   *
   * @returns Number of immediately buffered bytes.
   */
  get bufferedBytes(): number {
    return this.#stash?.byteLength ?? 0;
  }
}
// ---------------------------------------------------------------------------
// BufferedBytesReader extends BytesReader — upstream read coalescing
// ---------------------------------------------------------------------------
/**
 * Byte reader with a chunk-list buffer and upstream pull coalescing.
 *
 * The base `doReadInto()` implementation serves from buffered chunks and calls
 * `doPullInto()` only when the buffer is empty. Structural reads can therefore scan
 * cheaply while upstream backends pull larger chunks. `peek()`,
 * `scanBuffered()`, and `takeBuffered()` expose the current buffer for parsers
 * that need to inspect pipelined data without forcing another read.
 *
 * ```js
 * import { BufferedBytesReader, BytesReader } from 'fino:stream';
 * class EmptyBytes extends BytesReader { async doReadInto() { return { done: true, value: undefined }; } }
 * const reader = BufferedBytesReader.over(new EmptyBytes());
 * console.log(await reader.peek(1));
 * ```
 */
export abstract class BufferedBytesReader extends BytesReader {
  /**
   * Private property `#chunks` used by `BufferedBytesReader`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #chunks = undefined;
   *
   *   readInternalState() {
   *     return this.#chunks;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #chunks: Uint8Array[] = [];
  /**
   * Private property `#bufferedBytes` used by `BufferedBytesReader`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #bufferedBytes = undefined;
   *
   *   readInternalState() {
   *     return this.#bufferedBytes;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #bufferedBytes = 0;
  /**
   * Private property `#upstreamDone` used by `BufferedBytesReader`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #upstreamDone = undefined;
   *
   *   readInternalState() {
   *     return this.#upstreamDone;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #upstreamDone = false;
  /**
   * Pull one raw chunk from the underlying resource.
   *
   * Subclasses may return any positive chunk size in a value result and must
   * return a done result on EOF. Empty chunks are ignored by the buffering
   * layer and should be rare to avoid busy loops. `options.signal` carries the
   * caller's cancellation request to implementations that wait on an external
   * resource.
   *
   * ```js
   * import { BufferedBytesReader } from 'fino:stream';
   * class EmptyBuffered extends BufferedBytesReader {
   *   async doPullInto() { return { done: true, value: undefined }; }
   * }
   * console.log(await new EmptyBuffered().read());
   * ```
   *
   * @returns A written-byte-count result, or a done result on EOF.
   */
  protected abstract doPullInto(
    buffer: Uint8Array,
    options?: BytesReadOptions,
  ): Promise<ReadResult<number>>;

  async #pullChunk(options?: BytesReadOptions): Promise<Uint8Array | null> {
    const buffer = new Uint8Array(65536);
    const result = await this.doPullInto(buffer, options);
    if (result.done) return null;
    const n = result.value;
    if (n < 0 || n > buffer.byteLength) throw new RangeError('doPullInto returned invalid length');
    return buffer.subarray(0, n);
  }
  /**
   * Wrap an existing byte reader in a buffered reader.
   *
   * The wrapper pulls from `source.readInto()` and closes the source when the
   * buffered reader closes. This is useful for tests and for adding non-
   * consuming `peek()` and `readUntil()` behavior to an unbuffered source.
   *
   * ```js
   * import { BufferedBytesReader, BytesReader } from 'fino:stream';
   * class EmptyBytes extends BytesReader { async doReadInto() { return { done: true, value: undefined }; } }
   * const buffered = BufferedBytesReader.over(new EmptyBytes());
   * console.log(buffered.buffered);
   * ```
   *
   * @param source Source byte reader to buffer.
   * @returns A buffered wrapper around `source`.
   */
  static over(source: BytesReader): BufferedBytesReader {
    return new (class WrappedBufferedReader extends BufferedBytesReader {
      protected doPullInto(
        buffer: Uint8Array,
        options?: BytesReadOptions,
      ): Promise<ReadResult<number>> {
        return source.readInto(buffer, options);
      }
    })(() => source.close());
  }
  /**
   * Create a `BufferedBytesReader` over a byte buffer, chunk iterable, async
   * chunk iterable, or existing `BytesReader`.
   *
   * Passing an existing `BufferedBytesReader` returns it unchanged to avoid
   * double buffering. Passing a plain `BytesReader` wraps it with `over()`.
   * Iterable sources must yield `Uint8Array` chunks; closing the reader calls
   * the underlying iterator's `return()` method when present.
   *
   * ```js
   * import { BufferedBytesReader } from 'fino:stream';
   * const reader = BufferedBytesReader.fromBytes([new Uint8Array([1, 2]), new Uint8Array([3])]);
   * const all = await reader.readExactly(3);
   * console.log(all?.byteLength);
   * ```
   */
  static fromBytes(
    source:
      | BytesReader
      | Uint8Array
      | ArrayBuffer
      | Iterable<Uint8Array>
      | AsyncIterable<Uint8Array>,
  ): BufferedBytesReader {
    if (source instanceof BufferedBytesReader) return source;
    if (source instanceof BytesReader) return BufferedBytesReader.over(source);
    const iterable: Iterable<Uint8Array> | AsyncIterable<Uint8Array> =
      source instanceof ArrayBuffer
        ? [new Uint8Array(source)]
        : source instanceof Uint8Array
          ? [source]
          : source;
    const iterator: Iterator<Uint8Array> | AsyncIterator<Uint8Array> =
      Symbol.asyncIterator in iterable
        ? (iterable as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
        : (iterable as Iterable<Uint8Array>)[Symbol.iterator]();
    let pending: Uint8Array = new Uint8Array(0);
    let done = false;
    return new (class IterableBufferedReader extends BufferedBytesReader {
      protected async doPullInto(
        buffer: Uint8Array,
        options?: BytesReadOptions,
      ): Promise<ReadResult<number>> {
        while (pending.byteLength === 0) {
          if (options?.signal?.aborted) return Promise.reject(options.signal.reason);
          if (done) return READ_DONE;
          const next = await iterator.next();
          if (next.done) {
            done = true;
            return READ_DONE;
          }
          if (!(next.value instanceof Uint8Array)) {
            throw new TypeError('BufferedBytesReader.fromBytes source chunks must be Uint8Array');
          }
          pending = next.value;
        }
        const take = Math.min(pending.byteLength, buffer.byteLength);
        buffer.set(pending.subarray(0, take));
        pending = pending.subarray(take);
        return readResult(take);
      }
    })(async () => {
      pending = new Uint8Array(0);
      if (!done) {
        done = true;
        await iterator.return?.();
      }
    });
  }
  /**
   * Serve a bounded read from the internal buffer.
   *
   * The method pulls upstream only while the buffer is empty, skips empty pulls,
   * and returns at most `maxBytes`. It returns `null` after upstream EOF and
   * does not over-read from the buffered chunk list.
   *
   * ```js
   * import { BufferedBytesReader } from 'fino:stream';
   * class OneChunk extends BufferedBytesReader {
   *   done = false;
   *   async doPullInto(buffer) { if (this.done) return { done: true, value: undefined }; this.done = true; buffer.set([1, 2]); return { done: false, value: 2 }; }
   * }
   * const result = await new OneChunk().read();
   * console.log(result.done ? 'eof' : result.value.byteLength);
   * ```
   *
   * @param maxBytes Maximum bytes to return.
   * @returns A written-byte-count result, or a done result on EOF.
   */
  protected async doReadInto(
    buffer: Uint8Array,
    options?: BytesReadOptions,
  ): Promise<ReadResult<number>> {
    while (this.#chunks.length === 0) {
      if (this.#upstreamDone) return READ_DONE;
      const result = await this.doPullInto(buffer, options);
      if (result.done) {
        this.#upstreamDone = true;
        return READ_DONE;
      }
      const n = result.value;
      if (n < 0 || n > buffer.byteLength)
        throw new RangeError('doPullInto returned invalid length');
      if (n === 0) continue;
      return readResult(n);
    }
    const head = this.#chunks[0]!;
    const n = Math.min(head.byteLength, buffer.byteLength);
    buffer.set(head.subarray(0, n));
    if (head.byteLength === n) {
      this.#chunks.shift();
    } else {
      this.#chunks[0] = head.subarray(n);
    }
    this.#bufferedBytes -= n;
    return readResult(n);
  }
  // ── extra methods: only available on the buffered variant ─────────
  /**
   * Number of bytes currently buffered.
   *
   * These bytes can be consumed by `takeBuffered()` without awaiting upstream
   * I/O. The value does not include bytes that may still be available from the
   * underlying resource.
   *
   * ```js
   * import { BufferedBytesReader } from 'fino:stream';
   * class EmptyBuffered extends BufferedBytesReader { async doPullInto() { return { done: true, value: undefined }; } }
   * console.log(new EmptyBuffered().buffered);
   * ```
   *
   * @returns Buffered byte count.
   */
  get buffered(): number {
    return this.#bufferedBytes;
  }
  override get bufferedBytes(): number {
    return super.bufferedBytes + this.#bufferedBytes;
  }
  /**
   * Whether upstream EOF has been reached and all buffered bytes are drained.
   *
   * The value is false before the first EOF-producing pull, even if no bytes are
   * currently buffered. Use `peek()` or `read()` to discover EOF.
   *
   * ```js
   * import { BufferedBytesReader } from 'fino:stream';
   * class EmptyBuffered extends BufferedBytesReader { async doPullInto() { return { done: true, value: undefined }; } }
   * const reader = new EmptyBuffered();
   * await reader.peek(1);
   * console.log(reader.eof);
   * ```
   *
   * @returns True after EOF and buffer drain.
   */
  get eof(): boolean {
    return this.#upstreamDone && this.#bufferedBytes === 0;
  }
  /**
   * Return up to `n` buffered bytes without consuming them.
   *
   * The method pulls upstream until at least `n` bytes are buffered or EOF is
   * reached. It returns a copy of the first `min(n, buffered)` bytes, so callers
   * can mutate the returned array without changing the internal buffer.
   *
   * ```js
   * import { BufferedBytesReader } from 'fino:stream';
   * class OneChunk extends BufferedBytesReader {
   *   done = false;
   *   async doPullInto(buffer) {
   *     if (this.done) return { done: true, value: undefined };
   *     this.done = true;
   *     buffer.set([1, 2]);
   *     return { done: false, value: 2 };
   *   }
   * }
   * const reader = new OneChunk();
   * console.log((await reader.peek(1))[0]);
   * ```
   *
   * @param n Desired number of bytes.
   * @returns A non-consuming copy of available bytes.
   */
  peek(n: number): Promise<Uint8Array> {
    return queueReaderOperation(
      this,
      () => this.#peek(n),
      () => new Uint8Array(0),
    );
  }
  async #peek(n: number, options?: BytesReadOptions): Promise<Uint8Array> {
    while (this.#bufferedBytes < n && !this.#upstreamDone) {
      const chunk = await this.#pullChunk(options);
      if (chunk === null) {
        this.#upstreamDone = true;
        break;
      }
      if (chunk.byteLength === 0) continue;
      this.#chunks.push(chunk);
      this.#bufferedBytes += chunk.byteLength;
    }
    const want = Math.min(n, this.#bufferedBytes);
    if (want === 0) return new Uint8Array(0);
    return this.#sliceBuffered(want, false);
  }
  /**
   * Scan currently buffered bytes for a delimiter without pulling upstream.
   *
   * Returns the offset one past the first delimiter match, or `-1` if the
   * delimiter is absent from the current buffer. Empty delimiters return `-1`.
   * The method can match delimiters that cross chunk boundaries.
   *
   * ```js
   * import { BufferedBytesReader } from 'fino:stream';
   * class Chunked extends BufferedBytesReader {
   *   chunks = [new Uint8Array([65]), new Uint8Array([10])];
   *   async doPullInto(buffer) { const chunk = this.chunks.shift(); if (!chunk) return { done: true, value: undefined }; buffer.set(chunk); return { done: false, value: chunk.length }; }
   * }
   * const reader = new Chunked();
   * await reader.peek(2);
   * console.log(reader.scanBuffered(new Uint8Array([10])));
   * ```
   *
   * @param delim Delimiter bytes to find.
   * @returns Offset after the match, or `-1` when not found.
   */
  scanBuffered(delim: Uint8Array): number {
    if (delim.byteLength === 0 || this.#bufferedBytes < delim.byteLength) return -1;
    // Flatten view (virtual index across chunk list).
    // We only materialize cross-chunk checks for the overlap window.
    let pos = 0;
    for (let ci = 0; ci < this.#chunks.length; ci++) {
      const chunk = this.#chunks[ci]!;
      // Scan within this chunk.
      const limit = chunk.byteLength - (delim.byteLength - 1);
      for (let i = 0; i < limit; i++) {
        if (chunk[i] !== delim[0]) continue;
        // Check remainder of delim.
        let match = true;
        for (let d = 1; d < delim.byteLength; d++) {
          if (chunk[i + d] !== delim[d]) {
            match = false;
            break;
          }
        }
        if (match) return pos + i + delim.byteLength;
      }
      // Check the cross-chunk overlap window at the end of this chunk.
      const overlapStart = Math.max(0, chunk.byteLength - (delim.byteLength - 1));
      outer: for (let i = overlapStart; i < chunk.byteLength; i++) {
        if (chunk[i] !== delim[0]) continue;
        // Build a virtual slice across chunks to compare against delim.
        let virtIdx = 0;
        let globalOff = pos + i;
        let g = globalOff;
        // Walk chunk-list from this point.
        let cj = ci;
        let cOff = i;
        for (; virtIdx < delim.byteLength; virtIdx++, g++, cOff++) {
          // Advance chunk if needed.
          while (cj < this.#chunks.length && cOff >= this.#chunks[cj]!.byteLength) {
            cOff -= this.#chunks[cj]!.byteLength;
            cj++;
          }
          if (cj >= this.#chunks.length) continue outer;
          if (this.#chunks[cj]![cOff] !== delim[virtIdx]) continue outer;
        }
        return globalOff + delim.byteLength;
      }
      pos += chunk.byteLength;
    }
    return -1;
  }
  /**
   * Remove and return exactly `n` bytes from the current buffer.
   *
   * This method never pulls upstream. It throws if fewer than `n` bytes are
   * buffered. The returned bytes are copied so callers own the buffer.
   *
   * ```js
   * import { BufferedBytesReader } from 'fino:stream';
   * class OneChunk extends BufferedBytesReader {
   *   done = false;
   *   async doPullInto(buffer) {
   *     if (this.done) return { done: true, value: undefined };
   *     this.done = true;
   *     buffer.set([1, 2]);
   *     return { done: false, value: 2 };
   *   }
   * }
   * const reader = new OneChunk();
   * await reader.peek(2);
   * console.log(reader.takeBuffered(1)[0]);
   * ```
   *
   * @param n Number of bytes to consume.
   * @returns Exactly `n` buffered bytes.
   */
  takeBuffered(n: number): Uint8Array {
    n = normalizeMaxBytes(n, 'n');
    if (n > this.#bufferedBytes) {
      throw new Error(`takeBuffered: requested ${n} but only ${this.#bufferedBytes} buffered`);
    }
    const out = this.#sliceBuffered(n, true);
    if (n > 0) this.onConsume(n);
    return out;
  }
  // ── Structural read overrides with non-consuming-on-failure semantics ─────
  /**
   * Read exactly `n` bytes without consuming on failure.
   *
   * The method first accumulates bytes with `peek()`. If EOF arrives before
   * `n` bytes are available, it returns `null` and leaves buffered bytes
   * untouched. For `n === 0`, it returns an empty array.
   *
   * ```js
   * import { BufferedBytesReader } from 'fino:stream';
   * class OneChunk extends BufferedBytesReader {
   *   done = false;
   *   async doPullInto(buffer) { if (this.done) return { done: true, value: undefined }; this.done = true; buffer[0] = 1; return { done: false, value: 1 }; }
   * }
   * const reader = new OneChunk();
   * console.log(await reader.readExactly(2));
   * console.log(reader.buffered);
   * ```
   *
   * @param n Number of bytes required.
   * @returns Exactly `n` bytes, or `null` if EOF arrives first.
   */
  override readExactly(n: number, options?: BytesReadOptions): Promise<Uint8Array | null> {
    return queueReaderOperation(
      this,
      () => this.#readExactlyBuffered(n, options),
      () => null,
    );
  }
  async #readExactlyBuffered(n: number, options?: BytesReadOptions): Promise<Uint8Array | null> {
    n = normalizeMaxBytes(n, 'n');
    if (options?.signal?.aborted) return Promise.reject(options.signal.reason);
    if (n === 0) return new Uint8Array(0);
    const peeked = await this.#peek(n, options);
    if (peeked.byteLength < n) return null;
    return this.takeBuffered(n);
  }
  /**
   * Read through a delimiter without consuming on failure.
   *
   * The method scans buffered bytes first, pulls one chunk at a time as needed,
   * and consumes only when a delimiter is found. EOF before a match returns
   * `null` with buffered bytes preserved. Empty delimiters and scans beyond
   * `max` throw.
   *
   * ```js
   * import { BufferedBytesReader } from 'fino:stream';
   * class Lines extends BufferedBytesReader {
   *   chunks = [new TextEncoder().encode('a\\n')];
   *   async doPullInto(buffer) { const chunk = this.chunks.shift(); if (!chunk) return { done: true, value: undefined }; buffer.set(chunk); return { done: false, value: chunk.length }; }
   * }
   * const reader = new Lines();
   * console.log(new TextDecoder().decode(await reader.readUntil(new Uint8Array([10]))));
   * ```
   *
   * @param delim Delimiter bytes to include in the returned chunk.
   * @param max Maximum buffered bytes to scan before throwing. Defaults to 1 MiB.
   * @returns Bytes through the delimiter, or `null` on EOF before a match.
   */
  override readUntil(
    delim: Uint8Array,
    max: number = 1 << 20,
    options?: BytesReadOptions,
  ): Promise<Uint8Array | null> {
    return queueReaderOperation(
      this,
      () => this.#readUntilBuffered(delim, max, options),
      () => null,
    );
  }
  async #readUntilBuffered(
    delim: Uint8Array,
    max: number,
    options?: BytesReadOptions,
  ): Promise<Uint8Array | null> {
    if (delim.byteLength === 0) throw new Error('readUntil: empty delimiter');
    max = normalizeMaxBytes(max, 'max');
    if (options?.signal?.aborted) return Promise.reject(options.signal.reason);
    while (true) {
      // Scan buffered data first (no upstream pull needed if already buffered).
      const end = this.scanBuffered(delim);
      if (end >= 0) {
        if (end > max) throw new Error(`readUntil: max ${max} bytes exceeded`);
        return this.takeBuffered(end);
      }
      if (this.#bufferedBytes > max) throw new Error(`readUntil: max ${max} bytes exceeded`);
      if (this.#upstreamDone) return null;
      // Pull one more chunk and scan again.
      const chunk = await this.#pullChunk(options);
      if (chunk === null) {
        this.#upstreamDone = true;
        return null;
      }
      if (chunk.byteLength > 0) {
        this.#chunks.push(chunk);
        this.#bufferedBytes += chunk.byteLength;
      }
    }
  }
  /**
   * Read one LF- or CRLF-terminated UTF-8 line from the stream.
   *
   * Strips the trailing `\n` (and an immediately preceding `\r` if present).
   * When EOF arrives with buffered bytes remaining and no trailing newline,
   * those bytes are decoded and returned as the final line; a subsequent call
   * at EOF returns `null`. Throws if a line exceeds `max` bytes (default 1 MiB)
   * without consuming the buffered bytes.
   *
   * ```js
   * import { BufferedBytesReader } from 'fino:stream';
   * const reader = BufferedBytesReader.fromBytes(new TextEncoder().encode('a\r\nb'));
   * console.log(await reader.readLine(), await reader.readLine(), await reader.readLine());
   * ```
   */
  readLine(max: number = 1 << 20, options?: BytesReadOptions): Promise<string | null> {
    return queueReaderOperation(
      this,
      () => this.#readLineBuffered(max, options),
      () => null,
    );
  }
  async #readLineBuffered(max: number, options?: BytesReadOptions): Promise<string | null> {
    max = normalizeMaxBytes(max, 'max');
    if (options?.signal?.aborted) return Promise.reject(options.signal.reason);
    while (true) {
      const end = this.scanBuffered(LF_DELIMITER);
      if (end >= 0) {
        if (end > max) throw new Error(`readLine: max ${max} bytes exceeded`);
        const raw = this.takeBuffered(end);
        let textEnd = raw.byteLength - 1;
        if (textEnd > 0 && raw[textEnd - 1] === 13) textEnd--;
        return decodeUtf8(raw.subarray(0, textEnd));
      }
      if (this.#bufferedBytes > max) throw new Error(`readLine: max ${max} bytes exceeded`);
      if (this.#upstreamDone) {
        if (this.#bufferedBytes === 0) return null;
        return decodeUtf8(this.takeBuffered(this.#bufferedBytes));
      }
      const chunk = await this.#pullChunk(options);
      if (chunk === null) {
        this.#upstreamDone = true;
        if (this.#bufferedBytes === 0) return null;
        return decodeUtf8(this.takeBuffered(this.#bufferedBytes));
      }
      if (chunk.byteLength > 0) {
        this.#chunks.push(chunk);
        this.#bufferedBytes += chunk.byteLength;
      }
    }
  }
  /**
   * Discard up to `n` bytes without allocating an `n`-byte output buffer.
   *
   * Consumes buffered bytes first, then pulls upstream in bounded chunks until
   * `n` bytes have been discarded or EOF is reached. Returns the number of
   * bytes actually skipped (`< n` only on EOF).
   *
   * ```js
   * import { BufferedBytesReader } from 'fino:stream';
   * const reader = BufferedBytesReader.fromBytes(new Uint8Array([1, 2, 3, 4]));
   * console.log(await reader.skip(2), (await reader.readExactly(2))?.[0]);
   * ```
   */
  skip(n: number, options?: BytesReadOptions): Promise<number> {
    return queueReaderOperation(
      this,
      () => this.#skipBuffered(n, options),
      () => 0,
    );
  }
  async #skipBuffered(n: number, options?: BytesReadOptions): Promise<number> {
    n = normalizeMaxBytes(n, 'n');
    if (options?.signal?.aborted) return Promise.reject(options.signal.reason);
    if (n === 0) return 0;
    let remaining = n;
    while (remaining > 0 && this.#chunks.length > 0) {
      const head = this.#chunks[0]!;
      if (head.byteLength <= remaining) {
        remaining -= head.byteLength;
        this.#bufferedBytes -= head.byteLength;
        this.#chunks.shift();
      } else {
        this.#chunks[0] = head.subarray(remaining);
        this.#bufferedBytes -= remaining;
        remaining = 0;
      }
    }
    let scratch: Uint8Array | null = null;
    while (remaining > 0 && !this.#upstreamDone) {
      const want = Math.min(remaining, SKIP_CHUNK_SIZE);
      if (scratch === null || scratch.byteLength < want) {
        scratch = new Uint8Array(want);
      }
      const view = scratch.byteLength === want ? scratch : scratch.subarray(0, want);
      const result = await this.doPullInto(view, options);
      if (result.done) {
        this.#upstreamDone = true;
        break;
      }
      const read = result.value;
      if (read < 0 || read > view.byteLength) {
        throw new RangeError('doPullInto returned invalid length');
      }
      remaining -= read;
    }
    const skipped = n - remaining;
    if (skipped > 0) this.onConsume(skipped);
    return skipped;
  }
  // Shared helper: return n bytes from head of chunk list.
  // If consume=true, removes them from the buffer.
  /**
   * Private method `#sliceBuffered` used by `BufferedBytesReader`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #sliceBuffered() {
   *     return 'sliceBuffered';
   *   }
   *
   *   useInternalMethod() {
   *     return this.#sliceBuffered();
   *   }
   * }
   * ```
   *
   * @internal
   */
  #sliceBuffered(n: number, consume: boolean): Uint8Array {
    if (n === 0) return new Uint8Array(0);
    // Fast path: first chunk has at least n bytes.
    const head = this.#chunks[0]!;
    if (head.byteLength >= n) {
      const out = head.subarray(0, n);
      if (consume) {
        if (head.byteLength === n) {
          this.#chunks.shift();
        } else {
          this.#chunks[0] = head.subarray(n);
        }
        this.#bufferedBytes -= n;
      }
      return out.slice();
    }
    // Multi-chunk path.
    const out = new Uint8Array(n);
    let off = 0;
    let idx = 0;
    while (off < n && idx < this.#chunks.length) {
      const c = this.#chunks[idx]!;
      const take = Math.min(c.byteLength, n - off);
      out.set(c.subarray(0, take), off);
      off += take;
      if (consume) {
        if (take === c.byteLength) {
          idx++;
        } else {
          this.#chunks[idx] = c.subarray(take);
          break;
        }
      } else {
        idx++;
      }
    }
    if (consume) {
      this.#chunks.splice(0, idx);
      this.#bufferedBytes -= n;
    }
    return out;
  }
}
// ---------------------------------------------------------------------------
// FdReader — libc read(2) backed BufferedBytesReader
// ---------------------------------------------------------------------------
/**
 * Buffered reader backed by a POSIX file descriptor.
 *
 * `FdReader` borrows the descriptor; it does not close it directly. The
 * `onClose` callback owns descriptor shutdown policy. Reads use libc `read(2)`
 * with a reusable 64 KiB arena and wait for runtime readability on EAGAIN.
 * Fatal read errors are treated as EOF by this low-level adapter.
 *
 * ```js
 * import { FdReader } from 'fino:stream';
 * const reader = new FdReader(0, () => {});
 * console.log(reader.fd);
 * await reader.close();
 * ```
 *
 * @internal
 */
export class FdReader extends BufferedBytesReader {
  /**
   * Private property `#fd` used by `FdReader`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #fd = undefined;
   *
   *   readInternalState() {
   *     return this.#fd;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #fd: number;
  /**
   * Bytes reported available by the last readiness event.
   *
   * A positive count lets readiness-first platforms consume the remainder of
   * an event without installing another one-shot watch.
   *
   * @internal
   */
  #avail: number = 0;
  /**
   * Whether this descriptor can be read safely before installing a watch.
   *
   * Regular files must read through EOF without waiting for future bytes.
   * Linux nonblocking streams use the read-until-`EAGAIN` pattern so data that
   * arrived before watch registration cannot be stranded. Other streams retain
   * readiness-first behavior.
   *
   * @internal
   */
  #readBeforeReady: boolean;
  /** Resolve the currently pending readiness wait as EOF during close. */
  /** The readiness wait in flight; reads are serialized, so at most one. */
  #pending: loop.ReadinessWatch<number> | null = null;
  /**
   * Create a reader for an existing file descriptor.
   *
   * The descriptor is borrowed and must remain valid until the reader closes.
   * `onClose` is required so callers can wire descriptor shutdown, socket
   * half-close, or reference counting in the owning abstraction.
   *
   * ```js
   * import { FdReader } from 'fino:stream';
   * const reader = new FdReader(0, () => console.log('stdin reader closed'));
   * console.log(reader.closed);
   * ```
   *
   * @param fd POSIX file descriptor to read from.
   * @param onClose Cleanup callback invoked by `close()`.
   * @internal
   */
  constructor(fd: number, onClose: () => void | Promise<void>) {
    super(async () => {
      // Withdraw only this reader's own wait: it ends the parked read with
      // end of stream, and leaves any other waiter on the descriptor alone.
      // Being this waiter's own, it is safe even after the owner closed the
      // descriptor and the number went to another socket.
      this.#pending?.withdraw();
      await onClose();
    });
    this.#fd = fd;
    const flags = lib.symbols.fcntl(fd, F_GETFL, 0) as number;
    this.#readBeforeReady = os === 'linux' && flags >= 0 && (flags & O_NONBLOCK) !== 0;
    const statBuf = new ArrayBuffer(256);
    if (lib.symbols.fstat(fd, statBuf) === 0) {
      const stat = Stat.parse(statBuf);
      // A vnode's kqueue read filter need not fire at EOF. File type is stable
      // for this borrowed descriptor; size and offset are not readiness gates.
      this.#readBeforeReady ||= stat.isFile() || stat.isDirectory();
    }
  }
  /**
   * Raw borrowed file descriptor.
   *
   * The value is exposed for subclasses and close callbacks. Ownership remains
   * with the creator; reading this property does not keep the descriptor alive.
   *
   * ```js
   * import { FdReader } from 'fino:stream';
   * const reader = new FdReader(0, () => {});
   * console.log(reader.fd);
   * ```
   *
   * @returns The borrowed descriptor number.
   * @internal
   */
  get fd(): number {
    return this.#fd;
  }
  /**
   * Wait for readability: the available byte estimate, or null once this
   * reader's close or the descriptor's owner withdrew the wait. An abort
   * withdraws only this wait and rejects with the signal's reason.
   */
  async #waitReadable(signal?: AbortSignal | null): Promise<number | null> {
    const watch = loop.readableOrAbort(this.#fd, signal ?? undefined);
    this.#pending = watch;
    try {
      return await watch;
    } catch (error) {
      if (error instanceof loop.ReadinessWithdrawnError) return null;
      throw error;
    } finally {
      if (this.#pending === watch) this.#pending = null;
    }
  }
  /**
   * Pull one descriptor chunk for the buffered reader.
   *
   * The method waits for readability when needed, fills the supplied storage,
   * returns a done result on EOF or after close, rejects an actively aborted
   * wait with the signal reason, and treats non-EAGAIN read failures as EOF.
   *
   * ```js
   * import { FdReader } from 'fino:stream';
   * const reader = new FdReader(0, () => {});
   * console.log(typeof reader.read);
   * ```
   *
   * @returns A written-byte-count result, or a done result on EOF/close.
   * @internal
   */
  protected async doPullInto(
    buffer: Uint8Array,
    options?: BytesReadOptions,
  ): Promise<ReadResult<number>> {
    while (true) {
      if (this.closed) return READ_DONE;
      if (this.#fd < 0) throw new Error('read failed');
      if (!this.#readBeforeReady && this.#avail <= 0) {
        const available = await this.#waitReadable(options?.signal);
        if (available === null) return READ_DONE;
        this.#avail = available;
      }
      const n = lib.symbols.read(this.#fd, buffer, buffer.byteLength) as number;
      if (n > 0) {
        this.#avail = Math.max(0, this.#avail - n);
        return readResult(n);
      }
      if (n === 0) return READ_DONE;
      if (getErrno() !== EAGAIN) return READ_DONE;
      const available = await this.#waitReadable(options?.signal);
      if (available === null) return READ_DONE;
      this.#avail = available;
    }
  }
}
// ---------------------------------------------------------------------------
// Writer<T> — generic async consumer of values
// ---------------------------------------------------------------------------
/**
 * Acceptance endpoint for an asynchronous value sink.
 *
 * Writer delegates acceptance order, back-pressure, flushing, closure, and
 * failure to shared state. The endpoint keeps that machinery out of the user
 * API: callers use `write()`, `flush()`, and `close()`.
 *
 * ```js
 * import { Writer } from 'fino:stream';
 * class ArrayWriter extends Writer {
 *   values = [];
 *   async write(value) { this.values.push(value); }
 * }
 * const writer = new ArrayWriter();
 * await writer.write('hello');
 * ```
 *
 * @typeParam T Value type consumed by `write()`.
 */
export class Writer<T> {
  /**
   * Private property `#closed` used by `Writer`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #closed = undefined;
   *
   *   readInternalState() {
   *     return this.#closed;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #closed = false;
  #closePromise: Promise<void> | null = null;
  /**
   * Private property `#onClose` used by `Writer`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #onClose = undefined;
   *
   *   readInternalState() {
   *     return this.#onClose;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #onClose: WriterCloseCallback;
  #state: WritableState<T> | null;
  /**
   * Create a writer with an optional close callback.
   *
   * The callback defaults to a no-op and is invoked at most once. Callback
   * failures reject `close()`.
   *
   * ```js
   * import { Writer } from 'fino:stream';
   * class NullWriter extends Writer { async write(_value) {} }
   * const writer = new NullWriter(() => console.log('closed'));
   * await writer.close();
   * ```
   *
   * @param onClose Optional cleanup callback.
   */
  constructor(stateOrClose: WritableState<T> | WriterCloseCallback = () => {}) {
    this.#state = typeof stateOrClose === 'function' ? null : stateOrClose;
    this.#onClose =
      typeof stateOrClose === 'function'
        ? stateOrClose
        : (error) => stateOrClose.closeWriter(error);
    if (this.#state === null) {
      const state = { queue: new ChannelSequence(), closed: () => this.#closed, pending: 0 };
      writerQueues.set(this, state);
    }
  }
  /**
   * Whether the writer has been closed.
   *
   * The flag is set as soon as `close()` begins, before admitted work drains and
   * before the close callback is awaited. The base class rejects later writes.
   *
   * ```js
   * import { Writer } from 'fino:stream';
   * class NullWriter extends Writer { async write(_value) {} }
   * const writer = new NullWriter();
   * await writer.close();
   * console.log(writer.closed);
   * ```
   *
   * @returns True after `close()` starts.
   */
  get closed(): boolean {
    return this.#closed;
  }
  /**
   * Write one value to the state.
   *
   * ```js
   * import { Writer } from 'fino:stream';
   * class ArrayWriter extends Writer {
   *   values = [];
   *   async write(value) { this.values.push(value); }
   * }
   * await new ArrayWriter().write('x');
   * ```
   *
   * @param value Value to write.
   * @returns A promise that resolves after the value is accepted.
   */
  write(value: T): Promise<void> {
    if (this.#closed) return Promise.reject(new Error('Writer is closed'));
    if (this.#state === null) return Promise.reject(new Error('Writer has no channel state'));
    return this.#state.write(value);
  }
  /**
   * Write one value synchronously when the writer supports synchronous
   * acceptance.
   *
   * This method is an optional capability for hot paths that must not yield
   * between producing bytes and updating native state. Implementations should
   * either accept the value completely or throw. The base automatically
   * prevents it from overtaking pending asynchronous work. `Writer` does not
   * provide a fallback because calling async `write()` from a sync-only path
   * would hide an ordering bug.
   *
   * ```js
   * import { Writer } from 'fino:stream';
   * function writeNow(writer, value) {
   *   if (writer.writeSync === undefined) throw new Error('sync writes unavailable');
   *   writer.writeSync(value);
   * }
   * ```
   */
  writeSync?(value: T): void;
  /**
   * Consume an async iterable and write each value in order.
   *
   * The method awaits each `write()` before reading the next source value,
   * preserving backpressure. It does not close the writer or the source.
   *
   * ```js
   * import { Writer } from 'fino:stream';
   * class ArrayWriter extends Writer {
   *   values = [];
   *   async write(value) { this.values.push(value); }
   * }
   * const writer = new ArrayWriter();
   * await writer.pipe(['a', 'b']);
   * console.log(writer.values.length);
   * ```
   *
   * @param source Async iterable source.
   * @returns A promise that resolves after all values are written.
   */
  async pipe(source: AsyncIterable<T>): Promise<void> {
    for await (const v of source) await this.write(v);
  }
  /**
   * Flush internally buffered data.
   *
   * Subclass hook for flushing internally buffered data.
   *
   * ```js
   * import { Writer } from 'fino:stream';
   * class NullWriter extends Writer { async write(_value) {} }
   * await new NullWriter().flush();
   * ```
   *
   * @returns A promise that resolves after pending data is flushed.
   */
  flush(): Promise<void> {
    if (this.#state === null) return Promise.resolve();
    return this.#state.flush();
  }
  /**
   * Close the writer and run its close callback once.
   *
   * Multiple calls return the same cleanup promise. New operations are rejected
   * immediately; operations admitted earlier drain in FIFO order before the
   * subclass close hook and cleanup callback run. Providing an error closes the
   * stream after that drain and makes the reader reject at the terminal point.
   *
   * ```js
   * import { Writer } from 'fino:stream';
   * class NullWriter extends Writer { async write(_value) {} }
   * const writer = new NullWriter();
   * await writer.close();
   * await writer.close();
   * ```
   *
   * @param error Optional producer failure to surface after admitted data.
   * @returns A promise that resolves after cleanup.
   */
  close(error?: Error): Promise<void> {
    if (this.#closePromise !== null) return this.#closePromise;
    this.#closed = true;
    try {
      this.#closePromise =
        this.#state === null
          ? queueWriterClose(this, () => Promise.resolve(this.#onClose(error)))
          : Promise.resolve(this.#onClose(error));
    } catch (error) {
      this.#closePromise = Promise.reject(error);
    }
    return this.#closePromise;
  }
  /**
   * Close the writer synchronously when the writer supports synchronous close.
   *
   * This optional capability is for callers that need close state to be visible
   * immediately. Implementations should mark the writer closed before returning
   * and perform only synchronous cleanup. Callers that can yield should continue
   * to use `close()`.
   *
   * ```js
   * import { Writer } from 'fino:stream';
   * function closeNow(writer) {
   *   if (writer.closeSync === undefined) throw new Error('sync close unavailable');
   *   writer.closeSync();
   * }
   * ```
   */
  closeSync?(): void;
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
// ---------------------------------------------------------------------------
// BytesWriter extends Writer<ArrayBuffer | ArrayBufferView> — byte write API
// ---------------------------------------------------------------------------
/**
 * Abstract byte-stream writer.
 *
 * Subclasses implement `doWrite(buf)` to emit all bytes to the underlying
 * resource. `write()` accepts `ArrayBuffer` and `ArrayBufferView` sources,
 * rejects writes after close, and delegates to the hook. `writev()` defaults to
 * sequential writes and can be overridden for scatter/gather implementations.
 *
 * ```js
 * import { BytesWriter } from 'fino:stream';
 * class MemoryWriter extends BytesWriter {
 *   chunks = [];
 *   async doWrite(buf) { this.chunks.push(buf.slice()); }
 * }
 * const writer = new MemoryWriter();
 * await writer.write(new Uint8Array([1]));
 * ```
 */
export class BytesWriter extends Writer<ArrayBuffer | ArrayBufferView> {
  #byteState: BytesWritableState | null;
  constructor(stateOrClose: BytesWritableState | WriterCloseCallback = () => {}) {
    super(
      typeof stateOrClose === 'function'
        ? stateOrClose
        : (error) => stateOrClose.closeWriter(error),
    );
    this.#byteState = typeof stateOrClose === 'function' ? null : stateOrClose;
  }
  /**
   * Emit all bytes in `buf` to the underlying resource.
   *
   * Implementations must handle partial writes, backpressure, and sink errors
   * internally. The base `write()` method has already converted input to a
   * `Uint8Array` and checked the closed state.
   *
   * ```js
   * import { BytesWriter } from 'fino:stream';
   * class MemoryWriter extends BytesWriter {
   *   async doWrite(buf) { console.log(buf.byteLength); }
   * }
   * await new MemoryWriter().write(new Uint8Array([1, 2]));
   * ```
   *
   * @param buf Bytes to emit completely.
   * @returns A promise that resolves after bytes are written.
   */
  protected doWrite(buf: Uint8Array): Promise<void> {
    if (this.#byteState === null) return Promise.reject(new Error('BytesWriter has no byte state'));
    return this.#byteState.write(buf);
  }
  /**
   * Normalize one byte source admitted by the base writer.
   *
   * `ArrayBuffer` and `ArrayBufferView` inputs are wrapped in a `Uint8Array`
   * preserving view byte offsets, then forwarded to `doWrite()` as one
   * ordered writer operation.
   *
   * ```js
   * import { BytesWriter } from 'fino:stream';
   * class MemoryWriter extends BytesWriter {
   *   bytes = 0;
   *   async doWrite(buf) { this.bytes += buf.byteLength; }
   * }
   * const writer = new MemoryWriter();
   * await writer.write(new ArrayBuffer(4));
   * console.log(writer.bytes);
   * ```
   *
   * @param data Bytes to write.
   * @returns A promise that resolves after all bytes are accepted.
   */
  async write(data: ArrayBuffer | ArrayBufferView): Promise<void> {
    const arr = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    await queueWriterOperation(this, () => this.doWrite(arr));
  }
  /**
   * Write multiple buffers in order.
   *
   * The default implementation writes up to `count` vectors sequentially and
   * skips missing or empty entries. Subclasses may override for vectorized
   * system calls. Errors from any individual write abort the sequence.
   *
   * ```js
   * import { BytesWriter } from 'fino:stream';
   * class MemoryWriter extends BytesWriter {
   *   bytes = 0;
   *   async doWrite(buf) { this.bytes += buf.byteLength; }
   * }
   * const writer = new MemoryWriter();
   * await writer.writev([new Uint8Array([1]), new Uint8Array([2])]);
   * console.log(writer.bytes);
   * ```
   *
   * @param vecs Byte vectors to write.
   * @param count Number of vectors from `vecs` to consider. Defaults to all.
   * @returns A promise that resolves after all selected vectors are written.
   */
  writev(vecs: Uint8Array[], count: number = vecs.length): Promise<void> {
    return queueWriterOperation(this, async () => {
      for (let i = 0; i < count; i++) {
        const v = vecs[i];
        if (v && v.byteLength > 0) await this.doWrite(v);
      }
    });
  }
}

/**
 * A zero-capacity byte rendezvous with standard byte endpoints.
 *
 * The channel owns no byte buffer. A write waits for reader-provided storage,
 * so producer progress follows consumer demand. `read(n)` allocates the offered
 * region; `readInto(view)` lets the caller supply it.
 *
 * ```ts no_run
 * import { BytesChannel } from 'fino:stream';
 * const channel = new BytesChannel();
 * const read = channel.reader.read(4);
 * await channel.writer.write(new Uint8Array([1, 2]));
 * console.log(await read);
 * ```
 */
export class BytesChannel {
  readonly reader: BytesReader;
  readonly writer: BytesWriter;
  constructor() {
    const state = new BytesChannelState();
    this.reader = new BytesReader(state);
    this.writer = new BytesWriter(state);
  }
}

/**
 * A fixed-capacity byte channel backed by one reusable segment.
 *
 * Writes wait while the segment is full. The segment capacity defaults to
 * 64 KiB. `read(n)` returns a stable owned allocation; `readInto(view)` borrows
 * caller storage until the read settles and avoids allocating its result.
 *
 * ```ts no_run
 * import { BufferedBytesChannel } from 'fino:stream';
 * const channel = new BufferedBytesChannel(4096);
 * await channel.writer.write(new Uint8Array([1]));
 * console.log(await channel.reader.read());
 * ```
 */
export class BufferedBytesChannel {
  readonly reader: BytesReader;
  readonly writer: BytesWriter;
  constructor(capacity: number = 65536) {
    const state = new BufferedBytesChannelState(capacity);
    this.reader = new BytesReader(state);
    this.writer = new BytesWriter(state);
  }
}

/**
 * An unbounded byte channel backed by capacity-sized segments.
 *
 * Writes can run ahead by allocating another segment, so memory use grows with
 * producer lead. Segment capacity defaults to 64 KiB; it controls allocation
 * granularity rather than a total bound.
 *
 * ```ts no_run
 * import { UnboundedBytesChannel } from 'fino:stream';
 * const channel = new UnboundedBytesChannel(4096);
 * await channel.writer.write(new Uint8Array([1]));
 * console.log(await channel.reader.read());
 * ```
 */
export class UnboundedBytesChannel {
  readonly reader: BytesReader;
  readonly writer: BytesWriter;
  constructor(segmentCapacity: number = 65536) {
    const state = new UnboundedBytesChannelState(segmentCapacity);
    this.reader = new BytesReader(state);
    this.writer = new BytesWriter(state);
  }
}
// ---------------------------------------------------------------------------
// BufferedBytesWriter extends BytesWriter — downstream write coalescing
// ---------------------------------------------------------------------------
/**
 * Byte writer with a coalescing buffer.
 *
 * Small writes accumulate in an internal buffer and are emitted by `doFlush()`
 * when the buffer fills, when `flush()` is called, or before `close()`
 * completes. Writes at least as large as the buffer bypass coalescing after
 * pending bytes are flushed. `writev()` accumulates small vector batches through
 * the same coalescing buffer without routing each vector through `write()`.
 *
 * ```js
 * import { BufferedBytesWriter, BytesWriter } from 'fino:stream';
 * class Sink extends BytesWriter { async doWrite(_buf) {} }
 * const writer = BufferedBytesWriter.over(new Sink());
 * await writer.write(new Uint8Array([1]));
 * await writer.flush();
 * ```
 */
export abstract class BufferedBytesWriter extends BytesWriter {
  /**
   * Private property `#buf` used by `BufferedBytesWriter`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #buf = undefined;
   *
   *   readInternalState() {
   *     return this.#buf;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #buf: Uint8Array;
  /**
   * Private property `#pending` used by `BufferedBytesWriter`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #pending = undefined;
   *
   *   readInternalState() {
   *     return this.#pending;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #pending: number = 0;
  /**
   * Emit the coalesce buffer while the inherited writer operation is active.
   *
   * This hook does not admit a new operation and is only used from writer hooks
   * that already own the base writer queue.
   *
   * ```js
   * import { BufferedBytesWriter } from 'fino:stream';
   * class Sink extends BufferedBytesWriter {
   *   async doFlush(_buf) {}
   *   drainHeld() { return this._flushHeld(); }
   * }
   * await new Sink().drainHeld();
   * ```
   *
   * @returns A promise that resolves after pending bytes are emitted.
   * @internal
   */
  protected async _flushHeld(): Promise<void> {
    const slice = this._takePending();
    if (slice === null) return;
    await this.doFlush(slice);
  }
  /**
   * Coalesce or emit one buffer, assuming the queue is already held.
   *
   * @param buf Bytes to write.
   * @returns A promise that resolves after bytes are buffered or emitted.
   */
  async #writeHeld(buf: Uint8Array): Promise<void> {
    if (buf.byteLength >= this.#buf.byteLength) {
      // Bypass: write is large enough that coalescing doesn't help.
      await this._flushHeld();
      return this.doFlush(buf);
    }
    if (!this._directAccumulate(buf)) {
      await this._flushHeld();
      this._directAccumulate(buf);
    }
  }
  /**
   * Create a buffered byte writer.
   *
   * `bufferSize` defaults to 64 KiB. A smaller buffer flushes more often; a
   * larger buffer can reduce syscall frequency at the cost of memory. `onClose`
   * is invoked after pending bytes are flushed.
   *
   * ```js
   * import { BufferedBytesWriter } from 'fino:stream';
   * class Sink extends BufferedBytesWriter { async doFlush(_buf) {} }
   * const writer = new Sink(() => {}, 1024);
   * await writer.close();
   * ```
   *
   * @param onClose Optional cleanup callback.
   * @param bufferSize Coalesce buffer size in bytes. Defaults to 65536.
   */
  constructor(onClose: () => void | Promise<void> = () => {}, bufferSize: number = 65536) {
    let flush: () => Promise<void>;
    super(async () => {
      await flush();
      await onClose();
    });
    this.#buf = new Uint8Array(bufferSize);
    flush = () => this._flushHeld();
  }
  /**
   * Flush a coalesced byte slice to the underlying resource.
   *
   * Implementations must emit all bytes in `buf` or throw. Calls are serialized
   * per writer, so an implementation that suspends on backpressure keeps the
   * descriptor to itself until it returns.
   *
   * ```js
   * import { BufferedBytesWriter } from 'fino:stream';
   * class Sink extends BufferedBytesWriter {
   *   async doFlush(buf) { console.log(buf.byteLength); }
   * }
   * await new Sink().write(new Uint8Array([1]));
   * ```
   *
   * @param buf Pending bytes to emit.
   * @returns A promise that resolves after all bytes are flushed.
   */
  protected abstract doFlush(buf: Uint8Array): Promise<void>;
  /**
   * Wrap an existing byte writer with coalescing behavior.
   *
   * The wrapper flushes by calling `target.write(buf)` and closes the target
   * when the wrapper closes. `bufferSize` defaults to 64 KiB.
   *
   * ```js
   * import { BufferedBytesWriter, BytesWriter } from 'fino:stream';
   * class Sink extends BytesWriter { async doWrite(_buf) {} }
   * const buffered = BufferedBytesWriter.over(new Sink(), 4096);
   * await buffered.close();
   * ```
   *
   * @param target Byte writer to wrap.
   * @param bufferSize Coalesce buffer size in bytes. Defaults to 65536.
   * @returns A buffered wrapper around `target`.
   */
  static over(target: BytesWriter, bufferSize: number = 65536): BufferedBytesWriter {
    return new (class WrappedBufferedWriter extends BufferedBytesWriter {
      protected doFlush(buf: Uint8Array): Promise<void> {
        return target.write(buf);
      }
    })(() => target.close(), bufferSize);
  }
  // BytesWriter.doWrite override: coalesce small writes; bypass for large ones.
  /**
   * Coalesce or immediately flush one byte buffer.
   *
   * Buffers at least as large as the coalesce buffer bypass accumulation after
   * pending bytes are flushed. Smaller buffers are copied into the internal
   * buffer, flushing first if needed.
   *
   * The base `Writer` invokes this hook while holding the per-instance FIFO, so
   * callers cannot contend for buffer room or overlap flushes.
   *
   * ```js
   * import { BufferedBytesWriter } from 'fino:stream';
   * class Sink extends BufferedBytesWriter { async doFlush(_buf) {} }
   * await new Sink().write(new Uint8Array([1, 2]));
   * ```
   *
   * @param buf Bytes to write.
   * @returns A promise that resolves after bytes are buffered or flushed.
   */
  protected doWrite(buf: Uint8Array): Promise<void> {
    return this.#writeHeld(buf);
  }
  /**
   * Write multiple byte buffers through the coalescing buffer.
   *
   * The complete vector batch occupies one writer operation. Small vectors are
   * accumulated and flushed only when the buffer fills. A vector at least as
   * large as the coalesce buffer flushes pending bytes first and then bypasses
   * accumulation.
   *
   * ```js
   * import { BufferedBytesWriter } from 'fino:stream';
   * class Sink extends BufferedBytesWriter { async doFlush(_buf) {} }
   * await new Sink().writev([new Uint8Array([1]), new Uint8Array([2])]);
   * ```
   *
   * @param vecs Byte vectors to write.
   * @param count Number of vectors from `vecs` to consider. Defaults to all.
   * @returns A promise that resolves after all selected vectors are buffered or flushed.
   */
  writev(vecs: Uint8Array[], count: number = vecs.length): Promise<void> {
    return queueWriterOperation(this, async () => {
      for (let i = 0; i < count; i++) {
        const v = vecs[i];
        if (!v || v.byteLength === 0) continue;
        await this.#writeHeld(v);
      }
    });
  }
  /**
   * Synchronously copy `buf` into the coalesce buffer.
   *
   * Returns true if the bytes were accumulated; false if the buffer
   * doesn't have enough room (caller must await flush() first, then retry).
   * Only safe to call when `buf.byteLength < this.#buf.byteLength`.
   *
   * ```js
   * import { BufferedBytesWriter } from 'fino:stream';
   * class Sink extends BufferedBytesWriter {
   *   async doFlush(_buf) {}
   *   tryAccumulate(buf) { return this._directAccumulate(buf); }
   * }
   * console.log(new Sink().tryAccumulate(new Uint8Array([1])));
   * ```
   *
   * @param buf Bytes to copy into the coalesce buffer.
   * @returns True when bytes were accumulated; false when a flush is needed.
   */
  protected _directAccumulate(buf: Uint8Array): boolean {
    if (this.#pending + buf.byteLength > this.#buf.byteLength) return false;
    this.#buf.set(buf, this.#pending);
    this.#pending += buf.byteLength;
    return true;
  }
  /**
   * Flush-hook implementation that drains the coalesce buffer.
   *
   * The public base `flush()` method invokes this after earlier writes. With no
   * pending bytes it is a no-op. Errors from `doFlush()` reject the caller and
   * the pending count has already been reset.
   *
   * The pending bytes are taken as a copy: `doFlush()` can suspend on
   * backpressure, and the coalesce buffer it was handed would otherwise be
   * refilled from offset zero by the next write while those bytes were still
   * on their way out.
   *
   * ```js
   * import { BufferedBytesWriter } from 'fino:stream';
   * class Sink extends BufferedBytesWriter { async doFlush(_buf) {} }
   * const writer = new Sink();
   * await writer.write(new Uint8Array([1]));
   * await writer.flush();
   * ```
   *
   * @returns A promise that resolves after pending bytes are emitted.
   */
  override async flush(): Promise<void> {
    await queueWriterOperation(this, () => this._flushHeld());
  }
  /**
   * Return the buffered bytes (a copy) and reset the pending count.
   * Used by subclasses that need to perform a synchronous flush (e.g. on
   * process exit) without going through the async flush path.
   *
   * ```js
   * import { BufferedBytesWriter } from 'fino:stream';
   * class Sink extends BufferedBytesWriter {
   *   async doFlush(_buf) {}
   *   take() { return this._takePending(); }
   * }
   * const writer = new Sink();
   * await writer.write(new Uint8Array([1]));
   * console.log(writer.take()?.byteLength);
   * ```
   *
   * @returns Pending bytes, or `null` when the buffer is empty.
   */
  protected _takePending(): Uint8Array | null {
    if (this.#pending === 0) return null;
    const out = this.#buf.slice(0, this.#pending);
    this.#pending = 0;
    return out;
  }
  /**
   * Drain pending bytes before writer cleanup.
   *
   * The base `close()` method invokes this hook after every previously admitted
   * operation. Its `finally` path still invokes the cleanup callback if
   * flushing fails.
   *
   * ```js
   * import { BufferedBytesWriter } from 'fino:stream';
   * class Sink extends BufferedBytesWriter { async doFlush(_buf) {} }
   * const writer = new Sink();
   * await writer.close();
   * ```
   *
   * @returns A promise that resolves after pending bytes are flushed.
   * @internal
   */
}
// ---------------------------------------------------------------------------
// FdWriter — libc write(2) backed BufferedBytesWriter
// ---------------------------------------------------------------------------
// Coalesce threshold: responses smaller than this use a single write(2)
// instead of scatter-gather writev(2). 64 KiB covers all normal HTTP responses.
const COALESCE_LIMIT = 65536;
/**
 * Descriptor byte transfer used by {@link FdWriter}: `write(2)` and, optionally,
 * `writev(2)` semantics. Without `writev`, large vectored writes are coalesced.
 *
 * @internal
 */
export interface FdWriterIo {
  readonly symbols: {
    write(fd: number, buffer: Uint8Array, length: number): number | bigint;
    writev?(fd: number, iov: ArrayBuffer, count: number): number | bigint;
  };
}
/**
 * Buffered writer backed by a POSIX file descriptor.
 *
 * `FdWriter` borrows the descriptor; the `onClose` callback owns descriptor
 * cleanup. Normal flushing uses libc `write(2)` and waits for runtime
 * writability on EAGAIN. `writev()` coalesces small batches and uses
 * scatter/gather `writev(2)` for large batches. `io` supplies the byte
 * transfer; it defaults to the `internal:io/stream` family.
 *
 * ```js
 * import { FdWriter } from 'fino:stream';
 * const writer = new FdWriter(1, () => {});
 * console.log(writer.fd);
 * await writer.close();
 * ```
 *
 * @internal
 */
export class FdWriter extends BufferedBytesWriter {
  /**
   * Private property `#fd` used by `FdWriter`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #fd = undefined;
   *
   *   readInternalState() {
   *     return this.#fd;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #fd: number;
  // Pre-allocated iovec buffer for the large-write scatter/gather slow path.
  /**
   * Private property `#iovBuf` used by `FdWriter`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #iovBuf = undefined;
   *
   *   readInternalState() {
   *     return this.#iovBuf;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #iovBuf = new ArrayBuffer(MAX_IOV * IOVEC_SIZE);
  /**
   * Private property `#iovView` used by `FdWriter`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #iovView = undefined;
   *
   *   readInternalState() {
   *     return this.#iovView;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #iovView = new DataView(this.#iovBuf);
  // Per-vector write cursors for partial-writev tracking.
  /**
   * Private property `#cursors` used by `FdWriter`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #cursors = undefined;
   *
   *   readInternalState() {
   *     return this.#cursors;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #cursors = new Int32Array(MAX_IOV);
  // Descriptor byte transfer: the stream family, or the stdio family for the
  // standard output writers so a virtual stdout receives their bytes.
  #io: FdWriterIo;
  /**
   * Create a writer for an existing file descriptor.
   *
   * The descriptor is borrowed and must remain valid until the writer closes.
   * `onClose` is required so callers can wire descriptor shutdown, socket
   * half-close, or reference counting in the owning abstraction.
   *
   * ```js
   * import { FdWriter } from 'fino:stream';
   * const writer = new FdWriter(1, () => console.log('stdout writer closed'));
   * console.log(writer.closed);
   * ```
   *
   * @param fd POSIX file descriptor to write to.
   * @param onClose Cleanup callback invoked by `close()`.
   * @param io Byte transfer for `fd`; defaults to the `internal:io/stream` family.
   * @internal
   */
  constructor(fd: number, onClose: () => void | Promise<void>, io: FdWriterIo = lib) {
    super(onClose);
    this.#fd = fd;
    this.#io = io;
  }
  /**
   * Raw borrowed file descriptor.
   *
   * The value is exposed for subclasses and close callbacks. Ownership remains
   * with the creator; reading this property does not keep the descriptor alive.
   *
   * ```js
   * import { FdWriter } from 'fino:stream';
   * const writer = new FdWriter(1, () => {});
   * console.log(writer.fd);
   * ```
   *
   * @returns The borrowed descriptor number.
   * @internal
   */
  get fd(): number {
    return this.#fd;
  }
  /**
   * Synchronous flush of the coalesce buffer via write(2). Used in contexts
   * where async is not available (e.g. `process.exit()`). EAGAIN is ignored
   * (partial writes are accepted on a best-effort basis). The method throws if
   * an asynchronous writer operation is pending rather than overtaking it.
   *
   * ```js
   * import { FdWriter } from 'fino:stream';
   * const writer = new FdWriter(1, () => {});
   * writer.flushSync();
   * ```
   *
   * @returns Nothing. Pending bytes may remain unwritten on EAGAIN or error.
   * @internal
   */
  flushSync(): void {
    const pending = this._takePending();
    if (pending === null) return;
    let off = 0;
    while (off < pending.byteLength) {
      const slice = off === 0 ? pending : pending.subarray(off);
      const n = Number(this.#io.symbols.write(this.#fd, slice, slice.byteLength));
      if (n > 0) {
        off += n;
        continue;
      }
      break;
    }
  }
  /**
   * Flush all bytes in `buf` with `write(2)`.
   *
   * Partial writes advance through the buffer. EAGAIN waits for descriptor
   * writability and retries. Closing the writer during the wait throws
   * `Writer closed during write`; other failures throw `write failed`.
   *
   * ```js
   * import { FdWriter } from 'fino:stream';
   * const writer = new FdWriter(1, () => {});
   * await writer.write(new Uint8Array());
   * ```
   *
   * @param buf Bytes to flush completely.
   * @returns A promise that resolves after all bytes are written.
   * @internal
   */
  protected async doFlush(buf: Uint8Array): Promise<void> {
    let off = 0;
    while (off < buf.byteLength) {
      const slice = off === 0 ? buf : buf.subarray(off);
      const n = Number(this.#io.symbols.write(this.#fd, slice, slice.byteLength));
      if (n > 0) {
        off += n;
        continue;
      }
      if (n < 0 && getErrno() === EAGAIN) {
        await loop.writable(this.#fd);
        continue;
      }
      throw new Error('write failed');
    }
  }
  /**
   * Write multiple buffers.
   *
   * Fast path (total at most 64 KiB): push each vec through the inherited
   * coalesce buffer, usually producing one syscall when it flushes.
   *
   * Slow path (total over 64 KiB): flush pending bytes, then use true
   * scatter/gather via `writev(2)` with no data copy. `count` must not exceed
   * the internal iovec limit. Closed writers, too many vectors, EAGAIN retry
   * failures, and writev errors throw.
   *
   * ```js
   * import { FdWriter } from 'fino:stream';
   * const writer = new FdWriter(1, () => {});
   * await writer.writev([new Uint8Array(), new Uint8Array()], 2);
   * ```
   *
   * @param vecs Byte vectors to write.
   * @param count Number of vectors from `vecs` to consider. Defaults to all.
   * @returns A promise that resolves after all selected vectors are written.
   * @internal
   */
  writev(vecs: Uint8Array[], count: number = vecs.length): Promise<void> {
    if (count === 0) return queueWriterOperation(this, async () => {});
    if (count > MAX_IOV)
      return Promise.reject(new Error(`writev: too many vectors (max ${MAX_IOV})`));
    let totalLen = 0;
    for (let i = 0; i < count; i++) totalLen += vecs[i]!.byteLength;
    const gather = this.#io.symbols.writev;
    if (totalLen <= COALESCE_LIMIT || gather === undefined) {
      // Fast path: accumulate synchronously into the coalesce buffer — no Promises
      // until the buffer is full and a flush is needed (rare for typical responses),
      // or until another caller already holds the writer.
      return super.writev(vecs, count);
    }
    // Slow path: scatter/gather writev(2) — zero copy for large writes. Takes
    // one turn on the queue covering both the coalesce flush that has to
    // precede it and the gather loop itself: the iovec block and the cursor
    // array are per-writer scratch, so a second writev running against them
    // concurrently would rewrite this one's vectors mid-syscall.
    return queueWriterOperation(this, async () => {
      await this._flushHeld();
      const cursors = this.#cursors;
      cursors.fill(0, 0, count);
      const view = this.#iovView;
      while (true) {
        let iovcnt = 0;
        for (let i = 0; i < count; i++) {
          const vec = vecs[i]!;
          const cursor = cursors[i]!;
          const rem = vec.byteLength - cursor;
          if (rem <= 0) continue;
          const off = iovcnt * IOVEC_SIZE;
          view.setBigUint64(off, Pointer.addr(vec) + BigInt(cursor), true);
          view.setBigUint64(off + 8, BigInt(rem), true);
          iovcnt++;
        }
        if (iovcnt === 0) break;
        const n = Number(gather(this.#fd, this.#iovBuf, iovcnt));
        if (n < 0) {
          if (getErrno() === EAGAIN) {
            await loop.writable(this.#fd);
            continue;
          }
          throw new Error('writev failed');
        }
        if (n === 0) {
          await loop.writable(this.#fd);
          continue;
        }
        let rem = n;
        for (let i = 0; i < count && rem > 0; i++) {
          const vec = vecs[i]!;
          const cursor = cursors[i]!;
          const avail = vec.byteLength - cursor;
          if (avail <= 0) continue;
          if (rem >= avail) {
            cursors[i] = cursor + avail;
            rem -= avail;
          } else {
            cursors[i] = cursor + rem;
            rem = 0;
          }
        }
      }
    });
  }
}
// ---------------------------------------------------------------------------
// Channel<T> — one FIFO value channel with size-based capacity
// ---------------------------------------------------------------------------
/**
 * Capacity policy for a `Channel`.
 *
 * `highWaterMark` is the total size the channel may hold before a `send()`
 * waits. `size(value)` measures one value for that budget, so the same channel
 * can bound a count of messages (the default size of `1`) or a number of bytes
 * (`size: (chunk) => chunk.byteLength`).
 *
 * ```ts no_run
 * import { Channel } from 'fino:stream';
 *
 * // Up to 1 MiB of unread chunks before producers wait.
 * const body = new Channel<Uint8Array>({
 *   highWaterMark: 1024 * 1024,
 *   size: (chunk) => chunk.byteLength,
 * });
 * ```
 */
export interface ChannelOptions<T> {
  /**
   * Total queued size accepted without waiting for a receiver.
   *
   * Defaults to `0`, a rendezvous where every send waits for a receiver to take
   * its value. `Infinity` never applies backpressure. Must be a non-negative
   * number; a value whose size would carry the queue past this mark is still
   * queued in FIFO order, but its `send()` settles only once enough earlier
   * values are taken (or a receiver takes it).
   */
  highWaterMark?: number;
  /**
   * Measure one value against `highWaterMark`.
   *
   * Defaults to counting every value as `1`. It is called once per value, when
   * the value is offered, and must return a non-negative number.
   */
  size?: (value: T) => number;
}
/**
 * Cancellation for one `Channel.send()` or `Channel.receive()` call.
 *
 * Aborting a parked send removes its value from the queue before any receiver
 * sees it. Aborting a parked receive removes the receiver without consuming a
 * value. Either call rejects with the signal's `reason`. A call that already
 * completed is unaffected.
 */
export interface ChannelOperationOptions {
  /** Abort signal for this call. Passing `null` is equivalent to omitting it. */
  signal?: AbortSignal | null;
}
// Settlement for a send parked beyond the high-water mark.
interface ParkedSend {
  resolve(): void;
  reject(reason: unknown): void;
  signal: AbortSignal | null;
  onAbort: (() => void) | null;
}
interface ChannelEntry<T> {
  value: T;
  size: number;
  next: ChannelEntry<T> | null;
  parked: ParkedSend | null;
}
// One parked receive. Every receiver has this two-field shape so the hand-off
// path stays monomorphic; take() and abortable receives wrap the functions.
interface ChannelReceiver<T> {
  resolve(result: ReadResult<T>): void;
  reject(reason: unknown): void;
}
const RESOLVED = Promise.resolve();
function settleEnd<T>(receiver: ChannelReceiver<T>, error: Error | null): void {
  if (error === null) receiver.resolve(READ_DONE);
  else receiver.reject(error);
}
let closeAndDrain: <T>(channel: Channel<T>, error?: Error) => Promise<void>;
// Shared Reader/Writer state for one channel. A class keeps the facades'
// state calls monomorphic across channels, unlike per-instance closures.
class ChannelEndpoint<T> implements ReadableState<T>, WritableState<T> {
  readonly #channel: Channel<T>;
  constructor(channel: Channel<T>) {
    this.#channel = channel;
  }
  read(): Promise<ReadResult<T>> {
    return this.#channel.receive();
  }
  closeReader(error?: Error): void {
    this.#channel.cancel(error);
  }
  write(value: T): Promise<void> {
    return this.#channel.send(value);
  }
  flush(): Promise<void> {
    return RESOLVED;
  }
  closeWriter(error?: Error): Promise<void> {
    return closeAndDrain(this.#channel, error);
  }
}
function checkHighWaterMark(value: number): number {
  if (typeof value !== 'number' || !(value >= 0))
    throw new RangeError('highWaterMark must be a non-negative number');
  return value;
}
/**
 * In-memory FIFO channel with optional backpressure, cancellation, and
 * `Reader`/`Writer` endpoints.
 *
 * A channel is the single queueing mechanism behind Fino's value streams:
 * rendezvous hand-off, bounded buffering, unbounded producer-ahead queues, and
 * byte-budgeted protocol bodies are the same object with a different
 * `highWaterMark` and `size`. Values are always delivered in send order and
 * receivers are served in arrival order.
 *
 * ## Producing
 *
 * - `send(value)` queues the value and resolves once it is within the
 *   high-water mark or a receiver takes it. It accepts an abort signal.
 * - `trySend(value)` is the synchronous variant for native callbacks: it hands
 *   the value to a waiting receiver or queues it when it fits, and otherwise
 *   returns `false` without queueing anything.
 * - `close(error?)` stops admission. Receivers drain values queued before the
 *   close and then observe EOF, or the supplied terminal `error`.
 *
 * ## Consuming
 *
 * - `receive()` resolves with `{ done: false, value }`, or `{ done: true }`
 *   after a clean close drains. It accepts an abort signal.
 * - `take()` resolves with the value itself and rejects at the end, for
 *   queues whose end is exceptional.
 * - `takeAll()` synchronously removes everything currently queued, for
 *   hand-over to another consumer.
 * - `cancel(reason?)` is consumer-side termination: queued values are dropped,
 *   parked sends reject (with `reason` or a `ChannelCancelledError`), and later
 *   receives see EOF, or reject with `reason` when one is given.
 *
 * `reader` and `writer` are the standard `fino:stream` endpoints over the same
 * state, so a channel can be passed wherever a `Reader` or `Writer` is expected.
 * Iterating the channel iterates its reader. As with any `Reader`, leaving a
 * `for await` loop early (`break`, `return`, or a throw) does not cancel the
 * channel: unread values stay queued for the next receiver. Call `cancel()`
 * (or dispose the channel) to release them. Disposing the channel cancels it.
 *
 * ```ts no_run
 * import { Channel } from 'fino:stream';
 *
 * const jobs = new Channel<string>({ highWaterMark: 16 });
 * const worker = (async () => {
 *   for await (const job of jobs) console.log('run', job);
 * })();
 * await jobs.send('a');
 * await jobs.send('b');
 * jobs.close();
 * await worker;
 * ```
 */
export class Channel<T> implements AsyncIterable<T>, AsyncDisposable {
  readonly #highWaterMark: number;
  readonly #size: ((value: T) => number) | null;
  #head: ChannelEntry<T> | null = null;
  #tail: ChannelEntry<T> | null = null;
  // First entry whose send is still parked; every entry before it is admitted.
  #parked: ChannelEntry<T> | null = null;
  #admittedSize = 0;
  #queuedSize = 0;
  #length = 0;
  #receivers: ChannelReceiver<T>[] = [];
  #drainWaiters: Array<{ resolve(): void; reject(reason: unknown): void }> = [];
  #closed = false;
  #closeError: Error | null = null;
  #cancelled = false;
  #cancelError: Error | null = null;
  // False once closed or cancelled; one flag keeps the send paths to one check.
  #accepting = true;
  #reader: Reader<T> | null = null;
  #writer: Writer<T> | null = null;
  #endpointState: ChannelEndpoint<T> | null = null;
  /**
   * Create an empty channel.
   *
   * With no options the channel is a rendezvous: `send()` settles only when a
   * receiver takes the value. Throws `RangeError` for a negative or non-numeric
   * `highWaterMark`.
   */
  constructor(options: ChannelOptions<T> = {}) {
    this.#highWaterMark = checkHighWaterMark(options.highWaterMark ?? 0);
    this.#size = options.size ?? null;
  }
  /** The configured high-water mark. */
  get highWaterMark(): number {
    return this.#highWaterMark;
  }
  /** Number of values queued and not yet received, including parked sends. */
  get length(): number {
    return this.#length;
  }
  /** Total `size()` of the values counted by `length`. */
  get queuedSize(): number {
    return this.#queuedSize;
  }
  /** Number of `receive()` calls currently parked waiting for a value. */
  get waitingReceivers(): number {
    return this.#receivers.length;
  }
  /** Whether the channel stopped accepting values through `close()` or `cancel()`. */
  get closed(): boolean {
    return this.#closed || this.#cancelled;
  }
  /**
   * Producer endpoint over this channel.
   *
   * `writer.write(value)` is `send(value)`. `writer.close(error?)` closes the
   * channel and resolves once every queued value has been received; it rejects
   * if the channel is cancelled first.
   */
  get writer(): Writer<T> {
    return (this.#writer ??= new Writer<T>(this.#endpoint()));
  }
  /**
   * Consumer endpoint over this channel.
   *
   * `reader.read()` is `receive()`. `reader.close(error?)` is `cancel(error)`.
   */
  get reader(): Reader<T> {
    return (this.#reader ??= new Reader<T>(this.#endpoint()));
  }
  #endpoint(): ChannelEndpoint<T> {
    return (this.#endpointState ??= new ChannelEndpoint(this));
  }
  static {
    closeAndDrain = (channel, error) => channel.#closeAndDrain(error);
  }
  // Whether a value of `size` fits behind every admitted value. A zero mark is
  // a rendezvous: nothing is admitted, not even zero-size values.
  #fits(size: number): boolean {
    return (
      this.#parked === null &&
      this.#highWaterMark !== 0 &&
      this.#admittedSize + size <= this.#highWaterMark
    );
  }
  #measure(value: T): number {
    const size = this.#size!(value);
    if (typeof size !== 'number' || !(size >= 0))
      throw new RangeError('Channel size() must return a non-negative number');
    return size;
  }
  #sendRejection(): Error {
    return this.#closed
      ? new Error('Writer is closed')
      : (this.#cancelError ?? new ChannelCancelledError());
  }
  #append(entry: ChannelEntry<T>): void {
    if (this.#tail === null) this.#head = entry;
    else this.#tail.next = entry;
    this.#tail = entry;
    this.#length++;
    this.#queuedSize += entry.size;
  }
  /**
   * Offer one value and resolve once it is within capacity or received.
   *
   * A waiting receiver takes the value immediately. Otherwise the value joins
   * the FIFO; the promise resolves when the queued size ahead of and including
   * it fits `highWaterMark`. Rejects with `Error('Writer is closed')` after
   * `close()`, with the cancellation reason (or `ChannelCancelledError`) when
   * the channel is or becomes cancelled, and with the signal's reason when
   * `options.signal` aborts while the send is parked, in which case the value
   * is withdrawn.
   */
  send(value: T, options?: ChannelOperationOptions): Promise<void> {
    if (!this.#accepting) return Promise.reject(this.#sendRejection());
    const receiver = this.#receivers.shift();
    if (receiver !== undefined) {
      receiver.resolve(readResult(value));
      return RESOLVED;
    }
    let size = 1;
    if (this.#size !== null) {
      try {
        size = this.#measure(value);
      } catch (error) {
        return Promise.reject(error);
      }
    }
    if (this.#fits(size)) {
      this.#admittedSize += size;
      this.#append({ value, size, next: null, parked: null });
      return RESOLVED;
    }
    return this.#parkSend(value, size, options?.signal ?? null);
  }
  #parkSend(value: T, size: number, signal: AbortSignal | null): Promise<void> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    return new Promise<void>((resolve, reject) => {
      const parked: ParkedSend = { resolve, reject, signal, onAbort: null };
      const entry: ChannelEntry<T> = { value, size, next: null, parked };
      if (signal !== null) {
        parked.onAbort = () => this.#withdraw(entry);
        signal.addEventListener('abort', parked.onAbort, { once: true });
      }
      this.#append(entry);
      if (this.#parked === null) this.#parked = entry;
    });
  }
  /**
   * Offer one value without waiting.
   *
   * Hands the value to a waiting receiver, or queues it when its size fits
   * under `highWaterMark` behind every value already queued. Returns `false`,
   * leaving the channel unchanged, when the channel is closed or cancelled or
   * the value does not fit; callers decide whether that means drop, retry, or
   * fail. Never parks and never allocates a promise. Throws `RangeError`,
   * leaving the channel unchanged, when `size()` returns a negative or
   * non-numeric value (`send()` rejects with the same error).
   */
  trySend(value: T): boolean {
    if (!this.#accepting) return false;
    const receiver = this.#receivers.shift();
    if (receiver !== undefined) {
      receiver.resolve(readResult(value));
      return true;
    }
    const size = this.#size === null ? 1 : this.#measure(value);
    if (!this.#fits(size)) return false;
    this.#admittedSize += size;
    this.#append({ value, size, next: null, parked: null });
    return true;
  }
  #withdraw(entry: ChannelEntry<T>): void {
    let previous: ChannelEntry<T> | null = null;
    let node = this.#head;
    while (node !== null && node !== entry) {
      previous = node;
      node = node.next;
    }
    if (node === null) return;
    if (previous === null) this.#head = entry.next;
    else previous.next = entry.next;
    if (this.#tail === entry) this.#tail = previous;
    if (this.#parked === entry) this.#parked = entry.next;
    this.#length--;
    this.#queuedSize -= entry.size;
    const parked = entry.parked!;
    entry.parked = null;
    parked.reject(parked.signal!.reason);
    this.#admitParked();
    this.#notifyDrained();
  }
  #admitParked(): void {
    let entry = this.#parked;
    if (this.#highWaterMark === 0) return;
    while (entry !== null && this.#admittedSize + entry.size <= this.#highWaterMark) {
      this.#admittedSize += entry.size;
      this.#releaseSend(entry);
      entry = entry.next;
    }
    this.#parked = entry;
  }
  #releaseSend(entry: ChannelEntry<T>): void {
    const parked = entry.parked;
    if (parked === null) return;
    entry.parked = null;
    if (parked.onAbort !== null) parked.signal!.removeEventListener('abort', parked.onAbort);
    parked.resolve();
  }
  #shift(): T {
    const entry = this.#head!;
    this.#head = entry.next;
    if (this.#head === null) this.#tail = null;
    this.#length--;
    this.#queuedSize -= entry.size;
    if (entry === this.#parked) {
      this.#parked = entry.next;
      this.#releaseSend(entry);
    } else {
      this.#admittedSize -= entry.size;
    }
    if (this.#parked !== null) this.#admitParked();
    if (this.#head === null && this.#closed) this.#notifyDrained();
    return entry.value;
  }
  /**
   * Receive the next value in FIFO order.
   *
   * Resolves `{ done: false, value }` immediately when a value is queued, or
   * parks until one is sent. After `close()` drains it resolves `{ done: true }`,
   * or rejects with the close error. After `cancel()` it resolves done, or
   * rejects with the cancellation reason. Rejects with the signal's reason when
   * `options.signal` aborts while parked; no value is consumed in that case.
   */
  receive(options?: ChannelOperationOptions): Promise<ReadResult<T>> {
    if (this.#head !== null) return Promise.resolve(readResult(this.#shift()));
    if (this.#cancelled || this.#closed) return this.#ended();
    if (options?.signal != null) return this.#parkAbortableRead(options.signal);
    // The executor captures only `this`; anything else captured here would make
    // V8 allocate a closure context on every receive, hand-offs included.
    return new Promise<ReadResult<T>>((resolve, reject) => {
      this.#receivers.push({ resolve, reject });
    });
  }
  #ended(): Promise<ReadResult<T>> {
    const error = this.#terminalError();
    return error === null ? Promise.resolve(READ_DONE) : Promise.reject(error);
  }
  /**
   * Receive the next value itself rather than a `ReadResult`.
   *
   * Identical to `receive()` except at the end: after a clean `close()` or
   * `cancel()` it rejects with `Error('Channel is closed')` instead of
   * resolving done. Use it where the end of the channel is exceptional, such as
   * an accept queue that is always closed with an explicit error.
   */
  take(options?: ChannelOperationOptions): Promise<T> {
    if (this.#head !== null) return Promise.resolve(this.#shift());
    if (this.#cancelled || this.#closed)
      return Promise.reject(this.#terminalError() ?? new Error('Channel is closed'));
    return new Promise<T>((resolve, reject) => {
      const unwrap = (result: ReadResult<T>): void => {
        if (result.done) reject(new Error('Channel is closed'));
        else resolve(result.value);
      };
      const signal = options?.signal ?? null;
      if (signal === null) this.#receivers.push({ resolve: unwrap, reject });
      else this.#parkAbortable(signal, unwrap, reject);
    });
  }
  #terminalError(): Error | null {
    return this.#cancelled ? this.#cancelError : this.#closeError;
  }
  #parkAbortableRead(signal: AbortSignal): Promise<ReadResult<T>> {
    return new Promise<ReadResult<T>>((resolve, reject) =>
      this.#parkAbortable(signal, resolve, reject),
    );
  }
  #parkAbortable(
    signal: AbortSignal,
    resolve: (result: ReadResult<T>) => void,
    reject: (reason: unknown) => void,
  ): void {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      const index = this.#receivers.indexOf(receiver);
      if (index !== -1) this.#receivers.splice(index, 1);
      reject(signal.reason);
    };
    const receiver: ChannelReceiver<T> = {
      resolve(result) {
        signal.removeEventListener('abort', onAbort);
        resolve(result);
      },
      reject(reason) {
        signal.removeEventListener('abort', onAbort);
        reject(reason);
      },
    };
    signal.addEventListener('abort', onAbort, { once: true });
    this.#receivers.push(receiver);
  }
  /**
   * Remove and return every queued value, oldest first, without waiting.
   *
   * Parked sends whose values are taken resolve. Use it to hand a backlog to a
   * consumer that switches from receiving to a direct callback.
   */
  takeAll(): T[] {
    const values: T[] = [];
    while (this.#head !== null) values.push(this.#shift());
    return values;
  }
  /**
   * Stop accepting values; receivers drain what is queued, then see the end.
   *
   * Without `error`, drained receivers observe `{ done: true }`. With `error`,
   * they reject with it after every earlier value. Parked sends keep their
   * place and still resolve as their values are received. A no-op once the
   * channel is closed or cancelled, so the first terminal signal wins.
   */
  close(error?: Error): void {
    if (this.#closed || this.#cancelled) return;
    this.#closed = true;
    this.#accepting = false;
    this.#closeError = error ?? null;
    if (this.#head !== null) return;
    const receivers = this.#receivers;
    this.#receivers = [];
    for (const receiver of receivers) settleEnd(receiver, this.#closeError);
    this.#notifyDrained();
  }
  /**
   * Consumer-side termination: drop queued values and refuse further sends.
   *
   * Parked sends, and pending `writer.close()` drains, reject with `reason` or
   * a `ChannelCancelledError`. Parked and later receives resolve done without
   * `reason`, or reject with it. Later sends reject the same way (or with
   * `Error('Writer is closed')` after `close()`) and `trySend()` returns
   * `false`. A channel already closed with an error keeps that error when
   * cancelled without a `reason`, so a failed stream never reads as a clean
   * end. Idempotent; the first reason wins.
   */
  cancel(reason?: Error): void {
    if (this.#cancelled) return;
    this.#cancelled = true;
    this.#accepting = false;
    // A channel already closed with an error keeps reporting that error.
    this.#cancelError = reason ?? this.#closeError;
    const failure = this.#cancelError ?? new ChannelCancelledError();
    let entry = this.#head;
    this.#head = this.#tail = this.#parked = null;
    this.#length = this.#queuedSize = this.#admittedSize = 0;
    while (entry !== null) {
      const parked = entry.parked;
      if (parked !== null) {
        entry.parked = null;
        if (parked.onAbort !== null) parked.signal!.removeEventListener('abort', parked.onAbort);
        parked.reject(failure);
      }
      entry = entry.next;
    }
    for (const waiter of this.#drainWaiters.splice(0)) waiter.reject(failure);
    const receivers = this.#receivers;
    this.#receivers = [];
    for (const receiver of receivers) settleEnd(receiver, this.#cancelError);
  }
  #closeAndDrain(error?: Error): Promise<void> {
    this.close(error);
    if (this.#head === null) return RESOLVED;
    return new Promise<void>((resolve, reject) => this.#drainWaiters.push({ resolve, reject }));
  }
  #notifyDrained(): void {
    if (this.#head !== null || this.#drainWaiters.length === 0) return;
    for (const waiter of this.#drainWaiters.splice(0)) waiter.resolve();
  }
  /** Iterate received values through `reader`. */
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return this.reader;
  }
  /** Cancel the channel when leaving an `await using` scope. */
  [Symbol.asyncDispose](): Promise<void> {
    this.cancel();
    return RESOLVED;
  }
}
/**
 * `Channel` with no capacity limit: sends never wait for a receiver.
 *
 * Equivalent to `new Channel({ highWaterMark: Infinity })`. Writes resolve
 * after appending to the FIFO, so a producer that outpaces its consumer retains
 * arbitrary memory; prefer a finite `highWaterMark` unless that is acceptable.
 * Writer close drains accepted values before EOF; reader close releases unread
 * values.
 *
 * ```ts no_run
 * import { UnboundedChannel } from 'fino:stream';
 *
 * const channel = new UnboundedChannel<number>();
 * await channel.writer.write(1);
 * await channel.writer.write(2);
 * await channel.writer.close();
 * for await (const value of channel.reader) console.log(value);
 * ```
 */
export class UnboundedChannel<T> extends Channel<T> {
  /** Create an empty unbounded channel, optionally with a custom `size()` for `queuedSize`. */
  constructor(options: Omit<ChannelOptions<T>, 'highWaterMark'> = {}) {
    super({ ...options, highWaterMark: Infinity });
  }
}
/** Pull side of a source drained by `ReadAhead`: a stream reader's `read()`/`cancel()`. */
export interface ReadAheadSource<T> {
  read(): Promise<{ done: boolean; value?: T }>;
  cancel(reason?: unknown): unknown;
}
/** Bounds and hooks for `ReadAhead`. */
export interface ReadAheadOptions<T> {
  /** Maximum queued size, measured by `size`, before the pump waits for a consumer. */
  highWaterMark: number;
  /** Measure one value; defaults to counting values. */
  size?: (value: T) => number;
  /** Observe each value as it leaves the source, before it is queued. */
  onValue?: (value: T) => void;
  /**
   * Rejects when the source fails out of band, even while no read is pending.
   * Lets a full `ReadAhead` report the failure without reading further ahead.
   */
  failure?: Promise<unknown> | null;
}
/**
 * Bounded eager pump from a pull source into a `Channel`.
 *
 * Reads the source ahead of its consumer until `highWaterMark` worth of values
 * is queued, so the source's end or failure is observed even when nobody is
 * reading. Once that much is queued the pump stops reading, keeping the
 * source's backpressure tied to the consumer; a `failure` promise still
 * reports the source failing then. `settled` resolves once the source has ended, failed, or been
 * cancelled; queued values remain readable afterward and a source failure is
 * delivered to the consumer after them. `cancel()` drops queued values, cancels
 * the source (resolving a pending read), and makes later receives reject with
 * `reason` or end cleanly without one.
 *
 * ```ts no_run
 * import { ReadAhead } from 'internal:stream';
 *
 * const ahead = new ReadAhead(stream.getReader(), { highWaterMark: 1 << 20, size: (c) => c.byteLength });
 * void ahead.settled.then(() => console.log('source finished'));
 * for (let r = await ahead.receive(); !r.done; r = await ahead.receive()) use(r.value);
 * ```
 */
export class ReadAhead<T> {
  readonly #source: ReadAheadSource<T>;
  readonly #channel: Channel<T>;
  readonly #onValue: ((value: T) => void) | null;
  readonly #settled = Promise.withResolvers<void>();
  #state: 'pumping' | 'ended' | 'failed' | 'cancelled' = 'pumping';
  /** Start pumping `source` immediately. */
  constructor(source: ReadAheadSource<T>, options: ReadAheadOptions<T>) {
    this.#source = source;
    this.#channel = new Channel<T>({
      highWaterMark: options.highWaterMark,
      ...(options.size === undefined ? {} : { size: options.size }),
    });
    this.#onValue = options.onValue ?? null;
    options.failure?.then(undefined, (error: unknown) => {
      if (this.#state !== 'pumping') return;
      this.#finish('failed', error instanceof Error ? error : new Error(String(error)));
    });
    void this.#pump();
  }
  /** `'pumping'` until the source ends, fails, or is cancelled. */
  get state(): 'pumping' | 'ended' | 'failed' | 'cancelled' {
    return this.#state;
  }
  /** Resolves once the source has ended, failed, or been cancelled; never rejects. */
  get settled(): Promise<void> {
    return this.#settled.promise;
  }
  /** Size of the values queued and not yet received. */
  get queuedSize(): number {
    return this.#channel.queuedSize;
  }
  async #pump(): Promise<void> {
    try {
      while (this.#state === 'pumping') {
        const result = await this.#source.read();
        if (this.#state !== 'pumping') return;
        if (result.done) {
          this.#finish('ended');
          return;
        }
        const value = result.value as T;
        this.#onValue?.(value);
        await this.#channel.send(value);
      }
    } catch (error) {
      if (this.#state !== 'pumping') return;
      this.#finish('failed', error instanceof Error ? error : new Error(String(error)));
    }
  }
  #finish(state: 'ended' | 'failed', error?: Error): void {
    this.#state = state;
    this.#channel.close(error);
    this.#settled.resolve();
  }
  /** Receive the next queued value, waiting for the source when none is queued. */
  receive(): Promise<ReadResult<T>> {
    return this.#channel.receive();
  }
  /**
   * Stop pumping, drop queued values, and cancel the source. Idempotent.
   *
   * The returned promise settles once the source's own cancellation has, and
   * never rejects; the source is cancelled only while it is still being pumped.
   */
  async cancel(reason?: Error): Promise<void> {
    if (this.#state === 'cancelled') return;
    const pumping = this.#state === 'pumping';
    this.#state = 'cancelled';
    this.#channel.cancel(reason);
    this.#settled.resolve();
    if (!pumping) return;
    try {
      await this.#source.cancel(reason);
    } catch (_) {}
  }
}
