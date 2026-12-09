/**
 * fino:data/sql — move rows between `fino:database` connections and Arrow.
 *
 * `queryTable()` and `queryBatches()` run a query and build typed Arrow
 * columns from the driver's column metadata (`DatabaseStatement.columns()`):
 * SQLite declared types and PostgreSQL type OIDs are mapped through
 * `fino:data/schema`, so an `INTEGER` column becomes `int64`, a PostgreSQL
 * `timestamptz` becomes `timestamp(µs, 'UTC')`, and so on. `insertTable()` goes
 * the other way: it creates a table from an Arrow schema (optionally) and
 * inserts every row in one transaction, so Parquet or Arrow IPC files load into
 * a database with `readParquet()` or `tableFromIPC()` plus one call.
 *
 * ```ts no_run
 * import { Database } from 'fino:database';
 * import { DiskFileSystem } from 'fino:file';
 * import { insertTable, queryTable } from 'fino:data/sql';
 * import { readParquet } from 'fino:data/parquet';
 *
 * await using db = await Database.open(':memory:');
 * const bytes = await new DiskFileSystem().readFile('trips.parquet');
 * await insertTable(db, 'trips', readParquet(bytes));
 * const fares = await queryTable(db, 'SELECT vendor, avg(fare) AS fare FROM trips GROUP BY vendor');
 * ```
 *
 * ## Column types
 *
 * Columns keep the type their metadata declares. Where a driver returns a
 * value as text that Arrow could only hold approximately — PostgreSQL
 * `numeric`, `interval`, and arrays — the column is `utf8` holding the exact
 * text. Columns with no usable declaration (SQLite expressions, and SQLite
 * columns with NUMERIC affinity such as `DATETIME` or `DECIMAL`) are inferred
 * from their values: `queryTable()` looks at every row, `queryBatches()` at the
 * first batch. A value that does not fit its column's type throws `TypeError`
 * naming the column and row; add a `CAST` to the query to choose a type.
 */
import {
  Field,
  RecordBatch,
  Schema,
  Table,
  TimeUnit,
  type DataType,
  binary,
  bool,
  float64,
  formatType,
  int64,
  utf8,
  vectorFromArray,
} from 'fino:data/arrow';
import { fromPostgresOid, fromSqlType, sqliteAffinity, toSqlType } from 'fino:data/schema';
import type {
  DatabaseConnection,
  DatabaseDriver,
  DbColumn,
  DbParams,
  DbValue,
  SqlInput,
} from 'fino:database';

/** Options for `queryBatches()` and `queryTable()`. */
export interface QueryArrowOptions {
  /** Rows per `RecordBatch`. Defaults to 65,536. */
  batchSize?: number;
}

/** Options for `insertTable()`. */
export interface InsertTableOptions {
  /**
   * Issue `CREATE TABLE IF NOT EXISTS` from the Arrow schema first, with column
   * types from `toSqlType()` and `NOT NULL` for non-nullable fields. Defaults
   * to `true`.
   */
  create?: boolean;
}

const DEFAULT_BATCH_SIZE = 65_536;
const MICROS_PER_DAY = 86_400_000_000n;

/**
 * Return the Arrow type a column's metadata declares, or `null` when the
 * column should be inferred from its values.
 */
function declaredType(column: DbColumn, driver: DatabaseDriver): DataType | null {
  if (driver === 'postgres') {
    if (column.typeOid === undefined) return null;
    const type = fromPostgresOid(column.typeOid);
    // The driver returns these as text; keep it exact rather than approximate.
    if (type.kind === 'decimal' || type.kind === 'interval' || type.kind === 'list') return utf8();
    return type;
  }
  if (column.declaredType === null) return null;
  if (sqliteAffinity(column.declaredType) === 'NUMERIC' && !/BOOL/i.test(column.declaredType))
    return null;
  return fromSqlType(column.declaredType, 'sqlite');
}

function inferType(values: DbValue[]): DataType {
  let kind: 'none' | 'bool' | 'int' | 'float' | 'text' | 'binary' | 'mixed' = 'none';
  for (const value of values) {
    if (value === null || value === undefined) continue;
    const next =
      typeof value === 'boolean'
        ? 'bool'
        : typeof value === 'bigint' || (typeof value === 'number' && Number.isInteger(value))
          ? 'int'
          : typeof value === 'number'
            ? 'float'
            : value instanceof Uint8Array
              ? 'binary'
              : 'text';
    if (kind === 'none' || kind === next) kind = next;
    else if ((kind === 'int' && next === 'float') || (kind === 'float' && next === 'int'))
      kind = 'float';
    else kind = 'mixed';
  }
  switch (kind) {
    case 'bool':
      return bool();
    case 'int':
      return int64();
    case 'float':
      return float64();
    case 'binary':
      return binary();
  }
  return utf8();
}

