/**
 * fino:format/protobuf - TypeScript-defined Protocol Buffers messages.
 *
 * This module implements the Protocol Buffers binary wire format directly.
 * A message schema is an ordinary TypeScript object whose keys are checked
 * against the application's TypeScript type and whose field descriptors carry
 * the stable numeric indexes written on the wire. Encoded messages therefore
 * contain field numbers and values, never JavaScript property-name strings.
 *
 * The schema object is the intermediate representation: a future TypeScript
 * AST extractor or `.proto` parser can generate the same `MessageSchema<T>`
 * without changing the encoder, decoder, or callers.
 *
 * Supported wire behavior:
 *
 * - VARINT: bool, enum, signed/unsigned integers, and ZigZag integers.
 * - I32/I64: fixed integers and IEEE-754 float/double values.
 * - LEN: UTF-8 strings, bytes, nested messages, and packed repeated scalars.
 * - Unknown fields are skipped, singular scalar fields use last-one-wins, and
 *   repeated numeric fields accept both packed and expanded representations.
 * - Groups and maps have no dedicated schema sugar. Unknown groups are
 *   skipped, and maps can be represented by their standard repeated entry
 *   message.
 *
 * ```ts no_run
 * import { defineMessage } from 'fino:format/protobuf';
 *
 * interface Metric {
 *   name: string;
 *   values: number[];
 * }
 *
 * const Metric = defineMessage<Metric>({
 *   name: { number: 1, type: 'string' },
 *   values: { number: 2, type: 'double', repeated: true },
 * });
 *
 * const bytes = Metric.encode({ name: 'latency', values: [1.5, 2.25] });
 * Metric.decode(bytes);
 * ```
 *
 * Conformance map:
 *
 * - tags and wire types: `_wireType`, `Writer.tag`, and `Reader.tag`
 * - base-128 varints and ZigZag: the `fino:bytes/cursor` reader and writer
 *   that `Writer` and `Reader` extend, driven by `_encodeScalar` and
 *   `_decodeScalar`
 * - length-delimited strings, bytes, and submessages: `_encodeValue` and
 *   `_decodeValue`
 * - packed/expanded repeated fields and last-one-wins: `_decodeMessage`
 * - unknown-field skipping, including deprecated groups: `Reader.skipField`
 *
 * Authoritative references:
 *
 * - Protocol Buffers encoding:
 *   https://protobuf.dev/programming-guides/encoding/
 * - Protocol Buffers language specification:
 *   https://protobuf.dev/reference/protobuf/proto3-spec/
 */
import { ByteReader, ByteWriter } from 'fino:bytes/cursor';

const _textEncoder = new TextEncoder();
const _textDecoder = new TextDecoder('utf-8', { fatal: true });
const _codecMarker = Symbol('fino.protobuf.codec');
const _encodeIntoMarker = Symbol('fino.protobuf.encodeInto');
const _decodeIntoMarker = Symbol('fino.protobuf.decodeInto');
const _maxFieldNumber = 0x1fffffff;
const _maxRecursionDepth = 100;
const _indexedFieldLimit = 64;

type NumberType =
  | 'int32'
  | 'uint32'
  | 'sint32'
  | 'fixed32'
  | 'sfixed32'
  | 'float'
  | 'double'
  | 'enum';
type BigIntType = 'int64' | 'uint64' | 'sint64' | 'fixed64' | 'sfixed64';

/**
 * Scalar field names understood by the Protocol Buffers wire codec.
 *
 * The 64-bit integer forms use `bigint`; all other numeric forms use
 * `number`. Enum values are their numeric wire values.
 */
export type ScalarType = NumberType | BigIntType | 'bool' | 'string' | 'bytes';

type SchemaType<T> = T extends boolean
  ? 'bool'
  : T extends string
    ? 'string'
    : T extends Uint8Array
      ? 'bytes'
      : T extends bigint
        ? BigIntType
        : T extends number
          ? NumberType
          : T extends object
            ? MessageCodec<T>
            : never;

type Present<T> = Exclude<T, undefined>;

/**
 * One named TypeScript property and its stable Protocol Buffers field number.
 *
 * Repeated properties must set `repeated: true`. Packable repeated scalar
 * fields are packed by default; set `packed: false` to emit expanded records.
 * Set `optional: true` to preserve absence instead of materializing the scalar
 * type's protobuf default during decoding.
 */
