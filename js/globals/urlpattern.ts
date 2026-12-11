/**
 * URLPattern global (WHATWG URL Pattern Standard).
 *
 * Pure-TypeScript implementation of the WHATWG URL Pattern Standard
 * (https://urlpattern.spec.whatwg.org/) and WebIDL interface descriptors.
 * Implements the §2.1 constructor string parser state machine, §2.3
 * `URLPatternInit` processing with `baseURL` inheritance and relative pathname
 * resolution, §3.2 strict/lenient tokenizer, §3.3 part parser, canonical
 * pattern string generator, and UnicodeSets (`v`-flag) RegExp compiler, plus
 * §1.3 component canonicalization callbacks (including IPv6 hostname patterns).
 * Also implements `generate()` and `URLPattern.compareComponent()`.
 *
 * Useful references:
 * - WHATWG URL Pattern Standard: https://urlpattern.spec.whatwg.org/
 * - WHATWG URL Pattern §1.3 (Canonicalization): https://urlpattern.spec.whatwg.org/#canon
 * - WHATWG URL Pattern §2.1 (Constructor String Parser): https://urlpattern.spec.whatwg.org/#constructor-string-parsing
 * - WHATWG URL Pattern §3 (Pattern Strings): https://urlpattern.spec.whatwg.org/#pattern-strings
 *
 * ```ts no_run
 * // URLPattern is available via globalThis
 *
 * const p = new URLPattern({ pathname: '/users/:id' });
 * p.test('https://example.com/users/42');  // true
 * p.exec('https://example.com/users/42');
 * // -> { pathname: { input: '/users/42', groups: { id: '42' } }, ... }
 *
 * const q = new URLPattern('http{s}?://example.com/users/:id');
 * q.test('https://example.com/users/42');  // true
 * ```
 *
 */
import { patchWebIdlInterface } from 'internal:globals/webidl';
import { URL } from './url.ts';

// ---------------------------------------------------------------------------
// Internal types & constants
// ---------------------------------------------------------------------------

type URLPatternComponentName =
  | 'protocol'
  | 'username'
  | 'password'
  | 'hostname'
  | 'port'
  | 'pathname'
  | 'search'
  | 'hash';

type PatternModifier = '' | '?' | '*' | '+';
type PartType = 'fixed-text' | 'regexp' | 'segment-wildcard' | 'full-wildcard';

interface Token {
  type: number;
  index: number;
  value: string;
}

interface PatternPart {
  type: PartType;
  value: string;
  modifier: PatternModifier;
  name: string;
  prefix: string;
  suffix: string;
}

interface PatternOptions {
  delimiterCodePoint: string;
  prefixCodePoint: string;
  ignoreCase: boolean;
}

interface CompiledComponent {
  pattern: string;
  regexp: RegExp;
  groupNames: string[];
  hasRegExpGroups: boolean;
  parts: PatternPart[];
}

interface URLPatternInit {
  protocol?: string;
  username?: string;
  password?: string;
  hostname?: string;
  port?: string;
  pathname?: string;
  search?: string;
  hash?: string;
  baseURL?: string;
}

interface URLPatternOptions {
  ignoreCase?: boolean;
}

interface URLPatternComponentResult {
  input: string;
  groups: Record<string, string | undefined>;
}

interface URLComponentDict {
  protocol: string;
  username: string;
  password: string;
  hostname: string;
  port: string;
  pathname: string;
  search: string;
  hash: string;
}

interface URLPatternResult {
  inputs: Array<string | URLPatternInit>;
  protocol: URLPatternComponentResult;
  username: URLPatternComponentResult;
  password: URLPatternComponentResult;
  hostname: URLPatternComponentResult;
  port: URLPatternComponentResult;
  pathname: URLPatternComponentResult;
  search: URLPatternComponentResult;
  hash: URLPatternComponentResult;
}

const T_OPEN = 0;
const T_CLOSE = 1;
const T_REGEXP = 2;
const T_NAME = 3;
const T_CHAR = 4;
const T_ESCAPED_CHAR = 5;
const T_OTHER_MODIFIER = 6;
const T_ASTERISK = 7;
const T_END = 8;
const T_INVALID_CHAR = 9;

const SPECIAL_SCHEMES = ['ftp', 'file', 'http', 'https', 'ws', 'wss'] as const;
const SPECIAL_SCHEME_SET = new Set<string>(SPECIAL_SCHEMES);
const DEFAULT_PORTS: Record<string, string> = {
  ftp: '21',
  http: '80',
  https: '443',
  ws: '80',
  wss: '443',
};

const URL_PATTERN_COMPONENT_NAMES = new Set<string>([
  'protocol',
  'username',
  'password',
  'hostname',
  'port',
  'pathname',
  'search',
  'hash',
]);

// JS IdentifierStart / IdentifierPart per WHATWG URLPattern §3.2.
const RE_IDENT_START = /^[$_\p{ID_Start}]$/u;
const RE_IDENT_CONTINUE = /^[$\u200C\u200D\p{ID_Continue}]$/u;

// ---------------------------------------------------------------------------
// Low-level string / code-point helpers
// ---------------------------------------------------------------------------

