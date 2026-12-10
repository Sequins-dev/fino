/**
 * Tests for fino:format/thrift — public surface and declarative struct codec.
 */
import { describe, it } from 'fino:test/test';
import {
  BinaryProtocol,
  CompactProtocol,
  JSONProtocol,
  TType,
  ThriftError,
  defineStruct,
  thriftList,
  thriftMap,
  thriftSet,
  type ProtocolConstructor,
} from 'fino:format/thrift';
import {
  readFileMetaData,
  readPageHeader,
  writeFileMetaData,
  writePageHeader,
  type FileMetaData,
  type PageHeader,
} from 'internal:data/parquet/metadata';
import {
  Compression,
  Encoding,
  PType,
  PageType,
  Repetition,
  TimeUnitId,
} from 'internal:data/parquet/types';

const PROTOCOLS: [string, ProtocolConstructor][] = [
  ['binary', BinaryProtocol],
  ['compact', CompactProtocol],
  ['json', JSONProtocol],
];

interface Nested {
  code: number;
  label?: string;
}

interface Envelope {
  id: bigint;
  name: string;
  active: boolean;
  kind: number;
  payload: Uint8Array;
  scores: number[];
  tags: Set<string>;
  nested: Nested;
  children: Nested[];
  attrs: Map<string, number>;
  note?: string;
}

const NestedCodec = defineStruct<Nested>({
  code: { id: 1, type: 'i32', required: true },
  label: { id: 2, type: 'string', optional: true },
});

const EnvelopeCodec = defineStruct<Envelope>({
  id: { id: 1, type: 'i64', required: true },
  name: { id: 2, type: 'string', required: true },
  active: { id: 3, type: 'bool', required: true },
  kind: { id: 4, type: 'enum', required: true },
  payload: { id: 5, type: 'binary', required: true },
  scores: { id: 6, type: thriftList('double'), required: true },
  tags: { id: 7, type: thriftSet('string'), required: true },
  nested: { id: 8, type: NestedCodec, required: true },
  children: { id: 9, type: thriftList(NestedCodec), required: true },
  attrs: { id: 10, type: thriftMap('string', 'i32'), required: true },
  note: { id: 11, type: 'string', optional: true },
});

