/**
 * internal:data/parquet/writer — Arrow → Parquet file serialization.
 *
 * Backs the public `writeParquet` re-exported from `fino:data/parquet`. The
 * whole file is produced in memory: `PAR1` magic, one column chunk per schema
 * leaf, the Thrift compact `FileMetaData` footer, the little-endian footer
 * length, and the trailing magic, returned as a single `Uint8Array`.
 *
 * The writer emits exactly one row group, and within it one data page per
 * column chunk (plus an optional dictionary page). Nested columns
 * (list/struct/map, at any depth) are shredded via `internal:data/parquet/nested`
 * into per-leaf value + repetition/definition level streams — each leaf becomes
 * its own column chunk; flat columns are the degenerate case with no repetition
 * levels. Levels are RLE/bit-packed hybrid encoded, length-prefixed inside the
 * v1 page body or stored raw ahead of the values in DATA_PAGE_V2.
 *
 * Value encoding is chosen per column from the options: PLAIN by default,
 * dictionary (PLAIN dictionary page + RLE_DICTIONARY indices) when
 * `dictionary` is set, or one of the alternative encodings (`delta`,
 * `byte-stream-split`, `rle`) where the column's physical type supports it,
 * falling back to PLAIN where it does not. Page bodies are compressed with
 * `internal:data/parquet/compression` (snappy by default).
 *
 * ```ts no_run
 * import { writeParquet } from 'internal:data/parquet/writer';
 * import { RecordBatch } from 'fino:data/arrow';
 *
 * const batch = RecordBatch.from({ id: [1, 2, 3], tag: ['a', 'b', 'a'] });
 * const bytes = writeParquet(batch, { compression: 'zstd', dictionary: true });
 * // bytes is a complete .parquet file, ready to hand to any reader.
 * ```
 *
 * Reference: https://parquet.apache.org/docs/file-format/
 *
 * @internal
 */
import { Table, RecordBatch, type DataType } from 'fino:data/arrow';
import { fnv1a32 } from 'fino:bytes/checksum';
import { PType, Encoding, Compression, PageType, ParquetError } from './types.ts';
import { encodePlain } from './encoding.ts';
import { encodeDeltaBinaryPacked, encodeDeltaByteArray, encodeByteStreamSplit } from './delta.ts';
import { encodeRleHybrid, encodeRleHybridConstant, bitWidthForMax } from './levels.ts';
import { compressPage, isCodecSupported } from './compression.ts';
import {
  writePageHeader,
  writeFileMetaData,
  type FileMetaData,
  type RowGroup,
  type ColumnChunk,
  type ColumnMetaData,
} from './metadata.ts';
import {
  buildNodes,
  nodesToSchemaElements,
  collectLeaves,
  shredColumn,
  type LeafStream,
} from './nested.ts';
import type { ColumnDescriptor } from './schema.ts';
const MAGIC = new Uint8Array([80, 65, 82, 49]);
/**
 * Options controlling how `writeParquet` encodes and compresses pages.
 *
 * All fields are optional; the defaults (snappy compression, PLAIN encoding,
 * no dictionary, DATA_PAGE v1) produce files any Parquet reader can consume.
 * `dictionary` and `encoding` are independent axes: when `dictionary` is true
 * the pages are RLE_DICTIONARY-encoded and `encoding` has no effect.
 *
 * ```ts no_run
 * import { writeParquet, type ParquetWriteOptions } from 'internal:data/parquet/writer';
 * import { RecordBatch } from 'fino:data/arrow';
 *
 * const options: ParquetWriteOptions = {
 *   compression: 'zstd',
 *   encoding: 'delta',   // DELTA_BINARY_PACKED for the int64 column
 *   pageVersion: 2,
 * };
 * const bytes = writeParquet(RecordBatch.from({ n: [1n, 2n, 4n] }), options);
 * ```
 *
 * @internal
 */
