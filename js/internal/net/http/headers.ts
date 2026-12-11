/**
 * internal:net/http/headers — WHATWG Fetch `Headers` map and HTTP header
 * token/line parsing helpers.
 *
 * Implements the WHATWG Fetch `Headers` interface (case-insensitive names,
 * comma-joined `get()`, preserved `Set-Cookie` list, guard enforcement) plus
 * low-level HTTP/1.x header block parsing (`_parseHeaders`) and RFC 9110
 * comma-delimited token list parsing (`_headerTokenList`).
 *
 * Learn more:
 * - WHATWG Fetch Standard (Headers): https://fetch.spec.whatwg.org/#headers-class
 * - RFC 9110 (HTTP Semantics): https://www.rfc-editor.org/rfc/rfc9110
 *
 * @internal
 */
import { decodeUtf8 } from 'internal:encoding';
import { patchWebIdlInterface } from '../../globals/webidl.ts';

/** Accepted initializer shapes for `new Headers(init)`. */
export type HeadersInit = Headers | string[][] | Record<string, string> | null | undefined;
/** Iterator output mode for `Headers`. */
export type HeadersIteratorKind = 'entries' | 'keys' | 'values';
/** Fetch header guard states. */
export type HeadersGuard = 'none' | 'request' | 'request-no-cors' | 'response' | 'immutable';

const CR = 13;
const LF = 10;
const TAB = 9;
const SPACE = 32;
const COLON = 58;

// RFC 9110 §5.6.2 token character table: !#$%&'*+-.^_`|~0-9A-Za-z
const TOKEN_CHAR_TABLE = new Uint8Array(128);
for (const ch of "!#$%&'*+-.^_`|~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz") {
  TOKEN_CHAR_TABLE[ch.charCodeAt(0)] = 1;
}

const FORBIDDEN_REQUEST_HEADERS = new Set<string>([
  'accept-charset',
  'accept-encoding',
  'access-control-request-headers',
  'access-control-request-method',
  'connection',
  'content-length',
  'cookie',
  'cookie2',
  'date',
  'dnt',
  'expect',
  'host',
  'keep-alive',
  'origin',
  'referer',
  'set-cookie',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'via',
]);
const _arrayIteratorPrototype = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));
const _headersIteratorPrototype = Object.create(_arrayIteratorPrototype);
Object.defineProperty(_headersIteratorPrototype, 'next', {
  value: function headersIteratorNext(this: {
    _next?: () => IteratorResult<string | [string, string]>;
  }) {
    if (!this || typeof this._next !== 'function')
      throw new TypeError('Headers iterator receiver expected');
    return this._next();
  },
  enumerable: true,
  configurable: true,
  writable: true,
});

// ---------------------------------------------------------------------------
// Headers
// ---------------------------------------------------------------------------
/**
 * WHATWG-compatible Headers class.
 *
 * Internal storage is an array of [name, value] pairs with lowercased names.
 * Iteration order is sorted ascending by name (per spec).
 *
 * ```ts no_run
 * const headers = new Headers({ 'Content-Type': 'text/plain' });
 * headers.append('Set-Cookie', 'sid=1');
 * ```
 */
