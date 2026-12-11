/**
 * WHATWG URL and URLSearchParams globals.
 *
 * Pure-TypeScript implementation of the WHATWG URL Standard
 * (https://url.spec.whatwg.org/) and WebIDL interface descriptors. Implements
 * the §4.3 Basic URL Parser state machine, §3.5 host/IPv4/IPv6/opaque-host
 * parsing with Unicode UTS #46 IDNA (`internal:net/punycode`), §4.4
 * serialization (including non-special empty-host `/.` prefixing), §4.5 origin
 * serialization (including `blob:` inner `http`/`https` filtering), §6.1 URL
 * setters via `state override`, and §5–§6.2 `URLSearchParams` with lazy live
 * URL synchronization.
 *
 * Useful references:
 * - WHATWG URL Standard: https://url.spec.whatwg.org/
 * - WHATWG URL §3 (Hosts & IDNA): https://url.spec.whatwg.org/#hosts-(domains-and-ip-addresses)
 * - WHATWG URL §4.3 (Basic URL Parser): https://url.spec.whatwg.org/#concept-basic-url-parser
 * - WHATWG URL §4.5 (Origin): https://url.spec.whatwg.org/#origin
 * - WHATWG URL §6 (API): https://url.spec.whatwg.org/#api
 * - W3C File API (Blob URLs): https://w3c.github.io/FileAPI/#url
 *
 * ```ts no_run
 * // URL and URLSearchParams are available via globalThis
 *
 * const url = new URL('https://user:pass@example.com:8080/path?q=1#frag');
 * url.protocol    // 'https:'
 * url.hostname    // 'example.com'
 * url.port        // '8080'
 * url.pathname    // '/path'
 * url.search      // '?q=1'
 * url.hash        // '#frag'
 * url.origin      // 'https://example.com:8080'
 *
 * // Relative URL resolution
 * const u = new URL('../other', 'http://example.com/a/b/');
 * u.href  // 'http://example.com/a/other'
 *
 * // URLSearchParams
 * const p = new URLSearchParams('a=1&b=hello+world');
 * p.get('b')  // 'hello world'
 * p.toString()  // 'a=1&b=hello+world'
 * ```
 *
 */
import { v4 as _uuidV4 } from 'fino:uuid';
import { patchWebIdlInterface } from 'internal:globals/webidl';
import { tryDomainToAscii } from 'internal:net/punycode';
import { Blob } from './blob.ts';

// ---------------------------------------------------------------------------
// Internal types & constants
// ---------------------------------------------------------------------------

/**
 * WHATWG URL §4.1 internal URL record.
 *
 * - `host`: `null` (no host), `''` (empty host, e.g. `file:///` or `foo://`),
 *   or serialized domain / IPv4 / bracketed IPv6 / opaque host string.
 * - `port`: `null` (absent or stripped default port) or integer `0..65535`.
 * - `path`: `string` when the URL has an opaque path; `string[]` list of
 *   percent-encoded path segments otherwise.
 * - `query` / `fragment`: `null` when absent; `''` when present but empty.
 */
interface URLRecord {
  scheme: string;
  username: string;
  password: string;
  host: string | null;
  port: number | null;
  path: string | string[];
  query: string | null;
  fragment: string | null;
}

// WHATWG URL §4.3 Basic URL Parser states.
const STATE_SCHEME_START = 0;
const STATE_SCHEME = 1;
const STATE_NO_SCHEME = 2;
const STATE_SPECIAL_RELATIVE_OR_AUTHORITY = 3;
const STATE_PATH_OR_AUTHORITY = 4;
const STATE_RELATIVE = 5;
const STATE_RELATIVE_SLASH = 6;
const STATE_SPECIAL_AUTHORITY_SLASHES = 7;
const STATE_SPECIAL_AUTHORITY_IGNORE_SLASHES = 8;
const STATE_AUTHORITY = 9;
const STATE_HOST = 10;
const STATE_HOSTNAME = 11;
const STATE_PORT = 12;
const STATE_FILE = 13;
const STATE_FILE_SLASH = 14;
const STATE_FILE_HOST = 15;
const STATE_PATH_START = 16;
const STATE_PATH = 17;
const STATE_OPAQUE_PATH = 18;
const STATE_QUERY = 19;
const STATE_FRAGMENT = 20;

const _DEFAULT_PORTS: Record<string, number> = {
  ftp: 21,
  http: 80,
  https: 443,
  ws: 80,
  wss: 443,
};

function _isSpecialScheme(scheme: string): boolean {
  return (
    scheme === 'http' ||
    scheme === 'https' ||
    scheme === 'ws' ||
    scheme === 'wss' ||
    scheme === 'ftp' ||
    scheme === 'file'
  );
}

// ---------------------------------------------------------------------------
// Blob URL store
// ---------------------------------------------------------------------------

const _blobUrlStore = new Map<string, Blob>();

function _currentObjectUrlOrigin(): string {
  const location = (globalThis as { location?: unknown }).location;
  if (location === undefined || location === null) return 'null';
  const record = _basicURLParse(String(location), null);
  return record === null ? 'null' : _origin(record);
}

function _objectUrlWithoutFragment(url: string): string {
  const hashIndex = url.indexOf('#');
  return hashIndex < 0 ? url : url.slice(0, hashIndex);
}

/**
 * Resolve a `blob:` object URL to the Blob it was created for.
 *
 * Fragment identifiers are ignored during resolution, matching the File API
 * dereferencing model. Query strings and extra path segments remain part of
 * the lookup key and therefore do not resolve unless they were present in the
 * original object URL.
 *
 * ```typescript no_run
 * const url = URL.createObjectURL(new Blob(['data']));
 * const blob = _resolveObjectURL(url);
 * ```
 *
 * @internal
 */
export function _resolveObjectURL(url: string): Blob | null {
  const s = String(url);
  if (s.length < 5 || (s.charCodeAt(0) | 32) !== 98 || !/^blob:/i.test(s)) {
    return null;
  }
  const parsed = _basicURLParse(s, null);
  if (parsed === null || parsed.scheme !== 'blob') return null;
  return _blobUrlStore.get(_objectUrlWithoutFragment(_serializeURL(parsed))) ?? null;
}

// ---------------------------------------------------------------------------
// 128-byte ASCII encode-set bitmask table & precomputed %XX hex table (Perf N10)
// ---------------------------------------------------------------------------

const ENC_C0 = 1 << 0;
const ENC_FRAGMENT = 1 << 1;
const ENC_QUERY = 1 << 2;
const ENC_SPECIAL_QUERY = 1 << 3;
const ENC_PATH = 1 << 4;
const ENC_USERINFO = 1 << 5;
const ENC_FORM_SAFE = 1 << 6; // 1 = safe in application/x-www-form-urlencoded

const _ASCII_ENC = new Uint8Array(128);
const _FORBIDDEN_HOST_CP = new Uint8Array(128);
const _FORBIDDEN_DOMAIN_CP = new Uint8Array(128);
const _HEX_PCT: string[] = new Array(256);

{
  const HEX = '0123456789ABCDEF';
  for (let b = 0; b < 256; b++) {
    _HEX_PCT[b] = '%' + HEX[b >> 4]! + HEX[b & 15]!;
  }

  // C0 control percent-encode set: 0x00..0x1F and 0x7F (plus non-ASCII >= 0x80).
  const ALL_URL_SETS =
    ENC_C0 | ENC_FRAGMENT | ENC_QUERY | ENC_SPECIAL_QUERY | ENC_PATH | ENC_USERINFO;
  const setEnc = (idx: number, bits: number): void => {
    _ASCII_ENC[idx] = (_ASCII_ENC[idx] ?? 0) | bits;
  };
  for (let c = 0; c <= 0x1f; c++) setEnc(c, ALL_URL_SETS);
  setEnc(0x7f, ALL_URL_SETS);

  // Fragment percent-encode set: C0 + space, ", <, >, `
  for (const ch of ' "<>`') setEnc(ch.charCodeAt(0), ENC_FRAGMENT);

  // Query percent-encode set: C0 + space, ", #, <, >
  for (const ch of ' "#<>') {
    setEnc(ch.charCodeAt(0), ENC_QUERY | ENC_SPECIAL_QUERY | ENC_PATH | ENC_USERINFO);
  }

  // Special-query percent-encode set: query + '
  setEnc(0x27, ENC_SPECIAL_QUERY);

  // Path percent-encode set: query + ?, ^, `, {, }
  for (const ch of '?^`{}') {
    setEnc(ch.charCodeAt(0), ENC_PATH | ENC_USERINFO);
  }

  // Userinfo percent-encode set: path + /, :, ;, =, @, [, \, ], |
  for (const ch of '/:;=@[\\]|') {
    setEnc(ch.charCodeAt(0), ENC_USERINFO);
  }

  // application/x-www-form-urlencoded safe ASCII: A-Z a-z 0-9 * - . _
  for (let c = 0x30; c <= 0x39; c++) setEnc(c, ENC_FORM_SAFE);
  for (let c = 0x41; c <= 0x5a; c++) setEnc(c, ENC_FORM_SAFE);
  for (let c = 0x61; c <= 0x7a; c++) setEnc(c, ENC_FORM_SAFE);
  setEnc(0x2a, ENC_FORM_SAFE); // *
  setEnc(0x2d, ENC_FORM_SAFE); // -
  setEnc(0x2e, ENC_FORM_SAFE); // .
  setEnc(0x5f, ENC_FORM_SAFE); // _

  // WHATWG §3.5 forbidden host code points:
  // U+0000, U+0009, U+000A, U+000D, U+0020, #, /, :, <, >, ?, @, [, \, ], ^, |
  for (const code of [
    0x00, 0x09, 0x0a, 0x0d, 0x20, 0x23, 0x2f, 0x3a, 0x3c, 0x3e, 0x3f, 0x40, 0x5b, 0x5c, 0x5d, 0x5e,
    0x7c,
  ]) {
    _FORBIDDEN_HOST_CP[code] = 1;
    _FORBIDDEN_DOMAIN_CP[code] = 1;
  }
  // WHATWG §3.5 forbidden domain code points: forbidden host + all C0, %, DEL.
  for (let c = 0; c <= 0x1f; c++) _FORBIDDEN_DOMAIN_CP[c] = 1;
  _FORBIDDEN_DOMAIN_CP[0x25] = 1; // %
  _FORBIDDEN_DOMAIN_CP[0x7f] = 1; // DEL
}

