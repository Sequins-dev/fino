/**
 * internal:format/jinja/values — Python-compatible value semantics, metering,
 * writers, container helpers, and bound methods for Jinja evaluation.
 *
 * Isolates the step/allocation {@link Meter}, incremental {@link Writer},
 * {@link Undefined}, {@link Namespace}, {@link LoopContext}, {@link Callable},
 * and Python value operations (`truthy`, `pyStr`, `pyEqual`, `pyCompare`,
 * `pySlice`, `pyIndex`, string helpers, `toJson`, `htmlEscape`, and bound
 * methods) from the built-in filter/test catalog (`builtins.ts`) and AST
 * interpreter (`evaluate.ts`).
 *
 * @internal
 */
import { encodeHex } from 'fino:bytes';
import { JinjaError, type Position } from 'internal:format/jinja/lex';

/** Bounds on one render. */
export interface RenderLimits {
  readonly maxOutput: number;
  readonly maxSteps: number;
  readonly maxAllocation: number;
}

/**
 * Characters a native scan or copy (`indexOf`, comparison, case mapping,
 * `repeat`) may cover per step. Native string work runs far faster than
 * interpreting a node, so it costs a fraction of a step per character.
 */
export const CHARS_PER_STEP = 64;

/**
 * List items or dict entries a native pass may visit or copy per step, and
 * matches a search may report per step. Each item is a value the engine
 * stores or moves, which costs more than a character.
 */
export const ITEMS_PER_STEP = 4;

/**
 * List items a new list costs beyond its contents: the engine's header for
 * it. Charged where one operation builds many small lists (`batch`, dict
 * pairs), which would otherwise cost far more memory than their items.
 */
export const LIST_OVERHEAD = 4;

/**
 * The step and allocation budgets of one render. Rendering is synchronous,
 * so the active meter lives in {@link meter} for the length of one render;
 * `evaluateTemplate` saves and restores it via {@link setMeter}, so a global
 * that renders another template re-entrantly gets its own.
 */
