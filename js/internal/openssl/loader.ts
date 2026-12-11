/**
 * internal:openssl/loader — shared OpenSSL dylib discovery, lazy loading, and
 * instance compatibility checks.
 *
 * `libcrypto` and `libssl` are opened lazily on first use rather than at module
 * evaluation time. Crypto-only Realms that import `internal:openssl/crypto`
 * resolve only `libcrypto` and never `dlopen` `libssl`. When `libssl` is opened
 * lazily by `internal:openssl/ssl`, it binds both SSL and crypto symbols
 * through `libssl`'s dependency graph so opaque objects remain in a single
 * OpenSSL instance.
 *
 * @internal
 */
import { dlopen, Pointer, type DynamicLibrary, type NativeSymbolMap } from 'fino:ffi';
import { libraryCandidates, loadFirst, type LibraryCandidate } from 'internal:ffi/library';

// ---------------------------------------------------------------------------
// Library search paths
// ---------------------------------------------------------------------------
// See LIBRARIES in internal:ffi/library for why macOS never tries a bare name.
const _cryptoPaths: LibraryCandidate[] = libraryCandidates('libcrypto');
const _sslPaths: LibraryCandidate[] = libraryCandidates('libssl');

// ---------------------------------------------------------------------------
// FFI symbol tables
// ---------------------------------------------------------------------------
export const _cryptoSymbols = {
  RAND_bytes: {
    parameters: ['buffer', 'i32'],
    result: 'i32',
  },
  EVP_MD_CTX_new: {
    parameters: [],
    result: 'pointer',
  },
  EVP_MD_CTX_free: {
    parameters: ['pointer'],
    result: 'void',
  },
  EVP_MD_CTX_reset: {
    parameters: ['pointer'],
    result: 'i32',
  },
  EVP_DigestInit_ex: {
    parameters: ['pointer', 'pointer', 'pointer'],
    result: 'i32',
  },
  EVP_DigestUpdate: {
    parameters: ['pointer', 'buffer', 'usize'],
    result: 'i32',
  },
  EVP_DigestFinal_ex: {
    parameters: ['pointer', 'buffer', 'buffer'],
    result: 'i32',
  },
  EVP_DigestSignInit: {
    parameters: ['pointer', 'pointer', 'pointer', 'pointer', 'pointer'],
    result: 'i32',
  },
  EVP_DigestSign: {
    parameters: ['pointer', 'buffer', 'buffer', 'buffer', 'usize'],
    result: 'i32',
  },
  EVP_DigestVerifyInit: {
    parameters: ['pointer', 'pointer', 'pointer', 'pointer', 'pointer'],
    result: 'i32',
  },
  EVP_DigestVerify: {
    parameters: ['pointer', 'buffer', 'usize', 'buffer', 'usize'],
    result: 'i32',
  },
  EVP_sha1: {
    parameters: [],
    result: 'pointer',
  },
  EVP_sha256: {
    parameters: [],
    result: 'pointer',
  },
  EVP_sha384: {
    parameters: [],
    result: 'pointer',
  },
  EVP_sha512: {
    parameters: [],
    result: 'pointer',
  },
  HMAC: {
    parameters: ['pointer', 'buffer', 'i32', 'buffer', 'usize', 'buffer', 'buffer'],
    result: 'pointer',
  },
  EVP_CIPHER_CTX_new: {
    parameters: [],
    result: 'pointer',
  },
  EVP_CIPHER_CTX_free: {
    parameters: ['pointer'],
    result: 'void',
  },
  EVP_CIPHER_CTX_reset: {
    parameters: ['pointer'],
    result: 'i32',
  },
  EVP_EncryptInit_ex: {
    parameters: ['pointer', 'pointer', 'pointer', 'buffer', 'buffer'],
    result: 'i32',
  },
  EVP_EncryptUpdate: {
    parameters: ['pointer', 'buffer', 'buffer', 'buffer', 'i32'],
    result: 'i32',
  },
  EVP_EncryptFinal_ex: {
    parameters: ['pointer', 'buffer', 'buffer'],
    result: 'i32',
  },
  EVP_DecryptInit_ex: {
    parameters: ['pointer', 'pointer', 'pointer', 'buffer', 'buffer'],
    result: 'i32',
  },
  EVP_DecryptUpdate: {
    parameters: ['pointer', 'buffer', 'buffer', 'buffer', 'i32'],
    result: 'i32',
  },
  EVP_DecryptFinal_ex: {
    parameters: ['pointer', 'buffer', 'buffer'],
    result: 'i32',
  },
  EVP_CIPHER_CTX_ctrl: {
    parameters: ['pointer', 'i32', 'i32', 'buffer'],
    result: 'i32',
  },
  EVP_CIPHER_CTX_set_flags: {
    parameters: ['pointer', 'i32'],
    result: 'void',
  },
  EVP_aes_128_gcm: {
    parameters: [],
    result: 'pointer',
  },
  EVP_aes_192_gcm: {
    parameters: [],
    result: 'pointer',
  },
  EVP_aes_256_gcm: {
    parameters: [],
    result: 'pointer',
  },
  EVP_aes_128_cbc: {
    parameters: [],
    result: 'pointer',
  },
  EVP_aes_192_cbc: {
    parameters: [],
    result: 'pointer',
  },
  EVP_aes_256_cbc: {
    parameters: [],
    result: 'pointer',
  },
  EVP_aes_128_ctr: {
    parameters: [],
    result: 'pointer',
  },
  EVP_aes_192_ctr: {
    parameters: [],
    result: 'pointer',
  },
  EVP_aes_256_ctr: {
    parameters: [],
    result: 'pointer',
  },
  EVP_aes_128_wrap: {
    parameters: [],
    result: 'pointer',
  },
  EVP_aes_192_wrap: {
    parameters: [],
    result: 'pointer',
  },
  EVP_aes_256_wrap: {
    parameters: [],
    result: 'pointer',
  },
  ERR_clear_error: {
    parameters: [],
    result: 'void',
  },
  ERR_get_error: {
    parameters: [],
    result: 'u64',
  },
  ERR_error_string_n: {
    parameters: ['u64', 'buffer', 'usize'],
    result: 'void',
  },
  PKCS5_PBKDF2_HMAC: {
    parameters: ['buffer', 'i32', 'buffer', 'i32', 'i32', 'pointer', 'i32', 'buffer'],
    result: 'i32',
  },
  EVP_PKEY_CTX_new: {
    parameters: ['pointer', 'pointer'],
    result: 'pointer',
  },
  EVP_PKEY_CTX_free: {
    parameters: ['pointer'],
    result: 'void',
  },
  EVP_PKEY_derive_init: {
    parameters: ['pointer'],
    result: 'i32',
  },
  EVP_PKEY_derive_set_peer: {
    parameters: ['pointer', 'pointer'],
    result: 'i32',
  },
  EVP_PKEY_derive: {
    parameters: ['pointer', 'buffer', 'buffer'],
    result: 'i32',
  },
  EC_KEY_get0_private_key: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  BN_num_bits: {
    parameters: ['pointer'],
    result: 'i32',
  },
  BN_bn2bin: {
    parameters: ['pointer', 'buffer'],
    result: 'i32',
  },
  BN_bin2bn: {
    parameters: ['buffer', 'i32', 'pointer'],
    result: 'pointer',
  },
  BN_free: {
    parameters: ['pointer'],
    result: 'void',
  },
  EC_KEY_set_private_key: {
    parameters: ['pointer', 'pointer'],
    result: 'i32',
  },
  EC_POINT_mul: {
    parameters: ['pointer', 'pointer', 'pointer', 'pointer', 'pointer', 'pointer'],
    result: 'i32',
  },
  RSA_new: {
    parameters: [],
    result: 'pointer',
  },
  RSA_free: {
    parameters: ['pointer'],
    result: 'void',
  },
  RSA_generate_key_ex: {
    parameters: ['pointer', 'i32', 'pointer', 'pointer'],
    result: 'i32',
  },
  RSA_size: {
    parameters: ['pointer'],
    result: 'i32',
  },
  RSA_get0_key: {
    parameters: ['pointer', 'pointer', 'pointer', 'pointer'],
    result: 'void',
  },
  RSA_get0_factors: {
    parameters: ['pointer', 'pointer', 'pointer'],
    result: 'void',
  },
  RSA_get0_crt_params: {
    parameters: ['pointer', 'pointer', 'pointer', 'pointer'],
    result: 'void',
  },
  RSA_set0_key: {
    parameters: ['pointer', 'pointer', 'pointer', 'pointer'],
    result: 'i32',
  },
  RSA_set0_factors: {
    parameters: ['pointer', 'pointer', 'pointer'],
    result: 'i32',
  },
  RSA_set0_crt_params: {
    parameters: ['pointer', 'pointer', 'pointer', 'pointer'],
    result: 'i32',
  },
  BN_new: {
    parameters: [],
    result: 'pointer',
  },
  BN_set_word: {
    parameters: ['pointer', 'u64'],
    result: 'i32',
  },
  BN_bn2binpad: {
    parameters: ['pointer', 'buffer', 'i32'],
    result: 'i32',
  },
  EVP_PKEY_set1_RSA: {
    parameters: ['pointer', 'pointer'],
    result: 'i32',
  },
  EVP_PKEY_get1_RSA: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  i2d_PUBKEY: {
    parameters: ['pointer', 'buffer'],
    result: 'i32',
  },
  d2i_PUBKEY: {
    parameters: ['pointer', 'buffer', 'i32'],
    result: 'pointer',
  },
  EVP_PKEY_encrypt_init: {
    parameters: ['pointer'],
    result: 'i32',
  },
  EVP_PKEY_encrypt: {
    parameters: ['pointer', 'buffer', 'buffer', 'buffer', 'usize'],
    result: 'i32',
  },
  EVP_PKEY_decrypt_init: {
    parameters: ['pointer'],
    result: 'i32',
  },
  EVP_PKEY_decrypt: {
    parameters: ['pointer', 'buffer', 'buffer', 'buffer', 'usize'],
    result: 'i32',
  },
  EVP_PKEY_CTX_set_rsa_padding: {
    parameters: ['pointer', 'i32'],
    result: 'i32',
  },
  EVP_PKEY_CTX_set_rsa_oaep_md: {
    parameters: ['pointer', 'pointer'],
    result: 'i32',
  },
  EVP_PKEY_CTX_set_rsa_mgf1_md: {
    parameters: ['pointer', 'pointer'],
    result: 'i32',
  },
  EVP_PKEY_CTX_set0_rsa_oaep_label: {
    parameters: ['pointer', 'pointer', 'i32'],
    result: 'i32',
  },
  CRYPTO_malloc: {
    parameters: ['usize', 'pointer', 'i32'],
    result: 'pointer',
  },
  CRYPTO_free: {
    parameters: ['pointer', 'pointer', 'i32'],
    result: 'void',
  },
  EVP_PKEY_sign_init: {
    parameters: ['pointer'],
    result: 'i32',
  },
  EVP_PKEY_sign: {
    parameters: ['pointer', 'buffer', 'buffer', 'buffer', 'usize'],
    result: 'i32',
  },
  EVP_PKEY_verify_init: {
    parameters: ['pointer'],
    result: 'i32',
  },
  EVP_PKEY_verify: {
    parameters: ['pointer', 'buffer', 'usize', 'buffer', 'usize'],
    result: 'i32',
  },
  EVP_PKEY_CTX_set_rsa_pss_saltlen: {
    parameters: ['pointer', 'i32'],
    result: 'i32',
  },
  EVP_PKEY_CTX_set_signature_md: {
    parameters: ['pointer', 'pointer'],
    result: 'i32',
  },
  EVP_PKEY2PKCS8: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  i2d_PKCS8_PRIV_KEY_INFO: {
    parameters: ['pointer', 'buffer'],
    result: 'i32',
  },
  d2i_PKCS8_PRIV_KEY_INFO: {
    parameters: ['pointer', 'buffer', 'i32'],
    result: 'pointer',
  },
  EVP_PKCS82PKEY: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  PKCS8_PRIV_KEY_INFO_free: {
    parameters: ['pointer'],
    result: 'void',
  },
  OBJ_txt2nid: {
    parameters: ['buffer'],
    result: 'i32',
  },
  EC_KEY_new_by_curve_name: {
    parameters: ['i32'],
    result: 'pointer',
  },
  EC_KEY_generate_key: {
    parameters: ['pointer'],
    result: 'i32',
  },
  EC_KEY_free: {
    parameters: ['pointer'],
    result: 'void',
  },
  EC_KEY_get0_group: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  EC_KEY_get0_public_key: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  EC_KEY_set_public_key: {
    parameters: ['pointer', 'pointer'],
    result: 'i32',
  },
  EC_KEY_check_key: {
    parameters: ['pointer'],
    result: 'i32',
  },
  EC_POINT_new: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  EC_POINT_free: {
    parameters: ['pointer'],
    result: 'void',
  },
  EC_POINT_point2oct: {
    parameters: ['pointer', 'pointer', 'i32', 'buffer', 'usize', 'pointer'],
    result: 'usize',
  },
  EC_POINT_oct2point: {
    parameters: ['pointer', 'pointer', 'buffer', 'usize', 'pointer'],
    result: 'i32',
  },
  EVP_PKEY_new: {
    parameters: [],
    result: 'pointer',
  },
  EVP_PKEY_free: {
    parameters: ['pointer'],
    result: 'void',
  },
  EVP_PKEY_up_ref: {
    parameters: ['pointer'],
    result: 'i32',
  },
  EVP_PKEY_new_raw_private_key: {
    parameters: ['i32', 'pointer', 'buffer', 'usize'],
    result: 'pointer',
  },
  EVP_PKEY_new_raw_public_key: {
    parameters: ['i32', 'pointer', 'buffer', 'usize'],
    result: 'pointer',
  },
  EVP_PKEY_get_raw_private_key: {
    parameters: ['pointer', 'buffer', 'buffer'],
    result: 'i32',
  },
  EVP_PKEY_get_raw_public_key: {
    parameters: ['pointer', 'buffer', 'buffer'],
    result: 'i32',
  },
  EVP_PKEY_set1_EC_KEY: {
    parameters: ['pointer', 'pointer'],
    result: 'i32',
  },
  EVP_PKEY_get0_EC_KEY: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  ECDSA_sign: {
    parameters: ['i32', 'buffer', 'i32', 'buffer', 'buffer', 'pointer'],
    result: 'i32',
  },
  ECDSA_verify: {
    parameters: ['i32', 'buffer', 'i32', 'buffer', 'i32', 'pointer'],
    result: 'i32',
  },
} satisfies NativeSymbolMap;

