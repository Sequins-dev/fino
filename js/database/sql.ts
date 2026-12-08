/**
 * fino:database/sql — typed SQL file functions.
 *
 * This module turns directive-style `.sql` files into callable JavaScript
 * functions. It layers OXC-backed TypeScript syntax validation onto the
 * `-- function` directive format and supports structural placeholders such as
 * `{{ user.id }}`.
 *
 * A SQL module is plain SQL annotated with two directives. `-- import type
 * ... from '...'` preserves TypeScript type imports for the generated module,
 * and `-- function name(params): ReturnType` starts a named function whose
 * body is every SQL line up to the next directive. Comment lines between the
 * directive and the first SQL line become the function's description;
 * parameter types default to `string` and the return type to `SqlFragment`.
 * Positional `?` markers outside quoted strings and comments are rewritten
 * to named placeholders in parameter order.
 *
 * Generated functions return a `SqlFragment` (the same structural shape the
 * `sql` tag in `fino:database` produces), never a SQL string: pass it to
 * `db.prepare()` or `db.exec()`. Placeholders come in two forms.
 * `{{ path }}` resolves a dotted or bracketed path (`input.id`, `rows[0]`,
 * `opts['key']`) against the call arguments and binds the value as a
 * statement parameter, so it can never change the SQL text. Write it bare,
 * not inside quotes (`WHERE id = {{ input.id }}`). A value that is a real
 * `SqlFragment` (from the `sql` tag or another SQL module) is spliced with
 * its own bound values; look-alike objects are bound as values. `{{! path }}`
 * is UNSAFE: it splices `String(value)` into the SQL text verbatim and is
 * intended only for trusted, program-controlled fragments such as `ORDER BY`
 * clauses — never user input. Every placeholder, bound or raw, must sit in
 * executable SQL; one inside a quoted string or comment is a parse error.
 * Which spans are strings or comments follows the module dialect: a
 * `-- dialect: sqlite` or `-- dialect: postgres` directive (or the
 * `dialect` parse option) selects one, and without it a placeholder must be
 * outside strings and comments under both dialects' rules.
 *
 * Imported `.sql` modules import `renderSqlModuleParts` from this module at
 * runtime, so a Realm whose import map denies `fino:database/sql` cannot
 * import `.sql` files.
 *
 * The parser validates TypeScript syntax but does not type-check imported
 * declarations. The pipeline has two consumers: `compileSqlModule()` produces
 * live functions at runtime, and `toSqlModuleSource()` emits TypeScript source
 * — the module loader uses the latter so `.sql` files can be imported
 * directly, and `fino:database/migrate` builds its migration engine on the
 * same parser.
 *
 * ```ts no_run
 * import { compileSqlModule, parseSqlModule } from 'fino:database/sql';
 *
 * const queries = compileSqlModule(parseSqlModule(`
 * -- import type { User } from './types.ts'
 *
 * -- function findUser(input: User)
 * -- Find one user by id.
 * SELECT * FROM users WHERE id = {{ input.id }}
 *
 * -- function listUsers(order: string)
 * SELECT * FROM users ORDER BY {{! order }}
 * `));
 *
 * const query = queries.findUser({ id: "O'Brien" });
 * query.text('sqlite');                       // 'SELECT * FROM users WHERE id = ?'
 * query.values;                               // ["O'Brien"] — bound, never spliced
 * queries.listUsers('created_at DESC');       // raw fragment, trusted input only
 * ```
 */
import { parse as parseTypeScript } from 'fino:format/typescript';
import type { SqlFragment } from 'fino:database';
import { sqlRegions } from 'internal:database/lexer';
import { Fragment, FragmentBuilder } from 'internal:database/fragment';

/**
 * Error thrown when a SQL module cannot be parsed.
 *
 * Raised for invalid TypeScript syntax in an import or function directive,
 * malformed parameter names, and placeholder problems such as unbalanced
 * braces or empty `{{ }}` slots. The message is prefixed with
 * `source:lineNum` so parse failures point at the offending line of the
 * original `.sql` text. Also re-exported from `fino:database/migrate`.
 *
 * ```ts no_run
 * import { MigrationParseError, parseSqlModule } from 'fino:database/sql';
 *
 * try {
 *   parseSqlModule('-- function bad(input: )\nSELECT 1', { source: 'bad.sql' });
 * } catch (err) {
 *   if (err instanceof MigrationParseError) {
 *     console.error(err.source, err.lineNum, err.message); // 'bad.sql' 1 'bad.sql:1 ...'
 *   }
 * }
 * ```
 */
