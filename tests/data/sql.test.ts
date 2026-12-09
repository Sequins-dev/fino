/**
 * fino:data/sql over SQLite: typed Arrow columns from statement column
 * metadata, inference for undeclared columns, and Arrow → table inserts.
 * PostgreSQL coverage (type OIDs, text decoding) lives in
 * tests/postgres-client.test.ts beside the fake server.
 */
import { describe, it } from 'fino:test/test';
import { Database } from 'fino:database';
import * as arrow from 'fino:data/arrow';
import { Field, RecordBatch, Schema, Table, TimeUnit, typeEquals } from 'fino:data/arrow';
import { readParquet, writeParquet } from 'fino:data/parquet';
import { insertTable, queryBatches, queryTable } from 'fino:data/sql';
import { sqliteAffinity } from 'fino:data/schema';

async function seeded() {
  const db = await Database.open(':memory:');
  await db.exec(`CREATE TABLE people (
    id INTEGER NOT NULL,
    name VARCHAR(40),
    score REAL,
    photo BLOB,
    active BOOLEAN,
    joined DATETIME
  )`);
  const insert = db.prepare('INSERT INTO people VALUES (?, ?, ?, ?, ?, ?)');
  await insert.run(1, 'Ada', 9.5, new Uint8Array([1, 2]), 1, '2026-01-02');
  await insert.run(2, null, 7, null, 0, '2026-03-04');
  await insert.run(3, 'Grace', null, new Uint8Array([7]), null, null);
  insert.finalize();
  return db;
}

function typeName(type: arrow.DataType): string {
  if (type.kind === 'int') return `${type.signed ? 'int' : 'uint'}${type.bitWidth}`;
  if (type.kind === 'float') return ['float16', 'float32', 'float64'][type.precision]!;
  return type.kind;
}

function kinds(schema: Schema): string[] {
  return schema.fields.map((field) => `${field.name}:${typeName(field.type)}`);
}

describe('DatabaseStatement.columns()', () => {
  it('reports SQLite declared types without executing the statement', async (t) => {
    await using db = await seeded();
    const statement = db.prepare('SELECT id, name, score * 2 AS doubled FROM people');
    t.deepEqual(await statement.columns(), [
      { name: 'id', declaredType: 'INTEGER' },
      { name: 'name', declaredType: 'VARCHAR(40)' },
      { name: 'doubled', declaredType: null },
    ]);
    t.deepEqual(await db.prepare('DELETE FROM people WHERE 0').columns(), []);
    t.equal((await db.prepare('SELECT count(*) AS n FROM people').get())!.n, 3n, 'nothing ran');
    statement.finalize();
  });
});

describe('queryTable', () => {
  it('builds typed columns from declared types and infers the rest', async (t) => {
    await using db = await seeded();
    const table = await queryTable(
      db,
      'SELECT id, name, score, photo, active, joined, id * 1.5 AS ratio FROM people ORDER BY id',
    );
    t.deepEqual(kinds(table.schema), [
      'id:int64',
      'name:utf8',
      'score:float64',
      'photo:binary',
      'active:bool',
      'joined:utf8',
      'ratio:float64',
    ]);
    t.deepEqual(table.getChild('id')!.toArray(), [1n, 2n, 3n]);
    t.deepEqual(table.getChild('name')!.toArray(), ['Ada', null, 'Grace']);
    t.deepEqual(table.getChild('score')!.toArray(), [9.5, 7, null]);
    t.deepEqual(table.getChild('active')!.toArray(), [true, false, null]);
    t.deepEqual(table.getChild('joined')!.toArray(), ['2026-01-02', '2026-03-04', null]);
    t.deepEqual(table.getChild('ratio')!.toArray(), [1.5, 3, 4.5]);
    t.deepEqual(
      (table.getChild('photo')!.toArray() as Uint8Array[]).map((b) => (b ? [...b] : b)),
      [[1, 2], null, [7]],
    );
  });

  it('keeps the columns of an empty result and binds parameters', async (t) => {
    await using db = await seeded();
    const empty = await queryTable(db, 'SELECT id, name FROM people WHERE id > ?', [99]);
    t.equal(empty.numRows, 0);
    t.deepEqual(kinds(empty.schema), ['id:int64', 'name:utf8']);
    const named = await queryTable(db, 'SELECT name FROM people WHERE id = :id', [{ id: 3 }]);
    t.deepEqual(named.getChild('name')!.toArray(), ['Grace']);
  });

  it('splits rows into batches of batchSize', async (t) => {
    await using db = await seeded();
    const table = await queryTable(db, 'SELECT id FROM people ORDER BY id', [], { batchSize: 2 });
    t.deepEqual(
      table.batches.map((batch) => batch.numRows),
      [2, 1],
    );
    await t.rejects(() => queryTable(db, 'SELECT 1', [], { batchSize: 0 }), RangeError);
  });

  it('names the column and row when a value does not fit the declared type', async (t) => {
    await using db = await Database.open(':memory:');
    await db.exec('CREATE TABLE loose (n INTEGER)');
    await db.exec("INSERT INTO loose VALUES (1), ('two')");
    await t.rejects(
      () => queryTable(db, 'SELECT n FROM loose'),
      /column "n" row 1: "two" does not fit Arrow type int64/,
    );
    const cast = await queryTable(db, 'SELECT CAST(n AS TEXT) AS n FROM loose');
    t.deepEqual(cast.getChild('n')!.toArray(), ['1', 'two'], 'a CAST picks the type');
  });
});

