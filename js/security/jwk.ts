/**
 * fino:security/jwk - JSON Web Key generation, import, export, and selection.
 *
 * JSON Web Key specification: https://www.rfc-editor.org/rfc/rfc7517
 * JWK Thumbprint specification: https://www.rfc-editor.org/rfc/rfc7638
 *
 * Use this module when JOSE helpers need keys in JWK or JWKS form. `Jwk` and
 * `Jwks` provide the primary object-oriented interface for generating
 * symmetric, RSA, and EC keys, importing JWKs into WebCrypto keys, stripping
 * private material, computing RFC 7638 thumbprints, and selecting keys from a
 * key set by `kid`, `alg`, `kty`, `use`, and `key_ops`. Both classes remain
 * structurally compatible with plain `JsonWebKeyLike` and `JsonWebKeySet`
 * records, and the standalone functions (`generateJwk`, `importJwk`,
 * `exportPublicJwk`, `jwkThumbprint`, `selectJwk`, `jwkFromSecret`) delegate
 * to them for backwards compatibility.
 *
 * Private JWK fields and symmetric `k` values are secret material. Keep them
 * out of logs and client responses. For public discovery endpoints, export or
 * publish only public JWK fields via `jwk.toPublic()` or `exportPublicJwk()`.
 *
 * ```ts no_run
 * import { Jwk, Jwks } from 'fino:security/jwk';
 *
 * const privateKey = await Jwk.generate({ kty: 'RSA', alg: 'RS256', kid: 'signing-1' });
 * const publicKey = privateKey.toPublic();
 * const thumbprint = publicKey.thumbprint();
 * const jwks = Jwks.from([publicKey]);
 * const selected = jwks.select({ kid: 'signing-1', alg: 'RS256' });
 * ```
 */
import {
  base64urlDecode,
  base64urlEncode,
  hashForAlg,
  sha256Base64url,
  toBytes,
} from '../internal/security/encoding.ts';
import { randomBytes } from './random.ts';
/**
 * JSON Web Key object accepted by the security helpers.
 *
 * The map follows the JOSE JWK shape and may contain public, private, or
 * symmetric key material depending on `kty`. Callers are responsible for
 * keeping private fields such as `d` and symmetric `k` values secret.
 *
 * ```ts no_run
 * import type { JsonWebKeyLike } from 'fino:security/jwk';
 *
 * const key: JsonWebKeyLike = { kty: 'oct', k: 'base64url-secret', alg: 'HS256' };
 * ```
 */
export type JsonWebKeyLike = Record<string, unknown>;
/**
 * JSON Web Key Set container.
 *
 * The `keys` array is searched in order by `selectJwk()` and JWT/JWE helpers.
 * Use `kid` values when multiple keys can validate the same algorithm.
 *
 * ```ts no_run
 * import type { JsonWebKeySet } from 'fino:security/jwk';
 *
 * const jwks: JsonWebKeySet = { keys: [{ kty: 'oct', k: 'base64url-secret', kid: 'current' }] };
 * ```
 */
export interface JsonWebKeySet {
  /**
   * Keys included in the set.
   *
   * Selection returns the first matching key. Empty arrays are valid but cannot
   * satisfy a selector.
   *
   * ```ts no_run
   * import type { JsonWebKeySet } from 'fino:security/jwk';
   *
   * const jwks: JsonWebKeySet = { keys: [] };
   * ```
   */
  keys: JsonWebKeyLike[];
}
/**
 * Options for generating symmetric, RSA, or EC JSON Web Keys.
 *
 * Defaults depend on `kty`: `oct` uses a 256-bit HMAC key, `RSA` uses a
 * 2048-bit modulus, and `EC` uses `P-256`. Generated keys are extractable so
 * they can be returned as JWK objects; protect private or symmetric output.
 *
 * ```ts no_run
 * import type { GenerateJwkOptions } from 'fino:security/jwk';
 *
 * const options: GenerateJwkOptions = { kty: 'RSA', alg: 'RS256', kid: 'signing-1' };
 * ```
 */
