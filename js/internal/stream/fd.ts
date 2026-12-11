/**
 * internal:stream/fd — POSIX file-descriptor stream adapters (`FdReader`, `FdWriter`).
 *
 * `FdReader` and `FdWriter` borrow nonblocking POSIX descriptors and implement
 * the `BufferedBytesReader` / `BufferedBytesWriter` template methods over libc
 * `read(2)`, `write(2)`, and `writev(2)` using the `internal:io/stream` family
 * and `internal:runtime/loop` readiness notifications.
 *
 * @internal
 */
import { Pointer } from 'fino:ffi';
import { lib as streamLib } from 'internal:io/stream';
import { readErrno } from 'internal:io/platform';
import { os } from 'internal:process';
import { Stat } from 'internal:file/stat';
import * as loop from 'internal:runtime/loop';
import {
  BufferedBytesReader,
  BufferedBytesWriter,
  READ_DONE,
  queueWriterOperation,
  readResult,
  type BytesReadOptions,
  type ReadResult,
} from './core.ts';
const EAGAIN = os === 'darwin' ? 35 : 11;
const EINTR = 4;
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
/**
 * Descriptor byte transfer used by {@link FdReader}: `read(2)` and optional
 * `fcntl(2)` / `fstat(2)` probes plus optional `errno()` override for tests.
 *
 * @internal
 */