describe('queryBatches', () => {
  it('streams batches and finalizes the statement when stopped early', async (t) => {
    await using db = await Database.open(':memory:');
    await db.exec('CREATE TABLE seq (n INTEGER)');
    await db.exec(
      'WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 10) INSERT INTO seq SELECT n FROM r',
    );
    const sizes: number[] = [];
    for await (const batch of queryBatches(db, 'SELECT n FROM seq ORDER BY n', [], {
      batchSize: 4,
    }))
      sizes.push(batch.numRows);
    t.deepEqual(sizes, [4, 4, 2]);
    let first: RecordBatch | undefined;
    for await (const batch of queryBatches(db, 'SELECT n FROM seq', [], { batchSize: 3 })) {
      first = batch;
      break;
    }
    t.deepEqual(first!.getChild('n')!.toArray(), [1n, 2n, 3n]);
    await db.exec('DROP TABLE seq');
    t.ok(true, 'no statement left open on the dropped table');
  });

  it('infers undeclared columns from the first batch only', async (t) => {
    await using db = await Database.open(':memory:');
    const query = 'SELECT 1 AS v UNION ALL SELECT 2.5';
    const batches = queryBatches(db, query, [], { batchSize: 1 });
    await t.rejects(async () => {
      for await (const _ of batches);
    }, /column "v" row 1: 2.5 does not fit Arrow type int64/);
    const table = await queryTable(db, query);
    t.ok(typeEquals(table.schema.fields[0]!.type, arrow.float64()), 'queryTable sees every row');
  });

  it('yields one empty batch for an empty result', async (t) => {
    await using db = await Database.open(':memory:');
    const batches: RecordBatch[] = [];
    for await (const batch of queryBatches(db, 'SELECT 1 AS one WHERE 0')) batches.push(batch);
    t.equal(batches.length, 1);
    t.equal(batches[0]!.numRows, 0);
  });
});

describe('insertTable', () => {
  it('creates a table from an Arrow schema and round-trips typed values', async (t) => {
    await using db = await Database.open(':memory:');
    const schema = new Schema([
      new Field('id', arrow.int64(), false),
      new Field('name', arrow.utf8()),
      new Field('ok', arrow.bool()),
      new Field('day', arrow.date32()),
      new Field('at', arrow.timestamp(TimeUnit.MICROSECOND, 'UTC')),
      new Field('tags', arrow.list(new Field('item', arrow.utf8(), false))),
    ]);
    const batch = new RecordBatch(schema, [
      arrow.vectorFromArray([1n, 2n], arrow.int64()),
      arrow.vectorFromArray(['a "quoted" name', null], arrow.utf8()),
      arrow.vectorFromArray([true, false], arrow.bool()),
      arrow.vectorFromArray([20_454, null], arrow.date32()),
      arrow.vectorFromArray([1_767_225_600_123_456n, null], schema.fields[4]!.type),
      arrow.vectorFromArray([['x', 'y'], []], schema.fields[5]!.type),
    ]);
    t.equal(await insertTable(db, 'my table', batch), 2);
    t.deepEqual(await db.prepare('SELECT * FROM "my table" ORDER BY id').all(), [
      {
        id: 1n,
        name: 'a "quoted" name',
        ok: 1n,
        day: '2026-01-01',
        at: '2026-01-01T00:00:00.123456Z',
        tags: '["x","y"]',
      },
      { id: 2n, name: null, ok: 0n, day: null, at: null, tags: '[]' },
    ]);
    const columns = await db.prepare('SELECT * FROM "my table"').columns();
    t.deepEqual(
      columns.map((column) => column.declaredType),
      ['INTEGER', 'TEXT', 'INTEGER', 'TEXT', 'TEXT', 'TEXT'],
    );
    await t.rejects(
      () => db.exec('INSERT INTO "my table" (id) VALUES (NULL)'),
      /NOT NULL/,
      'non-nullable fields become NOT NULL',
    );
  });

  it('loads a Parquet file and appends without create, rolling back failures', async (t) => {
    await using db = await Database.open(':memory:');
    const source = readParquet(
      writeParquet(RecordBatch.from({ id: [1, 2, 3], v: [0.5, 1.5, 2.5] })),
    );
    t.equal(await insertTable(db, 'facts', source), 3);
    const back = await queryTable(db, 'SELECT id, v FROM facts ORDER BY id');
    t.deepEqual(back.getChild('v')!.toArray(), [0.5, 1.5, 2.5]);

    await db.exec('CREATE TABLE strict (id INTEGER NOT NULL)');
    const withNull = new Table(new Schema([new Field('id', arrow.int32())]), [
      new RecordBatch(new Schema([new Field('id', arrow.int32())]), [
        arrow.vectorFromArray([1, null], arrow.int32()),
      ]),
    ]);
    await t.rejects(() => insertTable(db, 'strict', withNull, { create: false }), /NOT NULL/);
    t.equal((await db.prepare('SELECT count(*) AS n FROM strict').get())!.n, 0n, 'rolled back');
    await t.rejects(() => insertTable(db, 'x', new RecordBatch(new Schema([]), [])), /no columns/);
  });
});

describe('sqliteAffinity', () => {
  it('applies the SQLite affinity rules in order', (t) => {
    const cases: [string, string][] = [
      ['INT', 'INTEGER'],
      ['CHARINT', 'INTEGER'],
      ['NVARCHAR(10)', 'TEXT'],
      ['BLOB', 'BLOB'],
      ['', 'BLOB'],
      ['DOUBLE PRECISION', 'REAL'],
      ['DECIMAL(10,5)', 'NUMERIC'],
      ['BOOLEAN', 'NUMERIC'],
    ];
    for (const [declared, affinity] of cases) t.equal(sqliteAffinity(declared), affinity, declared);
  });
});