export class Meter {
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

export let meter = new Meter(Infinity, Infinity);

/** Replace the active render meter and return the previous one. */
export function setMeter(next: Meter): Meter {
  const prev = meter;
  meter = next;
  return prev;
}

/**
 * Charges whatever part of a new string or list `result` the operation that
 * built it did not already spend since `before`. This is the safety net
 * behind the up-front estimates: it costs one comparison when the estimate
 * was right.
 */
export function settle(result: unknown, before: number, at?: Position): void {
  if (typeof result !== 'string' && !Array.isArray(result)) return;
  const shortfall = result.length - (meter.allocated - before);
  if (shortfall <= 0) return;
  if (typeof result === 'string') meter.alloc(shortfall, at);
  else meter.allocItems(shortfall, at);
}

/** A string built in pieces; each piece is spent before it is kept. */
export class Writer {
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
export function newDict(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

export function dictOf(entries: Iterable<readonly [string, unknown]>): Record<string, unknown> {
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

export function hasPairs(value: string): boolean {
  if (value !== lastScanned) {
    meter.scan(value.length);
    lastScanned = value;
    lastHasPairs = SURROGATE.test(value);
  }
  return lastHasPairs;
}

export function codePointLength(value: string): number {
  if (!hasPairs(value)) return value.length;
  meter.scan(value.length);
  let n = 0;
  for (const _ of value) n++;
  return n;
}

export function codePointAt(value: string, index: number): string | undefined {
  if (!hasPairs(value)) return value[index];
  meter.scan(index + 1);
  let i = 0;
  for (const ch of value) if (i++ === index) return ch;
  return undefined;
}

/** The code points of `value`, charged as a new list. */
export function codePoints(value: string, at?: Position): string[] {
  meter.allocItems(value.length, at);
  return [...value];
}

/** Jinja's undefined value. */
export class Undefined {
  toString(): string {
    return '';
  }
}

export const UNDEFINED = new Undefined();

/** A `namespace(...)` object, whose attributes `set` may assign. */
export class Namespace {
  readonly values = new Map<string, unknown>();
}

/**
 * What a filter, method, or global returns: a value it built (`'new'`),
 * which the dispatcher settles against the budget, or one that already
 * existed (`'existing'`), such as an element, a fallback, or a number.
 */
export type Returns = 'new' | 'existing';

export type Fn = (args: unknown[], kwargs: Record<string, unknown>) => unknown;

/** A callable value: a macro, a global, or a bound method. */
export class Callable {
  readonly name: string;
  readonly call: Fn;
  readonly returns: Returns;
  constructor(name: string, call: Fn, returns: Returns = 'new') {
    this.name = name;
    this.call = call;
    this.returns = returns;
  }
}

/** The `loop` variable inside a for block; the renderer advances `index0`. */
export class LoopContext {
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
export const BREAK = new BreakSignal();
export const CONTINUE = new ContinueSignal();

export type Scope = Map<string, unknown>;

export function fail(message: string, at?: Position): never {
  throw new JinjaError(message, at?.line ?? 0, at?.column ?? 0);
}

export function isDict(value: unknown): value is Record<string, unknown> | Map<unknown, unknown> {
  if (value instanceof Map) return true;
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** A dict's entries, as a new list charged one item per entry. */
export function dictEntries(
  value: Record<string, unknown> | Map<unknown, unknown>,
): [unknown, unknown][] {
  const entries = value instanceof Map ? [...value.entries()] : Object.entries(value);
  meter.visit(entries.length);
  return entries;
}

export function dictSize(value: Record<string, unknown> | Map<unknown, unknown>): number {
  if (value instanceof Map) return value.size;
  const n = Object.keys(value).length;
  meter.visit(n);
  return n;
}

export function dictGet(
  value: Record<string, unknown> | Map<unknown, unknown>,
  key: unknown,
): unknown {
  if (value instanceof Map) return value.has(key) ? value.get(key) : UNDEFINED;
  if (typeof key !== 'string' && typeof key !== 'number') return UNDEFINED;
  return Object.hasOwn(value, String(key)) ? value[String(key)] : UNDEFINED;
}

/** A dict's `[key, value]` pairs: a new list of new two-item lists. */
export function dictPairs(
  dict: Record<string, unknown> | Map<unknown, unknown>,
  at?: Position,
): unknown[] {
  const entries = dictEntries(dict);
  meter.allocItems((1 + 2 + LIST_OVERHEAD) * entries.length, at);
  return entries.map(([k, v]) => [k, v]);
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
export function pyRepr(value: unknown): string {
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
export function strInto(value: unknown, out: Writer): void {
  if (Array.isArray(value) || isDict(value)) reprInto(value, out, new Set());
  else out.push(pyStr(value));
}

/** Python `==`; one step per value compared. */
export function pyEqual(a: unknown, b: unknown): boolean {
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
export function pyCompare(a: unknown, b: unknown, at: Position): number {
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

export function numeric(value: unknown): value is number | boolean {
  return typeof value === 'number' || typeof value === 'boolean';
}

/** `value` as a number, for an operation that accepts only numbers. */
export function toNumber(value: unknown, operation: string, at?: Position): number {
  if (numeric(value)) return Number(value);
  return fail(`bad operand type for ${operation}: '${typeName(value)}'`, at);
}

export function typeName(value: unknown): string {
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
export function iterate(value: unknown, at?: Position): unknown[] {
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

export function length(value: unknown, at?: Position): number {
  if (typeof value === 'string') return codePointLength(value);
  if (Array.isArray(value)) return value.length;
  if (isDict(value)) return dictSize(value);
  if (value === UNDEFINED) return 0;
  return fail(`object of type '${typeName(value)}' has no len()`, at);
}

export function toInt(value: unknown, fallback = 0): number {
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

export function pySlice(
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

export function pyIndex(value: unknown, key: unknown): unknown {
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

export function stripChars(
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
export function occurrences(value: string, needle: string, at?: Position): number {
  if (needle === '') return codePointLength(value) + 1;
  meter.scan(value.length + needle.length, at);
  let found = 0;
  for (let i = value.indexOf(needle); i >= 0; i = value.indexOf(needle, i + needle.length)) {
    found++;
    meter.visit(1, at);
  }
  return found;
}

export function pySplit(value: string, sep: unknown, maxsplit: unknown, at?: Position): string[] {
  const limit = maxsplit === undefined || maxsplit === UNDEFINED ? -1 : toInt(maxsplit, -1);
  if (sep === undefined || sep === null || sep === UNDEFINED) {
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

export function replaceCount(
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
export function mapCase(value: string, map: (value: string) => string, at?: Position): string {
  meter.alloc(value.length, at);
  return map(value);
}

export function title(value: string): string {
  return value.replace(
    /[A-Za-z0-9]+/g,
    (word) => word[0]!.toUpperCase() + word.slice(1).toLowerCase(),
  );
}

export function capitalize(value: string): string {
  return value.length === 0 ? value : value[0]!.toUpperCase() + value.slice(1).toLowerCase();
}

/** Python `json.dumps`, with Hugging Face's `tojson` defaults. */
export function toJson(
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
    out.reserve(text.length + 2);
    const json = JSON.stringify(text);
    out.push(
      ensureAscii
        ? json.replace(
            /[\u007f-\uffff]/g,
            (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
          )
        : json,
    );
  };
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

export function htmlEscape(value: string, at?: Position): string {
  meter.scan(value.length, at);
  let size = value.length;
  for (const match of value.matchAll(ESCAPED)) size += ESCAPES[match[0]]!.length - 1;
  meter.alloc(size, at);
  return value.replace(ESCAPED, (c) => ESCAPES[c]!);
}

/** Jinja's `wordcount`: the number of runs of word characters. */
export function wordCount(value: string, at?: Position): number {
  meter.scan(value.length, at);
  let n = 0;
  for (const _ of value.matchAll(/[\p{L}\p{N}_]+/gu)) {
    n++;
    meter.visit(1, at);
  }
  return n;
}

/** `sep.join(items)`, each piece spent as it is written. */
export function joinInto(items: readonly unknown[], sep: string, at?: Position): string {
  const out = new Writer(at);
  items.forEach((item, i) => {
    if (i > 0) out.push(sep);
    strInto(item, out);
  });
  return out.toString();
}

/** Bound methods on strings, lists, and dicts that templates call. */
export function method(object: unknown, name: string): Callable | null {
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

/** `object.name`: an attribute, a method, or a key. */
export function attribute(object: unknown, name: string): unknown {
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
export function attributeGetter(path: unknown): (item: unknown) => unknown {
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
export function caseKey(value: unknown, caseSensitive: boolean, at?: Position): unknown {
  if (caseSensitive || typeof value !== 'string') return value;
  return mapCase(value, (x) => x.toLowerCase(), at);
}

/**
 * A key under which equal hashable values collide, as Python's `set` sees
 * them: `True`, `1`, and `1.0` are one key. `undefined` for an unhashable
 * value (a list or dict).
 */
export function hashKey(value: unknown): unknown {
  if (typeof value === 'boolean') return Number(value);
  if (Array.isArray(value) || isDict(value)) return undefined;
  return value;
}

export function arg(
  args: readonly unknown[],
  kwargs: Record<string, unknown>,
  i: number,
  key: string,
  fallback: unknown,
): unknown {
  return i < args.length ? args[i] : Object.hasOwn(kwargs, key) ? kwargs[key] : fallback;
}

/** `sequence * count`, spent before it is built. */
export function repeat(
  sequence: string | unknown[],
  count: number,
  at: Position,
): string | unknown[] {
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

export function contains(container: unknown, item: unknown, at: Position): boolean {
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
export function mergeEntries(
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

/**
 * A caller's value as template data: lists and dicts are copied (dicts with
 * no prototype), so rendering never mutates or reaches through caller
 * objects, and functions become callables whose results are imported too.
 * `seen` keeps shared and cyclic references shared and cyclic in the copy.
 */
export function importValue(value: unknown, name: string, seen: Map<object, unknown>): unknown {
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
