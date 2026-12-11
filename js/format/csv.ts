/**
 * fino:format/csv - CSV parsing and serialization (RFC 4180 + dialect options).
 *
 * This module handles comma-separated and delimiter-separated tabular text for
 * data import/export workflows. It supports the RFC 4180 quoting model, custom
 * one-character delimiters and quote characters, optional comments, trimming,
 * header rows, explicit column names, relaxed column counts, and field casting.
 *
 * `parse()` returns positional `string[][]` rows by default. Enable
 * `header: true` to use the first row as object keys, or pass `columns` to
 * supply keys explicitly. `parseStream()` consumes async byte chunks and yields
 * parsed rows without requiring the whole input to be present at once.
 * `stringify()` serializes arrays or records back to CSV and emits CRLF line
 * endings by default.
 *
 * CSV is not a single fully-standardized ecosystem. When interoperating with
 * spreadsheets, databases, or data warehouses, match their delimiter, quote,
 * header, encoding, and empty-line conventions explicitly.
 *
 * ```ts no_run
 * import { parse, stringify } from 'fino:format/csv';
 *
 * const rows = parse('name,age\nAda,36\nGrace,85\n', { header: true });
 * // [{ name: 'Ada', age: '36' }, { name: 'Grace', age: '85' }]
 *
 * const out = stringify(rows, { header: true });
 * ```
 *
 * ```ts no_run
 * import { parse } from 'fino:format/csv';
 *
 * const rows = parse('a;b\n1;2\n', {
 *   delimiter: ';',
 *   header: true,
 *   cast: true,
 * });
 * ```
 *
 * Useful references:
 *   - RFC 4180: https://www.rfc-editor.org/rfc/rfc4180
 *   - W3C CSV on the Web: https://www.w3.org/TR/tabular-data-model/
 */