export interface ParquetWriteOptions {
  /**
   * Page compression codec name; defaults to snappy. Availability depends on
   * what `fino:compress` provides on this system — `writeParquet` throws for
   * a codec that is not loadable.
   */
  compression?: 'uncompressed' | 'snappy' | 'gzip' | 'zstd' | 'brotli';
  /**
   * Dictionary-encode column values (default false — PLAIN pages). When set,
   * every column chunk gets a PLAIN dictionary page followed by a data page of
   * RLE_DICTIONARY indices, which pays off when values repeat.
   */
  dictionary?: boolean;
  /**
   * Value encoding for non-dictionary pages (default 'plain'). Applied per
   * column where the physical type supports it, falling back to PLAIN
   * otherwise: `delta` covers INT32/INT64 (DELTA_BINARY_PACKED) and
   * BYTE_ARRAY (DELTA_BYTE_ARRAY), `byte-stream-split` covers FLOAT/DOUBLE,
   * and `rle` covers BOOLEAN.
   */
  encoding?: 'plain' | 'delta' | 'byte-stream-split' | 'rle';
  /**
   * Data page format version (default 1). Version 2 stores repetition and
   * definition levels uncompressed ahead of the (individually compressed)
   * values instead of compressing the whole page body.
   */
  pageVersion?: 1 | 2;
}
const CODEC_BY_NAME: Record<string, number> = {
  uncompressed: Compression.UNCOMPRESSED,
  snappy: Compression.SNAPPY,
  gzip: Compression.GZIP,
  zstd: Compression.ZSTD,
  brotli: Compression.BROTLI,
};
interface WriteConfig {
  codec: number;
  useDictionary: boolean;
  dataEncoding: string;
  pageVersion: number;
}
/**
 * Serialize an Arrow table or batch to a complete Parquet file in memory.
 *
 * A `RecordBatch` is wrapped into a single-batch `Table`; a multi-batch
 * `Table` has its batches concatenated column-wise, so the output always
 * contains exactly one row group holding every row. The returned bytes are
 * the full file — magic, column chunks, footer — suitable for writing to
 * disk as-is or feeding straight back to `readParquet`.
 *
 * The Parquet schema is derived from the Arrow schema, including nested
 * list/struct/map columns, nullability (definition levels), and logical type
 * annotations. Encoding and compression choices come from `options`; see
 * `ParquetWriteOptions` for the per-column fallback rules.
 *
 * Throws a `ParquetError` if the requested compression codec's system
 * library is not available.
 *
 * ```ts no_run
 * import { writeParquet } from 'internal:data/parquet/writer';
 * import { RecordBatch, Schema, Field, list, int32, utf8, vectorFromArray } from 'fino:data/arrow';
 * import { DiskFileSystem } from 'fino:file';
 *
 * const scoresType = list(new Field('item', int32(), true));
 * const batch = new RecordBatch(
 *   new Schema([new Field('user', utf8(), false), new Field('scores', scoresType, true)]),
 *   [vectorFromArray(['ada', 'lin'], utf8()), vectorFromArray([[1, 2], [3]], scoresType)],
 * );
 * const bytes = writeParquet(batch, { compression: 'gzip', pageVersion: 2 });
 * await new DiskFileSystem().writeFile('scores.parquet', bytes);
 * ```
 */
const EMPTY_U8 = new Uint8Array(0);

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

function encodeFlatDefLevels(
  batches: RecordBatch[],
  columnIndex: number,
  maxDef: number,
  totalRows: number,
  totalNulls: number,
): Uint8Array {
  if (maxDef === 0 || totalRows === 0) return EMPTY_U8;
  if (totalNulls === 0) return encodeRleHybridConstant(maxDef, totalRows, bitWidthForMax(maxDef));
  const levels = new Uint8Array(totalRows);
  let pos = 0;
  for (const batch of batches) {
    const vec = batch.columns[columnIndex]!;
    const len = batch.numRows;
    const raw = vec.toRaw();
    const validity = raw.validity ?? null;
    if (validity === null || raw.nullCount === 0) {
      levels.fill(maxDef, pos, pos + len);
      pos += len;
    } else {
      const base = raw.offset ?? 0;
      for (let i = 0; i < len; i++) {
        const bit = base + i;
        levels[pos++] = (validity[bit >> 3]! & (1 << (bit & 7))) !== 0 ? maxDef : 0;
      }
    }
  }
  return encodeRleHybrid(levels, bitWidthForMax(maxDef));
}

