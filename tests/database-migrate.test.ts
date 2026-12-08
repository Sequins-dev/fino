import { describe, it } from 'fino:test/test';
import { Database, sqliteAvailable } from 'fino:database/sqlite';
import { DiskFileSystem } from 'fino:file';
import {
  MigrationError,
  MigrationParseError,
  defineMigration,
  loadMigrations,
  migrate,
  rollback,
} from 'fino:database/migrate';
import {
  compileSqlModule,
  escapeSqlLiteral,
  parseSqlModule,
  toSqlModuleSource,
} from 'fino:database/sql';
import { Database as GenericDatabase, sql, type SqlFragment } from 'fino:database';

if (!sqliteAvailable) {
  if (process.env['FINO_REQUIRE_SQLITE'] === '1') {
    throw new Error('libsqlite3 not found and FINO_REQUIRE_SQLITE=1');
  }
  console.log('SKIP: libsqlite3 not found');
  process.exit(0);
}

const fs = new DiskFileSystem();
const textEncoder = new TextEncoder();

function writeText(path: string, text: string): Promise<void> {
  return fs.writeFile(path, textEncoder.encode(text));
}

function tmpName(name: string): string {
  return `/tmp/fino-migrate-${name}-${Math.floor(Math.random() * 1e9)}`;
}

async function mkdirp(path: string): Promise<void> {
  const parts = path.split('/').filter(Boolean);
  let cur = '';
  for (const part of parts) {
    cur += '/' + part;
    try {
      await fs.mkdir(cur);
    } catch {}
  }
}

