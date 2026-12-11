/**
 * zlib-backed compression backend for `fino:compress`.
 *
 * This module loads the platform zlib library through `fino:ffi` and implements
 * gzip, zlib-wrapped deflate, and raw deflate support for the public
 * compression module. It exposes three tiers of API: one-shot helpers
 * (`zlibCompress`, `zlibDecompress`) for complete buffers, streaming codecs
 * (`ZlibCompressor`, `ZlibDecompressor`) for chunked pipelines, and RFC 7692
 * permessage-deflate helpers (`zlibDeflateRawMessage`, `zlibInflateRawMessage`,
 * `ZlibRawMessageInflater`) used by the WebSocket implementation.
 *
 * The native library is resolved at import time from platform candidate paths
 * (system and Homebrew `libz.dylib` on macOS, `libz.so.1`/`libz.so` elsewhere);
 * importing this module throws if no candidate can be loaded. All calls talk to
 * zlib through a manually laid out `z_stream` struct, so no Rust glue is
 * involved beyond `fino:ffi`. The module is hidden from generated application
 * docs; public formats and usage are documented on `fino:compress`.
 *
 * ## Example
 *
 * ```typescript no_run
 * import * as zlib from 'internal:compress/zlib';
 *
 * const input = new TextEncoder().encode('payload');
 * const compressed = zlib.zlibCompress(input, 'gzip', { level: 6 });
 * const restored = zlib.zlibDecompress(compressed, 'gzip');
 * console.assert(new TextDecoder().decode(restored) === 'payload');
 * ```
 *
 * zlib manual: https://zlib.net/manual.html
 *
 * RFC 7692 (permessage-deflate): https://www.rfc-editor.org/rfc/rfc7692
 *
 * @internal
 */
import { Pointer, type DynamicLibrary, type NativeSymbolMap } from 'fino:ffi';
import { libraryCandidates, openFirst } from 'internal:ffi/library';
import {
  AbstractCompressionTransform,
  concat,
  toU8,
  type ByteInput,
  type ZlibCompressionFormat,
} from './common.ts';
/**
 * Options used by zlib-backed compression.
 *
 * `level` defaults to zlib's `Z_DEFAULT_COMPRESSION` when omitted. The native
 * library validates the actual range and may reject unsupported values.
 *
 * ```typescript no_run
 * import type { ZlibCompressionOptions } from 'internal:compress/zlib';
 * const opts: ZlibCompressionOptions = { level: 6 };
 * ```
 *
 * @internal
 */
