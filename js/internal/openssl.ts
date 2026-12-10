/**
 * internal:openssl — compatibility barrel over `internal:openssl/{loader,crypto,ssl}`.
 *
 * New builtin code should import directly from `internal:openssl/crypto`
 * (which never loads `libssl`), `internal:openssl/ssl` (which loads `libssl`
 * lazily on first SSL call), or `internal:openssl/loader`. This barrel
 * preserves all legacy exports for existing callers.
 *
 * @internal
 */
export {
  isCryptoAvailable,
  isCryptoLoaded,
  isOpenSslLibraryCompatible,
  isSslLoaded,
  isTlsAvailable,
  getErrorString,
} from './openssl/loader.ts';
export {
  cryptoAvailable,
  EvpKey,
  IncrementalDigest,
  cipherDecrypt,
  cipherEncrypt,
  digest,
  ecPrivateKeyD,
  ecPublicKeyCoords,
  ecdsaCoordSize,
  ecdsaSign,
  ecdsaVerify,
  ed25519Sign,
  ed25519Verify,
  evpPkeyDeriveEcdh,
  evpPkeyExportPkcs8,
  evpPkeyExportRawPrivateEd25519,
  evpPkeyExportRawPublicEd25519,
  evpPkeyExportSpki,
  evpPkeyExportSpkiDer,
  evpPkeyExportSpkiRsa,
  evpPkeyFree,
  evpPkeyGenerateEc,
  evpPkeyGenerateEcP256,
  evpPkeyGenerateEd25519,
  evpPkeyGenerateRsa,
  evpPkeyImportEcJwk,
  evpPkeyImportPkcs8,
  evpPkeyImportRawPrivateEd25519,
  evpPkeyImportRawPublicEd25519,
  evpPkeyImportSpki,
  evpPkeyImportSpkiDer,
  evpPkeyImportSpkiRsa,
  evpPkeyUpRef,
  hkdf,
  hmac,
  pbkdf2,
  randBytes,
  rsaImportComponents,
  rsaOaepDecrypt,
  rsaOaepEncrypt,
  rsaPkcs1Sign,
  rsaPkcs1Verify,
  rsaPssSign,
  rsaPssVerify,
  type CipherResult,
  type RsaKeyComponents,
} from './openssl/crypto.ts';
export {
  SSL_ERROR_NONE,
  SSL_ERROR_SSL,
  SSL_ERROR_SYSCALL,
  SSL_ERROR_WANT_READ,
  SSL_ERROR_WANT_WRITE,
  SSL_ERROR_ZERO_RETURN,
  SSL_VERIFY_FAIL_IF_NO_PEER_CERT,
  SSL_VERIFY_PEER,
  SslContext,
  SslHandle,
  sslAccept,
  sslConnect,
  sslCtxAddCaCertificates,
  sslCtxFree,
  sslCtxLoadCertKey,
  sslCtxLoadVerifyLocations,
  sslCtxNewClient,
  sslCtxNewServer,
  sslCtxSetAlpnProtos,
  sslCtxSetAlpnServerProtos,
  sslCtxSetCipherSuites,
  sslCtxSetDefaultVerifyPaths,
  sslCtxSetGroups,
  sslCtxSetKeylogCallback,
  sslCtxSetMaxEarlyData,
  sslCtxSetPermissiveVerify,
  sslCtxSetRecvMaxEarlyData,
  sslCtxSetServernameCallback,
  sslCtxSetVerify,
  sslCtxUseCertKey,
  sslEnableQuicEarlyData,
  sslExportKeyingMaterial,
  sslExportSession,
  sslFree,
  sslGetAlpnSelected,
  sslGetCurrentCipherInfo,
  sslGetError,
  sslGetPeerCertificate,
  sslGetServername,
  sslGetVerifyResult,
  sslImportSession,
  sslIsInitFinished,
  sslNew,
  sslNewSessionTicket,
  sslPending,
  sslRead,
  sslSetAcceptState,
  sslSetAlpnProtos,
  sslSetAppData,
  sslSetConnectState,
  sslSetFd,
  sslSetHostname,
  sslSetMaxEarlyData,
  sslSetRecvMaxEarlyData,
  sslSetVerify,
  sslShutdown,
  sslWrite,
  type SslCallbackHandle,
  type SslCipherInfo,
  type SslImportedSession,
  type SslVerifyResult,
} from './openssl/ssl.ts';
import { isTlsAvailable } from './openssl/loader.ts';

/**
 * Whether `libssl` is available.
 *
 * Legacy compatibility export on the `internal:openssl` barrel. Prefer
 * `isTlsAvailable()` from `internal:openssl/ssl` so `libssl` is not opened at
 * module evaluation time.
 *
 * @internal
 */
export const tlsAvailable = isTlsAvailable();
