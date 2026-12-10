/**
 * Parquet metadata structures, encoded with Thrift's compact protocol.
 *
 * Mirrors the `parquet.thrift` definitions (FileMetaData, SchemaElement,
 * RowGroup, ColumnChunk, ColumnMetaData, PageHeader and its page variants,
 * Statistics, LogicalType) as plain TypeScript interfaces, with hand-rolled
 * decoders and encoders built with `fino:format/thrift`'s declarative struct
 * codec — no generated code. Backs `fino:data/parquet`: the reader decodes the
 * file footer and per-page headers from here, the writer encodes them back.
 *
 * Decoding is forward-compatible: fields with unrecognized ids are skipped
 * wholesale, so files written by newer Parquet implementations still read.
 * It is also lenient — a field the spec marks `required` that is absent from
 * the stream decodes to a zero value (`0`, `0n`, `''`, `[]`) rather than
 * throwing; validation is left to callers. Encoding writes optional fields
 * only when they are present (`!== undefined`) and always uses field-id
 * numbering from `parquet.thrift`, so output round-trips through other
 * Parquet readers.
 *
 * A truncated or malformed buffer surfaces as a `ThriftError` from the
 * underlying protocol layer.
 *
 * ```ts no_run
 * import { readFileMetaData, readPageHeader } from 'internal:data/parquet/metadata';
 *
 * // The footer sits before the trailing `footerLen (u32 LE) + 'PAR1'`.
 * const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
 * const footerLen = dv.getUint32(file.byteLength - 8, true);
 * const meta = readFileMetaData(file.subarray(file.byteLength - 8 - footerLen, file.byteLength - 8));
 *
 * const chunk = meta.rowGroups[0].columns[0].metaData!;
 * const { header, end } = readPageHeader(file, Number(chunk.dataPageOffset));
 * const pageBody = file.subarray(end, end + header.compressedPageSize);
 * ```
 *
 * Thrift schema: https://github.com/apache/parquet-format/blob/master/src/main/thrift/parquet.thrift
 *
 * @internal
 */
import {
  CompactProtocol,
  TType,
  defineStruct,
  skip,
  thriftList,
  type Protocol,
  type ThriftCodec,
} from 'fino:format/thrift';
import { LogicalTypeId, TimeUnitId } from './types.ts';
// --- interfaces ------------------------------------------------------------
/**
 * Min/max/null-count statistics for a column chunk or page (`Statistics`).
 *
 * Bounds are plain-encoded bytes of the column's physical type — decode them
 * with knowledge of the column before comparing. Prefer `minValue`/`maxValue`,
 * which are ordered by the column's logical type; the unsuffixed `min`/`max`
 * are the deprecated originals whose ordering was ambiguous for signed
 * comparisons, kept only for files written by older tools.
 *
 * ```ts no_run
 * import { readFileMetaData } from 'internal:data/parquet/metadata';
 *
 * const meta = readFileMetaData(footerBytes);
 * const stats = meta.rowGroups[0].columns[0].metaData?.statistics;
 * if (stats?.minValue && stats.maxValue) {
 *   // e.g. INT32 column: bounds are 4-byte little-endian values
 *   const min = new DataView(stats.minValue.buffer, stats.minValue.byteOffset).getInt32(0, true);
 * }
 * ```
 *
 * @internal
 */
export interface Statistics {
  /** Deprecated upper bound (plain-encoded physical value, signed-comparison ordering). */
  max?: Uint8Array;
  /** Deprecated lower bound (plain-encoded physical value, signed-comparison ordering). */
  min?: Uint8Array;
  /** Number of null values in the chunk or page. */
  nullCount?: bigint;
  /** Number of distinct values, when the writer tracked it. */
  distinctCount?: bigint;
  /** Upper bound ordered by the column's logical type; prefer over `max`. */
  maxValue?: Uint8Array;
  /** Lower bound ordered by the column's logical type; prefer over `min`. */
  minValue?: Uint8Array;
}
/**
 * Payload of a `decimal` logical type: unscaled integer × 10^-scale.
 *
 * A stored value `v` represents `v * 10 ** -scale`, with at most `precision`
 * significant digits.
 *
 * ```ts no_run
 * import type { DecimalType } from 'internal:data/parquet/metadata';
 *
 * const money: DecimalType = { precision: 12, scale: 2 }; // e.g. 1234 -> 12.34
 * ```
 *
 * @internal
 */
