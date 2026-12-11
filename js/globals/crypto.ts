/**
 * Web Crypto API global.
 *
 * Implements the W3C Web Cryptography API (Level 1 plus CFRG curves Ed25519
 * and X25519) and exposes `Crypto`, `SubtleCrypto`, `CryptoKey`, and
 * `globalThis.crypto`. Application code never imports this module directly —
 * it uses `crypto` and `crypto.subtle` just like in a browser:
 *
 * - `crypto.getRandomValues(typedArray)`
 * - `crypto.randomUUID()`
 * - `crypto.subtle.digest(algorithm, data)`
 * - `crypto.subtle.sign(algorithm, key, data)`
 * - `crypto.subtle.verify(algorithm, key, signature, data)`
 * - `crypto.subtle.encrypt(algorithm, key, data)`
 * - `crypto.subtle.decrypt(algorithm, key, data)`
 * - `crypto.subtle.importKey(format, keyData, algorithm, extractable, keyUsages)`
 * - `crypto.subtle.exportKey(format, key)`
 * - `crypto.subtle.generateKey(algorithm, extractable, keyUsages)`
 * - `crypto.subtle.deriveBits(algorithm, baseKey, length)`
 * - `crypto.subtle.deriveKey(algorithm, baseKey, derivedKeyAlgorithm, extractable, keyUsages)`
 * - `crypto.subtle.wrapKey(format, key, wrappingKey, wrapAlgorithm)`
 * - `crypto.subtle.unwrapKey(format, wrappedKey, unwrappingKey, unwrapAlgorithm, unwrappedKeyAlgorithm, extractable, keyUsages)`
 *
 * ## Backend and algorithm support
 *
 * Operations are backed by `internal:openssl/crypto` (`libcrypto` via FFI).
 * `cryptoAvailable` reports whether `libcrypto` loaded; when unavailable,
 * operations throw an informative `Error` instead of crashing.
 *
 * Supported algorithms:
 * - Digests: `SHA-1`, `SHA-256`, `SHA-384`, `SHA-512`
 * - MAC: `HMAC`
 * - Symmetric ciphers / key wrap: `AES-GCM`, `AES-CBC`, `AES-CTR`, `AES-KW`
 *   (128-, 192-, and 256-bit keys)
 * - Asymmetric encryption / signing: `RSA-OAEP`, `RSA-PSS`,
 *   `RSASSA-PKCS1-v1_5`, `ECDSA` (`P-256`, `P-384`, `P-521`), `Ed25519`
 * - Key agreement / derivation: `ECDH` (`P-256`, `P-384`, `P-521`), `X25519`,
 *   `HKDF`, `PBKDF2`
 *
 * Unsupported algorithms and key formats reject with `NotSupportedError`,
 * malformed key material or JWK metadata rejects with `DataError`, key
 * type/algorithm/usage/extractability mismatches reject with
 * `InvalidAccessError`, invalid usage sets reject with `SyntaxError`, and
 * cryptographic operation failures reject with `OperationError`.
 *
 * `CryptoKey` instances are structured-cloneable: `structuredClone()` copies
 * symmetric key material and takes a fresh reference on asymmetric OpenSSL
 * key handles, so cloned keys have independent lifetimes.
 *
 * ## Example
 *
 * ```ts no_run
 * const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
 * const iv = crypto.getRandomValues(new Uint8Array(12));
 * const secret = new TextEncoder().encode('attack at dawn');
 * const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key as CryptoKey, secret);
 * const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key as CryptoKey, ciphertext);
 * new TextDecoder().decode(plaintext); // "attack at dawn"
 * ```
 *
 * Useful references:
 * - W3C Web Cryptography API: https://www.w3.org/TR/WebCryptoAPI/
 * - W3C Web Cryptography API Level 2 (CFRG curves): https://w3c.github.io/webcrypto/
 * - RFC 3394 (AES Key Wrap): https://www.rfc-editor.org/rfc/rfc3394
 * - RFC 7748 (Elliptic Curves for Security — X25519): https://www.rfc-editor.org/rfc/rfc7748
 * - RFC 7517 / RFC 7518 (JWK / JWA): https://www.rfc-editor.org/rfc/rfc7517
 */
import { decodeBase64Url, encodeBase64Url } from 'fino:bytes';
import { v4 as _uuidV4 } from 'fino:uuid';
import { patchWebIdlInterface } from 'internal:globals/webidl';
import * as openssl from '../internal/openssl/crypto.ts';
import { DOMException, QuotaExceededError, _registerCryptoKeyCloneHelper } from './encoding.ts';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------
/**
 * Bytes accepted by Web Crypto methods.
 *
 * Callers may pass an `ArrayBuffer` directly or any typed-array/DataView view
 * over an `ArrayBuffer`. Views are read from their own byte offset and length.
 */
export type BufferSource = ArrayBuffer | ArrayBufferView;
/**
 * Web Crypto key kind.
 *
 * Public and private keys are asymmetric key handles. Secret keys hold
 * symmetric key material such as AES, HMAC, PBKDF2, or HKDF input bytes.
 */
export type KeyType = 'public' | 'private' | 'secret';
/**
 * Key serialization format accepted by `importKey()`, `exportKey()`,
 * `wrapKey()`, and `unwrapKey()`.
 */
export type KeyFormat = 'raw' | 'pkcs8' | 'spki' | 'jwk';
/**
 * Operation a `CryptoKey` is allowed to perform.
 *
 * SubtleCrypto checks key usages before performing operations and rejects
 * mismatches with `InvalidAccessError`.
 */
export type KeyUsage =
  | 'encrypt'
  | 'decrypt'
  | 'sign'
  | 'verify'
  | 'deriveKey'
  | 'deriveBits'
  | 'wrapKey'
  | 'unwrapKey';
/**
 * Named Web Crypto algorithm descriptor.
 *
 * Most SubtleCrypto methods accept either a string algorithm name or an object
 * with `name` plus algorithm-specific fields such as `iv`, `counter`, `hash`,
 * `salt`, or `namedCurve`.
 *
 * ```ts no_run
 * const iv = crypto.getRandomValues(new Uint8Array(12));
 * const alg: Algorithm = { name: 'AES-GCM', iv };
 * const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
 * await crypto.subtle.encrypt(alg, key as CryptoKey, new Uint8Array(4));
 * ```
 */
export interface Algorithm {
  /**
   * Algorithm name such as `"AES-GCM"`, `"HMAC"`, or `"ECDSA"`. Names are
   * matched ASCII case-insensitively.
   */
  name: string;
  /**
   * Algorithm-specific parameters, e.g. `iv` and `tagLength` for AES-GCM,
   * `counter` and `length` for AES-CTR, `hash` for HMAC and RSA,
   * `salt`/`iterations` for PBKDF2, `info` for HKDF, `namedCurve` for EC, or
   * `public` for ECDH/X25519 derivation.
   */
  [key: string]: unknown;
}
/**
 * Algorithm argument accepted by SubtleCrypto.
 */
export type AlgorithmIdentifier = string | Algorithm;
/**
 * Algorithm metadata exposed on a `CryptoKey`.
 *
 * Fields depend on the key algorithm. AES and HMAC keys expose `length`,
 * HMAC and RSA keys expose `hash`, elliptic-curve keys expose `namedCurve`,
 * and RSA keys expose `modulusLength` and `publicExponent`.
 *
 * ```ts no_run
 * const key = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, true, ['sign', 'verify']);
 * (key as CryptoKey).algorithm.name;       // "HMAC"
 * (key as CryptoKey).algorithm.hash?.name; // "SHA-256"
 * ```
 */
export interface KeyAlgorithm {
  /**
   * Canonical algorithm name the key was created for, e.g. `"AES-GCM"` or `"ECDSA"`.
   */
  name: string;
  /**
   * Digest bound to the key at import/generation time (HMAC and RSA keys).
   */
  hash?: {
    name: string;
  };
  /**
   * Key length in bits (AES and HMAC keys).
   */
  length?: number;
  /**
   * Curve name for EC keys: `"P-256"`, `"P-384"`, or `"P-521"`.
   */
  namedCurve?: string;
  /**
   * RSA modulus size in bits, e.g. `2048`.
   */
  modulusLength?: number;
  /**
   * RSA public exponent as big-endian bytes; `[1, 0, 1]` is 65537.
   */
  publicExponent?: Uint8Array;
}
/**
 * JSON Web Key object accepted by `importKey("jwk", ...)` and returned by
 * `exportKey("jwk", ...)`.
 *
 * The active algorithm determines which fields are required. Symmetric keys use
 * `kty: "oct"` with `k`; EC keys use `kty: "EC"` with `crv`, `x`, and `y`;
 * RSA keys use `kty: "RSA"` with `n` and `e`; Ed25519 and X25519 keys use
 * `kty: "OKP"`. All binary fields are base64url-encoded without padding.
 *
 * ```ts no_run
 * const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 128 }, true, ['encrypt']);
 * const jwk = await crypto.subtle.exportKey('jwk', key as CryptoKey) as JsonWebKey;
 * jwk.kty; // "oct"
 * jwk.alg; // "A128GCM"
 * ```
 */
export interface JsonWebKey {
  /**
   * Key type: `"oct"` (symmetric), `"EC"`, `"RSA"`, or `"OKP"` (`Ed25519`/`X25519`).
   */
  kty?: string;
  /**
   * Public key use (`"sig"` or `"enc"`).
   */
  use?: string;
  /**
   * Symmetric key bytes (`kty: "oct"`).
   */
  k?: string;
  /**
   * Curve name for EC keys (`P-256`, `P-384`, `P-521`) or OKP (`Ed25519`, `X25519`).
   */
  crv?: string;
  /**
   * EC public x coordinate, or the OKP public key bytes.
   */
  x?: string;
  /**
   * EC public y coordinate.
   */
  y?: string;
  /**
   * Private key material: EC scalar, RSA private exponent, or OKP private key.
   * Present only on private keys.
   */
  d?: string;
  /**
   * JWA algorithm identifier such as `"A256GCM"`, `"RSA-OAEP"`, or `"HS256"`.
   * On import a mismatched `alg` rejects with `DataError`.
   */
  alg?: string;
  /**
   * RSA modulus.
   */
  n?: string;
  /**
   * RSA public exponent.
   */
  e?: string;
  /**
   * RSA first prime factor.
   */
  p?: string;
  /**
   * RSA second prime factor.
   */
  q?: string;
  /**
   * RSA first CRT exponent (`d mod (p-1)`).
   */
  dp?: string;
  /**
   * RSA second CRT exponent (`d mod (q-1)`).
   */
  dq?: string;
  /**
   * RSA CRT coefficient (`q^-1 mod p`).
   */
  qi?: string;
  /**
   * Optional multi-prime RSA info (unsupported; rejected on import).
   */
  oth?: Array<{ r?: string; d?: string; t?: string }>;
  /**
   * Operations the key may perform. On import, requesting a usage not listed
   * here rejects with `DataError`.
   */
  key_ops?: KeyUsage[];
  /**
   * Extractability flag mirrored from the exported key.
   */
  ext?: boolean;
}
/**
 * Asymmetric key pair returned by `generateKey()` for RSA, ECDSA, ECDH,
 * Ed25519, and X25519 algorithms.
 *
 * ```ts no_run
 * const { privateKey, publicKey } = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']) as CryptoKeyPair;
 * const data = new TextEncoder().encode('message');
 * const sig = await crypto.subtle.sign('Ed25519', privateKey, data);
 * await crypto.subtle.verify('Ed25519', publicKey, sig, data); // true
 * ```
 */
export interface CryptoKeyPair {
  /**
   * Private key used for private-key operations such as decrypting, signing, or
   * deriving bits.
   */
  privateKey: CryptoKey;
  /**
   * Public key used for public-key operations such as encrypting or verifying.
   */
  publicKey: CryptoKey;
}

interface NormalizedAlgorithm {
  name: string;
  hash?: AlgorithmIdentifier;
  iv?: BufferSource;
  counter?: BufferSource;
  additionalData?: BufferSource;
  tagLength?: number;
  length?: number;
  salt?: BufferSource;
  iterations?: number;
  info?: BufferSource;
  label?: BufferSource;
  saltLength?: number;
  public?: CryptoKey;
  namedCurve?: string;
  modulusLength?: number;
  publicExponent?: Uint8Array;
}

const _INTERNAL_CONSTRUCT = Symbol('fino.webcrypto.internal');

const _ALL_VALID_KEY_USAGES = new Set<string>([
  'encrypt',
  'decrypt',
  'sign',
  'verify',
  'deriveKey',
  'deriveBits',
  'wrapKey',
  'unwrapKey',
]);

function _webCryptoError(
  name:
    | 'DataError'
    | 'InvalidAccessError'
    | 'NotSupportedError'
    | 'OperationError'
    | 'QuotaExceededError'
    | 'SyntaxError'
    | 'TypeMismatchError',
  message: string,
): DOMException {
  return new DOMException(message, name);
}

// ---------------------------------------------------------------------------
// CryptoKey
// ---------------------------------------------------------------------------
const _keyStore = new WeakMap<CryptoKey, Uint8Array>();
const _pkeyStore = new WeakMap<CryptoKey, object>();
const _pkeyRegistry = new FinalizationRegistry<object>((pkey) => {
  openssl.evpPkeyFree(pkey);
});

/**
 * Web Crypto key handle backed by either symmetric bytes or an OpenSSL `EVP_PKEY`.
 *
 * `CryptoKey` exposes metadata but not key material unless the key is
 * extractable and exported through `SubtleCrypto`. Calling `new CryptoKey()`
 * directly from user code throws a `TypeError`. Asymmetric native keys are
 * freed with a `FinalizationRegistry` when the wrapper is collected.
 *
 * ```ts no_run
 * const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
 * (key as CryptoKey).type; // "secret"
 * ```
 */
export class CryptoKey {
  #type: KeyType;
  #extractable: boolean;
  #algorithm: KeyAlgorithm;
  #usages: readonly KeyUsage[];

  /**
   * Internal constructor; user code must obtain `CryptoKey` instances from
   * `SubtleCrypto` methods (`generateKey`, `importKey`, `deriveKey`, `unwrapKey`).
   *
   * @internal
   */
  constructor(
    token: symbol,
    type: KeyType,
    extractable: boolean,
    algorithm: KeyAlgorithm,
    usages: KeyUsage[],
    keyData: Uint8Array | null,
    pkeyPtr: object | null = null,
  ) {
    if (token !== _INTERNAL_CONSTRUCT) {
      throw new TypeError('Illegal constructor');
    }
    this.#type = type;
    this.#extractable = extractable;
    this.#algorithm = algorithm;
    this.#usages = Object.freeze(Array.from(new Set(usages)));
    if (keyData !== null) _keyStore.set(this, keyData);
    if (pkeyPtr !== null) {
      _pkeyStore.set(this, pkeyPtr);
      _pkeyRegistry.register(this, pkeyPtr, this);
    }
  }

  /**
   * Key kind: `"public"`, `"private"`, or `"secret"`.
   *
   * ```ts no_run
   * const key = await crypto.subtle.importKey('raw', new Uint8Array(16), 'AES-GCM', true, ['encrypt']);
   * key.type; // "secret"
   * ```
   */
  get type(): KeyType {
    return this.#type;
  }

  /**
   * Whether `exportKey()` and `wrapKey()` are allowed to reveal this key.
   *
   * Non-extractable keys reject with `InvalidAccessError` when exported or wrapped.
   *
   * ```ts no_run
   * const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 128 }, false, ['encrypt']);
   * (key as CryptoKey).extractable; // false
   * ```
   */
  get extractable(): boolean {
    return this.#extractable;
  }

  /**
   * Normalized algorithm descriptor associated with this key.
   *
   * The descriptor includes fields such as `hash`, `length`, `namedCurve`, or
   * RSA modulus information depending on the algorithm.
   *
   * ```ts no_run
   * const key = await crypto.subtle.importKey('raw', new Uint8Array(16), 'AES-GCM', true, ['encrypt']);
   * key.algorithm.name; // "AES-GCM"
   * ```
   */
  get algorithm(): KeyAlgorithm {
    return this.#algorithm;
  }

  /**
   * Frozen list of allowed key usages.
   *
   * Mutating the returned array throws a `TypeError`.
   *
   * ```ts no_run
   * const key = await crypto.subtle.importKey('raw', new Uint8Array(16), 'AES-GCM', true, ['encrypt']);
   * key.usages.includes('encrypt'); // true
   * ```
   */
  get usages(): readonly KeyUsage[] {
    return this.#usages;
  }
}

patchWebIdlInterface(CryptoKey, {
  tag: 'CryptoKey',
  constructorLength: 0,
  enumerablePrototypeMembers: ['type', 'extractable', 'algorithm', 'usages'],
});

