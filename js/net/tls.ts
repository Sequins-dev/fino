/**
 * fino:tls — TLS socket layer.
 *
 * TLS 1.3 specification: https://www.rfc-editor.org/rfc/rfc8446
 *
 * `TlsSocket` extends `Socket` from `fino:socket`. TCP connection setup is
 * shared via `connectTcp()` — no duplication. TlsSocket overrides `split()`
 * to return `TlsReader`/`TlsWriter` (which handle SSL_read/SSL_write), and
 * overrides `close()` to perform SSL teardown before the fd close.
 *
 * `TlsReader` and `TlsWriter` extend the base `Reader`/`Writer` from
 * `fino:stream`, implementing the template methods with SSL-specific I/O.
 * All loop machinery (readability waiting, retry, backpressure, async
 * iteration, pipe) is inherited — no duplication.
 *
 *
 * ## TLS options
 *
 *   {
 *     hostname: 'example.com',    // SNI + hostname verification
 *     ca: '/path/to/ca.pem',      // custom CA file (optional)
 *     cert: '/path/client.pem',   // client certificate (optional)
 *     key: '/path/client.key',    // client private key (optional)
 *     rejectUnauthorized: true,   // verify peer cert (default: true)
 *     alpn: ['h2', 'http/1.1'],   // client protocol preference (optional)
 *   }
 *
 * ## Release policy
 *
 * This module is release-supported in an OpenSSL-enabled build. Release CI
 * must include a lane where `tlsAvailable` is true; builds without libssl may
 * still run, but TLS tests and TLS-dependent HTTP features are expected to be
 * skipped or gated explicitly.
 *
 * Protocol selection is exposed through ALPN only. Callers may offer client
 * protocol preferences with `alpn`, and servers that use this socket layer
 * publish their supported protocols through their own listener configuration.
 * Cipher-suite, minimum/maximum protocol version, and session-reuse controls
 * intentionally use OpenSSL defaults in this API. If a deployment needs a
 * stricter TLS policy, configure the OpenSSL installation or use a higher-level
 * server API that exposes a narrower audited knob.
 *
 * There is no public TLS session cache or session-ticket reuse API here.
 * Mutual TLS uses handshake-time client certificates only; post-handshake
 * client authentication is intentionally outside this module.
 *
 *
 * ## Close coordination
 *
 * When `split()` is used, both TlsReader and TlsWriter share the SSL* pointer.
 * When both halves close, SSL is shut down and freed, then the fd is closed via
 * `super.close()`. When `close()` is called directly (without splitting), SSL
 * teardown happens before calling `super.close()`.
 *
 * @example
 * ```ts no_run
 * import { TlsSocket } from 'fino:tls';
 *
 * const socket = await TlsSocket.connect(
 *   { family: 'ipv4', ip: '93.184.216.34', port: 443 },
 *   { hostname: 'example.com', alpn: ['h2', 'http/1.1'] },
 * );
 * const [reader, writer] = socket.split();
 * ```
 */
import * as openssl from '../internal/openssl.ts';
import * as loop from '../internal/runtime/loop.ts';
import { BufferedBytesReader, BufferedBytesWriter, type ReadResult } from '../internal/stream.ts';
import { Socket, connectTcp, close as closeFd, setNonblocking } from './socket.ts';
import type { Address } from './socket.ts';
import type { ConnectOptions } from './socket.ts';
/**
 * Options for opening or upgrading a TLS socket.
 *
 * `rejectUnauthorized` defaults to `true`; pass `false` only for local testing
 * or explicitly trusted endpoints. `hostname` is used for SNI and certificate
 * verification when provided.
 *
 * ```ts no_run
 * const tls = await TlsSocket.connect(addr, {
 *   hostname: 'example.com',
 *   alpn: ['h2', 'http/1.1'],
 * });
 * ```
 */