export class MigrationParseError extends Error {
  /**
   * Label of the SQL module that failed to parse — the `source` option given
   * to `parseSqlModule()`, or `(unknown)` when none was provided.
   */
  source: string;
  /**
   * One-based line number within the SQL text where parsing failed.
   */
  lineNum: number;
  /**
   * Builds the error, prefixing `message` with the `source:lineNum` location.
   */
  constructor(message: string, source: string, lineNum: number) {
    super(`${source}:${lineNum} ${message}`);
    this.name = 'MigrationParseError';
    this.source = source;
    this.lineNum = lineNum;
  }
}

/**
 * Parameter parsed from a `-- function` directive.
 *
 * One entry per parameter in the signature. A parameter written without a
 * type annotation defaults to `string`.
 *
 * ```ts no_run
 * import { parseSqlModule } from 'fino:database/sql';
 *
 * const ir = parseSqlModule('-- function q(id: number, name)\nSELECT 1');
 * ir.functions[0].params;
 * // [{ name: 'id', type: 'number' }, { name: 'name', type: 'string' }]
 * ```
 */
export interface SqlParamIR {
  /**
   * Parameter name as written in the directive signature.
   */
  name: string;
  /**
   * TypeScript type annotation text, or `string` when the directive omitted
   * one.
   */
  type: string;
}

/**
 * One SQL function parsed from a module.
 *
 * Produced by `parseSqlModule()` for each `-- function` directive and
 * consumed by `compileSqlModule()` and `toSqlModuleSource()`.
 *
 * ```ts no_run
 * import { parseSqlModule } from 'fino:database/sql';
 *
 * const [fn] = parseSqlModule(`-- function findUser(input: { id: string })
 * -- Look up a single user.
 * SELECT * FROM users WHERE id = {{ input.id }}
 * `).functions;
 *
 * fn.name;        // 'findUser'
 * fn.returnType;  // 'SqlFragment'
 * fn.description; // ['Look up a single user.']
 * ```
 */
export interface SqlFunctionIR {
  /**
   * Function name from the directive; becomes the exported/compiled function
   * name.
   */
  name: string;
  /**
   * Parameters in declaration order; positional `?` markers in the body are
   * bound to these by index.
   */
  params: SqlParamIR[];
  /**
   * TypeScript return type annotation, defaulting to `SqlFragment` when the
   * directive has none. It only annotates generated source; every function
   * returns a `SqlFragment` at runtime.
   */
  returnType: string;
  /**
   * SQL body with comment lines removed, positional `?` markers already
   * rewritten to named placeholders, and lines joined with `\n`.
   */
  sql: string;
  /**
   * Comment lines found between the directive and the first SQL line; emitted
   * as a doc comment by `toSqlModuleSource()`.
   */
  description: string[];
}

/**
 * Parsed SQL module with preserved type imports and named functions.
 *
 * The intermediate representation shared by every consumer of the SQL module
 * pipeline: `compileSqlModule()` turns it into live functions,
 * `toSqlModuleSource()` renders it back out as a TypeScript module.
 *
 * ```ts no_run
 * import { parseSqlModule, type SqlModuleIR } from 'fino:database/sql';
 *
 * const ir: SqlModuleIR = parseSqlModule('-- function ping()\nSELECT 1', { source: 'queries.sql' });
 * for (const fn of ir.functions) console.log(fn.name);
 * ```
 */
export interface SqlModuleIR {
  /**
   * Normalized `import type ...;` statements collected from `-- import type`
   * directives, in file order. Each is exactly one type-only import
   * declaration.
   */
  imports: string[];
  /**
   * Parsed functions in the order their directives appear.
   */
  functions: SqlFunctionIR[];
  /**
   * Source label the module was parsed under, carried along so downstream
   * consumers such as `fino:database/migrate` can report errors against the
   * original file.
   */
  source: string;
  /**
   * SQL dialect whose lexical rules decide what counts as a quoted string or
   * comment, from `ParseSqlModuleOptions.dialect` or a `-- dialect: <name>`
   * directive. When absent the module is portable: a placeholder or `?` must
   * be outside strings and comments under both SQLite and Postgres rules.
   */
  dialect?: SqlModuleDialect;
}

