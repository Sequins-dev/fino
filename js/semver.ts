/**
 * fino:semver — semantic version parsing, comparison, and range matching.
 *
 * Implements the SemVer 2.0.0 precedence rules plus the npm-style range forms
 * used by the Fino package installer: comparators, hyphen ranges, wildcards,
 * tilde ranges, caret ranges, and `||` disjunctions. Build metadata is parsed
 * and preserved but ignored for precedence comparisons.
 *
 * SemVer 2.0.0 specification: https://semver.org/spec/v2.0.0.html
 *
 * ## Design
 *
 * `SemVer` and `SemVerRange` are immutable value objects. Parse a range once
 * with `SemVerRange.parse()` when matching many candidate versions — for
 * example, `range.test()` and `range.maxSatisfying()` reuse the parsed
 * comparator sets instead of re-parsing the range expression per candidate.
 * The top-level functions (`parse`, `valid`, `compare`, `satisfies`,
 * `maxSatisfying`, `validRange`) are thin delegates over these two classes.
 *
 * ## Limits
 *
 * The release API surface is intentionally smaller than npm's `semver`
 * package. This module supports strict parsing, strict comparison, range
 * matching, `valid()`, `validRange()`, and `maxSatisfying()`. It does not
 * provide loose parsing, coercion, `includePrerelease`, top-level mutation
 * helpers such as `inc()`/`diff()`, range set helpers such as `minVersion()`,
 * `intersects()`, or `subset()`, or sort helpers. Use the package loader to
 * install npm `semver` when an application needs that larger compatibility
 * surface.
 *
 * ## Example
 *
 * ```ts no_run
 * import { SemVer, SemVerRange, parse, satisfies, maxSatisfying } from 'fino:semver';
 *
 * const version = SemVer.parse('1.2.3-beta.1+build.5');
 * const range = SemVerRange.parse('^1.0.0');
 * const ok = range.test(version);
 * const selected = range.maxSatisfying(['1.0.0', '1.4.0', '2.0.0']);
 *
 * // Module-level convenience functions delegate to the classes:
 * satisfies(parse('1.4.0').version, '^1.0.0'); // true
 * maxSatisfying(['1.0.0', '1.4.0', '2.0.0'], '^1'); // '1.4.0'
 * ```
 */
import { Scanner } from 'fino:parsing/scanner';

interface Comparator {
  op: '' | '>' | '>=' | '<' | '<=';
  version: SemVer;
}

interface ComparatorSet {
  comparators: Comparator[];
  prereleaseBases: Set<string>;
}

let createSemVer: (
  major: number,
  minor: number,
  patch: number,
  prerelease: Array<string | number>,
  build: string[],
  raw?: string,
) => SemVer;

