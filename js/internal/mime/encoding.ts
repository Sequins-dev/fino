/**
 * internal:mime/encoding — the 7-bit-safe encodings MIME messages need, as
 * protocol-independent string functions: quoted-printable bodies (RFC 2045
 * §6.7), encoded-word header text (RFC 2047), extended parameter values with
 * continuations (RFC 2231), mailbox parsing and formatting (RFC 5322 §3.4),
 * and the RFC 5322 §2.1.1 line-length limit.
 *
 * Every encoder returns text whose lines end in CRLF and stay within the
 * limits a 7-bit transport accepts, so callers can splice the result into a
 * header or body without re-checking it.
 *
 * Learn more:
 * - RFC 2045 §6.7 quoted-printable: https://www.rfc-editor.org/rfc/rfc2045#section-6.7
 * - RFC 2047 encoded words: https://www.rfc-editor.org/rfc/rfc2047
 * - RFC 2231 parameter value continuations: https://www.rfc-editor.org/rfc/rfc2231
 * - RFC 5322 mailboxes and line limits: https://www.rfc-editor.org/rfc/rfc5322
 *
 * @internal
 */
import { encodeBase64 } from 'fino:bytes';
import { encodeUtf8 } from 'internal:encoding';

/** RFC 5322 §2.1.1: no line may exceed 998 octets, excluding the CRLF. */
export const MAX_LINE_OCTETS = 998;

/** Whether `text` contains only US-ASCII. */
export function isAscii(text: string): boolean {
  return /^[\x00-\x7f]*$/.test(text);
}

const HEX = '0123456789ABCDEF';
const hex2 = (byte: number) => HEX[byte >> 4]! + HEX[byte & 15]!;

/**
 * Normalize every line break (CRLF, a lone CR, or a lone LF) to CRLF. A lone
 * CR must never reach an SMTP stream as-is: servers disagree on whether it
 * ends a line, which is what SMTP smuggling exploits.
 */
export function normalizeLineBreaks(text: string): string {
  return text.replace(/\r\n|\r|\n/g, '\r\n');
}

/**
 * Whether `text` can be sent as-is with `Content-Transfer-Encoding: 7bit`:
 * US-ASCII with no NUL and every line within `MAX_LINE_OCTETS`.
 */
export function is7bitSafe(text: string): boolean {
  if (!/^[\x01-\x7f]*$/.test(text)) return false;
  return normalizeLineBreaks(text)
    .split('\r\n')
    .every((line) => line.length <= MAX_LINE_OCTETS);
}

/**
 * Quoted-printable encode text as UTF-8 (RFC 2045 §6.7). Line breaks become
 * CRLF hard breaks; soft breaks (`=` at end of line) keep every line at most
 * 76 characters. Whitespace before a line break, `=`, and every non-printable
 * or non-ASCII octet are escaped as `=XX`.
 */
export function encodeQuotedPrintable(text: string): string {
  return normalizeLineBreaks(text).split('\r\n').map(encodeQpLine).join('\r\n');
}

function encodeQpLine(line: string): string {
  const bytes = encodeUtf8(line);
  const out: string[] = [];
  let current = '';
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]!;
    const last = i === bytes.length - 1;
    const literal =
      (byte >= 33 && byte <= 126 && byte !== 61) || ((byte === 32 || byte === 9) && !last);
    const token = literal ? String.fromCharCode(byte) : `=${hex2(byte)}`;
    // 75 leaves room for the soft-break '='.
    if (current.length + token.length > 75) {
      out.push(`${current}=`);
      current = '';
    }
    current += token;
  }
  out.push(current);
  return out.join('\r\n');
}

/** Bytes of UTF-8 per encoded word: 45 bytes is 60 base64 chars, 72 with the `=?UTF-8?B?…?=` frame. */
const WORD_BYTES = 45;

/**
 * Encode header text as RFC 2047 `B` encoded words when it is not plain
 * printable ASCII (or could be mistaken for an encoded word), folding words
 * onto continuation lines. Words never split a UTF-8 sequence.
 */
export function encodeHeaderText(text: string): string {
  if (/^[\x20-\x7e]*$/.test(text) && !text.includes('=?')) return text;
  const words: string[] = [];
  let chunk = '';
  let chunkBytes = 0;
  for (const char of text) {
    const size = encodeUtf8(char).byteLength;
    if (chunkBytes + size > WORD_BYTES && chunk !== '') {
      words.push(chunk);
      chunk = '';
      chunkBytes = 0;
    }
    chunk += char;
    chunkBytes += size;
  }
  if (chunk !== '' || words.length === 0) words.push(chunk);
  return words.map((word) => `=?UTF-8?B?${encodeBase64(encodeUtf8(word))}?=`).join('\r\n ');
}

