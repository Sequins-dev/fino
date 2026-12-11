/**
 * internal:openssl/crypto — OpenSSL `libcrypto` FFI bindings and owning `EvpKey`.
 *
 * Provides cryptographic primitives (random bytes, SHA digests, streaming
 * `IncrementalDigest`, HMAC, AES-GCM/AES-CBC/AES-CTR/AES-KW ciphers, PBKDF2,
 * HKDF, and EC/RSA/Ed25519/X25519 key operations) backed by OpenSSL
 * `libcrypto`. Importing this module never loads `libssl`.
 *
 * Prefer the owning `EvpKey` class (which implements `[Symbol.dispose]()`) over
 * raw `EVP_PKEY*` pointers in new code. Legacy procedural `evpPkey*` / `ecdsa*`
 * / `ed25519*` / `rsa*` helpers remain exported as thin delegates for
 * compatibility.
 *
 * @internal
 */
import { encodeHex } from 'fino:bytes';
import { Pointer } from 'fino:ffi';
import { cstr } from 'internal:ffi/marshal';
import { randomOverride } from 'internal:runtime/random';
import {
  clearErrorQueue,
  getErrorString,
  isCryptoAvailable,
  ptrPtrBuf,
  requireCrypto,
  type CryptoLibrary,
} from './loader.ts';

export { getErrorString, isCryptoAvailable } from './loader.ts';

/**
 * Whether `libcrypto` was loaded successfully.
 *
 * Evaluating this flag loads `libcrypto` only and never touches `libssl`.
 *
 * @internal
 */
export const cryptoAvailable = isCryptoAvailable();

/**
 * Result returned by symmetric encryption helpers.
 *
 * GCM ciphers return both ciphertext and an authentication tag. CBC ciphers do
 * not authenticate and therefore return `tag: null`. Callers must pass the tag
 * back to `cipherDecrypt()` for GCM decryption and should treat a missing or
 * mismatched tag as an authentication failure.
 *
 * @internal
 */
export interface CipherResult {
  /** Encrypted payload bytes (including padding for CBC; payload only for GCM). */
  ciphertext: Uint8Array;
  /** Authentication tag for GCM ciphers, or `null` for CBC ciphers. */
  tag: Uint8Array | null;
}

/** Raw big-endian RSA key components accepted by `EvpKey.importRsaComponents()` and `rsaImportComponents()`. @internal */
export interface RsaKeyComponents {
  n: Uint8Array;
  e: Uint8Array;
  d?: Uint8Array;
  p?: Uint8Array;
  q?: Uint8Array;
  dp?: Uint8Array;
  dq?: Uint8Array;
  qi?: Uint8Array;
}

type DigestAlgorithm = 'sha-1' | 'sha-256' | 'sha-384' | 'sha-512';
type CipherAlgorithm =
  | 'aes-128-gcm'
  | 'aes-192-gcm'
  | 'aes-256-gcm'
  | 'aes-128-cbc'
  | 'aes-192-cbc'
  | 'aes-256-cbc'
  | 'aes-128-ctr'
  | 'aes-192-ctr'
  | 'aes-256-ctr';

// ---------------------------------------------------------------------------
// Digest size table — avoids EVP_MD_size / EVP_MD_get_size API differences
// ---------------------------------------------------------------------------
const _digestSize: Record<DigestAlgorithm, number> = {
  'sha-1': 20,
  'sha-256': 32,
  'sha-384': 48,
  'sha-512': 64,
};

function _normalizeDigestAlgorithm(algorithm: string): DigestAlgorithm {
  switch (algorithm.toLowerCase()) {
    case 'sha-1':
    case 'sha-256':
    case 'sha-384':
    case 'sha-512':
      return algorithm.toLowerCase() as DigestAlgorithm;
    default:
      throw new Error(`Unsupported digest algorithm: ${algorithm}`);
  }
}

const _mdCache: Partial<Record<DigestAlgorithm, object>> = {};

function _getMd(algorithm: DigestAlgorithm): object {
  const cached = _mdCache[algorithm];
  if (cached !== undefined) return cached;
  const lib = requireCrypto();
  let md: object;
  switch (algorithm) {
    case 'sha-1':
      md = lib.symbols.EVP_sha1();
      break;
    case 'sha-256':
      md = lib.symbols.EVP_sha256();
      break;
    case 'sha-384':
      md = lib.symbols.EVP_sha384();
      break;
    case 'sha-512':
      md = lib.symbols.EVP_sha512();
      break;
    default:
      throw new Error(`Unsupported digest algorithm: ${algorithm}`);
  }
  _mdCache[algorithm] = md;
  return md;
}

function _normalizeCipherAlgorithm(algorithm: string): CipherAlgorithm {
  switch (algorithm) {
    case 'aes-128-gcm':
    case 'aes-192-gcm':
    case 'aes-256-gcm':
    case 'aes-128-cbc':
    case 'aes-192-cbc':
    case 'aes-256-cbc':
    case 'aes-128-ctr':
    case 'aes-192-ctr':
    case 'aes-256-ctr':
      return algorithm;
    default:
      throw new Error('Unsupported cipher: ' + algorithm);
  }
}

// ---------------------------------------------------------------------------
// Random
// ---------------------------------------------------------------------------
/**
 * Fill an ArrayBuffer with cryptographically random bytes.
 *
 * Writes `len` bytes starting at byte 0 of `buf` using OpenSSL `RAND_bytes()`
 * (or the Realm's injected deterministic random override when active).
 *
 * @internal
 */
export function randBytes(buf: ArrayBuffer, len: number): void {
  const source = randomOverride();
  if (source !== null) {
    source.fillBytes(new Uint8Array(buf, 0, len));
    return;
  }
  const rc = requireCrypto().symbols.RAND_bytes(buf, len);
  if (rc !== 1) throw new Error('RAND_bytes failed: ' + getErrorString());
}

// ---------------------------------------------------------------------------
// Digest
// ---------------------------------------------------------------------------
// Realm-local reusable scratch buffers and EVP contexts for synchronous one-shot calls.
// Single-threaded Realm execution guarantees these synchronous helpers cannot re-enter.
const _outlenBuf = new ArrayBuffer(4);
const _outlenView = new DataView(_outlenBuf);
const _finalLenBuf = new ArrayBuffer(4);
const _finalLenView = new DataView(_finalLenBuf);
const _finalBuf = new ArrayBuffer(32);
const _finalU8 = new Uint8Array(_finalBuf);
const _hmacOutBuf = new ArrayBuffer(64);
const _hmacOutU8 = new Uint8Array(_hmacOutBuf);

let _scratchMdCtx: object | null = null;
let _scratchCipherCtx: object | null = null;

function _acquireMdCtx(lib: CryptoLibrary): object {
  if (_scratchMdCtx === null) {
    const ctx = lib.symbols.EVP_MD_CTX_new();
    if (ctx === null) throw new Error('EVP_MD_CTX_new failed');
    _scratchMdCtx = ctx;
    return ctx;
  }
  return _scratchMdCtx;
}

function _resetMdCtx(lib: CryptoLibrary, ctx: object): void {
  clearErrorQueue();
  if (lib.symbols.EVP_MD_CTX_reset(ctx) !== 1) {
    _scratchMdCtx = null;
    lib.symbols.EVP_MD_CTX_free(ctx);
  }
}

function _acquireCipherCtx(lib: CryptoLibrary): object {
  if (_scratchCipherCtx === null) {
    const ctx = lib.symbols.EVP_CIPHER_CTX_new();
    if (ctx === null) throw new Error('EVP_CIPHER_CTX_new failed');
    _scratchCipherCtx = ctx;
    return ctx;
  }
  return _scratchCipherCtx;
}

function _resetCipherCtx(lib: CryptoLibrary, ctx: object): void {
  if (lib.symbols.EVP_CIPHER_CTX_reset(ctx) !== 1) {
    _scratchCipherCtx = null;
    lib.symbols.EVP_CIPHER_CTX_free(ctx);
  }
}

/**
 * Compute a one-shot message digest (`sha-1`, `sha-256`, `sha-384`, `sha-512`).
 *
 * @internal
 */
export function digest(algorithm: string, data: Uint8Array): Uint8Array {
  const lib = requireCrypto();
  const normalized = _normalizeDigestAlgorithm(algorithm);
  const md = _getMd(normalized);
  const size = _digestSize[normalized];
  const ctx = _acquireMdCtx(lib);
  try {
    let rc = lib.symbols.EVP_DigestInit_ex(ctx, md, null);
    if (rc !== 1) throw new Error('EVP_DigestInit_ex failed: ' + getErrorString());
    rc = lib.symbols.EVP_DigestUpdate(ctx, data, data.byteLength);
    if (rc !== 1) throw new Error('EVP_DigestUpdate failed');
    const outBuf = new ArrayBuffer(size);
    rc = lib.symbols.EVP_DigestFinal_ex(ctx, outBuf, _outlenBuf);
    if (rc !== 1) throw new Error('EVP_DigestFinal_ex failed');
    return new Uint8Array(outBuf);
  } catch (err) {
    _resetMdCtx(lib, ctx);
    throw err;
  }
}

/**
 * An incremental message digest backed by a single OpenSSL `EVP_MD_CTX`.
 *
 * Implements `[Symbol.dispose]()` so callers can use `using` or call `close()`
 * explicitly to release native memory.
 *
 * @internal
 */
export class IncrementalDigest {
  #lib: CryptoLibrary;
  #ctx: object | null;
  #size: number;

  constructor(algorithm: string) {
    const lib = requireCrypto();
    const normalized = _normalizeDigestAlgorithm(algorithm);
    const md = _getMd(normalized);
    this.#lib = lib;
    this.#size = _digestSize[normalized];
    const ctx = lib.symbols.EVP_MD_CTX_new();
    if (ctx === null) throw new Error('EVP_MD_CTX_new failed');
    this.#ctx = ctx;
    if (lib.symbols.EVP_DigestInit_ex(ctx, md, null) !== 1) {
      this.close();
      throw new Error('EVP_DigestInit_ex failed: ' + getErrorString());
    }
  }

  /** Digest length in bytes. */
  get size(): number {
    return this.#size;
  }

  /** Feed the next chunk. */
  update(data: Uint8Array): void {
    const ctx = this.#ctx;
    if (ctx === null) throw new Error('IncrementalDigest: already finalized');
    if (data.byteLength === 0) return;
    if (this.#lib.symbols.EVP_DigestUpdate(ctx, data, data.byteLength) !== 1) {
      throw new Error('EVP_DigestUpdate failed');
    }
  }

