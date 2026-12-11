/**
 * Parquet reader: Parquet file bytes → Arrow.
 *
 * This is the file-level layer of the Parquet reader, and the module behind
 * the public `readParquet` export of `fino:data/parquet`. It validates the
 * `PAR1` magic at both ends of the file, Thrift-decodes the footer
 * (`metadata.ts`), and turns the flat `SchemaElement` list into a schema node
 * tree of flat leaves and nested list/struct/map groups (`nested.ts`). Each
 * row group then becomes one Arrow `RecordBatch`: every leaf column's page
 * stream is decoded through `column-reader.ts` (all value encodings, v1 and
 * v2 data pages), and nested vectors are reassembled from the repetition/
 * definition levels. The batches are concatenated into a single Arrow
 * `Table`.
 *
 * Decoding is eager within each selected chunk. `ParquetReadOptions` can
 * project top-level fields and select row groups before page decoding; callers
 * that omit options retain the original whole-file behavior.
 *
 * ```ts no_run
 * import { readParquet } from 'internal:data/parquet/reader';
 *
 * const table = readParquet(fileBytes);
 * console.log(table.numRows, table.schema.fields.map((f) => f.name));
 * ```
 *
 * File layout follows the Parquet format spec:
 * https://parquet.apache.org/docs/file-format/
 *
 * @internal
 */
import {
  RecordBatch,
  Schema,
  Table,
  Vector,
  makeVector,
  vectorFromArray,
  type DataType,
} from 'fino:data/arrow';
import { ByteReader } from 'fino:format/thrift';
import { Compression, Encoding, PageType, PType, ParquetError } from './types.ts';
import {
  readFileMetaData,
  readPageHeader,
  type ColumnMetaData,
  type FileMetaData,
} from './metadata.ts';
import { readColumnPages } from './column-reader.ts';
import { decompressPage } from './compression.ts';
import { decodeDictionaryIndices } from './encoding.ts';
import { bitWidthForMax, decodeRleHybrid } from './levels.ts';
import {
  bytesSource,
  isRandomAccessSource,
  readRanges,
  type RandomAccessReadOptions,
  type RandomAccessSource,
} from 'fino:bytes/random-access';
import {
  schemaElementsToNodes,
  collectLeaves,
  assembleTree,
  type LeafStream,
  type Node,
} from './nested.ts';
import type { ColumnDescriptor } from './schema.ts';
const MAGIC = [80, 65, 82, 49];
function checkMagic(bytes: Uint8Array): void {
  if (bytes.byteLength < 12) throw new ParquetError('not a Parquet file (too short)');
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== MAGIC[i] || bytes[bytes.byteLength - 4 + i] !== MAGIC[i]) {
      throw new ParquetError('not a Parquet file (missing PAR1 magic)');
    }
  }
}

/**
 * Selective decode options for `readParquet`.
 *
 * Projection names refer to top-level Arrow fields and are returned in the
 * requested order. Row-group indices are zero-based and likewise preserve the
 * requested order. Omitting either option reads the full corresponding axis.
 */
export interface ParquetReadOptions {
  /** Top-level fields to decode, in output order. */
  columns?: readonly string[];
  /** Zero-based row groups to decode, in output order. */
  rowGroups?: readonly number[];
}

/**
 * Decoded scalar statistics for one top-level Parquet column.
 *
 * @internal
 */
export interface ParquetColumnStatistics {
  min?: unknown;
  max?: unknown;
  nullCount?: bigint;
}

/**
 * Planning metadata used by the DataFrame Parquet scan.
 *
 * @internal
 */
export interface ParquetFileInfo {
  schema: Schema;
  rowGroups: Array<{
    index: number;
    numRows: number;
    columns: Record<string, ParquetColumnStatistics>;
  }>;
}

interface ParsedFile extends FileLayout {
  bytes: Uint8Array;
}

/**
 * Footer length from a file's trailing 8 bytes (u32 length + `PAR1`),
 * validated against the file size.
 */
function footerLength(trailer: Uint8Array, fileSize: number): number {
  for (let i = 0; i < 4; i++)
    if (trailer[4 + i] !== MAGIC[i])
      throw new ParquetError('not a Parquet file (missing PAR1 magic)');
  const length = new DataView(trailer.buffer, trailer.byteOffset, 8).getUint32(0, true);
  if (fileSize - 8 - length < 4) throw new ParquetError('corrupt Parquet footer length');
  return length;
}

function parseFile(input: Uint8Array | ArrayBuffer): ParsedFile {
  const bytes = input instanceof ArrayBuffer ? new Uint8Array(input) : input;
  checkMagic(bytes);
  const length = footerLength(bytes.subarray(bytes.byteLength - 8), bytes.byteLength);
  const footerStart = bytes.byteLength - 8 - length;
  return { bytes, ...layoutFromFooter(bytes.subarray(footerStart, bytes.byteLength - 8)) };
}

