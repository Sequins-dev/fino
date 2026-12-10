/**
 * internal:format/thrift/struct — declarative Thrift struct and container codecs.
 *
 * Defines typed Thrift struct schemas (`defineStruct`) and composable
 * container codecs (`thriftList`, `thriftSet`, `thriftMap`) over the shared
 * `Protocol` interface. Schemas encode fields in ascending field-id order for
 * compact delta headers, skip unknown or wire-mismatched fields on decode for
 * forward compatibility, and support both strict required-field checks and
 * lenient zero-value decoding (as used by Apache Parquet metadata).
 *
 * @internal
 */
import { CompactProtocol } from './compact.ts';
import type { Protocol } from './protocol.ts';
import { TType, ThriftError } from './types.ts';
import { skip } from './value.ts';

/**
 * Scalar Thrift wire types supported by {@link defineStruct} and container
 * codecs. `'enum'` is encoded as `TType.I32` on the wire, and `'binary'` uses
 * `TType.STRING` with raw `Uint8Array` payloads.
 */
export type ThriftScalarType =
  | 'bool'
  | 'byte'
  | 'i16'
  | 'i32'
  | 'i64'
  | 'double'
  | 'string'
  | 'binary'
  | 'enum';

/** Constructor for a {@link Protocol} implementation (binary, compact, or JSON). */
export type ProtocolConstructor = new (input?: Uint8Array) => Protocol;

/**
 * Bidirectional encoder/decoder for one Thrift value type (scalar, container,
 * nested struct, or custom union).
 */
export interface ThriftCodec<T = unknown> {
  /** Wire `TType` code emitted in field and container headers. */
  readonly wireType: number;
  /** Read one value from `protocol`. */
  read(protocol: Protocol): T;
  /** Write one `value` to `protocol`. */
  write(protocol: Protocol, value: T): void;
  /**
   * Optional zero/default value factory used when lenient struct decoding
   * encounters an absent required field with no explicit field default.
   */
  defaultValue?: () => T;
}

/** TypeScript value type corresponding to a {@link ThriftScalarType}. */
export type ThriftScalarValue<S extends ThriftScalarType> = S extends 'bool'
  ? boolean
  : S extends 'i64'
    ? bigint
    : S extends 'string'
      ? string
      : S extends 'binary'
        ? Uint8Array
        : number;

/** TypeScript value type produced by a scalar name or {@link ThriftCodec}. */
export type ThriftSpecValue<S> = S extends ThriftScalarType
  ? ThriftScalarValue<S>
  : S extends ThriftCodec<infer T>
    ? T
    : never;

type ScalarTypeFor<V> = V extends boolean
  ? 'bool'
  : V extends bigint
    ? 'i64'
    : V extends Uint8Array
      ? 'binary'
      : V extends string
        ? 'string'
        : V extends number
          ? 'byte' | 'i16' | 'i32' | 'double' | 'enum'
          : never;

/**
 * Field type specification accepted in a {@link ThriftFieldDescriptor}:
 * either a matching {@link ThriftScalarType} name or a {@link ThriftCodec}.
 */
export type ThriftTypeSpec<V = unknown> =
  | ([ScalarTypeFor<V>] extends [never] ? never : ScalarTypeFor<V>)
  | ThriftCodec<V>;

/** Descriptor for one field of a declarative Thrift struct schema. */
export interface ThriftFieldDescriptor<V = unknown> {
  /** Positive 16-bit Thrift field id (`1..32767`), unique within its struct. */
  readonly id: number;
  /** Field type: a scalar name or nested {@link ThriftCodec}. */
  readonly type: ThriftTypeSpec<V>;
  /**
   * Mark the field as required. Required fields throw `TypeError` on encode if
   * `undefined`, and throw {@link ThriftError} on decode when absent unless
   * `lenient: true` is set on {@link defineStruct}.
   */
  readonly required?: boolean;
  /**
   * Mark the field as optional. Optional fields are omitted on encode when
   * `undefined` and left unset on decode when absent (unless `default` is set).
   */
  readonly optional?: boolean;
  /**
   * Fallback value or factory function applied when the field is absent on
   * decode.
   */
  readonly default?: V | (() => V);
}

/** Declarative schema mapping each property of `T` to its Thrift field descriptor. */
export type ThriftStructSchema<T extends object> = {
  readonly [K in keyof T]-?: ThriftFieldDescriptor<Exclude<T[K], undefined>>;
};

