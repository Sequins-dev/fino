/**
 * Benchmarks for fino:data/schema conversions.
 */
import { bench } from 'fino:bench';
import * as arrow from 'fino:data/arrow';
import {
  fromJsonSchema,
  fromPostgresOid,
  fromSqlType,
  toJsonSchema,
  toSqlType,
} from 'fino:data/schema';

const fields = Array.from(
  { length: 50 },
  (_, i) =>
    new arrow.Field(
      `c${i}`,
      [
        arrow.int32(),
        arrow.utf8(),
        arrow.float64(),
        arrow.timestamp(arrow.TimeUnit.MICROSECOND, 'UTC'),
        arrow.list(new arrow.Field('item', arrow.int64(), false)),
      ][i % 5]!,
      i % 2 === 0,
    ),
);
const SCHEMA = new arrow.Schema(fields);
const JSON_SCHEMA = toJsonSchema(SCHEMA);
const PG_NAMES = ['integer', 'numeric(10,2)', 'timestamp with time zone', 'text', 'int4[]'];

bench('json schema (50 columns)', (b) => {
  b.measure('toJsonSchema', () => toJsonSchema(SCHEMA));
  b.measure('fromJsonSchema', () => fromJsonSchema(JSON_SCHEMA));
});
bench('sql types', (b) => {
  b.measure('toSqlType postgres x50', () => {
    for (const field of fields) toSqlType(field.type, 'postgres');
  });
  b.measure('fromSqlType postgres x5', () => {
    for (const name of PG_NAMES) fromSqlType(name, 'postgres');
  });
  b.measure('fromPostgresOid x4', () => {
    fromPostgresOid(23);
    fromPostgresOid(1184);
    fromPostgresOid(1007);
    fromPostgresOid(25);
  });
});