export interface GenerateJwkOptions {
  /**
   * Key type to generate.
   *
   * Use `oct` for shared secrets, `RSA` for RSA signatures or RSA-OAEP, and
   * `EC` for ECDSA. Unsupported values are rejected by the type and runtime
   * algorithm selection.
   *
   * ```ts no_run
   * import type { GenerateJwkOptions } from 'fino:security/jwk';
   *
   * const options: GenerateJwkOptions = { kty: 'oct' };
   * ```
   */
  kty: 'oct' | 'RSA' | 'EC';
  /**
   * Optional JOSE algorithm identifier.
   *
   * The algorithm influences hash selection and generated key usages. If
   * omitted, helpers choose defaults such as SHA-256 based on key type.
   *
   * ```ts no_run
   * import type { GenerateJwkOptions } from 'fino:security/jwk';
   *
   * const options: GenerateJwkOptions = { kty: 'EC', alg: 'ES256' };
   * ```
   */
  alg?: string;
  /**
   * Optional key identifier copied into the generated JWK.
   *
   * Use stable `kid` values for rotation and JWKS selection.
   *
   * ```ts no_run
   * import type { GenerateJwkOptions } from 'fino:security/jwk';
   *
   * const options: GenerateJwkOptions = { kty: 'RSA', kid: '2026-06' };
   * ```
   */
  kid?: string;
  /**
   * Optional JWK `use` value.
   *
   * Common values include `sig` and `enc`. The helper copies it without
   * validation.
   *
   * ```ts no_run
   * import type { GenerateJwkOptions } from 'fino:security/jwk';
   *
   * const options: GenerateJwkOptions = { kty: 'RSA', use: 'sig' };
   * ```
   */
  use?: string;
  /**
   * Optional JWK `key_ops` list.
   *
   * The list is copied into the returned JWK. WebCrypto generation usages are
   * still inferred from `kty` and `alg`.
   *
   * ```ts no_run
   * import type { GenerateJwkOptions } from 'fino:security/jwk';
   *
   * const options: GenerateJwkOptions = { kty: 'oct', key_ops: ['sign', 'verify'] };
   * ```
   */
  key_ops?: string[];
  /**
   * Symmetric key length in bits for `oct` keys.
   *
   * Defaults to `256`. The value is divided by 8 to generate random key bytes.
   *
   * ```ts no_run
   * import type { GenerateJwkOptions } from 'fino:security/jwk';
   *
   * const options: GenerateJwkOptions = { kty: 'oct', length: 512 };
   * ```
   */
  length?: number;
  /**
   * Named curve for `EC` keys.
   *
   * Defaults to `P-256`. It is ignored for non-EC key generation.
   *
   * ```ts no_run
   * import type { GenerateJwkOptions } from 'fino:security/jwk';
   *
   * const options: GenerateJwkOptions = { kty: 'EC', namedCurve: 'P-384' };
   * ```
   */
  namedCurve?: 'P-256' | 'P-384' | 'P-521';
  /**
   * RSA modulus length in bits.
   *
   * Defaults to `2048`. Larger values increase signing and decryption cost.
   *
   * ```ts no_run
   * import type { GenerateJwkOptions } from 'fino:security/jwk';
   *
   * const options: GenerateJwkOptions = { kty: 'RSA', modulusLength: 3072 };
   * ```
   */
  modulusLength?: number;
}
/**
 * Criteria used to select a key from a JWKS or key array.
 *
 * All supplied fields must match. Missing fields on a candidate are permissive
 * for `alg`, `use`, and `key_ops`, so include `kid` when exact key selection is
 * important.
 *
 * ```ts no_run
 * import type { JwkSelector } from 'fino:security/jwk';
 *
 * const selector: JwkSelector = { kid: 'current', alg: 'RS256' };
 * ```
 */
