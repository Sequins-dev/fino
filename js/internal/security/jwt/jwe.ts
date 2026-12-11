/**
 * internal:security/jwt/jwe — compact JWE AES-GCM encryption and decryption
 * with `dir`, `RSA-OAEP`, and `RSA-OAEP-256` key management.
 *
 * Re-exported publicly by `fino:security/jwt`.
 *
 * @internal
 */
import {
  base64urlDecode,
  base64urlEncode,
  base64urlJson,
  parseBase64urlJson,
  toBytes,
  utf8,
} from 'internal:security/encoding';
import {
  keyFor,
  rejectUnsupportedCrit,
  type JwtKeyInput,
  type JwtResult,
} from 'internal:security/jwt/jws';
import { randomBytes } from 'fino:security/random';
import { Jwk, type JsonWebKeyLike } from 'fino:security/jwk';

/**
 * Supported compact JWE key-management algorithms.
 *
 * `dir` uses the supplied symmetric key directly as the content-encryption key.
 * RSA-OAEP variants wrap a fresh content-encryption key for each token.
 */
export type JweAlgorithm = 'dir' | 'RSA-OAEP' | 'RSA-OAEP-256';

/**
 * Supported compact JWE content-encryption algorithms.
 *
 * `A128GCM` uses a 16-byte content-encryption key; `A256GCM` uses 32 bytes.
 */
export type JweEncryption = 'A128GCM' | 'A256GCM';

/**
 * Options for encrypting a compact JWE with a JSON payload.
 *
 * The algorithm controls key management and `encryption` controls AES-GCM
 * content encryption. Additional header fields are protected by authenticated
 * encryption.
 */
export interface JwtEncryptOptions {
  /** JWE key-management algorithm. */
  algorithm: JweAlgorithm;
  /** JWE content-encryption algorithm (`A128GCM` or `A256GCM`). */
  encryption: JweEncryption;
  /** Additional protected JWE header fields merged after `typ`, `alg`, and `enc`. */
  header?: Record<string, unknown>;
}

async function importAesKey(bytes: Uint8Array, usages: KeyUsage[]): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    bytes as BufferSource,
    {
      name: 'AES-GCM',
      length: bytes.byteLength * 8,
    },
    false,
    usages,
  );
}

const SUPPORTED_JWE_ALGS = new Set<string>(['dir', 'RSA-OAEP', 'RSA-OAEP-256']);
const SUPPORTED_JWE_ENCS = new Set<string>(['A128GCM', 'A256GCM']);

function cekLength(enc: JweEncryption): number {
  if (enc === 'A128GCM') return 16;
  if (enc === 'A256GCM') return 32;
  throw new Error(`Unsupported JWE encryption: ${String(enc)}`);
}

/**
 * Encrypt a compact JWE with a JSON payload using AES-GCM content encryption.
 *
 * The returned string is the five-part compact JWE form. With `dir`, the
 * symmetric key is used directly as the CEK. With RSA-OAEP, a fresh CEK is
 * generated and encrypted for the recipient. Key import and crypto failures
 * reject the promise.
 */
export async function jwtEncrypt(
  payload: Record<string, unknown>,
  key: JsonWebKeyLike,
  options: JwtEncryptOptions,
): Promise<string> {
  if (!SUPPORTED_JWE_ALGS.has(options.algorithm)) {
    throw new Error(`Unsupported JWE algorithm: ${String(options.algorithm)}`);
  }
  if (!SUPPORTED_JWE_ENCS.has(options.encryption)) {
    throw new Error(`Unsupported JWE encryption: ${String(options.encryption)}`);
  }
  const expectedCekLen = cekLength(options.encryption);
  const header = {
    typ: 'JWT',
    alg: options.algorithm,
    enc: options.encryption,
    ...options.header,
  };
  const protectedHeader = base64urlJson(header);
  let cek: Uint8Array;
  let encryptedKey = new Uint8Array();
  if (options.algorithm === 'dir') {
    if (key.kty !== 'oct' || typeof key.k !== 'string')
      throw new Error('dir JWE requires an oct JWK');
    cek = base64urlDecode(key.k);
    if (cek.byteLength !== expectedCekLen) {
      throw new Error('JWE content encryption key length mismatch');
    }
  } else {
    cek = randomBytes(expectedCekLen);
    const publicKey = await Jwk.from({
      ...Jwk.from(key).toPublic(),
      alg: options.algorithm,
    }).toCryptoKey(['encrypt']);
    encryptedKey = new Uint8Array(
      (await crypto.subtle.encrypt(
        { name: 'RSA-OAEP' },
        publicKey,
        cek as BufferSource,
      )) as ArrayBuffer,
    );
  }
  const iv = randomBytes(12);
  const aesKey = await importAesKey(cek, ['encrypt']);
  const encrypted = new Uint8Array(
    (await crypto.subtle.encrypt(
      {
        name: 'AES-GCM',
        iv: iv as BufferSource,
        additionalData: toBytes(protectedHeader) as BufferSource,
        tagLength: 128,
      },
      aesKey,
      toBytes(JSON.stringify(payload)) as BufferSource,
    )) as ArrayBuffer,
  );
  const tagLength = 16;
  const ciphertext = encrypted.subarray(0, encrypted.length - tagLength);
  const tag = encrypted.subarray(encrypted.length - tagLength);
  return [
    protectedHeader,
    base64urlEncode(encryptedKey),
    base64urlEncode(iv),
    base64urlEncode(ciphertext),
    base64urlEncode(tag),
  ].join('.');
}

