/**
 * fino:format/ndjson — newline-delimited JSON (NDJSON / JSON Lines) parsing and serialization.
 *
 * NDJSON stores a sequence of independent JSON values separated by line breaks
 * (`\n` or `\r\n`), one value per line. It is widely used for structured logs,
 * dataset corpora, bulk API exports, and streaming RPC frames because records
 * can be appended and consumed incrementally without buffering an enclosing
 * JSON array.
 *
 * Use this module when you want synchronous or streaming NDJSON parsing and
 * serialization over strings or UTF-8 byte streams without coupling to dataset
 * loaders or transport protocols. Reach for `fino:data/dataset`'s
 * `jsonlDataset` when you want lazy dataset transformations (`map`, `batch`,
 * `shuffle`) on top of NDJSON.
 *
 * ## Design and limits
 *
 * - `parse()` decodes a complete `string` or UTF-8 `Uint8Array` into an array
 *   of parsed values.
 * - `parseStream()` composes `readLines` from `fino:stream` to decode UTF-8
 *   byte chunks incrementally across arbitrary chunk boundaries, yielding one
 *   parsed value at a time and closing the underlying source on early return.
 * - `parseLines()` parses an iterable or async iterable of string chunks with
 *   the same line framing and error behavior.
 * - `stringify()`, `stringifyLine()`, and `stringifyStream()` serialize values
 *   as single-line JSON records terminated by `\n`. Non-JSON-serializable
 *   top-level values (`undefined`, functions, symbols) throw `TypeError`
 *   instead of silently writing invalid `"undefined"` lines.
 * - Blank and whitespace-only lines are skipped by default (`skipEmptyLines:
 *   true`). Each line is bounded by `maxLineLength` (default 64 Mi UTF-16 code
 *   units; pass `Infinity` to disable for trusted input); exceeding it throws
 *   `RangeError`.
 * - Malformed JSON on line `N` throws {@link NdjsonParseError} (a `SyntaxError`
 *   subclass with a 1-based `line` property and the underlying `JSON.parse`
 *   error as `cause`).
 *
 * Useful references:
 *
 * - [JSON Lines specification](https://jsonlines.org/)
 * - [NDJSON specification](https://github.com/ndjson/ndjson-spec)
 *
 * ## Example
 *
 * ```ts no_run
 * import { parse, parseStream, stringify } from 'fino:format/ndjson';
 *
 * const text = stringify([{ id: 1 }, { id: 2 }]);
 * const rows = parse<{ id: number }>(text);
 * console.log(rows.length); // 2
 *
 * const chunks = [new TextEncoder().encode('{"a":1}\n{"a":'), new TextEncoder().encode('2}\n')];
 * for await (const item of parseStream<{ a: number }>(chunks)) {
 *   console.log(item.a);
 * }
 * ```
 */
import { readLines, splitLines } from 'internal:stream/text';

/** Default `maxLineLength`: 64 Mi UTF-16 code units. */
export const DEFAULT_MAX_LINE_LENGTH = 64 * 1024 * 1024;

/**
 * Error thrown when an NDJSON line is not valid JSON.
 *
 * Extends `SyntaxError` and records the 1-based `line` number where parsing
 * failed, with the underlying `JSON.parse` error preserved as `cause`.
 */
export class NdjsonParseError extends SyntaxError {
  /** 1-based line number in the input stream where JSON parsing failed. */
  readonly line: number;

  constructor(line: number, message: string, options?: ErrorOptions) {
    super(`NDJSON line ${line}: ${message}`, options);
    this.name = 'NdjsonParseError';
    this.line = line;
  }
}

/** Options for {@link parse}, {@link parseStream}, and {@link parseLines}. */
export interface NdjsonParseOptions {
  /** Optional `JSON.parse` reviver applied to each parsed record. */
  reviver?: ((this: unknown, key: string, value: unknown) => unknown) | undefined;
  /** Ignore blank or whitespace-only lines. Defaults to `true`. */
  skipEmptyLines?: boolean | undefined;
  /**
   * Maximum length of one line in UTF-16 code units, excluding its line
   * terminator. Defaults to {@link DEFAULT_MAX_LINE_LENGTH}. Pass `Infinity`
   * to disable the limit for trusted input.
   */
  maxLineLength?: number | undefined;
  /**
   * Reject invalid UTF-8 byte sequences with `TypeError` instead of replacing
   * them with U+FFFD when decoding bytes. Defaults to `false`.
   */
  fatal?: boolean | undefined;
}

/** Options for {@link stringify}, {@link stringifyLine}, and {@link stringifyStream}. */
export interface NdjsonStringifyOptions {
  /** Optional `JSON.stringify` replacer function or property allowlist. */
  replacer?:
    | ((this: unknown, key: string, value: unknown) => unknown)
    | (string | number)[]
    | null
    | undefined;
  /**
   * Emit a trailing `\n` after the final non-empty record in {@link stringify}.
   * Defaults to `true`.
   */
  trailingNewline?: boolean | undefined;
}

function validateMaxLineLength(maxLineLength: number): void {
  if (maxLineLength !== Infinity && (!Number.isSafeInteger(maxLineLength) || maxLineLength < 0)) {
    throw new RangeError('maxLineLength must be a non-negative safe integer or Infinity');
  }
}

function parseJsonLine<T>(
  line: string,
  lineNumber: number,
  reviver: NdjsonParseOptions['reviver'],
): T {
  try {
    return JSON.parse(line, reviver) as T;
  } catch (error) {
    throw new NdjsonParseError(lineNumber, (error as Error).message, { cause: error });
  }
}

