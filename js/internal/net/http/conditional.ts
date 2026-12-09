/**
 * internal:net/http/conditional — RFC 9110 validators, conditional requests,
 * and byte-range selection, independent of where a representation lives.
 *
 * This module holds the protocol logic that a resource server needs once it
 * knows a representation's validators (an entity tag and/or a last-modified
 * time) and its length. It does not read files, build responses, or pick
 * content types; `staticFiles` in `fino:net/http/app` composes it with a
 * `FileSystem`, and any other handler can do the same for generated content.
 *
 * ## Design
 *
 * - `evaluatePreconditions()` runs the RFC 9110 §13.2.2 evaluation order over
 *   `If-Match`, `If-Unmodified-Since`, `If-None-Match`, and
 *   `If-Modified-Since`, returning `'proceed'`, `'not-modified'` (send 304), or
 *   `'precondition-failed'` (send 412).
 * - `selectRange()` applies `If-Range` (§13.1.5) and parses a `Range` header
 *   (§14.2) against the representation length, returning `'full'` (ignore the
 *   range and send 200), `'unsatisfiable'` (send 416), or one byte range to
 *   send as 206.
 * - Comparison follows §8.8.3.2: `If-Match` and `If-Range` use strong
 *   comparison, `If-None-Match` uses weak comparison.
 * - HTTP dates have one-second resolution, so last-modified times are
 *   truncated to whole seconds before comparing.
 *
 * ## Limits
 *
 * Only the `bytes` range unit is understood. A `Range` with more than one
 * range is answered with the full representation (§14.2 lets a server ignore
 * `Range`), so no `multipart/byteranges` bodies are produced. Ranges are only
 * defined for `GET`; callers pass the method and other methods never select a
 * range.
 *
 * Learn more:
 * - RFC 9110 §8.8 Validator fields: https://www.rfc-editor.org/rfc/rfc9110#section-8.8
 * - RFC 9110 §13 Conditional requests: https://www.rfc-editor.org/rfc/rfc9110#section-13
 * - RFC 9110 §14 Range requests: https://www.rfc-editor.org/rfc/rfc9110#section-14
 *
 * ```ts no_run
 * import { evaluatePreconditions, selectRange } from 'internal:net/http/conditional';
 *
 * const validators = { etag: '"v1"', lastModified: Date.parse('2026-01-01') };
 * const outcome = evaluatePreconditions('GET', request.headers, validators);
 * if (outcome === 'not-modified') return new Response(null, { status: 304 });
 * const range = selectRange('GET', request.headers, validators, body.byteLength);
 * ```
 *
 * @internal
 */

/** Current validators of the selected representation; omit those not available. */
export interface Validators {
  /** Entity tag including quotes and any `W/` prefix, e.g. `"abc"` or `W/"abc"`. */
  etag?: string | null;
  /** Last modification time in milliseconds since the Unix epoch. */
  lastModified?: number | null;
}

/** The header lookup this module needs; any `Headers` implementation fits. */
export interface HeaderLookup {
  get(name: string): string | null;
}

/** Outcome of RFC 9110 §13.2.2 precondition evaluation. */
export type PreconditionOutcome = 'proceed' | 'not-modified' | 'precondition-failed';

/** Outcome of `If-Range` and `Range` processing for one representation. */
export type RangeSelection =
  | { kind: 'full' }
  | { kind: 'unsatisfiable' }
  | {
      kind: 'range';
      /** First byte offset, inclusive. */
      start: number;
      /** Last byte offset, inclusive. */
      end: number;
    };

interface EntityTag {
  weak: boolean;
  opaque: string;
}

/**
 * Parse one entity tag (`"opaque"` or `W/"opaque"`), or return `null` when the
 * value is not a well-formed entity tag.
 */
function parseEntityTag(value: string): EntityTag | null {
  let text = value.trim();
  let weak = false;
  if (text.startsWith('W/')) {
    weak = true;
    text = text.slice(2);
  }
  if (text.length < 2 || text[0] !== '"' || text[text.length - 1] !== '"') return null;
  const opaque = text.slice(1, -1);
  if (opaque.includes('"')) return null;
  return { weak, opaque };
}

/**
 * Split an `If-Match` / `If-None-Match` field value into entity tags.
 *
 * Commas are legal inside an opaque tag, so the list is scanned by quotes
 * rather than split on commas. Returns `'*'` for the wildcard form and `null`
 * when the value is malformed (a malformed list never matches).
 */
