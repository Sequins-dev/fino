/**
 * fino:data/schema: Arrow ↔ JSON Schema ↔ SQL column type bridges, plus the
 * shared `intType` factory the Arrow IPC and Parquet decoders now use.
 */
import { describe, it } from 'fino:test/test';
import * as arrow from 'fino:data/arrow';
import {
  Field,
  Schema,
  TimeUnit,
  IntervalUnit,
  type DataType,
  intType,
  typeEquals,
} from 'fino:data/arrow';
import { readParquet, writeParquet } from 'fino:data/parquet';
import {
  fromJsonSchema,
  fromPostgresOid,
  fromSqlType,
  toJsonSchema,
  toSqlType,
} from 'fino:data/schema';
import { normalizeSchema, v } from 'fino:validate';

const item = (type: DataType, nullable = true) => new Field('item', type, nullable);
const describeType = (type: DataType) => JSON.stringify(type, (_, value) => value);

function assertType(t: any, actual: DataType, expected: DataType, label: string): void {
  t.ok(
    typeEquals(actual, expected),
    `${label}: ${describeType(actual)} vs ${describeType(expected)}`,
  );
}

describe('intType', () => {
  it('builds every width and signedness like the named factories', (t) => {
    const named: [DataType, number, boolean][] = [
      [arrow.int8(), 8, true],
      [arrow.int16(), 16, true],
      [arrow.int32(), 32, true],
      [arrow.int64(), 64, true],
      [arrow.uint8(), 8, false],
      [arrow.uint16(), 16, false],
      [arrow.uint32(), 32, false],
      [arrow.uint64(), 64, false],
    ];
    for (const [expected, width, signed] of named) t.deepEqual(intType(width, signed), expected);
    t.throws(() => intType(24, true), RangeError);
  });

  it('still decodes every integer width from Arrow IPC and Parquet', (t) => {
    const types = [arrow.int8(), arrow.int16(), arrow.uint8(), arrow.uint16(), arrow.uint32()];
    const fields = types.map((type, i) => new Field(`c${i}`, type, false));
    const batch = new arrow.RecordBatch(
      new Schema(fields),
      types.map((type) => arrow.vectorFromArray([1, 2, 3], type)),
    );
    const ipc = arrow.tableFromIPC(arrow.tableToIPC(arrow.Table.from([batch]), { format: 'file' }));
    const parquet = readParquet(writeParquet(batch));
    for (let i = 0; i < types.length; i++) {
      assertType(t, ipc.schema.fields[i]!.type, types[i]!, `ipc c${i}`);
      assertType(t, parquet.schema.fields[i]!.type, types[i]!, `parquet c${i}`);
    }
  });
});

