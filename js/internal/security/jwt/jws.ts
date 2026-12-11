/**
 * internal:security/jwt/jws — compact JWS/JWT signing, verification, claim
 * validation, and shared JOSE header/JWK selection helpers.
 *
 * Re-exported publicly by `fino:security/jwt`.
 *
 * @internal
 */
import {
  base64urlDecode,
  base64urlEncode,
  base64urlJson,
  hashForAlg,
  parseBase64urlJson,
  toBytes,
} from 'internal:security/encoding';
import {
  Jwk,
  Jwks,
  type JsonWebKeyLike,
  type JsonWebKeySet,
  type JwkSelector,
} from 'fino:security/jwk';

/**
 * Supported compact JWS algorithms.
 *
 * `none` is intentionally unsupported. HMAC algorithms require `oct` keys, RSA
 * algorithms require RSA keys, and ECDSA algorithms require EC keys with a
 * compatible curve.
 */
export type JwtAlgorithm =
  | 'HS256'
  | 'HS384'
  | 'HS512'
  | 'RS256'
  | 'RS384'
  | 'RS512'
  | 'PS256'
  | 'PS384'
  | 'PS512'
  | 'ES256'
  | 'ES384'
  | 'ES512';

/**
 * Key input accepted by verification and decryption helpers.
 *
 * A single JWK is used directly. Arrays and JWKS containers are searched by
 * header `kid` and `alg`, returning the first matching key or throwing when no
 * key matches.
 */
export type JwtKeyInput = JsonWebKeyLike | JsonWebKeySet | JsonWebKeyLike[];

/**
 * Options for signing a compact JWT.
 *
 * The algorithm is required. `iat` is added by default, and `expiresIn` or
 * `notBefore` add relative `exp` and `nbf` claims based on the current Unix
 * time in seconds.
 */
export interface JwtSignOptions {
  /** JWS signing algorithm. `none` is rejected at runtime. */
  algorithm: JwtAlgorithm;
  /** Additional protected header fields merged after `{ typ: 'JWT', alg }`. */
  header?: Record<string, unknown>;
  /** Lifetime in seconds from signing time (`exp = now + expiresIn`). */
  expiresIn?: number;
  /** Delay in seconds before the JWT becomes valid (`nbf = now + notBefore`). */
  notBefore?: number;
  /** Issued-at claim value, or `false` to omit `iat`. */
  issuedAt?: number | false;
}

/**
 * Claim checks and clock controls used during JWT verification.
 *
 * All supplied checks must pass after signature verification. Failures throw
 * errors from `jwtVerify()` rather than returning `null`.
 */
export interface JwtVerifyOptions {
  /** Expected `aud` claim (string or list of acceptable audiences). */
  audience?: string | string[];
  /** Expected `iss` claim. */
  issuer?: string;
  /** Expected `sub` claim. */
  subject?: string;
  /** Allowed protected-header algorithms. */
  algorithms?: JwtAlgorithm[];
  /** Required payload claim names. */
  requiredClaims?: string[];
  /** Maximum age in seconds since the `iat` claim. */
  maxTokenAge?: number;
  /** Expected JOSE `typ` protected-header value. */
  typ?: string | string[];
  /** Expected `jti` claim. */
  jwtId?: string | string[];
  /** Clock tolerance in seconds for `exp` and `nbf` (default `0`). */
  clockTolerance?: number;
  /** Current Unix time in seconds for claim checks (defaults to wall clock). */
  now?: number;
}

/**
 * Decoded compact JWT or JWE result.
 *
 * Verification and decryption return the protected header and JSON payload as
 * plain records. Claim validation is performed only by `jwtVerify()`.
 */
export interface JwtResult {
  /** Decoded protected header. */
  header: Record<string, unknown>;
  /** Decoded JSON payload. */
  payload: Record<string, unknown>;
}

const SUPPORTED_JWS_ALGS = new Set<string>([
  'HS256',
  'HS384',
  'HS512',
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
]);

const NUMERIC_DATE_CLAIMS = new Set(['exp', 'nbf', 'iat']);

const _cryptoKeyCache = new WeakMap<Jwk, Map<string, Promise<CryptoKey>>>();

function cachedCryptoKey(jwk: Jwk, alg: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  let byAlg = _cryptoKeyCache.get(jwk);
  if (byAlg === undefined) {
    byAlg = new Map<string, Promise<CryptoKey>>();
    _cryptoKeyCache.set(jwk, byAlg);
  }
  const cacheKey = `${alg}\0${usage}`;
  const existing = byAlg.get(cacheKey);
  if (existing !== undefined) return existing;

  let effectiveKey: Jwk;
  if (usage === 'verify') {
    const pub = jwk.kty === 'oct' ? jwk : jwk.toPublic();
    effectiveKey = pub.alg === undefined ? Jwk.from({ ...pub, alg }) : pub;
  } else {
    effectiveKey = jwk.alg === alg ? jwk : Jwk.from({ ...jwk, alg });
  }
  const promise = effectiveKey.toCryptoKey([usage]);
  byAlg.set(cacheKey, promise);
  promise.catch(() => {
    if (byAlg!.get(cacheKey) === promise) byAlg!.delete(cacheKey);
  });
  return promise;
}