function _createCryptoKey(
  type: KeyType,
  extractable: boolean,
  algorithm: KeyAlgorithm,
  usages: KeyUsage[],
  keyData: Uint8Array | null,
  pkeyPtr: object | null = null,
): CryptoKey {
  return new CryptoKey(_INTERNAL_CONSTRUCT, type, extractable, algorithm, usages, keyData, pkeyPtr);
}

function _requireCryptoKey(key: unknown, label = 'key'): CryptoKey {
  if (!(key instanceof CryptoKey)) {
    throw new TypeError(`${label} must be a CryptoKey`);
  }
  return key;
}

function _keyData(key: CryptoKey): Uint8Array {
  _requireCryptoKey(key);
  const d = _keyStore.get(key);
  if (!d) throw _webCryptoError('InvalidAccessError', 'CryptoKey has no symmetric key material');
  return d;
}

function _pkeyPtr(key: CryptoKey): object {
  _requireCryptoKey(key);
  const p = _pkeyStore.get(key);
  if (!p) throw _webCryptoError('InvalidAccessError', 'CryptoKey has no asymmetric key material');
  return p;
}

function _cloneAlgorithmDescriptor(algorithm: KeyAlgorithm): KeyAlgorithm {
  const clone: KeyAlgorithm = { ...algorithm };
  if (algorithm.hash) clone.hash = { ...algorithm.hash };
  if (algorithm.publicExponent) clone.publicExponent = new Uint8Array(algorithm.publicExponent);
  return clone;
}

function _cloneCryptoKey(key: CryptoKey): CryptoKey {
  _requireCryptoKey(key);
  const keyData = _keyStore.get(key);
  if (keyData) {
    return _createCryptoKey(
      key.type,
      key.extractable,
      _cloneAlgorithmDescriptor(key.algorithm),
      [...key.usages],
      new Uint8Array(keyData),
      null,
    );
  }
  const pkey = _pkeyStore.get(key);
  if (pkey) {
    return _createCryptoKey(
      key.type,
      key.extractable,
      _cloneAlgorithmDescriptor(key.algorithm),
      [...key.usages],
      null,
      openssl.evpPkeyUpRef(pkey),
    );
  }
  throw new Error('CryptoKey has no key material');
}

// ---------------------------------------------------------------------------
// Algorithm normalization and WebIDL conversion helpers
// ---------------------------------------------------------------------------
function _asciiUpper(str: string): string {
  let out = '';
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    out += code >= 97 && code <= 122 ? String.fromCharCode(code - 32) : str[i]!;
  }
  return out;
}

const _CANONICAL_ALGORITHM_NAMES: Record<string, string> = {
  'SHA-1': 'SHA-1',
  'SHA-256': 'SHA-256',
  'SHA-384': 'SHA-384',
  'SHA-512': 'SHA-512',
  'AES-CTR': 'AES-CTR',
  'AES-CBC': 'AES-CBC',
  'AES-GCM': 'AES-GCM',
  'AES-KW': 'AES-KW',
  HMAC: 'HMAC',
  'RSASSA-PKCS1-V1_5': 'RSASSA-PKCS1-v1_5',
  'RSA-PSS': 'RSA-PSS',
  'RSA-OAEP': 'RSA-OAEP',
  ECDSA: 'ECDSA',
  ECDH: 'ECDH',
  HKDF: 'HKDF',
  PBKDF2: 'PBKDF2',
  ED25519: 'Ed25519',
  X25519: 'X25519',
};

function _canonicalAlgorithmName(rawName: string): string {
  const upper = _asciiUpper(rawName);
  return _CANONICAL_ALGORITHM_NAMES[upper] ?? upper;
}

function _normalizeAlgorithm(algorithm: AlgorithmIdentifier): NormalizedAlgorithm {
  if (typeof algorithm === 'string') {
    return { name: _canonicalAlgorithmName(algorithm) };
  }
  if (algorithm === null || typeof algorithm !== 'object') {
    throw new TypeError('Algorithm must be a string or an object');
  }
  const rawName = (algorithm as { name?: unknown }).name;
  if (rawName === undefined) {
    throw new TypeError('Algorithm object requires a "name" property');
  }
  const nameStr = String(rawName);
  const normalized = Object.create(algorithm) as NormalizedAlgorithm;
  Object.defineProperty(normalized, 'name', {
    value: _canonicalAlgorithmName(nameStr),
    writable: true,
    enumerable: true,
    configurable: true,
  });
  return normalized;
}

function _isRsaAlgorithm(name: string): boolean {
  return name === 'RSA-OAEP' || name === 'RSA-PSS' || name === 'RSASSA-PKCS1-v1_5';
}

function _isAesCipherAlgorithm(name: string): boolean {
  return name === 'AES-GCM' || name === 'AES-CBC' || name === 'AES-CTR';
}

function _isAesAlgorithm(name: string): boolean {
  return _isAesCipherAlgorithm(name) || name === 'AES-KW';
}

function _normalizeHashName(hash: AlgorithmIdentifier | undefined, label: string): string {
  if (hash === undefined) {
    throw new TypeError(`${label} is required`);
  }
  let rawName: unknown;
  if (typeof hash === 'string') {
    rawName = hash;
  } else if (hash !== null && typeof hash === 'object') {
    rawName = (hash as { name?: unknown }).name;
    if (rawName === undefined) {
      throw new TypeError(`${label} object requires a "name" property`);
    }
  } else {
    throw new TypeError(`${label} must be a string or an object`);
  }
  const canonical = _canonicalAlgorithmName(String(rawName));
  _digestAlgorithm(canonical);
  return canonical;
}

function _digestAlgorithm(name: string): string {
  switch (_asciiUpper(name)) {
    case 'SHA-1':
      return 'sha-1';
    case 'SHA-256':
      return 'sha-256';
    case 'SHA-384':
      return 'sha-384';
    case 'SHA-512':
      return 'sha-512';
    default:
      throw _webCryptoError('NotSupportedError', 'Unsupported hash algorithm: ' + name);
  }
}

const _DIGEST_BYTE_LENGTH: Record<string, number> = {
  'SHA-1': 20,
  'SHA-256': 32,
  'SHA-384': 48,
  'SHA-512': 64,
};

const _HMAC_BLOCK_SIZE_BITS: Record<string, number> = {
  'SHA-1': 512,
  'SHA-256': 512,
  'SHA-384': 1024,
  'SHA-512': 1024,
};

function _cipherAlgorithm(name: string, keyBytes: number): string {
  const bits = keyBytes * 8;
  if (bits !== 128 && bits !== 192 && bits !== 256) {
    throw _webCryptoError('OperationError', `${name}: unsupported key length ${bits}`);
  }
  switch (name) {
    case 'AES-GCM':
      return `aes-${bits}-gcm`;
    case 'AES-CBC':
      return `aes-${bits}-cbc`;
    case 'AES-CTR':
      return `aes-${bits}-ctr`;
    default:
      throw _webCryptoError('NotSupportedError', 'Unsupported cipher algorithm: ' + name);
  }
}

function _enforceRangeInt(value: unknown, min: number, max: number, label: string): number {
  if (value === undefined) {
    throw new TypeError(`${label} is required`);
  }
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new TypeError(`${label} must be a finite integer`);
  }
  const t = Math.trunc(n);
  if (t < min || t > max) {
    throw new TypeError(`${label} must be between ${min} and ${max}`);
  }
  return t === 0 ? 0 : t;
}

function _enforceUnsignedLong(value: unknown, label: string): number {
  return _enforceRangeInt(value, 0, 0xffffffff, label);
}

function _enforceUnsignedShort(value: unknown, label: string): number {
  return _enforceRangeInt(value, 0, 0xffff, label);
}

function _enforceOctet(value: unknown, label: string): number {
  return _enforceRangeInt(value, 0, 0xff, label);
}

function _validateKeyUsagesSequence(keyUsages: KeyUsage[]): KeyUsage[] {
  if (
    keyUsages === null ||
    keyUsages === undefined ||
    typeof keyUsages[Symbol.iterator] !== 'function'
  ) {
    throw new TypeError('keyUsages must be an iterable sequence');
  }
  const out: KeyUsage[] = [];
  for (const usage of keyUsages) {
    const str = String(usage);
    if (!_ALL_VALID_KEY_USAGES.has(str)) {
      throw new TypeError(`Invalid KeyUsage "${str}"`);
    }
    out.push(str as KeyUsage);
  }
  return out;
}

function _assertUsagesAllowed(
  usages: readonly KeyUsage[],
  allowed: ReadonlySet<KeyUsage>,
  label: string,
): void {
  for (const usage of usages) {
    if (!allowed.has(usage)) {
      throw _webCryptoError('SyntaxError', `${label}: unsupported key usage "${usage}"`);
    }
  }
}

function _assertNonEmptyUsages(usages: readonly KeyUsage[], label: string): void {
  if (usages.length === 0) {
    throw _webCryptoError('SyntaxError', `${label}: key usages must not be empty`);
  }
}