describe('fino:database/migrate — SQL module parsing', () => {
  it('preserves type imports and complex TypeScript signatures', (t) => {
    const ir = parseSqlModule(`-- import type { User, AccountId } from './types.ts'

-- function findUser(input: User, accountId: AccountId): string
-- Find a user by nested fields.
SELECT * FROM users
WHERE id = {{ input.id }}
  AND account_id = {{ accountId }}
`);
    t.deepEqual(ir.imports, [`import type { User, AccountId } from './types.ts';`]);
    t.equal(ir.functions[0]!.name, 'findUser');
    t.equal(ir.functions[0]!.params[0]!.type, 'User');
    t.equal(ir.functions[0]!.params[1]!.type, 'AccountId');
    t.equal(ir.functions[0]!.returnType, 'string');
    t.deepEqual(ir.functions[0]!.description, ['Find a user by nested fields.']);
  });

  it('binds structural placeholders and splices raw trusted fragments', (t) => {
    const mod = compileSqlModule(
      parseSqlModule(`-- function byUser(input: { id: string; status: string; order: string })
SELECT * FROM users
WHERE id = {{ input.id }}
  AND status = {{ input.status }}
ORDER BY {{! input.order }}
`),
    );
    const query = mod.byUser!({ id: "O'Brien", status: 'active', order: 'created_at DESC' });
    t.equal(query.kind, 'sql');
    t.equal(
      query.text('sqlite'),
      'SELECT * FROM users\nWHERE id = ?\n  AND status = ?\nORDER BY created_at DESC',
    );
    t.equal(
      query.text('postgres'),
      'SELECT * FROM users\nWHERE id = $1\n  AND status = $2\nORDER BY created_at DESC',
    );
    t.deepEqual(query.values, ["O'Brien", 'active']);
  });

  it('composes sibling functions and fragment values with renumbered parameters', (t) => {
    const mod = compileSqlModule(
      parseSqlModule(`-- function cols()
id, name
-- function q(a: number, where: unknown, opts: Record<string, string>)
SELECT {{! cols }} FROM t WHERE a = {{ a }} AND {{ where }} AND k = {{ opts['k'] }}
`),
    );
    const query = mod.q!(1, sql`b = ${2} AND c = ${3}`, { k: 'v' });
    t.equal(
      query.text('postgres'),
      'SELECT id, name FROM t WHERE a = $1 AND b = $2 AND c = $3 AND k = $4',
    );
    t.deepEqual(query.values, [1, 2, 3, 'v']);
    t.throws(() => mod.q!(1, 'x', {}), /opts\['k'\]/);
  });

  it('rejects bound placeholders inside quoted strings or comments', (t) => {
    t.throws(
      () =>
        parseSqlModule("-- function q(id)\nSELECT *\nFROM t WHERE id = '{{ id }}'", {
          source: 'q.sql',
        }),
      (err) =>
        err instanceof MigrationParseError &&
        err.lineNum === 3 &&
        /quoted string/.test(err.message),
    );
    t.throws(
      () => parseSqlModule('-- function q(id)\nSELECT 1 /* {{ id }} */'),
      MigrationParseError,
    );
    t.throws(
      () =>
        compileSqlModule({
          imports: [],
          source: 'manual',
          functions: [
            { name: 'q', params: [], returnType: 'SqlFragment', description: [], sql: "'{{ x }}'" },
          ],
        }),
      /quoted string/,
    );
    const raw = compileSqlModule(parseSqlModule("-- function q(p)\nSELECT 'pre-{{! p }}'"));
    t.equal(raw.q!('x').text('sqlite'), "SELECT 'pre-x'", 'raw splices stay allowed in strings');
  });

  it('rewrites positional markers only outside strings and comments', (t) => {
    const ir = parseSqlModule(
      '-- function q(a, b)\nSELECT ?, \'what?\', "c?" -- why?\nFROM t WHERE x = ? /* ? */',
    );
    t.equal(
      ir.functions[0]!.sql,
      'SELECT {{ a }}, \'what?\', "c?" -- why?\nFROM t WHERE x = {{ b }} /* ? */',
    );
  });

  it('escapes SQL literals by doubling quotes in every dialect', async (t) => {
    t.equal(escapeSqlLiteral("O'Brien"), "O''Brien");
    t.equal(escapeSqlLiteral("O'Brien", 'postgres'), "O''Brien");
    t.equal(escapeSqlLiteral("a\\' OR 1=1 --"), "a\\'' OR 1=1 --");
    t.equal(escapeSqlLiteral(42), 42);
    await using db = await Database.open(':memory:');
    const attack = "x\\' OR 1=1 --";
    const row = await db.prepare(`SELECT '${escapeSqlLiteral(attack)}' AS v`).get();
    t.equal(row!.v, attack, 'escaped literal round-trips verbatim in SQLite');
  });

  it('throws on missing structural fields', (t) => {
    const mod = compileSqlModule(
      parseSqlModule('-- function q(input: { id: string })\nSELECT {{ input.id }}'),
    );
    t.throws(() => mod.q!({}), /input\.id/);
  });

  it('generates a module source with type imports and up/down exports', (t) => {
    const source = toSqlModuleSource(
      parseSqlModule(`-- import type { User } from './types.ts'
-- function up(input: User)
CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL);

-- function down()
DROP TABLE users;
`),
    );
    t.ok(source.includes(`import type { User } from './types.ts';`), 'type import is preserved');
    t.ok(
      source.includes('export function up(input: User): SqlFragment'),
      'up is exported with its type signature',
    );
    t.ok(source.includes('export function down(): SqlFragment'), 'down is exported');
    t.ok(
      source.includes("import type { SqlFragment } from 'fino:database';"),
      'fragment type import is type-only',
    );
  });

  it('reports TypeScript signature errors as MigrationParseError', (t) => {
    t.throws(
      () => parseSqlModule('-- function bad(input: )\nSELECT 1', { source: 'bad.sql' }),
      (err) => err instanceof MigrationParseError && /bad\.sql:1/.test(String(err)),
    );
  });

  it('imports .sql files as generated SQL modules', async (t) => {
    const dir = tmpName('import');
    await mkdirp(dir);
    await writeText(
      `${dir}/queries.sql`,
      `-- import type { User } from './types.ts'
-- function findUser(input: User)
SELECT * FROM users WHERE id = {{ input.id }}

-- function allUsers()
SELECT * FROM users
`,
    );
    const mod = (await import(`file://${dir}/queries.sql`)) as {
      findUser(input: { id: string }): SqlFragment;
      allUsers(): SqlFragment;
      default: {
        findUser(input: { id: string }): SqlFragment;
        allUsers(): SqlFragment;
      };
    };
    const query = mod.findUser({ id: "O'Brien" });
    t.equal(query.text('sqlite'), 'SELECT * FROM users WHERE id = ?');
    t.equal(query.text('postgres'), 'SELECT * FROM users WHERE id = $1');
    t.deepEqual(query.values, ["O'Brien"]);
    t.equal(mod.default.allUsers().text('sqlite'), 'SELECT * FROM users');
  });

  it('keeps injection attempts in imported .sql modules inert on SQLite', async (t) => {
    const dir = tmpName('inject');
    await mkdirp(dir);
    await writeText(
      `${dir}/users.sql`,
      `-- function byName(name: string)
SELECT id FROM users WHERE name = {{ name }}

-- function byPositional(name: string)
SELECT id FROM users WHERE name = ? AND note <> 'any?'
`,
    );
    const mod = (await import(`file://${dir}/users.sql`)) as {
      byName(name: string): SqlFragment;
      byPositional(name: string): SqlFragment;
    };
    await using db = await GenericDatabase.open(':memory:');
    await db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, note TEXT DEFAULT '')");
    await db.prepare('INSERT INTO users (name) VALUES (?), (?)').run('Ada', "O'Brien");
    for (const attack of ["x' OR 1=1 --", "x\\' OR 1=1 --", "' OR ''='"]) {
      t.deepEqual(await db.prepare(mod.byName(attack)).all(), [], `byName ${attack}`);
      t.deepEqual(await db.prepare(mod.byPositional(attack)).all(), [], `positional ${attack}`);
    }
    const ids = async (query: SqlFragment) =>
      (await db.prepare(query).all()).map((row) => Number(row.id));
    t.deepEqual(await ids(mod.byName("O'Brien")), [2]);
    t.deepEqual(await ids(mod.byPositional('Ada')), [1]);
  });
});