/**
 * Decrypt a compact JWE and return decoded header and JSON payload.
 *
 * Throws for malformed compact tokens, unsupported algorithms/encryptions,
 * missing matching keys, or cryptographic decryption failures. Inner key
 * unwrapping and content decryption failures all throw a single opaque
 * `JWE decryption failed` error using a constant-flow CEK fallback per
 * RFC 7516 §11.4–§11.5 to avoid padding/length oracles.
 */
export async function jwtDecrypt(token: string, keys: JwtKeyInput): Promise<JwtResult> {
  const parts = token.split('.');
  if (parts.length !== 5) throw new Error('Invalid compact JWE');
  const header = parseBase64urlJson(parts[0]!);
  rejectUnsupportedCrit(header);
  const alg = typeof header.alg === 'string' ? header.alg : '';
  if (!SUPPORTED_JWE_ALGS.has(alg)) throw new Error('Unsupported JWE algorithm');
  const enc = typeof header.enc === 'string' ? header.enc : '';
  if (!SUPPORTED_JWE_ENCS.has(enc)) throw new Error('Unsupported JWE encryption');
  const expectedCekLen = cekLength(enc as JweEncryption);
  const key = keyFor(keys, header, alg, {
    use: 'enc',
    key_ops: ['decrypt'],
  });
  try {
    const iv = base64urlDecode(parts[2]!);
    const ciphertext = base64urlDecode(parts[3]!);
    const tag = base64urlDecode(parts[4]!);
    if (iv.byteLength !== 12 || tag.byteLength !== 16) {
      throw new Error('JWE decryption failed');
    }
    let cek: Uint8Array;
    let cekValid = false;
    if (alg === 'dir') {
      if (parts[1] !== '' || key.kty !== 'oct' || typeof key.k !== 'string') {
        throw new Error('JWE decryption failed');
      }
      cek = base64urlDecode(key.k);
      if (cek.byteLength !== expectedCekLen) {
        throw new Error('JWE decryption failed');
      }
      cekValid = true;
    } else {
      const effectiveKey = key.alg === undefined ? Jwk.from({ ...key, alg }) : key;
      const privateKey = await effectiveKey.toCryptoKey(['decrypt']);
      // Constant-flow CEK fallback (RFC 7516 §11.4–§11.5): always proceed to
      // AES-GCM decryption using a random CEK when RSA-OAEP unwrapping fails
      // or yields a mismatched length, and emit one opaque failure error.
      cek = randomBytes(expectedCekLen);
      try {
        const unwrapped = new Uint8Array(
          (await crypto.subtle.decrypt(
            { name: 'RSA-OAEP' },
            privateKey,
            base64urlDecode(parts[1]!) as BufferSource,
          )) as ArrayBuffer,
        );
        if (unwrapped.byteLength === expectedCekLen) {
          cek = unwrapped;
          cekValid = true;
        }
      } catch {
        // Keep random fallback CEK and continue to AES-GCM.
      }
    }
    const aesKey = await importAesKey(cek, ['decrypt']);
    const encrypted = new Uint8Array(ciphertext.byteLength + tag.byteLength);
    encrypted.set(ciphertext);
    encrypted.set(tag, ciphertext.byteLength);
    const plaintext = new Uint8Array(
      (await crypto.subtle.decrypt(
        {
          name: 'AES-GCM',
          iv: iv as BufferSource,
          additionalData: toBytes(parts[0]!) as BufferSource,
          tagLength: 128,
        },
        aesKey,
        encrypted as BufferSource,
      )) as ArrayBuffer,
    );
    if (!cekValid) throw new Error('JWE decryption failed');
    const parsed = JSON.parse(utf8(plaintext));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('JWE decryption failed');
    }
    return {
      header,
      payload: parsed as Record<string, unknown>,
    };
  } catch {
    throw new Error('JWE decryption failed');
  }
}