/** Options for {@link defineStruct}. */
export interface ThriftStructOptions {
  /** Optional struct name passed to `protocol.writeStructBegin(name)`. */
  readonly name?: string;
  /**
   * When `true`, absent `required` fields decode to their `default` (or the
   * codec's zero value) instead of throwing {@link ThriftError}, matching
   * lenient readers such as Apache Parquet metadata. Defaults to `false`.
   */
  readonly lenient?: boolean;
}

/** A compiled Thrift struct codec returned by {@link defineStruct}. */
export interface ThriftStructCodec<T extends object> extends ThriftCodec<T> {
  /**
   * Encode `value` into bytes using `ProtocolCtor` (defaults to
   * {@link CompactProtocol}).
   */
  encode(value: T, ProtocolCtor?: ProtocolConstructor): Uint8Array;
  /**
   * Decode a struct from `bytes` using `ProtocolCtor` (defaults to
   * {@link CompactProtocol}).
   */
  decode(bytes: Uint8Array, ProtocolCtor?: ProtocolConstructor): T;
}

const SCALAR_CODECS: Readonly<Record<ThriftScalarType, ThriftCodec<any>>> = Object.freeze({
  bool: Object.freeze({
    wireType: TType.BOOL,
    read: (p: Protocol) => p.readBool(),
    write: (p: Protocol, v: boolean) => p.writeBool(v),
    defaultValue: () => false,
  }),
  byte: Object.freeze({
    wireType: TType.BYTE,
    read: (p: Protocol) => p.readByte(),
    write: (p: Protocol, v: number) => p.writeByte(v),
    defaultValue: () => 0,
  }),
  i16: Object.freeze({
    wireType: TType.I16,
    read: (p: Protocol) => p.readI16(),
    write: (p: Protocol, v: number) => p.writeI16(v),
    defaultValue: () => 0,
  }),
  i32: Object.freeze({
    wireType: TType.I32,
    read: (p: Protocol) => p.readI32(),
    write: (p: Protocol, v: number) => p.writeI32(v),
    defaultValue: () => 0,
  }),
  enum: Object.freeze({
    wireType: TType.I32,
    read: (p: Protocol) => p.readI32(),
    write: (p: Protocol, v: number) => p.writeI32(v),
    defaultValue: () => 0,
  }),
  i64: Object.freeze({
    wireType: TType.I64,
    read: (p: Protocol) => p.readI64(),
    write: (p: Protocol, v: bigint) => p.writeI64(v),
    defaultValue: () => 0n,
  }),
  double: Object.freeze({
    wireType: TType.DOUBLE,
    read: (p: Protocol) => p.readDouble(),
    write: (p: Protocol, v: number) => p.writeDouble(v),
    defaultValue: () => 0,
  }),
  string: Object.freeze({
    wireType: TType.STRING,
    read: (p: Protocol) => p.readString(),
    write: (p: Protocol, v: string) => p.writeString(v),
    defaultValue: () => '',
  }),
  binary: Object.freeze({
    wireType: TType.STRING,
    read: (p: Protocol) => p.readBinary(),
    write: (p: Protocol, v: Uint8Array) => p.writeBinary(v),
    defaultValue: () => new Uint8Array(0),
  }),
});

function resolveCodec(spec: ThriftScalarType | ThriftCodec<any>): ThriftCodec<any> {
  if (typeof spec === 'string') {
    const codec = SCALAR_CODECS[spec];
    if (codec === undefined) {
      throw new TypeError(`thrift: unknown scalar field type ${JSON.stringify(spec)}`);
    }
    return codec;
  }
  if (
    spec === null ||
    typeof spec !== 'object' ||
    typeof spec.wireType !== 'number' ||
    typeof spec.read !== 'function' ||
    typeof spec.write !== 'function'
  ) {
    throw new TypeError('thrift: field type must be a scalar type name or ThriftCodec');
  }
  return spec;
}

/**
 * Create a {@link ThriftCodec} for a Thrift `list<T>`, decoded as a JS array.
 */
