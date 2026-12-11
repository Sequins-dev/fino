/**
 * fino:database/migrate — reversible database migrations.
 *
 * This module applies ordered `up` migrations, rolls back explicit `down`
 * migrations, and records migration history through the generic
 * `fino:database` connection interface, so the same migration set runs against
 * SQLite and Postgres alike. SQL directive parsing and callable SQL function
 * generation live in `fino:database/sql`; this module uses that engine for
 * `.sql` migration files and re-exports it for compatibility.
 *
 * Migrations are ordered by lexicographic `id`, so the usual convention is a
 * sortable prefix such as `001_create_users` or an ISO timestamp. History is
 * append-only: every `up` and `down` run inserts a row into the history table
 * (`fino_migrations` unless `tableName` is provided), and the set of currently
 * active migrations is derived by replaying that log. Each migration's `up`
 * SQL is checksummed with SHA-256; if an already-applied migration's text
 * changes, planning fails with a `MigrationError` before any later migration
 * runs.
 *
 * Upgrading from releases that spliced SQL module placeholders into the text:
 * a fragment's bound values are checksummed with that old inline rendering
 * (`String(value)`, quotes and backslashes backslash-escaped), so checksums
 * recorded by those releases still match. A directive migration that wrapped
 * a placeholder in quotes (`'{{ x }}'`) no longer parses; removing the quotes
 * changes its text and so its checksum, and planning then reports drift.
 * Recover by pinning the recorded checksum on that migration —
 * `migrations.map((m) => (m.id === '003_x' ? { ...m, checksum: recorded } : m))`
 * — or by updating its row in the history table.
 *
 * By default each migration executes inside `db.transaction()`, so a failing
 * statement leaves behind neither partial schema changes nor a history row.
 * Pass `transaction: false` for statements that cannot run inside a
 * transaction (for example `CREATE INDEX CONCURRENTLY` on Postgres).
 *
 * Construct a `Migrator` once when running multiple operations (`applied()`,
 * `plan()`, `up()`, `down()`) against the same connection, migration set, and
 * options, or use the top-level convenience wrappers (`getAppliedMigrations()`,
 * `planMigrations()`, `migrate()`, `rollback()`).
 *
 * ```ts no_run
 * import { Database } from 'fino:database';
 * import { Migrator, loadMigrations } from 'fino:database/migrate';
 *
 * await using db = await Database.open('./app.db');
 * const migrations = await loadMigrations('./migrations/*.sql');
 * const migrator = new Migrator(db, migrations);
 * await migrator.up();     // apply everything not yet applied
 * await migrator.down();   // undo the most recent migration
 * ```
 */
import { encodeHex } from 'fino:bytes';
import {
  PostgresDatabase,
  sql,
  sqlite,
  type DatabaseConnection,
  type DatabaseStatement,
  type SqlInput,
} from 'fino:database';
import { getDatabaseDialect } from 'internal:database/dialect';
import { Fragment } from 'internal:database/fragment';
import { hasMultipleStatements } from 'internal:database/lexer';
import { DiskFileSystem } from 'fino:file';
import { basename } from 'fino:file/path';
import { cwd } from 'fino:process';
import type { FileSystem } from 'internal:file/provider';
import { digest } from 'internal:openssl';
import { compileSqlModule, parseSqlModule, MigrationParseError } from 'fino:database/sql';

export {
  MigrationParseError,
  compileSqlModule,
  escapeSqlLiteral,
  parseSqlModule,
  toSqlModuleSource,
} from 'fino:database/sql';
export type {
  ParseSqlModuleOptions,
  SqlFunctionIR,
  SqlModuleIR,
  SqlParamIR,
} from 'fino:database/sql';

const enc = new TextEncoder();

/**
 * Error thrown for migration planning, checksum, history, and execution
 * failures.
 *
 * Raised for duplicate migration ids, checksum drift in an already-applied
 * migration, invalid history table names, rollbacks of migrations that are
 * missing from the provided set or define no `down` body, and migration
 * modules that do not export `up`. Database errors raised while executing
 * migration SQL propagate as-is and are not wrapped.
 *
 * ```ts no_run
 * import { MigrationError, migrate } from 'fino:database/migrate';
 *
 * try {
 *   await migrate(db, migrations);
 * } catch (err) {
 *   if (err instanceof MigrationError) console.error('migration rejected:', err.message);
 *   else throw err;
 * }
 * ```
 */
