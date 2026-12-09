/**
 * internal:format/gguf/container — the GGUF header, validated as hostile input.
 *
 * A GGUF file is a header and a data section. The header holds a magic
 * number, a version, a list of typed metadata entries, and a directory of
 * tensors, each with a name, dimensions, a ggml type, and an offset into the
 * data section. The data section starts at the first multiple of the
 * file's alignment after the header. This module parses and writes those
 * bytes. It touches no file and creates no tensor; `fino:format/gguf`
 * composes it with random-access reads.
 *
 * Parsing follows ggml's `gguf.c` reader, including its refusals, and checks
 * everything a hostile file could get wrong before allocating anything from
 * what it claims:
 *
 * - the magic is `GGUF`, the version is 2 or 3 (version 1 used 32-bit counts
 *   and is refused, as ggml refuses it), and a version that reads as
 *   byte-swapped names a big-endian file, which is refused by name;
 * - every count, string length, and array length must fit in the bytes the
 *   file has left, so a small file cannot claim a large allocation;
 * - metadata keys are unique, valid UTF-8, and non-empty; value types are
 *   ggml's thirteen, and arrays of arrays are refused, as ggml refuses them;
 * - `general.alignment`, when present, is a `u32` power of two;
 * - tensor names are unique, valid UTF-8, and at most 63 bytes (`GGML_MAX_NAME`
 *   less its terminator); a tensor has 1 to 4 dimensions (`GGML_MAX_DIMS`), each
 *   a non-negative safe integer whose product is safe; its type is one ggml
 *   defines; and its first dimension is a whole number of that type's blocks;
 * - each tensor's offset is exactly where the previous tensor's padded data
 *   ends, as `gguf.c` requires. So tensors appear in file order, aligned, with
 *   no overlap or gap, and the ranges cannot alias.
 *
 * A header may need more bytes than a caller first read. `parseGgufHeader`
 * then throws {@link GgufShortRead} with the length it needs so far, and the
 * caller reads more and parses again.
 *
 * String values are decoded as UTF-8 with replacement. Some vocabularies hold
 * byte sequences that are not valid UTF-8 on their own, so refusing them would
 * refuse real models. Keys and tensor names must be valid.
 *
 * @internal
 */
import { ByteReader, ByteWriter } from 'fino:bytes/cursor';
import { ggmlByteLength, ggmlType, type GgmlTypeInfo } from 'internal:format/gguf/quants';

/** `GGUF` read as a little-endian `u32`. */
export const GGUF_MAGIC = 0x46554747;
/** The version this module writes. */
export const GGUF_VERSION = 3;
/** The alignment of the data section and of each tensor when no `general.alignment` is set. */
export const GGUF_DEFAULT_ALIGNMENT = 32;
/** `GGML_MAX_DIMS`. */
export const GGUF_MAX_DIMS = 4;
/** `GGML_MAX_NAME` less the C string terminator. */
export const GGUF_MAX_NAME_BYTES = 63;

/** A metadata value's type, by GGUF's name for it. */
export type GgufScalarType =
  | 'u8'
  | 'i8'
  | 'u16'
  | 'i16'
  | 'u32'
  | 'i32'
  | 'f32'
  | 'bool'
  | 'string'
  | 'u64'
  | 'i64'
  | 'f64';

/** A metadata value's type: a scalar type, or `array` of one. */
export type GgufValueType = GgufScalarType | 'array';

/** The values of a metadata array, by element type. */
export type GgufArrayValue =
  | Uint8Array
  | Int8Array
  | Uint16Array
  | Int16Array
  | Uint32Array
  | Int32Array
  | Float32Array
  | Float64Array
  | BigUint64Array
  | BigInt64Array
  | readonly boolean[]
  | readonly string[];

/** A metadata value: `u64` and `i64` scalars are `bigint`, arrays are {@link GgufArrayValue}. */
export type GgufValue = number | bigint | boolean | string | GgufArrayValue;

/** One metadata entry with its declared type. */
export interface GgufEntry {
  readonly key: string;
  readonly type: GgufValueType;
  /** The element type when `type` is `'array'`. */
  readonly itemType?: GgufScalarType;
  readonly value: GgufValue;
}