export type FieldSchema<T> =
  Present<T> extends readonly (infer Item)[]
    ? {
        number: number;
        type: SchemaType<Item>;
        repeated: true;
        packed?: boolean;
        optional?: false;
      }
    : {
        number: number;
        type: SchemaType<Present<T>>;
        repeated?: false;
        packed?: never;
        optional?: boolean;
      };

/**
 * Runtime schema for a TypeScript message type.
 *
 * Every property in `T` has one descriptor, so renaming or adding a property
 * requires updating the shared schema at compile time. Field numbers are the
 * stable compatibility boundary and must not be reused after publication.
 */
export type MessageSchema<T extends object> = {
  [Key in keyof T]-?: FieldSchema<T[Key]>;
};

/**
 * Compiled encoder and decoder for one TypeScript message type.
 */
export interface MessageCodec<T extends object> {
  /**
   * The checked TypeScript schema used to build this codec.
   */
  readonly schema: Readonly<MessageSchema<T>>;

  /**
   * Encode a value as a protobuf binary message.
   */
  encode(value: T): Uint8Array;

  /**
   * Decode a protobuf binary message.
   *
   * Unknown fields are ignored. Missing required-looking scalar properties
   * receive protobuf defaults because wire format presence alone cannot enforce
   * application-level requiredness.
   */
  decode(bytes: Uint8Array | ArrayBuffer): T;
}

/**
 * Error thrown for an invalid schema, unsupported value, or malformed wire
 * message.
 */
export class ProtobufError extends Error {
  /** Error name reported by `ProtobufError` instances. */
  override name = 'ProtobufError';

  /**
   * Byte offset associated with malformed input, when available.
   */
  readonly offset?: number;

  constructor(message: string, offset?: number) {
    super(offset === undefined ? message : `${message} at byte ${offset}`);
    this.offset = offset;
  }
}

type AnyCodec = MessageCodec<Record<string, unknown>> & {
  readonly [_codecMarker]: true;
  readonly [_encodeIntoMarker]: (writer: Writer, value: Record<string, unknown>) => void;
  readonly [_decodeIntoMarker]: (
    bytes: Uint8Array,
    target: Record<string, unknown> | undefined,
    depth: number,
  ) => Record<string, unknown>;
};

interface RuntimeField {
  name: string;
  number: number;
  type: ScalarType | AnyCodec;
  repeated: boolean;
  packed: boolean;
  optional: boolean;
  wireType: number;
  packable: boolean;
  isMessage: boolean;
  fixedByteSize: number;
  tagBytes: Uint8Array;
  singleTagByte: number;
  packedTagBytes: Uint8Array | null;
  packedSingleTagByte: number;
}

const _scratchWriters: Writer[] = [];
function _acquireScratchWriter(): Writer {
  const w = _scratchWriters.pop();
  if (w !== undefined) {
    w.reset();
    return w;
  }
  return new Writer();
}
function _releaseScratchWriter(w: Writer): void {
  if (_scratchWriters.length < 16) {
    w.reset();
    _scratchWriters.push(w);
  }
}

function _encodeTagBytes(fieldNumber: number, wireType: number): Uint8Array {
  const w = new ByteWriter(8);
  w.writeVarUint(fieldNumber * 8 + wireType);
  return w.bytes().slice();
}

function _fixedByteSize(type: ScalarType | AnyCodec): number {
  if (type === 'bool') return 1;
  if (type === 'fixed32' || type === 'sfixed32' || type === 'float') return 4;
  if (type === 'fixed64' || type === 'sfixed64' || type === 'double') return 8;
  return 0;
}

class Writer extends ByteWriter {
  constructor() {
    super(64);
  }

  tag(fieldNumber: number, wireType: number): void {
    this.writeVarUint(fieldNumber * 8 + wireType);
  }

  writeFieldTag(singleByte: number, tagBytes: Uint8Array): void {
    if (singleByte >= 0) this.writeUint8(singleByte);
    else this.writeBytes(tagBytes);
  }

  lengthDelimited(value: Uint8Array): void {
    this.writeVarUint(value.byteLength);
    if (value.byteLength > 0) this.writeBytes(value);
  }

  lengthDelimitedString(value: string): void {
    const len = value.length;
    if (len === 0) {
      this.writeUint8(0);
      return;
    }
    let isAscii = true;
    for (let i = 0; i < len; i++) {
      if (value.charCodeAt(i) >= 128) {
        isAscii = false;
        break;
      }
    }
    if (isAscii) {
      this.writeVarUint(len);
      this.writeUtf8(value);
      return;
    }
    this.lengthDelimited(_textEncoder.encode(value));
  }

