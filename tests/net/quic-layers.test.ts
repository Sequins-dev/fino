/**
 * Unit tests for Wave 3A-1 QUIC layering:
 * - Polymorphic `QuicTlsContext` & `QuicTlsSession`
 * - Cohesive `NativeQuicCid` & `NativeQuicPath` native struct wrappers
 */
import { describe, it } from 'fino:test/test';
import { encodeAddr } from 'fino:net/socket';
import {
  NGTCP2_MAX_CIDLEN,
  NGTCP2_PATH_VALIDATION_RESULT_ABORTED,
  NGTCP2_PATH_VALIDATION_RESULT_FAILURE,
  NGTCP2_PATH_VALIDATION_RESULT_SUCCESS,
  NGTCP2_PKT_HD_SIZE,
  PATH_REMOTE,
  PKT_HD_DCID,
} from 'internal:net/quic/ngtcp2/bindings';
import { isTlsAvailable, SslContext, SslHandle } from 'internal:openssl/ssl';
import {
  cryptoAvailable,
  cryptoBackend,
  emptyHandshakeInfo,
  initCrypto,
  newClientContext,
  OpenSslQuicTlsContext,
  OpenSslQuicTlsSession,
  GnuTlsQuicContext,
} from 'internal:net/quic/ngtcp2/crypto';
import {
  NativeQuicCid,
  NativeQuicPath,
  cidBytes,
  cidFromPacketHeader,
  cidKey,
  fdFromPath,
  localAddressFromPath,
  makeCid,
  makePath,
  pathSnapshotsDiffer,
  pathValidationResultName,
  remoteAddressFromPath,
} from 'internal:net/quic/native-structs';

const skipQuicCrypto = !cryptoAvailable && 'no ngtcp2 crypto backend available';

describe('NativeQuicCid wrapper', () => {
  it('encodes, decodes, keys, and truncates connection IDs consistently with procedural helpers', (t) => {
    const raw = new Uint8Array([0x01, 0x23, 0xab, 0xff]);
    const cid = NativeQuicCid.fromBytes(raw);
    t.equal(cid.length, 4);
    t.deepEqual(cid.bytes, raw);
    t.equal(cid.key, '0123abff');
    t.equal(NativeQuicCid.key(cid), '0123abff');
    t.equal(NativeQuicCid.key(raw), '0123abff');
    t.equal(NativeQuicCid.key('already-hex'), 'already-hex');
    t.deepEqual(NativeQuicCid.bytesFrom(cid), raw);
    t.deepEqual(NativeQuicCid.bytesFrom(cid.buffer), raw);
    t.deepEqual(NativeQuicCid.bytesFrom(null), new Uint8Array());
    t.equal(cid.pointer().byteLength, 8);

    // Parity with procedural compatibility delegates.
    t.deepEqual(cidBytes(makeCid(raw)), raw);
    t.equal(cidKey(raw), cid.key);

    // Random CID generation.
    const rand = NativeQuicCid.random(12);
    t.equal(rand.length, 12);
    t.equal(rand.bytes.byteLength, 12);
    t.equal(rand.key.length, 24);

    // Packet header extraction.
    const hd = new ArrayBuffer(NGTCP2_PKT_HD_SIZE);
    new Uint8Array(hd, PKT_HD_DCID, cid.buffer.byteLength).set(new Uint8Array(cid.buffer));
    const extracted = NativeQuicCid.fromPacketHeader(hd, PKT_HD_DCID);
    t.deepEqual(extracted.bytes, raw);
    t.deepEqual(cidBytes(cidFromPacketHeader(hd, PKT_HD_DCID)), raw);

    // Oversized input is clamped to NGTCP2_MAX_CIDLEN bytes in the data array.
    const maxBytes = new Uint8Array(NGTCP2_MAX_CIDLEN).fill(0x5a);
    const maxCid = NativeQuicCid.fromBytes(maxBytes);
    t.equal(maxCid.length, NGTCP2_MAX_CIDLEN);
    t.deepEqual(maxCid.bytes, maxBytes);
  });
});