/** SQL dialect a module's text is lexed with. */
export type SqlModuleDialect = 'sqlite' | 'postgres';

/**
 * Options for parsing a SQL module.
 *
 * ```ts no_run
 * import { parseSqlModule } from 'fino:database/sql';
 *
 * parseSqlModule('-- function up()\nCREATE TABLE t (id TEXT)', {
 *   source: 'migrations/001-init.sql',
 *   dialect: 'postgres',
 * });
 * ```
 */
export interface ParseSqlModuleOptions {
  /**
   * Label used in `MigrationParseError` messages, typically the file path of
   * the SQL text. Defaults to `(unknown)`.
   */
  source?: string;
  /**
   * Lex SQL bodies with one dialect's rules (for example SQLite `[ident]`
   * quoting or Postgres `$$` bodies). A `-- dialect: <name>` directive in
   * the text takes precedence. Omitted, the module is portable.
   */
  dialect?: SqlModuleDialect;
}

const META_RE = /^\s*--\s*function\s+([A-Za-z_][A-Za-z0-9_]*)(\(.*\)(?::\s*.+?)?)\s*$/;
const IMPORT_RE = /^\s*--\s*(import\s+type\s+.+?)\s*;?\s*$/;
const DIALECT_RE = /^\s*--\s*dialect\s*:?\s*(sqlite|postgres)\s*$/;
const PLACEHOLDER_RE = /\{\{(!?)\s*([^}]+?)\s*\}\}/g;
const DEFAULT_RETURN_TYPE = 'SqlFragment';
const RESERVED_PREFIX = '__fino_';

const BOUND_MISPLACED =
  'placeholder {{ path }} is inside a quoted string or comment; write it bare, as in `WHERE id = {{ input.id }}` — values are bound as parameters, so no quotes are needed';
const RAW_MISPLACED =
  'raw placeholder {{! path }} is inside a quoted string or comment, where its text could break out of the literal; splice raw SQL only in code positions';

function isDirective(line: string): boolean {
  return META_RE.test(line) || IMPORT_RE.test(line) || DIALECT_RE.test(line);
}

// Placeholder paths may contain quotes (`opts['key']`), so they are masked
// out before lexing to keep them from opening a string region.
function maskPlaceholders(sqlText: string): string {
  return sqlText.replace(PLACEHOLDER_RE, (match) => '_'.repeat(match.length));
}

// Predicate for "offset is executable code". A portable module requires code
// under both dialects so it is safe whichever engine runs the fragment.
function codeAt(
  sqlText: string,
  dialect: SqlModuleDialect | undefined,
): (offset: number) => boolean {
  const masked = maskPlaceholders(sqlText);
  const lexes = (dialect ? [dialect] : (['sqlite', 'postgres'] as const)).map((d) =>
    sqlRegions(masked, d),
  );
  return (offset) =>
    lexes.every(
      (regions) =>
        (regions.find((region) => offset >= region.start && offset < region.end)?.kind ??
          'code') === 'code',
    );
}

// First placeholder outside a code region, or null.
function misplacedPlaceholder(
  sqlText: string,
  dialect: SqlModuleDialect | undefined,
): { offset: number; message: string } | null {
  const isCode = codeAt(sqlText, dialect);
  for (const match of sqlText.matchAll(PLACEHOLDER_RE)) {
    if (!isCode(match.index!))
      return { offset: match.index!, message: match[1] === '!' ? RAW_MISPLACED : BOUND_MISPLACED };
  }
  return null;
}

// OXC reports UTF-8 byte offsets. This module loads during loader bootstrap,
// before TextEncoder exists, so byte offsets are mapped to string indices by
// hand.
function byteOffsetIndex(text: string): (byteOffset: number) => number {
  const indices: number[] = [];
  for (let index = 0; index < text.length; index++) {
    const code = text.codePointAt(index)!;
    const width = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    for (let n = 0; n < width; n++) indices.push(index);
    if (code >= 0x10000) index++;
  }
  indices.push(text.length);
  return (byteOffset) => indices[byteOffset] ?? text.length;
}

