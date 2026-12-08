/**
 * fino:bytes/random-access — positional byte sources for lazily read formats.
 *
 * Columnar and indexed formats (Parquet, Arrow IPC files, zip archives) keep
 * an index at the end of the file and the data it points to elsewhere. Reading
 * them through a stream or a whole-file buffer downloads bytes the caller never
 * uses. A `RandomAccessSource` instead answers two questions — how large is
 * the object (`size()`), and what bytes lie at a given range (`read()`) — so a
 * reader can fetch its footer first and then only the spans it needs.
 *
 * ## Adapters
 *
 * - `bytesSource()` serves an in-memory buffer without copying.
 * - `fileHandleSource()` adapts any positional file handle (`pread` and
 *   `size`), which covers `DiskFileSystem`, `MemoryFileSystem`, simulation
 *   filesystems, and `S3FileSystem` handles; `openFileSource()` opens a path
 *   on such a filesystem and owns the handle.
 * - `httpSource()` issues HTTP `Range` requests (RFC 9110 §14) with `fetch`.
 * - `S3Client.openSource()` in `fino:storage` reads an object with ranged S3
 *   `GET`s.
 *
 * On top of any source, `readRanges()` reads several spans at once and
 * coalesces nearby spans into fewer requests, and `trackReads()` counts reads
 * and bytes for observability and tests.
 *
 * ## Contract
 *
 * `read(offset, length)` resolves with exactly `length` bytes, or fewer only
 * when the range reaches the end of the source (a read starting at or past
 * the end resolves empty). Offsets and lengths are non-negative safe integers;
 * anything else throws `RangeError` before any I/O. Returned bytes may alias
 * an underlying buffer, so callers must not mutate them. `size()` is stable
 * for the life of the source; adapters cache it after the first call. Reads
 * may run concurrently. `close()` (also `Symbol.asyncDispose`) releases what
 * the source owns and is idempotent; reads after close reject. Every method
 * accepts an optional `AbortSignal`.
 *
 * Sources hold no process-global state and perform I/O only through their
 * injected handle or `fetch`, so they behave the same in every Realm mode and
 * can be replaced by simulated filesystems or fetch implementations.
 *
 * ## Example
 *
 * ```ts no_run
 * import { httpSource, readRanges } from 'fino:bytes/random-access';
 *
 * await using source = httpSource('https://example.com/data.parquet');
 * const size = await source.size();
 * const [head, tail] = await readRanges(source, [
 *   { offset: 0, length: 4 },
 *   { offset: size - 8, length: 8 },
 * ]);
 * ```
 */
import { asByteView, concatBytes, type ByteSource } from 'fino:bytes';

/** Options accepted by every `RandomAccessSource` operation. */
export interface RandomAccessReadOptions {
  /** Abort the operation; the returned promise rejects with the signal's reason. */
  signal?: AbortSignal;
}

/**
 * Positional, size-aware byte source.
 *
 * See the module documentation for the full contract. Implementations must
 * validate ranges, clamp reads at the end of the source, and make `close()`
 * idempotent.
 *
 * ```ts no_run
 * import type { RandomAccessSource } from 'fino:bytes/random-access';
 *
 * async function magic(source: RandomAccessSource): Promise<string> {
 *   return new TextDecoder().decode(await source.read(0, 4));
 * }
 * ```
 */
export interface RandomAccessSource extends AsyncDisposable {
  /** Total size of the source in bytes. */
  size(options?: RandomAccessReadOptions): Promise<number>;
  /**
   * Read `length` bytes starting at `offset`.
   *
   * Resolves shorter than `length` only at the end of the source.
   */
  read(offset: number, length: number, options?: RandomAccessReadOptions): Promise<Uint8Array>;
  /** Release owned resources. Idempotent. */
  close(): Promise<void>;
}

/** One byte span requested from a source. */
export interface ByteRange {
  /** Starting byte offset. */
  offset: number;
  /** Number of bytes. */
  length: number;
}

/**
 * Positional file handle accepted by `fileHandleSource()`.
 *
 * `FileHandle` from `fino:file` and `fino:storage` satisfies this shape.
 */