export interface JwkSelector {
  /**
   * Required key identifier.
   *
   * When supplied, candidate keys must have the same `kid`.
   *
   * ```ts no_run
   * import type { JwkSelector } from 'fino:security/jwk';
   *
   * const selector: JwkSelector = { kid: 'current' };
   * ```
   */
  kid?: string;
  /**
   * Required algorithm when the candidate declares `alg`.
   *
   * Keys without an `alg` field are allowed to match, which supports generic
   * keys in a JWKS.
   *
   * ```ts no_run
   * import type { JwkSelector } from 'fino:security/jwk';
   *
   * const selector: JwkSelector = { alg: 'HS256' };
   * ```
   */
  alg?: string;
  /**
   * Required JWK key type.
   *
   * Use it to distinguish symmetric, RSA, and EC keys in mixed sets.
   *
   * ```ts no_run
   * import type { JwkSelector } from 'fino:security/jwk';
   *
   * const selector: JwkSelector = { kty: 'RSA' };
   * ```
   */
  kty?: string;
  /**
   * Required JWK `use` value when the candidate declares `use`.
   *
   * Keys without `use` are allowed to match.
   *
   * ```ts no_run
   * import type { JwkSelector } from 'fino:security/jwk';
   *
   * const selector: JwkSelector = { use: 'sig' };
   * ```
   */
  use?: string;
  /**
   * Required key operations when the candidate declares `key_ops`.
   *
   * Every requested operation must be present in the candidate list. Keys
   * without `key_ops` are allowed to match.
   *
   * ```ts no_run
   * import type { JwkSelector } from 'fino:security/jwk';
   *
   * const selector: JwkSelector = { key_ops: ['verify'] };
   * ```
   */
  key_ops?: string[];
}
const PRIVATE_JWK_FIELDS = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'] as const;

function algorithmForJwk(
  jwk: JsonWebKeyLike,
  usages: string[],
):
  | AlgorithmIdentifier
  | RsaHashedImportParams
  | EcKeyImportParams
  | HmacImportParams
  | AesKeyAlgorithm {
  const alg = typeof jwk.alg === 'string' ? jwk.alg : undefined;
  if (jwk.kty === 'oct') {
    if (
      alg === 'dir' ||
      alg?.startsWith('A') ||
      usages.some(
        (usage) =>
          usage === 'encrypt' ||
          usage === 'decrypt' ||
          usage === 'wrapKey' ||
          usage === 'unwrapKey',
      )
    ) {
      return {
        name: 'AES-GCM',
        length: base64urlDecode(String(jwk.k ?? '')).byteLength * 8,
      };
    }
    return {
      name: 'HMAC',
      hash: hashForAlg(alg),
    };
  }
  if (jwk.kty === 'RSA') {
    if (alg?.startsWith('PS'))
      return {
        name: 'RSA-PSS',
        hash: hashForAlg(alg),
      };
    if (alg?.startsWith('RSA-OAEP'))
      return {
        name: 'RSA-OAEP',
        hash: alg === 'RSA-OAEP' ? 'SHA-1' : hashForAlg(alg),
      };
    return {
      name: 'RSASSA-PKCS1-v1_5',
      hash: hashForAlg(alg),
    };
  }
  if (jwk.kty === 'EC')
    return {
      name: 'ECDSA',
      namedCurve: String(jwk.crv ?? 'P-256'),
    };
  throw new Error(`Unsupported JWK kty: ${String(jwk.kty)}`);
}
function generationAlgorithm(
  options: GenerateJwkOptions,
): AlgorithmIdentifier | RsaHashedKeyGenParams | EcKeyGenParams | HmacKeyGenParams {
  if (options.kty === 'oct')
    return {
      name: 'HMAC',
      hash: hashForAlg(options.alg),
      length: options.length ?? 256,
    };
  if (options.kty === 'RSA') {
    const alg = options.alg?.startsWith('PS')
      ? 'RSA-PSS'
      : options.alg?.startsWith('RSA-OAEP')
        ? 'RSA-OAEP'
        : 'RSASSA-PKCS1-v1_5';
    return {
      name: alg,
      hash: options.alg === 'RSA-OAEP' ? 'SHA-1' : hashForAlg(options.alg),
      modulusLength: options.modulusLength ?? 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
    };
  }
  return {
    name: 'ECDSA',
    namedCurve: options.namedCurve ?? 'P-256',
  };
}
function defaultUsages(options: GenerateJwkOptions): KeyUsage[] {
  if (options.kty === 'oct' && (options.alg === 'dir' || options.alg?.startsWith('A')))
    return ['encrypt', 'decrypt'];
  if (options.alg?.startsWith('RSA-OAEP')) return ['encrypt', 'decrypt'];
  return ['sign', 'verify'];
}
/**
 * JSON Web Key wrapper with generation, import, public export, thumbprint,
 * and selector matching methods.
 *
 * Every own JWK field from the wrapped object is copied onto the instance, so
 * a `Jwk` is structurally compatible with `JsonWebKeyLike` and spreads or
 * serializes as a standard JWK object. Keep instances containing private fields
 * (`d`, `p`, `q`, `dp`, `dq`, `qi`, `oth`) or symmetric `k` material out of
 * logs and public responses; use `toPublic()` before publishing keys.
 *
 * ```ts no_run
 * import { Jwk } from 'fino:security/jwk';
 *
 * const key = await Jwk.generate({ kty: 'RSA', alg: 'RS256', kid: 'signing-1' });
 * const pub = key.toPublic();
 * const thumbprint = pub.thumbprint();
 * const cryptoKey = await pub.toCryptoKey(['verify']);
 * ```
 */