export const _sslSymbols = {
  TLS_client_method: {
    parameters: [],
    result: 'pointer',
  },
  TLS_server_method: {
    parameters: [],
    result: 'pointer',
  },
  SSL_CTX_new: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  SSL_CTX_free: {
    parameters: ['pointer'],
    result: 'void',
  },
  SSL_new: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  SSL_free: {
    parameters: ['pointer'],
    result: 'void',
  },
  SSL_set_connect_state: {
    parameters: ['pointer'],
    result: 'void',
  },
  SSL_set_accept_state: {
    parameters: ['pointer'],
    result: 'void',
  },
  SSL_set_ex_data: {
    parameters: ['pointer', 'i32', 'pointer'],
    result: 'i32',
  },
  SSL_set_fd: {
    parameters: ['pointer', 'i32'],
    result: 'i32',
  },
  SSL_connect: {
    parameters: ['pointer'],
    result: 'i32',
  },
  SSL_accept: {
    parameters: ['pointer'],
    result: 'i32',
  },
  SSL_CTX_set_alpn_select_cb: {
    parameters: ['pointer', 'pointer', 'pointer'],
    result: 'void',
  },
  SSL_CTX_callback_ctrl: {
    parameters: ['pointer', 'i32', 'pointer'],
    result: 'i64',
  },
  SSL_CTX_ctrl: {
    parameters: ['pointer', 'i32', 'i64', 'buffer'],
    result: 'i64',
  },
  SSL_set_SSL_CTX: {
    parameters: ['pointer', 'pointer'],
    result: 'pointer',
  },
  SSL_read: {
    parameters: ['pointer', 'buffer', 'i32'],
    result: 'i32',
  },
  SSL_write: {
    parameters: ['pointer', 'buffer', 'i32'],
    result: 'i32',
  },
  SSL_shutdown: {
    parameters: ['pointer'],
    result: 'i32',
  },
  SSL_get_error: {
    parameters: ['pointer', 'i32'],
    result: 'i32',
  },
  SSL_pending: {
    parameters: ['pointer'],
    result: 'i32',
  },
  SSL_is_init_finished: {
    parameters: ['pointer'],
    result: 'i32',
  },
  SSL_CTX_set_verify: {
    parameters: ['pointer', 'i32', 'pointer'],
    result: 'void',
  },
  SSL_set_verify: {
    parameters: ['pointer', 'i32', 'pointer'],
    result: 'void',
  },
  SSL_CTX_set_default_verify_paths: {
    parameters: ['pointer'],
    result: 'i32',
  },
  SSL_CTX_load_verify_locations: {
    parameters: ['pointer', 'buffer', 'buffer'],
    result: 'i32',
  },
  SSL_CTX_get_cert_store: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  BIO_new_mem_buf: {
    parameters: ['buffer', 'i32'],
    result: 'pointer',
  },
  BIO_free: {
    parameters: ['pointer'],
    result: 'i32',
  },
  PEM_read_bio_X509: {
    parameters: ['pointer', 'pointer', 'pointer', 'pointer'],
    result: 'pointer',
  },
  X509_STORE_add_cert: {
    parameters: ['pointer', 'pointer'],
    result: 'i32',
  },
  SSL_CTX_set_ciphersuites: {
    parameters: ['pointer', 'buffer'],
    result: 'i32',
  },
  SSL_CTX_set_max_early_data: {
    parameters: ['pointer', 'u32'],
    result: 'i32',
  },
  SSL_CTX_set_recv_max_early_data: {
    parameters: ['pointer', 'u32'],
    result: 'i32',
  },
  SSL_CTX_set_keylog_callback: {
    parameters: ['pointer', 'pointer'],
    result: 'void',
  },
  SSL_ctrl: {
    parameters: ['pointer', 'i32', 'i64', 'buffer'],
    result: 'i64',
  },
  SSL_set1_host: {
    parameters: ['pointer', 'buffer'],
    result: 'i32',
  },
  SSL_get0_param: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  X509_VERIFY_PARAM_set1_ip_asc: {
    parameters: ['pointer', 'buffer'],
    result: 'i32',
  },
  SSL_new_session_ticket: {
    parameters: ['pointer'],
    result: 'i32',
  },
  SSL_set_max_early_data: {
    parameters: ['pointer', 'u32'],
    result: 'i32',
  },
  SSL_set_recv_max_early_data: {
    parameters: ['pointer', 'u32'],
    result: 'i32',
  },
  SSL_set_quic_tls_early_data_enabled: {
    parameters: ['pointer', 'i32'],
    result: 'void',
  },
  SSL_get1_session: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  SSL_get_current_cipher: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  SSL_CIPHER_get_name: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  SSL_CIPHER_get_version: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  SSL_get_verify_result: {
    parameters: ['pointer'],
    result: 'i64',
  },
  SSL_get_servername: {
    parameters: ['pointer', 'i32'],
    result: 'pointer',
  },
  SSL_get1_peer_certificate: {
    parameters: ['pointer'],
    result: 'pointer',
  },
  SSL_export_keying_material: {
    parameters: ['pointer', 'buffer', 'usize', 'buffer', 'usize', 'buffer', 'usize', 'i32'],
    result: 'i32',
  },
  X509_verify_cert_error_string: {
    parameters: ['i64'],
    result: 'pointer',
  },
  X509_free: {
    parameters: ['pointer'],
    result: 'void',
  },
  i2d_X509: {
    parameters: ['pointer', 'buffer'],
    result: 'i32',
  },
  SSL_set_session: {
    parameters: ['pointer', 'pointer'],
    result: 'i32',
  },
  SSL_SESSION_get_max_early_data: {
    parameters: ['pointer'],
    result: 'u32',
  },
  SSL_SESSION_set_max_early_data: {
    parameters: ['pointer', 'u32'],
    result: 'i32',
  },
  SSL_SESSION_free: {
    parameters: ['pointer'],
    result: 'void',
  },
  i2d_SSL_SESSION: {
    parameters: ['pointer', 'buffer'],
    result: 'i32',
  },
  d2i_SSL_SESSION: {
    parameters: ['pointer', 'buffer', 'i64'],
    result: 'pointer',
  },
  SSL_CTX_use_certificate_file: {
    parameters: ['pointer', 'buffer', 'i32'],
    result: 'i32',
  },
  SSL_CTX_use_certificate_chain_file: {
    parameters: ['pointer', 'buffer'],
    result: 'i32',
  },
  SSL_CTX_use_PrivateKey_file: {
    parameters: ['pointer', 'buffer', 'i32'],
    result: 'i32',
  },
  SSL_CTX_check_private_key: {
    parameters: ['pointer'],
    result: 'i32',
  },
  SSL_CTX_set_alpn_protos: {
    parameters: ['pointer', 'buffer', 'u32'],
    result: 'i32',
  },
  SSL_get0_alpn_selected: {
    parameters: ['pointer', 'buffer', 'buffer'],
    result: 'void',
  },
  SSL_set_alpn_protos: {
    parameters: ['pointer', 'buffer', 'u32'],
    result: 'i32',
  },
} satisfies NativeSymbolMap;