function parseEntityTagList(value: string): EntityTag[] | '*' | null {
  const text = value.trim();
  if (text === '*') return '*';
  const tags: EntityTag[] = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === ',')) i++;
    if (i >= text.length) break;
    const start = i;
    if (text.startsWith('W/', i)) i += 2;
    if (text[i] !== '"') return null;
    const close = text.indexOf('"', i + 1);
    if (close === -1) return null;
    const tag = parseEntityTag(text.slice(start, close + 1));
    if (tag === null) return null;
    tags.push(tag);
    i = close + 1;
  }
  return tags;
}

function strongMatch(a: EntityTag, b: EntityTag): boolean {
  return !a.weak && !b.weak && a.opaque === b.opaque;
}

function weakMatch(a: EntityTag, b: EntityTag): boolean {
  return a.opaque === b.opaque;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH = '(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)';
const TIME = '(\\d{2}):(\\d{2}):(\\d{2})';
// RFC 9110 §5.6.7: IMF-fixdate, then the two obsolete forms recipients MUST
// accept. Anything else (Date.parse's ISO strings, offsets, free text) is not
// an HTTP-date, so the condition it carries is ignored.
const IMF_FIXDATE = new RegExp(
  `^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\\d{2}) ${MONTH} (\\d{4}) ${TIME} GMT$`,
);
const RFC850_DATE = new RegExp(
  `^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\\d{2})-${MONTH}-(\\d{2}) ${TIME} GMT$`,
);
const ASCTIME_DATE = new RegExp(
  `^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ${MONTH} ( \\d|\\d{2}) ${TIME} (\\d{4})$`,
);

function utcDate(
  year: number,
  month: string,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | null {
  const monthIndex = MONTHS.indexOf(month);
  if (hour > 23 || minute > 59 || second > 60 || day < 1) return null;
  const ms = Date.UTC(year, monthIndex, day, hour, minute, Math.min(second, 59));
  // Reject days the month does not have (Date.UTC would roll 31 Feb into March).
  return new Date(ms).getUTCDate() === day ? ms : null;
}

/**
 * Parse an HTTP-date (RFC 9110 §5.6.7) into milliseconds, or `null` when the
 * value is not one of its three permitted formats or names an impossible date.
 */
function parseHttpDate(value: string): number | null {
  const text = value.trim();
  let m = IMF_FIXDATE.exec(text);
  if (m)
    return utcDate(Number(m[3]), m[2]!, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]));
  m = RFC850_DATE.exec(text);
  if (m) {
    // §5.6.7: a two-digit year more than 50 years in the future is in the past.
    const twoDigit = Number(m[3]);
    const thisYear = new Date().getUTCFullYear();
    const year = 2000 + twoDigit > thisYear + 50 ? 1900 + twoDigit : 2000 + twoDigit;
    return utcDate(year, m[2]!, Number(m[1]), Number(m[4]), Number(m[5]), Number(m[6]));
  }
  m = ASCTIME_DATE.exec(text);
  if (m)
    return utcDate(Number(m[6]), m[1]!, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
  return null;
}

/** Truncate a timestamp to HTTP-date (one second) resolution. */
function toHttpSeconds(ms: number): number {
  return Math.floor(ms / 1000) * 1000;
}

/**
 * Format a last-modified time as an IMF-fixdate (RFC 9110 §5.6.7) suitable for
 * the `Last-Modified` field.
 */
export function formatHttpDate(ms: number): string {
  return new Date(toHttpSeconds(ms)).toUTCString();
}

/**
 * Evaluate request preconditions in the RFC 9110 §13.2.2 order.
 *
 * `method` decides whether a matching `If-None-Match` yields 304 (`GET` and
 * `HEAD`) or 412 (everything else); `If-Modified-Since` is only evaluated for
 * `GET` and `HEAD`. Validators the caller cannot provide simply make the
 * corresponding date or tag conditions inapplicable.
 */
export function evaluatePreconditions(
  method: string,
  headers: HeaderLookup,
  validators: Validators,
): PreconditionOutcome {
  const current = validators.etag ? parseEntityTag(validators.etag) : null;
  const lastModified =
    validators.lastModified === null || validators.lastModified === undefined
      ? null
      : toHttpSeconds(validators.lastModified);
  const safe = method === 'GET' || method === 'HEAD';

  // Step 1: If-Match (strong comparison; '*' matches any current representation).
  const ifMatch = headers.get('if-match');
  if (ifMatch !== null) {
    const list = parseEntityTagList(ifMatch);
    const matched =
      list === '*'
        ? true
        : list !== null && current !== null && list.some((tag) => strongMatch(tag, current));
    if (!matched) return 'precondition-failed';
  } else {
    // Step 2: If-Unmodified-Since, only when If-Match is absent.
    const ifUnmodifiedSince = headers.get('if-unmodified-since');
    if (ifUnmodifiedSince !== null && lastModified !== null) {
      const date = parseHttpDate(ifUnmodifiedSince);
      if (date !== null && lastModified > date) return 'precondition-failed';
    }
  }

  // Step 3: If-None-Match (weak comparison).
  const ifNoneMatch = headers.get('if-none-match');
  if (ifNoneMatch !== null) {
    const list = parseEntityTagList(ifNoneMatch);
    const matched =
      list === '*'
        ? true
        : list !== null && current !== null && list.some((tag) => weakMatch(tag, current));
    if (matched) return safe ? 'not-modified' : 'precondition-failed';
    return 'proceed';
  }

  // Step 4: If-Modified-Since, only for GET/HEAD and only without If-None-Match.
  if (safe && lastModified !== null) {
    const ifModifiedSince = headers.get('if-modified-since');
    if (ifModifiedSince !== null) {
      const date = parseHttpDate(ifModifiedSince);
      if (date !== null && lastModified <= date) return 'not-modified';
    }
  }
  return 'proceed';
}

/**
 * Decide whether an `If-Range` condition holds (RFC 9110 §13.1.5).
 *
 * An entity tag must strongly match the current one (a weak tag never does);
 * an HTTP-date must equal the last-modified time exactly.
 */
function ifRangeHolds(value: string, validators: Validators): boolean {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') || trimmed.startsWith('W/')) {
    const tag = parseEntityTag(trimmed);
    const current = validators.etag ? parseEntityTag(validators.etag) : null;
    return tag !== null && current !== null && strongMatch(tag, current);
  }
  const date = parseHttpDate(trimmed);
  if (date === null || validators.lastModified === null || validators.lastModified === undefined) {
    return false;
  }
  return toHttpSeconds(validators.lastModified) === date;
}