export class Jwk {
  [key: string]: unknown;
  /**
   * Construct a `Jwk` from a raw JWK record.
   *
   * Copies all own enumerable JWK fields onto the instance while ignoring
   * prototype-polluting keys (`__proto__`, `constructor`, `prototype`). Throws
   * `TypeError` if `raw` is not a non-null object.
   *
   * ```ts no_run
   * import { Jwk } from 'fino:security/jwk';
   *
   * const jwk = new Jwk({ kty: 'oct', k: 'c2VjcmV0', alg: 'HS256', kid: 'k1' });
   * ```
   */
  constructor(raw: JsonWebKeyLike) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new TypeError('JWK must be a non-null object');
    }
    for (const [key, value] of Object.entries(raw)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      this[key] = value;
    }
  }
  /**
   * Wrap a raw JWK object as a `Jwk`, returning existing `Jwk` instances as-is.
   *
   * Throws `TypeError` when `raw` is not a non-null object.
   *
   * ```ts no_run
   * import { Jwk } from 'fino:security/jwk';
   *
   * const jwk = Jwk.from({ kty: 'oct', k: 'c2VjcmV0', alg: 'HS256' });
   * ```
   */
  static from(raw: JsonWebKeyLike | Jwk): Jwk {
    return raw instanceof Jwk ? raw : new Jwk(raw);
  }
  /**
   * Generate an extractable JSON Web Key using the runtime crypto backend.
   *
   * For `oct` keys, random key bytes are generated directly as a symmetric
   * `Jwk`. For `RSA` and `EC` keys, a WebCrypto key pair is generated and its
   * private key JWK (including private fields) is exported. Unsupported key
   * options or crypto backend failures reject the promise.
   *
   * ```ts no_run
   * import { Jwk } from 'fino:security/jwk';
   *
   * const key = await Jwk.generate({ kty: 'RSA', alg: 'RS256', kid: 'signing-1' });
   * ```
   */
  static async generate(options: GenerateJwkOptions): Promise<Jwk> {
    if (options.kty === 'oct') {
      const keyBytes = randomBytes((options.length ?? 256) / 8);
      return new Jwk({
        kty: 'oct',
        k: base64urlEncode(keyBytes),
        ...(options.alg ? { alg: options.alg } : {}),
        ...(options.kid ? { kid: options.kid } : {}),
        ...(options.use ? { use: options.use } : {}),
        ...(options.key_ops ? { key_ops: options.key_ops } : {}),
      });
    }
    const generated = await crypto.subtle.generateKey(
      generationAlgorithm(options),
      true,
      defaultUsages(options),
    );
    const privateKey = (generated as CryptoKeyPair).privateKey ?? (generated as CryptoKey);
    const jwk = await crypto.subtle.exportKey('jwk', privateKey);
    return new Jwk({
      ...(jwk as JsonWebKeyLike),
      ...(options.alg ? { alg: options.alg } : {}),
      ...(options.kid ? { kid: options.kid } : {}),
      ...(options.use ? { use: options.use } : {}),
      ...(options.key_ops ? { key_ops: options.key_ops } : {}),
    });
  }
  /**
   * Build an `oct` `Jwk` from a shared secret for HMAC or direct encryption use.
   *
   * String secrets are encoded as UTF-8 before base64url storage. The default
   * algorithm is `HS256`; pass `dir`, `A128GCM`, or `A256GCM` for direct
   * JWE/AES use when the secret length matches that algorithm's requirements.
   *
   * ```ts no_run
   * import { Jwk } from 'fino:security/jwk';
   *
   * const key = Jwk.fromSecret('shared-secret', 'HS256', 'signing-1');
   * ```
   */
  static fromSecret(secret: string | Uint8Array, alg = 'HS256', kid?: string): Jwk {
    return new Jwk({
      kty: 'oct',
      k: base64urlEncode(typeof secret === 'string' ? toBytes(secret) : secret),
      alg,
      ...(kid ? { kid } : {}),
    });
  }
  /**
   * Import this JWK as a WebCrypto `CryptoKey` for the requested usages.
   *
   * The WebCrypto algorithm is inferred from `kty`, `alg`, and requested
   * `usages`. The returned key is extractable. Unsupported key types, malformed
   * JWK fields, or incompatible usages reject the promise.
   *
   * ```ts no_run
   * import { Jwk } from 'fino:security/jwk';
   *
   * const jwk = await Jwk.generate({ kty: 'oct', alg: 'HS256' });
   * const key = await jwk.toCryptoKey(['sign', 'verify']);
   * ```
   */
  async toCryptoKey(usages: string[] = []): Promise<CryptoKey> {
    const raw = this.toJSON();
    return crypto.subtle.importKey(
      'jwk',
      raw,
      algorithmForJwk(raw, usages),
      true,
      usages as KeyUsage[],
    );
  }
  /**
   * Return a new `Jwk` with private RSA/EC fields and symmetric `k` material removed.
   *
   * Calling this on a symmetric `oct` key strips `k`, leaving metadata without
   * usable secret bytes. The original `Jwk` is not mutated.
   *
   * ```ts no_run
   * import { Jwk } from 'fino:security/jwk';
   *
   * const privateJwk = await Jwk.generate({ kty: 'RSA', alg: 'RS256' });
   * const publicJwk = privateJwk.toPublic();
   * ```
   */
  toPublic(): Jwk {
    const out = this.toJSON();
    for (const field of PRIVATE_JWK_FIELDS) delete out[field];
    if (out.kty !== 'oct' && Array.isArray(out.key_ops)) {
      const publicOps: string[] = [];
      for (const op of out.key_ops) {
        const mapped =
          op === 'sign'
            ? 'verify'
            : op === 'decrypt'
              ? 'encrypt'
              : op === 'unwrapKey'
                ? 'wrapKey'
                : op === 'deriveKey' || op === 'deriveBits'
                  ? null
                  : op;
        if (mapped !== null && !publicOps.includes(mapped)) {
          publicOps.push(mapped);
        }
      }
      out.key_ops = publicOps;
    }
    return new Jwk(out);
  }
  /**
   * Compute the RFC 7638 SHA-256 thumbprint for this JWK.
   *
   * Canonicalizes only the required public members for supported key types:
   * RSA uses `e`, `kty`, and `n`; EC uses `crv`, `kty`, `x`, and `y`; and
   * `oct` uses `k` and `kty`. Private fields and metadata such as `kid`, `use`,
   * `key_ops`, and `alg` are ignored. Throws when `kty` is unsupported or any
   * required member is missing.
   *
   * ```ts no_run
   * import { Jwk } from 'fino:security/jwk';
   *
   * const jwk = await Jwk.generate({ kty: 'oct' });
   * const thumbprint = jwk.thumbprint();
   * ```
   */
  thumbprint(): string {
    const kty = String(this.kty ?? '');
    const fields =
      kty === 'RSA'
        ? ['e', 'kty', 'n']
        : kty === 'EC'
          ? ['crv', 'kty', 'x', 'y']
          : kty === 'oct'
            ? ['k', 'kty']
            : null;
    if (fields === null)
      throw new Error(`Unsupported JWK kty for thumbprint: ${kty || '<missing>'}`);
    const canonical: Record<string, unknown> = {};
    for (const field of fields) {
      if (this[field] === undefined)
        throw new Error(`JWK thumbprint missing required member: ${field}`);
      canonical[field] = this[field];
    }
    return sha256Base64url(JSON.stringify(canonical));
  }
  /**
   * Test whether this JWK satisfies every criterion supplied in `selector`.
   *
   * Missing `alg`, `use`, or `key_ops` fields on the JWK are treated as
   * permissive so generic keys can match. When checking `key_ops`, requesting
   * `'verify'` also matches asymmetric (`kty !== 'oct'`) keys declaring
   * `'sign'`, because private WebCrypto exports omit `'verify'` even though
   * their public half verifies signatures.
   *
   * ```ts no_run
   * import { Jwk } from 'fino:security/jwk';
   *
   * const jwk = Jwk.fromSecret('secret', 'HS256', 'current');
   * jwk.matches({ kid: 'current', alg: 'HS256' }); // true
   * ```
   */
  matches(selector: JwkSelector): boolean {
    if (selector.kid !== undefined && this.kid !== selector.kid) return false;
    if (selector.alg !== undefined && this.alg !== undefined && this.alg !== selector.alg)
      return false;
    if (selector.kty !== undefined && this.kty !== selector.kty) return false;
    if (selector.use !== undefined && this.use !== undefined && this.use !== selector.use)
      return false;
    if (selector.key_ops && Array.isArray(this.key_ops)) {
      for (const op of selector.key_ops) {
        if ((this.key_ops as unknown[]).includes(op)) continue;
        if (op === 'verify' && this.kty !== 'oct' && (this.key_ops as unknown[]).includes('sign'))
          continue;
        return false;
      }
    }
    return true;
  }
  /**
   * Return a plain `JsonWebKeyLike` copy of this key's own JWK fields.
   *
   * Used automatically by `JSON.stringify()`. Modifying the returned object
   * does not mutate this `Jwk` instance.
   *
   * ```ts no_run
   * import { Jwk } from 'fino:security/jwk';
   *
   * const plain = Jwk.fromSecret('secret', 'HS256', 'k1').toJSON();
   * ```
   */
  toJSON(): JsonWebKeyLike {
    return { ...this };
  }
}
/**
 * JSON Web Key Set container with ordered key selection.
 *
 * `Jwks` implements `JsonWebKeySet` directly via its `keys` array of `Jwk`
 * instances, so it can be passed anywhere a `JsonWebKeySet` is accepted and
 * serializes to `{ keys: [...] }` via `toJSON()`.
 *
 * ```ts no_run
 * import { Jwk, Jwks } from 'fino:security/jwk';
 *
 * const key = Jwk.fromSecret('secret', 'HS256', 'current');
 * const jwks = Jwks.from({ keys: [key] });
 * const matched = jwks.select({ kid: 'current', alg: 'HS256' });
 * ```
 */