describe('fino:format/thrift — declarative struct codec', () => {
  for (const [name, Proto] of PROTOCOLS) {
    it(`${name}: round-trips required, optional, nested, list, set, map, enum, and binary fields`, (t) => {
      const value: Envelope = {
        id: 9_007_199_254_740_995n,
        name: 'deploy',
        active: true,
        kind: 3,
        payload: Uint8Array.of(0, 1, 2, 255),
        scores: [1.25, -3.5],
        tags: new Set(['alpha', 'beta']),
        nested: { code: 200, label: 'ok' },
        children: [{ code: 1 }, { code: 2, label: 'two' }],
        attrs: new Map([
          ['retries', 2],
          ['timeout', 30],
        ]),
      };

      const bytes = EnvelopeCodec.encode(value, Proto);
      const decoded = EnvelopeCodec.decode(bytes, Proto);
      t.equal(decoded.id, value.id);
      t.equal(decoded.name, value.name);
      t.equal(decoded.active, true);
      t.equal(decoded.kind, 3);
      t.deepEqual(Array.from(decoded.payload), [0, 1, 2, 255]);
      t.deepEqual(decoded.scores, [1.25, -3.5]);
      t.deepEqual([...decoded.tags], ['alpha', 'beta']);
      t.deepEqual(decoded.nested, { code: 200, label: 'ok' });
      t.deepEqual(decoded.children, [{ code: 1 }, { code: 2, label: 'two' }]);
      t.deepEqual([...decoded.attrs], [...value.attrs]);
      t.equal('note' in decoded, false, 'omitted optional field stays unset');

      // Empty map round-trip (especially relevant for CompactProtocol's 0x00 map header).
      const emptyMap = EnvelopeCodec.decode(
        EnvelopeCodec.encode({ ...value, attrs: new Map(), note: 'hello' }, Proto),
        Proto,
      );
      t.equal(emptyMap.attrs.size, 0);
      t.equal(emptyMap.note, 'hello');
    });

    it(`${name}: skips unknown fields and wire-mismatched fields`, (t) => {
      const w = new Proto();
      w.writeStructBegin();
      w.writeFieldBegin('', TType.I32, 1);
      w.writeI32(42);
      w.writeFieldEnd();
      // Unknown nested struct on field 99
      w.writeFieldBegin('', TType.STRUCT, 99);
      w.writeStructBegin();
      w.writeFieldBegin('', TType.STRING, 1);
      w.writeString('ignored');
      w.writeFieldEnd();
      w.writeFieldStop();
      w.writeStructEnd();
      w.writeFieldEnd();
      // Mismatched wire type on field 2 (I32 instead of STRING) -> skipped
      w.writeFieldBegin('', TType.I32, 2);
      w.writeI32(123);
      w.writeFieldEnd();
      w.writeFieldStop();
      w.writeStructEnd();

      const decoded = NestedCodec.decode(w.bytes(), Proto);
      t.deepEqual(decoded, { code: 42 });
    });
  }

  it('enforces required fields in strict mode and applies defaults in lenient mode', (t) => {
    const empty = new CompactProtocol();
    empty.writeStructBegin();
    empty.writeFieldStop();
    empty.writeStructEnd();

    t.throws(
      () => NestedCodec.decode(empty.bytes()),
      (e: unknown) => e instanceof ThriftError && /missing required field 'code'/.test(e.message),
    );
    t.throws(
      () => NestedCodec.encode({} as Nested),
      (e: unknown) => e instanceof TypeError && /missing required field 'code'/.test(e.message),
    );

    interface LenientRow {
      count: number;
      flag: boolean;
      items: string[];
      extra?: string;
    }
    const LenientCodec = defineStruct<LenientRow>(
      {
        count: { id: 1, type: 'i32', required: true },
        flag: { id: 2, type: 'bool', required: true, default: true },
        items: { id: 3, type: thriftList('string'), required: true },
        extra: { id: 4, type: 'string', optional: true },
      },
      { lenient: true },
    );
    const decoded = LenientCodec.decode(empty.bytes());
    t.deepEqual(decoded, { count: 0, flag: true, items: [] });
    t.equal('extra' in decoded, false);
  });

  it('validates schema definitions up front', (t) => {
    t.throws(() => defineStruct<{ a: number }>({ a: { id: 0, type: 'i32' } }), /1\.\.32767/);
    t.throws(
      () =>
        defineStruct<{ a: number; b: number }>({
          a: { id: 1, type: 'i32' },
          b: { id: 1, type: 'i32' },
        }),
      /duplicate field id 1/,
    );
    t.throws(
      () =>
        defineStruct<{ a: number }>({ a: { id: 1, type: 'i32', required: true, optional: true } }),
      /both required and optional/,
    );
  });

  it('round-trips Parquet FileMetaData and PageHeader deterministically', (t) => {
    const meta: FileMetaData = {
      version: 2,
      schema: [
        { name: 'root', numChildren: 2 },
        {
          name: 'ts',
          type: PType.INT64,
          repetitionType: Repetition.REQUIRED,
          logicalType: {
            kind: 'timestamp',
            timestamp: { isAdjustedToUTC: true, unit: { unit: TimeUnitId.MICROS } },
          },
        },
        {
          name: 'price',
          type: PType.FIXED_LEN_BYTE_ARRAY,
          typeLength: 8,
          repetitionType: Repetition.OPTIONAL,
          logicalType: { kind: 'decimal', decimal: { precision: 10, scale: 2 } },
        },
      ],
      numRows: 3n,
      rowGroups: [
        {
          columns: [
            {
              fileOffset: 4n,
              metaData: {
                type: PType.INT64,
                encodings: [Encoding.PLAIN, Encoding.RLE],
                pathInSchema: ['ts'],
                codec: Compression.UNCOMPRESSED,
                numValues: 3n,
                totalUncompressedSize: 24n,
                totalCompressedSize: 24n,
                dataPageOffset: 4n,
                statistics: {
                  nullCount: 0n,
                  minValue: Uint8Array.of(1, 0, 0, 0, 0, 0, 0, 0),
                  maxValue: Uint8Array.of(3, 0, 0, 0, 0, 0, 0, 0),
                },
              },
            },
          ],
          totalByteSize: 24n,
          numRows: 3n,
          ordinal: 0,
        },
      ],
      keyValueMetadata: [{ key: 'writer', value: 'fino' }],
      createdBy: 'fino',
    };

    const footerBytes = writeFileMetaData(meta);
    const decodedMeta = readFileMetaData(footerBytes);
    t.deepEqual(decodedMeta, meta);
    t.deepEqual(Array.from(writeFileMetaData(decodedMeta)), Array.from(footerBytes));

    const page: PageHeader = {
      type: PageType.DATA_PAGE_V2,
      uncompressedPageSize: 32,
      compressedPageSize: 16,
      dataPageHeaderV2: {
        numValues: 3,
        numNulls: 0,
        numRows: 3,
        encoding: Encoding.PLAIN,
        definitionLevelsByteLength: 0,
        repetitionLevelsByteLength: 0,
        isCompressed: false,
      },
    };
    const pageBytes = writePageHeader(page);
    const { header, end } = readPageHeader(pageBytes, 0);
    t.equal(end, pageBytes.byteLength);
    t.deepEqual(header, page);
  });
});