/** Reject any JOSE `crit` header (including empty `[]`, per RFC 7515 §4.1.11) since no critical extensions are supported. */
export function rejectUnsupportedCrit(header: Record<string, unknown>): void {
  if (header.crit === undefined) return;
  throw new Error('Unsupported JOSE crit header');
}

/** Resolve a single JWK from a single key, key array, or JWKS using header metadata. */
export function keyFor(
  input: JwtKeyInput,
  header: Record<string, unknown>,
  alg: string,
  purpose?: Pick<JwkSelector, 'use' | 'key_ops'>,
): Jwk {
  if (
    Array.isArray(input) ||
    input instanceof Jwks ||
    Array.isArray((input as JsonWebKeySet).keys)
  ) {
    const selected = Jwks.from(input as JsonWebKeySet | JsonWebKeyLike[]).select({
      ...(typeof header.kid === 'string' ? { kid: header.kid } : {}),
      alg,
      ...purpose,
    });
    if (!selected) throw new Error('No matching JWK found');
    return selected;
  }
  const jwk = Jwk.from(input as JsonWebKeyLike);
  if (purpose?.key_ops && jwk.key_ops !== undefined && !Array.isArray(jwk.key_ops)) {
    throw new Error('JWK has invalid key_ops');
  }
  if (!jwk.matches({ alg, ...purpose })) {
    throw new Error('JWK does not match required algorithm or key usage');
  }
  return jwk;
}

function signAlgorithm(alg: JwtAlgorithm): AlgorithmIdentifier | RsaPssParams | EcdsaParams {
  if (alg.startsWith('PS'))
    return {
      name: 'RSA-PSS',
      saltLength: Number(alg.slice(2)) / 8,
    };
  if (alg.startsWith('ES'))
    return {
      name: 'ECDSA',
      hash: hashForAlg(alg),
    };
  return { name: alg.startsWith('RS') ? 'RSASSA-PKCS1-v1_5' : 'HMAC' };
}

function ecBytes(alg: string): number {
  if (alg === 'ES384') return 48;
  if (alg === 'ES512') return 66;
  return 32;
}

function trimInteger(bytes: Uint8Array): Uint8Array {
  let start = 0;
  while (start < bytes.length - 1 && bytes[start] === 0) start++;
  return bytes.subarray(start);
}

function padInteger(bytes: Uint8Array, size: number): Uint8Array {
  const trimmed = trimInteger(bytes);
  if (trimmed.length > size) return trimmed.subarray(trimmed.length - size);
  const out = new Uint8Array(size);
  out.set(trimmed, size - trimmed.length);
  return out;
}

function derToJose(signature: Uint8Array, alg: string): Uint8Array {
  const size = ecBytes(alg);
  if (signature.length === size * 2) return signature;
  if (signature[0] !== 48) return signature;
  let offset = 2;
  if (signature[1]! & 128) offset = 2 + (signature[1]! & 127);
  if (signature[offset++] !== 2) throw new Error('Invalid ECDSA DER signature');
  const rLen = signature[offset++]!;
  const r = signature.subarray(offset, offset + rLen);
  offset += rLen;
  if (signature[offset++] !== 2) throw new Error('Invalid ECDSA DER signature');
  const sLen = signature[offset++]!;
  const s = signature.subarray(offset, offset + sLen);
  const out = new Uint8Array(size * 2);
  out.set(padInteger(r, size), 0);
  out.set(padInteger(s, size), size);
  return out;
}

function optionList(value: string | string[] | undefined): string[] | null {
  if (value === undefined) return null;
  return Array.isArray(value) ? value : [value];
}

