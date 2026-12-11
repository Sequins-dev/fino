/**
 * internal:mime/multipart — RFC 2046 / RFC 7578 multipart MIME boundary
 * generation, header parameter parsing/escaping, serialization, and parsing.
 *
 * Provides the shared multipart codec used by `FormData`, HTTP wire
 * `Request`/`Response.formData()`, and `fino:email`:
 * - cryptographically random RFC 2046 boundary generation and validation;
 * - `Content-Type` and `Content-Disposition` parameter parsing and
 *   header-injection-safe escaping;
 * - binary-safe multipart serialization (`Uint8Array`) and text multipart
 *   assembly; and
 * - binary-safe multipart parsing with strict opening/closing boundary checks.
 *
 * Learn more:
 * - MIME Multipart Media Type (RFC 2046 §5.1): https://www.rfc-editor.org/rfc/rfc2046#section-5.1
 * - multipart/form-data (RFC 7578): https://www.rfc-editor.org/rfc/rfc7578
 * - WHATWG Fetch Standard: https://fetch.spec.whatwg.org/
 *
 * @internal
 */
import { concatBytes, encodeBase64Url, encodeHex } from 'fino:bytes';
import { decodeUtf8, encodeUtf8 } from 'internal:encoding';
import { pooledRandomBytes } from 'internal:security/random-pool';

const CR = 13;
const LF = 10;
const CRLF_BYTES = new Uint8Array([CR, LF]);
const DOUBLE_CRLF_BYTES = new Uint8Array([CR, LF, CR, LF]);

/** RFC 2046 §5.1.1 bcharsnospace alphabet (letters, digits, and `'()+_,-./:=?`). */
const BOUNDARY_CHAR_RE = /^[0-9A-Za-z'()+_,\-./:=?]+$/;

/** Options for `createMultipartBoundary`. */
export interface MultipartBoundaryOptions {
  /** Prefix prepended to the random token. Defaults to `'----fino-multipart-'`. */
  readonly prefix?: string;
  /** Number of random bytes to generate. Defaults to `18`. */
  readonly byteLength?: number;
  /** Encoding for the random token. Defaults to `'base64url'`. */
  readonly encoding?: 'base64url' | 'hex';
}

/**
 * Generate a cryptographically random MIME multipart boundary.
 *
 * Uses OpenSSL's CSPRNG (`randBytes`) so boundaries are unpredictable and safe
 * against delimiter collision or injection.
 */
export function createMultipartBoundary(options: MultipartBoundaryOptions = {}): string {
  const prefix = options.prefix ?? '----fino-multipart-';
  const byteLength = options.byteLength ?? 18;
  const encoding = options.encoding ?? 'base64url';
  const bytes = pooledRandomBytes(byteLength);
  const token = encoding === 'hex' ? encodeHex(bytes) : encodeBase64Url(bytes);
  return prefix + token;
}

/**
 * Validate a MIME multipart boundary string against RFC 2046 §5.1.1.
 *
 * `maxLength` defaults to 70 (the RFC 2046 hard limit); callers that append a
 * suffix (such as `-alt`) pass a correspondingly smaller limit.
 */
export function isValidMultipartBoundary(boundary: string, maxLength = 70): boolean {
  return boundary.length >= 1 && boundary.length <= maxLength && BOUNDARY_CHAR_RE.test(boundary);
}

/**
 * Escape a `Content-Disposition` parameter value (`name`, `filename`) for
 * `multipart/form-data` so newlines or quotes cannot inject headers.
 *
 * Normalizes line breaks to CRLF before percent-encoding.
 */
export function escapeDispositionParameter(value: string): string {
  return encodeURIComponent(value.replace(/\r\n|\r|\n/g, '\r\n'));
}

/**
 * Format a `Content-Disposition` header value with escaped quoted parameters.
 *
 * Undefined parameter entries are omitted.
 */
export function formatContentDisposition(
  type: string,
  params: Record<string, string | undefined>,
): string {
  let out = type;
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    out += `; ${key}="${escapeDispositionParameter(value)}"`;
  }
  return out;
}

/**
 * Extract a named parameter from a semicolon-delimited MIME header value
 * (such as `Content-Type` or `Content-Disposition`), matching parameter names
 * case-insensitively and unquoting quoted-string values.
 *
 * When `options.decodePercent` is true, percent-encoded sequences are decoded
 * with `decodeURIComponent` (falling back to the raw value if invalid).
 */