function parseTs(source: string, filename: string, lineNum: number, original: string): any {
  const parsed = parseTypeScript(source, { filename, sourceType: 'ts' });
  if (!parsed.ok)
    throw new MigrationParseError(
      parsed.errors[0]?.message ?? 'invalid TypeScript syntax',
      original,
      lineNum,
    );
  return parsed.ast;
}

function parseImport(statement: string, source: string, lineNum: number): string {
  const ast = parseTs(statement, `${source}.ts`, lineNum, source);
  const [node] = ast.body;
  if (ast.body.length !== 1 || node.type !== 'ImportDeclaration' || node.importKind !== 'type')
    throw new MigrationParseError(
      'import directive must be exactly one `import type ... from` declaration',
      source,
      lineNum,
    );
  return statement;
}

// The signature is parsed as a real function declaration and only the type
// annotation spans are kept, so defaults, destructuring, or trailing
// statements can never reach generated source.
function parseSignature(
  name: string,
  raw: string,
  source: string,
  lineNum: number,
): { params: SqlParamIR[]; returnType: string } {
  const fail = (message: string): never => {
    throw new MigrationParseError(message, source, lineNum);
  };
  if (name.startsWith(RESERVED_PREFIX))
    fail(`function names starting with ${RESERVED_PREFIX} are reserved`);
  const text = `function ${name}${raw} {}`;
  const ast = parseTs(text, `${source}.ts`, lineNum, source);
  const [fn] = ast.body;
  if (ast.body.length !== 1 || fn.type !== 'FunctionDeclaration' || fn.body.body.length !== 0)
    fail('function directive must contain exactly one signature');
  if (fn.async || fn.generator || fn.typeParameters)
    fail('function directive must be a plain signature');
  const indexOf = byteOffsetIndex(text);
  const span = (node: { start: number; end: number }) =>
    text.slice(indexOf(node.start), indexOf(node.end)).trim();
  const params = fn.params.map((param: any): SqlParamIR => {
    if (param.type !== 'Identifier' || param.optional)
      fail(
        `parameter ${JSON.stringify(span(param))} must be a plain name with an optional type (no defaults, destructuring, rest, or ?)`,
      );
    if (param.name.startsWith(RESERVED_PREFIX))
      fail(`parameter names starting with ${RESERVED_PREFIX} are reserved`);
    return {
      name: param.name,
      type: param.typeAnnotation ? span(param.typeAnnotation.typeAnnotation) : 'string',
    };
  });
  // The return type is emitted in an `as` cast, where predicates are invalid.
  if (fn.returnType?.typeAnnotation.type === 'TSTypePredicate')
    fail('function return type must be a type, not a type predicate');
  const returnType = fn.returnType ? span(fn.returnType.typeAnnotation) : DEFAULT_RETURN_TYPE;
  return { params, returnType };
}

function validateSqlLine(sqlLine: string, source: string, lineNum: number): void {
  const opening = (sqlLine.match(/\{\{/g) ?? []).length;
  const closing = (sqlLine.match(/\}\}/g) ?? []).length;
  if (opening !== closing)
    throw new MigrationParseError('unbalanced placeholder braces', source, lineNum);
  if (/\{\{!?\s*\}\}/.test(sqlLine))
    throw new MigrationParseError('empty placeholder', source, lineNum);
}

function normalizePositional(
  sqlText: string,
  params: SqlParamIR[],
  dialect: SqlModuleDialect | undefined,
): string {
  const isCode = codeAt(sqlText, dialect);
  let index = 0;
  let out = '';
  for (let offset = 0; offset < sqlText.length; offset++) {
    const ch = sqlText[offset]!;
    const param = ch === '?' && isCode(offset) ? params[index++] : undefined;
    out += param ? `{{ ${param.name} }}` : ch;
  }
  return out;
}

