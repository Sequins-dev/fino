/**
 * internal:net/quic/ngtcp2/crypto — polymorphic ngtcp2 TLS crypto backend.
 *
 * Hides the choice between OpenSSL (`libngtcp2_crypto_ossl`) and GnuTLS
 * (`libngtcp2_crypto_gnutls`) behind the polymorphic `QuicTlsContext` and
 * `QuicTlsSession` interfaces, implemented directly by
 * `OpenSslQuicTlsContext` / `OpenSslQuicTlsSession` and
 * `GnuTlsQuicContext` / `GnuTlsQuicSession`.
 *
 * Backend selection happens once at factory time (`newServerContext` /
 * `newClientContext`); callers then invoke methods directly on the context and
 * session objects without branching on backend tags. Both contexts and sessions
 * implement `[Symbol.dispose]()`.
 *
 * ngtcp2 crypto helpers: https://nghttp2.org/ngtcp2/
 *
 * @internal
 */
import {
  getErrorString,
  SSL_VERIFY_FAIL_IF_NO_PEER_CERT,
  SSL_VERIFY_PEER,
  SslContext,
  SslHandle,
} from '../../../openssl/ssl.ts';
import { Pointer } from './bindings.ts';
import {
  cryptoBackend as osslBackend,
  cryptoOsslAvailable,
  newCryptoOsslContext,
  ptr as osslPtr,
  requireCryptoOssl,
  sym as osslSym,
} from './crypto-ossl.ts';
import {
  cryptoBackend as gnutlsBackend,
  cryptoGnutlsAvailable,
  GnuTlsQuicContext,
  GnuTlsQuicSession,
  initCryptoGnutls,
  ptr as gnutlsPtr,
  requireCryptoGnutls,
  sym as gnutlsSym,
} from './crypto-gnutls.ts';

export { GnuTlsQuicContext, GnuTlsQuicSession } from './crypto-gnutls.ts';

/** Names which ngtcp2 crypto helper library backs the runtime. @internal */
export type QuicCryptoBackend = 'ossl' | 'gnutls';

/** Outcome of resuming a TLS session from serialized ticket bytes. @internal */
export type QuicImportedSession = {
  /** True when the serialized ticket was accepted and resumption will be attempted. */
  resumed: boolean;
  /** Bytes of 0-RTT early data the resumed session allows; effectively unbounded on GnuTLS. */
  maxEarlyData: number;
};

/** Snapshot of negotiated TLS parameters read after a QUIC handshake completes. @internal */
export type QuicTlsHandshakeInfo = {
  /** Server name the peer requested via SNI, or the caller's fallback when unset. */
  servername: string | null;
  /** ALPN protocol selected for the connection (e.g. `'h3'`), or `''` if none. */
  protocol: string;
  /** Negotiated cipher suite name, or `null` when unavailable. */
  cipher: string | null;
  /** Negotiated TLS protocol version string, or `null` when unavailable. */
  cipherVersion: string | null;
  /** Human-readable reason a peer certificate failed validation, or `null` if it passed. */
  validationErrorReason: string | null;
  /** Backend verification result code; `0` means the certificate validated successfully. */
  validationErrorCode: number;
};

/** Sources of trusted CA certificates for peer verification. @internal */
export type QuicCaOptions = {
  /** Path to a PEM file of one or more CA certificates. */
  file?: string;
  /** Path to a directory of hashed CA certificates. */
  directory?: string;
  /** In-memory CA material: a PEM string, DER/PEM bytes, or an array of either. */
  pem?: string | Uint8Array | Array<string | Uint8Array>;
};

