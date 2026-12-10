/**
 * internal:format/jinja/evaluate — rendering a parsed Jinja template over plain data.
 *
 * Values are JavaScript data treated as their Python counterparts: strings,
 * numbers, booleans, `null` (None), arrays (lists), and plain objects or
 * `Map`s (dicts). {@link UNDEFINED} is Jinja's undefined. A `for` loop body
 * is its own scope, so a `set` inside it does not leak out (which is why
 * templates use `namespace`), and a macro sees the template's top-level
 * variables but not its caller's.
 *
 * Templates are untrusted input, so every render runs against one
 * {@link Meter}, which owns two budgets:
 *
 * - **Steps** bound time. Each node and expression costs one step, each
 *   filter, test, or call costs one, and work inside an operation is charged
 *   in proportion to its size: one step per element compared, hashed, or
 *   passed to a filter or test, and a fraction of a step per element copied
 *   ({@link ITEMS_PER_STEP}) or character scanned ({@link CHARS_PER_STEP}).
 * - **Allocation** bounds memory: the characters, list items, and dict
 *   entries a render builds, summed over the render. An operation estimates
 *   the size of what it is about to build and spends it *before* building,
 *   so an oversized request fails without allocating. Strings assembled
 *   piecewise (printing a nested value, `join`, `tojson`) go through a
 *   {@link Writer}, which spends as it grows and so stops at the first piece
 *   past the budget.
 *
 * Filters, tests, and methods are tables of implementations, and every call
 * to one, from a template, from `map`, `select`, and the like, or from a
 * filter block, goes through a single dispatcher per kind. The dispatcher
 * charges the call's step and then settles the result against the budget:
 * an implementation declares whether it returns a new value or one that
 * already existed, and the dispatcher charges any part of a new string or
 * list the implementation did not spend for itself. So an implementation
 * that forgets to estimate is still charged, and one that does is not
 * charged twice. The output, call depth, and nesting depth are bounded too;
 * each limit throws a {@link JinjaError}. Rendering never mutates caller
 * data: the context and global values are copied at the boundary, into
 * dicts without a prototype.
 *
 * @internal
 */
import { encodeHex } from 'fino:bytes';
import { asJinjaError, JinjaError, type Position } from 'internal:format/jinja/lex';
import {
  MAX_NESTING,
  type Expr,
  type SetTarget,
  type TemplateNode,
} from 'internal:format/jinja/parse';

/** Bounds on one render. */
export interface RenderLimits {
  readonly maxOutput: number;
  readonly maxSteps: number;
  readonly maxAllocation: number;
}

const MAX_DEPTH = 64;

/**
 * Characters a native scan or copy (`indexOf`, comparison, case mapping,
 * `repeat`) may cover per step. Native string work runs far faster than
 * interpreting a node, so it costs a fraction of a step per character.
 */
const CHARS_PER_STEP = 64;

/**
 * List items or dict entries a native pass may visit or copy per step, and
 * matches a search may report per step. Each item is a value the engine
 * stores or moves, which costs more than a character.
 */
const ITEMS_PER_STEP = 4;

/**
 * List items a new list costs beyond its contents: the engine's header for
 * it. Charged where one operation builds many small lists (`batch`, dict
 * pairs), which would otherwise cost far more memory than their items.
 */
const LIST_OVERHEAD = 4;

/**
 * The step and allocation budgets of one render. Rendering is synchronous,
 * so the active meter lives in {@link meter} for the length of one render;
 * {@link evaluateTemplate} saves and restores it, so a global that renders
 * another template re-entrantly gets its own.
 */
class Meter {
  readonly maxSteps: number;
  readonly maxAllocation: number;
  steps = 0;
  allocated = 0;
  // Native work not yet charged, in fractions of a step.
  #fraction = 0;

  constructor(maxSteps: number, maxAllocation: number) {
    this.maxSteps = maxSteps;
    this.maxAllocation = maxAllocation;
  }

  /** Charges `n` steps. */
  step(n = 1, at?: Position): void {
    if ((this.steps += n) > this.maxSteps)
      fail(`template exceeded ${this.maxSteps} evaluation steps`, at);
  }

  #work(steps: number, at?: Position): void {
    this.#fraction += steps;
    if (this.#fraction < 1) return;
    const n = Math.floor(this.#fraction);
    this.#fraction -= n;
    this.step(n, at);
  }

  /** Charges a native scan over `chars` characters. */
  scan(chars: number, at?: Position): void {
    this.#work(chars / CHARS_PER_STEP, at);
  }

  /** Charges a native pass over `items` list items, dict entries, or matches. */
  visit(items: number, at?: Position): void {
    this.#work(items / ITEMS_PER_STEP, at);
  }

  /**
   * Spends `chars` characters of allocation before the caller builds them,
   * and charges building them as a scan. Throws, spending nothing, if they
   * do not fit.
   */
  alloc(chars: number, at?: Position): void {
    this.#spend(chars, at);
    this.scan(chars, at);
  }

  /** {@link alloc} for `items` list items or dict entries, charged as a visit. */
  allocItems(items: number, at?: Position): void {
    this.#spend(items, at);
    this.visit(items, at);
  }

  #spend(size: number, at?: Position): void {
    if (!(this.allocated + size <= this.maxAllocation))
      fail(
        `template exceeded its allocation budget of ${this.maxAllocation} characters and list items`,
        at,
      );
    this.allocated += size;
  }
}

let meter = new Meter(Infinity, Infinity);

/**
 * Charges whatever part of a new string or list `result` the operation that
 * built it did not already spend since `before`. This is the safety net
 * behind the up-front estimates: it costs one comparison when the estimate
 * was right.
 */
function settle(result: unknown, before: number, at?: Position): void {
  if (typeof result !== 'string' && !Array.isArray(result)) return;
  const shortfall = result.length - (meter.allocated - before);
  if (shortfall <= 0) return;
  if (typeof result === 'string') meter.alloc(shortfall, at);
  else meter.allocItems(shortfall, at);
}

/** A string built in pieces; each piece is spent before it is kept. */
class Writer {
  #text = '';
  readonly #at: Position | undefined;
  #reserved = 0;
  constructor(at?: Position) {
    this.#at = at;
  }