const REJECT = Symbol('reject');
type Converted = unknown | typeof REJECT;

function toBigInt(value: DbValue): Converted {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isInteger(value) ? BigInt(value) : REJECT;
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return BigInt(value.trim());
  return REJECT;
}

function parseClock(text: string): bigint | null {
  const match = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/.exec(text);
  if (!match) return null;
  const [, h, m, s, frac = ''] = match;
  const seconds = BigInt(Number(h) * 3600 + Number(m) * 60 + Number(s));
  return seconds * 1_000_000n + BigInt(frac.padEnd(6, '0'));
}

function parseDays(text: string): number | null {
  const match = /^(\d{4,})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return null;
  return Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / 86_400_000;
}

function parseTimestamp(text: string): bigint | null {
  const match =
    /^(\d{4,}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)(?:([+-])(\d{2})(?::?(\d{2}))?(?::?(\d{2}))?|Z)?$/.exec(
      text,
    );
  if (!match) return null;
  const days = parseDays(match[1]!);
  const clock = parseClock(match[2]!);
  if (days === null || clock === null) return null;
  let micros = BigInt(days) * MICROS_PER_DAY + clock;
  if (match[3]) {
    const offset = Number(match[4]) * 3600 + Number(match[5] ?? 0) * 60 + Number(match[6] ?? 0);
    micros -= BigInt(match[3] === '-' ? -offset : offset) * 1_000_000n;
  }
  return micros;
}

function unitScale(unit: number): bigint {
  return unit === TimeUnit.SECOND
    ? 1_000_000n
    : unit === TimeUnit.MILLISECOND
      ? 1_000n
      : unit === TimeUnit.NANOSECOND
        ? -1_000n
        : 1n;
}

function fromMicros(micros: bigint, unit: number): bigint {
  const scale = unitScale(unit);
  return scale < 0n ? micros * -scale : micros / scale;
}

function convert(value: DbValue, type: DataType): Converted {
  switch (type.kind) {
    case 'bool':
      if (typeof value === 'boolean') return value;
      if (value === 0 || value === 1 || value === 0n || value === 1n) return Boolean(value);
      return REJECT;
    case 'int':
      if (type.bitWidth === 64) return toBigInt(value);
      if (typeof value === 'number' && Number.isInteger(value)) return value;
      if (typeof value === 'bigint') return Number(value);
      return REJECT;
    case 'float':
      if (typeof value === 'number') return value;
      if (typeof value === 'bigint') return Number(value);
      if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value)))
        return Number(value);
      if (value === 'NaN') return Number.NaN;
      return REJECT;
    case 'utf8':
      if (typeof value === 'string') return value;
      if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean')
        return String(value);
      if (value instanceof Date) return value.toISOString();
      return REJECT;
    case 'binary':
      return value instanceof Uint8Array ? value : REJECT;
    case 'date': {
      if (value instanceof Date) return Math.floor(value.getTime() / 86_400_000);
      const days = typeof value === 'string' ? parseDays(value) : null;
      return days ?? REJECT;
    }
    case 'time': {
      const micros = typeof value === 'string' ? parseClock(value) : null;
      if (micros === null) return REJECT;
      const scaled = fromMicros(micros, type.unit);
      return type.bitWidth === 32 ? Number(scaled) : scaled;
    }
    case 'timestamp': {
      const micros =
        value instanceof Date
          ? BigInt(value.getTime()) * 1_000n
          : typeof value === 'string'
            ? parseTimestamp(value)
            : null;
      return micros === null ? REJECT : fromMicros(micros, type.unit);
    }
  }
  return REJECT;
}

function typeName(type: DataType): string {
  switch (type.kind) {
    case 'int':
      return `${type.signed ? 'int' : 'uint'}${type.bitWidth}`;
    case 'float':
      return ['float16', 'float32', 'float64'][type.precision] ?? 'float';
    case 'date':
      return type.unit === 0 ? 'date32' : 'date64';
    case 'time':
      return `time${type.bitWidth}`;
  }
  return formatType(type);
}

function describeValue(value: DbValue): string {
  if (value instanceof Uint8Array) return `${value.byteLength} bytes`;
  if (typeof value === 'string')
    return JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value);
  return String(value);
}