/** Optional TLS settings shared by `newServerContext` and `newClientContext`. @internal */
export type QuicTlsContextOptions = {
  /** Server shorthand: `true` maps to `clientAuth: 'require'` when `clientAuth` is unset. */
  verifyClient?: boolean | undefined;
  /** Client-certificate policy for a server context: `'none'`, `'request'`, or `'require'`. */
  clientAuth?: 'none' | 'request' | 'require' | undefined;
  /** When `false`, verification runs but failures are tolerated (permissive verify). */
  rejectUnauthorized?: boolean | undefined;
  /** Trusted CA sources used to verify the peer certificate. */
  ca?: QuicCaOptions | undefined;
  /** Client mutual-TLS certificate path (paired with `privateKeyFile`). */
  certificateFile?: string | undefined;
  /** Client mutual-TLS private key path (paired with `certificateFile`). */
  privateKeyFile?: string | undefined;
  /** Key-exchange groups to offer (OpenSSL only); throws on the GnuTLS backend. */
  groups?: readonly string[] | null | undefined;
};

/**
 * Polymorphic QUIC TLS configuration shared across connections.
 *
 * Implemented by `OpenSslQuicTlsContext` and `GnuTlsQuicContext`. Owns native
 * TLS configuration state and registered callbacks; release with `dispose()` or
 * `using`.
 *
 * @internal
 */
export interface QuicTlsContext extends Disposable {
  readonly backend: QuicCryptoBackend;
  readonly cipherSuites: readonly string[] | null;
  readonly groups: readonly string[] | null;
  readonly clientAuth?: 'none' | 'request' | 'require' | undefined;
  newServerSession(alpnProtocols: string[], earlyDataMax?: number): QuicTlsSession;
  newClientSession(
    alpnProtocols: string[],
    serverName: string,
    verifyPeer: boolean,
    earlyDataMax?: number,
  ): QuicTlsSession;
  setSNIContexts(entries: ReadonlyMap<string, QuicTlsContext>): void;
  dispose(): void;
  [Symbol.dispose](): void;
}

/**
 * Polymorphic per-connection QUIC TLS handshake session.
 *
 * Implemented by `OpenSslQuicTlsSession` and `GnuTlsQuicSession`. Owns native
 * session state; release with `dispose()` or `using`.
 *
 * @internal
 */
export interface QuicTlsSession extends Disposable {
  readonly backend: QuicCryptoBackend;
  getAlpnSelected(): string;
  getHandshakeInfo(fallbackServername?: string | null): QuicTlsHandshakeInfo;
  getPeerCertificate(): Uint8Array | null;
  exportKeyingMaterial(label: string, context: Uint8Array, length: number): ArrayBuffer;
  exportSession(): Uint8Array | null;
  importSession(data: Uint8Array, earlyDataMax?: number): QuicImportedSession;
  sendSessionTicket(count?: number): void;
  setSessionTicketCallback(callback: ((ticket: Uint8Array) => void) | null): void;
  setConnectionRef(connRef: ArrayBuffer): void;
  clearConnectionRef(): void;
  newNativeHandle(): ArrayBuffer;
  freeNativeHandle(nativeHandle: ArrayBuffer): void;
  configureSessionForConnection(role: 'client' | 'server'): void;
  dispose(): void;
  [Symbol.dispose](): void;
}

/** The crypto backend selected at load time, or `null` when neither library is installed. @internal */
export const cryptoBackend: QuicCryptoBackend | null = cryptoOsslAvailable
  ? osslBackend
  : gnutlsBackend;

/** Whether any ngtcp2 crypto backend is present. @internal */
export const cryptoAvailable = cryptoOsslAvailable || cryptoGnutlsAvailable;

/** FFI symbol table of the selected backend's ngtcp2 crypto library. @internal */
export const sym = cryptoOsslAvailable ? osslSym : gnutlsSym;

/** Function pointers for the selected backend's ngtcp2 crypto callbacks. @internal */
export const ptr = cryptoOsslAvailable ? osslPtr : gnutlsPtr;

/** Assert that a crypto backend is present. @internal */
export function requireCrypto(): void {
  if (cryptoOsslAvailable) requireCryptoOssl();
  else if (cryptoGnutlsAvailable) requireCryptoGnutls();
  else {
    throw new Error(
      'no ngtcp2 crypto backend found. Install libngtcp2_crypto_ossl or libngtcp2_crypto_gnutls',
    );
  }
}

