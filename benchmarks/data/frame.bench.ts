/**
 * Benchmarks for fino:data/frame (lazy DataFrame plans over Arrow RecordBatches).
 *
 * Covers 10K-row `filter`, `select`, `withColumns`, `groupBy().agg()`,
 * `sort`, `join`, and `scanParquet` pushdown.
 *
 * Run with: ./target/release/fino bench benchmarks/data/frame.bench.ts
 */
import { DataFrame, col, count, lit } from 'fino:data/frame';
import {
  Field,
  RecordBatch,
  Schema,
  Table,
  float64,
  int32,
  utf8,
  vectorFromArray,
} from 'fino:data/arrow';
import { writeParquet } from 'fino:data/parquet';
import { bench } from 'fino:bench';

const ROW_COUNT = 10_000;
const TEAMS = ['core', 'net', 'data', 'ml', 'ui', 'sec', 'ops', 'infra'];

const schema = new Schema([
  new Field('id', int32(), false),
  new Field('team', utf8(), false),
  new Field('score', float64(), false),
  new Field('latency', float64(), false),
]);

const ids = Array.from({ length: ROW_COUNT }, (_, i) => i);
const teams = Array.from({ length: ROW_COUNT }, (_, i) => TEAMS[i & 7]!);
const scores = Array.from({ length: ROW_COUNT }, (_, i) => ((i * 73) % 1000) / 1000);
const latencies = Array.from({ length: ROW_COUNT }, (_, i) => 1 + ((i * 31) % 500) / 10);

const batch = new RecordBatch(schema, [
  vectorFromArray(ids, int32()),
  vectorFromArray(teams, utf8()),
  vectorFromArray(scores, float64()),
  vectorFromArray(latencies, float64()),
]);
const table = new Table(schema, [batch]);
const parquetBytes = writeParquet(table);

const teamMetaSchema = new Schema([
  new Field('team', utf8(), false),
  new Field('tier', int32(), false),
]);
const teamMetaBatch = new RecordBatch(teamMetaSchema, [
  vectorFromArray(TEAMS, utf8()),
  vectorFromArray(
    Array.from({ length: TEAMS.length }, (_, i) => (i % 3) + 1),
    int32(),
  ),
]);
const teamMetaTable = new Table(teamMetaSchema, [teamMetaBatch]);

interface MetricRow {
  id: number;
  team: string;
  score: number;
  latency: number;
}

interface TeamRow {
  team: string;
  tier: number;
}

bench('data/frame (10K rows)', (b) => {
  b.measure('filter (score >= 0.8 & latency < 25)', async () => {
    const out = await DataFrame.from<MetricRow>(table)
      .filter(col<number>('score').gte(0.8).and(col<number>('latency').lt(25)))
      .collect();
    return out.numRows;
  });

  b.measure('select + withColumns arithmetic', async () => {
    const out = await DataFrame.from<MetricRow>(table)
      .withColumns({
        weighted: col<number>('score').mul(lit(100)).sub(col<number>('latency')),
      })
      .select({
        id: col<number>('id'),
        weighted: col<number>('weighted'),
      })
      .collect();
    return out.numRows;
  });

  b.measure('groupBy(team).agg(count, mean, max)', async () => {
    const out = await DataFrame.from<MetricRow>(table)
      .groupBy('team')
      .agg({
        rows: count(),
        meanScore: col<number>('score').mean(),
        maxLatency: col<number>('latency').max(),
      })
      .collect();
    return out.numRows;
  });

  b.measure('sort by score desc + limit 100', async () => {
    const out = await DataFrame.from<MetricRow>(table)
      .sort(col<number>('score').desc())
      .limit(100)
      .collect();
    return out.numRows;
  });

  b.measure('inner join with 8-row dimension table', async () => {
    const out = await DataFrame.from<MetricRow>(table)
      .join(DataFrame.from<TeamRow>(teamMetaTable), { on: 'team', how: 'inner' })
      .collect();
    return out.numRows;
  });

  b.measure('scanParquet projection + filter pushdown', async () => {
    const out = await DataFrame.scanParquet<MetricRow>(parquetBytes)
      .filter(col<number>('score').gte(0.9))
      .select({ team: col<string>('team'), score: col<number>('score') })
      .collect();
    return out.numRows;
  });
});