export class Headers {
  #list: [string, string][];
  #guard: HeadersGuard = 'none';
  #sortedCache: [string, string][] | null = null;
  /**
   * Create a header map from another `Headers`, pair array, object, or nothing.
   *
   * Header names are normalized to lowercase and values are trimmed. Invalid
   * pair entries throw `TypeError`.
   *
   * ```ts no_run
   * const headers = new Headers([['content-type', 'application/json']]);
   * ```
   */
  constructor(init?: HeadersInit) {
    this.#list = [];
    if (init === undefined) return;
    if (init === null) throw new TypeError('Headers init must not be null');
    if (typeof init !== 'object') throw new TypeError('Headers init must be an object');
    const iterator = (
      init as {
        [Symbol.iterator]?: unknown;
      }
    )[Symbol.iterator];
    if (typeof iterator === 'function') {
      for (const pair of iterator.call(init) as Iterable<unknown>) {
        const header = Array.from(pair as Iterable<unknown>);
        if (header.length !== 2) throw new TypeError('Header pair must contain exactly two items');
        this.append(header[0] as string, header[1] as string);
      }
    } else if (typeof init === 'object') {
      for (const key of Reflect.ownKeys(init)) {
        const descriptor = Object.getOwnPropertyDescriptor(init, key);
        if (descriptor === undefined || !descriptor.enumerable) continue;
        if (typeof key === 'symbol') throw new TypeError('Header name must be a string');
        const name = _normalizeHeaderName(key);
        const value = (init as Record<string, string>)[key]!;
        this.#appendNormalized(name, _normalizeHeaderValue(value));
      }
    }
  }
  /**
   * Append a new value for the given header name.
   * If the header already exists, the new value is added alongside the old.
   *
   * ```ts no_run
   * headers.append('set-cookie', 'a=1');
   * ```
   */
  append(name: string, value: string): void {
    if (arguments.length < 2) throw new TypeError('Headers.append requires 2 arguments');
    name = _normalizeHeaderName(name);
    value = _normalizeHeaderValue(value);
    this.#ensureMutable();
    if (this.#isBlockedByGuard(name, value)) return;
    this.#list.push([name, value]);
    this.#sortedCache = null;
  }
  /**
   * Internal: append a pre-normalized [name, value] pair without validation.
   * name must already be lowercased and trimmed; value must already be trimmed
   * and free of control characters (guaranteed for wire-parsed headers).
   *
   * ```ts no_run
   * headers._appendTrusted('host', 'example.com');
   * ```
   */
  _appendTrusted(name: string, value: string): void {
    this.#list.push([name, value]);
    this.#sortedCache = null;
  }
  /**
   * Internal: iterate raw stored `[name, value]` entries in insertion order
   * without sorting or allocating a combined cache.
   */
  _forEachRaw(callback: (name: string, value: string) => void): void {
    const list = this.#list;
    for (let i = 0; i < list.length; i++) {
      const entry = list[i]!;
      callback(entry[0], entry[1]);
    }
  }
  #appendNormalized(name: string, value: string): void {
    this.#list.push([name, value]);
    this.#sortedCache = null;
  }
  /**
   * Set the value for a header name, replacing any existing values.
   *
   * ```ts no_run
   * headers.set('content-type', 'application/json');
   * ```
   */
  set(name: string, value: string): void {
    if (arguments.length < 2) throw new TypeError('Headers.set requires 2 arguments');
    name = _normalizeHeaderName(name);
    value = _normalizeHeaderValue(value);
    this.#ensureMutable();
    if (this.#isBlockedByGuard(name, value)) return;
    // Mutate in place: find the first occurrence and replace it, then remove
    // any duplicates. Avoids allocating a `next` array on every call.
    let firstIdx = -1;
    for (let i = 0; i < this.#list.length; i++) {
      const entry = this.#list[i]!;
      if (entry[0] === name) {
        if (firstIdx < 0) {
          entry[1] = value;
          firstIdx = i;
        } else {
          this.#list.splice(i, 1);
          i--;
        }
      }
    }
    if (firstIdx < 0) this.#list.push([name, value]);
    this.#sortedCache = null;
  }
  /**
   * Return the combined value for the given name, or null if not present.
   * Multiple values are joined with ", ".
   *
   * Use `getSetCookie()` for `Set-Cookie`, which must not be interpreted as a
   * comma-joined list.
   *
   * ```ts no_run
   * const contentType = headers.get('content-type') ?? 'application/octet-stream';
   * ```
   */
  get(name: string): string | null {
    if (arguments.length < 1) throw new TypeError('Headers.get requires 1 argument');
    name = _normalizeHeaderName(name);
    // Avoid allocating an array for the common single-value case.
    let result: string | null = null;
    const list = this.#list;
    for (let i = 0; i < list.length; i++) {
      const entry = list[i]!;
      if (entry[0] === name) {
        result = result === null ? entry[1] : result + ', ' + entry[1];
      }
    }
    return result;
  }
  /** Return true if a header with the given name exists.
   *
   * ```ts no_run
   * if (headers.has('content-length')) console.log(headers.get('content-length'));
   * ```
   */
  has(name: string): boolean {
    if (arguments.length < 1) throw new TypeError('Headers.has requires 1 argument');
    name = _normalizeHeaderName(name);
    for (const entry of this.#list) {
      if (entry[0] === name) return true;
    }
    return false;
  }
  /** Remove all values for the given header name.
   *
   * ```ts no_run
   * headers.delete('transfer-encoding');
   * ```
   */
  delete(name: string): void {
    if (arguments.length < 1) throw new TypeError('Headers.delete requires 1 argument');
    name = _normalizeHeaderName(name);
    this.#ensureMutable();
    if (this.#isBlockedByGuard(name, '')) return;
    this.#list = this.#list.filter(function keepNonMatching(entry) {
      return entry[0] !== name;
    });
    this.#sortedCache = null;
  }
  _setGuard(guard: HeadersGuard): this {
    this.#guard = guard;
    if (guard === 'request' || guard === 'request-no-cors') {
      this.#list = this.#list.filter((entry) => !this.#isBlockedByGuard(entry[0], entry[1]));
      this.#sortedCache = null;
    }
    return this;
  }
  _cloneWithGuard(): Headers {
    const copy = new Headers();
    for (const entry of this.#list) {
      copy.#list.push([entry[0], entry[1]]);
    }
    copy.#guard = this.#guard;
    return copy;
  }
  /**
   * Return an array of all Set-Cookie header values without joining.
   * Use this instead of get('set-cookie') to avoid value ambiguity.
   *
   * ```ts no_run
   * for (const cookie of headers.getSetCookie()) console.log(cookie);
   * ```
   */
  getSetCookie() {
    return this.#list
      .filter(function isSetCookie(entry) {
        return entry[0] === 'set-cookie';
      })
      .map(function extractValue(entry) {
        return entry[1];
      });
  }
  /** Return an iterator over [name, value] pairs, sorted by name.
   *
   * ```ts no_run
   * for (const [name, value] of headers.entries()) console.log(name, value);
   * ```
   */
  entries() {
    return this.#makeIterator('entries');
  }
  /** Return an iterator over header names, sorted.
   *
   * ```ts no_run
   * for (const name of headers.keys()) console.log(name);
   * ```
   */
  keys() {
    return this.#makeIterator('keys');
  }
  /** Return an iterator over header values, sorted by name.
   *
   * ```ts no_run
   * for (const value of headers.values()) console.log(value);
   * ```
   */
  values() {
    return this.#makeIterator('values');
  }
  /** Iterate over [name, value] pairs, sorted by name.
   *
   * ```ts no_run
   * headers.forEach((value, name) => console.log(name, value));
   * ```
   */
  forEach(
    callback: (value: string, name: string, headers: Headers) => void,
    thisArg?: unknown,
  ): void {
    if (arguments.length < 1) throw new TypeError('Headers.forEach requires 1 argument');
    for (const entry of this.#sorted()) {
      callback.call(thisArg, entry[1], entry[0], this);
    }
  }
  [Symbol.iterator]() {
    return this.entries();
  }
  #sorted(): [string, string][] {
    if (this.#sortedCache !== null) return this.#sortedCache;
    const combined = new Map<
      string,
      {
        name: string;
        value: string;
        index: number;
      }
    >();
    const entries: {
      name: string;
      value: string;
      index: number;
    }[] = [];
    for (let index = 0; index < this.#list.length; index++) {
      const entry = this.#list[index]!;
      if (entry[0] === 'set-cookie') {
        entries.push({
          name: entry[0],
          value: entry[1],
          index,
        });
        continue;
      }
      const current = combined.get(entry[0]);
      if (current === undefined) {
        combined.set(entry[0], {
          name: entry[0],
          value: entry[1],
          index,
        });
      } else {
        current.value += ', ' + entry[1];
      }
    }
    entries.push(...combined.values());
    entries.sort(function compareHeaderEntries(a, b) {
      return a.name < b.name ? -1 : a.name > b.name ? 1 : a.index - b.index;
    });
    this.#sortedCache = entries.map(function toHeaderPair(entry) {
      return [entry.name, entry.value];
    });
    return this.#sortedCache;
  }
  #makeIterator(kind: HeadersIteratorKind): Iterator<string | [string, string]> {
    let index = 0;
    const headers = this;
    const iterator = Object.create(_headersIteratorPrototype) as Iterator<
      string | [string, string]
    > & {
      _next: () => IteratorResult<string | [string, string]>;
    };
    Object.defineProperty(iterator, '_next', {
      value() {
        const entry = headers.#sorted()[index++];
        if (entry === undefined)
          return {
            done: true,
            value: undefined,
          };
        if (kind === 'keys')
          return {
            done: false,
            value: entry[0],
          };
        if (kind === 'values')
          return {
            done: false,
            value: entry[1],
          };
        return {
          done: false,
          value: [entry[0], entry[1]],
        };
      },
      configurable: true,
    });
    return iterator;
  }
  #ensureMutable(): void {
    if (this.#guard === 'immutable') throw new TypeError('Headers are immutable');
  }
  #isBlockedByGuard(name: string, value: string): boolean {
    if (this.#guard === 'response') return name === 'set-cookie' || name === 'set-cookie2';
    if (this.#guard === 'request') return _isForbiddenRequestHeader(name, value);
    if (this.#guard === 'request-no-cors') {
      return (
        _isForbiddenRequestHeader(name, value) || !_isNoCorsSafelistedRequestHeader(name, value)
      );
    }
    return false;
  }
}
/** Normalize and validate an HTTP header name per Fetch. @internal */
export function _normalizeHeaderName(name: string): string {
  const s = typeof name === 'string' ? name : String(name);
  const len = s.length;
  if (len === 0) throw new TypeError('Header name must not be empty');
  let hasUpper = false;
  for (let i = 0; i < len; i++) {
    const c = s.charCodeAt(i);
    if (c >= 128 || TOKEN_CHAR_TABLE[c] === 0) {
      throw new TypeError('Header name contains invalid characters');
    }
    if (c >= 65 && c <= 90) hasUpper = true;
  }
  return hasUpper ? s.toLowerCase() : s;
}
/** Normalize and validate an HTTP header value per Fetch. @internal */
export function _normalizeHeaderValue(value: string): string {
  const s = typeof value === 'string' ? value : String(value);
  const len = s.length;
  let start = 0;
  while (start < len) {
    const c = s.charCodeAt(start);
    if (c !== SPACE && c !== TAB && c !== LF && c !== CR) break;
    start++;
  }
  let end = len;
  while (end > start) {
    const c = s.charCodeAt(end - 1);
    if (c !== SPACE && c !== TAB && c !== LF && c !== CR) break;
    end--;
  }
  for (let i = start; i < end; i++) {
    const c = s.charCodeAt(i);
    if (c > 255 || c === 0 || c === CR || c === LF) {
      throw new TypeError('Header value contains invalid characters');
    }
  }
  return start === 0 && end === len ? s : s.slice(start, end);
}
function _isForbiddenRequestHeaderName(name: string): boolean {
  return (
    name.startsWith('proxy-') || name.startsWith('sec-') || FORBIDDEN_REQUEST_HEADERS.has(name)
  );
}
function _isForbiddenRequestHeader(name: string, value: string): boolean {
  if (_isForbiddenRequestHeaderName(name)) return true;
  if (
    name !== 'x-http-method-override' &&
    name !== 'x-http-method' &&
    name !== 'x-method-override'
  ) {
    return false;
  }
  return _headerTokenList(value).some((method) => /^(connect|trace|track)$/i.test(method));
}
function _isNoCorsSafelistedRequestHeader(name: string, value: string): boolean {
  if (value.length > 128) return false;
  switch (name) {
    case 'accept':
    case 'accept-language':
    case 'content-language':
      return value !== '';
    case 'content-type':
      return _isNoCorsSafelistedContentType(value);
    default:
      return false;
  }
}
function _isNoCorsSafelistedContentType(value: string): boolean {
  const essence = value.split(';', 1)[0]!.trim().toLowerCase();
  return (
    essence === 'application/x-www-form-urlencoded' ||
    essence === 'multipart/form-data' ||
    essence === 'text/plain'
  );
}
// ---------------------------------------------------------------------------
// Header parsing
// ---------------------------------------------------------------------------
/**
 * Parse a raw header block (everything up to and including "\r\n\r\n") into
 * a Headers instance.  Header names are lowercased; values are trimmed.
 *
 * Throws on obsolete folded header lines or malformed header syntax.
 *
 * ```ts no_run
 * const { firstLine, headers } = _parseHeaders(rawHeaderBytes);
 * ```
 */