export interface DecimalType {
  /** Number of digits after the decimal point. */
  scale: number;
  /** Maximum number of significant digits. */
  precision: number;
}
/**
 * Time resolution for `time`/`timestamp` logical types.
 *
 * Thrift models this as a union of empty structs; here it is flattened to the
 * variant's field id — a `TimeUnitId` value (`MILLIS`, `MICROS`, or `NANOS`).
 *
 * ```ts no_run
 * import type { TimeUnit } from 'internal:data/parquet/metadata';
 * import { TimeUnitId } from 'internal:data/parquet/types';
 *
 * const micros: TimeUnit = { unit: TimeUnitId.MICROS };
 * ```
 *
 * @internal
 */
export interface TimeUnit {
  /** A `TimeUnitId` value naming the resolution. */
  unit: number;
}
/**
 * Payload of a `time` logical type: time of day at a given resolution.
 *
 * ```ts no_run
 * import type { TimeType } from 'internal:data/parquet/metadata';
 * import { TimeUnitId } from 'internal:data/parquet/types';
 *
 * const t: TimeType = { isAdjustedToUTC: true, unit: { unit: TimeUnitId.MILLIS } };
 * ```
 *
 * @internal
 */
export interface TimeType {
  /** True when values are UTC-normalized instants rather than local (wall-clock) times. */
  isAdjustedToUTC: boolean;
  /** Resolution of the stored integers. */
  unit: TimeUnit;
}
/**
 * Payload of a `timestamp` logical type: instant or local datetime.
 *
 * Values are integers counting `unit`s since the Unix epoch when
 * `isAdjustedToUTC` is true, or since an unspecified local epoch otherwise.
 *
 * ```ts no_run
 * import type { TimestampType } from 'internal:data/parquet/metadata';
 * import { TimeUnitId } from 'internal:data/parquet/types';
 *
 * const ts: TimestampType = { isAdjustedToUTC: true, unit: { unit: TimeUnitId.MICROS } };
 * ```
 *
 * @internal
 */
export interface TimestampType {
  /** True when values are UTC-normalized instants rather than local (wall-clock) datetimes. */
  isAdjustedToUTC: boolean;
  /** Resolution of the stored integers. */
  unit: TimeUnit;
}
/**
 * Payload of an `integer` logical type: exact width and signedness.
 *
 * Narrows a physical INT32/INT64 to the intended integer kind (e.g. `uint8`
 * is `{ bitWidth: 8, isSigned: false }` stored in an INT32 column).
 *
 * ```ts no_run
 * import type { IntType } from 'internal:data/parquet/metadata';
 *
 * const u16: IntType = { bitWidth: 16, isSigned: false };
 * ```
 *
 * @internal
 */
export interface IntType {
  /** Logical width in bits: 8, 16, 32, or 64. */
  bitWidth: number;
  /** Whether the logical type is signed. */
  isSigned: boolean;
}
/**
 * A column's logical type — the `LogicalType` Thrift union, flattened.
 *
 * Instead of one optional field per variant, the active variant's name is in
 * `kind` (`'string'`, `'map'`, `'list'`, `'enum'`, `'decimal'`, `'date'`,
 * `'time'`, `'timestamp'`, `'integer'`, `'json'`, `'bson'`, `'uuid'`,
 * `'float16'`, or `'unknown'`). Variants that carry parameters put them in
 * the matching payload field; the empty-struct variants carry only `kind`.
 * Decoding an unrecognized variant yields `kind: 'unknown'`, which also
 * round-trips on encode (as the spec's `UNKNOWN` variant).
 *
 * ```ts no_run
 * import type { LogicalType } from 'internal:data/parquet/metadata';
 *
 * const utf8: LogicalType = { kind: 'string' };
 * const price: LogicalType = { kind: 'decimal', decimal: { precision: 10, scale: 2 } };
 * ```
 *
 * @internal
 */
export interface LogicalType {
  /** Name of the active union variant. */
  kind: string;
  /** Parameters when `kind` is `'decimal'`. */
  decimal?: DecimalType;
  /** Parameters when `kind` is `'time'`. */
  time?: TimeType;
  /** Parameters when `kind` is `'timestamp'`. */
  timestamp?: TimestampType;
  /** Parameters when `kind` is `'integer'`. */
  integer?: IntType;
}
/**
 * One node of the schema tree (`SchemaElement`).
 *
 * `FileMetaData.schema` stores the tree as a flat depth-first list: element 0
 * is the root, group nodes announce how many direct children follow via
 * `numChildren`, and leaves carry a physical `type`. Reassembling the tree
 * from this list is `internal:data/parquet/schema`'s job.
 *
 * ```ts no_run
 * import type { SchemaElement } from 'internal:data/parquet/metadata';
 * import { PType, Repetition } from 'internal:data/parquet/types';
 *
 * const leaf: SchemaElement = {
 *   name: 'title',
 *   type: PType.BYTE_ARRAY,
 *   repetitionType: Repetition.OPTIONAL,
 *   logicalType: { kind: 'string' },
 * };
 * ```
 *
 * @internal
 */