function tryWriteFlatLeafChunk(
  descriptor: ColumnDescriptor,
  batches: RecordBatch[],
  columnIndex: number,
  config: WriteConfig,
  startOffset: number,
  push: (bytes: Uint8Array) => void,
): { columnChunk: ColumnChunk; uncompressedSize: bigint } | null {
  if (config.useDictionary || config.dataEncoding !== 'plain') return null;
  if (descriptor.maxRepetitionLevel !== 0) return null;
  const type = descriptor.arrowField.type;
  const width = flatDirectByteWidth(type, descriptor.physicalType, descriptor.typeLength);
  const isVarBytes =
    descriptor.physicalType === PType.BYTE_ARRAY &&
    (type.kind === 'utf8' || type.kind === 'binary');
  if (width === 0 && !isVarBytes) return null;

  let totalRows = 0;
  let totalNulls = 0;
  for (const batch of batches) {
    const vec = batch.columns[columnIndex]!;
    totalRows += batch.numRows;
    totalNulls += vec.nullCount;
  }
  const nonNull = totalRows - totalNulls;
  const defRaw = encodeFlatDefLevels(
    batches,
    columnIndex,
    descriptor.maxDefinitionLevel,
    totalRows,
    totalNulls,
  );

  let valueBytes: Uint8Array;
  if (width > 0) {
    if (nonNull === 0) {
      valueBytes = EMPTY_U8;
    } else if (batches.length === 1 && totalNulls === 0) {
      const raw = batches[0]!.columns[columnIndex]!.toRaw();
      const base = raw.offset ?? 0;
      valueBytes = raw.values!.subarray(base * width, (base + totalRows) * width);
    } else {
      valueBytes = new Uint8Array(nonNull * width);
      let dstPos = 0;
      for (const batch of batches) {
        const raw = batch.columns[columnIndex]!.toRaw();
        const len = batch.numRows;
        const base = raw.offset ?? 0;
        const src = raw.values!;
        const validity = raw.validity ?? null;
        if (validity === null || raw.nullCount === 0) {
          const slice = src.subarray(base * width, (base + len) * width);
          valueBytes.set(slice, dstPos);
          dstPos += slice.byteLength;
        } else {
          for (let i = 0; i < len; i++) {
            const bit = base + i;
            if ((validity[bit >> 3]! & (1 << (bit & 7))) !== 0) {
              const srcOff = bit * width;
              for (let b = 0; b < width; b++) valueBytes[dstPos++] = src[srcOff + b]!;
            }
          }
        }
      }
    }
  } else {
    // Flat utf8 / binary: copy directly from Arrow valueOffsets + values into Parquet PLAIN BYTE_ARRAY.
    if (nonNull === 0) {
      valueBytes = EMPTY_U8;
    } else {
      let totalByteLen = nonNull * 4;
      for (const batch of batches) {
        const len = batch.numRows;
        if (len === 0) continue;
        const raw = batch.columns[columnIndex]!.toRaw();
        const base = raw.offset ?? 0;
        const offsetsBuf = raw.valueOffsets!;
        const odv = new DataView(offsetsBuf.buffer, offsetsBuf.byteOffset, offsetsBuf.byteLength);
        const validity = raw.validity ?? null;
        if (validity === null || raw.nullCount === 0) {
          totalByteLen += odv.getInt32((base + len) * 4, true) - odv.getInt32(base * 4, true);
        } else {
          for (let i = 0; i < len; i++) {
            const bit = base + i;
            if ((validity[bit >> 3]! & (1 << (bit & 7))) !== 0) {
              totalByteLen += odv.getInt32((bit + 1) * 4, true) - odv.getInt32(bit * 4, true);
            }
          }
        }
      }
      valueBytes = new Uint8Array(totalByteLen);
      const outDv = new DataView(valueBytes.buffer);
      let dstPos = 0;
      for (const batch of batches) {
        const len = batch.numRows;
        if (len === 0) continue;
        const raw = batch.columns[columnIndex]!.toRaw();
        const base = raw.offset ?? 0;
        const offsetsBuf = raw.valueOffsets!;
        const odv = new DataView(offsetsBuf.buffer, offsetsBuf.byteOffset, offsetsBuf.byteLength);
        const src = raw.values ?? EMPTY_U8;
        const validity = raw.validity ?? null;
        const hasNulls = validity !== null && (raw.nullCount ?? 0) > 0;
        let prevEnd = odv.getInt32(base * 4, true);
        for (let i = 0; i < len; i++) {
          const bit = base + i;
          const nextEnd = odv.getInt32((bit + 1) * 4, true);
          if (!hasNulls || (validity![bit >> 3]! & (1 << (bit & 7))) !== 0) {
            const cellLen = nextEnd - prevEnd;
            outDv.setUint32(dstPos, cellLen, true);
            dstPos += 4;
            if (cellLen > 0) {
              valueBytes.set(src.subarray(prevEnd, nextEnd), dstPos);
              dstPos += cellLen;
            }
          }
          prevEnd = nextEnd;
        }
      }
    }
  }

  return emitDataPageChunk(
    descriptor,
    totalRows,
    nonNull,
    totalRows,
    EMPTY_U8,
    defRaw,
    valueBytes,
    Encoding.PLAIN,
    [Encoding.RLE, Encoding.PLAIN],
    undefined,
    0,
    0,
    config,
    startOffset,
    startOffset,
    push,
  );
}

