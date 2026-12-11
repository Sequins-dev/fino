/**
 * fino:bytes — byte views, ownership, comparison, and text encodings for binary data.
 *
 * `fino:bytes` is the shared foundation for code that handles raw bytes:
 * protocol codecs, storage formats, security tokens, and anything that must
 * move binary data through text. It answers four recurring questions with one
 * implementation each instead of a private copy per subsystem:
 *
 * - **Views and ownership.** `asByteView` turns any `ArrayBuffer` or view into
 *   a `Uint8Array` without copying, while `copyBytes` and `copyArrayBuffer`
 *   always return independently owned storage. `toBytes` additionally accepts
 *   strings and encodes them as UTF-8.
 * - **Joining and collecting.** `concatBytes` joins spans with an optional size
 *   limit, and `collectBytes` drains a sync or async byte iterable with limits,
 *   abort support, and iterator cleanup.
 * - **Comparison.** `equalBytes` is the ordinary early-exit comparison,
 *   `compareBytes` orders spans lexicographically, and `timingSafeEqualBytes`
 *   visits every byte for secret comparisons.
 * - **Text encodings.** `encodeBase64`/`decodeBase64`,
 *   `encodeBase64Url`/`decodeBase64Url`, and `encodeHex`/`decodeHex` convert
 *   between bytes and RFC 4648 text.
 *
 * Related submodules build on the same contracts: `fino:bytes/cursor` provides
 * bounds-checked readers and writers for fixed-width integers, floats, LEB128
 * and QUIC varints, zig-zag, and bit packing; `fino:bytes/checksum` provides
 * CRC-32, CRC-32C, and FNV-1a; `fino:bytes/random-access` provides ranged reads
 * from files, memory, HTTP, and object storage.
 *
 * ## Design
 *
 * Function names encode the ownership contract. A function that may alias
 * the caller's memory says so (`asByteView`, `concatBytes` with one part);
 * everything else allocates. All functions are synchronous and side-effect
 * free apart from their documented allocations, except `collectBytes`, which
 * interacts only with its source iterator and optional abort signal. The
 * module keeps no process-global state, so it behaves identically in every
 * Realm mode and under simulation.
 *
 * The text encodings delegate to the engine's `Uint8Array.prototype.toBase64`,
 * `Uint8Array.fromBase64`, `toHex`, and `fromHex`, so they run in native code
 * and never build an intermediate binary string. Decoding is lenient by
 * default, matching those primitives: ASCII whitespace is ignored and padding
 * may be omitted. Pass `{ strict: true }` to accept only the canonical form a
 * matching encoder produces — no whitespace, zero trailing bits, padding for
 * base64 and none for base64url — which is what signature, token, and
 * content-addressed formats require. Malformed text throws `SyntaxError`.
 *
 * ## Limits
 *
 * `timingSafeEqualBytes` does not exit early on byte contents, but JavaScript
 * engines do not guarantee constant-time execution; avoid secret-dependent
 * work around it. `equalBytes`, `compareBytes`, and `timingSafeEqualBytes`
 * read shared memory without synchronization, so callers must not mutate a
 * `SharedArrayBuffer`-backed input concurrently. Base32, base58, and other
 * non-RFC 4648 alphabets are out of scope.
 *
 * ## Example
 *
 * ```ts no_run
 * import {
 *   concatBytes,
 *   decodeBase64Url,
 *   encodeBase64Url,
 *   encodeHex,
 *   equalBytes,
 *   toBytes,
 * } from 'fino:bytes';
 *
 * const header = toBytes('{"alg":"none"}');
 * const token = encodeBase64Url(header); // 'eyJhbGciOiJub25lIn0'
 * const roundTrip = decodeBase64Url(token, { strict: true });
 * console.assert(equalBytes(header, roundTrip));
 *
 * const framed = concatBytes([new Uint8Array([header.byteLength]), header], { maxBytes: 256 });
 * console.log(encodeHex(framed.subarray(0, 4))); // '0e7b2261'
 * ```
 */

import { withAbort } from 'internal:abort';
import { encodeUtf8 } from 'internal:encoding';
import { AbortSignal as RuntimeAbortSignal } from './globals/abort.ts';

/**
 * Binary inputs accepted by byte-oriented helpers: an `ArrayBuffer` or any
 * `ArrayBufferView` (typed arrays and `DataView`). Only the view's visible
 * `byteOffset`/`byteLength` span is used.
 */
export type ByteSource = ArrayBuffer | ArrayBufferView;

/**
 * A `ByteSource` or a string. Strings are encoded as UTF-8 by `toBytes` and
 * by every helper that accepts `BytesLike`.
 */
