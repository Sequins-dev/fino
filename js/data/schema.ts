/**
 * fino:data/schema — one place to convert between Arrow schemas, JSON Schema
 * (including `fino:validate` builders), and SQL column types.
 *
 * Every bridge goes through Arrow, the richest of the three type systems, so
 * a pair that is not converted directly composes from two calls:
 *
 * - `toJsonSchema(schema)` / `fromJsonSchema(schema)` convert Arrow schemas,
 *   fields, and types to and from JSON Schema. `fromJsonSchema` also accepts
 *   any `fino:validate` builder.
 * - `toSqlType(type, dialect)` / `fromSqlType(declared, dialect)` convert an
 *   Arrow type to and from a column type in SQLite or PostgreSQL DDL.
 * - `fromPostgresOid(oid)` maps the type OID in a PostgreSQL `RowDescription`
 *   to an Arrow type.
 *
 * ```ts
 * import { Field, Schema, int32, utf8 } from 'fino:data/arrow';
 * import { fromJsonSchema, toJsonSchema, toSqlType } from 'fino:data/schema';
 * import { v } from 'fino:validate';
 *
 * const users = new Schema([new Field('id', int32(), false), new Field('name', utf8())]);
 * const json = toJsonSchema(users);
 * // { type: 'object', properties: { id: { type: 'integer', … }, name: { type: ['string', 'null'] } }, required: ['id'] }
 * const back = fromJsonSchema(v.object({ id: v.integer(), name: v.string().optional() }));
 * const ddl = users.fields.map((f) => `${f.name} ${toSqlType(f.type, 'postgres')}`);
 * // ['id INTEGER', 'name TEXT']
 * ```
 *
 * ## Fidelity
 *
 * Integer widths up to 32 bits round-trip through JSON Schema
 * `minimum`/`maximum`. Temporal types use the JSON Schema `date`, `time`,
 * and `date-time` formats, binary types use `contentEncoding: 'base64'`, and
 * decimals are exact strings with `format: 'decimal'`. Where those keywords
 * cannot say which Arrow type a value had (a decimal's precision and scale, a
 * timestamp's unit and zone, `uint64`, a duration's unit, `float32`,
 * `date64`, `time32`, a fixed binary width, a large or view string),
 * `toJsonSchema` adds an `x-arrow-type` keyword such as
 * `{ kind: 'decimal', precision: 10, scale: 2, bitWidth: 128 }`, and
 * `fromJsonSchema` restores the exact type from it. Without that hint,
 * `date-time` reads as a UTC microsecond timestamp and `format: 'decimal'` as
 * `utf8`. `fromJsonSchema` also treats a `null` enum member and OpenAPI 3.0
 * `nullable: true` as making a field nullable. Dictionary and run-end encodings disappear
 * (their value type is converted). A type with no counterpart throws
 * `TypeError` naming the type, rather than guessing.
 */
import {
  Field,
  Schema,
  TimeUnit,
  IntervalUnit,
  type DataType,
  binary,
  binaryView,
  bool,
  date32,
  date64,
  decimal,
  duration,
  fixedSizeBinary,
  fixedSizeList,
  float16,
  float32,
  float64,
  formatType,
  intType,
  interval,
  largeBinary,
  largeUtf8,
  list,
  map,
  nullType,
  struct,
  time32,
  time64,
  timestamp,
  typeEquals,
  uint32,
  utf8,
  utf8View,
} from 'fino:data/arrow';
import { normalizeSchema, type JsonSchema, type SchemaLike } from 'fino:validate';

/** SQL dialects understood by `toSqlType()` and `fromSqlType()`. */
export type SqlDialect = 'sqlite' | 'postgres';

// Narrowest first, so bounds that are not an exact type range pick the
// smallest type that holds them.
const INT_RANGES: Record<string, [number, number]> = {
  i8: [-128, 127],
  u8: [0, 255],
  i16: [-32_768, 32_767],
  u16: [0, 65_535],
  i32: [-2_147_483_648, 2_147_483_647],
  u32: [0, 4_294_967_295],
};

