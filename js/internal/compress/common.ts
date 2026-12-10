/**
 * Shared compression contracts and validation helpers.
 *
 * These declarations back `fino:compress` and its per-format backends (zlib,
 * Brotli, Zstandard, LZ4, Snappy) but are not an application-facing module.
 * Each backend imports the `CompressionTransform` contract and the byte
 * helpers from here so streaming codecs behave identically regardless of
 * format, while `fino:compress` uses the validators to reject bad options
 * before dispatching to native code. Public aliases are documented from
 * `fino:compress` so generated docs do not need to expose this internal
 * implementation path.
 *
 * ## Example
 *
 * ```ts no_run
 * import * as common from 'internal:compress/common';
 *
 * const options = common.validateCompressOptions({ format: 'gzip', level: 6 });
 * const input = common.toU8(new TextEncoder().encode('payload'));
 * const output = common.concat([input]);
 * console.assert(options.format === 'gzip' && output.byteLength === input.byteLength);
 * ```
 *
 * @internal
 */
import { asByteView, concatBytes } from 'fino:bytes';
/**
 * Compression formats accepted by `fino:compress`.
 *
 * `gzip`, `deflate`, and `deflate-raw` are handled by zlib. `brotli`, `zstd`,
 * `lz4`, and `snappy` each have their own backend that loads the matching
 * system library, and may be unavailable at runtime when that library cannot
 * be loaded — check the per-format `*Available` flags on `fino:compress`
 * before relying on them.
 *
 * ```ts no_run
 * import type { CompressionFormat } from 'fino:compress';
 * const format: CompressionFormat = 'gzip';
 * ```
 */
export type CompressionFormat =
  | 'gzip'
  | 'deflate'
  | 'deflate-raw'
  | 'brotli'
  | 'zstd'
  | 'lz4'
  | 'snappy';
/**
 * Compression formats implemented by the zlib backend.
 *
 * This narrows `CompressionFormat` by excluding the formats owned by other
 * backends (`brotli`, `zstd`, `lz4`, `snappy`) before dispatching to zlib.
 * Passing one of those formats to zlib helpers throws before native calls are
 * made.
 *
 * ```ts no_run
 * import type { ZlibCompressionFormat } from 'internal:compress/common';
 * const format: ZlibCompressionFormat = 'deflate';
 * ```
 *
 * @internal
 */
export type ZlibCompressionFormat = Exclude<
  CompressionFormat,
  'brotli' | 'zstd' | 'lz4' | 'snappy'
>;
/**
 * Binary input accepted by compression helpers.
 *
 * `Uint8Array` values are used directly; `ArrayBuffer` values become views.
 * Strings are intentionally not accepted here so callers choose their own text
 * encoding before compression.
 *
 * ```ts no_run
 * import type { ByteInput } from 'fino:compress';
 * const input: ByteInput = new Uint8Array([1, 2, 3]);
 * ```
 */
export type ByteInput = Uint8Array | ArrayBuffer;
/**
 * Options for one-shot or streaming compression.
 *
 * `format` is required. `level` is backend-specific and optional; see the
 * `level` property for how each backend interprets it.
 *
 * ```ts no_run
 * import type { CompressOptions } from 'fino:compress';
 * const opts: CompressOptions = { format: 'gzip', level: 6 };
 * ```
 */
export interface CompressOptions {
  /**
   * Compression format to use.
   *
   * ```ts no_run
   * import type { CompressOptions } from 'fino:compress';
   * const options: CompressOptions = { format: 'brotli' };
   * options.format;
   * ```
   */
  format: CompressionFormat;
  /**
   * Optional backend compression level.
   *
   * zlib formats accept the usual zlib level range, `brotli` interprets it as
   * encoder quality, `zstd` maps it to the Zstandard compression level, and
   * `lz4` maps it to the LZ4 Frame level. `snappy` has no levels and ignores
   * this option. Omitted values use backend defaults. Invalid ranges are
   * currently left to the native backend to reject.
   *
   * ```ts no_run
   * import type { CompressOptions } from 'fino:compress';
   * const options: CompressOptions = { format: 'deflate', level: 1 };
   * options.level;
   * ```
   */
  level?: number;
}
/**
 * Options for one-shot or streaming decompression.
 *
 * `maxOutputBytes` bounds decompressed output and `expectedOutputBytes`
 * additionally requires an exact final size. Both limits are enforced across
 * all chunks produced by a streaming decompressor.
 *
 * ```ts no_run
 * import type { DecompressOptions } from 'fino:compress';
 * const opts: DecompressOptions = { format: 'deflate-raw' };
 * ```
 */
