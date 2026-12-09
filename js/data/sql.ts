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
 * Columns keep the type their metadata declares; a PostgreSQL `NUMERIC(p, s)`
 * becomes an exact `decimal(p, s)`. Where a driver returns a value as text
 * that Arrow could only hold approximately — unconstrained PostgreSQL
 * `numeric`, `interval`, and arrays — the column is `utf8` holding the exact
 * text. Columns with no usable declaration (SQLite expressions, and SQLite
 * columns with NUMERIC affinity such as `DATETIME` or `DECIMAL`) are inferred
 * from their values: `queryTable()` looks at every row, `queryBatches()` at the
 * first batch. Numbers in a NUMERIC-affinity column are always `float64`, since
 * SQLite may store any of them as INTEGER or REAL. Rows are read positionally,
 * so result columns that share a name each keep their value. A value that does not fit its column's type throws `TypeError`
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
import { encodeHex } from 'fino:bytes';
import { fromPostgresOid, fromSqlType, sqliteAffinity, toSqlType } from 'fino:data/schema';
import type {
  DatabaseConnection,
  DatabaseDriver,
  DatabaseStatement,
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
// Bound parameters per multi-row INSERT: SQLite builds before 3.32 cap a
// statement at 999, PostgreSQL's wire protocol at 65,535.
const MAX_PARAMS: Record<DatabaseDriver, number> = { sqlite: 999, postgres: 65_535 };
const MAX_ROWS_PER_INSERT = 1_000;
const INT64_MAX = 2n ** 63n - 1n;

/**
 * Return the Arrow type a column's metadata declares, or `null` when the
 * column should be inferred from its values.
 */
function declaredType(column: DbColumn, driver: DatabaseDriver): DataType | null {
  if (driver === 'postgres') {
    if (column.typeOid === undefined) return null;
    const type = fromPostgresOid(column.typeOid, column.typeModifier ?? -1);
    // The driver returns these as text; keep it exact rather than approximate.
    if (type.kind === 'interval' || type.kind === 'list') return utf8();
    return type;
  }
  if (column.declaredType === null) return null;
  if (isNumericAffinity(column) && !/BOOL/i.test(column.declaredType)) return null;
  return fromSqlType(column.declaredType, 'sqlite');
}

function isNumericAffinity(column: DbColumn): boolean {
  return column.declaredType !== null && sqliteAffinity(column.declaredType) === 'NUMERIC';
}

/**
 * Infer a column type from its values. A SQLite NUMERIC-affinity column may
 * store any number as INTEGER or REAL, so its numbers are always `float64`;
 * otherwise a later fractional value would not fit a type inferred from
 * whole numbers.
 */
function inferType(values: DbValue[], numericAffinity: boolean): DataType {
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
      return numericAffinity ? float64() : int64();
    case 'float':
      return float64();
    case 'binary':
      return binary();
  }
  return utf8();
}

const REJECT = Symbol('reject');
type Converted = unknown | typeof REJECT;

function floorDiv(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
}

function toBigInt(value: DbValue): bigint | typeof REJECT {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isInteger(value) ? BigInt(value) : REJECT;
  if (typeof value === 'string' && /^[+-]?\d+$/.test(value.trim())) return BigInt(value.trim());
  return REJECT;
}

function toInt(value: DbValue, bitWidth: number, signed: boolean): Converted {
  const n = toBigInt(value);
  if (n === REJECT) return REJECT;
  const bits = BigInt(bitWidth);
  const min = signed ? -(1n << (bits - 1n)) : 0n;
  const max = signed ? (1n << (bits - 1n)) - 1n : (1n << bits) - 1n;
  if (n < min || n > max) return REJECT;
  return bitWidth === 64 ? n : Number(n);
}