function decodeStatistic(bytes: Uint8Array | undefined, descriptor: ColumnDescriptor): unknown {
  if (bytes === undefined) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let physical: unknown;
  switch (descriptor.physicalType) {
    case PType.BOOLEAN:
      physical = bytes[0] !== 0;
      break;
    case PType.INT32:
      physical =
        descriptor.arrowField.type.kind === 'int' && !descriptor.arrowField.type.signed
          ? view.getUint32(0, true)
          : view.getInt32(0, true);
      break;
    case PType.INT64:
      physical =
        descriptor.arrowField.type.kind === 'int' && !descriptor.arrowField.type.signed
          ? view.getBigUint64(0, true)
          : view.getBigInt64(0, true);
      break;
    case PType.FLOAT:
      physical = view.getFloat32(0, true);
      break;
    case PType.DOUBLE:
      physical = view.getFloat64(0, true);
      break;
    default:
      physical = bytes;
  }
  return descriptor.decode(physical);
}

/**
 * Inspect schema and conservative scalar row-group statistics without
 * decoding column pages.
 *
 * @internal
 */
export function inspectParquet(input: Uint8Array | ArrayBuffer): ParquetFileInfo {
  return inspectLayout(parseFile(input));
}

function inspectLayout(layout: FileLayout): ParquetFileInfo {
  const { meta, schema, nodes, leafOffsets: offsets } = layout;
  return {
    schema,
    rowGroups: meta.rowGroups.map((group, index) => {
      const columns: Record<string, ParquetColumnStatistics> = {};
      for (let nodeIndex = 0; nodeIndex < nodes.length; nodeIndex++) {
        const node = nodes[nodeIndex]!;
        if (node.kind !== 'leaf' || !node.descriptor) continue;
        const statistics = group.columns[offsets[nodeIndex]!]!.metaData?.statistics;
        if (!statistics) continue;
        const min = decodeStatistic(statistics.minValue ?? statistics.min, node.descriptor);
        const max = decodeStatistic(statistics.maxValue ?? statistics.max, node.descriptor);
        columns[node.name] = {
          ...(min === undefined ? {} : { min }),
          ...(max === undefined ? {} : { max }),
          ...(statistics.nullCount === undefined ? {} : { nullCount: statistics.nullCount }),
        };
      }
      return {
        index,
        numRows: Number(group.numRows),
        columns,
      };
    }),
  };
}
/**
 * Decode a complete Parquet file into an Arrow `Table`.
 *
 * Accepts the file's bytes as a `Uint8Array` or `ArrayBuffer` (an
 * `ArrayBuffer` is viewed in place, not copied). Each row group in the file
 * becomes one `RecordBatch` in the returned table; a file with no row groups
 * yields a table containing a single zero-row batch, so the schema is always
 * preserved. Values arrive already converted to their Arrow logical types —
 * strings, decimals, dates, timestamps, nested lists/structs/maps, and so on.
 *
 * Throws `ParquetError` if the input is too short or missing the `PAR1`
 * magic, if the footer length is corrupt, if a row group's column-chunk count
 * does not match the schema's leaf count, or if a column chunk carries no
 * metadata. Errors from deeper layers (unsupported codec, malformed pages,
 * bad level streams) propagate as `ParquetError` too.
 *
 * ```ts no_run
 * import { readParquet } from 'internal:data/parquet/reader';
 * import { DiskFileSystem } from 'fino:file';
 *
 * const file = await new DiskFileSystem().open('/data/events.parquet', 'r');
 * const table = readParquet(await file.bytes());
 * await file.close();
 * for (const row of table) console.log(row);
 * ```
 */
export function readParquet(
  input: Uint8Array | ArrayBuffer,
  options: ParquetReadOptions = {},
): Table {
  const layout = parseFile(input);
  const plan = planRead(layout, options);
  const whole = { bytes: layout.bytes, base: 0 };
  const batches = plan.rowGroups.map((index) => decodeRowGroup(layout, plan, index, () => whole));
  return finishTable(layout, plan, batches);
}

// ---------------------------------------------------------------------------
// Shared read planning and row-group decoding
// ---------------------------------------------------------------------------

interface FileLayout {
  meta: FileMetaData;
  schema: Schema;
  nodes: Node[];
  /** Index of each top-level node's first leaf column. */
  leafOffsets: number[];
  totalLeaves: number;
}

interface ReadPlan {
  nodeIndices: number[];
  schema: Schema;
  rowGroups: number[];
}

/** Bytes holding a column chunk, and the file offset of `bytes[0]`. */
interface ChunkBytes {
  bytes: Uint8Array;
  base: number;
}

function layoutFromFooter(footer: Uint8Array): FileLayout {
  const meta = readFileMetaData(footer);
  const { schema, nodes } = schemaElementsToNodes(meta.schema);
  const leafOffsets: number[] = [];
  let totalLeaves = 0;
  for (const node of nodes) {
    leafOffsets.push(totalLeaves);
    totalLeaves += collectLeaves(node).length;
  }
  return { meta, schema, nodes, leafOffsets, totalLeaves };
}