import { decodeUtf8 } from 'internal:encoding';
import { ParseError, parseErrorAt, Scanner } from 'fino:parsing/scanner';
function _isPostQuoteBoundary(code: number, delimCode: number): boolean {
  return code === -1 || code === delimCode || code === 10 || code === 13;
}
function _csvByteError(bytes: Uint8Array, byteOffset: number, detail: string): ParseError {
  const sc = new Scanner(bytes, { encoding: 'utf-8', format: 'csv' });
  while (!sc.done && sc.offset < byteOffset) sc.eat();
  return sc.error(detail);
}
function _parseCsvString(
  src: string,
  delim: string,
  delimCode: number,
  quote: string,
  quoteCode: number,
  commentCode: number,
  skipEmpty: boolean,
  trim: boolean,
): string[][] {
  const raw: string[][] = [];
  const len = src.length;
  let pos = 0;
  while (pos < len) {
    if (commentCode !== -1 && src.charCodeAt(pos) === commentCode) {
      const nl = src.indexOf('\n', pos);
      pos = nl === -1 ? len : nl + 1;
      continue;
    }
    const row: string[] = [];
    const rowStart = pos;
    while (true) {
      let field: string;
      if (pos < len && src.charCodeAt(pos) === quoteCode) {
        pos++;
        let segStart = pos;
        let buf = '';
        let hasChunks = false;
        while (true) {
          const qIdx = src.indexOf(quote, pos);
          if (qIdx === -1) {
            throw parseErrorAt(src, rowStart, 'unterminated quoted field', { format: 'csv' });
          }
          if (qIdx + 1 < len && src.charCodeAt(qIdx + 1) === quoteCode) {
            buf += src.slice(segStart, qIdx + 1);
            hasChunks = true;
            pos = qIdx + 2;
            segStart = pos;
            continue;
          }
          field = hasChunks ? buf + src.slice(segStart, qIdx) : src.slice(segStart, qIdx);
          pos = qIdx + 1;
          const after = pos < len ? src.charCodeAt(pos) : -1;
          if (!_isPostQuoteBoundary(after, delimCode)) {
            throw parseErrorAt(src, pos, 'unexpected text after closing quoted field', {
              format: 'csv',
            });
          }
          break;
        }
      } else {
        const start = pos;
        while (pos < len) {
          const c = src.charCodeAt(pos);
          if (c === delimCode || c === 10 || c === 13) break;
          pos++;
        }
        field = pos === start ? '' : src.slice(start, pos);
      }
      if (trim) field = field.trim();
      row.push(field);
      if (pos < len && src.charCodeAt(pos) === delimCode) {
        pos++;
      } else {
        break;
      }
    }
    if (pos < len) {
      const lc = src.charCodeAt(pos);
      if (lc === 13) {
        pos++;
        if (pos < len && src.charCodeAt(pos) === 10) pos++;
      } else if (lc === 10) {
        pos++;
      }
    }
    if (skipEmpty && row.length === 1 && row[0] === '') continue;
    raw.push(row);
  }
  return raw;
}
function _parseCsvRowBytes(
  bytes: Uint8Array,
  start: number,
  end: number,
  delimCode: number,
  quoteCode: number,
  commentCode: number,
  skipEmpty: boolean,
  trim: boolean,
): string[] | null {
  if (commentCode !== -1 && start < end && bytes[start] === commentCode) return null;
  let pos = start;
  const row: string[] = [];
  while (true) {
    let field: string;
    if (pos < end && bytes[pos] === quoteCode) {
      pos++;
      let segStart = pos;
      let buf = '';
      let hasChunks = false;
      while (true) {
        const qIdx = bytes.indexOf(quoteCode, pos);
        if (qIdx === -1 || qIdx >= end) {
          throw _csvByteError(bytes.subarray(start, end), 0, 'unterminated quoted field');
        }
        if (qIdx + 1 < end && bytes[qIdx + 1] === quoteCode) {
          buf += decodeUtf8(bytes.subarray(segStart, qIdx + 1), false, false);
          hasChunks = true;
          pos = qIdx + 2;
          segStart = pos;
          continue;
        }
        const tail =
          qIdx === segStart ? '' : decodeUtf8(bytes.subarray(segStart, qIdx), false, false);
        field = hasChunks ? buf + tail : tail;
        pos = qIdx + 1;
        const after = pos < end ? bytes[pos]! : -1;
        if (!_isPostQuoteBoundary(after, delimCode)) {
          throw _csvByteError(
            bytes.subarray(start, end),
            pos - start,
            'unexpected text after closing quoted field',
          );
        }
        break;
      }
    } else {
      const fStart = pos;
      while (pos < end) {
        const b = bytes[pos]!;
        if (b === delimCode || b === 10 || b === 13) break;
        pos++;
      }
      field = pos === fStart ? '' : decodeUtf8(bytes.subarray(fStart, pos), false, false);
    }
    if (trim) field = field.trim();
    row.push(field);
    if (pos < end && bytes[pos] === delimCode) {
      pos++;
    } else {
      break;
    }
  }
  if (skipEmpty && row.length === 1 && row[0] === '') return null;
  return row;
}
function _parseCsvBytes(
  bytes: Uint8Array,
  delimCode: number,
  quoteCode: number,
  commentCode: number,
  skipEmpty: boolean,
  trim: boolean,
): string[][] {
  const raw: string[][] = [];
  const len = bytes.length;
  let pos = 0;
  while (pos < len) {
    if (commentCode !== -1 && bytes[pos] === commentCode) {
      const nl = bytes.indexOf(10, pos);
      pos = nl === -1 ? len : nl + 1;
      continue;
    }
    const row: string[] = [];
    const rowStart = pos;
    while (true) {
      let field: string;
      if (pos < len && bytes[pos] === quoteCode) {
        pos++;
        let segStart = pos;
        let buf = '';
        let hasChunks = false;
        while (true) {
          const qIdx = bytes.indexOf(quoteCode, pos);
          if (qIdx === -1) {
            throw _csvByteError(bytes, rowStart, 'unterminated quoted field');
          }
          if (qIdx + 1 < len && bytes[qIdx + 1] === quoteCode) {
            buf += decodeUtf8(bytes.subarray(segStart, qIdx + 1), false, false);
            hasChunks = true;
            pos = qIdx + 2;
            segStart = pos;
            continue;
          }
          const tail =
            qIdx === segStart ? '' : decodeUtf8(bytes.subarray(segStart, qIdx), false, false);
          field = hasChunks ? buf + tail : tail;
          pos = qIdx + 1;
          const after = pos < len ? bytes[pos]! : -1;
          if (!_isPostQuoteBoundary(after, delimCode)) {
            throw _csvByteError(bytes, pos, 'unexpected text after closing quoted field');
          }
          break;
        }
      } else {
        const start = pos;
        while (pos < len) {
          const b = bytes[pos]!;
          if (b === delimCode || b === 10 || b === 13) break;
          pos++;
        }
        field = pos === start ? '' : decodeUtf8(bytes.subarray(start, pos), false, false);
      }
      if (trim) field = field.trim();
      row.push(field);
      if (pos < len && bytes[pos] === delimCode) {
        pos++;
      } else {
        break;
      }
    }
    if (pos < len) {
      const lc = bytes[pos]!;
      if (lc === 13) {
        pos++;
        if (pos < len && bytes[pos] === 10) pos++;
      } else if (lc === 10) {
        pos++;
      }
    }
    if (skipEmpty && row.length === 1 && row[0] === '') continue;
    raw.push(row);
  }
  return raw;
}
// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
/**
 * Error thrown when CSV input is malformed or violates configured column rules.
 *
 * `CsvParseError` extends `ParseError`, so callers can inspect the inherited
 * offset, line, column, format, and renderable diagnostic context. Dialect
 * option validation, such as multi-character delimiters, throws `TypeError`
 * before parsing starts instead.
 *
 * ```ts no_run
 * import { CsvParseError, parse } from 'fino:format/csv';
 *
 * try {
 *   parse('"unterminated');
 * } catch (error) {
 *   if (error instanceof CsvParseError) {
 *     console.error(error.render());
 *   }
 * }
 * ```
 */