/**
 * Parse SQL directives into a typed SQL module IR.
 *
 * The parser accepts `-- import type ...`, `-- dialect: sqlite|postgres`, and
 * `-- function name(...)` directives. TypeScript syntax in imports and
 * signatures is parsed with OXC, while SQL bodies remain plain text except
 * for placeholder validation. Each import directive must be exactly one
 * type-only import declaration. Function parameters must be plain names with
 * optional type annotations — defaults, destructuring, rest, and optional
 * markers are rejected — and names starting with `__fino_` are reserved.
 *
 * A function's body runs from its directive to the next directive or end of
 * input. Comment lines before the first SQL line are captured as the
 * function's description; comment lines and blank lines never become part of
 * the SQL body. Positional `?` markers outside quoted strings, quoted
 * identifiers, comments, and dollar-quoted bodies are rewritten to
 * `{{ param }}` placeholders in declaration order, and any `?` beyond the
 * parameter count is left untouched. Lines outside any directive are
 * ignored, so a plain SQL file with no directives parses to an empty module.
 * Which regions count as strings or comments follows the module dialect (see
 * `SqlModuleIR.dialect`).
 *
 * Throws `MigrationParseError` when a directive fails these checks, a SQL
 * line has unbalanced or empty placeholder braces, or any placeholder —
 * bound or raw — sits inside a quoted string or comment.
 *
 * ```ts no_run
 * import { parseSqlModule } from 'fino:database/sql';
 *
 * const ir = parseSqlModule(`-- import type { User } from './types.ts'
 *
 * -- function findUser(input: User)
 * -- Find a user by id.
 * SELECT * FROM users WHERE id = {{ input.id }}
 *
 * -- function byStatus(status)
 * SELECT * FROM users WHERE status = ? AND note <> 'why?'
 * `, { source: 'queries.sql' });
 *
 * ir.functions[1].sql; // "SELECT * FROM users WHERE status = {{ status }} AND note <> 'why?'"
 * ```
 */
export function parseSqlModule(text: string, options: ParseSqlModuleOptions = {}): SqlModuleIR {
  const source = options.source ?? '(unknown)';
  const lines = text.split('\n');
  const dialectLine = lines.find((line) => DIALECT_RE.test(line));
  const dialect = dialectLine
    ? (DIALECT_RE.exec(dialectLine)![1] as SqlModuleDialect)
    : options.dialect;
  const imports: string[] = [];
  const functions: SqlFunctionIR[] = [];
  let i = 0;
  while (i < lines.length) {
    const importMatch = IMPORT_RE.exec(lines[i]!);
    if (importMatch) {
      imports.push(parseImport(importMatch[1]!.replace(/;$/, '') + ';', source, i + 1));
      i++;
      continue;
    }
    const meta = META_RE.exec(lines[i]!);
    if (!meta) {
      i++;
      continue;
    }
    const name = meta[1]!;
    if (functions.some((fn) => fn.name === name))
      throw new MigrationParseError(`duplicate function: ${name}`, source, i + 1);
    const { params, returnType } = parseSignature(name, meta[2]!, source, i + 1);
    const description: string[] = [];
    const sqlLines: string[] = [];
    const sqlLineNums: number[] = [];
    let seenSql = false;
    i++;
    while (i < lines.length) {
      if (isDirective(lines[i]!)) break;
      if (!seenSql && /^\s*--/.test(lines[i]!)) {
        const comment = lines[i]!.replace(/^\s*--\s?/, '').trim();
        if (comment) description.push(comment);
      } else if (!/^\s*--/.test(lines[i]!) && /\S/.test(lines[i]!)) {
        seenSql = true;
        const sqlLine = lines[i]!.trimEnd();
        validateSqlLine(sqlLine, source, i + 1);
        sqlLines.push(sqlLine);
        sqlLineNums.push(i + 1);
      }
      i++;
    }
    const sql = normalizePositional(sqlLines.join('\n'), params, dialect);
    const misplaced = misplacedPlaceholder(sql, dialect);
    if (misplaced) {
      const line = sqlLineNums[sql.slice(0, misplaced.offset).split('\n').length - 1]!;
      throw new MigrationParseError(misplaced.message, source, line);
    }
    functions.push({ name, params, returnType, description, sql });
  }
  return { imports, functions, source, ...(dialect ? { dialect } : {}) };
}