/** Bound OpenSSL `libcrypto` dynamic library handle. @internal */
export type CryptoLibrary = DynamicLibrary<typeof _cryptoSymbols>;
/** Bound OpenSSL `libssl` dynamic library handle. @internal */
export type SslLibrary = DynamicLibrary<typeof _sslSymbols>;

let _cryptoAttempted = false;
let _libcrypto: CryptoLibrary | null = null;
let _sslAttempted = false;
let _libssl: SslLibrary | null = null;

function _samePointer(left: ArrayBuffer, right: ArrayBuffer): boolean {
  return new DataView(left).getBigUint64(0, true) === new DataView(right).getBigUint64(0, true);
}

/**
 * Lazily open `libcrypto` without touching `libssl`.
 *
 * Returns the cached handle on repeat calls, or `null` if no compatible
 * `libcrypto` library could be loaded.
 *
 * @internal
 */
export function loadCrypto(): CryptoLibrary | null {
  if (_cryptoAttempted) return _libcrypto;
  _cryptoAttempted = true;
  _libcrypto = loadFirst(_cryptoPaths, (path) => dlopen(path, _cryptoSymbols))?.value ?? null;
  return _libcrypto;
}

/**
 * Lazily open `libssl` together with its `libcrypto` dependency graph.
 *
 * Opening both symbol tables through `libssl` guarantees that opaque keys,
 * certificates, contexts, and sessions come from the same OpenSSL instance.
 * Never called at module evaluation time so crypto-only Realms do not load
 * `libssl`.
 *
 * @internal
 */