function _pctEncodeCP(cp: number): string {
  if (cp < 0x80) return _HEX_PCT[cp]!;
  if (cp < 0x800) {
    return _HEX_PCT[0xc0 | (cp >> 6)]! + _HEX_PCT[0x80 | (cp & 0x3f)]!;
  }
  if (cp < 0x10000) {
    return (
      _HEX_PCT[0xe0 | (cp >> 12)]! +
      _HEX_PCT[0x80 | ((cp >> 6) & 0x3f)]! +
      _HEX_PCT[0x80 | (cp & 0x3f)]!
    );
  }
  return (
    _HEX_PCT[0xf0 | (cp >> 18)]! +
    _HEX_PCT[0x80 | ((cp >> 12) & 0x3f)]! +
    _HEX_PCT[0x80 | ((cp >> 6) & 0x3f)]! +
    _HEX_PCT[0x80 | (cp & 0x3f)]!
  );
}

/** Convert a JS string to USVString (replacing lone surrogates with U+FFFD). */
function _toUSVString(value: unknown): string {
  const input = String(value);
  const len = input.length;
  // Clean-ASCII / no-surrogate fast path.
  let i = 0;
  for (; i < len; i++) {
    const c = input.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdfff) break;
  }
  if (i === len) return input;

  let out = input.slice(0, i);
  for (; i < len; i++) {
    const code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < len) {
        const lo = input.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          out += input[i]! + input[i + 1]!;
          i++;
          continue;
        }
      }
      out += '\ufffd';
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\ufffd';
    } else {
      out += input[i]!;
    }
  }
  return out;
}

/** UTF-8 percent-encode `str` against a bitmask encode set (WHATWG §1.3). */
function _utf8PercentEncode(str: string, mask: number): string {
  const len = str.length;
  let i = 0;
  // Fast scan: return unchanged when all chars are clean ASCII outside `mask`.
  for (; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0x80 || (_ASCII_ENC[code]! & mask) !== 0) break;
  }
  if (i === len) return str;

  let result = str.slice(0, i);
  let runStart = -1;
  for (; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80 && (_ASCII_ENC[code]! & mask) === 0) {
      if (runStart < 0) runStart = i;
      continue;
    }
    if (runStart >= 0) {
      result += str.slice(runStart, i);
      runStart = -1;
    }
    if (code < 0x80) {
      result += _HEX_PCT[code]!;
    } else {
      let cp = code;
      if (code >= 0xd800 && code <= 0xdbff) {
        if (i + 1 < len) {
          const lo = str.charCodeAt(i + 1);
          if (lo >= 0xdc00 && lo <= 0xdfff) {
            cp = 0x10000 + ((code - 0xd800) << 10) + (lo - 0xdc00);
            i++;
          } else {
            cp = 0xfffd;
          }
        } else {
          cp = 0xfffd;
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        cp = 0xfffd;
      }
      result += _pctEncodeCP(cp);
    }
  }
  if (runStart >= 0) result += str.slice(runStart);
  return result;
}

function _isAsciiHexDigit(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function _hexVal(code: number): number {
  if (code <= 0x39) return code - 0x30;
  if (code <= 0x46) return code - 0x37;
  return code - 0x57;
}

function _isAsciiAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function _isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function _isAsciiAlnum(code: number): boolean {
  return _isAsciiAlpha(code) || _isAsciiDigit(code);
}

function _pushUTF8Bytes(bytes: number[], cp: number): void {
  if (cp < 0x80) {
    bytes.push(cp);
  } else if (cp < 0x800) {
    bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
  } else if (cp < 0x10000) {
    bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
  } else {
    bytes.push(
      0xf0 | (cp >> 18),
      0x80 | ((cp >> 12) & 0x3f),
      0x80 | ((cp >> 6) & 0x3f),
      0x80 | (cp & 0x3f),
    );
  }
}

function _utf8DecodeReplacement(bytes: readonly number[]): string {
  let out = '';
  for (let i = 0; i < bytes.length; ) {
    const b0 = bytes[i++]!;
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      continue;
    }
    let needed = 0;
    let cp = 0;
    let min = 0;
    let max = 0x10ffff;
    if (b0 >= 0xc2 && b0 <= 0xdf) {
      needed = 1;
      cp = b0 & 0x1f;
      min = 0x80;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      needed = 2;
      cp = b0 & 0x0f;
      min = 0x800;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      needed = 3;
      cp = b0 & 0x07;
      min = 0x10000;
      max = 0x10ffff;
    } else {
      out += '\ufffd';
      continue;
    }
    const start = i;
    let valid = true;
    for (let j = 0; j < needed; j++) {
      const b = bytes[i];
      if (b === undefined || b < 0x80 || b > 0xbf) {
        valid = false;
        break;
      }
      cp = (cp << 6) | (b & 0x3f);
      i++;
    }
    if (!valid || cp < min || cp > max || (cp >= 0xd800 && cp <= 0xdfff)) {
      i = start;
      out += '\ufffd';
      continue;
    }
    out += String.fromCodePoint(cp);
  }
  return out;
}

/** WHATWG §1.3 UTF-8 decode without BOM of percent-decoding of input. */
function _percentDecodeUtf8(input: string): string {
  // Fast path: pure ASCII with no '%' returns unchanged.
  let hasSpecial = false;
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code === 0x25 || code >= 0x80) {
      hasSpecial = true;
      break;
    }
  }
  if (!hasSpecial) return input;

  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (
      code === 0x25 &&
      i + 2 < input.length &&
      _isAsciiHexDigit(input.charCodeAt(i + 1)) &&
      _isAsciiHexDigit(input.charCodeAt(i + 2))
    ) {
      bytes.push((_hexVal(input.charCodeAt(i + 1)) << 4) | _hexVal(input.charCodeAt(i + 2)));
      i += 2;
      continue;
    }
    let cp = code;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < input.length) {
        const lo = input.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          cp = 0x10000 + ((code - 0xd800) << 10) + (lo - 0xdc00);
          i++;
        } else {
          cp = 0xfffd;
        }
      } else {
        cp = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      cp = 0xfffd;
    }
    _pushUTF8Bytes(bytes, cp);
  }
  return _utf8DecodeReplacement(bytes);
}

// ---------------------------------------------------------------------------
// application/x-www-form-urlencoded encoding (used by URLSearchParams)
// ---------------------------------------------------------------------------

function _formEncode(str: string): string {
  const len = str.length;
  let i = 0;
  for (; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0x80 || (_ASCII_ENC[code]! & ENC_FORM_SAFE) === 0) break;
  }
  if (i === len) return str;

  let result = str.slice(0, i);
  for (; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x80 && (_ASCII_ENC[code]! & ENC_FORM_SAFE) !== 0) {
      result += str[i]!;
    } else if (code === 0x20) {
      result += '+';
    } else if (code < 0x80) {
      result += _HEX_PCT[code]!;
    } else {
      let cp = code;
      if (code >= 0xd800 && code <= 0xdbff) {
        if (i + 1 < len) {
          const lo = str.charCodeAt(i + 1);
          if (lo >= 0xdc00 && lo <= 0xdfff) {
            cp = 0x10000 + ((code - 0xd800) << 10) + (lo - 0xdc00);
            i++;
          } else {
            cp = 0xfffd;
          }
        } else {
          cp = 0xfffd;
        }
      } else if (code >= 0xdc00 && code <= 0xdfff) {
        cp = 0xfffd;
      }
      result += _pctEncodeCP(cp);
    }
  }
  return result;
}

function _formDecode(str: string): string {
  const len = str.length;
  let hasSpecial = false;
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code === 0x2b || code === 0x25 || code >= 0x80) {
      hasSpecial = true;
      break;
    }
  }
  if (!hasSpecial) return str;

  const bytes: number[] = [];
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i);
    if (code === 0x2b) {
      bytes.push(0x20);
      continue;
    }
    if (
      code === 0x25 &&
      i + 2 < len &&
      _isAsciiHexDigit(str.charCodeAt(i + 1)) &&
      _isAsciiHexDigit(str.charCodeAt(i + 2))
    ) {
      bytes.push((_hexVal(str.charCodeAt(i + 1)) << 4) | _hexVal(str.charCodeAt(i + 2)));
      i += 2;
      continue;
    }
    let cp = code;
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < len) {
        const lo = str.charCodeAt(i + 1);
        if (lo >= 0xdc00 && lo <= 0xdfff) {
          cp = 0x10000 + ((code - 0xd800) << 10) + (lo - 0xdc00);
          i++;
        } else {
          cp = 0xfffd;
        }
      } else {
        cp = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      cp = 0xfffd;
    }
    _pushUTF8Bytes(bytes, cp);
  }
  return _utf8DecodeReplacement(bytes);
}

