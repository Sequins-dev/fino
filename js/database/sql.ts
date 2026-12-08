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
 * not inside quotes (`WHERE id = {{ input.id }}`); a bound placeholder inside
 * a quoted string or comment is a parse error. A value that is itself a
 * `SqlFragment` is spliced with its own bound values. `{{! path }}` is
 * UNSAFE: it splices `String(value)` into the SQL text verbatim and is
 * intended only for trusted, program-controlled fragments such as `ORDER BY`
 * clauses — never user input.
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
import { sqlRegions, type SqlRegion } from 'internal:database/lexer';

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
   * directives, in file order.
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
}

/**
 * Options for parsing a SQL module.
 *
 * ```ts no_run
 * import { parseSqlModule } from 'fino:database/sql';
 *
 * parseSqlModule('-- function up()\nCREATE TABLE t (id TEXT)', { source: 'migrations/001-init.sql' });
 * ```
 */
export interface ParseSqlModuleOptions {
  /**
   * Label used in `MigrationParseError` messages, typically the file path of
   * the SQL text. Defaults to `(unknown)`.
   */
  source?: string;
}

const META_RE = /^\s*--\s*function\s+([A-Za-z_][A-Za-z0-9_]*)(\(.*\)(?::\s*.+?)?)\s*$/;
const IMPORT_RE = /^\s*--\s*(import\s+type\s+.+?)\s*;?\s*$/;
const PLACEHOLDER_RE = /\{\{(!?)\s*([^}]+?)\s*\}\}/g;
const DEFAULT_RETURN_TYPE = 'SqlFragment';

// Placeholder paths may contain quotes (`opts['key']`), so they are masked
// out before lexing to keep them from opening a string region.
function maskedRegions(sqlText: string): SqlRegion[] {
  return sqlRegions(sqlText.replace(PLACEHOLDER_RE, (match) => '_'.repeat(match.length)));
}

function regionKindAt(regions: SqlRegion[], offset: number): SqlRegion['kind'] {
  return regions.find((region) => offset >= region.start && offset < region.end)?.kind ?? 'code';
}

// Offset of the first bound placeholder inside a string or comment, or -1.
function misplacedPlaceholder(sqlText: string): number {
  const regions = maskedRegions(sqlText);
  for (const match of sqlText.matchAll(PLACEHOLDER_RE)) {
    if (match[1] !== '!' && regionKindAt(regions, match.index!) !== 'code') return match.index!;
  }
  return -1;
}

const MISPLACED_MESSAGE =
  'bound placeholder {{ ... }} is inside a quoted string or comment; remove the quotes — values are bound as parameters';

function parseTsOrThrow(source: string, filename: string, lineNum: number, original: string): void {
  const parsed = parseTypeScript(source, { filename, sourceType: 'ts' });
  if (!parsed.ok)
    throw new MigrationParseError(
      parsed.errors[0]?.message ?? 'invalid TypeScript syntax',
      original,
      lineNum,
    );
}

