/**
 * fino:data/sql over SQLite: typed Arrow columns from statement column
 * metadata, inference for undeclared columns, and Arrow → table inserts.
 * PostgreSQL coverage (type OIDs, text decoding) lives in
 * tests/postgres-client.test.ts beside the fake server.
 */
import { describe, it } from 'fino:test/test';
import { Database, type DatabaseConnection, type SqlInput } from 'fino:database';
import { env } from 'fino:process';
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

function assertKind(t: any, actual: arrow.DataType, expected: arrow.DataType): void {
  t.ok(
    typeEquals(actual, expected),
    `${arrow.formatType(actual)} vs ${arrow.formatType(expected)}`,
  );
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

/** insertTable inside a caller transaction must commit or roll back with it. */
async function assertJoinsCallerTransaction(
  t: {
    equal(a: unknown, b: unknown, m?: string): void;
    rejects(fn: () => Promise<unknown>, re: RegExp): Promise<void>;
  },
  db: DatabaseConnection,
  table: string,
  create = 'CREATE TABLE',
): Promise<void> {
  const count = async () =>
    Number((await db.prepare(`SELECT count(*) AS n FROM ${table}`).get())!.n);
  await db.exec(`${create} ${table} (id INTEGER)`);
  const rows = RecordBatch.from({ id: [1, 2] });
  await t.rejects(
    () =>
      db.transaction(async () => {
        t.equal(await insertTable(db, table, rows, { create: false }), 2);
        t.equal(db.inTransaction, true, 'insertTable left the caller transaction open');
        throw new Error('caller aborts');
      }),
    /caller aborts/,
  );
  t.equal(await count(), 0, 'rows rolled back with the caller transaction');
  await db.transaction(async () => {
    await insertTable(db, table, rows, { create: false });
  });
  t.equal(await count(), 2, 'rows committed with the caller transaction');
  // Concurrent inserts inside one caller transaction take turns as savepoints.
  await db.transaction(async () => {
    const results = await Promise.allSettled([
      insertTable(db, table, rows, { create: false }),
      insertTable(db, table, rows, { create: false }),
    ]);
    t.equal(
      results.filter((result) => result.status === 'fulfilled').length,
      2,
      'both concurrent inserts succeed',
    );
  });
  t.equal(await count(), 6, 'both concurrent inserts committed with the caller');
}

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
  it('joins a caller transaction instead of committing it early', async (t) => {
    await using db = await Database.open(':memory:');
    await assertJoinsCallerTransaction(t, db, 'joined');
  });
});