/**
 * Escape a string for use inside a single-quoted SQL literal.
 *
 * Single quotes are doubled (`'` → `''`), which is the only escape standard
 * SQL, SQLite, and PostgreSQL (with the default
 * `standard_conforming_strings = on`) recognize inside `'...'`. Backslashes
 * are ordinary characters there and are left untouched. The `dialect`
 * argument is accepted for compatibility and does not change the result.
 * Non-string values (numbers, booleans, `null`) pass through unchanged. The
 * caller must still wrap the result in plain single quotes.
 *
 * NOT safe inside Postgres `E'...'` escape strings (or with
 * `standard_conforming_strings = off`), where a backslash escapes the next
 * character: `E'${escapeSqlLiteral("\\' OR 1=1 --")}'` breaks out of the
 * literal. Never use it there.
 *
 * Prefer bound parameters — `{{ path }}` placeholders in SQL modules or the
 * `sql` tag in `fino:database` — over building literals by hand. This helper
 * is for the rare SQL that cannot take parameters, such as DDL defaults.
 *
 * ```ts no_run
 * import { escapeSqlLiteral } from 'fino:database/sql';
 *
 * escapeSqlLiteral("O'Brien");             // "O''Brien"
 * escapeSqlLiteral("x' OR 1=1 --");        // "x'' OR 1=1 --"
 * escapeSqlLiteral(42);                    // 42
 * ```
 */
export function escapeSqlLiteral(
  value: unknown,
  _dialect: 'sqlite' | 'postgres' = 'sqlite',
): unknown {
  if (typeof value !== 'string') return value;
  return value.replaceAll("'", "''");
}

/**
 * One piece of a compiled SQL module function: trusted SQL text, a bound
 * placeholder path (`{ bind }`), or an UNSAFE raw placeholder path
 * (`{ raw }`).
 */
export type SqlTemplatePart = string | { bind: string } | { raw: string };

function templateParts(sqlText: string, dialect: SqlModuleDialect | undefined): SqlTemplatePart[] {
  const misplaced = misplacedPlaceholder(sqlText, dialect);
  if (misplaced) throw new Error(misplaced.message);
  const parts: SqlTemplatePart[] = [];
  let cursor = 0;
  for (const match of sqlText.matchAll(PLACEHOLDER_RE)) {
    if (match.index! > cursor) parts.push(sqlText.slice(cursor, match.index));
    parts.push(match[1] === '!' ? { raw: match[2]! } : { bind: match[2]! });
    cursor = match.index! + match[0].length;
  }
  if (cursor < sqlText.length) parts.push(sqlText.slice(cursor));
  return parts;
}