  /** Spends `size` ahead of building a piece of about that size. */
  reserve(size: number): void {
    meter.alloc(size, this.#at);
    this.#reserved += size;
  }

  push(text: string): void {
    const covered = Math.min(this.#reserved, text.length);
    this.#reserved -= covered;
    if (text.length > covered) meter.alloc(text.length - covered, this.#at);
    // Appending builds a rope, which V8 flattens once when it is read.
    this.#text += text;
  }

  toString(): string {
    return this.#text;
  }
}

/** A dict with no prototype, so a `__proto__` key is an ordinary key. */
function newDict(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

function dictOf(entries: Iterable<readonly [string, unknown]>): Record<string, unknown> {
  const dict = newDict();
  for (const [key, value] of entries) dict[key] = value;
  return dict;
}

// Strings index by code point, as in Python. Most strings have no surrogate
// pairs, so code points are UTF-16 units; the last string checked is cached
// so a loop indexing one string does not rescan it.
const SURROGATE = /[\uD800-\uDFFF]/;
let lastScanned = '';
let lastHasPairs = false;

function hasPairs(value: string): boolean {
  if (value !== lastScanned) {
    meter.scan(value.length);
    lastScanned = value;
    lastHasPairs = SURROGATE.test(value);
  }
  return lastHasPairs;
}

function codePointLength(value: string): number {
  if (!hasPairs(value)) return value.length;
  meter.scan(value.length);
  let n = 0;
  for (const _ of value) n++;
  return n;
}

function codePointAt(value: string, index: number): string | undefined {
  if (!hasPairs(value)) return value[index];
  meter.scan(index + 1);
  let i = 0;
  for (const ch of value) if (i++ === index) return ch;
  return undefined;
}

/** The code points of `value`, charged as a new list. */
function codePoints(value: string, at?: Position): string[] {
  meter.allocItems(value.length, at);
  return [...value];
}

/** Jinja's undefined value. */
class Undefined {
  toString(): string {
    return '';
  }
}
export const UNDEFINED = new Undefined();

/** A `namespace(...)` object, whose attributes `set` may assign. */
class Namespace {
  readonly values = new Map<string, unknown>();
}

/**
 * What a filter, method, or global returns: a value it built (`'new'`),
 * which the dispatcher settles against the budget, or one that already
 * existed (`'existing'`), such as an element, a fallback, or a number.
 */
type Returns = 'new' | 'existing';

/** A callable value: a macro, a global, or a bound method. */
class Callable {
  readonly name: string;
  readonly call: (args: unknown[], kwargs: Record<string, unknown>) => unknown;
  readonly returns: Returns;
  constructor(
    name: string,
    call: (args: unknown[], kwargs: Record<string, unknown>) => unknown,
    returns: Returns = 'new',
  ) {
    this.name = name;
    this.call = call;
    this.returns = returns;
  }
}

/** The `loop` variable inside a for block; the renderer advances `index0`. */
class LoopContext {
  index0 = 0;
  readonly length: number;
  readonly #items: readonly unknown[];
  constructor(items: readonly unknown[]) {
    this.length = items.length;
    this.#items = items;
  }

  get(name: string): unknown {
    const i = this.index0;
    switch (name) {
      case 'index':
        return i + 1;
      case 'index0':
        return i;
      case 'revindex':
        return this.length - i;
      case 'revindex0':
        return this.length - i - 1;
      case 'first':
        return i === 0;
      case 'last':
        return i === this.length - 1;
      case 'length':
        return this.length;
      case 'previtem':
        return i > 0 ? this.#items[i - 1] : UNDEFINED;
      case 'nextitem':
        return i < this.length - 1 ? this.#items[i + 1] : UNDEFINED;
      case 'cycle':
        return new Callable(
          'cycle',
          (args) => (args.length ? args[i % args.length] : UNDEFINED),
          'existing',
        );
      default:
        return UNDEFINED;
    }
  }
}

class BreakSignal {}
class ContinueSignal {}
const BREAK = new BreakSignal();
const CONTINUE = new ContinueSignal();

type Scope = Map<string, unknown>;

function fail(message: string, at?: Position): never {
  throw new JinjaError(message, at?.line ?? 0, at?.column ?? 0);
}

function isDict(value: unknown): value is Record<string, unknown> | Map<unknown, unknown> {
  if (value instanceof Map) return true;
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** A dict's entries, as a new list charged one item per entry. */
function dictEntries(value: Record<string, unknown> | Map<unknown, unknown>): [unknown, unknown][] {
  const entries = value instanceof Map ? [...value.entries()] : Object.entries(value);
  meter.visit(entries.length);
  return entries;
}

function dictSize(value: Record<string, unknown> | Map<unknown, unknown>): number {
  if (value instanceof Map) return value.size;
  const n = Object.keys(value).length;
  meter.visit(n);
  return n;
}

function dictGet(value: Record<string, unknown> | Map<unknown, unknown>, key: unknown): unknown {
  if (value instanceof Map) return value.has(key) ? value.get(key) : UNDEFINED;
  if (typeof key !== 'string' && typeof key !== 'number') return UNDEFINED;
  return Object.hasOwn(value, String(key)) ? value[String(key)] : UNDEFINED;
}

/** Python truthiness. */
export function truthy(value: unknown): boolean {
  if (value === UNDEFINED || value === null || value === undefined || value === false) return false;
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value);
  if (typeof value === 'string' || Array.isArray(value)) return value.length > 0;
  if (value instanceof Map) return value.size > 0;
  if (isDict(value)) {
    for (const key in value) if (Object.hasOwn(value, key)) return true;
    return false;
  }
  return true;
}

function pyNumber(value: number): string {
  if (Number.isNaN(value)) return 'nan';
  if (!Number.isFinite(value)) return value > 0 ? 'inf' : '-inf';
  return String(value);
}

// Characters Python's `repr` escapes in a string: quotes, backslash, and
// the C0 controls and DEL.
const REPR_ESCAPED = new RegExp('[\'"\\\\\\x00-\\x1f\\x7f]', 'g');
const REPR_NAMED: Record<string, string> = { '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t' };

function pyQuote(value: string, out: Writer): void {
  // Escaping at most quadruples a character (`\x1f`); most need nothing.
  out.reserve(value.length + 2);
  meter.scan(value.length);
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  const escaped = value.replace(REPR_ESCAPED, (ch) => {
    if (ch === '"' || ch === "'") return ch === quote ? `\\${ch}` : ch;
    return REPR_NAMED[ch] ?? `\\x${encodeHex(Uint8Array.of(ch.charCodeAt(0)))}`;
  });
  out.push(quote + escaped + quote);
}

/** Python `repr`. */
function pyRepr(value: unknown): string {
  const out = new Writer();
  reprInto(value, out, new Set());
  return out.toString();
}

function reprInto(value: unknown, out: Writer, open: Set<unknown>): void {
  meter.step();
  const list = Array.isArray(value);
  if (!list && !isDict(value)) {
    if (typeof value === 'string') pyQuote(value, out);
    else out.push(pyStr(value));
    return;
  }
  // Python prints a container inside itself as `[...]` or `{...}`.
  if (open.has(value)) {
    out.push(list ? '[...]' : '{...}');
    return;
  }
  open.add(value);
  out.push(list ? '[' : '{');
  let first = true;
  for (const entry of list ? (value as unknown[]) : dictEntries(value)) {
    if (!first) out.push(', ');
    first = false;
    if (list) {
      reprInto(entry, out, open);
    } else {
      const [k, v] = entry as [unknown, unknown];
      reprInto(k, out, open);
      out.push(': ');
      reprInto(v, out, open);
    }
  }
  out.push(list ? ']' : '}');
  open.delete(value);
}

/** Python `str`, which is what `{{ }}` prints. */
export function pyStr(value: unknown): string {
  if (value === UNDEFINED || value === undefined) return '';
  if (value === null) return 'None';
  if (value === true) return 'True';
  if (value === false) return 'False';
  if (typeof value === 'number') return pyNumber(value);
  if (typeof value === 'string') return value;
  if (Array.isArray(value) || isDict(value)) return pyRepr(value);
  if (value instanceof Namespace) return '<Namespace>';
  if (value instanceof Callable) return `<function ${value.name}>`;
  return String(value);
}

/** Writes Python `str(value)` into `out` without building it separately. */
function strInto(value: unknown, out: Writer): void {
  if (Array.isArray(value) || isDict(value)) reprInto(value, out, new Set());
  else out.push(pyStr(value));
}

/** Python `==`; one step per value compared. */
function pyEqual(a: unknown, b: unknown): boolean {
  meter.step();
  if (a === UNDEFINED || b === UNDEFINED) return a === b;
  if (typeof a === 'string' && typeof b === 'string') {
    if (a.length !== b.length) return false;
    meter.scan(a.length);
    return a === b;
  }
  if (typeof a === 'boolean' && typeof b === 'number') return Number(a) === b;
  if (typeof b === 'boolean' && typeof a === 'number') return a === Number(b);
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((x, i) => pyEqual(x, b[i]));
  if (isDict(a) && isDict(b)) {
    const left = dictEntries(a);
    return left.length === dictSize(b) && left.every(([k, v]) => pyEqual(v, dictGet(b, k)));
  }
  return a === b || (a === null && b === undefined) || (a === undefined && b === null);
}

/** Python ordering; one step per value compared. */
function pyCompare(a: unknown, b: unknown, at: Position): number {
  meter.step(1, at);
  if (typeof a === 'number' || typeof a === 'boolean') {
    if (typeof b === 'number' || typeof b === 'boolean') return Number(a) - Number(b);
  } else if (typeof a === 'string' && typeof b === 'string') {
    meter.scan(Math.min(a.length, b.length), at);
    return a < b ? -1 : a > b ? 1 : 0;
  } else if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      if (!pyEqual(a[i], b[i])) return pyCompare(a[i], b[i], at);
    }
    return a.length - b.length;
  }
  return fail(`cannot compare ${typeName(a)} with ${typeName(b)}`, at);
}

function numeric(value: unknown): value is number | boolean {
  return typeof value === 'number' || typeof value === 'boolean';
}

/** `value` as a number, for an operation that accepts only numbers. */
function toNumber(value: unknown, operation: string, at?: Position): number {
  if (numeric(value)) return Number(value);
  return fail(`bad operand type for ${operation}: '${typeName(value)}'`, at);
}

function typeName(value: unknown): string {
  if (value === UNDEFINED) return 'undefined';
  if (value === null) return 'NoneType';
  if (Array.isArray(value)) return 'list';
  if (isDict(value)) return 'dict';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'string') return 'str';
  return 'object';
}

/**
 * The items `value` iterates over. A list is returned as is; a string's
 * code points and a dict's keys are a new list, charged.
 */
function iterate(value: unknown, at?: Position): unknown[] {
  if (value === UNDEFINED || value === null || value === undefined) {
    if (value === null) fail("'NoneType' object is not iterable", at);
    return [];
  }
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') return codePoints(value, at);
  if (isDict(value)) {
    meter.allocItems(dictSize(value), at);
    return value instanceof Map ? [...value.keys()] : Object.keys(value);
  }
  return fail(`'${typeName(value)}' object is not iterable`, at);
}

function length(value: unknown, at?: Position): number {
  if (typeof value === 'string') return codePointLength(value);
  if (Array.isArray(value)) return value.length;
  if (isDict(value)) return dictSize(value);
  if (value === UNDEFINED) return 0;
  return fail(`object of type '${typeName(value)}' has no len()`, at);
}

function toInt(value: unknown, fallback = 0): number {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : fallback;
  if (typeof value === 'boolean') return Number(value);
  if (typeof value === 'string') {
    meter.scan(value.length);
    if (/^\s*[-+]?\d+\s*$/.test(value)) return parseInt(value, 10);
    if (/^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/.test(value))
      return Math.trunc(Number(value));
  }
  return fallback;
}

function pySlice(
  value: unknown,
  start: unknown,
  stop: unknown,
  step: unknown,
  at?: Position,
): unknown {
  const isString = typeof value === 'string';
  if (!isString && !Array.isArray(value)) fail(`cannot slice ${typeName(value)}`, at);
  // A string without surrogate pairs indexes like an array of its code points.
  const items: ArrayLike<unknown> =
    isString && hasPairs(value) ? codePoints(value, at) : (value as string | unknown[]);
  const n = items.length;
  const s = step === null || step === UNDEFINED ? 1 : toInt(step);
  if (s === 0) fail('slice step cannot be zero', at);
  const clamp = (raw: unknown, fallback: number, low: number, high: number): number => {
    if (raw === null || raw === UNDEFINED) return fallback;
    let i = toInt(raw);
    if (i < 0) i += n;
    return Math.min(Math.max(i, low), high);
  };
  const from = s > 0 ? clamp(start, 0, 0, n) : clamp(start, n - 1, -1, n - 1);
  const to = s > 0 ? clamp(stop, n, 0, n) : clamp(stop, -1, -1, n - 1);
  const count = Math.max(0, Math.ceil((to - from) / s));
  if (isString && s === 1 && items === value) {
    meter.alloc(count, at);
    return value.slice(from, to);
  }
  // A string slice is built as a list of code points, then joined.
  meter.allocItems(count, at);
  if (isString) meter.alloc(count, at);
  const out: unknown[] = [];
  for (let i = 0, j = from; i < count; i++, j += s) out.push(items[j]);
  return isString ? out.join('') : out;
}

function pyIndex(value: unknown, key: unknown): unknown {
  if (Array.isArray(value) || typeof value === 'string') {
    if (typeof key !== 'number' || !Number.isInteger(key)) return UNDEFINED;
    const n = typeof value === 'string' ? codePointLength(value) : value.length;
    const i = key < 0 ? key + n : key;
    if (i < 0 || i >= n) return UNDEFINED;
    return typeof value === 'string' ? codePointAt(value, i) : value[i];
  }
  if (isDict(value)) return dictGet(value, key);
  if (value instanceof Namespace)
    return typeof key === 'string' && value.values.has(key) ? value.values.get(key) : UNDEFINED;
  return UNDEFINED;
}

/** Whitespace as JavaScript's `\s` defines it. */
function isSpace(code: number): boolean {
  return (
    (code >= 9 && code <= 13) ||
    code === 32 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function stripChars(
  value: string,
  chars: unknown,
  left: boolean,
  right: boolean,
  at?: Position,
): string {
  meter.scan(value.length, at);
  if (chars === undefined || chars === null || chars === UNDEFINED) {
    let a = 0;
    let b = value.length;
    if (left) while (a < b && isSpace(value.charCodeAt(a))) a++;
    if (right) while (b > a && isSpace(value.charCodeAt(b - 1))) b--;
    meter.alloc(b - a, at);
    return value.slice(a, b);
  }
  const set = new Set(codePoints(pyStr(chars), at));
  const items = codePoints(value, at);
  let a = 0;
  let b = items.length;
  if (left) while (a < b && set.has(items[a]!)) a++;
  if (right) while (b > a && set.has(items[b - 1]!)) b--;
  meter.allocItems(b - a, at);
  meter.alloc(b - a, at);
  return items.slice(a, b).join('');
}

/** Non-overlapping occurrences of `needle` in `value`, as Python counts them. */
function occurrences(value: string, needle: string, at?: Position): number {
  if (needle === '') return codePointLength(value) + 1;
  meter.scan(value.length + needle.length, at);
  let found = 0;
  for (let i = value.indexOf(needle); i >= 0; i = value.indexOf(needle, i + needle.length)) {
    found++;
    meter.visit(1, at);
  }
  return found;
}

function pySplit(value: string, sep: unknown, maxsplit: unknown, at?: Position): string[] {
  const limit = maxsplit === undefined || maxsplit === UNDEFINED ? -1 : toInt(maxsplit, -1);
  if (sep === undefined || sep === null || sep === UNDEFINED) {
    // Each part is a slice of `value`, and there are at most half as many
    // parts as characters, so the whole is charged before splitting.
    meter.scan(value.length, at);
    meter.alloc(value.length, at);
    meter.allocItems(Math.ceil(value.length / 2), at);
    const parts: string[] = [];
    let i = 0;
    const n = value.length;
    while (i < n) {
      while (i < n && isSpace(value.charCodeAt(i))) i++;
      if (i === n) break;
      if (limit >= 0 && parts.length === limit) {
        // Python keeps the remainder's trailing whitespace.
        parts.push(value.slice(i));
        break;
      }
      const startOfWord = i;
      while (i < n && !isSpace(value.charCodeAt(i))) i++;
      parts.push(value.slice(startOfWord, i));
    }
    return parts;
  }
  const separator = pyStr(sep);
  if (separator === '') fail('empty separator', at);
  const found = occurrences(value, separator, at);
  const splits = limit < 0 ? found : Math.min(found, limit);
  meter.alloc(value.length, at);
  meter.allocItems(splits + 1, at);
  const parts: string[] = [];
  let from = 0;
  for (let i = 0; i < splits; i++) {
    const next = value.indexOf(separator, from);
    parts.push(value.slice(from, next));
    from = next + separator.length;
  }
  parts.push(value.slice(from));
  return parts;
}

function replaceCount(
  value: string,
  old: string,
  replacement: string,
  count: unknown,
  at?: Position,
): string {
  const limit = count === undefined || count === UNDEFINED ? -1 : toInt(count, -1);
  let found = occurrences(value, old, at);
  if (limit >= 0) found = Math.min(found, limit);
  meter.alloc(value.length + found * (replacement.length - old.length), at);
  if (limit < 0 && old !== '') return value.split(old).join(replacement);
  const out: string[] = [];
  let from = 0;
  for (let i = 0; i < found; i++) {
    if (old === '') {
      // Python inserts before each code point, then at the end.
      out.push(replacement);
      if (from < value.length) {
        const width = value.codePointAt(from)! > 0xffff ? 2 : 1;
        out.push(value.slice(from, from + width));
        from += width;
      }
      continue;
    }
    const next = value.indexOf(old, from);
    out.push(value.slice(from, next), replacement);
    from = next + old.length;
  }
  out.push(value.slice(from));
  return out.join('');
}

/**
 * Upper, lower, or title case. Unicode case mapping can lengthen a string
 * (at most threefold), so the input length is spent first and the dispatcher
 * settles the rest.
 */
function mapCase(value: string, map: (value: string) => string, at?: Position): string {
  meter.alloc(value.length, at);
  return map(value);
}

function title(value: string): string {
  return value.replace(
    /[A-Za-z0-9]+/g,
    (word) => word[0]!.toUpperCase() + word.slice(1).toLowerCase(),
  );
}

function capitalize(value: string): string {
  return value.length === 0 ? value : value[0]!.toUpperCase() + value.slice(1).toLowerCase();
}

/** Python `json.dumps`, with Hugging Face's `tojson` defaults. */
function toJson(
  value: unknown,
  indent: unknown,
  separators: unknown,
  sortKeys: boolean,
  ensureAscii: boolean,
  at?: Position,
): string {
  const out = new Writer(at);
  const indentText =
    indent === undefined || indent === null || indent === UNDEFINED
      ? null
      : typeof indent === 'number'
        ? (out.reserve(Math.max(0, Math.trunc(indent))),
          ' '.repeat(Math.max(0, Math.trunc(indent))))
        : pyStr(indent);
  let itemSep = indentText === null ? ', ' : ',';
  let keySep = ': ';
  if (Array.isArray(separators) && separators.length === 2) {
    itemSep = pyStr(separators[0]);
    keySep = pyStr(separators[1]);
  }
  const quote = (text: string): void => {
    // Escaping at most sextuples a character (`\u001f`); reserve the common
    // case and let the writer charge the rest.
    out.reserve(text.length + 2);
    const json = JSON.stringify(text);
    out.push(
      ensureAscii
        ? json.replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
        : json,
    );
  };
  // Each newline and its indentation, written piece by piece so a deep
  // document with a wide indent is charged as it grows.
  const newline = (depth: number): void => {
    out.push('\n');
    for (let i = 0; i < depth; i++) out.push(indentText!);
  };
  const seen = new Set<unknown>();
  const dump = (item: unknown, depth: number): void => {
    meter.step(1, at);
    if (item === null || item === UNDEFINED || item === undefined) return out.push('null');
    if (item === true) return out.push('true');
    if (item === false) return out.push('false');
    if (typeof item === 'number')
      return out.push(
        Number.isFinite(item)
          ? String(item)
          : Number.isNaN(item)
            ? 'NaN'
            : item > 0
              ? 'Infinity'
              : '-Infinity',
      );
    if (typeof item === 'string') return quote(item);
    if (item instanceof Namespace) {
      if (seen.has(item)) fail('Circular reference detected', at);
      seen.add(item);
      dump(dictOf(item.values), depth);
      seen.delete(item);
      return;
    }
    const isList = Array.isArray(item);
    if (!isList && !isDict(item))
      return fail(`Object of type ${typeName(item)} is not JSON serializable`, at);
    if (seen.has(item)) fail('Circular reference detected', at);
    seen.add(item);
    let entries: [unknown, unknown][];
    if (isList) {
      meter.visit((item as unknown[]).length, at);
      entries = (item as unknown[]).map((x) => [undefined, x]);
    } else {
      entries = dictEntries(item as Record<string, unknown>);
      if (sortKeys)
        entries = entries.sort(([a], [b]) => {
          const x = pyStr(a);
          const y = pyStr(b);
          meter.step(1, at);
          return x < y ? -1 : x > y ? 1 : 0;
        });
    }
    out.push(isList ? '[' : '{');
    entries.forEach(([k, v], i) => {
      if (i > 0) out.push(itemSep);
      if (indentText !== null) newline(depth + 1);
      if (!isList) {
        quote(typeof k === 'string' ? k : pyStr(k));
        out.push(keySep);
      }
      dump(v, depth + 1);
    });
    if (indentText !== null && entries.length > 0) newline(depth);
    out.push(isList ? ']' : '}');
    seen.delete(item);
  };
  dump(value, 0);
  return out.toString();
}

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&#34;',
  "'": '&#39;',
};
const ESCAPED = /[&<>"']/g;

function htmlEscape(value: string, at?: Position): string {
  meter.scan(value.length, at);
  let size = value.length;
  for (const match of value.matchAll(ESCAPED)) size += ESCAPES[match[0]]!.length - 1;
  meter.alloc(size, at);
  return value.replace(ESCAPED, (c) => ESCAPES[c]!);
}

/** Jinja's `wordcount`: the number of runs of word characters. */
function wordCount(value: string, at?: Position): number {
  meter.scan(value.length, at);
  let n = 0;
  for (const _ of value.matchAll(/[\p{L}\p{N}_]+/gu)) {
    n++;
    meter.visit(1, at);
  }
  return n;
}

type Fn = (args: unknown[], kwargs: Record<string, unknown>) => unknown;

/** `sep.join(items)`, each piece spent as it is written. */
function joinInto(items: readonly unknown[], sep: string, at?: Position): string {
  const out = new Writer(at);
  items.forEach((item, i) => {
    if (i > 0) out.push(sep);
    strInto(item, out);
  });
  return out.toString();
}

/** Bound methods on strings, lists, and dicts that templates call. */
function method(object: unknown, name: string): Callable | null {
  if (typeof object === 'string') {
    const s = object;
    const methods: Record<string, Fn> = {
      strip: ([chars]) => stripChars(s, chars, true, true),
      lstrip: ([chars]) => stripChars(s, chars, true, false),
      rstrip: ([chars]) => stripChars(s, chars, false, true),
      split: ([sep, maxsplit], kw) => pySplit(s, sep ?? kw.sep, maxsplit ?? kw.maxsplit),
      startswith: ([prefix]) =>
        (Array.isArray(prefix) ? prefix : [prefix]).some((p) => {
          const text = pyStr(p);
          meter.scan(text.length);
          return s.startsWith(text);
        }),
      endswith: ([suffix]) =>
        (Array.isArray(suffix) ? suffix : [suffix]).some((p) => {
          const text = pyStr(p);
          meter.scan(text.length);
          return s.endsWith(text);
        }),
      upper: () => mapCase(s, (x) => x.toUpperCase()),
      lower: () => mapCase(s, (x) => x.toLowerCase()),
      title: () => mapCase(s, title),
      capitalize: () => mapCase(s, capitalize),
      replace: ([old, replacement, count]) =>
        replaceCount(s, pyStr(old), pyStr(replacement), count),
      find: ([needle]) => {
        meter.scan(s.length);
        return s.indexOf(pyStr(needle));
      },
      count: ([needle]) => occurrences(s, pyStr(needle)),
      join: ([items]) => joinInto(iterate(items), s),
      format: (args) => {
        const out = new Writer();
        pySplit(s, '{}', undefined).forEach((piece, i) => {
          if (i > 0) strInto(args[i - 1], out);
          out.push(piece);
        });
        return out.toString();
      },
    };
    // Own properties only, so `constructor` or `__proto__` is not a method.
    return Object.hasOwn(methods, name) ? new Callable(name, methods[name]!) : null;
  }
  if (Array.isArray(object)) {
    const list = object;
    if (name === 'append') {
      return new Callable(name, ([item]) => {
        meter.allocItems(1);
        list.push(item);
        return null;
      });
    }
    if (name === 'index')
      return new Callable(name, ([item]) => list.findIndex((x) => pyEqual(x, item)));
    if (name === 'count') {
      return new Callable(name, ([item]) => {
        let n = 0;
        for (const x of list) if (pyEqual(x, item)) n++;
        return n;
      });
    }
    return null;
  }
  if (isDict(object)) {
    const dict = object;
    if (name === 'items') return new Callable(name, () => dictPairs(dict));
    if (name === 'keys') return new Callable(name, () => iterate(dict));
    if (name === 'values') {
      return new Callable(name, () => {
        const entries = dictEntries(dict);
        meter.allocItems(entries.length);
        return entries.map(([, v]) => v);
      });
    }
    if (name === 'get') {
      return new Callable(
        name,
        ([key, fallback]) => {
          const value = dictGet(dict, key);
          return value === UNDEFINED ? (fallback === undefined ? null : fallback) : value;
        },
        'existing',
      );
    }
  }
  return null;
}

/** A dict's `[key, value]` pairs: a new list of new two-item lists. */
function dictPairs(
  dict: Record<string, unknown> | Map<unknown, unknown>,
  at?: Position,
): unknown[] {
  const entries = dictEntries(dict);
  meter.allocItems((1 + 2 + LIST_OVERHEAD) * entries.length, at);
  return entries.map(([k, v]) => [k, v]);
}

/** `object.name`: an attribute, a method, or a key. */
function attribute(object: unknown, name: string): unknown {
  if (object instanceof Namespace)
    return object.values.has(name) ? object.values.get(name) : UNDEFINED;
  if (object instanceof LoopContext) return object.get(name);
  const bound = method(object, name);
  if (bound) return bound;
  return pyIndex(object, name);
}

/**
 * A getter for a filter's `attribute` argument: a dotted path of attribute
 * names and integer indices, parsed once rather than once per item.
 */
function attributeGetter(path: unknown): (item: unknown) => unknown {
  if (path === undefined || path === null || path === UNDEFINED) return (item) => item;
  const parts = pyStr(path)
    .split('.')
    .map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  return (item) => {
    meter.step();
    return parts.reduce<unknown>(
      (object, part) =>
        typeof part === 'number' ? pyIndex(object, part) : attribute(object, part),
      item,
    );
  };
}

/** Jinja's `ignore_case`: string keys compare lowercased unless case-sensitive. */
function caseKey(value: unknown, caseSensitive: boolean, at?: Position): unknown {
  if (caseSensitive || typeof value !== 'string') return value;
  return mapCase(value, (x) => x.toLowerCase(), at);
}

/**
 * A key under which equal hashable values collide, as Python's `set` sees
 * them: `True`, `1`, and `1.0` are one key. `undefined` for an unhashable
 * value (a list or dict).
 */
function hashKey(value: unknown): unknown {
  if (typeof value === 'boolean') return Number(value);
  if (Array.isArray(value) || isDict(value)) return undefined;
  return value;
}

function arg(
  args: readonly unknown[],
  kwargs: Record<string, unknown>,
  i: number,
  key: string,
  fallback: unknown,
): unknown {
  return i < args.length ? args[i] : Object.hasOwn(kwargs, key) ? kwargs[key] : fallback;
}

/**
 * What filters may call back into: the dispatchers, so a filter that applies
 * another filter or a test (`map`, `select`, …) is charged as if the
 * template had applied it.
 */
interface FilterEnv {
  filter(
    name: string,
    value: unknown,
    args: unknown[],
    kwargs: Record<string, unknown>,
    at: Position,
  ): unknown;
  test(name: string, value: unknown, args: unknown[], at: Position): boolean;
}

/** A filter implementation and what it returns; see {@link Returns}. */
interface FilterSpec {
  readonly returns: Returns;
  readonly run: (
    value: unknown,
    args: unknown[],
    kwargs: Record<string, unknown>,
    env: FilterEnv,
    at: Position,
  ) => unknown;
}

function sortItems(
  items: readonly unknown[],
  key: (item: unknown) => unknown,
  reverse: boolean,
  at: Position,
): unknown[] {
  // The keys, an order over them, and the result.
  meter.allocItems(3 * items.length, at);
  const keys = items.map(key);
  const order = keys.map((_, i) => i);
  // Negating the comparison rather than reversing afterwards keeps equal
  // items in their original order, as Python's `reverse=True` does.
  const sign = reverse ? -1 : 1;
  order.sort((x, y) => sign * pyCompare(keys[x], keys[y], at));
  return order.map((i) => items[i]);
}

const FILTERS: Record<string, FilterSpec> = Object.assign(Object.create(null), {
  safe: { returns: 'existing', run: (value) => value },
  string: { returns: 'new', run: (value) => pyStr(value) },
  escape: { returns: 'new', run: (value, _a, _k, _e, at) => htmlEscape(pyStr(value), at) },
  trim: {
    returns: 'new',
    run: (value, args, kwargs, _e, at) =>
      stripChars(pyStr(value), arg(args, kwargs, 0, 'chars', undefined), true, true, at),
  },
  upper: {
    returns: 'new',
    run: (value, _a, _k, _e, at) => mapCase(pyStr(value), (x) => x.toUpperCase(), at),
  },
  lower: {
    returns: 'new',
    run: (value, _a, _k, _e, at) => mapCase(pyStr(value), (x) => x.toLowerCase(), at),
  },
  capitalize: {
    returns: 'new',
    run: (value, _a, _k, _e, at) => mapCase(pyStr(value), capitalize, at),
  },
  title: { returns: 'new', run: (value, _a, _k, _e, at) => mapCase(pyStr(value), title, at) },
  replace: {
    returns: 'new',
    run: (value, args, kwargs, _e, at) =>
      replaceCount(
        pyStr(value),
        pyStr(arg(args, kwargs, 0, 'old', '')),
        pyStr(arg(args, kwargs, 1, 'new', '')),
        arg(args, kwargs, 2, 'count', undefined),
        at,
      ),
  },
  center: {
    returns: 'new',
    run: (value, args, kwargs, _e, at) => {
      const width = toInt(arg(args, kwargs, 0, 'width', 80));
      const text = pyStr(value);
      meter.alloc(Math.max(width, text.length), at);
      const total = Math.max(0, width - text.length);
      const left = Math.floor(total / 2) + (total % 2 && width % 2 ? 1 : 0);
      return ' '.repeat(left) + text + ' '.repeat(total - left);
    },
  },
  indent: {
    returns: 'new',
    run: (value, args, kwargs, _e, at) => {
      const width = arg(args, kwargs, 0, 'width', 4);
      const padWidth = typeof width === 'string' ? width.length : Math.max(0, toInt(width));
      const first = truthy(arg(args, kwargs, 1, 'first', false));
      const blank = truthy(arg(args, kwargs, 2, 'blank', false));
      const text = pyStr(value);
      const lines = occurrences(text, '\n', at) + 1;
      // The pad, the list of lines, and the result, in which at most every
      // line gains the pad.
      meter.allocItems(lines, at);
      meter.alloc(padWidth + text.length + lines * padWidth, at);
      const pad = typeof width === 'string' ? width : ' '.repeat(padWidth);
      return text
        .split('\n')
        .map((line, i) =>
          (i === 0 && !first) || (!blank && i > 0 && line.trim() === '') ? line : pad + line,
        )
        .join('\n');
    },
  },
  wordcount: { returns: 'existing', run: (value, _a, _k, _e, at) => wordCount(pyStr(value), at) },
  length: { returns: 'existing', run: (value, _a, _k, _e, at) => length(value, at) },
  first: {
    returns: 'existing',
    run: (value, _a, _k, _e, at) => {
      if (typeof value === 'string') return codePointAt(value, 0) ?? UNDEFINED;
      return iterate(value, at)[0] ?? UNDEFINED;
    },
  },
  last: {
    returns: 'existing',
    run: (value, _a, _k, _e, at) => {
      if (typeof value === 'string') {
        const n = codePointLength(value);
        return n ? codePointAt(value, n - 1) : UNDEFINED;
      }
      const items = iterate(value, at);
      return items.length ? items[items.length - 1] : UNDEFINED;
    },
  },
  list: {
    returns: 'new',
    run: (value, _a, _k, _e, at) => {
      if (typeof value === 'string' || isDict(value)) return iterate(value, at);
      const items = iterate(value, at);
      meter.allocItems(items.length, at);
      return [...items];
    },
  },
  reverse: {
    returns: 'new',
    run: (value, _a, _k, _e, at) => {
      if (typeof value === 'string') {
        const chars = codePoints(value, at);
        meter.alloc(chars.length, at);
        return chars.reverse().join('');
      }
      const items = iterate(value, at);
      meter.allocItems(items.length, at);
      return [...items].reverse();
    },
  },
  join: {
    returns: 'new',
    run: (value, args, kwargs, _e, at) => {
      const get = attributeGetter(arg(args, kwargs, 1, 'attribute', undefined));
      const items = iterate(value, at);
      meter.allocItems(items.length, at);
      return joinInto(items.map(get), pyStr(arg(args, kwargs, 0, 'd', '')), at);
    },
  },
  default: {
    returns: 'existing',
    run: (value, args, kwargs) => {
      const fallback = arg(args, kwargs, 0, 'default_value', '');
      const boolean = truthy(arg(args, kwargs, 1, 'boolean', false));
      return value === UNDEFINED || (boolean && !truthy(value)) ? fallback : value;
    },
  },
  items: {
    returns: 'new',
    run: (value, _a, _k, _e, at) => {
      if (value === UNDEFINED) return [];
      if (!isDict(value)) fail(`items filter needs a mapping, not ${typeName(value)}`, at);
      return dictPairs(value, at);
    },
  },
  dictsort: {
    returns: 'new',
    run: (value, args, kwargs, _e, at) => {
      if (!isDict(value)) fail(`dictsort needs a mapping, not ${typeName(value)}`, at);
      const caseSensitive = truthy(arg(args, kwargs, 0, 'case_sensitive', false));
      const byValue = arg(args, kwargs, 1, 'by', 'key') === 'value';
      const reverse = truthy(arg(args, kwargs, 2, 'reverse', false));
      return sortItems(
        dictPairs(value, at),
        (pair) => caseKey((pair as unknown[])[byValue ? 1 : 0], caseSensitive, at),
        reverse,
        at,
      );
    },
  },
  sort: {
    returns: 'new',
    run: (value, args, kwargs, _e, at) => {
      const reverse = truthy(arg(args, kwargs, 0, 'reverse', false));
      const caseSensitive = truthy(arg(args, kwargs, 1, 'case_sensitive', false));
      const get = attributeGetter(arg(args, kwargs, 2, 'attribute', undefined));
      return sortItems(
        iterate(value, at),
        (item) => caseKey(get(item), caseSensitive, at),
        reverse,
        at,
      );
    },
  },
  unique: {
    returns: 'new',
    run: (value, args, kwargs, _e, at) => {
      const caseSensitive = truthy(arg(args, kwargs, 0, 'case_sensitive', false));
      const get = attributeGetter(arg(args, kwargs, 1, 'attribute', undefined));
      const items = iterate(value, at);
      // The result and the set of keys seen are each at most the input.
      meter.allocItems(2 * items.length, at);
      const seen = new Set<unknown>();
      // Lists and dicts are unhashable in Python; they are compared one by
      // one, each comparison charged.
      const unhashable: unknown[] = [];
      const out: unknown[] = [];
      for (const item of items) {
        meter.step(1, at);
        const key = caseKey(get(item), caseSensitive, at);
        const hashed = hashKey(key);
        if (hashed !== undefined) {
          if (seen.has(hashed)) continue;
          seen.add(hashed);
        } else {
          if (unhashable.some((other) => pyEqual(other, key))) continue;
          unhashable.push(key);
        }
        out.push(item);
      }
      return out;
    },
  },
  map: {
    returns: 'new',
    run: (value, args, kwargs, env, at) => {
      const items = iterate(value, at);
      meter.allocItems(items.length, at);
      if (Object.hasOwn(kwargs, 'attribute')) {
        const get = attributeGetter(kwargs.attribute);
        const fallback = kwargs.default;
        return items.map((item) => {
          const found = get(item);
          return found === UNDEFINED && fallback !== undefined ? fallback : found;
        });
      }
      const name = pyStr(args[0]);
      const rest = args.slice(1);
      return items.map((item) => env.filter(name, item, rest, kwargs, at));
    },
  },
  select: { returns: 'new', run: (v, a, _k, env, at) => selectItems(v, a, env, at, true) },
  reject: { returns: 'new', run: (v, a, _k, env, at) => selectItems(v, a, env, at, false) },
  selectattr: {
    returns: 'new',
    run: (v, a, _k, env, at) => selectItems(v, a.slice(1), env, at, true, a[0]),
  },
  rejectattr: {
    returns: 'new',
    run: (v, a, _k, env, at) => selectItems(v, a.slice(1), env, at, false, a[0]),
  },
  attr: { returns: 'existing', run: (value, args) => attribute(value, pyStr(args[0])) },
  sum: {
    returns: 'existing',
    run: (value, args, kwargs, _e, at) => {
      const get = attributeGetter(arg(args, kwargs, 0, 'attribute', undefined));
      let total = arg(args, kwargs, 1, 'start', 0);
      for (const item of iterate(value, at)) {
        meter.step(1, at);
        const addend = get(item);
        total =
          numeric(total) && numeric(addend)
            ? Number(total) + Number(addend)
            : fail(
                `unsupported operand types for +: '${typeName(total)}' and '${typeName(addend)}'`,
                at,
              );
      }
      return total;
    },
  },
  max: { returns: 'existing', run: (v, a, k, _e, at) => extreme(v, a, k, at, 1) },
  min: { returns: 'existing', run: (v, a, k, _e, at) => extreme(v, a, k, at, -1) },
  abs: {
    returns: 'existing',
    run: (value, _a, _k, _e, at) => Math.abs(toNumber(value, 'abs()', at)),
  },
  int: {
    returns: 'existing',
    run: (value, args, kwargs) => toInt(value, toInt(arg(args, kwargs, 0, 'default', 0))),
  },
  float: {
    returns: 'existing',
    run: (value, args, kwargs) => {
      if (typeof value === 'string') meter.scan(value.length);
      const number =
        typeof value === 'string' ? Number(value.trim()) : numeric(value) ? Number(value) : NaN;
      return Number.isNaN(number) ? arg(args, kwargs, 0, 'default', 0) : number;
    },
  },
  round: {
    returns: 'existing',
    run: (value, args, kwargs, _e, at) => {
      const precision = toInt(arg(args, kwargs, 0, 'precision', 0));
      const how = arg(args, kwargs, 1, 'method', 'common');
      const scale = 10 ** precision;
      const scaled = toNumber(value, 'round()', at) * scale;
      const rounded =
        how === 'ceil'
          ? Math.ceil(scaled)
          : how === 'floor'
            ? Math.floor(scaled)
            : Math.sign(scaled) * Math.round(Math.abs(scaled));
      return rounded / scale;
    },
  },
  batch: {
    returns: 'new',
    run: (value, args, _k, _e, at) => {
      const size = Math.max(1, toInt(args[0]));
      const items = iterate(value, at);
      const batches = Math.ceil(items.length / size);
      const fill = args.length > 1 && items.length % size ? size - (items.length % size) : 0;
      // The fill is spent before it is built: `size` is arbitrary.
      meter.allocItems(batches * (1 + LIST_OVERHEAD) + items.length + fill, at);
      const out: unknown[][] = [];
      for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
      for (let i = 0; i < fill; i++) out[out.length - 1]!.push(args[1]);
      return out;
    },
  },
  tojson: {
    returns: 'new',
    run: (value, args, kwargs, _e, at) =>
      toJson(
        value,
        arg(args, kwargs, 0, 'indent', undefined),
        kwargs.separators,
        truthy(kwargs.sort_keys ?? false),
        truthy(kwargs.ensure_ascii ?? false),
        at,
      ),
  },
} satisfies Record<string, FilterSpec>);
FILTERS.e = FILTERS.escape!;
FILTERS.d = FILTERS.default!;
FILTERS.count = FILTERS.length!;

/** `select`, `reject`, `selectattr`, and `rejectattr`. */
function selectItems(
  value: unknown,
  args: unknown[],
  env: FilterEnv,
  at: Position,
  keep: boolean,
  path?: unknown,
): unknown[] {
  const items = iterate(value, at);
  meter.allocItems(items.length, at);
  const get = path === undefined ? (item: unknown) => item : attributeGetter(path);
  const [testName, ...testArgs] = args;
  return items.filter((item) => {
    const subject = get(item);
    const passed =
      testName === undefined || testName === UNDEFINED
        ? (meter.step(1, at), truthy(subject))
        : env.test(pyStr(testName), subject, testArgs, at);
    return passed === keep;
  });
}

/** `max` (`sign` 1) and `min` (`sign` -1). */
function extreme(
  value: unknown,
  args: unknown[],
  kwargs: Record<string, unknown>,
  at: Position,
  sign: number,
): unknown {
  const items = iterate(value, at);
  if (items.length === 0) return UNDEFINED;
  const caseSensitive = truthy(arg(args, kwargs, 0, 'case_sensitive', false));
  const get = attributeGetter(arg(args, kwargs, 1, 'attribute', undefined));
  const key = (item: unknown): unknown => caseKey(get(item), caseSensitive, at);
  let best = items[0];
  let bestKey = key(best);
  for (let i = 1; i < items.length; i++) {
    const itemKey = key(items[i]);
    if (sign * pyCompare(itemKey, bestKey, at) > 0) {
      best = items[i];
      bestKey = itemKey;
    }
  }
  return best;
}

type TestFn = (value: unknown, args: unknown[], at: Position) => boolean;

/** Whether a string is unchanged by a case mapping; the mapping is charged. */
function caseStable(value: unknown, map: (value: string) => string, at: Position): boolean {
  return typeof value === 'string' && value === mapCase(value, map, at);
}

const TESTS: Record<string, TestFn> = Object.assign(Object.create(null), {
  defined: (value) => value !== UNDEFINED,
  undefined: (value) => value === UNDEFINED,
  none: (value) => value === null,
  boolean: (value) => typeof value === 'boolean',
  true: (value) => value === true,
  false: (value) => value === false,
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number',
  integer: (value) => typeof value === 'number' && Number.isInteger(value),
  float: (value) => typeof value === 'number' && !Number.isInteger(value),
  mapping: (value) => isDict(value) || value instanceof Namespace,
  sequence: (value) => Array.isArray(value) || typeof value === 'string' || isDict(value),
  iterable: (value) => Array.isArray(value) || typeof value === 'string' || isDict(value),
  callable: (value) => value instanceof Callable,
  lower: (value, _args, at) => caseStable(value, (x) => x.toLowerCase(), at),
  upper: (value, _args, at) => caseStable(value, (x) => x.toUpperCase(), at),
  even: (value) => toInt(value) % 2 === 0,
  odd: (value) => Math.abs(toInt(value) % 2) === 1,
  divisibleby: (value, [n]) => toInt(n) !== 0 && toInt(value) % toInt(n) === 0,
  sameas: (value, [other]) => value === other,
  in: (value, [container], at) => contains(container, value, at),
  eq: (value, [other]) => pyEqual(value, other),
  ne: (value, [other]) => !pyEqual(value, other),
  lt: (value, [other], at) => pyCompare(value, other, at) < 0,
  gt: (value, [other], at) => pyCompare(value, other, at) > 0,
  le: (value, [other], at) => pyCompare(value, other, at) <= 0,
  ge: (value, [other], at) => pyCompare(value, other, at) >= 0,
} satisfies Record<string, TestFn>);
for (const [alias, name] of [
  ['equalto', 'eq'],
  ['==', 'eq'],
  ['!=', 'ne'],
  ['lessthan', 'lt'],
  ['<', 'lt'],
  ['greaterthan', 'gt'],
  ['>', 'gt'],
  ['<=', 'le'],
  ['>=', 'ge'],
] as const)
  TESTS[alias] = TESTS[name]!;

/** One render. */
class Renderer {
  readonly #limits: RenderLimits;
  #depth = 0;
  #nesting = 0;
  #output = 0;
  readonly #root: Scope;
  readonly #globals: Map<string, unknown>;
  readonly #env: FilterEnv = {
    filter: (name, value, args, kwargs, at) => this.#invokeFilter(name, value, args, kwargs, at),
    test: (name, value, args, at) => this.#invokeTest(name, value, args, at),
  };

  constructor(
    context: Record<string, unknown>,
    globals: Record<string, unknown>,
    limits: RenderLimits,
  ) {
    this.#limits = limits;
    this.#globals = new Map(Object.entries(builtinGlobals()));
    const seen = new Map<object, unknown>();
    for (const [name, value] of Object.entries(globals))
      this.#globals.set(name, importValue(value, name, seen));
    this.#root = new Map(
      Object.entries(context).map(([name, value]) => [name, importValue(value, name, seen)]),
    );
  }

  render(nodes: readonly TemplateNode[]): string {
    const out: string[] = [];
    try {
      this.#block(nodes, [this.#root], out);
    } catch (error) {
      if (error === BREAK || error === CONTINUE) fail("'break' or 'continue' outside a loop");
      throw asJinjaError(error);
    }
    return out.join('');
  }

  // Counts one level of block or expression nesting. The caller decrements
  // on return; a throw ends the render, except break and continue, after
  // which #for restores the count, so no try/finally is needed on this path.
  #enter(at?: Position): void {
    if (++this.#nesting > MAX_NESTING)
      fail(`template nested deeper than ${MAX_NESTING} levels`, at);
  }

  #emit(out: string[], text: string, at?: Position): void {
    this.#output += text.length;
    if (this.#output > this.#limits.maxOutput)
      fail(`template output exceeded ${this.#limits.maxOutput} characters`, at);
    out.push(text);
  }

  #lookup(scopes: Scope[], name: string): unknown {
    for (let i = scopes.length - 1; i >= 0; i--) {
      if (scopes[i]!.has(name)) return scopes[i]!.get(name);
    }
    return this.#globals.has(name) ? this.#globals.get(name) : UNDEFINED;
  }