export interface FdReaderIo {
  readonly symbols: {
    read(fd: number, buffer: Uint8Array, length: number): number | bigint;
    fcntl?(fd: number, cmd: number, arg: number): number | bigint;
    fstat?(fd: number, buf: ArrayBuffer): number | bigint;
  };
  errno?(): number;
}
/** Optional behavior hints for {@link FdReader}. @internal */
export interface FdReaderOptions {
  /**
   * When provided, skips constructor `fcntl(F_GETFL)` and `fstat(2)` probes.
   * Set to `true` for descriptors already known to be non-blocking sockets or
   * regular files so `doPullInto` attempts `read(2)` before arming readiness.
   */
  readBeforeReady?: boolean;
}
export class FdReader extends BufferedBytesReader {
  #fd: number;
  #io: FdReaderIo;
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
   * @param io Byte transfer for `fd`; defaults to the `internal:io/stream` family.
   * @internal
   */
  constructor(
    fd: number,
    onClose: () => void | Promise<void>,
    ioOrOptions?: FdReaderIo | FdReaderOptions,
    options?: FdReaderOptions,
  ) {
    super(() => {
      // Withdraw only this reader's own wait: it ends the parked read with
      // end of stream, and leaves any other waiter on the descriptor alone.
      // Being this waiter's own, it is safe even after the owner closed the
      // descriptor and the number went to another socket.
      this.#pending?.withdraw();
      return onClose();
    });
    const io: FdReaderIo =
      ioOrOptions !== undefined && 'symbols' in ioOrOptions ? ioOrOptions : lib;
    const opts: FdReaderOptions | undefined =
      ioOrOptions !== undefined && !('symbols' in ioOrOptions) ? ioOrOptions : options;
    this.#fd = fd;
    this.#io = io;
    if (opts?.readBeforeReady !== undefined) {
      this.#readBeforeReady = opts.readBeforeReady;
    } else {
      const flags = io.symbols.fcntl ? Number(io.symbols.fcntl(fd, F_GETFL, 0)) : -1;
      this.#readBeforeReady = os === 'linux' && flags >= 0 && (flags & O_NONBLOCK) !== 0;
      if (io.symbols.fstat) {
        const statBuf = new ArrayBuffer(256);
        if (Number(io.symbols.fstat(fd, statBuf)) === 0) {
          const stat = Stat.parse(statBuf);
          // A vnode's kqueue read filter need not fire at EOF. File type is stable
          // for this borrowed descriptor; size and offset are not readiness gates.
          this.#readBeforeReady ||= stat.isFile() || stat.isDirectory();
        }
      }
    }
  }
  #getErrno(): number {
    return this.#io.errno ? this.#io.errno() : getErrno();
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
  protected async doPullInto(
    buffer: Uint8Array,
    options?: BytesReadOptions,
  ): Promise<ReadResult<number>> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    while (true) {
      if (this.closed) return READ_DONE;
      signal?.throwIfAborted();
      if (this.#fd < 0) throw new Error('read failed');
      if (!this.#readBeforeReady && this.#avail <= 0) {
        const watch = loop.readableOrAbort(this.#fd, signal ?? undefined);
        this.#pending = watch;
        try {
          this.#avail = await watch;
        } catch (error) {
          if (error instanceof loop.ReadinessWithdrawnError) return READ_DONE;
          throw error;
        } finally {
          if (this.#pending === watch) this.#pending = null;
        }
      }
      let n: number;
      let err = 0;
      while (true) {
        n = Number(this.#io.symbols.read(this.#fd, buffer, buffer.byteLength));
        if (n >= 0) break;
        err = this.#getErrno();
        if (err !== EINTR) break;
      }
      if (n > 0) {
        this.#avail = Math.max(0, this.#avail - n);
        return readResult(n);
      }
      if (n === 0) return READ_DONE;
      if (err !== EAGAIN) return READ_DONE;
      const watch = loop.readableOrAbort(this.#fd, signal ?? undefined);
      this.#pending = watch;
      try {
        this.#avail = await watch;
      } catch (error) {
        if (error instanceof loop.ReadinessWithdrawnError) return READ_DONE;
        throw error;
      } finally {
        if (this.#pending === watch) this.#pending = null;
      }
    }
  }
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
  errno?(): number;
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
  #fd: number;
  // Pre-allocated iovec buffer for the large-write scatter/gather slow path.
  #iovBuf = new ArrayBuffer(MAX_IOV * IOVEC_SIZE);
  #iovView = new DataView(this.#iovBuf);
  // Per-vector write cursors for partial-writev tracking.
  #cursors = new Int32Array(MAX_IOV);
  // Descriptor byte transfer: the stream family, or the stdio family for the
  // standard output writers so a virtual stdout receives their bytes.
  #io: FdWriterIo;
  // The writability wait in flight; writes are serialized, so at most one.
  #pending: loop.ReadinessWatch<void> | null = null;
  #aborted = false;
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
    super(async () => {
      this.#pending?.withdraw();
      await onClose();
    });
    this.#fd = fd;
    this.#io = io;
  }
  #getErrno(): number {
    return this.#io.errno ? this.#io.errno() : getErrno();
  }
  async #waitWritable(): Promise<void> {
    if (this.#aborted) throw new Error('Writer closed during write');
    const watch = loop.writableOrAbort(this.#fd);
    this.#pending = watch;
    try {
      await watch;
    } catch (error) {
      if (error instanceof loop.ReadinessWithdrawnError) {
        throw new Error('Writer closed during write');
      }
      throw error;
    } finally {
      if (this.#pending === watch) this.#pending = null;
    }
  }
  override close(error?: Error): Promise<void> {
    if (error !== undefined) {
      this.#aborted = true;
      this.#pending?.withdraw();
    }
    return super.close(error);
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
      let n: number;
      while (true) {
        n = Number(this.#io.symbols.write(this.#fd, slice, slice.byteLength));
        if (n >= 0 || this.#getErrno() !== EINTR) break;
      }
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
      let n: number;
      let err = 0;
      while (true) {
        n = Number(this.#io.symbols.write(this.#fd, slice, slice.byteLength));
        if (n >= 0) break;
        err = this.#getErrno();
        if (err !== EINTR) break;
      }
      if (n > 0) {
        off += n;
        continue;
      }
      if (n < 0 && err === EAGAIN) {
        await this.#waitWritable();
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
    if (count === 0) return queueWriterOperation(this, () => undefined);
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
        let n: number;
        let err = 0;
        while (true) {
          n = Number(gather(this.#fd, this.#iovBuf, iovcnt));
          if (n >= 0) break;
          err = this.#getErrno();
          if (err !== EINTR) break;
        }
        if (n < 0) {
          if (err === EAGAIN) {
            await this.#waitWritable();
            continue;
          }
          throw new Error('writev failed');
        }
        if (n === 0) {
          await this.#waitWritable();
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