export interface ZlibCompressionOptions {
  /**
   * Optional zlib compression level.
   *
   * ```typescript no_run
   * import type { ZlibCompressionOptions } from 'internal:compress/zlib';
   * const opts: ZlibCompressionOptions = { level: 1 };
   * opts.level;
   * ```
   */
  level?: number;
}
const zlibSymbols = {
  deflateInit2_: {
    parameters: ['buffer', 'i32', 'i32', 'i32', 'i32', 'i32', 'buffer', 'i32'],
    result: 'i32',
  },
  deflate: {
    parameters: ['buffer', 'i32'],
    result: 'i32',
  },
  deflateReset: {
    parameters: ['buffer'],
    result: 'i32',
  },
  deflateBound: {
    parameters: ['buffer', 'usize'],
    result: 'usize',
  },
  deflateEnd: {
    parameters: ['buffer'],
    result: 'i32',
  },
  inflateInit2_: {
    parameters: ['buffer', 'i32', 'buffer', 'i32'],
    result: 'i32',
  },
  inflate: {
    parameters: ['buffer', 'i32'],
    result: 'i32',
  },
  inflateReset: {
    parameters: ['buffer'],
    result: 'i32',
  },
  inflateEnd: {
    parameters: ['buffer'],
    result: 'i32',
  },
  compressBound: {
    parameters: ['usize'],
    result: 'usize',
  },
} satisfies NativeSymbolMap;
type ZlibLibrary = DynamicLibrary<typeof zlibSymbols>;
const zlib = openFirst(libraryCandidates('zlib'), zlibSymbols)?.value ?? null;
if (!zlib) throw new Error('fino:compress: could not load zlib');
function requireZlib(): ZlibLibrary {
  if (zlib === null) throw new Error('fino:compress: could not load zlib');
  return zlib;
}
const Z_OK = 0;
const Z_STREAM_END = 1;
const Z_BUF_ERROR = -5;
const Z_NO_FLUSH = 0;
const Z_SYNC_FLUSH = 2;
const Z_FINISH = 4;
const Z_DEFLATED = 8;
const Z_DEFAULT_STRATEGY = 0;
const Z_DEFAULT_COMPRESSION = -1;
const W_ZLIB = 15;
const W_GZIP = 15 + 16;
const W_RAW = -15;
const W_AUTO = 15 + 32;
const Z_STREAM_SIZE = 112;
const CHUNK = 65536;
const ZLIB_VERSION_BUF = new Uint8Array([49, 46, 50, 46, 49, 50, 0]).buffer;
class ZStream {
  #buf = new ArrayBuffer(Z_STREAM_SIZE);
  #view = new DataView(this.#buf);
  get buffer() {
    return this.#buf;
  }
  setInput(u8: Uint8Array): void {
    const addr = u8.byteLength > 0 ? Pointer.addr(u8) : 0n;
    this.#view.setBigUint64(0, addr, true);
    this.#view.setUint32(8, u8.byteLength, true);
  }
  setOutput(buf: ArrayBuffer): void {
    const addr = Pointer.addr(buf);
    this.#view.setBigUint64(24, addr, true);
    this.#view.setUint32(32, buf.byteLength, true);
  }
  get availIn() {
    return this.#view.getUint32(8, true);
  }
  get availOut() {
    return this.#view.getUint32(32, true);
  }
}
function windowBitsForCompress(format: ZlibCompressionFormat): number {
  if (format === 'gzip') return W_GZIP;
  if (format === 'deflate-raw') return W_RAW;
  return W_ZLIB;
}
function windowBitsForDecompress(format: ZlibCompressionFormat): number {
  if (format === 'deflate-raw') return W_RAW;
  return W_AUTO;
}
const _deflateStreamCache = new Map<string, ZStream>();
const _inflateStreamCache = new Map<number, ZStream>();
const _oneShotInflateBuf = new ArrayBuffer(CHUNK);

function getOneShotDeflateStream(z: ZlibLibrary, windowBits: number, level: number): ZStream {
  const key = `${windowBits}:${level}`;
  let zs = _deflateStreamCache.get(key);
  if (zs === undefined) {
    zs = new ZStream();
    const r0 = z.symbols.deflateInit2_(
      zs.buffer,
      level,
      Z_DEFLATED,
      windowBits,
      8,
      Z_DEFAULT_STRATEGY,
      ZLIB_VERSION_BUF,
      Z_STREAM_SIZE,
    );
    if (r0 !== Z_OK) throw new Error(`zlib deflateInit2_ failed (${r0})`);
    if (_deflateStreamCache.size < 16) {
      _deflateStreamCache.set(key, zs);
    }
  }
  return zs;
}

function getOneShotInflateStream(z: ZlibLibrary, windowBits: number): ZStream {
  let zs = _inflateStreamCache.get(windowBits);
  if (zs === undefined) {
    zs = new ZStream();
    const r0 = z.symbols.inflateInit2_(zs.buffer, windowBits, ZLIB_VERSION_BUF, Z_STREAM_SIZE);
    if (r0 !== Z_OK) throw new Error(`zlib inflateInit2_ failed (${r0})`);
    _inflateStreamCache.set(windowBits, zs);
  }
  return zs;
}

