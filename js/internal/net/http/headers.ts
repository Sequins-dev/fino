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
import { Scanner } from '../../../parsing/scanner.ts';
import { patchWebIdlInterface } from '../../globals/webidl.ts';

/** Accepted initializer shapes for `new Headers(init)`. */
export type HeadersInit = Headers | string[][] | Record<string, string> | null | undefined;
/** Iterator output mode for `Headers`. */
export type HeadersIteratorKind = 'entries' | 'keys' | 'values';
/** Fetch header guard states. */
export type HeadersGuard = 'none' | 'request' | 'request-no-cors' | 'response' | 'immutable';

const SPACE = 32;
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
  name = String(name).toLowerCase();
  if (!name) throw new TypeError('Header name must not be empty');
  if (!/^[!#$%&'*+\-.^_`|~0-9a-z]+$/.test(name))
    throw new TypeError('Header name contains invalid characters');
  return name;
}
/** Normalize and validate an HTTP header value per Fetch. @internal */
export function _normalizeHeaderValue(value: string): string {
  value = String(value);
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 255) throw new TypeError('Header value contains invalid characters');
  }
  value = value.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');
  if (/[\x00\r\n]/.test(value)) throw new TypeError('Header value contains invalid characters');
  return value;
}
function _isForbiddenRequestHeaderName(name: string): boolean {
  return (
    name.startsWith('proxy-') ||
    name.startsWith('sec-') ||
    [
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
    ].includes(name)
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
export function _parseHeaders(raw: Uint8Array): {
  firstLine: string;
  headers: Headers;
} {
  const scanner = new Scanner(raw, {
    encoding: 'ascii',
    format: 'http',
  });
  const lines = scanner.readHeaderBlock();
  const firstLine = lines.shift() ?? '';
  const headers = new Headers();
  for (const line of lines) {
    const firstChar = line.charCodeAt(0);
    if (firstChar === SPACE || firstChar === 9) {
      throw new Error('Malformed header line: obsolete line folding is not supported');
    }
    const parsed = _parseHeaderLine(line);
    headers._appendTrusted(parsed.name, parsed.value);
  }
  return {
    firstLine,
    headers,
  };
}
/** Parse a single HTTP header line into normalized name and trimmed value. @internal */
export function _parseHeaderLine(line: string): {
  name: string;
  value: string;
} {
  const scanner = new Scanner(line, {
    encoding: 'ascii',
    format: 'http',
  });
  const name = scanner.readToken('header name').toLowerCase();
  if (!scanner.eatChar(':')) throw new Error('Malformed header line: missing colon');
  scanner.skipSpaceTab();
  const valueStart = scanner.mark();
  scanner.eatWhile(() => true);
  let value = scanner.text(valueStart);
  value = _trimAscii(value);
  return {
    name,
    value,
  };
}
function _trimAscii(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end) {
    const c = value.charCodeAt(start);
    if (c !== SPACE && c !== 9) break;
    start++;
  }
  while (end > start) {
    const c = value.charCodeAt(end - 1);
    if (c !== SPACE && c !== 9) break;
    end--;
  }
  return value.slice(start, end);
}
/** @internal Parse a comma-delimited HTTP header token list.
 *
 * Returns an empty array for `null` or an empty string. Whitespace around tokens
 * is handled by the shared HTTP scanner.
 *
 * ```ts no_run
 * const tokens = _headerTokenList(headers.get('connection'));
 * ```
 */
export function _headerTokenList(value: string | null): string[] {
  if (value === null || value === '') return [];
  const scanner = new Scanner(value, {
    encoding: 'ascii',
    format: 'http',
  });
  return scanner.readDelimitedList(',');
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