export class Jwks implements JsonWebKeySet {
  /**
   * Wrapped `Jwk` entries in the key set, in selection priority order.
   *
   * Selection searches this array from index `0` and returns the first key
   * whose `matches()` predicate returns `true`.
   *
   * ```ts no_run
   * import { Jwks } from 'fino:security/jwk';
   *
   * const jwks = new Jwks([{ kty: 'oct', k: 'c2VjcmV0', kid: 'k1' }]);
   * jwks.keys.length; // 1
   * ```
   */
  keys: Jwk[];
  /**
   * Create a `Jwks` from an iterable of raw JWKs or `Jwk` instances.
   *
   * Each entry is normalized through `Jwk.from()`. Defaults to an empty key
   * set.
   *
   * ```ts no_run
   * import { Jwks } from 'fino:security/jwk';
   *
   * const jwks = new Jwks([{ kty: 'oct', k: 'c2VjcmV0', kid: 'current' }]);
   * ```
   */
  constructor(keys: Iterable<JsonWebKeyLike | Jwk> = []) {
    this.keys = Array.from(keys, (key) => Jwk.from(key));
  }
  /**
   * Normalize a `Jwks`, `JsonWebKeySet`, or array of JWKs into a `Jwks`.
   *
   * Existing `Jwks` instances are returned as-is. Throws `TypeError` when
   * `raw` is neither an array nor an object with a `keys` array.
   *
   * ```ts no_run
   * import { Jwks } from 'fino:security/jwk';
   *
   * const jwks = Jwks.from({ keys: [{ kty: 'oct', k: 'c2VjcmV0', kid: 'k1' }] });
   * ```
   */
  static from(raw: JsonWebKeySet | readonly (JsonWebKeyLike | Jwk)[] | Jwks): Jwks {
    if (raw instanceof Jwks) return raw;
    if (Array.isArray(raw)) return new Jwks(raw);
    if (raw !== null && typeof raw === 'object' && Array.isArray((raw as JsonWebKeySet).keys)) {
      return new Jwks((raw as JsonWebKeySet).keys);
    }
    throw new TypeError('JWKS must be a key array or an object with a keys array');
  }
  /**
   * Select the first `Jwk` in the set that satisfies `selector`, or `undefined`.
   *
   * Delegates per-key matching to `Jwk.prototype.matches()`. Search order
   * follows `keys`, so place preferred keys first during key rotation.
   *
   * ```ts no_run
   * import { Jwks } from 'fino:security/jwk';
   *
   * const jwks = Jwks.from([{ kty: 'oct', k: 'c2VjcmV0', kid: 'current' }]);
   * const key = jwks.select({ kid: 'current' });
   * ```
   */
  select(selector: JwkSelector): Jwk | undefined {
    return this.keys.find((key) => key.matches(selector));
  }
  /**
   * Return a plain `JsonWebKeySet` representation `{ keys: [...] }`.
   *
   * Used automatically by `JSON.stringify()`.
   *
   * ```ts no_run
   * import { Jwks } from 'fino:security/jwk';
   *
   * const plain = Jwks.from([{ kty: 'oct', k: 'c2VjcmV0' }]).toJSON();
   * ```
   */
  toJSON(): JsonWebKeySet {
    return { keys: this.keys.map((key) => key.toJSON()) };
  }
}
/**
 * Generate an extractable JSON Web Key using the runtime crypto backend.
 *
 * Delegates to `Jwk.generate()`. For `oct` keys the helper returns random key
 * bytes directly as a symmetric `Jwk`. For RSA and EC keys it generates a
 * WebCrypto key pair and exports the private key JWK, including private fields.
 * Unsupported key options or crypto backend failures reject the promise.
 *
 * ```ts no_run
 * import { generateJwk } from 'fino:security/jwk';
 *
 * const key = await generateJwk({ kty: 'RSA', alg: 'RS256', kid: 'signing-1' });
 * ```
 */