function planRead(layout: FileLayout, options: ParquetReadOptions): ReadPlan {
  const { nodes, meta } = layout;
  const nodeIndices =
    options.columns === undefined
      ? nodes.map((_, index) => index)
      : options.columns.map((name) => {
          const index = nodes.findIndex((node) => node.name === name);
          if (index < 0) throw new ParquetError(`unknown projected column "${name}"`);
          return index;
        });
  if (new Set(nodeIndices).size !== nodeIndices.length)
    throw new ParquetError('projected columns must be unique');
  const rowGroups =
    options.rowGroups === undefined
      ? meta.rowGroups.map((_, index) => index)
      : options.rowGroups.map((index) => {
          if (!Number.isSafeInteger(index) || index < 0 || index >= meta.rowGroups.length)
            throw new ParquetError(`row group index ${index} is out of range`);
          return index;
        });
  const schema = new Schema(nodeIndices.map((index) => nodes[index]!.field));
  return { nodeIndices, schema, rowGroups };
}

/** Leaf column indices a plan needs, in file order. */
function plannedLeaves(layout: FileLayout, plan: ReadPlan): number[] {
  const leaves: number[] = [];
  for (const nodeIndex of plan.nodeIndices) {
    const count = collectLeaves(layout.nodes[nodeIndex]!).length;
    for (let i = 0; i < count; i++) leaves.push(layout.leafOffsets[nodeIndex]! + i);
  }
  return leaves;
}

function chunkMeta(layout: FileLayout, groupIndex: number, leafIndex: number): ColumnMetaData {
  const rowGroup = layout.meta.rowGroups[groupIndex]!;
  if (rowGroup.columns.length !== layout.totalLeaves) {
    throw new ParquetError(
      `row group has ${rowGroup.columns.length} leaf columns, schema has ${layout.totalLeaves}`,
    );
  }
  const meta = rowGroup.columns[leafIndex]!.metaData;
  if (meta === undefined) throw new ParquetError(`column chunk ${leafIndex} has no metadata`);
  return meta;
}

/** File byte span of one column chunk: its first page through its last. */
function chunkRange(meta: ColumnMetaData): { offset: number; length: number } {
  const offset = Number(meta.dictionaryPageOffset ?? meta.dataPageOffset);
  const length = Number(meta.totalCompressedSize);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0)
    throw new ParquetError('corrupt column chunk offsets');
  return { offset, length };
}

function decodeRowGroup(
  layout: FileLayout,
  plan: ReadPlan,
  groupIndex: number,
  chunk: (leafIndex: number) => ChunkBytes,
): RecordBatch {
  const numRows = Number(layout.meta.rowGroups[groupIndex]!.numRows);
  const columns: Vector[] = plan.nodeIndices.map((nodeIndex) => {
    const node = layout.nodes[nodeIndex]!;
    if (node.kind === 'leaf' && node.descriptor && node.descriptor.maxRepetitionLevel === 0) {
      const leafIndex = layout.leafOffsets[nodeIndex]!;
      const meta = chunkMeta(layout, groupIndex, leafIndex);
      const { bytes, base } = chunk(leafIndex);
      return readFlatLeafColumn(bytes, base, node.descriptor, meta, numRows);
    }
    const streams = collectLeaves(node).map((descriptor, localIndex) => {
      const leafIndex = layout.leafOffsets[nodeIndex]! + localIndex;
      const meta = chunkMeta(layout, groupIndex, leafIndex);
      const { bytes, base } = chunk(leafIndex);
      return readLeafStream(bytes, base, descriptor, meta);
    });
    return assembleTree(node, streams, numRows);
  });
  return new RecordBatch(plan.schema, columns);
}

function flatDirectByteWidth(type: DataType, physicalType: number, typeLength?: number): number {
  switch (physicalType) {
    case PType.INT32:
      if (
        (type.kind === 'int' && type.bitWidth === 32) ||
        (type.kind === 'date' && type.unit === 0) ||
        (type.kind === 'time' && type.bitWidth === 32)
      ) {
        return 4;
      }
      return 0;
    case PType.INT64:
      if (
        (type.kind === 'int' && type.bitWidth === 64) ||
        type.kind === 'timestamp' ||
        (type.kind === 'time' && type.bitWidth === 64)
      ) {
        return 8;
      }
      return 0;
    case PType.FLOAT:
      return type.kind === 'float' && type.precision === 1 ? 4 : 0;
    case PType.DOUBLE:
      return type.kind === 'float' && type.precision === 2 ? 8 : 0;
    case PType.FIXED_LEN_BYTE_ARRAY:
      return type.kind === 'fixedsizebinary' && type.byteWidth === typeLength ? type.byteWidth : 0;
    default:
      return 0;
  }
}

interface RawFlatPage {
  kind: 'plain' | 'dict';
  numValues: number;
  nonNull: number;
  defLevels: number[] | null;
  valueBytes: Uint8Array;
  indices: number[] | null;
}

function countNonNullLevels(defLevels: number[] | null, maxDef: number, numValues: number): number {
  if (defLevels === null) return numValues;
  let n = 0;
  for (let i = 0; i < defLevels.length; i++) if (defLevels[i] === maxDef) n++;
  return n;
}