function _hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function _toUSVString(value: unknown): string {
  const input = String(value);
  const len = input.length;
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

function _isAscii(cp: number): boolean {
  return cp >= 0 && cp <= 0x7f;
}

function _escapePatternString(str: string): string {
  return str.replace(/[+*?:{}()\\]/g, '\\$&');
}

function _escapeRegexpString(str: string): string {
  // SyntaxCharacters + '/' valid to escape in RegExp `v` mode.
  return str.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
}

function _stripTabsAndNewlines(str: string): string {
  return str.replace(/[\t\n\r]/g, '');
}

// ---------------------------------------------------------------------------
// WHATWG URL Pattern §3.2 Tokenizer
// ---------------------------------------------------------------------------

function _tokenize(input: string, policy: 'strict' | 'lenient'): Token[] {
  const tokens: Token[] = [];
  const len = input.length;
  let index = 0;

  function readCP(pos: number): { cp: number; ch: string; next: number } {
    const cp = input.codePointAt(pos)!;
    const ch = cp > 0xffff ? input.slice(pos, pos + 2) : input[pos]!;
    return { cp, ch, next: pos + ch.length };
  }

  function invalidChar(startIndex: number, ch: string, nextIndex: number): void {
    if (policy === 'strict') {
      throw new TypeError(`Invalid URLPattern syntax at index ${startIndex}`);
    }
    tokens.push({ type: T_INVALID_CHAR, index: startIndex, value: ch });
    index = nextIndex;
  }

  while (index < len) {
    const start = index;
    const { ch, next } = readCP(index);

    if (ch === '*') {
      tokens.push({ type: T_ASTERISK, index: start, value: '*' });
      index = next;
      continue;
    }

    if (ch === '+' || ch === '?') {
      tokens.push({ type: T_OTHER_MODIFIER, index: start, value: ch });
      index = next;
      continue;
    }

    if (ch === '\\') {
      if (next >= len) {
        invalidChar(start, ch, next);
        continue;
      }
      const escaped = readCP(next);
      tokens.push({ type: T_ESCAPED_CHAR, index: start, value: escaped.ch });
      index = escaped.next;
      continue;
    }

    if (ch === '{') {
      tokens.push({ type: T_OPEN, index: start, value: '{' });
      index = next;
      continue;
    }

    if (ch === '}') {
      tokens.push({ type: T_CLOSE, index: start, value: '}' });
      index = next;
      continue;
    }

    if (ch === ':') {
      let pos = next;
      let name = '';
      if (pos < len) {
        const first = readCP(pos);
        if (RE_IDENT_START.test(first.ch)) {
          name += first.ch;
          pos = first.next;
          while (pos < len) {
            const cur = readCP(pos);
            if (!RE_IDENT_CONTINUE.test(cur.ch)) break;
            name += cur.ch;
            pos = cur.next;
          }
        }
      }
      if (name.length === 0) {
        invalidChar(start, ch, next);
        continue;
      }
      tokens.push({ type: T_NAME, index: start, value: name });
      index = pos;
      continue;
    }

    if (ch === '(') {
      let depth = 1;
      let pos = next;
      let error = false;
      const bodyStart = pos;

      while (pos < len) {
        const cur = readCP(pos);
        if (!_isAscii(cur.cp)) {
          error = true;
          break;
        }
        // First char of regexp group cannot be '?' (would be non-capturing/lookahead).
        if (pos === bodyStart && cur.ch === '?') {
          error = true;
          break;
        }
        if (cur.ch === '\\') {
          if (cur.next >= len) {
            error = true;
            break;
          }
          const esc = readCP(cur.next);
          if (!_isAscii(esc.cp)) {
            error = true;
            break;
          }
          pos = esc.next;
          continue;
        }
        if (cur.ch === ')') {
          depth--;
          if (depth === 0) {
            pos = cur.next;
            break;
          }
          pos = cur.next;
          continue;
        }
        if (cur.ch === '(') {
          depth++;
          if (cur.next >= len) {
            error = true;
            break;
          }
          // Per WHATWG URLPattern §3.2: nested groups MUST start with '(?'.
          const afterOpen = input[cur.next]!;
          if (afterOpen !== '?') {
            error = true;
            break;
          }
          pos = cur.next;
          continue;
        }
        pos = cur.next;
      }

      if (error || depth !== 0) {
        invalidChar(start, ch, next);
        continue;
      }

      const body = input.slice(bodyStart, pos - 1);
      if (body.length === 0) {
        invalidChar(start, ch, next);
        continue;
      }

      tokens.push({ type: T_REGEXP, index: start, value: body });
      index = pos;
      continue;
    }

    tokens.push({ type: T_CHAR, index: start, value: ch });
    index = next;
  }

  tokens.push({ type: T_END, index: len, value: '' });
  return tokens;
}

// ---------------------------------------------------------------------------
// WHATWG URL Pattern §1.3 Component Canonicalization Callbacks
// ---------------------------------------------------------------------------

function _canonicalizeProtocol(value: string): string {
  if (value === '') return '';
  const stripped = _stripTabsAndNewlines(value);
  if (stripped === '') return '';
  // WHATWG §1.3: basic URL parse (value + ':') with scheme start state override.
  const first = stripped.charCodeAt(0);
  if (!((first >= 0x41 && first <= 0x5a) || (first >= 0x61 && first <= 0x7a))) {
    throw new TypeError('URLPattern: invalid protocol');
  }
  let out = '';
  for (let i = 0; i < stripped.length; i++) {
    const c = stripped.charCodeAt(i);
    if (c === 0x3a) break;
    if (
      (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x61 && c <= 0x7a) ||
      (c >= 0x30 && c <= 0x39) ||
      c === 0x2b ||
      c === 0x2d ||
      c === 0x2e
    ) {
      out += String.fromCharCode(c >= 0x41 && c <= 0x5a ? c | 32 : c);
    } else {
      throw new TypeError('URLPattern: invalid protocol');
    }
  }
  return out;
}

function _canonicalizeUsername(value: string): string {
  if (value === '') return '';
  const d = new URL('http://dummy.test/');
  d.username = value;
  return d.username;
}

function _canonicalizePassword(value: string): string {
  if (value === '') return '';
  const d = new URL('http://dummy.test/');
  d.password = value;
  return d.password;
}

function _canonicalizeHostname(value: string): string {
  if (value === '') return '';
  const d1 = new URL('http://a.invalid/');
  d1.hostname = value;
  if (d1.hostname !== 'a.invalid') return d1.hostname;
  const d2 = new URL('http://b.invalid/');
  d2.hostname = value;
  if (d2.hostname !== 'b.invalid') return d2.hostname;
  throw new TypeError('URLPattern: invalid hostname');
}

function _canonicalizeIPv6Hostname(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (
      (c >= 0x30 && c <= 0x39) ||
      (c >= 0x61 && c <= 0x66) ||
      c === 0x5b ||
      c === 0x5d ||
      c === 0x3a
    ) {
      out += value[i]!;
    } else if (c >= 0x41 && c <= 0x46) {
      out += String.fromCharCode(c | 32);
    } else {
      throw new TypeError('URLPattern: invalid IPv6 hostname');
    }
  }
  return out;
}

function _canonicalizePort(value: string, protocolValue?: string): string {
  if (value === '') return '';
  const stripped = _stripTabsAndNewlines(value);
  if (stripped === '') return '';
  let digits = '';
  for (let i = 0; i < stripped.length; i++) {
    const c = stripped.charCodeAt(i);
    if (c >= 0x30 && c <= 0x39) digits += stripped[i]!;
    else break;
  }
  if (digits.length === 0) {
    throw new TypeError('URLPattern: invalid port');
  }
  const num = parseInt(digits, 10);
  if (num > 65535) {
    throw new TypeError('URLPattern: port out of range');
  }
  const normalized = String(num);
  if (protocolValue !== undefined && DEFAULT_PORTS[protocolValue] === normalized) {
    return '';
  }
  return normalized;
}

function _canonicalizePathname(value: string): string {
  if (value === '') return '';
  const leadingSlash = value.startsWith('/');
  const modified = leadingSlash ? value : '/-' + value;
  const d = new URL('http://dummy.test/');
  d.pathname = modified;
  const result = d.pathname;
  return leadingSlash ? result : result.slice(2);
}

function _canonicalizeOpaquePathname(value: string): string {
  if (value === '') return '';
  // Prepend 'a' so leading '/' or '//' does not trigger authority parsing, and
  // leading spaces are preserved; trailing spaces before EOF/delimiters follow
  // WHATWG opaque path parsing.
  const d = new URL('dummy:a' + value);
  return d.pathname.slice(1);
}

function _canonicalizeSearch(value: string): string {
  if (value === '') return '';
  const d = new URL('dummy://dummy.test/');
  d.search = '?' + value;
  return d.search.length > 0 ? d.search.slice(1) : '';
}

function _canonicalizeHash(value: string): string {
  if (value === '') return '';
  const d = new URL('dummy://dummy.test/');
  d.hash = '#' + value;
  return d.hash.length > 0 ? d.hash.slice(1) : '';
}

function _hostnamePatternIsIPv6Address(input: string): boolean {
  if (input.length < 2) return false;
  if (input[0] === '[') return true;
  if (input[0] === '{' && input[1] === '[') return true;
  if (input[0] === '\\' && input[1] === '[') return true;
  return false;
}

// ---------------------------------------------------------------------------
// WHATWG URL Pattern §3.3 Pattern Parser, Compiler, and Pattern String Generator
// ---------------------------------------------------------------------------

function _generateSegmentWildcardRegexp(options: PatternOptions): string {
  return options.delimiterCodePoint
    ? `[^${_escapeRegexpString(options.delimiterCodePoint)}]+?`
    : '.+?';
}