/** Initialize the selected crypto backend; call once before creating contexts. @internal */
export function initCrypto(): void {
  requireCrypto();
  if (cryptoBackend === 'ossl') osslSym!.ngtcp2_crypto_ossl_init();
  else initCryptoGnutls();
}

function configureOpenSslCa(
  ctx: SslContext,
  ca: QuicCaOptions | undefined,
  verifyPeer: boolean,
): void {
  if (ca?.pem !== undefined) ctx.addCaCertificates(ca.pem);
  if (ca?.file !== undefined || ca?.directory !== undefined) {
    ctx.loadVerifyLocations(ca.file ?? null, ca.directory ?? null);
  } else if (verifyPeer) {
    ctx.setDefaultVerifyPaths();
  }
}

/**
 * OpenSSL implementation of `QuicTlsContext`.
 *
 * Wraps an owning `SslContext` from `internal:openssl/ssl`.
 *
 * @internal
 */
export class OpenSslQuicTlsContext implements QuicTlsContext {
  readonly backend = 'ossl' as const;
  readonly cipherSuites: readonly string[] | null;
  readonly groups: readonly string[] | null;
  readonly clientAuth?: 'none' | 'request' | 'require' | undefined;

  #ctx: SslContext;
  #verifyMode: number;

  private constructor(
    ctx: SslContext,
    cipherSuites: readonly string[] | null,
    groups: readonly string[] | null,
    verifyMode: number,
    clientAuth?: 'none' | 'request' | 'require',
  ) {
    this.#ctx = ctx;
    this.cipherSuites = cipherSuites;
    this.groups = groups;
    this.#verifyMode = verifyMode;
    this.clientAuth = clientAuth;
  }

  /** Create a server-side OpenSSL QUIC context. */
  static server(
    certFile: string,
    keyFile: string,
    alpnProtocols: string[],
    cipherSuites: readonly string[] | null = null,
    onKeylogLine?: (line: string) => void,
    tlsOptions: QuicTlsContextOptions = {},
  ): OpenSslQuicTlsContext {
    const clientAuth =
      tlsOptions.clientAuth ?? (tlsOptions.verifyClient === true ? 'require' : 'none');
    const ctx = SslContext.server();
    try {
      if (cipherSuites !== null) ctx.setCipherSuites(cipherSuites);
      if (tlsOptions.groups !== undefined && tlsOptions.groups !== null) {
        ctx.setGroups(tlsOptions.groups);
      }
      ctx.useCertKey(certFile, keyFile);
      const verifyMode =
        clientAuth === 'none'
          ? 0
          : SSL_VERIFY_PEER | (clientAuth === 'require' ? SSL_VERIFY_FAIL_IF_NO_PEER_CERT : 0);
      if (verifyMode !== 0) {
        if (tlsOptions.rejectUnauthorized === false) ctx.setPermissiveVerify(verifyMode);
        else ctx.setVerify(verifyMode);
      }
      configureOpenSslCa(ctx, tlsOptions.ca, verifyMode !== 0);
      ctx.setAlpnServerProtos(alpnProtocols);
      if (onKeylogLine !== undefined) ctx.setKeylogCallback(onKeylogLine);
      return new OpenSslQuicTlsContext(
        ctx,
        cipherSuites,
        tlsOptions.groups ?? null,
        verifyMode,
        clientAuth,
      );
    } catch (error) {
      ctx.dispose();
      throw error;
    }
  }