export function loadSsl(): SslLibrary | null {
  if (_sslAttempted) return _libssl;
  _sslAttempted = true;
  const loaded = loadFirst(_sslPaths, (path) =>
    dlopen(path, { ..._cryptoSymbols, ..._sslSymbols }),
  );
  _libssl = loaded?.value ?? null;
  if (_libssl !== null && _libcrypto === null) {
    _libcrypto = _libssl as unknown as CryptoLibrary;
    _cryptoAttempted = true;
  }
  return _libssl;
}

/** Whether `loadCrypto()` has been attempted in this Realm. @internal */
export function isCryptoLoaded(): boolean {
  return _cryptoAttempted;
}

/** Whether `loadSsl()` has been attempted in this Realm. @internal */
export function isSslLoaded(): boolean {
  return _sslAttempted;
}

/**
 * Whether `libcrypto` is available (loads `libcrypto` lazily if not yet loaded).
 *
 * @internal
 */
export function isCryptoAvailable(): boolean {
  return loadCrypto() !== null;
}

/**
 * Whether `libssl` is available (loads `libssl` lazily if not yet loaded).
 *
 * @internal
 */
export function isTlsAvailable(): boolean {
  return loadSsl() !== null;
}

/** Return the loaded `libcrypto` handle or throw if unavailable. @internal */
export function requireCrypto(): CryptoLibrary {
  const lib = loadCrypto();
  if (lib === null) throw new Error('OpenSSL not available');
  return lib;
}