describe('NativeQuicPath wrapper', () => {
  it('constructs IPv4/IPv6 paths, reads addresses/fd, diffs snapshots, and mutates addresses in place', (t) => {
    const localV4 = { family: 'ipv4' as const, ip: '127.0.0.1', port: 4433 };
    const remoteV4 = { family: 'ipv4' as const, ip: '127.0.0.1', port: 55123 };
    const p = NativeQuicPath.fromAddresses(localV4, remoteV4, 42);

    t.deepEqual(p.localAddress, localV4);
    t.deepEqual(p.remoteAddress, remoteV4);
    t.equal(NativeQuicPath.fd(p.path, 0), 42);
    t.equal(fdFromPath(p.path, 0), 42);
    t.equal(p.pointer().byteLength, 8);

    const snap = p.snapshot();
    t.deepEqual(snap, { localAddress: localV4, remoteAddress: remoteV4, fd: 42 });
    t.deepEqual(NativeQuicPath.toQuicPath(snap), {
      localAddress: localV4,
      remoteAddress: remoteV4,
    });
    t.equal(NativeQuicPath.toQuicPath(null), null);

    // Parity with procedural delegates.
    const rawPath = makePath(localV4, remoteV4, 42);
    t.deepEqual(localAddressFromPath(rawPath.path), localV4);
    t.deepEqual(remoteAddressFromPath(rawPath.path), remoteV4);

    // IPv6 path and snapshot diffing.
    const localV6 = { family: 'ipv6' as const, ip: '::1', port: 8443 };
    const remoteV6 = { family: 'ipv6' as const, ip: '::1', port: 50001 };
    const p6 = NativeQuicPath.forOutput(localV6, remoteV6, 7);
    const snap6 = p6.snapshot();
    t.ok(snap6 !== null);
    t.equal(snap6!.localAddress.family, 'ipv6');
    t.equal(snap6!.localAddress.ip, '::1');
    t.equal(snap6!.localAddress.port, 8443);
    t.equal(snap6!.remoteAddress.family, 'ipv6');
    t.equal(snap6!.remoteAddress.ip, '::1');
    t.equal(snap6!.remoteAddress.port, 50001);
    t.equal(snap6!.fd, 7);
    t.equal(NativeQuicPath.snapshotsDiffer(snap, snap), false);
    t.equal(NativeQuicPath.snapshotsDiffer(snap, snap6), true);
    t.equal(pathSnapshotsDiffer(snap, null), false);

    // Construct from raw sockaddrs + invalid length rejection.
    const encLocal = encodeAddr(localV4);
    const encRemote = encodeAddr(remoteV4);
    const fromSock = NativeQuicPath.fromSockaddrs(
      encLocal.buf,
      encLocal.len,
      encRemote.buf,
      encRemote.len,
      9,
    );
    t.ok(fromSock !== null);
    t.deepEqual(fromSock!.localAddress, localV4);
    t.deepEqual(fromSock!.remoteAddress, remoteV4);
    t.equal(NativeQuicPath.fd(fromSock!.path, 0), 9);
    t.equal(NativeQuicPath.fromSockaddrs(encLocal.buf, 0, encRemote.buf, encRemote.len), null);
    t.equal(NativeQuicPath.fromSockaddrs(encLocal.buf, 999, encRemote.buf, encRemote.len), null);

    // In-place address & userData mutation.
    const updatedRemote = { family: 'ipv4' as const, ip: '127.0.0.1', port: 60000 };
    t.equal(NativeQuicPath.writeAddress(p.pointer(), PATH_REMOTE, updatedRemote), true);
    t.deepEqual(p.remoteAddress, updatedRemote);

    // Validation result mapping.
    t.equal(NativeQuicPath.validationResultName(NGTCP2_PATH_VALIDATION_RESULT_SUCCESS), 'success');
    t.equal(NativeQuicPath.validationResultName(NGTCP2_PATH_VALIDATION_RESULT_FAILURE), 'failure');
    t.equal(NativeQuicPath.validationResultName(NGTCP2_PATH_VALIDATION_RESULT_ABORTED), 'aborted');
    t.equal(pathValidationResultName(999), 'failure');
  });
});