function unsupported(type: DataType, target: string): TypeError {
  return new TypeError(`Arrow type ${formatType(type)} has no ${target} equivalent`);
}

function withNull(schema: JsonSchema): JsonSchema {
  const type = schema.type;
  if (typeof type === 'string') return { ...schema, type: [type, 'null'] };
  if (Array.isArray(type))
    return type.includes('null') ? schema : { ...schema, type: [...type, 'null'] };
  return { anyOf: [schema, { type: 'null' }] };
}

function fieldJsonSchema(field: Field): JsonSchema {
  const schema = typeJsonSchema(field.type);
  return field.nullable && field.type.kind !== 'null' ? withNull(schema) : schema;
}

function structJsonSchema(fields: readonly Field[]): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const field of fields) {
    properties[field.name] = fieldJsonSchema(field);
    if (!field.nullable) required.push(field.name);
  }
  return { type: 'object', properties, required, additionalProperties: false };
}

/** JSON Schema keyword that records the exact Arrow type of a scalar. */
const ARROW_TYPE_KEY = 'x-arrow-type';

// Scalar parameters that identify an Arrow type exactly; typeId is implied by
// kind. Nested types carry their detail in their children instead.
const HINT_PARAMS: Partial<Record<DataType['kind'], readonly string[]>> = {
  int: ['bitWidth', 'signed'],
  float: ['precision'],
  decimal: ['precision', 'scale', 'bitWidth'],
  date: ['unit'],
  time: ['unit', 'bitWidth'],
  timestamp: ['unit', 'timezone'],
  duration: ['unit'],
  interval: ['unit'],
  fixedsizebinary: ['byteWidth'],
  utf8: [],
  largeutf8: [],
  utf8view: [],
  binary: [],
  largebinary: [],
  binaryview: [],
};

function typeJsonSchema(type: DataType): JsonSchema {
  const schema = plainJsonSchema(type);
  const params = HINT_PARAMS[type.kind];
  // Record the exact type only where reading the plain schema back would
  // produce a different one, so ordinary schemas stay free of extensions.
  if (params === undefined || typeEquals(jsonType(schema, ''), type)) return schema;
  const hint: Record<string, unknown> = { kind: type.kind };
  for (const key of params) hint[key] = (type as unknown as Record<string, unknown>)[key];
  return { ...schema, [ARROW_TYPE_KEY]: hint };
}

function plainJsonSchema(type: DataType): JsonSchema {
  switch (type.kind) {
    case 'null':
      return { type: 'null' };
    case 'bool':
      return { type: 'boolean' };
    case 'int': {
      const range = INT_RANGES[`${type.signed ? 'i' : 'u'}${type.bitWidth}`];
      if (range) return { type: 'integer', minimum: range[0], maximum: range[1] };
      return type.signed ? { type: 'integer' } : { type: 'integer', minimum: 0 };
    }
    case 'float':
      return { type: 'number' };
    case 'decimal':
      // Decimal values exceed float64 precision; keep them as exact strings.
      return { type: 'string', format: 'decimal' };
    case 'date':
      return { type: 'string', format: 'date' };
    case 'time':
      return { type: 'string', format: 'time' };
    case 'timestamp':
      return { type: 'string', format: 'date-time' };
    case 'duration':
      return { type: 'integer' };
    case 'interval':
      return { type: 'string', format: 'duration' };
    case 'utf8':
    case 'largeutf8':
    case 'utf8view':
      return { type: 'string' };
    case 'binary':
    case 'largebinary':
    case 'binaryview':
      return { type: 'string', contentEncoding: 'base64' };
    case 'fixedsizebinary':
      return { type: 'string', contentEncoding: 'base64' };
    case 'list':
    case 'largelist':
    case 'listview':
    case 'largelistview':
      return { type: 'array', items: fieldJsonSchema(type.child) };
    case 'fixedsizelist':
      return {
        type: 'array',
        items: fieldJsonSchema(type.child),
        minItems: type.listSize,
        maxItems: type.listSize,
      };
    case 'struct':
      return structJsonSchema(type.children);
    case 'map': {
      const [key, value] = type.child.type.kind === 'struct' ? type.child.type.children : [];
      if (!key || !value || !isUtf8(key.type)) throw unsupported(type, 'JSON Schema');
      return { type: 'object', additionalProperties: fieldJsonSchema(value) };
    }
    case 'union':
      return { anyOf: type.children.map(fieldJsonSchema) };
    case 'dictionary':
      return typeJsonSchema(type.valueType);
    case 'runendencoded':
      return typeJsonSchema(type.values.type);
  }
}