function adjustChunkMeta(base: number, meta: ColumnMetaData): ColumnMetaData {
  if (base === 0) return meta;
  const shift = BigInt(base);
  return {
    ...meta,
    dataPageOffset: meta.dataPageOffset - shift,
    ...(meta.dictionaryPageOffset === undefined
      ? {}
      : { dictionaryPageOffset: meta.dictionaryPageOffset - shift }),
  };
}

function tryReadFlatDirect(
  bytes: Uint8Array,
  descriptor: ColumnDescriptor,
  meta: ColumnMetaData,
  numRows: number,
  width: number,
  isVarBytes: boolean,
): Vector | null {
  const totalLeaves = Number(meta.numValues);
  if (totalLeaves !== numRows) return null;
  const maxDef = descriptor.maxDefinitionLevel;
  let offset =
    meta.dictionaryPageOffset !== undefined
      ? Number(meta.dictionaryPageOffset)
      : Number(meta.dataPageOffset);
  let dictRaw: Uint8Array | null = null;
  let dictStarts: Int32Array | null = null;
  let dictEnds: Int32Array | null = null;
  let dictCount = 0;
  const pages: RawFlatPage[] = [];
  let seen = 0;
  let totalNonNull = 0;

  while (seen < totalLeaves) {
    const { header, end } = readPageHeader(bytes, offset);
    if (header.compressedPageSize < 0 || header.uncompressedPageSize < 0) {
      throw new ParquetError('Parquet page sizes must be non-negative');
    }
    if (end + header.compressedPageSize > bytes.byteLength) {
      throw new ParquetError('truncated Parquet page body');
    }
    const pageBytes = bytes.subarray(end, end + header.compressedPageSize);
    offset = end + header.compressedPageSize;

    if (header.type === PageType.DICTIONARY_PAGE) {
      const dh = header.dictionaryPageHeader!;
      const uncompressed = decompressPage(meta.codec, pageBytes, header.uncompressedPageSize);
      dictRaw = uncompressed;
      dictCount = dh.numValues;
      if (isVarBytes) {
        const dv = new DataView(
          uncompressed.buffer,
          uncompressed.byteOffset,
          uncompressed.byteLength,
        );
        dictStarts = new Int32Array(dictCount);
        dictEnds = new Int32Array(dictCount);
        let pos = 0;
        for (let i = 0; i < dictCount; i++) {
          if (pos + 4 > uncompressed.byteLength) {
            throw new ParquetError('truncated Parquet dictionary BYTE_ARRAY length');
          }
          const len = dv.getUint32(pos, true);
          pos += 4;
          if (pos + len > uncompressed.byteLength) {
            throw new ParquetError('truncated Parquet dictionary BYTE_ARRAY payload');
          }
          dictStarts[i] = pos;
          pos += len;
          dictEnds[i] = pos;
        }
      }
      continue;
    }

    if (header.type === PageType.INDEX_PAGE) continue;

    let encoding: number;
    let pageNumValues: number;
    let nonNull: number;
    let defLevels: number[] | null = null;
    let valueBytes: Uint8Array;

    if (header.type === PageType.DATA_PAGE) {
      const dph = header.dataPageHeader!;
      encoding = dph.encoding;
      if (
        encoding !== Encoding.PLAIN &&
        encoding !== Encoding.RLE_DICTIONARY &&
        encoding !== Encoding.PLAIN_DICTIONARY
      ) {
        return null;
      }
      const uncompressed = decompressPage(meta.codec, pageBytes, header.uncompressedPageSize);
      const reader = new ByteReader(uncompressed);
      if (maxDef > 0) {
        reader.readBytes(4);
        defLevels = decodeRleHybrid(reader, bitWidthForMax(maxDef), dph.numValues);
      }
      valueBytes = reader.readBytes(reader.remaining);
      pageNumValues = dph.numValues;
      nonNull = countNonNullLevels(defLevels, maxDef, pageNumValues);
    } else if (header.type === PageType.DATA_PAGE_V2) {
      const v2 = header.dataPageHeaderV2!;
      encoding = v2.encoding;
      if (
        encoding !== Encoding.PLAIN &&
        encoding !== Encoding.RLE_DICTIONARY &&
        encoding !== Encoding.PLAIN_DICTIONARY
      ) {
        return null;
      }
      const repLen = v2.repetitionLevelsByteLength;
      const defLen = v2.definitionLevelsByteLength;
      if (repLen < 0 || defLen < 0 || repLen + defLen > pageBytes.byteLength) {
        throw new ParquetError('invalid Parquet data page v2 level lengths');
      }
      const expectedValueBytes = header.uncompressedPageSize - repLen - defLen;
      if (expectedValueBytes < 0) {
        throw new ParquetError('Parquet data page v2 levels exceed its uncompressed page size');
      }
      const defBytes = pageBytes.subarray(repLen, repLen + defLen);
      const rawValues = pageBytes.subarray(repLen + defLen);
      valueBytes = v2.isCompressed
        ? decompressPage(meta.codec, rawValues, expectedValueBytes)
        : decompressPage(Compression.UNCOMPRESSED, rawValues, expectedValueBytes);
      defLevels =
        maxDef > 0
          ? decodeRleHybrid(new ByteReader(defBytes), bitWidthForMax(maxDef), v2.numValues)
          : null;
      pageNumValues = v2.numValues;
      nonNull = v2.numValues - v2.numNulls;
    } else {
      throw new ParquetError(`unexpected Parquet page type ${header.type}`);
    }

    if (encoding === Encoding.PLAIN) {
      if (width > 0 && valueBytes.byteLength < nonNull * width) {
        throw new ParquetError('truncated Parquet PLAIN page');
      }
      pages.push({
        kind: 'plain',
        numValues: pageNumValues,
        nonNull,
        defLevels,
        valueBytes,
        indices: null,
      });
    } else {
      if (dictRaw === null) {
        throw new ParquetError('dictionary-encoded page before its dictionary page');
      }
      if (width > 0 && dictRaw.byteLength < dictCount * width) {
        throw new ParquetError('truncated Parquet dictionary page');
      }
      const indices = decodeDictionaryIndices(valueBytes, nonNull);
      for (let i = 0; i < indices.length; i++) {
        const idx = indices[i]!;
        if (idx < 0 || idx >= dictCount) {
          throw new ParquetError(`Parquet dictionary index ${idx} out of range (${dictCount})`);
        }
      }
      pages.push({
        kind: 'dict',
        numValues: pageNumValues,
        nonNull,
        defLevels,
        valueBytes,
        indices,
      });
    }
    totalNonNull += nonNull;
    seen += pageNumValues;
  }

  const nullCount = numRows - totalNonNull;
  const validity = nullCount > 0 ? new Uint8Array((numRows + 7) >> 3) : null;
  const type = descriptor.arrowField.type;

  if (width > 0) {
    if (pages.length === 1 && pages[0]!.kind === 'plain' && nullCount === 0) {
      const vb = pages[0]!.valueBytes;
      const needed = numRows * width;
      const values =
        vb.byteOffset === 0 && vb.byteLength === needed && vb.buffer.byteLength === needed
          ? vb
          : vb.slice(0, needed);
      return makeVector({
        type,
        length: numRows,
        validity: null,
        nullCount: 0,
        values,
      });
    }
    const outValues = new Uint8Array(numRows * width);
    let row = 0;
    for (const page of pages) {
      if (page.kind === 'plain') {
        if (page.defLevels === null || page.nonNull === page.numValues) {
          if (validity !== null) {
            for (let i = 0; i < page.numValues; i++) {
              const r = row + i;
              validity[r >> 3]! |= 1 << (r & 7);
            }
          }
          outValues.set(page.valueBytes.subarray(0, page.numValues * width), row * width);
          row += page.numValues;
        } else {
          const vb = page.valueBytes;
          let srcOff = 0;
          for (let i = 0; i < page.numValues; i++) {
            if (page.defLevels[i] === maxDef) {
              validity![row >> 3]! |= 1 << (row & 7);
              const dstOff = row * width;
              for (let b = 0; b < width; b++) outValues[dstOff + b] = vb[srcOff + b]!;
              srcOff += width;
            }
            row++;
          }
        }
      } else {
        const indices = page.indices!;
        const dict = dictRaw!;
        if (page.defLevels === null || page.nonNull === page.numValues) {
          for (let i = 0; i < page.numValues; i++) {
            if (validity !== null) validity[row >> 3]! |= 1 << (row & 7);
            const srcOff = indices[i]! * width;
            const dstOff = row * width;
            for (let b = 0; b < width; b++) outValues[dstOff + b] = dict[srcOff + b]!;
            row++;
          }
        } else {
          let vi = 0;
          for (let i = 0; i < page.numValues; i++) {
            if (page.defLevels[i] === maxDef) {
              validity![row >> 3]! |= 1 << (row & 7);
              const srcOff = indices[vi++]! * width;
              const dstOff = row * width;
              for (let b = 0; b < width; b++) outValues[dstOff + b] = dict[srcOff + b]!;
            }
            row++;
          }
        }
      }
    }
    return makeVector({
      type,
      length: numRows,
      validity,
      nullCount,
      values: outValues,
    });
  }

  // Variable-length utf8 / binary: direct Arrow offsets + contiguous bytes (zero UTF-8 round-trip).
  let totalDataBytes = 0;
  for (const page of pages) {
    if (page.kind === 'plain') {
      const vb = page.valueBytes;
      const dv = new DataView(vb.buffer, vb.byteOffset, vb.byteLength);
      let pos = 0;
      for (let i = 0; i < page.nonNull; i++) {
        if (pos + 4 > vb.byteLength) throw new ParquetError('truncated Parquet BYTE_ARRAY length');
        const len = dv.getUint32(pos, true);
        pos += 4;
        if (pos + len > vb.byteLength) {
          throw new ParquetError('truncated Parquet BYTE_ARRAY payload');
        }
        totalDataBytes += len;
        pos += len;
      }
    } else {
      const indices = page.indices!;
      const starts = dictStarts!;
      const ends = dictEnds!;
      for (let i = 0; i < indices.length; i++) {
        const idx = indices[i]!;
        totalDataBytes += ends[idx]! - starts[idx]!;
      }
    }
  }

  const offsetsBuf = new Uint8Array((numRows + 1) * 4);
  const odv = new DataView(offsetsBuf.buffer);
  const dataBuf = new Uint8Array(totalDataBytes);
  let row = 0;
  let dataPos = 0;

  for (const page of pages) {
    if (page.kind === 'plain') {
      const vb = page.valueBytes;
      const dv = new DataView(vb.buffer, vb.byteOffset, vb.byteLength);
      let pos = 0;
      if (page.defLevels === null || page.nonNull === page.numValues) {
        for (let i = 0; i < page.numValues; i++) {
          if (validity !== null) validity[row >> 3]! |= 1 << (row & 7);
          const len = dv.getUint32(pos, true);
          pos += 4;
          if (len > 0) {
            dataBuf.set(vb.subarray(pos, pos + len), dataPos);
            dataPos += len;
            pos += len;
          }
          row++;
          odv.setInt32(row * 4, dataPos, true);
        }
      } else {
        for (let i = 0; i < page.numValues; i++) {
          if (page.defLevels[i] === maxDef) {
            validity![row >> 3]! |= 1 << (row & 7);
            const len = dv.getUint32(pos, true);
            pos += 4;
            if (len > 0) {
              dataBuf.set(vb.subarray(pos, pos + len), dataPos);
              dataPos += len;
              pos += len;
            }
          }
          row++;
          odv.setInt32(row * 4, dataPos, true);
        }
      }
    } else {
      const indices = page.indices!;
      const dict = dictRaw!;
      const starts = dictStarts!;
      const ends = dictEnds!;
      if (page.defLevels === null || page.nonNull === page.numValues) {
        for (let i = 0; i < page.numValues; i++) {
          if (validity !== null) validity[row >> 3]! |= 1 << (row & 7);
          const idx = indices[i]!;
          const s = starts[idx]!;
          const e = ends[idx]!;
          if (e > s) {
            dataBuf.set(dict.subarray(s, e), dataPos);
            dataPos += e - s;
          }
          row++;
          odv.setInt32(row * 4, dataPos, true);
        }
      } else {
        let vi = 0;
        for (let i = 0; i < page.numValues; i++) {
          if (page.defLevels[i] === maxDef) {
            validity![row >> 3]! |= 1 << (row & 7);
            const idx = indices[vi++]!;
            const s = starts[idx]!;
            const e = ends[idx]!;
            if (e > s) {
              dataBuf.set(dict.subarray(s, e), dataPos);
              dataPos += e - s;
            }
          }
          row++;
          odv.setInt32(row * 4, dataPos, true);
        }
      }
    }
  }

  return makeVector({
    type,
    length: numRows,
    validity,
    nullCount,
    valueOffsets: offsetsBuf,
    values: dataBuf,
  });
}

