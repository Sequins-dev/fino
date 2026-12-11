/**
 * Shared FFI marshaling helpers for C strings, native struct buffers, and
 * `nghttp2_nv` / `nghttp3_nv` header arrays.
 *
 * Keeps null-terminated string encoding/decoding, little-endian 64-bit pointer
 * and integer field access, `char**` array construction, and packed `nghttp`
 * name/value arrays in one reusable internal layer so native bindings do not
 * duplicate low-level buffer manipulation.
 *
 * ```ts no_run
 * import { cstr, readCStr, buildNvArray } from 'internal:ffi/marshal';
 *
 * const path = cstr('/tmp/example');
 * const { buf, nv } = buildNvArray([[':status', '200']]);
 * console.log(path.byteLength, buf.byteLength, nv);
 * ```
 *
 * @internal
 */
import { dlopen, Pointer, type NativePointer } from 'fino:ffi';
import { decodeUtf8, encodeUtf8 } from 'internal:encoding';

/** Byte size of one `nghttp2_nv` / `nghttp3_nv` header entry. */
export const NV_ENTRY_SIZE = 40;
/** Byte offset of the `name` pointer within an `nghttp` `nv` entry. */
export const NV_NAME = 0;
/** Byte offset of the `value` pointer within an `nghttp` `nv` entry. */
export const NV_VALUE = 8;
/** Byte offset of the `namelen` field within an `nghttp` `nv` entry. */
export const NV_NAMELEN = 16;
/** Byte offset of the `valuelen` field within an `nghttp` `nv` entry. */
export const NV_VALUELEN = 24;
/** Byte offset of the one-byte `flags` field within an `nghttp` `nv` entry. */
export const NV_FLAGS = 32;

const MAX_HEADER_NAME_CACHE_ENTRIES = 512;
const MAX_CACHED_HEADER_NAME_LENGTH = 64;
const encodedHeaderNameCache = new Map<string, Uint8Array>();

/** Packed `nghttp2_nv` / `nghttp3_nv` array buffer and entry count. */
export interface NvArrayResult {
  /** Single backing buffer containing the struct array followed by header bytes. */
  buf: Uint8Array;
  /** Number of `nv` entries packed at the start of `buf`. */
  nv: number;
}

/** Null-terminated `char**` pointer table plus retained string buffers. */
export interface CStringArrayResult {
  /** Little-endian 64-bit pointer array ending with a `0n` sentinel. */
  ptrBuf: ArrayBuffer;
  /** Backing NUL-terminated UTF-8 buffers referenced by `ptrBuf`. */
  bufs: Uint8Array[];
}

const dataViewCache = new WeakMap<ArrayBufferLike, DataView>();

function cachedDataView(ab: ArrayBufferLike): DataView {
  let view = dataViewCache.get(ab);
  if (view === undefined) {
    view = new DataView(ab);
    dataViewCache.set(ab, view);
  }
  return view;
}

const CSTR_SCRATCH_SIZE = 4096;
const cstrScratch = new Uint8Array(CSTR_SCRATCH_SIZE);
let cstrSymbols: {
  strlen: (ptr: NativePointer) => number;
  strnlen: (ptr: NativePointer, maxLen: number) => number;
} | null = null;

function getCStrSymbols(): {
  strlen: (ptr: NativePointer) => number;
  strnlen: (ptr: NativePointer, maxLen: number) => number;
} {
  if (cstrSymbols === null) {
    const lib = dlopen(null, {
      strlen: { parameters: ['pointer'], result: 'usize' },
      strnlen: { parameters: ['pointer', 'usize'], result: 'usize' },
    });
    cstrSymbols = {
      strlen: lib.symbols.strlen as (ptr: NativePointer) => number,
      strnlen: lib.symbols.strnlen as (ptr: NativePointer, maxLen: number) => number,
    };
  }
  return cstrSymbols;
}

function encodeLowerHeaderName(name: string): Uint8Array {
  const lower = name.toLowerCase();
  const cached = encodedHeaderNameCache.get(lower);
  if (cached !== undefined) return cached;
  const encoded = encodeUtf8(lower);
  if (
    lower.length <= MAX_CACHED_HEADER_NAME_LENGTH &&
    encodedHeaderNameCache.size < MAX_HEADER_NAME_CACHE_ENTRIES
  ) {
    encodedHeaderNameCache.set(lower, encoded);
  }
  return encoded;
}