export function thriftList<S extends ThriftScalarType | ThriftCodec<any>>(
  element: S,
): ThriftCodec<ThriftSpecValue<S>[]> {
  const elemCodec = resolveCodec(element);
  return Object.freeze({
    wireType: TType.LIST,
    read(protocol: Protocol): ThriftSpecValue<S>[] {
      const header = protocol.readListBegin();
      const out: ThriftSpecValue<S>[] = [];
      for (let i = 0; i < header.size; i++) {
        out.push(elemCodec.read(protocol) as ThriftSpecValue<S>);
      }
      protocol.readListEnd();
      return out;
    },
    write(protocol: Protocol, value: ThriftSpecValue<S>[]): void {
      protocol.writeListBegin(elemCodec.wireType, value.length);
      for (const item of value) elemCodec.write(protocol, item);
      protocol.writeListEnd();
    },
    defaultValue: () => [],
  });
}

/**
 * Create a {@link ThriftCodec} for a Thrift `set<T>`, decoded as a JS `Set`.
 */
export function thriftSet<S extends ThriftScalarType | ThriftCodec<any>>(
  element: S,
): ThriftCodec<Set<ThriftSpecValue<S>>> {
  const elemCodec = resolveCodec(element);
  return Object.freeze({
    wireType: TType.SET,
    read(protocol: Protocol): Set<ThriftSpecValue<S>> {
      const header = protocol.readSetBegin();
      const out = new Set<ThriftSpecValue<S>>();
      for (let i = 0; i < header.size; i++) {
        out.add(elemCodec.read(protocol) as ThriftSpecValue<S>);
      }
      protocol.readSetEnd();
      return out;
    },
    write(protocol: Protocol, value: Set<ThriftSpecValue<S>>): void {
      protocol.writeSetBegin(elemCodec.wireType, value.size);
      for (const item of value) elemCodec.write(protocol, item);
      protocol.writeSetEnd();
    },
    defaultValue: () => new Set<ThriftSpecValue<S>>(),
  });
}

/**
 * Create a {@link ThriftCodec} for a Thrift `map<K, V>`, decoded as a JS `Map`.
 */
export function thriftMap<
  K extends ThriftScalarType | ThriftCodec<any>,
  V extends ThriftScalarType | ThriftCodec<any>,
>(key: K, value: V): ThriftCodec<Map<ThriftSpecValue<K>, ThriftSpecValue<V>>> {
  const keyCodec = resolveCodec(key);
  const valCodec = resolveCodec(value);
  return Object.freeze({
    wireType: TType.MAP,
    read(protocol: Protocol): Map<ThriftSpecValue<K>, ThriftSpecValue<V>> {
      const header = protocol.readMapBegin();
      const out = new Map<ThriftSpecValue<K>, ThriftSpecValue<V>>();
      for (let i = 0; i < header.size; i++) {
        const k = keyCodec.read(protocol) as ThriftSpecValue<K>;
        const v = valCodec.read(protocol) as ThriftSpecValue<V>;
        out.set(k, v);
      }
      protocol.readMapEnd();
      return out;
    },
    write(protocol: Protocol, map: Map<ThriftSpecValue<K>, ThriftSpecValue<V>>): void {
      protocol.writeMapBegin(keyCodec.wireType, valCodec.wireType, map.size);
      for (const [k, v] of map) {
        keyCodec.write(protocol, k);
        valCodec.write(protocol, v);
      }
      protocol.writeMapEnd();
    },
    defaultValue: () => new Map<ThriftSpecValue<K>, ThriftSpecValue<V>>(),
  });
}

interface CompiledField {
  readonly key: string;
  readonly id: number;
  readonly codec: ThriftCodec<any>;
  readonly required: boolean;
  readonly hasDefault: boolean;
  readonly defaultValue: unknown;
}

function evalFieldDefault(field: CompiledField): unknown {
  if (field.hasDefault) {
    return typeof field.defaultValue === 'function'
      ? (field.defaultValue as () => unknown)()
      : field.defaultValue;
  }
  if (field.codec.defaultValue !== undefined) return field.codec.defaultValue();
  return undefined;
}

/**
 * Compile a declarative Thrift struct schema into a reusable
 * {@link ThriftStructCodec}.
 *
 * Fields are validated once at definition time (unique positive 16-bit ids)
 * and sorted by ascending field id so compact-protocol delta encoding stays
 * minimal and deterministic. Unknown fields and fields whose wire type does
 * not match the schema are skipped via `skip()`.
 *
 * ```ts no_run
 * import { defineStruct, thriftList, CompactProtocol } from 'fino:format/thrift';
 *
 * interface Record {
 *   id: number;
 *   tags: string[];
 *   note?: string;
 * }
 *
 * const RecordCodec = defineStruct<Record>({
 *   id: { id: 1, type: 'i32', required: true },
 *   tags: { id: 2, type: thriftList('string'), required: true },
 *   note: { id: 3, type: 'string', optional: true },
 * });
 *
 * const bytes = RecordCodec.encode({ id: 7, tags: ['a', 'b'] }, CompactProtocol);
 * const decoded = RecordCodec.decode(bytes, CompactProtocol);
 * ```
 */
