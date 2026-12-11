/**
 * fino:bytes/cursor — bounds-checked byte readers and writers for binary formats.
 *
 * Binary protocols and file formats keep needing the same handful of
 * primitives: read fixed-width integers and floats at a moving offset, append
 * them to a growable buffer, and code variable-length integers. This module
 * provides them once, so codecs such as Thrift, Protobuf, Parquet, the
 * Postgres wire protocol, and HTTP/3 compose one tested core instead of each
 * carrying a private cursor.
 *
 * - `ByteReader` is a forward cursor over a `Uint8Array` window. Every read
 *   checks bounds and advances; running past the end throws instead of
 *   returning garbage.
 * - `ByteWriter` appends to a buffer that doubles on demand and can patch
 *   earlier bytes, for length prefixes written after their payload.
 * - `BitReader` and `BitWriter` pack values of arbitrary bit width,
 *   least-significant bit first, on top of a reader or writer.
 *
 * ## Encodings
 *
 * Fixed-width methods follow `DataView`: `readUint32(littleEndian)` reads
 * big-endian unless `littleEndian` is `true`, and 64-bit values are `bigint`.
 * Variable-length integers come in three families:
 *
 * - **LEB128** (`VarUint`, `VarInt`): seven bits per byte, low group first,
 *   as used by Protobuf, Thrift compact, WebAssembly, DWARF, and Parquet.
 *   `VarUint` is unsigned; `VarInt` is signed two's-complement (SLEB128).
 *   Decoders accept at most ten bytes and reject values wider than 64 bits.
 * - **Zig-zag** (`ZigZag32`, `BigZigZag`): maps signed integers to unsigned
 *   ones (`0, -1, 1, -2` → `0, 1, 2, 3`) and stores them as `VarUint`.
 * - **QUIC** (`QuicVarint`, RFC 9000 §16): a two-bit length prefix selects 1,
 *   2, 4, or 8 big-endian bytes, for values up to 2^62 − 1. Writers choose the
 *   shortest form.
 *
 * Methods without `Big` return a `number`. `readVarUint32` returns the low 32
 * bits of any valid varint, which is how Protobuf and Thrift decode 32-bit
 * fields (including Protobuf's sign-extended negative `int32`). `readVarUint`,
 * `readVarInt`, and `readQuicVarint` return exact safe integers and throw when
 * a value does not fit; the `Big` variants return the full 64-bit `bigint`.
 * Number paths never allocate a `bigint`, which keeps hot decoders fast.
 *
 * ## Errors and ownership
 *
 * Failures throw `ByteCursorError`, a `RangeError` carrying the absolute
 * byte `offset` of the failing read. Codecs that need their own error type
 * subclass `ByteReader` and override its protected `error` method. Readers
 * alias their input: `readBytes` returns a view into it without copying.
 * `ByteWriter.bytes()` also returns a view, which later writes may invalidate;
 * copy it with `.slice()` when it must outlive the writer.
 *
 * Bit order is least-significant-bit first within each byte, the convention
 * of Parquet's RLE/bit-packing hybrid and DEFLATE. Formats that pack bits
 * most-significant first are out of scope.
 *
 * ## Example
 *
 * ```ts no_run
 * import { ByteReader, ByteWriter } from 'fino:bytes/cursor';
 *
 * const writer = new ByteWriter();
 * const lengthAt = writer.length;
 * writer.writeUint32(0); // placeholder for the payload length
 * writer.writeVarUint(300);
 * writer.writeZigZag32(-2);
 * writer.writeUtf8('hello');
 * writer.setUint32(lengthAt, writer.length - 4);
 *
 * const reader = new ByteReader(writer.bytes());
 * const length = reader.readUint32();
 * reader.readVarUint(); // 300
 * reader.readZigZag32(); // -2
 * reader.readUtf8(5); // 'hello'
 * console.assert(reader.done && length === 8);
 * ```
 */
import { decodeUtf8 } from 'internal:encoding';
import { TextEncoder } from '../globals/encoding.ts';

/**
 * A failed `ByteReader`, `ByteWriter`, or bit-cursor operation: truncated
 * input, an over-long or out-of-range variable-length integer, or a value a
 * writer cannot encode. `offset` is the absolute position in the reader's
 * input where decoding failed, or the writer's length when encoding failed.
 */
export class ByteCursorError extends RangeError {
  /** Absolute byte offset at which the operation failed. */
  readonly offset: number;