export async function generateJwk(options: GenerateJwkOptions): Promise<Jwk> {
  return Jwk.generate(options);
}
/**
 * Import a JWK as a WebCrypto `CryptoKey` for the requested usages.
 *
 * Delegates to `Jwk.from(jwk).toCryptoKey(usages)`. The algorithm is inferred
 * from `kty`, `alg`, and requested usages. The returned key is extractable.
 * Unsupported key types, malformed JWK fields, or incompatible usages reject
 * the promise.
 *
 * ```ts no_run
 * import { generateJwk, importJwk } from 'fino:security/jwk';
 *
 * const jwk = await generateJwk({ kty: 'oct', alg: 'HS256' });
 * const key = await importJwk(jwk, ['sign']);
 * ```
 */
export async function importJwk(jwk: JsonWebKeyLike, usages: string[] = []): Promise<CryptoKey> {
  return Jwk.from(jwk).toCryptoKey(usages);
}
/**
 * Export a public JWK from a JWK or `CryptoKey`.
 *
 * Private RSA/EC fields and symmetric `k` material are removed via
 * `Jwk.prototype.toPublic()`. Passing a symmetric JWK therefore returns
 * metadata without usable key bytes. Crypto export failures reject the promise.
 *
 * ```ts no_run
 * import { exportPublicJwk, generateJwk } from 'fino:security/jwk';
 *
 * const privateJwk = await generateJwk({ kty: 'RSA', alg: 'RS256' });
 * const publicJwk = await exportPublicJwk(privateJwk);
 * ```
 */