function _parseQueryString(qs: string, stripLeadingQuestion = true): [string, string][] {
  const list: [string, string][] = [];
  if (!qs) return list;
  let start = stripLeadingQuestion && qs.charCodeAt(0) === 0x3f ? 1 : 0;
  const len = qs.length;
  while (start < len) {
    let amp = qs.indexOf('&', start);
    if (amp < 0) amp = len;
    if (amp > start) {
      const part = qs.slice(start, amp);
      const eqIdx = part.indexOf('=');
      if (eqIdx >= 0) {
        list.push([_formDecode(part.slice(0, eqIdx)), _formDecode(part.slice(eqIdx + 1))]);
      } else {
        list.push([_formDecode(part), '']);
      }
    }
    start = amp + 1;
  }
  return list;
}

// ---------------------------------------------------------------------------
// Internal URL <-> URLSearchParams sync hook (keeps prototype clean for WebIDL)
// ---------------------------------------------------------------------------

interface _PendingParamsAttach {
  onUpdate: (serialized: string) => void;
  setSync: (sync: (query: string) => void) => void;
}

let _pendingParamsAttach: _PendingParamsAttach | null = null;

const _IteratorPrototype = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));
const _URLSearchParamsIteratorPrototype = Object.create(_IteratorPrototype);
Object.defineProperty(_URLSearchParamsIteratorPrototype, Symbol.toStringTag, {
  value: 'URLSearchParams Iterator',
  writable: false,
  enumerable: false,
  configurable: true,
});

function _createParamsIterator<T>(next: () => IteratorResult<T>): IterableIterator<T> {
  const iter = Object.create(_URLSearchParamsIteratorPrototype);
  iter.next = next;
  return iter;
}

// ---------------------------------------------------------------------------
// URLSearchParams
// ---------------------------------------------------------------------------

/**
 * WHATWG `URLSearchParams` global — an ordered multimap of query parameters.
 *
 * Entries are name/value string pairs; duplicate names are allowed and
 * insertion order is preserved. Serialization uses
 * `application/x-www-form-urlencoded` encoding (spaces become `+`).
 *
 * When obtained through `url.searchParams`, mutations synchronize back to the
 * owning `URL` and `url.search` / `url.href` assignments resynchronize the
 * entry list.
 *
 * ```ts no_run
 * // URLSearchParams is available via globalThis
 *
 * const params = new URLSearchParams('a=1&b=hello+world');
 * params.get('b');        // 'hello world'
 * params.append('a', '2');
 * params.getAll('a');     // ['1', '2']
 * params.set('a', '3');   // collapses duplicates, keeps first position
 * params.toString();      // 'a=3&b=hello+world'
 * ```
 */
export class URLSearchParams {
  #list: [string, string][];
  #onUpdate: ((qs: string) => void) | null;