describe('Polymorphic QuicTlsContext and QuicTlsSession', () => {
  it(
    'exercises OpenSslQuicTlsContext and OpenSslQuicTlsSession polymorphic methods and disposal',
    { skip: !isTlsAvailable() && 'OpenSSL libssl not available' },
    (t) => {
      const clientCtx = OpenSslQuicTlsContext.client(false, ['TLS_AES_128_GCM_SHA256'], undefined, {
        groups: ['X25519', 'P-256'],
      });
      const altCtx = OpenSslQuicTlsContext.client(false);
      try {
        t.equal(clientCtx.backend, 'ossl');
        t.deepEqual(clientCtx.cipherSuites, ['TLS_AES_128_GCM_SHA256']);
        t.deepEqual(clientCtx.groups, ['X25519', 'P-256']);
        clientCtx.setSNIContexts(new Map([['api.example.test', altCtx]]));

        const ssl = SslHandle.fromContext(clientCtx.sslContext);
        const session = new OpenSslQuicTlsSession(ssl);
        t.equal(session.backend, 'ossl');
        t.equal(session.getAlpnSelected(), '');
        t.equal(session.getPeerCertificate(), null);
        t.equal(session.exportSession(), null);
        t.deepEqual(session.getHandshakeInfo('fallback.test'), {
          servername: 'fallback.test',
          protocol: '',
          cipher: null,
          cipherVersion: null,
          validationErrorReason: null,
          validationErrorCode: 0,
        });

        const connRef = new ArrayBuffer(16);
        session.setConnectionRef(connRef);
        session.setSessionTicketCallback(() => {});
        session.configureSessionForConnection('client');
        session.clearConnectionRef();

        session.dispose();
        session.dispose(); // idempotent
        t.equal(ssl.disposed, true);
      } finally {
        altCtx.dispose();
        clientCtx.dispose();
        clientCtx.dispose(); // idempotent
      }

      // GnuTLS context explicitly rejects per-SNI contexts and groups.
      t.throws(
        () => GnuTlsQuicContext.prototype.setSNIContexts(new Map()),
        /OpenSSL crypto backend/,
      );
      t.throws(
        () => GnuTlsQuicContext.client(false, null, undefined, { groups: ['X25519'] }),
        /OpenSSL crypto backend/,
      );

      // Using-based disposal via [Symbol.dispose]().
      let disposedCtx: SslContext;
      {
        using scoped = OpenSslQuicTlsContext.client(false);
        disposedCtx = scoped.sslContext;
        t.equal(disposedCtx.disposed, false);
      }
      t.equal(disposedCtx.disposed, true);
    },
  );

  it(
    'dispatches client context and session operations polymorphically with idempotent disposal',
    { skip: skipQuicCrypto },
    (t) => {
      initCrypto();
      const ctx = newClientContext(false, ['TLS_AES_128_GCM_SHA256']);
      try {
        t.equal(ctx.backend, cryptoBackend);
        if (cryptoBackend === 'ossl') {
          t.ok(
            ctx instanceof OpenSslQuicTlsContext,
            'OpenSSL backend constructs OpenSslQuicTlsContext',
          );
        } else {
          t.ok(ctx instanceof GnuTlsQuicContext, 'GnuTLS backend constructs GnuTlsQuicContext');
        }

        const session = ctx.newClientSession(['h3'], 'example.test', false, 0);
        t.equal(session.backend, cryptoBackend);
        t.equal(session.getAlpnSelected(), '');
        t.equal(session.getPeerCertificate(), null);
        t.equal(session.exportSession(), null);

        const info = session.getHandshakeInfo('fallback.test');
        t.equal(info.protocol, '');
        t.equal(info.validationErrorCode, 0);

        const connRef = new ArrayBuffer(16);
        session.setConnectionRef(connRef);
        const nativeHandle = session.newNativeHandle();
        t.equal(nativeHandle.byteLength, 8);
        session.configureSessionForConnection('client');
        session.setSessionTicketCallback(null);
        session.freeNativeHandle(nativeHandle);
        session.clearConnectionRef();

        session.dispose();
        session.dispose(); // idempotent
      } finally {
        ctx.dispose();
        ctx.dispose(); // idempotent
      }

      t.deepEqual(emptyHandshakeInfo('example.test'), {
        servername: 'example.test',
        protocol: '',
        cipher: null,
        cipherVersion: null,
        validationErrorReason: null,
        validationErrorCode: 0,
      });
    },
  );
});