describe('fino:database/migrate — runner', () => {
  it('applies up migrations and rolls back with down migrations', async (t) => {
    await using db = await Database.open(':memory:');
    const applied = await migrate(db, [
      defineMigration({
        id: '001_create_users',
        up: 'CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL)',
        down: 'DROP TABLE users',
      }),
    ]);
    t.equal(applied.length, 1);
    await db.prepare('INSERT INTO users VALUES (?, ?)').run('1', 'Ada');
    await migrate(db, [
      defineMigration({
        id: '001_create_users',
        up: 'CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL)',
        down: 'DROP TABLE users',
      }),
    ]);
    const rows = await db.prepare('SELECT id FROM users').all();
    t.equal(rows.length, 1, 'migrate is idempotent');
    const rolledBack = await rollback(db, [
      defineMigration({
        id: '001_create_users',
        up: 'CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL)',
        down: 'DROP TABLE users',
      }),
    ]);
    t.equal(rolledBack.length, 1);
    await t.rejects(() => db.prepare('SELECT * FROM users').all(), /no such table|prepare/i);
  });

  it('rejects checksum drift before applying later migrations', async (t) => {
    await using db = await Database.open(':memory:');
    await migrate(db, [
      defineMigration({ id: '001_create_users', up: 'CREATE TABLE users (id TEXT)' }),
    ]);
    let checksumError: unknown;
    try {
      await migrate(db, [
        defineMigration({ id: '001_create_users', up: 'CREATE TABLE users (id TEXT, name TEXT)' }),
        defineMigration({ id: '002_never_runs', up: 'CREATE TABLE never_runs (id TEXT)' }),
      ]);
    } catch (err) {
      checksumError = err;
    }
    t.ok(
      checksumError instanceof MigrationError,
      `expected MigrationError, got ${String(checksumError)}`,
    );
    t.ok(/checksum/i.test(String(checksumError)), 'checksum drift is reported');
    await t.rejects(() => db.prepare('SELECT * FROM never_runs').all(), /no such table|prepare/i);
  });

  it('loads directive SQL files and executes exported up/down functions', async (t) => {
    const dir = tmpName('files');
    await mkdirp(dir);
    await writeText(
      `${dir}/001_users.sql`,
      `-- function up()
CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL);

-- function down()
DROP TABLE users;
`,
    );
    const migrations = await loadMigrations(`${dir}/*.sql`);
    t.equal(migrations[0]!.id, '001_users');
    await using db = await Database.open(':memory:');
    await migrate(db, migrations);
    await db.prepare('INSERT INTO users VALUES (?, ?)').run('1', 'Grace');
    const row = await db.prepare('SELECT name FROM users WHERE id = ?').get('1');
    t.equal(row!.name, 'Grace');
    await rollback(db, migrations);
    await t.rejects(() => db.prepare('SELECT * FROM users').all(), /no such table|prepare/i);
  });

  it('runs SqlFragment bodies with bound values on concrete connections', async (t) => {
    await using db = await Database.open(':memory:');
    const attack = "x' OR 1=1 --";
    await migrate(db, [
      defineMigration({ id: '001_t', up: 'CREATE TABLE t (v TEXT)' }),
      defineMigration({
        id: '002_seed',
        up: ({ sql }) => [sql`INSERT INTO t VALUES (${attack})`, sql`INSERT INTO t VALUES ('b')`],
      }),
    ]);
    const rows = await db.prepare('SELECT v FROM t ORDER BY v').all();
    t.deepEqual(
      rows.map((row) => row.v),
      ['b', attack],
    );
  });

  it('keeps checksums of directive migrations equal to their plain SQL text', async (t) => {
    const dir = tmpName('checksum');
    await mkdirp(dir);
    const body = 'CREATE TABLE users (id TEXT PRIMARY KEY);';
    await writeText(`${dir}/001_users.sql`, `-- function up()\n${body}\n`);
    await using db = await GenericDatabase.open(':memory:');
    await migrate(db, [defineMigration({ id: '001_users', up: body })]);
    const applied = await migrate(db, await loadMigrations(`${dir}/*.sql`));
    t.deepEqual(applied, [], 'no checksum drift and nothing re-applied');
  });

  it('rolls back transaction state when a migration fails', async (t) => {
    await using db = await Database.open(':memory:');
    await t.rejects(
      () =>
        migrate(db, [
          defineMigration({
            id: '001_broken',
            up: ['CREATE TABLE broken (id TEXT)', 'INSERT INTO missing_table VALUES (1)'],
            down: 'DROP TABLE broken',
          }),
        ]),
      /missing_table|prepare|no such table/i,
    );
    await t.rejects(() => db.prepare('SELECT * FROM broken').all(), /no such table|prepare/i);
    const rows = await db.prepare('SELECT id FROM fino_migrations').all();
    t.equal(rows.length, 0, 'failed migration is not recorded');
  });

  it('requires down SQL for rollback', async (t) => {
    await using db = await Database.open(':memory:');
    const migrations = [
      defineMigration({ id: '001_create_users', up: 'CREATE TABLE users (id TEXT)' }),
    ];
    await migrate(db, migrations);
    await t.rejects(
      () => rollback(db, migrations),
      (err) => err instanceof MigrationError && /down/i.test(String(err)),
    );
  });
});