function isWildcard(part: string | undefined): boolean {
  return part == null || part === '' || part === 'x' || part === 'X' || part === '*';
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isAlphaNumHyphen(code: number): boolean {
  return isDigit(code) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 45;
}

function readNumericIdentifier(sc: Scanner, input: string, name: string): string {
  const value = sc.eatWhile(isDigit);
  if (value === '') throw new Error(`Invalid semver ${name} '${input}'`);
  if (value.length > 1 && value.startsWith('0'))
    throw new Error(`Invalid semver ${name} '${input}'`);
  if (!Number.isSafeInteger(Number(value))) throw new Error(`Invalid semver ${name} '${input}'`);
  return value;
}

function readXRangePart(sc: Scanner, input: string): string {
  const code = sc.peekCode();
  if (code === 120 || code === 88 || code === 42) return sc.eat();
  return readNumericIdentifier(sc, input, 'range version');
}

function readIdentifier(sc: Scanner, input: string, name: string, strictNumeric: boolean): string {
  const value = sc.eatWhile(isAlphaNumHyphen);
  if (value === '') throw new Error(`Invalid semver ${name} '${input}'`);
  if (
    strictNumeric &&
    value.length > 1 &&
    value.startsWith('0') &&
    [...value].every((ch) => ch >= '0' && ch <= '9')
  ) {
    throw new Error(`Invalid semver ${name} '${input}'`);
  }
  if (
    strictNumeric &&
    [...value].every((ch) => ch >= '0' && ch <= '9') &&
    !Number.isSafeInteger(Number(value))
  ) {
    throw new Error(`Invalid semver ${name} '${input}'`);
  }
  return value;
}

function readIdentifierList(
  sc: Scanner,
  input: string,
  name: string,
  strictNumeric: boolean,
): string[] {
  const out = [readIdentifier(sc, input, name, strictNumeric)];
  while (sc.eatChar('.')) out.push(readIdentifier(sc, input, name, strictNumeric));
  return out;
}

function parseIdentifier(id: string): string | number {
  if ([...id].every((ch) => ch >= '0' && ch <= '9')) return Number(id);
  return id;
}

function compareIdentifier(a: string | number, b: string | number): number {
  const aNum = typeof a === 'number';
  const bNum = typeof b === 'number';
  if (aNum && bNum) return a - b;
  if (aNum) return -1;
  if (bNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function formatSemVer(
  major: number,
  minor: number,
  patch: number,
  prerelease: readonly (string | number)[],
  build: readonly string[],
): string {
  let value = `${major}.${minor}.${patch}`;
  if (prerelease.length > 0) value += `-${prerelease.join('.')}`;
  if (build.length > 0) value += `+${build.join('.')}`;
  return value;
}

function baseKey(version: Pick<SemVer, 'major' | 'minor' | 'patch'>): string {
  return `${version.major}.${version.minor}.${version.patch}`;
}

function compareParsed(a: SemVer, b: SemVer): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i++) {
    const left = a.prerelease[i];
    const right = b.prerelease[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const result = compareIdentifier(left, right);
    if (result !== 0) return result;
  }
  return 0;
}

function parsePartialVersion(input: string): {
  major: string;
  minor?: string;
  patch?: string;
  prerelease: string[];
} {
  const text = String(input).trim();
  const sc = new Scanner(text, {
    encoding: 'ascii',
    format: 'semver',
  });
  let major: string;
  let minor: string | undefined;
  let patch: string | undefined;
  let prerelease: string[] = [];
  try {
    major = readXRangePart(sc, input);
    if (sc.eatChar('.')) {
      minor = readXRangePart(sc, input);
      if (sc.eatChar('.')) patch = readXRangePart(sc, input);
    }
    if (sc.eatChar('-')) prerelease = readIdentifierList(sc, input, 'range version', true);
    if (!sc.done) throw new Error();
  } catch (_) {
    throw new Error(`Invalid semver range version '${input}'`);
  }
  return {
    major,
    ...(minor !== undefined ? { minor } : {}),
    ...(patch !== undefined ? { patch } : {}),
    prerelease,
  };
}

function toSemVer(parts: {
  major: string;
  minor?: string;
  patch?: string;
  prerelease?: string[];
}): SemVer {
  const major = isWildcard(parts.major) ? 0 : Number(parts.major);
  const minor = isWildcard(parts.minor) ? 0 : Number(parts.minor);
  const patch = isWildcard(parts.patch) ? 0 : Number(parts.patch);
  const prerelease = (parts.prerelease ?? []).map(parseIdentifier);
  return createSemVer(major, minor, patch, prerelease, []);
}

function hasWildcard(parts: { major: string; minor?: string; patch?: string }): boolean {
  return isWildcard(parts.major) || isWildcard(parts.minor) || isWildcard(parts.patch);
}

function xRangeToComparators(input: string): Comparator[] {
  const parts = parsePartialVersion(input);
  if (isWildcard(parts.major)) return [];
  const lower = toSemVer(parts);
  if (isWildcard(parts.minor)) {
    return [
      {
        op: '>=',
        version: lower,
      },
      {
        op: '<',
        version: lower.increment('major'),
      },
    ];
  }
  if (isWildcard(parts.patch)) {
    return [
      {
        op: '>=',
        version: lower,
      },
      {
        op: '<',
        version: lower.increment('minor'),
      },
    ];
  }
  return [
    {
      op: '',
      version: lower,
    },
  ];
}

function tildeComparators(input: string): Comparator[] {
  const parts = parsePartialVersion(input);
  const lower = toSemVer(parts);
  const upper = isWildcard(parts.minor) ? lower.increment('major') : lower.increment('minor');
  return [
    {
      op: '>=',
      version: lower,
    },
    {
      op: '<',
      version: upper,
    },
  ];
}

function caretComparators(input: string): Comparator[] {
  const parts = parsePartialVersion(input);
  const lower = toSemVer(parts);
  let upper: SemVer;
  if (lower.major > 0) {
    upper = lower.increment('major');
  } else if (lower.minor > 0) {
    upper = lower.increment('minor');
  } else {
    upper = lower.increment('patch');
  }
  return [
    {
      op: '>=',
      version: lower,
    },
    {
      op: '<',
      version: upper,
    },
  ];
}

function comparatorFromParts(op: '' | '>' | '>=' | '<' | '<=', input: string): Comparator[] {
  const parts = parsePartialVersion(input);
  if (hasWildcard(parts)) {
    const comparators = xRangeToComparators(input);
    if (comparators.length === 0) return [];
    if (op === '') return comparators;
    const lower = comparators[0];
    const upper = comparators[1];
    if (!lower || !upper) return [];
    if (op === '>=') return [lower];
    if (op === '>')
      return [
        {
          op: '>=',
          version: upper.version,
        },
      ];
    if (op === '<')
      return [
        {
          op: '<',
          version: lower.version,
        },
      ];
    if (op === '<=') return [upper];
  }
  return [
    {
      op,
      version: toSemVer(parts),
    },
  ];
}

function expandToken(token: string): Comparator[] {
  if (token === '' || token === '*' || token.toLowerCase() === 'x') return [];
  if (token.startsWith('^')) return caretComparators(token.slice(1));
  if (token.startsWith('~')) return tildeComparators(token.slice(1));
  const sc = new Scanner(token, {
    encoding: 'ascii',
    format: 'semver',
  });
  let op: '' | '>' | '>=' | '<' | '<=' = '';
  if (sc.match('<=')) op = '<=';
  else if (sc.match('>=')) op = '>=';
  else if (sc.match('<')) op = '<';
  else if (sc.match('>')) op = '>';
  const start = sc.mark();
  sc.eatWhile((code) => code !== 32 && code !== 9 && code !== 10 && code !== 13);
  const value = sc.text(start);
  if (value === '' || !sc.done) throw new Error(`Invalid semver comparator '${token}'`);
  return comparatorFromParts(op, value);
}

function tokenizeRangeSet(text: string): string[] {
  const sc = new Scanner(text, {
    encoding: 'ascii',
    format: 'semver',
  });
  const tokens: string[] = [];
  while (!sc.done) {
    sc.skipWhitespace();
    if (sc.done) break;
    const start = sc.mark();
    sc.eatWhile((code) => code !== 32 && code !== 9 && code !== 10 && code !== 13);
    tokens.push(sc.text(start));
  }
  return tokens;
}

function parseRangeSet(text: string): ComparatorSet {
  const comparators: Comparator[] = [];
  const prereleaseBases = new Set<string>();
  for (const rawToken of tokenizeRangeSet(text.trim())) {
    if (!rawToken) continue;
    for (const comparator of expandToken(rawToken)) {
      comparators.push(comparator);
      if (comparator.version.prerelease.length > 0)
        prereleaseBases.add(baseKey(comparator.version));
    }
  }
  return {
    comparators,
    prereleaseBases,
  };
}

function normalizeHyphenRanges(input: string): string {
  const tokens = tokenizeRangeSet(input);
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (i + 2 < tokens.length && tokens[i + 1] === '-') {
      out.push(`>=${tokens[i]}`, `<=${tokens[i + 2]}`);
      i += 2;
    } else {
      out.push(tokens[i]!);
    }
  }
  return out.join(' ');
}

function partIsWildcard(input: string | null | undefined): boolean {
  const text = String(input ?? '').trim();
  return text === '' || text === '*' || text.toLowerCase() === 'latest';
}

function parseRangeSets(input: string | null | undefined): ComparatorSet[] {
  const text = String(input ?? '').trim();
  if (text === '' || text === '*' || text.toLowerCase() === 'latest')
    return [
      {
        comparators: [],
        prereleaseBases: new Set(),
      },
    ];
  const sc = new Scanner(text, {
    encoding: 'ascii',
    format: 'semver',
  });
  const sets: ComparatorSet[] = [];
  let branchStart = sc.mark();
  while (!sc.done) {
    if (sc.peek(2) === '||') {
      const branchEnd = sc.mark();
      const branch = sc.text(branchStart).trim();
      if (branch === '') throw new Error(`Invalid semver range '${input}'`);
      sets.push(parseRangeSet(normalizeHyphenRanges(branch)));
      sc.restore(branchEnd);
      sc.expect('||');
      branchStart = sc.mark();
      continue;
    }
    sc.eat();
  }
  const branch = sc.text(branchStart).trim();
  if (branch === '') throw new Error(`Invalid semver range '${input}'`);
  sets.push(parseRangeSet(normalizeHyphenRanges(branch)));
  return sets.filter((set) => set.comparators.length > 0 || partIsWildcard(input));
}

function testComparator(version: SemVer, comparator: Comparator): boolean {
  const result = compareParsed(version, comparator.version);
  if (comparator.op === '') return result === 0;
  if (comparator.op === '>') return result > 0;
  if (comparator.op === '>=') return result >= 0;
  if (comparator.op === '<') return result < 0;
  return result <= 0;
}

// ---------------------------------------------------------------------------
// SemVer class
// ---------------------------------------------------------------------------

/**
 * Immutable parsed SemVer 2.0.0 version value object.
 *
 * Numeric prerelease identifiers are converted to numbers so comparisons follow
 * SemVer precedence. Build metadata is preserved in `build` and `version`, but
 * is ignored by `compare()`, `equals()`, and range matching. Construct
 * instances through `SemVer.parse()` or `SemVer.from()`.
 *
 * ```ts no_run
 * import { SemVer } from 'fino:semver';
 *
 * const parsed = SemVer.parse('1.2.3-beta.1+build.5');
 * parsed.major;               // 1
 * parsed.prerelease;          // ['beta', 1]
 * parsed.build;               // ['build', '5']
 * parsed.satisfies('^1.0.0'); // false (prerelease)
 * ```
 */
export class SemVer {
  /** Major version number (non-negative safe integer). */
  readonly major: number;
  /** Minor version number (non-negative safe integer). */
  readonly minor: number;
  /** Patch version number (non-negative safe integer). */
  readonly patch: number;
  /** Prerelease identifiers with purely numeric segments parsed as numbers. */
  readonly prerelease: Array<string | number>;
  /** Build metadata identifiers, preserved for display and ignored for precedence. */
  readonly build: string[];
  /** Canonical normalized SemVer string (`major.minor.patch[-prerelease][+build]`). */
  readonly version: string;
  /** Original input string supplied to `SemVer.parse()`, or normalized string if derived. */
  readonly raw: string;

  static {
    createSemVer = (major, minor, patch, prerelease, build, raw) =>
      new SemVer(major, minor, patch, prerelease, build, raw);
  }

  private constructor(
    major: number,
    minor: number,
    patch: number,
    prerelease: Array<string | number>,
    build: string[],
    raw?: string,
  ) {
    this.major = major;
    this.minor = minor;
    this.patch = patch;
    this.prerelease = prerelease;
    this.build = build;
    this.version = formatSemVer(major, minor, patch, prerelease, build);
    this.raw = raw ?? this.version;
  }

  /**
   * Parse a strict SemVer 2.0.0 version string into a `SemVer` instance.
   *
   * Surrounding whitespace is trimmed before parsing, while the untouched input
   * string is kept in `raw`. Leading zeros on numeric identifiers, partial
   * versions, `v` prefixes, and unsafe integers throw `Error`.
   *
   * ```ts no_run
   * import { SemVer } from 'fino:semver';
   *
   * const v = SemVer.parse('1.2.3-beta.1+build.5');
   * v.prerelease; // ['beta', 1]
   * ```
   */
  static parse(version: string): SemVer {
    const raw = String(version);
    const input = raw.trim();
    const sc = new Scanner(input, {
      encoding: 'ascii',
      format: 'semver',
    });
    try {
      const major = Number(readNumericIdentifier(sc, version, 'version'));
      sc.expect('.');
      const minor = Number(readNumericIdentifier(sc, version, 'version'));
      sc.expect('.');
      const patch = Number(readNumericIdentifier(sc, version, 'version'));
      const prerelease = sc.eatChar('-')
        ? readIdentifierList(sc, version, 'version', true).map(parseIdentifier)
        : [];
      const build = sc.eatChar('+') ? readIdentifierList(sc, version, 'version', false) : [];
      if (!sc.done) throw new Error();
      return new SemVer(major, minor, patch, prerelease, build, raw);
    } catch (_) {
      throw new Error(`Invalid semver version '${version}'`);
    }
  }

  /**
   * Coerce a string or existing `SemVer` into a `SemVer` instance.
   *
   * Existing `SemVer` instances are returned unchanged without re-parsing.
   * Strings delegate to `SemVer.parse()` and throw on invalid syntax.
   *
   * ```ts no_run
   * import { SemVer } from 'fino:semver';
   *
   * const v = SemVer.from('1.2.3');
   * SemVer.from(v) === v; // true
   * ```
   */
  static from(value: string | SemVer): SemVer {
    if (value instanceof SemVer) return value;
    return SemVer.parse(value);
  }

  /**
   * Return the normalized version string, or `null` when the input is invalid.
   *
   * This is the non-throwing companion to `SemVer.parse()`. It trims input,
   * validates strict SemVer 2.0.0 syntax, normalizes numeric prerelease
   * identifiers, and returns `null` on failure.
   *
   * ```ts no_run
   * import { SemVer } from 'fino:semver';
   *
   * SemVer.valid('1.2.3+build.5'); // '1.2.3+build.5'
   * SemVer.valid('01.2.3');        // null
   * ```
   */
  static valid(version: string): string | null {
    try {
      return SemVer.parse(version).version;
    } catch (_) {
      return null;
    }
  }

  /**
   * Compare two versions using SemVer 2.0.0 precedence.
   *
   * Returns a negative number when `a < b`, `0` when equal, and a positive
   * number when `a > b`. Build metadata is ignored. Invalid strings throw.
   *
   * ```ts no_run
   * import { SemVer } from 'fino:semver';
   *
   * SemVer.compare('1.0.0-alpha', '1.0.0'); // negative
   * ```
   */
  static compare(a: string | SemVer, b: string | SemVer): number {
    return compareParsed(SemVer.from(a), SemVer.from(b));
  }

  /**
   * Compare this version to `other` using SemVer 2.0.0 precedence.
   *
   * Accepts a `SemVer` instance or a strict version string. Build metadata is
   * ignored, so `1.0.0+one` and `1.0.0+two` compare as `0`.
   *
   * ```ts no_run
   * import { SemVer } from 'fino:semver';
   *
   * SemVer.parse('1.2.3').compare('1.3.0'); // negative
   * ```
   */
  compare(other: string | SemVer): number {
    return compareParsed(this, SemVer.from(other));
  }

  /**
   * Return `true` when this version has the same SemVer precedence as `other`.
   *
   * Build metadata is ignored per SemVer 2.0.0 precedence rules.
   *
   * ```ts no_run
   * import { SemVer } from 'fino:semver';
   *
   * SemVer.parse('1.0.0+a').equals('1.0.0+b'); // true
   * ```
   */
  equals(other: string | SemVer): boolean {
    return compareParsed(this, SemVer.from(other)) === 0;
  }

  /**
   * Test whether this version satisfies `range`.
   *
   * Accepts a parsed `SemVerRange` (reusing its comparator sets without
   * re-parsing) or a range string. Empty, `null`, and `undefined` ranges act
   * as wildcards; malformed ranges throw.
   *
   * ```ts no_run
   * import { SemVer } from 'fino:semver';
   *
   * SemVer.parse('1.4.2').satisfies('^1.2.0'); // true
   * ```
   */
  satisfies(range: string | SemVerRange | null | undefined): boolean {
    return SemVerRange.from(range).test(this);
  }

  /**
   * Return a new `SemVer` with `part` incremented by 1.
   *
   * Incrementing `'major'` resets `minor` and `patch` to `0`; incrementing
   * `'minor'` resets `patch` to `0`. Prerelease and build metadata are cleared
   * on the returned version. Throws `TypeError` for unknown parts.
   *
   * ```ts no_run
   * import { SemVer } from 'fino:semver';
   *
   * SemVer.parse('1.2.3-alpha.1').increment('minor').toString(); // '1.3.0'
   * ```
   */
  increment(part: 'major' | 'minor' | 'patch'): SemVer {
    if (part === 'major') return new SemVer(this.major + 1, 0, 0, [], []);
    if (part === 'minor') return new SemVer(this.major, this.minor + 1, 0, [], []);
    if (part === 'patch') return new SemVer(this.major, this.minor, this.patch + 1, [], []);
    throw new TypeError(`Invalid semver increment part '${String(part)}'`);
  }

  /**
   * Return an independent copy of this `SemVer` instance.
   *
   * Copies the `prerelease` and `build` arrays so callers can inspect or pass
   * arrays without sharing references with the original instance.
   *
   * ```ts no_run
   * import { SemVer } from 'fino:semver';
   *
   * const copy = SemVer.parse('1.2.3-rc.1+sha').clone();
   * ```
   */
  clone(): SemVer {
    return new SemVer(
      this.major,
      this.minor,
      this.patch,
      [...this.prerelease],
      [...this.build],
      this.raw,
    );
  }

  /**
   * Return the canonical normalized version string.
   *
   * Equivalent to `toString()` and the `version` property.
   *
   * ```ts no_run
   * import { SemVer } from 'fino:semver';
   *
   * SemVer.parse('  1.2.3+build.1  ').format(); // '1.2.3+build.1'
   * ```
   */
  format(): string {
    return this.version;
  }

  /**
   * Return the canonical normalized version string.
   *
   * ```ts no_run
   * import { SemVer } from 'fino:semver';
   *
   * SemVer.parse('1.2.3').toString(); // '1.2.3'
   * ```
   */
  toString(): string {
    return this.version;
  }

  /**
   * Serialize the version as its canonical string for `JSON.stringify()`.
   *
   * ```ts no_run
   * import { SemVer } from 'fino:semver';
   *
   * JSON.stringify({ version: SemVer.parse('1.2.3') }); // '{"version":"1.2.3"}'
   * ```
   */
  toJSON(): string {
    return this.version;
  }

  /**
   * Convert the version to its canonical string primitive for interpolation.
   *
   * ```ts no_run
   * import { SemVer } from 'fino:semver';
   *
   * `${SemVer.parse('1.2.3')}`; // '1.2.3'
   * ```
   */
  [Symbol.toPrimitive](_hint: string): string {
    return this.version;
  }
}

// ---------------------------------------------------------------------------
// SemVerRange class
// ---------------------------------------------------------------------------

/**
 * Immutable parsed npm-style SemVer range expression.
 *
 * Parses comparators, hyphen ranges, wildcards, tilde ranges, caret ranges,
 * and `||` disjunctions once at construction so repeated `test()` and
 * `maxSatisfying()` calls avoid re-parsing the range string.
 *
 * ```ts no_run
 * import { SemVerRange } from 'fino:semver';
 *
 * const range = SemVerRange.parse('^1.2.0');
 * range.test('1.4.2');                              // true
 * range.maxSatisfying(['1.0.0', '1.4.2', '2.0.0']); // '1.4.2'
 * ```
 */
export class SemVerRange {
  /** Parsed `||`-separated comparator sets evaluated during matching. @internal */
  #sets: ComparatorSet[];
  /** Trimmed range expression, normalized to `'*'` when empty, `null`, or `undefined`. */
  readonly raw: string;

  private constructor(raw: string, sets: ComparatorSet[]) {
    this.raw = raw;
    this.#sets = sets;
  }

  /**
   * Parse a range expression into a reusable `SemVerRange` instance.
   *
   * Empty strings, `null`, `undefined`, `*`, and `latest` are accepted as
   * wildcard ranges. Malformed comparators, invalid versions, or dangling `||`
   * disjunctions throw `Error`.
   *
   * ```ts no_run
   * import { SemVerRange } from 'fino:semver';
   *
   * const range = SemVerRange.parse('>=1.0.0 <2.0.0 || ^3.0.0');
   * ```
   */
  static parse(range: string | null | undefined): SemVerRange {
    const sets = parseRangeSets(range);
    const raw = String(range ?? '').trim() || '*';
    return new SemVerRange(raw, sets);
  }

  /**
   * Coerce a range string or existing `SemVerRange` into a `SemVerRange`.
   *
   * Existing `SemVerRange` instances are returned unchanged without re-parsing.
   *
   * ```ts no_run
   * import { SemVerRange } from 'fino:semver';
   *
   * const range = SemVerRange.from('^1.2.0');
   * SemVerRange.from(range) === range; // true
   * ```
   */
  static from(range: string | SemVerRange | null | undefined): SemVerRange {
    if (range instanceof SemVerRange) return range;
    return SemVerRange.parse(range);
  }

  /**
   * Validate a range expression and return its trimmed form, or `null`.
   *
   * Empty, `null`, and `undefined` ranges normalize to `'*'`. Never throws for
   * invalid range syntax.
   *
   * ```ts no_run
   * import { SemVerRange } from 'fino:semver';
   *
   * SemVerRange.valid('  ^1.2.3  '); // '^1.2.3'
   * SemVerRange.valid('^1.0.0 ||');  // null
   * ```
   */
  static valid(range: string | null | undefined): string | null {
    try {
      return SemVerRange.parse(range).toString();
    } catch (_) {
      return null;
    }
  }

  /**
   * Test whether `version` satisfies this range.
   *
   * Prerelease versions only match comparator sets that explicitly include a
   * prerelease comparator on the same `major.minor.patch` tuple (npm-style
   * prerelease admission). Throws when a string `version` is not valid SemVer.
   *
   * ```ts no_run
   * import { SemVerRange } from 'fino:semver';
   *
   * SemVerRange.parse('^1.2.0').test('1.4.2'); // true
   * ```
   */
  test(version: string | SemVer): boolean {
    const parsedVersion = SemVer.from(version);
    for (const set of this.#sets) {
      let matches = true;
      for (const comparator of set.comparators) {
        if (!testComparator(parsedVersion, comparator)) {
          matches = false;
          break;
        }
      }
      if (!matches) continue;
      if (
        parsedVersion.prerelease.length > 0 &&
        !set.prereleaseBases.has(baseKey(parsedVersion)) &&
        set.comparators.length > 0
      ) {
        continue;
      }
      return true;
    }
    return false;
  }

  /**
   * Return the highest entry in `versions` that satisfies this range, or `null`.
   *
   * Parses each candidate version at most once while reusing this range's
   * pre-parsed comparator sets. Returns the original entry from `versions`
   * (either the original string or `SemVer` instance), not a normalized copy.
   * Throws when any candidate string is invalid SemVer.
   *
   * ```ts no_run
   * import { SemVerRange } from 'fino:semver';
   *
   * const range = SemVerRange.parse('^1.0.0');
   * range.maxSatisfying(['1.0.0', '1.5.0', '2.0.0']); // '1.5.0'
   * ```
   */
  maxSatisfying<T extends string | SemVer>(versions: readonly T[]): T | null {
    let best: T | null = null;
    let bestParsed: SemVer | null = null;
    for (const candidate of versions) {
      const parsed = SemVer.from(candidate);
      if (!this.test(parsed)) continue;
      if (bestParsed === null || compareParsed(parsed, bestParsed) > 0) {
        best = candidate;
        bestParsed = parsed;
      }
    }
    return best;
  }

  /**
   * Return the normalized trimmed range string.
   *
   * ```ts no_run
   * import { SemVerRange } from 'fino:semver';
   *
   * SemVerRange.parse('  ^1.2.3  ').toString(); // '^1.2.3'
   * ```
   */
  toString(): string {
    return this.raw;
  }

  /**
   * Serialize the range as its trimmed string for `JSON.stringify()`.
   *
   * ```ts no_run
   * import { SemVerRange } from 'fino:semver';
   *
   * JSON.stringify({ range: SemVerRange.parse('^1.2.3') }); // '{"range":"^1.2.3"}'
   * ```
   */
  toJSON(): string {
    return this.raw;
  }

  /**
   * Convert the range to its trimmed string primitive for interpolation.
   *
   * ```ts no_run
   * import { SemVerRange } from 'fino:semver';
   *
   * `${SemVerRange.parse('^1.2.3')}`; // '^1.2.3'
   * ```
   */
  [Symbol.toPrimitive](_hint: string): string {
    return this.raw;
  }
}

// ---------------------------------------------------------------------------
// Module-level function surface
// ---------------------------------------------------------------------------

/**
 * Parse a version string and return a `SemVer` instance.
 *
 * Delegates to `SemVer.parse()`. Throws `Error` on invalid SemVer 2.0.0 input.
 *
 * ```ts no_run
 * import { parse } from 'fino:semver';
 *
 * parse('1.2.3-beta.1+build.5').prerelease; // ['beta', 1]
 * ```
 */
export function parse(version: string): SemVer {
  return SemVer.parse(version);
}

/**
 * Return the normalized version string, or `null` when the input is invalid.
 *
 * Delegates to `SemVer.valid()`. Trims input, validates strict SemVer syntax,
 * normalizes prerelease numeric identifiers, and returns `null` instead of
 * raising when the string is not a version.
 *
 * ```ts no_run
 * import { valid } from 'fino:semver';
 *
 * valid('1.2.3+build.5'); // '1.2.3+build.5'
 * valid('01.2.3');        // null
 * ```
 */
export function valid(version: string): string | null {
  return SemVer.valid(version);
}

/**
 * Compare two versions using SemVer precedence.
 *
 * Delegates to `SemVer.compare()`. Returns a negative number when `a < b`,
 * zero when they are equal, and a positive number when `a > b`. Build metadata
 * is ignored by SemVer precedence, so `1.0.0+one` and `1.0.0+two` compare as
 * equal. Invalid inputs throw.
 *
 * ```ts no_run
 * import { compare } from 'fino:semver';
 *
 * compare('1.0.0-alpha', '1.0.0'); // negative
 * compare('2.0.0', '1.9.9');       // positive
 * ```
 */
export function compare(a: string | SemVer, b: string | SemVer): number {
  return SemVer.compare(a, b);
}

/**
 * Test whether a version satisfies a range expression.
 *
 * Delegates to `SemVer.from(version).satisfies(range)`. Invalid versions or
 * ranges throw.
 *
 * ```ts no_run
 * import { satisfies } from 'fino:semver';
 *
 * satisfies('1.4.2', '^1.2.0'); // true
 * satisfies('2.0.0', '^1.2.0'); // false
 * ```
 */
export function satisfies(
  version: string | SemVer,
  range: string | SemVerRange | null | undefined,
): boolean {
  return SemVer.from(version).satisfies(range);
}

/**
 * Return the highest version in `versions` that satisfies `range`.
 *
 * Delegates to `SemVerRange.parse(range).maxSatisfying(versions)`, parsing the
 * range once across all candidates. Invalid versions or ranges throw. The
 * returned string is the original matching entry from `versions`, not a
 * normalized copy.
 *
 * ```ts no_run
 * import { maxSatisfying } from 'fino:semver';
 *
 * maxSatisfying(['1.0.0', '1.5.0', '2.0.0'], '^1.0.0'); // '1.5.0'
 * ```
 */
export function maxSatisfying(versions: string[], range: string | null | undefined): string | null {
  return SemVerRange.parse(range).maxSatisfying(versions);
}

/**
 * Validate a range expression and return its trimmed form, or `null`.
 *
 * Delegates to `SemVerRange.valid()`. Empty ranges, `*`, and `latest` are
 * accepted as wildcard ranges. Other ranges may use comparators, wildcards,
 * tilde, caret, hyphen ranges, and `||` disjunctions.
 *
 * ```ts no_run
 * import { validRange } from 'fino:semver';
 *
 * validRange(' ^1.2.3 '); // '^1.2.3'
 * validRange('bad range'); // null
 * ```
 */
export function validRange(range: string | null | undefined): string | null {
  return SemVerRange.valid(range);
}