  finish(): Uint8Array {
    return this.bytes().slice();
  }
}

class Reader extends ByteReader {
  protected override error(message: string, offset: number): Error {
    return new ProtobufError(message, offset);
  }

  readTagRaw(): number {
    const offset = this.position;
    const tag = this.readVarUint();
    const wireType = tag & 7;
    const number = tag <= 0xffffffff ? tag >>> 3 : Math.floor(tag / 8);
    if (number < 1 || number > _maxFieldNumber) {
      throw new ProtobufError(`invalid field number ${number}`, offset);
    }
    if (wireType > 5) {
      throw new ProtobufError(`invalid wire type ${wireType}`, offset);
    }
    return tag;
  }

  length(): number {
    const offset = this.position;
    const length = this.readVarUint();
    if (length > this.remaining) throw new ProtobufError('truncated protobuf message', offset);
    return length;
  }

  skipField(wireType: number, fieldNumber: number, depth = 0): void {
    if (wireType === 0) {
      this.readBigVarUint();
      return;
    }
    if (wireType === 1) {
      this.skip(8);
      return;
    }
    if (wireType === 2) {
      this.skip(this.length());
      return;
    }
    if (wireType === 3) {
      if (depth >= _maxRecursionDepth) {
        throw new ProtobufError(
          `maximum recursion depth (${_maxRecursionDepth}) exceeded`,
          this.position,
        );
      }
      while (!this.done) {
        const raw = this.readTagRaw();
        const subWire = raw & 7;
        const subNum = raw <= 0xffffffff ? raw >>> 3 : Math.floor(raw / 8);
        if (subWire === 4) {
          if (subNum !== fieldNumber) {
            throw new ProtobufError('mismatched end-group field number', this.position);
          }
          return;
        }
        this.skipField(subWire, subNum, depth + 1);
      }
      throw new ProtobufError('unterminated group', this.position);
    }
    if (wireType === 4) {
      throw new ProtobufError('unexpected end-group tag', this.position);
    }
    if (wireType === 5) {
      this.skip(4);
      return;
    }
    throw new ProtobufError(`invalid wire type ${wireType}`, this.position);
  }
}

function _isCodec(value: ScalarType | AnyCodec): value is AnyCodec {
  return typeof value === 'object' && value !== null && value[_codecMarker] === true;
}

function _wireType(type: ScalarType | AnyCodec): number {
  if (_isCodec(type) || type === 'string' || type === 'bytes') return 2;
  if (type === 'fixed64' || type === 'sfixed64' || type === 'double') return 1;
  if (type === 'fixed32' || type === 'sfixed32' || type === 'float') return 5;
  return 0;
}

function _isPackable(type: ScalarType | AnyCodec): boolean {
  return !_isCodec(type) && type !== 'string' && type !== 'bytes';
}

function _number(value: unknown, type: ScalarType): number {
  if (typeof value !== 'number') {
    throw new ProtobufError(`${type} field requires a number`);
  }
  return value;
}

function _integer(value: unknown, type: ScalarType, min: number, max: number): number {
  const number = _number(value, type);
  if (!Number.isInteger(number) || number < min || number > max) {
    throw new ProtobufError(`${type} field is outside its integer range: ${number}`);
  }
  return number;
}

function _bigint(value: unknown, type: ScalarType, signed: boolean): bigint {
  if (typeof value !== 'bigint') throw new ProtobufError(`${type} field requires a bigint`);
  const min = signed ? -(1n << 63n) : 0n;
  const max = signed ? (1n << 63n) - 1n : (1n << 64n) - 1n;
  if (value < min || value > max) {
    throw new ProtobufError(`${type} field is outside its 64-bit range: ${value}`);
  }
  return value;
}