export interface SchemaElement {
  /** Physical type (`PType`); present on leaves, absent on group nodes. */
  type?: number;
  /** Byte width for `FIXED_LEN_BYTE_ARRAY` leaves. */
  typeLength?: number;
  /** `Repetition` value (required/optional/repeated); absent only on the root. */
  repetitionType?: number;
  /** Field name; path segments in `ColumnMetaData.pathInSchema` refer to these. */
  name: string;
  /** Number of direct children; present (and > 0) on group nodes, absent on leaves. */
  numChildren?: number;
  /** Legacy `ConvertedType` annotation, superseded by `logicalType`. */
  convertedType?: number;
  /** Legacy decimal scale (pairs with `convertedType` DECIMAL). */
  scale?: number;
  /** Legacy decimal precision (pairs with `convertedType` DECIMAL). */
  precision?: number;
  /** Original field id from the writer's schema (e.g. protobuf/Thrift field number). */
  fieldId?: number;
  /** Logical type annotation; the modern replacement for `convertedType`. */
  logicalType?: LogicalType;
}
/**
 * Application-defined metadata pair (`KeyValue`).
 *
 * Appears on `FileMetaData.keyValueMetadata` and
 * `ColumnMetaData.keyValueMetadata`; this is where conventions like the
 * Arrow schema (`ARROW:schema`) live.
 *
 * ```ts no_run
 * import type { KeyValue } from 'internal:data/parquet/metadata';
 *
 * const kv: KeyValue = { key: 'writer.model.version', value: '1.2' };
 * ```
 *
 * @internal
 */
export interface KeyValue {
  key: string;
  value?: string;
}
/**
 * Everything needed to read one column chunk (`ColumnMetaData`).
 *
 * Locates the chunk's pages in the file (dictionary page first when present,
 * then data pages starting at `dataPageOffset`) and describes how to decode
 * them: physical type, encodings in play, and compression codec. `numValues`
 * counts leaf values including nulls — page reading stops once that many
 * values have been consumed.
 *
 * ```ts no_run
 * import { readFileMetaData, readPageHeader } from 'internal:data/parquet/metadata';
 *
 * const meta = readFileMetaData(footerBytes);
 * const cm = meta.rowGroups[0].columns[0].metaData!;
 * const start = cm.dictionaryPageOffset ?? cm.dataPageOffset;
 * const { header } = readPageHeader(fileBytes, Number(start));
 * ```
 *
 * @internal
 */
export interface ColumnMetaData {
  /** Physical type of the column's values (`PType`). */
  type: number;
  /** All `Encoding` values used by this chunk's pages and levels. */
  encodings: number[];
  /** Path from the schema root to this leaf, as `SchemaElement.name` segments. */
  pathInSchema: string[];
  /** `Compression` codec applied to page bodies. */
  codec: number;
  /** Total leaf values in the chunk, nulls included. */
  numValues: bigint;
  /** Byte size of all pages after decompression. */
  totalUncompressedSize: bigint;
  /** Byte size of all pages as stored. */
  totalCompressedSize: bigint;
  /** Per-column application metadata. */
  keyValueMetadata?: KeyValue[];
  /** Absolute file offset of the first data page. */
  dataPageOffset: bigint;
  /** Absolute file offset of the index page, if one was written. */
  indexPageOffset?: bigint;
  /** Absolute file offset of the dictionary page; absent when not dictionary-encoded. */
  dictionaryPageOffset?: bigint;
  /** Chunk-level min/max/null statistics. */
  statistics?: Statistics;
}
/**
 * A column's slice of one row group (`ColumnChunk`).
 *
 * In practice `metaData` is written inline and `filePath` is absent — the
 * chunk lives in the same file. `filePath` exists for the rarely-used
 * external-reference layout, which `fino:data/parquet` does not follow.
 *
 * ```ts no_run
 * import type { ColumnChunk } from 'internal:data/parquet/metadata';
 *
 * const chunk: ColumnChunk = { fileOffset: 4n, metaData: columnMeta };
 * ```
 *
 * @internal
 */
export interface ColumnChunk {
  /** File containing the chunk when stored externally; absent for same-file chunks. */
  filePath?: string;
  /** Absolute offset of the chunk's metadata (or start) in its file. */
  fileOffset: bigint;
  /** The chunk's column metadata; effectively always present in same-file layouts. */
  metaData?: ColumnMetaData;
}
/**
 * A horizontal slice of the table (`RowGroup`): one chunk per leaf column.
 *
 * `columns` is ordered to match the depth-first leaf order of the schema, so
 * the i-th chunk belongs to the i-th leaf. All chunks in a group cover the
 * same `numRows` rows.
 *
 * ```ts no_run
 * import { readFileMetaData } from 'internal:data/parquet/metadata';
 *
 * const meta = readFileMetaData(footerBytes);
 * for (const rg of meta.rowGroups) {
 *   console.log(`${rg.numRows} rows, ${rg.columns.length} leaf columns`);
 * }
 * ```
 *
 * @internal
 */