export type BytesLike = string | ByteSource;

/** Options for `concatBytes`. */
export interface ConcatBytesOptions {
  /**
   * Largest permitted result length in bytes. Must be a non-negative safe
   * integer; defaults to `Number.MAX_SAFE_INTEGER`.
   */
  readonly maxBytes?: number;
}

/** Options for `collectBytes`. */
export interface CollectBytesOptions {
  /** Largest permitted logical result length in bytes. */
  readonly maxBytes?: number;
  /**
   * Exact final length. When present the result is preallocated, the value
   * also acts as the collection limit, and a short source throws `RangeError`.
   */
  readonly expectedBytes?: number;
  /** Aborts collection and closes the source iterator. */
  readonly signal?: AbortSignal;
}

interface ByteCollection {
  readonly maxBytes: number;
  readonly expectedBytes: number | undefined;
  readonly output: Uint8Array | null;
  readonly parts: Uint8Array[];
  total: number;
}

interface CollectBytesConfig {
  readonly maxBytes: number;
  readonly expectedBytes: number | undefined;
  readonly signal: RuntimeAbortSignal | undefined;
}

function byteLimit(value: number | undefined): number {
  const maxBytes = value ?? Number.MAX_SAFE_INTEGER;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError('maxBytes must be a non-negative safe integer');
  }
  return maxBytes;
}

function expectedByteLength(expectedBytes: number | undefined): number | undefined {
  if (expectedBytes === undefined) return undefined;
  if (!Number.isSafeInteger(expectedBytes) || expectedBytes < 0) {
    throw new RangeError('expectedBytes must be a non-negative safe integer');
  }
  return expectedBytes;
}

function collectBytesConfig(options?: CollectBytesOptions): CollectBytesConfig {
  if (options !== undefined && (options === null || typeof options !== 'object')) {
    throw new TypeError('collectBytes options must be an object');
  }
  const maxBytes = byteLimit(options?.maxBytes);
  const expectedBytes = expectedByteLength(options?.expectedBytes);
  const signal = options?.signal;
  if (signal !== undefined && !(signal instanceof RuntimeAbortSignal)) {
    throw new TypeError('signal must be an AbortSignal');
  }
  if (expectedBytes !== undefined && expectedBytes > maxBytes) {
    throw new RangeError('expectedBytes must be less than or equal to maxBytes');
  }
  return { maxBytes, expectedBytes, signal };
}

function startCollection(config: CollectBytesConfig): ByteCollection {
  const { maxBytes, expectedBytes } = config;
  return {
    maxBytes,
    expectedBytes,
    output: expectedBytes === undefined ? null : new Uint8Array(expectedBytes),
    parts: [],
    total: 0,
  };
}

function byteIterator(
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
): AsyncIterator<Uint8Array> | Iterator<Uint8Array> {
  const asyncMethod: unknown = (source as AsyncIterable<Uint8Array>)[Symbol.asyncIterator];
  if (asyncMethod !== undefined && asyncMethod !== null) {
    if (typeof asyncMethod !== 'function') {
      throw new TypeError('Byte source async iterator must be callable');
    }
    return (asyncMethod as () => AsyncIterator<Uint8Array>).call(source);
  }

  const syncMethod: unknown = (source as Iterable<Uint8Array>)[Symbol.iterator];
  if (typeof syncMethod !== 'function') {
    throw new TypeError('Byte source iterator must be callable');
  }
  return (syncMethod as () => Iterator<Uint8Array>).call(source);
}

function throwIfAborted(signal: RuntimeAbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason;
}

function appendChunk(collection: ByteCollection, chunk: Uint8Array): void {
  if (!(chunk instanceof Uint8Array)) {
    throw new TypeError('Byte source chunks must be Uint8Array');
  }
  const limit = collection.expectedBytes ?? collection.maxBytes;
  if (chunk.byteLength > limit - collection.total) {
    const label = collection.expectedBytes === undefined ? 'maxBytes' : 'expectedBytes';
    throw new RangeError(`Collected bytes exceed ${label} (${limit})`);
  }

  if (collection.output === null) collection.parts.push(copyBytes(chunk));
  else collection.output.set(chunk, collection.total);
  collection.total += chunk.byteLength;
}

function finishCollection(collection: ByteCollection): Uint8Array {
  if (collection.expectedBytes !== undefined && collection.total !== collection.expectedBytes) {
    throw new RangeError(
      `Collected ${collection.total} bytes; expected ${collection.expectedBytes}`,
    );
  }
  if (collection.output !== null) return collection.output;
  if (collection.parts.length === 0) return new Uint8Array(0);
  if (collection.parts.length === 1) return collection.parts[0]!;
  return concatBytes(collection.parts, { maxBytes: collection.maxBytes });
}