function shredFlatVarBytes(
  descriptor: ColumnDescriptor,
  batches: RecordBatch[],
  columnIndex: number,
): LeafStream {
  const values: unknown[] = [];
  const defLevels: number[] = [];
  const repLevels: number[] = [];
  const maxDef = descriptor.maxDefinitionLevel;
  for (const batch of batches) {
    const len = batch.numRows;
    if (len === 0) continue;
    const raw = batch.columns[columnIndex]!.toRaw();
    const base = raw.offset ?? 0;
    const offsetsBuf = raw.valueOffsets!;
    const odv = new DataView(offsetsBuf.buffer, offsetsBuf.byteOffset, offsetsBuf.byteLength);
    const src = raw.values ?? EMPTY_U8;
    const validity = raw.validity;
    const hasNulls = validity !== null && (raw.nullCount ?? 0) > 0;
    let prevEnd = odv.getInt32(base * 4, true);
    for (let i = 0; i < len; i++) {
      const bit = base + i;
      const nextEnd = odv.getInt32((bit + 1) * 4, true);
      repLevels.push(0);
      if (!hasNulls || (validity![bit >> 3]! & (1 << (bit & 7))) !== 0) {
        defLevels.push(maxDef);
        values.push(src.subarray(prevEnd, nextEnd));
      } else {
        defLevels.push(0);
      }
      prevEnd = nextEnd;
    }
  }
  return { descriptor, values, defLevels, repLevels };
}

function appendAll<T>(target: T[], source: readonly T[]): void {
  for (let i = 0; i < source.length; i++) target.push(source[i]!);
}

