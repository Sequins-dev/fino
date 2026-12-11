/**
 * Brotli compression backend for `fino:compress`.
 *
 * Loads the platform Brotli encoder and decoder libraries (`libbrotlienc` and
 * `libbrotlidec`) through `fino:ffi`, probing the Homebrew and `/usr/local`
 * dylibs on macOS and `libbrotlienc.so.1`/`libbrotlidec.so.1` (then the
 * unversioned `.so` names) elsewhere. Loading happens once at module import,
 * and a missing library is not an import-time error: `brotliAvailable` is
 * `true` only when both libraries opened, and every codec entry point throws a
 * plain `Error` when either did not. `fino:compress` branches on that flag to
 * report the `brotli` format as unavailable instead of failing.
 *
 * Two API shapes are provided. The one-shot `brotliCompress` drives the native
 * `BrotliEncoderCompress` into a worst-case-sized buffer in a single call,
 * while `brotliDecompress` wraps the streaming decoder so malformed,
 * truncated, and trailing-garbage inputs fail identically in the one-shot and
 * streaming paths. The streaming `BrotliCompressor` / `BrotliDecompressor`
 * classes implement the shared `CompressionTransform` contract from
 * `internal:compress/common`: synchronous `write`/`finish` calls that return
 * zero or more output chunks, an async `transform` adapter, and explicit
 * `close` to free the native encoder/decoder state.
 *
 * The encoder always runs in generic mode with the default 22-bit window;
 * `level` selects Brotli quality (default 11, densest). This module is hidden
 * from generated application docs; public availability and option details are
 * documented on `fino:compress`.
 *
 * ## Example
 *
 * ```typescript no_run
 * import * as brotli from 'internal:compress/brotli';
 *
 * if (brotli.brotliAvailable) {
 *   const input = new TextEncoder().encode('payload');
 *   const compressed = brotli.brotliCompress(input, { level: 5 });
 *   const restored = brotli.brotliDecompress(compressed);
 *   console.assert(new TextDecoder().decode(restored) === 'payload');
 * }
 * ```
 *
 * @internal
 */
import { Pointer, type DynamicLibrary, type NativePointer, type NativeSymbolMap } from 'fino:ffi';
import { libraryCandidates, openFirst } from 'internal:ffi/library';
import {
  AbstractCompressionTransform,
  concat,
  toU8,
  type ByteInput,
  type CompressionTransform,
} from './common.ts';
/**
 * Options used by the Brotli backend.
 *
 * `level` maps to Brotli quality and defaults to 11. The native encoder
 * validates accepted values.
 *
 * ```typescript no_run
 * import type { BrotliCompressionOptions } from 'internal:compress/brotli';
 * const opts: BrotliCompressionOptions = { level: 5 };
 * ```
 *
 * @internal
 */