async function closeAsyncIterator(
  iterator: Iterator<Uint8Array> | AsyncIterator<Uint8Array>,
): Promise<void> {
  try {
    await iterator.return?.();
  } catch {
    // Preserve the collection error that caused early closure.
  }
}

function pullWithSignal(
  iterator: Iterator<Uint8Array> | AsyncIterator<Uint8Array>,
  signal: RuntimeAbortSignal | undefined,
): Promise<IteratorResult<Uint8Array>> {
  return withAbort(() => iterator.next(), signal);
}

/**
 * Return a `Uint8Array` spanning exactly the bytes visible through `value`.
 *
 * An existing `Uint8Array` is returned unchanged. Other views preserve their
 * `byteOffset` and `byteLength`. This operation never copies: the result aliases
 * the input's backing storage, and mutations made through either owner are visible
 * through the other. A view over `SharedArrayBuffer` remains shared. Unsupported
 * runtime values throw `TypeError`.
 */
export function asByteView(value: ByteSource): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new TypeError('Expected an ArrayBuffer or ArrayBufferView');
}

/**
 * Copy exactly the bytes visible through `value` into an owned `Uint8Array`.
 *
 * The result never aliases the input, including when `value` is already a
 * `Uint8Array` or has zero length.
 */
export function copyBytes(value: ByteSource): Uint8Array {
  return new Uint8Array(asByteView(value));
}

/**
 * Copy a byte view into an exact-length, independently owned `ArrayBuffer`.
 *
 * Only the view's visible span is copied; bytes before its `byteOffset` or after
 * its `byteLength` are excluded.
 */
export function copyArrayBuffer(value: Uint8Array): ArrayBuffer {
  const result = new ArrayBuffer(value.byteLength);
  new Uint8Array(result).set(value);
  return result;
}

/**
 * Concatenate `parts`, allocating only when multiple byte spans must be joined.
 *
 * The total is validated before allocation. When `options.maxBytes` is present,
 * a result larger than that limit throws `RangeError`; invalid limits and totals
 * outside JavaScript's safe-integer range also throw `RangeError`. An empty input
 * returns a new empty view. A single part is returned unchanged and remains
 * caller-owned; use `copyBytes` when independent ownership is required.
 */
export function concatBytes(
  parts: readonly Uint8Array[],
  options?: ConcatBytesOptions,
): Uint8Array {
  const maxBytes = byteLimit(options?.maxBytes);
  let total = 0;
  for (const part of parts) {
    if (!(part instanceof Uint8Array)) {
      throw new TypeError('concatBytes parts must be Uint8Array');
    }
    if (part.byteLength > maxBytes - total) {
      throw new RangeError(`Concatenated bytes exceed maxBytes (${maxBytes})`);
    }
    total += part.byteLength;
  }
  if (parts.length === 1) return parts[0]!;

  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result;
}

/**
 * Collect an asynchronous or synchronous byte iterable into one owned byte array.
 *
 * Each chunk is snapshotted before the source is advanced, so producers may
 * safely reuse their buffers. `maxBytes` and `expectedBytes` must be non-negative
 * safe integers; `expectedBytes` is an exact final length and also acts as the
 * tighter collection limit. Limits are checked before a chunk is copied.
 * `maxBytes` bounds the logical result length, not peak memory: collection without
 * `expectedBytes` temporarily retains owned chunks while assembling the result.
 *
 * `signal` is checked before every pull and again before accepting each yielded
 * chunk. Aborting or any source, chunk, or limit failure invokes and awaits the
 * iterator's `return()` method once when present. Cleanup failures do not replace
 * the original collection error. A pending pull is raced with abort; collection
 * completion still awaits cooperative iterator cleanup before rejecting.
 */
export async function collectBytes(
  source: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
  options?: CollectBytesOptions,
): Promise<Uint8Array> {
  const config = collectBytesConfig(options);
  throwIfAborted(config.signal);
  const collection = startCollection(config);
  const iterator = byteIterator(source);
  try {
    while (true) {
      throwIfAborted(config.signal);
      const next = await pullWithSignal(iterator, config.signal);
      if (next.done) break;
      throwIfAborted(config.signal);
      appendChunk(collection, next.value);
    }
  } catch (error) {
    await closeAsyncIterator(iterator);
    throw error;
  }
  return finishCollection(collection);
}

/**
 * Compare two byte spans for equality, returning immediately on a mismatch.
 *
 * This is the ordinary, efficient comparison for non-secret data. Both offsets
 * and visible lengths are respected. Shared inputs must not be concurrently
 * mutated while comparison is in progress.
 */