/**
 * Encode a JavaScript string as a NUL-terminated UTF-8 buffer for C APIs.
 *
 * Embedded NUL characters are preserved as `0x00` bytes and may truncate the
 * string in C consumers. Keep the returned buffer reachable until the native
 * call completes.
 *
 * @internal
 */
export function cstr(value: string): Uint8Array {
  return encodeUtf8(value, true);
}

/**
 * Read a NUL-terminated UTF-8 C string from a native pointer.
 *
 * Returns `''` when `ptr` is `null` or `maxBytes` is zero or negative. Uses
 * native `strlen`/`strnlen` and bulk `Pointer.copyFromInto` into a reusable
 * 4 KiB scratch buffer (falling back to `Pointer.copyFrom` for larger strings)
 * so reads never cross past the terminator into unmapped memory.
 *
 * @internal
 */
export function readCStr(
  ptr: NativePointer | object | null | undefined,
  offset = 0,
  maxBytes?: number,
): string {
  if (ptr === null || ptr === undefined) return '';
  if (maxBytes !== undefined && !(maxBytes > 0)) return '';

  // Validate pointer buffer and guard against dereferencing a zero address.
  let addr: bigint;
  if (ptr instanceof ArrayBuffer) {
    if (ptr.byteLength < 8) {
      throw new TypeError('Pointer buffer must be at least 8 bytes');
    }
    addr = cachedDataView(ptr).getBigUint64(0, true);
  } else if (ArrayBuffer.isView(ptr)) {
    if (ptr.byteLength < 8) {
      throw new TypeError('Pointer buffer must be at least 8 bytes');
    }
    addr = cachedDataView(ptr.buffer).getBigUint64(ptr.byteOffset, true);
  } else {
    throw new TypeError('Expected a pointer buffer (ArrayBuffer) or null');
  }
  if (addr === 0n) {
    throw new TypeError('Pointer: pointer must not be null');
  }

  let target: NativePointer = ptr as NativePointer;
  if (offset !== 0) {
    const intOff = Math.trunc(offset);
    if (intOff < 0) {
      throw new TypeError('Pointer: offset must be non-negative');
    }
    if (intOff > 0) {
      target = Pointer.offset(target, intOff) as ArrayBuffer;
    }
  }

  const syms = getCStrSymbols();
  const len =
    maxBytes === undefined || !Number.isFinite(maxBytes)
      ? syms.strlen(target)
      : syms.strnlen(target, Math.ceil(maxBytes));
  if (len === 0) return '';

  if (len <= CSTR_SCRATCH_SIZE) {
    Pointer.copyFromInto(cstrScratch, target, len);
    return decodeUtf8(cstrScratch.subarray(0, len));
  }
  return decodeUtf8(Pointer.copyFrom(target, len) as Uint8Array);
}

/**
 * Build a NUL-terminated `char**` array from JavaScript strings.
 *
 * Callers must keep both `ptrBuf` and `bufs` alive until the native call
 * returns so GC cannot reclaim the string backing memory.
 *
 * @internal
 */
export function buildCStringArray(strings: readonly string[]): CStringArrayResult {
  const bufs = strings.map(cstr);
  const ptrBuf = new ArrayBuffer((bufs.length + 1) * 8);
  const view = new DataView(ptrBuf);
  for (let i = 0; i < bufs.length; i++) {
    view.setBigUint64(i * 8, Pointer.addr(bufs[i]!) as bigint, true);
  }
  return { ptrBuf, bufs };
}

/**
 * Write an unsigned 8-bit integer into a struct buffer at `offset`.
 *
 * @internal
 */
export function writeU8(buf: ArrayBuffer | ArrayBufferView, offset: number, value: number): void {
  if (buf instanceof Uint8Array) {
    buf[offset] = value;
  } else if (ArrayBuffer.isView(buf)) {
    if (offset >= 0 && offset < buf.byteLength) {
      cachedDataView(buf.buffer).setUint8(buf.byteOffset + offset, value);
    }
  } else if (offset >= 0 && offset < buf.byteLength) {
    cachedDataView(buf).setUint8(offset, value);
  }
}

/**
 * Write a little-endian unsigned 32-bit integer into a struct buffer.
 *
 * @internal
 */
export function writeU32(buf: ArrayBuffer | ArrayBufferView, offset: number, value: number): void {
  if (ArrayBuffer.isView(buf)) {
    if (offset < 0 || offset + 4 > buf.byteLength) {
      throw new RangeError('Offset is outside the bounds of the DataView');
    }
    cachedDataView(buf.buffer).setUint32(buf.byteOffset + offset, value, true);
  } else {
    cachedDataView(buf).setUint32(offset, value, true);
  }
}