function deflateOneShot(data: ByteInput, windowBits: number, level: number): Uint8Array {
  const z = requireZlib();
  const u8 = toU8(data);
  const key = `${windowBits}:${level}`;
  const cached = _deflateStreamCache.has(key) || _deflateStreamCache.size < 16;
  const zs = getOneShotDeflateStream(z, windowBits, level);
  try {
    const bound = Math.max(64, Number(z.symbols.deflateBound(zs.buffer, u8.byteLength)));
    const outBuf = new ArrayBuffer(bound);
    zs.setInput(u8);
    zs.setOutput(outBuf);
    const r = z.symbols.deflate(zs.buffer, Z_FINISH);
    if (r === Z_STREAM_END) {
      const produced = bound - zs.availOut;
      return produced === bound
        ? new Uint8Array(outBuf)
        : new Uint8Array(outBuf, 0, produced).slice();
    }
    if (r !== Z_OK && r !== Z_BUF_ERROR) {
      throw new Error(`zlib deflate error (${r})`);
    }
    // Rare fallback if bound was slightly tight (e.g. non-default gzip wrapper)
    const parts: Uint8Array[] = [];
    const first = bound - zs.availOut;
    if (first > 0) parts.push(new Uint8Array(outBuf, 0, first).slice());
    let rc = r;
    while (rc !== Z_STREAM_END) {
      zs.setOutput(_oneShotInflateBuf);
      rc = z.symbols.deflate(zs.buffer, Z_FINISH);
      const produced = CHUNK - zs.availOut;
      if (produced > 0) parts.push(new Uint8Array(_oneShotInflateBuf, 0, produced).slice());
      if (rc !== Z_OK && rc !== Z_BUF_ERROR && rc !== Z_STREAM_END) {
        throw new Error(`zlib deflate error (${rc})`);
      }
    }
    return parts.length === 1 ? parts[0]! : concat(parts);
  } finally {
    if (cached && _deflateStreamCache.get(key) === zs) {
      if (z.symbols.deflateReset(zs.buffer) !== Z_OK) {
        _deflateStreamCache.delete(key);
        z.symbols.deflateEnd(zs.buffer);
      }
    } else {
      z.symbols.deflateEnd(zs.buffer);
    }
  }
}

function inflateOneShot(
  data: ByteInput,
  windowBits: number,
  maxOutputBytes: number = Number.MAX_SAFE_INTEGER,
  limitName: 'maxOutputBytes' | 'expectedOutputBytes' = 'maxOutputBytes',
): Uint8Array {
  const z = requireZlib();
  const u8 = toU8(data);
  const zs = getOneShotInflateStream(z, windowBits);
  zs.setInput(u8);
  const parts: Uint8Array[] = [];
  let total = 0;
  let done = false;
  let remainingIn = 0;
  try {
    let r;
    do {
      zs.setOutput(_oneShotInflateBuf);
      r = z.symbols.inflate(zs.buffer, Z_NO_FLUSH);
      const produced = CHUNK - zs.availOut;
      if (produced > 0) {
        if (produced > maxOutputBytes - total) {
          throw new RangeError(`Decompressed output exceeds ${limitName} (${maxOutputBytes})`);
        }
        total += produced;
        parts.push(new Uint8Array(_oneShotInflateBuf, 0, produced).slice());
      }
      if (r === Z_STREAM_END) {
        done = true;
        remainingIn = zs.availIn;
        break;
      }
      if (r !== Z_OK && r !== Z_BUF_ERROR) throw new TypeError(`zlib inflate error (${r})`);
    } while (zs.availIn > 0 || zs.availOut === 0);
  } finally {
    if (z.symbols.inflateReset(zs.buffer) !== Z_OK) {
      _inflateStreamCache.delete(windowBits);
      z.symbols.inflateEnd(zs.buffer);
    }
  }
  if (done && remainingIn > 0)
    throw new TypeError('zlib inflate: trailing data after compressed stream');
  if (!done) throw new TypeError('zlib inflate: unexpected end of compressed data');
  return parts.length === 1 ? parts[0]! : concat(parts);
}
/**
 * Compress a complete buffer with the zlib backend.
 *
 * Supports `gzip`, `deflate`, and `deflate-raw`. The output is a new
 * `Uint8Array`. Throws when zlib initialization or deflation fails.
 *
 * ```typescript no_run
 * import { zlibCompress } from 'internal:compress/zlib';
 * const out = zlibCompress(new TextEncoder().encode('hello'), 'gzip');
 * ```
 *
 * @internal
 */
export function zlibCompress(
  data: ByteInput,
  format: ZlibCompressionFormat,
  opts?: ZlibCompressionOptions,
): Uint8Array {
  return deflateOneShot(data, windowBitsForCompress(format), opts?.level ?? Z_DEFAULT_COMPRESSION);
}
/**
 * Decompress a complete buffer with the zlib backend.
 *
 * `gzip` and `deflate` use auto-detecting wrapped inflate; `deflate-raw` uses
 * raw inflate. Throws on malformed or truncated compressed input.
 *
 * ```typescript no_run
 * import { zlibCompress, zlibDecompress } from 'internal:compress/zlib';
 * const packed = zlibCompress(new Uint8Array([1, 2, 3]), 'deflate');
 * const plain = zlibDecompress(packed, 'deflate');
 * ```
 *
 * @internal
 */
