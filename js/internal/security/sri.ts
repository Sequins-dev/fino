/**
 * internal:security/sri — W3C Subresource Integrity (SRI) metadata parsing and
 * digest verification.
 *
 * Implements W3C Subresource Integrity §3.1 (Integrity metadata grammar),
 * §3.3.1 (Parse metadata), §3.3.2 (Get the strongest metadata from set), and
 * §3.3.3 (Does response match metadataList) for `sha256`, `sha384`, and
 * `sha512`.
 *
 * Callers with different empty/unsupported-metadata policies share the same
 * parser and verifier:
 * - `verifySri()` returns a structured outcome (`'match'`, `'mismatch'`,
 *   `'no-supported'`, or `'unavailable'`) along with the parsed tokens and
 *   strongest candidate set.
 * - `assertFetchIntegrity()` applies the W3C Fetch / SRI rule: if any
 *   strongest supported token matches, verification succeeds; if none match,
 *   it throws `TypeError`; if no supported tokens exist, it succeeds for
 *   forward compatibility (W3C SRI §3.3.3 step 2).
 *
 * Learn more:
 * - W3C Subresource Integrity: https://www.w3.org/TR/SRI/
 * - WHATWG Fetch Standard (SRI integration): https://fetch.spec.whatwg.org/
 *
 * @internal
 */
import { encodeBase64, timingSafeEqualBytes } from 'fino:bytes';
import { encodeUtf8 } from 'internal:encoding';
import { Scanner } from 'fino:parsing/scanner';
import * as openssl from '../openssl.ts';

/** Hash algorithm tokens supported by W3C SRI §3.2. */
export type SriAlgorithm = 'sha256' | 'sha384' | 'sha512';

/** Mapping from SRI algorithm token to OpenSSL digest algorithm name. */
export const SRI_ALGORITHMS: Readonly<Record<SriAlgorithm, string>> = {
  sha256: 'sha-256',
  sha384: 'sha-384',
  sha512: 'sha-512',
};

/** Relative cryptographic priority per W3C SRI §3.2 (`sha512` > `sha384` > `sha256`). */
export const SRI_STRENGTH: Readonly<Record<SriAlgorithm, number>> = {
  sha256: 1,
  sha384: 2,
  sha512: 3,
};

/** A syntactically valid `<algorithm>-<base64>[?<options>]` SRI hash-expression. */
export interface SriMetadata {
  /** Raw token text as written in the integrity attribute. */
  readonly token: string;
  /** Lowercased algorithm prefix (e.g. `'sha256'`, `'sha512'`, or an unknown token). */
  readonly algorithm: string;
  /** Base64 digest portion after `-` and before any `?options`. */
  readonly digest: string;
  /** Optional `?`-delimited option expression without the leading `?`. */
  readonly options?: string;
}

/** Result of parsing a whitespace-separated SRI metadata string. */
export interface ParsedSriMetadata {
  /** All syntactically valid `<alg>-<base64>` tokens (supported and unsupported). */
  readonly tokens: readonly SriMetadata[];
  /** Tokens whose algorithm is one of `sha256`, `sha384`, or `sha512`. */
  readonly supported: readonly SriMetadata[];
  /** Syntactically valid tokens whose algorithm is not supported. */
  readonly unsupported: readonly SriMetadata[];
  /** True when at least one whitespace-delimited token failed syntax parsing. */
  readonly malformed: boolean;
}

/** Outcome of verifying bytes against an SRI metadata string. */
export interface SriVerifyResult {
  /**
   * - `'match'`: at least one strongest supported token matched `bytes`.
   * - `'mismatch'`: supported tokens existed, but none of the strongest matched.
   * - `'no-supported'`: no supported algorithm tokens were present.
   * - `'unavailable'`: libcrypto is unavailable in this build.
   */
  readonly outcome: 'match' | 'mismatch' | 'no-supported' | 'unavailable';
  /** Full parsed token classification. */
  readonly parsed: ParsedSriMetadata;
  /** All supported tokens tied at the highest algorithm strength. */
  readonly strongest: readonly SriMetadata[];
}

/** Whether `algorithm` is a supported W3C SRI algorithm (`sha256`, `sha384`, `sha512`). */
export function isSupportedSriAlgorithm(algorithm: string): algorithm is SriAlgorithm {
  return Object.prototype.hasOwnProperty.call(SRI_ALGORITHMS, algorithm);
}

function isSriAlgorithmCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isBase64Code(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 43 || // '+'
    code === 47 || // '/'
    code === 45 || // '-' (base64url tolerance per W3C SRI §3.1)
    code === 95 || // '_'
    code === 61 // '='
  );
}

/** Printable ASCII VCHAR (`%x21-7E`) permitted in SRI option-expressions (W3C SRI §3.1). */
function isOptionVcharCode(code: number): boolean {
  return code >= 0x21 && code <= 0x7e;
}