/**
 * Write a little-endian unsigned 64-bit integer into a struct buffer.
 *
 * @internal
 */
export function writeU64(
  buf: ArrayBuffer | ArrayBufferView,
  offset: number,
  value: bigint | number,
): void {
  const big = BigInt(value);
  if (ArrayBuffer.isView(buf)) {
    if (offset < 0 || offset + 8 > buf.byteLength) {
      throw new RangeError('Offset is outside the bounds of the DataView');
    }
    cachedDataView(buf.buffer).setBigUint64(buf.byteOffset + offset, big, true);
  } else {
    cachedDataView(buf).setBigUint64(offset, big, true);
  }
}

/**
 * Write a little-endian signed 64-bit integer into a struct buffer.
 *
 * @internal
 */
export function writeI64(
  buf: ArrayBuffer | ArrayBufferView,
  offset: number,
  value: bigint | number,
): void {
  const big = BigInt(value);
  if (ArrayBuffer.isView(buf)) {
    if (offset < 0 || offset + 8 > buf.byteLength) {
      throw new RangeError('Offset is outside the bounds of the DataView');
    }
    cachedDataView(buf.buffer).setBigInt64(buf.byteOffset + offset, big, true);
  } else {
    cachedDataView(buf).setBigInt64(offset, big, true);
  }
}

/**
 * Read a little-endian unsigned 32-bit integer from a struct buffer.
 *
 * @internal
 */
export function readU32(buf: ArrayBuffer | ArrayBufferView, offset: number): number {
  if (ArrayBuffer.isView(buf)) {
    if (offset < 0 || offset + 4 > buf.byteLength) {
      throw new RangeError('Offset is outside the bounds of the DataView');
    }
    return cachedDataView(buf.buffer).getUint32(buf.byteOffset + offset, true);
  }
  return cachedDataView(buf).getUint32(offset, true);
}

/**
 * Read a little-endian unsigned 64-bit integer from a struct buffer.
 *
 * @internal
 */
export function readU64(buf: ArrayBuffer | ArrayBufferView, offset: number): bigint {
  if (ArrayBuffer.isView(buf)) {
    if (offset < 0 || offset + 8 > buf.byteLength) {
      throw new RangeError('Offset is outside the bounds of the DataView');
    }
    return cachedDataView(buf.buffer).getBigUint64(buf.byteOffset + offset, true);
  }
  return cachedDataView(buf).getBigUint64(offset, true);
}

/**
 * Read a little-endian signed 64-bit integer from a struct buffer.
 *
 * @internal
 */
export function readI64(buf: ArrayBuffer | ArrayBufferView, offset: number): bigint {
  if (ArrayBuffer.isView(buf)) {
    if (offset < 0 || offset + 8 > buf.byteLength) {
      throw new RangeError('Offset is outside the bounds of the DataView');
    }
    return cachedDataView(buf.buffer).getBigInt64(buf.byteOffset + offset, true);
  }
  return cachedDataView(buf).getBigInt64(offset, true);
}

/**
 * Read the 64-bit native address stored in an 8-byte pointer handle.
 *
 * Returns `0n` for `null`.
 *
 * @internal
 */
export function ptrAddress(ptr: ArrayBuffer | null): bigint {
  if (ptr === null) return 0n;
  return cachedDataView(ptr).getBigUint64(0, true);
}

/**
 * Write a boxed 8-byte native pointer handle into a struct buffer at `offset`.
 *
 * @internal
 */
export function writePtr(
  buf: ArrayBuffer | ArrayBufferView,
  offset: number,
  ptr: ArrayBuffer | null,
): void {
  writeU64(buf, offset, ptrAddress(ptr));
}

/**
 * Write a boxed 8-byte native pointer handle if `offset + 8` fits within `buf`.
 *
 * @internal
 */
export function writePtrIfPresent(
  buf: ArrayBuffer | ArrayBufferView,
  offset: number,
  ptr: ArrayBuffer | null,
): void {
  if (offset + 8 <= buf.byteLength) writePtr(buf, offset, ptr);
}

/**
 * Write a raw 64-bit native address into a struct buffer at `offset`.
 *
 * @internal
 */
export function writeAddress(
  buf: ArrayBuffer | ArrayBufferView,
  offset: number,
  address: bigint,
): void {
  writeU64(buf, offset, address);
}

/**
 * Write the backing memory address of a buffer/view (or an explicit `bigint`
 * address / `null` for `0n`) into a struct buffer at `offset`.
 *
 * @internal
 */
