/**
 * Unit tests for typed owning OpenSSL handles (`EvpKey`, `SslContext`, `SslHandle`)
 * in `internal:openssl/crypto` and `internal:openssl/ssl`.
 */
import { describe, it } from 'fino:test/test';
import {
  cipherDecrypt,
  cipherEncrypt,
  cryptoAvailable,
  digest,
  ecdsaCoordSize,
  EvpKey,
} from 'internal:openssl/crypto';
import {
  isTlsAvailable,
  SSL_VERIFY_PEER,
  SslClientContextCache,
  SslContext,
  SslHandle,
} from 'internal:openssl/ssl';

const skipCrypto = !cryptoAvailable && 'OpenSSL libcrypto not available';
const skipTls = !isTlsAvailable() && 'OpenSSL libssl not available';
const encoder = new TextEncoder();

describe('EvpKey owning handle', () => {
  it(
    'supports ECDSA sign/verify, SPKI/PKCS8/JWK round trips, ECDH, upRef, and idempotent disposal',
    { skip: skipCrypto },
    (t) => {
      const message = encoder.encode('fino-evp-ec-test');
      const hash = digest('sha-256', message);

      let cloneRef: EvpKey;
      let spkiBytes: Uint8Array;
      let pkcs8Bytes: Uint8Array;
      {
        using key = EvpKey.generateEc('P-256');
        t.equal(key.disposed, false);
        const sig = key.ecdsaSign(hash);
        t.equal(key.ecdsaVerify(hash, sig), true);
        t.equal(key.ecdsaVerify(digest('sha-256', encoder.encode('tampered')), sig), false);

        spkiBytes = key.exportSpki('P-256');
        pkcs8Bytes = key.exportPkcs8();
        const { x, y } = key.ecPublicKeyCoords('P-256');
        const d = key.ecPrivateKeyD(ecdsaCoordSize('P-256'));
        t.equal(x.byteLength, 32);
        t.equal(y.byteLength, 32);
        t.equal(d.byteLength, 32);

        using importedJwk = EvpKey.importEcJwk('P-256', x, y, d);
        t.equal(importedJwk.ecdsaVerify(hash, importedJwk.ecdsaSign(hash)), true);

        using peer = EvpKey.generateEcP256();
        const secretA = key.deriveEcdh(peer);
        const secretB = peer.deriveEcdh(key);
        t.deepEqual(secretA, secretB, 'ECDH shared secret matches in both directions');

        cloneRef = key.upRef();
      }

      // Original key disposed via `using`; clone remains valid until disposed.
      t.equal(cloneRef.disposed, false);
      const sigFromClone = cloneRef.ecdsaSign(hash);
      const { key: importedSpki, namedCurve } = EvpKey.importSpki(spkiBytes);
      try {
        t.equal(namedCurve, 'P-256');
        t.equal(importedSpki.ecdsaVerify(hash, sigFromClone), true);
      } finally {
        importedSpki.dispose();
      }

      using importedPkcs8 = EvpKey.importPkcs8(pkcs8Bytes);
      t.equal(importedPkcs8.ecdsaVerify(hash, sigFromClone), true);

      cloneRef.dispose();
      cloneRef.dispose(); // idempotent
      t.equal(cloneRef.disposed, true);
      t.throws(() => cloneRef.ecdsaSign(hash), /disposed/i);
    },
  );

  it(
    'supports Ed25519 sign/verify, raw & SPKI DER round trips, and disposal',
    { skip: skipCrypto },
    (t) => {
      const msg = encoder.encode('fino-evp-ed25519-test');
      using key = EvpKey.generateEd25519();
      const sig = key.ed25519Sign(msg);
      t.equal(sig.byteLength, 64);
      t.equal(key.ed25519Verify(sig, msg), true);
      t.equal(key.ed25519Verify(sig, encoder.encode('wrong')), false);

      const rawPub = key.exportRawPublicEd25519();
      const rawPriv = key.exportRawPrivateEd25519();
      t.equal(rawPub.byteLength, 32);
      t.equal(rawPriv.byteLength, 32);

      using pubKey = EvpKey.importRawPublicEd25519(rawPub);
      t.equal(pubKey.ed25519Verify(sig, msg), true);

      using privKey = EvpKey.importRawPrivateEd25519(rawPriv);
      t.deepEqual(privKey.ed25519Sign(msg), sig);

      using spkiKey = EvpKey.importSpkiDer(key.exportSpkiDer());
      t.equal(spkiKey.ed25519Verify(sig, msg), true);
    },
  );

  it(
    'supports consistent RSA PKCS1, PSS, OAEP, and SPKI methods on EvpKey',
    { skip: skipCrypto },
    (t) => {
      const msg = encoder.encode('fino-evp-rsa-test');
      const label = encoder.encode('oaep-label');
      using key = EvpKey.generateRsa(2048, 65537);

      const pkcs1Sig = key.rsaPkcs1Sign('sha-256', msg);
      t.equal(key.rsaPkcs1Verify('sha-256', pkcs1Sig, msg), true);
      t.equal(key.rsaPkcs1Verify('sha-256', pkcs1Sig, encoder.encode('bad')), false);

      const pssSig = key.rsaPssSign('sha-256', -1, msg);
      t.equal(key.rsaPssVerify('sha-256', pssSig, msg), true);

      const encrypted = key.rsaOaepEncrypt('sha-256', label, msg);
      t.deepEqual(key.rsaOaepDecrypt('sha-256', label, encrypted), msg);

      using pub = EvpKey.importSpkiRsa(key.exportSpkiRsa());
      t.equal(pub.rsaPkcs1Verify('sha-256', pkcs1Sig, msg), true);
      t.equal(pub.rsaPssVerify('sha-256', pssSig, msg), true);
    },
  );

  it(
    'rejects invalid AES key, IV, and GCM tag lengths before invoking OpenSSL',
    { skip: skipCrypto },
    (t) => {
      const key16 = new Uint8Array(16).fill(1);
      const key32 = new Uint8Array(32).fill(2);
      const iv12 = new Uint8Array(12).fill(3);
      const iv16 = new Uint8Array(16).fill(4);
      const pt = encoder.encode('secret');

      // Short / mismatched key sizes
      t.throws(
        () => cipherEncrypt('aes-256-gcm', key16, iv12, pt),
        /Invalid key length/,
        'aes-256-gcm rejects 16-byte key',
      );
      t.throws(
        () => cipherEncrypt('aes-128-gcm', new Uint8Array(8), iv12, pt),
        /Invalid key length/,
        'aes-128-gcm rejects 8-byte key',
      );
      t.throws(
        () => cipherEncrypt('aes-256-cbc', new Uint8Array(16), iv16, pt),
        /Invalid key length/,
        'aes-256-cbc rejects 16-byte key',
      );
      t.throws(
        () => cipherDecrypt('aes-128-cbc', new Uint8Array(32), iv16, pt),
        /Invalid key length/,
        'aes-128-cbc rejects 32-byte key',
      );

      // Invalid IV sizes
      t.throws(
        () => cipherEncrypt('aes-256-gcm', key32, new Uint8Array(0), pt),
        /Invalid IV length/,
        'aes-256-gcm rejects empty IV',
      );
      t.throws(
        () => cipherEncrypt('aes-256-cbc', key32, iv12, pt),
        /Invalid IV length/,
        'aes-256-cbc rejects 12-byte IV',
      );
      t.throws(
        () => cipherDecrypt('aes-128-cbc', key16, new Uint8Array(0), pt),
        /Invalid IV length/,
        'aes-128-cbc rejects empty IV',
      );

      // Invalid GCM authentication tag sizes
      const { ciphertext, tag } = cipherEncrypt('aes-256-gcm', key32, iv12, pt);
      for (const badTagLen of [0, 1, 2, 3, 5, 7, 9, 11, 17]) {
        t.throws(
          () => cipherDecrypt('aes-256-gcm', key32, iv12, ciphertext, new Uint8Array(badTagLen)),
          /Invalid AES-GCM authentication tag length/,
          `aes-256-gcm rejects ${badTagLen}-byte tag`,
        );
      }
      t.deepEqual(cipherDecrypt('aes-256-gcm', key32, iv12, ciphertext, tag), pt);
    },
  );
});