/**
 * Parse a single SRI hash-with-options token (`<alg>-<base64>[?<options>]`).
 *
 * Throws `Error` when the token does not match the W3C SRI §3.1 grammar.
 */
export function parseSriToken(token: string): SriMetadata {
  const sc = new Scanner(token, {
    encoding: 'ascii',
    format: 'sri',
  });
  const tokenStart = sc.mark();
  const algorithm = sc.eatWhile(isSriAlgorithmCode).toLowerCase();
  if (algorithm === '' || !sc.eatChar('-')) throw new Error('malformed integrity token');
  const digest = sc.eatWhile(isBase64Code);
  if (digest === '') throw new Error('malformed integrity token');
  let options: string | undefined;
  if (sc.eatChar('?')) {
    options = sc.eatWhile(isOptionVcharCode);
  }
  if (!sc.done) throw new Error('malformed integrity token');
  return options === undefined
    ? { token: sc.text(tokenStart), algorithm, digest }
    : { token: sc.text(tokenStart), algorithm, digest, options };
}

/**
 * Parse a whitespace-separated SRI metadata list (W3C SRI §3.3.1).
 *
 * Malformed tokens are skipped and recorded via `malformed: true` so valid
 * sibling tokens can still be evaluated.
 */
export function parseSriMetadata(integrity: string): ParsedSriMetadata {
  const tokens: SriMetadata[] = [];
  const supported: SriMetadata[] = [];
  const unsupported: SriMetadata[] = [];
  let malformed = false;
  for (const raw of integrity.trim().split(/\s+/)) {
    if (raw === '') continue;
    try {
      const parsed = parseSriToken(raw);
      tokens.push(parsed);
      if (isSupportedSriAlgorithm(parsed.algorithm)) supported.push(parsed);
      else unsupported.push(parsed);
    } catch {
      malformed = true;
    }
  }
  return { tokens, supported, unsupported, malformed };
}

/**
 * Select all supported metadata items tied at the strongest hash algorithm
 * priority (W3C SRI §3.3.2).
 *
 * Returns an empty array when no supported tokens are present.
 */
export function strongestSriMetadata(tokens: readonly SriMetadata[]): SriMetadata[] {
  let maxStrength = 0;
  let strongest: SriMetadata[] = [];
  for (const token of tokens) {
    if (!isSupportedSriAlgorithm(token.algorithm)) continue;
    const strength = SRI_STRENGTH[token.algorithm];
    if (strength > maxStrength) {
      maxStrength = strength;
      strongest = [token];
    } else if (strength === maxStrength) {
      strongest.push(token);
    }
  }
  return strongest;
}

/** Compute the standard base64 digest for `bytes` under a supported SRI algorithm. */
export function computeSriDigest(algorithm: SriAlgorithm, bytes: Uint8Array): string {
  return encodeBase64(openssl.digest(SRI_ALGORITHMS[algorithm], bytes));
}

/**
 * Verify `bytes` against an SRI metadata string according to W3C SRI §3.3.3.
 *
 * Computes the digest once for the strongest supported algorithm and compares
 * it against every strongest candidate token; any match yields `'match'`.
 */
export function verifySri(bytes: Uint8Array, integrity: string): SriVerifyResult {
  const parsed = parseSriMetadata(integrity);
  const strongest = strongestSriMetadata(parsed.supported);
  if (!openssl.cryptoAvailable) {
    return { outcome: 'unavailable', parsed, strongest };
  }
  if (strongest.length === 0) {
    return { outcome: 'no-supported', parsed, strongest };
  }
  const algorithm = strongest[0]!.algorithm as SriAlgorithm;
  const actualBytes = encodeUtf8(computeSriDigest(algorithm, bytes));
  for (const candidate of strongest) {
    if (timingSafeEqualBytes(actualBytes, encodeUtf8(candidate.digest))) {
      return { outcome: 'match', parsed, strongest };
    }
  }
  return { outcome: 'mismatch', parsed, strongest };
}

/**
 * Enforce W3C SRI integrity for Fetch responses (W3C SRI §3.3.3).
 *
 * Returns silently when `integrity` is empty, when libcrypto is unavailable,
 * when no supported algorithm tokens are present (per W3C SRI §3.3.3 step 2),
 * or when at least one strongest supported token matches `bytes`. Throws
 * `TypeError` when the strongest supported tokens do not match.
 */
export function assertFetchIntegrity(bytes: Uint8Array, integrity: string): void {
  if (!integrity || integrity.trim() === '') return;
  const result = verifySri(bytes, integrity);
  if (result.outcome === 'mismatch') {
    throw new TypeError(`integrity check failed: expected ${result.strongest[0]!.token}`);
  }
}