export function writeBufferPtr(
  buf: ArrayBuffer | ArrayBufferView,
  offset: number,
  target: ArrayBuffer | ArrayBufferView | bigint | null,
): void {
  const addr =
    target === null ? 0n : typeof target === 'bigint' ? target : (Pointer.addr(target) as bigint);
  writeU64(buf, offset, addr);
}

/**
 * Read a 64-bit pointer field from a struct buffer into an 8-byte pointer
 * handle, returning `null` when the stored address is zero.
 *
 * @internal
 */
export function ptrField(buf: ArrayBuffer | ArrayBufferView, offset: number): ArrayBuffer | null {
  const value = readU64(buf, offset);
  if (value === 0n) return null;
  const out = new ArrayBuffer(8);
  writeU64(out, 0, value);
  return out;
}

/**
 * Copy `len` bytes from a native pointer into an owned `Uint8Array`.
 *
 * Returns an empty `Uint8Array` when `ptr` is `null` or `len` is zero.
 *
 * @internal
 */
export function copyFromPtr(ptr: ArrayBuffer | null, len: number): Uint8Array {
  if (ptr === null || len <= 0) return new Uint8Array(0);
  return Pointer.copyFrom(ptr, len) as Uint8Array;
}

/**
 * Pack HTTP header name/value pairs into a contiguous `nghttp2_nv` /
 * `nghttp3_nv` array buffer.
 *
 * Both libnghttp2 and libnghttp3 share the same 40-byte `nv` struct layout
 * (`name`, `value`, `namelen`, `valuelen`, `flags`). Header names are
 * lowercased and UTF-8 encoded (with bounded caching); header bytes are
 * appended immediately after the struct array in one allocation so the caller
 * only needs to keep `buf` alive for the native call.
 *
 * @internal
 */
export function buildNvArray(
  headers: ReadonlyArray<readonly [string, string]>,
  flags = 0,
): NvArrayResult {
  const count = headers.length;
  if (count === 0) return { buf: new Uint8Array(0), nv: 0 };

  const names: Uint8Array[] = [];
  const values: Uint8Array[] = [];
  let totalData = 0;
  for (let i = 0; i < count; i++) {
    const [rawName, rawValue] = headers[i]!;
    const nb = encodeLowerHeaderName(rawName);
    const vb = encodeUtf8(rawValue);
    names.push(nb);
    values.push(vb);
    totalData += nb.byteLength + vb.byteLength;
  }

  const buf = new Uint8Array(count * NV_ENTRY_SIZE + totalData);
  const dv = new DataView(buf.buffer);
  const bufAddr = Pointer.addr(buf) as bigint;
  let dataOffset = count * NV_ENTRY_SIZE;
  for (let i = 0; i < count; i++) {
    const nb = names[i]!;
    const vb = values[i]!;
    const base = i * NV_ENTRY_SIZE;
    const nameAddr = bufAddr + BigInt(dataOffset);
    buf.set(nb, dataOffset);
    dataOffset += nb.byteLength;
    const valueAddr = bufAddr + BigInt(dataOffset);
    buf.set(vb, dataOffset);
    dataOffset += vb.byteLength;
    dv.setBigUint64(base + NV_NAME, nameAddr, true);
    dv.setBigUint64(base + NV_VALUE, valueAddr, true);
    dv.setBigUint64(base + NV_NAMELEN, BigInt(nb.byteLength), true);
    dv.setBigUint64(base + NV_VALUELEN, BigInt(vb.byteLength), true);
    buf[base + NV_FLAGS] = flags;
  }
  return { buf, nv: count };
}

/** Packed result returned by `NvArena.pack()`. Valid until the next `pack()` call. @internal */
export interface NvArenaPacked {
  /** Native pointer handle pointing to the start of the `nv` struct array. */
  ptr: ArrayBuffer;
  /** Backing struct buffer (keep reachable until native call returns). */
  buf: Uint8Array;
  /** Number of packed `nv` entries. */
  nv: number;
}

/**
 * Reusable arena for packing `nghttp2_nv` / `nghttp3_nv` header arrays.
 *
 * Pre-allocates and reuses a struct array buffer (`BigUint64Array` view) and a
 * contiguous string data buffer with cached native addresses. Both libnghttp2
 * and libnghttp3 copy `nv` contents synchronously inside `submit_*`, so one
 * `NvArena` per session eliminates per-header `Uint8Array`, `DataView`, and
 * `Pointer.of` churn on every request and response.
 *
 * @internal
 */