/** One tensor in the directory. */
export interface GgufTensorInfo {
  readonly name: string;
  /** Dimensions in ggml's order: `dims[0]` varies fastest. */
  readonly dims: readonly number[];
  /** Dimensions in row-major order, slowest first: `dims` reversed. */
  readonly shape: readonly number[];
  /** The ggml storage type. */
  readonly type: GgmlTypeInfo;
  /** The number of elements. */
  readonly elements: number;
  /** The bytes the tensor's blocks occupy. */
  readonly byteLength: number;
  /** Where the tensor starts, relative to the data section. */
  readonly dataOffset: number;
}

/** A parsed header. */
export interface GgufHeader {
  readonly version: number;
  readonly alignment: number;
  readonly entries: readonly GgufEntry[];
  readonly tensors: readonly GgufTensorInfo[];
  /** Where the data section starts in the file. */
  readonly dataStart: number;
  /** The data section's length including every tensor's alignment padding. */
  readonly dataLength: number;
}

/** A GGUF file the reader refuses. */
export class GgufError extends Error {
  /** The byte offset where the problem was found, when there is one. */
  readonly offset: number | null;
  constructor(message: string, offset: number | null = null) {
    super(offset === null ? message : `${message} (at byte ${offset})`);
    this.name = 'GgufError';
    this.offset = offset;
  }
}

/** The header continues past the bytes given; read at least `needed` bytes and parse again. */
export class GgufShortRead extends Error {
  readonly needed: number;
  constructor(needed: number) {
    super(`GGUF header continues past the bytes read; need at least ${needed}`);
    this.name = 'GgufShortRead';
    this.needed = needed;
  }
}

const SCALAR_TYPES: readonly (GgufScalarType | 'array')[] = [
  'u8',
  'i8',
  'u16',
  'i16',
  'u32',
  'i32',
  'f32',
  'bool',
  'string',
  'array',
  'u64',
  'i64',
  'f64',
];

const SCALAR_SIZE: Readonly<Record<Exclude<GgufScalarType, 'string'>, number>> = {
  u8: 1,
  i8: 1,
  u16: 2,
  i16: 2,
  u32: 4,
  i32: 4,
  f32: 4,
  bool: 1,
  u64: 8,
  i64: 8,
  f64: 8,
};

const UTF8 = new TextDecoder('utf-8', { fatal: true });
const UTF8_LOSSY = new TextDecoder('utf-8');

class HeaderReader extends ByteReader {
  readonly fileSize: number;
  constructor(bytes: Uint8Array, fileSize: number) {
    super(bytes);
    this.fileSize = fileSize;
  }

  protected override error(message: string, offset: number): Error {
    // Running out of the bytes read is not running out of the file.
    return this.end < this.fileSize
      ? new GgufShortRead(Math.min(this.fileSize, Math.max(offset + 1, this.end * 2)))
      : new GgufError(`truncated GGUF header: ${message}`, offset);
  }

  /** Fail unless `n` more bytes exist in the file (not just in what was read). */
  claim(n: number, what: string): void {
    if (n > this.fileSize - this.position) {
      throw new GgufError(
        `${what} claims ${n} bytes but the file has ${this.fileSize - this.position} left`,
        this.position,
      );
    }
  }

  u64(what: string): number {
    const at = this.position;
    const value = this.readBigUint64(true);
    if (value > BigInt(Number.MAX_SAFE_INTEGER))
      throw new GgufError(`${what} ${value} is too large`, at);
    return Number(value);
  }

  string(what: string, fatal: boolean): string {
    const at = this.position;
    const length = this.u64(`${what} length`);
    this.claim(length, what);
    const bytes = this.readBytes(length);
    if (!fatal) return UTF8_LOSSY.decode(bytes);
    try {
      return UTF8.decode(bytes);
    } catch {
      throw new GgufError(`${what} is not valid UTF-8`, at);
    }
  }
}

function valueType(reader: HeaderReader, what: string): GgufValueType {
  const at = reader.position;
  const id = reader.readUint32(true);
  const type = SCALAR_TYPES[id];
  if (type === undefined) throw new GgufError(`${what} has unknown value type ${id}`, at);
  return type;
}

function scalar(reader: HeaderReader, type: GgufScalarType, what: string): GgufValue {
  switch (type) {
    case 'u8':
      return reader.readUint8();
    case 'i8':
      return reader.readInt8();
    case 'u16':
      return reader.readUint16(true);
    case 'i16':
      return reader.readInt16(true);
    case 'u32':
      return reader.readUint32(true);
    case 'i32':
      return reader.readInt32(true);
    case 'f32':
      return reader.readFloat32(true);
    case 'f64':
      return reader.readFloat64(true);
    case 'u64':
      return reader.readBigUint64(true);
    case 'i64':
      return reader.readBigInt64(true);
    case 'bool': {
      const at = reader.position;
      const byte = reader.readUint8();
      if (byte > 1) throw new GgufError(`${what} is a bool holding ${byte}`, at);
      return byte === 1;
    }
    case 'string':
      return reader.string(what, false);
  }
}

