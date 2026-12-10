/**
 * internal:net/punycode — RFC 3492 Punycode encoder/decoder and IDNA label helpers.
 *
 * Shared by WHATWG `URL` host serialization (`js/globals/url.ts`) and DNS wire
 * name encoding (`js/internal/net/dns-wire.ts`). Implements the Bootstring
 * parameters defined in RFC 3492 Section 5 with explicit overflow and invalid
 * digit/code-point checks.
 *
 * RFC 3492: https://www.rfc-editor.org/rfc/rfc3492
 *
 * @internal
 */

const BASE = 36;
const TMIN = 1;
const TMAX = 26;
const SKEW = 38;
const DAMP = 700;
const INITIAL_BIAS = 72;
const INITIAL_N = 128;
const DELIMITER = '-';
const MAX_INT = 0x7fffffff;
const MAX_CODE_POINT = 0x10ffff;
const ACE_PREFIX = 'xn--';

/** Options controlling ASCII label handling in IDNA encoding helpers. */
export interface IdnaEncodeOptions {
  /** Lowercase purely ASCII labels (used by WHATWG URL host normalization). */
  readonly lowercaseAscii?: boolean;
}

function adaptBias(delta: number, numPoints: number, firstTime: boolean): number {
  let d = firstTime ? Math.floor(delta / DAMP) : delta >> 1;
  d += Math.floor(d / numPoints);
  let k = 0;
  const maxDelta = ((BASE - TMIN) * TMAX) >> 1;
  while (d > maxDelta) {
    d = Math.floor(d / (BASE - TMIN));
    k += BASE;
  }
  return k + Math.floor(((BASE - TMIN + 1) * d) / (d + SKEW));
}

function encodeDigit(digit: number): string {
  // 0..25 -> 'a'..'z' (97..122); 26..35 -> '0'..'9' (48..57)
  return String.fromCharCode(digit + 22 + 75 * (digit < 26 ? 1 : 0));
}

function decodeDigit(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30 + 26; // '0'..'9'
  if (code >= 0x41 && code <= 0x5a) return code - 0x41; // 'A'..'Z'
  if (code >= 0x61 && code <= 0x7a) return code - 0x61; // 'a'..'z'
  throw new RangeError('Invalid Punycode input');
}

function isAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 127) return false;
  }
  return true;
}

function codePointsToString(points: readonly number[]): string {
  const chunkSize = 4096;
  if (points.length <= chunkSize) return String.fromCodePoint(...points);
  let out = '';
  for (let i = 0; i < points.length; i += chunkSize) {
    out += String.fromCodePoint(...points.slice(i, i + chunkSize));
  }
  return out;
}

/**
 * Encode a Unicode string into its raw RFC 3492 Punycode representation
 * (without the `xn--` ACE prefix).
 *
 * Throws `RangeError` if the encoded delta overflows 32-bit signed integers.
 *
 * @internal
 */
export function punycodeEncode(input: string): string {
  const points: number[] = [];
  for (const ch of input) {
    points.push(ch.codePointAt(0)!);
  }

  let output = '';
  let handled = 0;
  for (const cp of points) {
    if (cp < INITIAL_N) {
      output += String.fromCharCode(cp);
      handled++;
    }
  }

  const basic = handled;
  if (basic > 0) output += DELIMITER;

  let n = INITIAL_N;
  let delta = 0;
  let bias = INITIAL_BIAS;

  while (handled < points.length) {
    let m = MAX_INT;
    for (const cp of points) {
      if (cp >= n && cp < m) m = cp;
    }

    const handledPlusOne = handled + 1;
    if (m - n > Math.floor((MAX_INT - delta) / handledPlusOne)) {
      throw new RangeError('Punycode overflow');
    }
    delta += (m - n) * handledPlusOne;
    n = m;

    for (const cp of points) {
      if (cp < n) {
        if (++delta > MAX_INT) throw new RangeError('Punycode overflow');
        continue;
      }
      if (cp !== n) continue;

      let q = delta;
      for (let k = BASE; ; k += BASE) {
        const t = k <= bias ? TMIN : k >= bias + TMAX ? TMAX : k - bias;
        if (q < t) break;
        const baseMinusT = BASE - t;
        output += encodeDigit(t + ((q - t) % baseMinusT));
        q = Math.floor((q - t) / baseMinusT);
      }
      output += encodeDigit(q);
      bias = adaptBias(delta, handled + 1, handled === basic);
      delta = 0;
      handled++;
    }

    delta++;
    n++;
  }

  return output;
}