function isUtf8(type: DataType): boolean {
  return type.kind === 'utf8' || type.kind === 'largeutf8' || type.kind === 'utf8view';
}

/**
 * Convert an Arrow schema, field, or type to JSON Schema.
 *
 * A `Schema` becomes an object schema whose `required` list holds the
 * non-nullable fields; a nullable `Field` adds `'null'` to its type. Throws
 * `TypeError` for a map with non-string keys, which JSON objects cannot hold.
 *
 * ```ts
 * import { Schema, Field, float64 } from 'fino:data/arrow';
 * import { toJsonSchema } from 'fino:data/schema';
 *
 * toJsonSchema(new Schema([new Field('score', float64(), false)]));
 * // { type: 'object', properties: { score: { type: 'number' } }, required: ['score'], additionalProperties: false }
 * ```
 */
export function toJsonSchema(input: Schema | Field | DataType): JsonSchema {
  if (input instanceof Schema) return structJsonSchema(input.fields);
  if (input instanceof Field) return fieldJsonSchema(input);
  return typeJsonSchema(input);
}

interface Resolved {
  schema: JsonSchema;
  nullable: boolean;
}

function resolveNullable(schema: JsonSchema): Resolved {
  if (typeof schema.nullable === 'boolean') {
    // OpenAPI 3.0 spells "or null" as a sibling `nullable` keyword.
    const { nullable, ...rest } = schema;
    const inner = resolveNullable(rest);
    return { schema: inner.schema, nullable: nullable || inner.nullable };
  }
  if (Array.isArray(schema.enum) && schema.enum.includes(null) && schema.enum.length > 1) {
    const inner = resolveNullable({ ...schema, enum: schema.enum.filter((v) => v !== null) });
    return { schema: inner.schema, nullable: true };
  }
  const type = schema.type;
  if (Array.isArray(type) && type.includes('null')) {
    const rest = type.filter((t) => t !== 'null');
    return { schema: { ...schema, type: rest.length === 1 ? rest[0] : rest }, nullable: true };
  }
  for (const key of ['anyOf', 'oneOf'] as const) {
    const options = schema[key];
    if (!Array.isArray(options)) continue;
    const others = (options as JsonSchema[]).filter((option) => option.type !== 'null');
    if (others.length === options.length - 1 && others.length === 1)
      return { schema: others[0]!, nullable: true };
  }
  return { schema, nullable: false };
}

function jsonIntType(schema: JsonSchema): DataType {
  const min = typeof schema.minimum === 'number' ? schema.minimum : undefined;
  const max = typeof schema.maximum === 'number' ? schema.maximum : undefined;
  if (min !== undefined && max !== undefined) {
    const ranges = Object.entries(INT_RANGES);
    const match =
      ranges.find(([, [lo, hi]]) => min === lo && max === hi) ??
      ranges.find(([, [lo, hi]]) => min >= lo && max <= hi);
    if (match) return intType(Number(match[0].slice(1)), match[0][0] === 'i');
  }
  return intType(64, true);
}