export function writeParquet(
  source: Table | RecordBatch,
  options?: ParquetWriteOptions,
): Uint8Array {
  const table = source instanceof Table ? source : Table.from([source]);
  const codec = CODEC_BY_NAME[options?.compression ?? 'snappy'] ?? Compression.SNAPPY;
  if (!isCodecSupported(codec))
    throw new ParquetError(`compression '${options?.compression}' is not supported`);
  const config: WriteConfig = {
    codec,
    useDictionary: options?.dictionary ?? false,
    dataEncoding: options?.encoding ?? 'plain',
    pageVersion: options?.pageVersion ?? 1,
  };
  const nodes = buildNodes(table.schema);
  const elements = nodesToSchemaElements(nodes);
  const parts: Uint8Array[] = [];
  let offset = 0;
  const push = (bytes: Uint8Array): void => {
    parts.push(bytes);
    offset += bytes.byteLength;
  };
  push(MAGIC);
  const columnChunks: ColumnChunk[] = [];
  let totalUncompressed = 0n;
  nodes.forEach((node, columnIndex) => {
    if (node.kind === 'leaf' && node.descriptor) {
      const fast = tryWriteFlatLeafChunk(
        node.descriptor,
        table.batches,
        columnIndex,
        config,
        offset,
        push,
      );
      if (fast !== null) {
        columnChunks.push(fast.columnChunk);
        totalUncompressed += fast.uncompressedSize;
        return;
      }
      const type = node.descriptor.arrowField.type;
      if (
        node.descriptor.physicalType === PType.BYTE_ARRAY &&
        (type.kind === 'utf8' || type.kind === 'binary')
      ) {
        const stream = shredFlatVarBytes(node.descriptor, table.batches, columnIndex);
        const chunk = writeLeafChunk(stream, config, offset, push);
        columnChunks.push(chunk.columnChunk);
        totalUncompressed += chunk.uncompressedSize;
        return;
      }
    }
    const leaves = collectLeaves(node);
    const acc: LeafStream[] = leaves.map((d) => ({
      descriptor: d,
      values: [],
      defLevels: [],
      repLevels: [],
    }));
    for (const batch of table.batches) {
      const partial = shredColumn(node, batch.columns[columnIndex]!, batch.numRows);
      for (let i = 0; i < leaves.length; i++) {
        appendAll(acc[i]!.values, partial[i]!.values);
        appendAll(acc[i]!.defLevels, partial[i]!.defLevels);
        appendAll(acc[i]!.repLevels, partial[i]!.repLevels);
      }
    }
    for (const stream of acc) {
      const chunk = writeLeafChunk(stream, config, offset, push);
      columnChunks.push(chunk.columnChunk);
      totalUncompressed += chunk.uncompressedSize;
    }
  });
  const meta: FileMetaData = {
    version: 2,
    schema: elements,
    numRows: BigInt(table.numRows),
    rowGroups: [
      {
        columns: columnChunks,
        totalByteSize: totalUncompressed,
        numRows: BigInt(table.numRows),
      } as RowGroup,
    ],
    createdBy: 'fino',
  };
  const footer = writeFileMetaData(meta);
  push(footer);
  const footerLen = new Uint8Array(4);
  new DataView(footerLen.buffer).setUint32(0, footer.byteLength, true);
  push(footerLen);
  push(MAGIC);
  const out = new Uint8Array(offset);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}