export interface RowGroup {
  /** One chunk per leaf column, in schema depth-first leaf order. */
  columns: ColumnChunk[];
  /** Total uncompressed byte size of the group's data. */
  totalByteSize: bigint;
  /** Row count covered by every chunk in this group. */
  numRows: bigint;
  /** Absolute file offset of the group's first page. */
  fileOffset?: bigint;
  /** Total compressed byte size of the group's data. */
  totalCompressedSize?: bigint;
  /** Zero-based position of this group within the file. */
  ordinal?: number;
}
/**
 * The file footer (`FileMetaData`) — the root of all Parquet metadata.
 *
 * Holds the flattened schema tree, the row-group index into the file's
 * column chunks, and file-level key/value metadata. Everything a reader
 * needs starts here; see `readFileMetaData` for how to locate and decode it.
 *
 * ```ts no_run
 * import { readFileMetaData } from 'internal:data/parquet/metadata';
 *
 * const meta = readFileMetaData(footerBytes);
 * console.log(meta.createdBy, meta.numRows);
 * const names = meta.schema.slice(1).map((el) => el.name);
 * ```
 *
 * @internal
 */
export interface FileMetaData {
  /** Format version written by the producer (this writer emits 2). */
  version: number;
  /** Schema tree flattened depth-first; element 0 is the root group. */
  schema: SchemaElement[];
  /** Total rows across all row groups. */
  numRows: bigint;
  /** Row groups in file order. */
  rowGroups: RowGroup[];
  /** File-level application metadata (e.g. an `ARROW:schema` entry). */
  keyValueMetadata?: KeyValue[];
  /** Writer identification string, e.g. `'fino'`. */
  createdBy?: string;
}
/**
 * Header payload for a v1 data page (`DataPageHeader`).
 *
 * A v1 page body is compressed as a single unit: repetition levels,
 * definition levels, then values. The level runs inside are length-prefixed
 * RLE/bit-packed hybrids.
 *
 * ```ts no_run
 * import { readPageHeader } from 'internal:data/parquet/metadata';
 * import { PageType } from 'internal:data/parquet/types';
 *
 * const { header } = readPageHeader(fileBytes, pageOffset);
 * if (header.type === PageType.DATA_PAGE) {
 *   const { numValues, encoding } = header.dataPageHeader!;
 * }
 * ```
 *
 * @internal
 */
export interface DataPageHeader {
  /** Leaf values in this page, nulls included. */
  numValues: number;
  /** `Encoding` of the value section. */
  encoding: number;
  /** `Encoding` of the definition-level run (RLE in practice). */
  definitionLevelEncoding: number;
  /** `Encoding` of the repetition-level run (RLE in practice). */
  repetitionLevelEncoding: number;
  /** Page-level min/max/null statistics. */
  statistics?: Statistics;
}
/**
 * Header payload for a dictionary page (`DictionaryPageHeader`).
 *
 * At most one per column chunk, stored before the data pages; its body is
 * the PLAIN-encoded dictionary that later `RLE_DICTIONARY`/
 * `PLAIN_DICTIONARY` data pages index into.
 *
 * ```ts no_run
 * import { readPageHeader } from 'internal:data/parquet/metadata';
 * import { PageType } from 'internal:data/parquet/types';
 *
 * const { header } = readPageHeader(fileBytes, Number(cm.dictionaryPageOffset!));
 * if (header.type === PageType.DICTIONARY_PAGE) {
 *   const entries = header.dictionaryPageHeader!.numValues;
 * }
 * ```
 *
 * @internal
 */
export interface DictionaryPageHeader {
  /** Number of dictionary entries. */
  numValues: number;
  /** `Encoding` of the dictionary values (PLAIN in practice). */
  encoding: number;
  /** True when entries are stored in ascending order. */
  isSorted?: boolean;
}
/**
 * Header payload for a v2 data page (`DataPageHeaderV2`).
 *
 * Unlike v1, the level runs are stored uncompressed (and without length
 * prefixes — their byte lengths live here in the header), so readers can
 * reach the levels without decompressing; only the value section is subject
 * to the chunk codec, and only when `isCompressed` is true.
 *
 * ```ts no_run
 * import { readPageHeader } from 'internal:data/parquet/metadata';
 * import { PageType } from 'internal:data/parquet/types';
 *
 * const { header, end } = readPageHeader(fileBytes, pageOffset);
 * if (header.type === PageType.DATA_PAGE_V2) {
 *   const h = header.dataPageHeaderV2!;
 *   const valuesStart = end + h.repetitionLevelsByteLength + h.definitionLevelsByteLength;
 * }
 * ```
 *
 * @internal
 */