function jsonType(schema: JsonSchema, path: string): DataType {
  if (ARROW_TYPE_KEY in schema) return hintedType(schema[ARROW_TYPE_KEY], path);
  if ('const' in schema) return constType(schema.const, path);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const kinds = new Set(schema.enum.map((value) => constType(value, path).kind));
    if (kinds.size === 1) return constType(schema.enum[0], path);
  }
  const type = schema.type;
  if (Array.isArray(type)) {
    if (type.length === 1) return jsonType({ ...schema, type: type[0] }, path);
    if (type.length === 2 && type.includes('integer') && type.includes('number')) return float64();
    throw new TypeError(`JSON Schema at ${path} allows several types ${JSON.stringify(type)}`);
  }
  switch (type) {
    case 'null':
      return nullType();
    case 'boolean':
      return bool();
    case 'integer':
      return jsonIntType(schema);
    case 'number':
      return float64();
    case 'string':
      return stringType(schema);
    case 'array':
      return arrayType(schema, path);
    case 'object':
      return objectType(schema, path);
  }
  throw new TypeError(`JSON Schema at ${path} has no Arrow equivalent`);
}

function isTimeUnit(value: unknown): value is number {
  return (
    value === TimeUnit.SECOND ||
    value === TimeUnit.MILLISECOND ||
    value === TimeUnit.MICROSECOND ||
    value === TimeUnit.NANOSECOND
  );
}

function hintedType(hint: unknown, path: string): DataType {
  const invalid = () =>
    new TypeError(
      `JSON Schema ${ARROW_TYPE_KEY} at ${path || '(root)'} is not a valid scalar Arrow type: ${JSON.stringify(hint)}`,
    );
  if (hint === null || typeof hint !== 'object') throw invalid();
  const h = hint as Record<string, unknown>;
  const count = (key: string, min: number, max: number): number => {
    const value = h[key];
    if (!Number.isInteger(value) || (value as number) < min || (value as number) > max)
      throw invalid();
    return value as number;
  };
  const unit = (): number => {
    if (!isTimeUnit(h.unit)) throw invalid();
    return h.unit;
  };
  switch (h.kind) {
    case 'int': {
      const bitWidth = count('bitWidth', 8, 64);
      if (![8, 16, 32, 64].includes(bitWidth) || typeof h.signed !== 'boolean') throw invalid();
      return intType(bitWidth, h.signed);
    }
    case 'float':
      return [float16, float32, float64][count('precision', 0, 2)]!();
    case 'decimal': {
      const bitWidth = count('bitWidth', 32, 256);
      if (bitWidth !== 32 && bitWidth !== 64 && bitWidth !== 128 && bitWidth !== 256)
        throw invalid();
      const precision = count('precision', 1, 76);
      return decimal(precision, count('scale', 0, precision), bitWidth);
    }
    case 'date':
      return count('unit', 0, 1) === 0 ? date32() : date64();
    case 'time': {
      const bitWidth = count('bitWidth', 32, 64);
      const value = unit();
      if (bitWidth === 32 && value <= TimeUnit.MILLISECOND) return time32(value);
      if (bitWidth === 64 && value >= TimeUnit.MICROSECOND) return time64(value);
      throw invalid();
    }
    case 'timestamp':
      if (h.timezone !== null && typeof h.timezone !== 'string') throw invalid();
      return timestamp(unit(), h.timezone);
    case 'duration':
      return duration(unit());
    case 'interval':
      return interval(count('unit', 0, 2));
    case 'fixedsizebinary':
      return fixedSizeBinary(count('byteWidth', 1, 2 ** 31 - 1));
    case 'utf8':
      return utf8();
    case 'largeutf8':
      return largeUtf8();
    case 'utf8view':
      return utf8View();
    case 'binary':
      return binary();
    case 'largebinary':
      return largeBinary();
    case 'binaryview':
      return binaryView();
  }
  throw invalid();
}