export class CsvParseError extends ParseError {
  /**
   * Error name, always `'CsvParseError'`.
   *
   * Useful for distinguishing CSV failures in logs or serialized error
   * reports where `instanceof` checks are unavailable.
   */
  name = 'CsvParseError';
}
/**
 * Positional CSV row with one entry per parsed field.
 *
 * Rows are returned by `parse()` and `parseStream()` when neither `header` nor
 * `columns` is enabled. Fields are strings by default; enabling `cast` can
 * produce non-string runtime values even though the public row shape remains
 * tuple-like for CSV compatibility.
 *
 * ```ts no_run
 * import type { CsvRow } from 'fino:format/csv';
 * import { parse } from 'fino:format/csv';
 *
 * const rows: CsvRow[] = parse('name,age\nAda,36\n');
 * const firstName = rows[1]?.[0];
 * ```
 */
export type CsvRow = string[];
/**
 * Object row produced when `header: true` or `columns` is enabled.
 *
 * Each key is taken from the header row or the explicit `columns` option.
 * Missing fields are filled with an empty string; extra fields are ignored for
 * records unless column-count validation throws first.
 *
 * ```ts no_run
 * import type { CsvRecord } from 'fino:format/csv';
 * import { parse } from 'fino:format/csv';
 *
 * const rows: CsvRecord[] = parse('name,age\nAda,36\n', { header: true });
 * rows[0]?.name;
 * ```
 */