function validateJwtHeader(
  header: Record<string, unknown>,
  alg: string,
  options: JwtVerifyOptions,
): void {
  if (options.algorithms !== undefined && !options.algorithms.includes(alg as JwtAlgorithm)) {
    throw new Error('JWT algorithm not allowed');
  }
  const typ = optionList(options.typ);
  if (typ !== null && !typ.includes(String(header.typ ?? ''))) {
    throw new Error('JWT typ mismatch');
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function validateClaims(payload: Record<string, unknown>, options: JwtVerifyOptions): void {
  const now = options.now ?? Math.floor(Date.now() / 1e3);
  const tolerance = options.clockTolerance ?? 0;
  if (payload.exp !== undefined) {
    if (!isFiniteNumber(payload.exp)) throw new Error('Invalid JWT exp claim');
    if (now > payload.exp + tolerance) throw new Error('JWT expired');
  }
  if (payload.nbf !== undefined) {
    if (!isFiniteNumber(payload.nbf)) throw new Error('Invalid JWT nbf claim');
    if (now + tolerance < payload.nbf) throw new Error('JWT not active');
  }
  if (payload.iat !== undefined && !isFiniteNumber(payload.iat)) {
    throw new Error('Invalid JWT iat claim');
  }
  if (options.issuer !== undefined && payload.iss !== options.issuer)
    throw new Error('JWT issuer mismatch');
  if (options.subject !== undefined && payload.sub !== options.subject)
    throw new Error('JWT subject mismatch');
  for (const claim of options.requiredClaims ?? []) {
    if (payload[claim] === undefined) throw new Error(`JWT required claim missing: ${claim}`);
    if (NUMERIC_DATE_CLAIMS.has(claim) && !isFiniteNumber(payload[claim])) {
      throw new Error(`Invalid JWT ${claim} claim`);
    }
  }
  const jwtIds = optionList(options.jwtId);
  if (jwtIds !== null && !jwtIds.includes(String(payload.jti ?? '')))
    throw new Error('JWT jti mismatch');
  if (options.maxTokenAge !== undefined) {
    if (!isFiniteNumber(payload.iat)) throw new Error('JWT iat required for maxTokenAge');
    if (now > payload.iat + options.maxTokenAge + tolerance) throw new Error('JWT too old');
  }
  if (options.audience !== undefined) {
    const expected = Array.isArray(options.audience) ? options.audience : [options.audience];
    const actual = Array.isArray(payload.aud)
      ? payload.aud.map(String)
      : typeof payload.aud === 'string'
        ? [payload.aud]
        : [];
    if (!expected.some((audience) => actual.includes(audience)))
      throw new Error('JWT audience mismatch');
  }
}

/**
 * Sign a compact JWS/JWT.
 *
 * Adds `iat` by default and optional relative `exp` and `nbf` claims. The
 * returned string is `header.payload.signature`. Key import, unsupported
 * algorithms, and crypto signing failures reject the promise.
 */
export async function jwtSign(
  payload: Record<string, unknown>,
  key: JsonWebKeyLike,
  options: JwtSignOptions,
): Promise<string> {
  const alg = options.algorithm;
  if ((alg as string) === 'none') throw new Error('JWT alg "none" is not supported');
  const now = Math.floor(Date.now() / 1e3);
  const body: Record<string, unknown> = {
    ...payload,
    ...(options.issuedAt === false ? {} : { iat: options.issuedAt ?? now }),
    ...(options.expiresIn !== undefined ? { exp: now + options.expiresIn } : {}),
    ...(options.notBefore !== undefined ? { nbf: now + options.notBefore } : {}),
  };
  const header = {
    typ: 'JWT',
    alg,
    ...options.header,
  };
  const signingInput = `${base64urlJson(header)}.${base64urlJson(body)}`;
  const cryptoKey = await (key instanceof Jwk
    ? cachedCryptoKey(key, alg, 'sign')
    : Jwk.from({
        ...key,
        alg,
      }).toCryptoKey(['sign']));
  let signature: Uint8Array = new Uint8Array(
    (await crypto.subtle.sign(
      signAlgorithm(alg),
      cryptoKey,
      toBytes(signingInput) as BufferSource,
    )) as ArrayBuffer,
  );
  if (alg.startsWith('ES')) signature = derToJose(signature, alg);
  return `${signingInput}.${base64urlEncode(signature)}`;
}

/**
 * Verify a compact JWS/JWT and return decoded header and payload.
 *
 * Throws for malformed compact tokens, unsupported algorithms, missing matching
 * keys, failed signatures, and failed claim checks. The helper selects keys
 * from JWKS input using protected header `kid` and `alg`.
 */
export async function jwtVerify(
  token: string,
  keys: JwtKeyInput,
  options: JwtVerifyOptions = {},
): Promise<JwtResult> {
  const parts = token.split('.');
  if (parts.length !== 3) throw new Error('Invalid compact JWT');
  const header = parseBase64urlJson(parts[0]!);
  const payload = parseBase64urlJson(parts[1]!);
  rejectUnsupportedCrit(header);
  const alg = typeof header.alg === 'string' ? header.alg : '';
  if (!SUPPORTED_JWS_ALGS.has(alg)) throw new Error('Unsupported JWT algorithm');
  validateJwtHeader(header, alg, options);
  const selectedKey = keyFor(keys, header, alg, {
    use: 'sig',
    key_ops: ['verify'],
  });
  const cryptoKey = await cachedCryptoKey(selectedKey, alg, 'verify');
  const signature = base64urlDecode(parts[2]!);
  const ok = await crypto.subtle.verify(
    signAlgorithm(alg as JwtAlgorithm),
    cryptoKey,
    signature as BufferSource,
    toBytes(`${parts[0]}.${parts[1]}`) as BufferSource,
  );
  if (!ok) throw new Error('JWT signature verification failed');
  validateClaims(payload, options);
  return {
    header,
    payload,
  };
}