function _isProtocolTokenCode(c: number): boolean {
  return c > 32 && c < 127 && c !== 44 && c !== 58 && c !== 59;
}

function _decodeHeaderSlice(bytes: Uint8Array, start: number, end: number): string {
  if (start >= end) return '';
  for (let i = start; i < end; i++) {
    if (bytes[i]! >= 128) {
      let out = '';
      for (let j = start; j < end; j++) out += String.fromCharCode(bytes[j]!);
      return out;
    }
  }
  return decodeUtf8(bytes.subarray(start, end));
}

export function _parseHeaders(raw: Uint8Array): {
  firstLine: string;
  headers: Headers;
} {
  const len = raw.byteLength;
  const headers = new Headers();
  let pos = 0;
  let firstLine = '';
  let isFirst = true;

  while (true) {
    const cr = raw.indexOf(CR, pos);
    const lf = raw.indexOf(LF, pos);
    if (lf >= 0 && (cr < 0 || lf < cr)) {
      throw new Error('expected CRLF line ending, got bare LF');
    }
    if (cr < 0) {
      throw new Error('expected CRLF line ending before end of input');
    }
    if (cr + 1 >= len || raw[cr + 1] !== LF) {
      throw new Error('expected CRLF line ending');
    }
    if (cr === pos) {
      return { firstLine, headers };
    }
    if (isFirst) {
      firstLine = _decodeHeaderSlice(raw, pos, cr);
      isFirst = false;
      pos = cr + 2;
      continue;
    }
    const firstByte = raw[pos]!;
    if (firstByte === SPACE || firstByte === TAB) {
      throw new Error('Malformed header line: obsolete line folding is not supported');
    }
    const colon = raw.indexOf(COLON, pos);
    if (colon < 0 || colon >= cr) {
      throw new Error('Malformed header line: missing colon');
    }
    if (colon === pos) {
      throw new Error('Malformed header line: expected header name');
    }
    let hasUpper = false;
    for (let i = pos; i < colon; i++) {
      const c = raw[i]!;
      if (!_isProtocolTokenCode(c)) {
        throw new Error('Malformed header line: invalid header name');
      }
      if (c >= 65 && c <= 90) hasUpper = true;
    }
    const rawName = decodeUtf8(raw.subarray(pos, colon));
    const name = hasUpper ? rawName.toLowerCase() : rawName;
    let vStart = colon + 1;
    let vEnd = cr;
    while (vStart < vEnd && (raw[vStart] === SPACE || raw[vStart] === TAB)) vStart++;
    while (vEnd > vStart && (raw[vEnd - 1] === SPACE || raw[vEnd - 1] === TAB)) vEnd--;
    const value = _decodeHeaderSlice(raw, vStart, vEnd);
    headers._appendTrusted(name, value);
    pos = cr + 2;
  }
}
/** Parse a single HTTP header line into normalized name and trimmed value. @internal */
export function _parseHeaderLine(line: string): {
  name: string;
  value: string;
} {
  const colon = line.indexOf(':');
  if (colon <= 0) {
    if (colon === 0) throw new Error('expected header name');
    throw new Error('Malformed header line: missing colon');
  }
  let hasUpper = false;
  for (let i = 0; i < colon; i++) {
    const c = line.charCodeAt(i);
    if (!_isProtocolTokenCode(c)) {
      throw new Error('Malformed header line: missing colon');
    }
    if (c >= 65 && c <= 90) hasUpper = true;
  }
  const rawName = line.slice(0, colon);
  const name = hasUpper ? rawName.toLowerCase() : rawName;
  let vStart = colon + 1;
  let vEnd = line.length;
  while (vStart < vEnd) {
    const c = line.charCodeAt(vStart);
    if (c !== SPACE && c !== TAB) break;
    vStart++;
  }
  while (vEnd > vStart) {
    const c = line.charCodeAt(vEnd - 1);
    if (c !== SPACE && c !== TAB) break;
    vEnd--;
  }
  return {
    name,
    value: line.slice(vStart, vEnd),
  };
}
/** @internal Parse a comma-delimited HTTP header token list.
 *
 * Returns an empty array for `null` or an empty string. ASCII spaces and tabs
 * around each token are trimmed and empty items are omitted.
 *
 * ```ts no_run
 * const tokens = _headerTokenList(headers.get('connection'));
 * ```
 */
export function _headerTokenList(value: string | null): string[] {
  if (value === null || value === '') return [];
  const out: string[] = [];
  const len = value.length;
  let pos = 0;
  while (pos <= len) {
    const comma = value.indexOf(',', pos);
    const segEnd = comma < 0 ? len : comma;
    let s = pos;
    let e = segEnd;
    while (s < e) {
      const c = value.charCodeAt(s);
      if (c !== SPACE && c !== TAB) break;
      s++;
    }
    while (e > s) {
      const c = value.charCodeAt(e - 1);
      if (c !== SPACE && c !== TAB) break;
      e--;
    }
    if (e > s) out.push(value.slice(s, e));
    if (comma < 0) break;
    pos = comma + 1;
  }
  return out;
}

patchWebIdlInterface(Headers, {
  tag: 'Headers',
  constructorLength: 0,
  enumerablePrototypeMembers: [
    'append',
    'delete',
    'get',
    'getSetCookie',
    'has',
    'set',
    'entries',
    'forEach',
    'keys',
    'values',
  ],
  memberLengths: { forEach: 1 },
});
Object.defineProperty(Headers.prototype, Symbol.iterator, {
  value: Headers.prototype.entries,
  writable: true,
  configurable: true,
});