export type CsvRecord = Record<string, string>;
type CastFn = (
  value: string,
  ctx: {
    column: number;
    header: string | undefined;
  },
) => unknown;
/**
 * Options controlling CSV parsing dialect, row shape, and field conversion.
 *
 * Defaults match common RFC 4180-style CSV: comma delimiter, double-quote
 * quoting, no comment lines, positional rows, no trimming, no empty-line
 * skipping, strict column counts for records, and no casting.
 *
 * ```ts no_run
 * import { parse, type CsvParseOptions } from 'fino:format/csv';
 *
 * const options: CsvParseOptions = {
 *   delimiter: ';',
 *   header: true,
 *   skipEmptyLines: true,
 * };
 * const rows = parse('name;age\nAda;36\n', options);
 * ```
 */
export interface CsvParseOptions {
  /**
   * One-character field delimiter. Defaults to `","`.
   *
   * Multi-character delimiters are rejected with `TypeError` before parsing.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/csv';
   *
   * parse('a;b\n1;2\n', { delimiter: ';' });
   * ```
   */
  delimiter?: string;
  /**
   * One-character quote delimiter. Defaults to the double quote character.
   *
   * The quote character starts and ends quoted fields, and doubled quote
   * characters inside a quoted field become one literal quote.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/csv';
   *
   * parse("'a','b'\n'one','two'\n", { quote: "'" });
   * ```
   */
  quote?: string;
  /**
   * Optional one-character line comment prefix.
   *
   * Lines whose first character is the comment prefix are skipped. Comments are
   * recognized only at the start of a row, not after fields.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/csv';
   *
   * parse('# ignored\na,b\n1,2\n', { comment: '#' });
   * ```
   */
  comment?: string;
  /**
   * Use the first parsed row as object keys. Defaults to `false`.
   *
   * When enabled, the header row is not returned as data. If `columns` is also
   * provided, explicit columns take precedence and the first row is treated as
   * data.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/csv';
   *
   * const records = parse('name,age\nAda,36\n', { header: true });
   * ```
   */
  header?: boolean;
  /**
   * Explicit object keys for each field.
   *
   * Supplying columns returns records without consuming a header row. Missing
   * fields are assigned `""`; by default row lengths must match exactly.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/csv';
   *
   * parse('Ada,36\n', { columns: ['name', 'age'] });
   * ```
   */
  columns?: string[];
  /**
   * Skip rows that contain exactly one empty field. Defaults to `false`.
   *
   * The option is applied after field parsing and optional trimming, so a blank
   * whitespace-only line is skipped only when `trim` is also enabled.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/csv';
   *
   * parse('a\n\nb\n', { skipEmptyLines: true });
   * ```
   */
  skipEmptyLines?: boolean;
  /**
   * Trim leading and trailing JavaScript whitespace from every field.
   * Defaults to `false`.
   *
   * Trimming applies to quoted and unquoted fields after quote processing.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/csv';
   *
   * parse(' name \n Ada \n', { trim: true });
   * ```
   */
  trim?: boolean;
  /**
   * Allow record rows to have a different field count than the header.
   * Defaults to `false`.
   *
   * When disabled, record parsing throws `CsvParseError` on the first mismatch.
   * When enabled, missing fields become `""` and extra fields are ignored.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/csv';
   *
   * parse('a,b\n1\n', { header: true, relaxColumnCount: true });
   * ```
   */
  relaxColumnCount?: boolean;
  /**
   * Convert fields from strings to typed values. Defaults to `false`.
   *
   * `true` converts `""` and `"null"` to `null`, booleans to booleans, and
   * numeric-looking values with `Number()`. A function receives the raw field
   * plus column index and optional header name.
   *
   * ```ts no_run
   * import { parse } from 'fino:format/csv';
   *
   * parse('name,age\nAda,36\n', {
   *   header: true,
   *   cast: (value, ctx) => ctx.header === 'age' ? Number(value) : value,
   * });
   * ```
   */
  cast?: boolean | CastFn;
}
/**
 * Options controlling CSV output dialect and header emission.
 *
 * Stringification defaults to comma-delimited CSV, double-quote escaping, and
 * CRLF row endings. Empty input returns an empty string.
 *
 * ```ts no_run
 * import { stringify, type CsvStringifyOptions } from 'fino:format/csv';
 *
 * const options: CsvStringifyOptions = { header: true, lineEnding: '\n' };
 * stringify([{ name: 'Ada' }], options);
 * ```
 */
