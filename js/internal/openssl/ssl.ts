/**
 * internal:openssl/ssl — OpenSSL `libssl` FFI bindings and owning `SslContext` / `SslHandle`.
 *
 * `libssl` is **never** `dlopen`ed at module evaluation time. Every call in
 * this module resolves `libssl` lazily through `internal:openssl/loader` on
 * first use so crypto-only Realms never load `libssl`.
 *
 * Prefer the owning `SslContext` and `SslHandle` classes (both implementing
 * `[Symbol.dispose]()`) in new code. Legacy procedural `ssl*` helpers remain
 * exported for compatibility.
 *
 * @internal
 */
import { FfiCallback, Pointer } from 'fino:ffi';
import { cstr, readCStr } from 'internal:ffi/marshal';
import { env, os } from 'internal:process';
import { decodeUtf8, encodeUtf8 } from '../encoding.ts';
import {
  clearErrorQueue,
  getErrorString,
  isOpenSslLibraryCompatible,
  isSslLoaded,
  isTlsAvailable,
  ptrPtrBuf,
  requireSsl,
  type SslLibrary,
} from './loader.ts';

export {
  getErrorString,
  isOpenSslLibraryCompatible,
  isSslLoaded,
  isTlsAvailable,
} from './loader.ts';

const SSL_CTRL_SET_GROUPS_LIST = 92;
const SSL_CTRL_SET_TLSEXT_SERVERNAME_CB = 53;
const SSL_TLSEXT_ERR_OK = 0;
const SSL_TLSEXT_ERR_NOACK = 3;

/** Closable native FFI callback handle returned by SSL callback setters. @internal */
export interface SslCallbackHandle {
  close(): void;
}

/** Negotiated TLS cipher suite and protocol version reported by OpenSSL. @internal */
export interface SslCipherInfo {
  cipher: string | null;
  cipherVersion: string | null;
}

/** Peer-certificate verification status reported by OpenSSL. @internal */
export interface SslVerifyResult {
  code: number;
  reason: string | null;
}

/** Outcome of importing a serialized `SSL_SESSION` onto an `SSL*`. @internal */
export interface SslImportedSession {
  imported: boolean;
  maxEarlyData: number;
}

// ---------------------------------------------------------------------------
// ALPN and SNI helpers
// ---------------------------------------------------------------------------
function _encodeAlpnProtocols(protocols: string[]): Uint8Array {
  let totalLen = 0;
  const encoded = protocols.map((p) => {
    const b = encodeUtf8(p);
    totalLen += 1 + b.length;
    return b;
  });
  const buf = new Uint8Array(totalLen);
  let offset = 0;
  for (const b of encoded) {
    buf[offset++] = b.length;
    buf.set(b, offset);
    offset += b.length;
  }
  return buf;
}

function _normalizeServername(name: string): string {
  return name.endsWith('.') ? name.slice(0, -1).toLowerCase() : name.toLowerCase();
}