export interface DataPageHeaderV2 {
  /** Leaf values in this page, nulls included. */
  numValues: number;
  /** How many of `numValues` are null. */
  numNulls: number;
  /** Rows covered by this page (differs from `numValues` for nested columns). */
  numRows: number;
  /** `Encoding` of the value section. */
  encoding: number;
  /** Byte length of the uncompressed definition-level run at the start of the body. */
  definitionLevelsByteLength: number;
  /** Byte length of the uncompressed repetition-level run at the start of the body. */
  repetitionLevelsByteLength: number;
  /** Whether the value section is compressed with the chunk codec. */
  isCompressed: boolean;
  /** Page-level min/max/null statistics. */
  statistics?: Statistics;
}
/**
 * The common page header (`PageHeader`) preceding every page body.
 *
 * `type` (a `PageType`) selects which of the per-kind payloads is present:
 * `dataPageHeader`, `dictionaryPageHeader`, or `dataPageHeaderV2` (index
 * pages carry none of these). The page body — `compressedPageSize` bytes —
 * immediately follows the header in the file, which is what makes
 * `readPageHeader`'s `end` offset useful for walking a chunk.
 *
 * ```ts no_run
 * import { readPageHeader, type PageHeader } from 'internal:data/parquet/metadata';
 *
 * let offset = Number(cm.dataPageOffset);
 * const { header, end }: { header: PageHeader; end: number } = readPageHeader(fileBytes, offset);
 * const body = fileBytes.subarray(end, end + header.compressedPageSize);
 * offset = end + header.compressedPageSize; // next page
 * ```
 *
 * @internal
 */
export interface PageHeader {
  /** Page kind (`PageType`); selects which payload field is set. */
  type: number;
  /** Byte size of the page body after decompression. */
  uncompressedPageSize: number;
  /** Byte size of the page body as stored in the file. */
  compressedPageSize: number;
  /** CRC32 of the page body, when the writer computed one. */
  crc?: number;
  /** Payload when `type` is DATA_PAGE. */
  dataPageHeader?: DataPageHeader;
  /** Payload when `type` is DICTIONARY_PAGE. */
  dictionaryPageHeader?: DictionaryPageHeader;
  /** Payload when `type` is DATA_PAGE_V2. */
  dataPageHeaderV2?: DataPageHeaderV2;
}
// --- declarative codecs ----------------------------------------------------

const LENIENT = Object.freeze({ lenient: true });

function readFields(p: Protocol, handler: (id: number, type: number) => boolean): void {
  p.readStructBegin();
  for (;;) {
    const field = p.readFieldBegin();
    if (field.type === TType.STOP) break;
    if (!handler(field.id, field.type)) skip(p, field.type);
    p.readFieldEnd();
  }
  p.readStructEnd();
}

function writeEmptyStructField(p: Protocol, id: number): void {
  p.writeFieldBegin('', TType.STRUCT, id);
  p.writeStructBegin();
  p.writeFieldStop();
  p.writeStructEnd();
  p.writeFieldEnd();
}

const StatisticsCodec = defineStruct<Statistics>(
  {
    max: { id: 1, type: 'binary', optional: true },
    min: { id: 2, type: 'binary', optional: true },
    nullCount: { id: 3, type: 'i64', optional: true },
    distinctCount: { id: 4, type: 'i64', optional: true },
    maxValue: { id: 5, type: 'binary', optional: true },
    minValue: { id: 6, type: 'binary', optional: true },
  },
  LENIENT,
);

const DecimalTypeCodec = defineStruct<DecimalType>(
  {
    scale: { id: 1, type: 'i32', required: true },
    precision: { id: 2, type: 'i32', required: true },
  },
  LENIENT,
);

const TimeUnitCodec: ThriftCodec<TimeUnit> = Object.freeze({
  wireType: TType.STRUCT,
  defaultValue: () => ({ unit: TimeUnitId.MILLIS }),
  read(p: Protocol): TimeUnit {
    let unit: number = TimeUnitId.MILLIS;
    readFields(p, (id, type) => {
      if (id === TimeUnitId.MILLIS || id === TimeUnitId.MICROS || id === TimeUnitId.NANOS) {
        unit = id;
        skip(p, type);
        return true;
      }
      return false;
    });
    return { unit };
  },
  write(p: Protocol, u: TimeUnit): void {
    p.writeStructBegin();
    writeEmptyStructField(p, u.unit);
    p.writeFieldStop();
    p.writeStructEnd();
  },
});