export interface BrotliCompressionOptions {
  /**
   * Optional Brotli quality level.
   *
   * ```typescript no_run
   * import type { BrotliCompressionOptions } from 'internal:compress/brotli';
   * const opts: BrotliCompressionOptions = { level: 4 };
   * opts.level;
   * ```
   */
  level?: number;
}
const brotliEncSymbols = {
  BrotliEncoderCreateInstance: {
    parameters: ['pointer', 'pointer', 'pointer'],
    result: 'pointer',
  },
  BrotliEncoderDestroyInstance: {
    parameters: ['pointer'],
    result: 'void',
  },
  BrotliEncoderSetParameter: {
    parameters: ['pointer', 'i32', 'u32'],
    result: 'i32',
  },
  BrotliEncoderCompress: {
    parameters: ['i32', 'i32', 'i32', 'usize', 'buffer', 'buffer', 'buffer'],
    result: 'i32',
  },
  BrotliEncoderCompressStream: {
    parameters: ['pointer', 'i32', 'buffer', 'buffer', 'buffer', 'buffer', 'buffer'],
    result: 'i32',
  },
  BrotliEncoderHasMoreOutput: {
    parameters: ['pointer'],
    result: 'i32',
  },
  BrotliEncoderIsFinished: {
    parameters: ['pointer'],
    result: 'i32',
  },
  BrotliEncoderMaxCompressedSize: {
    parameters: ['usize'],
    result: 'usize',
  },
} satisfies NativeSymbolMap;
const brotliDecSymbols = {
  BrotliDecoderCreateInstance: {
    parameters: ['pointer', 'pointer', 'pointer'],
    result: 'pointer',
  },
  BrotliDecoderDestroyInstance: {
    parameters: ['pointer'],
    result: 'void',
  },
  BrotliDecoderDecompress: {
    parameters: ['usize', 'buffer', 'buffer', 'buffer'],
    result: 'i32',
  },
  BrotliDecoderDecompressStream: {
    parameters: ['pointer', 'buffer', 'buffer', 'buffer', 'buffer', 'buffer'],
    result: 'i32',
  },
  BrotliDecoderHasMoreOutput: {
    parameters: ['pointer'],
    result: 'i32',
  },
  BrotliDecoderIsFinished: {
    parameters: ['pointer'],
    result: 'i32',
  },
} satisfies NativeSymbolMap;
type BrotliEncoderLibrary = DynamicLibrary<typeof brotliEncSymbols>;
type BrotliDecoderLibrary = DynamicLibrary<typeof brotliDecSymbols>;
const brotliEncoder = openFirst(libraryCandidates('brotlienc'), brotliEncSymbols)?.value ?? null;
const brotliDecoder = openFirst(libraryCandidates('brotlidec'), brotliDecSymbols)?.value ?? null;
/**
 * Whether both Brotli encoder and decoder libraries were loaded.
 *
 * One-shot and streaming Brotli helpers throw when this is false. zlib formats
 * are unaffected.
 *
 * ```typescript no_run
 * import { brotliAvailable } from 'internal:compress/brotli';
 * if (!brotliAvailable) {
 *   // Fall back to gzip.
 * }
 * ```
 *
 * @internal
 */
export const brotliAvailable = brotliEncoder !== null && brotliDecoder !== null;
function requireBrotliEncoder(): BrotliEncoderLibrary {
  if (brotliEncoder === null) throw new Error('brotli library not available');
  return brotliEncoder;
}
function requireBrotliDecoder(): BrotliDecoderLibrary {
  if (brotliDecoder === null) throw new Error('brotli library not available');
  return brotliDecoder;
}
const CHUNK = 65536;
const BROTLI_PARAM_QUALITY = 1;
const BROTLI_PARAM_LGWIN = 2;
const BROTLI_DEFAULT_QUALITY = 11;
const BROTLI_DEFAULT_WINDOW = 22;
const BROTLI_MODE_GENERIC = 0;
const BROTLI_OPERATION_PROCESS = 0;
const BROTLI_OPERATION_FINISH = 2;
const BROTLI_DECODER_RESULT_SUCCESS = 1;
const BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT = 2;
const BROTLI_DECODER_RESULT_NEEDS_MORE_OUTPUT = 3;
/**
 * Compress a complete buffer with Brotli.
 *
 * Returns a new `Uint8Array`. Throws when Brotli libraries are unavailable or
 * when native compression fails.
 *
 * ```typescript no_run
 * import { brotliCompress } from 'internal:compress/brotli';
 * const out = brotliCompress(new TextEncoder().encode('hello'), { level: 5 });
 * ```
 *
 * @internal
 */
