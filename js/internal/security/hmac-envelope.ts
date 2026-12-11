/**
 * internal:security/hmac-envelope — compact
 * `base64url(payload).base64url(HMAC-SHA-256)` envelope signing and
 * verification helpers shared by `fino:security/cookie` and
 * `fino:security/token`.
 *
 * Envelopes authenticate payloads with HMAC-SHA-256 and timing-safe signature
 * comparison, but do not encrypt them. Verification returns `null` for
 * malformed tokens, bad signatures, or invalid base64url/JSON encodings.
 *
 * @internal
 */
import { hmac } from 'internal:openssl';
import {
  base64urlDecode,
  base64urlEncode,
  base64urlJson,
  parseBase64urlJson,
  timingSafeEqualString,
  toBytes,
  utf8,
  type BufferLike,
} from 'internal:security/encoding';

/** Domain-separation prefix for `fino:security/cookie` signed text envelopes. */
export const COOKIE_ENVELOPE_DOMAIN = 'cookie-v1:';

/** Domain-separation prefix for `fino:security/token` signed JSON envelopes. */
export const TOKEN_ENVELOPE_DOMAIN = 'token-v1:';

function macSegment(encodedPayload: string, secret: BufferLike, domain = ''): string {
  const input = domain.length > 0 ? `${domain}${encodedPayload}` : encodedPayload;
  return base64urlEncode(hmac('sha-256', toBytes(secret), toBytes(input)));
}

function verifyEncodedPayload(envelope: string, secret: BufferLike, domain = ''): string | null {
  const parts = envelope.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  if (payload === undefined || sig === undefined) return null;
  const expected = macSegment(payload, secret, domain);
  if (!timingSafeEqualString(sig, expected)) return null;
  return payload;
}

/**
 * Sign arbitrary bytes or UTF-8 text as `base64url(payload).base64url(HMAC-SHA-256)`.
 */
export function signHmacEnvelope(payload: BufferLike, secret: BufferLike, domain = ''): string {
  const encoded = base64urlEncode(payload);
  return `${encoded}.${macSegment(encoded, secret, domain)}`;
}

/**
 * Verify a compact HMAC-SHA-256 envelope and return the decoded payload bytes,
 * or `null` when malformed or invalid.
 */
export function verifyHmacEnvelope(
  envelope: string,
  secret: BufferLike,
  domain = '',
): Uint8Array | null {
  const encoded = verifyEncodedPayload(envelope, secret, domain);
  if (encoded === null) return null;
  try {
    return base64urlDecode(encoded);
  } catch {
    return null;
  }
}

/**
 * Sign a UTF-8 text payload as a compact HMAC-SHA-256 envelope.
 *
 * Defaults to the `cookie-v1:` domain-separation tag so signed cookies cannot
 * be replayed as signed JSON tokens under the same secret.
 */
export function signHmacTextEnvelope(
  value: string,
  secret: BufferLike,
  domain = COOKIE_ENVELOPE_DOMAIN,
): string {
  return signHmacEnvelope(value, secret, domain);
}

/**
 * Verify a compact HMAC-SHA-256 envelope and decode its payload as UTF-8 text,
 * or return `null` when malformed or invalid.
 */
export function verifyHmacTextEnvelope(
  envelope: string,
  secret: BufferLike,
  domain = COOKIE_ENVELOPE_DOMAIN,
): string | null {
  const bytes = verifyHmacEnvelope(envelope, secret, domain);
  return bytes === null ? null : utf8(bytes);
}

/**
 * JSON-serialize `value` and sign it as a compact HMAC-SHA-256 envelope.
 *
 * Defaults to the `token-v1:` domain-separation tag so signed JSON tokens
 * cannot be replayed as signed cookies under the same secret.
 */
export function signHmacJsonEnvelope(
  value: unknown,
  secret: BufferLike,
  domain = TOKEN_ENVELOPE_DOMAIN,
): string {
  const encoded = base64urlJson(value);
  return `${encoded}.${macSegment(encoded, secret, domain)}`;
}

/**
 * Verify a compact HMAC-SHA-256 envelope and parse its payload as a plain JSON
 * object, or return `null` when malformed, invalid, or not a JSON object.
 */
export function verifyHmacJsonEnvelope(
  envelope: string,
  secret: BufferLike,
  domain = TOKEN_ENVELOPE_DOMAIN,
): Record<string, unknown> | null {
  const encoded = verifyEncodedPayload(envelope, secret, domain);
  if (encoded === null) return null;
  try {
    return parseBase64urlJson(encoded);
  } catch {
    return null;
  }
}