function _matchServername(name: string, entries: ReadonlyMap<string, object>): object | null {
  const normalized = _normalizeServername(name);
  const exact = entries.get(normalized);
  if (exact !== undefined) return exact;
  for (const [pattern, ctx] of entries) {
    if (!pattern.startsWith('*.')) continue;
    const suffix = pattern.slice(1);
    if (!normalized.endsWith(suffix)) continue;
    const prefix = normalized.slice(0, normalized.length - suffix.length);
    if (prefix.length > 0 && !prefix.includes('.')) return ctx;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Linux fallback CA bundle probing
// ---------------------------------------------------------------------------
// Static Linux OpenSSL builds compile in a build-time OPENSSLDIR that does not
// exist at runtime, so SSL_CTX_set_default_verify_paths() leaves the store
// empty unless SSL_CERT_FILE or SSL_CERT_DIR is configured.
const LINUX_CA_BUNDLE_FILES = [
  '/etc/ssl/certs/ca-certificates.crt', // Debian / Ubuntu / Gentoo / Arch
  '/etc/pki/tls/certs/ca-bundle.crt', // Fedora / RHEL 6+ / CentOS / Rocky / Alma
  '/etc/ssl/ca-bundle.pem', // openSUSE / SLES
  '/etc/pki/tls/cacert.pem', // OpenELEC
  '/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem', // CentOS / RHEL 7+
  '/etc/ssl/cert.pem', // Alpine Linux
  '/etc/certs/ca-certificates.crt', // older Debian / NixOS
] as const;

const LINUX_CA_BUNDLE_DIRS = [
  '/etc/ssl/certs',
  '/etc/pki/tls/certs',
  '/etc/ca-certificates',
] as const;

let _cachedLinuxCaFile: string | null = null;

function _hasNonEmptyEnv(value: string | undefined): boolean {
  return typeof value === 'string' && value.length > 0;
}

function _tryLoadVerifyLocation(
  lib: SslLibrary,
  ctx: object,
  caFile: string | null,
  caPath: string | null,
): boolean {
  const fileBuf = caFile !== null ? cstr(caFile) : null;
  const pathBuf = caPath !== null ? cstr(caPath) : null;
  const rc = lib.symbols.SSL_CTX_load_verify_locations(ctx, fileBuf, pathBuf);
  if (rc === 1) return true;
  clearErrorQueue();
  return false;
}

function _loadLinuxFallbackVerifyPaths(lib: SslLibrary, ctx: object): void {
  if (_hasNonEmptyEnv(env.SSL_CERT_FILE) || _hasNonEmptyEnv(env.SSL_CERT_DIR)) {
    return;
  }
  let failedCached: string | null = null;
  if (_cachedLinuxCaFile !== null) {
    if (_tryLoadVerifyLocation(lib, ctx, _cachedLinuxCaFile, null)) return;
    failedCached = _cachedLinuxCaFile;
    _cachedLinuxCaFile = null;
  }
  for (const candidate of LINUX_CA_BUNDLE_FILES) {
    if (candidate === failedCached) continue;
    if (_tryLoadVerifyLocation(lib, ctx, candidate, null)) {
      _cachedLinuxCaFile = candidate;
      return;
    }
  }
  for (const dir of LINUX_CA_BUNDLE_DIRS) {
    _tryLoadVerifyLocation(lib, ctx, null, dir);
  }
}

// ---------------------------------------------------------------------------
// SslContext — typed owning wrapper over OpenSSL SSL_CTX*
// ---------------------------------------------------------------------------
/**
 * Typed owning wrapper over an OpenSSL `SSL_CTX*`.
 *
 * Tracks FFI callbacks registered through its configuration methods (ALPN
 * server selector, keylog, SNI servername, and permissive verify) and closes
 * them automatically before freeing the `SSL_CTX*` on `dispose()` /
 * `[Symbol.dispose]()`. Disposal is idempotent; using a disposed context throws.
 *
 * @internal
 */
export class SslContext implements Disposable {
  #handle: object | null;
  #alpnCallback: SslCallbackHandle | null = null;
  #keylogCallback: SslCallbackHandle | null = null;
  #sniCallback: SslCallbackHandle | null = null;
  #verifyCallback: SslCallbackHandle | null = null;

  constructor(handle: object) {
    this.#handle = handle;
  }

  /** Take ownership of an existing raw `SSL_CTX*` pointer. */
  static wrap(handle: object): SslContext {
    return new SslContext(handle);
  }

  /** Create a new client `SslContext`. */
  static client(): SslContext {
    return new SslContext(sslCtxNewClient());
  }

  /** Create a new server `SslContext`. */
  static server(): SslContext {
    return new SslContext(sslCtxNewServer());
  }

  /** Create a server `SslContext` with PEM certificate chain, private key, and HTTP/1.1 ALPN. */
  static loadCertKey(certPath: string, keyPath: string): SslContext {
    return new SslContext(sslCtxLoadCertKey(certPath, keyPath));
  }

  /** Whether this context has already been disposed. */
  get disposed(): boolean {
    return this.#handle === null;
  }

  /** Underlying raw `SSL_CTX*` pointer; throws if already disposed. */
  get handle(): object {
    if (this.#handle === null) throw new Error('SslContext has been disposed');
    return this.#handle;
  }

  /** Create a new owning `SslHandle` from this context. */
  newHandle(): SslHandle {
    return SslHandle.fromContext(this);
  }

  /** Load a PEM certificate chain and private key into this context. */
  useCertKey(certPath: string, keyPath: string): void {
    sslCtxUseCertKey(this.handle, certPath, keyPath);
  }

  /** Set client-side ALPN protocols on this context. */
  setAlpnProtos(protocols: string[]): void {
    sslCtxSetAlpnProtos(this.handle, protocols);
  }

  /** Install a server-side ALPN selector callback owned by this context. */
  setAlpnServerProtos(protocols: string[]): SslCallbackHandle {
    const handle = this.handle;
    const cb = sslCtxSetAlpnServerProtos(handle, protocols) as SslCallbackHandle;
    this.#alpnCallback?.close();
    this.#alpnCallback = cb;
    return cb;
  }

  /** Restrict TLS 1.3 cipher suites on this context. */
  setCipherSuites(cipherSuites: readonly string[]): void {
    sslCtxSetCipherSuites(this.handle, cipherSuites);
  }

  /** Restrict TLS supported groups on this context. */
  setGroups(groups: readonly string[]): void {
    sslCtxSetGroups(this.handle, groups);
  }

  /** Install or replace the per-SNI servername callback owned by this context. */
  setServernameCallback(entries: ReadonlyMap<string, SslContext | object>): SslCallbackHandle {
    const handle = this.handle;
    const rawEntries = new Map<string, object>();
    for (const [name, entry] of entries) {
      rawEntries.set(name, entry instanceof SslContext ? entry.handle : entry);
    }
    const cb = sslCtxSetServernameCallback(handle, rawEntries) as SslCallbackHandle;
    this.#sniCallback?.close();
    this.#sniCallback = cb;
    return cb;
  }

  /** Configure OpenSSL default trust paths (with Linux fallback probing). */
  setDefaultVerifyPaths(): void {
    sslCtxSetDefaultVerifyPaths(this.handle);
  }

  /** Load CA certificates from explicit file and/or directory paths. */
  loadVerifyLocations(caFile: string | null, caPath: string | null): void {
    sslCtxLoadVerifyLocations(this.handle, caFile, caPath);
  }

  /** Add PEM-encoded CA certificate(s) to this context's trust store. */
  addCaCertificates(pem: string | Uint8Array | Array<string | Uint8Array>): void {
    sslCtxAddCaCertificates(this.handle, pem);
  }

  /** Set the peer verification mode bitmask (clearing any permissive callback). */
  setVerify(mode: number): void {
    sslCtxSetVerify(this.handle, mode);
    this.#verifyCallback?.close();
    this.#verifyCallback = null;
  }

  /** Install a permissive verify callback owned by this context. */
  setPermissiveVerify(mode: number): SslCallbackHandle {
    const handle = this.handle;
    const cb = sslCtxSetPermissiveVerify(handle, mode) as SslCallbackHandle;
    this.#verifyCallback?.close();
    this.#verifyCallback = cb;
    return cb;
  }

  /** Install an NSS keylog callback owned by this context. */
  setKeylogCallback(onLine: (line: string) => void): SslCallbackHandle {
    const handle = this.handle;
    const cb = sslCtxSetKeylogCallback(handle, onLine) as SslCallbackHandle;
    this.#keylogCallback?.close();
    this.#keylogCallback = cb;
    return cb;
  }

  /** Set the default maximum early-data bytes for sessions created from this context. */
  setMaxEarlyData(maxBytes: number): void {
    sslCtxSetMaxEarlyData(this.handle, maxBytes);
  }

  /** Set the default maximum early-data bytes this context accepts from peers. */
  setRecvMaxEarlyData(maxBytes: number): void {
    sslCtxSetRecvMaxEarlyData(this.handle, maxBytes);
  }

  /** Close owned callbacks and free the underlying `SSL_CTX*`; idempotent. */
  dispose(): void {
    const handle = this.#handle;
    if (handle === null) return;
    this.#handle = null;
    const alpn = this.#alpnCallback;
    const keylog = this.#keylogCallback;
    const sni = this.#sniCallback;
    const verify = this.#verifyCallback;
    this.#alpnCallback = null;
    this.#keylogCallback = null;
    this.#sniCallback = null;
    this.#verifyCallback = null;
    alpn?.close();
    keylog?.close();
    sni?.close();
    verify?.close();
    sslCtxFree(handle);
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}

// ---------------------------------------------------------------------------
// SslHandle — typed owning wrapper over OpenSSL SSL*
// ---------------------------------------------------------------------------
/**
 * Typed owning wrapper over an OpenSSL `SSL*` connection object.
 *
 * Implements `[Symbol.dispose]()` with idempotent `dispose()`. Calling any
 * operation after disposal throws an `Error`.
 *
 * @internal
 */
export class SslHandle implements Disposable {
  #handle: object | null;

  constructor(handle: object) {
    this.#handle = handle;
  }

  /** Take ownership of an existing raw `SSL*` pointer. */
  static wrap(handle: object): SslHandle {
    return new SslHandle(handle);
  }

  /** Allocate a new `SSL*` from an `SslContext` or raw `SSL_CTX*`. */
  static fromContext(ctx: SslContext | object): SslHandle {
    const rawCtx = ctx instanceof SslContext ? ctx.handle : ctx;
    return new SslHandle(sslNew(rawCtx));
  }

  /** Whether this handle has already been disposed. */
  get disposed(): boolean {
    return this.#handle === null;
  }

  /** Underlying raw `SSL*` pointer; throws if already disposed. */
  get handle(): object {
    if (this.#handle === null) throw new Error('SslHandle has been disposed');
    return this.#handle;
  }

  setConnectState(): void {
    sslSetConnectState(this.handle);
  }

  setAcceptState(): void {
    sslSetAcceptState(this.handle);
  }

  setFd(fd: number): void {
    sslSetFd(this.handle, fd);
  }

  setHostname(hostname: string): void {
    sslSetHostname(this.handle, hostname);
  }

  setAlpnProtos(protocols: string[]): void {
    sslSetAlpnProtos(this.handle, protocols);
  }

  getAlpnSelected(): string | null {
    return sslGetAlpnSelected(this.handle);
  }

  getCurrentCipherInfo(): SslCipherInfo {
    return sslGetCurrentCipherInfo(this.handle);
  }

  getVerifyResult(): SslVerifyResult {
    return sslGetVerifyResult(this.handle);
  }

  getPeerCertificate(): Uint8Array | null {
    return sslGetPeerCertificate(this.handle);
  }

  exportKeyingMaterial(label: string, context: Uint8Array, length: number): ArrayBuffer {
    return sslExportKeyingMaterial(this.handle, label, context, length);
  }

  getServername(): string | null {
    return sslGetServername(this.handle);
  }

  setVerify(mode: number): void {
    sslSetVerify(this.handle, mode);
  }

  newSessionTicket(): void {
    sslNewSessionTicket(this.handle);
  }

  setMaxEarlyData(maxBytes: number): void {
    sslSetMaxEarlyData(this.handle, maxBytes);
  }

  setRecvMaxEarlyData(maxBytes: number): void {
    sslSetRecvMaxEarlyData(this.handle, maxBytes);
  }

  enableQuicEarlyData(enabled: boolean): void {
    sslEnableQuicEarlyData(this.handle, enabled);
  }

  exportSession(): Uint8Array | null {
    return sslExportSession(this.handle);
  }

  importSession(data: Uint8Array, earlyDataMax = 0): SslImportedSession {
    return sslImportSession(this.handle, data, earlyDataMax);
  }

  setAppData(data: ArrayBuffer | null = null): void {
    sslSetAppData(this.handle, data);
  }

  isInitFinished(): boolean {
    return sslIsInitFinished(this.handle);
  }

  connect(): number {
    return sslConnect(this.handle);
  }

  accept(): number {
    return sslAccept(this.handle);
  }

  read(buf: ArrayBuffer | ArrayBufferView, len: number): number {
    return sslRead(this.handle, buf, len);
  }

  write(buf: Uint8Array | ArrayBuffer, len: number): number {
    return sslWrite(this.handle, buf, len);
  }

  shutdown(): number {
    return sslShutdown(this.handle);
  }

  getError(ret: number): number {
    return sslGetError(this.handle, ret);
  }

  pending(): number {
    return sslPending(this.handle);
  }

  /** Free the underlying `SSL*`; safe to call more than once. */
  dispose(): void {
    const handle = this.#handle;
    if (handle === null) return;
    this.#handle = null;
    sslFree(handle);
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}

// ---------------------------------------------------------------------------
// SSL — context management (procedural helpers)
// ---------------------------------------------------------------------------
/** Create a client TLS context (`SSL_CTX*`). @internal */
export function sslCtxNewClient(): object {
  const lib = requireSsl();
  const method = lib.symbols.TLS_client_method();
  const ctx = lib.symbols.SSL_CTX_new(method);
  if (ctx === null) throw new Error('SSL_CTX_new failed: ' + getErrorString());
  return ctx;
}

/** Create a server TLS context (`SSL_CTX*`). @internal */
export function sslCtxNewServer(): object {
  const lib = requireSsl();
  const method = lib.symbols.TLS_server_method();
  const ctx = lib.symbols.SSL_CTX_new(method);
  if (ctx === null) throw new Error('SSL_CTX_new failed: ' + getErrorString());
  return ctx;
}

/** Load a PEM certificate chain and private key into an existing SSL context. @internal */
export function sslCtxUseCertKey(ctx: object, certPath: string, keyPath: string): void {
  const lib = requireSsl();
  const certBuf = cstr(certPath);
  if (lib.symbols.SSL_CTX_use_certificate_chain_file(ctx, certBuf) !== 1) {
    throw new Error(`TLS: failed to load certificate chain "${certPath}": ` + getErrorString());
  }
  const keyBuf = cstr(keyPath);
  if (lib.symbols.SSL_CTX_use_PrivateKey_file(ctx, keyBuf, 1) !== 1) {
    throw new Error(`TLS: failed to load private key "${keyPath}": ` + getErrorString());
  }
  if (lib.symbols.SSL_CTX_check_private_key(ctx) !== 1) {
    throw new Error(
      `TLS: certificate "${certPath}" and key "${keyPath}" do not match: ` + getErrorString(),
    );
  }
}

/** Create a server SSL context, load a PEM cert chain + private key, and advertise `http/1.1`. @internal */
export function sslCtxLoadCertKey(certPath: string, keyPath: string): object {
  const lib = requireSsl();
  const ctx = sslCtxNewServer();
  const certBuf = cstr(certPath);
  const rc1 = lib.symbols.SSL_CTX_use_certificate_chain_file(ctx, certBuf);
  if (rc1 !== 1) {
    lib.symbols.SSL_CTX_free(ctx);
    throw new Error(`TLS: failed to load certificate chain "${certPath}": ` + getErrorString());
  }
  const keyBuf = cstr(keyPath);
  const rc2 = lib.symbols.SSL_CTX_use_PrivateKey_file(ctx, keyBuf, 1);
  if (rc2 !== 1) {
    lib.symbols.SSL_CTX_free(ctx);
    throw new Error(`TLS: failed to load private key "${keyPath}": ` + getErrorString());
  }
  const rc3 = lib.symbols.SSL_CTX_check_private_key(ctx);
  if (rc3 !== 1) {
    lib.symbols.SSL_CTX_free(ctx);
    throw new Error(
      `TLS: certificate "${certPath}" and key "${keyPath}" do not match: ` + getErrorString(),
    );
  }
  const alpnBuf = _encodeAlpnProtocols(['http/1.1']);
  lib.symbols.SSL_CTX_set_alpn_protos(ctx, alpnBuf, alpnBuf.length);
  return ctx;
}

/** Free an owning TLS context (`SSL_CTX*`). @internal */
export function sslCtxFree(ctx: object): void {
  requireSsl().symbols.SSL_CTX_free(ctx);
}

/** Set the ALPN protocol list on an `SSL_CTX*`. @internal */
export function sslCtxSetAlpnProtos(ctx: object, protocols: string[]): void {
  const lib = requireSsl();
  const buf = _encodeAlpnProtocols(protocols);
  const rc = lib.symbols.SSL_CTX_set_alpn_protos(ctx, buf, buf.length);
  if (rc !== 0) throw new Error('SSL_CTX_set_alpn_protos failed: ' + getErrorString());
}

/** Restrict TLS 1.3 cipher suites on an `SSL_CTX*`. @internal */
export function sslCtxSetCipherSuites(ctx: object, cipherSuites: readonly string[]): void {
  if (cipherSuites.length === 0) throw new TypeError('TLS cipher suite list must not be empty');
  const lib = requireSsl();
  const buf = cstr(cipherSuites.join(':'));
  const rc = lib.symbols.SSL_CTX_set_ciphersuites(ctx, buf);
  if (rc !== 1) throw new Error('SSL_CTX_set_ciphersuites failed: ' + getErrorString());
}

/** Restrict TLS supported groups on an `SSL_CTX*`. @internal */
export function sslCtxSetGroups(ctx: object, groups: readonly string[]): void {
  if (groups.length === 0) throw new TypeError('TLS group list must not be empty');
  const lib = requireSsl();
  const buf = cstr(groups.join(':'));
  const rc = lib.symbols.SSL_CTX_ctrl(ctx, SSL_CTRL_SET_GROUPS_LIST, 0n, buf);
  if (rc !== 1n && rc !== 1)
    throw new Error('SSL_CTX_set1_groups_list failed: ' + getErrorString());
}

/** Set the ALPN protocol list on a single `SSL*`. @internal */
export function sslSetAlpnProtos(ssl: object, protocols: string[]): void {
  const lib = requireSsl();
  const buf = _encodeAlpnProtocols(protocols);
  const rc = lib.symbols.SSL_set_alpn_protos(ssl, buf, buf.length);
  if (rc !== 0) throw new Error('SSL_set_alpn_protos failed: ' + getErrorString());
}

/** Query the negotiated ALPN protocol for an `SSL*`. @internal */
export function sslGetAlpnSelected(ssl: object): string | null {
  const lib = requireSsl();
  const dataBuf = new Uint8Array(8);
  const lenBuf = new Uint8Array(4);
  lib.symbols.SSL_get0_alpn_selected(ssl, dataBuf, lenBuf);
  const len = new DataView(lenBuf.buffer).getUint32(0, true);
  if (len === 0) return null;
  const bytes = Pointer.copyFrom(dataBuf, len) as Uint8Array;
  return decodeUtf8(bytes);
}

/** Return the negotiated cipher name and protocol version for an `SSL*`. @internal */
export function sslGetCurrentCipherInfo(ssl: object): SslCipherInfo {
  const lib = requireSsl();
  const cipher = lib.symbols.SSL_get_current_cipher(ssl) as ArrayBuffer | null;
  if (cipher === null) {
    return { cipher: null, cipherVersion: null };
  }
  return {
    cipher: readCStr(lib.symbols.SSL_CIPHER_get_name(cipher) as ArrayBuffer | null) || null,
    cipherVersion:
      readCStr(lib.symbols.SSL_CIPHER_get_version(cipher) as ArrayBuffer | null) || null,
  };
}

/** Return the OpenSSL peer-certificate verification result for an `SSL*`. @internal */
export function sslGetVerifyResult(ssl: object): SslVerifyResult {
  const lib = requireSsl();
  const code = Number(lib.symbols.SSL_get_verify_result(ssl) as number);
  const reason =
    code === 0
      ? null
      : readCStr(lib.symbols.X509_verify_cert_error_string(code) as ArrayBuffer | null) || null;
  return { code, reason };
}

/** Return the peer's leaf certificate as DER bytes, or `null` when absent. @internal */
export function sslGetPeerCertificate(ssl: object): Uint8Array | null {
  const lib = requireSsl();
  const cert = lib.symbols.SSL_get1_peer_certificate(ssl) as ArrayBuffer | null;
  if (cert === null) return null;
  try {
    const len = lib.symbols.i2d_X509(cert, null);
    if (len <= 0) return null;
    const der = new Uint8Array(len);
    const pp = ptrPtrBuf(der);
    const written = lib.symbols.i2d_X509(cert, pp);
    if (written <= 0) return null;
    return der;
  } finally {
    lib.symbols.X509_free(cert);
  }
}

/** Derive `length` bytes of RFC 5705 exported keying material for an `SSL*`. @internal */
export function sslExportKeyingMaterial(
  ssl: object,
  label: string,
  context: Uint8Array,
  length: number,
): ArrayBuffer {
  const lib = requireSsl();
  if (!Number.isInteger(length) || length < 0)
    throw new RangeError('TLS exporter length must be a non-negative integer');
  const out = new Uint8Array(length);
  const labelBytes = encodeUtf8(label);
  const rc = lib.symbols.SSL_export_keying_material(
    ssl,
    out,
    out.byteLength,
    labelBytes,
    labelBytes.byteLength,
    context,
    context.byteLength,
    1,
  ) as number;
  if (rc !== 1) throw new Error('SSL_export_keying_material failed: ' + getErrorString());
  return out.buffer;
}

/** Return the SNI server name requested on an `SSL*`, or `null`. @internal */
export function sslGetServername(ssl: object): string | null {
  const ptr = requireSsl().symbols.SSL_get_servername(ssl, 0) as ArrayBuffer | null;
  return readCStr(ptr) || null;
}

/** Install an SNI callback that swaps the active `SSL_CTX*` by requested hostname. @internal */
export function sslCtxSetServernameCallback(
  ctx: object,
  entries: ReadonlyMap<string, object>,
): object {
  const lib = requireSsl();
  const normalizedEntries = new Map<string, object>();
  for (const [name, entryCtx] of entries)
    normalizedEntries.set(_normalizeServername(name), entryCtx);
  const cb = new FfiCallback(
    {
      parameters: ['pointer', 'pointer', 'pointer'],
      result: 'i32',
    },
    (ssl: ArrayBuffer): number => {
      const servername = sslGetServername(ssl);
      if (servername === null) return SSL_TLSEXT_ERR_NOACK;
      const selected = _matchServername(servername, normalizedEntries);
      if (selected === null) return SSL_TLSEXT_ERR_NOACK;
      lib.symbols.SSL_set_SSL_CTX(ssl, selected);
      return SSL_TLSEXT_ERR_OK;
    },
  );
  const rc = lib.symbols.SSL_CTX_callback_ctrl(ctx, SSL_CTRL_SET_TLSEXT_SERVERNAME_CB, cb.pointer);
  if (rc !== 1n && rc !== 1) {
    cb.close();
    throw new Error('SSL_CTX_set_tlsext_servername_callback failed: ' + getErrorString());
  }
  return cb;
}

/** Configure a TLS context to use OpenSSL's default trust paths. @internal */
export function sslCtxSetDefaultVerifyPaths(ctx: object): void {
  const lib = requireSsl();
  const rc = lib.symbols.SSL_CTX_set_default_verify_paths(ctx);
  if (rc !== 1) throw new Error('SSL_CTX_set_default_verify_paths failed: ' + getErrorString());
  if (os === 'linux') {
    _loadLinuxFallbackVerifyPaths(lib, ctx);
  }
}

/** Load CA certificates for peer verification from a file and/or directory. @internal */
export function sslCtxLoadVerifyLocations(
  ctx: object,
  caFile: string | null,
  caPath: string | null,
): void {
  const lib = requireSsl();
  const fileBuf = caFile ? cstr(caFile) : null;
  const pathBuf = caPath ? cstr(caPath) : null;
  const rc = lib.symbols.SSL_CTX_load_verify_locations(ctx, fileBuf, pathBuf);
  if (rc !== 1) throw new Error('SSL_CTX_load_verify_locations failed: ' + getErrorString());
}

/** Add PEM-encoded CA certificate(s) to an `SSL_CTX` trust store. @internal */
export function sslCtxAddCaCertificates(
  ctx: object,
  pem: string | Uint8Array | Array<string | Uint8Array>,
): void {
  const lib = requireSsl();
  const store = lib.symbols.SSL_CTX_get_cert_store(ctx) as ArrayBuffer | null;
  if (store === null) throw new Error('SSL_CTX_get_cert_store failed: ' + getErrorString());
  const entries = Array.isArray(pem) ? pem : [pem];
  if (entries.length === 0)
    throw new TypeError('QUIC ca.pem must include at least one PEM certificate');
  for (const entry of entries) {
    const bytes = typeof entry === 'string' ? encodeUtf8(entry) : entry;
    if (bytes.byteLength === 0) throw new TypeError('QUIC ca.pem entries must not be empty');
    const bio = lib.symbols.BIO_new_mem_buf(bytes, bytes.byteLength) as ArrayBuffer | null;
    if (bio === null) throw new Error('BIO_new_mem_buf failed: ' + getErrorString());
    try {
      let added = 0;
      while (true) {
        const cert = lib.symbols.PEM_read_bio_X509(bio, null, null, null) as ArrayBuffer | null;
        if (cert === null) break;
        try {
          const rc = lib.symbols.X509_STORE_add_cert(store, cert) as number;
          if (rc !== 1) throw new Error('X509_STORE_add_cert failed: ' + getErrorString());
          added++;
        } finally {
          lib.symbols.X509_free(cert);
        }
      }
      if (added === 0)
        throw new Error('PEM_read_bio_X509 failed to read a CA certificate: ' + getErrorString());
    } finally {
      lib.symbols.BIO_free(bio);
    }
  }
}

/** Set TLS peer verification mode on a context. @internal */
export function sslCtxSetVerify(ctx: object, mode: number): void {
  requireSsl().symbols.SSL_CTX_set_verify(ctx, mode, null);
}

/** Set a verification mode whose callback requests certificates but always passes. @internal */
export function sslCtxSetPermissiveVerify(ctx: object, mode: number): object {
  const cb = new FfiCallback(
    {
      parameters: ['i32', 'pointer'],
      result: 'i32',
    },
    () => 1,
  );
  requireSsl().symbols.SSL_CTX_set_verify(ctx, mode, cb.pointer);
  return cb;
}

/** Set the TLS verification mode on a single `SSL*`. @internal */
export function sslSetVerify(ssl: object, mode: number): void {
  requireSsl().symbols.SSL_set_verify(ssl, mode, null);
}

/** Install an NSS-format TLS key-log callback on an `SSL_CTX`. @internal */
export function sslCtxSetKeylogCallback(ctx: object, onLine: (line: string) => void): object {
  const cb = new FfiCallback(
    {
      parameters: ['pointer', 'pointer'],
      result: 'void',
    },
    (_ssl: ArrayBuffer | null, line: ArrayBuffer | null) => {
      onLine(readCStr(line));
    },
  );
  requireSsl().symbols.SSL_CTX_set_keylog_callback(ctx, cb.pointer);
  return cb;
}

// ---------------------------------------------------------------------------
// SSL — connection management (procedural helpers)
// ---------------------------------------------------------------------------
/** Create an SSL connection object from a context. @internal */
export function sslNew(ctx: object): object {
  const ssl = requireSsl().symbols.SSL_new(ctx);
  if (ssl === null) throw new Error('SSL_new failed: ' + getErrorString());
  return ssl;
}

/** Put an `SSL*` into client handshake mode. @internal */
export function sslSetConnectState(ssl: object): void {
  requireSsl().symbols.SSL_set_connect_state(ssl);
}

/** Put an `SSL*` into server handshake mode. @internal */
export function sslSetAcceptState(ssl: object): void {
  requireSsl().symbols.SSL_set_accept_state(ssl);
}

/** Request that the server issue a fresh TLS 1.3 session ticket on an `SSL*`. @internal */
export function sslNewSessionTicket(ssl: object): void {
  if (requireSsl().symbols.SSL_new_session_ticket(ssl) !== 1) {
    throw new Error('SSL_new_session_ticket failed: ' + getErrorString());
  }
}

/** Set the maximum early-data bytes this `SSL*` will send or accept. @internal */
export function sslSetMaxEarlyData(ssl: object, maxBytes: number): void {
  const max = Math.max(0, Math.min(4294967295, Math.floor(maxBytes)));
  if (requireSsl().symbols.SSL_set_max_early_data(ssl, max) !== 1) {
    throw new Error('SSL_set_max_early_data failed: ' + getErrorString());
  }
}

/** Set the maximum early-data bytes this `SSL*` will accept from the peer. @internal */
export function sslSetRecvMaxEarlyData(ssl: object, maxBytes: number): void {
  const max = Math.max(0, Math.min(4294967295, Math.floor(maxBytes)));
  if (requireSsl().symbols.SSL_set_recv_max_early_data(ssl, max) !== 1) {
    throw new Error('SSL_set_recv_max_early_data failed: ' + getErrorString());
  }
}

/** Set the default maximum early-data bytes for connections from an `SSL_CTX`. @internal */
export function sslCtxSetMaxEarlyData(ctx: object, maxBytes: number): void {
  const max = Math.max(0, Math.min(4294967295, Math.floor(maxBytes)));
  if (requireSsl().symbols.SSL_CTX_set_max_early_data(ctx, max) !== 1) {
    throw new Error('SSL_CTX_set_max_early_data failed: ' + getErrorString());
  }
}

/** Set the default maximum early-data bytes an `SSL_CTX` will accept. @internal */
export function sslCtxSetRecvMaxEarlyData(ctx: object, maxBytes: number): void {
  const max = Math.max(0, Math.min(4294967295, Math.floor(maxBytes)));
  if (requireSsl().symbols.SSL_CTX_set_recv_max_early_data(ctx, max) !== 1) {
    throw new Error('SSL_CTX_set_recv_max_early_data failed: ' + getErrorString());
  }
}

/** Enable or disable TLS early data for a QUIC `SSL*`. @internal */
export function sslEnableQuicEarlyData(ssl: object, enabled: boolean): void {
  requireSsl().symbols.SSL_set_quic_tls_early_data_enabled(ssl, enabled ? 1 : 0);
}

/** Serialize the current TLS session of an `SSL*` to DER, or `null`. @internal */
export function sslExportSession(ssl: object): Uint8Array | null {
  const lib = requireSsl();
  const session = lib.symbols.SSL_get1_session(ssl);
  if (session === null) return null;
  try {
    const len = lib.symbols.i2d_SSL_SESSION(session, null);
    if (len <= 0) return null;
    const der = new Uint8Array(len);
    const pp = ptrPtrBuf(der);
    const written = lib.symbols.i2d_SSL_SESSION(session, pp);
    if (written <= 0) return null;
    return der;
  } finally {
    lib.symbols.SSL_SESSION_free(session);
  }
}

/** Restore a serialized TLS session onto an `SSL*` for resumption. @internal */
export function sslImportSession(
  ssl: object,
  data: Uint8Array,
  earlyDataMax = 0,
): SslImportedSession {
  const lib = requireSsl();
  const pp = ptrPtrBuf(data);
  const session = lib.symbols.d2i_SSL_SESSION(null, pp, data.byteLength);
  if (session === null) {
    return { imported: false, maxEarlyData: 0 };
  }
  try {
    let maxEarlyData = Number(lib.symbols.SSL_SESSION_get_max_early_data(session) ?? 0);
    const restoredMax = Math.max(0, Math.min(4294967295, Math.floor(earlyDataMax)));
    if (
      maxEarlyData === 0 &&
      restoredMax > 0 &&
      lib.symbols.SSL_SESSION_set_max_early_data(session, restoredMax) === 1
    ) {
      maxEarlyData = restoredMax;
    }
    return {
      imported: lib.symbols.SSL_set_session(ssl, session) === 1,
      maxEarlyData,
    };
  } finally {
    lib.symbols.SSL_SESSION_free(session);
  }
}

/** Attach an opaque native pointer as OpenSSL application data on an `SSL*`. @internal */
export function sslSetAppData(ssl: object, data: ArrayBuffer | null = null): void {
  if (requireSsl().symbols.SSL_set_ex_data(ssl, 0, data) !== 1) {
    throw new Error('SSL_set_ex_data failed: ' + getErrorString());
  }
}

/** Free an owning SSL connection object. @internal */
export function sslFree(ssl: object): void {
  requireSsl().symbols.SSL_free(ssl);
}

/** Bind an SSL connection object to a file descriptor. @internal */
export function sslSetFd(ssl: object, fd: number): void {
  const rc = requireSsl().symbols.SSL_set_fd(ssl, fd);
  if (rc !== 1) throw new Error('SSL_set_fd failed');
}

/** Report whether the TLS handshake on an `SSL*` has completed. @internal */
export function sslIsInitFinished(ssl: object): boolean {
  return requireSsl().symbols.SSL_is_init_finished(ssl) === 1;
}

function isIpLiteral(hostname: string): boolean {
  return /^[\d.]+$/.test(hostname) || hostname.includes(':');
}

/** Set the SNI hostname and enable OpenSSL hostname/IP verification on an `SSL*`. @internal */
export function sslSetHostname(ssl: object, hostname: string): void {
  if (hostname.length === 0 || /[\x00-\x1f\x7f]/.test(hostname)) {
    throw new TypeError('Invalid TLS hostname');
  }
  const lib = requireSsl();
  if (isIpLiteral(hostname)) {
    const ip =
      hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
    const param = lib.symbols.SSL_get0_param(ssl);
    if (param === null) {
      throw new Error('SSL_get0_param failed: ' + getErrorString());
    }
    const rc = lib.symbols.X509_VERIFY_PARAM_set1_ip_asc(param, cstr(ip));
    if (rc !== 1) {
      throw new Error('X509_VERIFY_PARAM_set1_ip_asc failed: ' + getErrorString());
    }
    return;
  }
  const sniRc = Number(lib.symbols.SSL_ctrl(ssl, 55, 0, cstr(hostname)));
  if (sniRc !== 1) {
    throw new Error('SSL_set_tlsext_host_name failed: ' + getErrorString());
  }
  const rc = lib.symbols.SSL_set1_host(ssl, cstr(hostname));
  if (rc !== 1) {
    throw new Error('SSL_set1_host failed: ' + getErrorString());
  }
}

/** Perform a client TLS handshake step. @internal */
export function sslConnect(ssl: object): number {
  const lib = requireSsl();
  clearErrorQueue();
  return lib.symbols.SSL_connect(ssl);
}

/** Perform a server TLS handshake step. @internal */
export function sslAccept(ssl: object): number {
  const lib = requireSsl();
  clearErrorQueue();
  return lib.symbols.SSL_accept(ssl);
}

/** Set the ALPN protocol selection callback on a server `SSL_CTX*`. @internal */
export function sslCtxSetAlpnServerProtos(ctx: object, protocols: string[]): object {
  const lib = requireSsl();
  const dec = new TextDecoder();
  const cb = new FfiCallback(
    {
      parameters: ['pointer', 'pointer', 'pointer', 'pointer', 'u32', 'pointer'],
      result: 'i32',
    },
    (
      _ssl: ArrayBuffer,
      out: ArrayBuffer,
      outlen: ArrayBuffer,
      inPtr: ArrayBuffer,
      inlen: number | bigint,
      _arg: ArrayBuffer,
    ): number => {
      const n = Number(inlen);
      const clientBytes = Pointer.copyFrom(inPtr, n) as Uint8Array;
      let offset = 0;
      while (offset < clientBytes.byteLength) {
        const protoLen = clientBytes[offset]!;
        const proto = dec.decode(clientBytes.subarray(offset + 1, offset + 1 + protoLen));
        if (protocols.includes(proto)) {
          Pointer.writePointer(out, 0, Pointer.offset(inPtr, offset + 1));
          Pointer.writeU8(outlen, 0, protoLen);
          return 0;
        }
        offset += 1 + protoLen;
      }
      return 3;
    },
  );
  lib.symbols.SSL_CTX_set_alpn_select_cb(ctx, cb.pointer, null);
  return cb;
}

/**
 * Bounded LRU cache for Realm-scoped native client `SSL_CTX*` handles.
 *
 * Keeps at most `maxEntries` contexts alive per Realm. OpenSSL increments the
 * `SSL_CTX` reference count on `SSL_new(ctx)`, so freeing an evicted context
 * with `SSL_CTX_free` is safe even while live `SSL*` sessions reference it.
 *
 * @internal
 */
export class SslClientContextCache<T = object> {
  #entries = new Map<string, T>();
  #maxEntries: number;
  #destroy: (ctx: T) => void;

  constructor(
    maxEntries = 32,
    destroy: (ctx: T) => void = sslCtxFree as unknown as (ctx: T) => void,
  ) {
    this.#maxEntries = Math.max(1, maxEntries);
    this.#destroy = destroy;
  }

  /** Number of cached contexts currently retained. */
  get size(): number {
    return this.#entries.size;
  }

  /** Look up a cached context by key, promoting it to most-recently-used. */
  get(key: string): T | undefined {
    const existing = this.#entries.get(key);
    if (existing === undefined) return undefined;
    // Refresh LRU order
    this.#entries.delete(key);
    this.#entries.set(key, existing);
    return existing;
  }

  /** Return an existing cached context or create, insert, and evict LRU if full. */
  getOrCreate(key: string, create: () => T): T {
    const existing = this.get(key);
    if (existing !== undefined) return existing;
    const created = create();
    if (this.#entries.size >= this.#maxEntries) {
      const oldestKey = this.#entries.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = this.#entries.get(oldestKey)!;
        this.#entries.delete(oldestKey);
        this.#destroy(oldest);
      }
    }
    this.#entries.set(key, created);
    return created;
  }

  /** Free and remove all cached contexts. */
  clear(): void {
    for (const ctx of this.#entries.values()) {
      this.#destroy(ctx);
    }
    this.#entries.clear();
  }
}

/** Read up to `len` decrypted bytes into `buf`. @internal */
export function sslRead(ssl: object, buf: ArrayBuffer | ArrayBufferView, len: number): number {
  const n = requireSsl().symbols.SSL_read(ssl, buf, len);
  if (n === 0) clearErrorQueue();
  return n;
}

/** Write `len` bytes from `buf` over TLS. @internal */
export function sslWrite(ssl: object, buf: Uint8Array | ArrayBuffer, len: number): number {
  const n = requireSsl().symbols.SSL_write(ssl, buf, len);
  if (n === 0) clearErrorQueue();
  return n;
}

/** Initiate or continue the TLS shutdown sequence. @internal */
export function sslShutdown(ssl: object): number {
  const lib = requireSsl();
  clearErrorQueue();
  return lib.symbols.SSL_shutdown(ssl);
}

/** Translate a raw SSL operation result to an OpenSSL error code. @internal */
export function sslGetError(ssl: object, ret: number): number {
  return requireSsl().symbols.SSL_get_error(ssl, ret);
}

/** Return bytes already decrypted and buffered by OpenSSL. @internal */
export function sslPending(ssl: object): number {
  return requireSsl().symbols.SSL_pending(ssl);
}

// ---------------------------------------------------------------------------
// SSL error and verify mode constants
// ---------------------------------------------------------------------------
/** OpenSSL error code for no SSL error. @internal */
export const SSL_ERROR_NONE = 0;
/** OpenSSL error code for protocol or library failure. @internal */
export const SSL_ERROR_SSL = 1;
/** OpenSSL error code indicating the operation should retry after readability. @internal */
export const SSL_ERROR_WANT_READ = 2;
/** OpenSSL error code indicating the operation should retry after writability. @internal */
export const SSL_ERROR_WANT_WRITE = 3;
/** OpenSSL error code for syscall-layer failure or unexpected EOF. @internal */
export const SSL_ERROR_SYSCALL = 5;
/** OpenSSL error code for clean TLS close-notify. @internal */
export const SSL_ERROR_ZERO_RETURN = 6;
/** OpenSSL verification mode bit that requires peer certificate verification. @internal */
export const SSL_VERIFY_PEER = 1;
/** OpenSSL verification mode bit that aborts the handshake if the peer sends no certificate. @internal */
export const SSL_VERIFY_FAIL_IF_NO_PEER_CERT = 2;