function typedArray(
  type: Exclude<GgufScalarType, 'string' | 'bool'>,
  bytes: Uint8Array,
  length: number,
): GgufArrayValue {
  // Copy so the array is aligned and owns its memory. GGUF is little-endian,
  // as is every host Fino runs on, so the bytes are the values.
  const copy = bytes.slice().buffer;
  switch (type) {
    case 'u8':
      return new Uint8Array(copy, 0, length);
    case 'i8':
      return new Int8Array(copy, 0, length);
    case 'u16':
      return new Uint16Array(copy, 0, length);
    case 'i16':
      return new Int16Array(copy, 0, length);
    case 'u32':
      return new Uint32Array(copy, 0, length);
    case 'i32':
      return new Int32Array(copy, 0, length);
    case 'f32':
      return new Float32Array(copy, 0, length);
    case 'f64':
      return new Float64Array(copy, 0, length);
    case 'u64':
      return new BigUint64Array(copy, 0, length);
    case 'i64':
      return new BigInt64Array(copy, 0, length);
  }
}

function array(
  reader: HeaderReader,
  what: string,
): { itemType: GgufScalarType; value: GgufArrayValue } {
  const at = reader.position;
  const itemType = valueType(reader, `${what} element`);
  if (itemType === 'array')
    throw new GgufError(`${what} is an array of arrays, which GGUF readers refuse`, at);
  const length = reader.u64(`${what} length`);
  if (itemType === 'string') {
    // Each string is at least its 8-byte length.
    reader.claim(length * 8, what);
    const values: string[] = new Array(length);
    for (let i = 0; i < length; i++) values[i] = reader.string(`${what}[${i}]`, false);
    return { itemType, value: values };
  }
  const size = SCALAR_SIZE[itemType];
  reader.claim(length * size, what);
  if (itemType === 'bool') {
    const values: boolean[] = new Array(length);
    for (let i = 0; i < length; i++) values[i] = scalar(reader, 'bool', `${what}[${i}]`) as boolean;
    return { itemType, value: values };
  }
  return { itemType, value: typedArray(itemType, reader.readBytes(length * size), length) };
}

function alignUp(value: number, alignment: number): number {
  return Math.ceil(value / alignment) * alignment;
}

/**
 * Parse a GGUF header from the first bytes of a file of `fileSize` bytes.
 *
 * `bytes` may be a prefix of the file. If the header continues past it, this
 * throws {@link GgufShortRead}; read at least `needed` bytes and call again.
 * Anything the reader refuses throws {@link GgufError}. Tensor data is never
 * read, but each tensor's range must lie inside `fileSize`.
 */