/** Return the loaded `libssl` handle or throw if unavailable. @internal */
export function requireSsl(): SslLibrary {
  const lib = loadSsl();
  if (lib === null) throw new Error('OpenSSL SSL not available');
  return lib;
}

/**
 * Clear the thread-local OpenSSL error queue if a library is already loaded.
 *
 * @internal
 */
export function clearErrorQueue(): void {
  const lib = _libcrypto ?? (_libssl as unknown as CryptoLibrary | null);
  lib?.symbols.ERR_clear_error?.();
}

/**
 * Read the most recent OpenSSL error as text and drain the error queue.
 *
 * Returns `OpenSSL not available` when `libcrypto` is missing and `no error`
 * when the OpenSSL error queue is empty. Otherwise it pops the primary error
 * code with `ERR_get_error()`, formats it with `ERR_error_string_n()`, and
 * clears any remaining queued errors with `ERR_clear_error()` so stale errors
 * cannot leak into later calls or other Realms sharing the reactor thread.
 *
 * @internal
 */
export function getErrorString(): string {
  const lib = _libcrypto ?? (_libssl as unknown as CryptoLibrary | null) ?? loadCrypto();
  if (lib === null) return 'OpenSSL not available';
  const code = lib.symbols.ERR_get_error();
  if (code === 0n) return 'no error';
  const buf = new ArrayBuffer(256);
  lib.symbols.ERR_error_string_n(code, buf, 256);
  clearErrorQueue();
  const bytes = new Uint8Array(buf);
  const end = bytes.indexOf(0);
  return String.fromCharCode(...bytes.subarray(0, end >= 0 ? end : bytes.length));
}