export function zlibDecompress(
  data: ByteInput,
  format: ZlibCompressionFormat,
  maxOutputBytes: number = Number.MAX_SAFE_INTEGER,
  limitName: 'maxOutputBytes' | 'expectedOutputBytes' = 'maxOutputBytes',
): Uint8Array {
  return inflateOneShot(data, windowBitsForDecompress(format), maxOutputBytes, limitName);
}
/**
 * Compress one WebSocket permessage-deflate message.
 *
 * RFC 7692 §7.2.1 uses raw DEFLATE with `Z_SYNC_FLUSH`, then removes the
 * trailing `00 00 ff ff` empty stored block marker before putting bytes on the
 * wire. This helper creates and tears down a fresh deflate context on every
 * call, matching no-context-takeover semantics. `level` follows zlib's normal
 * range and defaults to `Z_DEFAULT_COMPRESSION`. Throws if zlib initialization
 * or deflation fails.
 *
 * ```typescript no_run
 * import { zlibDeflateRawMessage } from 'internal:compress/zlib';
 * const framePayload = zlibDeflateRawMessage(new Uint8Array([1, 2, 3]));
 * ```
 *
 * @internal
 */
export function zlibDeflateRawMessage(data: ByteInput, level = Z_DEFAULT_COMPRESSION): Uint8Array {
  const z = requireZlib();
  const u8 = toU8(data);
  const zs = new ZStream();
  const r0 = z.symbols.deflateInit2_(
    zs.buffer,
    level,
    Z_DEFLATED,
    W_RAW,
    8,
    Z_DEFAULT_STRATEGY,
    ZLIB_VERSION_BUF,
    Z_STREAM_SIZE,
  );
  if (r0 !== Z_OK) throw new Error(`zlib deflateInit2_ failed (${r0})`);
  zs.setInput(u8);
  const outBuf = new ArrayBuffer(CHUNK);
  const parts: Uint8Array[] = [];
  try {
    let r;
    do {
      zs.setOutput(outBuf);
      r = z.symbols.deflate(zs.buffer, Z_SYNC_FLUSH);
      const produced = CHUNK - zs.availOut;
      if (produced > 0) parts.push(new Uint8Array(outBuf, 0, produced).slice());
      if (r !== Z_OK && r !== Z_BUF_ERROR) throw new Error(`zlib deflate error (${r})`);
    } while (zs.availIn > 0 || zs.availOut === 0);
  } finally {
    z.symbols.deflateEnd(zs.buffer);
  }
  const out = concat(parts);
  if (
    out.byteLength >= 4 &&
    out[out.byteLength - 4] === 0 &&
    out[out.byteLength - 3] === 0 &&
    out[out.byteLength - 2] === 255 &&
    out[out.byteLength - 1] === 255
  ) {
    return out.subarray(0, out.byteLength - 4);
  }
  return out;
}
/**
 * Decompress one WebSocket permessage-deflate message.
 *
 * RFC 7692 §7.2.2 restores the stripped `00 00 ff ff` tail before raw inflate.
 * This helper creates and tears down a fresh inflate context on every call;
 * use `ZlibRawMessageInflater` to amortize that cost across many frames on a
 * single connection. Throws if zlib initialization fails or the payload is not
 * valid raw DEFLATE data.
 *
 * ```typescript no_run
 * import { zlibInflateRawMessage } from 'internal:compress/zlib';
 * const message = zlibInflateRawMessage(framePayload);
 * ```
 *
 * @internal
 */