const DIGITS = /^[0-9]+$/;

/**
 * Select the byte range to send for a representation of `length` bytes.
 *
 * Returns `{ kind: 'full' }` when there is no applicable `Range` (wrong
 * method, unknown unit, malformed syntax, a failed `If-Range`, or more than
 * one range), `{ kind: 'unsatisfiable' }` when every listed range starts at
 * or beyond `length`, and otherwise the single inclusive range to serve.
 */
export function selectRange(
  method: string,
  headers: HeaderLookup,
  validators: Validators,
  length: number,
): RangeSelection {
  if (method !== 'GET') return { kind: 'full' };
  const header = headers.get('range');
  if (header === null) return { kind: 'full' };
  const ifRange = headers.get('if-range');
  if (ifRange !== null && !ifRangeHolds(ifRange, validators)) return { kind: 'full' };
  const eq = header.indexOf('=');
  if (eq === -1 || header.slice(0, eq).trim().toLowerCase() !== 'bytes') return { kind: 'full' };
  const specs = header
    .slice(eq + 1)
    .split(',')
    .map((spec) => spec.trim())
    .filter((spec) => spec.length > 0);
  if (specs.length === 0) return { kind: 'full' };
  const satisfiable: Array<{ start: number; end: number }> = [];
  for (const spec of specs) {
    const dash = spec.indexOf('-');
    if (dash === -1) return { kind: 'full' };
    const first = spec.slice(0, dash).trim();
    const last = spec.slice(dash + 1).trim();
    if (first === '') {
      // suffix-range: the final N bytes.
      if (!DIGITS.test(last)) return { kind: 'full' };
      const suffix = Number(last);
      if (suffix > 0 && length > 0) {
        satisfiable.push({ start: Math.max(0, length - suffix), end: length - 1 });
      }
      continue;
    }
    if (!DIGITS.test(first) || (last !== '' && !DIGITS.test(last))) return { kind: 'full' };
    const start = Number(first);
    // first > last is invalid syntax, which voids the whole Range field.
    if (last !== '' && Number(last) < start) return { kind: 'full' };
    const end = last === '' ? length - 1 : Math.min(Number(last), length - 1);
    if (start < length) satisfiable.push({ start, end });
  }
  if (satisfiable.length === 0) return { kind: 'unsatisfiable' };
  if (satisfiable.length > 1) return { kind: 'full' };
  return { kind: 'range', ...satisfiable[0]! };
}