export function brotliCompress(data: ByteInput, opts?: BrotliCompressionOptions): Uint8Array {
  const brotli = requireBrotliEncoder();
  const u8 = toU8(data);
  const quality = opts?.level ?? BROTLI_DEFAULT_QUALITY;
  const maxSize = Number(brotli.symbols.BrotliEncoderMaxCompressedSize(u8.byteLength));
  const outBuf = new ArrayBuffer(maxSize);
  const sizeBuf = new ArrayBuffer(8);
  new DataView(sizeBuf).setBigUint64(0, BigInt(maxSize), true);
  const ok = brotli.symbols.BrotliEncoderCompress(
    quality,
    BROTLI_DEFAULT_WINDOW,
    BROTLI_MODE_GENERIC,
    u8.byteLength,
    u8,
    sizeBuf,
    outBuf,
  );
  if (!ok) throw new Error('brotliCompress failed');
  const actual = Number(new DataView(sizeBuf).getBigUint64(0, true));
  return new Uint8Array(outBuf, 0, actual).slice();
}
const DEFAULT_MAX_DECOMPRESS_BYTES = 256 * 1024 * 1024;
const _oneShotBrotliOutBuf = new ArrayBuffer(CHUNK);
const _oneShotBrotliOutAddr = Pointer.addr(_oneShotBrotliOutBuf);
const _oneShotAvailInBuf = new ArrayBuffer(8);
const _oneShotNextInBuf = new ArrayBuffer(8);
const _oneShotAvailOutBuf = new ArrayBuffer(8);
const _oneShotNextOutBuf = new ArrayBuffer(8);
const _oneShotDvAI = new DataView(_oneShotAvailInBuf);
const _oneShotDvNI = new DataView(_oneShotNextInBuf);
const _oneShotDvAO = new DataView(_oneShotAvailOutBuf);
const _oneShotDvNO = new DataView(_oneShotNextOutBuf);
/**
 * Decompress a complete Brotli buffer.
 *
 * The output buffer grows up to `maxOutputBytes` (default 256 MiB). Throws when
 * input is malformed, output would exceed that limit, or Brotli is unavailable.
 *
 * ```typescript no_run
 * import { brotliCompress, brotliDecompress } from 'internal:compress/brotli';
 * const packed = brotliCompress(new Uint8Array([1, 2, 3]));
 * const plain = brotliDecompress(packed);
 * ```
 *
 * @internal
 */