  /** Create a client-side OpenSSL QUIC context. */
  static client(
    verifyPeer: boolean,
    cipherSuites: readonly string[] | null = null,
    onKeylogLine?: (line: string) => void,
    tlsOptions: QuicTlsContextOptions = {},
  ): OpenSslQuicTlsContext {
    const ctx = SslContext.client();
    try {
      if (cipherSuites !== null) ctx.setCipherSuites(cipherSuites);
      if (tlsOptions.groups !== undefined && tlsOptions.groups !== null) {
        ctx.setGroups(tlsOptions.groups);
      }
      if (tlsOptions.certificateFile !== undefined && tlsOptions.privateKeyFile !== undefined) {
        ctx.useCertKey(tlsOptions.certificateFile, tlsOptions.privateKeyFile);
      }
      const verifyMode = verifyPeer ? SSL_VERIFY_PEER : 0;
      ctx.setVerify(verifyMode);
      configureOpenSslCa(ctx, tlsOptions.ca, verifyPeer);
      if (onKeylogLine !== undefined) ctx.setKeylogCallback(onKeylogLine);
      return new OpenSslQuicTlsContext(ctx, cipherSuites, tlsOptions.groups ?? null, verifyMode);
    } catch (error) {
      ctx.dispose();
      throw error;
    }
  }

  /** Underlying `SslContext` (used for SNI handoff between OpenSSL contexts). */
  get sslContext(): SslContext {
    return this.#ctx;
  }