export function defineStruct<T extends object>(
  schema: ThriftStructSchema<T>,
  options: ThriftStructOptions = {},
): ThriftStructCodec<T> {
  const lenient = options.lenient ?? false;
  const structName = options.name;
  const fields: CompiledField[] = [];
  const byId = new Map<number, CompiledField>();

  for (const key of Object.keys(schema)) {
    const desc = (schema as Record<string, ThriftFieldDescriptor<unknown>>)[key]!;
    if (!Number.isInteger(desc.id) || desc.id < 1 || desc.id > 32767) {
      throw new RangeError(
        `thrift: field '${key}' id must be an integer in 1..32767; got ${String(desc.id)}`,
      );
    }
    if (byId.has(desc.id)) {
      throw new TypeError(`thrift: duplicate field id ${desc.id} on field '${key}'`);
    }
    if (desc.required && desc.optional) {
      throw new TypeError(`thrift: field '${key}' cannot be both required and optional`);
    }
    const compiled: CompiledField = {
      key,
      id: desc.id,
      codec: resolveCodec(desc.type as ThriftScalarType | ThriftCodec<any>),
      required: desc.required === true,
      hasDefault: Object.hasOwn(desc, 'default'),
      defaultValue: desc.default,
    };
    fields.push(compiled);
    byId.set(desc.id, compiled);
  }

  fields.sort((a, b) => a.id - b.id);

  function read(protocol: Protocol): T {
    const out: Record<string, unknown> = {};
    protocol.readStructBegin();
    for (;;) {
      const header = protocol.readFieldBegin();
      if (header.type === TType.STOP) break;
      const field = byId.get(header.id);
      if (field !== undefined && header.type === field.codec.wireType) {
        out[field.key] = field.codec.read(protocol);
      } else {
        skip(protocol, header.type);
      }
      protocol.readFieldEnd();
    }
    protocol.readStructEnd();

    for (const field of fields) {
      if (Object.hasOwn(out, field.key)) continue;
      if (field.required) {
        if (!lenient && !field.hasDefault) {
          const detail = `missing required field '${field.key}' (id ${field.id})`;
          throw new ThriftError(`Malformed thrift: ${detail}`, {
            detail,
            format: 'thrift',
            offset: protocol.position(),
            source: new Uint8Array(0),
          });
        }
        out[field.key] = evalFieldDefault(field);
      } else if (field.hasDefault) {
        out[field.key] = evalFieldDefault(field);
      }
    }
    return out as T;
  }

  function write(protocol: Protocol, value: T): void {
    const record = value as Record<string, unknown>;
    protocol.writeStructBegin(structName);
    for (const field of fields) {
      const item = record[field.key];
      if (item === undefined) {
        if (field.required) {
          throw new TypeError(`thrift: missing required field '${field.key}' (id ${field.id})`);
        }
        continue;
      }
      protocol.writeFieldBegin(field.key, field.codec.wireType, field.id);
      field.codec.write(protocol, item);
      protocol.writeFieldEnd();
    }
    protocol.writeFieldStop();
    protocol.writeStructEnd();
  }

  function defaultValue(): T {
    const out: Record<string, unknown> = {};
    for (const field of fields) {
      if (field.required || field.hasDefault) {
        out[field.key] = evalFieldDefault(field);
      }
    }
    return out as T;
  }

  return Object.freeze({
    wireType: TType.STRUCT,
    read,
    write,
    defaultValue,
    encode(value: T, ProtocolCtor: ProtocolConstructor = CompactProtocol): Uint8Array {
      const protocol = new ProtocolCtor();
      write(protocol, value);
      return protocol.bytes();
    },
    decode(bytes: Uint8Array, ProtocolCtor: ProtocolConstructor = CompactProtocol): T {
      const protocol = new ProtocolCtor(bytes);
      return read(protocol);
    },
  });
}