export function brotliDecompress(
  data: ByteInput,
  maxOutputBytes: number = DEFAULT_MAX_DECOMPRESS_BYTES,
  limitName: 'maxOutputBytes' | 'expectedOutputBytes' = 'maxOutputBytes',
): Uint8Array {
  const brotli = requireBrotliDecoder();
  const u8 = toU8(data);
  const state = brotli.symbols.BrotliDecoderCreateInstance(null, null, null);
  if (!state) throw new Error('BrotliDecoderCreateInstance failed');
  try {
    const inputAddr = u8.byteLength > 0 ? Pointer.addr(u8) : 0n;
    _oneShotDvAI.setBigUint64(0, BigInt(u8.byteLength), true);
    _oneShotDvNI.setBigUint64(0, inputAddr, true);
    let total = 0;
    let firstChunk: Uint8Array | null = null;
    let parts: Uint8Array[] | null = null;
    let finished = false;
    while (true) {
      _oneShotDvAO.setBigUint64(0, BigInt(CHUNK), true);
      _oneShotDvNO.setBigUint64(0, _oneShotBrotliOutAddr, true);
      const result = brotli.symbols.BrotliDecoderDecompressStream(
        state,
        _oneShotAvailInBuf,
        _oneShotNextInBuf,
        _oneShotAvailOutBuf,
        _oneShotNextOutBuf,
        null,
      );
      const produced = CHUNK - Number(_oneShotDvAO.getBigUint64(0, true));
      if (produced > 0) {
        if (produced > maxOutputBytes - total) {
          throw new RangeError(`Decompressed output exceeds ${limitName} (${maxOutputBytes})`);
        }
        total += produced;
        const copy = new Uint8Array(_oneShotBrotliOutBuf, 0, produced).slice();
        if (firstChunk === null) {
          firstChunk = copy;
        } else {
          if (parts === null) parts = [firstChunk];
          parts.push(copy);
        }
      }
      if (result === BROTLI_DECODER_RESULT_SUCCESS) {
        const remaining = Number(_oneShotDvAI.getBigUint64(0, true));
        if (remaining > 0) {
          throw new TypeError(
            'BrotliDecoderDecompressStream failed: trailing data after compressed stream',
          );
        }
        finished = true;
        break;
      }
      if (result === BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT) {
        break;
      }
      if (result !== BROTLI_DECODER_RESULT_NEEDS_MORE_OUTPUT) {
        throw new TypeError(`BrotliDecoderDecompressStream failed (result=${result})`);
      }
    }
    if (!finished) {
      throw new TypeError(
        'BrotliDecoderDecompressStream failed: unexpected end of compressed data',
      );
    }
    if (parts !== null) return concat(parts);
    return firstChunk ?? new Uint8Array(0);
  } finally {
    try {
      brotli.symbols.BrotliDecoderDestroyInstance(state);
    } catch {}
  }
}
abstract class BrotliCodec extends AbstractCompressionTransform {
  #state: NativePointer | null;
  #finished = false;
  #pendingError: Error | null = null;
  #outBuf = new ArrayBuffer(CHUNK);
  #outBufAddr = Pointer.addr(this.#outBuf);
  #availInBuf = new ArrayBuffer(8);
  #nextInBuf = new ArrayBuffer(8);
  #availOutBuf = new ArrayBuffer(8);
  #nextOutBuf = new ArrayBuffer(8);
  #dvAI = new DataView(this.#availInBuf);
  #dvNI = new DataView(this.#nextInBuf);
  #dvAO = new DataView(this.#availOutBuf);
  #dvNO = new DataView(this.#nextOutBuf);
  constructor(state: NativePointer) {
    super();
    this.#state = state;
  }
  protected get state(): NativePointer {
    this.assertOpen();
    if (this.#state === null) throw new Error('compression stream is closed');
    return this.#state;
  }
  protected takeStateForDispose(): NativePointer | null {
    const state = this.#state;
    this.#state = null;
    return state;
  }
  protected get finished(): boolean {
    return this.#finished;
  }
  protected set finished(value: boolean) {
    this.#finished = value;
  }
  protected takePendingError(): Error | null {
    const error = this.#pendingError;
    this.#pendingError = null;
    return error;
  }
  protected setPendingError(error: Error): void {
    this.#pendingError = error;
  }
  protected get buffers() {
    return {
      outBuf: this.#outBuf,
      availInBuf: this.#availInBuf,
      nextInBuf: this.#nextInBuf,
      availOutBuf: this.#availOutBuf,
      nextOutBuf: this.#nextOutBuf,
      dvAI: this.#dvAI,
      dvNI: this.#dvNI,
      dvAO: this.#dvAO,
      dvNO: this.#dvNO,
      outBufAddr: this.#outBufAddr,
    };
  }
}
/**
 * Streaming Brotli compressor.
 *
 * Feed chunks with `write` and call `finish` to emit final data and destroy the
 * native encoder. Calling `write` after `finish` throws.
 *
 * ```typescript no_run
 * import { BrotliCompressor } from 'internal:compress/brotli';
 * const codec = new BrotliCompressor({ level: 5 });
 * const parts = [...codec.write(new Uint8Array([1])), ...codec.finish()];
 * ```
 *
 * @internal
 */
export class BrotliCompressor extends BrotliCodec {
  /**
   * Handle to the loaded `libbrotlienc` encoder library.
   *
   * Resolved eagerly through `requireBrotliEncoder`, so constructing a
   * `BrotliCompressor` throws immediately when the encoder library is
   * unavailable. Every streaming call reaches the native encoder through this
   * handle's `symbols`.
   *
   * @internal
   */
  #brotli = requireBrotliEncoder();
  /**
   * Create a streaming Brotli compressor.
   *
   * The native encoder state is allocated immediately. Throws when Brotli is
   * unavailable or state allocation fails.
   *
   * ```typescript no_run
   * import { BrotliCompressor } from 'internal:compress/brotli';
   * const compressor = new BrotliCompressor();
   * ```
   */
  constructor(opts?: BrotliCompressionOptions) {
    const state = requireBrotliEncoder().symbols.BrotliEncoderCreateInstance(null, null, null);
    if (!state) throw new Error('BrotliEncoderCreateInstance failed');
    super(state);
    this.#brotli.symbols.BrotliEncoderSetParameter(
      this.state,
      BROTLI_PARAM_QUALITY,
      opts?.level ?? BROTLI_DEFAULT_QUALITY,
    );
    this.#brotli.symbols.BrotliEncoderSetParameter(
      this.state,
      BROTLI_PARAM_LGWIN,
      BROTLI_DEFAULT_WINDOW,
    );
  }
  /**
   * Feed one uncompressed chunk to the encoder.
   *
   * Returns zero or more compressed output chunks. The returned chunks are
   * copies and remain valid after the next write.
   *
   * ```typescript no_run
   * import { BrotliCompressor } from 'internal:compress/brotli';
   * const codec = new BrotliCompressor();
   * const chunks = codec.write(new Uint8Array([1, 2, 3]));
   * codec.close();
   * ```
   */
  protected doWrite(u8: Uint8Array): Uint8Array[] {
    if (this.finished) throw new Error('compression stream already finished');
    const {
      outBuf,
      availInBuf,
      nextInBuf,
      availOutBuf,
      nextOutBuf,
      dvAI,
      dvNI,
      dvAO,
      dvNO,
      outBufAddr,
    } = this.buffers;
    const inputAddr = u8.byteLength > 0 ? Pointer.addr(u8) : 0n;
    const parts: Uint8Array[] = [];
    dvAI.setBigUint64(0, BigInt(u8.byteLength), true);
    dvNI.setBigUint64(0, inputAddr, true);
    let remaining;
    do {
      dvAO.setBigUint64(0, BigInt(CHUNK), true);
      dvNO.setBigUint64(0, outBufAddr, true);
      const ok = this.#brotli.symbols.BrotliEncoderCompressStream(
        this.state,
        BROTLI_OPERATION_PROCESS,
        availInBuf,
        nextInBuf,
        availOutBuf,
        nextOutBuf,
        null,
      );
      if (!ok) throw new Error('BrotliEncoderCompressStream failed');
      const produced = CHUNK - Number(dvAO.getBigUint64(0, true));
      if (produced > 0) parts.push(new Uint8Array(outBuf, 0, produced).slice());
      remaining = Number(dvAI.getBigUint64(0, true));
    } while (remaining > 0 || this.#brotli.symbols.BrotliEncoderHasMoreOutput(this.state));
    return parts;
  }
  protected doFinish(): Uint8Array[] {
    const {
      outBuf,
      availInBuf,
      nextInBuf,
      availOutBuf,
      nextOutBuf,
      dvAI,
      dvNI,
      dvAO,
      dvNO,
      outBufAddr,
    } = this.buffers;
    const parts: Uint8Array[] = [];
    dvAI.setBigUint64(0, 0n, true);
    dvNI.setBigUint64(0, 0n, true);
    while (!this.#brotli.symbols.BrotliEncoderIsFinished(this.state)) {
      dvAO.setBigUint64(0, BigInt(CHUNK), true);
      dvNO.setBigUint64(0, outBufAddr, true);
      const ok = this.#brotli.symbols.BrotliEncoderCompressStream(
        this.state,
        BROTLI_OPERATION_FINISH,
        availInBuf,
        nextInBuf,
        availOutBuf,
        nextOutBuf,
        null,
      );
      if (!ok) throw new Error('BrotliEncoderCompressStream (finish) failed');
      const produced = CHUNK - Number(dvAO.getBigUint64(0, true));
      if (produced > 0) parts.push(new Uint8Array(outBuf, 0, produced).slice());
    }
    this.finished = true;
    return parts;
  }
  protected override dispose(): void {
    const state = this.takeStateForDispose();
    if (state === null) return;
    try {
      this.#brotli.symbols.BrotliEncoderDestroyInstance(state);
    } catch (_) {}
  }
}
/**
 * Streaming Brotli decompressor.
 *
 * `write` returns decompressed chunks as input arrives. `finish` validates that
 * the stream reached EOF and throws when callers feed truncated Brotli input.
 *
 * ```typescript no_run
 * import { BrotliDecompressor } from 'internal:compress/brotli';
 * const codec = new BrotliDecompressor();
 * codec.close();
 * ```
 *
 * @internal
 */