const PATH_RE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[(?:\d+|'[^']+'|"[^"]+")\])*$/;

function readPath(values: Record<string, unknown>, path: string): unknown {
  if (!PATH_RE.test(path)) throw new Error(`Invalid SQL placeholder path: ${path}`);
  let cur: unknown = values;
  for (const match of path.matchAll(/([A-Za-z_$][\w$]*)|\[(\d+|'[^']+'|"[^"]+")\]/g)) {
    const bracket = match[2];
    const part = match[1] ?? (/^\d+$/.test(bracket!) ? Number(bracket) : bracket!.slice(1, -1));
    if (cur === null || cur === undefined || !(part in Object(cur)))
      throw new Error(`Missing SQL placeholder value: ${path}`);
    cur = (cur as Record<string | number, unknown>)[part];
  }
  return cur;
}

function isTemplatePart(part: unknown): part is SqlTemplatePart {
  if (typeof part === 'string') return true;
  if (typeof part !== 'object' || part === null) return false;
  const keys = Object.keys(part);
  return (
    keys.length === 1 &&
    (keys[0] === 'bind' || keys[0] === 'raw') &&
    typeof (part as Record<string, unknown>)[keys[0]] === 'string'
  );
}

function renderParts(
  parts: readonly SqlTemplatePart[],
  values: Record<string, unknown>,
  siblings: Record<string, () => SqlFragment> | null,
): SqlFragment {
  const builder = new FragmentBuilder();
  for (const part of parts) {
    if (typeof part === 'string') builder.text(part);
    else if ('bind' in part) builder.item(readPath(values, part.bind));
    else {
      const sibling =
        siblings && Object.hasOwn(siblings, part.raw) && !Object.hasOwn(values, part.raw)
          ? siblings[part.raw]
          : undefined;
      const value = sibling ? sibling() : readPath(values, part.raw);
      if (Fragment.is(value)) builder.fragment(value);
      else builder.text(String(value ?? ''));
    }
  }
  return builder.build();
}

/**
 * Render SQL module template parts into a `SqlFragment`.
 *
 * This is the runtime that modules generated by `toSqlModuleSource()` (and so
 * every imported `.sql` file) call; it is public only so generated code can
 * import it. `{ bind }` parts become bound parameters (a `SqlFragment` value
 * is spliced), while string and `{ raw }` parts are inserted into the SQL
 * text verbatim — treat them exactly like `sql.raw()`, never as a place for
 * untrusted input. A `{ raw }` part naming an own key of `siblings` that is
 * not also a key of `values` calls that function with no arguments and
 * splices its fragment. Throws `TypeError` for malformed parts or siblings
 * and `Error` for an invalid or missing placeholder path.
 *
 * ```ts no_run
 * import { renderSqlModuleParts } from 'fino:database/sql';
 *
 * const query = renderSqlModuleParts(['SELECT * FROM t WHERE id = ', { bind: 'id' }], { id: 7 });
 * query.text('postgres'); // 'SELECT * FROM t WHERE id = $1'
 * ```
 */
export function renderSqlModuleParts(
  parts: readonly SqlTemplatePart[],
  values: Record<string, unknown>,
  siblings?: Record<string, () => SqlFragment>,
): SqlFragment {
  if (!Array.isArray(parts) || !parts.every(isTemplatePart))
    throw new TypeError('renderSqlModuleParts expects SQL template parts');
  if (
    siblings !== undefined &&
    (typeof siblings !== 'object' ||
      siblings === null ||
      !Object.values(siblings).every((fn) => typeof fn === 'function'))
  )
    throw new TypeError('renderSqlModuleParts siblings must be an object of functions');
  return renderParts(parts, values, siblings ?? null);
}

/**
 * Compile a parsed SQL module into callable JavaScript functions.
 *
 * Each generated function takes positional arguments matching the directive's
 * parameter list and returns a `SqlFragment` ready for `db.prepare()` or
 * `db.exec()` on any `fino:database` connection. `{{ path }}` placeholders
 * resolve dotted or bracketed paths against those arguments and become bound
 * parameters — the value never enters the SQL text, so it cannot change the
 * statement. A bound value that is a real `SqlFragment` (from the `sql` tag
 * or another SQL module) is spliced inline with its values renumbered; any
 * other object, even one shaped like a fragment, is bound as a value.
 *
 * `{{! path }}` placeholders are UNSAFE raw splices: `String(value)` is
 * inserted into the SQL text verbatim (a real `SqlFragment` value is spliced
 * with its bound values), so they must only receive trusted,
 * program-controlled SQL. They are only allowed in code positions, never in
 * strings or comments. A raw placeholder whose path is a bare name of
 * another function in the same module (and not a parameter) calls that
 * function with no arguments and splices its fragment, which allows shared
 * SQL pieces to be composed.
 *
 * Throws when a placeholder sits inside a quoted string or comment. Calling
 * a function throws if a placeholder path is malformed or if any segment of
 * the path is missing from the arguments. Nullish raw values render as an
 * empty string.
 *
 * ```ts no_run
 * import { compileSqlModule, parseSqlModule } from 'fino:database/sql';
 *
 * const queries = compileSqlModule(parseSqlModule(`-- function userColumns()
 * id, name, status
 *
 * -- function findUser(input: { id: string })
 * SELECT {{! userColumns }} FROM users WHERE id = {{ input.id }}
 * `));
 *
 * const query = queries.findUser({ id: "O'Brien" });
 * query.text('postgres'); // 'SELECT id, name, status FROM users WHERE id = $1'
 * query.values;           // ["O'Brien"]
 * await db.prepare(query).get();
 * ```
 */
export function compileSqlModule(
  ir: SqlModuleIR,
): Record<string, (...args: unknown[]) => SqlFragment> {
  // Null prototype so names such as `__proto__` or `constructor` are plain
  // own keys rather than prototype mutations or inherited lookups.
  const functions: Record<string, (...args: unknown[]) => SqlFragment> = Object.create(null);
  for (const fn of ir.functions) {
    const parts = templateParts(fn.sql, ir.dialect);
    functions[fn.name] = (...args: unknown[]) =>
      renderParts(
        parts,
        Object.fromEntries(fn.params.map((param, index) => [param.name, args[index]])),
        functions,
      );
    Object.defineProperty(functions[fn.name], 'name', { value: fn.name });
  }
  return functions;
}

/**
 * Generate a TypeScript module from parsed SQL functions.
 *
 * Type imports are preserved, named functions are exported with their
 * declared parameter and return types (`SqlFragment` by default), and the
 * default export contains every generated function by name. Function
 * descriptions become doc comments on the exports (with `*\/` escaped). Each
 * function returns a `SqlFragment` whose `{{ path }}` values are bound
 * parameters, exactly like `compileSqlModule()`.
 *
 * The generated module imports `renderSqlModuleParts` from
 * `fino:database/sql` (with top-level `await import()`), so a Realm that
 * imports `.sql` files must allow that specifier; this keeps the fragments
 * it returns branded like `sql` tag fragments. When the Realm blocks it,
 * loading fails with an error naming the `.sql` file and the specifier to
 * allow. Generated identifiers use the reserved `__fino_` prefix. Raw
 * placeholders compose sibling functions exactly as in
 * `compileSqlModule()`.
 *
 * This is how the module loader supports importing `.sql` files directly: the
 * file is parsed, converted with this function, and transpiled like any other
 * TypeScript module.
 *
 * ```ts no_run
 * import { parseSqlModule, toSqlModuleSource } from 'fino:database/sql';
 *
 * const source = toSqlModuleSource(parseSqlModule(`-- import type { User } from './types.ts'
 * -- function up(input: User)
 * CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL);
 *
 * -- function down()
 * DROP TABLE users;
 * `));
 *
 * source.includes('export function up(input: User): SqlFragment'); // true
 * source.includes('const __fino_sql_module = { up, down };');     // true
 * ```
 */
export function toSqlModuleSource(ir: SqlModuleIR): string {
  const out: string[] = [];
  if (!ir.imports.some((statement) => /\bSqlFragment\b/.test(statement)))
    out.push(`import type { SqlFragment } from 'fino:database';`);
  out.push(...ir.imports);
  const missing = `SQL module ${ir.source} needs 'fino:database/sql' at runtime; allow it in this Realm's import map, e.g. { pattern: 'fino:database/sql', directive: 'inherit' }`;
  out.push('');
  // A dynamic import lets a Realm that blocks the runtime report which .sql
  // file needed it instead of a bare blocked-specifier error.
  out.push('let __fino_sql_render: (...args: any[]) => SqlFragment;');
  out.push('try {');
  out.push("  ({ renderSqlModuleParts: __fino_sql_render } = await import('fino:database/sql'));");
  out.push('} catch (cause) {');
  out.push(`  throw new Error(${JSON.stringify(missing)}, { cause });`);
  out.push('}');
  out.push(
    `const __fino_sql_parts = ${JSON.stringify(ir.functions.map((fn) => templateParts(fn.sql, ir.dialect)))};`,
  );
  ir.functions.forEach((fn, index) => {
    const params = fn.params.map((param) => `${param.name}: ${param.type}`).join(', ');
    out.push('');
    if (fn.description.length > 0)
      out.push(
        '/**',
        ...fn.description.map((line) => ` * ${line.replaceAll('*/', '*\\/')}`),
        ' */',
      );
    out.push(`export function ${fn.name}(${params}): ${fn.returnType} {`);
    out.push(
      `  return __fino_sql_render(__fino_sql_parts[${index}], { ${fn.params.map((p) => p.name).join(', ')} }, __fino_sql_module) as ${fn.returnType};`,
    );
    out.push('}');
  });
  out.push('');
  // Shorthand properties are own keys even for names like __proto__.
  out.push(`const __fino_sql_module = { ${ir.functions.map((fn) => fn.name).join(', ')} };`);
  out.push('export default __fino_sql_module;');
  out.push('');
  return out.join('\n');
}
