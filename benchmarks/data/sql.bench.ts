/**
 * Benchmarks for fino:data/sql against an in-memory SQLite database.
 *
 * "rows" is the baseline the adapter competes with: fetching plain row objects
 * through the same statement.
 */
import { bench } from 'fino:bench';
import { Database } from 'fino:database';
import { RecordBatch } from 'fino:data/arrow';
import { insertTable, queryTable } from 'fino:data/sql';

const ROWS = 10_000;
const batch = RecordBatch.from({
  id: Array.from({ length: ROWS }, (_, i) => i),
  score: Array.from({ length: ROWS }, (_, i) => i * 0.5),
  name: Array.from({ length: ROWS }, (_, i) => `name-${i}`),
});
const db = await Database.open(':memory:');
await insertTable(db, 'source', batch);
const QUERY = 'SELECT id, score, name FROM source';

bench(`query ${ROWS} rows x 3 columns`, (b) => {
  b.measure('rows: statement.all()', () => db.prepare(QUERY).all());
  b.measure('arrow: queryTable()', () => queryTable(db, QUERY));
});
let n = 0;
bench(`insert ${ROWS} rows x 3 columns`, (b) => {
  b.measure('insertTable()', () => insertTable(db, `t${n++}`, batch));
});