export class BrotliDecompressor extends BrotliCodec {
  /**
   * Handle to the loaded `libbrotlidec` decoder library.
   *
   * Resolved eagerly through `requireBrotliDecoder`, so constructing a
   * `BrotliDecompressor` throws immediately when the decoder library is
   * unavailable. Every streaming call reaches the native decoder through this
   * handle's `symbols`.
   *
   * @internal
   */
  #brotli = requireBrotliDecoder();
  #maxOutputBytes: number;
  #limitName: 'maxOutputBytes' | 'expectedOutputBytes';
  #outputBytes = 0;
  /**
   * Create a streaming Brotli decompressor.
   *
   * Throws when Brotli decoder libraries are unavailable or native state
   * allocation fails.
   *
   * ```typescript no_run
   * import { BrotliDecompressor } from 'internal:compress/brotli';
   * const decompressor = new BrotliDecompressor();
   * ```
   */
  constructor(
    maxOutputBytes: number = Number.MAX_SAFE_INTEGER,
    limitName: 'maxOutputBytes' | 'expectedOutputBytes' = 'maxOutputBytes',
  ) {
    const state = requireBrotliDecoder().symbols.BrotliDecoderCreateInstance(null, null, null);
    if (!state) throw new Error('BrotliDecoderCreateInstance failed');
    super(state);
    this.#maxOutputBytes = maxOutputBytes;
    this.#limitName = limitName;
  }
  /**
   * Feed one compressed chunk to the decoder.
   *
   * Returns zero or more decompressed chunks. Malformed input throws with the
   * native decoder result code.
   *
   * ```typescript no_run
   * import { BrotliDecompressor } from 'internal:compress/brotli';
   * const codec = new BrotliDecompressor();
   * const chunks = codec.write(new Uint8Array());
   * codec.close();
   * ```
   */
  protected doWrite(u8: Uint8Array): Uint8Array[] {
    const pendingError = this.takePendingError();
    if (pendingError !== null) throw pendingError;
    if (this.finished) return [];
    const {
      outBuf,
      availInBuf,
      nextInBuf,
      availOutBuf,
      nextOutBuf,
      dvAI,
      dvNI,
      dvAO,
      dvNO,
      outBufAddr,
    } = this.buffers;
    const inputAddr = u8.byteLength > 0 ? Pointer.addr(u8) : 0n;
    const parts: Uint8Array[] = [];
    dvAI.setBigUint64(0, BigInt(u8.byteLength), true);
    dvNI.setBigUint64(0, inputAddr, true);
    let remaining;
    do {
      dvAO.setBigUint64(0, BigInt(CHUNK), true);
      dvNO.setBigUint64(0, outBufAddr, true);
      const result = this.#brotli.symbols.BrotliDecoderDecompressStream(
        this.state,
        availInBuf,
        nextInBuf,
        availOutBuf,
        nextOutBuf,
        null,
      );
      const produced = CHUNK - Number(dvAO.getBigUint64(0, true));
      if (produced > 0) {
        if (produced > this.#maxOutputBytes - this.#outputBytes) {
          throw new RangeError(
            `Decompressed output exceeds ${this.#limitName} (${this.#maxOutputBytes})`,
          );
        }
        this.#outputBytes += produced;
        parts.push(new Uint8Array(outBuf, 0, produced).slice());
      }
      if (result === BROTLI_DECODER_RESULT_SUCCESS) {
        remaining = Number(dvAI.getBigUint64(0, true));
        if (remaining > 0) {
          this.setPendingError(
            new TypeError(
              'BrotliDecoderDecompressStream failed: trailing data after compressed stream',
            ),
          );
        }
        this.finished = true;
        break;
      }
      if (
        result !== BROTLI_DECODER_RESULT_NEEDS_MORE_OUTPUT &&
        result !== BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT
      ) {
        throw new TypeError(`BrotliDecoderDecompressStream failed (result=${result})`);
      }
      remaining = Number(dvAI.getBigUint64(0, true));
    } while (remaining > 0 || this.#brotli.symbols.BrotliDecoderHasMoreOutput(this.state));
    return parts;
  }
  protected doFinish(): Uint8Array[] {
    const pendingError = this.takePendingError();
    if (pendingError !== null) throw pendingError;
    if (!this.finished) {
      throw new TypeError(
        'BrotliDecoderDecompressStream failed: unexpected end of compressed data',
      );
    }
    this.finished = true;
    return [];
  }
  protected override dispose(): void {
    const state = this.takeStateForDispose();
    if (state === null) return;
    try {
      this.#brotli.symbols.BrotliDecoderDestroyInstance(state);
    } catch (_) {}
  }
}
/**
 * Run a Brotli transform over a fixed list of chunks and concatenate output.
 *
 * Calls `finish` after all writes, so the codec is consumed and should not be
 * reused. Throws through any codec error.
 *
 * ```typescript no_run
 * import { BrotliCompressor, collectBrotliTransform } from 'internal:compress/brotli';
 * const out = collectBrotliTransform(new BrotliCompressor(), [new Uint8Array([1])]);
 * ```
 *
 * @internal
 */
export function collectBrotliTransform(
  codec: CompressionTransform,
  chunks: ByteInput[],
): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const chunk of chunks) parts.push(...codec.write(chunk));
  parts.push(...codec.finish());
  return concat(parts);
}