export function equalBytes(left: ByteSource, right: ByteSource): boolean {
  const a = asByteView(left);
  const b = asByteView(right);
  const length = a.byteLength;
  if (length !== b.byteLength) return false;
  if (length === 0 || (a.buffer === b.buffer && a.byteOffset === b.byteOffset)) return true;
  let i = 0;
  if (length >= 16 && (a.byteOffset & 3) === (b.byteOffset & 3)) {
    const prefix = (4 - (a.byteOffset & 3)) & 3;
    for (; i < prefix; i++) {
      if (a[i] !== b[i]) return false;
    }
    const words = (length - prefix) >>> 2;
    const a32 = new Uint32Array(a.buffer, a.byteOffset + prefix, words);
    const b32 = new Uint32Array(b.buffer, b.byteOffset + prefix, words);
    for (let w = 0; w < words; w++) {
      if (a32[w] !== b32[w]) return false;
    }
    i = prefix + (words << 2);
  }
  for (; i < length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Compare two byte spans without exiting early based on their contents.
 *
 * Unequal lengths are compared across the longer span, treating missing bytes
 * as zero while preserving a length mismatch in the result. This reduces an
 * obvious timing side channel but cannot guarantee constant-time execution in
 * a JavaScript engine; callers must still avoid secret-dependent work around it
 * and must not concurrently mutate shared inputs during comparison.
 */
export function timingSafeEqualBytes(left: ByteSource, right: ByteSource): boolean {
  const a = asByteView(left);
  const b = asByteView(right);
  const aLen = a.byteLength;
  const bLen = b.byteLength;
  let different = aLen === bLen ? 0 : 1;
  const common = aLen < bLen ? aLen : bLen;
  let i = 0;
  if (common >= 16 && (a.byteOffset & 3) === (b.byteOffset & 3)) {
    const prefix = (4 - (a.byteOffset & 3)) & 3;
    for (; i < prefix; i++) {
      different |= a[i]! ^ b[i]!;
    }
    const words = (common - prefix) >>> 2;
    const a32 = new Uint32Array(a.buffer, a.byteOffset + prefix, words);
    const b32 = new Uint32Array(b.buffer, b.byteOffset + prefix, words);
    for (let w = 0; w < words; w++) {
      different |= a32[w]! ^ b32[w]!;
    }
    i = prefix + (words << 2);
  }
  for (; i < common; i++) {
    different |= a[i]! ^ b[i]!;
  }
  const longer = aLen >= bLen ? a : b;
  const maxLen = aLen >= bLen ? aLen : bLen;
  for (; i < maxLen; i++) {
    different |= longer[i]!;
  }
  return different === 0;
}

/**
 * Order two byte spans lexicographically by unsigned byte value.
 *
 * Returns a negative number when `left` sorts first, a positive number when
 * `right` sorts first, and `0` when they are equal. A proper prefix sorts
 * before the longer span. Suitable as an `Array.prototype.sort` comparator.
 */
export function compareBytes(left: ByteSource, right: ByteSource): number {
  const a = asByteView(left);
  const b = asByteView(right);
  const length = Math.min(a.byteLength, b.byteLength);
  let i = 0;
  if (length >= 16 && (a.byteOffset & 3) === (b.byteOffset & 3)) {
    const prefix = (4 - (a.byteOffset & 3)) & 3;
    for (; i < prefix; i++) {
      const difference = a[i]! - b[i]!;
      if (difference !== 0) return difference;
    }
    const words = (length - prefix) >>> 2;
    const a32 = new Uint32Array(a.buffer, a.byteOffset + prefix, words);
    const b32 = new Uint32Array(b.buffer, b.byteOffset + prefix, words);
    for (let w = 0; w < words; w++) {
      if (a32[w] !== b32[w]) {
        // Resolve the first differing byte in endian-independent byte order.
        const off = prefix + (w << 2);
        for (let k = off; k < off + 4; k++) {
          const difference = a[k]! - b[k]!;
          if (difference !== 0) return difference;
        }
      }
    }
    i = prefix + (words << 2);
  }
  for (; i < length; i++) {
    const difference = a[i]! - b[i]!;
    if (difference !== 0) return difference;
  }
  return a.byteLength - b.byteLength;
}

/**
 * Return the bytes of `value`, encoding strings as UTF-8.
 *
 * Binary inputs follow `asByteView`: no copy is made and the result aliases
 * the input's backing storage. Strings always produce a new array. Other
 * values throw `TypeError`.
 */
export function toBytes(value: BytesLike): Uint8Array {
  if (typeof value === 'string') return encodeUtf8(value);
  return asByteView(value);
}

/** Options for `encodeBase64` and `encodeBase64Url`. */
export interface Base64EncodeOptions {
  /**
   * Whether to append `=` padding to a multiple of four characters. Defaults
   * to `true` for base64 and `false` for base64url.
   */
  readonly padding?: boolean;
}

/** Options for `decodeBase64` and `decodeBase64Url`. */
export interface DecodeOptions {
  /**
   * Accept only canonical input: no whitespace, zero trailing bits, and the
   * padding policy of the matching encoder's default (padded base64,
   * unpadded base64url). Defaults to `false`, which ignores ASCII whitespace,
   * accepts input with or without padding, and ignores trailing bits.
   */
  readonly strict?: boolean;
}

const asciiWhitespace = /[\t\n\f\r ]/;

function decodeBase64Alphabet(
  text: string,
  alphabet: 'base64' | 'base64url',
  strict: boolean,
): Uint8Array {
  if (typeof text !== 'string') throw new TypeError(`${alphabet} input must be a string`);
  if (!strict) return Uint8Array.fromBase64(text, { alphabet });
  if (asciiWhitespace.test(text)) {
    throw new SyntaxError(`Strict ${alphabet} input must not contain whitespace`);
  }
  if (alphabet === 'base64url') {
    if (text.includes('=')) throw new SyntaxError('Strict base64url input must not be padded');
    const remainder = text.length % 4;
    if (remainder === 1) throw new SyntaxError('Invalid base64url length');
    if (remainder !== 0) text += remainder === 2 ? '==' : '=';
  }
  return Uint8Array.fromBase64(text, { alphabet, lastChunkHandling: 'strict' });
}

/**
 * Encode `data` as standard base64 (RFC 4648 §4, `+` and `/`).
 *
 * Strings are encoded as UTF-8 first; use `encodeBase64(toBytes(s))`
 * equivalently. Output is padded with `=` unless `options.padding` is
 * `false`. Empty input encodes to `''`.
 */
export function encodeBase64(data: BytesLike, options?: Base64EncodeOptions): string {
  return toBytes(data).toBase64({ omitPadding: options?.padding === false });
}

/**
 * Decode standard base64 (RFC 4648 §4) into a new `Uint8Array`.
 *
 * Lenient by default: ASCII whitespace is skipped, padding is optional, and
 * non-zero trailing bits are ignored. `{ strict: true }` requires the exact
 * padded, whitespace-free form `encodeBase64` produces. Characters outside
 * the alphabet (including base64url's `-` and `_`) and impossible lengths
 * throw `SyntaxError`.
 */
export function decodeBase64(text: string, options?: DecodeOptions): Uint8Array {
  return decodeBase64Alphabet(text, 'base64', options?.strict === true);
}

/**
 * Encode `data` as base64url (RFC 4648 §5, `-` and `_`).
 *
 * Strings are encoded as UTF-8 first. Output is unpadded unless
 * `options.padding` is `true`, matching JOSE, WebAuthn, and most URL and
 * cookie uses.
 */
export function encodeBase64Url(data: BytesLike, options?: Base64EncodeOptions): string {
  return toBytes(data).toBase64({ alphabet: 'base64url', omitPadding: options?.padding !== true });
}

/**
 * Decode base64url (RFC 4648 §5) into a new `Uint8Array`.
 *
 * Lenient by default: whitespace is skipped and padding is optional.
 * `{ strict: true }` requires the canonical unpadded, whitespace-free form
 * with zero trailing bits, as JWS and JWK fields demand. Standard-alphabet
 * `+` and `/`, other foreign characters, and impossible lengths throw
 * `SyntaxError`.
 */
export function decodeBase64Url(text: string, options?: DecodeOptions): Uint8Array {
  return decodeBase64Alphabet(text, 'base64url', options?.strict === true);
}

/**
 * Encode `data` as lowercase hexadecimal, two digits per byte, without
 * separators. Strings are encoded as UTF-8 first. Use `.toUpperCase()` on the
 * result when a protocol requires uppercase digits.
 */
export function encodeHex(data: BytesLike): string {
  return toBytes(data).toHex();
}

/**
 * Decode hexadecimal text into a new `Uint8Array`.
 *
 * Both letter cases are accepted. Odd-length input, whitespace, separators,
 * and non-hex characters throw `SyntaxError`; hex has a single canonical form
 * apart from letter case, so there is no lenient mode.
 */
export function decodeHex(text: string): Uint8Array {
  if (typeof text !== 'string') throw new TypeError('hex input must be a string');
  return Uint8Array.fromHex(text);
}
