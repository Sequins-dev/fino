/**
 * Benchmarks for fino:bytes/random-access and the lazy Parquet/Arrow readers
 * built on it.
 *
 * "eager" is the whole-file path (read every byte, then decode and select);
 * "lazy" opens the same file through a random-access source and fetches only
 * the footer plus the selected column chunks or record batches.
 */
import { bench } from 'fino:bench';
import { DiskFileSystem } from 'fino:file';
import * as arrow from 'fino:data/arrow';
import { ParquetFile, readParquet, writeParquet } from 'fino:data/parquet';
import { bytesSource, openFileSource, readRanges, trackReads } from 'fino:bytes/random-access';

const fs = new DiskFileSystem();
const ROWS = 200_000;
const PARQUET_PATH = '/tmp/fino_bench_random_access.parquet';
const ARROW_PATH = '/tmp/fino_bench_random_access.arrow';

// One narrow numeric column beside a wide text column, so a single-column read
// touches a small fraction of the file.
const BATCH_ROWS = 12_500;
const table = arrow.Table.from(
  Array.from({ length: ROWS / BATCH_ROWS }, (_, b) =>
    arrow.RecordBatch.from({
      id: Array.from({ length: BATCH_ROWS }, (_, i) => b * BATCH_ROWS + i),
      payload: Array.from({ length: BATCH_ROWS }, (_, i) => `row-${i}-${'p'.repeat(96)}`),
    }),
  ),
);
const PARQUET = writeParquet(table);
const ARROW = arrow.tableToIPC(table, { format: 'file' });
await fs.writeFile(PARQUET_PATH, PARQUET);
await fs.writeFile(ARROW_PATH, ARROW);

bench(`parquet one column (${(PARQUET.byteLength / 2 ** 20).toFixed(1)} MiB file)`, (b) => {
  b.measure('eager: readFile + readParquet', async () => {
    readParquet(await fs.readFile(PARQUET_PATH), { columns: ['id'] });
  });
  b.measure('lazy: ParquetFile over file source', async () => {
    await using file = await ParquetFile.open(await openFileSource(fs, PARQUET_PATH));
    await file.read({ columns: ['id'] });
  });
});

bench(`arrow first batch (${(ARROW.byteLength / 2 ** 20).toFixed(1)} MiB file)`, (b) => {
  b.measure('eager: readFile + tableFromIPC', async () => {
    arrow.tableFromIPC(await fs.readFile(ARROW_PATH)).batches[0];
  });
  b.measure('lazy: ArrowFile.readBatch(0) over file source', async () => {
    await using file = await arrow.ArrowFile.open(await openFileSource(fs, ARROW_PATH));
    await file.readBatch(0);
  });
});

const MEMORY = bytesSource(new Uint8Array(8 * 2 ** 20));
const RANGES = Array.from({ length: 256 }, (_, i) => ({ offset: i * 32_768, length: 4_096 }));
bench('source primitives', (b) => {
  b.measure('bytesSource.read 64 KiB', () => MEMORY.read(1_024, 65_536));
  b.measure('readRanges 256 ranges (coalesced)', () => readRanges(MEMORY, RANGES));
  b.measure('readRanges 256 ranges (maxGap 0)', () => readRanges(MEMORY, RANGES, { maxGap: 0 }));
  const tracked = trackReads(MEMORY);
  b.measure('trackReads overhead', () => tracked.read(0, 4_096));
});