function constType(value: unknown, path: string): DataType {
  if (value === null) return nullType();
  if (typeof value === 'boolean') return bool();
  if (typeof value === 'string') return utf8();
  if (typeof value === 'number') return Number.isInteger(value) ? intType(64, true) : float64();
  throw new TypeError(`JSON Schema const/enum at ${path} has no Arrow equivalent`);
}

function stringType(schema: JsonSchema): DataType {
  if (schema.contentEncoding === 'base64') return binary();
  switch (schema.format) {
    case 'date':
      return date32();
    case 'time':
      return time64(TimeUnit.MICROSECOND);
    case 'date-time':
      return timestamp(TimeUnit.MICROSECOND, 'UTC');
    case 'duration':
      return interval(IntervalUnit.MONTH_DAY_NANO);
  }
  return utf8();
}

function arrayType(schema: JsonSchema, path: string): DataType {
  const items = schema.items;
  if (items === undefined || items === true || typeof items !== 'object' || Array.isArray(items))
    throw new TypeError(`JSON Schema array at ${path} needs a single "items" schema`);
  const child = jsonField('item', items as JsonSchema, `${path}[]`, false);
  const size = schema.minItems;
  if (typeof size === 'number' && size > 0 && schema.maxItems === size)
    return fixedSizeList(size, child);
  return list(child);
}

function objectType(schema: JsonSchema, path: string): DataType {
  const properties = schema.properties;
  if (properties && typeof properties === 'object') return struct(objectFields(schema, path));
  const extra = schema.additionalProperties;
  if (extra && typeof extra === 'object') {
    const value = jsonField('value', extra as JsonSchema, `${path}.*`, false);
    return map(new Field('entries', struct([new Field('key', utf8(), false), value]), false));
  }
  throw new TypeError(`JSON Schema object at ${path} needs "properties" or "additionalProperties"`);
}

function objectFields(schema: JsonSchema, path: string): Field[] {
  const properties = schema.properties as Record<string, JsonSchema>;
  const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
  return Object.entries(properties).map(([name, property]) =>
    jsonField(name, property, path ? `${path}.${name}` : name, !required.has(name)),
  );
}

function jsonField(name: string, schema: JsonSchema, path: string, optional: boolean): Field {
  const { schema: inner, nullable } = resolveNullable(normalizeSchema(schema));
  const type = jsonType(inner, path);
  return new Field(name, type, optional || nullable || type.kind === 'null');
}

/**
 * Convert an object JSON Schema, or a `fino:validate` builder, to an Arrow
 * schema.
 *
 * Each property becomes a field; it is nullable unless it is `required` and
 * its type excludes `null`. Throws `TypeError` naming the property path when
 * the root is not an object with `properties` or when a property has no Arrow
 * equivalent (for example a union of unrelated types).
 *
 * ```ts
 * import { fromJsonSchema } from 'fino:data/schema';
 * import { v } from 'fino:validate';
 *
 * const schema = fromJsonSchema(v.object({ id: v.integer(), tags: v.array(v.string()) }));
 * schema.fields.map((f) => f.type.kind); // ['int', 'list']
 * ```
 */
export function fromJsonSchema(schema: SchemaLike): Schema {
  const root = normalizeSchema(schema);
  if (root.type !== 'object' || !root.properties || typeof root.properties !== 'object')
    throw new TypeError('JSON Schema root must be an object schema with "properties"');
  return new Schema(objectFields(root, ''));
}

/**
 * Return the column type to declare for an Arrow type in SQLite or PostgreSQL
 * DDL.
 *
 * SQLite gets one of its storage affinities (`INTEGER`, `REAL`, `TEXT`,
 * `BLOB`, `NUMERIC`); booleans are `INTEGER` and temporal values `TEXT`.
 * PostgreSQL gets the narrowest native type, `T[]` for lists of scalars, and
 * `JSONB` for structs and maps. Throws `TypeError` for types with no column
 * representation (null, union).
 *
 * ```ts
 * import { int16, timestamp, TimeUnit } from 'fino:data/arrow';
 * import { toSqlType } from 'fino:data/schema';
 *
 * toSqlType(int16(), 'postgres'); // 'SMALLINT'
 * toSqlType(timestamp(TimeUnit.MICROSECOND, 'UTC'), 'postgres'); // 'TIMESTAMPTZ'
 * toSqlType(int16(), 'sqlite'); // 'INTEGER'
 * ```
 */