const TimeTypeCodec = defineStruct<TimeType>(
  {
    isAdjustedToUTC: { id: 1, type: 'bool', required: true },
    unit: { id: 2, type: TimeUnitCodec, required: true },
  },
  LENIENT,
);

const TimestampTypeCodec = defineStruct<TimestampType>(
  {
    isAdjustedToUTC: { id: 1, type: 'bool', required: true },
    unit: { id: 2, type: TimeUnitCodec, required: true },
  },
  LENIENT,
);

const IntTypeCodec = defineStruct<IntType>(
  {
    bitWidth: { id: 1, type: 'byte', required: true },
    isSigned: { id: 2, type: 'bool', required: true, default: true },
  },
  LENIENT,
);

const EMPTY_LOGICAL_BY_ID = new Map<number, string>([
  [LogicalTypeId.STRING, 'string'],
  [LogicalTypeId.MAP, 'map'],
  [LogicalTypeId.LIST, 'list'],
  [LogicalTypeId.ENUM, 'enum'],
  [LogicalTypeId.DATE, 'date'],
  [LogicalTypeId.JSON, 'json'],
  [LogicalTypeId.BSON, 'bson'],
  [LogicalTypeId.UUID, 'uuid'],
  [LogicalTypeId.FLOAT16, 'float16'],
]);

const EMPTY_LOGICAL_BY_KIND = new Map<string, number>([
  ...[...EMPTY_LOGICAL_BY_ID].map(([id, kind]): [string, number] => [kind, id]),
  ['unknown', LogicalTypeId.UNKNOWN],
]);

const LogicalTypeCodec: ThriftCodec<LogicalType> = Object.freeze({
  wireType: TType.STRUCT,
  defaultValue: () => ({ kind: 'unknown' }),
  read(p: Protocol): LogicalType {
    const lt: LogicalType = { kind: 'unknown' };
    readFields(p, (id, type) => {
      const emptyKind = EMPTY_LOGICAL_BY_ID.get(id);
      if (emptyKind !== undefined) {
        lt.kind = emptyKind;
        skip(p, type);
        return true;
      }
      switch (id) {
        case LogicalTypeId.DECIMAL:
          lt.kind = 'decimal';
          lt.decimal = DecimalTypeCodec.read(p);
          return true;
        case LogicalTypeId.TIME:
          lt.kind = 'time';
          lt.time = TimeTypeCodec.read(p);
          return true;
        case LogicalTypeId.TIMESTAMP:
          lt.kind = 'timestamp';
          lt.timestamp = TimestampTypeCodec.read(p);
          return true;
        case LogicalTypeId.INTEGER:
          lt.kind = 'integer';
          lt.integer = IntTypeCodec.read(p);
          return true;
        default:
          return false;
      }
    });
    return lt;
  },
  write(p: Protocol, lt: LogicalType): void {
    p.writeStructBegin();
    const emptyId = EMPTY_LOGICAL_BY_KIND.get(lt.kind);
    if (emptyId !== undefined) {
      writeEmptyStructField(p, emptyId);
    } else if (lt.kind === 'decimal') {
      p.writeFieldBegin('', TType.STRUCT, LogicalTypeId.DECIMAL);
      DecimalTypeCodec.write(p, lt.decimal!);
      p.writeFieldEnd();
    } else if (lt.kind === 'time') {
      p.writeFieldBegin('', TType.STRUCT, LogicalTypeId.TIME);
      TimeTypeCodec.write(p, lt.time!);
      p.writeFieldEnd();
    } else if (lt.kind === 'timestamp') {
      p.writeFieldBegin('', TType.STRUCT, LogicalTypeId.TIMESTAMP);
      TimestampTypeCodec.write(p, lt.timestamp!);
      p.writeFieldEnd();
    } else if (lt.kind === 'integer') {
      p.writeFieldBegin('', TType.STRUCT, LogicalTypeId.INTEGER);
      IntTypeCodec.write(p, lt.integer!);
      p.writeFieldEnd();
    }
    p.writeFieldStop();
    p.writeStructEnd();
  },
});

const SchemaElementCodec = defineStruct<SchemaElement>(
  {
    type: { id: 1, type: 'i32', optional: true },
    typeLength: { id: 2, type: 'i32', optional: true },
    repetitionType: { id: 3, type: 'i32', optional: true },
    name: { id: 4, type: 'string', required: true },
    numChildren: { id: 5, type: 'i32', optional: true },
    convertedType: { id: 6, type: 'i32', optional: true },
    scale: { id: 7, type: 'i32', optional: true },
    precision: { id: 8, type: 'i32', optional: true },
    fieldId: { id: 9, type: 'i32', optional: true },
    logicalType: { id: 10, type: LogicalTypeCodec, optional: true },
  },
  LENIENT,
);