function readFlatLeafColumn(
  bytes: Uint8Array,
  base: number,
  descriptor: ColumnDescriptor,
  meta: ColumnMetaData,
  numRows: number,
): Vector {
  const type = descriptor.arrowField.type;
  if (numRows === 0) return vectorFromArray([], type);
  const adjusted = adjustChunkMeta(base, meta);
  const width = flatDirectByteWidth(type, descriptor.physicalType, descriptor.typeLength);
  const isVarBytes =
    descriptor.physicalType === PType.BYTE_ARRAY &&
    (type.kind === 'utf8' || type.kind === 'binary');
  if (width > 0 || isVarBytes) {
    const direct = tryReadFlatDirect(bytes, descriptor, adjusted, numRows, width, isVarBytes);
    if (direct !== null) return direct;
  }

  // Fallback for delta/BSS/RLE-bool/narrow-int/decimal/float16/INT96 flat columns:
  // still skips repLevels allocation and Dremel assembleTree traversal.
  const maxDef = descriptor.maxDefinitionLevel;
  if (isVarBytes) {
    const chunks: (Uint8Array | null)[] = new Array(numRows);
    let row = 0;
    let totalBytes = 0;
    let nullCount = 0;
    readColumnPages(bytes, descriptor, adjusted, (page) => {
      if (page.defLevels === null) {
        for (let i = 0; i < page.values.length; i++) {
          const b = page.values[i] as Uint8Array;
          chunks[row++] = b;
          totalBytes += b.byteLength;
        }
      } else {
        let vi = 0;
        for (let i = 0; i < page.numValues; i++) {
          if (page.defLevels[i] === maxDef) {
            const b = page.values[vi++] as Uint8Array;
            chunks[row++] = b;
            totalBytes += b.byteLength;
          } else {
            chunks[row++] = null;
            nullCount++;
          }
        }
      }
    });
    const validity = nullCount > 0 ? new Uint8Array((numRows + 7) >> 3) : null;
    const offsetsBuf = new Uint8Array((numRows + 1) * 4);
    const odv = new DataView(offsetsBuf.buffer);
    const dataBuf = new Uint8Array(totalBytes);
    let dataPos = 0;
    for (let i = 0; i < numRows; i++) {
      const b = chunks[i];
      if (b !== null && b !== undefined) {
        if (validity !== null) validity[i >> 3]! |= 1 << (i & 7);
        if (b.byteLength > 0) {
          dataBuf.set(b, dataPos);
          dataPos += b.byteLength;
        }
      }
      odv.setInt32((i + 1) * 4, dataPos, true);
    }
    return makeVector({
      type,
      length: numRows,
      validity,
      nullCount,
      valueOffsets: offsetsBuf,
      values: dataBuf,
    });
  }

  const jsValues = new Array<unknown>(numRows);
  let row = 0;
  const decode = descriptor.decode;
  readColumnPages(bytes, descriptor, adjusted, (page) => {
    if (page.defLevels === null) {
      for (let i = 0; i < page.values.length; i++) jsValues[row++] = decode(page.values[i]);
    } else {
      let vi = 0;
      for (let i = 0; i < page.numValues; i++) {
        jsValues[row++] = page.defLevels[i] === maxDef ? decode(page.values[vi++]) : null;
      }
    }
  });
  return vectorFromArray(jsValues, type);
}