function buildColumn(name: string, type: DataType, values: DbValue[], firstRow: number) {
  const out = new Array<unknown>(values.length);
  for (let i = 0; i < values.length; i++) {
    const value = values[i];
    if (value === null || value === undefined) {
      out[i] = null;
      continue;
    }
    const converted = convert(value, type);
    if (converted === REJECT)
      throw new TypeError(
        `column "${name}" row ${firstRow + i}: ${describeValue(value)} does not fit Arrow type ${typeName(type)}`,
      );
    out[i] = converted;
  }
  return vectorFromArray(out, type);
}

function toBatch(schema: Schema, rows: Record<string, DbValue>[], firstRow: number): RecordBatch {
  const vectors = schema.fields.map((field) =>
    buildColumn(
      field.name,
      field.type,
      rows.map((row) => row[field.name]),
      firstRow,
    ),
  );
  return new RecordBatch(schema, vectors);
}

function resolveSchema(
  columns: DbColumn[],
  driver: DatabaseDriver,
  sample: Record<string, DbValue>[],
): Schema {
  return new Schema(
    columns.map((column) => {
      const type = declaredType(column, driver) ?? inferType(sample.map((row) => row[column.name]));
      return new Field(column.name, type, true);
    }),
  );
}

function batchSizeOf(options: QueryArrowOptions): number {
  const size = options.batchSize ?? DEFAULT_BATCH_SIZE;
  if (!Number.isSafeInteger(size) || size <= 0)
    throw new RangeError(`batchSize must be a positive integer, got ${size}`);
  return size;
}

/**
 * Run a query and yield its rows as Arrow record batches of up to `batchSize`
 * rows.
 *
 * Column types come from the statement's column metadata; columns that need
 * inference are inferred from the first batch, and every later batch must fit
 * the same schema. SQLite steps through rows as batches are consumed; the
 * PostgreSQL driver fetches every row in one exchange before the first batch.
 * Stopping iteration early finalizes the statement.
 *
 * ```ts no_run
 * import { Database } from 'fino:database';
 * import { queryBatches } from 'fino:data/sql';
 *
 * await using db = await Database.open('events.db');
 * for await (const batch of queryBatches(db, 'SELECT * FROM events WHERE day = ?', ['2026-12-01'])) {
 *   console.log(batch.numRows);
 * }
 * ```
 */
export async function* queryBatches(
  db: DatabaseConnection,
  query: SqlInput,
  params: DbParams[] = [],
  options: QueryArrowOptions = {},
): AsyncGenerator<RecordBatch> {
  const size = batchSizeOf(options);
  const statement = db.prepare(query);
  try {
    const columns = await statement.columns();
    let schema: Schema | null = null;
    let pending: Record<string, DbValue>[] = [];
    let emitted = 0;
    for await (const row of statement.iterate(...params)) {
      pending.push(row);
      if (pending.length < size) continue;
      schema ??= resolveSchema(columns, db.driver, pending);
      yield toBatch(schema, pending, emitted);
      emitted += pending.length;
      pending = [];
    }
    if (pending.length > 0 || schema === null) {
      schema ??= resolveSchema(columns, db.driver, pending);
      yield toBatch(schema, pending, emitted);
    }
  } finally {
    statement.finalize();
  }
}

/**
 * Run a query and return all of its rows as an Arrow table.
 *
 * Unlike `queryBatches()`, columns that need inference are inferred from every
 * row, so a column whose early values are integers and later values are
 * fractional becomes `float64`. A query with no rows returns an empty table
 * that still has the statement's columns.
 *
 * ```ts no_run
 * import { Database } from 'fino:database';
 * import { queryTable } from 'fino:data/sql';
 *
 * await using db = await Database.open(':memory:');
 * const table = await queryTable(db, 'SELECT 1 AS one, ? AS label', ['a']);
 * table.getChild('one')!.toArray(); // [1n]
 * ```
 */
export async function queryTable(
  db: DatabaseConnection,
  query: SqlInput,
  params: DbParams[] = [],
  options: QueryArrowOptions = {},
): Promise<Table> {
  const size = batchSizeOf(options);
  const statement = db.prepare(query);
  try {
    const columns = await statement.columns();
    const rows = await statement.all(...params);
    const schema = resolveSchema(columns, db.driver, rows);
    const batches: RecordBatch[] = [];
    for (let start = 0; start < rows.length || batches.length === 0; start += size)
      batches.push(toBatch(schema, rows.slice(start, start + size), start));
    return new Table(schema, batches);
  } finally {
    statement.finalize();
  }
}