const KeyValueCodec = defineStruct<KeyValue>(
  {
    key: { id: 1, type: 'string', required: true },
    value: { id: 2, type: 'string', optional: true },
  },
  LENIENT,
);

const ColumnMetaDataCodec = defineStruct<ColumnMetaData>(
  {
    type: { id: 1, type: 'i32', required: true },
    encodings: { id: 2, type: thriftList('i32'), required: true },
    pathInSchema: { id: 3, type: thriftList('string'), required: true },
    codec: { id: 4, type: 'i32', required: true },
    numValues: { id: 5, type: 'i64', required: true },
    totalUncompressedSize: { id: 6, type: 'i64', required: true },
    totalCompressedSize: { id: 7, type: 'i64', required: true },
    keyValueMetadata: { id: 8, type: thriftList(KeyValueCodec), optional: true },
    dataPageOffset: { id: 9, type: 'i64', required: true },
    indexPageOffset: { id: 10, type: 'i64', optional: true },
    dictionaryPageOffset: { id: 11, type: 'i64', optional: true },
    statistics: { id: 12, type: StatisticsCodec, optional: true },
  },
  LENIENT,
);

const ColumnChunkCodec = defineStruct<ColumnChunk>(
  {
    filePath: { id: 1, type: 'string', optional: true },
    fileOffset: { id: 2, type: 'i64', required: true },
    metaData: { id: 3, type: ColumnMetaDataCodec, optional: true },
  },
  LENIENT,
);

const RowGroupCodec = defineStruct<RowGroup>(
  {
    columns: { id: 1, type: thriftList(ColumnChunkCodec), required: true },
    totalByteSize: { id: 2, type: 'i64', required: true },
    numRows: { id: 3, type: 'i64', required: true },
    fileOffset: { id: 5, type: 'i64', optional: true },
    totalCompressedSize: { id: 6, type: 'i64', optional: true },
    ordinal: { id: 7, type: 'i16', optional: true },
  },
  LENIENT,
);

const FileMetaDataCodec = defineStruct<FileMetaData>(
  {
    version: { id: 1, type: 'i32', required: true },
    schema: { id: 2, type: thriftList(SchemaElementCodec), required: true },
    numRows: { id: 3, type: 'i64', required: true },
    rowGroups: { id: 4, type: thriftList(RowGroupCodec), required: true },
    keyValueMetadata: { id: 5, type: thriftList(KeyValueCodec), optional: true },
    createdBy: { id: 6, type: 'string', optional: true },
  },
  LENIENT,
);

const DataPageHeaderCodec = defineStruct<DataPageHeader>(
  {
    numValues: { id: 1, type: 'i32', required: true },
    encoding: { id: 2, type: 'i32', required: true },
    definitionLevelEncoding: { id: 3, type: 'i32', required: true },
    repetitionLevelEncoding: { id: 4, type: 'i32', required: true },
    statistics: { id: 5, type: StatisticsCodec, optional: true },
  },
  LENIENT,
);

const DictionaryPageHeaderCodec = defineStruct<DictionaryPageHeader>(
  {
    numValues: { id: 1, type: 'i32', required: true },
    encoding: { id: 2, type: 'i32', required: true },
    isSorted: { id: 3, type: 'bool', optional: true },
  },
  LENIENT,
);

const DataPageHeaderV2Codec = defineStruct<DataPageHeaderV2>(
  {
    numValues: { id: 1, type: 'i32', required: true },
    numNulls: { id: 2, type: 'i32', required: true },
    numRows: { id: 3, type: 'i32', required: true },
    encoding: { id: 4, type: 'i32', required: true },
    definitionLevelsByteLength: { id: 5, type: 'i32', required: true },
    repetitionLevelsByteLength: { id: 6, type: 'i32', required: true },
    isCompressed: { id: 7, type: 'bool', required: true, default: true },
    statistics: { id: 8, type: StatisticsCodec, optional: true },
  },
  LENIENT,
);

const PageHeaderCodec = defineStruct<PageHeader>(
  {
    type: { id: 1, type: 'i32', required: true },
    uncompressedPageSize: { id: 2, type: 'i32', required: true },
    compressedPageSize: { id: 3, type: 'i32', required: true },
    crc: { id: 4, type: 'i32', optional: true },
    dataPageHeader: { id: 5, type: DataPageHeaderCodec, optional: true },
    dictionaryPageHeader: { id: 7, type: DictionaryPageHeaderCodec, optional: true },
    dataPageHeaderV2: { id: 8, type: DataPageHeaderV2Codec, optional: true },
  },
  LENIENT,
);