  newServerSession(_alpnProtocols: string[], earlyDataMax = 0): OpenSslQuicTlsSession {
    if (earlyDataMax > 0) {
      this.#ctx.setMaxEarlyData(earlyDataMax);
      this.#ctx.setRecvMaxEarlyData(earlyDataMax);
    }
    const ssl = this.#ctx.newHandle();
    try {
      if (this.#verifyMode !== 0) ssl.setVerify(this.#verifyMode);
      const rc = osslSym!.ngtcp2_crypto_ossl_configure_server_session(ssl.handle) as number;
      if (rc !== 0) {
        throw new Error('ngtcp2_crypto_ossl_configure_server_session failed: ' + getErrorString());
      }
      if (this.#verifyMode !== 0) ssl.setVerify(this.#verifyMode);
      if (earlyDataMax > 0) {
        ssl.setMaxEarlyData(earlyDataMax);
        ssl.setRecvMaxEarlyData(earlyDataMax);
        ssl.enableQuicEarlyData(true);
      }
      ssl.setAcceptState();
      return new OpenSslQuicTlsSession(ssl);
    } catch (error) {
      ssl.dispose();
      throw error;
    }
  }

  newClientSession(
    alpnProtocols: string[],
    serverName: string,
    verifyPeer: boolean,
    earlyDataMax = 0,
  ): OpenSslQuicTlsSession {
    const ssl = this.#ctx.newHandle();
    try {
      if (serverName.length > 0 || verifyPeer) {
        ssl.setHostname(serverName);
      }
      ssl.setAlpnProtos(alpnProtocols);
      if (earlyDataMax > 0) ssl.setMaxEarlyData(earlyDataMax);
      const rc = osslSym!.ngtcp2_crypto_ossl_configure_client_session(ssl.handle) as number;
      if (rc !== 0) {
        throw new Error('ngtcp2_crypto_ossl_configure_client_session failed: ' + getErrorString());
      }
      ssl.setConnectState();
      return new OpenSslQuicTlsSession(ssl);
    } catch (error) {
      ssl.dispose();
      throw error;
    }
  }

  setSNIContexts(entries: ReadonlyMap<string, QuicTlsContext>): void {
    const handles = new Map<string, SslContext>();
    for (const [name, entry] of entries) {
      if (!(entry instanceof OpenSslQuicTlsContext)) {
        throw new Error(
          'QUIC per-SNI TLS contexts are only supported by the OpenSSL crypto backend',
        );
      }
      handles.set(name, entry.sslContext);
    }
    this.#ctx.setServernameCallback(handles);
  }

  dispose(): void {
    this.#ctx.dispose();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}

/**
 * OpenSSL implementation of `QuicTlsSession`.
 *
 * Wraps an owning `SslHandle` from `internal:openssl/ssl`.
 *
 * @internal
 */
export class OpenSslQuicTlsSession implements QuicTlsSession {
  readonly backend = 'ossl' as const;
  #ssl: SslHandle;

  constructor(ssl: SslHandle) {
    this.#ssl = ssl;
  }

  getAlpnSelected(): string {
    return this.#ssl.getAlpnSelected() ?? '';
  }

  getHandshakeInfo(fallbackServername: string | null = null): QuicTlsHandshakeInfo {
    const protocol = this.getAlpnSelected();
    const cipher = this.#ssl.getCurrentCipherInfo();
    const validation = this.#ssl.getVerifyResult();
    return {
      servername: this.#ssl.getServername() ?? fallbackServername,
      protocol,
      cipher: cipher.cipher,
      cipherVersion: cipher.cipherVersion,
      validationErrorReason: validation.reason,
      validationErrorCode: validation.code,
    };
  }

  getPeerCertificate(): Uint8Array | null {
    return this.#ssl.getPeerCertificate();
  }

  exportKeyingMaterial(label: string, context: Uint8Array, length: number): ArrayBuffer {
    return this.#ssl.exportKeyingMaterial(label, context, length);
  }

  exportSession(): Uint8Array | null {
    return this.#ssl.exportSession();
  }

  importSession(data: Uint8Array, earlyDataMax = 0): QuicImportedSession {
    const imported = this.#ssl.importSession(data, earlyDataMax);
    if (imported.imported && imported.maxEarlyData > 0) {
      this.#ssl.enableQuicEarlyData(true);
    }
    return {
      resumed: imported.imported,
      maxEarlyData: imported.maxEarlyData,
    };
  }

  sendSessionTicket(_count = 1): void {
    this.#ssl.newSessionTicket();
  }

  setSessionTicketCallback(_callback: ((ticket: Uint8Array) => void) | null): void {
    // OpenSSL surfaces session tickets through exportSession(); no-op here.
  }

  setConnectionRef(connRef: ArrayBuffer): void {
    this.#ssl.setAppData(Pointer.of(connRef));
  }

  clearConnectionRef(): void {
    if (this.#ssl.disposed) return;
    this.#ssl.setAppData(null);
  }

  newNativeHandle(): ArrayBuffer {
    return newCryptoOsslContext(this.#ssl.handle);
  }

  freeNativeHandle(nativeHandle: ArrayBuffer): void {
    osslSym!.ngtcp2_crypto_ossl_ctx_del(nativeHandle);
  }

  configureSessionForConnection(_role: 'client' | 'server'): void {
    // OpenSSL sessions are configured when created; no-op here.
  }

  dispose(): void {
    this.#ssl.dispose();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}

/**
 * Create a server-side `QuicTlsContext` using the active runtime crypto backend.
 *
 * @internal
 */
export function newServerContext(
  certFile: string,
  keyFile: string,
  alpnProtocols: string[],
  cipherSuites: readonly string[] | null = null,
  onKeylogLine?: (line: string) => void,
  tlsOptions: QuicTlsContextOptions = {},
): QuicTlsContext {
  if (cryptoBackend === 'ossl') {
    return OpenSslQuicTlsContext.server(
      certFile,
      keyFile,
      alpnProtocols,
      cipherSuites,
      onKeylogLine,
      tlsOptions,
    );
  }
  return GnuTlsQuicContext.server(certFile, keyFile, cipherSuites, onKeylogLine, tlsOptions);
}

/**
 * Create a client-side `QuicTlsContext` using the active runtime crypto backend.
 *
 * @internal
 */
export function newClientContext(
  verifyPeer: boolean,
  cipherSuites: readonly string[] | null = null,
  onKeylogLine?: (line: string) => void,
  tlsOptions: QuicTlsContextOptions = {},
): QuicTlsContext {
  if (cryptoBackend === 'ossl') {
    return OpenSslQuicTlsContext.client(verifyPeer, cipherSuites, onKeylogLine, tlsOptions);
  }
  return GnuTlsQuicContext.client(verifyPeer, cipherSuites, onKeylogLine, tlsOptions);
}

/** Return an empty handshake info snapshot when no TLS session is present. @internal */
export function emptyHandshakeInfo(fallbackServername: string | null = null): QuicTlsHandshakeInfo {
  return {
    servername: fallbackServername,
    protocol: '',
    cipher: null,
    cipherVersion: null,
    validationErrorReason: null,
    validationErrorCode: 0,
  };
}
