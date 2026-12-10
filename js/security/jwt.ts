/**
 * fino:security/jwt - compact JWT/JWS and JWE helpers backed by JWK keys.
 *
 * Learn more:
 * - JSON Web Token: https://www.rfc-editor.org/rfc/rfc7519
 * - JSON Web Signature: https://www.rfc-editor.org/rfc/rfc7515
 * - JSON Web Encryption: https://www.rfc-editor.org/rfc/rfc7516
 *
 * This module signs and verifies compact JWTs with HMAC, RSA, RSASSA-PSS, and
 * ECDSA algorithms, and encrypts or decrypts compact JWE payloads with direct
 * symmetric keys or RSA-OAEP key wrapping. Key inputs may be single JWKs, arrays
 * of JWKs, or JWKS containers; verification and decryption select compatible
 * keys from token headers.
 *
 * The helpers validate common registered claims such as issuer, audience,
 * subject, expiration, not-before, token type, JWT ID, required claims, and
 * maximum token age when options request them. They do not fetch remote JWKS
 * documents or implement application authorization policy. JWE support is the
 * compact serialization with AES-GCM content encryption and `dir`,
 * `RSA-OAEP`, or `RSA-OAEP-256` key management; JSON serialization,
 * ECDH-ES, PBES2, CBC-HS, compression, and additional OAEP variants are
 * intentionally outside this release baseline.
 *
 * ```ts no_run
 * import { jwkFromSecret } from 'fino:security/jwk';
 * import { jwtSign, jwtVerify } from 'fino:security/jwt';
 *
 * const key = jwkFromSecret(sessionSecret, 'HS256', 'current');
 * const token = await jwtSign({ sub: 'user-123' }, key, {
 *   algorithm: 'HS256',
 *   expiresIn: 900,
 * });
 * const { payload } = await jwtVerify(token, key, { clockTolerance: 30 });
 * ```
 */
export {
  jwtSign,
  jwtVerify,
  type JwtAlgorithm,
  type JwtKeyInput,
  type JwtResult,
  type JwtSignOptions,
  type JwtVerifyOptions,
} from 'internal:security/jwt/jws';
export {
  jwtDecrypt,
  jwtEncrypt,
  type JweAlgorithm,
  type JweEncryption,
  type JwtEncryptOptions,
} from 'internal:security/jwt/jwe';