export interface PositionalReader {
  /** Read up to `length` bytes at `position`; fewer only at end of file. */
  pread(position: number, length: number): Promise<Uint8Array>;
  /** Current size in bytes. */
  size(): Promise<number | bigint>;
  /** Release the handle. */
  close?(): Promise<void>;
}

/** Filesystem shape accepted by `openFileSource()`. */
export interface PositionalFileSystem {
  /** Open `path` for reading. */
  open(path: string, mode?: string): Promise<PositionalReader>;
}

/** Options for `fileHandleSource()`. */
export interface FileHandleSourceOptions {
  /** Close the handle when the source closes. Defaults to `true`. */
  closeHandle?: boolean;
}

/** Options for `httpSource()`. */
export interface HttpSourceOptions {
  /** `fetch` implementation. Defaults to the global `fetch`. */
  fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  /** Extra request headers, for example authorization. */
  headers?: HeadersInit;
  /**
   * Known object size. Skips the size probe when provided.
   */
  size?: number;
}

/** Options for `readRanges()`. */
export interface ReadRangesOptions extends RandomAccessReadOptions {
  /**
   * Merge spans separated by at most this many bytes into one read. Defaults
   * to 64 KiB; `0` merges only touching or overlapping spans.
   */
  maxGap?: number;
  /**
   * Never grow a merged read beyond this many bytes. Defaults to 64 MiB.
   * Single spans larger than the limit are still read whole.
   */
  maxReadLength?: number;
}

/** Read counters maintained by `trackReads()`. */
export interface ReadStats {
  /** Number of `read()` calls that reached the wrapped source. */
  reads: number;
  /** Total bytes returned by those reads. */
  bytes: number;
}

/** A source wrapped by `trackReads()`. */
export interface TrackedSource extends RandomAccessSource {
  /** Live counters; reset by assigning zero. */
  readonly stats: ReadStats;
}

/**
 * Validate a `(offset, length)` pair, throwing `RangeError` when either is not
 * a non-negative safe integer.
 *
 * Adapters call this before any I/O so every implementation rejects the same
 * inputs.
 */
export function assertByteRange(offset: number, length: number): void {
  if (!Number.isSafeInteger(offset) || offset < 0)
    throw new RangeError(`offset must be a non-negative safe integer, got ${offset}`);
  if (!Number.isSafeInteger(length) || length < 0)
    throw new RangeError(`length must be a non-negative safe integer, got ${length}`);
}

/**
 * Whether `value` structurally implements `RandomAccessSource`.
 *
 * ```ts no_run
 * import { isRandomAccessSource } from 'fino:bytes/random-access';
 *
 * isRandomAccessSource(new Uint8Array()); // false
 * ```
 */
export function isRandomAccessSource(value: unknown): value is RandomAccessSource {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Partial<RandomAccessSource>;
  return (
    typeof candidate.read === 'function' &&
    typeof candidate.size === 'function' &&
    typeof candidate.close === 'function'
  );
}

// Shared lifecycle and validation for the adapters below.
abstract class BaseSource implements RandomAccessSource {
  #closed = false;
  #size: Promise<number> | null = null;

  protected abstract probeSize(options: RandomAccessReadOptions): Promise<number>;
  protected abstract readRange(
    offset: number,
    length: number,
    options: RandomAccessReadOptions,
  ): Promise<Uint8Array>;
  protected async release(): Promise<void> {}