  /**
   * Create URLSearchParams from a query string, another URLSearchParams,
   * entries iterable, or record object.
   *
   * ```typescript no_run
   * const params = new URLSearchParams('a=1&b=hello+world');
   * params.get('b'); // "hello world"
   * ```
   */
  constructor(
    init: string | URLSearchParams | [string, string][] | Record<string, string> | null = '',
  ) {
    this.#list = [];
    if (_pendingParamsAttach !== null) {
      const attach = _pendingParamsAttach;
      _pendingParamsAttach = null;
      this.#onUpdate = attach.onUpdate;
      attach.setSync((query: string) => {
        this.#list = _parseQueryString(query, false);
      });
      return;
    }
    this.#onUpdate = null;
    if (init === '' || init == null) return;
    if (typeof init === 'object' && Symbol.iterator in init) {
      for (const pair of init as Iterable<unknown>) {
        if (
          typeof pair === 'string' ||
          pair === null ||
          typeof pair !== 'object' ||
          !(Symbol.iterator in pair)
        ) {
          throw new TypeError('URLSearchParams: each entry must be iterable');
        }
        const values = Array.from(pair as Iterable<unknown>);
        if (values.length !== 2) {
          throw new TypeError('URLSearchParams: each entry must have exactly two elements');
        }
        this.#list.push([_toUSVString(values[0]), _toUSVString(values[1])]);
      }
    } else if (typeof init === 'object' || typeof init === 'function') {
      const seen = new Map<string, number>();
      const record = init as Record<string, unknown>;
      for (const key of Object.keys(record)) {
        const name = _toUSVString(key);
        const value = _toUSVString(record[key]);
        const existingIndex = seen.get(name);
        if (existingIndex === undefined) {
          seen.set(name, this.#list.length);
          this.#list.push([name, value]);
        } else {
          this.#list[existingIndex]![1] = value;
        }
      }
    } else {
      this.#list = _parseQueryString(_toUSVString(init));
    }
  }

  /**
   * Number of stored entries, including duplicates.
   *
   * ```typescript no_run
   * const params = new URLSearchParams('a=1&a=2');
   * params.size; // 2
   * ```
   */
  get size(): number {
    return this.#list.length;
  }

  /**
   * Append a new name/value pair and preserve existing entries.
   *
   * ```typescript no_run
   * const params = new URLSearchParams();
   * params.append('a', '1');
   * params.append('a', '2');
   * ```
   */
  append(name: string, value: string): void {
    if (arguments.length < 2) {
      throw new TypeError('URLSearchParams.append requires 2 arguments');
    }
    this.#list.push([_toUSVString(name), _toUSVString(value)]);
    this.#notifyURL();
  }

  /**
   * Remove entries by name and optional value.
   *
   * ```typescript no_run
   * const params = new URLSearchParams('a=1&a=2');
   * params.delete('a', '1');
   * params.toString(); // "a=2"
   * ```
   */
  delete(name: string, value?: string): void {
    if (arguments.length < 1) {
      throw new TypeError('URLSearchParams.delete requires at least 1 argument');
    }
    const targetName = _toUSVString(name);
    const targetVal = value === undefined ? undefined : _toUSVString(value);
    for (let i = 0; i < this.#list.length; ) {
      const entry = this.#list[i]!;
      if (entry[0] === targetName && (targetVal === undefined || entry[1] === targetVal)) {
        this.#list.splice(i, 1);
      } else {
        i++;
      }
    }
    this.#notifyURL();
  }

  /**
   * Return the first value for name, or null when absent.
   *
   * ```typescript no_run
   * new URLSearchParams('a=1&a=2').get('a'); // "1"
   * ```
   */
  get(name: string): string | null {
    if (arguments.length < 1) {
      throw new TypeError('URLSearchParams.get requires 1 argument');
    }
    const targetName = _toUSVString(name);
    for (const entry of this.#list) {
      if (entry[0] === targetName) return entry[1];
    }
    return null;
  }

  /**
   * Return all values for name in insertion order.
   *
   * ```typescript no_run
   * new URLSearchParams('a=1&a=2').getAll('a'); // ["1", "2"]
   * ```
   */
  getAll(name: string): string[] {
    if (arguments.length < 1) {
      throw new TypeError('URLSearchParams.getAll requires 1 argument');
    }
    const targetName = _toUSVString(name);
    const out: string[] = [];
    for (const entry of this.#list) {
      if (entry[0] === targetName) out.push(entry[1]);
    }
    return out;
  }

  /**
   * Return true if a matching entry exists.
   *
   * ```typescript no_run
   * const params = new URLSearchParams('a=1');
   * params.has('a', '1'); // true
   * ```
   */
  has(name: string, value?: string): boolean {
    if (arguments.length < 1) {
      throw new TypeError('URLSearchParams.has requires at least 1 argument');
    }
    const targetName = _toUSVString(name);
    if (value !== undefined) {
      const targetVal = _toUSVString(value);
      for (const entry of this.#list) {
        if (entry[0] === targetName && entry[1] === targetVal) return true;
      }
      return false;
    }
    for (const entry of this.#list) {
      if (entry[0] === targetName) return true;
    }
    return false;
  }

  /**
   * Set the value for a name (replaces first occurrence and removes duplicates).
   *
   * ```typescript no_run
   * const params = new URLSearchParams('a=1&a=2');
   * params.set('a', '3');
   * params.toString(); // "a=3"
   * ```
   */
  set(name: string, value: string): void {
    if (arguments.length < 2) {
      throw new TypeError('URLSearchParams.set requires 2 arguments');
    }
    const targetName = _toUSVString(name);
    const targetVal = _toUSVString(value);
    let replaced = false;
    for (let i = 0; i < this.#list.length; ) {
      const entry = this.#list[i]!;
      if (entry[0] === targetName) {
        if (!replaced) {
          entry[1] = targetVal;
          replaced = true;
          i++;
        } else {
          this.#list.splice(i, 1);
        }
      } else {
        i++;
      }
    }
    if (!replaced) this.#list.push([targetName, targetVal]);
    this.#notifyURL();
  }

  /**
   * Sort entries by name in UTF-16 code-unit order, preserving relative order.
   *
   * ```typescript no_run
   * const params = new URLSearchParams('b=2&a=1');
   * params.sort();
   * params.toString(); // "a=1&b=2"
   * ```
   */
  sort(): void {
    this.#list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    this.#notifyURL();
  }

  /**
   * Serialize entries as application/x-www-form-urlencoded.
   *
   * ```typescript no_run
   * new URLSearchParams({ q: 'hello world' }).toString(); // "q=hello+world"
   * ```
   */
  toString(): string {
    const list = this.#list;
    const len = list.length;
    if (len === 0) return '';
    let out = _formEncode(list[0]![0]) + '=' + _formEncode(list[0]![1]);
    for (let i = 1; i < len; i++) {
      const entry = list[i]!;
      out += '&' + _formEncode(entry[0]) + '=' + _formEncode(entry[1]);
    }
    return out;
  }

  /**
   * Iterate over `[name, value]` pairs.
   *
   * ```typescript no_run
   * [...new URLSearchParams('a=1').entries()]; // [["a", "1"]]
   * ```
   */
  entries(): IterableIterator<[string, string]> {
    const self = this;
    let index = 0;
    return _createParamsIterator(() => {
      const list = self.#list;
      if (index >= list.length) {
        return { done: true, value: undefined as unknown as [string, string] };
      }
      const entry = list[index++]!;
      return { done: false, value: [entry[0], entry[1]] };
    });
  }

  /**
   * Iterate over names in insertion order.
   *
   * ```typescript no_run
   * [...new URLSearchParams('a=1').keys()]; // ["a"]
   * ```
   */
  keys(): IterableIterator<string> {
    const self = this;
    let index = 0;
    return _createParamsIterator(() => {
      const list = self.#list;
      if (index >= list.length) {
        return { done: true, value: undefined as unknown as string };
      }
      return { done: false, value: list[index++]![0] };
    });
  }

  /**
   * Iterate over values in insertion order.
   *
   * ```typescript no_run
   * [...new URLSearchParams('a=1').values()]; // ["1"]
   * ```
   */
  values(): IterableIterator<string> {
    const self = this;
    let index = 0;
    return _createParamsIterator(() => {
      const list = self.#list;
      if (index >= list.length) {
        return { done: true, value: undefined as unknown as string };
      }
      return { done: false, value: list[index++]![1] };
    });
  }

  /**
   * Call callback for each `[name, value]` pair.
   *
   * ```typescript no_run
   * const params = new URLSearchParams('a=1');
   * params.forEach((value, name) => console.log(name, value));
   * ```
   */
  forEach(
    callback: (value: string, name: string, parent: URLSearchParams) => void,
    thisArg?: unknown,
  ): void {
    if (arguments.length < 1 || typeof callback !== 'function') {
      throw new TypeError('URLSearchParams.forEach requires a callback function');
    }
    for (let i = 0; i < this.#list.length; i++) {
      const entry = this.#list[i]!;
      callback.call(thisArg, entry[1], entry[0], this);
    }
  }

  declare [Symbol.iterator]: () => IterableIterator<[string, string]>;

  #notifyURL(): void {
    if (this.#onUpdate !== null) this.#onUpdate(this.toString());
  }
}

// Per WebIDL iterable<USVString, USVString>, [Symbol.iterator] === entries.
Object.defineProperty(URLSearchParams.prototype, Symbol.iterator, {
  value: URLSearchParams.prototype.entries,
  writable: true,
  enumerable: false,
  configurable: true,
});

patchWebIdlInterface(URLSearchParams, {
  tag: 'URLSearchParams',
  constructorLength: 0,
  enumerablePrototypeMembers: [
    'size',
    'append',
    'delete',
    'get',
    'getAll',
    'has',
    'set',
    'sort',
    'toString',
    'entries',
    'keys',
    'values',
    'forEach',
  ],
  memberLengths: {
    append: 2,
    delete: 1,
    get: 1,
    getAll: 1,
    has: 1,
    set: 2,
    sort: 0,
    toString: 0,
    entries: 0,
    keys: 0,
    values: 0,
    forEach: 1,
  },
});

// ---------------------------------------------------------------------------
// WHATWG URL §3.5 Host, IPv4, IPv6, and Opaque-Host Parsers
// ---------------------------------------------------------------------------

/** WHATWG §3.5 IPv4 number parser. Returns non-negative number (capped at 2^32) or null. */
function _parseIPv4Number(input: string): number | null {
  if (input.length === 0) return null;
  let radix = 10;
  let start = 0;
  if (
    input.length >= 2 &&
    input.charCodeAt(0) === 0x30 &&
    (input.charCodeAt(1) === 0x78 || input.charCodeAt(1) === 0x58)
  ) {
    radix = 16;
    start = 2;
  } else if (input.length >= 2 && input.charCodeAt(0) === 0x30) {
    radix = 8;
    start = 1;
  }
  if (start === input.length) return 0;

  let value = 0;
  const CAP = 0x100000000; // 2^32 (anything >= 2^32 fails IPv4 bounds)
  for (let i = start; i < input.length; i++) {
    const c = input.charCodeAt(i);
    let digit: number;
    if (radix === 10) {
      if (c < 0x30 || c > 0x39) return null;
      digit = c - 0x30;
    } else if (radix === 8) {
      if (c < 0x30 || c > 0x37) return null;
      digit = c - 0x30;
    } else {
      if (!_isAsciiHexDigit(c)) return null;
      digit = _hexVal(c);
    }
    if (value < CAP) {
      value = value * radix + digit;
      if (value > CAP) value = CAP;
    }
  }
  return value;
}

/** WHATWG §3.5 ends in a number checker. */
function _endsInANumber(input: string): boolean {
  const parts = input.split('.');
  if (parts[parts.length - 1] === '') {
    if (parts.length === 1) return false;
    parts.pop();
  }
  const last = parts[parts.length - 1]!;
  if (last.length > 0) {
    let allDigits = true;
    for (let i = 0; i < last.length; i++) {
      if (!_isAsciiDigit(last.charCodeAt(i))) {
        allDigits = false;
        break;
      }
    }
    if (allDigits) return true;
  }
  return _parseIPv4Number(last) !== null;
}

/** WHATWG §3.5 IPv4 parser & serializer. */
function _parseIPv4(input: string): string | null {
  const parts = input.split('.');
  if (parts[parts.length - 1] === '') {
    if (parts.length > 1) parts.pop();
  }
  if (parts.length > 4) return null;
  const numbers: number[] = [];
  for (let i = 0; i < parts.length; i++) {
    const n = _parseIPv4Number(parts[i]!);
    if (n === null) return null;
    numbers.push(n);
  }
  const count = numbers.length;
  for (let i = 0; i < count - 1; i++) {
    if (numbers[i]! > 255) return null;
  }
  const last = numbers[count - 1]!;
  if (last >= Math.pow(256, 5 - count)) return null;

  let ipv4 = last;
  for (let i = 0; i < count - 1; i++) {
    ipv4 += numbers[i]! * Math.pow(256, 3 - i);
  }
  return `${(ipv4 >>> 24) & 255}.${(ipv4 >>> 16) & 255}.${(ipv4 >>> 8) & 255}.${ipv4 & 255}`;
}

/** WHATWG §3.5 IPv6 parser & serializer (including IPv4-embedded IPv6). */
function _parseIPv6(input: string): string | null {
  const address = [0, 0, 0, 0, 0, 0, 0, 0];
  let pieceIndex = 0;
  let compress: number | null = null;
  let pointer = 0;
  const len = input.length;

  if (pointer < len && input.charCodeAt(pointer) === 0x3a) {
    if (pointer + 1 >= len || input.charCodeAt(pointer + 1) !== 0x3a) return null;
    pointer += 2;
    pieceIndex++;
    compress = pieceIndex;
  }

  while (pointer < len) {
    if (pieceIndex === 8) return null;
    if (input.charCodeAt(pointer) === 0x3a) {
      if (compress !== null) return null;
      pointer++;
      pieceIndex++;
      compress = pieceIndex;
      continue;
    }

    let value = 0;
    let length = 0;
    while (length < 4 && pointer < len && _isAsciiHexDigit(input.charCodeAt(pointer))) {
      value = (value << 4) | _hexVal(input.charCodeAt(pointer));
      pointer++;
      length++;
    }

    if (pointer < len && input.charCodeAt(pointer) === 0x2e) {
      // IPv4-embedded IPv6 tail.
      if (length === 0) return null;
      pointer -= length;
      if (pieceIndex > 6) return null;
      let numbersSeen = 0;
      while (pointer < len) {
        let ipv4Piece: number | null = null;
        if (numbersSeen > 0) {
          if (input.charCodeAt(pointer) === 0x2e && numbersSeen < 4) {
            pointer++;
          } else {
            return null;
          }
        }
        if (pointer >= len || !_isAsciiDigit(input.charCodeAt(pointer))) return null;
        while (pointer < len && _isAsciiDigit(input.charCodeAt(pointer))) {
          const num = input.charCodeAt(pointer) - 0x30;
          if (ipv4Piece === null) {
            ipv4Piece = num;
          } else if (ipv4Piece === 0) {
            return null;
          } else {
            ipv4Piece = ipv4Piece * 10 + num;
          }
          if (ipv4Piece > 255) return null;
          pointer++;
        }
        address[pieceIndex] = address[pieceIndex]! * 256 + ipv4Piece!;
        numbersSeen++;
        if (numbersSeen === 2 || numbersSeen === 4) pieceIndex++;
      }
      if (numbersSeen !== 4) return null;
      break;
    } else if (pointer < len && input.charCodeAt(pointer) === 0x3a) {
      pointer++;
      if (pointer === len) return null;
    } else if (pointer < len) {
      return null;
    }

    address[pieceIndex] = value;
    pieceIndex++;
  }

  if (compress !== null) {
    let swaps = pieceIndex - compress;
    pieceIndex = 7;
    while (pieceIndex !== 0 && swaps > 0) {
      const swapIdx = compress + swaps - 1;
      const tmp = address[pieceIndex]!;
      address[pieceIndex] = address[swapIdx]!;
      address[swapIdx] = tmp;
      pieceIndex--;
      swaps--;
    }
  } else if (pieceIndex !== 8) {
    return null;
  }

  // WHATWG §3.5 IPv6 serializer: compress longest run of >= 2 zeros (first wins ties).
  let bestStart = -1;
  let bestLen = 1;
  for (let i = 0; i < 8; ) {
    if (address[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && address[j] === 0) j++;
    if (j - i > bestLen) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }

  let out = '[';
  let ignore0 = false;
  for (let i = 0; i < 8; i++) {
    if (ignore0 && address[i] === 0) continue;
    ignore0 = false;
    if (bestStart === i) {
      out += i === 0 ? '::' : ':';
      ignore0 = true;
      continue;
    }
    out += address[i]!.toString(16);
    if (i !== 7) out += ':';
  }
  return out + ']';
}

/** WHATWG §3.5 opaque-host parser. */
function _parseOpaqueHost(input: string): string | null {
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code < 0x80 && _FORBIDDEN_HOST_CP[code] === 1) return null;
  }
  return _utf8PercentEncode(input, ENC_C0);
}