export function parseGgufHeader(
  bytes: Uint8Array,
  fileSize: number = bytes.byteLength,
): GgufHeader {
  const reader = new HeaderReader(bytes, fileSize);
  const magic = reader.readUint32(true);
  if (magic !== GGUF_MAGIC) throw new GgufError('not a GGUF file: bad magic', 0);
  const version = reader.readUint32(true);
  if (version === 1)
    throw new GgufError('GGUF version 1 is not supported; re-convert the model', 4);
  if ((version & 0xffff) === 0 && version !== 0) {
    throw new GgufError('big-endian GGUF files are not supported', 4);
  }
  if (version !== 2 && version !== 3) throw new GgufError(`unsupported GGUF version ${version}`, 4);
  const tensorCount = reader.u64('tensor count');
  const entryCount = reader.u64('metadata entry count');
  // An entry is at least a key length, a type, and a one-byte value; a tensor
  // at least a name length, a dimension count, one dimension, a type, and an offset.
  reader.claim(entryCount * 13, 'metadata');

  const entries: GgufEntry[] = [];
  const keys = new Set<string>();
  let alignment = GGUF_DEFAULT_ALIGNMENT;
  for (let i = 0; i < entryCount; i++) {
    const at = reader.position;
    const key = reader.string('metadata key', true);
    if (key.length === 0) throw new GgufError('empty metadata key', at);
    if (keys.has(key)) throw new GgufError(`duplicate metadata key '${key}'`, at);
    keys.add(key);
    const type = valueType(reader, `metadata '${key}'`);
    let entry: GgufEntry;
    if (type === 'array') {
      const { itemType, value } = array(reader, `metadata '${key}'`);
      entry = Object.freeze({ key, type, itemType, value });
    } else {
      entry = Object.freeze({ key, type, value: scalar(reader, type, `metadata '${key}'`) });
    }
    if (key === 'general.alignment') {
      const value = entry.value;
      if (
        entry.type !== 'u32' ||
        typeof value !== 'number' ||
        value === 0 ||
        (value & (value - 1)) !== 0
      ) {
        throw new GgufError('general.alignment must be a u32 power of two', at);
      }
      alignment = value;
    }
    entries.push(entry);
  }

  reader.claim(tensorCount * 32, 'tensor directory');
  const tensors: GgufTensorInfo[] = [];
  const names = new Set<string>();
  let expected = 0;
  for (let i = 0; i < tensorCount; i++) {
    const at = reader.position;
    const name = reader.string('tensor name', true);
    if (new TextEncoder().encode(name).byteLength > GGUF_MAX_NAME_BYTES) {
      throw new GgufError(`tensor name '${name}' is longer than ${GGUF_MAX_NAME_BYTES} bytes`, at);
    }
    if (names.has(name)) throw new GgufError(`duplicate tensor '${name}'`, at);
    names.add(name);
    const rank = reader.readUint32(true);
    if (rank < 1 || rank > GGUF_MAX_DIMS) {
      throw new GgufError(
        `tensor '${name}' has ${rank} dimensions; GGUF allows 1 to ${GGUF_MAX_DIMS}`,
        at,
      );
    }
    const dims: number[] = [];
    let elements = 1;
    for (let d = 0; d < rank; d++) {
      const dim = reader.u64(`tensor '${name}' dimension`);
      dims.push(dim);
      elements *= dim;
      if (!Number.isSafeInteger(elements))
        throw new GgufError(`tensor '${name}' has too many elements`, at);
    }
    const typeAt = reader.position;
    const typeId = reader.readUint32(true);
    const type = ggmlType(typeId);
    if (!type) throw new GgufError(`tensor '${name}' has unknown ggml type ${typeId}`, typeAt);
    if (dims[0]! % type.blockSize !== 0) {
      throw new GgufError(
        `tensor '${name}' has a row of ${dims[0]} elements, not a whole number of ${type.name} blocks of ${type.blockSize}`,
        at,
      );
    }
    const byteLength = ggmlByteLength(type, elements)!;
    const offsetAt = reader.position;
    const dataOffset = reader.u64(`tensor '${name}' offset`);
    if (dataOffset !== expected) {
      throw new GgufError(
        `tensor '${name}' has offset ${dataOffset}, expected ${expected}`,
        offsetAt,
      );
    }
    expected = alignUp(dataOffset + byteLength, alignment);
    tensors.push(
      Object.freeze({
        name,
        dims: Object.freeze(dims),
        shape: Object.freeze(dims.slice().reverse()),
        type,
        elements,
        byteLength,
        dataOffset,
      }),
    );
  }

  const dataStart = alignUp(reader.position, alignment);
  for (const tensor of tensors) {
    const end = dataStart + tensor.dataOffset + tensor.byteLength;
    if (end > fileSize) {
      throw new GgufError(
        `tensor '${tensor.name}' ends at byte ${end}, past the end of the file (${fileSize})`,
      );
    }
  }
  return Object.freeze({
    version,
    alignment,
    entries: Object.freeze(entries),
    tensors: Object.freeze(tensors),
    dataStart,
    dataLength: expected,
  });
}

/** A metadata entry to write. The type is required, since a JS number does not name one. */
export type GgufEntryInput =
  | { readonly type: GgufScalarType; readonly value: GgufValue }
  | {
      readonly type: 'array';
      readonly itemType: GgufScalarType;
      readonly value: GgufArrayValue | readonly number[] | readonly bigint[];
    };

/** A tensor to write: its name, ggml dimensions, type, and exactly its block bytes. */
export interface GgufTensorInput {
  readonly name: string;
  /** Dimensions in ggml's order: `dims[0]` varies fastest. */
  readonly dims: readonly number[];
  readonly type: GgmlTypeInfo;
  readonly data: Uint8Array;
}

function writeString(writer: ByteWriter, value: string): void {
  const bytes = new TextEncoder().encode(value);
  writer.writeBigUint64(BigInt(bytes.byteLength), true);
  writer.writeBytes(bytes);
}