export interface TlsConnectOptions extends ConnectOptions {
  /** Hostname used for SNI and peer certificate checks.
   *
   * ```ts no_run
   * await TlsSocket.connect(addr, { hostname: 'example.com' });
   * ```
   */
  hostname?: string;
  /** Alias for `hostname`, matching other TLS option surfaces.
   *
   * If both names are provided they must be identical.
   *
   * ```ts no_run
   * await TlsSocket.connect(addr, { servername: 'example.com' });
   * ```
   */
  servername?: string;
  /** Path to a PEM CA bundle or file loaded with OpenSSL verify locations.
   *
   * ```ts no_run
   * await TlsSocket.connect(addr, { hostname: 'internal.test', ca: '/etc/ssl/internal-ca.pem' });
   * ```
   */
  ca?: string;
  /** Path to the PEM client certificate chain presented when requested.
   *
   * Must be paired with `key`; partial certificate configuration throws before
   * the TCP connection is opened.
   *
   * ```ts no_run
   * await TlsSocket.connect(addr, { cert: './client.pem', key: './client.key' });
   * ```
   */
  cert?: string;
  /** Path to the PEM private key matching `cert`.
   *
   * ```ts no_run
   * await TlsSocket.connect(addr, { cert: './client.pem', key: './client.key' });
   * ```
   */
  key?: string;
  /** Whether to verify the peer certificate; defaults to `true`.
   *
   * ```ts no_run
   * await TlsSocket.connect(addr, { rejectUnauthorized: false });
   * ```
   */
  rejectUnauthorized?: boolean;
  /** ALPN protocol list offered by the client in preference order.
   *
   * ```ts no_run
   * await TlsSocket.connect(addr, { hostname: 'example.com', alpn: ['h2', 'http/1.1'] });
   * ```
   */
  alpn?: string[];
}
/** Client-certificate policy for server-side TLS handshakes. */
export type TlsClientAuth = 'none' | 'request' | 'require';
/** Options for creating a server-side TLS context.
 *
 * `clientAuth: 'request'` asks clients for a certificate but allows anonymous
 * handshakes. `clientAuth: 'require'` fails the handshake when no acceptable
 * client certificate is provided.
 */
export interface TlsServerContextOptions {
  /** PEM certificate chain presented by the server. */
  cert: string;
  /** PEM private key matching `cert`. */
  key: string;
  /** PEM CA bundle used to verify client certificates. */
  ca?: string;
  /** Client certificate policy. Defaults to `'none'`. */
  clientAuth?: TlsClientAuth;
  /** Whether verification failures abort the handshake. Defaults to `true`. */
  rejectUnauthorized?: boolean;
  /** ALPN protocols offered by the server. */
  alpn?: readonly string[];
}
/** Verification status reported by OpenSSL after a TLS handshake. */
export interface TlsVerifyResult {
  /** OpenSSL verification code. `0` means success. */
  code: number;
  /** Human-readable OpenSSL reason, or `null` when verification succeeded. */
  reason: string | null;
}
/** Peer TLS identity metadata.
 *
 * The certificate is the DER-encoded leaf certificate when one was presented.
 * Treat it as authenticated identity only when `authorized` is true.
 */
export interface TlsPeerInfo {
  /** Leaf peer certificate in DER form, or `null` when none was presented. */
  peerCertificate: Uint8Array | null;
  /** Verification status from OpenSSL. */
  verify: TlsVerifyResult;
  /** True when OpenSSL verification succeeded. */
  authorized: boolean;
}
const _serverVerifyModes = new WeakMap<object, number>();
function _checkTlsAvailable() {
  if (!openssl.tlsAvailable) {
    throw new Error(
      'tls: OpenSSL (libssl) is not available on this system. ' +
        'Install OpenSSL and ensure libssl is findable via the standard library paths.',
    );
  }
}
function _validateClientCertPair(opts: TlsConnectOptions): void {
  const hasCert = opts.cert !== undefined;
  const hasKey = opts.key !== undefined;
  if (hasCert !== hasKey)
    throw new TypeError('TLS client certificate options require both cert and key');
}
function _resolveServername(opts: TlsConnectOptions, fallback: string | null): string | null {
  if (
    opts.hostname !== undefined &&
    opts.servername !== undefined &&
    opts.hostname !== opts.servername
  ) {
    throw new TypeError('TLS options hostname and servername must match when both are provided');
  }
  return opts.servername ?? opts.hostname ?? fallback;
}
/** Create a server-side OpenSSL context for accepting TLS connections.
 *
 * The returned context owns OpenSSL state and must be freed with
 * `openssl.sslCtxFree()` by the caller. When ALPN or permissive verification
 * installs callbacks, they are returned in `callbacks` and must be retained for
 * the same lifetime as the context.
 *
 * @internal
 */