function _parsePatternString(
  input: string,
  options: PatternOptions,
  encodingCallback: (value: string) => string,
): PatternPart[] {
  const tokens = _tokenize(input, 'strict');
  const partList: PatternPart[] = [];
  const segmentWildcardRegexp = _generateSegmentWildcardRegexp(options);
  const flags = options.ignoreCase ? 'vi' : 'v';

  let pendingFixedValue = '';
  let nextNumericName = 0;
  const seenNames = new Set<string>();
  let index = 0;

  function tryConsumeToken(type: number): Token | null {
    const tok = tokens[index];
    if (tok !== undefined && tok.type === type) {
      index++;
      return tok;
    }
    return null;
  }

  function tryConsumeModifier(): Token | null {
    return tryConsumeToken(T_OTHER_MODIFIER) ?? tryConsumeToken(T_ASTERISK);
  }

  function tryConsumeRegexpOrWildcard(nameToken: Token | null): Token | null {
    const tok = tryConsumeToken(T_REGEXP);
    if (tok !== null) return tok;
    if (nameToken === null) return tryConsumeToken(T_ASTERISK);
    return null;
  }

  function consumeText(): string {
    let result = '';
    while (true) {
      const tok = tryConsumeToken(T_CHAR) ?? tryConsumeToken(T_ESCAPED_CHAR);
      if (tok === null) break;
      result += tok.value;
    }
    return result;
  }

  function maybeAddPartFromPendingFixedValue(): void {
    if (pendingFixedValue === '') return;
    const encoded = encodingCallback(pendingFixedValue);
    pendingFixedValue = '';
    partList.push({
      type: 'fixed-text',
      value: encoded,
      modifier: '',
      name: '',
      prefix: '',
      suffix: '',
    });
  }

  function addPart(
    prefix: string,
    nameToken: Token | null,
    regexpOrWildcardToken: Token | null,
    suffix: string,
    modifierToken: Token | null,
  ): void {
    let modifier: PatternModifier = '';
    if (modifierToken !== null) {
      if (modifierToken.value === '?') modifier = '?';
      else if (modifierToken.value === '*') modifier = '*';
      else if (modifierToken.value === '+') modifier = '+';
    }

    if (nameToken === null && regexpOrWildcardToken === null && modifier === '') {
      pendingFixedValue += prefix;
      return;
    }

    maybeAddPartFromPendingFixedValue();

    if (nameToken === null && regexpOrWildcardToken === null) {
      if (prefix === '') return;
      const encoded = encodingCallback(prefix);
      partList.push({
        type: 'fixed-text',
        value: encoded,
        modifier,
        name: '',
        prefix: '',
        suffix: '',
      });
      return;
    }

    let regexpValue: string;
    if (regexpOrWildcardToken === null) {
      regexpValue = segmentWildcardRegexp;
    } else if (regexpOrWildcardToken.type === T_ASTERISK) {
      regexpValue = '.*';
    } else {
      regexpValue = regexpOrWildcardToken.value;
    }

    let type: PartType = 'regexp';
    let value = regexpValue;
    if (regexpValue === segmentWildcardRegexp) {
      type = 'segment-wildcard';
      value = '';
    } else if (regexpValue === '.*') {
      type = 'full-wildcard';
      value = '';
    } else {
      // Validate each custom regexp group individually in `v` mode.
      try {
        new RegExp(`^${regexpValue}$`, flags);
      } catch (_e) {
        throw new TypeError(`URLPattern: invalid regular expression (${regexpValue})`);
      }
    }

    let name = '';
    if (nameToken !== null) {
      name = nameToken.value;
    } else if (regexpOrWildcardToken !== null) {
      name = String(nextNumericName++);
    }

    if (seenNames.has(name)) {
      throw new TypeError(`URLPattern: duplicate group name "${name}"`);
    }
    seenNames.add(name);

    const encodedPrefix = prefix === '' ? '' : encodingCallback(prefix);
    const encodedSuffix = suffix === '' ? '' : encodingCallback(suffix);

    partList.push({
      type,
      value,
      modifier,
      name,
      prefix: encodedPrefix,
      suffix: encodedSuffix,
    });
  }

  while (index < tokens.length) {
    const charToken = tryConsumeToken(T_CHAR);
    const nameToken = tryConsumeToken(T_NAME);
    const regexpOrWildcardToken = tryConsumeRegexpOrWildcard(nameToken);

    if (nameToken !== null || regexpOrWildcardToken !== null) {
      let prefix = '';
      if (charToken !== null) {
        if (charToken.value !== options.prefixCodePoint) {
          pendingFixedValue += charToken.value;
        } else {
          prefix = charToken.value;
        }
      }
      maybeAddPartFromPendingFixedValue();
      const modifierToken = tryConsumeModifier();
      addPart(prefix, nameToken, regexpOrWildcardToken, '', modifierToken);
      continue;
    }

    const fixedToken = charToken ?? tryConsumeToken(T_ESCAPED_CHAR);
    if (fixedToken !== null) {
      pendingFixedValue += fixedToken.value;
      continue;
    }

    const openToken = tryConsumeToken(T_OPEN);
    if (openToken !== null) {
      const prefix = consumeText();
      const innerName = tryConsumeToken(T_NAME);
      const innerRegexpOrWildcard = tryConsumeRegexpOrWildcard(innerName);
      const suffix = consumeText();
      const closeToken = tryConsumeToken(T_CLOSE);
      if (closeToken === null) {
        throw new TypeError('URLPattern: unmatched "{"');
      }
      const modifierToken = tryConsumeModifier();
      addPart(prefix, innerName, innerRegexpOrWildcard, suffix, modifierToken);
      continue;
    }

    const endToken = tryConsumeToken(T_END);
    if (endToken !== null) {
      maybeAddPartFromPendingFixedValue();
      break;
    }

    throw new TypeError(`URLPattern: unexpected token "${tokens[index]!.value}"`);
  }

  return partList;
}

function _generateRegexpAndNameList(
  partList: readonly PatternPart[],
  options: PatternOptions,
): { regexp: RegExp; groupNames: string[]; hasRegExpGroups: boolean } {
  const segmentWildcard = _generateSegmentWildcardRegexp(options);
  const groupNames: string[] = [];
  let hasRegExpGroups = false;
  let result = '^';

  for (const part of partList) {
    if (part.type === 'fixed-text') {
      const escaped = _escapeRegexpString(part.value);
      result += part.modifier === '' ? escaped : `(?:${escaped})${part.modifier}`;
      continue;
    }

    groupNames.push(part.name);
    if (part.type === 'regexp') hasRegExpGroups = true;

    const regexpValue =
      part.type === 'segment-wildcard'
        ? segmentWildcard
        : part.type === 'full-wildcard'
          ? '.*'
          : part.value;

    if (part.prefix === '' && part.suffix === '') {
      if (part.modifier === '' || part.modifier === '?') {
        result += `(${regexpValue})${part.modifier}`;
      } else {
        result += `((?:${regexpValue})${part.modifier})`;
      }
      continue;
    }

    const escapedPrefix = _escapeRegexpString(part.prefix);
    const escapedSuffix = _escapeRegexpString(part.suffix);
    if (part.modifier === '' || part.modifier === '?') {
      result += `(?:${escapedPrefix}(${regexpValue})${escapedSuffix})${part.modifier}`;
    } else {
      result += `(?:${escapedPrefix}((?:${regexpValue})(?:${escapedSuffix}${escapedPrefix}(?:${regexpValue}))*)${escapedSuffix})${part.modifier === '*' ? '?' : ''}`;
    }
  }

  result += '$';
  const flags = options.ignoreCase ? 'vi' : 'v';
  return {
    regexp: new RegExp(result, flags),
    groupNames,
    hasRegExpGroups,
  };
}

function _generatePatternString(partList: readonly PatternPart[], options: PatternOptions): string {
  let result = '';
  for (let i = 0; i < partList.length; i++) {
    const part = partList[i]!;
    const prevPart = i > 0 ? partList[i - 1]! : null;
    const nextPart = i + 1 < partList.length ? partList[i + 1]! : null;

    if (part.type === 'fixed-text') {
      if (part.modifier === '') {
        result += _escapePatternString(part.value);
      } else {
        result += `{${_escapePatternString(part.value)}}${part.modifier}`;
      }
      continue;
    }

    const customName = part.name !== '' && !/^\d+$/.test(part.name);
    let needsGrouping =
      part.suffix !== '' || (part.prefix !== '' && part.prefix !== options.prefixCodePoint);

    if (
      !needsGrouping &&
      customName &&
      part.type === 'segment-wildcard' &&
      part.modifier === '' &&
      nextPart !== null
    ) {
      if (nextPart.type === 'fixed-text' && nextPart.value.length > 0) {
        const firstNextCp = nextPart.value.codePointAt(0)!;
        const firstNextCh = firstNextCp > 0xffff ? nextPart.value.slice(0, 2) : nextPart.value[0]!;
        if (RE_IDENT_CONTINUE.test(firstNextCh)) {
          needsGrouping = true;
        }
      } else if (
        nextPart.type !== 'fixed-text' &&
        nextPart.prefix === '' &&
        nextPart.suffix === '' &&
        !(nextPart.name !== '' && !/^\d+$/.test(nextPart.name))
      ) {
        // Prevent a following unnamed group like `(.*)` or `(bar)` from
        // attaching as a custom regexp to this `:name` segment wildcard.
        needsGrouping = true;
      }
    }

    if (
      !needsGrouping &&
      part.prefix === '' &&
      prevPart !== null &&
      prevPart.type === 'fixed-text' &&
      prevPart.value.length > 0 &&
      prevPart.value[prevPart.value.length - 1] === options.prefixCodePoint
    ) {
      needsGrouping = true;
    }

    if (needsGrouping) result += '{';
    result += _escapePatternString(part.prefix);
    if (customName) result += ':' + part.name;

    if (part.type === 'regexp') {
      result += `(${part.value})`;
    } else if (part.type === 'segment-wildcard' && !customName) {
      result += `(${_generateSegmentWildcardRegexp(options)})`;
    } else if (part.type === 'full-wildcard') {
      if (
        !customName &&
        (prevPart === null ||
          prevPart.type === 'fixed-text' ||
          prevPart.modifier !== '' ||
          needsGrouping ||
          part.prefix !== '')
      ) {
        result += '*';
      } else {
        result += '(.*)';
      }
    }

    if (part.type === 'segment-wildcard' && customName && part.suffix !== '') {
      const firstSufCp = part.suffix.codePointAt(0)!;
      const firstSufCh = firstSufCp > 0xffff ? part.suffix.slice(0, 2) : part.suffix[0]!;
      if (RE_IDENT_CONTINUE.test(firstSufCh)) {
        result += '\\';
      }
    }

    result += _escapePatternString(part.suffix);
    if (needsGrouping) result += '}';
    result += part.modifier;
  }
  return result;
}