export async function exportPublicJwk(key: JsonWebKeyLike | CryptoKey): Promise<Jwk> {
  const raw =
    key instanceof CryptoKey
      ? ((await crypto.subtle.exportKey('jwk', key)) as JsonWebKeyLike)
      : key;
  return Jwk.from(raw).toPublic();
}
/**
 * Compute an RFC 7638 SHA-256 thumbprint for a JWK-like object.
 *
 * Delegates to `Jwk.from(jwk).thumbprint()`. Canonicalizes only the required
 * public members for supported key types: RSA uses `e`, `kty`, and `n`; EC
 * uses `crv`, `kty`, `x`, and `y`; and `oct` uses `k` and `kty`. Missing
 * required members or unsupported `kty` values reject the promise.
 *
 * ```ts no_run
 * import { generateJwk, jwkThumbprint } from 'fino:security/jwk';
 *
 * const jwk = await generateJwk({ kty: 'oct' });
 * const thumbprint = await jwkThumbprint(jwk);
 * ```
 */
export async function jwkThumbprint(jwk: JsonWebKeyLike): Promise<string> {
  return Jwk.from(jwk).thumbprint();
}
/**
 * Select the first matching key from a JWKS or key array.
 *
 * Delegates to `Jwks.from(jwks).select(selector)`. Returns `undefined` when no
 * candidate satisfies the selector. The search is order-preserving, so put the
 * preferred or current key first when several keys could match.
 *
 * ```ts no_run
 * import { selectJwk } from 'fino:security/jwk';
 *
 * const key = selectJwk({ keys: [{ kid: 'current', kty: 'oct' }] }, { kid: 'current' });
 * ```
 */
export function selectJwk(
  jwks: JsonWebKeySet | JsonWebKeyLike[],
  selector: JwkSelector,
): Jwk | undefined {
  return Jwks.from(jwks).select(selector);
}
/**
 * Build an `oct` JWK from a shared secret for HMAC or direct encryption use.
 *
 * Delegates to `Jwk.fromSecret()`. String secrets are encoded as UTF-8 before
 * base64url storage. The default algorithm is `HS256`; pass `dir`, `A128GCM`,
 * or `A256GCM` for direct JWE/AES use when the secret length matches that
 * algorithm's needs.
 *
 * ```ts no_run
 * import { jwkFromSecret } from 'fino:security/jwk';
 *
 * const jwk = jwkFromSecret('shared-secret', 'HS256', 'signing-1');
 * ```
 */
export function jwkFromSecret(secret: string | Uint8Array, alg = 'HS256', kid?: string): Jwk {
  return Jwk.fromSecret(secret, alg, kid);
}