export interface DecompressOptions {
  /**
   * Compression format expected in the input stream.
   *
   * ```ts no_run
   * import type { DecompressOptions } from 'fino:compress';
   * const options: DecompressOptions = { format: 'gzip' };
   * options.format;
   * ```
   */
  format: CompressionFormat;
  /**
   * Maximum number of decompressed bytes that may be produced.
   *
   * The default is unlimited for compatibility. The value must be a
   * non-negative safe integer. A decompressor closes itself and throws
   * `RangeError` before returning output that would cross the limit.
   *
   * ```ts no_run
   * import type { DecompressOptions } from 'fino:compress';
   * const options: DecompressOptions = { format: 'gzip', maxOutputBytes: 1024 };
   * ```
   */
  maxOutputBytes?: number;
  /**
   * Exact decompressed byte length expected when the stream finishes.
   *
   * The value must be a non-negative safe integer no greater than
   * `maxOutputBytes` when both are present. It also acts as the tighter output
   * limit while decoding, so oversized output fails as soon as it is observed.
   *
   * ```ts no_run
   * import type { DecompressOptions } from 'fino:compress';
   * const options: DecompressOptions = { format: 'snappy', expectedOutputBytes: 4096 };
   * ```
   */
  expectedOutputBytes?: number;
}
/**
 * Stateful compressor/decompressor interface shared by backends.
 *
 * `write` may return zero or more chunks for each input. `finish` finalizes the
 * stream and closes native state. Calling methods after close may throw.
 *
 * ```ts no_run
 * import type { ByteInput, CompressionTransform } from 'fino:compress';
 * function drain(codec: CompressionTransform, chunk: ByteInput) {
 *   return [...codec.write(chunk), ...codec.finish()];
 * }
 * ```
 */
export interface CompressionTransform {
  /**
   * Feed one binary chunk and return produced output chunks.
   *
   * ```ts no_run
   * const parts = codec.write(new Uint8Array([1, 2, 3]));
   * ```
   */
  write(chunk: ByteInput): Uint8Array[];
  /**
   * Finish the stream and return final output chunks.
   *
   * ```ts no_run
   * const finalParts = codec.finish();
   * ```
   */
  finish(): Uint8Array[];
  /**
   * Transform an async iterable of input chunks into output chunks.
   *
   * The implementation closes the codec in a `finally` block, including when
   * the consumer stops early.
   *
   * ```ts no_run
   * for await (const part of codec.transform(source)) {
   *   void part;
   * }
   * ```
   */
  transform(source: AsyncIterable<ByteInput>): AsyncIterable<Uint8Array>;
  /**
   * Release native codec state.
   *
   * Multiple calls should be harmless for concrete codecs unless native state
   * has already been destroyed by `finish`.
   *
   * ```ts no_run
   * codec.close();
   * ```
   */
  close(): void;
}
/**
 * Shared streaming lifecycle base for `CompressionTransform` backends.
 *
 * Manages open/closed state, input normalization via `toU8`, `finish()`
 * finalization with guaranteed cleanup, `async *transform()` piping, and
 * `[Symbol.dispose]` / `[Symbol.asyncDispose]`. Subclasses implement only
 * `doWrite`, `doFinish`, and optionally `dispose` for native handle release.
 *
 * @internal
 */
export abstract class AbstractCompressionTransform implements CompressionTransform {
  #closed = false;

  /** Whether this transform has been closed. */
  protected get closed(): boolean {
    return this.#closed;
  }