function _encodeScalar(writer: Writer, type: ScalarType, value: unknown): void {
  if (type === 'bool') {
    if (typeof value !== 'boolean') throw new ProtobufError('bool field requires a boolean');
    writer.writeUint8(value ? 1 : 0);
  } else if (type === 'int32' || type === 'enum') {
    const number = _integer(value, type, -0x80000000, 0x7fffffff);
    // Negative int32 values are sign-extended to ten bytes on the wire.
    writer.writeVarUint(number >= 0 ? number : BigInt.asUintN(64, BigInt(number)));
  } else if (type === 'uint32') {
    writer.writeVarUint(_integer(value, type, 0, 0xffffffff));
  } else if (type === 'sint32') {
    writer.writeZigZag32(_integer(value, type, -0x80000000, 0x7fffffff));
  } else if (type === 'int64') {
    writer.writeVarUint(BigInt.asUintN(64, _bigint(value, type, true)));
  } else if (type === 'uint64') {
    writer.writeVarUint(_bigint(value, type, false));
  } else if (type === 'sint64') {
    writer.writeBigZigZag(_bigint(value, type, true));
  } else if (type === 'fixed32') {
    writer.writeUint32(_integer(value, type, 0, 0xffffffff), true);
  } else if (type === 'sfixed32') {
    writer.writeInt32(_integer(value, type, -0x80000000, 0x7fffffff), true);
  } else if (type === 'float') {
    writer.writeFloat32(_number(value, type), true);
  } else if (type === 'fixed64') {
    writer.writeBigUint64(_bigint(value, type, false), true);
  } else if (type === 'sfixed64') {
    writer.writeBigInt64(_bigint(value, type, true), true);
  } else if (type === 'double') {
    writer.writeFloat64(_number(value, type), true);
  } else {
    throw new ProtobufError(`${type} is not a scalar wire value`);
  }
}

function _encodeValue(
  writer: Writer,
  type: ScalarType | AnyCodec,
  isMessage: boolean,
  value: unknown,
): void {
  if (isMessage) {
    if (typeof value !== 'object' || value === null) {
      throw new ProtobufError('message field requires an object');
    }
    const sub = _acquireScratchWriter();
    try {
      (type as AnyCodec)[_encodeIntoMarker](sub, value as Record<string, unknown>);
      writer.lengthDelimited(sub.bytes());
    } finally {
      _releaseScratchWriter(sub);
    }
  } else if (type === 'string') {
    if (typeof value !== 'string') throw new ProtobufError('string field requires a string');
    writer.lengthDelimitedString(value);
  } else if (type === 'bytes') {
    if (!(value instanceof Uint8Array)) {
      throw new ProtobufError('bytes field requires a Uint8Array');
    }
    writer.lengthDelimited(value);
  } else {
    _encodeScalar(writer, type as ScalarType, value);
  }
}

function _defaultValue(type: ScalarType | AnyCodec): unknown {
  if (_isCodec(type)) return undefined;
  if (type === 'bool') return false;
  if (type === 'string') return '';
  if (type === 'bytes') return new Uint8Array();
  if (
    type === 'int64' ||
    type === 'uint64' ||
    type === 'sint64' ||
    type === 'fixed64' ||
    type === 'sfixed64'
  ) {
    return 0n;
  }
  return 0;
}

function _isDefault(type: ScalarType | AnyCodec, value: unknown): boolean {
  if (_isCodec(type)) return value === undefined;
  if (type === 'bool') return value === false;
  if (type === 'string') return value === '';
  if (type === 'bytes') return value instanceof Uint8Array && value.byteLength === 0;
  if (typeof value === 'bigint') return value === 0n;
  return value === 0;
}

function _decodeScalar(reader: Reader, type: ScalarType): unknown {
  if (type === 'bool') {
    const start = reader.position;
    const first = reader.readUint8();
    if (first < 0x80) return first !== 0;
    reader.seek(start);
    return reader.readBigVarUint() !== 0n;
  }
  if (type === 'int32' || type === 'enum') return reader.readVarUint32() | 0;
  if (type === 'uint32') return reader.readVarUint32();
  if (type === 'sint32') return reader.readZigZag32();
  if (type === 'int64') return BigInt.asIntN(64, reader.readBigVarUint());
  if (type === 'uint64') return reader.readBigVarUint();
  if (type === 'sint64') return reader.readBigZigZag();
  if (type === 'fixed32') return reader.readUint32(true);
  if (type === 'sfixed32') return reader.readInt32(true);
  if (type === 'float') return reader.readFloat32(true);
  if (type === 'fixed64') return reader.readBigUint64(true);
  if (type === 'sfixed64') return reader.readBigInt64(true);
  if (type === 'double') return reader.readFloat64(true);
  throw new ProtobufError(`${type} is not a scalar wire value`, reader.position);
}

function _decodeValue(
  reader: Reader,
  type: ScalarType | AnyCodec,
  isMessage: boolean,
  depth = 0,
): unknown {
  if (isMessage) {
    return (type as AnyCodec)[_decodeIntoMarker](
      reader.readBytes(reader.length()),
      undefined,
      depth + 1,
    );
  }
  if (type === 'string') {
    const offset = reader.position;
    try {
      return _textDecoder.decode(reader.readBytes(reader.length()));
    } catch {
      throw new ProtobufError('string field is not valid UTF-8', offset);
    }
  }
  if (type === 'bytes') return reader.readBytes(reader.length()).slice();
  return _decodeScalar(reader, type as ScalarType);
}