export class MigrationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MigrationError';
  }
}

/**
 * A reversible database migration.
 *
 * Migrations are identified and ordered by `id`, so ids should sort in the
 * order migrations must run. `up` and `down` may be SQL strings or `SqlFragment`s, arrays of
 * statements, or functions that return SQL (see `MigrationBody`). `down` is
 * required only when a rollback includes the migration.
 *
 * ```ts no_run
 * import { defineMigration } from 'fino:database/migrate';
 *
 * const createUsers = defineMigration({
 *   id: '001_create_users',
 *   up: 'CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL)',
 *   down: 'DROP TABLE users'
 * });
 * ```
 */
export interface Migration {
  /**
   * Unique identifier; migrations run in lexicographic `id` order.
   */
  id: string;
  /**
   * Human-readable name recorded in history. Defaults to the portion of `id`
   * after the first underscore (`001_create_users` → `create_users`).
   */
  name?: string;
  /**
   * SQL applied when the migration runs forward.
   */
  up: MigrationBody;
  /**
   * SQL that reverts `up`. Required only when a rollback reaches this
   * migration.
   */
  down?: MigrationBody;
  /**
   * Explicit checksum recorded in history and compared on later runs. When
   * omitted, the SHA-256 hex digest of the resolved `up` SQL is used —
   * resolving a function body invokes it, so functional migrations with side
   * effects should set this explicitly.
   */
  checksum?: string;
}

/**
 * Function context passed to executable migration bodies.
 *
 * When `up` or `down` is a function, it receives this context: the live
 * connection, the migration's own definition, and the `sql` template tag from
 * `fino:database` for building portable fragments.
 *
 * ```ts no_run
 * import { defineMigration } from 'fino:database/migrate';
 *
 * const seedAdmin = defineMigration({
 *   id: '002_seed_admin',
 *   checksum: 'seed-admin-v1',
 *   up: async ({ db }) => {
 *     await db.prepare('INSERT INTO users VALUES (?, ?)').run('1', 'admin');
 *   },
 *   down: `DELETE FROM users WHERE id = '1'`
 * });
 * ```
 */
export interface MigrationContext {
  /**
   * The connection the migration is executing against.
   */
  db: DatabaseConnection;
  /**
   * The migration definition being executed.
   */
  migration: Migration;
  /**
   * The `sql` template tag from `fino:database`.
   */
  sql: typeof sql;
}

/**
 * SQL body accepted by migration execution.
 *
 * A body is a single SQL string or `SqlFragment`, an array of statements
 * executed in order (one `db.exec()` per entry; blank entries are skipped),
 * or a function receiving a `MigrationContext`. Functions may return SQL to
 * execute, or perform their work directly through `ctx.db` and return
 * nothing. A fragment with bound values runs as a single prepared statement
 * and must contain exactly one statement (a `MigrationError` is thrown
 * otherwise); value-free fragments run through `db.exec()` like strings;
 * directive `.sql` migrations produce fragments through
 * `fino:database/sql`.
 *
 * When the migration has no explicit `checksum`, its `up` body is resolved to
 * text for checksumming — which invokes function bodies — so functions should
 * either be pure SQL generators or be paired with an explicit `checksum`.
 */
export type MigrationBody =
  | SqlInput
  | SqlInput[]
  | ((
      ctx: MigrationContext,
    ) => void | SqlInput | SqlInput[] | Promise<void | SqlInput | SqlInput[]>);

/**
 * One row of migration history.
 *
 * The history table is append-only: applying a migration inserts an `'up'` row
 * and rolling it back inserts a `'down'` row. Functions such as
 * `getAppliedMigrations()` collapse this log into the set of currently active
 * migrations.
 *
 * ```ts no_run
 * import { getAppliedMigrations } from 'fino:database/migrate';
 *
 * for (const record of await getAppliedMigrations(db)) {
 *   console.log(record.id, new Date(record.appliedAt), `${record.durationMs}ms`);
 * }
 * ```
 */
