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
 * Templates are untrusted input. Every node and expression evaluated counts
 * one step; the output, call depth, and nesting depth are bounded; and every
 * operation that builds a string or list is charged against an allocation
 * budget, checked before an operation whose size depends on its arguments
 * (`*`, `center`, `indent`, `join`, `tojson`, …) allocates. So no
 * template can run forever, exhaust memory, or overflow the stack: each limit
 * throws a {@link JinjaError}. Rendering never mutates caller data: the
 * context and global values are copied at the boundary, into dicts without a
 * prototype.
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
 * Characters and list items a render may still allocate. Rendering is
 * synchronous, so the active budget lives here for the length of one render;
 * {@link evaluateTemplate} saves and restores it, so a global that renders
 * another template re-entrantly gets its own.
 */
class Budget {
  readonly max: number;
  used = 0;
  constructor(max: number) {
    this.max = max;
  }

  /** Throws unless `size` more units fit, without spending them. */
  check(size: number, at?: Position): void {
    if (!(this.used + size <= this.max))
      fail(`template exceeded its allocation budget of ${this.max} characters and list items`, at);
  }

  spend(size: number, at?: Position): void {
    this.check(size, at);
    this.used += size;
  }
}

let budget = new Budget(Infinity);

/** Charges a new string or list against the budget. */
function charge<T>(value: T, at?: Position): T {
  if (typeof value === 'string' || Array.isArray(value)) budget.spend(value.length, at);
  return value;
}

/** A string built in pieces, checked against the budget as it grows. */
class Writer {
  readonly #parts: string[] = [];
  #size = 0;
  readonly #at: Position | undefined;
  constructor(at?: Position) {
    this.#at = at;
  }