export interface CsvStringifyOptions {
  /**
   * One-character field delimiter. Defaults to `","`.
   *
   * Fields containing the delimiter are quoted automatically. Multi-character
   * delimiters are rejected with `TypeError`.
   *
   * ```ts no_run
   * import { stringify } from 'fino:format/csv';
   *
   * stringify([['a', 'b']], { delimiter: ';' });
   * ```
   */
  delimiter?: string;
  /**
   * One-character quote delimiter. Defaults to the double quote character.
   *
   * Quote characters inside fields are doubled during output.
   *
   * ```ts no_run
   * import { stringify } from 'fino:format/csv';
   *
   * stringify([["can't", 'stop']], { quote: "'" });
   * ```
   */
  quote?: string;
  /**
   * Row separator appended after each emitted row. Defaults to `"\r\n"`.
   *
   * Use `"\n"` when generating Unix-style text files.
   *
   * ```ts no_run
   * import { stringify } from 'fino:format/csv';
   *
   * stringify([['a'], ['b']], { lineEnding: '\n' });
   * ```
   */
  lineEnding?: string;
  /**
   * Controls header row emission.
   *
   * For record rows, an array fixes header order and selected fields. `true`
   * emits the union of record keys in discovery order. `false` suppresses the
   * header row. For positional rows, only an array emits headers.
   *
   * ```ts no_run
   * import { stringify } from 'fino:format/csv';
   *
   * stringify([{ b: 2, a: 1 }], { header: ['a', 'b'] });
   * ```
   */
  header?: boolean | string[];
}
// ---------------------------------------------------------------------------
// Parse
// ---------------------------------------------------------------------------
/**
 * Parse a CSV string or UTF-8 byte buffer into positional rows or records.
 *
 * The return shape depends on `header` and `columns`: positional `string[][]`
 * by default, or records when a header source is configured. Malformed quoted
 * fields and strict record column mismatches throw `CsvParseError`; invalid
 * delimiter or quote options throw `TypeError`.
 *
 * ```ts no_run
 * import { parse } from 'fino:format/csv';
 *
 * parse('a,b\n1,2\n', { header: true }); // [{ a: '1', b: '2' }]
 * ```
 */