const ATTR_CHAR = /[A-Za-z0-9!#$&+\-.^_`|~]/;
/** Longest encoded segment per RFC 2231 continuation line (keeps folded lines under 78). */
const SEGMENT_CHARS = 50;
/** Longest value sent in the plain quoted form. */
const QUOTED_MAX = 60;

/**
 * Format a MIME parameter (for example `filename`) safely. Short printable
 * ASCII values without quotes or backslashes use the quoted form; anything
 * else uses the RFC 2231 extended form (`name*=UTF-8''…`), split into
 * `name*0*`, `name*1*`, … continuations folded onto separate lines. The
 * result is the `name=value` text without a leading `;`; callers should put
 * an extended (`*`) result on its own folded line.
 */
export function encodeParameter(name: string, value: string): string {
  if (!/^[A-Za-z0-9!#$&+\-.^_`|~]+$/.test(name))
    throw new TypeError(`Invalid parameter name: ${name}`);
  if (/^[\x20-\x7e]*$/.test(value) && !/["\\]/.test(value) && value.length <= QUOTED_MAX) {
    return `${name}="${value}"`;
  }
  const encoded: string[] = [];
  for (const byte of encodeUtf8(value)) {
    const char = String.fromCharCode(byte);
    encoded.push(byte < 128 && ATTR_CHAR.test(char) ? char : `%${hex2(byte)}`);
  }
  const segments: string[] = [];
  let segment = '';
  for (const token of encoded) {
    if (segment.length + token.length > SEGMENT_CHARS) {
      segments.push(segment);
      segment = '';
    }
    segment += token;
  }
  segments.push(segment);
  if (segments.length === 1) return `${name}*=UTF-8''${segments[0]}`;
  return segments
    .map((part, i) => `${name}*${i}*=${i === 0 ? "UTF-8''" : ''}${part}`)
    .join(';\r\n ');
}

/** A mailbox split into its optional display name and its address. */
export interface Mailbox {
  /** Display name with any RFC 5322 quoting removed, or `null`. */
  name: string | null;
  /** The addr-spec (the part inside angle brackets, or the whole value). */
  address: string;
}

/**
 * Split `Name <address>` or a bare address. The address is the *last*
 * angle-bracketed part, so a display name containing `<…>` cannot redirect the
 * envelope; a quoted display name is unquoted.
 */
export function parseMailbox(mailbox: string): Mailbox {
  const match = /^(.*?)\s*<([^<>]*)>\s*$/s.exec(mailbox);
  if (match === null) return { name: null, address: mailbox.trim() };
  let name = match[1]!.trim();
  if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) {
    name = name.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return { name: name === '' ? null : name, address: match[2]!.trim() };
}

/**
 * Render a mailbox for a header: non-ASCII display names become RFC 2047
 * encoded words, names with RFC 5322 specials are quoted with `"` and `\`
 * escaped, and the address follows in angle brackets.
 */
export function formatMailbox(mailbox: string): string {
  const { name, address } = parseMailbox(mailbox);
  if (name === null) return address;
  let rendered: string;
  if (!/^[\x20-\x7e]*$/.test(name) || name.includes('=?')) rendered = encodeHeaderText(name);
  else if (/[()<>[\]:;@\\,."]/.test(name)) rendered = `"${name.replace(/(["\\])/g, '\\$1')}"`;
  else rendered = name;
  return `${rendered} <${address}>`;
}

/** Throw when any line of `text` exceeds `MAX_LINE_OCTETS` octets. */
export function assertLineLengths(text: string): void {
  for (const line of text.split('\r\n')) {
    if (line.length <= MAX_LINE_OCTETS && isAscii(line)) continue;
    if (encodeUtf8(line).byteLength > MAX_LINE_OCTETS) {
      throw new Error(`MIME line exceeds ${MAX_LINE_OCTETS} octets`);
    }
  }
}

/**
 * Fold an unfolded header line at spaces so lines stay near the RFC 5322
 * §2.1.1 recommended 78 characters. A single word longer than that stays on
 * its own line (`assertLineLengths()` still enforces the hard limit).
 */
export function foldHeaderLine(line: string): string {
  if (line.length <= 78 || line.includes('\r\n')) return line;
  const words = line.split(' ');
  const lines: string[] = [];
  let current = words.shift()!;
  for (const word of words) {
    if (current.length + 1 + word.length > 78 && current.trim() !== '') {
      lines.push(current);
      current = ` ${word}`;
    } else {
      current += ` ${word}`;
    }
  }
  lines.push(current);
  return lines.join('\r\n');
}