function quoteIdentifier(name: string): string {
  if (name.length === 0 || name.includes('\0'))
    throw new TypeError(`invalid SQL identifier ${JSON.stringify(name)}`);
  return `"${name.replaceAll('"', '""')}"`;
}

function isoDate(days: number): string {
  return new Date(days * 86_400_000).toISOString().slice(0, 10);
}

function isoTimestamp(micros: bigint, timezone: string | null): string {
  const ms = micros / 1_000n;
  const fraction = String(((micros % 1_000_000n) + 1_000_000n) % 1_000_000n).padStart(6, '0');
  const iso = new Date(Number(ms)).toISOString().slice(0, 19);
  return `${iso}.${fraction}${timezone === null ? '' : 'Z'}`;
}

function isoClock(micros: bigint): string {
  const seconds = Number(micros / 1_000_000n);
  const pad = (n: number) => String(n).padStart(2, '0');
  const fraction = String(micros % 1_000_000n).padStart(6, '0');
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}.${fraction}`;
}

function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return Array.from(value);
  return value;
}

function toMicros(value: bigint | number, unit: number): bigint {
  const scale = unitScale(unit);
  const raw = BigInt(value);
  return scale < 0n ? raw / -scale : raw * scale;
}

function toDbValue(value: unknown, type: DataType, driver: DatabaseDriver): DbValue {
  if (value === null || value === undefined) return null;
  switch (type.kind) {
    case 'bool':
      return driver === 'sqlite' ? (value ? 1 : 0) : (value as boolean);
    case 'date':
      return type.unit === 0 ? isoDate(value as number) : isoDate(Number(value) / 86_400_000);
    case 'timestamp':
      return isoTimestamp(toMicros(value as bigint, type.unit), type.timezone);
    case 'time':
      return isoClock(toMicros(value as bigint | number, type.unit));
    case 'dictionary':
      return toDbValue(value, type.valueType, driver);
    case 'list':
    case 'largelist':
    case 'fixedsizelist':
    case 'struct':
    case 'map':
      return JSON.stringify(value, jsonReplacer);
  }
  if (typeof value === 'object' && !(value instanceof Uint8Array))
    return JSON.stringify(value, jsonReplacer);
  return value as DbValue;
}

/**
 * Insert every row of an Arrow table or record batch into a database table,
 * in one transaction, and resolve with the number of rows inserted.
 *
 * With `create` (the default) the table is created first if it does not
 * exist, using `toSqlType()` for each field and `NOT NULL` for non-nullable
 * fields. Values are converted for the driver: booleans become `0`/`1` on
 * SQLite, dates, times, and timestamps become ISO-8601 text, and nested
 * values (lists, structs, maps) become JSON text. Identifiers are quoted, so
 * any column name is safe. A failing row rolls back the whole insert.
 *
 * ```ts no_run
 * import { Database } from 'fino:database';
 * import { RecordBatch } from 'fino:data/arrow';
 * import { insertTable } from 'fino:data/sql';
 *
 * await using db = await Database.open(':memory:');
 * await insertTable(db, 'scores', RecordBatch.from({ name: ['ada'], score: [9.5] }));
 * ```
 */
export async function insertTable(
  db: DatabaseConnection,
  tableName: string,
  data: Table | RecordBatch,
  options: InsertTableOptions = {},
): Promise<number> {
  const fields = data.schema.fields;
  if (fields.length === 0) throw new TypeError('cannot insert a table with no columns');
  const table = quoteIdentifier(tableName);
  const names = fields.map((field) => quoteIdentifier(field.name));
  if (options.create ?? true) {
    const columns = fields.map(
      (field, i) =>
        `${names[i]} ${toSqlType(field.type, db.driver)}${field.nullable ? '' : ' NOT NULL'}`,
    );
    await db.exec(`CREATE TABLE IF NOT EXISTS ${table} (${columns.join(', ')})`);
  }
  const batches = data instanceof Table ? data.batches : [data];
  const insert = db.prepare(
    `INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
  );
  try {
    return await db.transaction(async () => {
      let count = 0;
      for (const batch of batches) {
        const vectors = fields.map((field) => batch.getChild(field.name)!);
        for (let row = 0; row < batch.numRows; row++) {
          await insert.run(
            ...vectors.map((vector, i) => toDbValue(vector.get(row), fields[i]!.type, db.driver)),
          );
          count++;
        }
      }
      return count;
    });
  } finally {
    insert.finalize();
  }
}