export function parseHeaderParameter(
  headerValue: string,
  name: string,
  options: { decodePercent?: boolean } = {},
): string | null {
  const target = name.toLowerCase();
  const decodePercent = options.decodePercent === true;
  // Walk semicolon-delimited segments while respecting quoted strings so a
  // semicolon inside quotes does not split a parameter value prematurely.
  let index = headerValue.indexOf(';');
  while (index >= 0) {
    let end = index + 1;
    let inQuotes = false;
    while (end < headerValue.length) {
      const ch = headerValue[end];
      if (ch === '"' && headerValue[end - 1] !== '\\') {
        inQuotes = !inQuotes;
      } else if (ch === ';' && !inQuotes) {
        break;
      }
      end++;
    }
    const segment = headerValue.slice(index + 1, end);
    const eq = segment.indexOf('=');
    if (eq >= 0) {
      const key = segment.slice(0, eq).trim().toLowerCase();
      if (key === target) {
        let value = segment.slice(eq + 1).trim();
        if (value.length >= 2 && value[0] === '"' && value[value.length - 1] === '"') {
          value = value.slice(1, -1).replace(/\\(.)/g, '$1');
        }
        if (decodePercent) {
          try {
            return decodeURIComponent(value);
          } catch {
            return value;
          }
        }
        return value;
      }
    }
    index = end < headerValue.length ? end : -1;
  }
  return null;
}

/** Extract the `boundary` parameter from a `Content-Type` header value. */
export function parseMultipartBoundary(contentType: string): string | null {
  return parseHeaderParameter(contentType, 'boundary');
}

/** Parsed `Content-Disposition` header fields. */
export interface ParsedContentDisposition {
  /** Lowercased disposition type (e.g. `'form-data'`, `'attachment'`). */
  readonly type: string;
  /** Decoded `name` parameter, or `null` when absent. */
  readonly name: string | null;
  /** Decoded `filename` parameter, or `null` when absent. */
  readonly filename: string | null;
}

/** Parse a `Content-Disposition` header value into its type, `name`, and `filename`. */
export function parseContentDisposition(headerValue: string): ParsedContentDisposition {
  const semi = headerValue.indexOf(';');
  const type = (semi < 0 ? headerValue : headerValue.slice(0, semi)).trim().toLowerCase();
  return {
    type,
    name: parseHeaderParameter(headerValue, 'name', { decodePercent: true }),
    filename: parseHeaderParameter(headerValue, 'filename', { decodePercent: true }),
  };
}

/** One parsed part from a multipart payload. */
export interface MultipartPart {
  /** Lowercased part headers. */
  readonly headers: ReadonlyMap<string, string>;
  /** Raw part body bytes (view into the parsed input buffer). */
  readonly body: Uint8Array;
}

/** One outbound part to serialize into a multipart payload. */
export interface MultipartSerializePart {
  /** Part headers emitted before the blank line. */
  readonly headers: readonly (readonly [string, string])[] | ReadonlyMap<string, string>;
  /** Part body payload; strings are UTF-8 encoded. */
  readonly body: Uint8Array | string;
}

/** Options for `serializeMultipart`. */
export interface SerializeMultipartOptions {
  /**
   * When true and `parts` is empty, return a zero-length `Uint8Array` with no
   * closing boundary (matching WHATWG FormData serialization). Defaults to `false`.
   */
  readonly emptyAsZeroBytes?: boolean;
}

/**
 * Serialize binary or text parts into an RFC 2046 multipart payload.
 *
 * Generates a fresh boundary when `boundary` is omitted.
 */
export function serializeMultipart(
  parts: readonly MultipartSerializePart[],
  boundary?: string,
  options: SerializeMultipartOptions = {},
): { boundary: string; body: Uint8Array } {
  const resolvedBoundary = boundary || createMultipartBoundary();
  if (parts.length === 0) {
    return {
      boundary: resolvedBoundary,
      body:
        options.emptyAsZeroBytes === true
          ? new Uint8Array(0)
          : encodeUtf8(`--${resolvedBoundary}--\r\n`),
    };
  }
  const chunks: Uint8Array[] = [];
  const delimiter = encodeUtf8(`--${resolvedBoundary}\r\n`);
  for (const part of parts) {
    chunks.push(delimiter);
    let headerBlock = '';
    for (const [name, value] of part.headers) {
      headerBlock += `${name}: ${value}\r\n`;
    }
    headerBlock += '\r\n';
    chunks.push(encodeUtf8(headerBlock));
    chunks.push(typeof part.body === 'string' ? encodeUtf8(part.body) : part.body);
    chunks.push(CRLF_BYTES);
  }
  chunks.push(encodeUtf8(`--${resolvedBoundary}--\r\n`));
  return {
    boundary: resolvedBoundary,
    body: concatBytes(chunks),
  };
}

/**
 * Assemble pre-rendered CRLF-terminated MIME text parts into a multipart body
 * delimited by `boundary`.
 */
export function serializeMultipartText(parts: readonly string[], boundary: string): string {
  let out = '';
  for (const part of parts) {
    out += `--${boundary}\r\n${part}`;
  }
  out += `--${boundary}--\r\n`;
  return out;
}

/** Options for `parseMultipart`. */
export interface ParseMultipartOptions {
  /** When true, a zero-length payload yields `[]` instead of throwing. Defaults to `false`. */
  readonly allowEmpty?: boolean;
}