interface CompiledSchema {
  fields: RuntimeField[];
  byNumber: Map<number, RuntimeField>;
  byIndex: Array<RuntimeField | undefined>;
}

function _compileSchema<T extends object>(schema: MessageSchema<T>): CompiledSchema {
  const fields: RuntimeField[] = [];
  const byNumber = new Map<number, RuntimeField>();
  const byIndex: Array<RuntimeField | undefined> = new Array(_indexedFieldLimit + 1);
  for (const [name, raw] of Object.entries(schema)) {
    const descriptor = raw as {
      number: number;
      type: ScalarType | AnyCodec;
      repeated?: boolean;
      packed?: boolean;
      optional?: boolean;
    };
    if (
      !Number.isInteger(descriptor.number) ||
      descriptor.number < 1 ||
      descriptor.number > _maxFieldNumber
    ) {
      throw new ProtobufError(`invalid field number ${descriptor.number} for ${name}`);
    }
    if (descriptor.number >= 19_000 && descriptor.number <= 19_999) {
      throw new ProtobufError(`field number ${descriptor.number} is reserved`);
    }
    if (byNumber.has(descriptor.number)) {
      throw new ProtobufError(`duplicate field number ${descriptor.number}`);
    }
    const isMessage = _isCodec(descriptor.type);
    if (typeof descriptor.type !== 'string' && !isMessage) {
      throw new ProtobufError(`invalid field type for ${name}`);
    }
    const repeated = descriptor.repeated === true;
    const packable = !isMessage && descriptor.type !== 'string' && descriptor.type !== 'bytes';
    if (descriptor.packed !== undefined && (!repeated || !packable)) {
      throw new ProtobufError(`packed is only valid for repeated scalar field ${name}`);
    }
    const wireType = _wireType(descriptor.type);
    const packed = repeated && packable && descriptor.packed !== false;
    const tagBytes = _encodeTagBytes(descriptor.number, wireType);
    const packedTagBytes = packed ? _encodeTagBytes(descriptor.number, 2) : null;
    const field: RuntimeField = {
      name,
      number: descriptor.number,
      type: descriptor.type,
      repeated,
      packed,
      optional: descriptor.optional === true,
      wireType,
      packable,
      isMessage,
      fixedByteSize: _fixedByteSize(descriptor.type),
      tagBytes,
      singleTagByte: tagBytes.byteLength === 1 ? tagBytes[0]! : -1,
      packedTagBytes,
      packedSingleTagByte:
        packedTagBytes !== null && packedTagBytes.byteLength === 1 ? packedTagBytes[0]! : -1,
    };
    fields.push(field);
    byNumber.set(field.number, field);
    if (field.number <= _indexedFieldLimit) byIndex[field.number] = field;
  }
  fields.sort((a, b) => a.number - b.number);
  return { fields, byNumber, byIndex };
}

function _encodeFieldsInto(writer: Writer, fields: RuntimeField[], value: object): void {
  if (typeof value !== 'object' || value === null) {
    throw new ProtobufError('message value must be an object');
  }
  const record = value as Record<string, unknown>;
  for (let fi = 0; fi < fields.length; fi++) {
    const field = fields[fi]!;
    const current = record[field.name];
    if (field.repeated) {
      if (!Array.isArray(current)) {
        throw new ProtobufError(`repeated field ${field.name} requires an array`);
      }
      const len = current.length;
      if (len === 0) continue;
      if (field.packed) {
        writer.writeFieldTag(field.packedSingleTagByte, field.packedTagBytes!);
        if (field.fixedByteSize > 0) {
          writer.writeVarUint(len * field.fixedByteSize);
          for (let i = 0; i < len; i++) {
            _encodeScalar(writer, field.type as ScalarType, current[i]);
          }
        } else {
          const packed = _acquireScratchWriter();
          try {
            for (let i = 0; i < len; i++) {
              _encodeScalar(packed, field.type as ScalarType, current[i]);
            }
            writer.lengthDelimited(packed.bytes());
          } finally {
            _releaseScratchWriter(packed);
          }
        }
      } else {
        for (let i = 0; i < len; i++) {
          writer.writeFieldTag(field.singleTagByte, field.tagBytes);
          _encodeValue(writer, field.type, field.isMessage, current[i]);
        }
      }
      continue;
    }
    if (current === undefined) {
      if (field.optional || field.isMessage) continue;
      throw new ProtobufError(`field ${field.name} is undefined`);
    }
    if (!field.optional && _isDefault(field.type, current)) continue;
    writer.writeFieldTag(field.singleTagByte, field.tagBytes);
    _encodeValue(writer, field.type, field.isMessage, current);
  }
}