function finishTable(layout: FileLayout, plan: ReadPlan, batches: RecordBatch[]): Table {
  if (batches.length > 0) return new Table(plan.schema, batches);
  // No row groups selected: keep the schema with one zero-row batch.
  const empty = plan.nodeIndices.map((nodeIndex) => {
    const node = layout.nodes[nodeIndex]!;
    return assembleTree(
      node,
      collectLeaves(node).map((d) => ({ descriptor: d, values: [], defLevels: [], repLevels: [] })),
      0,
    );
  });
  return new Table(plan.schema, [new RecordBatch(plan.schema, empty)]);
}

// Read one leaf column into a full (values, defLevels, repLevels) stream across
// all its pages, synthesizing zero levels where a level is absent.
function readLeafStream(
  bytes: Uint8Array,
  base: number,
  descriptor: ColumnDescriptor,
  meta: ColumnMetaData,
): LeafStream {
  if (base !== 0) {
    // `bytes` holds only this chunk: make its page offsets chunk-relative.
    const shift = BigInt(base);
    meta = {
      ...meta,
      dataPageOffset: meta.dataPageOffset - shift,
      ...(meta.dictionaryPageOffset === undefined
        ? {}
        : { dictionaryPageOffset: meta.dictionaryPageOffset - shift }),
    };
  }
  const values: unknown[] = [];
  const defLevels: number[] = [];
  const repLevels: number[] = [];
  readColumnPages(bytes, descriptor, meta, (page) => {
    for (const v of page.values) values.push(v);
    if (page.defLevels === null) for (let i = 0; i < page.numValues; i++) defLevels.push(0);
    else for (const l of page.defLevels) defLevels.push(l);
    if (page.repLevels === null) for (let i = 0; i < page.numValues; i++) repLevels.push(0);
    else for (const l of page.repLevels) repLevels.push(l);
  });
  return {
    descriptor,
    values,
    defLevels,
    repLevels,
  };
}