function writeScalar(writer: ByteWriter, type: GgufScalarType, value: unknown, what: string): void {
  const fail = (): never => {
    throw new TypeError(`${what}: ${String(value)} is not a valid ${type}`);
  };
  const int = (min: number, max: number): number => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) fail();
    return value as number;
  };
  switch (type) {
    case 'u8':
      return writer.writeUint8(int(0, 0xff));
    case 'i8':
      return writer.writeInt8(int(-0x80, 0x7f));
    case 'u16':
      return writer.writeUint16(int(0, 0xffff), true);
    case 'i16':
      return writer.writeInt16(int(-0x8000, 0x7fff), true);
    case 'u32':
      return writer.writeUint32(int(0, 0xffffffff), true);
    case 'i32':
      return writer.writeInt32(int(-0x80000000, 0x7fffffff), true);
    case 'f32':
      if (typeof value !== 'number') fail();
      return writer.writeFloat32(value as number, true);
    case 'f64':
      if (typeof value !== 'number') fail();
      return writer.writeFloat64(value as number, true);
    case 'u64':
      return writer.writeBigUint64(BigInt.asUintN(64, toBigInt(value, fail)), true);
    case 'i64':
      return writer.writeBigInt64(BigInt.asIntN(64, toBigInt(value, fail)), true);
    case 'bool':
      if (typeof value !== 'boolean') fail();
      return writer.writeUint8(value ? 1 : 0);
    case 'string':
      if (typeof value !== 'string') fail();
      return writeString(writer, value as string);
  }
}

function toBigInt(value: unknown, fail: () => never): bigint {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  return fail();
}

/**
 * Write a GGUF version 3 file. Entries keep their order, and tensors are
 * laid out in the order given, each aligned and padded with zeros, so the
 * same input always produces the same bytes. `general.alignment`, when
 * present among `entries`, sets the alignment. Throws a `TypeError` for an
 * entry whose value does not fit its type, or a tensor whose bytes do not
 * match its dimensions and type.
 */
export function writeGguf(
  entries: ReadonlyArray<readonly [string, GgufEntryInput]>,
  tensors: readonly GgufTensorInput[],
): Uint8Array {
  const writer = new ByteWriter(1024);
  writer.writeUint32(GGUF_MAGIC, true);
  writer.writeUint32(GGUF_VERSION, true);
  writer.writeBigUint64(BigInt(tensors.length), true);
  writer.writeBigUint64(BigInt(entries.length), true);
  let alignment = GGUF_DEFAULT_ALIGNMENT;
  for (const [key, entry] of entries) {
    writeString(writer, key);
    writer.writeUint32(SCALAR_TYPES.indexOf(entry.type), true);
    if (entry.type === 'array') {
      if (entry.itemType === ('array' as string))
        throw new TypeError(`${key}: arrays of arrays are not allowed`);
      writer.writeUint32(SCALAR_TYPES.indexOf(entry.itemType), true);
      const values = entry.value as ArrayLike<unknown>;
      writer.writeBigUint64(BigInt(values.length), true);
      for (let i = 0; i < values.length; i++)
        writeScalar(writer, entry.itemType, values[i], `${key}[${i}]`);
    } else {
      writeScalar(writer, entry.type, entry.value, key);
      if (key === 'general.alignment') alignment = entry.value as number;
    }
  }
  let offset = 0;
  for (const tensor of tensors) {
    const elements = tensor.dims.reduce((a, b) => a * b, 1);
    const length = ggmlByteLength(tensor.type, elements);
    if (length === null || length !== tensor.data.byteLength) {
      throw new TypeError(
        `tensor '${tensor.name}': ${tensor.data.byteLength} bytes do not hold [${tensor.dims}] ${tensor.type.name} (${length ?? 'not whole blocks'})`,
      );
    }
    writeString(writer, tensor.name);
    writer.writeUint32(tensor.dims.length, true);
    for (const dim of tensor.dims) writer.writeBigUint64(BigInt(dim), true);
    writer.writeUint32(tensor.type.id, true);
    writer.writeBigUint64(BigInt(offset), true);
    offset = alignUp(offset + length, alignment);
  }
  const pad = (): void => {
    const target = alignUp(writer.length, alignment);
    while (writer.length < target) writer.writeUint8(0);
  };
  pad();
  for (const tensor of tensors) {
    writer.writeBytes(tensor.data);
    pad();
  }
  return writer.bytes().slice();
}