function _encodeMessage(fields: RuntimeField[], value: object): Uint8Array {
  const writer = _acquireScratchWriter();
  try {
    _encodeFieldsInto(writer, fields, value);
    return writer.finish();
  } finally {
    _releaseScratchWriter(writer);
  }
}

function _decodeMessage(
  compiled: CompiledSchema,
  bytes: Uint8Array,
  target?: Record<string, unknown>,
  depth = 0,
): Record<string, unknown> {
  if (depth > _maxRecursionDepth) {
    throw new ProtobufError(`maximum recursion depth (${_maxRecursionDepth}) exceeded`);
  }
  const { fields, byNumber, byIndex } = compiled;
  let value: Record<string, unknown>;
  if (target !== undefined) {
    value = target;
  } else {
    value = {};
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i]!;
      if (field.repeated) value[field.name] = [];
      else if (!field.optional && !field.isMessage) {
        value[field.name] = _defaultValue(field.type);
      }
    }
  }
  const reader = new Reader(bytes);
  while (!reader.done) {
    const rawTag = reader.readTagRaw();
    const wireType = rawTag & 7;
    const number = rawTag <= 0xffffffff ? rawTag >>> 3 : Math.floor(rawTag / 8);
    const field = number <= _indexedFieldLimit ? byIndex[number] : byNumber.get(number);
    if (field === undefined) {
      reader.skipField(wireType, number, depth);
      continue;
    }
    if (field.repeated && field.packable && wireType === 2) {
      const length = reader.length();
      const end = reader.position + length;
      const list = value[field.name] as unknown[];
      const scalarType = field.type as ScalarType;
      while (reader.position < end) {
        list.push(_decodeScalar(reader, scalarType));
      }
      if (reader.position !== end) {
        throw new ProtobufError('truncated protobuf message', end);
      }
      continue;
    }
    if (wireType !== field.wireType) {
      reader.skipField(wireType, number, depth);
      continue;
    }
    if (!field.repeated && field.isMessage) {
      const subBytes = reader.readBytes(reader.length());
      const existing = value[field.name] as Record<string, unknown> | undefined;
      value[field.name] = (field.type as AnyCodec)[_decodeIntoMarker](
        subBytes,
        existing,
        depth + 1,
      );
      continue;
    }
    const decoded = _decodeValue(reader, field.type, field.isMessage, depth);
    if (field.repeated) {
      (value[field.name] as unknown[]).push(decoded);
    } else {
      value[field.name] = decoded;
    }
  }
  return value;
}

/**
 * Compile a TypeScript-keyed schema into a protobuf encoder and decoder.
 *
 * The schema is validated once and fields are encoded in ascending numeric
 * order for predictable local output. Protocol Buffers does not define
 * canonical serialization, so callers must not use the resulting bytes as a
 * cross-implementation content hash.
 *
 * ```ts no_run
 * interface Ready {
 *   owner: number;
 *   descriptors: number[];
 * }
 *
 * const Ready = defineMessage<Ready>({
 *   owner: { number: 1, type: 'uint32' },
 *   descriptors: { number: 2, type: 'int32', repeated: true },
 * });
 * ```
 */
export function defineMessage<T extends object>(schema: MessageSchema<T>): MessageCodec<T> {
  const compiled = _compileSchema(schema);
  const codec = {
    [_codecMarker]: true as const,
    [_encodeIntoMarker](writer: Writer, value: Record<string, unknown>): void {
      _encodeFieldsInto(writer, compiled.fields, value);
    },
    [_decodeIntoMarker](
      bytes: Uint8Array,
      target: Record<string, unknown> | undefined,
      depth: number,
    ): Record<string, unknown> {
      return _decodeMessage(compiled, bytes, target, depth);
    },
    schema: Object.freeze({ ...schema }),
    encode(value: T): Uint8Array {
      return _encodeMessage(compiled.fields, value);
    },
    decode(bytes: Uint8Array | ArrayBuffer): T {
      const input = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
      return _decodeMessage(compiled, input, undefined, 0) as T;
    },
  };
  return codec as MessageCodec<T>;
}