export interface MigrationRecord {
  /**
   * Id of the migration this row records.
   */
  id: string;
  /**
   * Migration name at the time it was recorded.
   */
  name: string;
  /**
   * Checksum of the migration's `up` SQL when it was applied. Rollback rows
   * repeat the checksum of the run they revert.
   */
  checksum: string;
  /**
   * Whether this row records an apply (`'up'`) or a rollback (`'down'`).
   */
  direction: 'up' | 'down';
  /**
   * Completion time in milliseconds since the Unix epoch.
   */
  appliedAt: number;
  /**
   * Execution time in milliseconds.
   */
  durationMs: number;
}

/**
 * Planned migration state returned by `planMigrations()`.
 *
 * ```ts no_run
 * import { loadMigrations, planMigrations } from 'fino:database/migrate';
 *
 * const plan = await planMigrations(db, await loadMigrations('./migrations/*.sql'));
 * console.log(`${plan.applied.length} applied, ${plan.pending.length} pending`);
 * ```
 */
export interface MigrationPlan {
  /**
   * Currently active migrations, one record per applied migration.
   */
  applied: MigrationRecord[];
  /**
   * Migrations not yet applied, in the order `migrate()` would run them.
   */
  pending: Migration[];
}

/**
 * Options for `loadMigrations()`.
 *
 * ```ts no_run
 * import { loadMigrations } from 'fino:database/migrate';
 *
 * const migrations = await loadMigrations('*.sql', { cwd: '/srv/app/migrations' });
 * ```
 */
export interface LoadMigrationsOptions {
  /**
   * Base directory for glob patterns and relative paths.
   */
  cwd?: string;
  /**
   * Filesystem used to expand globs and read `.sql` files; defaults to a
   * `DiskFileSystem`. TypeScript migration modules are loaded with `import()`
   * regardless of this option.
   */
  fs?: FileSystem;
}

/**
 * Options shared by migration planning and execution.
 *
 * ```ts no_run
 * import { migrate } from 'fino:database/migrate';
 *
 * await migrate(db, migrations, { tableName: 'schema_history', transaction: false });
 * ```
 */
export interface MigrateOptions {
  /**
   * History table name; defaults to `fino_migrations`. Must be a plain SQL
   * identifier (`[A-Za-z_][A-Za-z0-9_]*`) or a `MigrationError` is thrown.
   */
  tableName?: string;
  /**
   * Whether each migration runs inside `db.transaction()`. Defaults to `true`;
   * set to `false` for statements that cannot run in a transaction, at the
   * cost of atomicity when a statement fails.
   */
  transaction?: boolean;
}

/**
 * Options for rollback execution.
 *
 * ```ts no_run
 * import { rollback } from 'fino:database/migrate';
 *
 * await rollback(db, migrations, { steps: 2 });
 * ```
 */
export interface RollbackOptions extends MigrateOptions {
  /**
   * How many active migrations to revert, newest first. Defaults to `1`.
   */
  steps?: number;
}

/**
 * Return `migration` unchanged while preserving the public `Migration` type.
 *
 * An identity helper for writing migrations inline or as TypeScript modules:
 * it adds type checking and editor completion without altering the value.
 *
 * ```ts no_run
 * import { defineMigration } from 'fino:database/migrate';
 *
 * export default defineMigration({
 *   id: '003_add_email',
 *   up: 'ALTER TABLE users ADD COLUMN email TEXT',
 *   down: 'ALTER TABLE users DROP COLUMN email'
 * });
 * ```
 */
export function defineMigration(migration: Migration): Migration {
  return migration;
}

function migrationName(id: string): string {
  return id.includes('_') ? id.slice(id.indexOf('_') + 1) : id;
}

function validateTableName(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))
    throw new MigrationError(`Invalid migration table name: ${name}`);
  return name;
}