  size(options: RandomAccessReadOptions = {}): Promise<number> {
    if (this.#closed) return Promise.reject(new Error('RandomAccessSource is closed'));
    options.signal?.throwIfAborted();
    // Cache the probe, but let a failed probe be retried.
    this.#size ??= this.probeSize(options).catch((error: unknown) => {
      this.#size = null;
      throw error;
    });
    return this.#size;
  }

  async read(
    offset: number,
    length: number,
    options: RandomAccessReadOptions = {},
  ): Promise<Uint8Array> {
    assertByteRange(offset, length);
    if (this.#closed) throw new Error('RandomAccessSource is closed');
    options.signal?.throwIfAborted();
    const size = await this.size(options);
    const end = Math.min(size, offset + length);
    if (end <= offset) return new Uint8Array(0);
    const bytes = await this.readRange(offset, end - offset, options);
    if (bytes.byteLength !== end - offset)
      throw new RangeError(
        `short read: expected ${end - offset} bytes at offset ${offset}, got ${bytes.byteLength}`,
      );
    return bytes;
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.release();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

class BytesSource extends BaseSource {
  readonly #bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    super();
    this.#bytes = bytes;
  }
  protected async probeSize(): Promise<number> {
    return this.#bytes.byteLength;
  }
  protected async readRange(offset: number, length: number): Promise<Uint8Array> {
    return this.#bytes.subarray(offset, offset + length);
  }
}

/**
 * Serve an in-memory buffer as a `RandomAccessSource`.
 *
 * Reads return views into `data` without copying, so the buffer must not be
 * mutated while the source is in use.
 *
 * ```ts no_run
 * import { bytesSource } from 'fino:bytes/random-access';
 *
 * const source = bytesSource(new Uint8Array([1, 2, 3, 4]));
 * await source.read(1, 2); // Uint8Array [2, 3]
 * ```
 */
export function bytesSource(data: ByteSource): RandomAccessSource {
  return new BytesSource(asByteView(data));
}

class FileHandleSource extends BaseSource {
  readonly #handle: PositionalReader;
  readonly #closeHandle: boolean;
  constructor(handle: PositionalReader, closeHandle: boolean) {
    super();
    this.#handle = handle;
    this.#closeHandle = closeHandle;
  }
  protected async probeSize(): Promise<number> {
    const size = Number(await this.#handle.size());
    if (!Number.isSafeInteger(size) || size < 0)
      throw new RangeError(`file size ${size} is not a safe integer`);
    return size;
  }
  protected async readRange(
    offset: number,
    length: number,
    options: RandomAccessReadOptions,
  ): Promise<Uint8Array> {
    // pread may return short reads; keep reading until the span is filled.
    const first = await this.#handle.pread(offset, length);
    if (first.byteLength >= length) return first.subarray(0, length);
    const parts = [first];
    let filled = first.byteLength;
    while (filled < length) {
      options.signal?.throwIfAborted();
      const part = await this.#handle.pread(offset + filled, length - filled);
      if (part.byteLength === 0) break;
      parts.push(part);
      filled += part.byteLength;
    }
    return concatBytes(parts);
  }
  protected override async release(): Promise<void> {
    if (this.#closeHandle) await this.#handle.close?.();
  }
}

/**
 * Adapt a positional file handle to `RandomAccessSource`.
 *
 * Any handle with `pread(position, length)` and `size()` works, including
 * `FileHandle`s from `DiskFileSystem`, `MemoryFileSystem`, simulation
 * filesystems, and `S3FileSystem`. Short `pread` results are retried until
 * the span is filled or the file ends. The size is read once and cached. By
 * default closing the source closes the handle; pass `closeHandle: false` to
 * keep ownership.
 *
 * ```ts no_run
 * import { DiskFileSystem } from 'fino:file';
 * import { fileHandleSource } from 'fino:bytes/random-access';
 *
 * const handle = await new DiskFileSystem().open('/data/events.parquet', 'r');
 * await using source = fileHandleSource(handle);
 * const footer = await source.read((await source.size()) - 8, 8);
 * ```
 */
export function fileHandleSource(
  handle: PositionalReader,
  options: FileHandleSourceOptions = {},
): RandomAccessSource {
  return new FileHandleSource(handle, options.closeHandle ?? true);
}

/**
 * Open `path` on `fs` and serve it as a `RandomAccessSource`.
 *
 * The source owns the opened handle and closes it on `close()`. Works with any
 * filesystem whose `open()` returns a positional handle, so the same code
 * reads from disk, memory, a simulated filesystem, or S3.
 *
 * ```ts no_run
 * import { MemoryFileSystem } from 'fino:file';
 * import { openFileSource } from 'fino:bytes/random-access';
 *
 * const fs = new MemoryFileSystem();
 * await fs.writeFile('/a.bin', new Uint8Array([1, 2, 3]));
 * await using source = await openFileSource(fs, '/a.bin');
 * ```
 */
export async function openFileSource(
  fs: PositionalFileSystem,
  path: string,
): Promise<RandomAccessSource> {
  return fileHandleSource(await fs.open(path, 'r'));
}

const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+|\*)$/;

class HttpSource extends BaseSource {
  readonly #url: string;
  readonly #fetch: NonNullable<HttpSourceOptions['fetch']>;
  readonly #headers: Headers;
  readonly #knownSize: number | undefined;
  // Set when the server ignored a Range request and returned the whole body.
  #whole: Uint8Array | null = null;

  constructor(url: string | URL, options: HttpSourceOptions) {
    super();
    this.#url = String(url);
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#headers = new Headers(options.headers);
    if (options.size !== undefined) assertByteRange(0, options.size);
    this.#knownSize = options.size;
  }

  #request(method: string, range: string | null, signal?: AbortSignal): Promise<Response> {
    const headers = new Headers(this.#headers);
    if (range !== null) headers.set('range', range);
    return this.#fetch(this.#url, { method, headers, ...(signal ? { signal } : {}) });
  }

  protected async probeSize(options: RandomAccessReadOptions): Promise<number> {
    if (this.#knownSize !== undefined) return this.#knownSize;
    const head = await this.#request('HEAD', null, options.signal);
    await head.body?.cancel();
    const length = head.ok ? head.headers.get('content-length') : null;
    if (length !== null && /^\d+$/.test(length)) return Number(length);
    // No usable HEAD: a one-byte range answers with the total in Content-Range.
    const probe = await this.#request('GET', 'bytes=0-0', options.signal);
    if (probe.status === 206) {
      await probe.body?.cancel();
      const match = CONTENT_RANGE.exec(probe.headers.get('content-range') ?? '');
      if (match && match[3] !== '*') return Number(match[3]);
      throw new Error(`${this.#url}: 206 response without a complete Content-Range`);
    }
    if (probe.status === 416) {
      await probe.body?.cancel();
      const match = /^bytes \*\/(\d+)$/.exec(probe.headers.get('content-range') ?? '');
      if (match) return Number(match[1]);
      return 0;
    }
    if (!probe.ok) throw new Error(`${this.#url}: ${probe.status} ${probe.statusText}`);
    this.#whole = await probe.bytes();
    return this.#whole.byteLength;
  }

  protected async readRange(
    offset: number,
    length: number,
    options: RandomAccessReadOptions,
  ): Promise<Uint8Array> {
    if (this.#whole !== null) return this.#whole.subarray(offset, offset + length);
    const end = offset + length - 1;
    const response = await this.#request('GET', `bytes=${offset}-${end}`, options.signal);
    if (response.status === 206) {
      const match = CONTENT_RANGE.exec(response.headers.get('content-range') ?? '');
      if (match === null || Number(match[1]) !== offset) {
        await response.body?.cancel();
        throw new Error(
          `${this.#url}: server answered range ${offset}-${end} with Content-Range ${String(
            response.headers.get('content-range'),
          )}`,
        );
      }
      const body = await response.bytes();
      return body.byteLength > length ? body.subarray(0, length) : body;
    }
    if (response.status === 200) {
      // The server ignores Range: keep the whole body and serve later reads from it.
      this.#whole = await response.bytes();
      return this.#whole.subarray(offset, offset + length);
    }
    await response.body?.cancel();
    throw new Error(`${this.#url}: ${response.status} ${response.statusText}`);
  }
}

/**
 * Read a remote object with HTTP `Range` requests.
 *
 * `size()` uses `HEAD`'s `Content-Length`, falling back to a `bytes=0-0`
 * probe's `Content-Range` total; pass `options.size` to skip the probe. Each
 * `read()` sends `Range: bytes=start-end` and requires a `206` whose
 * `Content-Range` starts at the requested offset. A server that ignores ranges
 * (`200`) is still read correctly: the whole body is kept in memory and later
 * reads are served from it. Other statuses reject with an `Error` naming the
 * URL and status. `options.fetch` and `options.headers` let callers inject a
 * client (for tests or simulation) and authentication.
 *
 * ```ts no_run
 * import { httpSource } from 'fino:bytes/random-access';
 *
 * await using source = httpSource('https://data.example/big.parquet', {
 *   headers: { authorization: `Bearer ${token}` },
 * });
 * const tail = await source.read((await source.size()) - 8, 8);
 * ```
 *
 * Reference: RFC 9110 §14 (Range Requests), https://www.rfc-editor.org/rfc/rfc9110#section-14
 */
export function httpSource(url: string | URL, options: HttpSourceOptions = {}): RandomAccessSource {
  return new HttpSource(url, options);
}

/**
 * Read several spans, coalescing nearby spans into fewer underlying reads.
 *
 * Results come back in request order, one `Uint8Array` per requested span,
 * clamped at the end of the source like `read()`. Spans closer than
 * `maxGap` bytes (default 64 KiB) are fetched as one read and then sliced, so
 * reading the column chunks of one Parquet row group costs one request when
 * the columns are adjacent. Duplicate and overlapping spans are allowed.
 *
 * ```ts no_run
 * import { bytesSource, readRanges } from 'fino:bytes/random-access';
 *
 * const source = bytesSource(new Uint8Array(1024));
 * const [a, b] = await readRanges(source, [
 *   { offset: 0, length: 16 },
 *   { offset: 32, length: 16 },
 * ]); // one underlying read of bytes 0..48
 * ```
 */
export async function readRanges(
  source: RandomAccessSource,
  ranges: readonly ByteRange[],
  options: ReadRangesOptions = {},
): Promise<Uint8Array[]> {
  const maxGap = options.maxGap ?? 64 * 1024;
  const maxReadLength = options.maxReadLength ?? 64 * 1024 * 1024;
  for (const range of ranges) assertByteRange(range.offset, range.length);
  assertByteRange(0, maxGap);
  assertByteRange(0, maxReadLength);
  const order = ranges
    .map((range, index) => ({ ...range, index }))
    .filter((range) => range.length > 0)
    .sort((a, b) => a.offset - b.offset || b.length - a.length);
  const groups: Array<{ offset: number; end: number; members: typeof order }> = [];
  for (const range of order) {
    const end = range.offset + range.length;
    const last = groups.at(-1);
    if (
      last !== undefined &&
      range.offset <= last.end + maxGap &&
      Math.max(last.end, end) - last.offset <= maxReadLength
    ) {
      last.end = Math.max(last.end, end);
      last.members.push(range);
    } else {
      groups.push({ offset: range.offset, end, members: [range] });
    }
  }
  const readOptions = options.signal ? { signal: options.signal } : {};
  const results: Uint8Array[] = ranges.map(() => new Uint8Array(0));
  await Promise.all(
    groups.map(async (group) => {
      const bytes = await source.read(group.offset, group.end - group.offset, readOptions);
      for (const member of group.members) {
        const start = member.offset - group.offset;
        results[member.index] = bytes.subarray(start, start + member.length);
      }
    }),
  );
  return results;
}

/**
 * Wrap a source to count the reads and bytes that reach it.
 *
 * Useful for asserting that a lazy reader fetched only what it needed, and for
 * exporting I/O metrics. Closing the wrapper closes the wrapped source.
 *
 * ```ts no_run
 * import { bytesSource, trackReads } from 'fino:bytes/random-access';
 *
 * const source = trackReads(bytesSource(fileBytes));
 * await source.read(0, 4);
 * source.stats; // { reads: 1, bytes: 4 }
 * ```
 */
export function trackReads(source: RandomAccessSource): TrackedSource {
  const stats: ReadStats = { reads: 0, bytes: 0 };
  return {
    stats,
    size: (options) => source.size(options),
    async read(offset, length, options) {
      const bytes = await source.read(offset, length, options);
      stats.reads++;
      stats.bytes += bytes.byteLength;
      return bytes;
    },
    close: () => source.close(),
    [Symbol.asyncDispose]: () => source.close(),
  };
}