describe('fino:data/sql edge cases', () => {
  it('keeps every column when result columns share a name', async (t) => {
    await using db = await Database.open(':memory:');
    const table = await queryTable(db, 'SELECT 1 AS n, 2.5 AS n');
    t.equal(table.batches[0]!.numColumns, 2);
    t.deepEqual(
      table.schema.fields.map((field) => field.name),
      ['n', 'n'],
    );
    t.equal(table.batches[0]!.columnAt(0)!.get(0), 1n);
    t.equal(table.batches[0]!.columnAt(1)!.get(0), 2.5);
    const [batch] = await Array.fromAsync(queryBatches(db, 'SELECT 1 AS n, 2 AS n'));
    t.equal(batch!.columnAt(1)!.get(0), 2n);
  });

  it('reads NUMERIC-affinity columns as float64 across batches', async (t) => {
    await using db = await Database.open(':memory:');
    await db.exec('CREATE TABLE m (v NUMERIC, d DECIMAL)');
    await db.exec('INSERT INTO m VALUES (1, 1), (2, 2), (2.5, 3.75)');
    const batches = await Array.fromAsync(
      queryBatches(db, 'SELECT v, d FROM m ORDER BY rowid', [], { batchSize: 2 }),
    );
    t.deepEqual(kinds(batches[0]!.schema), ['v:float64', 'd:float64']);
    t.deepEqual(
      batches.flatMap((batch) => [...batch.getChild('v')!.toArray()]),
      [1, 2, 2.5],
    );
  });

  it('writes decimals scaled, pre-epoch timestamps exactly, and BC dates', async (t) => {
    await using db = await Database.open(':memory:');
    const schema = new Schema([
      new Field('price', arrow.decimal(10, 2)),
      new Field('at', arrow.timestamp(TimeUnit.MICROSECOND)),
      new Field('ns', arrow.timestamp(TimeUnit.NANOSECOND, 'UTC')),
      new Field('day', arrow.date32()),
    ]);
    // 44 BC is astronomical year -43.
    const bc = Date.UTC(2000, 2, 15) / 86_400_000 - 2043 * 365.2425;
    const ides = Math.round(bc);
    const batch = new RecordBatch(schema, [
      arrow.vectorFromArray([12345n, -5n, 7n], schema.fields[0]!.type),
      arrow.vectorFromArray([-1n, -1_500_000n, 0n], schema.fields[1]!.type),
      arrow.vectorFromArray([-1n, 1n, 0n], schema.fields[2]!.type),
      arrow.vectorFromArray([ides, 2_932_897, 0], schema.fields[3]!.type),
    ]);
    await insertTable(db, 'p', batch);
    const rows = await db
      .prepare('SELECT CAST(price AS TEXT) AS price, at, ns, day FROM p ORDER BY rowid')
      .all();
    t.deepEqual(
      rows.map((row) => row.price),
      ['123.45', '-0.05', '0.07'],
    );
    t.deepEqual(
      rows.map((row) => row.at),
      ['1969-12-31T23:59:59.999999', '1969-12-31T23:59:58.500000', '1970-01-01T00:00:00.000000'],
    );
    t.deepEqual(
      rows.map((row) => row.ns),
      [
        '1969-12-31T23:59:59.999999999Z',
        '1970-01-01T00:00:00.000000001Z',
        '1970-01-01T00:00:00.000000000Z',
      ],
    );
    t.equal(rows[1]!.day, '10000-01-01');
    t.match(String(rows[0]!.day), /^-0043-03-1\d$/);
  });

  it('rejects uint64 values SQLite INTEGER cannot hold', async (t) => {
    await using db = await Database.open(':memory:');
    const type = arrow.uint64();
    const make = (values: bigint[]) =>
      new RecordBatch(new Schema([new Field('u', type)]), [arrow.vectorFromArray(values, type)]);
    await insertTable(db, 'u', make([2n ** 63n - 1n]));
    t.equal((await db.prepare('SELECT u FROM u').get())!.u, 2n ** 63n - 1n);
    await t.rejects(() => insertTable(db, 'u', make([2n ** 64n - 1n])), /column "u" row 0/);
    t.equal((await db.prepare('SELECT count(*) AS n FROM u').get())!.n, 1n, 'rolled back');
  });

  it('inserts many rows per statement and supports schema-qualified tables', async (t) => {
    await using db = await Database.open(':memory:');
    await db.exec("ATTACH DATABASE ':memory:' AS aux");
    const runs: string[] = [];
    const counting: DatabaseConnection = {
      driver: db.driver,
      exec: (query: SqlInput) => db.exec(query),
      transaction: (fn) => db.transaction(fn),
      close: () => db.close(),
      [Symbol.asyncDispose]: () => db.close(),
      prepare(query: SqlInput) {
        const statement = db.prepare(query);
        return Object.assign(Object.create(statement), {
          run: (...params: never[]) => {
            runs.push(String(query));
            return statement.run(...params);
          },
          finalize: () => statement.finalize(),
        });
      },
    } as DatabaseConnection;
    const n = 2_500;
    const ids = Array.from({ length: n }, (_, i) => i);
    const source = RecordBatch.from({ id: ids, label: ids.map((i) => `row ${i}`) });
    t.equal(await insertTable(counting, ['aux', 'many'], source), n);
    t.ok(runs.length < 10, `${runs.length} INSERT statements for ${n} rows`);
    t.ok(
      runs.every((sql) => sql.startsWith('INSERT INTO "aux"."many"')),
      runs[0],
    );
    const back = await db.prepare('SELECT count(*) AS n, sum(id) AS s FROM aux.many').get();
    t.deepEqual(back, { n: BigInt(n), s: (n * (n - 1)) / 2 });
    t.equal(
      (await db.prepare('SELECT label FROM aux.many WHERE id = 1234').get())!.label,
      'row 1234',
    );
    await t.rejects(() => insertTable(db, [], source), /table name/);
  });
});

const POSTGRES_URL = env.FINO_TEST_POSTGRES_URL;