  constructor(message: string, offset: number) {
    super(`${message} at byte ${offset}`);
    this.name = 'ByteCursorError';
    this.offset = offset;
  }
}

const TWO_POW_32 = 0x100000000;

// Lets BitReader raise through a reader's error hook without exposing a
// public failure method on ByteReader.
const FAIL = Symbol('ByteReader.fail');

/**
 * Bounds-checked forward cursor over a window of a `Uint8Array`.
 *
 * The window is `bytes[start, end)`; positions reported by `position` and in
 * errors are indices into `bytes`, so nested readers over one buffer report
 * absolute offsets. The reader aliases its input and never copies except to
 * decode strings.
 *
 * ```ts no_run
 * import { ByteReader } from 'fino:bytes/cursor';
 *
 * const reader = new ByteReader(new Uint8Array([0x01, 0x00, 0xac, 0x02]));
 * reader.readUint16(true); // 1
 * reader.readVarUint(); // 300
 * reader.done; // true
 * ```
 */
export class ByteReader {
  #bytes: Uint8Array;
  #view: DataView;
  #pos: number;
  #end: number;

  /**
   * Read `bytes` from `start` (default `0`) up to but excluding `end`
   * (default `bytes.byteLength`). An invalid window throws through the
   * `error` hook (`ByteCursorError` by default); overrides run before the
   * subclass's own fields are initialized, so they must not rely on them.
   */
  constructor(bytes: Uint8Array, start = 0, end = bytes.byteLength) {
    if (!(bytes instanceof Uint8Array))
      throw new TypeError('ByteReader input must be a Uint8Array');
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end < start ||
      end > bytes.byteLength
    ) {
      throw this.error(
        `ByteReader window [${start}, ${end}) is outside the input of ${bytes.byteLength} byte(s)`,
        Number.isInteger(start) && start >= 0 ? start : 0,
      );
    }
    this.#bytes = bytes;
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.#pos = start;
    this.#end = end;
  }

  /**
   * Build the error thrown for a failure at `offset`. Subclasses override
   * this to raise a domain-specific error type; the returned error is
   * thrown, and an override may also throw directly.
   */
  protected error(message: string, offset: number): Error {
    return new ByteCursorError(message, offset);
  }

  #fail(message: string, offset: number): never {
    throw this.error(message, offset);
  }

  /** @internal Raise through the error hook on behalf of a BitReader. */
  [FAIL](message: string): never {
    this.#fail(message, this.#pos);
  }

  #need(n: number): number {
    const pos = this.#pos;
    if (n > this.#end - pos) {
      this.#fail(`unexpected end of input (need ${n} byte(s), have ${this.#end - pos})`, pos);
    }
    this.#pos = pos + n;
    return pos;
  }

  /** The bytes this reader was constructed over (the whole array, not just the window). */
  get buffer(): Uint8Array {
    return this.#bytes;
  }

  /** Current absolute position in `buffer`. */
  get position(): number {
    return this.#pos;
  }

  /** Absolute end of the readable window. */
  get end(): number {
    return this.#end;
  }

  /** Unread bytes between the cursor and the end of the window. */
  get remaining(): number {
    return this.#end - this.#pos;
  }

  /** Whether the cursor has reached the end of the window. */
  get done(): boolean {
    return this.#pos >= this.#end;
  }

  /**
   * Move the cursor to absolute `position`, which must lie within the
   * reader's window. Throws through the `error` hook otherwise.
   */
  seek(position: number): void {
    if (!Number.isInteger(position) || position < 0 || position > this.#end) {
      this.#fail(`cannot seek to ${position}`, this.#pos);
    }
    this.#pos = position;
  }

  /** Advance the cursor by `n` bytes without reading them. */
  skip(n: number): void {
    if (!Number.isInteger(n) || n < 0) this.#fail(`invalid byte count ${n}`, this.#pos);
    this.#need(n);
  }

  /** Return the next byte without consuming it, or `-1` at the end of the window. */
  peekUint8(): number {
    return this.#pos < this.#end ? this.#bytes[this.#pos]! : -1;
  }

  /** Read one unsigned byte. */
  readUint8(): number {
    return this.#bytes[this.#need(1)]!;
  }

  /** Read one signed byte. */
  readInt8(): number {
    return (this.#bytes[this.#need(1)]! << 24) >> 24;
  }

  /** Read an unsigned 16-bit integer, big-endian unless `littleEndian`. */
  readUint16(littleEndian = false): number {
    return this.#view.getUint16(this.#need(2), littleEndian);
  }

  /** Read a signed 16-bit integer, big-endian unless `littleEndian`. */
  readInt16(littleEndian = false): number {
    return this.#view.getInt16(this.#need(2), littleEndian);
  }

  /** Read an unsigned 32-bit integer, big-endian unless `littleEndian`. */
  readUint32(littleEndian = false): number {
    return this.#view.getUint32(this.#need(4), littleEndian);
  }

  /** Read a signed 32-bit integer, big-endian unless `littleEndian`. */
  readInt32(littleEndian = false): number {
    return this.#view.getInt32(this.#need(4), littleEndian);
  }

  /** Read an unsigned 64-bit integer as a `bigint`, big-endian unless `littleEndian`. */
  readBigUint64(littleEndian = false): bigint {
    return this.#view.getBigUint64(this.#need(8), littleEndian);
  }

  /** Read a signed 64-bit integer as a `bigint`, big-endian unless `littleEndian`. */
  readBigInt64(littleEndian = false): bigint {
    return this.#view.getBigInt64(this.#need(8), littleEndian);
  }

  /** Read an IEEE-754 single, big-endian unless `littleEndian`. */
  readFloat32(littleEndian = false): number {
    return this.#view.getFloat32(this.#need(4), littleEndian);
  }

  /** Read an IEEE-754 double, big-endian unless `littleEndian`. */
  readFloat64(littleEndian = false): number {
    return this.#view.getFloat64(this.#need(8), littleEndian);
  }

  /**
   * Read `n` bytes as a view aliasing the input (no copy). The view changes
   * if the input does; `.slice()` it to keep an independent copy. A negative
   * or non-integer `n` throws.
   */
  readBytes(n: number): Uint8Array {
    if (!Number.isInteger(n) || n < 0) this.#fail(`invalid byte count ${n}`, this.#pos);
    const pos = this.#need(n);
    return this.#bytes.subarray(pos, pos + n);
  }

  /**
   * Read `n` bytes and decode them as UTF-8. `n` counts bytes, not
   * characters. Malformed sequences decode to U+FFFD unless `fatal` is
   * `true`, which throws `TypeError` instead.
   */
  readUtf8(n: number, fatal = false): string {
    return decodeUtf8(this.readBytes(n), fatal, false);
  }

  /**
   * Read a NUL-terminated UTF-8 string and consume its terminator. Throws if
   * the window ends before a `0x00` byte.
   */
  readCString(fatal = false): string {
    const start = this.#pos;
    const terminator = this.#bytes.indexOf(0, start);
    if (terminator < 0 || terminator >= this.#end) this.#fail('unterminated string', start);
    this.#pos = terminator + 1;
    return decodeUtf8(this.#bytes.subarray(start, terminator), fatal, false);
  }

  #byte(start: number): number {
    if (this.#pos >= this.#end) this.#fail('truncated varint', start);
    return this.#bytes[this.#pos++]!;
  }

  // Consume the continuation bytes of a varint whose first `consumed` bytes
  // were already read, validating the 64-bit limit.
  #finishVarint(start: number, consumed: number, last: number): void {
    while (last >= 0x80) {
      if (consumed === 10) this.#fail('varint exceeds 10 bytes', start);
      last = this.#byte(start);
      consumed++;
      if (consumed === 10 && last > 1) this.#fail('varint exceeds 64 bits', start);
    }
  }

  /**
   * Read an unsigned LEB128 varint and return its low 32 bits as an unsigned
   * number. The whole varint (up to ten bytes, at most 64 significant bits)
   * is validated and consumed; higher bits are discarded.
   */
  readVarUint32(): number {
    const start = this.#pos;
    let byte = this.#byte(start);
    let value = byte & 0x7f;
    if (byte < 0x80) return value;
    byte = this.#byte(start);
    value |= (byte & 0x7f) << 7;
    if (byte < 0x80) return value;
    byte = this.#byte(start);
    value |= (byte & 0x7f) << 14;
    if (byte < 0x80) return value;
    byte = this.#byte(start);
    value |= (byte & 0x7f) << 21;
    if (byte < 0x80) return value;
    byte = this.#byte(start);
    value |= byte << 28;
    this.#finishVarint(start, 5, byte);
    return value >>> 0;
  }

  /**
   * Read an unsigned LEB128 varint as an exact number. Throws
   * `ByteCursorError` when the value exceeds `Number.MAX_SAFE_INTEGER`, the
   * encoding is longer than ten bytes or wider than 64 bits, or the input
   * ends mid-varint.
   */
  readVarUint(): number {
    const start = this.#pos;
    let value = 0;
    let scale = 1;
    for (let consumed = 1; ; consumed++) {
      const byte = this.#byte(start);
      if (consumed === 10 && byte > 1) this.#fail('varint exceeds 64 bits', start);
      value += (byte & 0x7f) * scale;
      if (byte < 0x80) break;
      if (consumed === 10) this.#fail('varint exceeds 10 bytes', start);
      scale *= 128;
    }
    if (value > Number.MAX_SAFE_INTEGER) this.#fail('varint exceeds MAX_SAFE_INTEGER', start);
    return value;
  }

  /** Read an unsigned LEB128 varint as a full 64-bit `bigint`. */
  readBigVarUint(): bigint {
    const start = this.#pos;
    let low = 0;
    let byte = 0;
    for (let shift = 0; shift < 28; shift += 7) {
      byte = this.#byte(start);
      low |= (byte & 0x7f) << shift;
      if (byte < 0x80) return BigInt(low);
    }
    byte = this.#byte(start);
    low |= (byte & 0x7f) << 28;
    let high = (byte & 0x7f) >>> 4;
    if (byte >= 0x80) {
      for (let shift = 3; ; shift += 7) {
        byte = this.#byte(start);
        if (shift === 31) {
          if (byte > 1) this.#fail('varint exceeds 64 bits', start);
          high |= byte << 31;
          break;
        }
        high |= (byte & 0x7f) << shift;
        if (byte < 0x80) break;
      }
    }
    return (BigInt(high >>> 0) << 32n) | BigInt(low >>> 0);
  }

  /**
   * Read a signed LEB128 (SLEB128) varint as an exact number. Throws when
   * the value is outside the safe-integer range or the encoding is invalid.
   */
  readVarInt(): number {
    const start = this.#pos;
    let value = 0;
    let scale = 1;
    for (let consumed = 1; consumed <= 7; consumed++) {
      const byte = this.#byte(start);
      value += (byte & 0x7f) * scale;
      scale *= 128;
      if (byte < 0x80) return byte & 0x40 ? value - scale : value;
    }
    this.#pos = start;
    const big = this.readBigVarInt();
    if (big > BigInt(Number.MAX_SAFE_INTEGER) || big < BigInt(Number.MIN_SAFE_INTEGER)) {
      this.#fail('varint is outside the safe integer range', start);
    }
    return Number(big);
  }

  /** Read a signed LEB128 (SLEB128) varint as a signed 64-bit `bigint`. */
  readBigVarInt(): bigint {
    const start = this.#pos;
    let value = 0n;
    let shift = 0n;
    for (let consumed = 1; ; consumed++) {
      const byte = this.#byte(start);
      value |= BigInt(byte & 0x7f) << shift;
      shift += 7n;
      if (byte < 0x80) {
        if (consumed === 10 && byte !== 0 && byte !== 0x7f) {
          this.#fail('varint exceeds 64 bits', start);
        }
        if (byte & 0x40) value -= 1n << shift;
        return BigInt.asIntN(64, value);
      }
      if (consumed === 10) this.#fail('varint exceeds 10 bytes', start);
    }
  }

  /** Read a zig-zag varint and decode it to a signed 32-bit number. */
  readZigZag32(): number {
    const value = this.readVarUint32();
    return (value >>> 1) ^ -(value & 1);
  }

  /** Read a zig-zag varint and decode it to a signed 64-bit `bigint`. */
  readBigZigZag(): bigint {
    const value = this.readBigVarUint();
    return (value >> 1n) ^ -(value & 1n);
  }

  /**
   * Read a QUIC variable-length integer (RFC 9000 §16) as an exact number.
   * Eight-byte values above `Number.MAX_SAFE_INTEGER` throw; use
   * `readBigQuicVarint` when they are legal.
   */
  readQuicVarint(): number {
    const start = this.#pos;
    if (start >= this.#end) this.#fail('truncated QUIC varint', start);
    const bytes = this.#bytes;
    const first = bytes[start]!;
    const length = 1 << (first >>> 6);
    if (length > this.#end - start) this.#fail('truncated QUIC varint', start);
    this.#pos = start + length;
    if (length === 1) return first & 0x3f;
    if (length === 2) return ((first & 0x3f) << 8) | bytes[start + 1]!;
    const view = this.#view;
    if (length === 4) return view.getUint32(start) & 0x3fffffff;
    const high = view.getUint32(start) & 0x3fffffff;
    if (high > 0x1fffff) this.#fail('QUIC varint exceeds MAX_SAFE_INTEGER', start);
    return high * TWO_POW_32 + view.getUint32(start + 4);
  }

  /** Read a QUIC variable-length integer as a `bigint` (up to 2^62 − 1). */
  readBigQuicVarint(): bigint {
    const start = this.#pos;
    if (start < this.#end && this.#bytes[start]! >>> 6 === 3) {
      this.#need(8);
      return this.#view.getBigUint64(start) & 0x3fffffffffffffffn;
    }
    return BigInt(this.readQuicVarint());
  }
}

const utf8Encoder = new TextEncoder();
const MAX_QUIC_VARINT = (1n << 62n) - 1n;

function writerFail(message: string, offset: number): never {
  throw new ByteCursorError(message, offset);
}

/**
 * Growable append-only byte buffer with in-place patching.
 *
 * Writes append at `length`; the backing store doubles when it runs out.
 * `set*` methods overwrite bytes already written, which is how a format
 * fills in a length prefix once the payload size is known. Integer write
 * methods accept any number and store its low bits, as `DataView` does.
 *
 * ```ts no_run
 * import { ByteWriter } from 'fino:bytes/cursor';
 *
 * const writer = new ByteWriter(64);
 * writer.writeUint8(1);
 * writer.writeBigUint64(42n, true);
 * const frame = writer.bytes().slice();
 * ```
 */
export class ByteWriter {
  #buf: Uint8Array;
  #view: DataView;
  #len = 0;

  /**
   * Create an empty writer with `initialCapacity` bytes of backing storage
   * (default 256, minimum 16). The buffer grows automatically.
   */
  constructor(initialCapacity = 256) {
    if (!Number.isSafeInteger(initialCapacity) || initialCapacity < 0) {
      writerFail(`ByteWriter capacity ${initialCapacity} must be a non-negative safe integer`, 0);
    }
    this.#buf = new Uint8Array(Math.max(16, initialCapacity));
    this.#view = new DataView(this.#buf.buffer);
  }

  /** Number of bytes written so far. */
  get length(): number {
    return this.#len;
  }

  /** Ensure at least `n` more bytes fit without another allocation. */
  reserve(n: number): void {
    if (this.#len + n <= this.#buf.length) return;
    let size = this.#buf.length;
    while (size < this.#len + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.#buf.subarray(0, this.#len));
    this.#buf = next;
    this.#view = new DataView(next.buffer);
  }

  #claim(n: number): number {
    if (this.#len + n > this.#buf.length) this.reserve(n);
    const at = this.#len;
    this.#len = at + n;
    return at;
  }

  #patch(offset: number, n: number): void {
    if (!Number.isInteger(offset) || offset < 0 || offset + n > this.#len) {
      writerFail(`cannot patch ${n} byte(s) at ${offset}`, this.#len);
    }
  }

  /**
   * Return the written bytes as a view of the internal buffer (no copy).
   * Later writes may reallocate or overwrite it; `.slice()` it to keep it.
   */
  bytes(): Uint8Array {
    return this.#buf.subarray(0, this.#len);
  }

  /** Forget all written bytes, keeping the allocated capacity. */
  reset(): void {
    this.#len = 0;
  }

  /** Append one byte (low 8 bits of `value`). */
  writeUint8(value: number): void {
    const at = this.#claim(1);
    this.#buf[at] = value;
  }

  /** Append one signed byte. */
  writeInt8(value: number): void {
    this.writeUint8(value);
  }

  /** Append a 16-bit integer, big-endian unless `littleEndian`. */
  writeUint16(value: number, littleEndian = false): void {
    const at = this.#claim(2);
    this.#view.setUint16(at, value, littleEndian);
  }

  /** Append a signed 16-bit integer, big-endian unless `littleEndian`. */
  writeInt16(value: number, littleEndian = false): void {
    const at = this.#claim(2);
    this.#view.setInt16(at, value, littleEndian);
  }

  /** Append a 32-bit integer, big-endian unless `littleEndian`. */
  writeUint32(value: number, littleEndian = false): void {
    const at = this.#claim(4);
    this.#view.setUint32(at, value, littleEndian);
  }

  /** Append a signed 32-bit integer, big-endian unless `littleEndian`. */
  writeInt32(value: number, littleEndian = false): void {
    const at = this.#claim(4);
    this.#view.setInt32(at, value, littleEndian);
  }

  /** Append a 64-bit integer from a `bigint` (low 64 bits), big-endian unless `littleEndian`. */
  writeBigUint64(value: bigint, littleEndian = false): void {
    const at = this.#claim(8);
    this.#view.setBigUint64(at, BigInt.asUintN(64, value), littleEndian);
  }

  /** Append a signed 64-bit integer from a `bigint`, big-endian unless `littleEndian`. */
  writeBigInt64(value: bigint, littleEndian = false): void {
    const at = this.#claim(8);
    this.#view.setBigInt64(at, BigInt.asIntN(64, value), littleEndian);
  }

  /** Append an IEEE-754 single, big-endian unless `littleEndian`. */
  writeFloat32(value: number, littleEndian = false): void {
    const at = this.#claim(4);
    this.#view.setFloat32(at, value, littleEndian);
  }

  /** Append an IEEE-754 double, big-endian unless `littleEndian`. */
  writeFloat64(value: number, littleEndian = false): void {
    const at = this.#claim(8);
    this.#view.setFloat64(at, value, littleEndian);
  }

  /** Append a copy of `bytes`. */
  writeBytes(bytes: Uint8Array): void {
    const at = this.#claim(bytes.byteLength);
    this.#buf.set(bytes, at);
  }

  /** Append `text` as UTF-8 without a length prefix and return the number of bytes written. */
  writeUtf8(text: string): number {
    this.reserve(text.length * 3);
    const { written } = utf8Encoder.encodeInto(text, this.#buf.subarray(this.#len));
    this.#len += written;
    return written;
  }

  /** Overwrite the byte at `offset`, which must already have been written. */
  setUint8(offset: number, value: number): void {
    this.#patch(offset, 1);
    this.#buf[offset] = value;
  }

  /** Overwrite a 16-bit integer at `offset`, big-endian unless `littleEndian`. */
  setUint16(offset: number, value: number, littleEndian = false): void {
    this.#patch(offset, 2);
    this.#view.setUint16(offset, value, littleEndian);
  }

  /** Overwrite a 32-bit integer at `offset`, big-endian unless `littleEndian`. */
  setUint32(offset: number, value: number, littleEndian = false): void {
    this.#patch(offset, 4);
    this.#view.setUint32(offset, value, littleEndian);
  }

  /**
   * Append an unsigned LEB128 varint. Numbers must be non-negative safe
   * integers; `bigint` values must fit in 64 bits. Other values throw
   * `ByteCursorError`.
   */
  writeVarUint(value: number | bigint): void {
    if (typeof value === 'bigint') {
      if (value < 0n || value > 0xffffffffffffffffn) {
        writerFail(`varint ${value} is outside the unsigned 64-bit range`, this.#len);
      }
      if (value <= 0xffffffffn) {
        this.#writeVarUint32(Number(value));
        return;
      }
      this.reserve(10);
      const buf = this.#buf;
      let pos = this.#len;
      while (value >= 0x80n) {
        buf[pos++] = Number(value & 0x7fn) | 0x80;
        value >>= 7n;
      }
      buf[pos++] = Number(value);
      this.#len = pos;
      return;
    }
    if (!Number.isSafeInteger(value) || value < 0) {
      writerFail(`varint ${value} must be a non-negative safe integer`, this.#len);
    }
    if (value <= 0xffffffff) {
      this.#writeVarUint32(value);
      return;
    }
    this.reserve(10);
    const buf = this.#buf;
    let pos = this.#len;
    while (value >= 0x80) {
      buf[pos++] = (value % 0x80) | 0x80;
      value = Math.floor(value / 0x80);
    }
    buf[pos++] = value;
    this.#len = pos;
  }

  #writeVarUint32(value: number): void {
    const at = this.#claim(varUintLength(value));
    const buf = this.#buf;
    let i = at;
    while (value >= 0x80) {
      buf[i++] = (value & 0x7f) | 0x80;
      value >>>= 7;
    }
    buf[i] = value;
  }

  /**
   * Append a signed LEB128 (SLEB128) varint. Numbers must be safe integers;
   * `bigint` values must fit in a signed 64-bit integer.
   */
  writeVarInt(value: number | bigint): void {
    if (typeof value === 'number') {
      if (!Number.isSafeInteger(value)) {
        writerFail(`varint ${value} must be a safe integer`, this.#len);
      }
      if (value >= -0x80000000 && value <= 0x7fffffff) {
        this.#writeVarInt32(value);
        return;
      }
      value = BigInt(value);
    }
    if (value < -0x8000000000000000n || value > 0x7fffffffffffffffn) {
      writerFail(`varint ${value} is outside the signed 64-bit range`, this.#len);
    }
    this.reserve(10);
    const buf = this.#buf;
    let pos = this.#len;
    for (;;) {
      const byte = Number(value & 0x7fn);
      value >>= 7n;
      if ((value === 0n && (byte & 0x40) === 0) || (value === -1n && (byte & 0x40) !== 0)) {
        buf[pos++] = byte;
        this.#len = pos;
        return;
      }
      buf[pos++] = byte | 0x80;
    }
  }

  #writeVarInt32(value: number): void {
    this.reserve(10);
    const buf = this.#buf;
    let pos = this.#len;
    let byte = value & 0x7f;
    value >>= 7;
    while (!((value === 0 && (byte & 0x40) === 0) || (value === -1 && (byte & 0x40) !== 0))) {
      buf[pos++] = byte | 0x80;
      byte = value & 0x7f;
      value >>= 7;
    }
    buf[pos++] = byte;
    this.#len = pos;
  }

  /** Zig-zag-encode a signed 32-bit `value` and append it as a varint. */
  writeZigZag32(value: number): void {
    this.#writeVarUint32(((value << 1) ^ (value >> 31)) >>> 0);
  }

  /** Zig-zag-encode a signed 64-bit `bigint` and append it as a varint. */
  writeBigZigZag(value: bigint): void {
    this.writeVarUint(BigInt.asUintN(64, (value << 1n) ^ (value >> 63n)));
  }

  /**
   * Append a QUIC variable-length integer in its shortest form. Values must
   * be non-negative and at most 2^62 − 1; numbers must also be safe integers.
   */
  writeQuicVarint(value: number | bigint): void {
    if (typeof value === 'bigint') {
      if (value < 0n || value > MAX_QUIC_VARINT) {
        writerFail('QUIC varint value must be between 0 and 2^62 - 1', this.#len);
      }
      if (value >= 0x40000000n) {
        const at = this.#claim(8);
        this.#view.setBigUint64(at, value | 0xc000000000000000n);
        return;
      }
      value = Number(value);
    } else if (!Number.isSafeInteger(value) || value < 0) {
      writerFail('QUIC varint value must be a non-negative safe integer', this.#len);
    }
    if (value < 0x40) this.writeUint8(value);
    else if (value < 0x4000) {
      const at = this.#claim(2);
      this.#view.setUint16(at, value | 0x4000);
    } else if (value < 0x40000000) {
      const at = this.#claim(4);
      this.#view.setUint32(at, (value | 0x80000000) >>> 0);
    } else {
      const at = this.#claim(8);
      this.#view.setUint32(at, (Math.floor(value / TWO_POW_32) | 0xc0000000) >>> 0);
      this.#view.setUint32(at + 4, value >>> 0);
    }
  }
}

/**
 * Number of bytes `ByteWriter.writeVarUint` uses for `value`. Accepts a
 * non-negative safe integer or a `bigint` in the unsigned 64-bit range.
 */
export function varUintLength(value: number | bigint): number {
  if (typeof value === 'number') {
    if (value < 0x80) return 1;
    if (value < 0x4000) return 2;
    if (value < 0x200000) return 3;
    if (value < 0x10000000) return 4;
    let length = 5;
    for (let limit = 2 ** 35; value >= limit; limit *= 128) length++;
    return length;
  }
  let length = 1;
  while (value >= 0x80n) {
    value >>= 7n;
    length++;
  }
  return length;
}

/**
 * Number of bytes `ByteWriter.writeQuicVarint` uses for `value`: 1, 2, 4, or
 * 8. Values above 2^62 − 1 throw `RangeError`.
 */
export function quicVarintLength(value: number | bigint): 1 | 2 | 4 | 8 {
  const v = typeof value === 'bigint' ? value : BigInt(value);
  if (v < 0n || v > MAX_QUIC_VARINT) {
    throw new RangeError('QUIC varint value must be between 0 and 2^62 - 1');
  }
  if (v < 0x40n) return 1;
  if (v < 0x4000n) return 2;
  if (v < 0x40000000n) return 4;
  return 8;
}

function validWidth(width: number, max: number): boolean {
  return Number.isInteger(width) && width >= 0 && width <= max;
}

function widthMessage(width: number, max: number): string {
  return `bit width ${width} must be an integer from 0 to ${max}`;
}

/**
 * Reads values of arbitrary bit width from a `ByteReader`, least-significant
 * bit first.
 *
 * Bytes are pulled from the underlying reader only when needed, so the byte
 * cursor sits just past the last partially consumed byte. Call `align()`
 * before switching back to byte-oriented reads. Truncation throws the
 * reader's error.
 */
export class BitReader {
  #reader: ByteReader;
  #current = 0;
  #bits = 0;

  /** Read bits from `reader`, starting at its current byte. */
  constructor(reader: ByteReader) {
    this.#reader = reader;
  }

  /** Read an unsigned value of `width` bits (0–32). */
  read(width: number): number {
    if (!validWidth(width, 32)) this.#reader[FAIL](widthMessage(width, 32));
    let value = 0;
    let got = 0;
    let current = this.#current;
    let bits = this.#bits;
    while (got < width) {
      if (bits === 0) {
        current = this.#reader.readUint8();
        bits = 8;
      }
      const take = bits < width - got ? bits : width - got;
      value |= (current & ((1 << take) - 1)) << got;
      current >>>= take;
      bits -= take;
      got += take;
    }
    this.#current = current;
    this.#bits = bits;
    return value >>> 0;
  }

  /** Read an unsigned value of `width` bits (0–64) as a `bigint`. */
  readBig(width: number): bigint {
    if (!validWidth(width, 64)) this.#reader[FAIL](widthMessage(width, 64));
    if (width <= 32) return BigInt(this.read(width));
    const low = this.read(32);
    return (BigInt(this.read(width - 32)) << 32n) | BigInt(low);
  }

  /** Discard the unread bits of the current byte. */
  align(): void {
    this.#current = 0;
    this.#bits = 0;
  }
}

/**
 * Packs values of arbitrary bit width into a `ByteWriter`, least-significant
 * bit first. Complete bytes are written as soon as they fill; call `flush()`
 * to emit a final partial byte padded with zero bits.
 */
export class BitWriter {
  #writer: ByteWriter;
  #current = 0;
  #bits = 0;

  /** Write bits to `writer`. */
  constructor(writer: ByteWriter) {
    this.#writer = writer;
  }

  /** Append the low `width` bits (0–32) of `value`. */
  write(value: number, width: number): void {
    if (!validWidth(width, 32)) writerFail(widthMessage(width, 32), this.#writer.length);
    let current = this.#current;
    let bits = this.#bits;
    let remaining = width;
    let v = value >>> 0;
    while (remaining > 0) {
      const take = 8 - bits < remaining ? 8 - bits : remaining;
      current |= (v & ((1 << take) - 1)) << bits;
      v >>>= take;
      bits += take;
      remaining -= take;
      if (bits === 8) {
        this.#writer.writeUint8(current);
        current = 0;
        bits = 0;
      }
    }
    this.#current = current;
    this.#bits = bits;
  }

  /** Append the low `width` bits (0–64) of a `bigint`. */
  writeBig(value: bigint, width: number): void {
    if (!validWidth(width, 64)) writerFail(widthMessage(width, 64), this.#writer.length);
    if (width <= 32) {
      this.write(Number(BigInt.asUintN(32, value)), width);
      return;
    }
    this.write(Number(value & 0xffffffffn), 32);
    this.write(Number(BigInt.asUintN(width - 32, value >> 32n)), width - 32);
  }

  /** Emit any buffered bits as a final byte, zero-padded. */
  flush(): void {
    if (this.#bits === 0) return;
    this.#writer.writeUint8(this.#current);
    this.#current = 0;
    this.#bits = 0;
  }
}