/**
 * Check whether a native extension uses this Realm's OpenSSL instance.
 *
 * Compare resolved SSL allocator and crypto release function addresses before
 * sharing opaque OpenSSL objects. Matching version strings alone do not prove
 * that two loaded libraries share an instance. `pointers` supplies the resolved
 * `SSL_new` and `EVP_PKEY_free` addresses as native pointer buffers in this
 * process. Keep the extension library alive while sharing its native objects.
 * Missing TLS or crypto support returns `false`; this function never calls the
 * supplied native addresses.
 *
 * @internal
 */
export function isOpenSslLibraryCompatible(pointers: {
  SSL_new: ArrayBuffer;
  EVP_PKEY_free: ArrayBuffer;
}): boolean {
  const ssl = loadSsl();
  const crypto = loadCrypto();
  return (
    ssl !== null &&
    crypto !== null &&
    _samePointer(pointers.SSL_new, ssl.pointers.SSL_new) &&
    _samePointer(pointers.EVP_PKEY_free, crypto.pointers.EVP_PKEY_free)
  );
}

/**
 * Build an 8-byte little-endian buffer containing the native address of `buf`.
 *
 * Used by OpenSSL `i2d_*` and `d2i_*` functions taking `unsigned char **pp`.
 *
 * @internal
 */
export function ptrPtrBuf(buf: Uint8Array): Uint8Array {
  const addr = Pointer.addr(buf);
  const pp = new Uint8Array(8);
  new DataView(pp.buffer).setBigUint64(0, addr, true);
  return pp;
}
