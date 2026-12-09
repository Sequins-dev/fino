/**
 * ParquetFile: lazy reads over a RandomAccessSource must decode exactly what
 * readParquet decodes from the whole file, while fetching only the footer and
 * the selected column chunks.
 */
import { describe, it } from 'fino:test/test';
import { ParquetError, ParquetFile, readParquet, writeParquet } from 'fino:data/parquet';
import { RecordBatch, type Table } from 'fino:data/arrow';
import { DiskFileSystem } from 'fino:file';
import { MemoryFileSystem } from 'fino:file/memory';
import { bytesSource, openFileSource, trackReads } from 'fino:bytes/random-access';

const fs = new DiskFileSystem();
const FIXTURES = [
  'byte-stream-split.parquet',
  'delta.parquet',
  'dictionary.parquet',
  'duckdb.parquet',
  'gzip.parquet',
  'logical-types.parquet',
  'nested.parquet',
  'primitives.parquet',
  'row-groups.parquet',
  'uncompressed.parquet',
];

async function fixture(name: string): Promise<Uint8Array> {
  const file = await fs.open(`tests/fixtures/parquet/${name}`, 'r');
  try {
    return await file.bytes();
  } finally {
    await file.close();
  }
}

function snapshot(table: Table): unknown {
  return {
    fields: table.schema.fields.map((field) => [field.name, field.type.kind, field.nullable]),
    batches: table.batches.map((batch) => batch.numRows),
    columns: table.schema.fields.map((field) => table.getChild(field.name)!.toArray()),
  };
}

function wideBatch(rows: number): RecordBatch {
  const ids: number[] = [];
  const names: string[] = [];
  const notes: string[] = [];
  for (let i = 0; i < rows; i++) {
    ids.push(i);
    names.push(`name-${i}-${'x'.repeat(i % 17)}`);
    notes.push(`note ${i} ${'y'.repeat(32 + (i % 29))}`);
  }
  return RecordBatch.from({ id: ids, name: names, note: notes });
}

describe('ParquetFile lazy reads', () => {
  it('matches readParquet on every golden fixture, whole and projected', async (t) => {
    for (const name of FIXTURES) {
      const bytes = await fixture(name);
      const eager = readParquet(bytes);
      await using file = await ParquetFile.open(bytesSource(bytes));
      t.deepEqual(snapshot(await file.read()), snapshot(eager), `${name}: full read`);
      t.equal(file.numRows, eager.numRows, `${name}: numRows from footer`);
      const first = eager.schema.fields[0]!.name;
      const groups = file.numRowGroups > 1 ? [file.numRowGroups - 1, 0] : [0];
      t.deepEqual(
        snapshot(await file.read({ columns: [first], rowGroups: groups })),
        snapshot(readParquet(bytes, { columns: [first], rowGroups: groups })),
        `${name}: projected read`,
      );
    }
  });

  it('fetches only the footer on open and only selected chunks on read', async (t) => {
    const bytes = writeParquet(wideBatch(20_000), { compression: 'uncompressed' });
    const source = trackReads(bytesSource(bytes));
    await using file = await ParquetFile.open(source);
    t.ok(source.stats.bytes <= 64 * 1024 + 4, `open read ${source.stats.bytes} bytes`);
    t.ok(source.stats.bytes < bytes.byteLength / 4, 'open does not read column data');
    t.deepEqual(
      file.schema.fields.map((f) => f.name),
      ['id', 'name', 'note'],
    );

    source.stats.bytes = 0;
    source.stats.reads = 0;
    const ids = await file.read({ columns: ['id'] });
    t.deepEqual(ids.getChild('id')!.toArray(), readParquet(bytes).getChild('id')!.toArray());
    t.equal(source.stats.reads, 1, 'one coalesced read for the row group');
    t.ok(
      source.stats.bytes < bytes.byteLength / 4,
      `read ${source.stats.bytes} of ${bytes.byteLength} bytes for one narrow column`,
    );
  });

  it('batches() fetches row groups on demand and stops with the consumer', async (t) => {
    const bytes = await fixture('row-groups.parquet');
    const source = trackReads(bytesSource(bytes));
    await using file = await ParquetFile.open(source);
    t.ok(file.numRowGroups > 1, 'fixture has several row groups');
    const afterOpen = source.stats.reads;
    let seen = 0;
    for await (const batch of file.batches()) {
      t.equal(batch.numRows, file.rowGroupRows(0));
      seen++;
      break;
    }
    t.equal(seen, 1);
    t.equal(source.stats.reads - afterOpen, 1, 'only the first row group was fetched');
  });

  it('reads through a filesystem source and owns it', async (t) => {
    const memory = new MemoryFileSystem();
    const bytes = writeParquet(wideBatch(100));
    await memory.writeFile('/t.parquet', bytes);
    const source = await openFileSource(memory, '/t.parquet');
    const file = await ParquetFile.open(source);
    t.deepEqual(snapshot(await file.read()), snapshot(readParquet(bytes)));
    await file.close();
    await t.rejects(() => source.read(0, 4), /closed/, 'closing the file closes its source');

    const kept = bytesSource(bytes);
    await (await ParquetFile.open(kept, { closeSource: false })).close();
    t.equal((await kept.read(0, 4)).byteLength, 4, 'closeSource: false leaves it open');
  });

  it('reads footers larger than the initial probe', async (t) => {
    // Many columns make a footer well over 64 KiB.
    const columns: Record<string, number[]> = {};
    for (let i = 0; i < 1500; i++) columns[`column_with_a_long_name_${i}`] = [i];
    const bytes = writeParquet(RecordBatch.from(columns));
    const source = trackReads(bytesSource(bytes));
    await using file = await ParquetFile.open(source);
    t.equal(file.schema.fields.length, 1500);
    t.equal(source.stats.reads, 3, 'leading magic, tail probe, then the exact footer');
    t.deepEqual(snapshot(await file.read()), snapshot(readParquet(bytes)));
  });

  it('rejects non-Parquet input and closes the owned source', async (t) => {
    const source = bytesSource(new TextEncoder().encode('definitely not a parquet file'));
    await t.rejects(() => ParquetFile.open(source), ParquetError);
    await t.rejects(() => source.read(0, 1), /closed/, 'source closed after a failed open');
    await t.rejects(() => ParquetFile.open(new Uint8Array(4)), /too short/);
    const bytes = writeParquet(wideBatch(10)).slice();
    new DataView(bytes.buffer).setUint32(bytes.byteLength - 8, bytes.byteLength, true);
    await t.rejects(() => ParquetFile.open(bytes), /footer length/);
    await using file = await ParquetFile.open(writeParquet(wideBatch(10)));
    await t.rejects(() => file.read({ columns: ['missing'] }), /unknown projected column/);
    await t.rejects(() => file.read({ rowGroups: [5] }), /out of range/);
    t.throws(() => file.rowGroupRows(5), /out of range/);
  });

  it('reports a column chunk cut off by a truncated source', async (t) => {
    const bytes = writeParquet(wideBatch(1000), { compression: 'uncompressed' });
    const real = bytesSource(bytes);
    // Serve the true footer but pretend the data region ends early.
    const truncated = {
      size: () => real.size(),
      read: async (offset: number, length: number) =>
        offset < 64 ? (await real.read(offset, length)).subarray(0, 4) : real.read(offset, length),
      close: () => real.close(),
      [Symbol.asyncDispose]: () => real.close(),
    };
    await using file = await ParquetFile.open(truncated);
    await t.rejects(() => file.read({ columns: ['id'] }), /extends past the end/);
  });
});