// ---------------------------------------------------------------------------
// Lazy reading from a random-access source
// ---------------------------------------------------------------------------

/** Bytes read from the end of a file to find the footer in one request. */
const FOOTER_PROBE = 64 * 1024;

/** Options for `ParquetFile.open()`. */
export interface ParquetOpenOptions extends RandomAccessReadOptions {
  /**
   * Close the source when the `ParquetFile` closes. Defaults to `true` when the
   * file was opened from a `RandomAccessSource`.
   */
  closeSource?: boolean;
}

/** Options for `ParquetFile.read()` and `ParquetFile.batches()`. */
export interface ParquetFileReadOptions extends ParquetReadOptions, RandomAccessReadOptions {
  /**
   * Merge column-chunk reads separated by at most this many bytes. Defaults to
   * 64 KiB; see `readRanges()` in `fino:bytes/random-access`.
   */
  maxGap?: number;
}

/**
 * A Parquet file read lazily from a random-access source.
 *
 * `ParquetFile.open()` reads only the footer (one request for footers up to
 * 64 KiB, two otherwise) plus the leading magic, exposing the Arrow `schema`,
 * row counts, and per-row-group statistics without touching column data.
 * `read()` and `batches()` then fetch only the column chunks of the selected
 * top-level `columns` and `rowGroups`, coalescing adjacent chunks of one
 * row group into a single read. `batches()` holds one decoded row group at a
 * time, so memory stays bounded by the largest selected row group rather than
 * the file.
 *
 * The file owns its source by default and closes it on `close()` /
 * `Symbol.asyncDispose`. Decoding is the same as `readParquet()`, so results
 * are identical to reading the whole file into memory first.
 *
 * ```ts no_run
 * import { ParquetFile } from 'fino:data/parquet';
 * import { httpSource } from 'fino:bytes/random-access';
 *
 * await using file = await ParquetFile.open(httpSource('https://data.example/trips.parquet'));
 * console.log(file.numRows, file.schema.fields.map((f) => f.name));
 * for await (const batch of file.batches({ columns: ['fare'] })) {
 *   console.log(batch.numRows);
 * }
 * ```
 */