/**
 * Decode the `PageHeader` starting at `offset` in `bytes`.
 *
 * Page headers are variable-length, so `end` — the index of the first byte
 * after the header, relative to the start of `bytes` — is returned alongside
 * the decoded header. The page body occupies the next
 * `header.compressedPageSize` bytes, which makes
 * `end + header.compressedPageSize` the offset of the following page.
 *
 * Throws `ThriftError` if the buffer ends inside the header.
 *
 * ```ts no_run
 * import { readPageHeader } from 'internal:data/parquet/metadata';
 *
 * let offset = Number(cm.dictionaryPageOffset ?? cm.dataPageOffset);
 * let seen = 0;
 * while (seen < Number(cm.numValues)) {
 *   const { header, end } = readPageHeader(fileBytes, offset);
 *   const body = fileBytes.subarray(end, end + header.compressedPageSize);
 *   offset = end + header.compressedPageSize;
 *   seen += header.dataPageHeader?.numValues ?? header.dataPageHeaderV2?.numValues ?? 0;
 * }
 * ```
 *
 * @internal
 */
export function readPageHeader(
  bytes: Uint8Array,
  offset: number,
): {
  header: PageHeader;
  end: number;
} {
  const p = new CompactProtocol(bytes.subarray(offset));
  const header = PageHeaderCodec.read(p);
  return {
    header,
    end: offset + p.position(),
  };
}

/**
 * Encode a `PageHeader` to compact-protocol bytes.
 *
 * The result goes into the file immediately before the page body it
 * describes. Optional fields (`crc` and the per-kind payloads) are written
 * only when present; the caller is responsible for setting the payload that
 * matches `type`.
 *
 * ```ts no_run
 * import { writePageHeader } from 'internal:data/parquet/metadata';
 * import { PageType, Encoding } from 'internal:data/parquet/types';
 *
 * const header = writePageHeader({
 *   type: PageType.DATA_PAGE_V2,
 *   uncompressedPageSize: body.byteLength,
 *   compressedPageSize: compressedBody.byteLength,
 *   dataPageHeaderV2: {
 *     numValues, numNulls, numRows,
 *     encoding: Encoding.PLAIN,
 *     definitionLevelsByteLength: defLevels.byteLength,
 *     repetitionLevelsByteLength: 0,
 *     isCompressed: true,
 *   },
 * });
 * // file layout: ...header bytes, then compressedBody...
 * ```
 *
 * @internal
 */
export function writePageHeader(h: PageHeader): Uint8Array {
  return PageHeaderCodec.encode(h);
}

/**
 * Decode a `FileMetaData` footer from compact-protocol bytes.
 *
 * `bytes` should be the footer slice of a Parquet file: the file ends with
 * `footer, footerLen (u32 little-endian), 'PAR1'`, so the footer occupies
 * `footerLen` bytes ending 8 bytes before EOF. Decoding starts at byte 0 and
 * stops at the struct's STOP marker; unknown fields are skipped and absent
 * required fields decode to zero values.
 *
 * Throws `ThriftError` if the slice is truncated mid-structure.
 *
 * ```ts no_run
 * import { readFileMetaData } from 'internal:data/parquet/metadata';
 *
 * const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
 * const footerLen = dv.getUint32(file.byteLength - 8, true);
 * const meta = readFileMetaData(file.subarray(file.byteLength - 8 - footerLen, file.byteLength - 8));
 * console.log(meta.numRows, meta.rowGroups.length);
 * ```
 *
 * @internal
 */
export function readFileMetaData(bytes: Uint8Array): FileMetaData {
  return FileMetaDataCodec.decode(bytes);
}

/**
 * Encode a `FileMetaData` footer to compact-protocol bytes.
 *
 * Produces only the Thrift struct; to finish a Parquet file the caller
 * appends the footer's byte length as a little-endian u32 followed by the
 * `'PAR1'` magic.
 *
 * ```ts no_run
 * import { writeFileMetaData } from 'internal:data/parquet/metadata';
 *
 * const footer = writeFileMetaData(meta);
 * const len = new Uint8Array(4);
 * new DataView(len.buffer).setUint32(0, footer.byteLength, true);
 * // file layout: 'PAR1', ...pages..., footer, len, 'PAR1'
 * ```
 *
 * @internal
 */
export function writeFileMetaData(fm: FileMetaData): Uint8Array {
  return FileMetaDataCodec.encode(fm);
}