function prependLength(body: Uint8Array, active: boolean): Uint8Array {
  if (!active) return EMPTY_U8;
  const out = new Uint8Array(4 + body.byteLength);
  new DataView(out.buffer).setUint32(0, body.byteLength, true);
  out.set(body, 4);
  return out;
}
function emitDataPageChunk(
  descriptor: ColumnDescriptor,
  numLeafSlots: number,
  nonNullCount: number,
  numRecords: number,
  repRaw: Uint8Array,
  defRaw: Uint8Array,
  valueBytes: Uint8Array,
  valueEncoding: number,
  encodings: number[],
  dictionaryPageOffset: bigint | undefined,
  priorUncompressed: number,
  priorCompressed: number,
  config: WriteConfig,
  dataPageOffset: number,
  _startOffset: number,
  push: (bytes: Uint8Array) => void,
): {
  columnChunk: ColumnChunk;
  uncompressedSize: bigint;
} {
  const { codec, pageVersion } = config;
  const maxDef = descriptor.maxDefinitionLevel;
  const maxRep = descriptor.maxRepetitionLevel;
  let header: Uint8Array;
  let pageBody: Uint8Array;
  let uncompressedPageSize: number;
  if (pageVersion === 2) {
    const compressedValues = compressPage(codec, valueBytes);
    pageBody = concat([repRaw, defRaw, compressedValues]);
    uncompressedPageSize = repRaw.byteLength + defRaw.byteLength + valueBytes.byteLength;
    header = writePageHeader({
      type: PageType.DATA_PAGE_V2,
      uncompressedPageSize,
      compressedPageSize: pageBody.byteLength,
      dataPageHeaderV2: {
        numValues: numLeafSlots,
        numNulls: numLeafSlots - nonNullCount,
        numRows: numRecords,
        encoding: valueEncoding,
        definitionLevelsByteLength: defRaw.byteLength,
        repetitionLevelsByteLength: repRaw.byteLength,
        isCompressed: codec !== Compression.UNCOMPRESSED,
      },
    });
  } else {
    const repV1 = prependLength(repRaw, maxRep > 0);
    const defV1 = prependLength(defRaw, maxDef > 0);
    const uncompressed =
      repV1.byteLength === 0 && defV1.byteLength === 0
        ? valueBytes
        : concat([repV1, defV1, valueBytes]);
    pageBody = compressPage(codec, uncompressed);
    uncompressedPageSize = uncompressed.byteLength;
    header = writePageHeader({
      type: PageType.DATA_PAGE,
      uncompressedPageSize,
      compressedPageSize: pageBody.byteLength,
      dataPageHeader: {
        numValues: numLeafSlots,
        encoding: valueEncoding,
        definitionLevelEncoding: Encoding.RLE,
        repetitionLevelEncoding: Encoding.RLE,
      },
    });
  }
  push(header);
  push(pageBody);
  const uncompressedTotal = priorUncompressed + header.byteLength + uncompressedPageSize;
  const compressedTotal = priorCompressed + header.byteLength + pageBody.byteLength;
  const meta: ColumnMetaData = {
    type: descriptor.physicalType,
    encodings,
    pathInSchema: descriptor.path,
    codec,
    numValues: BigInt(numLeafSlots),
    totalUncompressedSize: BigInt(uncompressedTotal),
    totalCompressedSize: BigInt(compressedTotal),
    dataPageOffset: BigInt(dataPageOffset),
    dictionaryPageOffset,
  };
  return {
    columnChunk: {
      fileOffset: dictionaryPageOffset ?? BigInt(dataPageOffset),
      metaData: meta,
    },
    uncompressedSize: BigInt(uncompressedTotal),
  };
}
function writeLeafChunk(
  stream: LeafStream,
  config: WriteConfig,
  startOffset: number,
  push: (bytes: Uint8Array) => void,
): {
  columnChunk: ColumnChunk;
  uncompressedSize: bigint;
} {
  const descriptor = stream.descriptor;
  const maxDef = descriptor.maxDefinitionLevel;
  const maxRep = descriptor.maxRepetitionLevel;
  const numLeafSlots = stream.defLevels.length;
  let numRecords = numLeafSlots;
  if (maxRep > 0) {
    numRecords = 0;
    for (let i = 0; i < stream.repLevels.length; i++) {
      if (stream.repLevels[i] === 0) numRecords++;
    }
  }
  const values = stream.values;
  const { codec, useDictionary, dataEncoding } = config;
  let offset = startOffset;
  let uncompressedTotal = 0;
  let compressedTotal = 0;
  let dictionaryPageOffset: bigint | undefined;
  const encodings: number[] = [Encoding.RLE, Encoding.PLAIN];
  // Encode each level stream at most once (used directly by v2, length-prefixed by v1).
  const repRaw = maxRep > 0 ? encodeRleHybrid(stream.repLevels, bitWidthForMax(maxRep)) : EMPTY_U8;
  const defRaw = maxDef > 0 ? encodeRleHybrid(stream.defLevels, bitWidthForMax(maxDef)) : EMPTY_U8;
  let valueBytes: Uint8Array;
  let valueEncoding: number;
  if (useDictionary) {
    const { dictionary, indices } = buildDictionary(values);
    const dictBody = encodePlain(descriptor.physicalType, dictionary, descriptor.typeLength);
    const dictCompressed = compressPage(codec, dictBody);
    const dictHeader = writePageHeader({
      type: PageType.DICTIONARY_PAGE,
      uncompressedPageSize: dictBody.byteLength,
      compressedPageSize: dictCompressed.byteLength,
      dictionaryPageHeader: {
        numValues: dictionary.length,
        encoding: Encoding.PLAIN,
      },
    });
    dictionaryPageOffset = BigInt(offset);
    push(dictHeader);
    push(dictCompressed);
    offset += dictHeader.byteLength + dictCompressed.byteLength;
    uncompressedTotal += dictHeader.byteLength + dictBody.byteLength;
    compressedTotal += dictHeader.byteLength + dictCompressed.byteLength;
    encodings.push(Encoding.RLE_DICTIONARY);
    const bitWidth = bitWidthForMax(Math.max(0, dictionary.length - 1));
    const idxHybrid = encodeRleHybrid(indices, bitWidth);
    valueBytes = new Uint8Array(1 + idxHybrid.byteLength);
    valueBytes[0] = bitWidth;
    valueBytes.set(idxHybrid, 1);
    valueEncoding = Encoding.RLE_DICTIONARY;
  } else {
    const encoded = encodeValues(dataEncoding, descriptor, values);
    valueBytes = encoded.bytes;
    valueEncoding = encoded.encoding;
    encodings[1] = valueEncoding;
  }
  return emitDataPageChunk(
    descriptor,
    numLeafSlots,
    values.length,
    numRecords,
    repRaw,
    defRaw,
    valueBytes,
    valueEncoding,
    encodings,
    dictionaryPageOffset,
    uncompressedTotal,
    compressedTotal,
    config,
    offset,
    startOffset,
    push,
  );
}
const _encoder = new TextEncoder();
function toU8(value: unknown): Uint8Array {
  return value instanceof Uint8Array ? value : _encoder.encode(String(value));
}
function encodeRleBool(values: unknown[]): Uint8Array {
  const bits = values.map((v) => (v ? 1 : 0));
  const hybrid = encodeRleHybrid(bits, 1);
  const out = new Uint8Array(4 + hybrid.byteLength);
  new DataView(out.buffer).setUint32(0, hybrid.byteLength, true);
  out.set(hybrid, 4);
  return out;
}
function encodeValues(
  encoding: string,
  descriptor: ColumnDescriptor,
  values: unknown[],
): {
  bytes: Uint8Array;
  encoding: number;
} {
  const pt = descriptor.physicalType;
  if (encoding === 'delta') {
    if (pt === PType.INT32 || pt === PType.INT64)
      return {
        bytes: encodeDeltaBinaryPacked(values as (number | bigint)[]),
        encoding: Encoding.DELTA_BINARY_PACKED,
      };
    if (pt === PType.BYTE_ARRAY)
      return {
        bytes: encodeDeltaByteArray(values.map(toU8)),
        encoding: Encoding.DELTA_BYTE_ARRAY,
      };
  } else if (encoding === 'byte-stream-split') {
    if (pt === PType.FLOAT || pt === PType.DOUBLE)
      return {
        bytes: encodeByteStreamSplit(values, pt),
        encoding: Encoding.BYTE_STREAM_SPLIT,
      };
  } else if (encoding === 'rle') {
    if (pt === PType.BOOLEAN)
      return {
        bytes: encodeRleBool(values),
        encoding: Encoding.RLE,
      };
  }
  return {
    bytes: encodePlain(pt, values, descriptor.typeLength),
    encoding: Encoding.PLAIN,
  };
}
function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  const len = a.byteLength;
  if (len !== b.byteLength) return false;
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
function buildDictionary(values: unknown[]): {
  dictionary: unknown[];
  indices: number[];
} {
  const dictionary: unknown[] = [];
  const indexByKey = new Map<unknown, number>();
  const byteBuckets = new Map<number, number[]>();
  const indices = new Array<number>(values.length);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (v instanceof Uint8Array) {
      const h = fnv1a32(v);
      let bucket = byteBuckets.get(h);
      let idx = -1;
      if (bucket !== undefined) {
        for (let b = 0; b < bucket.length; b++) {
          const candidate = bucket[b]!;
          if (bytesEqual(dictionary[candidate] as Uint8Array, v)) {
            idx = candidate;
            break;
          }
        }
      }
      if (idx === -1) {
        idx = dictionary.length;
        dictionary.push(v);
        if (bucket === undefined) {
          bucket = [idx];
          byteBuckets.set(h, bucket);
        } else {
          bucket.push(idx);
        }
      }
      indices[i] = idx;
    } else {
      let idx = indexByKey.get(v);
      if (idx === undefined) {
        idx = dictionary.length;
        dictionary.push(v);
        indexByKey.set(v, idx);
      }
      indices[i] = idx;
    }
  }
  return {
    dictionary,
    indices,
  };
}
function concat(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}
