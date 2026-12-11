/**
 * Benchmarks for fino:format/thrift (Binary, Compact, and JSON protocols).
 *
 * Models a Parquet-footer-like nested struct with lists, maps, strings, and
 * 64-bit integers encoded and decoded across `CompactProtocol` and
 * `BinaryProtocol`.
 *
 * Run with: ./target/release/fino bench benchmarks/format/thrift.bench.ts
 */
import {
  BinaryProtocol,
  CompactProtocol,
  JSONProtocol,
  defineStruct,
  thriftList,
  thriftMap,
} from 'fino:format/thrift';
import { bench } from 'fino:bench';

interface ColumnMeta {
  name: string;
  codec: number;
  numValues: bigint;
  totalCompressedSize: bigint;
  totalUncompressedSize: bigint;
  encodings: number[];
}

interface RowGroupMeta {
  columns: ColumnMeta[];
  totalByteSize: bigint;
  numRows: bigint;
}

interface FileMeta {
  version: number;
  numRows: bigint;
  createdBy: string;
  rowGroups: RowGroupMeta[];
  keyValueMetadata: Map<string, string>;
}

const ColumnMetaCodec = defineStruct<ColumnMeta>({
  name: { id: 1, type: 'string', required: true },
  codec: { id: 2, type: 'i32', required: true },
  numValues: { id: 3, type: 'i64', required: true },
  totalCompressedSize: { id: 4, type: 'i64', required: true },
  totalUncompressedSize: { id: 5, type: 'i64', required: true },
  encodings: { id: 6, type: thriftList('i32'), required: true },
});

const RowGroupMetaCodec = defineStruct<RowGroupMeta>({
  columns: { id: 1, type: thriftList(ColumnMetaCodec), required: true },
  totalByteSize: { id: 2, type: 'i64', required: true },
  numRows: { id: 3, type: 'i64', required: true },
});

const FileMetaCodec = defineStruct<FileMeta>({
  version: { id: 1, type: 'i32', required: true },
  numRows: { id: 2, type: 'i64', required: true },
  createdBy: { id: 3, type: 'string', required: true },
  rowGroups: { id: 4, type: thriftList(RowGroupMetaCodec), required: true },
  keyValueMetadata: { id: 5, type: thriftMap('string', 'string'), required: true },
});

const SAMPLE_META: FileMeta = {
  version: 2,
  numRows: 1_000_000n,
  createdBy: 'fino-parquet-writer 1.0',
  rowGroups: Array.from({ length: 8 }, (_, rg) => ({
    columns: Array.from({ length: 12 }, (_, col) => ({
      name: `col_${col}`,
      codec: col % 3,
      numValues: 125_000n,
      totalCompressedSize: BigInt(64_000 + rg * 100 + col * 10),
      totalUncompressedSize: BigInt(128_000 + rg * 200 + col * 20),
      encodings: [0, 3, 5],
    })),
    totalByteSize: 1_536_000n,
    numRows: 125_000n,
  })),
  keyValueMetadata: new Map([
    ['ARROW:schema', 'base64-encoded-schema-placeholder'],
    ['writer', 'fino'],
    ['dataset', 'bench'],
  ]),
};

const COMPACT_BYTES = FileMetaCodec.encode(SAMPLE_META, CompactProtocol);
const BINARY_BYTES = FileMetaCodec.encode(SAMPLE_META, BinaryProtocol);
const JSON_BYTES = FileMetaCodec.encode(SAMPLE_META, JSONProtocol);

bench('format/thrift CompactProtocol (Parquet-style footer)', (b) => {
  b.measure('CompactProtocol encode (8 row groups x 12 cols)', () =>
    FileMetaCodec.encode(SAMPLE_META, CompactProtocol),
  );
  b.measure('CompactProtocol decode (8 row groups x 12 cols)', () =>
    FileMetaCodec.decode(COMPACT_BYTES, CompactProtocol),
  );
});

bench('format/thrift BinaryProtocol & JSONProtocol', (b) => {
  b.measure('BinaryProtocol encode', () => FileMetaCodec.encode(SAMPLE_META, BinaryProtocol));
  b.measure('BinaryProtocol decode', () => FileMetaCodec.decode(BINARY_BYTES, BinaryProtocol));
  b.measure('JSONProtocol encode', () => FileMetaCodec.encode(SAMPLE_META, JSONProtocol));
  b.measure('JSONProtocol decode', () => FileMetaCodec.decode(JSON_BYTES, JSONProtocol));
});