  push(text: string): void {
    this.#size += text.length;
    budget.check(this.#size, this.#at);
    this.#parts.push(text);
  }

  toString(): string {
    return this.#parts.join('');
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
    lastScanned = value;
    lastHasPairs = SURROGATE.test(value);
  }
  return lastHasPairs;
}

function codePointLength(value: string): number {
  if (!hasPairs(value)) return value.length;
  let n = 0;
  for (const _ of value) n++;
  return n;
}

function codePointAt(value: string, index: number): string | undefined {
  if (!hasPairs(value)) return value[index];
  let i = 0;
  for (const ch of value) if (i++ === index) return ch;
  return undefined;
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

/** A callable value: a macro, a global, or a bound method. */
class Callable {
  readonly name: string;
  readonly call: (args: unknown[], kwargs: Record<string, unknown>) => unknown;
  constructor(name: string, call: (args: unknown[], kwargs: Record<string, unknown>) => unknown) {
    this.name = name;
    this.call = call;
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
        return new Callable('cycle', (args) => (args.length ? args[i % args.length] : UNDEFINED));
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

function dictEntries(value: Record<string, unknown> | Map<unknown, unknown>): [unknown, unknown][] {
  return value instanceof Map ? [...value.entries()] : Object.entries(value);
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
  if (isDict(value)) return Object.keys(value).length > 0;
  return true;
}

function pyNumber(value: number): string {
  if (Number.isNaN(value)) return 'nan';
  if (!Number.isFinite(value)) return value > 0 ? 'inf' : '-inf';
  return String(value);
}

function pyQuote(value: string): string {
  const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
  let out = quote;
  for (const ch of value) {
    if (ch === quote || ch === '\\') out += `\\${ch}`;
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f) {
      out += `\\x${encodeHex(Uint8Array.of(ch.charCodeAt(0)))}`;
    } else out += ch;
  }
  return out + quote;
}

/** Python `repr`. */
function pyRepr(value: unknown): string {
  const out = new Writer();
  reprInto(value, out, new Set());
  return out.toString();
}

function reprInto(value: unknown, out: Writer, open: Set<unknown>): void {
  const list = Array.isArray(value);
  if (!list && !isDict(value)) {
    out.push(typeof value === 'string' ? pyQuote(value) : pyStr(value));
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

/** Python `==`. */
function pyEqual(a: unknown, b: unknown): boolean {
  if (a === UNDEFINED || b === UNDEFINED) return a === b;
  if (typeof a === 'boolean' && typeof b === 'number') return Number(a) === b;
  if (typeof b === 'boolean' && typeof a === 'number') return a === Number(b);
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((x, i) => pyEqual(x, b[i]));
  if (isDict(a) && isDict(b)) {
    const left = dictEntries(a);
    const right = dictEntries(b);
    return left.length === right.length && left.every(([k, v]) => pyEqual(v, dictGet(b, k)));
  }
  return a === b || (a === null && b === undefined) || (a === undefined && b === null);
}

function pyCompare(a: unknown, b: unknown, at: Position): number {
  if (typeof a === 'number' || typeof a === 'boolean') {
    if (typeof b === 'number' || typeof b === 'boolean') return Number(a) - Number(b);
  } else if (typeof a === 'string' && typeof b === 'string') {
    return a < b ? -1 : a > b ? 1 : 0;
  } else if (Array.isArray(a) && Array.isArray(b)) {
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      if (!pyEqual(a[i], b[i])) return pyCompare(a[i], b[i], at);
    }
    return a.length - b.length;
  }
  return fail(`cannot compare ${typeName(a)} with ${typeName(b)}`, at);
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

function iterate(value: unknown, at?: Position): unknown[] {
  if (value === UNDEFINED || value === null || value === undefined) {
    if (value === null) fail("'NoneType' object is not iterable", at);
    return [];
  }
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    budget.spend(value.length, at);
    return [...value];
  }
  if (isDict(value)) return dictEntries(value).map(([key]) => key);
  return fail(`'${typeName(value)}' object is not iterable`, at);
}

function length(value: unknown, at?: Position): number {
  if (typeof value === 'string') return codePointLength(value);
  if (Array.isArray(value)) return value.length;
  if (value instanceof Map) return value.size;
  if (isDict(value)) return Object.keys(value).length;
  if (value === UNDEFINED) return 0;
  return fail(`object of type '${typeName(value)}' has no len()`, at);
}

function toInt(value: unknown, fallback = 0): number {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : fallback;
  if (typeof value === 'boolean') return Number(value);
  if (typeof value === 'string' && /^\s*[-+]?\d+\s*$/.test(value)) return parseInt(value, 10);
  if (typeof value === 'string' && /^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/.test(value))
    return Math.trunc(Number(value));
  return fallback;
}

function pySlice(
  value: unknown,
  start: unknown,
  stop: unknown,
  step: unknown,
  at?: Position,
): unknown {
  // A string without surrogate pairs indexes like an array of its code points.
  const items: ArrayLike<unknown> =
    typeof value === 'string'
      ? hasPairs(value)
        ? (budget.spend(value.length, at), [...value])
        : value
      : Array.isArray(value)
        ? value
        : fail(`cannot slice ${typeName(value)}`, at);
  const n = items.length;
  const s = step === null || step === UNDEFINED ? 1 : toInt(step);
  if (s === 0) fail('slice step cannot be zero', at);
  const clamp = (raw: unknown, fallback: number, low: number, high: number): number => {
    if (raw === null || raw === UNDEFINED) return fallback;
    let i = toInt(raw);
    if (i < 0) i += n;
    return Math.min(Math.max(i, low), high);
  };
  const out: unknown[] = [];
  if (s > 0) {
    const from = clamp(start, 0, 0, n);
    const to = clamp(stop, n, 0, n);
    for (let i = from; i < to; i += s) out.push(items[i]);
  } else {
    const from = clamp(start, n - 1, -1, n - 1);
    const to = clamp(stop, -1, -1, n - 1);
    for (let i = from; i > to; i += s) out.push(items[i]);
  }
  return typeof value === 'string' ? out.join('') : out;
}

function pyIndex(value: unknown, key: unknown, at?: Position): unknown {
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
  if (value === UNDEFINED || value === null || value === undefined) return UNDEFINED;
  void at;
  return UNDEFINED;
}

function stripChars(value: string, chars: unknown, left: boolean, right: boolean): string {
  if (chars === undefined || chars === null || chars === UNDEFINED) {
    let out = value;
    if (left) out = out.replace(/^\s+/, '');
    if (right) out = out.replace(/\s+$/, '');
    return out;
  }
  const set = new Set([...String(chars)]);
  const items = [...value];
  let a = 0;
  let b = items.length;
  if (left) while (a < b && set.has(items[a]!)) a++;
  if (right) while (b > a && set.has(items[b - 1]!)) b--;
  return items.slice(a, b).join('');
}

function pySplit(value: string, sep: unknown, maxsplit: unknown): string[] {
  const limit = maxsplit === undefined || maxsplit === UNDEFINED ? -1 : toInt(maxsplit, -1);
  if (sep === undefined || sep === null || sep === UNDEFINED) {
    const parts: string[] = [];
    let rest = value.replace(/^\s+/, '');
    while (rest.length > 0) {
      if (limit >= 0 && parts.length === limit) {
        parts.push(rest);
        return parts;
      }
      const match = /\s+/.exec(rest);
      if (!match) {
        parts.push(rest);
        break;
      }
      parts.push(rest.slice(0, match.index));
      rest = rest.slice(match.index + match[0].length);
    }
    return parts;
  }
  const separator = String(sep);
  if (separator === '') fail('empty separator');
  const parts = value.split(separator);
  if (limit < 0 || parts.length <= limit + 1) return parts;
  return [...parts.slice(0, limit), parts.slice(limit).join(separator)];
}

function replaceCount(
  value: string,
  old: string,
  replacement: string,
  count: unknown,
  at?: Position,
): string {
  const limit = count === undefined || count === UNDEFINED ? -1 : toInt(count, -1);
  let found = old === '' ? value.length + 1 : 0;
  if (old !== '')
    for (let i = value.indexOf(old); i >= 0; i = value.indexOf(old, i + old.length)) found++;
  if (limit >= 0) found = Math.min(found, limit);
  budget.check(value.length + found * Math.max(0, replacement.length - old.length), at);
  if (limit < 0) return value.split(old).join(replacement);
  let out = '';
  let rest = value;
  for (let i = 0; i < limit; i++) {
    const at = rest.indexOf(old);
    if (at < 0) break;
    out += rest.slice(0, at) + replacement;
    rest = rest.slice(at + old.length);
    if (old === '') {
      out += rest.slice(0, 1);
      rest = rest.slice(1);
    }
  }
  return out + rest;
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
  const indentWidth = typeof indent === 'number' ? Math.max(0, Math.trunc(indent)) : 0;
  budget.check(indentWidth, at);
  const indentText =
    indent === undefined || indent === null || indent === UNDEFINED
      ? null
      : typeof indent === 'number'
        ? ' '.repeat(indentWidth)
        : pyStr(indent);
  let itemSep = indentText === null ? ', ' : ',';
  let keySep = ': ';
  if (Array.isArray(separators) && separators.length === 2) {
    itemSep = String(separators[0]);
    keySep = String(separators[1]);
  }
  const quote = (text: string): string => {
    const json = JSON.stringify(text);
    return ensureAscii
      ? json.replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
      : json;
  };
  const out = new Writer(at);
  // Each newline and its indentation, written piece by piece so a deep
  // document with a wide indent is checked as it grows.
  const newline = (depth: number): void => {
    out.push('\n');
    for (let i = 0; i < depth; i++) out.push(indentText!);
  };
  const seen = new Set<unknown>();
  const dump = (item: unknown, depth: number): void => {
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
    if (typeof item === 'string') return out.push(quote(item));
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
      entries = (item as unknown[]).map((x) => [undefined, x]);
    } else {
      entries = dictEntries(item as Record<string, unknown>);
      if (sortKeys)
        entries = entries.sort(([a], [b]) =>
          String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0,
        );
    }
    out.push(isList ? '[' : '{');
    entries.forEach(([k, v], i) => {
      if (i > 0) out.push(itemSep);
      if (indentText !== null) newline(depth + 1);
      if (!isList) {
        out.push(quote(typeof k === 'string' ? k : pyStr(k)));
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

const ESCAPE_GROWTH = new Map([
  ['&', 4],
  ['<', 3],
  ['>', 3],
  ['"', 4],
  ["'", 4],
]);

function htmlEscape(value: string, at?: Position): string {
  let size = value.length;
  for (const c of value) size += ESCAPE_GROWTH.get(c) ?? 0;
  budget.check(size, at);
  return value.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&#34;', "'": '&#39;' })[c]!,
  );
}

type Fn = (args: unknown[], kwargs: Record<string, unknown>) => unknown;

/** `sep.join(items)`, checked against the budget before it is built. */
function joinChecked(items: readonly unknown[], sep: string, at?: Position): string {
  const parts = items.map((item) => pyStr(item));
  let size = Math.max(0, parts.length - 1) * sep.length;
  for (const part of parts) size += part.length;
  budget.check(size, at);
  return parts.join(sep);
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
        (Array.isArray(prefix) ? prefix : [prefix]).some((p) => s.startsWith(String(p))),
      endswith: ([suffix]) =>
        (Array.isArray(suffix) ? suffix : [suffix]).some((p) => s.endsWith(String(p))),
      upper: () => s.toUpperCase(),
      lower: () => s.toLowerCase(),
      title: () => title(s),
      capitalize: () => capitalize(s),
      replace: ([old, replacement, count]) =>
        replaceCount(s, pyStr(old), pyStr(replacement), count),
      find: ([needle]) => s.indexOf(String(needle)),
      count: ([needle]) =>
        String(needle) === '' ? s.length + 1 : s.split(String(needle)).length - 1,
      join: ([items]) => joinChecked(iterate(items), s),
      format: (args) => {
        const pieces = s.split('{}');
        return joinChecked(
          pieces.flatMap((piece, i) => (i === 0 ? [piece] : [pyStr(args[i - 1]), piece])),
          '',
        );
      },
    };
    // Own properties only, so `constructor` or `__proto__` is not a method.
    return Object.hasOwn(methods, name) ? new Callable(name, methods[name]!) : null;
  }
  if (Array.isArray(object)) {
    const list = object;
    if (name === 'append') {
      return new Callable(name, ([item]) => {
        budget.spend(1);
        list.push(item);
        return null;
      });
    }
    if (name === 'index')
      return new Callable(name, ([item]) => list.findIndex((x) => pyEqual(x, item)));
    if (name === 'count')
      return new Callable(name, ([item]) => list.filter((x) => pyEqual(x, item)).length);
    return null;
  }
  if (isDict(object)) {
    const dict = object;
    if (name === 'items')
      return new Callable(name, () => dictEntries(dict).map(([k, v]) => [k, v]));
    if (name === 'keys') return new Callable(name, () => dictEntries(dict).map(([k]) => k));
    if (name === 'values') return new Callable(name, () => dictEntries(dict).map(([, v]) => v));
    if (name === 'get') {
      return new Callable(name, ([key, fallback]) => {
        const value = dictGet(dict, key);
        return value === UNDEFINED ? (fallback === undefined ? null : fallback) : value;
      });
    }
  }
  return null;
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

/** One render. */
class Renderer {
  readonly #limits: RenderLimits;
  #steps = 0;
  #depth = 0;
  #nesting = 0;
  #output = 0;
  readonly #root: Scope;
  readonly #globals: Map<string, unknown>;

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

  step(at?: Position): void {
    if (++this.#steps > this.#limits.maxSteps)
      fail(`template exceeded ${this.#limits.maxSteps} evaluation steps`, at);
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
      this.step();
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
      this.step(node.at);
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

  #call(callee: unknown, args: unknown[], kwargs: Record<string, unknown>, at: Position): unknown {
    if (!(callee instanceof Callable)) fail(`'${typeName(callee)}' object is not callable`, at);
    if (++this.#depth > MAX_DEPTH) fail(`calls nested deeper than ${MAX_DEPTH}`, at);
    try {
      return charge(callee.call(args, kwargs), at);
    } catch (error) {
      if (error instanceof JinjaError) throw error;
      return fail(`${callee.name}: ${error instanceof Error ? error.message : String(error)}`, at);
    } finally {
      this.#depth--;
    }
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
    const result = this.#filter(f.name, value, args, kwargs, scopes, f.at);
    // A filter that returns its input allocated nothing.
    return result === value ? result : charge(result, f.at);
  }

  #eval(expr: Expr, scopes: Scope[]): unknown {
    this.step();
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
        const value = pyIndex(object, key, expr.at);
        return value === UNDEFINED && typeof key === 'string' ? attribute(object, key) : value;
      }
      case 'slice':
        return charge(
          pySlice(
            this.#eval(expr.object, scopes),
            expr.start ? this.#eval(expr.start, scopes) : null,
            expr.stop ? this.#eval(expr.stop, scopes) : null,
            expr.step ? this.#eval(expr.step, scopes) : null,
          ),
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
        const result = this.#test(expr.name, value, args, scopes, expr.at);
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
        const left = pyStr(a);
        const right = pyStr(b);
        budget.spend(left.length + right.length, at);
        return left + right;
      }
      case '+':
        if (numbers) return Number(a) + Number(b);
        if (
          (typeof a === 'string' && typeof b === 'string') ||
          (Array.isArray(a) && Array.isArray(b))
        ) {
          budget.spend(a.length + b.length, at);
          return typeof a === 'string' ? a + b : [...(a as unknown[]), ...(b as unknown[])];
        }
        break;
      case '-':
        if (numbers) return Number(a) - Number(b);
        break;
      case '*':
        if (numbers) return Number(a) * Number(b);
        if ((typeof a === 'string' || Array.isArray(a)) && typeof b === 'number') {
          const times = Number.isFinite(b) ? Math.max(0, Math.trunc(b)) : 0;
          // Checked before allocating: the product may be far beyond memory.
          budget.spend(a.length * times, at);
          if (typeof a === 'string') return a.repeat(times);
          const out: unknown[] = [];
          for (let i = 0; i < times; i++) for (const item of a) out.push(item);
          return out;
        }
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

  #test(name: string, value: unknown, args: unknown[], scopes: Scope[], at: Position): boolean {
    const [arg] = args;
    switch (name) {
      case 'defined':
        return value !== UNDEFINED;
      case 'undefined':
        return value === UNDEFINED;
      case 'none':
        return value === null;
      case 'boolean':
        return typeof value === 'boolean';
      case 'true':
        return value === true;
      case 'false':
        return value === false;
      case 'string':
        return typeof value === 'string';
      case 'number':
        return typeof value === 'number';
      case 'integer':
        return typeof value === 'number' && Number.isInteger(value);
      case 'float':
        return typeof value === 'number' && !Number.isInteger(value);
      case 'mapping':
        return isDict(value) || value instanceof Namespace;
      case 'sequence':
        return Array.isArray(value) || typeof value === 'string' || isDict(value);
      case 'iterable':
        return Array.isArray(value) || typeof value === 'string' || isDict(value);
      case 'callable':
        return value instanceof Callable;
      case 'lower':
        return typeof value === 'string' && value === value.toLowerCase();
      case 'upper':
        return typeof value === 'string' && value === value.toUpperCase();
      case 'even':
        return toInt(value) % 2 === 0;
      case 'odd':
        return Math.abs(toInt(value) % 2) === 1;
      case 'divisibleby':
        return toInt(arg) !== 0 && toInt(value) % toInt(arg) === 0;
      case 'sameas':
        return value === arg;
      case 'in':
        return contains(arg, value, at);
      case 'eq':
      case 'equalto':
      case '==':
        return pyEqual(value, arg);
      case 'ne':
      case '!=':
        return !pyEqual(value, arg);
      case 'lt':
      case 'lessthan':
      case '<':
        return pyCompare(value, arg, at) < 0;
      case 'gt':
      case 'greaterthan':
      case '>':
        return pyCompare(value, arg, at) > 0;
      case 'le':
      case '<=':
        return pyCompare(value, arg, at) <= 0;
      case 'ge':
      case '>=':
        return pyCompare(value, arg, at) >= 0;
    }
    void scopes;
    return fail(`unknown test '${name}'`, at);
  }

  #filter(
    name: string,
    value: unknown,
    args: unknown[],
    kwargs: Record<string, unknown>,
    scopes: Scope[],
    at: Position,
  ): unknown {
    const arg = (i: number, key: string, fallback: unknown): unknown =>
      i < args.length ? args[i] : Object.hasOwn(kwargs, key) ? kwargs[key] : fallback;
    const str = (): string => pyStr(value);
    const attributeOf = (item: unknown, path: unknown): unknown => {
      if (path === undefined || path === null || path === UNDEFINED) return item;
      return String(path)
        .split('.')
        .reduce<unknown>(
          (object, part) =>
            /^\d+$/.test(part) ? pyIndex(object, Number(part)) : attribute(object, part),
          item,
        );
    };
    const testOrTruthy = (item: unknown, testName: unknown, testArgs: unknown[]): boolean =>
      testName === undefined || testName === UNDEFINED
        ? truthy(item)
        : this.#test(String(testName), item, testArgs, scopes, at);
    switch (name) {
      case 'safe':
        return value;
      case 'string':
        return str();
      case 'escape':
      case 'e':
        return htmlEscape(str(), at);
      case 'trim':
        return stripChars(str(), arg(0, 'chars', undefined), true, true);
      case 'upper':
        return str().toUpperCase();
      case 'lower':
        return str().toLowerCase();
      case 'capitalize':
        return capitalize(str());
      case 'title':
        return title(str());
      case 'replace':
        return replaceCount(
          str(),
          pyStr(arg(0, 'old', '')),
          pyStr(arg(1, 'new', '')),
          arg(2, 'count', undefined),
          at,
        );
      case 'center': {
        const width = toInt(arg(0, 'width', 80));
        const text = str();
        budget.check(Math.max(width, text.length), at);
        const total = Math.max(0, width - text.length);
        const left = Math.floor(total / 2) + (total % 2 && width % 2 ? 1 : 0);
        return ' '.repeat(left) + text + ' '.repeat(total - left);
      }
      case 'indent': {
        const width = arg(0, 'width', 4);
        const padWidth = typeof width === 'string' ? width.length : Math.max(0, toInt(width));
        budget.check(padWidth, at);
        const pad = typeof width === 'string' ? width : ' '.repeat(padWidth);
        const first = truthy(arg(1, 'first', false));
        const blank = truthy(arg(2, 'blank', false));
        const text = str();
        const lines = text.split('\n');
        // At most every line gains the pad.
        budget.check(text.length + lines.length * padWidth, at);
        return lines
          .map((line, i) =>
            (i === 0 && !first) || (!blank && line.trim() === '' && i > 0) ? line : pad + line,
          )
          .join('\n');
      }
      case 'wordcount':
        return str().split(/\s+/).filter(Boolean).length;
      case 'length':
      case 'count':
        return length(value, at);
      case 'first':
        if (typeof value === 'string') return codePointAt(value, 0) ?? UNDEFINED;
        return iterate(value, at)[0] ?? UNDEFINED;
      case 'last': {
        const items = iterate(value, at);
        return items.length ? items[items.length - 1] : UNDEFINED;
      }
      case 'list':
        return [...iterate(value, at)];
      case 'reverse':
        return typeof value === 'string'
          ? [...value].reverse().join('')
          : [...iterate(value, at)].reverse();
      case 'join': {
        const attr = arg(1, 'attribute', undefined);
        return joinChecked(
          iterate(value, at).map((item) => attributeOf(item, attr)),
          pyStr(arg(0, 'd', '')),
          at,
        );
      }
      case 'default':
      case 'd': {
        const fallback = arg(0, 'default_value', '');
        const boolean = truthy(arg(1, 'boolean', false));
        return value === UNDEFINED || (boolean && !truthy(value)) ? fallback : value;
      }
      case 'items':
        if (value === UNDEFINED) return [];
        if (!isDict(value)) fail(`items filter needs a mapping, not ${typeName(value)}`, at);
        return dictEntries(value).map(([k, v]) => [k, v]);
      case 'dictsort': {
        if (!isDict(value)) fail(`dictsort needs a mapping, not ${typeName(value)}`, at);
        const byValue = arg(1, 'by', 'key') === 'value';
        const reverse = truthy(arg(2, 'reverse', false));
        const entries = dictEntries(value).map(([k, v]) => [k, v]);
        entries.sort((x, y) => pyCompare(byValue ? x[1] : x[0], byValue ? y[1] : y[0], at));
        return reverse ? entries.reverse() : entries;
      }
      case 'sort': {
        const reverse = truthy(arg(0, 'reverse', false));
        const attr = arg(2, 'attribute', undefined);
        const items = [...iterate(value, at)];
        items.sort((x, y) => pyCompare(attributeOf(x, attr), attributeOf(y, attr), at));
        return reverse ? items.reverse() : items;
      }
      case 'unique': {
        const attr = arg(1, 'attribute', undefined);
        const out: unknown[] = [];
        for (const item of iterate(value, at)) {
          if (!out.some((seen) => pyEqual(attributeOf(seen, attr), attributeOf(item, attr))))
            out.push(item);
        }
        return out;
      }
      case 'map': {
        const items = iterate(value, at);
        if (Object.hasOwn(kwargs, 'attribute')) {
          const fallback = kwargs.default;
          return items.map((item) => {
            const found = attributeOf(item, kwargs.attribute);
            return found === UNDEFINED && fallback !== undefined ? fallback : found;
          });
        }
        const filterName = pyStr(args[0]);
        return items.map((item) => this.#filter(filterName, item, args.slice(1), {}, scopes, at));
      }
      case 'select':
      case 'reject': {
        const keep = name === 'select';
        return iterate(value, at).filter(
          (item) => testOrTruthy(item, args[0], args.slice(1)) === keep,
        );
      }
      case 'selectattr':
      case 'rejectattr': {
        const keep = name === 'selectattr';
        return iterate(value, at).filter(
          (item) => testOrTruthy(attributeOf(item, args[0]), args[1], args.slice(2)) === keep,
        );
      }
      case 'attr':
        return attribute(value, pyStr(args[0]));
      case 'sum': {
        const attr = arg(0, 'attribute', undefined);
        let total = arg(1, 'start', 0) as number;
        for (const item of iterate(value, at)) total += Number(attributeOf(item, attr));
        return total;
      }
      case 'max':
      case 'min': {
        const items = iterate(value, at);
        if (items.length === 0) return UNDEFINED;
        const attr = arg(1, 'attribute', undefined);
        return items.reduce((best, item) => {
          const order = pyCompare(attributeOf(item, attr), attributeOf(best, attr), at);
          return (name === 'max' ? order > 0 : order < 0) ? item : best;
        });
      }
      case 'abs':
        return Math.abs(Number(value));
      case 'int':
        return toInt(value, toInt(arg(0, 'default', 0)));
      case 'float': {
        const number = typeof value === 'string' ? Number(value.trim()) : Number(value);
        return Number.isNaN(number) ? Number(arg(0, 'default', 0)) : number;
      }
      case 'round': {
        const precision = toInt(arg(0, 'precision', 0));
        const how = arg(1, 'method', 'common');
        const scale = 10 ** precision;
        const scaled = Number(value) * scale;
        const rounded =
          how === 'ceil'
            ? Math.ceil(scaled)
            : how === 'floor'
              ? Math.floor(scaled)
              : Math.sign(scaled) * Math.round(Math.abs(scaled));
        return rounded / scale;
      }
      case 'batch': {
        const size = Math.max(1, toInt(args[0]));
        const items = iterate(value, at);
        const out: unknown[][] = [];
        for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
        if (args.length > 1 && out.length && out[out.length - 1]!.length < size) {
          const last = out[out.length - 1]!;
          // The fill is checked before it is built: `size` is arbitrary.
          budget.spend(size - last.length, at);
          while (last.length < size) last.push(args[1]);
        }
        return out;
      }
      case 'tojson':
        return toJson(
          value,
          arg(0, 'indent', undefined),
          kwargs.separators,
          truthy(kwargs.sort_keys ?? false),
          truthy(kwargs.ensure_ascii ?? false),
          at,
        );
    }
    return fail(`unknown filter '${name}'`, at);
  }
}

function contains(container: unknown, item: unknown, at: Position): boolean {
  if (typeof container === 'string') {
    if (typeof item !== 'string')
      fail(`'in <string>' requires string as left operand, not ${typeName(item)}`, at);
    return container.includes(item);
  }
  if (Array.isArray(container)) return container.some((x) => pyEqual(x, item));
  if (isDict(container)) return dictGet(container, item) !== UNDEFINED;
  if (container instanceof Namespace) return typeof item === 'string' && container.values.has(item);
  if (container === UNDEFINED) return false;
  return fail(`argument of type '${typeName(container)}' is not iterable`, at);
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
      budget.check(count);
      return Array.from({ length: count }, (_, i) => start + i * step);
    }),
    namespace: new Callable('namespace', (args, kwargs) => {
      const ns = new Namespace();
      for (const source of args)
        if (isDict(source)) for (const [k, v] of dictEntries(source)) ns.values.set(String(k), v);
      for (const [k, v] of Object.entries(kwargs)) ns.values.set(k, v);
      return ns;
    }),
    dict: new Callable('dict', (args, kwargs) => {
      const out = newDict();
      for (const source of args)
        if (isDict(source)) for (const [k, v] of dictEntries(source)) out[String(k)] = v;
      return Object.assign(out, kwargs);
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
  const outer = budget;
  budget = new Budget(limits.maxAllocation);
  try {
    return new Renderer(context, globals, limits).render(nodes);
  } catch (error) {
    throw asJinjaError(error);
  } finally {
    budget = outer;
  }
}