export function zlibInflateRawMessage(data: ByteInput): Uint8Array {
  const z = requireZlib();
  const u8 = toU8(data);
  const input = new Uint8Array(u8.byteLength + 4);
  input.set(u8, 0);
  input.set([0, 0, 255, 255], u8.byteLength);
  const zs = new ZStream();
  const r0 = z.symbols.inflateInit2_(zs.buffer, W_RAW, ZLIB_VERSION_BUF, Z_STREAM_SIZE);
  if (r0 !== Z_OK) throw new Error(`zlib inflateInit2_ failed (${r0})`);
  zs.setInput(input);
  const outBuf = new ArrayBuffer(CHUNK);
  const parts: Uint8Array[] = [];
  try {
    let r;
    do {
      zs.setOutput(outBuf);
      r = z.symbols.inflate(zs.buffer, Z_SYNC_FLUSH);
      const produced = CHUNK - zs.availOut;
      if (produced > 0) parts.push(new Uint8Array(outBuf, 0, produced).slice());
      if (r !== Z_OK && r !== Z_BUF_ERROR && r !== Z_STREAM_END)
        throw new Error(`zlib inflate error (${r})`);
      if (r === Z_STREAM_END) break;
    } while (zs.availIn > 0 || zs.availOut === 0);
  } finally {
    z.symbols.inflateEnd(zs.buffer);
  }
  return concat(parts);
}
/**
 * Reusable inflater for WebSocket permessage-deflate messages.
 *
 * Each `inflateMessage()` call appends RFC 7692's stripped sync-flush tail,
 * inflates one message, then resets native zlib state for the next message.
 * This preserves no-context-takeover semantics without paying init/teardown
 * cost for every frame.
 *
 * ```typescript no_run
 * import { ZlibRawMessageInflater } from 'internal:compress/zlib';
 * const inflater = new ZlibRawMessageInflater();
 * const message = inflater.inflateMessage(framePayload);
 * inflater.close();
 * ```
 *
 * @internal
 */
const DEFLATE_TAIL = new Uint8Array([0, 0, 255, 255]);