function _compileComponent(
  input: string | undefined,
  encodingCallback: (value: string) => string,
  options: PatternOptions,
): CompiledComponent {
  const patternStr = input ?? '*';
  const parts = _parsePatternString(patternStr, options, encodingCallback);
  const { regexp, groupNames, hasRegExpGroups } = _generateRegexpAndNameList(parts, options);
  const pattern = _generatePatternString(parts, options);
  return {
    pattern,
    regexp,
    groupNames,
    hasRegExpGroups,
    parts,
  };
}

function _protocolMatchesSpecialScheme(compiled: CompiledComponent): boolean {
  for (const scheme of SPECIAL_SCHEMES) {
    if (compiled.regexp.test(scheme)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// WHATWG URL Pattern §2.1 Constructor String Parser State Machine
// ---------------------------------------------------------------------------

const CSP_INIT = 0;
const CSP_PROTOCOL = 1;
const CSP_AUTHORITY = 2;
const CSP_USERNAME = 3;
const CSP_PASSWORD = 4;
const CSP_HOSTNAME = 5;
const CSP_PORT = 6;
const CSP_PATHNAME = 7;
const CSP_SEARCH = 8;
const CSP_HASH = 9;
const CSP_DONE = 10;

function _parseConstructorString(input: string): URLPatternInit {
  const tokens = _tokenize(input, 'lenient');
  const result: URLPatternInit = {};

  let state = CSP_INIT;
  let tokenIndex = 0;
  let tokenIncrement = 1;
  let groupDepth = 0;
  let hostnameIPv6BracketDepth = 0;
  let protocolMatchesSpecialSchemeFlag = false;
  let componentStart = 0;

  function getSafeToken(idx: number): Token {
    if (idx < tokens.length) return tokens[idx]!;
    return tokens[tokens.length - 1]!;
  }

  function isNonSpecialPatternChar(idx: number, value: string): boolean {
    const tok = getSafeToken(idx);
    if (tok.value !== value) return false;
    return tok.type === T_CHAR || tok.type === T_ESCAPED_CHAR || tok.type === T_INVALID_CHAR;
  }

  function isProtocolSuffix(): boolean {
    return isNonSpecialPatternChar(tokenIndex, ':');
  }

  function nextIsAuthoritySlashes(): boolean {
    return (
      isNonSpecialPatternChar(tokenIndex + 1, '/') && isNonSpecialPatternChar(tokenIndex + 2, '/')
    );
  }

  function isIdentityTerminator(): boolean {
    return isNonSpecialPatternChar(tokenIndex, '@');
  }

  function isPathnameStart(): boolean {
    return isNonSpecialPatternChar(tokenIndex, '/');
  }

  function isSearchPrefix(): boolean {
    if (isNonSpecialPatternChar(tokenIndex, '?')) return true;
    const tok = getSafeToken(tokenIndex);
    if (tok.value !== '?') return false;
    const prevIdx = tokenIndex - 1;
    if (prevIdx < 0) return true;
    const prevTok = getSafeToken(prevIdx);
    if (
      prevTok.type === T_NAME ||
      prevTok.type === T_REGEXP ||
      prevTok.type === T_CLOSE ||
      prevTok.type === T_ASTERISK
    ) {
      return false;
    }
    return true;
  }

  function isHashPrefix(): boolean {
    return isNonSpecialPatternChar(tokenIndex, '#');
  }

  function isGroupOpen(): boolean {
    return getSafeToken(tokenIndex).type === T_OPEN;
  }

  function isGroupClose(): boolean {
    return getSafeToken(tokenIndex).type === T_CLOSE;
  }

  function isIPv6Open(): boolean {
    return isNonSpecialPatternChar(tokenIndex, '[');
  }

  function isIPv6Close(): boolean {
    return isNonSpecialPatternChar(tokenIndex, ']');
  }

  function isPasswordPrefix(): boolean {
    return isNonSpecialPatternChar(tokenIndex, ':');
  }

  function isPortPrefix(): boolean {
    return isNonSpecialPatternChar(tokenIndex, ':');
  }

  function makeComponentString(): string {
    const startToken = getSafeToken(componentStart);
    const endToken = getSafeToken(tokenIndex);
    return input.slice(startToken.index, endToken.index);
  }

  function computeProtocolMatchesSpecialSchemeFlag(): void {
    const protocolString = makeComponentString();
    const compiled = _compileComponent(protocolString, _canonicalizeProtocol, {
      delimiterCodePoint: '',
      prefixCodePoint: '',
      ignoreCase: false,
    });
    protocolMatchesSpecialSchemeFlag = _protocolMatchesSpecialScheme(compiled);
  }

  function rewind(): void {
    tokenIndex = componentStart;
    tokenIncrement = 0;
  }

  function rewindAndSetState(newState: number): void {
    rewind();
    state = newState;
  }

  function changeState(newState: number, skip: number): void {
    if (state !== CSP_INIT && state !== CSP_AUTHORITY && state !== CSP_DONE) {
      const value = makeComponentString();
      if (state === CSP_PROTOCOL) result.protocol = value;
      else if (state === CSP_USERNAME) result.username = value;
      else if (state === CSP_PASSWORD) result.password = value;
      else if (state === CSP_HOSTNAME) result.hostname = value;
      else if (state === CSP_PORT) result.port = value;
      else if (state === CSP_PATHNAME) result.pathname = value;
      else if (state === CSP_SEARCH) result.search = value;
      else if (state === CSP_HASH) result.hash = value;
    }

    if (state !== CSP_INIT) {
      if (
        (state === CSP_PROTOCOL ||
          state === CSP_AUTHORITY ||
          state === CSP_USERNAME ||
          state === CSP_PASSWORD) &&
        (newState === CSP_PORT ||
          newState === CSP_PATHNAME ||
          newState === CSP_SEARCH ||
          newState === CSP_HASH ||
          newState === CSP_DONE)
      ) {
        if (result.hostname === undefined) result.hostname = '';
      }

      if (
        (state === CSP_PROTOCOL ||
          state === CSP_AUTHORITY ||
          state === CSP_USERNAME ||
          state === CSP_PASSWORD ||
          state === CSP_HOSTNAME) &&
        (newState === CSP_PATHNAME ||
          newState === CSP_SEARCH ||
          newState === CSP_HASH ||
          newState === CSP_DONE)
      ) {
        if (result.port === undefined) result.port = '';
      }

      if (
        (state === CSP_PROTOCOL ||
          state === CSP_AUTHORITY ||
          state === CSP_USERNAME ||
          state === CSP_PASSWORD ||
          state === CSP_HOSTNAME ||
          state === CSP_PORT) &&
        (newState === CSP_SEARCH || newState === CSP_HASH)
      ) {
        if (result.pathname === undefined) {
          result.pathname = protocolMatchesSpecialSchemeFlag ? '/' : '';
        }
      }

      if (
        (state === CSP_PROTOCOL ||
          state === CSP_AUTHORITY ||
          state === CSP_USERNAME ||
          state === CSP_PASSWORD ||
          state === CSP_HOSTNAME ||
          state === CSP_PORT ||
          state === CSP_PATHNAME) &&
        newState === CSP_HASH
      ) {
        if (result.search === undefined) result.search = '';
      }
    }

    state = newState;
    tokenIndex += skip;
    componentStart = tokenIndex;
    tokenIncrement = 0;
  }

  while (tokenIndex < tokens.length) {
    tokenIncrement = 1;
    const tok = tokens[tokenIndex]!;

    if (tok.type === T_END) {
      if (state === CSP_INIT) {
        rewind();
        if (isHashPrefix()) {
          changeState(CSP_HASH, 1);
        } else if (isSearchPrefix()) {
          changeState(CSP_SEARCH, 1);
        } else {
          changeState(CSP_PATHNAME, 0);
        }
        continue;
      }
      if (state === CSP_AUTHORITY) {
        rewindAndSetState(CSP_HOSTNAME);
        continue;
      }
      changeState(CSP_DONE, 0);
      break;
    }

    if (isGroupOpen()) {
      groupDepth++;
      tokenIndex += tokenIncrement;
      continue;
    }

    if (groupDepth > 0) {
      if (isGroupClose()) {
        groupDepth--;
      } else {
        tokenIndex += tokenIncrement;
        continue;
      }
    }

    switch (state) {
      case CSP_INIT: {
        if (isProtocolSuffix()) {
          rewindAndSetState(CSP_PROTOCOL);
        }
        break;
      }

      case CSP_PROTOCOL: {
        if (isProtocolSuffix()) {
          computeProtocolMatchesSpecialSchemeFlag();
          let nextState = CSP_PATHNAME;
          let skip = 1;
          if (nextIsAuthoritySlashes()) {
            nextState = CSP_AUTHORITY;
            skip = 3;
          } else if (protocolMatchesSpecialSchemeFlag) {
            nextState = CSP_AUTHORITY;
          }
          changeState(nextState, skip);
        }
        break;
      }

      case CSP_AUTHORITY: {
        if (isIdentityTerminator()) {
          rewindAndSetState(CSP_USERNAME);
        } else if (isPathnameStart() || isSearchPrefix() || isHashPrefix()) {
          rewindAndSetState(CSP_HOSTNAME);
        }
        break;
      }

      case CSP_USERNAME: {
        if (isPasswordPrefix()) {
          changeState(CSP_PASSWORD, 1);
        } else if (isIdentityTerminator()) {
          changeState(CSP_HOSTNAME, 1);
        }
        break;
      }

      case CSP_PASSWORD: {
        if (isIdentityTerminator()) {
          changeState(CSP_HOSTNAME, 1);
        }
        break;
      }

      case CSP_HOSTNAME: {
        if (isIPv6Open()) {
          hostnameIPv6BracketDepth++;
        } else if (isIPv6Close()) {
          hostnameIPv6BracketDepth--;
        } else if (isPortPrefix() && hostnameIPv6BracketDepth === 0) {
          changeState(CSP_PORT, 1);
        } else if (isPathnameStart()) {
          changeState(CSP_PATHNAME, 0);
        } else if (isSearchPrefix()) {
          changeState(CSP_SEARCH, 1);
        } else if (isHashPrefix()) {
          changeState(CSP_HASH, 1);
        }
        break;
      }

      case CSP_PORT: {
        if (isPathnameStart()) {
          changeState(CSP_PATHNAME, 0);
        } else if (isSearchPrefix()) {
          changeState(CSP_SEARCH, 1);
        } else if (isHashPrefix()) {
          changeState(CSP_HASH, 1);
        }
        break;
      }

      case CSP_PATHNAME: {
        if (isSearchPrefix()) {
          changeState(CSP_SEARCH, 1);
        } else if (isHashPrefix()) {
          changeState(CSP_HASH, 1);
        }
        break;
      }

      case CSP_SEARCH: {
        if (isHashPrefix()) {
          changeState(CSP_HASH, 1);
        }
        break;
      }

      case CSP_HASH:
        break;
    }

    tokenIndex += tokenIncrement;
  }

  return result;
}

// ---------------------------------------------------------------------------
// WHATWG URL Pattern §2.3 URLPatternInit Processing
// ---------------------------------------------------------------------------

function _processBaseURLString(input: string, type: 'pattern' | 'url'): string {
  return type === 'pattern' ? _escapePatternString(input) : input;
}

function _processProtocolForInit(value: string, type: 'pattern' | 'url'): string {
  let stripped = value.endsWith(':') ? value.slice(0, -1) : value;
  if (type === 'pattern') return stripped;
  return _canonicalizeProtocol(stripped);
}

function _processUsernameForInit(value: string, type: 'pattern' | 'url'): string {
  if (type === 'pattern') return value;
  return _canonicalizeUsername(value);
}

function _processPasswordForInit(value: string, type: 'pattern' | 'url'): string {
  if (type === 'pattern') return value;
  return _canonicalizePassword(value);
}

function _processHostnameForInit(value: string, type: 'pattern' | 'url'): string {
  if (type === 'pattern') return value;
  return _canonicalizeHostname(value);
}

function _processPortForInit(
  value: string,
  protocolValue: string | undefined,
  type: 'pattern' | 'url',
): string {
  if (type === 'pattern') return value;
  return _canonicalizePort(value, protocolValue);
}

function _processPathnameForInit(
  value: string,
  protocolValue: string | undefined,
  type: 'pattern' | 'url',
): string {
  if (type === 'pattern') return value;
  if (
    protocolValue === undefined ||
    protocolValue === '' ||
    SPECIAL_SCHEME_SET.has(protocolValue)
  ) {
    return _canonicalizePathname(value);
  }
  return _canonicalizeOpaquePathname(value);
}

function _processSearchForInit(value: string, type: 'pattern' | 'url'): string {
  const stripped = value.startsWith('?') ? value.slice(1) : value;
  if (type === 'pattern') return stripped;
  return _canonicalizeSearch(stripped);
}

function _processHashForInit(value: string, type: 'pattern' | 'url'): string {
  const stripped = value.startsWith('#') ? value.slice(1) : value;
  if (type === 'pattern') return stripped;
  return _canonicalizeHash(stripped);
}

function _isAbsolutePathname(input: string, type: 'pattern' | 'url'): boolean {
  if (input.length === 0) return false;
  if (input[0] === '/') return true;
  if (type === 'url') return false;
  if (input.length < 2) return false;
  if (input[0] === '\\' && input[1] === '/') return true;
  if (input[0] === '{' && input[1] === '/') return true;
  return false;
}

function _processURLPatternInit(
  init: URLPatternInit,
  type: 'pattern' | 'url',
  defaults: Partial<URLPatternInit>,
): URLPatternInit {
  const result: URLPatternInit = { ...defaults };
  let baseURL: URL | null = null;

  if (init.baseURL !== undefined) {
    baseURL = new URL(_toUSVString(init.baseURL));
    if (init.protocol === undefined) {
      result.protocol = _processBaseURLString(
        baseURL.protocol.endsWith(':') ? baseURL.protocol.slice(0, -1) : baseURL.protocol,
        type,
      );
    }
    if (
      type !== 'pattern' &&
      init.protocol === undefined &&
      init.hostname === undefined &&
      init.port === undefined &&
      init.username === undefined
    ) {
      result.username = _processBaseURLString(baseURL.username, type);
    }
    if (
      type !== 'pattern' &&
      init.protocol === undefined &&
      init.hostname === undefined &&
      init.port === undefined &&
      init.username === undefined &&
      init.password === undefined
    ) {
      result.password = _processBaseURLString(baseURL.password, type);
    }
    if (init.protocol === undefined && init.hostname === undefined) {
      const baseHost = baseURL.hostname;
      result.hostname = _processBaseURLString(baseHost, type);
    }
    if (init.protocol === undefined && init.hostname === undefined && init.port === undefined) {
      result.port = baseURL.port;
    }
    if (
      init.protocol === undefined &&
      init.hostname === undefined &&
      init.port === undefined &&
      init.pathname === undefined
    ) {
      result.pathname = _processBaseURLString(baseURL.pathname, type);
    }
    if (
      init.protocol === undefined &&
      init.hostname === undefined &&
      init.port === undefined &&
      init.pathname === undefined &&
      init.search === undefined
    ) {
      const baseSearch = baseURL.search.startsWith('?') ? baseURL.search.slice(1) : baseURL.search;
      result.search = _processBaseURLString(baseSearch, type);
    }
    if (
      init.protocol === undefined &&
      init.hostname === undefined &&
      init.port === undefined &&
      init.pathname === undefined &&
      init.search === undefined &&
      init.hash === undefined
    ) {
      const baseHash = baseURL.hash.startsWith('#') ? baseURL.hash.slice(1) : baseURL.hash;
      result.hash = _processBaseURLString(baseHash, type);
    }
  }

  if (init.protocol !== undefined) {
    result.protocol = _processProtocolForInit(_toUSVString(init.protocol), type);
  }
  if (init.username !== undefined) {
    result.username = _processUsernameForInit(_toUSVString(init.username), type);
  }
  if (init.password !== undefined) {
    result.password = _processPasswordForInit(_toUSVString(init.password), type);
  }
  if (init.hostname !== undefined) {
    result.hostname = _processHostnameForInit(_toUSVString(init.hostname), type);
  }

  const resultProtocol = result.protocol;
  if (init.port !== undefined) {
    result.port = _processPortForInit(_toUSVString(init.port), resultProtocol, type);
  }

  if (init.pathname !== undefined) {
    let pathname = _toUSVString(init.pathname);
    if (
      baseURL !== null &&
      init.protocol === undefined &&
      init.hostname === undefined &&
      init.port === undefined &&
      !_isAbsolutePathname(pathname, type)
    ) {
      const baseProto = baseURL.protocol.endsWith(':')
        ? baseURL.protocol.slice(0, -1)
        : baseURL.protocol;
      // Only resolve relative pathnames against non-opaque base URLs.
      if (SPECIAL_SCHEME_SET.has(baseProto) || baseURL.pathname.startsWith('/')) {
        const basePath = _processBaseURLString(baseURL.pathname, type);
        const slashIdx = basePath.lastIndexOf('/');
        if (slashIdx >= 0) {
          pathname = basePath.slice(0, slashIdx + 1) + pathname;
        }
      }
    }
    result.pathname = _processPathnameForInit(pathname, resultProtocol, type);
  }

  if (init.search !== undefined) {
    result.search = _processSearchForInit(_toUSVString(init.search), type);
  }
  if (init.hash !== undefined) {
    result.hash = _processHashForInit(_toUSVString(init.hash), type);
  }

  return result;
}

// ---------------------------------------------------------------------------
// generate() and URLPattern.compareComponent() helpers
// ---------------------------------------------------------------------------

function _encodeGeneratedGroup(
  component: URLPatternComponentName,
  value: string,
  protocolMatchesSpecial: boolean,
): string {
  if (component === 'pathname') {
    if (value.includes('/')) {
      throw new TypeError('URLPattern.generate: pathname groups cannot contain "/"');
    }
    if (!protocolMatchesSpecial) return value;
    return encodeURIComponent(value);
  }
  return value;
}

function _generateFromComponent(
  compiled: CompiledComponent,
  component: URLPatternComponentName,
  groups: Record<string, unknown>,
  protocolMatchesSpecial: boolean,
): string {
  let output = '';
  for (const part of compiled.parts) {
    if (part.modifier !== '') {
      throw new TypeError('URLPattern.generate: group modifiers are not supported');
    }
    if (part.type === 'fixed-text') {
      output += part.value;
      continue;
    }
    if (part.type === 'segment-wildcard' && part.name !== '' && !/^\d+$/.test(part.name)) {
      if (!_hasOwn(groups, part.name)) {
        throw new TypeError(`URLPattern.generate: missing group "${part.name}"`);
      }
      output +=
        part.prefix +
        _encodeGeneratedGroup(component, String(groups[part.name]), protocolMatchesSpecial) +
        part.suffix;
      continue;
    }
    throw new TypeError('URLPattern.generate: unsupported pattern syntax');
  }
  if (component === 'hostname' && output !== '*') {
    return _canonicalizeHostname(output);
  }
  return output;
}

function _compareModifierRank(mod: PatternModifier): number {
  if (mod === '*') return 0;
  if (mod === '?') return 1;
  if (mod === '+') return 2;
  return 3;
}

function _comparePartTypeRank(type: PartType): number {
  if (type === 'full-wildcard') return 0;
  if (type === 'segment-wildcard') return 1;
  if (type === 'regexp') return 2;
  return 3; // fixed-text
}

function _compareStrings(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function _compareSinglePart(left: PatternPart, right: PatternPart): number {
  const typeDiff = Math.sign(_comparePartTypeRank(left.type) - _comparePartTypeRank(right.type));
  if (typeDiff !== 0) return typeDiff;

  const prefixDiff = _compareStrings(left.prefix, right.prefix);
  if (prefixDiff !== 0) return prefixDiff;

  if (left.type === 'fixed-text' || left.type === 'regexp') {
    const valDiff = _compareStrings(left.value, right.value);
    if (valDiff !== 0) return valDiff;
  }

  const suffixDiff = _compareStrings(left.suffix, right.suffix);
  if (suffixDiff !== 0) return suffixDiff;

  return Math.sign(_compareModifierRank(left.modifier) - _compareModifierRank(right.modifier));
}

function _compareComponentParts(
  leftParts: readonly PatternPart[],
  rightParts: readonly PatternPart[],
): number {
  // Expand parts with non-empty prefix/suffix into comparable units when
  // comparing fixed-text against prefixed parts so `/foo/bar` vs `/foo/:bar`
  // compares segment by segment per the URLPattern compare proposal.
  function normalizeForCompare(parts: readonly PatternPart[]): PatternPart[] {
    const out: PatternPart[] = [];
    for (const part of parts) {
      if (
        part.type !== 'fixed-text' &&
        part.modifier === '' &&
        (part.prefix !== '' || part.suffix !== '')
      ) {
        if (part.prefix !== '') {
          out.push({
            type: 'fixed-text',
            value: part.prefix,
            modifier: '',
            name: '',
            prefix: '',
            suffix: '',
          });
        }
        out.push({ ...part, prefix: '', suffix: '' });
        if (part.suffix !== '') {
          out.push({
            type: 'fixed-text',
            value: part.suffix,
            modifier: '',
            name: '',
            prefix: '',
            suffix: '',
          });
        }
      } else {
        out.push(part);
      }
    }
    // Merge adjacent unmodified fixed-text parts.
    const merged: PatternPart[] = [];
    for (const p of out) {
      const prev = merged[merged.length - 1];
      if (
        prev &&
        prev.type === 'fixed-text' &&
        prev.modifier === '' &&
        p.type === 'fixed-text' &&
        p.modifier === ''
      ) {
        prev.value += p.value;
      } else {
        merged.push({ ...p });
      }
    }
    return merged;
  }

  const left = normalizeForCompare(leftParts);
  const right = normalizeForCompare(rightParts);

  let i = 0;
  let j = 0;
  let lOff = 0;
  let rOff = 0;

  while (i < left.length && j < right.length) {
    const lp = left[i]!;
    const rp = right[j]!;

    // Compare common prefix of two unmodified fixed-text parts so that
    // `/foo/bar` vs `/foo/` + `:bar` compares `bar` against `:bar`.
    if (
      lp.type === 'fixed-text' &&
      lp.modifier === '' &&
      rp.type === 'fixed-text' &&
      rp.modifier === ''
    ) {
      const lRem = lp.value.slice(lOff);
      const rRem = rp.value.slice(rOff);
      const minLen = Math.min(lRem.length, rRem.length);
      for (let k = 0; k < minLen; k++) {
        if (lRem[k] !== rRem[k]) return lRem[k]! < rRem[k]! ? -1 : 1;
      }
      if (lRem.length === rRem.length) {
        i++;
        j++;
        lOff = 0;
        rOff = 0;
      } else if (lRem.length < rRem.length) {
        i++;
        lOff = 0;
        rOff += minLen;
      } else {
        j++;
        rOff = 0;
        lOff += minLen;
      }
      continue;
    }

    const effLeft = lOff > 0 ? { ...lp, value: lp.value.slice(lOff) } : lp;
    const effRight = rOff > 0 ? { ...rp, value: rp.value.slice(rOff) } : rp;
    const cmp = _compareSinglePart(effLeft, effRight);
    if (cmp !== 0) return cmp;
    i++;
    j++;
    lOff = 0;
    rOff = 0;
  }

  if (i === left.length && j === right.length) return 0;
  if (i === left.length) {
    const nextRight = right[j]!;
    return nextRight.type === 'fixed-text' && nextRight.modifier === '' ? -1 : 1;
  }
  const nextLeft = left[i]!;
  return nextLeft.type === 'fixed-text' && nextLeft.modifier === '' ? 1 : -1;
}

// ---------------------------------------------------------------------------
// Matching helpers
// ---------------------------------------------------------------------------

function _matchComponent(
  compiled: CompiledComponent,
  value: string,
): URLPatternComponentResult | null {
  const m = compiled.regexp.exec(value);
  if (m === null) return null;
  const groups: Record<string, string | undefined> = {};
  for (let i = 0; i < compiled.groupNames.length; i++) {
    groups[compiled.groupNames[i]!] = m[i + 1];
  }
  return { input: value, groups };
}

function _isURLPatternInitObject(input: unknown): input is URLPatternInit {
  return input !== null && typeof input === 'object';
}

function _hasHref(input: unknown): input is { href: string } {
  return (
    input !== null &&
    typeof input === 'object' &&
    typeof (input as { href?: unknown }).href === 'string'
  );
}

function _extractMatchComponents(
  input: string | URLPatternInit | { href: string },
  baseURL?: string,
): { components: URLComponentDict; inputs: Array<string | URLPatternInit> } | null {
  if (_isURLPatternInitObject(input) && !_hasHref(input)) {
    if (baseURL !== undefined) {
      throw new TypeError('URLPattern: baseURL cannot be provided with an object input');
    }
    try {
      const processed = _processURLPatternInit(input, 'url', {
        protocol: '',
        username: '',
        password: '',
        hostname: '',
        port: '',
        pathname: '',
        search: '',
        hash: '',
      });
      return {
        components: {
          protocol: processed.protocol ?? '',
          username: processed.username ?? '',
          password: processed.password ?? '',
          hostname: processed.hostname ?? '',
          port: processed.port ?? '',
          pathname: processed.pathname ?? '',
          search: processed.search ?? '',
          hash: processed.hash ?? '',
        },
        inputs: [input],
      };
    } catch (_e) {
      return null;
    }
  }

  const inputStr = _hasHref(input) ? input.href : _toUSVString(input);
  const inputs: Array<string | URLPatternInit> =
    baseURL !== undefined ? [inputStr, _toUSVString(baseURL)] : [inputStr];
  try {
    const url =
      baseURL !== undefined ? new URL(inputStr, _toUSVString(baseURL)) : new URL(inputStr);
    return {
      components: {
        protocol: url.protocol.endsWith(':') ? url.protocol.slice(0, -1) : url.protocol,
        username: url.username,
        password: url.password,
        hostname: url.hostname,
        port: url.port,
        pathname: url.pathname,
        search: url.search.startsWith('?') ? url.search.slice(1) : url.search,
        hash: url.hash.startsWith('#') ? url.hash.slice(1) : url.hash,
      },
      inputs,
    };
  } catch (_e) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// URLPattern
// ---------------------------------------------------------------------------

/**
 * WHATWG `URLPattern` implementation for matching URLs by component.
 *
 * Patterns may be supplied as a URL-like pattern string (with optional
 * `baseURL`) or as a `URLPatternInit` dictionary. Installed on `globalThis`.
 *
 * ```ts no_run
 * const pattern = new URLPattern({ pathname: '/users/:id' });
 * pattern.test('https://example.com/users/42'); // true
 *
 * const match = pattern.exec('https://example.com/users/42');
 * match?.pathname.groups.id; // "42"
 * ```
 */
export class URLPattern {
  #protocol: CompiledComponent;
  #username: CompiledComponent;
  #password: CompiledComponent;
  #hostname: CompiledComponent;
  #port: CompiledComponent;
  #pathname: CompiledComponent;
  #search: CompiledComponent;
  #hash: CompiledComponent;
  #protocolMatchesSpecial: boolean;

  #componentPattern(component: URLPatternComponentName): CompiledComponent {
    if (component === 'protocol') return this.#protocol;
    if (component === 'username') return this.#username;
    if (component === 'password') return this.#password;
    if (component === 'hostname') return this.#hostname;
    if (component === 'port') return this.#port;
    if (component === 'pathname') return this.#pathname;
    if (component === 'search') return this.#search;
    return this.#hash;
  }

  /**
   * Create a `URLPattern` from a pattern string (with optional `baseURL`),
   * component dictionary, or omitted input.
   *
   * ```ts no_run
   * const pattern = new URLPattern('/files/:name', 'https://example.com', {
   *   ignoreCase: true,
   * });
   * pattern.hostname; // "example.com"
   * ```
   */
  constructor(
    input: string | URLPatternInit = {},
    baseURLOrOptions?: string | URLPatternOptions,
    options?: URLPatternOptions,
  ) {
    let baseURL: string | undefined;
    let ctorOptions: URLPatternOptions | undefined;

    if (typeof baseURLOrOptions === 'string') {
      baseURL = _toUSVString(baseURLOrOptions);
      ctorOptions = options;
    } else if (
      baseURLOrOptions !== undefined &&
      typeof baseURLOrOptions === 'object' &&
      baseURLOrOptions !== null
    ) {
      ctorOptions = baseURLOrOptions;
    } else if (baseURLOrOptions !== undefined) {
      // WebIDL: second arg could be coerced to string when 3 args or primitive.
      if (options !== undefined || typeof input === 'string') {
        baseURL = _toUSVString(baseURLOrOptions);
        ctorOptions = options;
      } else {
        throw new TypeError('URLPattern: invalid options argument');
      }
    }

    const ignoreCase = Boolean(ctorOptions?.ignoreCase);
    let init: URLPatternInit;

    if (typeof input === 'string') {
      init = _parseConstructorString(_toUSVString(input));
      if (baseURL === undefined && init.protocol === undefined) {
        throw new TypeError('URLPattern: relative pattern string requires a baseURL');
      }
      if (baseURL !== undefined) {
        init.baseURL = baseURL;
      }
    } else if (_isURLPatternInitObject(input)) {
      if (baseURL !== undefined) {
        throw new TypeError(
          'URLPattern: baseURL argument cannot be used with a URLPatternInit object',
        );
      }
      init = input;
    } else {
      throw new TypeError('URLPattern: first argument must be a string or object');
    }

    const processed = _processURLPatternInit(init, 'pattern', {});

    // WHATWG URLPattern §1.2 step 16: clear default port when protocol is an
    // exact special scheme string and port equals its default port string.
    if (
      processed.protocol !== undefined &&
      processed.port !== undefined &&
      DEFAULT_PORTS[processed.protocol] === processed.port
    ) {
      processed.port = '';
    }

    const defaultOpts: PatternOptions = {
      delimiterCodePoint: '',
      prefixCodePoint: '',
      ignoreCase: false,
    };
    const defaultCaseOpts: PatternOptions = {
      delimiterCodePoint: '',
      prefixCodePoint: '',
      ignoreCase,
    };
    const hostnameOpts: PatternOptions = {
      delimiterCodePoint: '.',
      prefixCodePoint: '.',
      ignoreCase: false,
    };

    this.#protocol = _compileComponent(processed.protocol, _canonicalizeProtocol, defaultOpts);
    this.#username = _compileComponent(processed.username, _canonicalizeUsername, defaultOpts);
    this.#password = _compileComponent(processed.password, _canonicalizePassword, defaultOpts);

    const hostnameInput = processed.hostname ?? '*';
    const hostnameCallback = _hostnamePatternIsIPv6Address(hostnameInput)
      ? _canonicalizeIPv6Hostname
      : _canonicalizeHostname;
    this.#hostname = _compileComponent(hostnameInput, hostnameCallback, hostnameOpts);

    this.#port = _compileComponent(processed.port, (v) => _canonicalizePort(v), defaultOpts);

    const isSpecial = _protocolMatchesSpecialScheme(this.#protocol);
    this.#protocolMatchesSpecial = isSpecial;

    if (isSpecial) {
      this.#pathname = _compileComponent(processed.pathname, _canonicalizePathname, {
        delimiterCodePoint: '/',
        prefixCodePoint: '/',
        ignoreCase,
      });
    } else {
      this.#pathname = _compileComponent(
        processed.pathname,
        _canonicalizeOpaquePathname,
        defaultCaseOpts,
      );
    }

    this.#search = _compileComponent(processed.search, _canonicalizeSearch, defaultCaseOpts);
    this.#hash = _compileComponent(processed.hash, _canonicalizeHash, defaultCaseOpts);
  }

  /**
   * Protocol pattern without the trailing colon.
   *
   * ```typescript no_run
   * new URLPattern({ protocol: 'https' }).protocol; // "https"
   * ```
   */
  get protocol(): string {
    return this.#protocol.pattern;
  }

  /**
   * Username pattern.
   *
   * ```typescript no_run
   * new URLPattern({ username: '*' }).username; // "*"
   * ```
   */
  get username(): string {
    return this.#username.pattern;
  }

  /**
   * Password pattern.
   *
   * ```typescript no_run
   * new URLPattern({ password: '*' }).password; // "*"
   * ```
   */
  get password(): string {
    return this.#password.pattern;
  }

  /**
   * Hostname pattern in canonical form.
   *
   * ```ts no_run
   * new URLPattern({ hostname: ':sub.example.com' }).hostname; // ":sub.example.com"
   * new URLPattern({ hostname: 'café.example' }).hostname;     // "xn--caf-dma.example"
   * ```
   */
  get hostname(): string {
    return this.#hostname.pattern;
  }

  /**
   * Port pattern.
   *
   * ```typescript no_run
   * new URLPattern({ port: '8080' }).port; // "8080"
   * ```
   */
  get port(): string {
    return this.#port.pattern;
  }

  /**
   * Pathname pattern in canonical form.
   *
   * ```ts no_run
   * new URLPattern({ pathname: '/users/:id' }).pathname; // "/users/:id"
   * ```
   */
  get pathname(): string {
    return this.#pathname.pattern;
  }

  /**
   * Search pattern without leading question mark.
   *
   * ```typescript no_run
   * new URLPattern({ search: 'q=:term' }).search; // "q=:term"
   * ```
   */
  get search(): string {
    return this.#search.pattern;
  }

  /**
   * Hash pattern without leading hash.
   *
   * ```typescript no_run
   * new URLPattern({ hash: 'top' }).hash; // "top"
   * ```
   */
  get hash(): string {
    return this.#hash.pattern;
  }

  /**
   * True when any component contains an explicit regexp group.
   *
   * ```ts no_run
   * new URLPattern({ pathname: '/:id(\\d+)' }).hasRegExpGroups; // true
   * new URLPattern({ pathname: '/:id' }).hasRegExpGroups;      // false
   * ```
   */
  get hasRegExpGroups(): boolean {
    return (
      this.#protocol.hasRegExpGroups ||
      this.#username.hasRegExpGroups ||
      this.#password.hasRegExpGroups ||
      this.#hostname.hasRegExpGroups ||
      this.#port.hasRegExpGroups ||
      this.#pathname.hasRegExpGroups ||
      this.#search.hasRegExpGroups ||
      this.#hash.hasRegExpGroups
    );
  }

  /**
   * Return true when input matches every URL component pattern.
   *
   * ```typescript no_run
   * const pattern = new URLPattern({ pathname: '/users/:id' });
   * pattern.test('https://example.com/users/42'); // true
   * ```
   */
  test(input: string | { href: string } | URLPatternInit = {}, baseURL?: string): boolean {
    const protocol = this.#protocol;
    const extracted = _extractMatchComponents(input, baseURL);
    if (extracted === null) return false;
    const { components } = extracted;
    return (
      protocol.regexp.test(components.protocol) &&
      this.#username.regexp.test(components.username) &&
      this.#password.regexp.test(components.password) &&
      this.#hostname.regexp.test(components.hostname) &&
      this.#port.regexp.test(components.port) &&
      this.#pathname.regexp.test(components.pathname) &&
      this.#search.regexp.test(components.search) &&
      this.#hash.regexp.test(components.hash)
    );
  }

  /**
   * Match input and return per-component inputs and capture groups.
   *
   * ```typescript no_run
   * const pattern = new URLPattern({ pathname: '/users/:id' });
   * const match = pattern.exec('https://example.com/users/42');
   * match?.pathname.groups.id; // "42"
   * ```
   */
  exec(
    input: string | { href: string } | URLPatternInit = {},
    baseURL?: string,
  ): URLPatternResult | null {
    const protocolPattern = this.#protocol;
    const extracted = _extractMatchComponents(input, baseURL);
    if (extracted === null) return null;
    const { components, inputs } = extracted;
    const protocol = _matchComponent(protocolPattern, components.protocol);
    if (protocol === null) return null;
    const username = _matchComponent(this.#username, components.username);
    if (username === null) return null;
    const password = _matchComponent(this.#password, components.password);
    if (password === null) return null;
    const hostname = _matchComponent(this.#hostname, components.hostname);
    if (hostname === null) return null;
    const port = _matchComponent(this.#port, components.port);
    if (port === null) return null;
    const pathname = _matchComponent(this.#pathname, components.pathname);
    if (pathname === null) return null;
    const search = _matchComponent(this.#search, components.search);
    if (search === null) return null;
    const hash = _matchComponent(this.#hash, components.hash);
    if (hash === null) return null;
    return {
      inputs,
      protocol,
      username,
      password,
      hostname,
      port,
      pathname,
      search,
      hash,
    };
  }

  /**
   * Generate one URL component from literal text and simple named groups.
   *
   * ```ts no_run
   * new URLPattern({ pathname: '/users/:id' }).generate('pathname', { id: '42' });
   * // "/users/42"
   * ```
   */
  generate(component: string, groups: Record<string, unknown> = {}): string {
    const isSpecial = this.#protocolMatchesSpecial;
    if (!URL_PATTERN_COMPONENT_NAMES.has(component)) {
      throw new TypeError('URLPattern.generate: invalid component');
    }
    if (groups === null || typeof groups !== 'object') {
      throw new TypeError('URLPattern.generate: groups must be an object');
    }
    const name = component as URLPatternComponentName;
    return _generateFromComponent(this.#componentPattern(name), name, groups, isSpecial);
  }

  /**
   * Compare two URLPattern component patterns for routing precedence.
   *
   * ```ts no_run
   * URLPattern.compareComponent(
   *   'pathname',
   *   new URLPattern({ pathname: '/users/:id' }),
   *   new URLPattern({ pathname: '/users/*' }),
   * ); // 1
   * ```
   */
  static compareComponent(component: string, left: URLPattern, right: URLPattern): number {
    if (!URL_PATTERN_COMPONENT_NAMES.has(component)) {
      throw new TypeError('URLPattern.compareComponent: invalid component');
    }
    if (!(left instanceof URLPattern) || !(right instanceof URLPattern)) {
      throw new TypeError('URLPattern.compareComponent: arguments must be URLPattern instances');
    }
    const name = component as URLPatternComponentName;
    return _compareComponentParts(
      left.#componentPattern(name).parts,
      right.#componentPattern(name).parts,
    );
  }
}

patchWebIdlInterface(URLPattern, {
  tag: 'URLPattern',
  constructorLength: 0,
  enumerablePrototypeMembers: [
    'protocol',
    'username',
    'password',
    'hostname',
    'port',
    'pathname',
    'search',
    'hash',
    'hasRegExpGroups',
    'test',
    'exec',
    'generate',
  ],
  enumerableStaticMembers: ['compareComponent'],
  memberLengths: {
    test: 0,
    exec: 0,
    generate: 1,
  },
});