describe('toJsonSchema', () => {
  it('maps a schema to an object with required non-nullable fields', (t) => {
    const schema = new Schema([
      new Field('id', arrow.int32(), false),
      new Field('name', arrow.utf8()),
      new Field('none', arrow.nullType()),
    ]);
    t.deepEqual(toJsonSchema(schema), {
      type: 'object',
      properties: {
        id: { type: 'integer', minimum: -2_147_483_648, maximum: 2_147_483_647 },
        name: { type: ['string', 'null'] },
        none: { type: 'null' },
      },
      required: ['id'],
      additionalProperties: false,
    });
  });

  it('maps scalar, temporal, binary, and nested types', (t) => {
    const cases: [DataType, unknown][] = [
      [arrow.bool(), { type: 'boolean' }],
      [arrow.uint8(), { type: 'integer', minimum: 0, maximum: 255 }],
      [arrow.int64(), { type: 'integer' }],
      [
        arrow.uint64(),
        {
          type: 'integer',
          minimum: 0,
          'x-arrow-type': { kind: 'int', bitWidth: 64, signed: false },
        },
      ],
      [arrow.float32(), { type: 'number', 'x-arrow-type': { kind: 'float', precision: 1 } }],
      [
        arrow.decimal(10, 2),
        {
          type: 'string',
          format: 'decimal',
          'x-arrow-type': { kind: 'decimal', precision: 10, scale: 2, bitWidth: 128 },
        },
      ],
      [arrow.date32(), { type: 'string', format: 'date' }],
      [arrow.time64(TimeUnit.MICROSECOND), { type: 'string', format: 'time' }],
      [
        arrow.timestamp(TimeUnit.MILLISECOND, 'UTC'),
        {
          type: 'string',
          format: 'date-time',
          'x-arrow-type': { kind: 'timestamp', unit: 1, timezone: 'UTC' },
        },
      ],
      [arrow.duration(), { type: 'integer', 'x-arrow-type': { kind: 'duration', unit: 2 } }],
      [arrow.interval(IntervalUnit.MONTH_DAY_NANO), { type: 'string', format: 'duration' }],
      [arrow.largeUtf8(), { type: 'string', 'x-arrow-type': { kind: 'largeutf8' } }],
      [arrow.binary(), { type: 'string', contentEncoding: 'base64' }],
      [
        arrow.fixedSizeBinary(16),
        {
          type: 'string',
          contentEncoding: 'base64',
          'x-arrow-type': { kind: 'fixedsizebinary', byteWidth: 16 },
        },
      ],
      [arrow.list(item(arrow.utf8(), false)), { type: 'array', items: { type: 'string' } }],
      [
        arrow.fixedSizeList(3, item(arrow.float64(), false)),
        { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
      ],
      [
        arrow.struct([new Field('x', arrow.float64(), false)]),
        {
          type: 'object',
          properties: { x: { type: 'number' } },
          required: ['x'],
          additionalProperties: false,
        },
      ],
      [
        arrow.map(
          new Field(
            'entries',
            arrow.struct([
              new Field('key', arrow.utf8(), false),
              new Field('value', arrow.int64(), true),
            ]),
            false,
          ),
        ),
        { type: 'object', additionalProperties: { type: ['integer', 'null'] } },
      ],
      [arrow.dictionary(0, arrow.int32(), arrow.utf8()), { type: 'string' }],
      [
        arrow.union(
          0,
          [0, 1],
          [new Field('a', arrow.bool(), false), new Field('b', arrow.utf8(), false)],
        ),
        { anyOf: [{ type: 'boolean' }, { type: 'string' }] },
      ],
    ];
    for (const [type, expected] of cases) t.deepEqual(toJsonSchema(type), expected, type.kind);
    t.deepEqual(toJsonSchema(new Field('u', arrow.union(0, [0], [new Field('a', arrow.bool())]))), {
      anyOf: [{ anyOf: [{ type: ['boolean', 'null'] }] }, { type: 'null' }],
    });
  });

  it('rejects maps whose keys are not strings', (t) => {
    const intKeys = arrow.map(
      new Field(
        'entries',
        arrow.struct([new Field('key', arrow.int32(), false), new Field('value', arrow.utf8())]),
        false,
      ),
    );
    t.throws(() => toJsonSchema(intKeys), /map.*no JSON Schema equivalent/);
  });
});

describe('fromJsonSchema', () => {
  it('converts a fino:validate builder', (t) => {
    const schema = fromJsonSchema(
      v.object({
        id: v.integer(),
        name: v.string().optional(),
        score: v.number().nullable(),
        at: v.string().format('date-time'),
        tags: v.array(v.string()),
      }),
    );
    t.deepEqual(
      schema.fields.map((field) => [field.name, field.nullable]),
      [
        ['id', false],
        ['name', true],
        ['score', true],
        ['at', false],
        ['tags', false],
      ],
    );
    assertType(t, schema.fields[0]!.type, arrow.int64(), 'id');
    assertType(t, schema.fields[1]!.type, arrow.utf8(), 'name');
    assertType(t, schema.fields[2]!.type, arrow.float64(), 'score');
    assertType(t, schema.fields[3]!.type, arrow.timestamp(TimeUnit.MICROSECOND, 'UTC'), 'at');
    assertType(t, schema.fields[4]!.type, arrow.list(item(arrow.utf8(), false)), 'tags');
  });

  it('round-trips the types JSON Schema can express', (t) => {
    const original = new Schema([
      new Field('i8', arrow.int8(), false),
      new Field('u16', arrow.uint16(), false),
      new Field('i32', arrow.int32()),
      new Field('i64', arrow.int64(), false),
      new Field('f', arrow.float64()),
      new Field('b', arrow.bool(), false),
      new Field('s', arrow.utf8()),
      new Field('bin', arrow.binary()),
      new Field('d', arrow.date32()),
      new Field('ts', arrow.timestamp(TimeUnit.MICROSECOND, 'UTC')),
      new Field('vec', arrow.fixedSizeList(4, item(arrow.float64(), false)), false),
      new Field(
        'point',
        arrow.struct([new Field('x', arrow.int8(), false), new Field('label', arrow.utf8())]),
      ),
    ]);
    const back = fromJsonSchema(toJsonSchema(original));
    t.equal(back.fields.length, original.fields.length);
    for (let i = 0; i < original.fields.length; i++) {
      const expected = original.fields[i]!;
      const actual = back.fields[i]!;
      t.equal(actual.name, expected.name);
      t.equal(actual.nullable, expected.nullable, `${expected.name} nullable`);
      assertType(t, actual.type, expected.type, expected.name);
    }
  });

  it('handles enums, consts, maps, and integer-or-number unions', (t) => {
    const schema = fromJsonSchema({
      type: 'object',
      properties: {
        color: { enum: ['red', 'green'] },
        version: { const: 2 },
        counts: { type: 'object', additionalProperties: { type: 'integer' } },
        amount: { type: ['integer', 'number'] },
        maybe: { type: ['boolean', 'null'] },
      },
      required: ['color', 'version', 'counts', 'amount', 'maybe'],
    });
    const types = Object.fromEntries(schema.fields.map((f) => [f.name, f]));
    assertType(t, types.color!.type, arrow.utf8(), 'color');
    assertType(t, types.version!.type, arrow.int64(), 'version');
    t.equal(types.counts!.type.kind, 'map');
    assertType(t, types.amount!.type, arrow.float64(), 'amount');
    assertType(t, types.maybe!.type, arrow.bool(), 'maybe');
    t.equal(types.maybe!.nullable, true, 'type array with null is nullable even when required');
  });

  it('round-trips types JSON Schema cannot express through x-arrow-type hints', (t) => {
    const types: DataType[] = [
      arrow.decimal(10, 2),
      arrow.decimal(50, 4, 256),
      arrow.timestamp(TimeUnit.MICROSECOND),
      arrow.timestamp(TimeUnit.NANOSECOND, 'America/New_York'),
      arrow.timestamp(TimeUnit.MILLISECOND, 'UTC'),
      arrow.uint64(),
      arrow.duration(TimeUnit.SECOND),
      arrow.duration(),
      arrow.fixedSizeBinary(16),
      arrow.date64(),
      arrow.time32(TimeUnit.MILLISECOND),
      arrow.time64(TimeUnit.NANOSECOND),
      arrow.float32(),
      arrow.float16(),
      arrow.interval(IntervalUnit.YEAR_MONTH),
    ];
    for (const type of types) {
      const json = toJsonSchema(new Schema([new Field('x', type, true)]));
      assertType(t, fromJsonSchema(json).fields[0]!.type, type, describeType(type));
      t.ok(fromJsonSchema(json).fields[0]!.nullable, `${describeType(type)} stays nullable`);
    }
    t.deepEqual(toJsonSchema(arrow.decimal(10, 2)), {
      type: 'string',
      format: 'decimal',
      'x-arrow-type': { kind: 'decimal', precision: 10, scale: 2, bitWidth: 128 },
    });
    // Types that round-trip without help carry no hint.
    for (const type of [arrow.int64(), arrow.utf8(), arrow.float64(), arrow.date32()])
      t.equal('x-arrow-type' in toJsonSchema(type), false, describeType(type));
  });

  it('reads unhinted decimals as exact strings and rejects malformed hints', (t) => {
    const plain = fromJsonSchema({
      type: 'object',
      properties: { price: { type: 'string', format: 'decimal' } },
    });
    assertType(t, plain.fields[0]!.type, arrow.utf8(), 'unhinted decimal');
    t.throws(
      () =>
        fromJsonSchema({
          type: 'object',
          properties: { x: { type: 'string', 'x-arrow-type': { kind: 'decimal', precision: 0 } } },
        }),
      /x-arrow-type at x/,
    );
    t.throws(
      () =>
        fromJsonSchema({
          type: 'object',
          properties: { x: { type: 'string', 'x-arrow-type': { kind: 'list' } } },
        }),
      /x-arrow-type at x/,
    );
  });

  it('treats null enum members and OpenAPI nullable as nullable', (t) => {
    const schema = fromJsonSchema({
      type: 'object',
      properties: {
        mode: { enum: ['a', 'b', null] },
        typed: { type: 'string', enum: ['a', null] },
        legacy: { type: 'integer', nullable: true },
        strict: { type: 'integer', nullable: false },
      },
      required: ['mode', 'typed', 'legacy', 'strict'],
    });
    const [mode, typed, legacy, strict] = schema.fields;
    assertType(t, mode!.type, arrow.utf8(), 'enum with null');
    t.equal(mode!.nullable, true);
    assertType(t, typed!.type, arrow.utf8(), 'typed enum with null');
    t.equal(typed!.nullable, true);
    assertType(t, legacy!.type, arrow.int64(), 'nullable integer');
    t.equal(legacy!.nullable, true);
    t.equal(strict!.nullable, false);
  });

  it('accepts JSON Schemas whose properties include a key named "schema"', (t) => {
    const raw = {
      type: 'object',
      schema: 'https://example.com/custom',
      properties: { id: { type: 'integer' } },
    };
    t.equal(normalizeSchema(raw as never), raw);
    t.deepEqual(
      fromJsonSchema(raw as never).fields.map((f) => f.name),
      ['id'],
    );
  });

  it('names the failing path for schemas with no Arrow equivalent', (t) => {
    t.throws(() => fromJsonSchema(v.string()), /root must be an object/);
    t.throws(
      () => fromJsonSchema({ type: 'object', properties: { a: { type: ['string', 'boolean'] } } }),
      /at a allows several types/,
    );
    t.throws(
      () =>
        fromJsonSchema({
          type: 'object',
          properties: { outer: { type: 'object', properties: { list: { type: 'array' } } } },
        }),
      /array at outer\.list needs a single "items"/,
    );
    t.throws(
      () => fromJsonSchema({ type: 'object', properties: { any: {} } }),
      /at any has no Arrow equivalent/,
    );
  });
});

describe('SQL column types', () => {
  it('declares the narrowest PostgreSQL type and SQLite affinity', (t) => {
    const cases: [DataType, string, string][] = [
      [arrow.bool(), 'BOOLEAN', 'INTEGER'],
      [arrow.int8(), 'SMALLINT', 'INTEGER'],
      [arrow.uint8(), 'SMALLINT', 'INTEGER'],
      [arrow.int16(), 'SMALLINT', 'INTEGER'],
      [arrow.uint16(), 'INTEGER', 'INTEGER'],
      [arrow.int32(), 'INTEGER', 'INTEGER'],
      [arrow.uint32(), 'BIGINT', 'INTEGER'],
      [arrow.int64(), 'BIGINT', 'INTEGER'],
      [arrow.uint64(), 'NUMERIC(20, 0)', 'INTEGER'],
      [arrow.float32(), 'REAL', 'REAL'],
      [arrow.float64(), 'DOUBLE PRECISION', 'REAL'],
      [arrow.decimal(12, 3), 'NUMERIC(12, 3)', 'NUMERIC'],
      [arrow.date32(), 'DATE', 'TEXT'],
      [arrow.time64(TimeUnit.MICROSECOND), 'TIME', 'TEXT'],
      [arrow.timestamp(TimeUnit.MICROSECOND), 'TIMESTAMP', 'TEXT'],
      [arrow.timestamp(TimeUnit.MICROSECOND, 'UTC'), 'TIMESTAMPTZ', 'TEXT'],
      [arrow.duration(), 'INTERVAL', 'INTEGER'],
      [arrow.utf8(), 'TEXT', 'TEXT'],
      [arrow.binary(), 'BYTEA', 'BLOB'],
      [arrow.list(item(arrow.int32())), 'INTEGER[]', 'TEXT'],
      [arrow.list(item(arrow.list(item(arrow.int32())))), 'JSONB', 'TEXT'],
      [arrow.struct([new Field('a', arrow.int32())]), 'JSONB', 'TEXT'],
      [arrow.dictionary(0, arrow.int32(), arrow.utf8()), 'TEXT', 'TEXT'],
    ];
    for (const [type, postgres, sqlite] of cases) {
      t.equal(toSqlType(type, 'postgres'), postgres, `postgres ${describeType(type)}`);
      t.equal(toSqlType(type, 'sqlite'), sqlite, `sqlite ${describeType(type)}`);
    }
    t.throws(() => toSqlType(arrow.nullType(), 'postgres'), /null has no PostgreSQL column/);
    t.throws(() => toSqlType(arrow.nullType(), 'sqlite'), /no SQLite column/);
  });

  it('applies SQLite affinity rules to declared types', (t) => {
    const cases: [string, DataType][] = [
      ['INTEGER', arrow.int64()],
      ['bigint', arrow.int64()],
      ['VARCHAR(40)', arrow.utf8()],
      ['CLOB', arrow.utf8()],
      ['BLOB', arrow.binary()],
      ['', arrow.binary()],
      ['DOUBLE', arrow.float64()],
      ['FLOAT', arrow.float64()],
      ['BOOLEAN', arrow.bool()],
      ['NUMERIC', arrow.float64()],
      ['DATETIME', arrow.timestamp(TimeUnit.MICROSECOND)],
      ['TIMESTAMP', arrow.timestamp(TimeUnit.MICROSECOND)],
      ['DATE', arrow.date32()],
      ['DECIMAL(10,2)', arrow.decimal(10, 2)],
      ['numeric(5)', arrow.decimal(5, 0)],
      ['DECIMAL', arrow.float64()],
      // No Arrow decimal holds these, so they keep NUMERIC affinity.
      ['NUMERIC(77)', arrow.float64()],
      ['DECIMAL(5,6)', arrow.float64()],
      ['NUMERIC(0)', arrow.float64()],
      ['JSON', arrow.utf8()],
      ['jsonb', arrow.utf8()],
      // "POINT" contains INT, so SQLite's first rule gives it integer affinity.
      ['POINT', arrow.int64()],
    ];
    for (const [declared, expected] of cases)
      assertType(t, fromSqlType(declared, 'sqlite'), expected, declared);
  });

  it('validates decimal precision, scale, and storage width', (t) => {
    t.deepEqual(arrow.decimal(9, 2, 32).bitWidth, 32);
    t.deepEqual(arrow.decimal(76, 0, 256).precision, 76);
    t.equal(arrow.decimal(5, -2).scale, -2, 'Arrow allows a negative scale');
    t.throws(
      () => arrow.decimal(39, 0),
      /decimal128 precision must be an integer from 1 to 38, got 39/,
    );
    t.throws(() => arrow.decimal(10, 0, 32), /decimal32 precision .* 1 to 9/);
    t.throws(() => arrow.decimal(19, 0, 64), /1 to 18/);
    t.throws(() => arrow.decimal(77, 0, 256), /1 to 76/);
    t.throws(() => arrow.decimal(0, 0), /precision/);
    t.throws(() => arrow.decimal(1.5, 0), /precision/);
    t.throws(() => arrow.decimal(10, 0.5), /scale must be an integer/);
    t.throws(() => arrow.decimal(10, 2, 96 as 128), /bitWidth must be 32, 64, 128, or 256/);
  });

  it('parses PostgreSQL type names, modifiers, and arrays', (t) => {
    const cases: [string, DataType][] = [
      ['int2', arrow.int16()],
      ['INTEGER', arrow.int32()],
      ['bigserial', arrow.int64()],
      ['real', arrow.float32()],
      ['double  precision', arrow.float64()],
      ['numeric(10,2)', arrow.decimal(10, 2)],
      ['DECIMAL(50, 4)', arrow.decimal(50, 4, 256)],
      ['numeric(76,76)', arrow.decimal(76, 76, 256)],
      // Like fromPostgresOid, out-of-range declarations keep exact text.
      ['numeric(77,2)', arrow.utf8()],
      ['numeric(1000)', arrow.utf8()],
      ['numeric(5,6)', arrow.utf8()],
      ['numeric', arrow.utf8()],
      ['character varying(12)', arrow.utf8()],
      ['timestamp(3) with time zone', arrow.timestamp(TimeUnit.MICROSECOND, 'UTC')],
      ['timestamp', arrow.timestamp(TimeUnit.MICROSECOND)],
      ['date', arrow.date32()],
      ['interval', arrow.interval(IntervalUnit.MONTH_DAY_NANO)],
      ['bytea', arrow.binary()],
      ['uuid', arrow.utf8()],
      ['int4[]', arrow.list(item(arrow.int32()))],
    ];
    for (const [declared, expected] of cases)
      assertType(t, fromSqlType(declared, 'postgres'), expected, declared);
  });

  it('maps PostgreSQL type OIDs, including arrays and unknown OIDs', (t) => {
    const cases: [number, DataType][] = [
      [16, arrow.bool()],
      [17, arrow.binary()],
      [20, arrow.int64()],
      [21, arrow.int16()],
      [23, arrow.int32()],
      [25, arrow.utf8()],
      [26, arrow.uint32()],
      [700, arrow.float32()],
      [701, arrow.float64()],
      [1082, arrow.date32()],
      [1184, arrow.timestamp(TimeUnit.MICROSECOND, 'UTC')],
      [1700, arrow.utf8()],
      [3802, arrow.utf8()],
      [1007, arrow.list(item(arrow.int32()))],
      [1009, arrow.list(item(arrow.utf8()))],
      [999_999, arrow.utf8()],
    ];
    for (const [oid, expected] of cases) assertType(t, fromPostgresOid(oid), expected, String(oid));
  });

  it('decodes the numeric type modifier from a RowDescription', (t) => {
    // atttypmod for NUMERIC(p, s) is ((p << 16) | s) + 4; -1 means unconstrained.
    assertType(t, fromPostgresOid(1700, ((10 << 16) | 2) + 4), arrow.decimal(10, 2), '(10,2)');
    assertType(t, fromPostgresOid(1700, ((60 << 16) | 0) + 4), arrow.decimal(60, 0, 256), '(60)');
    assertType(t, fromPostgresOid(1700, -1), arrow.utf8(), 'unconstrained');
    assertType(t, fromPostgresOid(23, 99), arrow.int32(), 'ignored for int4');
    assertType(
      t,
      fromPostgresOid(1231, ((8 << 16) | 3) + 4),
      arrow.list(item(arrow.decimal(8, 3))),
      'numeric[]',
    );
  });

  it('round-trips PostgreSQL DDL types for the native scalars', (t) => {
    const types = [
      arrow.bool(),
      arrow.int16(),
      arrow.int32(),
      arrow.int64(),
      arrow.float32(),
      arrow.float64(),
      arrow.decimal(9, 4),
      arrow.date32(),
      arrow.timestamp(TimeUnit.MICROSECOND, 'UTC'),
      arrow.utf8(),
      arrow.binary(),
      arrow.list(item(arrow.int64())),
    ];
    for (const type of types)
      assertType(t, fromSqlType(toSqlType(type, 'postgres'), 'postgres'), type, describeType(type));
  });

  it('supports Schema.toJsonSchema() and Schema.fromJsonSchema()', (t) => {
    const schema = new Schema([
      new Field('id', arrow.int32(), false),
      new Field('name', arrow.utf8(), true),
    ]);
    const json = schema.toJsonSchema();
    t.deepEqual(json, toJsonSchema(schema));
    const roundTripped = Schema.fromJsonSchema(json);
    t.equal(roundTripped.fields.length, 2);
    t.equal(roundTripped.field('id')?.nullable, false);
    assertType(t, roundTripped.field('id')!.type, arrow.int32(), 'id');
    t.equal(roundTripped.field('name')?.nullable, true);
    assertType(t, roundTripped.field('name')!.type, arrow.utf8(), 'name');
  });
});