/** WHATWG §3.5 host parser. */
function _parseHost(input: string, isOpaque: boolean): string | null {
  if (input.length > 0 && input.charCodeAt(0) === 0x5b) {
    if (input.charCodeAt(input.length - 1) !== 0x5d) return null;
    return _parseIPv6(input.slice(1, -1));
  }
  if (isOpaque) return _parseOpaqueHost(input);

  const domain = _percentDecodeUtf8(input);
  const asciiDomain = tryDomainToAscii(domain, { lowercaseAscii: true });
  if (asciiDomain === null || asciiDomain.length === 0) return null;

  for (let i = 0; i < asciiDomain.length; i++) {
    const code = asciiDomain.charCodeAt(i);
    if (code >= 0x80 || _FORBIDDEN_DOMAIN_CP[code] === 1) return null;
  }

  if (_endsInANumber(asciiDomain)) {
    return _parseIPv4(asciiDomain);
  }
  return asciiDomain;
}

// ---------------------------------------------------------------------------
// WHATWG URL §4.3 Basic URL Parser state machine
// ---------------------------------------------------------------------------

function _preprocessInput(raw: string, stripOuterC0AndSpace: boolean): string {
  const usv = _toUSVString(raw);
  let start = 0;
  let end = usv.length;
  if (stripOuterC0AndSpace) {
    while (start < end && usv.charCodeAt(start) <= 0x20) start++;
    while (end > start && usv.charCodeAt(end - 1) <= 0x20) end--;
  }
  // Fast scan for ASCII tab (0x09), LF (0x0A), CR (0x0D).
  let i = start;
  for (; i < end; i++) {
    const c = usv.charCodeAt(i);
    if (c === 0x09 || c === 0x0a || c === 0x0d) break;
  }
  if (i === end) {
    return start === 0 && end === usv.length ? usv : usv.slice(start, end);
  }
  let out = usv.slice(start, i);
  let runStart = -1;
  for (; i < end; i++) {
    const c = usv.charCodeAt(i);
    if (c === 0x09 || c === 0x0a || c === 0x0d) {
      if (runStart >= 0) {
        out += usv.slice(runStart, i);
        runStart = -1;
      }
    } else if (runStart < 0) {
      runStart = i;
    }
  }
  if (runStart >= 0) out += usv.slice(runStart, end);
  return out;
}

function _isWindowsDriveLetter(str: string): boolean {
  if (str.length !== 2) return false;
  const c1 = str.charCodeAt(1);
  return _isAsciiAlpha(str.charCodeAt(0)) && (c1 === 0x3a || c1 === 0x7c);
}

function _isNormalizedWindowsDriveLetter(str: string): boolean {
  return str.length === 2 && _isAsciiAlpha(str.charCodeAt(0)) && str.charCodeAt(1) === 0x3a;
}

function _startsWithWindowsDriveLetter(input: string, idx: number): boolean {
  const remaining = input.length - idx;
  if (remaining < 2) return false;
  const c0 = input.charCodeAt(idx);
  const c1 = input.charCodeAt(idx + 1);
  if (!_isAsciiAlpha(c0) || (c1 !== 0x3a && c1 !== 0x7c)) return false;
  if (remaining === 2) return true;
  const c2 = input.charCodeAt(idx + 2);
  return c2 === 0x2f || c2 === 0x5c || c2 === 0x3f || c2 === 0x23;
}

function _isSingleDotSegment(seg: string): boolean {
  if (seg === '.') return true;
  return (
    seg.length === 3 &&
    seg.charCodeAt(0) === 0x25 &&
    seg.charCodeAt(1) === 0x32 &&
    (seg.charCodeAt(2) | 32) === 0x65
  );
}

function _isDoubleDotSegment(seg: string): boolean {
  if (seg === '..') return true;
  const len = seg.length;
  if (len === 4) {
    if (seg.charCodeAt(0) === 0x2e) {
      return (
        seg.charCodeAt(1) === 0x25 &&
        seg.charCodeAt(2) === 0x32 &&
        (seg.charCodeAt(3) | 32) === 0x65
      );
    }
    if (seg.charCodeAt(3) === 0x2e) {
      return (
        seg.charCodeAt(0) === 0x25 &&
        seg.charCodeAt(1) === 0x32 &&
        (seg.charCodeAt(2) | 32) === 0x65
      );
    }
    return false;
  }
  if (len === 6) {
    return (
      seg.charCodeAt(0) === 0x25 &&
      seg.charCodeAt(1) === 0x32 &&
      (seg.charCodeAt(2) | 32) === 0x65 &&
      seg.charCodeAt(3) === 0x25 &&
      seg.charCodeAt(4) === 0x32 &&
      (seg.charCodeAt(5) | 32) === 0x65
    );
  }
  return false;
}

function _shortenPath(url: URLRecord): void {
  const path = url.path as string[];
  if (path.length === 0) return;
  if (url.scheme === 'file' && path.length === 1 && _isNormalizedWindowsDriveLetter(path[0]!)) {
    return;
  }
  path.pop();
}

function _includesCredentials(url: URLRecord): boolean {
  return url.username.length > 0 || url.password.length > 0;
}

function _cannotHaveUsernamePasswordPort(url: URLRecord): boolean {
  return url.host === null || url.host === '' || url.scheme === 'file';
}

function _stripTrailingOpaquePathSpaces(url: URLRecord): void {
  if (typeof url.path !== 'string') return;
  if (url.fragment !== null || url.query !== null) return;
  let end = url.path.length;
  while (end > 0 && url.path.charCodeAt(end - 1) === 0x20) end--;
  if (end !== url.path.length) url.path = url.path.slice(0, end);
}

/**
 * WHATWG URL §4.3 Basic URL Parser.
 *
 * When `url` and `stateOverride` are omitted, creates and returns a new
 * `URLRecord` (or `null` on failure). When `url` and `stateOverride` are
 * provided (for URL setters), mutates `url` in place and returns `url` on
 * success or `null` on failure.
 */