export function createTlsServerContext(opts: TlsServerContextOptions): {
  ctx: object;
  callbacks: object[];
} {
  _checkTlsAvailable();
  const ctx = openssl.sslCtxLoadCertKey(opts.cert, opts.key);
  const callbacks: object[] = [];
  try {
    const clientAuth = opts.clientAuth ?? 'none';
    if (clientAuth !== 'none') {
      const mode =
        openssl.SSL_VERIFY_PEER |
        (clientAuth === 'require' ? openssl.SSL_VERIFY_FAIL_IF_NO_PEER_CERT : 0);
      if (opts.rejectUnauthorized === false)
        callbacks.push(openssl.sslCtxSetPermissiveVerify(ctx, mode));
      else {
        _serverVerifyModes.set(ctx, mode);
        openssl.sslCtxSetVerify(ctx, mode);
      }
      if (opts.ca) openssl.sslCtxLoadVerifyLocations(ctx, opts.ca, null);
      else openssl.sslCtxSetDefaultVerifyPaths(ctx);
    }
    if (opts.alpn && opts.alpn.length > 0) {
      callbacks.push(openssl.sslCtxSetAlpnServerProtos(ctx, [...opts.alpn]));
    }
    return { ctx, callbacks };
  } catch (e) {
    for (const callback of callbacks) {
      try {
        (callback as { close?: () => void }).close?.();
      } catch (_) {}
    }
    openssl.sslCtxFree(ctx);
    throw e;
  }
}
// ---------------------------------------------------------------------------
// Async TLS handshake helper
// ---------------------------------------------------------------------------
/**
 * Drive a non-blocking handshake to completion. `signal` abandons it: the
 * pending readiness watch is withdrawn, the WANT_WRITE fallback timer is
 * cancelled, and the call rejects with the signal's reason so the caller can
 * free the SSL objects before the descriptor is closed.
 */
async function _doHandshake(
  ssl: object,
  fd: number,
  handshakeFn: (ssl: object) => number | Promise<number>,
  signal?: AbortSignal,
): Promise<void> {
  // Ensure fd is non-blocking — required for the non-blocking SSL_connect/SSL_accept loop.
  // connectTcp and accept already set non-blocking mode, but upgrade() may receive an
  // externally-created socket that hasn't been set yet.
  setNonblocking(fd);
  let iter = 0;
  while (true) {
    iter++;
    if (signal?.aborted) throw signal.reason;
    const ret = await handshakeFn(ssl);
    if (ret === 1) {
      return;
    }
    const err = openssl.sslGetError(ssl, ret);
    if (err === openssl.SSL_ERROR_WANT_READ) {
      await loop.readableOrAbort(fd, signal);
    } else if (err === openssl.SSL_ERROR_WANT_WRITE) {
      // Use a timeout fallback: on macOS, kqueue may not deliver EVFILT_WRITE
      // when the peer RSTs while we're write-blocked during handshake. Without
      // this, the fd leaks (sslFree and fd close never happen).
      // Cancelling the losing wait also detaches it from `signal`, so a later
      // abort cannot withdraw a watch the live socket registers afterwards.
      const t = loop.timeout(100);
      const ready = loop.writableOrAbort(fd, signal);
      try {
        await Promise.race([ready, t]);
      } finally {
        t.cancel();
        ready.cancel();
      }
    } else {
      throw new Error('TLS handshake failed (error=' + err + '): ' + openssl.getErrorString());
    }
  }
}
// ---------------------------------------------------------------------------
// TlsReader — extends Reader with SSL_read / SSL_pending
// ---------------------------------------------------------------------------
/**
 * SSL state a `TlsSocket` lends to its split halves.
 *
 * `ssl` reads null once the socket starts freeing the SSL object and closing
 * `fd`; after that neither may be used, and `fd`'s number may already belong
 * to another descriptor.
 *
 * ```ts no_run
 * const ssl = session.ssl;
 * if (ssl !== null) openssl.sslPending(ssl);
 * ```
 *
 * @internal
 */
