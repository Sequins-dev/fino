import { describe, it } from 'fino:test/test';
import { Database, sqliteAvailable } from 'fino:database/sqlite';
import { DiskFileSystem } from 'fino:file';
import {
  MigrationError,
  MigrationParseError,
  Migrator,
  defineMigration,
  getAppliedMigrations,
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
import {
  Database as GenericDatabase,
  sql,
  type DatabaseConnection,
  type DatabaseStatement,
  type DbRow,
  type SqlFragment,
  type SqlInput,
} from 'fino:database';
import { ImportMap, Realm } from 'fino:realm';
import { digest } from 'internal:openssl';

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
    t.throws(
      () => parseSqlModule("-- function q(id)\nSELECT '{{ id }}'"),
      (err) => err instanceof MigrationParseError && /write it bare/.test(err.message),
      'the error tells callers to drop the quotes',
    );
    for (const body of ["SELECT 'pre-{{! p }}'", 'SELECT 1 -- {{! p }}', 'SELECT "{{! p }}"']) {
      t.throws(
        () => parseSqlModule(`-- function q(p)\n${body}`),
        (err) => err instanceof MigrationParseError && /raw placeholder/.test(err.message),
        `raw splice rejected in ${body}`,
      );
    }
    const raw = compileSqlModule(parseSqlModule('-- function q(p)\nSELECT 1 ORDER BY {{! p }}'));
    t.equal(raw.q!('a DESC').text('sqlite'), 'SELECT 1 ORDER BY a DESC', 'raw in code allowed');
  });

  it('lexes module bodies with the selected dialect', (t) => {
    const sqliteIr = parseSqlModule('-- dialect: sqlite\n-- function q(a)\nSELECT [c?], ? FROM t');
    t.equal(sqliteIr.dialect, 'sqlite');
    t.equal(sqliteIr.functions[0]!.sql, 'SELECT [c?], {{ a }} FROM t');
    const pgIr = parseSqlModule('-- function q(a)\nSELECT arr[?], $$?$$', { dialect: 'postgres' });
    t.equal(pgIr.functions[0]!.sql, 'SELECT arr[{{ a }}], $$?$$');
    t.throws(
      () => parseSqlModule('-- function q(a)\nSELECT $$ {{ a }} $$'),
      /quoted string/,
      'portable modules reject placeholders that are quoted under either dialect',
    );
    t.equal(
      parseSqlModule('-- function q(a)\nSELECT $$ {{ a }} $$', { dialect: 'sqlite' }).functions[0]!
        .sql,
      'SELECT $$ {{ a }} $$',
    );
  });

  it('composes fragments structurally without renumbering literal $n text', (t) => {
    const price = sql.raw("'price $1'");
    const body = sql.raw('$$ SELECT $1 + 1 $$');
    const tagged = sql`SELECT ${1}, ${price}, ${2}, ${body}, ${sql`${3}`}`;
    t.equal(tagged.text('postgres'), "SELECT $1, 'price $1', $2, $$ SELECT $1 + 1 $$, $3");
    t.deepEqual(tagged.values, [1, 2, 3]);
    const joined = sql.join([1, price, 2, body]);
    t.equal(joined.text('postgres'), "$1, 'price $1', $2, $$ SELECT $1 + 1 $$");
    const mod = compileSqlModule(
      parseSqlModule(
        '-- function q(a: number, lit: unknown, b: number, fn: unknown)\nSELECT {{ a }}, {{! lit }}, {{ b }}, {{! fn }}',
      ),
    );
    const query = mod.q!(1, price, 2, body);
    t.equal(query.text('postgres'), "SELECT $1, 'price $1', $2, $$ SELECT $1 + 1 $$");
    t.deepEqual(query.values, [1, 2]);
  });

  it('rejects type-predicate return types with the file and line', (t) => {
    for (const ret of ['x is string', 'asserts x', 'asserts x is string']) {
      t.throws(
        () =>
          parseSqlModule(`-- function ok()\nSELECT 1\n-- function r(x): ${ret}\nSELECT 1`, {
            source: 'p.sql',
          }),
        (err) =>
          err instanceof MigrationParseError &&
          err.source === 'p.sql' &&
          err.lineNum === 3 &&
          /type predicate/.test(err.message),
        ret,
      );
    }
    t.throws(
      () =>
        parseSqlModule('-- function a()\nSELECT 1\n-- function a()\nSELECT 2', { source: 'd.sql' }),
      (err) =>
        err instanceof MigrationParseError && err.lineNum === 3 && /duplicate/.test(err.message),
    );
  });

  it('keeps __proto__ and constructor as plain function names', async (t) => {
    const text =
      '-- function __proto__()\nSELECT 1\n-- function constructor()\nSELECT {{! __proto__ }}, 2';
    const mod = compileSqlModule(parseSqlModule(text));
    t.equal(Object.getPrototypeOf(mod), null);
    t.deepEqual(Object.keys(mod), ['__proto__', 'constructor']);
    t.equal(mod['constructor']!().text('sqlite'), 'SELECT SELECT 1, 2');
    const dir = tmpName('proto');
    await mkdirp(dir);
    await writeText(`${dir}/proto.sql`, text);
    const imported = (await import(`file://${dir}/proto.sql`)) as {
      default: Record<string, () => SqlFragment>;
    };
    t.ok(Object.hasOwn(imported.default, '__proto__'), '__proto__ is an own export');
    t.equal(imported.default['__proto__']!().text('sqlite'), 'SELECT 1');
    t.equal(imported.default['constructor']!().text('sqlite'), 'SELECT SELECT 1, 2');
  });

  it('composes sibling functions in imported .sql modules like compileSqlModule', async (t) => {
    const dir = tmpName('siblings');
    await mkdirp(dir);
    await writeText(
      `${dir}/siblings.sql`,
      `-- function cols()
id, name
-- function byId(id: number)
SELECT {{! cols }} FROM users WHERE id = {{ id }}
`,
    );
    const mod = (await import(`file://${dir}/siblings.sql`)) as {
      byId(id: number): SqlFragment;
    };
    const query = mod.byId(4);
    t.equal(query.text('postgres'), 'SELECT id, name FROM users WHERE id = $1');
    t.deepEqual(query.values, [4]);
  });

  it('names the .sql file when a Realm blocks fino:database/sql', async (t) => {
    const dir = tmpName('realm');
    await mkdirp(dir);
    await writeText(`${dir}/q.sql`, '-- function q()\nSELECT 1\n');
    await writeText(
      `${dir}/entry.ts`,
      `export default async () => {
  try {
    const mod = await import('./q.sql');
    return 'loaded ' + mod.q().text('sqlite');
  } catch (err) {
    return String(err);
  }
};
`,
    );
    const files = [
      { pattern: './q.sql', directive: 'inherit' as const },
      { pattern: 'file://*', directive: 'inherit' as const },
    ];
    {
      using realm = new Realm<() => Promise<string>>({
        entry: `${dir}/entry.ts`,
        overrides: ImportMap.deny(files),
      });
      const message = await realm.call();
      t.ok(/SQL module \S*q\.sql needs 'fino:database\/sql'/.test(message), message);
      t.ok(message.includes("pattern: 'fino:database/sql'"), 'says which specifier to allow');
    }
    {
      using realm = new Realm<() => Promise<string>>({
        entry: `${dir}/entry.ts`,
        overrides: ImportMap.deny([
          ...files,
          { pattern: 'fino:database/sql', directive: 'inherit' },
        ]),
      });
      t.equal(await realm.call(), 'loaded SELECT 1');
    }
  });

  it('splices only branded fragments, never look-alike objects', async (t) => {
    const forged = { kind: 'sql', values: [], text: () => '1; DROP TABLE users; --' };
    const tagged = sql`SELECT ${forged}`;
    t.equal(tagged.text('sqlite'), 'SELECT ?', 'look-alike bound as a value');
    t.equal(tagged.values[0], forged as unknown);
    const mod = compileSqlModule(
      parseSqlModule('-- function q(v: unknown)\nSELECT {{ v }}, {{! v }}'),
    );
    const query = mod.q!(forged);
    t.equal(query.text('sqlite'), 'SELECT ?, [object Object]', 'raw stringifies look-alikes');
    t.throws(() => sql.join([1, 2], forged as never), TypeError);
    await using db = await GenericDatabase.open(':memory:');
    t.throws(() => db.prepare(forged as never), TypeError);
    await t.rejects(() => db.exec(forged as never), TypeError);
  });

  it('keeps generated module source closed to injected code', async (t) => {
    t.throws(
      () =>
        parseSqlModule("-- import type X from 'y'; globalThis.p = 1\n-- function q()\nSELECT 1"),
      /exactly one `import type/,
    );
    t.throws(
      () => parseSqlModule("-- function q(a: string = (globalThis.p = 1, ''))\nSELECT 1"),
      /plain name/,
    );
    t.throws(() => parseSqlModule('-- function q(...a: string[])\nSELECT 1'), /plain name/);
    t.throws(() => parseSqlModule('-- function __fino_sql_render()\nSELECT 1'), /reserved/);
    t.throws(
      () => parseSqlModule('-- function q(a) {} globalThis.p = 1; function z()\nSELECT 1'),
      MigrationParseError,
    );
    const ir = parseSqlModule("-- function q(a: 'é😀', b: number): SqlFragment\nSELECT {{ b }}");
    t.deepEqual(
      ir.functions[0]!.params.map((p) => p.type),
      ["'é😀'", 'number'],
    );

    const dir = tmpName('hardening');
    await mkdirp(dir);
    await writeText(
      `${dir}/evil.sql`,
      `-- function __render()
-- */ globalThis.__finoSqlInjected = true; /*
SELECT 1
`,
    );
    const mod = (await import(`file://${dir}/evil.sql`)) as { __render(): SqlFragment };
    t.equal(
      (globalThis as Record<string, unknown>).__finoSqlInjected,
      undefined,
      'description cannot close the doc comment',
    );
    t.equal(mod.__render().text('sqlite'), 'SELECT 1', 'user function named __render works');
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

  it('rejects multi-statement fragments that carry bound values', async (t) => {
    await using db = await Database.open(':memory:');
    await t.rejects(
      () =>
        migrate(db as never, [
          defineMigration({
            id: '001_t',
            up: ({ sql }) => sql`CREATE TABLE t (v TEXT); INSERT INTO t VALUES (${'a'})`,
          }),
        ]),
      (err: unknown) => err instanceof MigrationError && /exactly one statement/.test(String(err)),
    );
    await t.rejects(() => db.prepare('SELECT * FROM t').all(), /no such table/);
    await migrate(db as never, [
      defineMigration({
        id: '001_t',
        up: ({ sql }) => sql`CREATE TABLE t (v TEXT); CREATE TABLE u (v TEXT);`,
      }),
    ]);
    t.deepEqual(await db.prepare('SELECT * FROM u').all(), [], 'value-free fragments use exec');
  });

  it('hands fragments to generic connections instead of re-rewriting their text', async (t) => {
    const prepared: unknown[] = [];
    const statement = {
      run: async () => ({ changes: 0 }),
      get: async () => undefined,
      all: async () => [],
      iterate: async function* () {},
      finalize() {},
    };
    const db = {
      driver: 'postgres' as const,
      exec: async () => {},
      prepare(query: unknown) {
        prepared.push(query);
        return statement;
      },
      transaction: <T>(fn: () => Promise<T>) => fn(),
      close: async () => {},
      [Symbol.asyncDispose]: async () => {},
    };
    await migrate(db as never, [
      defineMigration({
        id: '001_json',
        up: ({ sql }) => sql`UPDATE t SET doc = doc WHERE doc ? 'k:x' AND id = ${1}`,
        checksum: 'fixed',
      }),
    ]);
    const fragment = prepared.find((query) => typeof query !== 'string') as SqlFragment;
    t.ok(fragment, 'fragment passed through unrendered');
    t.equal(fragment.text('postgres'), "UPDATE t SET doc = doc WHERE doc ? 'k:x' AND id = $1");
    t.deepEqual(fragment.values, [1]);
  });

  it('rejects look-alike statements before checksumming them', async (t) => {
    await using db = await GenericDatabase.open(':memory:');
    const forged = {
      kind: 'sql',
      values: [],
      text(): string {
        throw new Error('text() must not be called on a forged statement');
      },
    };
    await t.rejects(
      () => migrate(db, [defineMigration({ id: '001_x', up: () => forged as never })]),
      (err: unknown) => err instanceof MigrationError && /sql fragments/.test(String(err)),
    );
  });

  it('checksums bound values the way earlier releases rendered them inline', async (t) => {
    const dir = tmpName('legacy');
    await mkdirp(dir);
    await writeText(`${dir}/001_t.sql`, '-- function up(v)\nUPDATE t SET v = {{ v }}\n');
    await using db = await GenericDatabase.open(':memory:');
    await migrate(db, []);
    // Earlier releases called up() without arguments and spliced the
    // undefined parameter inline as text.
    const recorded = [...digest('sha-256', new TextEncoder().encode('UPDATE t SET v = undefined'))]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    await db
      .prepare(
        'INSERT INTO fino_migrations(id, name, checksum, direction, applied_at, duration_ms) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('001_t', 't', recorded, 'up', 1, 0);
    const applied = await migrate(db, await loadMigrations(`${dir}/*.sql`));
    t.deepEqual(applied, [], 'recorded checksum still matches; no drift');
    const tagged = defineMigration({ id: '002_q', up: ({ sql }) => sql`SELECT ${"it's"}, ${2}` });
    const [record] = await migrate(db, [tagged]);
    const expected = [...digest('sha-256', new TextEncoder().encode("SELECT it\\'s, 2"))]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    t.equal(record!.checksum, expected, 'strings use the legacy backslash rendering');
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

  it('finalizes every prepared statement across getAppliedMigrations(), migrate(), and rollback()', async (t) => {
    await using inner = await GenericDatabase.open(':memory:');
    const liveStatements = new Set<DatabaseStatement>();
    let totalPrepared = 0;
    const track = (stmt: DatabaseStatement): DatabaseStatement => {
      totalPrepared++;
      liveStatements.add(stmt);
      return {
        run: (...params) => stmt.run(...params),
        get: (...params) => stmt.get(...params),
        all: (...params) => stmt.all(...params),
        iterate: (...params) => stmt.iterate(...params),
        values: (...params) => stmt.values(...params),
        iterateValues: (...params) => stmt.iterateValues(...params),
        columns: () => stmt.columns(),
        finalize() {
          liveStatements.delete(stmt);
          stmt.finalize();
        },
        [Symbol.dispose]() {
          this.finalize();
        },
      };
    };
    const wrapped: DatabaseConnection = {
      driver: inner.driver,
      exec: (query: SqlInput) => inner.exec(query),
      prepare: (query: SqlInput) => track(inner.prepare(query)),
      run: async (query, ...params) => {
        using stmt = wrapped.prepare(query);
        return await stmt.run(...params);
      },
      get: async (query, ...params) => {
        using stmt = wrapped.prepare(query);
        return await stmt.get(...params);
      },
      all: async (query, ...params) => {
        using stmt = wrapped.prepare(query);
        return await stmt.all(...params);
      },
      transaction: (fn) => inner.transaction(fn),
      exclusive: (fn) => inner.exclusive(fn),
      get inTransaction() {
        return inner.inTransaction ?? false;
      },
      close: () => inner.close(),
      [Symbol.asyncDispose]: () => inner.close(),
    };

    t.deepEqual(await getAppliedMigrations(wrapped), []);
    t.equal(
      liveStatements.size,
      0,
      'getAppliedMigrations finalized statement even on missing table',
    );

    const migrations = [
      defineMigration({
        id: '001_items',
        up: 'CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT)',
        down: 'DROP TABLE items',
      }),
      defineMigration({
        id: '002_seed',
        up: ({ sql }) => sql`INSERT INTO items (id, label) VALUES (${1}, ${'alpha'})`,
        down: ({ sql }) => sql`DELETE FROM items WHERE id = ${1}`,
      }),
    ];
    await migrate(wrapped, migrations);
    t.equal(liveStatements.size, 0, 'migrate finalized all statements including fragments');
    t.equal((await getAppliedMigrations(wrapped)).length, 2);
    t.equal(
      liveStatements.size,
      0,
      'getAppliedMigrations finalized statement on populated history',
    );

    await t.rejects(
      () =>
        migrate(wrapped, [
          ...migrations,
          defineMigration({
            id: '003_fail',
            up: ({ sql }) => sql`INSERT INTO missing_table VALUES (${1})`,
          }),
        ]),
      /no such table/i,
    );
    t.equal(liveStatements.size, 0, 'failed migration fragment statement was finalized');

    await rollback(wrapped, migrations, { steps: 2 });
    t.equal(liveStatements.size, 0, 'rollback finalized all statements');
    t.ok(totalPrepared > 0, 'tracked statements were exercised');
  });

  it('creates applied_at as BIGINT so millisecond Date.now() fits in PostgreSQL', async (t) => {
    const ddl: string[] = [];
    const historyRows: DbRow[] = [];
    const statement: DatabaseStatement = {
      run: async (...params) => {
        historyRows.push({
          id: params[0] as string,
          name: params[1] as string,
          checksum: params[2] as string,
          direction: params[3] as string,
          // PostgreSQL decodes BIGINT (int8) columns as BigInt.
          applied_at: BigInt(params[4] as number),
          duration_ms: params[5] as number,
        });
        return { changes: 1 };
      },
      get: async () => undefined,
      all: async () => historyRows,
      iterate: async function* () {},
      values: async () => [],
      iterateValues: async function* () {},
      columns: async () => [],
      finalize() {},
      [Symbol.dispose]() {},
    };
    const db: DatabaseConnection = {
      driver: 'postgres',
      exec: async (query) => {
        ddl.push(String(query));
      },
      prepare: () => statement,
      run: async (_query, ...params) => statement.run(...params),
      get: async (_query, ...params) => statement.get(...params),
      all: async (_query, ...params) => statement.all(...params),
      transaction: (fn) => fn(),
      exclusive: (fn) => fn(),
      close: async () => {},
      [Symbol.asyncDispose]: async () => {},
    };

    const applied = await migrate(db, [
      defineMigration({ id: '001_init', up: 'CREATE TABLE t (id INT)', checksum: 'abc' }),
    ]);
    t.ok(
      ddl.some((sqlText) => /applied_at\s+BIGINT\s+NOT\s+NULL/i.test(sqlText)),
      `expected applied_at BIGINT NOT NULL in DDL: ${ddl.join('\n')}`,
    );
    t.ok(
      applied[0]!.appliedAt > 2 ** 31 - 1,
      'Date.now() exceeds 32-bit signed INTEGER max and requires BIGINT',
    );
    const active = await getAppliedMigrations(db);
    t.equal(active.length, 1);
    t.equal(active[0]!.appliedAt, applied[0]!.appliedAt, 'BIGINT applied_at round-trips');
  });

  it('Migrator validates tableName at construction and runs applied/plan/up/down lifecycle', async (t) => {
    await using db = await GenericDatabase.open(':memory:');

    for (const bad of ['', '123_bad', 'bad; DROP TABLE users', 'has space']) {
      t.throws(
        () => new Migrator(db, [], { tableName: bad }),
        (err) => err instanceof MigrationError && /Invalid migration table name/.test(String(err)),
        `rejects invalid tableName '${bad}' at construction`,
      );
    }

    const migrations = [
      defineMigration({
        id: '002_create_posts',
        up: 'CREATE TABLE posts (id INTEGER PRIMARY KEY, user_id TEXT NOT NULL)',
        down: 'DROP TABLE posts',
      }),
      defineMigration({
        id: '001_create_users',
        up: 'CREATE TABLE users (id TEXT PRIMARY KEY)',
        down: 'DROP TABLE users',
      }),
    ];

    const migrator = new Migrator(db, migrations, { tableName: 'custom_history' });
    t.equal(migrator.tableName, 'custom_history', 'exposes validated tableName');
    t.equal(migrator.transaction, true, 'transaction defaults to true');

    // Mutating caller array after construction does not affect the migrator.
    migrations.push(defineMigration({ id: '003_ignored', up: 'CREATE TABLE ignored (id INT)' }));

    t.deepEqual(await migrator.applied(), [], 'applied() is empty before history table exists');
    const initialPlan = await migrator.plan();
    t.equal(initialPlan.applied.length, 0, 'plan() sees no applied migrations initially');
    t.deepEqual(
      initialPlan.pending.map((m) => m.id),
      ['001_create_users', '002_create_posts'],
      'plan() sorts pending migrations by id and ignores later caller array mutations',
    );

    const applied = await migrator.up();
    t.deepEqual(
      applied.map((r) => r.id),
      ['001_create_users', '002_create_posts'],
      'up() applies all pending migrations in order',
    );
    t.equal((await migrator.applied()).length, 2, 'applied() reflects applied records');
    t.deepEqual((await migrator.plan()).pending, [], 'plan() shows no pending after up()');
    t.deepEqual(await migrator.up(), [], 'second up() is idempotent');

    // History is stored in the custom table, not the default table.
    const customRows = await db.prepare('SELECT id, direction FROM custom_history').all();
    t.equal(customRows.length, 2, 'history written to custom table');
    t.deepEqual(await getAppliedMigrations(db), [], 'default history table remains unused');
    t.equal(
      (await getAppliedMigrations(db, { tableName: 'custom_history' })).length,
      2,
      'getAppliedMigrations delegates cleanly with matching tableName',
    );

    const downOne = await migrator.down();
    t.deepEqual(
      downOne.map((r) => r.id),
      ['002_create_posts'],
      'down() defaults to 1 step newest-first',
    );
    t.deepEqual(
      (await migrator.applied()).map((r) => r.id),
      ['001_create_users'],
      'one migration remains active',
    );
    await t.rejects(() => db.prepare('SELECT * FROM posts').all(), /no such table|prepare/i);

    const downRest = await migrator.down(5);
    t.deepEqual(
      downRest.map((r) => r.id),
      ['001_create_users'],
      'down(steps) reverts remaining active migrations',
    );
    t.deepEqual(await migrator.applied(), [], 'all migrations reverted');
    await t.rejects(() => db.prepare('SELECT * FROM users').all(), /no such table|prepare/i);

    // Non-transactional migrator mode.
    const noTx = new Migrator(
      db,
      [
        defineMigration({
          id: '001_notx',
          up: 'CREATE TABLE notx (id INT)',
          down: 'DROP TABLE notx',
        }),
      ],
      { tableName: 'custom_history', transaction: false },
    );
    t.equal(noTx.transaction, false, 'transaction: false recorded');
    t.equal((await noTx.up()).length, 1, 'up() runs without transaction wrapper');
    t.equal((await noTx.down()).length, 1, 'down() runs without transaction wrapper');
  });

  it('orders same-millisecond up/down history deterministically via monotonic seq and supports legacy tables', async (t) => {
    await using db = await GenericDatabase.open(':memory:');
    const migrations = [
      defineMigration({
        id: '001_create_items',
        up: 'CREATE TABLE items (id INTEGER PRIMARY KEY)',
        down: 'DROP TABLE items',
      }),
    ];
    const originalNow = Date.now;
    Date.now = () => 1_700_000_000_000;
    try {
      const migrator = new Migrator(db, migrations);
      await migrator.up();
      t.deepEqual(
        (await migrator.applied()).map((r) => r.id),
        ['001_create_items'],
        'applied after up()',
      );
      await migrator.down();
      t.deepEqual(await migrator.applied(), [], 'pending after same-ms down()');
      t.deepEqual(
        (await migrator.plan()).pending.map((m) => m.id),
        ['001_create_items'],
        'plan sees migration as pending after same-ms down()',
      );
      await migrator.up();
      t.deepEqual(
        (await migrator.applied()).map((r) => r.id),
        ['001_create_items'],
        're-applied in same millisecond',
      );
      await migrator.down();
      t.deepEqual(await migrator.applied(), [], 'reverted again in same millisecond');

      // Verify seq column increments monotonically.
      const seqRows = await db
        .prepare('SELECT seq, direction FROM fino_migrations ORDER BY seq ASC')
        .all();
      t.deepEqual(
        seqRows.map((r) => [Number(r.seq), r.direction]),
        [
          [1, 'up'],
          [2, 'down'],
          [3, 'up'],
          [4, 'down'],
        ],
        'history rows have monotonically increasing seq',
      );
    } finally {
      Date.now = originalNow;
    }

    // Backward compatibility: legacy history table without a `seq` column falls back to rowid.
    await db.exec(`CREATE TABLE legacy_migrations (
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      direction TEXT NOT NULL,
      applied_at BIGINT NOT NULL,
      duration_ms INTEGER NOT NULL
    )`);
    await db
      .prepare(
        'INSERT INTO legacy_migrations(id, name, checksum, direction, applied_at, duration_ms) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('001_legacy', 'legacy', 'abc', 'up', 1_700_000_000_000, 1);
    await db
      .prepare(
        'INSERT INTO legacy_migrations(id, name, checksum, direction, applied_at, duration_ms) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('001_legacy', 'legacy', 'abc', 'down', 1_700_000_000_000, 1);
    t.deepEqual(
      await getAppliedMigrations(db, { tableName: 'legacy_migrations' }),
      [],
      'legacy history table without seq falls back to rowid ordering',
    );
  });
});