export class NvArena {
  #structBuf: Uint8Array;
  #structU64: BigUint64Array;
  #structPtr: ArrayBuffer;
  #entryCapacity: number;
  #dataBuf: Uint8Array;
  #dataAddr: bigint;

  constructor(initialEntries = 64, initialDataBytes = 4096) {
    this.#entryCapacity = Math.max(8, initialEntries);
    this.#structBuf = new Uint8Array(this.#entryCapacity * NV_ENTRY_SIZE);
    this.#structU64 = new BigUint64Array(this.#structBuf.buffer);
    this.#structPtr = Pointer.of(this.#structBuf) as ArrayBuffer;
    this.#dataBuf = new Uint8Array(Math.max(256, initialDataBytes));
    this.#dataAddr = Pointer.addr(this.#dataBuf) as bigint;
  }

  #ensureEntries(count: number): void {
    if (count <= this.#entryCapacity) return;
    let nextCap = this.#entryCapacity;
    while (nextCap < count) nextCap *= 2;
    this.#entryCapacity = nextCap;
    this.#structBuf = new Uint8Array(nextCap * NV_ENTRY_SIZE);
    this.#structU64 = new BigUint64Array(this.#structBuf.buffer);
    this.#structPtr = Pointer.of(this.#structBuf) as ArrayBuffer;
  }

  #ensureData(minBytes: number): void {
    if (minBytes <= this.#dataBuf.byteLength) return;
    let nextCap = this.#dataBuf.byteLength;
    while (nextCap < minBytes) nextCap *= 2;
    this.#dataBuf = new Uint8Array(nextCap);
    this.#dataAddr = Pointer.addr(this.#dataBuf) as bigint;
  }

  /**
   * Pack `headers` into the reusable buffers.
   *
   * Header names are lowercased per HTTP/2 and HTTP/3 rules; ASCII names and
   * values are written directly with zero intermediate allocations. The
   * returned pointer and buffer remain valid until the next `pack()` call on
   * this arena.
   */
  pack(headers: ReadonlyArray<readonly [string, string]>, flags = 0): NvArenaPacked {
    const count = headers.length;
    if (count === 0) {
      return { ptr: this.#structPtr, buf: this.#structBuf, nv: 0 };
    }
    this.#ensureEntries(count);

    // Conservative upper bound: each UTF-16 code unit encodes to at most 3 UTF-8 bytes.
    let maxBytes = 0;
    for (let i = 0; i < count; i++) {
      const pair = headers[i]!;
      maxBytes += (pair[0].length + pair[1].length) * 3;
    }
    this.#ensureData(maxBytes);

    const dataBuf = this.#dataBuf;
    const dataAddr = this.#dataAddr;
    const u64 = this.#structU64;
    const flagsBig = BigInt(flags);
    let dataOffset = 0;

    for (let i = 0; i < count; i++) {
      const pair = headers[i]!;
      const rawName = pair[0];
      const rawValue = pair[1];

      // Encode lowercase header name
      const nameStart = dataOffset;
      let ascii = true;
      for (let j = 0; j < rawName.length; j++) {
        let c = rawName.charCodeAt(j);
        if (c > 127) {
          ascii = false;
          break;
        }
        if (c >= 65 && c <= 90) c += 32;
        dataBuf[dataOffset++] = c;
      }
      if (!ascii) {
        dataOffset = nameStart;
        const nb = encodeLowerHeaderName(rawName);
        dataBuf.set(nb, dataOffset);
        dataOffset += nb.byteLength;
      }
      const nameLen = dataOffset - nameStart;

      // Encode header value
      const valStart = dataOffset;
      ascii = true;
      for (let j = 0; j < rawValue.length; j++) {
        const c = rawValue.charCodeAt(j);
        if (c > 127) {
          ascii = false;
          break;
        }
        dataBuf[dataOffset++] = c;
      }
      if (!ascii) {
        dataOffset = valStart;
        const vb = encodeUtf8(rawValue);
        dataBuf.set(vb, dataOffset);
        dataOffset += vb.byteLength;
      }
      const valLen = dataOffset - valStart;

      // NV_ENTRY_SIZE is 40 bytes = 5 × 64-bit words
      const w = i * 5;
      u64[w] = dataAddr + BigInt(nameStart);
      u64[w + 1] = dataAddr + BigInt(valStart);
      u64[w + 2] = BigInt(nameLen);
      u64[w + 3] = BigInt(valLen);
      u64[w + 4] = flagsBig;
    }

    return { ptr: this.#structPtr, buf: this.#structBuf, nv: count };
  }
}