  #assign(scopes: Scope[], target: SetTarget, value: unknown, at: Position): void {
    const scope = scopes[scopes.length - 1]!;
    if (target.k === 'attr') {
      const object = this.#lookup(scopes, target.object);
      if (!(object instanceof Namespace))
        fail(`cannot assign attribute on non-namespace object '${target.object}'`, at);
      object.values.set(target.name, value);
      return;
    }
    if (target.names.length === 1) {
      scope.set(target.names[0]!, value);
      return;
    }
    const items = iterate(value, at);
    if (items.length !== target.names.length)
      fail(`cannot unpack ${items.length} values into ${target.names.length}`, at);
    target.names.forEach((name, i) => scope.set(name, items[i]));
  }

  #block(nodes: readonly TemplateNode[], scopes: Scope[], out: string[]): void {
    this.#enter();
    this.#blockNodes(nodes, scopes, out);
    this.#nesting--;
  }

  #blockNodes(nodes: readonly TemplateNode[], scopes: Scope[], out: string[]): void {
    for (const node of nodes) {
      meter.step();
      switch (node.k) {
        case 'text':
          this.#emit(out, node.value);
          break;
        case 'output':
          this.#emit(out, pyStr(this.#eval(node.value, scopes)), node.at);
          break;
        case 'if': {
          const branch = node.branches.find((b) => truthy(this.#eval(b.test, scopes)));
          this.#block(branch ? branch.body : node.otherwise, scopes, out);
          break;
        }
        case 'for':
          this.#for(node, scopes, out);
          break;
        case 'set':
          this.#assign(scopes, node.target, this.#eval(node.value, scopes), node.at);
          break;
        case 'setBlock': {
          const captured: string[] = [];
          this.#block(node.body, scopes, captured);
          let value: unknown = captured.join('');
          for (const filter of node.filters) value = this.#applyFilter(filter, value, scopes);
          this.#assign(scopes, node.target, value, node.at);
          break;
        }
        case 'macro':
          scopes[scopes.length - 1]!.set(node.name, this.#macro(node));
          break;
        case 'filterBlock': {
          const captured: string[] = [];
          this.#block(node.body, scopes, captured);
          let value: unknown = captured.join('');
          for (const filter of node.filters) value = this.#applyFilter(filter, value, scopes);
          this.#emit(out, pyStr(value));
          break;
        }
        case 'break':
          throw BREAK;
        case 'continue':
          throw CONTINUE;
      }
    }
  }

  #for(node: Extract<TemplateNode, { k: 'for' }>, scopes: Scope[], out: string[]): void {
    const source = this.#eval(node.iterable, scopes);
    let items = isDict(source) ? iterate(source) : iterate(source, node.at);
    if (node.filter) {
      meter.allocItems(items.length, node.at);
      items = items.filter((item) => {
        const scope: Scope = new Map();
        this.#bindTargets(scope, node.targets, item, node.at);
        return truthy(this.#eval(node.filter!, [...scopes, scope]));
      });
    }
    if (items.length === 0) {
      this.#block(node.otherwise, scopes, out);
      return;
    }
    const loop = new LoopContext(items);
    const nesting = this.#nesting;
    for (let i = 0; i < items.length; i++) {
      meter.step(1, node.at);
      loop.index0 = i;
      const scope: Scope = new Map([['loop', loop]]);
      this.#bindTargets(scope, node.targets, items[i], node.at);
      try {
        this.#block(node.body, [...scopes, scope], out);
      } catch (error) {
        if (error !== BREAK && error !== CONTINUE) throw error;
        this.#nesting = nesting;
        if (error === BREAK) break;
      }
    }
  }

  #bindTargets(scope: Scope, targets: readonly string[], item: unknown, at: Position): void {
    if (targets.length === 1) {
      scope.set(targets[0]!, item);
      return;
    }
    const parts = iterate(item, at);
    if (parts.length !== targets.length)
      fail(`cannot unpack ${parts.length} values into ${targets.length}`, at);
    targets.forEach((name, i) => scope.set(name, parts[i]));
  }

  #macro(node: Extract<TemplateNode, { k: 'macro' }>): Callable {
    return new Callable(node.name, (args, kwargs) => {
      if (++this.#depth > MAX_DEPTH) fail(`macro calls nested deeper than ${MAX_DEPTH}`);
      try {
        const scope: Scope = new Map();
        node.params.forEach((param, i) => {
          let value: unknown =
            i < args.length
              ? args[i]
              : Object.hasOwn(kwargs, param.name)
                ? kwargs[param.name]
                : UNDEFINED;
          if (value === UNDEFINED && param.fallback)
            value = this.#eval(param.fallback, [this.#root, scope]);
          scope.set(param.name, value);
        });
        scope.set('varargs', args.slice(node.params.length));
        scope.set(
          'kwargs',
          dictOf(Object.entries(kwargs).filter(([k]) => !node.params.some((p) => p.name === k))),
        );
        const captured: string[] = [];
        this.#block(node.body, [this.#root, scope], captured);
        return captured.join('');
      } finally {
        this.#depth--;
      }
    });
  }

  /** The one dispatcher for calls: macros, globals, and methods. */
  #call(callee: unknown, args: unknown[], kwargs: Record<string, unknown>, at: Position): unknown {
    if (!(callee instanceof Callable)) fail(`'${typeName(callee)}' object is not callable`, at);
    if (++this.#depth > MAX_DEPTH) fail(`calls nested deeper than ${MAX_DEPTH}`, at);
    meter.step(1, at);
    const before = meter.allocated;
    try {
      const result = callee.call(args, kwargs);
      if (callee.returns === 'new') settle(result, before, at);
      return result;
    } catch (error) {
      if (error instanceof JinjaError) throw error;
      return fail(`${callee.name}: ${error instanceof Error ? error.message : String(error)}`, at);
    } finally {
      this.#depth--;
    }
  }

  /**
   * The one dispatcher for filters, whether a template applies them or
   * another filter does (`map`).
   */
  #invokeFilter(
    name: string,
    value: unknown,
    args: unknown[],
    kwargs: Record<string, unknown>,
    at: Position,
  ): unknown {
    meter.step(1, at);
    const spec = FILTERS[name];
    if (spec === undefined) return fail(`unknown filter '${name}'`, at);
    const before = meter.allocated;
    const result = spec.run(value, args, kwargs, this.#env, at);
    // A filter that returns its input allocated nothing.
    if (spec.returns === 'new' && result !== value) settle(result, before, at);
    return result;
  }

  /**
   * The one dispatcher for tests, whether a template applies them or a
   * filter does (`select`).
   */
  #invokeTest(name: string, value: unknown, args: unknown[], at: Position): boolean {
    meter.step(1, at);
    const test = TESTS[name];
    if (test === undefined) return fail(`unknown test '${name}'`, at);
    return test(value, args, at);
  }

  #arguments(
    args: readonly Expr[],
    kwargs: readonly (readonly [string, Expr])[],
    scopes: Scope[],
  ): [unknown[], Record<string, unknown>] {
    return [
      args.map((arg) => this.#eval(arg, scopes)),
      dictOf(kwargs.map(([k, v]) => [k, this.#eval(v, scopes)])),
    ];
  }

  #applyFilter(filter: Expr, value: unknown, scopes: Scope[]): unknown {
    const f = filter as Extract<Expr, { k: 'filter' }>;
    const [args, kwargs] = this.#arguments(f.args, f.kwargs, scopes);
    return this.#invokeFilter(f.name, value, args, kwargs, f.at);
  }

  #eval(expr: Expr, scopes: Scope[]): unknown {
    meter.step();
    this.#enter('at' in expr ? expr.at : undefined);
    const value = this.#evalNode(expr, scopes);
    this.#nesting--;
    return value;
  }

  #evalNode(expr: Expr, scopes: Scope[]): unknown {
    switch (expr.k) {
      case 'literal':
        return expr.value;
      case 'name':
        return this.#lookup(scopes, expr.name);
      case 'list':
        return expr.items.map((item) => this.#eval(item, scopes));
      case 'tuple':
        return expr.items.map((item) => this.#eval(item, scopes));
      case 'dict': {
        const dict = newDict();
        for (const [key, value] of expr.pairs)
          dict[pyStr(this.#eval(key, scopes))] = this.#eval(value, scopes);
        return dict;
      }
      case 'attr':
        return attribute(this.#eval(expr.object, scopes), expr.name);
      case 'index': {
        const object = this.#eval(expr.object, scopes);
        const key = this.#eval(expr.index, scopes);
        const value = pyIndex(object, key);
        return value === UNDEFINED && typeof key === 'string' ? attribute(object, key) : value;
      }
      case 'slice':
        return pySlice(
          this.#eval(expr.object, scopes),
          expr.start ? this.#eval(expr.start, scopes) : null,
          expr.stop ? this.#eval(expr.stop, scopes) : null,
          expr.step ? this.#eval(expr.step, scopes) : null,
        );
      case 'call': {
        const callee = this.#eval(expr.callee, scopes);
        const [args, kwargs] = this.#arguments(expr.args, expr.kwargs, scopes);
        return this.#call(callee, args, kwargs, expr.at);
      }
      case 'filter':
        return this.#applyFilter(expr, this.#eval(expr.value, scopes), scopes);
      case 'test': {
        const value = this.#eval(expr.value, scopes);
        const args = expr.args.map((arg) => this.#eval(arg, scopes));
        const result = this.#invokeTest(expr.name, value, args, expr.at);
        return expr.negate ? !result : result;
      }
      case 'unary': {
        const value = this.#eval(expr.value, scopes);
        if (expr.op === 'not') return !truthy(value);
        if (typeof value !== 'number')
          fail(`bad operand type for unary ${expr.op}: '${typeName(value)}'`);
        return expr.op === '-' ? -value : value;
      }
      case 'binary':
        return this.#binary(expr, scopes);
      case 'cond':
        return truthy(this.#eval(expr.test, scopes))
          ? this.#eval(expr.then, scopes)
          : expr.otherwise
            ? this.#eval(expr.otherwise, scopes)
            : UNDEFINED;
    }
  }

  #binary(expr: Extract<Expr, { k: 'binary' }>, scopes: Scope[]): unknown {
    if (expr.op === 'and') {
      const left = this.#eval(expr.left, scopes);
      return truthy(left) ? this.#eval(expr.right, scopes) : left;
    }
    if (expr.op === 'or') {
      const left = this.#eval(expr.left, scopes);
      return truthy(left) ? left : this.#eval(expr.right, scopes);
    }
    const a = this.#eval(expr.left, scopes);
    const b = this.#eval(expr.right, scopes);
    const at = expr.at;
    const numbers =
      (typeof a === 'number' || typeof a === 'boolean') &&
      (typeof b === 'number' || typeof b === 'boolean');
    switch (expr.op) {
      case '==':
        return pyEqual(a, b);
      case '!=':
        return !pyEqual(a, b);
      case '<':
        return pyCompare(a, b, at) < 0;
      case '>':
        return pyCompare(a, b, at) > 0;
      case '<=':
        return pyCompare(a, b, at) <= 0;
      case '>=':
        return pyCompare(a, b, at) >= 0;
      case 'in':
        return contains(b, a, at);
      case 'not in':
        return !contains(b, a, at);
      case '~': {
        const out = new Writer(at);
        strInto(a, out);
        strInto(b, out);
        return out.toString();
      }
      case '+':
        if (numbers) return Number(a) + Number(b);
        if (
          (typeof a === 'string' && typeof b === 'string') ||
          (Array.isArray(a) && Array.isArray(b))
        ) {
          if (typeof a === 'string') meter.alloc(a.length + b.length, at);
          else meter.allocItems(a.length + b.length, at);
          return typeof a === 'string' ? a + b : [...(a as unknown[]), ...(b as unknown[])];
        }
        break;
      case '-':
        if (numbers) return Number(a) - Number(b);
        break;
      case '*':
        if (numbers) return Number(a) * Number(b);
        if ((typeof a === 'string' || Array.isArray(a)) && typeof b === 'number')
          return repeat(a, b, at);
        break;
      case '/':
        if (numbers) {
          if (Number(b) === 0) fail('division by zero', at);
          return Number(a) / Number(b);
        }
        break;
      case '//':
        if (numbers) {
          if (Number(b) === 0) fail('integer division or modulo by zero', at);
          return Math.floor(Number(a) / Number(b));
        }
        break;
      case '%':
        if (numbers) {
          if (Number(b) === 0) fail('integer division or modulo by zero', at);
          const r = Number(a) % Number(b);
          return r !== 0 && r < 0 !== Number(b) < 0 ? r + Number(b) : r;
        }
        break;
      case '**':
        if (numbers) return Number(a) ** Number(b);
        break;
    }
    return fail(
      `unsupported operand types for ${expr.op}: '${typeName(a)}' and '${typeName(b)}'`,
      at,
    );
  }
}

/** `sequence * count`, spent before it is built. */
function repeat(sequence: string | unknown[], count: number, at: Position): string | unknown[] {
  const times = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
  // An empty sequence or count builds nothing, however large the other is.
  if (sequence.length === 0 || times === 0) return typeof sequence === 'string' ? '' : [];
  if (typeof sequence === 'string') meter.alloc(sequence.length * times, at);
  else meter.allocItems(sequence.length * times, at);
  if (typeof sequence === 'string') return sequence.repeat(times);
  const out: unknown[] = [];
  for (let i = 0; i < times; i++) for (const item of sequence) out.push(item);
  return out;
}

function contains(container: unknown, item: unknown, at: Position): boolean {
  if (typeof container === 'string') {
    if (typeof item !== 'string')
      fail(`'in <string>' requires string as left operand, not ${typeName(item)}`, at);
    meter.scan(container.length + item.length, at);
    return container.includes(item);
  }
  if (Array.isArray(container)) return container.some((x) => pyEqual(x, item));
  if (isDict(container)) return dictGet(container, item) !== UNDEFINED;
  if (container instanceof Namespace) return typeof item === 'string' && container.values.has(item);
  if (container === UNDEFINED) return false;
  return fail(`argument of type '${typeName(container)}' is not iterable`, at);
}

/** Copies the entries of each dict in `sources`, then `extra`, into `into`. */
function mergeEntries(
  sources: readonly unknown[],
  extra: Record<string, unknown>,
  into: (key: string, value: unknown) => void,
): void {
  for (const source of sources) {
    if (!isDict(source)) continue;
    meter.allocItems(dictSize(source));
    for (const [k, v] of dictEntries(source)) into(String(k), v);
  }
  meter.allocItems(Object.keys(extra).length);
  for (const [k, v] of Object.entries(extra)) into(k, v);
}

function builtinGlobals(): Record<string, unknown> {
  return {
    range: new Callable('range', (args) => {
      const [a, b, c] = args.map((x) => toInt(x));
      const [start, stop, step] =
        args.length === 1 ? [0, a!, 1] : [a!, b!, args.length > 2 ? c! : 1];
      if (step === 0) throw new Error('range() arg 3 must not be zero');
      const count = Math.max(0, Math.ceil((stop - start) / step));
      if (count > 1_000_000) throw new Error('range() is too large');
      meter.allocItems(count);
      return Array.from({ length: count }, (_, i) => start + i * step);
    }),
    namespace: new Callable('namespace', (args, kwargs) => {
      const ns = new Namespace();
      mergeEntries(args, kwargs, (k, v) => ns.values.set(k, v));
      return ns;
    }),
    dict: new Callable('dict', (args, kwargs) => {
      const out = newDict();
      mergeEntries(args, kwargs, (k, v) => {
        out[k] = v;
      });
      return out;
    }),
    raise_exception: new Callable('raise_exception', (args) => {
      throw new JinjaError(pyStr(args[0] ?? 'raise_exception called'));
    }),
  };
}

/**
 * A caller's value as template data: lists and dicts are copied (dicts with
 * no prototype), so rendering never mutates or reaches through caller
 * objects, and functions become callables whose results are imported too.
 * `seen` keeps shared and cyclic references shared and cyclic in the copy.
 */
function importValue(value: unknown, name: string, seen: Map<object, unknown>): unknown {
  if (typeof value === 'function') {
    const fn = value as Fn;
    return new Callable(name, (args, kwargs) => importValue(fn(args, kwargs), name, new Map()));
  }
  if (value === null || typeof value !== 'object' || value instanceof Callable) return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const item of value) copy.push(importValue(item, name, seen));
    return copy;
  }
  if (value instanceof Map) {
    const copy = new Map<unknown, unknown>();
    seen.set(value, copy);
    for (const [k, v] of value) copy.set(k, importValue(v, String(k), seen));
    return copy;
  }
  if (!isDict(value)) return value;
  const source = value as Record<string, unknown>;
  const copy = newDict();
  seen.set(value, copy);
  for (const key of Object.keys(source)) copy[key] = importValue(source[key], key, seen);
  return copy;
}

/** Render parsed `nodes` with `context`, `globals`, and `limits`. */
export function evaluateTemplate(
  nodes: readonly TemplateNode[],
  context: Record<string, unknown>,
  globals: Record<string, unknown>,
  limits: RenderLimits,
): string {
  const outer = meter;
  meter = new Meter(limits.maxSteps, limits.maxAllocation);
  try {
    return new Renderer(context, globals, limits).render(nodes);
  } catch (error) {
    throw asJinjaError(error);
  } finally {
    meter = outer;
  }
}