/**
 * Parse a complete NDJSON `string` or UTF-8 `Uint8Array` into an array of
 * values.
 *
 * Accepts LF (`\n`) and CRLF (`\r\n`) line endings; a trailing newline is
 * optional. Throws {@link NdjsonParseError} on malformed JSON and `RangeError`
 * if any line exceeds `maxLineLength`.
 */
export function parse<T = unknown>(
  input: string | Uint8Array,
  options: NdjsonParseOptions = {},
): T[] {
  const skipEmptyLines = options.skipEmptyLines ?? true;
  const maxLineLength = options.maxLineLength ?? DEFAULT_MAX_LINE_LENGTH;
  validateMaxLineLength(maxLineLength);

  const text =
    typeof input === 'string'
      ? input
      : new TextDecoder('utf-8', { fatal: options.fatal ?? false }).decode(input);

  const out: T[] = [];
  let lineNumber = 0;
  let start = 0;
  for (let i = 0; i <= text.length; i++) {
    const atEnd = i === text.length;
    if (!atEnd && text.charCodeAt(i) !== 10) continue;
    // A trailing newline does not produce an extra empty line.
    if (atEnd && start === text.length) break;
    const end = i > start && text.charCodeAt(i - 1) === 13 ? i - 1 : i;
    const len = end - start;
    if (len > maxLineLength) {
      throw new RangeError(`Line exceeds maxLineLength (${maxLineLength})`);
    }
    lineNumber++;
    const line = text.slice(start, end);
    start = i + 1;
    if (skipEmptyLines && line.trim() === '') continue;
    out.push(parseJsonLine<T>(line, lineNumber, options.reviver));
  }
  return out;
}

/**
 * Incrementally parse NDJSON values from an iterable or async iterable of
 * string chunks.
 *
 * Chunk boundaries may split lines arbitrarily. Early return closes the
 * upstream source.
 */
export async function* parseLines<T = unknown>(
  source: AsyncIterable<string> | Iterable<string>,
  options: NdjsonParseOptions = {},
): AsyncGenerator<T> {
  const skipEmptyLines = options.skipEmptyLines ?? true;
  const maxLineLength = options.maxLineLength ?? DEFAULT_MAX_LINE_LENGTH;
  let lineNumber = 0;
  for await (const line of splitLines(source, { maxLineLength })) {
    lineNumber++;
    if (skipEmptyLines && line.trim() === '') continue;
    yield parseJsonLine<T>(line, lineNumber, options.reviver);
  }
}

/**
 * Incrementally parse NDJSON values from an iterable or async iterable of
 * UTF-8 byte chunks.
 *
 * Multi-byte UTF-8 sequences and JSON records may span chunk boundaries.
 * Early return closes the upstream source.
 */
export async function* parseStream<T = unknown>(
  source: AsyncIterable<ArrayBuffer | ArrayBufferView> | Iterable<ArrayBuffer | ArrayBufferView>,
  options: NdjsonParseOptions = {},
): AsyncGenerator<T> {
  const skipEmptyLines = options.skipEmptyLines ?? true;
  const maxLineLength = options.maxLineLength ?? DEFAULT_MAX_LINE_LENGTH;
  let lineNumber = 0;
  for await (const line of readLines(source, {
    fatal: options.fatal ?? false,
    maxLineLength,
  })) {
    lineNumber++;
    if (skipEmptyLines && line.trim() === '') continue;
    yield parseJsonLine<T>(line, lineNumber, options.reviver);
  }
}

function serializeRecord(value: unknown, replacer: NdjsonStringifyOptions['replacer']): string {
  const json =
    typeof replacer === 'function'
      ? JSON.stringify(value, replacer)
      : Array.isArray(replacer)
        ? JSON.stringify(value, replacer)
        : JSON.stringify(value);
  if (json === undefined) {
    throw new TypeError(`NDJSON value of type ${typeof value} cannot be serialized as JSON`);
  }
  return json;
}

/**
 * Serialize a single `value` as one newline-terminated NDJSON line (`<json>\n`).
 *
 * Throws `TypeError` when `JSON.stringify` produces `undefined` (such as a
 * top-level `undefined`, function, or symbol).
 */
export function stringifyLine(
  value: unknown,
  options: Pick<NdjsonStringifyOptions, 'replacer'> = {},
): string {
  return `${serializeRecord(value, options.replacer)}\n`;
}

/**
 * Serialize an iterable of `values` into an NDJSON string.
 *
 * Returns `''` for an empty iterable. When non-empty, records are separated by
 * `\n` and followed by a trailing `\n` unless `options.trailingNewline` is
 * `false`.
 */
export function stringify(values: Iterable<unknown>, options: NdjsonStringifyOptions = {}): string {
  const trailingNewline = options.trailingNewline ?? true;
  const lines: string[] = [];
  for (const value of values) {
    lines.push(serializeRecord(value, options.replacer));
  }
  if (lines.length === 0) return '';
  return trailingNewline ? `${lines.join('\n')}\n` : lines.join('\n');
}

/**
 * Lazily serialize a sync or async iterable of `values` into newline-terminated
 * NDJSON record strings, one line per item.
 */
export async function* stringifyStream(
  values: AsyncIterable<unknown> | Iterable<unknown>,
  options: Pick<NdjsonStringifyOptions, 'replacer'> = {},
): AsyncGenerator<string> {
  for await (const value of values) {
    yield `${serializeRecord(value, options.replacer)}\n`;
  }
}