function _basicURLParse(
  rawInput: string,
  base: URLRecord | null,
  existingUrl: URLRecord | null = null,
  stateOverride: number = -1,
): URLRecord | null {
  const hasOverride = stateOverride >= 0;
  const input = _preprocessInput(rawInput, existingUrl === null);
  const url: URLRecord = existingUrl ?? {
    scheme: '',
    username: '',
    password: '',
    host: null,
    port: null,
    path: [],
    query: null,
    fragment: null,
  };

  let state = hasOverride ? stateOverride : STATE_SCHEME_START;
  let buffer = '';
  let atSignSeen = false;
  let insideBrackets = false;
  let passwordTokenSeen = false;
  const len = input.length;

  for (let pointer = 0; pointer <= len; pointer++) {
    const c = pointer < len ? input.charCodeAt(pointer) : -1;

    switch (state) {
      case STATE_SCHEME_START: {
        if (c >= 0 && _isAsciiAlpha(c)) {
          buffer += String.fromCharCode(c | 32);
          state = STATE_SCHEME;
        } else if (!hasOverride) {
          state = STATE_NO_SCHEME;
          pointer--;
        } else {
          return null;
        }
        break;
      }

      case STATE_SCHEME: {
        if (c >= 0 && (_isAsciiAlnum(c) || c === 0x2b || c === 0x2d || c === 0x2e)) {
          buffer += String.fromCharCode(c >= 0x41 && c <= 0x5a ? c | 32 : c);
        } else if (c === 0x3a) {
          if (hasOverride) {
            const curSpecial = _isSpecialScheme(url.scheme);
            const newSpecial = _isSpecialScheme(buffer);
            if (curSpecial !== newSpecial) return url;
            if ((_includesCredentials(url) || url.port !== null) && buffer === 'file') return url;
            if (url.scheme === 'file' && url.host === '') return url;
          }
          url.scheme = buffer;
          if (hasOverride) {
            if (url.port !== null && _DEFAULT_PORTS[url.scheme] === url.port) {
              url.port = null;
            }
            return url;
          }
          buffer = '';
          if (url.scheme === 'file') {
            state = STATE_FILE;
          } else if (_isSpecialScheme(url.scheme) && base !== null && base.scheme === url.scheme) {
            state = STATE_SPECIAL_RELATIVE_OR_AUTHORITY;
          } else if (_isSpecialScheme(url.scheme)) {
            state = STATE_SPECIAL_AUTHORITY_SLASHES;
          } else if (pointer + 1 < len && input.charCodeAt(pointer + 1) === 0x2f) {
            state = STATE_PATH_OR_AUTHORITY;
            pointer++;
          } else {
            url.path = '';
            state = STATE_OPAQUE_PATH;
          }
        } else if (!hasOverride) {
          buffer = '';
          state = STATE_NO_SCHEME;
          pointer = -1;
        } else {
          return null;
        }
        break;
      }

      case STATE_NO_SCHEME: {
        if (base === null || (typeof base.path === 'string' && c !== 0x23)) {
          return null;
        }
        if (typeof base.path === 'string' && c === 0x23) {
          url.scheme = base.scheme;
          url.path = base.path;
          url.query = base.query;
          url.fragment = '';
          state = STATE_FRAGMENT;
        } else if (base.scheme !== 'file') {
          state = STATE_RELATIVE;
          pointer--;
        } else {
          state = STATE_FILE;
          pointer--;
        }
        break;
      }

      case STATE_SPECIAL_RELATIVE_OR_AUTHORITY: {
        if (c === 0x2f && pointer + 1 < len && input.charCodeAt(pointer + 1) === 0x2f) {
          state = STATE_SPECIAL_AUTHORITY_IGNORE_SLASHES;
          pointer++;
        } else {
          state = STATE_RELATIVE;
          pointer--;
        }
        break;
      }

      case STATE_PATH_OR_AUTHORITY: {
        if (c === 0x2f) {
          state = STATE_AUTHORITY;
        } else {
          state = STATE_PATH;
          pointer--;
        }
        break;
      }

      case STATE_RELATIVE: {
        url.scheme = base!.scheme;
        if (c === 0x2f) {
          state = STATE_RELATIVE_SLASH;
        } else if (_isSpecialScheme(url.scheme) && c === 0x5c) {
          state = STATE_RELATIVE_SLASH;
        } else {
          url.username = base!.username;
          url.password = base!.password;
          url.host = base!.host;
          url.port = base!.port;
          url.path = (base!.path as string[]).slice();
          url.query = base!.query;
          if (c === 0x3f) {
            url.query = '';
            state = STATE_QUERY;
          } else if (c === 0x23) {
            url.fragment = '';
            state = STATE_FRAGMENT;
          } else if (c !== -1) {
            url.query = null;
            _shortenPath(url);
            state = STATE_PATH;
            pointer--;
          }
        }
        break;
      }

      case STATE_RELATIVE_SLASH: {
        if (_isSpecialScheme(url.scheme) && (c === 0x2f || c === 0x5c)) {
          state = STATE_SPECIAL_AUTHORITY_IGNORE_SLASHES;
        } else if (c === 0x2f) {
          state = STATE_AUTHORITY;
        } else {
          url.username = base!.username;
          url.password = base!.password;
          url.host = base!.host;
          url.port = base!.port;
          state = STATE_PATH;
          pointer--;
        }
        break;
      }

      case STATE_SPECIAL_AUTHORITY_SLASHES: {
        if (c === 0x2f && pointer + 1 < len && input.charCodeAt(pointer + 1) === 0x2f) {
          state = STATE_SPECIAL_AUTHORITY_IGNORE_SLASHES;
          pointer++;
        } else {
          state = STATE_SPECIAL_AUTHORITY_IGNORE_SLASHES;
          pointer--;
        }
        break;
      }

      case STATE_SPECIAL_AUTHORITY_IGNORE_SLASHES: {
        if (c !== 0x2f && c !== 0x5c) {
          state = STATE_AUTHORITY;
          pointer--;
        }
        break;
      }

      case STATE_AUTHORITY: {
        if (c === 0x40) {
          if (atSignSeen) buffer = '%40' + buffer;
          atSignSeen = true;
          for (let i = 0; i < buffer.length; i++) {
            const code = buffer.charCodeAt(i);
            if (code === 0x3a && !passwordTokenSeen) {
              passwordTokenSeen = true;
              continue;
            }
            let encoded: string;
            if (code < 0x80) {
              encoded = (_ASCII_ENC[code]! & ENC_USERINFO) !== 0 ? _HEX_PCT[code]! : buffer[i]!;
            } else {
              let cp = code;
              if (code >= 0xd800 && code <= 0xdbff && i + 1 < buffer.length) {
                const lo = buffer.charCodeAt(i + 1);
                if (lo >= 0xdc00 && lo <= 0xdfff) {
                  cp = 0x10000 + ((code - 0xd800) << 10) + (lo - 0xdc00);
                  i++;
                } else {
                  cp = 0xfffd;
                }
              } else if (code >= 0xd800 && code <= 0xdfff) {
                cp = 0xfffd;
              }
              encoded = _pctEncodeCP(cp);
            }
            if (passwordTokenSeen) url.password += encoded;
            else url.username += encoded;
          }
          buffer = '';
        } else if (
          c === -1 ||
          c === 0x2f ||
          c === 0x3f ||
          c === 0x23 ||
          (_isSpecialScheme(url.scheme) && c === 0x5c)
        ) {
          if (atSignSeen && buffer === '') return null;
          pointer -= buffer.length + 1;
          buffer = '';
          state = STATE_HOST;
        } else {
          // Fast-scan ahead to the next delimiter or '@'.
          const special = _isSpecialScheme(url.scheme);
          const runStart = pointer;
          while (pointer + 1 < len) {
            const next = input.charCodeAt(pointer + 1);
            if (
              next === 0x40 ||
              next === 0x2f ||
              next === 0x3f ||
              next === 0x23 ||
              (special && next === 0x5c)
            ) {
              break;
            }
            pointer++;
          }
          buffer += input.slice(runStart, pointer + 1);
        }
        break;
      }

      case STATE_HOST:
      case STATE_HOSTNAME: {
        if (hasOverride && url.scheme === 'file') {
          pointer--;
          state = STATE_FILE_HOST;
        } else if (c === 0x3a && !insideBrackets) {
          if (buffer === '') return null;
          if (stateOverride === STATE_HOSTNAME) return null;
          const host = _parseHost(buffer, !_isSpecialScheme(url.scheme));
          if (host === null) return null;
          url.host = host;
          buffer = '';
          state = STATE_PORT;
        } else if (
          c === -1 ||
          c === 0x2f ||
          c === 0x3f ||
          c === 0x23 ||
          (_isSpecialScheme(url.scheme) && c === 0x5c)
        ) {
          pointer--;
          if (_isSpecialScheme(url.scheme) && buffer === '') return null;
          if (hasOverride && buffer === '' && (_includesCredentials(url) || url.port !== null)) {
            return null;
          }
          const host = _parseHost(buffer, !_isSpecialScheme(url.scheme));
          if (host === null) return null;
          url.host = host;
          buffer = '';
          state = STATE_PATH_START;
          if (hasOverride) return url;
        } else {
          if (c === 0x5b) insideBrackets = true;
          else if (c === 0x5d) insideBrackets = false;
          // Fast-scan plain host characters.
          const special = _isSpecialScheme(url.scheme);
          const runStart = pointer;
          while (pointer + 1 < len) {
            const next = input.charCodeAt(pointer + 1);
            if (
              next === 0x3a ||
              next === 0x5b ||
              next === 0x5d ||
              next === 0x2f ||
              next === 0x3f ||
              next === 0x23 ||
              (special && next === 0x5c)
            ) {
              break;
            }
            pointer++;
          }
          buffer += input.slice(runStart, pointer + 1);
        }
        break;
      }

      case STATE_PORT: {
        if (c >= 0 && _isAsciiDigit(c)) {
          buffer += input[pointer]!;
        } else if (
          c === -1 ||
          c === 0x2f ||
          c === 0x3f ||
          c === 0x23 ||
          (_isSpecialScheme(url.scheme) && c === 0x5c) ||
          hasOverride
        ) {
          if (buffer !== '') {
            const port = parseInt(buffer, 10);
            if (port > 65535) return null;
            url.port = _DEFAULT_PORTS[url.scheme] === port ? null : port;
            buffer = '';
          }
          if (hasOverride) return url;
          state = STATE_PATH_START;
          pointer--;
        } else {
          return null;
        }
        break;
      }

      case STATE_FILE: {
        url.scheme = 'file';
        url.host = '';
        if (c === 0x2f || c === 0x5c) {
          state = STATE_FILE_SLASH;
        } else if (base !== null && base.scheme === 'file') {
          url.host = base.host;
          url.path = (base.path as string[]).slice();
          url.query = base.query;
          if (c === 0x3f) {
            url.query = '';
            state = STATE_QUERY;
          } else if (c === 0x23) {
            url.fragment = '';
            state = STATE_FRAGMENT;
          } else if (c !== -1) {
            url.query = null;
            if (!_startsWithWindowsDriveLetter(input, pointer)) {
              _shortenPath(url);
            } else {
              url.path = [];
            }
            state = STATE_PATH;
            pointer--;
          }
        } else {
          state = STATE_PATH;
          pointer--;
        }
        break;
      }

      case STATE_FILE_SLASH: {
        if (c === 0x2f || c === 0x5c) {
          state = STATE_FILE_HOST;
        } else {
          if (base !== null && base.scheme === 'file') {
            url.host = base.host;
            const basePath = base.path as string[];
            if (
              !_startsWithWindowsDriveLetter(input, pointer) &&
              basePath.length > 0 &&
              _isNormalizedWindowsDriveLetter(basePath[0]!)
            ) {
              (url.path as string[]).push(basePath[0]!);
            }
          }
          state = STATE_PATH;
          pointer--;
        }
        break;
      }

      case STATE_FILE_HOST: {
        if (c === -1 || c === 0x2f || c === 0x5c || c === 0x3f || c === 0x23) {
          pointer--;
          if (!hasOverride && _isWindowsDriveLetter(buffer)) {
            state = STATE_PATH;
          } else if (buffer === '') {
            url.host = '';
            if (hasOverride) return url;
            state = STATE_PATH_START;
          } else {
            let host = _parseHost(buffer, !_isSpecialScheme(url.scheme));
            if (host === null) return null;
            if (host === 'localhost') host = '';
            url.host = host;
            if (hasOverride) return url;
            buffer = '';
            state = STATE_PATH_START;
          }
        } else {
          buffer += input[pointer]!;
        }
        break;
      }

      case STATE_PATH_START: {
        if (_isSpecialScheme(url.scheme)) {
          state = STATE_PATH;
          if (c !== 0x2f && c !== 0x5c) pointer--;
        } else if (!hasOverride && c === 0x3f) {
          url.query = '';
          state = STATE_QUERY;
        } else if (!hasOverride && c === 0x23) {
          url.fragment = '';
          state = STATE_FRAGMENT;
        } else if (c !== -1) {
          state = STATE_PATH;
          if (c !== 0x2f) pointer--;
        } else if (hasOverride && url.host === null) {
          (url.path as string[]).push('');
        }
        break;
      }

      case STATE_PATH: {
        const special = _isSpecialScheme(url.scheme);
        if (
          c === -1 ||
          c === 0x2f ||
          (special && c === 0x5c) ||
          (!hasOverride && (c === 0x3f || c === 0x23))
        ) {
          if (_isDoubleDotSegment(buffer)) {
            _shortenPath(url);
            if (c !== 0x2f && !(special && c === 0x5c)) {
              (url.path as string[]).push('');
            }
          } else if (_isSingleDotSegment(buffer) && c !== 0x2f && !(special && c === 0x5c)) {
            (url.path as string[]).push('');
          } else if (!_isSingleDotSegment(buffer)) {
            const pathArr = url.path as string[];
            if (url.scheme === 'file' && pathArr.length === 0 && _isWindowsDriveLetter(buffer)) {
              buffer = buffer[0]! + ':';
            }
            pathArr.push(buffer);
          }
          buffer = '';
          if (c === 0x3f) {
            url.query = '';
            state = STATE_QUERY;
          } else if (c === 0x23) {
            url.fragment = '';
            state = STATE_FRAGMENT;
          }
        } else if (c < 0x80 && (_ASCII_ENC[c]! & ENC_PATH) === 0) {
          // Fast-scan clean ASCII path characters in one slice.
          const runStart = pointer;
          while (pointer + 1 < len) {
            const next = input.charCodeAt(pointer + 1);
            if (
              next >= 0x80 ||
              (_ASCII_ENC[next]! & ENC_PATH) !== 0 ||
              next === 0x2f ||
              (special && next === 0x5c) ||
              (!hasOverride && (next === 0x3f || next === 0x23))
            ) {
              break;
            }
            pointer++;
          }
          buffer += input.slice(runStart, pointer + 1);
        } else if (c < 0x80) {
          buffer += _HEX_PCT[c]!;
        } else {
          let cp = c;
          if (c >= 0xd800 && c <= 0xdbff && pointer + 1 < len) {
            const lo = input.charCodeAt(pointer + 1);
            if (lo >= 0xdc00 && lo <= 0xdfff) {
              cp = 0x10000 + ((c - 0xd800) << 10) + (lo - 0xdc00);
              pointer++;
            } else {
              cp = 0xfffd;
            }
          } else if (c >= 0xd800 && c <= 0xdfff) {
            cp = 0xfffd;
          }
          buffer += _pctEncodeCP(cp);
        }
        break;
      }

      case STATE_OPAQUE_PATH: {
        if (c === 0x3f) {
          url.query = '';
          state = STATE_QUERY;
        } else if (c === 0x23) {
          url.fragment = '';
          state = STATE_FRAGMENT;
        } else if (c === 0x20) {
          const next = pointer + 1 < len ? input.charCodeAt(pointer + 1) : -1;
          url.path = (url.path as string) + (next === 0x3f || next === 0x23 ? '%20' : ' ');
        } else if (c !== -1) {
          if (c < 0x80 && (_ASCII_ENC[c]! & ENC_C0) === 0) {
            const runStart = pointer;
            while (pointer + 1 < len) {
              const next = input.charCodeAt(pointer + 1);
              if (
                next >= 0x80 ||
                (_ASCII_ENC[next]! & ENC_C0) !== 0 ||
                next === 0x3f ||
                next === 0x23 ||
                next === 0x20
              ) {
                break;
              }
              pointer++;
            }
            url.path = (url.path as string) + input.slice(runStart, pointer + 1);
          } else if (c < 0x80) {
            url.path = (url.path as string) + _HEX_PCT[c]!;
          } else {
            let cp = c;
            if (c >= 0xd800 && c <= 0xdbff && pointer + 1 < len) {
              const lo = input.charCodeAt(pointer + 1);
              if (lo >= 0xdc00 && lo <= 0xdfff) {
                cp = 0x10000 + ((c - 0xd800) << 10) + (lo - 0xdc00);
                pointer++;
              } else {
                cp = 0xfffd;
              }
            } else if (c >= 0xd800 && c <= 0xdfff) {
              cp = 0xfffd;
            }
            url.path = (url.path as string) + _pctEncodeCP(cp);
          }
        }
        break;
      }

      case STATE_QUERY: {
        if (!hasOverride && c === 0x23) {
          url.fragment = '';
          state = STATE_FRAGMENT;
        } else if (c !== -1) {
          const mask = _isSpecialScheme(url.scheme) ? ENC_SPECIAL_QUERY : ENC_QUERY;
          if (!hasOverride) {
            // Fast path: slice until '#' or EOF and encode in one pass.
            const hashIdx = input.indexOf('#', pointer);
            const endIdx = hashIdx < 0 ? len : hashIdx;
            url.query = (url.query ?? '') + _utf8PercentEncode(input.slice(pointer, endIdx), mask);
            if (hashIdx >= 0) {
              pointer = hashIdx - 1;
            } else {
              return url;
            }
          } else {
            url.query = (url.query ?? '') + _utf8PercentEncode(input.slice(pointer), mask);
            return url;
          }
        }
        break;
      }

      case STATE_FRAGMENT: {
        if (c !== -1) {
          url.fragment =
            (url.fragment ?? '') + _utf8PercentEncode(input.slice(pointer), ENC_FRAGMENT);
          return url;
        }
        break;
      }
    }
  }

  return url;
}