export function toSqlType(type: DataType, dialect: SqlDialect): string {
  return dialect === 'sqlite' ? sqliteType(type) : postgresType(type);
}

function sqliteType(type: DataType): string {
  switch (type.kind) {
    case 'bool':
    case 'int':
    case 'duration':
      return 'INTEGER';
    case 'float':
      return 'REAL';
    case 'decimal':
      return 'NUMERIC';
    case 'binary':
    case 'largebinary':
    case 'binaryview':
    case 'fixedsizebinary':
      return 'BLOB';
    case 'utf8':
    case 'largeutf8':
    case 'utf8view':
    case 'date':
    case 'time':
    case 'timestamp':
    case 'interval':
    case 'list':
    case 'largelist':
    case 'listview':
    case 'largelistview':
    case 'fixedsizelist':
    case 'struct':
    case 'map':
      return 'TEXT';
    case 'dictionary':
      return sqliteType(type.valueType);
    case 'runendencoded':
      return sqliteType(type.values.type);
  }
  throw unsupported(type, 'SQLite column');
}

function postgresType(type: DataType): string {
  switch (type.kind) {
    case 'bool':
      return 'BOOLEAN';
    case 'int':
      if (type.bitWidth <= 16 && (type.signed || type.bitWidth === 8)) return 'SMALLINT';
      if (type.bitWidth <= 32 && (type.signed || type.bitWidth <= 16)) return 'INTEGER';
      if (type.signed || type.bitWidth <= 32) return 'BIGINT';
      return 'NUMERIC(20, 0)';
    case 'float':
      return type.precision === 2 ? 'DOUBLE PRECISION' : 'REAL';
    case 'decimal':
      return `NUMERIC(${type.precision}, ${type.scale})`;
    case 'date':
      return 'DATE';
    case 'time':
      return 'TIME';
    case 'timestamp':
      return type.timezone === null ? 'TIMESTAMP' : 'TIMESTAMPTZ';
    case 'duration':
    case 'interval':
      return 'INTERVAL';
    case 'utf8':
    case 'largeutf8':
    case 'utf8view':
      return 'TEXT';
    case 'binary':
    case 'largebinary':
    case 'binaryview':
    case 'fixedsizebinary':
      return 'BYTEA';
    case 'list':
    case 'largelist':
    case 'listview':
    case 'largelistview':
    case 'fixedsizelist': {
      const element = postgresType(type.child.type);
      return element.endsWith('[]') || element === 'JSONB' ? 'JSONB' : `${element}[]`;
    }
    case 'struct':
    case 'map':
      return 'JSONB';
    case 'dictionary':
      return postgresType(type.valueType);
    case 'runendencoded':
      return postgresType(type.values.type);
  }
  throw unsupported(type, 'PostgreSQL column');
}

/**
 * Return the Arrow type for a declared SQL column type.
 *
 * For SQLite, the declared type follows SQLite's affinity rules (a name
 * containing `INT` is an integer, `CHAR`/`CLOB`/`TEXT` text, `BLOB` or no type
 * binary, `REAL`/`FLOA`/`DOUB` floating point) with `BOOL` recognised as a
 * boolean; anything else has NUMERIC affinity and maps to `float64`. For
 * PostgreSQL, standard names and aliases are recognised, including
 * `NUMERIC(p, s)`, `TIMESTAMP WITH TIME ZONE`, `VARCHAR(n)`, and `T[]`; an
 * unknown name maps to `utf8`, matching the driver's text decoding.
 *
 * ```ts
 * import { fromSqlType } from 'fino:data/schema';
 *
 * fromSqlType('VARCHAR(40)', 'sqlite').kind; // 'utf8'
 * fromSqlType('numeric(10,2)', 'postgres'); // decimal(10, 2)
 * fromSqlType('int4[]', 'postgres').kind; // 'list'
 * ```
 */