export function parse(
  input: string | Uint8Array,
  options?: CsvParseOptions & {
    header?: false;
    columns?: undefined;
  },
): string[][];
export function parse(
  input: string | Uint8Array,
  options: CsvParseOptions & {
    header: true;
  },
): Record<string, string>[];
export function parse(
  input: string | Uint8Array,
  options: CsvParseOptions & {
    columns: string[];
  },
): Record<string, string>[];
export function parse(
  input: string | Uint8Array,
  options?: CsvParseOptions,
): string[][] | Record<string, string>[];
export function parse(
  input: string | Uint8Array,
  options: CsvParseOptions = {},
): string[][] | Record<string, string>[] {
  const delim = options.delimiter ?? ',';
  const quote = options.quote ?? '"';
  const comment = options.comment;
  const skipEmpty = options.skipEmptyLines ?? false;
  const trim = options.trim ?? false;
  const relax = options.relaxColumnCount ?? false;
  const cast = options.cast;
  if (delim.length !== 1) throw new TypeError('csv: delimiter must be a single character');
  if (quote.length !== 1) throw new TypeError('csv: quote must be a single character');
  const delimCode = delim.charCodeAt(0);
  const quoteCode = quote.charCodeAt(0);
  const commentCode = comment ? comment.charCodeAt(0) : -1;
  let raw: string[][];
  if (typeof input === 'string') {
    raw = _parseCsvString(input, delim, delimCode, quote, quoteCode, commentCode, skipEmpty, trim);
  } else if (delimCode < 128 && quoteCode < 128 && commentCode < 128) {
    raw = _parseCsvBytes(input, delimCode, quoteCode, commentCode, skipEmpty, trim);
  } else {
    const src = decodeUtf8(input, false, false);
    raw = _parseCsvString(src, delim, delimCode, quote, quoteCode, commentCode, skipEmpty, trim);
  }
  // Determine headers
  let headers: string[] | null = null;
  let dataRows = raw;
  if (options.columns) {
    headers = options.columns;
  } else if (options.header) {
    headers = raw[0] ?? [];
    dataRows = raw.slice(1);
  }
  // Column count enforcement
  if (headers && !relax) {
    for (let i = 0; i < dataRows.length; i++) {
      if (dataRows[i]!.length !== headers.length) {
        throw new CsvParseError(
          `row ${i + (options.header ? 2 : 1)} has ${dataRows[i]!.length} fields, expected ${headers.length}`,
          {
            detail: 'column count mismatch',
            format: 'csv',
            offset: 0,
            source: new Uint8Array(0),
          },
        );
      }
    }
  }
  if (!headers) {
    // Plain string[][]: apply cast if requested
    if (!cast) return dataRows;
    return dataRows.map((row) =>
      row.map((v, ci) =>
        typeof cast === 'function'
          ? (cast(v, {
              column: ci,
              header: undefined,
            }) as string)
          : (_autocast(v) as string),
      ),
    );
  }
  // Object rows
  return dataRows.map((row, ri) => {
    const obj: Record<string, string | unknown> = {};
    for (let i = 0; i < headers.length; i++) {
      const v = row[i] ?? '';
      obj[headers[i]!] = cast
        ? typeof cast === 'function'
          ? cast(v, {
              column: i,
              header: headers[i],
            })
          : _autocast(v)
        : v;
    }
    return obj as Record<string, string>;
  });
}
function _autocast(v: string): unknown {
  if (v === '' || v === 'null') return null;
  if (v === 'true') return true;
  if (v === 'false') return false;
  const n = Number(v);
  if (!isNaN(n) && v.trim() !== '') return n;
  return v;
}
// ---------------------------------------------------------------------------
// Parse stream
// ---------------------------------------------------------------------------
/**
 * Parse a CSV byte stream row-by-row without buffering the entire input.
 *
 * Chunks from `src` are accumulated only until a complete row is available.
 * Quoted fields containing embedded newlines are handled across chunk
 * boundaries. When the stream ends with data after the last newline, that
 * remainder is parsed and yielded as a final row. The yielded row shape
 * follows `header` and `columns` in the same way as `parse()`. Unterminated
 * quoted data or column mismatches throw while iterating; invalid delimiter
 * or quote options throw `TypeError` on the first `next()` call.
 *
 * ```ts no_run
 * import { parseStream } from 'fino:format/csv';
 *
 * async function* bytes() {
 *   yield new TextEncoder().encode('name,age\nAda,');
 *   yield new TextEncoder().encode('36\n');
 * }
 *
 * for await (const row of parseStream(bytes(), { header: true })) {
 *   console.log(row);
 * }
 * ```
 */
