/**
 * Benchmarks for fino:data/dataset (`Dataset`, `DataLoader`, `arrowCollator`,
 * `csvDataset`, and `jsonlDataset`).
 *
 * Run with: ./target/release/fino bench benchmarks/data/dataset.bench.ts
 */
import { DataLoader, Dataset, arrowCollator, csvDataset, jsonlDataset } from 'fino:data/dataset';
import { bench } from 'fino:bench';

interface SampleRow {
  id: number;
  label: string;
  score: number;
}

const ROWS_2K: SampleRow[] = Array.from({ length: 2048 }, (_, i) => ({
  id: i,
  label: `cls-${i & 7}`,
  score: ((i * 19) % 100) / 100,
}));

const CSV_2K =
  'id,label,score\n' + ROWS_2K.map((r) => `${r.id},${r.label},${r.score}`).join('\n') + '\n';

const JSONL_2K = ROWS_2K.map((r) => JSON.stringify(r)).join('\n') + '\n';

const BATCH_128: Record<string, unknown>[] = ROWS_2K.slice(0, 128).map((r) => ({ ...r }));

bench('data/dataset pipelines (2K rows)', (b) => {
  b.measure('Dataset map + filter + batch(64)', async () => {
    const ds = Dataset.from(ROWS_2K)
      .filter((r) => r.score >= 0.5)
      .map((r) => ({ id: r.id, doubled: r.score * 2 }))
      .batch(64);
    let batches = 0;
    for await (const _batch of ds) batches++;
    return batches;
  });

  b.measure('DataLoader batch(64) + buffered shuffle(256)', async () => {
    const loader = new DataLoader(Dataset.from(ROWS_2K), {
      batchSize: 64,
      shuffle: { bufferSize: 256 },
      seed: 42,
    });
    let total = 0;
    for await (const batch of loader.forEpoch(0)) total += batch.length;
    return total;
  });

  b.measure('arrowCollator (128 row objects -> RecordBatch)', () => arrowCollator(BATCH_128));

  b.measure('DataLoader + arrowCollator (2K rows, batchSize 128)', async () => {
    const loader = new DataLoader(Dataset.from(ROWS_2K as unknown as Record<string, unknown>[]), {
      batchSize: 128,
      collate: arrowCollator,
    });
    let rows = 0;
    for await (const batch of loader.forEpoch(0)) rows += batch.numRows;
    return rows;
  });

  b.measure('csvDataset stream 2K rows', async () => {
    let count = 0;
    for await (const _row of csvDataset(CSV_2K, { header: true, cast: true })) count++;
    return count;
  });

  b.measure('jsonlDataset stream 2K rows', async () => {
    let count = 0;
    for await (const _row of jsonlDataset<SampleRow>(JSONL_2K)) count++;
    return count;
  });
});