/**
 * Decode a raw RFC 3492 Punycode string (without the `xn--` ACE prefix) back
 * to Unicode.
 *
 * Rejects non-ASCII characters, invalid digits, truncated delta encodings,
 * integer overflow, and out-of-range or surrogate code points with `RangeError`.
 *
 * @internal
 */
export function punycodeDecode(input: string): string {
  const output: number[] = [];
  const lastDelim = input.lastIndexOf(DELIMITER);
  const basicEnd = lastDelim < 0 ? 0 : lastDelim;

  for (let j = 0; j < basicEnd; j++) {
    const code = input.charCodeAt(j);
    if (code >= INITIAL_N) throw new RangeError('Invalid Punycode input');
    output.push(code);
  }

  let n = INITIAL_N;
  let i = 0;
  let bias = INITIAL_BIAS;
  let index = basicEnd > 0 ? basicEnd + 1 : 0;

  while (index < input.length) {
    const oldi = i;
    let w = 1;
    for (let k = BASE; ; k += BASE) {
      if (index >= input.length) throw new RangeError('Invalid Punycode input');
      const digit = decodeDigit(input.charCodeAt(index++));
      if (digit > Math.floor((MAX_INT - i) / w)) {
        throw new RangeError('Punycode overflow');
      }
      i += digit * w;
      const t = k <= bias ? TMIN : k >= bias + TMAX ? TMAX : k - bias;
      if (digit < t) break;
      const baseMinusT = BASE - t;
      if (w > Math.floor(MAX_INT / baseMinusT)) {
        throw new RangeError('Punycode overflow');
      }
      w *= baseMinusT;
    }

    const out = output.length + 1;
    bias = adaptBias(i - oldi, out, oldi === 0);
    const deltaN = Math.floor(i / out);
    if (deltaN > MAX_INT - n) throw new RangeError('Punycode overflow');
    n += deltaN;
    if (n > MAX_CODE_POINT || (n >= 0xd800 && n <= 0xdfff)) {
      throw new RangeError('Invalid Punycode code point');
    }
    i %= out;
    output.splice(i++, 0, n);
  }

  return codePointsToString(output);
}

/**
 * Encode one domain label to its ASCII / ACE (`xn--...`) form.
 *
 * Purely ASCII labels take a fast path (lowercased only when
 * `options.lowercaseAscii` is `true`). Non-ASCII labels lowercase ASCII basic
 * characters, Punycode-encode the label, and prepend `xn--`.
 *
 * @internal
 */
export function encodeIdnaLabel(label: string, options?: IdnaEncodeOptions): string {
  if (isAscii(label)) return options?.lowercaseAscii ? label.toLowerCase() : label;
  const normalizedBasic = label.replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  return ACE_PREFIX + punycodeEncode(normalizedBasic);
}

/**
 * Decode one ACE (`xn--...`) domain label to Unicode, leaving non-ACE labels
 * unchanged.
 *
 * @internal
 */
export function decodeIdnaLabel(label: string): string {
  if (
    label.length >= ACE_PREFIX.length &&
    label.slice(0, ACE_PREFIX.length).toLowerCase() === ACE_PREFIX
  ) {
    return punycodeDecode(label.slice(ACE_PREFIX.length).toLowerCase());
  }
  return label;
}

/**
 * Convert a dot-separated domain name to ASCII / Punycode ACE form.
 *
 * Purely ASCII domains avoid splitting into labels.
 *
 * @internal
 */
export function domainToAscii(domain: string, options?: IdnaEncodeOptions): string {
  if (isAscii(domain)) return options?.lowercaseAscii ? domain.toLowerCase() : domain;
  const encoded = domain
    .split('.')
    .map((label) => encodeIdnaLabel(label, options))
    .join('.');
  return options?.lowercaseAscii ? encoded.toLowerCase() : encoded;
}

/**
 * Convert a dot-separated domain name from Punycode ACE labels to Unicode.
 *
 * @internal
 */
export function domainToUnicode(domain: string): string {
  if (!domain.toLowerCase().includes(ACE_PREFIX)) return domain;
  return domain.split('.').map(decodeIdnaLabel).join('.');
}