export async function* parseStream(
  src: AsyncIterable<Uint8Array>,
  options: CsvParseOptions = {},
): AsyncIterableIterator<CsvRow | CsvRecord> {
  const delim = options.delimiter ?? ',';
  const quote = options.quote ?? '"';
  const comment = options.comment;
  const skipEmpty = options.skipEmptyLines ?? false;
  const trim = options.trim ?? false;
  const relax = options.relaxColumnCount ?? false;
  const cast = options.cast;
  if (delim.length !== 1) throw new TypeError('csv: delimiter must be a single character');
  if (quote.length !== 1) throw new TypeError('csv: quote must be a single character');
  const delimCode = delim.charCodeAt(0);
  const quoteCode = quote.charCodeAt(0);
  const commentCode = comment ? comment.charCodeAt(0) : -1;
  let headers: string[] | null = options.columns ?? null;
  let headerConsumed = options.header !== true || options.columns !== undefined;
  // Find the byte offset one past the end of the next complete row in `bytes[start..end]`.
  // A row is complete when a newline is found outside a quoted field.
  // Returns -1 if no complete row exists yet (need more data).
  function findRowEnd(bytes: Uint8Array, start: number, end: number, final = false): number {
    if (commentCode !== -1 && start < end && bytes[start] === commentCode) {
      for (let i = start + 1; i < end; i++) {
        const b = bytes[i]!;
        if (b === 13) {
          if (i + 1 === end) return final ? i + 1 : -1;
          return bytes[i + 1] === 10 ? i + 2 : i + 1;
        }
        if (b === 10) return i + 1;
      }
      return -1;
    }
    let inQuote = false;
    for (let i = start; i < end; i++) {
      const b = bytes[i]!;
      if (inQuote) {
        if (b === quoteCode) {
          if (i + 1 < end && bytes[i + 1] === quoteCode) {
            i++;
            continue;
          }
          inQuote = false;
        }
      } else {
        if (b === quoteCode) {
          inQuote = true;
        } else if (b === 13) {
          if (i + 1 === end) return final ? i + 1 : -1;
          return bytes[i + 1] === 10 ? i + 2 : i + 1;
        } else if (b === 10) {
          return i + 1;
        }
      }
    }
    return -1;
  }
  const asciiDialect = delimCode < 128 && quoteCode < 128 && commentCode < 128;
  function parseRow(bytes: Uint8Array, start: number, end: number): string[] | null {
    if (asciiDialect) {
      return _parseCsvRowBytes(
        bytes,
        start,
        end,
        delimCode,
        quoteCode,
        commentCode,
        skipEmpty,
        trim,
      );
    }
    const rowStr = decodeUtf8(bytes.subarray(start, end), false, false);
    const rows = _parseCsvString(
      rowStr,
      delim,
      delimCode,
      quote,
      quoteCode,
      commentCode,
      skipEmpty,
      trim,
    );
    return rows[0] ?? null;
  }
  let buf = new Uint8Array(0);
  let head = 0;
  let tail = 0;
  for await (const chunk of src) {
    if (chunk.length === 0) continue;
    const live = tail - head;
    if (tail + chunk.length > buf.length) {
      const needed = live + chunk.length;
      if (needed <= buf.length && head >= live) {
        buf.copyWithin(0, head, tail);
      } else {
        const next = new Uint8Array(Math.max(needed, buf.length * 2, 1024));
        if (live > 0) next.set(buf.subarray(head, tail), 0);
        buf = next;
      }
      head = 0;
      tail = live;
    }
    buf.set(chunk, tail);
    tail += chunk.length;
    // Drain all complete rows from buf[head..tail]
    while (head < tail) {
      const rowEnd = findRowEnd(buf, head, tail, false);
      if (rowEnd === -1) break;
      const rowStart = head;
      head = rowEnd;
      const raw = parseRow(buf, rowStart, rowEnd);
      if (raw === null) continue;
      if (!headerConsumed) {
        headers = raw;
        headerConsumed = true;
        continue;
      }
      yield _emitStreamRow(raw, headers, relax, cast);
    }
    if (head === tail) {
      head = 0;
      tail = 0;
    }
  }
  // Last row (no trailing newline or held-back trailing CR at EOF)
  while (head < tail) {
    const rowEnd = findRowEnd(buf, head, tail, true);
    const rowStart = head;
    const endPos = rowEnd === -1 ? tail : rowEnd;
    head = endPos;
    const raw = parseRow(buf, rowStart, endPos);
    if (raw !== null) {
      if (!headerConsumed) {
        headers = raw;
        headerConsumed = true;
      } else {
        yield _emitStreamRow(raw, headers, relax, cast);
      }
    }
  }
}
function _emitStreamRow(
  raw: string[],
  headers: string[] | null,
  relax: boolean,
  cast: boolean | CastFn | undefined,
): CsvRow | CsvRecord {
  if (!headers) {
    if (!cast) return raw;
    return raw.map((v, ci) =>
      typeof cast === 'function'
        ? (cast(v, {
            column: ci,
            header: undefined,
          }) as string)
        : (_autocast(v) as string),
    );
  }
  if (!relax && raw.length !== headers.length) {
    throw new CsvParseError(`row has ${raw.length} fields, expected ${headers.length}`, {
      detail: 'column count mismatch',
      format: 'csv',
      offset: 0,
      source: new Uint8Array(0),
    });
  }
  const obj: Record<string, string | unknown> = {};
  for (let i = 0; i < headers.length; i++) {
    const v = raw[i] ?? '';
    obj[headers[i]!] = cast
      ? typeof cast === 'function'
        ? cast(v, {
            column: i,
            header: headers[i],
          })
        : _autocast(v)
      : v;
  }
  return obj as CsvRecord;
}
// ---------------------------------------------------------------------------
// Stringify
// ---------------------------------------------------------------------------
/**
 * Serialize rows or records to CSV.
 *
 * Positional rows are emitted as-is. Record rows use an explicit header array
 * when provided or the union of discovered keys otherwise. Fields are converted
 * with `String()`, missing record values become `""`, and fields containing the
 * delimiter, quote, or newlines are quoted automatically. Empty input returns
 * `""`. Throws `TypeError` if `delimiter` is not a single character.
 *
 * ```ts no_run
 * import { stringify } from 'fino:format/csv';
 *
 * stringify([{ a: '1', b: '2' }]); // 'a,b\r\n1,2\r\n'
 * ```
 */