// ---------------------------------------------------------------------------
// WHATWG URL §4.4 Serializer & §4.5 Origin
// ---------------------------------------------------------------------------

function _serializePath(url: URLRecord): string {
  if (typeof url.path === 'string') return url.path;
  const segments = url.path;
  if (segments.length === 0) return '';
  return '/' + segments.join('/');
}

function _serializeURL(url: URLRecord, excludeFragment = false): string {
  let output = url.scheme + ':';
  if (url.host !== null) {
    output += '//';
    if (url.username !== '' || url.password !== '') {
      output += url.username;
      if (url.password !== '') output += ':' + url.password;
      output += '@';
    }
    output += url.host;
    if (url.port !== null) output += ':' + url.port;
  } else if (typeof url.path !== 'string' && url.path.length > 1 && url.path[0] === '') {
    // WHATWG §4.4 step 4: non-special null-host path starting with empty segment.
    output += '/.';
  }
  output += _serializePath(url);
  if (url.query !== null) output += '?' + url.query;
  if (!excludeFragment && url.fragment !== null) output += '#' + url.fragment;
  return output;
}

function _origin(url: URLRecord): string {
  const { scheme, host, port } = url;
  if (
    scheme === 'http' ||
    scheme === 'https' ||
    scheme === 'ws' ||
    scheme === 'wss' ||
    scheme === 'ftp'
  ) {
    return `${scheme}://${host ?? ''}${port !== null ? ':' + port : ''}`;
  }
  if (scheme === 'blob') {
    // WHATWG URL §4.5: blob URL origin is inner URL's origin ONLY for http/https.
    const inner = _basicURLParse(_serializePath(url), null);
    if (inner !== null && (inner.scheme === 'http' || inner.scheme === 'https')) {
      return _origin(inner);
    }
    return 'null';
  }
  return 'null';
}

// ---------------------------------------------------------------------------
// URL
// ---------------------------------------------------------------------------

/**
 * WHATWG `URL` global — parse, inspect, and mutate URLs.
 *
 * The constructor parses an absolute URL, or a relative reference resolved
 * against a base, and throws `TypeError` on unparseable input. Component
 * getters read from the parsed state; setters follow WHATWG §6.1 `state
 * override` rules and silently ignore invalid values rather than throwing.
 * `searchParams` is a lazily allocated live `URLSearchParams` view that stays
 * synchronized with `search` in both directions.
 *
 * Installed on `globalThis`, so application code uses it without importing
 * this internal module.
 *
 * ```ts no_run
 * // URL is available via globalThis
 *
 * const url = new URL('/search?q=fino', 'https://example.com');
 * url.href;                  // 'https://example.com/search?q=fino'
 * url.searchParams.get('q'); // 'fino'
 *
 * url.port = '8443';
 * url.hash = 'results';
 * url.href; // 'https://example.com:8443/search?q=fino#results'
 *
 * URL.canParse('not a url'); // false
 * URL.parse('not a url');    // null (non-throwing variant)
 * ```
 */
export class URL {
  #state: URLRecord;
  #params: URLSearchParams | null = null;
  #syncParams: ((query: string) => void) | null = null;

  /**
   * Parse a URL from an absolute input or a relative input with base.
   *
   * ```typescript no_run
   * const url = new URL('../b', 'https://example.com/a/c');
   * url.href; // "https://example.com/b"
   * ```
   */
  constructor(input: string | URL, base?: string | URL) {
    if (arguments.length < 1) {
      throw new TypeError('URL constructor requires at least 1 argument');
    }
    let baseRecord: URLRecord | null = null;
    if (base !== undefined) {
      const baseString = String(base);
      baseRecord = _basicURLParse(baseString, null);
      if (baseRecord === null) throw new TypeError('Invalid base URL: ' + baseString);
    }
    const inputString = String(input);
    const record = _basicURLParse(inputString, baseRecord);
    if (record === null) throw new TypeError('Invalid URL: ' + inputString);
    this.#state = record;
  }

  /**
   * Create a `blob:` URL for a Blob or File.
   *
   * ```typescript no_run
   * const url = URL.createObjectURL(new Blob(['hello']));
   * URL.revokeObjectURL(url);
   * ```
   */
  static createObjectURL(object: Blob): string {
    if (!(object instanceof Blob)) {
      throw new TypeError('URL.createObjectURL: object must be a Blob.');
    }
    const url = `blob:${_currentObjectUrlOrigin()}/${_uuidV4().toString()}`;
    _blobUrlStore.set(url, object);
    return url;
  }