function toDecimal(value: DbValue, precision: number, scale: number): Converted {
  const text =
    typeof value === 'string' ? value.trim() : typeof value === 'bigint' ? `${value}` : '';
  const match = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text);
  if (!match || (match[2] === '' && !match[3])) return REJECT;
  const fraction = match[3] ?? '';
  if (fraction.length > scale && /[^0]/.test(fraction.slice(scale))) return REJECT;
  const digits = `${match[2]}${fraction.slice(0, scale).padEnd(scale, '0')}`.replace(
    /^0+(?=\d)/,
    '',
  );
  if (digits.length > precision) return REJECT;
  const unscaled = BigInt(digits || '0');
  return match[1] === '-' ? -unscaled : unscaled;
}

function parseClock(text: string): bigint | null {
  const match = /^(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?$/.exec(text);
  if (!match) return null;
  const [, h, m, s, frac = ''] = match;
  const seconds = BigInt(Number(h) * 3600 + Number(m) * 60 + Number(s));
  return seconds * 1_000_000n + BigInt(frac.padEnd(6, '0'));
}

/** Days since the epoch for a proleptic Gregorian date (astronomical year). */
function epochDays(year: number, month: number, day: number): number {
  const date = new Date(0);
  // setUTCFullYear, unlike Date.UTC, does not map years 0–99 to 1900–1999.
  date.setUTCFullYear(year, month - 1, day);
  return date.getTime() / 86_400_000;
}

function parseDays(text: string, bc = false): number | null {
  const match = /^(-?\d{4,})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  // PostgreSQL writes 44 BC as "0044 … BC"; ISO 8601 numbers it -43.
  return epochDays(bc ? 1 - year : year, Number(match[2]), Number(match[3]));
}

function splitEra(text: string): [string, boolean] {
  return text.endsWith(' BC') ? [text.slice(0, -3), true] : [text, false];
}

function parseDate(text: string): number | null {
  const [body, bc] = splitEra(text);
  return parseDays(body, bc);
}

function parseTimestamp(text: string): bigint | null {
  const [body, bc] = splitEra(text);
  const match =
    /^(-?\d{4,}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)(?:([+-])(\d{2})(?::?(\d{2}))?(?::?(\d{2}))?|Z)?$/.exec(
      body,
    );
  if (!match) return null;
  const days = parseDays(match[1]!, bc);
  const clock = parseClock(match[2]!);
  if (days === null || clock === null) return null;
  let micros = BigInt(days) * MICROS_PER_DAY + clock;
  if (match[3]) {
    const offset = Number(match[4]) * 3600 + Number(match[5] ?? 0) * 60 + Number(match[6] ?? 0);
    micros -= BigInt(match[3] === '-' ? -offset : offset) * 1_000_000n;
  }
  return micros;
}

/** Ticks of `unit` per second, and the fraction digits that unit carries. */
function unitTicks(unit: number): { perSecond: bigint; digits: number } {
  switch (unit) {
    case TimeUnit.SECOND:
      return { perSecond: 1n, digits: 0 };
    case TimeUnit.MILLISECOND:
      return { perSecond: 1_000n, digits: 3 };
    case TimeUnit.NANOSECOND:
      return { perSecond: 1_000_000_000n, digits: 9 };
  }
  return { perSecond: 1_000_000n, digits: 6 };
}

function fromMicros(micros: bigint, unit: number): bigint {
  const { perSecond } = unitTicks(unit);
  return perSecond >= 1_000_000n
    ? micros * (perSecond / 1_000_000n)
    : floorDiv(micros, 1_000_000n / perSecond);
}

function convert(value: DbValue, type: DataType): Converted {
  switch (type.kind) {
    case 'bool':
      if (typeof value === 'boolean') return value;
      if (value === 0 || value === 1 || value === 0n || value === 1n) return Boolean(value);
      return REJECT;
    case 'int':
      return toInt(value, type.bitWidth, type.signed);
    case 'float':
      if (typeof value === 'number') return value;
      if (typeof value === 'bigint') return Number(value);
      if (typeof value === 'string' && value.trim() !== '' && !Number.isNaN(Number(value)))
        return Number(value);
      if (value === 'NaN') return Number.NaN;
      return REJECT;
    case 'decimal':
      return toDecimal(value, type.precision, type.scale);
    case 'utf8':
      if (typeof value === 'string') return value;
      if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean')
        return String(value);
      if (value instanceof Date) return value.toISOString();
      return REJECT;
    case 'binary':
      return value instanceof Uint8Array ? value : REJECT;
    case 'date': {
      const days =
        value instanceof Date
          ? Math.floor(value.getTime() / 86_400_000)
          : typeof value === 'string'
            ? parseDate(value)
            : null;
      if (days === null) return REJECT;
      return type.unit === 0 ? days : BigInt(days) * 86_400_000n;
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

function describeValue(value: unknown): string {
  if (value instanceof Uint8Array) return `${value.byteLength} bytes`;
  if (typeof value === 'string')
    return JSON.stringify(value.length > 40 ? `${value.slice(0, 40)}…` : value);
  return String(value);
}

function rejection(name: string, row: number, value: DbValue, type: DataType): TypeError {
  const where = `column "${name}" row ${row}: ${describeValue(value)}`;
  if (
    typeof value === 'string' &&
    /^-?infinity$/.test(value) &&
    (type.kind === 'date' || type.kind === 'timestamp')
  )
    return new TypeError(
      `${where} is PostgreSQL infinity, which has no Arrow ${type.kind} value; filter it or CAST it in the query`,
    );
  return new TypeError(`${where} does not fit Arrow type ${typeName(type)}`);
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
    if (converted === REJECT) throw rejection(name, firstRow + i, value, type);
    out[i] = converted;
  }
  return vectorFromArray(out, type);
}

// Rows are positional so result columns that share a name each keep a value.
function toBatch(schema: Schema, rows: DbValue[][], firstRow: number): RecordBatch {
  const vectors = schema.fields.map((field, index) =>
    buildColumn(
      field.name,
      field.type,
      rows.map((row) => row[index]),
      firstRow,
    ),
  );
  return new RecordBatch(schema, vectors);
}

function resolveSchema(columns: DbColumn[], driver: DatabaseDriver, sample: DbValue[][]): Schema {
  return new Schema(
    columns.map((column, index) => {
      const type =
        declaredType(column, driver) ??
        inferType(
          sample.map((row) => row[index]),
          driver === 'sqlite' && isNumericAffinity(column),
        );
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
    let pending: DbValue[][] = [];
    let emitted = 0;
    for await (const row of statement.iterateValues(...params)) {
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
    const rows = await statement.values(...params);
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
  if (typeof name !== 'string' || name.length === 0 || name.includes('\0'))
    throw new TypeError(`invalid SQL identifier ${JSON.stringify(name)}`);
  return `"${name.replaceAll('"', '""')}"`;
}

function qualifiedName(name: string | readonly string[]): string {
  const parts = typeof name === 'string' ? [name] : name;
  if (parts.length === 0) throw new TypeError('table name needs at least one identifier');
  return parts.map(quoteIdentifier).join('.');
}

const pad = (n: number | bigint, width = 2) => String(n).padStart(width, '0');

/**
 * ISO-8601 date text for days since the epoch. Years before 1 AD use
 * PostgreSQL's `BC` suffix there and ISO 8601's signed astronomical year on
 * SQLite; years past 9999 keep every digit.
 */
function formatDate(days: number, driver: DatabaseDriver): { text: string; bc: boolean } {
  const date = new Date(days * 86_400_000);
  const year = date.getUTCFullYear();
  const rest = `${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
  if (year >= 1) return { text: `${pad(year, 4)}-${rest}`, bc: false };
  if (driver === 'postgres') return { text: `${pad(1 - year, 4)}-${rest}`, bc: true };
  return { text: `-${pad(-year, 4)}-${rest}`, bc: false };
}

function formatTimestamp(
  ticks: bigint,
  unit: number,
  timezone: string | null,
  driver: DatabaseDriver,
): string {
  const { perSecond, digits } = unitTicks(unit);
  // Floor, not truncate: a pre-epoch instant belongs to the earlier second.
  const seconds = floorDiv(ticks, perSecond);
  const fraction = digits === 0 ? '' : `.${pad(ticks - seconds * perSecond, digits)}`;
  const days = floorDiv(seconds, 86_400n);
  const ofDay = Number(seconds - days * 86_400n);
  const { text, bc } = formatDate(Number(days), driver);
  const clock = `${pad(Math.floor(ofDay / 3600))}:${pad(Math.floor(ofDay / 60) % 60)}:${pad(ofDay % 60)}`;
  const zone = timezone === null ? '' : driver === 'postgres' ? '+00' : 'Z';
  return `${text}${driver === 'postgres' ? ' ' : 'T'}${clock}${fraction}${zone}${bc ? ' BC' : ''}`;
}

function formatClock(micros: bigint): string {
  const seconds = Number(micros / 1_000_000n);
  const fraction = pad(micros % 1_000_000n, 6);
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}.${fraction}`;
}

function formatDecimal(unscaled: bigint, scale: number): string {
  const digits = (unscaled < 0n ? -unscaled : unscaled).toString().padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  const fraction = scale > 0 ? `.${digits.slice(digits.length - scale)}` : '';
  return `${unscaled < 0n ? '-' : ''}${whole}${fraction}`;
}

function toMicros(value: bigint | number, unit: number): bigint {
  const { perSecond } = unitTicks(unit);
  const raw = BigInt(value);
  return perSecond >= 1_000_000n
    ? floorDiv(raw, perSecond / 1_000_000n)
    : raw * (1_000_000n / perSecond);
}

function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return Array.from(value);
  return value;
}

const DURATION_UNITS = ['seconds', 'milliseconds', 'microseconds'];

type Encoder = (value: unknown) => DbValue | typeof REJECT;

/** PostgreSQL array literal text, e.g. `{"1",NULL,"a,b"}`, for `T[]` columns. */
function arrayEncoder(element: Encoder): Encoder {
  return (value) => {
    const parts: string[] = [];
    for (const item of value as Iterable<unknown>) {
      if (item === null || item === undefined) {
        parts.push('NULL');
        continue;
      }
      const encoded = element(item);
      if (encoded === REJECT) return REJECT;
      const text =
        encoded instanceof Uint8Array
          ? `\\x${encodeHex(encoded)}`
          : typeof encoded === 'boolean'
            ? encoded
              ? 't'
              : 'f'
            : String(encoded);
      parts.push(`"${text.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`);
    }
    return `{${parts.join(',')}}`;
  };
}

/**
 * Build the function that turns one Arrow value of `type` into a bound
 * parameter for `driver`, or `REJECT` when the column cannot hold it.
 */
function encoderFor(type: DataType, driver: DatabaseDriver): Encoder {
  switch (type.kind) {
    case 'bool':
      return driver === 'sqlite' ? (value) => (value ? 1 : 0) : (value) => value as boolean;
    case 'int':
      // SQLite INTEGER is a signed 64-bit value.
      if (driver === 'sqlite' && type.bitWidth === 64 && !type.signed)
        return (value) => ((value as bigint) > INT64_MAX ? REJECT : (value as bigint));
      return (value) => value as DbValue;
    case 'decimal':
      return (value) => formatDecimal(value as bigint, type.scale);
    case 'date':
      return (value) => {
        const days = type.unit === 0 ? (value as number) : Number(value) / 86_400_000;
        const { text, bc } = formatDate(Math.floor(days), driver);
        return bc ? `${text} BC` : text;
      };
    case 'timestamp':
      return (value) => formatTimestamp(BigInt(value as bigint), type.unit, type.timezone, driver);
    case 'time':
      return (value) => formatClock(toMicros(value as bigint | number, type.unit));
    case 'duration':
      if (driver === 'sqlite') return (value) => value as bigint;
      if (type.unit === TimeUnit.NANOSECOND)
        return (value) => `${floorDiv(value as bigint, 1_000n)} microseconds`;
      return (value) => `${value} ${DURATION_UNITS[type.unit]}`;
    case 'dictionary':
      return encoderFor(type.valueType, driver);
    case 'list':
    case 'largelist':
    case 'fixedsizelist':
      if (driver === 'postgres' && toSqlType(type, 'postgres').endsWith('[]'))
        return arrayEncoder(encoderFor(type.child.type, driver));
      return (value) => JSON.stringify(value, jsonReplacer);
    case 'struct':
    case 'map':
      return (value) => JSON.stringify(value, jsonReplacer);
  }
  return (value) =>
    typeof value === 'object' && value !== null && !(value instanceof Uint8Array)
      ? JSON.stringify(value, jsonReplacer)
      : (value as DbValue);
}

/**
 * Insert every row of an Arrow table or record batch into a database table,
 * in one transaction, and resolve with the number of rows inserted.
 *
 * `tableName` is one identifier, or an array such as `['analytics', 'trips']`
 * for a schema-qualified (or SQLite attached-database) table; each part is
 * quoted, so any name is safe. With `create` (the default) the table is
 * created first if it does not exist, using `toSqlType()` for each field and
 * `NOT NULL` for non-nullable fields.
 *
 * Rows are sent many per `INSERT` statement. Values are converted for the
 * driver: booleans become `0`/`1` on SQLite; decimals become exact decimal
 * text; dates, times, and timestamps become ISO-8601 text (dates before 1 AD
 * use PostgreSQL's `BC` suffix there); durations become PostgreSQL
 * `INTERVAL` text; lists of scalars become PostgreSQL array literals for `T[]`
 * columns; and other nested values (structs, maps, lists on SQLite) become
 * JSON text. A value the column cannot hold, such as a `uint64` above
 * 2⁶³ − 1 on SQLite, throws `TypeError` naming the column and row, and any
 * failure rolls back the whole insert. Called inside the caller's own
 * `db.transaction()`, the insert runs in a savepoint and commits or rolls
 * back with that transaction.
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
  tableName: string | readonly string[],
  data: Table | RecordBatch,
  options: InsertTableOptions = {},
): Promise<number> {
  const fields = data.schema.fields;
  if (fields.length === 0) throw new TypeError('cannot insert a table with no columns');
  const table = qualifiedName(tableName);
  const names = fields.map((field) => quoteIdentifier(field.name));
  if (options.create ?? true) {
    const columns = fields.map(
      (field, i) =>
        `${names[i]} ${toSqlType(field.type, db.driver)}${field.nullable ? '' : ' NOT NULL'}`,
    );
    await db.exec(`CREATE TABLE IF NOT EXISTS ${table} (${columns.join(', ')})`);
  }
  const encoders = fields.map((field) => encoderFor(field.type, db.driver));
  const batches = data instanceof Table ? data.batches : [data];
  const perStatement = Math.max(
    1,
    Math.min(MAX_ROWS_PER_INSERT, Math.floor(MAX_PARAMS[db.driver] / fields.length)),
  );
  const tuple = `(${names.map(() => '?').join(', ')})`;
  const insertSql = (rows: number) =>
    `INSERT INTO ${table} (${names.join(', ')}) VALUES ${Array(rows).fill(tuple).join(', ')}`;
  let full: DatabaseStatement | undefined;
  try {
    return await db.transaction(async () => {
      let count = 0;
      let params: DbValue[] = [];
      let pendingRows = 0;
      for (const batch of batches) {
        const vectors = fields.map((field) => batch.getChild(field.name)!);
        for (let row = 0; row < batch.numRows; row++) {
          for (let i = 0; i < vectors.length; i++) {
            const value = vectors[i]!.get(row);
            const encoded = value === null || value === undefined ? null : encoders[i]!(value);
            if (encoded === REJECT)
              throw new TypeError(
                `column "${fields[i]!.name}" row ${count}: ${describeValue(value)} does not fit a ${db.driver} ${toSqlType(fields[i]!.type, db.driver)} column`,
              );
            params.push(encoded);
          }
          count++;
          if (++pendingRows < perStatement) continue;
          full ??= db.prepare(insertSql(perStatement));
          await full.run(...params);
          params = [];
          pendingRows = 0;
        }
      }
      if (pendingRows > 0) {
        const tail = db.prepare(insertSql(pendingRows));
        try {
          await tail.run(...params);
        } finally {
          tail.finalize();
        }
      }
      return count;
    });
  } finally {
    full?.finalize();
  }
}