export function stringify(
  rows: string[][] | Record<string, unknown>[],
  options: CsvStringifyOptions = {},
): string {
  const delim = options.delimiter ?? ',';
  const quote = options.quote ?? '"';
  const le = options.lineEnding ?? '\r\n';
  if (delim.length !== 1) throw new TypeError('csv: delimiter must be a single character');
  if (rows.length === 0) return '';
  // Determine if we have object rows
  const isObj = rows.length > 0 && !Array.isArray(rows[0]);
  let headers: string[] | null = null;
  if (isObj) {
    if (Array.isArray(options.header)) {
      headers = options.header as string[];
    } else {
      // Union of all keys in order
      const seen = new Set<string>();
      for (const row of rows as Record<string, unknown>[]) {
        for (const k of Object.keys(row)) seen.add(k);
      }
      headers = [...seen];
    }
  } else if (options.header !== false && Array.isArray(options.header)) {
    headers = options.header as string[];
  }
  const parts: string[] = [];
  if (headers && options.header !== false) parts.push(_row(headers, delim, quote) + le);
  for (const row of rows) {
    const fields = isObj
      ? headers!.map((h) => String((row as Record<string, unknown>)[h] ?? ''))
      : (row as string[]).map(String);
    parts.push(_row(fields, delim, quote) + le);
  }
  return parts.join('');
}
function _row(fields: string[], delim: string, quote: string): string {
  return fields.map((f) => _quoteField(f, delim, quote)).join(delim);
}
function _quoteField(f: string, delim: string, quote: string): string {
  if (f.includes(delim) || f.includes(quote) || f.includes('\r') || f.includes('\n')) {
    return quote + f.replaceAll(quote, quote + quote) + quote;
  }
  return f;
}