describe('fino:data/sql on a live PostgreSQL server', () => {
  const options = { skip: POSTGRES_URL ? false : 'FINO_TEST_POSTGRES_URL is not set' };

  it(
    'round-trips decimals, arrays, timestamps, uint64, and qualified tables',
    options,
    async (t) => {
      await using db = await Database.open(POSTGRES_URL!);
      await db.exec('DROP SCHEMA IF EXISTS fino_sql_test CASCADE');
      await db.exec('CREATE SCHEMA fino_sql_test');
      try {
        const schema = new Schema([
          new Field('id', arrow.int32(), false),
          new Field('price', arrow.decimal(10, 2)),
          new Field('nums', arrow.list(new Field('item', arrow.int32(), true))),
          new Field('words', arrow.list(new Field('item', arrow.utf8(), true))),
          new Field('at', arrow.timestamp(TimeUnit.MICROSECOND)),
          new Field('big', arrow.uint64()),
          new Field('took', arrow.duration(TimeUnit.MILLISECOND)),
          new Field('blobs', arrow.list(new Field('item', arrow.binary(), true))),
        ]);
        const rows = 1_200;
        const ids = Array.from({ length: rows }, (_, i) => i);
        const batch = new RecordBatch(schema, [
          arrow.vectorFromArray(ids, arrow.int32()),
          arrow.vectorFromArray(
            ids.map((i) => (i === 0 ? 12345n : BigInt(i))),
            schema.fields[1]!.type,
          ),
          arrow.vectorFromArray(
            ids.map((i) => (i === 0 ? [1, null, 3] : [])),
            schema.fields[2]!.type,
          ),
          arrow.vectorFromArray(
            ids.map((i) => (i === 0 ? ['a,b', 'q"uote', 'back\\slash', null, 'NULL'] : null)),
            schema.fields[3]!.type,
          ),
          arrow.vectorFromArray(
            ids.map((i) => (i === 0 ? -1n : 0n)),
            schema.fields[4]!.type,
          ),
          arrow.vectorFromArray(
            ids.map((i) => (i === 0 ? 2n ** 64n - 1n : 1n)),
            schema.fields[5]!.type,
          ),
          arrow.vectorFromArray(
            ids.map((i) => (i === 0 ? 1_500n : 0n)),
            schema.fields[6]!.type,
          ),
          arrow.vectorFromArray(
            ids.map((i) => (i === 0 ? [new Uint8Array([0x00, 0xab, 0xff]), null] : [])),
            schema.fields[7]!.type,
          ),
        ]);
        t.equal(await insertTable(db, ['fino_sql_test', 'facts'], batch), rows);
        const text = await db
          .prepare(
            'SELECT price::text AS price, nums::text AS nums, words::text AS words, at::text AS at, big::text AS big, took::text AS took, blobs::text AS blobs FROM fino_sql_test.facts WHERE id = 0',
          )
          .get();
        t.deepEqual(text, {
          price: '123.45',
          nums: '{1,NULL,3}',
          words: '{"a,b","q\\"uote","back\\\\slash",NULL,"NULL"}',
          at: '1969-12-31 23:59:59.999999',
          big: '18446744073709551615',
          took: '00:00:01.5',
          blobs: '{"\\\\x00abff",NULL}',
        });
        const back = await queryTable(
          db,
          'SELECT price, big, at FROM fino_sql_test.facts WHERE id = 0',
        );
        assertKind(t, back.schema.fields[0]!.type, arrow.decimal(10, 2));
        t.equal(back.getChild('price')!.get(0), 12345n);
        t.equal(back.getChild('big')!.get(0), 2n ** 64n - 1n);
        t.equal(back.getChild('at')!.get(0), -1n);
      } finally {
        await db.exec('DROP SCHEMA IF EXISTS fino_sql_test CASCADE');
      }
    },
  );

  it('joins a caller transaction on PostgreSQL', options, async (t) => {
    await using db = await Database.open(POSTGRES_URL!);
    await assertJoinsCallerTransaction(t, db, 'joined', 'CREATE TEMP TABLE');
  });
  it('reads oid, BC dates, and duplicate names; rejects infinity clearly', options, async (t) => {
    await using db = await Database.open(POSTGRES_URL!);
    const table = await queryTable(
      db,
      "SELECT 'pg_class'::regclass::oid AS o, '0044-03-15 BC'::date AS d, '0044-03-15 12:00:00 BC'::timestamp AS ts, 1 AS n, 2 AS n",
    );
    t.equal(table.getChild('o')!.get(0), 1259);
    const days = table.getChild('d')!.get(0) as number;
    t.equal(new Date(days * 86_400_000).getUTCFullYear(), -43);
    t.equal(table.getChild('ts')!.get(0), BigInt(days) * 86_400_000_000n + 43_200_000_000n);
    t.equal(table.batches[0]!.columnAt(4)!.get(0), 2);
    await t.rejects(
      () => queryTable(db, "SELECT 'infinity'::timestamptz AS t"),
      /column "t" row 0: "infinity" .*no Arrow timestamp value/,
    );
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