describe('SslContext and SslHandle owning handles', () => {
  it(
    'configures client/server contexts and disposes callbacks + handles idempotently',
    { skip: skipTls },
    (t) => {
      const ctx = SslContext.client();
      t.equal(ctx.disposed, false);
      ctx.setAlpnProtos(['h2', 'http/1.1']);
      ctx.setCipherSuites(['TLS_AES_128_GCM_SHA256', 'TLS_AES_256_GCM_SHA384']);
      ctx.setGroups(['X25519', 'P-256']);
      ctx.setDefaultVerifyPaths();
      ctx.setVerify(SSL_VERIFY_PEER);
      ctx.setMaxEarlyData(16384);
      ctx.setRecvMaxEarlyData(16384);
      ctx.setKeylogCallback(() => {});
      ctx.setPermissiveVerify(SSL_VERIFY_PEER);

      {
        using ssl = ctx.newHandle();
        t.equal(ssl.disposed, false);
        ssl.setConnectState();
        ssl.setHostname('example.com');
        ssl.setAlpnProtos(['h2']);
        ssl.setMaxEarlyData(8192);
        ssl.setRecvMaxEarlyData(8192);
        ssl.setAppData(null);
        t.equal(ssl.isInitFinished(), false);
        t.equal(ssl.getAlpnSelected(), null);
        t.equal(ssl.getPeerCertificate(), null);
        t.equal(ssl.pending(), 0);
        t.deepEqual(ssl.getCurrentCipherInfo(), { cipher: null, cipherVersion: null });
      }

      const manualHandle = SslHandle.fromContext(ctx);
      manualHandle.dispose();
      manualHandle.dispose(); // idempotent
      t.equal(manualHandle.disposed, true);
      t.throws(() => manualHandle.setConnectState(), /disposed/i);

      ctx.dispose();
      ctx.dispose(); // idempotent
      t.equal(ctx.disposed, true);
      t.throws(() => ctx.newHandle(), /disposed/i);
    },
  );

  it('supports server ALPN and SNI callbacks owned by SslContext', { skip: skipTls }, (t) => {
    using base = SslContext.server();
    using sniAlt = SslContext.server();
    base.setAlpnServerProtos(['h3', 'h2']);
    base.setServernameCallback(new Map([['api.example.com', sniAlt]]));
    // Replacing the SNI callback closes the previous one cleanly.
    base.setServernameCallback(new Map([['*.example.com', sniAlt]]));
    using ssl = base.newHandle();
    ssl.setAcceptState();
    t.equal(ssl.isInitFinished(), false);
  });

  it(
    'rejects invalid TLS hostnames and validates IP literals on SslHandle',
    { skip: skipTls },
    (t) => {
      using ctx = SslContext.client();
      using ssl = ctx.newHandle();
      ssl.setConnectState();
      ssl.setHostname('127.0.0.1');
      ssl.setHostname('::1');
      ssl.setHostname('[::1]');
      t.throws(() => ssl.setHostname(''), TypeError, 'empty hostname rejected');
      t.throws(() => ssl.setHostname('localhost\0.evil.test'), TypeError, 'NUL byte rejected');
      t.throws(() => ssl.setHostname('localhost\r\n'), TypeError, 'CRLF rejected');
      t.throws(
        () => ssl.setHostname('999.999.999.999'),
        /set1_ip_asc/i,
        'invalid IPv4 literal rejected',
      );
      t.throws(() => ssl.setHostname('example.com:443'), /set1_ip_asc/i, 'host:port rejected');
    },
  );

  it('SslClientContextCache promotes LRU hits, evicts oldest with destroy, and clears all entries', (t) => {
    const freed: string[] = [];
    let creates = 0;
    const cache = new SslClientContextCache<string>(2, (ctx) => freed.push(ctx));

    t.equal(cache.get('k1'), undefined);
    t.equal(
      cache.getOrCreate('k1', () => `ctx-${++creates}`),
      'ctx-1',
    );
    t.equal(
      cache.getOrCreate('k2', () => `ctx-${++creates}`),
      'ctx-2',
    );
    t.equal(cache.size, 2);

    // Touch k1 via getOrCreate hit (must not invoke create) so k2 becomes LRU.
    t.equal(
      cache.getOrCreate('k1', () => {
        throw new Error('should hit cache');
      }),
      'ctx-1',
    );
    t.equal(
      cache.getOrCreate('k3', () => `ctx-${++creates}`),
      'ctx-3',
    );
    t.equal(cache.size, 2);
    t.deepEqual(freed, ['ctx-2'], 'evicted LRU entry ctx-2 and called destroy');
    t.equal(cache.get('k2'), undefined);
    t.equal(cache.get('k1'), 'ctx-1');
    t.equal(cache.get('k3'), 'ctx-3');

    cache.clear();
    t.equal(cache.size, 0);
    t.deepEqual(freed, ['ctx-2', 'ctx-1', 'ctx-3']);
  });
});