  /** Finish and return the raw digest bytes, releasing the context. */
  final(): Uint8Array {
    const ctx = this.#ctx;
    if (ctx === null) throw new Error('IncrementalDigest: already finalized');
    const outBuf = new ArrayBuffer(this.#size);
    const rc = this.#lib.symbols.EVP_DigestFinal_ex(ctx, outBuf, _outlenBuf);
    this.close();
    if (rc !== 1) throw new Error('EVP_DigestFinal_ex failed');
    return new Uint8Array(outBuf);
  }

  /** Finish and return the digest as lowercase hex. */
  hex(): string {
    return encodeHex(this.final());
  }

  /** Release the native context; safe to call more than once. */
  close(): void {
    const ctx = this.#ctx;
    if (ctx === null) return;
    this.#ctx = null;
    this.#lib.symbols.EVP_MD_CTX_free(ctx);
  }

  [Symbol.dispose](): void {
    this.close();
  }
}

// ---------------------------------------------------------------------------
// HMAC
// ---------------------------------------------------------------------------
/**
 * Compute a one-shot HMAC over `data` using `key` and a supported digest.
 *
 * @internal
 */
export function hmac(
  algorithm: string,
  key: Uint8Array | ArrayBuffer,
  data: Uint8Array | ArrayBuffer,
): Uint8Array {
  const lib = requireCrypto();
  const md = _getMd(_normalizeDigestAlgorithm(algorithm));
  const keyArr = key instanceof Uint8Array ? key : new Uint8Array(key);
  const dataArr = data instanceof Uint8Array ? data : new Uint8Array(data);
  const result = lib.symbols.HMAC(
    md,
    keyArr,
    keyArr.byteLength,
    dataArr,
    dataArr.byteLength,
    _hmacOutBuf,
    _outlenBuf,
  );
  if (result === null) throw new Error('HMAC failed: ' + getErrorString());
  const len = _outlenView.getUint32(0, true);
  return _hmacOutU8.slice(0, len);
}

// ---------------------------------------------------------------------------
// Cipher — internal helpers and public API
// ---------------------------------------------------------------------------
const _GCM_SET_IVLEN = 9;
const _GCM_GET_TAG = 16;
const _GCM_SET_TAG = 17;
const _EVP_CIPHER_CTX_FLAG_WRAP_ALLOW = 1;

const _cipherCache: Partial<Record<CipherAlgorithm, object>> = {};

function _cipherForAlgorithm(algorithm: CipherAlgorithm): object {
  const cached = _cipherCache[algorithm];
  if (cached !== undefined) return cached;
  const lib = requireCrypto();
  let cipher: object;
  switch (algorithm) {
    case 'aes-128-gcm':
      cipher = lib.symbols.EVP_aes_128_gcm();
      break;
    case 'aes-192-gcm':
      cipher = lib.symbols.EVP_aes_192_gcm();
      break;
    case 'aes-256-gcm':
      cipher = lib.symbols.EVP_aes_256_gcm();
      break;
    case 'aes-128-cbc':
      cipher = lib.symbols.EVP_aes_128_cbc();
      break;
    case 'aes-192-cbc':
      cipher = lib.symbols.EVP_aes_192_cbc();
      break;
    case 'aes-256-cbc':
      cipher = lib.symbols.EVP_aes_256_cbc();
      break;
    case 'aes-128-ctr':
      cipher = lib.symbols.EVP_aes_128_ctr();
      break;
    case 'aes-192-ctr':
      cipher = lib.symbols.EVP_aes_192_ctr();
      break;
    case 'aes-256-ctr':
      cipher = lib.symbols.EVP_aes_256_ctr();
      break;
    default:
      throw new Error('Unsupported cipher: ' + algorithm);
  }
  _cipherCache[algorithm] = cipher;
  return cipher;
}

function _isGCM(algorithm: string): boolean {
  return algorithm.endsWith('-gcm');
}

function _isCTR(algorithm: string): boolean {
  return algorithm.endsWith('-ctr');
}

function _encryptGCM(
  cipher: object,
  key: Uint8Array,
  iv: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array | null,
): CipherResult {
  const lib = requireCrypto();
  const ctx = _acquireCipherCtx(lib);
  try {
    let rc = lib.symbols.EVP_EncryptInit_ex(ctx, cipher, null, null, null);
    if (rc !== 1) throw new Error('EVP_EncryptInit_ex failed: ' + getErrorString());
    rc = lib.symbols.EVP_CIPHER_CTX_ctrl(ctx, _GCM_SET_IVLEN, iv.byteLength, null);
    if (rc !== 1) throw new Error('EVP_CIPHER_CTX_ctrl(SET_IVLEN) failed');
    rc = lib.symbols.EVP_EncryptInit_ex(ctx, null, null, key, iv);
    if (rc !== 1) throw new Error('EVP_EncryptInit_ex(key+iv) failed');
    if (aad && aad.byteLength > 0) {
      rc = lib.symbols.EVP_EncryptUpdate(ctx, null, _outlenBuf, aad, aad.byteLength);
      if (rc !== 1) throw new Error('EVP_EncryptUpdate(AAD) failed');
    }
    const outBuf = new ArrayBuffer(plaintext.byteLength);
    rc = lib.symbols.EVP_EncryptUpdate(ctx, outBuf, _outlenBuf, plaintext, plaintext.byteLength);
    if (rc !== 1) throw new Error('EVP_EncryptUpdate failed');
    const updateLen = _outlenView.getInt32(0, true);
    rc = lib.symbols.EVP_EncryptFinal_ex(ctx, _finalBuf, _finalLenBuf);
    if (rc !== 1) throw new Error('EVP_EncryptFinal_ex failed');
    const finalLen = _finalLenView.getInt32(0, true);
    const tagBuf = new ArrayBuffer(16);
    rc = lib.symbols.EVP_CIPHER_CTX_ctrl(ctx, _GCM_GET_TAG, 16, tagBuf);
    if (rc !== 1) throw new Error('EVP_CIPHER_CTX_ctrl(GET_TAG) failed');
    let ciphertext: Uint8Array;
    if (finalLen === 0 && updateLen === plaintext.byteLength) {
      ciphertext = new Uint8Array(outBuf);
    } else {
      ciphertext = new Uint8Array(updateLen + finalLen);
      ciphertext.set(new Uint8Array(outBuf, 0, updateLen));
      if (finalLen > 0) ciphertext.set(_finalU8.subarray(0, finalLen), updateLen);
    }
    return {
      ciphertext,
      tag: new Uint8Array(tagBuf),
    };
  } finally {
    _resetCipherCtx(lib, ctx);
  }
}

function _encryptCBC(
  cipher: object,
  key: Uint8Array,
  iv: Uint8Array,
  plaintext: Uint8Array,
): CipherResult {
  const lib = requireCrypto();
  const ctx = _acquireCipherCtx(lib);
  try {
    let rc = lib.symbols.EVP_EncryptInit_ex(ctx, cipher, null, key, iv);
    if (rc !== 1) throw new Error('EVP_EncryptInit_ex failed: ' + getErrorString());
    const paddedLen = ((plaintext.byteLength >>> 4) + 1) << 4;
    const out = new Uint8Array(paddedLen);
    rc = lib.symbols.EVP_EncryptUpdate(ctx, out, _outlenBuf, plaintext, plaintext.byteLength);
    if (rc !== 1) throw new Error('EVP_EncryptUpdate failed');
    const updateLen = _outlenView.getInt32(0, true);
    rc = lib.symbols.EVP_EncryptFinal_ex(ctx, out.subarray(updateLen), _finalLenBuf);
    if (rc !== 1) throw new Error('EVP_EncryptFinal_ex failed');
    const finalLen = _finalLenView.getInt32(0, true);
    const totalLen = updateLen + finalLen;
    return {
      ciphertext: totalLen === paddedLen ? out : out.slice(0, totalLen),
      tag: null,
    };
  } finally {
    _resetCipherCtx(lib, ctx);
  }
}

function _decryptGCM(
  cipher: object,
  key: Uint8Array,
  iv: Uint8Array,
  ciphertext: Uint8Array,
  tag: Uint8Array,
  aad: Uint8Array | null,
): Uint8Array {
  const lib = requireCrypto();
  const ctx = _acquireCipherCtx(lib);
  try {
    let rc = lib.symbols.EVP_DecryptInit_ex(ctx, cipher, null, null, null);
    if (rc !== 1) throw new Error('EVP_DecryptInit_ex failed: ' + getErrorString());
    rc = lib.symbols.EVP_CIPHER_CTX_ctrl(ctx, _GCM_SET_IVLEN, iv.byteLength, null);
    if (rc !== 1) throw new Error('EVP_CIPHER_CTX_ctrl(SET_IVLEN) failed');
    rc = lib.symbols.EVP_DecryptInit_ex(ctx, null, null, key, iv);
    if (rc !== 1) throw new Error('EVP_DecryptInit_ex(key+iv) failed');
    rc = lib.symbols.EVP_CIPHER_CTX_ctrl(ctx, _GCM_SET_TAG, tag.byteLength, tag);
    if (rc !== 1) throw new Error('EVP_CIPHER_CTX_ctrl(SET_TAG) failed');
    if (aad && aad.byteLength > 0) {
      rc = lib.symbols.EVP_DecryptUpdate(ctx, null, _outlenBuf, aad, aad.byteLength);
      if (rc !== 1) throw new Error('EVP_DecryptUpdate(AAD) failed');
    }
    const outBuf = new ArrayBuffer(ciphertext.byteLength);
    rc = lib.symbols.EVP_DecryptUpdate(ctx, outBuf, _outlenBuf, ciphertext, ciphertext.byteLength);
    if (rc !== 1) throw new Error('EVP_DecryptUpdate failed');
    const updateLen = _outlenView.getInt32(0, true);
    rc = lib.symbols.EVP_DecryptFinal_ex(ctx, _finalBuf, _finalLenBuf);
    if (rc !== 1) {
      clearErrorQueue();
      throw new Error('AES-GCM decryption failed: authentication tag mismatch');
    }
    const finalLen = _finalLenView.getInt32(0, true);
    if (finalLen === 0 && updateLen === ciphertext.byteLength) {
      return new Uint8Array(outBuf);
    }
    const plaintext = new Uint8Array(updateLen + finalLen);
    plaintext.set(new Uint8Array(outBuf, 0, updateLen));
    if (finalLen > 0) plaintext.set(_finalU8.subarray(0, finalLen), updateLen);
    return plaintext;
  } finally {
    _resetCipherCtx(lib, ctx);
  }
}

function _decryptCBC(
  cipher: object,
  key: Uint8Array,
  iv: Uint8Array,
  ciphertext: Uint8Array,
): Uint8Array {
  const lib = requireCrypto();
  const ctx = _acquireCipherCtx(lib);
  try {
    let rc = lib.symbols.EVP_DecryptInit_ex(ctx, cipher, null, key, iv);
    if (rc !== 1) throw new Error('EVP_DecryptInit_ex failed: ' + getErrorString());
    const out = new Uint8Array(ciphertext.byteLength);
    rc = lib.symbols.EVP_DecryptUpdate(ctx, out, _outlenBuf, ciphertext, ciphertext.byteLength);
    if (rc !== 1) throw new Error('EVP_DecryptUpdate failed');
    const updateLen = _outlenView.getInt32(0, true);
    rc = lib.symbols.EVP_DecryptFinal_ex(ctx, _finalBuf, _finalLenBuf);
    if (rc !== 1) {
      clearErrorQueue();
      throw new Error('EVP_DecryptFinal_ex failed (bad padding or wrong key?)');
    }
    const finalLen = _finalLenView.getInt32(0, true);
    const totalLen = updateLen + finalLen;
    if (finalLen > 0) out.set(_finalU8.subarray(0, finalLen), updateLen);
    return totalLen === ciphertext.byteLength ? out : out.slice(0, totalLen);
  } finally {
    _resetCipherCtx(lib, ctx);
  }
}

function _cryptCTR(cipher: object, key: Uint8Array, iv: Uint8Array, input: Uint8Array): Uint8Array {
  if (input.byteLength === 0) return new Uint8Array(0);
  const lib = requireCrypto();
  const ctx = _acquireCipherCtx(lib);
  try {
    let rc = lib.symbols.EVP_EncryptInit_ex(ctx, cipher, null, key, iv);
    if (rc !== 1) throw new Error('EVP_EncryptInit_ex(CTR) failed: ' + getErrorString());
    const outBuf = new ArrayBuffer(input.byteLength);
    rc = lib.symbols.EVP_EncryptUpdate(ctx, outBuf, _outlenBuf, input, input.byteLength);
    if (rc !== 1) throw new Error('EVP_EncryptUpdate(CTR) failed: ' + getErrorString());
    const updateLen = _outlenView.getInt32(0, true);
    rc = lib.symbols.EVP_EncryptFinal_ex(ctx, _finalBuf, _finalLenBuf);
    if (rc !== 1) throw new Error('EVP_EncryptFinal_ex(CTR) failed: ' + getErrorString());
    const finalLen = _finalLenView.getInt32(0, true);
    if (finalLen === 0 && updateLen === input.byteLength) {
      return new Uint8Array(outBuf);
    }
    const out = new Uint8Array(updateLen + finalLen);
    out.set(new Uint8Array(outBuf, 0, updateLen));
    if (finalLen > 0) out.set(_finalU8.subarray(0, finalLen), updateLen);
    return out;
  } finally {
    _resetCipherCtx(lib, ctx);
  }
}

const _wrapCipherCache: Partial<Record<number, object>> = {};

function _aesWrapCipher(keyBytes: number): object {
  const cached = _wrapCipherCache[keyBytes];
  if (cached !== undefined) return cached;
  const lib = requireCrypto();
  let cipher: object;
  if (keyBytes === 16) cipher = lib.symbols.EVP_aes_128_wrap();
  else if (keyBytes === 24) cipher = lib.symbols.EVP_aes_192_wrap();
  else if (keyBytes === 32) cipher = lib.symbols.EVP_aes_256_wrap();
  else throw new Error(`Invalid AES-KW key length: expected 16, 24, or 32 bytes, got ${keyBytes}`);
  _wrapCipherCache[keyBytes] = cipher;
  return cipher;
}

/**
 * Wrap key material using RFC 3394 AES Key Wrap (`EVP_aes_{128,192,256}_wrap`)
 * with the default RFC 3394 IV (`0xA6A6A6A6A6A6A6A6`).
 *
 * @internal
 */
export function aesKwWrap(key: Uint8Array, plaintext: Uint8Array): Uint8Array {
  if (plaintext.byteLength < 16 || plaintext.byteLength % 8 !== 0) {
    throw new Error(
      `AES-KW plaintext length must be a multiple of 8 bytes and at least 16 bytes (got ${plaintext.byteLength})`,
    );
  }
  const cipher = _aesWrapCipher(key.byteLength);
  const lib = requireCrypto();
  const ctx = lib.symbols.EVP_CIPHER_CTX_new();
  if (ctx === null) throw new Error('EVP_CIPHER_CTX_new failed');
  try {
    lib.symbols.EVP_CIPHER_CTX_set_flags(ctx, _EVP_CIPHER_CTX_FLAG_WRAP_ALLOW);
    const outlenBuf = new ArrayBuffer(4);
    let rc = lib.symbols.EVP_EncryptInit_ex(ctx, cipher, null, key, null);
    if (rc !== 1) throw new Error('EVP_EncryptInit_ex(AES-KW) failed: ' + getErrorString());
    const updateBuf = new ArrayBuffer(plaintext.byteLength + 16);
    rc = lib.symbols.EVP_EncryptUpdate(ctx, updateBuf, outlenBuf, plaintext, plaintext.byteLength);
    if (rc !== 1) throw new Error('EVP_EncryptUpdate(AES-KW) failed: ' + getErrorString());
    const updateLen = new DataView(outlenBuf).getInt32(0, true);
    const finalBuf = new ArrayBuffer(16);
    const finalLenBuf = new ArrayBuffer(4);
    rc = lib.symbols.EVP_EncryptFinal_ex(ctx, finalBuf, finalLenBuf);
    if (rc !== 1) throw new Error('EVP_EncryptFinal_ex(AES-KW) failed: ' + getErrorString());
    const finalLen = new DataView(finalLenBuf).getInt32(0, true);
    const out = new Uint8Array(updateLen + finalLen);
    out.set(new Uint8Array(updateBuf, 0, updateLen));
    if (finalLen > 0) out.set(new Uint8Array(finalBuf, 0, finalLen), updateLen);
    return out;
  } finally {
    lib.symbols.EVP_CIPHER_CTX_free(ctx);
  }
}

/**
 * Unwrap key material using RFC 3394 AES Key Wrap (`EVP_aes_{128,192,256}_wrap`)
 * with the default RFC 3394 IV (`0xA6A6A6A6A6A6A6A6`).
 *
 * @internal
 */
export function aesKwUnwrap(key: Uint8Array, wrapped: Uint8Array): Uint8Array {
  if (wrapped.byteLength < 24 || wrapped.byteLength % 8 !== 0) {
    throw new Error(
      `AES-KW wrapped key length must be a multiple of 8 bytes and at least 24 bytes (got ${wrapped.byteLength})`,
    );
  }
  const cipher = _aesWrapCipher(key.byteLength);
  const lib = requireCrypto();
  const ctx = lib.symbols.EVP_CIPHER_CTX_new();
  if (ctx === null) throw new Error('EVP_CIPHER_CTX_new failed');
  try {
    lib.symbols.EVP_CIPHER_CTX_set_flags(ctx, _EVP_CIPHER_CTX_FLAG_WRAP_ALLOW);
    const outlenBuf = new ArrayBuffer(4);
    let rc = lib.symbols.EVP_DecryptInit_ex(ctx, cipher, null, key, null);
    if (rc !== 1) throw new Error('EVP_DecryptInit_ex(AES-KW) failed: ' + getErrorString());
    const updateBuf = new ArrayBuffer(wrapped.byteLength);
    rc = lib.symbols.EVP_DecryptUpdate(ctx, updateBuf, outlenBuf, wrapped, wrapped.byteLength);
    if (rc !== 1) {
      getErrorString();
      throw new Error('AES-KW unwrap failed (integrity check failed)');
    }
    const updateLen = new DataView(outlenBuf).getInt32(0, true);
    const finalBuf = new ArrayBuffer(16);
    const finalLenBuf = new ArrayBuffer(4);
    rc = lib.symbols.EVP_DecryptFinal_ex(ctx, finalBuf, finalLenBuf);
    if (rc !== 1) {
      getErrorString();
      throw new Error('AES-KW unwrap failed (integrity check failed)');
    }
    const finalLen = new DataView(finalLenBuf).getInt32(0, true);
    const out = new Uint8Array(updateLen + finalLen);
    out.set(new Uint8Array(updateBuf, 0, updateLen));
    if (finalLen > 0) out.set(new Uint8Array(finalBuf, 0, finalLen), updateLen);
    return out;
  } finally {
    lib.symbols.EVP_CIPHER_CTX_free(ctx);
  }
}

const _VALID_GCM_TAG_BYTES = new Set([4, 8, 12, 13, 14, 15, 16]);

function _expectedKeyBytes(algorithm: CipherAlgorithm): number {
  if (algorithm.startsWith('aes-128-')) return 16;
  if (algorithm.startsWith('aes-192-')) return 24;
  return 32;
}

function _validateCipherParams(algorithm: CipherAlgorithm, key: Uint8Array, iv: Uint8Array): void {
  const expectedKeyBytes = _expectedKeyBytes(algorithm);
  if (key.byteLength !== expectedKeyBytes) {
    throw new Error(
      `Invalid key length for ${algorithm}: expected ${expectedKeyBytes} bytes, got ${key.byteLength}`,
    );
  }
  if (_isGCM(algorithm)) {
    if (iv.byteLength < 1) {
      throw new Error(`Invalid IV length for ${algorithm}: IV must not be empty`);
    }
  } else if (iv.byteLength !== 16) {
    throw new Error(`Invalid IV length for ${algorithm}: expected 16 bytes, got ${iv.byteLength}`);
  }
}

/**
 * Encrypt bytes with AES-GCM, AES-CBC, or AES-CTR (128, 192, or 256 bit).
 *
 * @internal
 */
export function cipherEncrypt(
  algorithm: string,
  key: Uint8Array,
  iv: Uint8Array,
  plaintext: Uint8Array,
  aad?: Uint8Array | null,
): CipherResult {
  const normalized = _normalizeCipherAlgorithm(algorithm);
  _validateCipherParams(normalized, key, iv);
  const cipher = _cipherForAlgorithm(normalized);
  if (_isGCM(normalized)) return _encryptGCM(cipher, key, iv, plaintext, aad ?? null);
  if (_isCTR(normalized)) return { ciphertext: _cryptCTR(cipher, key, iv, plaintext), tag: null };
  return _encryptCBC(cipher, key, iv, plaintext);
}

/**
 * Decrypt bytes with AES-GCM, AES-CBC, or AES-CTR (128, 192, or 256 bit).
 *
 * @internal
 */
export function cipherDecrypt(
  algorithm: string,
  key: Uint8Array,
  iv: Uint8Array,
  ciphertext: Uint8Array,
  tag?: Uint8Array | null,
  aad?: Uint8Array | null,
): Uint8Array {
  const normalized = _normalizeCipherAlgorithm(algorithm);
  _validateCipherParams(normalized, key, iv);
  if (_isGCM(normalized)) {
    if (tag == null) throw new Error('AES-GCM decryption requires an authentication tag');
    if (!_VALID_GCM_TAG_BYTES.has(tag.byteLength)) {
      throw new Error(
        `Invalid AES-GCM authentication tag length: expected 4, 8, or 12..16 bytes, got ${tag.byteLength}`,
      );
    }
    const cipher = _cipherForAlgorithm(normalized);
    return _decryptGCM(cipher, key, iv, ciphertext, tag, aad ?? null);
  }
  const cipher = _cipherForAlgorithm(normalized);
  if (_isCTR(normalized)) return _cryptCTR(cipher, key, iv, ciphertext);
  return _decryptCBC(cipher, key, iv, ciphertext);
}

// ---------------------------------------------------------------------------
// Key derivation — PBKDF2 & HKDF
// ---------------------------------------------------------------------------
/**
 * Derive key bytes with PBKDF2-HMAC.
 *
 * @internal
 */
export function pbkdf2(
  password: Uint8Array,
  salt: Uint8Array,
  iterations: number,
  hashAlg: string,
  keyLength: number,
): Uint8Array {
  const lib = requireCrypto();
  const md = _getMd(_normalizeDigestAlgorithm(hashAlg));
  const out = new ArrayBuffer(keyLength);
  const rc = lib.symbols.PKCS5_PBKDF2_HMAC(
    password,
    password.byteLength,
    salt,
    salt.byteLength,
    iterations,
    md,
    keyLength,
    out,
  );
  if (rc !== 1) throw new Error('PKCS5_PBKDF2_HMAC failed: ' + getErrorString());
  return new Uint8Array(out);
}

/**
 * Derive key bytes with HKDF as defined by RFC 5869.
 *
 * @internal
 */
export function hkdf(
  hashAlg: string,
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  keyLength: number,
): Uint8Array {
  const normalized = _normalizeDigestAlgorithm(hashAlg);
  const hashLen = _digestSize[normalized];
  const effectiveSalt = salt.byteLength > 0 ? salt : new Uint8Array(hashLen);
  const prk = hmac(hashAlg, effectiveSalt, ikm);
  const n = Math.ceil(keyLength / hashLen);
  if (n > 255) throw new Error('HKDF: requested key length too large');
  const out = new Uint8Array(keyLength);
  let prev: Uint8Array<ArrayBufferLike> = new Uint8Array(0);
  let offset = 0;
  for (let i = 1; i <= n; i++) {
    const counter = new Uint8Array([i]);
    const input = new Uint8Array(prev.byteLength + info.byteLength + 1);
    input.set(prev);
    input.set(info, prev.byteLength);
    input.set(counter, prev.byteLength + info.byteLength);
    prev = hmac(normalized, prk, input);
    const take = Math.min(hashLen, keyLength - offset);
    out.set(prev.subarray(0, take), offset);
    offset += take;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Curve metadata & low-level EVP helpers
// ---------------------------------------------------------------------------
const _curveNidCache = new Map<string, number>();

function _curveNID(namedCurve: string): number {
  const cached = _curveNidCache.get(namedCurve);
  if (cached !== undefined) return cached;
  const lib = requireCrypto();
  const oidNames: Record<string, string> = {
    'P-256': 'prime256v1',
    'P-384': 'secp384r1',
    'P-521': 'secp521r1',
  };
  const oidName = oidNames[namedCurve] ?? namedCurve;
  const nid = lib.symbols.OBJ_txt2nid(cstr(oidName));
  if (nid === 0) throw new Error(`OBJ_txt2nid: ${oidName} not recognised`);
  _curveNidCache.set(namedCurve, nid);
  return nid;
}

interface _CurveInfo {
  prefix: Uint8Array;
  coordSize: number;
  pointSize: number;
  spkiSize: number;
}

const _CURVE_INFO: Record<string, _CurveInfo> = {
  'P-256': {
    prefix: new Uint8Array([
      48, 89, 48, 19, 6, 7, 42, 134, 72, 206, 61, 2, 1, 6, 8, 42, 134, 72, 206, 61, 3, 1, 7, 3, 66,
      0,
    ]),
    coordSize: 32,
    pointSize: 65,
    spkiSize: 91,
  },
  'P-384': {
    prefix: new Uint8Array([
      48, 118, 48, 16, 6, 7, 42, 134, 72, 206, 61, 2, 1, 6, 5, 43, 129, 4, 0, 34, 3, 98, 0,
    ]),
    coordSize: 48,
    pointSize: 97,
    spkiSize: 120,
  },
  'P-521': {
    prefix: new Uint8Array([
      48, 129, 155, 48, 16, 6, 7, 42, 134, 72, 206, 61, 2, 1, 6, 5, 43, 129, 4, 0, 35, 3, 129, 134,
      0,
    ]),
    coordSize: 66,
    pointSize: 133,
    spkiSize: 158,
  },
};

/**
 * Return the coordinate byte width for a supported EC curve (`P-256`, `P-384`, `P-521`).
 *
 * @internal
 */
export function ecdsaCoordSize(namedCurve: string): number {
  const info = _CURVE_INFO[namedCurve];
  if (!info) throw new Error(`Unsupported EC curve: ${namedCurve}`);
  return info.coordSize;
}

let _ed25519Nid: number | undefined;
function _ed25519Type(): number {
  if (_ed25519Nid !== undefined) return _ed25519Nid;
  const lib = requireCrypto();
  const nid = lib.symbols.OBJ_txt2nid(cstr('ED25519'));
  if (nid === 0) throw new Error('OBJ_txt2nid: ED25519 not recognised');
  _ed25519Nid = nid;
  return nid;
}

let _x25519Nid: number | undefined;
function _x25519Type(): number {
  if (_x25519Nid !== undefined) return _x25519Nid;
  const lib = requireCrypto();
  const nid = lib.symbols.OBJ_txt2nid(cstr('X25519'));
  if (nid === 0) throw new Error('OBJ_txt2nid: X25519 not recognised');
  _x25519Nid = nid;
  return nid;
}

function _readSizeT(buf: Uint8Array): number {
  return Number(new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getBigUint64(0, true));
}

const RSA_PKCS1_PADDING = 1;
const RSA_PKCS1_OAEP_PADDING = 4;
const RSA_PKCS1_PSS_PADDING = 6;
const RSA_PSS_SALTLEN_AUTO = -2;

function _setRsaOaepLabel(lib: CryptoLibrary, ctx: object, label: Uint8Array | null): void {
  if (label === null || label.byteLength === 0) return;
  const ptr = lib.symbols.CRYPTO_malloc(label.byteLength, null, 0);
  if (ptr === null) throw new Error('CRYPTO_malloc(OAEP label) failed');
  try {
    Pointer.copyTo(ptr, label);
    if (lib.symbols.EVP_PKEY_CTX_set0_rsa_oaep_label(ctx, ptr, label.byteLength) <= 0) {
      throw new Error('set0_rsa_oaep_label failed: ' + getErrorString());
    }
  } catch (e) {
    lib.symbols.CRYPTO_free(ptr, null, 0);
    throw e;
  }
}

function _bytesToBn(lib: CryptoLibrary, bytes: Uint8Array): object {
  const bn = lib.symbols.BN_bin2bn(bytes, bytes.length, null);
  if (bn === null) throw new Error('BN_bin2bn failed: ' + getErrorString());
  return bn;
}

// ---------------------------------------------------------------------------
// EvpKey — typed owning wrapper over OpenSSL EVP_PKEY*
// ---------------------------------------------------------------------------
/**
 * Typed owning wrapper over an OpenSSL `EVP_PKEY*`.
 *
 * Implements `[Symbol.dispose]()` with idempotent `dispose()` and exposes
 * consistent method signatures across EC, RSA, and Ed25519 keys. Calling any
 * operation after disposal throws an `Error`.
 *
 * @internal
 */
export class EvpKey implements Disposable {
  #handle: object | null;

  constructor(handle: object) {
    this.#handle = handle;
  }

  /** Take ownership of an existing raw `EVP_PKEY*` pointer. */
  static wrap(handle: object): EvpKey {
    return new EvpKey(handle);
  }

  /** Generate an EC key pair on a supported named curve (`P-256`, `P-384`, `P-521`). */
  static generateEc(namedCurve: string): EvpKey {
    return new EvpKey(evpPkeyGenerateEc(namedCurve));
  }

  /** Generate a P-256 EC key pair. */
  static generateEcP256(): EvpKey {
    return new EvpKey(evpPkeyGenerateEc('P-256'));
  }

  /** Generate an RSA key pair with the given modulus size and public exponent. */
  static generateRsa(modulusBits: number, publicExponent: number): EvpKey {
    return new EvpKey(evpPkeyGenerateRsa(modulusBits, publicExponent));
  }

  /** Generate an Ed25519 key pair. */
  static generateEd25519(): EvpKey {
    return new EvpKey(evpPkeyGenerateEd25519());
  }

  /** Import a 32-byte raw Ed25519 public key. */
  static importRawPublicEd25519(publicKey: Uint8Array): EvpKey {
    return new EvpKey(evpPkeyImportRawPublicEd25519(publicKey));
  }

  /** Import a 32-byte raw Ed25519 private seed. */
  static importRawPrivateEd25519(seed: Uint8Array): EvpKey {
    return new EvpKey(evpPkeyImportRawPrivateEd25519(seed));
  }

  /** Generate an X25519 key pair. */
  static generateX25519(): EvpKey {
    return new EvpKey(evpPkeyGenerateX25519());
  }

  /** Import a 32-byte raw X25519 public key. */
  static importRawPublicX25519(publicKey: Uint8Array): EvpKey {
    return new EvpKey(evpPkeyImportRawPublicX25519(publicKey));
  }

  /** Import a 32-byte raw X25519 private key. */
  static importRawPrivateX25519(seed: Uint8Array): EvpKey {
    return new EvpKey(evpPkeyImportRawPrivateX25519(seed));
  }

  /** Import a public key from DER SubjectPublicKeyInfo (`d2i_PUBKEY`). */
  static importSpkiDer(der: Uint8Array): EvpKey {
    return new EvpKey(evpPkeyImportSpkiDer(der));
  }

  /** Import an EC public key from DER SubjectPublicKeyInfo and return its curve name. */
  static importSpki(der: Uint8Array): { key: EvpKey; namedCurve: string } {
    const { pkey, namedCurve } = evpPkeyImportSpki(der);
    return { key: new EvpKey(pkey), namedCurve };
  }

  /** Import an RSA public key from DER SubjectPublicKeyInfo. */
  static importSpkiRsa(der: Uint8Array): EvpKey {
    return new EvpKey(evpPkeyImportSpkiRsa(der));
  }

  /** Import a private key from unencrypted PKCS8 DER. */
  static importPkcs8(der: Uint8Array): EvpKey {
    return new EvpKey(evpPkeyImportPkcs8(der));
  }

  /** Import an EC key from raw big-endian JWK coordinates. */
  static importEcJwk(namedCurve: string, x: Uint8Array, y: Uint8Array, d?: Uint8Array): EvpKey {
    return new EvpKey(evpPkeyImportEcJwk(namedCurve, x, y, d));
  }

  /** Import an RSA key from raw big-endian component byte arrays. */
  static importRsaComponents(components: RsaKeyComponents): EvpKey {
    return new EvpKey(rsaImportComponents(components));
  }

  /** Whether this handle has already been disposed. */
  get disposed(): boolean {
    return this.#handle === null;
  }

  /** Raw native `EVP_PKEY*` pointer; throws if already disposed. */
  get handle(): object {
    if (this.#handle === null) throw new Error('EvpKey has been disposed');
    return this.#handle;
  }

  /** Increment OpenSSL's reference count and return an independent owning `EvpKey`. */
  upRef(): EvpKey {
    return new EvpKey(evpPkeyUpRef(this.handle));
  }

  /** Sign a precomputed digest with ECDSA, returning a DER-encoded signature. */
  ecdsaSign(hash: Uint8Array): Uint8Array {
    return ecdsaSign(hash, this.handle);
  }

  /** Verify a DER-encoded ECDSA signature over a precomputed digest. */
  ecdsaVerify(hash: Uint8Array, derSig: Uint8Array): boolean {
    return ecdsaVerify(hash, derSig, this.handle);
  }

  /** Sign raw message bytes with Ed25519 (64-byte signature). */
  ed25519Sign(data: Uint8Array): Uint8Array {
    return ed25519Sign(this.handle, data);
  }

  /** Verify an Ed25519 signature over raw message bytes. */
  ed25519Verify(sig: Uint8Array, data: Uint8Array): boolean {
    return ed25519Verify(this.handle, sig, data);
  }

  /** Sign message bytes with RSASSA-PKCS1-v1_5. */
  rsaPkcs1Sign(hashAlg: string, data: Uint8Array): Uint8Array {
    return rsaPkcs1Sign(this.handle, hashAlg, data);
  }

  /** Verify an RSASSA-PKCS1-v1_5 signature over message bytes. */
  rsaPkcs1Verify(hashAlg: string, sig: Uint8Array, data: Uint8Array): boolean {
    return rsaPkcs1Verify(this.handle, hashAlg, sig, data);
  }

  /** Sign message bytes with RSA-PSS. */
  rsaPssSign(hashAlg: string, saltLength: number, data: Uint8Array): Uint8Array {
    return rsaPssSign(this.handle, hashAlg, saltLength, data);
  }

  /** Verify an RSA-PSS signature over message bytes. */
  rsaPssVerify(hashAlg: string, sig: Uint8Array, data: Uint8Array, saltLength?: number): boolean {
    return rsaPssVerify(this.handle, hashAlg, sig, data, saltLength);
  }

  /** Encrypt plaintext with RSA-OAEP. */
  rsaOaepEncrypt(hashAlg: string, label: Uint8Array | null, data: Uint8Array): Uint8Array {
    return rsaOaepEncrypt(this.handle, hashAlg, label, data);
  }

  /** Decrypt ciphertext with RSA-OAEP. */
  rsaOaepDecrypt(hashAlg: string, label: Uint8Array | null, data: Uint8Array): Uint8Array {
    return rsaOaepDecrypt(this.handle, hashAlg, label, data);
  }

  /** Export an EC public key as DER SPKI for `namedCurve`. */
  exportSpki(namedCurve: string): Uint8Array {
    return evpPkeyExportSpki(this.handle, namedCurve);
  }

  /** Export any public key as DER SPKI using OpenSSL `i2d_PUBKEY`. */
  exportSpkiDer(): Uint8Array {
    return evpPkeyExportSpkiDer(this.handle);
  }

  /** Export an RSA public key as DER SPKI. */
  exportSpkiRsa(): Uint8Array {
    return evpPkeyExportSpkiRsa(this.handle);
  }

  /** Export a private key as unencrypted PKCS8 DER. */
  exportPkcs8(): Uint8Array {
    return evpPkeyExportPkcs8(this.handle);
  }

  /** Export the 32-byte raw Ed25519 public key. */
  exportRawPublicEd25519(): Uint8Array {
    return evpPkeyExportRawPublicEd25519(this.handle);
  }

  /** Export the 32-byte raw Ed25519 private seed. */
  exportRawPrivateEd25519(): Uint8Array {
    return evpPkeyExportRawPrivateEd25519(this.handle);
  }

  /** Export the 32-byte raw X25519 public key. */
  exportRawPublicX25519(): Uint8Array {
    return evpPkeyExportRawPublicX25519(this.handle);
  }

  /** Export the 32-byte raw X25519 private key. */
  exportRawPrivateX25519(): Uint8Array {
    return evpPkeyExportRawPrivateX25519(this.handle);
  }

  /** Extract public EC coordinates `(x, y)` for `namedCurve`. */
  ecPublicKeyCoords(namedCurve: string): { x: Uint8Array; y: Uint8Array } {
    return ecPublicKeyCoords(this.handle, namedCurve);
  }

  /** Extract the private EC scalar padded to `coordSize` bytes. */
  ecPrivateKeyD(coordSize: number): Uint8Array {
    return ecPrivateKeyD(this.handle, coordSize);
  }

  /** Derive an ECDH shared secret with a peer public key (`EvpKey` or raw handle). */
  deriveEcdh(peer: EvpKey | object): Uint8Array {
    const peerHandle = peer instanceof EvpKey ? peer.handle : peer;
    return evpPkeyDeriveEcdh(this.handle, peerHandle);
  }

  /** Derive an X25519 shared secret with a peer public key, rejecting all-zero secrets. */
  deriveX25519(peer: EvpKey | object): Uint8Array {
    const peerHandle = peer instanceof EvpKey ? peer.handle : peer;
    return evpPkeyDeriveX25519(this.handle, peerHandle);
  }

  /** Release the underlying `EVP_PKEY*`; safe to call more than once. */
  dispose(): void {
    const handle = this.#handle;
    if (handle === null) return;
    this.#handle = null;
    evpPkeyFree(handle);
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}

// ---------------------------------------------------------------------------
// Procedural EVP_PKEY helpers (kept for backwards compatibility)
// ---------------------------------------------------------------------------
/** Generate an EC key pair for a supported named curve. @internal */
export function evpPkeyGenerateEc(namedCurve: string): object {
  if (!_CURVE_INFO[namedCurve]) throw new Error(`Unsupported EC curve: ${namedCurve}`);
  const lib = requireCrypto();
  const nid = _curveNID(namedCurve);
  const ecKey = lib.symbols.EC_KEY_new_by_curve_name(nid);
  if (ecKey === null) throw new Error('EC_KEY_new_by_curve_name failed: ' + getErrorString());
  if (lib.symbols.EC_KEY_generate_key(ecKey) !== 1) {
    lib.symbols.EC_KEY_free(ecKey);
    throw new Error('EC_KEY_generate_key failed: ' + getErrorString());
  }
  const pkey = lib.symbols.EVP_PKEY_new();
  if (pkey === null) {
    lib.symbols.EC_KEY_free(ecKey);
    throw new Error('EVP_PKEY_new failed: ' + getErrorString());
  }
  if (lib.symbols.EVP_PKEY_set1_EC_KEY(pkey, ecKey) !== 1) {
    lib.symbols.EVP_PKEY_free(pkey);
    lib.symbols.EC_KEY_free(ecKey);
    throw new Error('EVP_PKEY_set1_EC_KEY failed: ' + getErrorString());
  }
  lib.symbols.EC_KEY_free(ecKey);
  return pkey;
}

/** Generate a P-256 EC key pair. @internal */
export function evpPkeyGenerateEcP256(): object {
  return evpPkeyGenerateEc('P-256');
}

/** Free an owning `EVP_PKEY*`. @internal */
export function evpPkeyFree(pkey: object): void {
  requireCrypto().symbols.EVP_PKEY_free(pkey);
}

/** Increment an `EVP_PKEY` reference count and return the same native handle. @internal */
export function evpPkeyUpRef(pkey: object): object {
  const ok = requireCrypto().symbols.EVP_PKEY_up_ref(pkey);
  if (ok !== 1) throw new Error('EVP_PKEY_up_ref failed: ' + getErrorString());
  return pkey;
}

/** Generate an Ed25519 key pair. @internal */
export function evpPkeyGenerateEd25519(): object {
  const seed = new Uint8Array(32);
  randBytes(seed.buffer as ArrayBuffer, seed.byteLength);
  return evpPkeyImportRawPrivateEd25519(seed);
}

/** Import a 32-byte raw Ed25519 public key into an owning `EVP_PKEY*`. @internal */
export function evpPkeyImportRawPublicEd25519(publicKey: Uint8Array): object {
  if (publicKey.byteLength !== 32)
    throw new Error(`Ed25519 public key must be 32 bytes (got ${publicKey.byteLength})`);
  const lib = requireCrypto();
  const pkey = lib.symbols.EVP_PKEY_new_raw_public_key(
    _ed25519Type(),
    null,
    publicKey,
    publicKey.byteLength,
  );
  if (pkey === null)
    throw new Error('EVP_PKEY_new_raw_public_key(Ed25519) failed: ' + getErrorString());
  return pkey;
}

/** Import a 32-byte raw Ed25519 private seed into an owning `EVP_PKEY*`. @internal */
export function evpPkeyImportRawPrivateEd25519(seed: Uint8Array): object {
  if (seed.byteLength !== 32)
    throw new Error(`Ed25519 private seed must be 32 bytes (got ${seed.byteLength})`);
  const lib = requireCrypto();
  const pkey = lib.symbols.EVP_PKEY_new_raw_private_key(
    _ed25519Type(),
    null,
    seed,
    seed.byteLength,
  );
  if (pkey === null)
    throw new Error('EVP_PKEY_new_raw_private_key(Ed25519) failed: ' + getErrorString());
  return pkey;
}

/** Export the 32-byte raw Ed25519 public key from an `EVP_PKEY`. @internal */
export function evpPkeyExportRawPublicEd25519(pkey: object): Uint8Array {
  const lib = requireCrypto();
  const lenBuf = new Uint8Array(8);
  if (lib.symbols.EVP_PKEY_get_raw_public_key(pkey, null, lenBuf) !== 1) {
    throw new Error('EVP_PKEY_get_raw_public_key length failed: ' + getErrorString());
  }
  const len = _readSizeT(lenBuf);
  if (len !== 32) throw new Error(`Ed25519 public key export returned ${len} bytes`);
  const out = new Uint8Array(len);
  const outLenBuf = new Uint8Array(8);
  new DataView(outLenBuf.buffer).setBigUint64(0, BigInt(len), true);
  if (lib.symbols.EVP_PKEY_get_raw_public_key(pkey, out, outLenBuf) !== 1) {
    throw new Error('EVP_PKEY_get_raw_public_key failed: ' + getErrorString());
  }
  return out;
}

/** Export the 32-byte raw Ed25519 private seed from an `EVP_PKEY`. @internal */
export function evpPkeyExportRawPrivateEd25519(pkey: object): Uint8Array {
  const lib = requireCrypto();
  const lenBuf = new Uint8Array(8);
  if (lib.symbols.EVP_PKEY_get_raw_private_key(pkey, null, lenBuf) !== 1) {
    throw new Error('EVP_PKEY_get_raw_private_key length failed: ' + getErrorString());
  }
  const len = _readSizeT(lenBuf);
  if (len !== 32) throw new Error(`Ed25519 private key export returned ${len} bytes`);
  const out = new Uint8Array(len);
  const outLenBuf = new Uint8Array(8);
  new DataView(outLenBuf.buffer).setBigUint64(0, BigInt(len), true);
  if (lib.symbols.EVP_PKEY_get_raw_private_key(pkey, out, outLenBuf) !== 1) {
    throw new Error('EVP_PKEY_get_raw_private_key failed: ' + getErrorString());
  }
  return out;
}

/** Generate an X25519 key pair. @internal */
export function evpPkeyGenerateX25519(): object {
  const seed = new Uint8Array(32);
  randBytes(seed.buffer as ArrayBuffer, seed.byteLength);
  return evpPkeyImportRawPrivateX25519(seed);
}

/** Import a 32-byte raw X25519 public key into an owning `EVP_PKEY*`. @internal */
export function evpPkeyImportRawPublicX25519(publicKey: Uint8Array): object {
  if (publicKey.byteLength !== 32)
    throw new Error(`X25519 public key must be 32 bytes (got ${publicKey.byteLength})`);
  const lib = requireCrypto();
  const pkey = lib.symbols.EVP_PKEY_new_raw_public_key(
    _x25519Type(),
    null,
    publicKey,
    publicKey.byteLength,
  );
  if (pkey === null)
    throw new Error('EVP_PKEY_new_raw_public_key(X25519) failed: ' + getErrorString());
  return pkey;
}

/** Import a 32-byte raw X25519 private key into an owning `EVP_PKEY*`. @internal */
export function evpPkeyImportRawPrivateX25519(seed: Uint8Array): object {
  if (seed.byteLength !== 32)
    throw new Error(`X25519 private key must be 32 bytes (got ${seed.byteLength})`);
  const lib = requireCrypto();
  const pkey = lib.symbols.EVP_PKEY_new_raw_private_key(_x25519Type(), null, seed, seed.byteLength);
  if (pkey === null)
    throw new Error('EVP_PKEY_new_raw_private_key(X25519) failed: ' + getErrorString());
  return pkey;
}

/** Export the 32-byte raw X25519 public key from an `EVP_PKEY`. @internal */
export function evpPkeyExportRawPublicX25519(pkey: object): Uint8Array {
  const lib = requireCrypto();
  const lenBuf = new Uint8Array(8);
  if (lib.symbols.EVP_PKEY_get_raw_public_key(pkey, null, lenBuf) !== 1) {
    throw new Error('EVP_PKEY_get_raw_public_key(X25519) length failed: ' + getErrorString());
  }
  const len = _readSizeT(lenBuf);
  if (len !== 32) throw new Error(`X25519 public key export returned ${len} bytes`);
  const out = new Uint8Array(len);
  const outLenBuf = new Uint8Array(8);
  new DataView(outLenBuf.buffer).setBigUint64(0, BigInt(len), true);
  if (lib.symbols.EVP_PKEY_get_raw_public_key(pkey, out, outLenBuf) !== 1) {
    throw new Error('EVP_PKEY_get_raw_public_key(X25519) failed: ' + getErrorString());
  }
  return out;
}

/** Export the 32-byte raw X25519 private key from an `EVP_PKEY`. @internal */
export function evpPkeyExportRawPrivateX25519(pkey: object): Uint8Array {
  const lib = requireCrypto();
  const lenBuf = new Uint8Array(8);
  if (lib.symbols.EVP_PKEY_get_raw_private_key(pkey, null, lenBuf) !== 1) {
    throw new Error('EVP_PKEY_get_raw_private_key(X25519) length failed: ' + getErrorString());
  }
  const len = _readSizeT(lenBuf);
  if (len !== 32) throw new Error(`X25519 private key export returned ${len} bytes`);
  const out = new Uint8Array(len);
  const outLenBuf = new Uint8Array(8);
  new DataView(outLenBuf.buffer).setBigUint64(0, BigInt(len), true);
  if (lib.symbols.EVP_PKEY_get_raw_private_key(pkey, out, outLenBuf) !== 1) {
    throw new Error('EVP_PKEY_get_raw_private_key(X25519) failed: ' + getErrorString());
  }
  return out;
}

/** Export a public key as DER SubjectPublicKeyInfo with OpenSSL `i2d_PUBKEY`. @internal */
export function evpPkeyExportSpkiDer(pkey: object): Uint8Array {
  const lib = requireCrypto();
  const len = lib.symbols.i2d_PUBKEY(pkey, null);
  if (len <= 0) throw new Error('i2d_PUBKEY (length) failed: ' + getErrorString());
  const der = new Uint8Array(len);
  const pp = ptrPtrBuf(der);
  const written = lib.symbols.i2d_PUBKEY(pkey, pp);
  if (written <= 0) throw new Error('i2d_PUBKEY (write) failed: ' + getErrorString());
  return der;
}

/** Import a public key from DER SubjectPublicKeyInfo with OpenSSL `d2i_PUBKEY`. @internal */
export function evpPkeyImportSpkiDer(der: Uint8Array): object {
  const lib = requireCrypto();
  const pp = ptrPtrBuf(der);
  const pkey = lib.symbols.d2i_PUBKEY(null, pp, der.length);
  if (pkey === null) throw new Error('d2i_PUBKEY failed: ' + getErrorString());
  return pkey;
}

/** Sign message bytes with Ed25519 and return the 64-byte signature. @internal */
export function ed25519Sign(pkey: object, data: Uint8Array): Uint8Array {
  const lib = requireCrypto();
  const ctx = lib.symbols.EVP_MD_CTX_new();
  if (ctx === null) throw new Error('EVP_MD_CTX_new failed');
  try {
    if (lib.symbols.EVP_DigestSignInit(ctx, null, null, null, pkey) !== 1) {
      throw new Error('EVP_DigestSignInit(Ed25519) failed: ' + getErrorString());
    }
    const lenBuf = new Uint8Array(8);
    if (lib.symbols.EVP_DigestSign(ctx, null, lenBuf, data, data.byteLength) !== 1) {
      throw new Error('EVP_DigestSign length failed: ' + getErrorString());
    }
    const sigLen = _readSizeT(lenBuf);
    const sig = new Uint8Array(sigLen);
    const sigLenBuf = new Uint8Array(8);
    new DataView(sigLenBuf.buffer).setBigUint64(0, BigInt(sigLen), true);
    if (lib.symbols.EVP_DigestSign(ctx, sig, sigLenBuf, data, data.byteLength) !== 1) {
      throw new Error('EVP_DigestSign failed: ' + getErrorString());
    }
    return sig;
  } finally {
    lib.symbols.EVP_MD_CTX_free(ctx);
  }
}

/** Verify an Ed25519 signature over raw message bytes. @internal */
export function ed25519Verify(pkey: object, sig: Uint8Array, data: Uint8Array): boolean {
  const lib = requireCrypto();
  const ctx = lib.symbols.EVP_MD_CTX_new();
  if (ctx === null) throw new Error('EVP_MD_CTX_new failed');
  try {
    if (lib.symbols.EVP_DigestVerifyInit(ctx, null, null, null, pkey) !== 1) {
      throw new Error('EVP_DigestVerifyInit(Ed25519) failed: ' + getErrorString());
    }
    const rc = lib.symbols.EVP_DigestVerify(ctx, sig, sig.byteLength, data, data.byteLength);
    return rc === 1;
  } finally {
    lib.symbols.EVP_MD_CTX_free(ctx);
  }
}

/** Export an EC public key as DER-encoded SPKI. @internal */
export function evpPkeyExportSpki(pkey: object, namedCurve: string): Uint8Array {
  const info = _CURVE_INFO[namedCurve];
  if (!info) throw new Error(`Unsupported EC curve: ${namedCurve}`);
  const lib = requireCrypto();
  const ecKey = lib.symbols.EVP_PKEY_get0_EC_KEY(pkey);
  if (ecKey === null) throw new Error('EVP_PKEY_get0_EC_KEY returned null');
  const group = lib.symbols.EC_KEY_get0_group(ecKey);
  const point = lib.symbols.EC_KEY_get0_public_key(ecKey);
  const outBuf = new Uint8Array(info.pointSize);
  const written = lib.symbols.EC_POINT_point2oct(group, point, 4, outBuf, info.pointSize, null);
  if (Number(written) !== info.pointSize) {
    throw new Error('EC_POINT_point2oct failed: ' + getErrorString());
  }
  const spki = new Uint8Array(info.spkiSize);
  spki.set(info.prefix);
  spki.set(outBuf, info.prefix.length);
  return spki;
}

/** Import an EC public key from DER-encoded SPKI. @internal */
export function evpPkeyImportSpki(der: Uint8Array): {
  pkey: object;
  namedCurve: string;
} {
  let namedCurve: string | undefined;
  let info: _CurveInfo | undefined;
  for (const [curve, curveInfo] of Object.entries(_CURVE_INFO)) {
    if (der.length !== curveInfo.spkiSize) continue;
    let match = true;
    for (let i = 0; i < curveInfo.prefix.length; i++) {
      if (der[i] !== curveInfo.prefix[i]) {
        match = false;
        break;
      }
    }
    if (match) {
      namedCurve = curve;
      info = curveInfo;
      break;
    }
  }
  if (!info || !namedCurve) {
    const knownSizes = Object.values(_CURVE_INFO)
      .map((c) => c.spkiSize)
      .join('/');
    throw new Error(
      `SPKI header does not match any supported EC curve (P-256/P-384/P-521). ` +
        `Expected ${knownSizes} bytes, got ${der.length}.`,
    );
  }
  const prefixLen = info.prefix.length;
  if (der[prefixLen] !== 4) {
    throw new Error(`SPKI: expected uncompressed EC point (0x04) at byte ${prefixLen}`);
  }
  const pointBytes = der.subarray(prefixLen);
  const lib = requireCrypto();
  const nid = _curveNID(namedCurve);
  const ecKey = lib.symbols.EC_KEY_new_by_curve_name(nid);
  if (ecKey === null) throw new Error('EC_KEY_new_by_curve_name failed: ' + getErrorString());
  const group = lib.symbols.EC_KEY_get0_group(ecKey);
  const point = lib.symbols.EC_POINT_new(group);
  if (point === null) {
    lib.symbols.EC_KEY_free(ecKey);
    throw new Error('EC_POINT_new failed: ' + getErrorString());
  }
  if (lib.symbols.EC_POINT_oct2point(group, point, pointBytes, info.pointSize, null) !== 1) {
    lib.symbols.EC_POINT_free(point);
    lib.symbols.EC_KEY_free(ecKey);
    throw new Error('EC_POINT_oct2point failed: ' + getErrorString());
  }
  const rc2 = lib.symbols.EC_KEY_set_public_key(ecKey, point);
  lib.symbols.EC_POINT_free(point);
  if (rc2 !== 1) {
    lib.symbols.EC_KEY_free(ecKey);
    throw new Error('EC_KEY_set_public_key failed: ' + getErrorString());
  }
  const pkey = lib.symbols.EVP_PKEY_new();
  if (pkey === null) {
    lib.symbols.EC_KEY_free(ecKey);
    throw new Error('EVP_PKEY_new failed: ' + getErrorString());
  }
  if (lib.symbols.EVP_PKEY_set1_EC_KEY(pkey, ecKey) !== 1) {
    lib.symbols.EVP_PKEY_free(pkey);
    lib.symbols.EC_KEY_free(ecKey);
    throw new Error('EVP_PKEY_set1_EC_KEY failed: ' + getErrorString());
  }
  lib.symbols.EC_KEY_free(ecKey);
  return {
    pkey,
    namedCurve,
  };
}

/** Export an EC public key as an uncompressed SEC1 point (`0x04 || x || y`). @internal */
export function evpPkeyExportRawEc(pkey: object, namedCurve: string): Uint8Array {
  const info = _CURVE_INFO[namedCurve];
  if (!info) throw new Error(`Unsupported EC curve: ${namedCurve}`);
  return evpPkeyExportSpki(pkey, namedCurve).slice(info.prefix.length);
}

/** Import an EC public key from an uncompressed SEC1 point (`0x04 || x || y`). @internal */
export function evpPkeyImportRawEc(namedCurve: string, raw: Uint8Array): object {
  const info = _CURVE_INFO[namedCurve];
  if (!info) throw new Error(`Unsupported EC curve: ${namedCurve}`);
  if (raw.byteLength !== info.pointSize || raw[0] !== 4) {
    throw new Error(
      `Invalid raw EC public key for ${namedCurve}: expected ${info.pointSize} bytes starting with 0x04`,
    );
  }
  const spki = new Uint8Array(info.spkiSize);
  spki.set(info.prefix);
  spki.set(raw, info.prefix.length);
  return evpPkeyImportSpki(spki).pkey;
}

/** Sign a precomputed digest with ECDSA. @internal */
export function ecdsaSign(hash: Uint8Array, pkey: object): Uint8Array {
  const lib = requireCrypto();
  const ecKey = lib.symbols.EVP_PKEY_get0_EC_KEY(pkey);
  if (ecKey === null) throw new Error('EVP_PKEY_get0_EC_KEY returned null');
  const sigBuf = new Uint8Array(150);
  const siglenBuf = new Uint8Array(4);
  new DataView(siglenBuf.buffer).setUint32(0, 150, true);
  if (lib.symbols.ECDSA_sign(0, hash, hash.length, sigBuf, siglenBuf, ecKey) !== 1) {
    throw new Error('ECDSA_sign failed: ' + getErrorString());
  }
  return sigBuf.slice(0, new DataView(siglenBuf.buffer).getUint32(0, true));
}

/** Verify a DER-encoded ECDSA signature over a precomputed digest. @internal */
export function ecdsaVerify(hash: Uint8Array, derSig: Uint8Array, pkey: object): boolean {
  const lib = requireCrypto();
  const ecKey = lib.symbols.EVP_PKEY_get0_EC_KEY(pkey);
  if (ecKey === null) throw new Error('EVP_PKEY_get0_EC_KEY returned null');
  return lib.symbols.ECDSA_verify(0, hash, hash.length, derSig, derSig.length, ecKey) === 1;
}

/** Generate an RSA key pair. @internal */
export function evpPkeyGenerateRsa(modulusBits: number, publicExponent: number): object {
  const lib = requireCrypto();
  const rsa = lib.symbols.RSA_new();
  if (rsa === null) throw new Error('RSA_new failed: ' + getErrorString());
  const bn = lib.symbols.BN_new();
  if (bn === null) {
    lib.symbols.RSA_free(rsa);
    throw new Error('BN_new failed');
  }
  if (lib.symbols.BN_set_word(bn, BigInt(publicExponent)) !== 1) {
    lib.symbols.BN_free(bn);
    lib.symbols.RSA_free(rsa);
    throw new Error('BN_set_word failed: ' + getErrorString());
  }
  if (lib.symbols.RSA_generate_key_ex(rsa, modulusBits, bn, null) !== 1) {
    lib.symbols.BN_free(bn);
    lib.symbols.RSA_free(rsa);
    throw new Error('RSA_generate_key_ex failed: ' + getErrorString());
  }
  lib.symbols.BN_free(bn);
  const pkey = lib.symbols.EVP_PKEY_new();
  if (pkey === null) {
    lib.symbols.RSA_free(rsa);
    throw new Error('EVP_PKEY_new failed');
  }
  if (lib.symbols.EVP_PKEY_set1_RSA(pkey, rsa) !== 1) {
    lib.symbols.EVP_PKEY_free(pkey);
    lib.symbols.RSA_free(rsa);
    throw new Error('EVP_PKEY_set1_RSA failed: ' + getErrorString());
  }
  lib.symbols.RSA_free(rsa);
  return pkey;
}

/** Export an RSA public key as DER-encoded SPKI. @internal */
export function evpPkeyExportSpkiRsa(pkey: object): Uint8Array {
  return evpPkeyExportSpkiDer(pkey);
}

/** Import an RSA public key from DER-encoded SPKI. @internal */
export function evpPkeyImportSpkiRsa(der: Uint8Array): object {
  return evpPkeyImportSpkiDer(der);
}

/** Encrypt bytes with RSA-OAEP. @internal */
export function rsaOaepEncrypt(
  pkey: object,
  hashAlg: string,
  label: Uint8Array | null,
  data: Uint8Array,
): Uint8Array {
  const lib = requireCrypto();
  const ctx = lib.symbols.EVP_PKEY_CTX_new(pkey, null);
  if (ctx === null) throw new Error('EVP_PKEY_CTX_new failed: ' + getErrorString());
  try {
    if (lib.symbols.EVP_PKEY_encrypt_init(ctx) !== 1)
      throw new Error('EVP_PKEY_encrypt_init failed');
    if (lib.symbols.EVP_PKEY_CTX_set_rsa_padding(ctx, RSA_PKCS1_OAEP_PADDING) <= 0) {
      throw new Error('set_rsa_padding(OAEP) failed: ' + getErrorString());
    }
    const md = _getMd(_normalizeDigestAlgorithm(hashAlg));
    if (lib.symbols.EVP_PKEY_CTX_set_rsa_oaep_md(ctx, md) <= 0) {
      throw new Error('set_rsa_oaep_md failed: ' + getErrorString());
    }
    if (lib.symbols.EVP_PKEY_CTX_set_rsa_mgf1_md(ctx, md) <= 0) {
      throw new Error('set_rsa_mgf1_md failed: ' + getErrorString());
    }
    _setRsaOaepLabel(lib, ctx, label);
    const outlenBuf = new Uint8Array(8);
    if (lib.symbols.EVP_PKEY_encrypt(ctx, null, outlenBuf, data, data.length) !== 1) {
      throw new Error('EVP_PKEY_encrypt (length) failed: ' + getErrorString());
    }
    const outLen = Number(new DataView(outlenBuf.buffer).getBigUint64(0, true));
    const outBuf = new Uint8Array(outLen);
    const outlenBuf2 = new Uint8Array(8);
    new DataView(outlenBuf2.buffer).setBigUint64(0, BigInt(outLen), true);
    if (lib.symbols.EVP_PKEY_encrypt(ctx, outBuf, outlenBuf2, data, data.length) !== 1) {
      throw new Error('EVP_PKEY_encrypt (write) failed: ' + getErrorString());
    }
    return outBuf;
  } finally {
    lib.symbols.EVP_PKEY_CTX_free(ctx);
  }
}

/** Decrypt bytes with RSA-OAEP. @internal */
export function rsaOaepDecrypt(
  pkey: object,
  hashAlg: string,
  label: Uint8Array | null,
  data: Uint8Array,
): Uint8Array {
  const lib = requireCrypto();
  const ctx = lib.symbols.EVP_PKEY_CTX_new(pkey, null);
  if (ctx === null) throw new Error('EVP_PKEY_CTX_new failed: ' + getErrorString());
  try {
    if (lib.symbols.EVP_PKEY_decrypt_init(ctx) !== 1)
      throw new Error('EVP_PKEY_decrypt_init failed');
    if (lib.symbols.EVP_PKEY_CTX_set_rsa_padding(ctx, RSA_PKCS1_OAEP_PADDING) <= 0) {
      throw new Error('set_rsa_padding(OAEP) failed: ' + getErrorString());
    }
    const md = _getMd(_normalizeDigestAlgorithm(hashAlg));
    if (lib.symbols.EVP_PKEY_CTX_set_rsa_oaep_md(ctx, md) <= 0) {
      throw new Error('set_rsa_oaep_md failed: ' + getErrorString());
    }
    if (lib.symbols.EVP_PKEY_CTX_set_rsa_mgf1_md(ctx, md) <= 0) {
      throw new Error('set_rsa_mgf1_md failed: ' + getErrorString());
    }
    _setRsaOaepLabel(lib, ctx, label);
    const outlenBuf = new Uint8Array(8);
    if (lib.symbols.EVP_PKEY_decrypt(ctx, null, outlenBuf, data, data.length) !== 1) {
      throw new Error('EVP_PKEY_decrypt (length) failed: ' + getErrorString());
    }
    const outLen = Number(new DataView(outlenBuf.buffer).getBigUint64(0, true));
    const outBuf = new Uint8Array(outLen);
    const outlenBuf2 = new Uint8Array(8);
    new DataView(outlenBuf2.buffer).setBigUint64(0, BigInt(outLen), true);
    if (lib.symbols.EVP_PKEY_decrypt(ctx, outBuf, outlenBuf2, data, data.length) !== 1) {
      throw new Error('EVP_PKEY_decrypt failed (bad padding or wrong key): ' + getErrorString());
    }
    const actualLen = Number(new DataView(outlenBuf2.buffer).getBigUint64(0, true));
    return outBuf.subarray(0, actualLen);
  } finally {
    lib.symbols.EVP_PKEY_CTX_free(ctx);
  }
}

/** Sign data with RSA-PSS. @internal */
export function rsaPssSign(
  pkey: object,
  hashAlg: string,
  saltLength: number,
  data: Uint8Array,
): Uint8Array {
  const lib = requireCrypto();
  const norm = _normalizeDigestAlgorithm(hashAlg);
  const hash = digest(hashAlg, data);
  const ctx = lib.symbols.EVP_PKEY_CTX_new(pkey, null);
  if (ctx === null) throw new Error('EVP_PKEY_CTX_new failed: ' + getErrorString());
  try {
    if (lib.symbols.EVP_PKEY_sign_init(ctx) !== 1) throw new Error('EVP_PKEY_sign_init failed');
    if (lib.symbols.EVP_PKEY_CTX_set_rsa_padding(ctx, RSA_PKCS1_PSS_PADDING) <= 0) {
      throw new Error('set_rsa_padding(PSS) failed: ' + getErrorString());
    }
    if (lib.symbols.EVP_PKEY_CTX_set_signature_md(ctx, _getMd(norm)) <= 0) {
      throw new Error('set_signature_md failed: ' + getErrorString());
    }
    const sl = saltLength === -1 ? _digestSize[norm] : saltLength;
    if (lib.symbols.EVP_PKEY_CTX_set_rsa_pss_saltlen(ctx, sl) <= 0) {
      throw new Error('set_rsa_pss_saltlen failed: ' + getErrorString());
    }
    const siglenBuf = new Uint8Array(8);
    if (lib.symbols.EVP_PKEY_sign(ctx, null, siglenBuf, hash, hash.length) !== 1) {
      throw new Error('EVP_PKEY_sign (length) failed: ' + getErrorString());
    }
    const sigLen = Number(new DataView(siglenBuf.buffer).getBigUint64(0, true));
    const sig = new Uint8Array(sigLen);
    const siglenBuf2 = new Uint8Array(8);
    new DataView(siglenBuf2.buffer).setBigUint64(0, BigInt(sigLen), true);
    if (lib.symbols.EVP_PKEY_sign(ctx, sig, siglenBuf2, hash, hash.length) !== 1) {
      throw new Error('EVP_PKEY_sign (write) failed: ' + getErrorString());
    }
    return sig;
  } finally {
    lib.symbols.EVP_PKEY_CTX_free(ctx);
  }
}

/** Verify an RSA-PSS signature. @internal */
export function rsaPssVerify(
  pkey: object,
  hashAlg: string,
  sig: Uint8Array,
  data: Uint8Array,
  saltLength?: number,
): boolean {
  const lib = requireCrypto();
  const norm = _normalizeDigestAlgorithm(hashAlg);
  const hash = digest(hashAlg, data);
  const ctx = lib.symbols.EVP_PKEY_CTX_new(pkey, null);
  if (ctx === null) throw new Error('EVP_PKEY_CTX_new failed: ' + getErrorString());
  try {
    if (lib.symbols.EVP_PKEY_verify_init(ctx) !== 1) throw new Error('EVP_PKEY_verify_init failed');
    if (lib.symbols.EVP_PKEY_CTX_set_rsa_padding(ctx, RSA_PKCS1_PSS_PADDING) <= 0) {
      throw new Error('set_rsa_padding(PSS) failed: ' + getErrorString());
    }
    if (lib.symbols.EVP_PKEY_CTX_set_signature_md(ctx, _getMd(norm)) <= 0) {
      throw new Error('set_signature_md failed: ' + getErrorString());
    }
    const sl = saltLength === undefined ? RSA_PSS_SALTLEN_AUTO : saltLength;
    if (lib.symbols.EVP_PKEY_CTX_set_rsa_pss_saltlen(ctx, sl) <= 0) {
      getErrorString();
      return false;
    }
    const rc = lib.symbols.EVP_PKEY_verify(ctx, sig, sig.length, hash, hash.length);
    if (rc !== 1) getErrorString();
    return rc === 1;
  } finally {
    lib.symbols.EVP_PKEY_CTX_free(ctx);
  }
}

/** Sign data with RSASSA-PKCS1-v1_5. @internal */
export function rsaPkcs1Sign(pkey: object, hashAlg: string, data: Uint8Array): Uint8Array {
  const lib = requireCrypto();
  const norm = _normalizeDigestAlgorithm(hashAlg);
  const hash = digest(hashAlg, data);
  const ctx = lib.symbols.EVP_PKEY_CTX_new(pkey, null);
  if (ctx === null) throw new Error('EVP_PKEY_CTX_new failed: ' + getErrorString());
  try {
    if (lib.symbols.EVP_PKEY_sign_init(ctx) !== 1) throw new Error('EVP_PKEY_sign_init failed');
    if (lib.symbols.EVP_PKEY_CTX_set_rsa_padding(ctx, RSA_PKCS1_PADDING) <= 0) {
      throw new Error('set_rsa_padding(PKCS1) failed: ' + getErrorString());
    }
    if (lib.symbols.EVP_PKEY_CTX_set_signature_md(ctx, _getMd(norm)) <= 0) {
      throw new Error('set_signature_md failed: ' + getErrorString());
    }
    const siglenBuf = new Uint8Array(8);
    if (lib.symbols.EVP_PKEY_sign(ctx, null, siglenBuf, hash, hash.length) !== 1) {
      throw new Error('EVP_PKEY_sign (length) failed: ' + getErrorString());
    }
    const sigLen = Number(new DataView(siglenBuf.buffer).getBigUint64(0, true));
    const sig = new Uint8Array(sigLen);
    const siglenBuf2 = new Uint8Array(8);
    new DataView(siglenBuf2.buffer).setBigUint64(0, BigInt(sigLen), true);
    if (lib.symbols.EVP_PKEY_sign(ctx, sig, siglenBuf2, hash, hash.length) !== 1) {
      throw new Error('EVP_PKEY_sign (write) failed: ' + getErrorString());
    }
    return sig;
  } finally {
    lib.symbols.EVP_PKEY_CTX_free(ctx);
  }
}

/** Verify an RSASSA-PKCS1-v1_5 signature. @internal */
export function rsaPkcs1Verify(
  pkey: object,
  hashAlg: string,
  sig: Uint8Array,
  data: Uint8Array,
): boolean {
  const lib = requireCrypto();
  const norm = _normalizeDigestAlgorithm(hashAlg);
  const hash = digest(hashAlg, data);
  const ctx = lib.symbols.EVP_PKEY_CTX_new(pkey, null);
  if (ctx === null) throw new Error('EVP_PKEY_CTX_new failed: ' + getErrorString());
  try {
    if (lib.symbols.EVP_PKEY_verify_init(ctx) !== 1) throw new Error('EVP_PKEY_verify_init failed');
    if (lib.symbols.EVP_PKEY_CTX_set_rsa_padding(ctx, RSA_PKCS1_PADDING) <= 0) {
      throw new Error('set_rsa_padding(PKCS1) failed: ' + getErrorString());
    }
    if (lib.symbols.EVP_PKEY_CTX_set_signature_md(ctx, _getMd(norm)) <= 0) {
      throw new Error('set_signature_md failed: ' + getErrorString());
    }
    const rc = lib.symbols.EVP_PKEY_verify(ctx, sig, sig.length, hash, hash.length);
    return rc === 1;
  } finally {
    lib.symbols.EVP_PKEY_CTX_free(ctx);
  }
}

/** Import an RSA key from raw big-endian component byte arrays. @internal */
export function rsaImportComponents(components: RsaKeyComponents): object {
  const lib = requireCrypto();
  const rsa = lib.symbols.RSA_new();
  if (rsa === null) throw new Error('RSA_new failed');
  const nBn = _bytesToBn(lib, components.n);
  const eBn = _bytesToBn(lib, components.e);
  const dBn = components.d ? _bytesToBn(lib, components.d) : null;
  if (lib.symbols.RSA_set0_key(rsa, nBn, eBn, dBn) !== 1) {
    lib.symbols.RSA_free(rsa);
    throw new Error('RSA_set0_key failed: ' + getErrorString());
  }
  if (components.p && components.q) {
    const pBn = _bytesToBn(lib, components.p);
    const qBn = _bytesToBn(lib, components.q);
    if (lib.symbols.RSA_set0_factors(rsa, pBn, qBn) !== 1) {
      lib.symbols.RSA_free(rsa);
      throw new Error('RSA_set0_factors failed: ' + getErrorString());
    }
    if (components.dp && components.dq && components.qi) {
      const dpBn = _bytesToBn(lib, components.dp);
      const dqBn = _bytesToBn(lib, components.dq);
      const qiBn = _bytesToBn(lib, components.qi);
      if (lib.symbols.RSA_set0_crt_params(rsa, dpBn, dqBn, qiBn) !== 1) {
        lib.symbols.RSA_free(rsa);
        throw new Error('RSA_set0_crt_params failed: ' + getErrorString());
      }
    }
  }
  const pkey = lib.symbols.EVP_PKEY_new();
  if (pkey === null) {
    lib.symbols.RSA_free(rsa);
    throw new Error('EVP_PKEY_new failed');
  }
  if (lib.symbols.EVP_PKEY_set1_RSA(pkey, rsa) !== 1) {
    lib.symbols.EVP_PKEY_free(pkey);
    lib.symbols.RSA_free(rsa);
    throw new Error('EVP_PKEY_set1_RSA failed: ' + getErrorString());
  }
  lib.symbols.RSA_free(rsa);
  return pkey;
}

/** Extract public EC coordinates from an `EVP_PKEY`. @internal */
export function ecPublicKeyCoords(
  pkey: object,
  namedCurve: string,
): {
  x: Uint8Array;
  y: Uint8Array;
} {
  const info = _CURVE_INFO[namedCurve];
  if (!info) throw new Error(`Unsupported EC curve: ${namedCurve}`);
  const lib = requireCrypto();
  const ecKey = lib.symbols.EVP_PKEY_get0_EC_KEY(pkey);
  if (ecKey === null) throw new Error('EVP_PKEY_get0_EC_KEY returned null');
  const group = lib.symbols.EC_KEY_get0_group(ecKey);
  const point = lib.symbols.EC_KEY_get0_public_key(ecKey);
  const outBuf = new Uint8Array(info.pointSize);
  const written = lib.symbols.EC_POINT_point2oct(group, point, 4, outBuf, info.pointSize, null);
  if (Number(written) !== info.pointSize)
    throw new Error('EC_POINT_point2oct failed: ' + getErrorString());
  const x = outBuf.slice(1, 1 + info.coordSize);
  const y = outBuf.slice(1 + info.coordSize);
  return { x, y };
}

/** Import an EC key from raw JWK coordinate bytes. @internal */
export function evpPkeyImportEcJwk(
  namedCurve: string,
  x: Uint8Array,
  y: Uint8Array,
  d?: Uint8Array,
): object {
  const info = _CURVE_INFO[namedCurve];
  if (!info) throw new Error(`Unsupported EC curve: ${namedCurve}`);
  const lib = requireCrypto();
  const nid = _curveNID(namedCurve);
  const ecKey = lib.symbols.EC_KEY_new_by_curve_name(nid);
  if (ecKey === null) throw new Error('EC_KEY_new_by_curve_name failed: ' + getErrorString());
  const pointBytes = new Uint8Array(info.pointSize);
  pointBytes[0] = 4;
  pointBytes.set(x, 1);
  pointBytes.set(y, 1 + info.coordSize);
  const group = lib.symbols.EC_KEY_get0_group(ecKey);
  const point = lib.symbols.EC_POINT_new(group);
  if (point === null) {
    lib.symbols.EC_KEY_free(ecKey);
    throw new Error('EC_POINT_new failed: ' + getErrorString());
  }
  if (lib.symbols.EC_POINT_oct2point(group, point, pointBytes, info.pointSize, null) !== 1) {
    lib.symbols.EC_POINT_free(point);
    lib.symbols.EC_KEY_free(ecKey);
    throw new Error('EC_POINT_oct2point failed: ' + getErrorString());
  }
  if (lib.symbols.EC_KEY_set_public_key(ecKey, point) !== 1) {
    lib.symbols.EC_POINT_free(point);
    lib.symbols.EC_KEY_free(ecKey);
    throw new Error('EC_KEY_set_public_key failed: ' + getErrorString());
  }
  lib.symbols.EC_POINT_free(point);
  if (d !== undefined) {
    const dBn = lib.symbols.BN_bin2bn(d, d.length, null);
    if (dBn === null) {
      lib.symbols.EC_KEY_free(ecKey);
      throw new Error('BN_bin2bn(d) failed: ' + getErrorString());
    }
    if (lib.symbols.EC_KEY_set_private_key(ecKey, dBn) !== 1) {
      lib.symbols.BN_free(dBn);
      lib.symbols.EC_KEY_free(ecKey);
      throw new Error('EC_KEY_set_private_key failed: ' + getErrorString());
    }
    lib.symbols.BN_free(dBn);
  }
  if (lib.symbols.EC_KEY_check_key(ecKey) !== 1) {
    lib.symbols.EC_KEY_free(ecKey);
    throw new Error('EC_KEY_check_key failed: ' + getErrorString());
  }
  const pkey = lib.symbols.EVP_PKEY_new();
  if (pkey === null) {
    lib.symbols.EC_KEY_free(ecKey);
    throw new Error('EVP_PKEY_new failed: ' + getErrorString());
  }
  if (lib.symbols.EVP_PKEY_set1_EC_KEY(pkey, ecKey) !== 1) {
    lib.symbols.EVP_PKEY_free(pkey);
    lib.symbols.EC_KEY_free(ecKey);
    throw new Error('EVP_PKEY_set1_EC_KEY failed: ' + getErrorString());
  }
  lib.symbols.EC_KEY_free(ecKey);
  return pkey;
}

/** Export a private key as unencrypted PKCS8 DER. @internal */
export function evpPkeyExportPkcs8(pkey: object): Uint8Array {
  const lib = requireCrypto();
  const p8 = lib.symbols.EVP_PKEY2PKCS8(pkey);
  if (p8 === null) throw new Error('EVP_PKEY2PKCS8 failed: ' + getErrorString());
  try {
    const len = lib.symbols.i2d_PKCS8_PRIV_KEY_INFO(p8, null);
    if (len <= 0)
      throw new Error('i2d_PKCS8_PRIV_KEY_INFO (length query) failed: ' + getErrorString());
    const der = new Uint8Array(len);
    const pp = ptrPtrBuf(der);
    const written = lib.symbols.i2d_PKCS8_PRIV_KEY_INFO(p8, pp);
    if (written <= 0)
      throw new Error('i2d_PKCS8_PRIV_KEY_INFO (write) failed: ' + getErrorString());
    return der;
  } finally {
    lib.symbols.PKCS8_PRIV_KEY_INFO_free(p8);
  }
}

/** Import a private key from unencrypted PKCS8 DER. @internal */
export function evpPkeyImportPkcs8(der: Uint8Array): object {
  const lib = requireCrypto();
  const pp = ptrPtrBuf(der);
  const p8 = lib.symbols.d2i_PKCS8_PRIV_KEY_INFO(null, pp, der.length);
  if (p8 === null) throw new Error('d2i_PKCS8_PRIV_KEY_INFO failed: ' + getErrorString());
  try {
    const pkey = lib.symbols.EVP_PKCS82PKEY(p8);
    if (pkey === null) throw new Error('EVP_PKCS82PKEY failed: ' + getErrorString());
    return pkey;
  } finally {
    lib.symbols.PKCS8_PRIV_KEY_INFO_free(p8);
  }
}

/** Derive an ECDH shared secret. @internal */
export function evpPkeyDeriveEcdh(privateKey: object, publicKey: object): Uint8Array {
  const lib = requireCrypto();
  const ctx = lib.symbols.EVP_PKEY_CTX_new(privateKey, null);
  if (ctx === null) throw new Error('EVP_PKEY_CTX_new failed: ' + getErrorString());
  try {
    if (lib.symbols.EVP_PKEY_derive_init(ctx) !== 1) {
      throw new Error('EVP_PKEY_derive_init failed: ' + getErrorString());
    }
    if (lib.symbols.EVP_PKEY_derive_set_peer(ctx, publicKey) !== 1) {
      throw new Error('EVP_PKEY_derive_set_peer failed: ' + getErrorString());
    }
    const lenBuf = new Uint8Array(8);
    if (lib.symbols.EVP_PKEY_derive(ctx, null, lenBuf) !== 1) {
      throw new Error('EVP_PKEY_derive (length query) failed: ' + getErrorString());
    }
    const secretLen = Number(new DataView(lenBuf.buffer).getBigUint64(0, true));
    const secret = new Uint8Array(secretLen);
    const len2 = new Uint8Array(8);
    new DataView(len2.buffer).setBigUint64(0, BigInt(secretLen), true);
    if (lib.symbols.EVP_PKEY_derive(ctx, secret, len2) !== 1) {
      throw new Error('EVP_PKEY_derive (write) failed: ' + getErrorString());
    }
    return secret;
  } finally {
    lib.symbols.EVP_PKEY_CTX_free(ctx);
  }
}

/** Derive an X25519 shared secret, rejecting all-zero outputs per RFC 7748 §6.1. @internal */
export function evpPkeyDeriveX25519(privateKey: object, publicKey: object): Uint8Array {
  const secret = evpPkeyDeriveEcdh(privateKey, publicKey);
  if (secret.byteLength !== 32) {
    throw new Error(`X25519 shared secret must be 32 bytes (got ${secret.byteLength})`);
  }
  let acc = 0;
  for (let i = 0; i < secret.byteLength; i++) acc |= secret[i]!;
  if (acc === 0) {
    throw new Error('X25519 derived all-zero shared secret');
  }
  return secret;
}

/** Extract the private EC scalar as fixed-width bytes. @internal */
export function ecPrivateKeyD(pkey: object, coordSize: number): Uint8Array {
  const lib = requireCrypto();
  const ecKey = lib.symbols.EVP_PKEY_get0_EC_KEY(pkey);
  if (ecKey === null) throw new Error('EVP_PKEY_get0_EC_KEY returned null');
  const bn = lib.symbols.EC_KEY_get0_private_key(ecKey);
  if (bn === null)
    throw new Error('EC_KEY_get0_private_key returned null (key has no private component)');
  const numBytes = Math.ceil(lib.symbols.BN_num_bits(bn) / 8);
  const raw = new Uint8Array(numBytes);
  lib.symbols.BN_bn2bin(bn, raw);
  if (numBytes === coordSize) return raw;
  const padded = new Uint8Array(coordSize);
  padded.set(raw, coordSize - numBytes);
  return padded;
}