export class ZlibRawMessageInflater {
  #zlib = requireZlib();
  #zs = new ZStream();
  #outBuf = new ArrayBuffer(CHUNK);
  #closed = false;
  /**
   * Create the inflater and initialize a raw-inflate context.
   *
   * Throws if zlib refuses to initialize the native stream.
   */
  constructor() {
    const r0 = this.#zlib.symbols.inflateInit2_(
      this.#zs.buffer,
      W_RAW,
      ZLIB_VERSION_BUF,
      Z_STREAM_SIZE,
    );
    if (r0 !== Z_OK) throw new Error(`zlib inflateInit2_ failed (${r0})`);
  }
  /**
   * Inflate one complete permessage-deflate message payload.
   *
   * Feeds the payload directly followed by the RFC 7692 `00 00 ff ff` tail
   * without copying the input, then resets the native context so the next call
   * starts clean. Throws if the payload is not valid raw DEFLATE data, if the
   * inflater has been closed, or — closing the inflater as a side effect — if
   * the post-message reset fails.
   *
   * ```ts no_run
   * import { ZlibRawMessageInflater } from 'internal:compress/zlib';
   * const inflater = new ZlibRawMessageInflater();
   * const first = inflater.inflateMessage(frame1Payload);
   * const second = inflater.inflateMessage(frame2Payload);
   * ```
   */
  inflateMessage(data: ByteInput, maxOutputBytes: number = Number.MAX_SAFE_INTEGER): Uint8Array {
    this.#assertOpen();
    const u8 = toU8(data);
    const parts: Uint8Array[] = [];
    let total = 0;
    try {
      const pump = (chunk: Uint8Array): boolean => {
        this.#zs.setInput(chunk);
        let r: number;
        do {
          this.#zs.setOutput(this.#outBuf);
          r = this.#zlib.symbols.inflate(this.#zs.buffer, Z_SYNC_FLUSH);
          const produced = CHUNK - this.#zs.availOut;
          if (produced > 0) {
            if (produced > maxOutputBytes - total) {
              throw new RangeError(`Inflated message exceeds maxOutputBytes (${maxOutputBytes})`);
            }
            total += produced;
            parts.push(new Uint8Array(this.#outBuf, 0, produced).slice());
          }
          if (r !== Z_OK && r !== Z_BUF_ERROR && r !== Z_STREAM_END) {
            throw new Error(`zlib inflate error (${r})`);
          }
          if (r === Z_STREAM_END) return true;
        } while (this.#zs.availIn > 0 || this.#zs.availOut === 0);
        return false;
      };
      if (u8.byteLength === 0 || !pump(u8)) {
        pump(DEFLATE_TAIL);
      }
      if (parts.length === 1) return parts[0]!;
      return concat(parts);
    } finally {
      const reset = this.#zlib.symbols.inflateReset(this.#zs.buffer);
      if (reset !== Z_OK) {
        this.close();
        throw new Error(`zlib inflateReset failed (${reset})`);
      }
    }
  }
  /**
   * Release the native inflate context.
   *
   * Safe to call multiple times; after closing, `inflateMessage` throws. Call
   * this when the owning connection shuts down to avoid leaking native state.
   *
   * ```ts no_run
   * inflater.close();
   * ```
   */
  close(): void {
    if (this.#closed) return;
    this.#zlib.symbols.inflateEnd(this.#zs.buffer);
    this.#closed = true;
  }
  #assertOpen(): void {
    if (this.#closed) throw new Error('compression stream is closed');
  }
}
/**
 * Shared streaming codec over one native zlib stream.
 *
 * Base class for `ZlibCompressor` and `ZlibDecompressor`; it owns the
 * `z_stream` state, a reusable 64 KiB output buffer, and the deflate/inflate
 * call loops. Not exported — consumers use the direction-specific subclasses,
 * whose public `write`/`finish`/`transform`/`close` members are documented
 * here.
 */
class ZlibCodec extends AbstractCompressionTransform {
  #zlib = requireZlib();
  #zs = new ZStream();
  #outBuf = new ArrayBuffer(CHUNK);
  #isDeflate: boolean;
  #finished = false;
  #pendingError: Error | null = null;
  #maxOutputBytes: number;
  #limitName: 'maxOutputBytes' | 'expectedOutputBytes';
  #outputBytes = 0;
  constructor(
    windowBits: number,
    level: number,
    isDeflate: boolean,
    maxOutputBytes: number = Number.MAX_SAFE_INTEGER,
    limitName: 'maxOutputBytes' | 'expectedOutputBytes' = 'maxOutputBytes',
  ) {
    super();
    this.#isDeflate = isDeflate;
    this.#maxOutputBytes = maxOutputBytes;
    this.#limitName = limitName;
    const r0 = isDeflate
      ? this.#zlib.symbols.deflateInit2_(
          this.#zs.buffer,
          level,
          Z_DEFLATED,
          windowBits,
          8,
          Z_DEFAULT_STRATEGY,
          ZLIB_VERSION_BUF,
          Z_STREAM_SIZE,
        )
      : this.#zlib.symbols.inflateInit2_(
          this.#zs.buffer,
          windowBits,
          ZLIB_VERSION_BUF,
          Z_STREAM_SIZE,
        );
    if (r0 !== Z_OK) throw new Error(`zlib init failed (${r0})`);
  }
  protected doWrite(u8: Uint8Array): Uint8Array[] {
    if (this.#pendingError !== null) throw this.#pendingError;
    if (this.#finished) throw new Error('compression stream already finished');
    this.#zs.setInput(u8);
    const parts: Uint8Array[] = [];
    let r;
    do {
      this.#zs.setOutput(this.#outBuf);
      r = this.#isDeflate
        ? this.#zlib.symbols.deflate(this.#zs.buffer, Z_NO_FLUSH)
        : this.#zlib.symbols.inflate(this.#zs.buffer, Z_NO_FLUSH);
      const produced = CHUNK - this.#zs.availOut;
      if (produced > 0) {
        if (!this.#isDeflate && produced > this.#maxOutputBytes - this.#outputBytes) {
          throw new RangeError(
            `Decompressed output exceeds ${this.#limitName} (${this.#maxOutputBytes})`,
          );
        }
        this.#outputBytes += produced;
        parts.push(new Uint8Array(this.#outBuf, 0, produced).slice());
      }
      if (r === Z_STREAM_END) {
        if (!this.#isDeflate && this.#zs.availIn > 0) {
          this.#pendingError = new TypeError('zlib inflate: trailing data after compressed stream');
        }
        this.#finished = true;
        break;
      }
      if (r !== Z_OK && r !== Z_BUF_ERROR) {
        throw this.#isDeflate
          ? new Error(`zlib error (${r})`)
          : new TypeError(`zlib inflate error (${r})`);
      }
    } while (this.#zs.availIn > 0 || this.#zs.availOut === 0);
    return parts;
  }
  protected doFinish(): Uint8Array[] {
    if (this.#pendingError !== null) {
      throw this.#pendingError;
    }
    if (this.#finished) return [];
    const parts: Uint8Array[] = [];
    if (this.#isDeflate) {
      this.#zs.setInput(new Uint8Array(0));
      let r;
      do {
        this.#zs.setOutput(this.#outBuf);
        r = this.#zlib.symbols.deflate(this.#zs.buffer, Z_FINISH);
        const produced = CHUNK - this.#zs.availOut;
        if (produced > 0) parts.push(new Uint8Array(this.#outBuf, 0, produced).slice());
        if (r !== Z_OK && r !== Z_BUF_ERROR && r !== Z_STREAM_END) {
          throw new Error(`zlib finish error (${r})`);
        }
      } while (r !== Z_STREAM_END);
    } else {
      throw new TypeError('zlib inflate: unexpected end of compressed data');
    }
    this.#finished = true;
    return parts;
  }
  protected override dispose(): void {
    if (this.#isDeflate) this.#zlib.symbols.deflateEnd(this.#zs.buffer);
    else this.#zlib.symbols.inflateEnd(this.#zs.buffer);
  }
}
/**
 * Streaming zlib compressor.
 *
 * The constructor accepts either a public zlib format or raw zlib window bits.
 * `write` returns any output currently available; `finish` must be called to
 * flush trailers and close native state. For async pipelines, the inherited
 * `transform` pipes an `AsyncIterable` of chunks straight through and releases
 * native state when the source ends.
 *
 * ```typescript no_run
 * import { ZlibCompressor } from 'internal:compress/zlib';
 * const codec = new ZlibCompressor('gzip');
 * const chunks = [...codec.write(new Uint8Array([1])), ...codec.finish()];
 * ```
 *
 * @internal
 */
export class ZlibCompressor extends ZlibCodec {
  /**
   * Create a zlib compressor.
   *
   * `level` defaults to zlib's default compression. Passing a numeric first
   * argument bypasses format mapping and is intended only for backend internals.
   *
   * ```typescript no_run
   * import { ZlibCompressor } from 'internal:compress/zlib';
   * const gzip = new ZlibCompressor('gzip', 6);
   * ```
   */
  constructor(windowBitsOrFormat: number | ZlibCompressionFormat, level = Z_DEFAULT_COMPRESSION) {
    super(
      typeof windowBitsOrFormat === 'number'
        ? windowBitsOrFormat
        : windowBitsForCompress(windowBitsOrFormat),
      level,
      true,
    );
  }
}
/**
 * Streaming zlib decompressor.
 *
 * `write` may produce chunks before the compressed stream is complete. `finish`
 * verifies the stream reached EOF and throws if the compressed input was
 * truncated. The inherited `transform` offers the same pipeline shape as the
 * compressor for draining an `AsyncIterable` of compressed chunks.
 *
 * ```ts no_run
 * import { ZlibCompressor, ZlibDecompressor } from 'internal:compress/zlib';
 * import { concat } from 'internal:compress/common';
 *
 * const gzip = new ZlibCompressor('gzip');
 * const packed = [...gzip.write(new TextEncoder().encode('payload')), ...gzip.finish()];
 *
 * const inflate = new ZlibDecompressor('gzip');
 * const plain = concat([...packed.flatMap((chunk) => inflate.write(chunk)), ...inflate.finish()]);
 * ```
 *
 * @internal
 */
export class ZlibDecompressor extends ZlibCodec {
  /**
   * Create a zlib decompressor for a supported zlib format.
   *
   * Wrapped gzip and deflate inputs are auto-detected. Raw deflate requires the
   * explicit `deflate-raw` format.
   *
   * ```typescript no_run
   * import { ZlibDecompressor } from 'internal:compress/zlib';
   * const inflate = new ZlibDecompressor('gzip');
   * ```
   */
  constructor(
    format: ZlibCompressionFormat,
    maxOutputBytes: number = Number.MAX_SAFE_INTEGER,
    limitName: 'maxOutputBytes' | 'expectedOutputBytes' = 'maxOutputBytes',
  ) {
    super(windowBitsForDecompress(format), Z_DEFAULT_COMPRESSION, false, maxOutputBytes, limitName);
  }
}