async function resolveBody(body: MigrationBody, ctx: MigrationContext): Promise<SqlInput[]> {
  const value = typeof body === 'function' ? await body(ctx) : body;
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

// Before SQL modules bound their placeholders, each value was spliced into
// the text as String(value) with quotes and backslashes backslash-escaped.
// Checksums keep that rendering so migrations recorded by earlier releases
// do not report drift.
function legacyLiteral(value: unknown): string {
  const text = String(value);
  return typeof value === 'string' ? text.replace(/['\\]/g, (ch) => '\\' + ch) : text;
}

function checksumText(statement: SqlInput): string {
  if (typeof statement === 'string') return statement;
  if (!Fragment.is(statement))
    throw new MigrationError('Migration statements must be SQL strings or sql fragments');
  let text = '';
  for (const part of Fragment.parts(statement))
    text += typeof part === 'string' ? part : legacyLiteral(statement.values[part]);
  return text;
}

async function checksumFor(
  body: MigrationBody,
  migration: Migration,
  db: DatabaseConnection,
): Promise<string> {
  if (migration.checksum) return migration.checksum;
  const sqlText = (await resolveBody(body, { db, migration, sql })).map(checksumText).join('\n');
  return encodeHex(digest('sha-256', enc.encode(sqlText)));
}

async function withStatement<T>(
  db: DatabaseConnection,
  query: SqlInput,
  fn: (stmt: DatabaseStatement) => Promise<T>,
): Promise<T> {
  const stmt = db.prepare(query);
  try {
    return await fn(stmt);
  } finally {
    stmt.finalize();
  }
}

async function ensureHistory(db: DatabaseConnection, tableName: string): Promise<void> {
  const dialect = getDatabaseDialect(db.driver);
  const seqColumn =
    dialect.driver === 'postgres'
      ? 'seq BIGSERIAL PRIMARY KEY'
      : 'seq INTEGER PRIMARY KEY AUTOINCREMENT';
  await db.exec(`CREATE TABLE IF NOT EXISTS ${tableName} (
    ${seqColumn},
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    checksum TEXT NOT NULL,
    direction TEXT NOT NULL,
    applied_at ${dialect.bigint} NOT NULL,
    duration_ms INTEGER NOT NULL
  )`);
}

function isMissingSeqColumnError(err: unknown): boolean {
  return /no such column:\s*seq\b|column\s+"?seq"?\s+does not exist/i.test(String(err));
}

async function readHistory(db: DatabaseConnection, tableName: string): Promise<MigrationRecord[]> {
  const baseSelect = `SELECT id, name, checksum, direction, applied_at, duration_ms FROM ${tableName}`;
  let rows: Record<string, unknown>[];
  try {
    rows = await withStatement(db, `${baseSelect} ORDER BY applied_at ASC, seq ASC`, (stmt) =>
      stmt.all(),
    );
  } catch (err) {
    if (isMissingSeqColumnError(err)) {
      // Legacy history tables created before the monotonic `seq` column fall back
      // to SQLite's rowid (or applied_at on Postgres) without requiring DDL on reads.
      const fallbackOrder =
        getDatabaseDialect(db.driver).driver === 'sqlite'
          ? 'ORDER BY applied_at ASC, rowid ASC'
          : 'ORDER BY applied_at ASC';
      rows = await withStatement(db, `${baseSelect} ${fallbackOrder}`, (stmt) => stmt.all());
    } else if (/no such table|does not exist|undefined_table/i.test(String(err))) {
      return [];
    } else {
      throw err;
    }
  }
  return rows.map((row: Record<string, unknown>) => ({
    id: String(row.id),
    name: String(row.name),
    checksum: String(row.checksum),
    direction: row.direction === 'down' ? 'down' : 'up',
    appliedAt: Number(row.applied_at),
    durationMs: Number(row.duration_ms),
  }));
}

function activeRecords(records: MigrationRecord[]): MigrationRecord[] {
  const active = new Map<string, MigrationRecord>();
  for (const record of records) {
    if (record.direction === 'down') active.delete(record.id);
    else active.set(record.id, record);
  }
  return [...active.values()];
}

function sortedUnique(migrations: Migration[]): Migration[] {
  const seen = new Set<string>();
  for (const migration of migrations) {
    if (seen.has(migration.id)) throw new MigrationError(`Duplicate migration id: ${migration.id}`);
    seen.add(migration.id);
  }
  return [...migrations].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Stateful migration runner bound to a connection, migration list, and options.
 *
 * Validates `options.tableName` once at construction (throwing `MigrationError`
 * immediately for invalid identifiers) and reuses the configured connection,
 * migration set, history table, and transaction policy across `applied()`,
 * `plan()`, `up()`, and `down()`. The top-level `getAppliedMigrations()`,
 * `planMigrations()`, `migrate()`, and `rollback()` functions are thin
 * wrappers over this class.
 *
 * ```ts no_run
 * import { Database } from 'fino:database';
 * import { Migrator, defineMigration } from 'fino:database/migrate';
 *
 * await using db = await Database.open(':memory:');
 * const migrator = new Migrator(db, [
 *   defineMigration({
 *     id: '001_create_users',
 *     up: 'CREATE TABLE users (id TEXT PRIMARY KEY)',
 *     down: 'DROP TABLE users',
 *   }),
 * ]);
 * const plan = await migrator.plan();
 * if (plan.pending.length > 0) await migrator.up();
 * ```
 */
export class Migrator {
  /** Connection used for history queries and migration statements. @internal */
  #db: DatabaseConnection;
  /** Defensive copy of the migration definitions managed by this runner. @internal */
  #migrations: Migration[];
  /** Validated SQL identifier of the append-only history table. @internal */
  #tableName: string;
  /** Whether each migration runs inside `db.transaction()`. @internal */
  #transaction: boolean;

  /**
   * Create a migrator bound to `db`, `migrations`, and `options`.
   *
   * `options.tableName` defaults to `'fino_migrations'` and is validated
   * immediately; invalid SQL identifiers throw `MigrationError`.
   * `options.transaction` defaults to `true`.
   *
   * ```ts no_run
   * import { Migrator } from 'fino:database/migrate';
   *
   * const migrator = new Migrator(db, migrations, { tableName: 'schema_history' });
   * ```
   */
  constructor(db: DatabaseConnection, migrations: Migration[] = [], options: MigrateOptions = {}) {
    this.#db = db;
    this.#migrations = [...migrations];
    this.#tableName = validateTableName(options.tableName ?? 'fino_migrations');
    this.#transaction = options.transaction !== false;
  }

  /**
   * Validated history table name used by this migrator.
   *
   * ```ts no_run
   * const migrator = new Migrator(db, migrations);
   * migrator.tableName; // 'fino_migrations'
   * ```
   */
  get tableName(): string {
    return this.#tableName;
  }

  /**
   * Whether each migration executes inside `db.transaction()`.
   *
   * ```ts no_run
   * const migrator = new Migrator(db, migrations, { transaction: false });
   * migrator.transaction; // false
   * ```
   */
  get transaction(): boolean {
    return this.#transaction;
  }

  /**
   * Read currently active migrations from the history table.
   *
   * Replays the append-only history log so rolled-back migrations are excluded.
   * A missing history table returns an empty array.
   *
   * ```ts no_run
   * const active = await migrator.applied();
   * ```
   */
  async applied(): Promise<MigrationRecord[]> {
    return activeRecords(await readHistory(this.#db, this.#tableName));
  }

  /**
   * Compare configured migrations against database history without executing
   * any SQL.
   *
   * De-duplicates and sorts migrations by `id`, throwing `MigrationError` on
   * duplicate ids or checksum drift in any already-applied migration.
   *
   * ```ts no_run
   * const { applied, pending } = await migrator.plan();
   * ```
   */
  async plan(): Promise<MigrationPlan> {
    const applied = await this.applied();
    const appliedById = new Map(applied.map((record) => [record.id, record]));
    const pending: Migration[] = [];
    for (const migration of sortedUnique(this.#migrations)) {
      const active = appliedById.get(migration.id);
      if (!active) {
        pending.push(migration);
        continue;
      }
      const nextChecksum = await checksumFor(migration.up, migration, this.#db);
      if (active.checksum !== nextChecksum)
        throw new MigrationError(`Migration checksum changed for ${migration.id}`);
    }
    return { applied, pending };
  }

  /**
   * Apply all pending `up` migrations in lexicographic `id` order.
   *
   * Creates the history table if needed, verifies checksums via `plan()` before
   * running anything, and wraps each migration in `db.transaction()` unless
   * `transaction: false` was configured. Returns records for migrations applied
   * during this call.
   *
   * ```ts no_run
   * const applied = await migrator.up();
   * ```
   */
  async up(): Promise<MigrationRecord[]> {
    await ensureHistory(this.#db, this.#tableName);
    const plan = await this.plan();
    const applied: MigrationRecord[] = [];
    for (const migration of plan.pending) {
      const started = Date.now();
      const checksum = await checksumFor(migration.up, migration, this.#db);
      const task = async () => {
        await runStatements(
          this.#db,
          await resolveBody(migration.up, { db: this.#db, migration, sql }),
        );
        applied.push(await record(this.#db, this.#tableName, migration, checksum, 'up', started));
      };
      if (!this.#transaction) await task();
      else await this.#db.transaction(task);
    }
    return applied;
  }

  /**
   * Roll back up to `steps` active migrations, newest first (descending `id`).
   *
   * `steps` defaults to `1`. Every reverted migration must exist in the
   * migrator's migration list and define a `down` body, otherwise a
   * `MigrationError` is thrown. Returns records for the reverted migrations.
   *
   * ```ts no_run
   * await migrator.down();   // revert the latest migration
   * await migrator.down(2);  // revert the next two
   * ```
   */
  async down(steps = 1): Promise<MigrationRecord[]> {
    await ensureHistory(this.#db, this.#tableName);
    const active = (await this.applied()).sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
    const byId = new Map(
      sortedUnique(this.#migrations).map((migration) => [migration.id, migration]),
    );
    const rolledBack: MigrationRecord[] = [];
    for (const activeRecord of active.slice(0, steps)) {
      const migration = byId.get(activeRecord.id);
      if (!migration)
        throw new MigrationError(`No migration definition found for rollback: ${activeRecord.id}`);
      if (!migration.down)
        throw new MigrationError(`Migration ${activeRecord.id} does not define down SQL`);
      const started = Date.now();
      const task = async () => {
        await runStatements(
          this.#db,
          await resolveBody(migration.down!, { db: this.#db, migration, sql }),
        );
        rolledBack.push(
          await record(
            this.#db,
            this.#tableName,
            migration,
            activeRecord.checksum,
            'down',
            started,
          ),
        );
      };
      if (!this.#transaction) await task();
      else await this.#db.transaction(task);
    }
    return rolledBack;
  }
}

/**
 * Read currently applied migrations from the history table.
 *
 * Delegates to `new Migrator(db, [], options).applied()`. Replays the
 * append-only history log, so migrations that were later rolled back do not
 * appear. A missing history table is treated as an empty migration history,
 * making this safe to call against a fresh database.
 *
 * ```ts no_run
 * import { getAppliedMigrations } from 'fino:database/migrate';
 *
 * const applied = await getAppliedMigrations(db);
 * console.log(applied.map((record) => record.id));
 * ```
 */
export async function getAppliedMigrations(
  db: DatabaseConnection,
  options: MigrateOptions = {},
): Promise<MigrationRecord[]> {
  return new Migrator(db, [], options).applied();
}

/**
 * Compare migrations with database history and return applied and pending sets.
 *
 * Delegates to `new Migrator(db, migrations, options).plan()`. Migrations are
 * de-duplicated and sorted by `id` before comparison; duplicate ids throw a
 * `MigrationError`. For each migration that is already active, the current
 * checksum of its `up` body is compared against the recorded one, and a
 * mismatch throws a `MigrationError` naming the drifted migration.
 *
 * This is a dry run: nothing is executed and no history is written, so it
 * suits a `migrate --dry-run` style status command.
 *
 * ```ts no_run
 * import { loadMigrations, planMigrations } from 'fino:database/migrate';
 *
 * const plan = await planMigrations(db, await loadMigrations('./migrations/*.sql'));
 * for (const migration of plan.pending) console.log('would apply', migration.id);
 * ```
 */
export async function planMigrations(
  db: DatabaseConnection,
  migrations: Migration[],
  options: MigrateOptions = {},
): Promise<MigrationPlan> {
  return new Migrator(db, migrations, options).plan();
}

async function runStatements(db: DatabaseConnection, statements: SqlInput[]): Promise<void> {
  for (const statement of statements) await runStatement(db, statement);
}

// Engine connections (PostgresDatabase, sqlite.Database) take only SQL text,
// so fragments are rendered for them; any other DatabaseConnection receives
// the fragment itself so it is never re-run through string placeholder
// rewriting (which would treat a jsonb `?` or `:name` as a parameter).
function isEngineConnection(db: DatabaseConnection): boolean {
  return db instanceof PostgresDatabase || db instanceof sqlite.Database;
}

async function runStatement(db: DatabaseConnection, statement: SqlInput): Promise<void> {
  if (typeof statement === 'string') {
    if (statement.trim()) await db.exec(statement);
    return;
  }
  if (!Fragment.is(statement))
    throw new MigrationError('Migration statements must be SQL strings or sql fragments');
  const dialect = getDatabaseDialect(db.driver).driver;
  const text = statement.text(dialect);
  if (statement.values.length === 0) {
    if (text.trim()) await db.exec(text);
    return;
  }
  // A prepared statement compiles only the first statement, so the rest of a
  // multi-statement fragment would be dropped silently.
  if (hasMultipleStatements(text, dialect))
    throw new MigrationError(
      'A migration fragment with bound values must contain exactly one statement; split it into an array of fragments',
    );
  if (isEngineConnection(db)) {
    await withStatement(db, text, (stmt) => stmt.run(...statement.values));
  } else {
    await withStatement(db, statement, (stmt) => stmt.run());
  }
}

async function record(
  db: DatabaseConnection,
  tableName: string,
  migration: Migration,
  checksum: string,
  direction: 'up' | 'down',
  started: number,
): Promise<MigrationRecord> {
  const appliedAt = Date.now();
  const durationMs = Math.max(0, appliedAt - started);
  await withStatement(
    db,
    `INSERT INTO ${tableName}(id, name, checksum, direction, applied_at, duration_ms) VALUES (?, ?, ?, ?, ?, ?)`,
    (stmt) =>
      stmt.run(
        migration.id,
        migration.name ?? migrationName(migration.id),
        checksum,
        direction,
        appliedAt,
        durationMs,
      ),
  );
  return {
    id: migration.id,
    name: migration.name ?? migrationName(migration.id),
    checksum,
    direction,
    appliedAt,
    durationMs,
  };
}

/**
 * Apply all pending `up` migrations.
 *
 * Creates the history table if needed, plans against current history — which
 * rejects checksum drift before anything runs — then applies pending
 * migrations in `id` order. Each migration executes inside `db.transaction()`
 * unless `transaction` is `false`, so a failing statement rolls back both the
 * migration's changes and its history row. Already-applied migrations are
 * skipped, making repeated calls idempotent.
 *
 * Returns records for the migrations applied by this call; an up-to-date
 * database yields an empty array.
 *
 * ```ts no_run
 * import { Database } from 'fino:database';
 * import { loadMigrations, migrate } from 'fino:database/migrate';
 *
 * await using db = await Database.open(process.env.DATABASE_URL ?? ':memory:');
 * const applied = await migrate(db, await loadMigrations('./migrations/*.sql'));
 * for (const record of applied) console.log(`applied ${record.id} in ${record.durationMs}ms`);
 * ```
 */
export async function migrate(
  db: DatabaseConnection,
  migrations: Migration[],
  options: MigrateOptions = {},
): Promise<MigrationRecord[]> {
  return new Migrator(db, migrations, options).up();
}

/**
 * Roll back applied migrations by executing their `down` bodies.
 *
 * Delegates to `new Migrator(db, migrations, options).down(options.steps)`.
 * Active migrations are reverted newest first (descending `id`); `steps`
 * controls how many and defaults to `1`. Every reverted migration must be
 * present in `migrations` and define `down`, otherwise a `MigrationError` is
 * thrown. Each rollback runs inside `db.transaction()` unless `transaction` is
 * `false`, and appends a `'down'` history row rather than deleting the
 * original record. Returns records for the reverted migrations.
 *
 * ```ts no_run
 * import { loadMigrations, rollback } from 'fino:database/migrate';
 *
 * const migrations = await loadMigrations('./migrations/*.sql');
 * await rollback(db, migrations);               // undo the most recent migration
 * await rollback(db, migrations, { steps: 2 }); // undo the next two
 * ```
 */
export async function rollback(
  db: DatabaseConnection,
  migrations: Migration[],
  options: RollbackOptions = {},
): Promise<MigrationRecord[]> {
  return new Migrator(db, migrations, options).down(options.steps);
}

function migrationFromSql(id: string, text: string, source: string): Migration {
  const ir = parseSqlModule(text, { source });
  if (ir.functions.length === 0) return defineMigration({ id, name: migrationName(id), up: text });
  const functions = compileSqlModule(ir);
  const up = functions.up;
  if (!up) throw new MigrationParseError('directive migration must export up()', source, 1);
  return defineMigration({
    id,
    name: migrationName(id),
    up: () => up(),
    ...(functions.down ? { down: () => functions.down() } : {}),
  });
}

/** File URL for a migration path; relative paths are anchored at the working directory. */
function migrationUrl(path: string): string {
  return `file://${path.startsWith('/') ? path : `${cwd()}/${path}`}`;
}

function idFromPath(path: string): string {
  return basename(path).replace(/\.sql(?:\.ts)?$|\.ts$/i, '');
}

/**
 * Load migrations from SQL files, TypeScript migration modules, or globs.
 *
 * Each pattern is either a literal path or a glob (any of `*`, `?`, `{`, `[`
 * triggers glob expansion through the filesystem's `glob()`); `cwd` anchors
 * both forms. Matched paths are sorted, and each migration's `id` is derived
 * from the file basename with `.sql`, `.ts`, or `.sql.ts` stripped, so
 * filenames like `001_create_users.sql` produce ordered ids.
 *
 * `.sql` files may be plain SQL — the whole file becomes the `up` body — or
 * directive SQL (see `fino:database/sql`) with an exported `up()` function and
 * optional `down()`. Other files are imported as modules and must export `up`;
 * exported `down`, `id`, and `name` are used when present. Throws a
 * `MigrationError` for modules without a usable `up` export or for duplicate
 * ids, and a `MigrationParseError` for directive SQL that does not export
 * `up()`.
 *
 * ```ts no_run
 * import { loadMigrations, migrate } from 'fino:database/migrate';
 *
 * // migrations/001_users.sql:
 * //   -- function up()
 * //   CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL);
 * //
 * //   -- function down()
 * //   DROP TABLE users;
 * const migrations = await loadMigrations('./migrations/*.sql');
 * await migrate(db, migrations);
 * ```
 */
export async function loadMigrations(
  pattern: string | string[],
  options: LoadMigrationsOptions = {},
): Promise<Migration[]> {
  const fs = options.fs ?? new DiskFileSystem();
  const patterns = Array.isArray(pattern) ? pattern : [pattern];
  const paths: string[] = [];
  for (const pat of patterns) {
    if (/[*?{[]/.test(pat)) {
      for await (const entry of (fs as DiskFileSystem).glob(pat, {
        cwd: options.cwd,
        onlyFiles: true,
      }))
        paths.push(entry.path.toString());
    } else {
      paths.push(options.cwd ? `${options.cwd}/${pat}` : pat);
    }
  }
  const migrations: Migration[] = [];
  const textDecoder = new TextDecoder();
  for (const path of paths.sort()) {
    if (/\.sql$/i.test(path)) {
      migrations.push(
        migrationFromSql(idFromPath(path), textDecoder.decode(await fs.readFile(path)), path),
      );
    } else {
      // A migration is always a file. Never hand a caller-named specifier to
      // import(): this builtin's authority would load modules the caller's
      // own import rules deny.
      const mod = (await import(migrationUrl(path))) as Record<string, unknown>;
      const id = typeof mod.id === 'string' ? mod.id : idFromPath(path);
      if (typeof mod.up !== 'function' && typeof mod.up !== 'string' && !Array.isArray(mod.up))
        throw new MigrationError(`Migration module ${path} must export up`);
      migrations.push(
        defineMigration({
          id,
          name: typeof mod.name === 'string' ? mod.name : migrationName(id),
          up: mod.up as MigrationBody,
          ...(mod.down !== undefined ? { down: mod.down as MigrationBody } : {}),
        }),
      );
    }
  }
  return sortedUnique(migrations);
}