export function fromSqlType(declared: string, dialect: SqlDialect): DataType {
  return dialect === 'sqlite' ? fromSqliteType(declared) : fromPostgresType(declared);
}

/** A SQLite column type affinity. */
export type SqliteAffinity = 'INTEGER' | 'TEXT' | 'BLOB' | 'REAL' | 'NUMERIC';

/**
 * Return the SQLite type affinity of a declared column type, following the
 * rules of section 3.1 of SQLite's datatype documentation, applied in order.
 *
 * ```ts
 * import { sqliteAffinity } from 'fino:data/schema';
 *
 * sqliteAffinity('VARCHAR(20)'); // 'TEXT'
 * sqliteAffinity('DATETIME'); // 'NUMERIC'
 * ```
 */
export function sqliteAffinity(declared: string): SqliteAffinity {
  const name = declared.toUpperCase();
  if (name.includes('INT')) return 'INTEGER';
  if (name.includes('CHAR') || name.includes('CLOB') || name.includes('TEXT')) return 'TEXT';
  if (name.includes('BLOB') || name.trim() === '') return 'BLOB';
  if (name.includes('REAL') || name.includes('FLOA') || name.includes('DOUB')) return 'REAL';
  return 'NUMERIC';
}

function fromSqliteType(declared: string): DataType {
  switch (sqliteAffinity(declared)) {
    case 'INTEGER':
      return intType(64, true);
    case 'TEXT':
      return utf8();
    case 'BLOB':
      return binary();
    case 'REAL':
      return float64();
  }
  // The remaining names have NUMERIC affinity; recognise the conventional
  // declarations whose values are not plain numbers.
  const name = declared.toUpperCase();
  if (name.includes('BOOL')) return bool();
  if (name.includes('JSON')) return utf8();
  if (name.includes('DATETIME') || name.includes('TIMESTAMP'))
    return timestamp(TimeUnit.MICROSECOND, null);
  if (name.trim() === 'DATE') return date32();
  const numeric = /^\s*(?:NUMERIC|DECIMAL)\s*\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)\s*$/.exec(name);
  // Out-of-range declarations keep plain NUMERIC affinity.
  if (numeric) return decimalType(Number(numeric[1]), Number(numeric[2] ?? 0)) ?? float64();
  return float64();
}

/**
 * The Arrow decimal for a SQL NUMERIC(precision, scale), or null when no Arrow
 * decimal holds it (precision outside 1..76, or scale outside 0..precision).
 */
function decimalType(precision: number, scale: number): DataType | null {
  if (precision < 1 || precision > 76 || scale < 0 || scale > precision) return null;
  return decimal(precision, scale, precision > 38 ? 256 : 128);
}

const POSTGRES_NAMES: Record<string, () => DataType> = {
  bool: () => bool(),
  boolean: () => bool(),
  int2: () => intType(16, true),
  smallint: () => intType(16, true),
  smallserial: () => intType(16, true),
  int: () => intType(32, true),
  int4: () => intType(32, true),
  integer: () => intType(32, true),
  serial: () => intType(32, true),
  int8: () => intType(64, true),
  bigint: () => intType(64, true),
  bigserial: () => intType(64, true),
  oid: () => uint32(),
  real: () => float32(),
  float4: () => float32(),
  float8: () => float64(),
  'double precision': () => float64(),
  float: () => float64(),
  bytea: () => binary(),
  date: () => date32(),
  time: () => time64(TimeUnit.MICROSECOND),
  'time without time zone': () => time64(TimeUnit.MICROSECOND),
  timestamp: () => timestamp(TimeUnit.MICROSECOND, null),
  'timestamp without time zone': () => timestamp(TimeUnit.MICROSECOND, null),
  timestamptz: () => timestamp(TimeUnit.MICROSECOND, 'UTC'),
  'timestamp with time zone': () => timestamp(TimeUnit.MICROSECOND, 'UTC'),
  interval: () => interval(IntervalUnit.MONTH_DAY_NANO),
};