export interface TlsSessionLease {
  /** The SSL object, or null once the lender released it. */
  readonly ssl: object | null;
  /** The socket descriptor; meaningful only while `ssl` is non-null. */
  readonly fd: number;
}
const TLS_CLOSED_DURING_WRITE = 'TLS socket closed during write';
/**
 * Read half of a TLS connection. Extends BufferedBytesReader with SSL-specific
 * I/O: uses SSL_read instead of read(2), checks SSL_pending before waiting
 * for fd readability, and classifies SSL error codes correctly.
 *
 * Buffering, structural reads (readExactly, readUntil, etc.), and the async
 * iterator protocol are all inherited from BufferedBytesReader.
 *
 * ```ts no_run
 * const [reader] = tls.split();
 * const result = await reader.read();
 * ```
 */
export class TlsReader extends BufferedBytesReader {
  /** SSL state lent by the owning socket; read only through `#ssl()`. */
  #session: TlsSessionLease;
  /**
   * Private property `#fd` used by `TlsReader`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #fd = undefined;
   *
   *   readInternalState() {
   *     return this.#fd;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #fd: number;
  #needsReadable = false;
  /** This half's readiness wait in flight; reads are serialized, so one. */
  #parked: loop.ReadinessWatch<unknown> | null = null;
  /**
   * Wrap SSL state lent by a socket, and its non-blocking fd, as a TLS reader.
   *
   * The reader does not own the SSL object; the close callback coordinates
   * cleanup with the paired `TlsWriter`. Once the lender releases `session`,
   * the reader touches neither the SSL object nor `session.fd`, whose number
   * may already belong to another descriptor.
   *
   * ```ts no_run
   * const reader = new TlsReader(session, onClose);
   * ```
   */
  constructor(session: TlsSessionLease, onClose: () => void | Promise<void>) {
    super(onClose);
    this.#session = session;
    this.#fd = session.fd;
  }
  /**
   * Underlying socket file descriptor.
   *
   * ```ts no_run
   * console.log(reader.fd);
   * ```
   */
  get fd(): number {
    return this.#fd;
  }
  /**
   * The SSL object, or null once this half or the owning socket closed. Every
   * OpenSSL call and descriptor watch change goes through this check.
   */
  #ssl(): object | null {
    return this.closed ? null : this.#session.ssl;
  }
  override async close(): Promise<void> {
    // Withdraw only this half's own wait. The paired writer may be parked on
    // the same descriptor (WANT_READ during a renegotiation or key update) and
    // must keep its watch; the owning socket withdraws everything on close.
    this.#parked?.withdraw();
    await super.close();
  }
  /** Park on `watch` as this half's wait; false once it was withdrawn. */
  async #park(watch: loop.ReadinessWatch<unknown>): Promise<boolean> {
    this.#parked = watch;
    try {
      return await settledReady(watch);
    } finally {
      this.#parked = null;
    }
  }
  /**
   * Generated-doc-visible method `doPullInto`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * const includePrivateExample = {
   *   doPullInto() {
   *     return { done: true, value: undefined };
   *   },
   * };
   * includePrivateExample.doPullInto(new Uint8Array(1));
   * ```
   *
   * @internal
   */
  protected async doPullInto(buffer: Uint8Array): Promise<ReadResult<number>> {
    while (true) {
      // The owning TlsSocket may free the shared SSL object (a forced close)
      // while this read is parked, so look it up again after every wait.
      let ssl = this.#ssl();
      if (ssl === null) return { done: true, value: undefined };
      if (this.#needsReadable && openssl.sslPending(ssl) <= 0) {
        if (!(await this.#park(loop.readableOrAbort(this.#fd))))
          return { done: true, value: undefined };
        ssl = this.#ssl();
        if (ssl === null) return { done: true, value: undefined };
      }
      this.#needsReadable = false;
      const n = openssl.sslRead(ssl, buffer, buffer.byteLength);
      if (n > 0) {
        this.#needsReadable = openssl.sslPending(ssl) <= 0;
        return { done: false, value: n };
      }
      if (n === 0) return { done: true, value: undefined };
      const err = openssl.sslGetError(ssl, n);
      if (err === openssl.SSL_ERROR_ZERO_RETURN) return { done: true, value: undefined };
      if (err === openssl.SSL_ERROR_WANT_READ) {
        this.#needsReadable = true;
        continue;
      }
      if (err === openssl.SSL_ERROR_WANT_WRITE) {
        if (!(await this.#park(loop.writableOrAbort(this.#fd))))
          return { done: true, value: undefined };
        continue;
      }
      // Fatal protocol or syscall error — throw so callers can distinguish
      // a truncation/MAC failure from a clean peer-initiated close.
      if (err === openssl.SSL_ERROR_SSL || err === openssl.SSL_ERROR_SYSCALL) {
        throw new Error('TLS read failed: ' + openssl.getErrorString());
      }
      return { done: true, value: undefined };
    }
  }
}
/**
 * Await a readiness watch, returning false when closing the socket or this
 * half withdrew it: the descriptor is gone and must not be retried.
 */
async function settledReady(watch: Promise<unknown>): Promise<boolean> {
  try {
    await watch;
    return true;
  } catch (error) {
    if (error instanceof loop.ReadinessWithdrawnError) return false;
    throw error;
  }
}
// ---------------------------------------------------------------------------
// TlsWriter — extends Writer with SSL_write
// ---------------------------------------------------------------------------
/**
 * Write half of a TLS connection. Extends BufferedBytesWriter with SSL-specific
 * I/O: uses SSL_write instead of write(2) and handles SSL_ERROR_WANT_READ
 * during TLS renegotiation.
 *
 * Write coalescing, pipe(), and async close() are inherited from
 * BufferedBytesWriter.
 *
 * ```ts no_run
 * const [, writer] = tls.split();
 * await writer.write(new TextEncoder().encode('hello'));
 * await writer.flush();
 * ```
 */
export class TlsWriter extends BufferedBytesWriter {
  /** SSL state lent by the owning socket; read only through `#ssl()`. */
  #session: TlsSessionLease;
  /**
   * Private property `#fd` used by `TlsWriter`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #fd = undefined;
   *
   *   readInternalState() {
   *     return this.#fd;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #fd: number;
  /**
   * Wrap SSL state lent by a socket, and its non-blocking fd, as a TLS writer.
   *
   * The writer shares the lease with a `TlsReader`; cleanup runs through the
   * supplied close callback. Once the lender releases `session`, flushes reject
   * with "TLS socket closed during write", so `close()` rejects when the socket
   * already closed with bytes still buffered.
   *
   * ```ts no_run
   * const writer = new TlsWriter(session, onClose);
   * ```
   */
  constructor(session: TlsSessionLease, onClose: () => void | Promise<void>) {
    super(onClose);
    this.#session = session;
    this.#fd = session.fd;
  }
  /**
   * The SSL object; throws once the owning socket released it. This half's own
   * close() still flushes buffered bytes, so only the lease gates it. Every
   * OpenSSL call and descriptor watch change goes through this check.
   */
  #ssl(): object {
    const ssl = this.#session.ssl;
    if (ssl === null) throw new Error(TLS_CLOSED_DURING_WRITE);
    return ssl;
  }
  /**
   * Underlying socket file descriptor.
   *
   * ```ts no_run
   * console.log(writer.fd);
   * ```
   */
  get fd(): number {
    return this.#fd;
  }
  /**
   * Generated-doc-visible method `doFlush`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * const includePrivateExample = {
   *   doFlush() {
   *     return 'doFlush';
   *   },
   * };
   * includePrivateExample.doFlush();
   * ```
   *
   * @internal
   */
  protected async doFlush(buf: Uint8Array): Promise<void> {
    let off = 0;
    while (off < buf.byteLength) {
      // Looked up on every pass: a wait below can outlive the owning socket.
      const ssl = this.#ssl();
      const slice = off === 0 ? buf : buf.subarray(off);
      const n = openssl.sslWrite(ssl, slice, slice.byteLength);
      if (n > 0) {
        off += n;
        continue;
      }
      const err = openssl.sslGetError(ssl, n);
      if (err === openssl.SSL_ERROR_WANT_WRITE) {
        // Race writable with a 100ms timeout: on macOS, kqueue does not always
        // deliver EVFILT_WRITE when the peer RSTs while we're write-blocked.
        // The timeout ensures cleanup (sslWrite → SSL_ERROR_SYSCALL → throw)
        // rather than hanging and leaking the fd.
        const t = loop.timeout(100);
        const ready = loop.writableOrAbort(this.#fd);
        try {
          await Promise.race([settledReady(ready), t]);
        } finally {
          t.cancel();
          // After a forced close the fd number may already belong to another
          // socket; withdrawing "its" watch would strand that socket's write.
          if (this.#session.ssl !== null) ready.cancel();
        }
        if (this.closed) throw new Error(TLS_CLOSED_DURING_WRITE);
        continue;
      }
      if (err === openssl.SSL_ERROR_WANT_READ) {
        // The reader may be parked on the same descriptor; both waits wake.
        const ready = await settledReady(loop.readable(this.#fd));
        if (!ready || this.closed) throw new Error(TLS_CLOSED_DURING_WRITE);
        continue;
      }
      throw new Error('TLS write failed');
    }
  }
}
// ---------------------------------------------------------------------------
// TlsSocket — extends Socket with SSL state
// ---------------------------------------------------------------------------
/**
 * A connected TLS socket. Extends `Socket` with SSL state.
 * TCP connection setup is shared with `Socket` via `connectTcp()`.
 * `split()` and `close()` are overridden to handle SSL teardown.
 *
 * `tls instanceof Socket` is true.
 *
 * Use the static factories rather than the constructor directly:
 * ```ts no_run
 * const tls = await TlsSocket.connect({ family: 'ipv4', ip: '93.184.216.34', port: 443 }, { hostname: 'example.com' });
 * const [reader, writer] = tls.split();
 * ```
 */
export class TlsSocket extends Socket {
  /**
   * Private property `#ssl` used by `TlsSocket`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #ssl = undefined;
   *
   *   readInternalState() {
   *     return this.#ssl;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #ssl: object;
  /**
   * Private property `#sslCtx` used by `TlsSocket`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #sslCtx = undefined;
   *
   *   readInternalState() {
   *     return this.#sslCtx;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #sslCtx: object | null;
  /**
   * Private property `#negotiatedProtocol` used by `TlsSocket`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * class IncludePrivateExample {
   *   #negotiatedProtocol = undefined;
   *
   *   readInternalState() {
   *     return this.#negotiatedProtocol;
   *   }
   * }
   * ```
   *
   * @internal
   */
  #negotiatedProtocol: string | null;
  #tlsClosed = false;
  /**
   * The one view of `#ssl` and the descriptor lent to this socket's methods
   * and split halves: `ssl` reads null from the moment `#closeTls()` starts
   * freeing the SSL object and closing the descriptor.
   */
  #session: TlsSessionLease;
  /**
   * Wrap an established TLS session.
   *
   * The constructor takes ownership of `ssl` and, when non-null, `sslCtx`.
   * Prefer `connect()`, `upgrade()`, or `accept()` so handshakes and cleanup
   * are coordinated.
   *
   * ```ts no_run
   * const tls = new TlsSocket(fd, remoteAddr, ssl, sslCtx);
   * ```
   */
  constructor(fd: number, remoteAddr: Address | null, ssl: object, sslCtx: object | null) {
    super(fd, remoteAddr, null);
    this.#ssl = ssl;
    this.#sslCtx = sslCtx;
    const lender = this;
    this.#session = Object.freeze({
      get ssl(): object | null {
        return lender.#tlsClosed ? null : lender.#ssl;
      },
      fd,
    });
    this.#negotiatedProtocol = openssl.sslGetAlpnSelected(ssl);
  }
  /**
   * The ALPN protocol negotiated during the TLS handshake, or `null` if none.
   *
   * ```ts no_run
   * if (tls.negotiatedProtocol === 'h2') console.log('HTTP/2');
   * ```
   */
  get negotiatedProtocol(): string | null {
    return this.#negotiatedProtocol;
  }
  /** Return the peer leaf certificate as DER bytes, or `null`.
   *
   * This is raw certificate material. Treat it as authenticated identity only
   * when `getPeerInfo().authorized` is true.
   *
   * ```ts no_run
   * const cert = tls.getPeerCertificate();
   * if (cert) console.log(cert.byteLength);
   * ```
   */
  getPeerCertificate(): Uint8Array | null {
    const ssl = this.#session.ssl;
    return ssl === null ? null : openssl.sslGetPeerCertificate(ssl);
  }
  /** Return OpenSSL's peer verification result for this session.
   *
   * Code `0` means verification succeeded. When verification was disabled,
   * OpenSSL may still report the peer certificate's validation state, but the
   * result must not be treated as application authentication by itself.
   *
   * ```ts no_run
   * const verify = tls.getVerifyResult();
   * console.log(verify.code, verify.reason);
   * ```
   */
  getVerifyResult(): TlsVerifyResult {
    const ssl = this.#session.ssl;
    if (ssl === null) throw new Error('TLS socket is closed');
    return openssl.sslGetVerifyResult(ssl);
  }
  /** Return peer certificate and verification metadata together.
   *
   * ```ts no_run
   * const info = tls.getPeerInfo();
   * if (info.authorized) console.log(info.peerCertificate?.byteLength);
   * ```
   */
  getPeerInfo(): TlsPeerInfo {
    const verify = this.getVerifyResult();
    return {
      peerCertificate: this.getPeerCertificate(),
      verify,
      authorized: verify.code === 0,
    };
  }
  /**
   * Split into a [TlsReader, TlsWriter] pair. SSL cleanup and fd close happen
   * automatically when both halves have been closed.
   *
   * Note: TLS does not support half-close (no SHUT_RD/SHUT_WR per half).
   * Both sides must close before SSL_shutdown is issued.
   *
   * ```ts no_run
   * const [reader, writer] = tls.split();
   * await writer.close();
   * await reader.close();
   * ```
   */
  split(): [TlsReader, TlsWriter] {
    let closeCount = 0;
    const onBothClosed = () => {
      if (++closeCount < 2) return;
      this.#closeTls();
    };
    return [new TlsReader(this.#session, onBothClosed), new TlsWriter(this.#session, onBothClosed)];
  }
  /**
   * Close both directions immediately. Performs SSL teardown, then delegates
   * fd cleanup to `Socket.close()`. Idempotent.
   *
   * ```ts no_run
   * tls.close();
   * ```
   */
  close() {
    this.#closeTls();
  }
  /** Release the shared SSL session, context, and descriptor exactly once. */
  #closeTls(): void {
    if (this.#tlsClosed) return;
    this.#tlsClosed = true;
    try {
      openssl.sslShutdown(this.#ssl);
    } catch (_) {}
    openssl.sslFree(this.#ssl);
    if (this.#sslCtx) {
      openssl.sslCtxFree(this.#sslCtx);
      this.#sslCtx = null;
    }
    super.close();
  }
  /**
   * Connect to a remote address over TLS.
   * Uses `connectTcp()` for the TCP layer (same helper as `Socket.connect()`),
   * then performs the TLS handshake.
   *
   * Throws when OpenSSL is unavailable, TCP connection fails, certificate
   * verification fails, or the TLS handshake fails.
   *
   * ```ts no_run
   * const tls = await TlsSocket.connect(addr, { hostname: 'example.com' });
   * ```
   */
  static async connect(addr: Address, opts: TlsConnectOptions = {}): Promise<TlsSocket> {
    _checkTlsAvailable();
    _validateClientCertPair(opts);
    const hostname = _resolveServername(
      opts,
      addr.family === 'ipv4' || addr.family === 'ipv6' ? addr.ip : null,
    );
    const fd = await connectTcp(addr, opts);
    try {
      return await TlsSocket._handshakeClient(fd, addr, hostname, opts);
    } catch (e) {
      closeFd(fd);
      throw e;
    }
  }
  /**
   * Upgrade an existing connected Socket to TLS (client side).
   * The original Socket should not be used after this call.
   *
   * On failure, the original socket fd remains caller-owned. This allows the
   * caller to decide whether to close or recover it.
   *
   * `opts.signal` abandons a pending handshake: its readiness watch is
   * withdrawn, the SSL objects are freed, and the call rejects with the
   * signal's reason, leaving the fd for the caller to close.
   *
   * ```ts no_run
   * const raw = await Socket.connect(addr);
   * const tls = await TlsSocket.upgrade(raw, { hostname: 'example.com' });
   * ```
   */
  static async upgrade(socket: Socket, opts: TlsConnectOptions = {}): Promise<TlsSocket> {
    _checkTlsAvailable();
    _validateClientCertPair(opts);
    const hostname = _resolveServername(opts, null);
    try {
      return await TlsSocket._handshakeClient(socket.fd, null, hostname, opts);
    } catch (e) {
      // Don't close socket.fd here — caller owns it
      throw e;
    }
  }
  /**
   * Accept a TLS connection (server side) on an already-accepted TCP fd.
   *
   * `sslCtx` is borrowed from the server and is not freed by the returned
   * socket. On handshake failure, the SSL object is freed and the fd remains
   * caller-owned. `signal` abandons the handshake: its readiness watch and
   * retry timer are withdrawn, the SSL object is freed, and the call rejects
   * with the signal's reason, so the caller can then close the fd safely.
   *
   * ```ts no_run
   * const tls = await TlsSocket.accept(fd, sslCtx, AbortSignal.timeout(5_000));
   * ```
   */
  static async accept(fd: number, sslCtx: object, signal?: AbortSignal): Promise<TlsSocket> {
    _checkTlsAvailable();
    const ssl = openssl.sslNew(sslCtx);
    const verifyMode = _serverVerifyModes.get(sslCtx);
    if (verifyMode !== undefined) openssl.sslSetVerify(ssl, verifyMode);
    openssl.sslSetFd(ssl, fd);
    try {
      await _doHandshake(ssl, fd, openssl.sslAccept, signal);
    } catch (e) {
      openssl.sslFree(ssl);
      throw e;
    }
    // sslCtx is owned by the caller (server); pass null so close() won't free it.
    return new TlsSocket(fd, null, ssl, null);
  }
  // ---------------------------------------------------------------------------
  // Private helper: shared client-side TLS setup + handshake
  // ---------------------------------------------------------------------------
  /**
   * Internal static method `_handshakeClient` used by `TlsSocket`.
   *
   * This implementation detail is included when documentation is built with
   * `--include-private`. It describes state or helper behavior used by the
   * owning module rather than a stable application-facing contract. Prefer the
   * public API around the owning type unless you are maintaining this runtime.
   *
   * @example
   * ```ts no_run
   * const includePrivateExample = {
   *   _handshakeClient() {
   *     return '_handshakeClient';
   *   },
   * };
   * includePrivateExample._handshakeClient();
   * ```
   *
   * @internal
   */
  static async _handshakeClient(
    fd: number,
    remoteAddr: Address | null,
    hostname: string | null,
    opts: TlsConnectOptions,
  ): Promise<TlsSocket> {
    const sslCtx = openssl.sslCtxNewClient();
    const rejectUnauthorized = opts.rejectUnauthorized !== false;
    if (rejectUnauthorized) {
      openssl.sslCtxSetVerify(sslCtx, openssl.SSL_VERIFY_PEER);
      if (opts.ca) {
        openssl.sslCtxLoadVerifyLocations(sslCtx, opts.ca, null);
      } else {
        openssl.sslCtxSetDefaultVerifyPaths(sslCtx);
      }
    }
    if (opts.alpn && opts.alpn.length > 0) {
      openssl.sslCtxSetAlpnProtos(sslCtx, opts.alpn);
    }
    if (opts.cert !== undefined && opts.key !== undefined) {
      openssl.sslCtxUseCertKey(sslCtx, opts.cert, opts.key);
    }
    const ssl = openssl.sslNew(sslCtx);
    openssl.sslSetFd(ssl, fd);
    if (hostname) {
      openssl.sslSetHostname(ssl, hostname);
    }
    try {
      await _doHandshake(ssl, fd, openssl.sslConnect, opts.signal);
    } catch (e) {
      openssl.sslFree(ssl);
      openssl.sslCtxFree(sslCtx);
      throw e;
    }
    return new TlsSocket(fd, remoteAddr, ssl, sslCtx);
  }
}