function splitParams(raw: string): string[] {
  const out: string[] = [];
  let start = 0;
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (quote !== null) {
      if (ch === quote && raw[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '<' || ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '>' || ch === '}' || ch === ']' || ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      out.push(raw.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = raw.slice(start).trim();
  if (last) out.push(last);
  return out;
}

function splitParam(param: string, source: string, lineNum: number): SqlParamIR {
  let depth = 0;
  for (let i = 0; i < param.length; i++) {
    const ch = param[i]!;
    if (ch === '<' || ch === '{' || ch === '[' || ch === '(') depth++;
    else if (ch === '>' || ch === '}' || ch === ']' || ch === ')') depth--;
    else if (ch === ':' && depth === 0) {
      const name = param.slice(0, i).trim();
      const type = param.slice(i + 1).trim();
      if (!/^[A-Za-z_$][\w$]*$/.test(name))
        throw new MigrationParseError(
          `invalid parameter name: ${JSON.stringify(name)}`,
          source,
          lineNum,
        );
      if (!type)
        throw new MigrationParseError(
          `missing type for parameter: ${JSON.stringify(name)}`,
          source,
          lineNum,
        );
      return { name, type };
    }
  }
  const name = param.trim();
  if (!/^[A-Za-z_$][\w$]*$/.test(name))
    throw new MigrationParseError(
      `invalid parameter name: ${JSON.stringify(name)}`,
      source,
      lineNum,
    );
  return { name, type: 'string' };
}

function parseSignature(
  name: string,
  raw: string,
  source: string,
  lineNum: number,
): { params: SqlParamIR[]; returnType: string } {
  parseTsOrThrow(`function ${name}${raw} {}`, `${source}.ts`, lineNum, source);
  const close = raw.lastIndexOf(')');
  const params = splitParams(raw.slice(1, close)).map((param) =>
    splitParam(param, source, lineNum),
  );
  const rest = raw.slice(close + 1).trim();
  const returnType = rest.startsWith(':')
    ? rest.slice(1).trim() || DEFAULT_RETURN_TYPE
    : DEFAULT_RETURN_TYPE;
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

function normalizePositional(sqlText: string, params: SqlParamIR[]): string {
  let index = 0;
  let out = '';
  for (const region of maskedRegions(sqlText)) {
    const slice = sqlText.slice(region.start, region.end);
    if (region.kind !== 'code') {
      out += slice;
      continue;
    }
    out += slice.replace(/\?/g, () => {
      const param = params[index++];
      return param ? `{{ ${param.name} }}` : '?';
    });
  }
  return out;
}

/**
 * Parse SQL directives into a typed SQL module IR.
 *
 * The parser accepts `-- import type ...` and `-- function name(...)`
 * directives. TypeScript syntax in imports and signatures is validated with
 * OXC, while SQL bodies remain plain text except for placeholder validation.
 *
 * A function's body runs from its directive to the next directive or end of
 * input. Comment lines before the first SQL line are captured as the
 * function's description; comment lines and blank lines never become part of
 * the SQL body. Positional `?` markers outside quoted strings, quoted
 * identifiers, comments, and dollar-quoted bodies are rewritten to
 * `{{ param }}` placeholders in declaration order, and any `?` beyond the
 * parameter count is left untouched. Lines outside any directive are
 * ignored, so a plain SQL file with no directives parses to an empty module.
 *
 * Throws `MigrationParseError` when a directive fails TypeScript validation,
 * a parameter name is invalid, a SQL line has unbalanced or empty
 * placeholder braces, or a bound `{{ path }}` placeholder sits inside a
 * quoted string or comment (where it could not be a statement parameter).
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
  const imports: string[] = [];
  const functions: SqlFunctionIR[] = [];
  let i = 0;
  while (i < lines.length) {
    const importMatch = IMPORT_RE.exec(lines[i]!);
    if (importMatch) {
      const statement = importMatch[1]!.replace(/;$/, '') + ';';
      parseTsOrThrow(statement, `${source}.ts`, i + 1, source);
      imports.push(statement);
      i++;
      continue;
    }
    const meta = META_RE.exec(lines[i]!);
    if (!meta) {
      i++;
      continue;
    }
    const name = meta[1]!;
    const { params, returnType } = parseSignature(name, meta[2]!, source, i + 1);
    const description: string[] = [];
    const sqlLines: string[] = [];
    const sqlLineNums: number[] = [];
    let seenSql = false;
    i++;
    while (i < lines.length) {
      if (META_RE.test(lines[i]!) || IMPORT_RE.test(lines[i]!)) break;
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
    const sql = normalizePositional(sqlLines.join('\n'), params);
    const misplaced = misplacedPlaceholder(sql);
    if (misplaced !== -1) {
      const line = sqlLineNums[sql.slice(0, misplaced).split('\n').length - 1]!;
      throw new MigrationParseError(MISPLACED_MESSAGE, source, line);
    }
    functions.push({ name, params, returnType, description, sql });
  }
  return { imports, functions, source };
}

/**
 * Escape a string for use inside a single-quoted SQL literal.
 *
 * Single quotes are doubled (`'` → `''`), which is the only escape standard
 * SQL, SQLite, and PostgreSQL (with the default
 * `standard_conforming_strings = on`) recognize inside `'...'`. Backslashes
 * are ordinary characters in both dialects and are left untouched. The
 * `dialect` argument is accepted for compatibility and does not change the
 * result. Non-string values (numbers, booleans, `null`) pass through
 * unchanged. The caller must still wrap the result in quotes.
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

/** One piece of a compiled SQL template. */
type SqlTemplatePart = string | { bind: string } | { raw: string };

function templateParts(sqlText: string): SqlTemplatePart[] {
  if (misplacedPlaceholder(sqlText) !== -1) throw new Error(MISPLACED_MESSAGE);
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

// Renders template parts into a structural SqlFragment. It must stay
// self-contained (no references to module scope): toSqlModuleSource() embeds
// its source text so generated `.sql` modules need no runtime import.
function renderSqlFragment(
  parts: SqlTemplatePart[],
  values: Record<string, unknown>,
  siblings: Record<string, () => unknown> | null,
): SqlFragment {
  const pathRe = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[(?:\d+|'[^']+'|"[^"]+")\])*$/;
  const out: Array<string | number> = [];
  const bound: unknown[] = [];
  const read = (path: string): unknown => {
    if (!pathRe.test(path)) throw new Error(`Invalid SQL placeholder path: ${path}`);
    let cur: unknown = values;
    for (const match of path.matchAll(/([A-Za-z_$][\w$]*)|\[(\d+|'[^']+'|"[^"]+")\]/g)) {
      const bracket = match[2];
      const part = match[1] ?? (/^\d+$/.test(bracket!) ? Number(bracket) : bracket!.slice(1, -1));
      if (cur === null || cur === undefined || !(part in Object(cur)))
        throw new Error(`Missing SQL placeholder value: ${path}`);
      cur = (cur as Record<string | number, unknown>)[part];
    }
    return cur;
  };
  const isFragment = (value: unknown): value is SqlFragment =>
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === 'sql' &&
    typeof (value as { text?: unknown }).text === 'function' &&
    Array.isArray((value as { values?: unknown }).values);
  const splice = (fragment: SqlFragment): void => {
    const offset = bound.length;
    const text = fragment.text('postgres');
    let cursor = 0;
    for (const match of text.matchAll(/\$(\d+)/g)) {
      if (match.index! > cursor) out.push(text.slice(cursor, match.index));
      out.push(offset + Number(match[1]) - 1);
      cursor = match.index! + match[0].length;
    }
    if (cursor < text.length) out.push(text.slice(cursor));
    bound.push(...fragment.values);
  };
  for (const part of parts) {
    if (typeof part === 'string') {
      out.push(part);
      continue;
    }
    if ('raw' in part) {
      const sibling =
        siblings && Object.hasOwn(siblings, part.raw) && !Object.hasOwn(values, part.raw)
          ? siblings[part.raw]
          : undefined;
      const value = sibling ? sibling() : read(part.raw);
      if (isFragment(value)) splice(value);
      else out.push(String(value ?? ''));
      continue;
    }
    const value = read(part.bind);
    if (isFragment(value)) splice(value);
    else {
      out.push(bound.length);
      bound.push(value);
    }
  }
  return {
    kind: 'sql',
    values: bound as SqlFragment['values'],
    text(dialect: 'sqlite' | 'postgres'): string {
      let sqlText = '';
      for (const piece of out) {
        if (typeof piece === 'string') sqlText += piece;
        else sqlText += dialect === 'postgres' ? `$${piece + 1}` : '?';
      }
      return sqlText;
    },
  };
}

/**
 * Compile a parsed SQL module into callable JavaScript functions.
 *
 * Each generated function takes positional arguments matching the directive's
 * parameter list and returns a `SqlFragment` ready for `db.prepare()` or
 * `db.exec()` on any `fino:database` connection. `{{ path }}` placeholders
 * resolve dotted or bracketed paths against those arguments and become bound
 * parameters — the value never enters the SQL text, so it cannot change the
 * statement. A bound value that is itself a `SqlFragment` is spliced inline
 * with its values renumbered, as with the `sql` tag.
 *
 * `{{! path }}` placeholders are UNSAFE raw splices: `String(value)` is
 * inserted into the SQL text verbatim (a `SqlFragment` value is spliced with
 * its bound values), so they must only receive trusted, program-controlled
 * SQL. A raw placeholder whose path is a bare name of another function in the
 * same module (and not a parameter) calls that function with no arguments and
 * splices its fragment, which allows shared SQL pieces to be composed.
 *
 * Throws when a bound placeholder sits inside a quoted string or comment.
 * Calling a function throws if a placeholder path is malformed or if any
 * segment of the path is missing from the arguments. Nullish raw values
 * render as an empty string.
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
  const functions: Record<string, (...args: unknown[]) => SqlFragment> = {};
  for (const fn of ir.functions) {
    const parts = templateParts(fn.sql);
    functions[fn.name] = (...args: unknown[]) =>
      renderSqlFragment(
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
 * descriptions become doc comments on the exports. Each function returns a
 * `SqlFragment` whose `{{ path }}` values are bound parameters, exactly like
 * `compileSqlModule()`. The generated source is self-contained: the
 * fragment renderer is inlined as a private helper and the `SqlFragment`
 * import is type-only, so the output has no runtime dependency on this
 * module and works in Realms whose import map denies `fino:database`.
 * Unlike `compileSqlModule()`, raw placeholders in generated code only read
 * argument values — they do not splice sibling functions.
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
 * source.includes('export default { up, down };');                 // true
 * ```
 */
export function toSqlModuleSource(ir: SqlModuleIR): string {
  const out: string[] = [];
  if (!ir.imports.some((statement) => /\bSqlFragment\b/.test(statement)))
    out.push(`import type { SqlFragment } from 'fino:database';`);
  out.push(...ir.imports);
  out.push('');
  out.push(`const __render = ${renderSqlFragment.toString()};`);
  for (const fn of ir.functions) {
    const params = fn.params.map((param) => `${param.name}: ${param.type}`).join(', ');
    out.push('');
    out.push(`const __${fn.name}_parts = ${JSON.stringify(templateParts(fn.sql))};`);
    if (fn.description.length > 0)
      out.push('/**', ...fn.description.map((line) => ` * ${line}`), ' */');
    out.push(`export function ${fn.name}(${params}): ${fn.returnType} {`);
    out.push(
      `  return __render(__${fn.name}_parts, { ${fn.params.map((p) => p.name).join(', ')} }, null) as ${fn.returnType};`,
    );
    out.push('}');
  }
  out.push('');
  out.push(`export default { ${ir.functions.map((fn) => fn.name).join(', ')} };`);
  out.push('');
  return out.join('\n');
}