function fromPostgresType(declared: string): DataType {
  const name = declared.trim().toLowerCase().replace(/\s+/g, ' ');
  if (name.endsWith('[]')) {
    return list(new Field('item', fromPostgresType(name.slice(0, -2)), true));
  }
  const numeric = /^(?:numeric|decimal)\s*(?:\((\d+)\s*(?:,\s*(\d+))?\))?$/.exec(name);
  if (numeric) {
    // Unconstrained NUMERIC keeps any scale, which no fixed decimal holds;
    // keep its exact text instead of rounding to a guessed scale.
    if (numeric[1] === undefined) return utf8();
    // Like fromPostgresOid, keep exact text when no Arrow decimal fits.
    return (
      decimalType(Number(numeric[1]), numeric[2] === undefined ? 0 : Number(numeric[2])) ?? utf8()
    );
  }
  const base = name.replace(/\s*\(\d+(?:\s*,\s*\d+)?\)/, '');
  return (POSTGRES_NAMES[base] ?? utf8)();
}

const POSTGRES_OIDS: Record<number, string> = {
  16: 'bool',
  17: 'bytea',
  20: 'int8',
  21: 'int2',
  23: 'int4',
  26: 'oid',
  700: 'float4',
  701: 'float8',
  1082: 'date',
  1083: 'time',
  1114: 'timestamp',
  1184: 'timestamptz',
  1186: 'interval',
  1700: 'numeric',
};

const POSTGRES_ARRAY_OIDS: Record<number, number> = {
  1000: 16,
  1001: 17,
  1005: 21,
  1007: 23,
  1016: 20,
  1021: 700,
  1022: 701,
  1009: 25,
  1015: 1043,
  1182: 1082,
  1115: 1114,
  1185: 1184,
  1231: 1700,
};

/**
 * Return the Arrow type for a PostgreSQL type OID, as reported per column in
 * the wire protocol's `RowDescription`.
 *
 * Built-in scalar types and their one-dimensional arrays are recognised; text
 * types (`text`, `varchar`, `uuid`, `json`, …) and any unknown OID map to
 * `utf8`. Pass the column's type modifier (`atttypmod`) to recover a
 * `NUMERIC(p, s)` column's precision and scale; an unconstrained `NUMERIC`
 * (modifier `-1` or omitted) maps to `utf8` so no digits are lost.
 *
 * ```ts
 * import { fromPostgresOid } from 'fino:data/schema';
 *
 * fromPostgresOid(23).kind; // 'int' (int4)
 * fromPostgresOid(1007).kind; // 'list' (int4[])
 * fromPostgresOid(1700, ((10 << 16) | 2) + 4); // decimal(10, 2)
 * ```
 */
export function fromPostgresOid(oid: number, typeModifier = -1): DataType {
  const element = POSTGRES_ARRAY_OIDS[oid];
  if (element !== undefined)
    return list(new Field('item', fromPostgresOid(element, typeModifier), true));
  if (oid === NUMERIC_OID && typeModifier >= 4) {
    const packed = typeModifier - 4;
    const precision = (packed >> 16) & 0xffff;
    // PostgreSQL 15+ stores the scale as a signed 11-bit value.
    const scale = ((packed & 0x7ff) ^ 1024) - 1024;
    return decimalType(precision, scale) ?? utf8();
  }
  const name = POSTGRES_OIDS[oid];
  return name === undefined ? utf8() : fromPostgresType(name);
}

const NUMERIC_OID = 1700;