// ---------------------------------------------------------------------------
// Data coercion helpers
// ---------------------------------------------------------------------------
function _toUint8Array(data: BufferSource, label = 'data'): Uint8Array {
  if (data instanceof Uint8Array) {
    return data.byteLength === 0 ? new Uint8Array(0) : data;
  }
  if (data instanceof ArrayBuffer) {
    return data.byteLength === 0 ? new Uint8Array(0) : new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return data.byteLength === 0
      ? new Uint8Array(0)
      : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new TypeError(`${label} must be an ArrayBuffer or ArrayBufferView`);
}

function _copyBufferSource(data: BufferSource, label = 'data'): Uint8Array {
  return new Uint8Array(_toUint8Array(data, label));
}

function _requiredBufferSource(value: BufferSource | undefined, label: string): Uint8Array {
  if (value === undefined) throw new TypeError(`${label} is required`);
  return _toUint8Array(value, label);
}

function _checkCryptoAvailable(): void {
  if (!openssl.cryptoAvailable) {
    throw new Error(
      'crypto: OpenSSL (libcrypto) is not available on this system. ' +
        'Install OpenSSL and ensure it is findable via the standard library paths.',
    );
  }
}

// RFC 7518 fields are unpadded base64url; WebCrypto reports bad encodings as
// DataError rather than leaking the decoder's SyntaxError.
function _jwkBytes(value: string, field: string): Uint8Array {
  try {
    return decodeBase64Url(value);
  } catch {
    throw _webCryptoError('DataError', `importKey: JWK "${field}" is not valid base64url`);
  }
}

function _toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (bytes.byteLength === 0) return new ArrayBuffer(0);
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function _bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

function _deriveBitsByteLength(length: number | null | undefined): number {
  if (length === null || length === undefined) {
    throw _webCryptoError('OperationError', 'deriveBits: length is required');
  }
  const bits = _enforceUnsignedLong(length, 'deriveBits length');
  if (bits % 8 !== 0) {
    throw _webCryptoError(
      'OperationError',
      'deriveBits: length must be a non-negative multiple of 8',
    );
  }
  return bits / 8;
}

function _validateNamedCurve(namedCurve: unknown, label: string): 'P-256' | 'P-384' | 'P-521' {
  if (namedCurve === undefined) {
    throw new TypeError(`${label}: namedCurve is required`);
  }
  const curve = String(namedCurve);
  if (curve === 'P-256' || curve === 'P-384' || curve === 'P-521') {
    return curve;
  }
  throw _webCryptoError('NotSupportedError', `${label}: unsupported namedCurve "${curve}"`);
}

function _bitLengthOfBigEndianUnsigned(bytes: Uint8Array): number {
  let start = 0;
  while (start < bytes.byteLength && bytes[start] === 0) start++;
  if (start === bytes.byteLength) return 0;
  const firstByte = bytes[start]!;
  return (bytes.byteLength - start - 1) * 8 + (32 - Math.clz32(firstByte));
}

function _stripLeadingZeros(bytes: Uint8Array): Uint8Array {
  let start = 0;
  while (start < bytes.byteLength - 1 && bytes[start] === 0) start++;
  return bytes.subarray(start);
}

// ---------------------------------------------------------------------------
// Minimal DER TLV reader — used for SPKI / PKCS8 OID and RSA metadata parsing.
// ---------------------------------------------------------------------------
class _DerReader {
  private off = 0;
  constructor(private readonly buf: Uint8Array) {}
  get remaining(): number {
    return this.buf.byteLength - this.off;
  }
  private _readTag(): number {
    if (this.off >= this.buf.byteLength) throw new Error('DER: unexpected end of input');
    return this.buf[this.off++]!;
  }
  private _readLen(): number {
    if (this.off >= this.buf.byteLength) throw new Error('DER: unexpected end of input');
    const first = this.buf[this.off++]!;
    if (first < 128) return first;
    const numBytes = first & 127;
    if (numBytes === 0 || numBytes > 4 || this.off + numBytes > this.buf.byteLength) {
      throw new Error('DER: invalid length encoding');
    }
    let len = 0;
    for (let i = 0; i < numBytes; i++) len = (len << 8) | this.buf[this.off++]!;
    return len;
  }
  enterSequence(): _DerReader {
    const tag = this._readTag();
    if (tag !== 48) throw new Error(`DER: expected SEQUENCE (0x30), got 0x${tag.toString(16)}`);
    const len = this._readLen();
    if (this.off + len > this.buf.byteLength) throw new Error('DER: SEQUENCE length overrun');
    const sub = new _DerReader(this.buf.subarray(this.off, this.off + len));
    this.off += len;
    return sub;
  }
  readOid(): Uint8Array {
    const tag = this._readTag();
    if (tag !== 6) throw new Error(`DER: expected OID (0x06), got 0x${tag.toString(16)}`);
    const len = this._readLen();
    if (this.off + len > this.buf.byteLength) throw new Error('DER: OID length overrun');
    const content = this.buf.subarray(this.off, this.off + len);
    this.off += len;
    return content;
  }
  skip(): void {
    this._readTag();
    const len = this._readLen();
    if (this.off + len > this.buf.byteLength) throw new Error('DER: element length overrun');
    this.off += len;
  }
  readInteger(): Uint8Array {
    const tag = this._readTag();
    if (tag !== 2) throw new Error(`DER: expected INTEGER (0x02), got 0x${tag.toString(16)}`);
    const len = this._readLen();
    if (len === 0 || this.off + len > this.buf.byteLength) {
      throw new Error('DER: invalid INTEGER length');
    }
    const bytes = this.buf.subarray(this.off, this.off + len);
    this.off += len;
    return _stripLeadingZeros(bytes);
  }
  readBitStringContent(): Uint8Array {
    const tag = this._readTag();
    if (tag !== 3) throw new Error(`DER: expected BIT STRING (0x03), got 0x${tag.toString(16)}`);
    const len = this._readLen();
    if (len < 1 || this.off + len > this.buf.byteLength) {
      throw new Error('DER: invalid BIT STRING length');
    }
    const unusedBits = this.buf[this.off++]!;
    if (unusedBits !== 0) throw new Error('DER: non-zero unused bits in BIT STRING');
    const content = this.buf.subarray(this.off, this.off + len - 1);
    this.off += len - 1;
    return content;
  }
  readOctetStringContent(): Uint8Array {
    const tag = this._readTag();
    if (tag !== 4) throw new Error(`DER: expected OCTET STRING (0x04), got 0x${tag.toString(16)}`);
    const len = this._readLen();
    if (this.off + len > this.buf.byteLength) throw new Error('DER: OCTET STRING length overrun');
    const content = this.buf.subarray(this.off, this.off + len);
    this.off += len;
    return content;
  }
}

const _OID_RSA_ENCRYPTION = new Uint8Array([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01]);
const _OID_EC_PUBLIC_KEY = new Uint8Array([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01]);
const _OID_ED25519 = new Uint8Array([0x2b, 0x65, 0x70]);
const _OID_X25519 = new Uint8Array([0x2b, 0x65, 0x6e]);
const _EC_CURVE_OIDS: Record<string, Uint8Array> = {
  'P-256': new Uint8Array([0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07]),
  'P-384': new Uint8Array([0x2b, 0x81, 0x04, 0x00, 0x22]),
  'P-521': new Uint8Array([0x2b, 0x81, 0x04, 0x00, 0x23]),
};

function _validateOkpSpki(der: Uint8Array, expectedOid: Uint8Array, name: string): Uint8Array {
  const outer = new _DerReader(der);
  const root = outer.enterSequence();
  if (outer.remaining !== 0) throw new Error(`${name} SPKI has trailing bytes`);
  const algId = root.enterSequence();
  const oid = algId.readOid();
  if (!_bytesEqual(oid, expectedOid) || algId.remaining !== 0) {
    throw new Error(`${name} SPKI has invalid AlgorithmIdentifier`);
  }
  const keyBytes = root.readBitStringContent();
  if (root.remaining !== 0 || keyBytes.byteLength !== 32) {
    throw new Error(`${name} SPKI public key must be 32 bytes`);
  }
  return keyBytes;
}

function _validateOkpPkcs8(der: Uint8Array, expectedOid: Uint8Array, name: string): Uint8Array {
  const outer = new _DerReader(der);
  const root = outer.enterSequence();
  if (outer.remaining !== 0) throw new Error(`${name} PKCS#8 has trailing bytes`);
  const version = root.readInteger();
  if (version.byteLength !== 1 || (version[0] !== 0 && version[0] !== 1)) {
    throw new Error(`${name} PKCS#8 has unsupported version`);
  }
  const algId = root.enterSequence();
  const oid = algId.readOid();
  if (!_bytesEqual(oid, expectedOid) || algId.remaining !== 0) {
    throw new Error(`${name} PKCS#8 has invalid AlgorithmIdentifier`);
  }
  const privOctet = root.readOctetStringContent();
  const inner = new _DerReader(privOctet);
  const seed = inner.readOctetStringContent();
  if (inner.remaining !== 0 || seed.byteLength !== 32) {
    throw new Error(`${name} PKCS#8 private key must be 32 bytes`);
  }
  return seed;
}

function _validateEcPkcs8Curve(der: Uint8Array, expectedCurve: string): void {
  const expectedCurveOid = _EC_CURVE_OIDS[expectedCurve];
  if (!expectedCurveOid) throw new Error(`Unsupported EC curve: ${expectedCurve}`);
  const outer = new _DerReader(der);
  const root = outer.enterSequence();
  if (outer.remaining !== 0) throw new Error('EC PKCS#8 has trailing bytes');
  root.readInteger(); // version
  const algId = root.enterSequence();
  const algOid = algId.readOid();
  if (!_bytesEqual(algOid, _OID_EC_PUBLIC_KEY)) {
    throw new Error('EC PKCS#8 AlgorithmIdentifier OID is not id-ecPublicKey');
  }
  if (algId.remaining > 0) {
    const curveOid = algId.readOid();
    if (!_bytesEqual(curveOid, expectedCurveOid) || algId.remaining !== 0) {
      throw new Error(`EC PKCS#8 curve OID does not match ${expectedCurve}`);
    }
  }
}

function _rsaParseSpki(der: Uint8Array): {
  n: Uint8Array;
  e: Uint8Array;
} {
  const outer = new _DerReader(der);
  const root = outer.enterSequence();
  if (outer.remaining !== 0) throw new Error('RSA SPKI has trailing bytes');
  const algId = root.enterSequence();
  const oid = algId.readOid();
  if (!_bytesEqual(oid, _OID_RSA_ENCRYPTION)) {
    throw new Error('RSA SPKI OID must be rsaEncryption');
  }
  const bitStr = root.readBitStringContent();
  if (root.remaining !== 0) throw new Error('RSA SPKI has extra fields');
  const rsa = new _DerReader(bitStr).enterSequence();
  return {
    n: rsa.readInteger(),
    e: rsa.readInteger(),
  };
}

function _rsaParsePkcs8(der: Uint8Array): {
  n: Uint8Array;
  e: Uint8Array;
  d: Uint8Array;
  p: Uint8Array;
  q: Uint8Array;
  dp: Uint8Array;
  dq: Uint8Array;
  qi: Uint8Array;
} {
  const outer = new _DerReader(der);
  const root = outer.enterSequence();
  if (outer.remaining !== 0) throw new Error('RSA PKCS#8 has trailing bytes');
  root.readInteger(); // version
  const algId = root.enterSequence();
  const oid = algId.readOid();
  if (!_bytesEqual(oid, _OID_RSA_ENCRYPTION)) {
    throw new Error('RSA PKCS#8 OID must be rsaEncryption');
  }
  const privKeyBytes = root.readOctetStringContent();
  const rsa = new _DerReader(privKeyBytes).enterSequence();
  rsa.skip(); // version
  return {
    n: rsa.readInteger(),
    e: rsa.readInteger(),
    d: rsa.readInteger(),
    p: rsa.readInteger(),
    q: rsa.readInteger(),
    dp: rsa.readInteger(),
    dq: rsa.readInteger(),
    qi: rsa.readInteger(),
  };
}

// ---------------------------------------------------------------------------
// JWK algorithm, use, ext, and key_ops validation helpers
// ---------------------------------------------------------------------------
function _rsaJwkAlg(algName: string, hashName: string): string {
  if (algName === 'RSA-OAEP') {
    if (hashName === 'SHA-1') return 'RSA-OAEP';
    if (hashName === 'SHA-256') return 'RSA-OAEP-256';
    if (hashName === 'SHA-384') return 'RSA-OAEP-384';
    if (hashName === 'SHA-512') return 'RSA-OAEP-512';
  }
  if (algName === 'RSA-PSS') {
    if (hashName === 'SHA-1') return 'PS1';
    if (hashName === 'SHA-256') return 'PS256';
    if (hashName === 'SHA-384') return 'PS384';
    if (hashName === 'SHA-512') return 'PS512';
  }
  if (algName === 'RSASSA-PKCS1-v1_5') {
    if (hashName === 'SHA-1') return 'RS1';
    if (hashName === 'SHA-256') return 'RS256';
    if (hashName === 'SHA-384') return 'RS384';
    if (hashName === 'SHA-512') return 'RS512';
  }
  throw _webCryptoError('NotSupportedError', `JWK alg not supported for ${algName} / ${hashName}`);
}

function _symmetricJwkAlg(algName: string, keyBytes: number, hashName?: string): string {
  if (algName === 'HMAC') {
    if (hashName === 'SHA-1') return 'HS1';
    if (hashName === 'SHA-256') return 'HS256';
    if (hashName === 'SHA-384') return 'HS384';
    if (hashName === 'SHA-512') return 'HS512';
    throw _webCryptoError('NotSupportedError', `Unsupported HMAC hash: ${String(hashName)}`);
  }
  const bits = keyBytes * 8;
  if (bits !== 128 && bits !== 192 && bits !== 256) {
    throw _webCryptoError('DataError', `${algName}: key must be 128, 192, or 256 bits`);
  }
  if (algName === 'AES-GCM') return `A${bits}GCM`;
  if (algName === 'AES-CBC') return `A${bits}CBC`;
  if (algName === 'AES-CTR') return `A${bits}CTR`;
  if (algName === 'AES-KW') return `A${bits}KW`;
  throw _webCryptoError('NotSupportedError', `JWK not supported for algorithm ${algName}`);
}

function _validateJwkCommon(
  jwk: JsonWebKey,
  expectedUse: 'sig' | 'enc',
  extractable: boolean,
  requestedUsages: readonly KeyUsage[],
): void {
  if (jwk.ext !== undefined) {
    if (typeof jwk.ext !== 'boolean') {
      throw _webCryptoError('DataError', 'importKey: JWK "ext" must be a boolean');
    }
    if (jwk.ext === false && extractable === true) {
      throw _webCryptoError(
        'DataError',
        'importKey: cannot import JWK with ext=false as extractable',
      );
    }
  }
  if (jwk.use !== undefined && requestedUsages.length > 0 && jwk.use !== expectedUse) {
    throw _webCryptoError(
      'DataError',
      `importKey: JWK use "${jwk.use}" is incompatible with expected "${expectedUse}"`,
    );
  }
  if (jwk.key_ops !== undefined) {
    if (!Array.isArray(jwk.key_ops) || jwk.key_ops.some((op) => typeof op !== 'string')) {
      throw _webCryptoError('DataError', 'importKey: JWK key_ops must be an array of strings');
    }
    for (const usage of requestedUsages) {
      if (!jwk.key_ops.includes(usage)) {
        throw _webCryptoError(
          'DataError',
          `importKey: requested usage "${usage}" is not allowed by JWK key_ops`,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// ECDSA DER <-> raw signature conversion helpers
//
// WebCrypto uses raw (2 * coordSize)-byte signatures: big-endian r || s.
// OpenSSL ECDSA_sign/verify uses ASN.1 DER-encoded signatures.
// `coordSize` is 32 for P-256, 48 for P-384, 66 for P-521.
// ---------------------------------------------------------------------------
function _derSigToRaw(der: Uint8Array, coordSize: number): Uint8Array {
  if (der[0] !== 48) throw new Error('Invalid ECDSA DER signature: expected SEQUENCE (0x30)');
  let off = 2;
  if ((der[1]! & 128) !== 0) off = 2 + (der[1]! & 127);
  if (der[off] !== 2) throw new Error('Invalid ECDSA DER signature: expected INTEGER for r');
  off++;
  const rLen = der[off++]!;
  if (off + rLen > der.length) {
    throw new Error('Invalid ECDSA DER signature: r length overruns buffer');
  }
  const rBytes = der.subarray(off, off + rLen);
  off += rLen;
  if (der[off] !== 2) throw new Error('Invalid ECDSA DER signature: expected INTEGER for s');
  off++;
  const sLen = der[off++]!;
  if (off + sLen > der.length) {
    throw new Error('Invalid ECDSA DER signature: s length overruns buffer');
  }
  const sBytes = der.subarray(off, off + sLen);
  const raw = new Uint8Array(coordSize * 2);
  const rStart = rBytes[0] === 0 ? 1 : 0;
  const rSlice = rBytes.subarray(rStart);
  if (rSlice.length > coordSize) throw new Error('Invalid ECDSA DER signature: r value too large');
  raw.set(rSlice, coordSize - rSlice.length);
  const sStart = sBytes[0] === 0 ? 1 : 0;
  const sSlice = sBytes.subarray(sStart);
  if (sSlice.length > coordSize) throw new Error('Invalid ECDSA DER signature: s value too large');
  raw.set(sSlice, coordSize * 2 - sSlice.length);
  return raw;
}

function _rawSigToDer(raw: Uint8Array, coordSize: number): Uint8Array {
  if (raw.length !== coordSize * 2) {
    throw new Error(`Raw ECDSA signature must be ${coordSize * 2} bytes (got ${raw.length})`);
  }
  function _encodeInt(b: Uint8Array): Uint8Array {
    let start = 0;
    while (start < b.length - 1 && b[start] === 0) start++;
    const needsPad = (b[start]! & 128) !== 0;
    const out = new Uint8Array(needsPad ? b.length - start + 1 : b.length - start);
    if (needsPad) {
      out[0] = 0;
      out.set(b.subarray(start), 1);
    } else {
      out.set(b.subarray(start));
    }
    return out;
  }
  const r = _encodeInt(raw.subarray(0, coordSize));
  const s = _encodeInt(raw.subarray(coordSize));
  const inner = 2 + r.length + 2 + s.length;
  let der: Uint8Array;
  if (inner > 127) {
    der = new Uint8Array(3 + inner);
    der[0] = 48;
    der[1] = 129;
    der[2] = inner;
    der[3] = 2;
    der[4] = r.length;
    der.set(r, 5);
    der[5 + r.length] = 2;
    der[6 + r.length] = s.length;
    der.set(s, 7 + r.length);
  } else {
    der = new Uint8Array(2 + inner);
    der[0] = 48;
    der[1] = inner;
    der[2] = 2;
    der[3] = r.length;
    der.set(r, 4);
    der[4 + r.length] = 2;
    der[5 + r.length] = s.length;
    der.set(s, 6 + r.length);
  }
  return der;
}

function _ecCoordSize(key: CryptoKey): number {
  return openssl.ecdsaCoordSize(key.algorithm.namedCurve ?? 'P-256');
}

// ---------------------------------------------------------------------------
// Internal symmetric & asymmetric cipher helpers shared by encrypt/decrypt
// and wrapKey/unwrapKey
// ---------------------------------------------------------------------------
function _validateAesGcmParams(alg: NormalizedAlgorithm): {
  iv: Uint8Array;
  aad: Uint8Array | null;
  tagBytes: number;
} {
  const iv = _requiredBufferSource(alg.iv, 'AES-GCM iv');
  if (iv.byteLength === 0) {
    throw _webCryptoError('OperationError', 'AES-GCM: iv must not be empty');
  }
  let tagBits = 128;
  if (alg.tagLength !== undefined) {
    if (alg.tagLength === null) {
      throw _webCryptoError('OperationError', 'AES-GCM: unsupported tagLength null');
    }
    const rawTag = Number(alg.tagLength);
    if (
      rawTag !== 32 &&
      rawTag !== 64 &&
      rawTag !== 96 &&
      rawTag !== 104 &&
      rawTag !== 112 &&
      rawTag !== 120 &&
      rawTag !== 128
    ) {
      throw _webCryptoError(
        'OperationError',
        `AES-GCM: unsupported tagLength ${String(alg.tagLength)}`,
      );
    }
    tagBits = rawTag;
  }
  const aad =
    alg.additionalData !== undefined ? _toUint8Array(alg.additionalData, 'additionalData') : null;
  return { iv, aad, tagBytes: tagBits / 8 };
}

function _aesCtrCrypt(
  alg: NormalizedAlgorithm,
  keyBytes: Uint8Array,
  input: Uint8Array,
): Uint8Array {
  const counter = _requiredBufferSource(alg.counter, 'AES-CTR counter');
  const length = _enforceOctet(alg.length, 'AES-CTR length');
  if (counter.byteLength !== 16) {
    throw _webCryptoError('OperationError', 'AES-CTR: counter must be 16 bytes');
  }
  if (length < 1 || length > 128) {
    throw _webCryptoError('OperationError', 'AES-CTR: length must be between 1 and 128');
  }
  if (input.byteLength === 0) {
    return new Uint8Array(0);
  }
  const cipherAlg = _cipherAlgorithm('AES-CTR', keyBytes.byteLength);
  if (length === 128) {
    return openssl.cipherEncrypt(cipherAlg, keyBytes, counter, input, null).ciphertext;
  }
  const numBlocks = BigInt(Math.ceil(input.byteLength / 16));
  const maxBlocks = 1n << BigInt(length);
  if (numBlocks > maxBlocks) {
    throw _webCryptoError('OperationError', 'AES-CTR: data exceeds maximum counter blocks');
  }
  const dv = new DataView(counter.buffer, counter.byteOffset, 16);
  const fullCounter = (dv.getBigUint64(0, false) << 64n) | dv.getBigUint64(8, false);
  const mask = maxBlocks - 1n;
  const initialCounterVal = fullCounter & mask;
  const blocksBeforeWrap = maxBlocks - initialCounterVal;
  if (numBlocks <= blocksBeforeWrap) {
    return openssl.cipherEncrypt(cipherAlg, keyBytes, counter, input, null).ciphertext;
  }
  // Rightmost `length` bits wrap around to 0 exactly once without carrying into
  // the fixed (128 - length)-bit nonce prefix.
  const splitBytes = Number(blocksBeforeWrap) * 16;
  const part1 = openssl.cipherEncrypt(
    cipherAlg,
    keyBytes,
    counter,
    input.subarray(0, splitBytes),
    null,
  ).ciphertext;
  const wrappedVal = fullCounter & ~mask;
  const wrappedCounter = new Uint8Array(16);
  const wrappedView = new DataView(wrappedCounter.buffer);
  wrappedView.setBigUint64(0, wrappedVal >> 64n, false);
  wrappedView.setBigUint64(8, wrappedVal & 0xffffffffffffffffn, false);
  const part2 = openssl.cipherEncrypt(
    cipherAlg,
    keyBytes,
    wrappedCounter,
    input.subarray(splitBytes),
    null,
  ).ciphertext;
  const out = new Uint8Array(input.byteLength);
  out.set(part1);
  out.set(part2, splitBytes);
  return out;
}

function _encryptPayload(
  alg: NormalizedAlgorithm,
  key: CryptoKey,
  data: Uint8Array,
  allowAesKw: boolean,
): Uint8Array {
  if (alg.name === 'RSA-OAEP') {
    if (key.algorithm.name !== 'RSA-OAEP' || key.type !== 'public') {
      throw _webCryptoError(
        'InvalidAccessError',
        'RSA-OAEP encrypt requires an RSA-OAEP public key',
      );
    }
    const hashName = _normalizeHashName(key.algorithm.hash, 'RSA-OAEP hash');
    const hashAlg = _digestAlgorithm(hashName);
    const label = alg.label !== undefined ? _toUint8Array(alg.label, 'RSA-OAEP label') : null;
    try {
      return openssl.rsaOaepEncrypt(_pkeyPtr(key), hashAlg, label, data);
    } catch (err) {
      throw _webCryptoError(
        'OperationError',
        err instanceof Error ? err.message : 'RSA-OAEP encryption failed',
      );
    }
  }
  if (alg.name === 'AES-KW') {
    if (!allowAesKw) {
      throw _webCryptoError('NotSupportedError', 'encrypt: unsupported algorithm "AES-KW"');
    }
    if (key.algorithm.name !== 'AES-KW' || key.type !== 'secret') {
      throw _webCryptoError('InvalidAccessError', 'AES-KW wrapKey requires an AES-KW secret key');
    }
    if (data.byteLength < 16 || data.byteLength % 8 !== 0) {
      throw _webCryptoError(
        'OperationError',
        'AES-KW: plaintext length must be a multiple of 8 bytes and at least 16 bytes',
      );
    }
    try {
      return openssl.aesKwWrap(_keyData(key), data);
    } catch (err) {
      throw _webCryptoError(
        'OperationError',
        err instanceof Error ? err.message : 'AES-KW wrap failed',
      );
    }
  }
  if (!_isAesCipherAlgorithm(alg.name)) {
    throw _webCryptoError('NotSupportedError', `Unsupported encryption algorithm "${alg.name}"`);
  }
  if (key.algorithm.name !== alg.name || key.type !== 'secret') {
    throw _webCryptoError(
      'InvalidAccessError',
      `${alg.name} encrypt requires a matching secret key`,
    );
  }
  const keyBytes = _keyData(key);
  if (alg.name === 'AES-CTR') {
    return _aesCtrCrypt(alg, keyBytes, data);
  }
  const cipherAlg = _cipherAlgorithm(alg.name, keyBytes.byteLength);
  if (alg.name === 'AES-GCM') {
    const { iv, aad, tagBytes } = _validateAesGcmParams(alg);
    try {
      const { ciphertext, tag } = openssl.cipherEncrypt(cipherAlg, keyBytes, iv, data, aad);
      const truncatedTag = tag!.subarray(0, tagBytes);
      const out = new Uint8Array(ciphertext.byteLength + truncatedTag.byteLength);
      out.set(ciphertext);
      out.set(truncatedTag, ciphertext.byteLength);
      return out;
    } catch (err) {
      throw _webCryptoError(
        'OperationError',
        err instanceof Error ? err.message : 'AES-GCM encryption failed',
      );
    }
  }
  // AES-CBC
  const iv = _requiredBufferSource(alg.iv, 'AES-CBC iv');
  if (iv.byteLength !== 16) {
    throw _webCryptoError('OperationError', 'AES-CBC: iv must be 16 bytes');
  }
  try {
    return openssl.cipherEncrypt(cipherAlg, keyBytes, iv, data, null).ciphertext;
  } catch (err) {
    throw _webCryptoError(
      'OperationError',
      err instanceof Error ? err.message : 'AES-CBC encryption failed',
    );
  }
}

function _decryptPayload(
  alg: NormalizedAlgorithm,
  key: CryptoKey,
  data: Uint8Array,
  allowAesKw: boolean,
): Uint8Array {
  if (alg.name === 'RSA-OAEP') {
    if (key.algorithm.name !== 'RSA-OAEP' || key.type !== 'private') {
      throw _webCryptoError(
        'InvalidAccessError',
        'RSA-OAEP decrypt requires an RSA-OAEP private key',
      );
    }
    const hashName = _normalizeHashName(key.algorithm.hash, 'RSA-OAEP hash');
    const hashAlg = _digestAlgorithm(hashName);
    const label = alg.label !== undefined ? _toUint8Array(alg.label, 'RSA-OAEP label') : null;
    try {
      return openssl.rsaOaepDecrypt(_pkeyPtr(key), hashAlg, label, data);
    } catch (err) {
      throw _webCryptoError(
        'OperationError',
        err instanceof Error ? err.message : 'RSA-OAEP decryption failed',
      );
    }
  }
  if (alg.name === 'AES-KW') {
    if (!allowAesKw) {
      throw _webCryptoError('NotSupportedError', 'decrypt: unsupported algorithm "AES-KW"');
    }
    if (key.algorithm.name !== 'AES-KW' || key.type !== 'secret') {
      throw _webCryptoError('InvalidAccessError', 'AES-KW unwrapKey requires an AES-KW secret key');
    }
    if (data.byteLength < 24 || data.byteLength % 8 !== 0) {
      throw _webCryptoError(
        'OperationError',
        'AES-KW: wrapped key length must be a multiple of 8 bytes and at least 24 bytes',
      );
    }
    try {
      return openssl.aesKwUnwrap(_keyData(key), data);
    } catch (err) {
      throw _webCryptoError(
        'OperationError',
        err instanceof Error ? err.message : 'AES-KW unwrap failed',
      );
    }
  }
  if (!_isAesCipherAlgorithm(alg.name)) {
    throw _webCryptoError('NotSupportedError', `Unsupported decryption algorithm "${alg.name}"`);
  }
  if (key.algorithm.name !== alg.name || key.type !== 'secret') {
    throw _webCryptoError(
      'InvalidAccessError',
      `${alg.name} decrypt requires a matching secret key`,
    );
  }
  const keyBytes = _keyData(key);
  if (alg.name === 'AES-CTR') {
    return _aesCtrCrypt(alg, keyBytes, data);
  }
  const cipherAlg = _cipherAlgorithm(alg.name, keyBytes.byteLength);
  if (alg.name === 'AES-GCM') {
    const { iv, aad, tagBytes } = _validateAesGcmParams(alg);
    if (data.byteLength < tagBytes) {
      throw _webCryptoError('OperationError', 'AES-GCM: data too short (no tag)');
    }
    const ciphertext = data.subarray(0, data.byteLength - tagBytes);
    const tag = data.subarray(data.byteLength - tagBytes);
    try {
      return openssl.cipherDecrypt(cipherAlg, keyBytes, iv, ciphertext, tag, aad);
    } catch (err) {
      throw _webCryptoError(
        'OperationError',
        err instanceof Error ? err.message : 'AES-GCM decryption failed',
      );
    }
  }
  // AES-CBC
  const iv = _requiredBufferSource(alg.iv, 'AES-CBC iv');
  if (iv.byteLength !== 16) {
    throw _webCryptoError('OperationError', 'AES-CBC: iv must be 16 bytes');
  }
  if (data.byteLength === 0 || data.byteLength % 16 !== 0) {
    throw _webCryptoError(
      'OperationError',
      'AES-CBC: ciphertext length must be a non-zero multiple of 16 bytes',
    );
  }
  try {
    return openssl.cipherDecrypt(cipherAlg, keyBytes, iv, data, null, null);
  } catch (err) {
    throw _webCryptoError(
      'OperationError',
      err instanceof Error ? err.message : 'AES-CBC decryption failed',
    );
  }
}

function _truncateDerivedBits(secret: Uint8Array, length: number | null | undefined): Uint8Array {
  const requestedBits =
    length === null || length === undefined
      ? secret.byteLength * 8
      : _enforceUnsignedLong(length, 'deriveBits length');
  if (requestedBits === 0) return new Uint8Array(0);
  if (requestedBits > secret.byteLength * 8) {
    throw _webCryptoError(
      'OperationError',
      `deriveBits: requested ${requestedBits} bits exceeds shared secret length (${secret.byteLength * 8})`,
    );
  }
  const requestedBytes = Math.ceil(requestedBits / 8);
  const out = secret.slice(0, requestedBytes);
  const remainder = requestedBits % 8;
  if (remainder !== 0 && out.byteLength !== 0) {
    out[out.byteLength - 1] = out[out.byteLength - 1]! & (255 << (8 - remainder));
  }
  return out;
}

function _deriveBitsCore(
  alg: NormalizedAlgorithm,
  baseKey: CryptoKey,
  length: number | null | undefined,
  requiredUsage: 'deriveBits' | 'deriveKey',
): Uint8Array {
  _requireCryptoKey(baseKey, 'baseKey');
  if (alg.name === 'ECDH') {
    const publicKeyParam = alg.public;
    if (!(publicKeyParam instanceof CryptoKey)) {
      throw new TypeError('ECDH deriveBits: algorithm.public must be a CryptoKey');
    }
    if (baseKey.algorithm.name !== 'ECDH' || baseKey.type !== 'private') {
      throw _webCryptoError('InvalidAccessError', 'ECDH deriveBits requires an ECDH private key');
    }
    if (!baseKey.usages.includes(requiredUsage)) {
      throw _webCryptoError('InvalidAccessError', `CryptoKey does not allow ${requiredUsage}`);
    }
    if (publicKeyParam.algorithm.name !== 'ECDH' || publicKeyParam.type !== 'public') {
      throw _webCryptoError(
        'InvalidAccessError',
        'ECDH deriveBits: algorithm.public must be an ECDH public key',
      );
    }
    if (baseKey.algorithm.namedCurve !== publicKeyParam.algorithm.namedCurve) {
      throw _webCryptoError(
        'InvalidAccessError',
        `ECDH deriveBits: key curves do not match (${String(baseKey.algorithm.namedCurve)} vs ${String(publicKeyParam.algorithm.namedCurve)})`,
      );
    }
    let secret: Uint8Array;
    try {
      secret = openssl.evpPkeyDeriveEcdh(_pkeyPtr(baseKey), _pkeyPtr(publicKeyParam));
    } catch (err) {
      throw _webCryptoError(
        'OperationError',
        err instanceof Error ? err.message : 'ECDH derivation failed',
      );
    }
    return _truncateDerivedBits(secret, length);
  }
  if (alg.name === 'X25519') {
    const publicKeyParam = alg.public;
    if (!(publicKeyParam instanceof CryptoKey)) {
      throw new TypeError('X25519 deriveBits: algorithm.public must be a CryptoKey');
    }
    if (baseKey.algorithm.name !== 'X25519' || baseKey.type !== 'private') {
      throw _webCryptoError(
        'InvalidAccessError',
        'X25519 deriveBits requires an X25519 private key',
      );
    }
    if (!baseKey.usages.includes(requiredUsage)) {
      throw _webCryptoError('InvalidAccessError', `CryptoKey does not allow ${requiredUsage}`);
    }
    if (publicKeyParam.algorithm.name !== 'X25519' || publicKeyParam.type !== 'public') {
      throw _webCryptoError(
        'InvalidAccessError',
        'X25519 deriveBits: algorithm.public must be an X25519 public key',
      );
    }
    let secret: Uint8Array;
    try {
      secret = openssl.evpPkeyDeriveX25519(_pkeyPtr(baseKey), _pkeyPtr(publicKeyParam));
    } catch (err) {
      throw _webCryptoError(
        'OperationError',
        err instanceof Error ? err.message : 'X25519 derivation failed',
      );
    }
    return _truncateDerivedBits(secret, length);
  }
  if (alg.name === 'PBKDF2') {
    const salt = _requiredBufferSource(alg.salt, 'PBKDF2 salt');
    const iterations = _enforceUnsignedLong(alg.iterations, 'PBKDF2 iterations');
    const hashName = _normalizeHashName(alg.hash, 'PBKDF2 hash');
    const hash = _digestAlgorithm(hashName);
    if (baseKey.algorithm.name !== 'PBKDF2' || baseKey.type !== 'secret') {
      throw _webCryptoError('InvalidAccessError', 'PBKDF2 requires a PBKDF2 secret key');
    }
    if (!baseKey.usages.includes(requiredUsage)) {
      throw _webCryptoError('InvalidAccessError', `CryptoKey does not allow ${requiredUsage}`);
    }
    const keyLen = _deriveBitsByteLength(length);
    if (iterations === 0) {
      throw _webCryptoError('OperationError', 'PBKDF2 iterations must be greater than 0');
    }
    if (keyLen === 0) return new Uint8Array(0);
    try {
      return openssl.pbkdf2(_keyData(baseKey), salt, iterations, hash, keyLen);
    } catch (err) {
      throw _webCryptoError(
        'OperationError',
        err instanceof Error ? err.message : 'PBKDF2 derivation failed',
      );
    }
  }
  if (alg.name === 'HKDF') {
    const hashName = _normalizeHashName(alg.hash, 'HKDF hash');
    const hash = _digestAlgorithm(hashName);
    const salt = _requiredBufferSource(alg.salt, 'HKDF salt');
    const info = _requiredBufferSource(alg.info, 'HKDF info');
    if (baseKey.algorithm.name !== 'HKDF' || baseKey.type !== 'secret') {
      throw _webCryptoError('InvalidAccessError', 'HKDF requires an HKDF secret key');
    }
    if (!baseKey.usages.includes(requiredUsage)) {
      throw _webCryptoError('InvalidAccessError', `CryptoKey does not allow ${requiredUsage}`);
    }
    const keyLen = _deriveBitsByteLength(length);
    if (keyLen === 0) return new Uint8Array(0);
    try {
      return openssl.hkdf(hash, _keyData(baseKey), salt, info, keyLen);
    } catch (err) {
      throw _webCryptoError(
        'OperationError',
        err instanceof Error ? err.message : 'HKDF derivation failed',
      );
    }
  }
  throw _webCryptoError('NotSupportedError', 'deriveBits: unsupported algorithm: ' + alg.name);
}

// ---------------------------------------------------------------------------
// SubtleCrypto
// ---------------------------------------------------------------------------
/**
 * Web Crypto cryptographic operation surface exposed as `crypto.subtle`.
 *
 * Methods are asynchronous and reject with `DOMException` names defined by the
 * W3C Web Cryptography API. Calling `new SubtleCrypto()` directly throws a
 * `TypeError`. Every method rejects with a plain `Error` when the OpenSSL
 * backend is unavailable (see `cryptoAvailable`).
 *
 * ```ts no_run
 * const data = new TextEncoder().encode('hello');
 * const digest = await crypto.subtle.digest('SHA-256', data);
 * const key = await crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
 * const mac = await crypto.subtle.sign('HMAC', key as CryptoKey, data);
 * await crypto.subtle.verify('HMAC', key as CryptoKey, mac, data); // true
 * ```
 */
export class SubtleCrypto {
  /**
   * Internal constructor; user code accesses `crypto.subtle` rather than
   * constructing `SubtleCrypto` directly.
   *
   * @internal
   */
  constructor(token?: symbol) {
    if (token !== _INTERNAL_CONSTRUCT) {
      throw new TypeError('Illegal constructor');
    }
  }

  /**
   * Compute a message digest of `data`.
   *
   * Supported digest names are `SHA-1`, `SHA-256`, `SHA-384`, and `SHA-512`.
   * Rejects with `NotSupportedError` for any other digest name.
   *
   * ```ts no_run
   * const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('abc'));
   * digest.byteLength; // 32
   * ```
   */
  async digest(algorithm: AlgorithmIdentifier, data: BufferSource): Promise<ArrayBuffer> {
    if (!(this instanceof SubtleCrypto)) throw new TypeError('Illegal invocation');
    _checkCryptoAvailable();
    const alg = _normalizeAlgorithm(algorithm);
    const hash = _digestAlgorithm(alg.name);
    const arr = _toUint8Array(data);
    return _toArrayBuffer(openssl.digest(hash, arr));
  }

  /**
   * Sign `data` with `key`.
   *
   * Supported algorithms are `HMAC`, `ECDSA`, `RSA-PSS`, `RSASSA-PKCS1-v1_5`,
   * and `Ed25519`. The key must match the algorithm, key type, and allow the
   * `sign` usage (`InvalidAccessError` otherwise). `RSA-PSS` requires a
   * non-negative integer `saltLength` within the key's maximum salt bound.
   *
   * ```ts no_run
   * const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']) as CryptoKeyPair;
   * const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new Uint8Array(32));
   * sig.byteLength; // 64
   * ```
   */
  async sign(
    algorithm: AlgorithmIdentifier,
    key: CryptoKey,
    data: BufferSource,
  ): Promise<ArrayBuffer> {
    if (!(this instanceof SubtleCrypto)) throw new TypeError('Illegal invocation');
    _checkCryptoAvailable();
    const alg = _normalizeAlgorithm(algorithm);
    _requireCryptoKey(key);
    const input = _toUint8Array(data);

    if (alg.name === 'Ed25519') {
      if (key.algorithm.name !== 'Ed25519' || key.type !== 'private') {
        throw _webCryptoError('InvalidAccessError', 'Ed25519 sign requires an Ed25519 private key');
      }
      if (!key.usages.includes('sign')) {
        throw _webCryptoError('InvalidAccessError', 'CryptoKey does not allow sign');
      }
      return _toArrayBuffer(openssl.ed25519Sign(_pkeyPtr(key), input));
    }
    if (alg.name === 'ECDSA') {
      const hashName = _normalizeHashName(alg.hash, 'ECDSA hash');
      if (key.algorithm.name !== 'ECDSA' || key.type !== 'private') {
        throw _webCryptoError('InvalidAccessError', 'ECDSA sign requires an ECDSA private key');
      }
      if (!key.usages.includes('sign')) {
        throw _webCryptoError('InvalidAccessError', 'CryptoKey does not allow sign');
      }
      const hashAlg = _digestAlgorithm(hashName);
      const hash = openssl.digest(hashAlg, input);
      const der = openssl.ecdsaSign(hash, _pkeyPtr(key));
      return _toArrayBuffer(_derSigToRaw(der, _ecCoordSize(key)));
    }
    if (alg.name === 'RSA-PSS') {
      const saltLen = _enforceUnsignedLong(alg.saltLength, 'RSA-PSS saltLength');
      if (key.algorithm.name !== 'RSA-PSS' || key.type !== 'private') {
        throw _webCryptoError('InvalidAccessError', 'RSA-PSS sign requires an RSA-PSS private key');
      }
      if (!key.usages.includes('sign')) {
        throw _webCryptoError('InvalidAccessError', 'CryptoKey does not allow sign');
      }
      const hashName = _normalizeHashName(key.algorithm.hash, 'RSA-PSS hash');
      const hashAlg = _digestAlgorithm(hashName);
      const modBits = key.algorithm.modulusLength;
      if (modBits !== undefined) {
        const hashBytes = _DIGEST_BYTE_LENGTH[hashName]!;
        const maxSaltLen = Math.ceil((modBits - 1) / 8) - hashBytes - 2;
        if (saltLen > maxSaltLen) {
          throw _webCryptoError(
            'OperationError',
            `RSA-PSS saltLength (${saltLen}) exceeds maximum (${maxSaltLen})`,
          );
        }
      }
      try {
        return _toArrayBuffer(openssl.rsaPssSign(_pkeyPtr(key), hashAlg, saltLen, input));
      } catch (err) {
        throw _webCryptoError(
          'OperationError',
          err instanceof Error ? err.message : 'RSA-PSS sign failed',
        );
      }
    }
    if (alg.name === 'RSASSA-PKCS1-v1_5') {
      if (key.algorithm.name !== 'RSASSA-PKCS1-v1_5' || key.type !== 'private') {
        throw _webCryptoError(
          'InvalidAccessError',
          'RSASSA-PKCS1-v1_5 sign requires an RSASSA-PKCS1-v1_5 private key',
        );
      }
      if (!key.usages.includes('sign')) {
        throw _webCryptoError('InvalidAccessError', 'CryptoKey does not allow sign');
      }
      const hashName = _normalizeHashName(key.algorithm.hash, 'RSASSA-PKCS1-v1_5 hash');
      const hashAlg = _digestAlgorithm(hashName);
      try {
        return _toArrayBuffer(openssl.rsaPkcs1Sign(_pkeyPtr(key), hashAlg, input));
      } catch (err) {
        throw _webCryptoError(
          'OperationError',
          err instanceof Error ? err.message : 'RSASSA-PKCS1-v1_5 sign failed',
        );
      }
    }
    if (alg.name === 'HMAC') {
      if (key.algorithm.name !== 'HMAC' || key.type !== 'secret') {
        throw _webCryptoError('InvalidAccessError', 'HMAC sign requires an HMAC secret key');
      }
      if (!key.usages.includes('sign')) {
        throw _webCryptoError('InvalidAccessError', 'CryptoKey does not allow sign');
      }
      const hash = _digestAlgorithm(_normalizeHashName(key.algorithm.hash, 'HMAC hash'));
      const mac = openssl.hmac(hash, _keyData(key), input);
      return _toArrayBuffer(mac);
    }
    throw _webCryptoError('NotSupportedError', 'sign: unsupported algorithm "' + alg.name + '"');
  }

  /**
   * Verify `signature` for `data` with `key`.
   *
   * Returns `false` for a valid algorithm/key combination with an invalid
   * signature (including mismatched `RSA-PSS` `saltLength`). Key or algorithm
   * mismatches reject with `InvalidAccessError`. HMAC comparison is
   * constant-time.
   *
   * ```ts no_run
   * const key = await crypto.subtle.importKey('raw', new Uint8Array(32), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
   * const data = new TextEncoder().encode('payload');
   * const mac = await crypto.subtle.sign('HMAC', key, data);
   * await crypto.subtle.verify('HMAC', key, mac, data); // true
   * ```
   */
  async verify(
    algorithm: AlgorithmIdentifier,
    key: CryptoKey,
    signature: BufferSource,
    data: BufferSource,
  ): Promise<boolean> {
    if (!(this instanceof SubtleCrypto)) throw new TypeError('Illegal invocation');
    _checkCryptoAvailable();
    const alg = _normalizeAlgorithm(algorithm);
    _requireCryptoKey(key);
    const sig = _toUint8Array(signature, 'signature');
    const input = _toUint8Array(data, 'data');

    if (alg.name === 'Ed25519') {
      if (key.algorithm.name !== 'Ed25519' || key.type !== 'public') {
        throw _webCryptoError(
          'InvalidAccessError',
          'Ed25519 verify requires an Ed25519 public key',
        );
      }
      if (!key.usages.includes('verify')) {
        throw _webCryptoError('InvalidAccessError', 'CryptoKey does not allow verify');
      }
      if (sig.byteLength !== 64) return false;
      return openssl.ed25519Verify(_pkeyPtr(key), sig, input);
    }
    if (alg.name === 'ECDSA') {
      const hashName = _normalizeHashName(alg.hash, 'ECDSA hash');
      if (key.algorithm.name !== 'ECDSA' || key.type !== 'public') {
        throw _webCryptoError('InvalidAccessError', 'ECDSA verify requires an ECDSA public key');
      }
      if (!key.usages.includes('verify')) {
        throw _webCryptoError('InvalidAccessError', 'CryptoKey does not allow verify');
      }
      const hashAlg = _digestAlgorithm(hashName);
      const hash = openssl.digest(hashAlg, input);
      let derSig: Uint8Array;
      try {
        derSig = _rawSigToDer(sig, _ecCoordSize(key));
      } catch {
        return false;
      }
      return openssl.ecdsaVerify(hash, derSig, _pkeyPtr(key));
    }
    if (alg.name === 'RSA-PSS') {
      const saltLen = _enforceUnsignedLong(alg.saltLength, 'RSA-PSS saltLength');
      if (key.algorithm.name !== 'RSA-PSS' || key.type !== 'public') {
        throw _webCryptoError(
          'InvalidAccessError',
          'RSA-PSS verify requires an RSA-PSS public key',
        );
      }
      if (!key.usages.includes('verify')) {
        throw _webCryptoError('InvalidAccessError', 'CryptoKey does not allow verify');
      }
      const hashName = _normalizeHashName(key.algorithm.hash, 'RSA-PSS hash');
      const hashAlg = _digestAlgorithm(hashName);
      const modBits = key.algorithm.modulusLength;
      if (modBits !== undefined) {
        const hashBytes = _DIGEST_BYTE_LENGTH[hashName]!;
        const maxSaltLen = Math.ceil((modBits - 1) / 8) - hashBytes - 2;
        if (saltLen > maxSaltLen || sig.byteLength !== Math.ceil(modBits / 8)) {
          return false;
        }
      }
      return openssl.rsaPssVerify(_pkeyPtr(key), hashAlg, sig, input, saltLen);
    }
    if (alg.name === 'RSASSA-PKCS1-v1_5') {
      if (key.algorithm.name !== 'RSASSA-PKCS1-v1_5' || key.type !== 'public') {
        throw _webCryptoError(
          'InvalidAccessError',
          'RSASSA-PKCS1-v1_5 verify requires an RSASSA-PKCS1-v1_5 public key',
        );
      }
      if (!key.usages.includes('verify')) {
        throw _webCryptoError('InvalidAccessError', 'CryptoKey does not allow verify');
      }
      const hashName = _normalizeHashName(key.algorithm.hash, 'RSASSA-PKCS1-v1_5 hash');
      const hashAlg = _digestAlgorithm(hashName);
      return openssl.rsaPkcs1Verify(_pkeyPtr(key), hashAlg, sig, input);
    }
    if (alg.name === 'HMAC') {
      if (key.algorithm.name !== 'HMAC' || key.type !== 'secret') {
        throw _webCryptoError('InvalidAccessError', 'HMAC verify requires an HMAC secret key');
      }
      if (!key.usages.includes('verify')) {
        throw _webCryptoError('InvalidAccessError', 'CryptoKey does not allow verify');
      }
      const hash = _digestAlgorithm(_normalizeHashName(key.algorithm.hash, 'HMAC hash'));
      const expected = openssl.hmac(hash, _keyData(key), input);
      return _bytesEqual(expected, sig);
    }
    throw _webCryptoError('NotSupportedError', 'verify: unsupported algorithm "' + alg.name + '"');
  }

  /**
   * Encrypt `data` with `key`.
   *
   * Supported algorithms are `AES-GCM`, `AES-CBC`, `AES-CTR`, and `RSA-OAEP`.
   * The key must allow the `encrypt` usage and match the algorithm.
   *
   * ```ts no_run
   * const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
   * const iv = crypto.getRandomValues(new Uint8Array(12));
   * const box = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key as CryptoKey, new TextEncoder().encode('hi'));
   * ```
   */
  async encrypt(
    algorithm: AlgorithmIdentifier,
    key: CryptoKey,
    data: BufferSource,
  ): Promise<ArrayBuffer> {
    if (!(this instanceof SubtleCrypto)) throw new TypeError('Illegal invocation');
    _checkCryptoAvailable();
    const alg = _normalizeAlgorithm(algorithm);
    _requireCryptoKey(key);
    const input = _toUint8Array(data);
    if (!key.usages.includes('encrypt')) {
      throw _webCryptoError('InvalidAccessError', 'CryptoKey does not allow encrypt');
    }
    return _toArrayBuffer(_encryptPayload(alg, key, input, false));
  }

  /**
   * Decrypt `data` with `key`.
   *
   * Supported algorithms are `AES-GCM`, `AES-CBC`, `AES-CTR`, and `RSA-OAEP`.
   * Authentication or padding failures reject with `OperationError`.
   *
   * ```ts no_run
   * const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']) as CryptoKey;
   * const iv = crypto.getRandomValues(new Uint8Array(12));
   * const box = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode('hi'));
   * const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, box);
   * ```
   */
  async decrypt(
    algorithm: AlgorithmIdentifier,
    key: CryptoKey,
    data: BufferSource,
  ): Promise<ArrayBuffer> {
    if (!(this instanceof SubtleCrypto)) throw new TypeError('Illegal invocation');
    _checkCryptoAvailable();
    const alg = _normalizeAlgorithm(algorithm);
    _requireCryptoKey(key);
    const input = _toUint8Array(data);
    if (!key.usages.includes('decrypt')) {
      throw _webCryptoError('InvalidAccessError', 'CryptoKey does not allow decrypt');
    }
    return _toArrayBuffer(_decryptPayload(alg, key, input, false));
  }

  /**
   * Import key material and return a `CryptoKey`.
   *
   * Supports `raw`, `pkcs8`, `spki`, and `jwk` across AES (`AES-GCM`,
   * `AES-CBC`, `AES-CTR`, `AES-KW`), `HMAC`, `PBKDF2`, `HKDF`, RSA
   * (`RSA-OAEP`, `RSA-PSS`, `RSASSA-PKCS1-v1_5`), EC (`ECDSA`, `ECDH`),
   * `Ed25519`, and `X25519`. Validates JWK `ext`, `key_ops`, `use`, `alg`,
   * `crv`, key-pair consistency, and public/private usages per spec.
   *
   * ```ts no_run
   * const secret = crypto.getRandomValues(new Uint8Array(32));
   * const key = await crypto.subtle.importKey('raw', secret, 'AES-GCM', false, ['encrypt', 'decrypt']);
   * ```
   */
  async importKey(
    format: KeyFormat,
    keyData: BufferSource | JsonWebKey,
    algorithm: AlgorithmIdentifier,
    extractable: boolean,
    keyUsages: KeyUsage[],
  ): Promise<CryptoKey> {
    if (!(this instanceof SubtleCrypto)) throw new TypeError('Illegal invocation');
    _checkCryptoAvailable();
    const alg = _normalizeAlgorithm(algorithm);
    const usages = _validateKeyUsagesSequence(keyUsages);
    const isExtractable = Boolean(extractable);

    if (format === 'jwk') {
      if (
        keyData === null ||
        typeof keyData !== 'object' ||
        ArrayBuffer.isView(keyData) ||
        keyData instanceof ArrayBuffer
      ) {
        throw new TypeError('importKey: JWK keyData must be a JsonWebKey object');
      }
      const jwk = keyData as JsonWebKey;

      if (alg.name === 'Ed25519' || alg.name === 'X25519') {
        const isPrivate = jwk.d !== undefined;
        const allowedUsages =
          alg.name === 'Ed25519'
            ? new Set<KeyUsage>(isPrivate ? ['sign'] : ['verify'])
            : new Set<KeyUsage>(isPrivate ? ['deriveKey', 'deriveBits'] : []);
        _assertUsagesAllowed(usages, allowedUsages, alg.name);
        if (isPrivate) _assertNonEmptyUsages(usages, alg.name);
        if (jwk.kty !== 'OKP') {
          throw _webCryptoError('DataError', `importKey: ${alg.name} JWK requires kty "OKP"`);
        }
        if (jwk.crv !== alg.name) {
          throw _webCryptoError(
            'DataError',
            `importKey: ${alg.name} JWK crv must be "${alg.name}"`,
          );
        }
        if (
          alg.name === 'Ed25519' &&
          jwk.alg !== undefined &&
          jwk.alg !== 'Ed25519' &&
          jwk.alg !== 'EdDSA'
        ) {
          throw _webCryptoError('DataError', `importKey: invalid Ed25519 JWK alg "${jwk.alg}"`);
        }
        _validateJwkCommon(jwk, alg.name === 'Ed25519' ? 'sig' : 'enc', isExtractable, usages);
        if (typeof jwk.x !== 'string') {
          throw _webCryptoError('DataError', `importKey: ${alg.name} JWK requires "x" field`);
        }
        const x = _jwkBytes(jwk.x, 'x');
        if (x.byteLength !== 32) {
          throw _webCryptoError('DataError', `importKey: ${alg.name} JWK x must be 32 bytes`);
        }
        let pkey: object;
        try {
          if (isPrivate) {
            if (typeof jwk.d !== 'string') {
              throw _webCryptoError('DataError', `importKey: ${alg.name} JWK "d" must be a string`);
            }
            const d = _jwkBytes(jwk.d, 'd');
            if (d.byteLength !== 32) {
              throw _webCryptoError('DataError', `importKey: ${alg.name} JWK d must be 32 bytes`);
            }
            pkey =
              alg.name === 'Ed25519'
                ? openssl.evpPkeyImportRawPrivateEd25519(d)
                : openssl.evpPkeyImportRawPrivateX25519(d);
            const derivedPub =
              alg.name === 'Ed25519'
                ? openssl.evpPkeyExportRawPublicEd25519(pkey)
                : openssl.evpPkeyExportRawPublicX25519(pkey);
            if (!_bytesEqual(derivedPub, x)) {
              openssl.evpPkeyFree(pkey);
              throw _webCryptoError(
                'DataError',
                `importKey: ${alg.name} JWK public "x" does not match private "d"`,
              );
            }
          } else {
            pkey =
              alg.name === 'Ed25519'
                ? openssl.evpPkeyImportRawPublicEd25519(x)
                : openssl.evpPkeyImportRawPublicX25519(x);
          }
        } catch (err) {
          if (err instanceof DOMException) throw err;
          throw _webCryptoError(
            'DataError',
            err instanceof Error ? err.message : `Malformed ${alg.name} JWK`,
          );
        }
        return _createCryptoKey(
          isPrivate ? 'private' : 'public',
          isExtractable,
          { name: alg.name },
          usages,
          null,
          pkey,
        );
      }

      if (alg.name === 'ECDSA' || alg.name === 'ECDH') {
        const namedCurve = _validateNamedCurve(alg.namedCurve, alg.name);
        const isPrivate = jwk.d !== undefined;
        const allowedUsages =
          alg.name === 'ECDSA'
            ? new Set<KeyUsage>(isPrivate ? ['sign'] : ['verify'])
            : new Set<KeyUsage>(isPrivate ? ['deriveKey', 'deriveBits'] : []);
        _assertUsagesAllowed(usages, allowedUsages, alg.name);
        if (isPrivate) _assertNonEmptyUsages(usages, alg.name);
        if (jwk.kty !== 'EC') {
          throw _webCryptoError('DataError', `importKey: ${alg.name} JWK requires kty "EC"`);
        }
        if (jwk.crv !== namedCurve) {
          throw _webCryptoError(
            'DataError',
            `importKey: JWK crv "${String(jwk.crv)}" does not match namedCurve "${namedCurve}"`,
          );
        }
        _validateJwkCommon(jwk, alg.name === 'ECDSA' ? 'sig' : 'enc', isExtractable, usages);
        if (typeof jwk.x !== 'string' || typeof jwk.y !== 'string') {
          throw _webCryptoError('DataError', 'importKey: JWK kty="EC" requires "x" and "y" fields');
        }
        const coordSize = openssl.ecdsaCoordSize(namedCurve);
        const x = _jwkBytes(jwk.x, 'x');
        const y = _jwkBytes(jwk.y, 'y');
        if (x.byteLength !== coordSize || y.byteLength !== coordSize) {
          throw _webCryptoError(
            'DataError',
            `importKey: ${namedCurve} JWK x and y must each be exactly ${coordSize} bytes`,
          );
        }
        let d: Uint8Array | undefined;
        if (isPrivate) {
          if (typeof jwk.d !== 'string') {
            throw _webCryptoError('DataError', 'importKey: EC JWK "d" must be a string');
          }
          d = _jwkBytes(jwk.d, 'd');
          if (d.byteLength !== coordSize) {
            throw _webCryptoError(
              'DataError',
              `importKey: ${namedCurve} JWK d must be exactly ${coordSize} bytes`,
            );
          }
        }
        let pkey: object;
        try {
          pkey = openssl.evpPkeyImportEcJwk(namedCurve, x, y, d);
        } catch (err) {
          throw _webCryptoError(
            'DataError',
            err instanceof Error ? err.message : 'Malformed EC JWK',
          );
        }
        return _createCryptoKey(
          isPrivate ? 'private' : 'public',
          isExtractable,
          { name: alg.name, namedCurve },
          usages,
          null,
          pkey,
        );
      }

      if (_isRsaAlgorithm(alg.name)) {
        const hashName = _normalizeHashName(alg.hash, `${alg.name} hash`);
        const isPrivate = jwk.d !== undefined;
        const allowedUsages =
          alg.name === 'RSA-OAEP'
            ? new Set<KeyUsage>(isPrivate ? ['decrypt', 'unwrapKey'] : ['encrypt', 'wrapKey'])
            : new Set<KeyUsage>(isPrivate ? ['sign'] : ['verify']);
        _assertUsagesAllowed(usages, allowedUsages, alg.name);
        if (isPrivate) _assertNonEmptyUsages(usages, alg.name);
        if (jwk.kty !== 'RSA') {
          throw _webCryptoError('DataError', `importKey: ${alg.name} JWK requires kty "RSA"`);
        }
        const expectedAlg = _rsaJwkAlg(alg.name, hashName);
        if (jwk.alg !== undefined && jwk.alg !== expectedAlg) {
          throw _webCryptoError(
            'DataError',
            `importKey: JWK alg "${jwk.alg}" does not match expected "${expectedAlg}"`,
          );
        }
        _validateJwkCommon(jwk, alg.name === 'RSA-OAEP' ? 'enc' : 'sig', isExtractable, usages);
        if (typeof jwk.n !== 'string' || typeof jwk.e !== 'string') {
          throw _webCryptoError('DataError', 'importKey: RSA JWK requires "n" and "e" fields');
        }
        const nBytes = _jwkBytes(jwk.n, 'n');
        const eBytes = _jwkBytes(jwk.e, 'e');
        if (nBytes.byteLength === 0 || eBytes.byteLength === 0) {
          throw _webCryptoError('DataError', 'importKey: RSA JWK "n" and "e" must not be empty');
        }
        const components: openssl.RsaKeyComponents = { n: nBytes, e: eBytes };
        if (isPrivate) {
          if (
            typeof jwk.d !== 'string' ||
            typeof jwk.p !== 'string' ||
            typeof jwk.q !== 'string' ||
            typeof jwk.dp !== 'string' ||
            typeof jwk.dq !== 'string' ||
            typeof jwk.qi !== 'string'
          ) {
            throw _webCryptoError(
              'DataError',
              'importKey: private RSA JWK requires d, p, q, dp, dq, and qi',
            );
          }
          if (jwk.oth !== undefined) {
            throw _webCryptoError(
              'DataError',
              'importKey: multi-prime RSA JWK (oth) is not supported',
            );
          }
          components.d = _jwkBytes(jwk.d, 'd');
          components.p = _jwkBytes(jwk.p, 'p');
          components.q = _jwkBytes(jwk.q, 'q');
          components.dp = _jwkBytes(jwk.dp, 'dp');
          components.dq = _jwkBytes(jwk.dq, 'dq');
          components.qi = _jwkBytes(jwk.qi, 'qi');
        } else if (
          jwk.p !== undefined ||
          jwk.q !== undefined ||
          jwk.dp !== undefined ||
          jwk.dq !== undefined ||
          jwk.qi !== undefined ||
          jwk.oth !== undefined
        ) {
          throw _webCryptoError(
            'DataError',
            'importKey: public RSA JWK must not contain private CRT fields',
          );
        }
        let pkey: object;
        try {
          pkey = openssl.rsaImportComponents(components);
        } catch (err) {
          throw _webCryptoError(
            'DataError',
            err instanceof Error ? err.message : 'Malformed RSA JWK',
          );
        }
        return _createCryptoKey(
          isPrivate ? 'private' : 'public',
          isExtractable,
          {
            name: alg.name,
            modulusLength: _bitLengthOfBigEndianUnsigned(nBytes),
            publicExponent: new Uint8Array(_stripLeadingZeros(eBytes)),
            hash: { name: hashName },
          },
          usages,
          null,
          pkey,
        );
      }

      if (_isAesAlgorithm(alg.name) || alg.name === 'HMAC') {
        const hashName =
          alg.name === 'HMAC' ? _normalizeHashName(alg.hash, 'HMAC hash') : undefined;
        const allowedUsages =
          alg.name === 'HMAC'
            ? new Set<KeyUsage>(['sign', 'verify'])
            : alg.name === 'AES-KW'
              ? new Set<KeyUsage>(['wrapKey', 'unwrapKey'])
              : new Set<KeyUsage>(['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']);
        _assertUsagesAllowed(usages, allowedUsages, alg.name);
        _assertNonEmptyUsages(usages, alg.name);
        if (jwk.kty !== 'oct') {
          throw _webCryptoError('DataError', `importKey: ${alg.name} JWK requires kty "oct"`);
        }
        if (typeof jwk.k !== 'string') {
          throw _webCryptoError('DataError', 'importKey: JWK missing "k" field');
        }
        const bytes = _jwkBytes(jwk.k, 'k');
        const expectedAlg = _symmetricJwkAlg(alg.name, bytes.byteLength, hashName);
        if (jwk.alg !== undefined && jwk.alg !== expectedAlg) {
          throw _webCryptoError(
            'DataError',
            `importKey: JWK alg "${jwk.alg}" does not match ${expectedAlg}`,
          );
        }
        _validateJwkCommon(jwk, alg.name === 'HMAC' ? 'sig' : 'enc', isExtractable, usages);
        if (alg.name === 'HMAC') {
          return this._importRawHmac(bytes, hashName!, alg.length, isExtractable, usages);
        }
        return _createCryptoKey(
          'secret',
          isExtractable,
          { name: alg.name, length: bytes.byteLength * 8 },
          usages,
          new Uint8Array(bytes),
        );
      }

      throw _webCryptoError('NotSupportedError', `importKey: JWK not supported for "${alg.name}"`);
    }

    const rawBytes = _copyBufferSource(keyData as BufferSource, 'keyData');

    if (format === 'pkcs8') {
      if (alg.name === 'Ed25519' || alg.name === 'X25519') {
        const allowedUsages =
          alg.name === 'Ed25519'
            ? new Set<KeyUsage>(['sign'])
            : new Set<KeyUsage>(['deriveKey', 'deriveBits']);
        _assertUsagesAllowed(usages, allowedUsages, alg.name);
        _assertNonEmptyUsages(usages, alg.name);
        let pkey: object;
        try {
          const seed = _validateOkpPkcs8(
            rawBytes,
            alg.name === 'Ed25519' ? _OID_ED25519 : _OID_X25519,
            alg.name,
          );
          pkey =
            alg.name === 'Ed25519'
              ? openssl.evpPkeyImportRawPrivateEd25519(seed)
              : openssl.evpPkeyImportRawPrivateX25519(seed);
        } catch (err) {
          throw _webCryptoError(
            'DataError',
            err instanceof Error ? err.message : `Malformed ${alg.name} PKCS#8 key data`,
          );
        }
        return _createCryptoKey('private', isExtractable, { name: alg.name }, usages, null, pkey);
      }
      if (_isRsaAlgorithm(alg.name)) {
        const hashName = _normalizeHashName(alg.hash, `${alg.name} hash`);
        const allowedUsages =
          alg.name === 'RSA-OAEP'
            ? new Set<KeyUsage>(['decrypt', 'unwrapKey'])
            : new Set<KeyUsage>(['sign']);
        _assertUsagesAllowed(usages, allowedUsages, alg.name);
        _assertNonEmptyUsages(usages, alg.name);
        let pkey: object;
        let parsed: ReturnType<typeof _rsaParsePkcs8>;
        try {
          parsed = _rsaParsePkcs8(rawBytes);
          pkey = openssl.evpPkeyImportPkcs8(rawBytes);
        } catch (err) {
          throw _webCryptoError(
            'DataError',
            err instanceof Error ? err.message : 'Malformed RSA PKCS#8 key data',
          );
        }
        return _createCryptoKey(
          'private',
          isExtractable,
          {
            name: alg.name,
            modulusLength: _bitLengthOfBigEndianUnsigned(parsed.n),
            publicExponent: new Uint8Array(_stripLeadingZeros(parsed.e)),
            hash: { name: hashName },
          },
          usages,
          null,
          pkey,
        );
      }
      if (alg.name === 'ECDSA' || alg.name === 'ECDH') {
        const namedCurve = _validateNamedCurve(alg.namedCurve, alg.name);
        const allowedUsages =
          alg.name === 'ECDSA'
            ? new Set<KeyUsage>(['sign'])
            : new Set<KeyUsage>(['deriveKey', 'deriveBits']);
        _assertUsagesAllowed(usages, allowedUsages, alg.name);
        _assertNonEmptyUsages(usages, alg.name);
        let pkey: object;
        try {
          _validateEcPkcs8Curve(rawBytes, namedCurve);
          pkey = openssl.evpPkeyImportPkcs8(rawBytes);
        } catch (err) {
          throw _webCryptoError(
            'DataError',
            err instanceof Error ? err.message : 'Malformed EC PKCS#8 key data',
          );
        }
        return _createCryptoKey(
          'private',
          isExtractable,
          { name: alg.name, namedCurve },
          usages,
          null,
          pkey,
        );
      }
      throw _webCryptoError(
        'NotSupportedError',
        `importKey: "pkcs8" format not supported for "${alg.name}"`,
      );
    }

    if (format === 'spki') {
      if (alg.name === 'Ed25519' || alg.name === 'X25519') {
        const allowedUsages =
          alg.name === 'Ed25519' ? new Set<KeyUsage>(['verify']) : new Set<KeyUsage>([]);
        _assertUsagesAllowed(usages, allowedUsages, alg.name);
        let pkey: object;
        try {
          const pubBytes = _validateOkpSpki(
            rawBytes,
            alg.name === 'Ed25519' ? _OID_ED25519 : _OID_X25519,
            alg.name,
          );
          pkey =
            alg.name === 'Ed25519'
              ? openssl.evpPkeyImportRawPublicEd25519(pubBytes)
              : openssl.evpPkeyImportRawPublicX25519(pubBytes);
        } catch (err) {
          throw _webCryptoError(
            'DataError',
            err instanceof Error ? err.message : `Malformed ${alg.name} SPKI key data`,
          );
        }
        return _createCryptoKey('public', isExtractable, { name: alg.name }, usages, null, pkey);
      }
      if (_isRsaAlgorithm(alg.name)) {
        const hashName = _normalizeHashName(alg.hash, `${alg.name} hash`);
        const allowedUsages =
          alg.name === 'RSA-OAEP'
            ? new Set<KeyUsage>(['encrypt', 'wrapKey'])
            : new Set<KeyUsage>(['verify']);
        _assertUsagesAllowed(usages, allowedUsages, alg.name);
        let pkey: object;
        let parsed: ReturnType<typeof _rsaParseSpki>;
        try {
          parsed = _rsaParseSpki(rawBytes);
          pkey = openssl.evpPkeyImportSpkiRsa(rawBytes);
        } catch (err) {
          throw _webCryptoError(
            'DataError',
            err instanceof Error ? err.message : 'Malformed RSA SPKI key data',
          );
        }
        return _createCryptoKey(
          'public',
          isExtractable,
          {
            name: alg.name,
            modulusLength: _bitLengthOfBigEndianUnsigned(parsed.n),
            publicExponent: new Uint8Array(_stripLeadingZeros(parsed.e)),
            hash: { name: hashName },
          },
          usages,
          null,
          pkey,
        );
      }
      if (alg.name === 'ECDSA' || alg.name === 'ECDH') {
        const expectedCurve = _validateNamedCurve(alg.namedCurve, alg.name);
        const allowedUsages =
          alg.name === 'ECDSA' ? new Set<KeyUsage>(['verify']) : new Set<KeyUsage>([]);
        _assertUsagesAllowed(usages, allowedUsages, alg.name);
        let pkey: object;
        let namedCurve: string;
        try {
          ({ pkey, namedCurve } = openssl.evpPkeyImportSpki(rawBytes));
        } catch (err) {
          throw _webCryptoError(
            'DataError',
            err instanceof Error ? err.message : 'Malformed SPKI key data',
          );
        }
        if (expectedCurve !== namedCurve) {
          openssl.evpPkeyFree(pkey);
          throw _webCryptoError(
            'DataError',
            `importKey: SPKI curve (${namedCurve}) does not match algorithm.namedCurve (${expectedCurve})`,
          );
        }
        return _createCryptoKey(
          'public',
          isExtractable,
          { name: alg.name, namedCurve },
          usages,
          null,
          pkey,
        );
      }
      throw _webCryptoError(
        'NotSupportedError',
        `importKey: "spki" format not supported for "${alg.name}"`,
      );
    }

    if (format !== 'raw') {
      throw _webCryptoError(
        'NotSupportedError',
        `importKey: unsupported format "${String(format)}"; supported: "raw", "pkcs8", "spki", "jwk"`,
      );
    }

    if (alg.name === 'Ed25519' || alg.name === 'X25519') {
      const allowedUsages =
        alg.name === 'Ed25519' ? new Set<KeyUsage>(['verify']) : new Set<KeyUsage>([]);
      _assertUsagesAllowed(usages, allowedUsages, alg.name);
      if (rawBytes.byteLength !== 32) {
        throw _webCryptoError('DataError', `${alg.name} raw public key must be 32 bytes`);
      }
      let pkey: object;
      try {
        pkey =
          alg.name === 'Ed25519'
            ? openssl.evpPkeyImportRawPublicEd25519(rawBytes)
            : openssl.evpPkeyImportRawPublicX25519(rawBytes);
      } catch (err) {
        throw _webCryptoError(
          'DataError',
          err instanceof Error ? err.message : `Malformed ${alg.name} raw public key`,
        );
      }
      return _createCryptoKey('public', isExtractable, { name: alg.name }, usages, null, pkey);
    }
    if (alg.name === 'ECDSA' || alg.name === 'ECDH') {
      const namedCurve = _validateNamedCurve(alg.namedCurve, alg.name);
      const allowedUsages =
        alg.name === 'ECDSA' ? new Set<KeyUsage>(['verify']) : new Set<KeyUsage>([]);
      _assertUsagesAllowed(usages, allowedUsages, alg.name);
      let pkey: object;
      try {
        pkey = openssl.evpPkeyImportRawEc(namedCurve, rawBytes);
      } catch (err) {
        throw _webCryptoError(
          'DataError',
          err instanceof Error ? err.message : `Malformed ${alg.name} raw public key`,
        );
      }
      return _createCryptoKey(
        'public',
        isExtractable,
        { name: alg.name, namedCurve },
        usages,
        null,
        pkey,
      );
    }
    if (alg.name === 'HMAC') {
      const hashName = _normalizeHashName(alg.hash, 'HMAC hash');
      _assertUsagesAllowed(usages, new Set<KeyUsage>(['sign', 'verify']), 'HMAC');
      _assertNonEmptyUsages(usages, 'HMAC');
      return this._importRawHmac(rawBytes, hashName, alg.length, isExtractable, usages);
    }
    if (_isAesAlgorithm(alg.name)) {
      const allowedUsages =
        alg.name === 'AES-KW'
          ? new Set<KeyUsage>(['wrapKey', 'unwrapKey'])
          : new Set<KeyUsage>(['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']);
      _assertUsagesAllowed(usages, allowedUsages, alg.name);
      _assertNonEmptyUsages(usages, alg.name);
      if (rawBytes.byteLength !== 16 && rawBytes.byteLength !== 24 && rawBytes.byteLength !== 32) {
        throw _webCryptoError('DataError', `${alg.name}: key must be 128, 192, or 256 bits`);
      }
      return _createCryptoKey(
        'secret',
        isExtractable,
        { name: alg.name, length: rawBytes.byteLength * 8 },
        usages,
        rawBytes,
      );
    }
    if (alg.name === 'PBKDF2' || alg.name === 'HKDF') {
      if (isExtractable) {
        throw _webCryptoError('SyntaxError', `${alg.name} keys cannot be extractable`);
      }
      _assertUsagesAllowed(usages, new Set<KeyUsage>(['deriveBits', 'deriveKey']), alg.name);
      _assertNonEmptyUsages(usages, alg.name);
      return _createCryptoKey('secret', false, { name: alg.name }, usages, rawBytes);
    }
    throw _webCryptoError('NotSupportedError', 'importKey: unsupported algorithm: ' + alg.name);
  }

  /** @internal */
  private _importRawHmac(
    bytes: Uint8Array,
    hashName: string,
    explicitLength: number | undefined,
    extractable: boolean,
    usages: KeyUsage[],
  ): CryptoKey {
    let length = bytes.byteLength * 8;
    if (length === 0) {
      throw _webCryptoError('DataError', 'HMAC key data must not be empty');
    }
    if (explicitLength !== undefined) {
      const requested = _enforceUnsignedLong(explicitLength, 'HMAC length');
      if (requested > length || requested <= length - 8) {
        throw _webCryptoError(
          'DataError',
          `HMAC length (${requested}) is incompatible with key byte length (${bytes.byteLength})`,
        );
      }
      length = requested;
    }
    return _createCryptoKey(
      'secret',
      extractable,
      { name: 'HMAC', hash: { name: hashName }, length },
      usages,
      new Uint8Array(bytes),
    );
  }

  /**
   * Export `key` in the requested format (`"raw"`, `"pkcs8"`, `"spki"`, or `"jwk"`).
   *
   * `jwk` returns a `JsonWebKey` object; all other formats return an
   * `ArrayBuffer`. Non-extractable keys reject with `InvalidAccessError`.
   *
   * ```ts no_run
   * const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
   * const raw = await crypto.subtle.exportKey('raw', key as CryptoKey) as ArrayBuffer;
   * raw.byteLength; // 32
   * ```
   */
  async exportKey(format: KeyFormat, key: CryptoKey): Promise<ArrayBuffer | JsonWebKey> {
    if (!(this instanceof SubtleCrypto)) throw new TypeError('Illegal invocation');
    _checkCryptoAvailable();
    _requireCryptoKey(key);
    if (!key.extractable) {
      throw _webCryptoError('InvalidAccessError', 'CryptoKey is not extractable');
    }
    const algName = key.algorithm.name;

    if (format === 'jwk') {
      if (algName === 'Ed25519' || algName === 'X25519') {
        const x =
          algName === 'Ed25519'
            ? openssl.evpPkeyExportRawPublicEd25519(_pkeyPtr(key))
            : openssl.evpPkeyExportRawPublicX25519(_pkeyPtr(key));
        const jwk: JsonWebKey = {
          kty: 'OKP',
          crv: algName,
          x: encodeBase64Url(x),
          key_ops: [...key.usages],
          ext: key.extractable,
        };
        if (algName === 'Ed25519') {
          jwk.alg = 'Ed25519';
        }
        if (key.type === 'private') {
          const d =
            algName === 'Ed25519'
              ? openssl.evpPkeyExportRawPrivateEd25519(_pkeyPtr(key))
              : openssl.evpPkeyExportRawPrivateX25519(_pkeyPtr(key));
          jwk.d = encodeBase64Url(d);
        }
        return jwk;
      }
      if (_isRsaAlgorithm(algName)) {
        const hashName = _normalizeHashName(key.algorithm.hash, `${algName} hash`);
        const jwkAlg = _rsaJwkAlg(algName, hashName);
        if (key.type === 'public') {
          const { n, e } = _rsaParseSpki(openssl.evpPkeyExportSpkiRsa(_pkeyPtr(key)));
          return {
            kty: 'RSA',
            alg: jwkAlg,
            n: encodeBase64Url(n),
            e: encodeBase64Url(e),
            key_ops: [...key.usages],
            ext: key.extractable,
          };
        }
        const { n, e, d, p, q, dp, dq, qi } = _rsaParsePkcs8(
          openssl.evpPkeyExportPkcs8(_pkeyPtr(key)),
        );
        return {
          kty: 'RSA',
          alg: jwkAlg,
          n: encodeBase64Url(n),
          e: encodeBase64Url(e),
          d: encodeBase64Url(d),
          p: encodeBase64Url(p),
          q: encodeBase64Url(q),
          dp: encodeBase64Url(dp),
          dq: encodeBase64Url(dq),
          qi: encodeBase64Url(qi),
          key_ops: [...key.usages],
          ext: key.extractable,
        };
      }
      if (algName === 'ECDSA' || algName === 'ECDH') {
        const namedCurve = key.algorithm.namedCurve ?? 'P-256';
        const { x, y } = openssl.ecPublicKeyCoords(_pkeyPtr(key), namedCurve);
        const jwk: JsonWebKey = {
          kty: 'EC',
          crv: namedCurve,
          x: encodeBase64Url(x),
          y: encodeBase64Url(y),
          key_ops: [...key.usages],
          ext: key.extractable,
        };
        if (key.type === 'private') {
          const d = openssl.ecPrivateKeyD(_pkeyPtr(key), openssl.ecdsaCoordSize(namedCurve));
          jwk.d = encodeBase64Url(d);
        }
        return jwk;
      }
      if (_isAesAlgorithm(algName) || algName === 'HMAC') {
        const keyBytes = _keyData(key);
        const jwkAlg = _symmetricJwkAlg(algName, keyBytes.byteLength, key.algorithm.hash?.name);
        return {
          kty: 'oct',
          k: encodeBase64Url(keyBytes),
          alg: jwkAlg,
          key_ops: [...key.usages],
          ext: key.extractable,
        };
      }
      throw _webCryptoError(
        'NotSupportedError',
        `exportKey: JWK not supported for algorithm ${algName}`,
      );
    }

    if (format === 'pkcs8') {
      if (key.type !== 'private') {
        throw _webCryptoError('InvalidAccessError', 'exportKey: pkcs8 requires a private key');
      }
      return _toArrayBuffer(openssl.evpPkeyExportPkcs8(_pkeyPtr(key)));
    }

    if (format === 'spki') {
      if (key.type !== 'public') {
        throw _webCryptoError('InvalidAccessError', 'exportKey: spki requires a public key');
      }
      if (algName === 'Ed25519' || algName === 'X25519') {
        return _toArrayBuffer(openssl.evpPkeyExportSpkiDer(_pkeyPtr(key)));
      }
      if (_isRsaAlgorithm(algName)) {
        return _toArrayBuffer(openssl.evpPkeyExportSpkiRsa(_pkeyPtr(key)));
      }
      if (algName === 'ECDSA' || algName === 'ECDH') {
        const namedCurve = key.algorithm.namedCurve ?? 'P-256';
        return _toArrayBuffer(openssl.evpPkeyExportSpki(_pkeyPtr(key), namedCurve));
      }
      throw _webCryptoError(
        'NotSupportedError',
        `exportKey: "spki" format not supported for "${algName}"`,
      );
    }

    if (format === 'raw') {
      if (algName === 'Ed25519') {
        if (key.type !== 'public') {
          throw _webCryptoError(
            'InvalidAccessError',
            'exportKey: raw Ed25519 requires a public key',
          );
        }
        return _toArrayBuffer(openssl.evpPkeyExportRawPublicEd25519(_pkeyPtr(key)));
      }
      if (algName === 'X25519') {
        if (key.type !== 'public') {
          throw _webCryptoError(
            'InvalidAccessError',
            'exportKey: raw X25519 requires a public key',
          );
        }
        return _toArrayBuffer(openssl.evpPkeyExportRawPublicX25519(_pkeyPtr(key)));
      }
      if (algName === 'ECDSA' || algName === 'ECDH') {
        if (key.type !== 'public') {
          throw _webCryptoError(
            'InvalidAccessError',
            `exportKey: raw ${algName} requires a public key`,
          );
        }
        return _toArrayBuffer(
          openssl.evpPkeyExportRawEc(_pkeyPtr(key), key.algorithm.namedCurve ?? 'P-256'),
        );
      }
      if (_isAesAlgorithm(algName) || algName === 'HMAC') {
        return _toArrayBuffer(_keyData(key));
      }
      throw _webCryptoError(
        'NotSupportedError',
        `exportKey: "raw" format not supported for "${algName}"`,
      );
    }

    throw _webCryptoError(
      'NotSupportedError',
      `exportKey: unsupported format "${String(format)}"; supported: "raw", "pkcs8", "spki", "jwk"`,
    );
  }

  /**
   * Generate a new symmetric `CryptoKey` or asymmetric `CryptoKeyPair`.
   *
   * Symmetric algorithms (`AES-GCM`, `AES-CBC`, `AES-CTR`, `AES-KW`, `HMAC`)
   * return a single `CryptoKey`. Asymmetric algorithms (`RSA-OAEP`, `RSA-PSS`,
   * `RSASSA-PKCS1-v1_5`, `ECDSA`, `ECDH`, `Ed25519`, `X25519`) return a
   * `CryptoKeyPair` whose public key is always `extractable: true` and whose
   * private key usages must be non-empty (`SyntaxError` otherwise).
   *
   * ```ts no_run
   * const pair = await crypto.subtle.generateKey(
   *   { name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
   *   true,
   *   ['encrypt', 'decrypt'],
   * ) as CryptoKeyPair;
   * pair.publicKey.extractable; // true
   * ```
   */
  async generateKey(
    algorithm: AlgorithmIdentifier,
    extractable: boolean,
    keyUsages: KeyUsage[],
  ): Promise<CryptoKey | CryptoKeyPair> {
    if (!(this instanceof SubtleCrypto)) throw new TypeError('Illegal invocation');
    _checkCryptoAvailable();
    const alg = _normalizeAlgorithm(algorithm);
    const usages = _validateKeyUsagesSequence(keyUsages);
    const isExtractable = Boolean(extractable);

    if (alg.name === 'Ed25519' || alg.name === 'X25519') {
      const allowedUsages =
        alg.name === 'Ed25519'
          ? new Set<KeyUsage>(['sign', 'verify'])
          : new Set<KeyUsage>(['deriveKey', 'deriveBits']);
      _assertUsagesAllowed(usages, allowedUsages, alg.name);
      const privateUsages =
        alg.name === 'Ed25519'
          ? usages.filter((u) => u === 'sign')
          : usages.filter((u) => u === 'deriveKey' || u === 'deriveBits');
      const publicUsages = alg.name === 'Ed25519' ? usages.filter((u) => u === 'verify') : [];
      _assertNonEmptyUsages(privateUsages, alg.name);
      const pkeyFull =
        alg.name === 'Ed25519' ? openssl.evpPkeyGenerateEd25519() : openssl.evpPkeyGenerateX25519();
      let pkeyPub: object;
      try {
        pkeyPub =
          alg.name === 'Ed25519'
            ? openssl.evpPkeyImportRawPublicEd25519(openssl.evpPkeyExportRawPublicEd25519(pkeyFull))
            : openssl.evpPkeyImportRawPublicX25519(openssl.evpPkeyExportRawPublicX25519(pkeyFull));
      } catch (err) {
        openssl.evpPkeyFree(pkeyFull);
        throw err;
      }
      const algoDescriptor: KeyAlgorithm = { name: alg.name };
      const privateKey = _createCryptoKey(
        'private',
        isExtractable,
        algoDescriptor,
        privateUsages,
        null,
        pkeyFull,
      );
      const publicKey = _createCryptoKey(
        'public',
        true,
        algoDescriptor,
        publicUsages,
        null,
        pkeyPub,
      );
      return { privateKey, publicKey };
    }

    if (alg.name === 'ECDH' || alg.name === 'ECDSA') {
      const allowedUsages =
        alg.name === 'ECDH'
          ? new Set<KeyUsage>(['deriveKey', 'deriveBits'])
          : new Set<KeyUsage>(['sign', 'verify']);
      _assertUsagesAllowed(usages, allowedUsages, alg.name);
      const namedCurve = _validateNamedCurve(alg.namedCurve, alg.name);
      const privateUsages =
        alg.name === 'ECDH'
          ? usages.filter((u) => u === 'deriveKey' || u === 'deriveBits')
          : usages.filter((u) => u === 'sign');
      const publicUsages = alg.name === 'ECDSA' ? usages.filter((u) => u === 'verify') : [];
      _assertNonEmptyUsages(privateUsages, alg.name);
      const pkeyFull = openssl.evpPkeyGenerateEc(namedCurve);
      let pkeyPub: object;
      try {
        const spki = openssl.evpPkeyExportSpki(pkeyFull, namedCurve);
        ({ pkey: pkeyPub } = openssl.evpPkeyImportSpki(spki));
      } catch (err) {
        openssl.evpPkeyFree(pkeyFull);
        throw err;
      }
      const algoDescriptor: KeyAlgorithm = { name: alg.name, namedCurve };
      const privateKey = _createCryptoKey(
        'private',
        isExtractable,
        algoDescriptor,
        privateUsages,
        null,
        pkeyFull,
      );
      const publicKey = _createCryptoKey(
        'public',
        true,
        algoDescriptor,
        publicUsages,
        null,
        pkeyPub,
      );
      return { privateKey, publicKey };
    }

    if (_isRsaAlgorithm(alg.name)) {
      const hashName = _normalizeHashName(alg.hash, `${alg.name} hash`);
      const allowedUsages =
        alg.name === 'RSA-OAEP'
          ? new Set<KeyUsage>(['encrypt', 'decrypt', 'wrapKey', 'unwrapKey'])
          : new Set<KeyUsage>(['sign', 'verify']);
      _assertUsagesAllowed(usages, allowedUsages, alg.name);
      const modulusLength = _enforceUnsignedLong(alg.modulusLength, `${alg.name} modulusLength`);
      const rawExponent = alg.publicExponent;
      if (!(rawExponent instanceof Uint8Array)) {
        throw new TypeError(`${alg.name}: publicExponent must be a Uint8Array`);
      }
      if (modulusLength < 256 || modulusLength % 8 !== 0) {
        throw _webCryptoError(
          'OperationError',
          `${alg.name}: modulusLength must be at least 256 and a multiple of 8`,
        );
      }
      const trimmedExp = _stripLeadingZeros(rawExponent);
      if (rawExponent.byteLength === 0 || trimmedExp.byteLength > 4) {
        throw _webCryptoError('OperationError', `${alg.name}: unsupported publicExponent`);
      }
      let exponentNum = 0;
      for (let i = 0; i < trimmedExp.byteLength; i++) {
        exponentNum = exponentNum * 256 + trimmedExp[i]!;
      }
      if (exponentNum < 3 || exponentNum % 2 === 0 || exponentNum > 0xffffffff) {
        throw _webCryptoError(
          'OperationError',
          `${alg.name}: publicExponent must be an odd integer >= 3`,
        );
      }
      const privateUsages =
        alg.name === 'RSA-OAEP'
          ? usages.filter((u) => u === 'decrypt' || u === 'unwrapKey')
          : usages.filter((u) => u === 'sign');
      const publicUsages =
        alg.name === 'RSA-OAEP'
          ? usages.filter((u) => u === 'encrypt' || u === 'wrapKey')
          : usages.filter((u) => u === 'verify');
      _assertNonEmptyUsages(privateUsages, alg.name);
      const publicExponent = new Uint8Array(trimmedExp);
      let pkeyFull: object;
      try {
        pkeyFull = openssl.evpPkeyGenerateRsa(modulusLength, exponentNum);
      } catch (err) {
        throw _webCryptoError(
          'OperationError',
          err instanceof Error ? err.message : `${alg.name} key generation failed`,
        );
      }
      let pkeyPub: object;
      try {
        const spki = openssl.evpPkeyExportSpkiRsa(pkeyFull);
        pkeyPub = openssl.evpPkeyImportSpkiRsa(spki);
      } catch (err) {
        openssl.evpPkeyFree(pkeyFull);
        throw err;
      }
      const rsaAlgo: KeyAlgorithm = {
        name: alg.name,
        modulusLength,
        publicExponent,
        hash: { name: hashName },
      };
      const privateKey = _createCryptoKey(
        'private',
        isExtractable,
        rsaAlgo,
        privateUsages,
        null,
        pkeyFull,
      );
      const publicKey = _createCryptoKey('public', true, rsaAlgo, publicUsages, null, pkeyPub);
      return { privateKey, publicKey };
    }

    if (alg.name === 'HMAC') {
      const hashName = _normalizeHashName(alg.hash, 'HMAC hash');
      _assertUsagesAllowed(usages, new Set<KeyUsage>(['sign', 'verify']), 'HMAC');
      const defaultLength = _HMAC_BLOCK_SIZE_BITS[hashName]!;
      let keyLength = defaultLength;
      if (alg.length !== undefined) {
        keyLength = _enforceUnsignedLong(alg.length, 'HMAC length');
        if (keyLength === 0) {
          throw _webCryptoError('OperationError', 'HMAC: length must be greater than 0');
        }
      }
      _assertNonEmptyUsages(usages, 'HMAC');
      const keyLen = Math.ceil(keyLength / 8);
      const buf = new ArrayBuffer(keyLen);
      openssl.randBytes(buf, keyLen);
      return _createCryptoKey(
        'secret',
        isExtractable,
        { name: 'HMAC', hash: { name: hashName }, length: keyLength },
        usages,
        new Uint8Array(buf),
      );
    }

    if (_isAesAlgorithm(alg.name)) {
      const allowedUsages =
        alg.name === 'AES-KW'
          ? new Set<KeyUsage>(['wrapKey', 'unwrapKey'])
          : new Set<KeyUsage>(['encrypt', 'decrypt', 'wrapKey', 'unwrapKey']);
      _assertUsagesAllowed(usages, allowedUsages, alg.name);
      const length = _enforceUnsignedShort(alg.length, `${alg.name} length`);
      if (length !== 128 && length !== 192 && length !== 256) {
        throw _webCryptoError('OperationError', `${alg.name}: key length must be 128, 192, or 256`);
      }
      _assertNonEmptyUsages(usages, alg.name);
      const keyLen = length / 8;
      const buf = new ArrayBuffer(keyLen);
      openssl.randBytes(buf, keyLen);
      return _createCryptoKey(
        'secret',
        isExtractable,
        { name: alg.name, length },
        usages,
        new Uint8Array(buf),
      );
    }

    throw _webCryptoError('NotSupportedError', 'generateKey: unsupported algorithm: ' + alg.name);
  }

  /**
   * Derive raw bits from `baseKey`.
   *
   * Supported algorithms are `ECDH`, `X25519`, `PBKDF2`, and `HKDF`. `baseKey`
   * must match the derivation algorithm and include the `deriveBits` usage.
   *
   * ```ts no_run
   * const password = await crypto.subtle.importKey('raw', new TextEncoder().encode('hunter2'), 'PBKDF2', false, ['deriveBits']);
   * const salt = crypto.getRandomValues(new Uint8Array(16));
   * const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations: 100_000, hash: 'SHA-256' }, password, 256);
   * ```
   */
  async deriveBits(
    algorithm: AlgorithmIdentifier,
    baseKey: CryptoKey,
    length?: number | null,
  ): Promise<ArrayBuffer> {
    if (!(this instanceof SubtleCrypto)) throw new TypeError('Illegal invocation');
    _checkCryptoAvailable();
    const alg = _normalizeAlgorithm(algorithm);
    return _toArrayBuffer(_deriveBitsCore(alg, baseKey, length, 'deriveBits'));
  }

  /**
   * Derive a new `CryptoKey` from `baseKey`.
   *
   * Supported derivation algorithms are `ECDH`, `X25519`, `PBKDF2`, and
   * `HKDF`. Supported derived key types are `AES-GCM`, `AES-CBC`, `AES-CTR`,
   * `AES-KW`, `HMAC`, `HKDF`, and `PBKDF2`. `baseKey` must allow the
   * `deriveKey` usage. When `derivedKeyType` is `HMAC` without an explicit
   * `length`, the default length is the hash block size (512 bits for
   * SHA-1/SHA-256, 1024 bits for SHA-384/SHA-512).
   *
   * ```ts no_run
   * const password = await crypto.subtle.importKey('raw', new TextEncoder().encode('hunter2'), 'PBKDF2', false, ['deriveKey']);
   * const salt = crypto.getRandomValues(new Uint8Array(16));
   * const aes = await crypto.subtle.deriveKey(
   *   { name: 'PBKDF2', salt, iterations: 100_000, hash: 'SHA-256' },
   *   password,
   *   { name: 'AES-GCM', length: 256 },
   *   false,
   *   ['encrypt', 'decrypt'],
   * );
   * ```
   */
  async deriveKey(
    algorithm: AlgorithmIdentifier,
    baseKey: CryptoKey,
    derivedKeyType: AlgorithmIdentifier,
    extractable: boolean,
    keyUsages: KeyUsage[],
  ): Promise<CryptoKey> {
    if (!(this instanceof SubtleCrypto)) throw new TypeError('Illegal invocation');
    _checkCryptoAvailable();
    const alg = _normalizeAlgorithm(algorithm);
    const derivedAlg = _normalizeAlgorithm(derivedKeyType);
    const usages = _validateKeyUsagesSequence(keyUsages);

    let lengthBits: number | null;
    if (derivedAlg.name === 'HMAC') {
      const hashName = _normalizeHashName(derivedAlg.hash, 'HMAC hash');
      if (derivedAlg.length !== undefined) {
        lengthBits = _enforceUnsignedLong(derivedAlg.length, 'HMAC length');
        if (lengthBits === 0) {
          throw _webCryptoError(
            'OperationError',
            'HMAC: derived key length must be greater than 0',
          );
        }
      } else {
        lengthBits = _HMAC_BLOCK_SIZE_BITS[hashName]!;
      }
    } else if (_isAesAlgorithm(derivedAlg.name)) {
      const len = _enforceUnsignedShort(derivedAlg.length, `${derivedAlg.name} length`);
      if (len !== 128 && len !== 192 && len !== 256) {
        throw _webCryptoError(
          'OperationError',
          `${derivedAlg.name}: key length must be 128, 192, or 256`,
        );
      }
      lengthBits = len;
    } else if (derivedAlg.name === 'HKDF' || derivedAlg.name === 'PBKDF2') {
      lengthBits = null;
    } else {
      throw _webCryptoError(
        'NotSupportedError',
        'deriveKey: unsupported derivedKeyType: ' + derivedAlg.name,
      );
    }

    const derivedBytes = _deriveBitsCore(alg, baseKey, lengthBits, 'deriveKey');
    return this.importKey('raw', derivedBytes, derivedAlg, extractable, usages);
  }

  /**
   * Export and encrypt `key` with `wrappingKey`.
   *
   * Supported wrapping algorithms are `RSA-OAEP`, `AES-CTR`, `AES-KW`,
   * `AES-GCM`, and `AES-CBC`. The wrapping key must allow `wrapKey`, and `key`
   * must be extractable.
   *
   * ```ts no_run
   * const kek = await crypto.subtle.generateKey({ name: 'AES-KW', length: 256 }, false, ['wrapKey', 'unwrapKey']) as CryptoKey;
   * const dek = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']) as CryptoKey;
   * const wrapped = await crypto.subtle.wrapKey('raw', dek, kek, 'AES-KW');
   * ```
   */
  async wrapKey(
    format: KeyFormat,
    key: CryptoKey,
    wrappingKey: CryptoKey,
    wrapAlgorithm: AlgorithmIdentifier,
  ): Promise<ArrayBuffer> {
    if (!(this instanceof SubtleCrypto)) throw new TypeError('Illegal invocation');
    _checkCryptoAvailable();
    _requireCryptoKey(key, 'key');
    _requireCryptoKey(wrappingKey, 'wrappingKey');
    const alg = _normalizeAlgorithm(wrapAlgorithm);
    if (!key.extractable) {
      throw _webCryptoError('InvalidAccessError', 'wrapKey: key is not extractable');
    }
    if (!wrappingKey.usages.includes('wrapKey')) {
      throw _webCryptoError('InvalidAccessError', 'wrappingKey does not allow wrapKey');
    }
    const exported = await this.exportKey(format, key);
    const keyBytes =
      format === 'jwk'
        ? new TextEncoder().encode(JSON.stringify(exported))
        : new Uint8Array(exported as ArrayBuffer);
    return _toArrayBuffer(_encryptPayload(alg, wrappingKey, keyBytes, true));
  }

  /**
   * Decrypt wrapped key material and import the result.
   *
   * Supported unwrapping algorithms are `RSA-OAEP`, `AES-CTR`, `AES-KW`,
   * `AES-GCM`, and `AES-CBC`. Supported formats are `raw`, `jwk`, `pkcs8`, and
   * `spki`. The unwrapping key must allow `unwrapKey`.
   *
   * ```ts no_run
   * const dek = await crypto.subtle.unwrapKey('raw', wrapped, kek, 'AES-KW', 'AES-GCM', false, ['decrypt']);
   * ```
   */
  async unwrapKey(
    format: KeyFormat,
    wrappedKey: BufferSource,
    unwrappingKey: CryptoKey,
    unwrapAlgorithm: AlgorithmIdentifier,
    unwrappedKeyAlgorithm: AlgorithmIdentifier,
    extractable: boolean,
    keyUsages: KeyUsage[],
  ): Promise<CryptoKey> {
    if (!(this instanceof SubtleCrypto)) throw new TypeError('Illegal invocation');
    _checkCryptoAvailable();
    const alg = _normalizeAlgorithm(unwrapAlgorithm);
    const unwrappedAlg = _normalizeAlgorithm(unwrappedKeyAlgorithm);
    _requireCryptoKey(unwrappingKey, 'unwrappingKey');
    const wrappedBytes = _copyBufferSource(wrappedKey, 'wrappedKey');
    const usages = _validateKeyUsagesSequence(keyUsages);

    if (!unwrappingKey.usages.includes('unwrapKey')) {
      throw _webCryptoError('InvalidAccessError', 'unwrappingKey does not allow unwrapKey');
    }
    const decrypted = _decryptPayload(alg, unwrappingKey, wrappedBytes, true);

    if (format === 'raw' || format === 'pkcs8' || format === 'spki') {
      return this.importKey(format, decrypted, unwrappedAlg, extractable, usages);
    }
    if (format === 'jwk') {
      let jwk: JsonWebKey;
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(decrypted);
        jwk = JSON.parse(text) as JsonWebKey;
      } catch {
        throw _webCryptoError('DataError', 'unwrapKey: unwrapped JWK is not valid UTF-8 JSON');
      }
      return this.importKey('jwk', jwk, unwrappedAlg, extractable, usages);
    }
    throw _webCryptoError('NotSupportedError', `unwrapKey: unsupported format "${String(format)}"`);
  }
}

patchWebIdlInterface(SubtleCrypto, {
  tag: 'SubtleCrypto',
  constructorLength: 0,
  enumerablePrototypeMembers: [
    'encrypt',
    'decrypt',
    'sign',
    'verify',
    'digest',
    'generateKey',
    'deriveKey',
    'deriveBits',
    'importKey',
    'exportKey',
    'wrapKey',
    'unwrapKey',
  ],
  memberLengths: {
    encrypt: 3,
    decrypt: 3,
    sign: 3,
    verify: 4,
    digest: 2,
    generateKey: 3,
    deriveKey: 5,
    deriveBits: 2,
    importKey: 5,
    exportKey: 2,
    wrapKey: 4,
    unwrapKey: 7,
  },
});

// ---------------------------------------------------------------------------
// Crypto (globalThis.crypto)
// ---------------------------------------------------------------------------
/**
 * The Web Crypto interface whose singleton instance is installed as `globalThis.crypto`.
 *
 * `Crypto` provides synchronous random byte generation, random UUID creation,
 * and the asynchronous `subtle` cryptography surface. Calling `new Crypto()`
 * directly throws a `TypeError`.
 *
 * ```ts no_run
 * const nonce = crypto.getRandomValues(new Uint8Array(16));
 * const requestId = crypto.randomUUID();
 * const fingerprint = await crypto.subtle.digest('SHA-256', nonce);
 * ```
 */
export class Crypto {
  #subtle: SubtleCrypto;

  /**
   * Internal constructor; user code accesses the global `crypto` instance.
   *
   * @internal
   */
  constructor(token?: symbol) {
    if (token !== _INTERNAL_CONSTRUCT) {
      throw new TypeError('Illegal constructor');
    }
    this.#subtle = new SubtleCrypto(_INTERNAL_CONSTRUCT);
  }

  /**
   * Asynchronous Web Crypto operation surface (`SubtleCrypto`).
   */
  get subtle(): SubtleCrypto {
    return this.#subtle;
  }

  /**
   * Fill `typedArray` with cryptographically strong random bytes.
   *
   * Returns the same array view. Only the view's byte slice is filled. Throws
   * `TypeMismatchError` for non-integer typed arrays and `QuotaExceededError`
   * for views larger than 65,536 bytes.
   *
   * ```ts no_run
   * const iv = crypto.getRandomValues(new Uint8Array(12));
   * ```
   */
  getRandomValues<T extends ArrayBufferView>(typedArray: T): T {
    if (!(this instanceof Crypto)) throw new TypeError('Illegal invocation');
    if (arguments.length < 1) {
      throw new TypeError('getRandomValues requires 1 argument');
    }
    _checkCryptoAvailable();
    if (
      !(
        typedArray instanceof Int8Array ||
        typedArray instanceof Uint8Array ||
        typedArray instanceof Uint8ClampedArray ||
        typedArray instanceof Int16Array ||
        typedArray instanceof Uint16Array ||
        typedArray instanceof Int32Array ||
        typedArray instanceof Uint32Array ||
        typedArray instanceof BigInt64Array ||
        typedArray instanceof BigUint64Array
      )
    ) {
      throw _webCryptoError(
        'TypeMismatchError',
        'getRandomValues: argument must be an integer typed array',
      );
    }
    if (typedArray.byteLength > 65536) {
      throw new QuotaExceededError('getRandomValues: quota exceeded (max 65536 bytes)');
    }
    if (typedArray.byteLength === 0) {
      return typedArray;
    }
    if (typedArray.byteOffset === 0 && typedArray.byteLength === typedArray.buffer.byteLength) {
      openssl.randBytes(typedArray.buffer as ArrayBuffer, typedArray.byteLength);
    } else {
      const tmp = new ArrayBuffer(typedArray.byteLength);
      openssl.randBytes(tmp, typedArray.byteLength);
      new Uint8Array(typedArray.buffer, typedArray.byteOffset, typedArray.byteLength).set(
        new Uint8Array(tmp),
      );
    }
    return typedArray;
  }

  /**
   * Return a version 4 random UUID string.
   *
   * Randomness comes from `libcrypto` via `fino:uuid`.
   *
   * ```ts no_run
   * crypto.randomUUID(); // "8b4bd1ab-..."
   * ```
   */
  randomUUID(): string {
    if (!(this instanceof Crypto)) throw new TypeError('Illegal invocation');
    _checkCryptoAvailable();
    return _uuidV4().toString();
  }
}

patchWebIdlInterface(Crypto, {
  tag: 'Crypto',
  constructorLength: 0,
  enumerablePrototypeMembers: ['subtle', 'getRandomValues', 'randomUUID'],
  memberLengths: {
    getRandomValues: 1,
    randomUUID: 0,
  },
});

/**
 * Web Crypto global singleton backed by OpenSSL.
 *
 * ```ts no_run
 * const bytes = crypto.getRandomValues(new Uint8Array(8));
 * const id = crypto.randomUUID();
 * ```
 */
export const crypto: Crypto = new Crypto(_INTERNAL_CONSTRUCT);

// Register structured-clone support and install globals if not already bound.
_registerCryptoKeyCloneHelper({
  isCryptoKey: (value: object) => value instanceof CryptoKey,
  cloneCryptoKey: (value: object) => _cloneCryptoKey(value as CryptoKey),
});

if (!Object.prototype.hasOwnProperty.call(globalThis, 'crypto')) {
  Object.defineProperty(globalThis, 'crypto', {
    get() {
      return crypto;
    },
    enumerable: true,
    configurable: true,
  });
}
if (!Object.prototype.hasOwnProperty.call(globalThis, 'Crypto')) {
  Object.defineProperty(globalThis, 'Crypto', {
    value: Crypto,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}
if (!Object.prototype.hasOwnProperty.call(globalThis, 'SubtleCrypto')) {
  Object.defineProperty(globalThis, 'SubtleCrypto', {
    value: SubtleCrypto,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}
if (!Object.prototype.hasOwnProperty.call(globalThis, 'CryptoKey')) {
  Object.defineProperty(globalThis, 'CryptoKey', {
    value: CryptoKey,
    writable: true,
    enumerable: false,
    configurable: true,
  });
}

/**
 * Whether the OpenSSL `libcrypto` backend loaded successfully.
 *
 * When `false`, crypto methods throw instead of attempting unavailable FFI calls.
 *
 * ```ts no_run
 * if (!cryptoAvailable) console.warn('crypto disabled');
 * ```
 */
export const cryptoAvailable = openssl.cryptoAvailable;