function startsWithBytes(bytes: Uint8Array, needle: Uint8Array, offset: number): boolean {
  if (offset < 0 || offset + needle.byteLength > bytes.byteLength) return false;
  for (let i = 0; i < needle.byteLength; i++) {
    if (bytes[offset + i] !== needle[i]) return false;
  }
  return true;
}

function indexOfBytes(bytes: Uint8Array, needle: Uint8Array, from = 0): number {
  const needleLen = needle.byteLength;
  const hayLen = bytes.byteLength;
  if (needleLen === 0) return from <= hayLen ? Math.max(0, from) : -1;
  const maxStart = hayLen - needleLen;
  if (from > maxStart) return -1;
  const first = needle[0]!;
  let pos = Math.max(0, from);
  while (pos <= maxStart) {
    const hit = bytes.indexOf(first, pos);
    if (hit < 0 || hit > maxStart) return -1;
    let matched = true;
    for (let j = 1; j < needleLen; j++) {
      if (bytes[hit + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return hit;
    pos = hit + 1;
  }
  return -1;
}

function lastIndexOfBytes(bytes: Uint8Array, needle: Uint8Array): number {
  const needleLen = needle.byteLength;
  const hayLen = bytes.byteLength;
  if (needleLen === 0) return hayLen;
  let pos = hayLen - needleLen;
  if (pos < 0) return -1;
  const first = needle[0]!;
  while (pos >= 0) {
    const hit = bytes.lastIndexOf(first, pos);
    if (hit < 0) return -1;
    let matched = true;
    for (let j = 1; j < needleLen; j++) {
      if (bytes[hit + j] !== needle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) return hit;
    pos = hit - 1;
  }
  return -1;
}

function parsePart(partBytes: Uint8Array): MultipartPart | null {
  if (partBytes.byteLength === 0) return null;
  const headerEnd = indexOfBytes(partBytes, DOUBLE_CRLF_BYTES);
  if (headerEnd < 0) return null;
  const headerText = decodeUtf8(partBytes.subarray(0, headerEnd), false, false);
  const body = partBytes.subarray(headerEnd + 4);
  const headers = new Map<string, string>();
  for (const line of headerText.split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon < 0) continue;
    headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return { headers, body };
}

/**
 * Parse a binary RFC 2046 / RFC 7578 multipart payload into its constituent
 * parts.
 *
 * Throws `TypeError` for an empty boundary, an empty payload (unless
 * `allowEmpty` is true), or missing/malformed opening or closing boundaries.
 */
export function parseMultipart(
  bytes: Uint8Array,
  boundary: string,
  options: ParseMultipartOptions = {},
): MultipartPart[] {
  if (boundary === '') throw new TypeError('multipart boundary is empty');
  if (bytes.byteLength === 0) {
    if (options.allowEmpty === true) return [];
    throw new TypeError('empty multipart body');
  }
  const delimiterBytes = encodeUtf8('--' + boundary);
  const boundaryMarkerBytes = encodeUtf8('\r\n--' + boundary);
  const closingBytes = encodeUtf8('--' + boundary + '--');
  const closingIndex = lastIndexOfBytes(bytes, closingBytes);
  if (closingIndex < 0) throw new TypeError('multipart closing boundary not found');
  const trailingStart = closingIndex + closingBytes.byteLength;
  if (trailingStart !== bytes.byteLength && !startsWithBytes(bytes, CRLF_BYTES, trailingStart)) {
    throw new TypeError('malformed multipart closing boundary');
  }
  if (trailingStart + CRLF_BYTES.byteLength < bytes.byteLength) {
    throw new TypeError('malformed multipart closing boundary');
  }
  if (
    closingIndex > 0 &&
    !startsWithBytes(bytes, CRLF_BYTES, closingIndex - CRLF_BYTES.byteLength)
  ) {
    throw new TypeError('malformed multipart closing boundary');
  }
  const parts: MultipartPart[] = [];
  if (closingIndex === 0) return parts;
  if (
    !startsWithBytes(bytes, delimiterBytes, 0) ||
    !startsWithBytes(bytes, CRLF_BYTES, delimiterBytes.byteLength)
  ) {
    throw new TypeError('multipart boundary not found');
  }
  let cursor = delimiterBytes.byteLength + CRLF_BYTES.byteLength;
  while (cursor < closingIndex) {
    const nextMarker = indexOfBytes(bytes, boundaryMarkerBytes, cursor);
    if (nextMarker < 0) throw new TypeError('multipart boundary not found');
    const parsed = parsePart(bytes.subarray(cursor, nextMarker));
    if (parsed !== null) parts.push(parsed);
    const nextDelimiterStart = nextMarker + CRLF_BYTES.byteLength;
    cursor = nextDelimiterStart + delimiterBytes.byteLength;
    if (cursor < closingIndex) {
      if (!startsWithBytes(bytes, CRLF_BYTES, cursor)) {
        throw new TypeError('malformed multipart boundary');
      }
      cursor += CRLF_BYTES.byteLength;
    }
  }
  return parts;
}