  /**
   * Revoke a `blob:` URL created by `URL.createObjectURL()`.
   *
   * ```typescript no_run
   * URL.revokeObjectURL('blob:https://example.test/id');
   * ```
   */
  static revokeObjectURL(url: string): void {
    if (arguments.length < 1) {
      throw new TypeError('URL.revokeObjectURL requires 1 argument');
    }
    _blobUrlStore.delete(String(url));
  }

  /**
   * Full serialized URL.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com/');
   * url.href = 'https://example.com/a?x=1';
   * ```
   */
  get href(): string {
    return _serializeURL(this.#state);
  }

  /**
   * Replace the full URL by parsing a new absolute URL string.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com');
   * url.href = 'https://example.org/path';
   * ```
   */
  set href(value: string) {
    const str = String(value);
    const record = _basicURLParse(str, null);
    if (record === null) throw new TypeError('Invalid URL: ' + str);
    this.#state = record;
    if (this.#syncParams !== null) this.#syncParams(record.query ?? '');
  }

  /**
   * Return href as a string.
   *
   * ```typescript no_run
   * new URL('https://example.com/').toString(); // "https://example.com/"
   * ```
   */
  toString(): string {
    return _serializeURL(this.#state);
  }

  /**
   * Return href for JSON serialization.
   *
   * ```typescript no_run
   * JSON.stringify(new URL('https://example.com/')); // "\"https://example.com/\""
   * ```
   */
  toJSON(): string {
    return _serializeURL(this.#state);
  }

  /**
   * Serialized origin, or the string `"null"` for opaque origins.
   *
   * ```typescript no_run
   * new URL('https://example.com:443/a').origin; // "https://example.com"
   * new URL('file:///tmp/x').origin;             // "null"
   * ```
   */
  get origin(): string {
    return _origin(this.#state);
  }

  /**
   * Scheme with trailing colon.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com');
   * url.protocol = 'http:';
   * ```
   */
  get protocol(): string {
    return this.#state.scheme + ':';
  }

  /**
   * Replace the scheme using WHATWG §6.1 `scheme start state` override.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com');
   * url.protocol = 'http';
   * ```
   */
  set protocol(value: string) {
    _basicURLParse(String(value) + ':', null, this.#state, STATE_SCHEME_START);
  }

  /**
   * Percent-encoded username component.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com');
   * url.username = 'user name';
   * url.username; // "user%20name"
   * ```
   */
  get username(): string {
    return this.#state.username;
  }

  /**
   * Set the username after userinfo percent-encoding.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com');
   * url.username = 'user name';
   * ```
   */
  set username(value: string) {
    if (_cannotHaveUsernamePasswordPort(this.#state)) return;
    this.#state.username = _utf8PercentEncode(_toUSVString(value), ENC_USERINFO);
  }

  /**
   * Percent-encoded password component.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com');
   * url.password = 'p@ss';
   * ```
   */
  get password(): string {
    return this.#state.password;
  }

  /**
   * Set the password after userinfo percent-encoding.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com');
   * url.password = 'secret';
   * ```
   */
  set password(value: string) {
    if (_cannotHaveUsernamePasswordPort(this.#state)) return;
    this.#state.password = _utf8PercentEncode(_toUSVString(value), ENC_USERINFO);
  }

  /**
   * Hostname plus optional port.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com');
   * url.host = 'Example.com:443';
   * url.host; // "example.com"
   * ```
   */
  get host(): string {
    const { host, port } = this.#state;
    if (host === null) return '';
    return port === null ? host : `${host}:${port}`;
  }

  /**
   * Set hostname and optional port using WHATWG §6.1 `host state` override.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com');
   * url.host = 'localhost:8443';
   * ```
   */
  set host(value: string) {
    if (typeof this.#state.path === 'string') return;
    _basicURLParse(String(value), null, this.#state, STATE_HOST);
  }

  /**
   * Hostname without port.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com');
   * url.hostname = 'API.EXAMPLE.COM';
   * ```
   */
  get hostname(): string {
    return this.#state.host ?? '';
  }

  /**
   * Set hostname using WHATWG §6.1 `hostname state` override.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com:8443');
   * url.hostname = 'localhost';
   * ```
   */
  set hostname(value: string) {
    if (typeof this.#state.path === 'string') return;
    _basicURLParse(String(value), null, this.#state, STATE_HOSTNAME);
  }

  /**
   * Port string without leading colon.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com');
   * url.port = '8443';
   * ```
   */
  get port(): string {
    return this.#state.port === null ? '' : String(this.#state.port);
  }

  /**
   * Set or clear the port using WHATWG §6.1 `port state` override.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com');
   * url.port = '443';
   * url.port; // ""
   * ```
   */
  set port(value: string) {
    if (_cannotHaveUsernamePasswordPort(this.#state)) return;
    const str = String(value);
    if (str === '') {
      this.#state.port = null;
      return;
    }
    _basicURLParse(str, null, this.#state, STATE_PORT);
  }

  /**
   * Percent-encoded path component.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com/a');
   * url.pathname = '/b c';
   * ```
   */
  get pathname(): string {
    return _serializePath(this.#state);
  }

  /**
   * Set the path component using WHATWG §6.1 `path start state` override.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com/a');
   * url.pathname = '/b/../c';
   * ```
   */
  set pathname(value: string) {
    if (typeof this.#state.path === 'string') return;
    this.#state.path = [];
    _basicURLParse(String(value), null, this.#state, STATE_PATH_START);
  }

  /**
   * Query string with a leading question mark, or empty string.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com');
   * url.search = 'a=1';
   * url.searchParams.get('a'); // "1"
   * ```
   */
  get search(): string {
    const q = this.#state.query;
    return q === null || q === '' ? '' : '?' + q;
  }

  /**
   * Set the query string using WHATWG §6.1 `query state` override and refresh
   * `searchParams`.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com');
   * url.search = '?q=hello world';
   * ```
   */
  set search(value: string) {
    const str = String(value);
    if (str === '') {
      this.#state.query = null;
      if (this.#syncParams !== null) this.#syncParams('');
      _stripTrailingOpaquePathSpaces(this.#state);
      return;
    }
    const input = str.charCodeAt(0) === 0x3f ? str.slice(1) : str;
    this.#state.query = '';
    _basicURLParse(input, null, this.#state, STATE_QUERY);
    if (this.#syncParams !== null) this.#syncParams(this.#state.query);
  }

  /**
   * Live lazily-allocated `URLSearchParams` view of the query string.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com');
   * url.searchParams.set('a', '1');
   * url.search; // "?a=1"
   * ```
   */
  get searchParams(): URLSearchParams {
    if (this.#params === null) {
      let syncFn!: (query: string) => void;
      _pendingParamsAttach = {
        onUpdate: (serialized: string) => {
          this.#state.query = serialized === '' ? null : serialized;
          if (serialized === '') _stripTrailingOpaquePathSpaces(this.#state);
        },
        setSync: (fn: (query: string) => void) => {
          syncFn = fn;
        },
      };
      const params = new URLSearchParams();
      this.#params = params;
      this.#syncParams = syncFn;
      if (this.#state.query) syncFn(this.#state.query);
    }
    return this.#params;
  }

  /**
   * Fragment with a leading hash, or empty string.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com');
   * url.hash = 'top';
   * ```
   */
  get hash(): string {
    const f = this.#state.fragment;
    return f === null || f === '' ? '' : '#' + f;
  }

  /**
   * Set the fragment component using WHATWG §6.1 `fragment state` override.
   *
   * ```typescript no_run
   * const url = new URL('https://example.com');
   * url.hash = '#section';
   * ```
   */
  set hash(value: string) {
    const str = String(value);
    if (str === '') {
      this.#state.fragment = null;
      _stripTrailingOpaquePathSpaces(this.#state);
      return;
    }
    const input = str.charCodeAt(0) === 0x23 ? str.slice(1) : str;
    this.#state.fragment = '';
    _basicURLParse(input, null, this.#state, STATE_FRAGMENT);
  }

  /**
   * Return true if the input is a parseable URL.
   *
   * ```typescript no_run
   * URL.canParse('/a', 'https://example.com'); // true
   * ```
   */
  static canParse(input: string | URL, base?: string | URL): boolean {
    if (arguments.length < 1) {
      throw new TypeError('URL.canParse requires at least 1 argument');
    }
    let baseRecord: URLRecord | null = null;
    if (base !== undefined) {
      baseRecord = _basicURLParse(String(base), null);
      if (baseRecord === null) return false;
    }
    return _basicURLParse(String(input), baseRecord) !== null;
  }

  /**
   * Parse and return a URL, or null if invalid.
   *
   * ```typescript no_run
   * const url = URL.parse('not a url');
   * url; // null
   * ```
   */
  static parse(input: string | URL, base?: string | URL): URL | null {
    if (arguments.length < 1) {
      throw new TypeError('URL.parse requires at least 1 argument');
    }
    try {
      return base === undefined ? new URL(input) : new URL(input, base);
    } catch (_e) {
      return null;
    }
  }
}

patchWebIdlInterface(URL, {
  tag: 'URL',
  constructorLength: 1,
  enumerablePrototypeMembers: [
    'href',
    'origin',
    'protocol',
    'username',
    'password',
    'host',
    'hostname',
    'port',
    'pathname',
    'search',
    'searchParams',
    'hash',
    'toJSON',
    'toString',
  ],
  enumerableStaticMembers: ['canParse', 'parse', 'createObjectURL', 'revokeObjectURL'],
  memberLengths: {
    toJSON: 0,
    toString: 0,
  },
});
Object.defineProperty(URL.canParse, 'length', {
  value: 1,
  writable: false,
  enumerable: false,
  configurable: true,
});
Object.defineProperty(URL.parse, 'length', {
  value: 1,
  writable: false,
  enumerable: false,
  configurable: true,
});