  /** Throw if this transform has already been closed. */
  protected assertOpen(): void {
    if (this.#closed) throw new Error('compression stream is closed');
  }

  /** Feed one binary chunk and return any produced output chunks. */
  write(chunk: ByteInput): Uint8Array[] {
    this.assertOpen();
    return this.doWrite(toU8(chunk));
  }

  /** Finalize the stream, emit trailing chunks, and close native state. */
  finish(): Uint8Array[] {
    this.assertOpen();
    try {
      return this.doFinish();
    } finally {
      this.close();
    }
  }

  /** Pipe an async iterable of input chunks through `write` and `finish`. */
  async *transform(source: AsyncIterable<ByteInput>): AsyncGenerator<Uint8Array> {
    try {
      for await (const chunk of source) {
        for (const part of this.write(chunk)) yield part;
      }
      for (const part of this.finish()) yield part;
    } finally {
      this.close();
    }
  }

  /** Release backend state idempotently. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.dispose();
  }

  /** Dispose support for `using` declarations. */
  [Symbol.dispose](): void {
    this.close();
  }

  /** Async dispose support for `await using` declarations. */
  async [Symbol.asyncDispose](): Promise<void> {
    this.close();
  }

  /** Backend-specific chunk processing called after open-state and input checks. */
  protected abstract doWrite(chunk: Uint8Array): Uint8Array[];

  /** Backend-specific stream finalization; `close()` always runs afterwards. */
  protected abstract doFinish(): Uint8Array[];

  /** Backend-specific cleanup hook invoked once on the first `close()`. */
  protected dispose(): void {}
}
/**
 * Convert accepted binary input into a `Uint8Array` view.
 *
 * `Uint8Array` inputs are returned unchanged. `ArrayBuffer` inputs share memory
 * with the returned view.
 *
 * ```ts no_run
 * import { toU8 } from 'internal:compress/common';
 * const view = toU8(new ArrayBuffer(4));
 * ```
 *
 * @internal
 */
export function toU8(data: ByteInput): Uint8Array {
  if (data instanceof Uint8Array || data instanceof ArrayBuffer) return asByteView(data);
  throw new TypeError('compression binary input must be a Uint8Array or ArrayBuffer');
}
/**
 * Concatenate output chunks into one `Uint8Array`.
 *
 * When `total` is omitted the byte length is computed from the parts; when
 * provided it is trusted as the exact combined length and skips the summing
 * pass. Empty inputs return an empty array; a single part is returned as-is
 * without copying.
 *
 * ```ts no_run
 * import { concat } from 'internal:compress/common';
 * const bytes = concat([new Uint8Array([1]), new Uint8Array([2])]);
 * ```
 *
 * @internal
 */
export function concat(parts: readonly Uint8Array[], total?: number): Uint8Array {
  const joined = concatBytes(parts);
  if (total === undefined || parts.length <= 1 || joined.byteLength === total) return joined;
  const out = new Uint8Array(total);
  out.set(joined);
  return out;
}
/**
 * Validate and return a supported compression format.
 *
 * Throws `TypeError` for unknown values. The return type is narrowed to
 * `CompressionFormat`.
 *
 * ```ts no_run
 * import { validateFormat } from 'internal:compress/common';
 * const format = validateFormat('gzip');
 * ```
 *
 * @internal
 */
export function validateFormat(format: unknown): CompressionFormat {
  if (
    format === 'gzip' ||
    format === 'deflate' ||
    format === 'deflate-raw' ||
    format === 'brotli' ||
    format === 'zstd' ||
    format === 'lz4' ||
    format === 'snappy'
  ) {
    return format;
  }
  throw new TypeError(`unsupported compression format '${String(format)}'`);
}
/**
 * Validate compression options.
 *
 * Requires an object and validates `format`. Other fields are shallow-copied
 * through unchanged so backend-specific options can be added later.
 *
 * ```ts no_run
 * import { validateCompressOptions } from 'internal:compress/common';
 * const opts = validateCompressOptions({ format: 'brotli', level: 5 });
 * ```
 *
 * @internal
 */
export function validateCompressOptions(options: CompressOptions): CompressOptions {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('compress options must be an object');
  }
  return {
    ...options,
    format: validateFormat(options.format),
  };
}
/**
 * Validate decompression options.
 *
 * Requires an object and validates `format`. Throws `TypeError` for `null`,
 * primitives, or unsupported formats.
 *
 * ```ts no_run
 * import { validateDecompressOptions } from 'internal:compress/common';
 * const opts = validateDecompressOptions({ format: 'deflate' });
 * ```
 *
 * @internal
 */
export function validateDecompressOptions(options: DecompressOptions): DecompressOptions {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('decompress options must be an object');
  }
  const maxOutputBytes = validateOutputByteCount(options.maxOutputBytes, 'maxOutputBytes');
  const expectedOutputBytes = validateOutputByteCount(
    options.expectedOutputBytes,
    'expectedOutputBytes',
  );
  if (
    maxOutputBytes !== undefined &&
    expectedOutputBytes !== undefined &&
    expectedOutputBytes > maxOutputBytes
  ) {
    throw new RangeError('expectedOutputBytes must be less than or equal to maxOutputBytes');
  }
  return {
    ...options,
    format: validateFormat(options.format),
    maxOutputBytes,
    expectedOutputBytes,
  };
}

function validateOutputByteCount(value: number | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${name} must be a non-negative safe integer`);
  }
  return value;
}
/**
 * Narrow a format to the zlib-backed subset for zlib operations.
 *
 * Returns the original format when zlib can handle it. Passing a format owned
 * by another backend (`brotli`, `zstd`, `lz4`, or `snappy`) throws `TypeError`
 * before native zlib is invoked.
 *
 * ```ts no_run
 * import { assertZlibFormat } from 'internal:compress/common';
 * const zlibFormat = assertZlibFormat('gzip');
 * ```
 *
 * @internal
 */
export function assertZlibFormat(format: CompressionFormat): ZlibCompressionFormat {
  if (format === 'brotli' || format === 'zstd' || format === 'lz4' || format === 'snappy') {
    throw new TypeError(`unsupported zlib compression format '${format}'`);
  }
  return format;
}