export class ParquetFile implements AsyncDisposable {
  readonly #source: RandomAccessSource;
  readonly #closeSource: boolean;
  readonly #layout: FileLayout;
  #info: ParquetFileInfo | null = null;

  private constructor(source: RandomAccessSource, closeSource: boolean, layout: FileLayout) {
    this.#source = source;
    this.#closeSource = closeSource;
    this.#layout = layout;
  }

  /**
   * Open a Parquet file by reading its footer.
   *
   * `input` may be a `RandomAccessSource` (file, HTTP, S3, memory) or complete
   * file bytes. Throws `ParquetError` for a missing `PAR1` magic or corrupt
   * footer; if opening fails, an owned source is closed before rejecting.
   */
  static async open(
    input: RandomAccessSource | Uint8Array | ArrayBuffer,
    options: ParquetOpenOptions = {},
  ): Promise<ParquetFile> {
    const owned = isRandomAccessSource(input);
    const source = owned ? input : bytesSource(input);
    const closeSource = owned ? (options.closeSource ?? true) : true;
    const readOptions = options.signal ? { signal: options.signal } : {};
    try {
      const size = await source.size(readOptions);
      if (size < 12) throw new ParquetError('not a Parquet file (too short)');
      const probe = Math.min(size, FOOTER_PROBE);
      const [head, tail] = await readRanges(
        source,
        [
          { offset: 0, length: 4 },
          { offset: size - probe, length: probe },
        ],
        { ...readOptions, maxGap: 0 },
      );
      for (let i = 0; i < 4; i++)
        if (head![i] !== MAGIC[i])
          throw new ParquetError('not a Parquet file (missing PAR1 magic)');
      const length = footerLength(tail!.subarray(probe - 8), size);
      const footer =
        length + 8 <= probe
          ? tail!.subarray(probe - 8 - length, probe - 8)
          : await source.read(size - 8 - length, length, readOptions);
      return new ParquetFile(source, closeSource, layoutFromFooter(footer));
    } catch (error) {
      if (closeSource) await source.close();
      throw error;
    }
  }

  /** Arrow schema of the file's top-level columns. */
  get schema(): Schema {
    return this.#layout.schema;
  }

  /** Total rows across all row groups. */
  get numRows(): number {
    return Number(this.#layout.meta.numRows);
  }

  /** Number of row groups. */
  get numRowGroups(): number {
    return this.#layout.meta.rowGroups.length;
  }

  /** Row count of row group `index`. Throws `ParquetError` when out of range. */
  rowGroupRows(index: number): number {
    const group = this.#layout.meta.rowGroups[index];
    if (group === undefined || !Number.isSafeInteger(index))
      throw new ParquetError(`row group index ${index} is out of range`);
    return Number(group.numRows);
  }

  /**
   * Schema and per-row-group scalar statistics from the footer, for pruning
   * row groups before reading them.
   *
   * @internal
   */
  inspect(): ParquetFileInfo {
    this.#info ??= inspectLayout(this.#layout);
    return this.#info;
  }

  /**
   * Decode the selected columns and row groups into one `Table`.
   *
   * Equivalent to `readParquet(fileBytes, options)` but fetches only the needed
   * column chunks. A selection with no row groups yields one zero-row batch.
   */
  async read(options: ParquetFileReadOptions = {}): Promise<Table> {
    const plan = planRead(this.#layout, options);
    const batches: RecordBatch[] = [];
    for (const index of plan.rowGroups) batches.push(await this.#readGroup(plan, index, options));
    return finishTable(this.#layout, plan, batches);
  }

  /**
   * Decode the selected row groups one at a time, in order.
   *
   * Each row group's chunks are fetched only when the consumer asks for its
   * batch, so stopping early skips the remaining I/O.
   */
  async *batches(options: ParquetFileReadOptions = {}): AsyncGenerator<RecordBatch> {
    const plan = planRead(this.#layout, options);
    for (const index of plan.rowGroups) yield await this.#readGroup(plan, index, options);
  }

  async #readGroup(
    plan: ReadPlan,
    groupIndex: number,
    options: ParquetFileReadOptions,
  ): Promise<RecordBatch> {
    const leaves = plannedLeaves(this.#layout, plan);
    const ranges = leaves.map((leaf) => chunkRange(chunkMeta(this.#layout, groupIndex, leaf)));
    const parts = await readRanges(this.#source, ranges, {
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.maxGap === undefined ? {} : { maxGap: options.maxGap }),
    });
    const chunks = new Map<number, ChunkBytes>();
    leaves.forEach((leaf, i) => {
      if (parts[i]!.byteLength !== ranges[i]!.length)
        throw new ParquetError(`column chunk ${leaf} extends past the end of the file`);
      chunks.set(leaf, { bytes: parts[i]!, base: ranges[i]!.offset });
    });
    return decodeRowGroup(this.#layout, plan, groupIndex, (leaf) => chunks.get(leaf)!);
  }

  /** Close the underlying source if this file owns it. Idempotent. */
  async close(): Promise<void> {
    if (this.#closeSource) await this.#source.close();
  }

  /** Same as `close()`. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
