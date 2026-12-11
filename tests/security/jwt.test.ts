import { describe, it } from 'fino:test/test';
import { encodeBase64Url, decodeBase64Url } from 'fino:bytes';
import {
  Jwk,
  Jwks,
  exportPublicJwk,
  generateJwk,
  importJwk,
  jwkFromSecret,
  jwkThumbprint,
  jwtDecrypt,
  jwtEncrypt,
  jwtSign,
  jwtVerify,
  selectJwk,
} from 'fino:security';
const cryptoAvailable = (
  globalThis as typeof globalThis & {
    cryptoAvailable?: boolean;
  }
).cryptoAvailable;
describe('fino:security JWK helpers', () => {
  it('selects JWKs permissively when optional metadata is omitted', (t) => {
    const generic = {
      kty: 'oct',
      k: 'c2VjcmV0',
      kid: 'generic',
    };
    const restricted = {
      kty: 'oct',
      k: 'c2VjcmV0',
      kid: 'restricted',
      alg: 'HS384',
      use: 'enc',
      key_ops: ['encrypt'],
    };
    const keyWithoutAlg = {
      kty: 'oct',
      k: 'c2VjcmV0',
      kid: 'no-alg',
      use: 'sig',
      key_ops: ['verify'],
    };
    const keyWithoutUse = {
      kty: 'oct',
      k: 'c2VjcmV0',
      kid: 'no-use',
      alg: 'HS256',
      key_ops: ['verify'],
    };
    const keyWithoutOps = {
      kty: 'oct',
      k: 'c2VjcmV0',
      kid: 'no-ops',
      alg: 'HS256',
      use: 'sig',
    };
    t.equal(
      selectJwk([generic], {
        alg: 'HS256',
        use: 'sig',
        key_ops: ['verify'],
      })?.kid,
      'generic',
      'missing alg, use, and key_ops are permissive',
    );
    t.equal(
      selectJwk([restricted, keyWithoutAlg], {
        alg: 'HS256',
        use: 'sig',
        key_ops: ['verify'],
      })?.kid,
      'no-alg',
      'missing alg can match when other declared metadata matches',
    );
    t.equal(
      selectJwk([restricted, keyWithoutUse], {
        alg: 'HS256',
        use: 'sig',
        key_ops: ['verify'],
      })?.kid,
      'no-use',
      'missing use can match when other declared metadata matches',
    );
    t.equal(
      selectJwk([restricted, keyWithoutOps], {
        alg: 'HS256',
        use: 'sig',
        key_ops: ['verify'],
      })?.kid,
      'no-ops',
      'missing key_ops can match when other declared metadata matches',
    );
    t.equal(
      selectJwk([restricted], {
        alg: 'HS256',
        use: 'sig',
        key_ops: ['verify'],
      }),
      undefined,
      'declared incompatible alg, use, and key_ops do not match',
    );
  });
  it('generates, imports, exports, selects, and thumbprints keys', async (t) => {
    if (!cryptoAvailable) {
      t.ok(true, 'OpenSSL not available; skipping JWK crypto test');
      return;
    }
    const key = await generateJwk({
      kty: 'oct',
      alg: 'HS256',
      kid: 'sig-1',
      length: 256,
    });
    const imported = await importJwk(key, ['sign', 'verify']);
    const publicJwk = await exportPublicJwk(key);
    const thumbprint = await jwkThumbprint(key);
    t.equal(imported.type, 'secret', 'symmetric JWK imports as secret key');
    t.equal(publicJwk.k, undefined, 'public export strips symmetric key material');
    t.equal(typeof thumbprint, 'string', 'thumbprint is a string');
    t.equal(
      selectJwk(
        { keys: [key] },
        {
          kid: 'sig-1',
          alg: 'HS256',
        },
      )?.kid,
      'sig-1',
      'JWKS lookup selects matching key',
    );
  });
  it('computes RFC 7638 thumbprints from required public members only', async (t) => {
    if (!cryptoAvailable) {
      t.ok(true, 'OpenSSL not available; skipping JWK thumbprint vector test');
      return;
    }
    const rsaPublic = {
      kty: 'RSA',
      n: '0vx7agoebGcQSuuPiLJXZptN9nndrQmbXEps2aiAFbWhM78LhWx4cbbfAAtVT86zwu1RK7aPFFxuhDR1L6tSoc_BJECPebWKRXjBZCiFV4n3oknjhMstn64tZ_2W-5JsGY4Hc5n9yBXArwl93lqt7_RN5w6Cf0h4QyQ5v-65YGjQR0_FDW2QvzqY368QQMicAtaSqzs8KJZgnYb9c7d0zgdAZHzu6qMQvRL5hajrn1n91CbOpbISD08qNLyrdkt-bFTWhAI4vMQFh6WeZu0fM4lFd2NcRwr3XPksINHaQ-G_xBniIqbw0Ls1jF44-csFCur-kEgU8awapJzKnqDKgw',
      e: 'AQAB',
      alg: 'RS256',
      kid: 'ignored',
      use: 'sig',
    };
    t.equal(
      await jwkThumbprint(rsaPublic),
      'NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs',
      'RFC 7638 RSA example thumbprint matches',
    );
    const withPrivateFields = {
      ...rsaPublic,
      d: 'private',
      p: 'private',
      q: 'private',
      key_ops: ['verify'],
    };
    t.equal(
      await jwkThumbprint(withPrivateFields),
      await jwkThumbprint(rsaPublic),
      'private fields and metadata do not affect thumbprint',
    );
    await t.rejects(
      () =>
        jwkThumbprint({
          kty: 'RSA',
          n: rsaPublic.n,
        }),
      /missing/i,
    );
  });
  it('exposes Jwk and Jwks classes structurally compatible with plain records', async (t) => {
    const secret = Jwk.fromSecret('top-secret', 'HS256', 'k-secret');
    t.ok(secret instanceof Jwk, 'Jwk.fromSecret returns a Jwk instance');
    t.equal(Jwk.from(secret), secret, 'Jwk.from returns existing Jwk unchanged');
    t.equal(secret.kty, 'oct');
    t.equal(secret.alg, 'HS256');
    t.equal(secret.kid, 'k-secret');
    t.ok(secret.matches({ kid: 'k-secret', alg: 'HS256', kty: 'oct' }));
    t.equal(secret.matches({ kid: 'other' }), false);
    t.equal(secret.matches({ kty: 'RSA' }), false);

    const stripped = secret.toPublic();
    t.ok(stripped instanceof Jwk, 'toPublic returns a Jwk instance');
    t.equal(stripped.k, undefined, 'toPublic removes symmetric k material');
    t.ok(typeof secret.k === 'string', 'toPublic does not mutate the original Jwk');

    const json = secret.toJSON();
    t.equal(json instanceof Jwk, false, 'toJSON returns a plain record');
    t.equal(json.kid, 'k-secret');
    t.equal(JSON.parse(JSON.stringify(secret)).kid, 'k-secret', 'JSON.stringify uses toJSON');

    t.throws(() => Jwk.from(null as any), TypeError);
    t.throws(() => Jwk.from([] as any), TypeError);
    t.throws(() => Jwk.from({ kty: 'OKP' }).thumbprint(), /Unsupported JWK kty/);

    // Asymmetric keys with key_ops:['sign'] match verify; symmetric oct keys do not.
    const rsaSignOnly = Jwk.from({ kty: 'RSA', kid: 'rsa-1', alg: 'RS256', key_ops: ['sign'] });
    const octSignOnly = Jwk.from({ kty: 'oct', kid: 'oct-1', alg: 'HS256', key_ops: ['sign'] });
    t.equal(rsaSignOnly.matches({ key_ops: ['verify'] }), true);
    t.equal(octSignOnly.matches({ key_ops: ['verify'] }), false);

    const jwks = Jwks.from({ keys: [octSignOnly, secret] });
    t.ok(jwks instanceof Jwks);
    t.equal(Jwks.from(jwks), jwks, 'Jwks.from returns existing Jwks unchanged');
    t.equal(jwks.keys.length, 2);
    t.ok(jwks.keys[0] instanceof Jwk);
    t.equal(jwks.select({ kid: 'k-secret', alg: 'HS256' })?.kid, 'k-secret');
    t.equal(jwks.select({ kid: 'missing' }), undefined);
    t.deepEqual(jwks.toJSON().keys.length, 2);
    t.throws(() => Jwks.from({ nope: true } as any), TypeError);

    if (!cryptoAvailable) return;
    const rsa = await Jwk.generate({ kty: 'RSA', alg: 'RS256', kid: 'class-rsa' });
    t.ok(rsa instanceof Jwk);
    const rsaPub = rsa.toPublic();
    t.equal(rsaPub.d, undefined, 'RSA public Jwk omits private d');
    t.equal(rsaPub.thumbprint(), rsa.thumbprint(), 'public and private Jwk share thumbprint');
    const cryptoKey = await rsaPub.toCryptoKey(['verify']);
    t.equal(cryptoKey.type, 'public');
    const token = await jwtSign({ sub: 'jwks-class' }, rsa, {
      algorithm: 'RS256',
      header: { kid: 'class-rsa' },
    });
    const verified = await jwtVerify(token, Jwks.from([rsaPub]));
    t.equal(verified.payload.sub, 'jwks-class');
  });
});
describe('fino:security JWT/JWE helpers', () => {
  it('signs and verifies HS256 JWTs with claim checks', async (t) => {
    if (!cryptoAvailable) {
      t.ok(true, 'OpenSSL not available; skipping JWT crypto test');
      return;
    }
    const key = await generateJwk({
      kty: 'oct',
      alg: 'HS256',
      kid: 'jwt-1',
      length: 256,
    });
    const token = await jwtSign(
      {
        sub: 'user-1',
        aud: 'api',
        iss: 'issuer',
      },
      key,
      {
        algorithm: 'HS256',
        expiresIn: 60,
        header: { kid: 'jwt-1' },
      },
    );
    const verified = await jwtVerify(
      token,
      { keys: [key] },
      {
        audience: 'api',
        issuer: 'issuer',
      },
    );
    t.equal(verified.payload.sub, 'user-1', 'subject is preserved');
    t.equal(verified.header.alg, 'HS256', 'header algorithm is preserved');
    await t.rejects(
      () => jwtVerify(token + 'tamper', { keys: [key] }),
      (err) =>
        err instanceof Error &&
        (err.message.includes('JWT signature verification failed') ||
          err.message.includes('Invalid compact JWT') ||
          err.message.includes('Invalid base64url string')),
      'tampered JWT is rejected',
    );
  });
  it('encrypts and decrypts compact JWE tokens', async (t) => {
    if (!cryptoAvailable) {
      t.ok(true, 'OpenSSL not available; skipping JWE crypto test');
      return;
    }
    const key = await generateJwk({
      kty: 'oct',
      alg: 'dir',
      kid: 'enc-1',
      length: 256,
    });
    const token = await jwtEncrypt(
      {
        sub: 'user-1',
        scope: 'read',
      },
      key,
      {
        algorithm: 'dir',
        encryption: 'A256GCM',
        header: { kid: 'enc-1' },
      },
    );
    const decrypted = await jwtDecrypt(token, { keys: [key] });
    t.equal(decrypted.payload.sub, 'user-1', 'JWE payload round trips');
    t.equal(decrypted.header.enc, 'A256GCM', 'JWE encryption is preserved');
    await t.rejects(
      () => jwtDecrypt(token.slice(0, -1) + 'x', { keys: [key] }),
      (err) =>
        err instanceof Error &&
        (err.message.includes('JWE decryption failed') ||
          err.message.includes('Invalid compact JWE')),
      'tampered JWE is rejected',
    );
  });
  it('encrypts and decrypts RSA-OAEP compact JWE tokens', async (t) => {
    if (!cryptoAvailable) {
      t.ok(true, 'OpenSSL not available; skipping RSA-OAEP JWE crypto test');
      return;
    }
    const key = await generateJwk({
      kty: 'RSA',
      alg: 'RSA-OAEP-256',
      kid: 'enc-rsa-1',
      modulusLength: 2048,
    });
    const token = await jwtEncrypt({ sub: 'user-2' }, key, {
      algorithm: 'RSA-OAEP-256',
      encryption: 'A256GCM',
      header: { kid: 'enc-rsa-1' },
    });
    const decrypted = await jwtDecrypt(token, { keys: [key] });
    t.equal(decrypted.payload.sub, 'user-2', 'RSA-OAEP JWE payload round trips');
    t.equal(decrypted.header.alg, 'RSA-OAEP-256', 'RSA-OAEP algorithm is preserved');
  });
  it('signs and verifies RSA, PSS, and ECDSA JWTs', async (t) => {
    if (!cryptoAvailable) {
      t.ok(true, 'OpenSSL not available; skipping asymmetric JWT crypto test');
      return;
    }
    const cases = [
      await generateJwk({
        kty: 'RSA',
        alg: 'RS256',
        kid: 'rs-1',
        modulusLength: 2048,
      }),
      await generateJwk({
        kty: 'RSA',
        alg: 'PS256',
        kid: 'ps-1',
        modulusLength: 2048,
      }),
      await generateJwk({
        kty: 'EC',
        alg: 'ES256',
        kid: 'es-1',
        namedCurve: 'P-256',
      }),
    ];
    for (const key of cases) {
      const algorithm = key.alg as 'RS256' | 'PS256' | 'ES256';
      const token = await jwtSign({ sub: algorithm }, key, {
        algorithm,
        header: { kid: key.kid },
      });
      const verified = await jwtVerify(token, { keys: [key] });
      t.equal(verified.payload.sub, algorithm, `${algorithm} round trips`);
    }
  });
  it('accepts raw ECDSA signatures beginning with the DER sequence byte', async (t) => {
    if (!cryptoAvailable) {
      t.ok(true, 'OpenSSL not available; skipping ECDSA signature encoding test');
      return;
    }
    const key = await generateJwk({
      kty: 'EC',
      alg: 'ES256',
      kid: 'raw-es-1',
      namedCurve: 'P-256',
    });
    const rawSignature = new Uint8Array(64);
    rawSignature[0] = 0x30;
    const sign = crypto.subtle.sign;
    try {
      crypto.subtle.sign = async () => rawSignature.buffer;
      const token = await jwtSign({ sub: 'ES256' }, key, {
        algorithm: 'ES256',
      });
      t.equal(token.split('.')[2]!.length, 86, '64-byte raw signature is encoded unchanged');
    } finally {
      crypto.subtle.sign = sign;
    }
  });
  it('validates JWT audience arrays, nbf, iat, and clock tolerance', async (t) => {
    if (!cryptoAvailable) {
      t.ok(true, 'OpenSSL not available; skipping JWT claim edge test');
      return;
    }
    const key = await generateJwk({
      kty: 'oct',
      alg: 'HS256',
      kid: 'claims-1',
      length: 256,
    });
    const token = await jwtSign(
      {
        sub: 'user-1',
        aud: ['api', 'admin'],
        exp: 1700000010,
        nbf: 1700000005,
      },
      key,
      {
        algorithm: 'HS256',
        issuedAt: 17e8,
        header: { kid: 'claims-1' },
      },
    );
    const verified = await jwtVerify(
      token,
      { keys: [key] },
      {
        audience: 'admin',
        now: 1700000005,
      },
    );
    t.equal(verified.payload.iat, 17e8, 'explicit iat is preserved');
    t.deepEqual(verified.payload.aud, ['api', 'admin'], 'audience array is preserved');
    await t.rejects(
      () =>
        jwtVerify(token, key, {
          audience: 'other',
          now: 1700000005,
        }),
      /audience/,
    );
    await t.rejects(() => jwtVerify(token, key, { now: 1700000004 }), /not active/);
    await jwtVerify(token, key, {
      now: 1700000004,
      clockTolerance: 1,
    });
    await t.rejects(() => jwtVerify(token, key, { now: 1700000011 }), /expired/);
  });
  it('validates JWT algorithm allowlists, required claims, typ, jti, and max age', async (t) => {
    if (!cryptoAvailable) {
      t.ok(true, 'OpenSSL not available; skipping JWT verification controls test');
      return;
    }
    const key = await generateJwk({
      kty: 'oct',
      alg: 'HS256',
      kid: 'controls-1',
      length: 256,
    });
    const token = await jwtSign(
      {
        sub: 'user-1',
        iss: 'issuer',
        jti: 'token-1',
      },
      key,
      {
        algorithm: 'HS256',
        issuedAt: 17e8,
        header: {
          kid: 'controls-1',
          typ: 'JWT',
        },
      },
    );
    const verified = await jwtVerify(token, key, {
      algorithms: ['HS256'],
      requiredClaims: ['sub', 'iss', 'jti'],
      typ: 'JWT',
      jwtId: 'token-1',
      maxTokenAge: 60,
      now: 1700000030,
    });
    t.equal(verified.payload.sub, 'user-1', 'token verifies with all release controls');
    await t.rejects(() => jwtVerify(token, key, { algorithms: ['HS384'] }), /algorithm/i);
    await t.rejects(() => jwtVerify(token, key, { requiredClaims: ['aud'] }), /required claim/i);
    await t.rejects(() => jwtVerify(token, key, { typ: 'at+jwt' }), /typ/i);
    await t.rejects(() => jwtVerify(token, key, { jwtId: 'other' }), /jti/i);
    await t.rejects(
      () =>
        jwtVerify(token, key, {
          maxTokenAge: 10,
          now: 1700000011,
        }),
      /too old/i,
    );
  });
  it('selects JWT keys by kid and alg and rejects unsupported crit headers', async (t) => {
    if (!cryptoAvailable) {
      t.ok(true, 'OpenSSL not available; skipping JWT key selection test');
      return;
    }
    const wrong = await generateJwk({
      kty: 'oct',
      alg: 'HS256',
      kid: 'wrong',
      length: 256,
    });
    const right = await generateJwk({
      kty: 'oct',
      alg: 'HS256',
      kid: 'right',
      length: 256,
    });
    const token = await jwtSign({ sub: 'selected' }, right, {
      algorithm: 'HS256',
      issuedAt: false,
      header: { kid: 'right' },
    });
    const verified = await jwtVerify(token, { keys: [wrong, right] });
    t.equal(verified.payload.sub, 'selected', 'JWKS selection uses matching kid');
    await t.rejects(() => jwtVerify(token, { keys: [wrong] }), /No matching JWK/);
    const critToken = await jwtSign({ sub: 'crit' }, right, {
      algorithm: 'HS256',
      issuedAt: false,
      header: {
        kid: 'right',
        crit: ['exp'],
      },
    });
    await t.rejects(() => jwtVerify(critToken, { keys: [right] }), /crit/i);
  });
  it('rejects JWT algorithm confusion and wrong key intent', async (t) => {
    if (!cryptoAvailable) {
      t.ok(true, 'OpenSSL not available; skipping JWT confusion test');
      return;
    }
    const hmac = await generateJwk({
      kty: 'oct',
      alg: 'HS256',
      kid: 'hmac',
      length: 256,
    });
    const rsa = await generateJwk({
      kty: 'RSA',
      alg: 'RS256',
      kid: 'rsa',
      modulusLength: 2048,
    });
    const hmacToken = await jwtSign({ sub: 'hmac' }, hmac, {
      algorithm: 'HS256',
      issuedAt: false,
      header: { kid: 'hmac' },
    });
    const rsaToken = await jwtSign({ sub: 'rsa' }, rsa, {
      algorithm: 'RS256',
      issuedAt: false,
      header: { kid: 'rsa' },
    });
    await t.rejects(
      () => jwtVerify(hmacToken, rsa),
      /key|algorithm|JWK|signature/i,
      'HS token cannot verify with RSA key',
    );
    await t.rejects(
      () => jwtVerify(rsaToken, hmac),
      /key|algorithm|JWK|signature/i,
      'RS token cannot verify with oct key',
    );
    const encUse = {
      ...hmac,
      kid: 'hmac',
      use: 'enc',
    };
    const encryptOnly = {
      ...hmac,
      kid: 'hmac',
      key_ops: ['encrypt'],
    };
    await t.rejects(
      () => jwtVerify(hmacToken, { keys: [encUse] }),
      /No matching JWK|key/i,
      'enc use key is not selected for signature verification',
    );
    await t.rejects(
      () => jwtVerify(hmacToken, { keys: [encryptOnly] }),
      /No matching JWK|key/i,
      'encrypt-only key_ops are not selected for verification',
    );
  });
  it('rejects unsupported JWT algorithms and signs deterministic HS256 tokens', async (t) => {
    if (!cryptoAvailable) {
      t.ok(true, 'OpenSSL not available; skipping JWT algorithm rejection test');
      return;
    }
    const key = jwkFromSecret('release-audit-secret', 'HS256', 'deterministic');
    const first = await jwtSign(
      {
        iss: 'issuer',
        sub: 'subject',
      },
      key,
      {
        algorithm: 'HS256',
        issuedAt: false,
        header: { kid: 'deterministic' },
      },
    );
    const second = await jwtSign(
      {
        iss: 'issuer',
        sub: 'subject',
      },
      key,
      {
        algorithm: 'HS256',
        issuedAt: false,
        header: { kid: 'deterministic' },
      },
    );
    t.equal(first, second, 'fixed HS256 inputs produce a deterministic compact token');
    t.equal(
      (
        await jwtVerify(first, key, {
          issuer: 'issuer',
          subject: 'subject',
        })
      ).payload.sub,
      'subject',
    );
    const parts = first.split('.');
    const noneToken = [parts[0], parts[1], ''].join('.');
    await t.rejects(
      () => jwtVerify(noneToken.replace(parts[0]!, 'eyJhbGciOiJub25lIn0'), key),
      /Unsupported JWT algorithm/,
    );
  });
  it('rejects unsupported crit headers in compact JWE', async (t) => {
    if (!cryptoAvailable) {
      t.ok(true, 'OpenSSL not available; skipping JWE crit test');
      return;
    }
    const key = await generateJwk({
      kty: 'oct',
      alg: 'dir',
      kid: 'enc-crit',
      length: 256,
    });
    const token = await jwtEncrypt({ sub: 'user-1' }, key, {
      algorithm: 'dir',
      encryption: 'A256GCM',
      header: {
        kid: 'enc-crit',
        crit: ['zip'],
      },
    });
    await t.rejects(() => jwtDecrypt(token, { keys: [key] }), /crit/i);
  });
  it('enforces single-JWK alg/use/key_ops, numeric exp/nbf/iat, and rejects empty crit', async (t) => {
    if (!cryptoAvailable) {
      t.ok(true, 'OpenSSL not available; skipping JWT hardening test');
      return;
    }
    const rsa = await generateJwk({
      kty: 'RSA',
      alg: 'RS256',
      kid: 'rsa-pin',
      modulusLength: 2048,
    });
    const ps256Token = await jwtSign({ sub: 'attacker' }, rsa, {
      algorithm: 'PS256',
      issuedAt: false,
    });
    // Single-JWK verify must NOT overwrite rsa.alg ('RS256') with header.alg ('PS256').
    await t.rejects(
      () => jwtVerify(ps256Token, rsa),
      /algorithm|key usage|JWK/i,
      'RS256-pinned single JWK rejects PS256-signed token',
    );

    const hmac = await generateJwk({ kty: 'oct', alg: 'HS256', length: 256 });
    const hmacToken = await jwtSign({ sub: 'u1' }, hmac, { algorithm: 'HS256', issuedAt: false });
    await t.rejects(
      () => jwtVerify(hmacToken, { ...hmac, use: 'enc' }),
      /algorithm|key usage|JWK/i,
      'single JWK with use:"enc" is rejected for signature verification',
    );
    await t.rejects(
      () => jwtVerify(hmacToken, { ...hmac, key_ops: ['encrypt'] }),
      /algorithm|key usage|JWK/i,
      'single JWK with incompatible key_ops is rejected for verification',
    );

    // Non-numeric exp/nbf/iat claims must be rejected even with requiredClaims.
    const nullExpToken = await jwtSign({ sub: 'u1', exp: null }, hmac, {
      algorithm: 'HS256',
      issuedAt: false,
    });
    await t.rejects(
      () => jwtVerify(nullExpToken, hmac, { requiredClaims: ['exp'] }),
      /Invalid JWT exp claim/i,
      'exp: null is rejected with requiredClaims: ["exp"]',
    );
    const stringExpToken = await jwtSign({ sub: 'u1', exp: '0' }, hmac, {
      algorithm: 'HS256',
      issuedAt: false,
    });
    await t.rejects(
      () => jwtVerify(stringExpToken, hmac),
      /Invalid JWT exp claim/i,
      'string exp is rejected',
    );
    const stringNbfToken = await jwtSign({ sub: 'u1', nbf: '9999999999' }, hmac, {
      algorithm: 'HS256',
      issuedAt: false,
    });
    await t.rejects(
      () => jwtVerify(stringNbfToken, hmac),
      /Invalid JWT nbf claim/i,
      'string nbf is rejected',
    );
    const nullIatToken = await jwtSign({ sub: 'u1', iat: null }, hmac, {
      algorithm: 'HS256',
      issuedAt: false,
    });
    await t.rejects(
      () => jwtVerify(nullIatToken, hmac),
      /Invalid JWT iat claim/i,
      'null iat is rejected',
    );

    // Empty crit: [] must be rejected per RFC 7515 §4.1.11.
    const emptyCritToken = await jwtSign({ sub: 'u1' }, hmac, {
      algorithm: 'HS256',
      issuedAt: false,
      header: { crit: [] },
    });
    await t.rejects(
      () => jwtVerify(emptyCritToken, hmac),
      /crit/i,
      'empty crit: [] header is rejected in jwtVerify',
    );
  });
  it('validates JWE alg/enc/dir/iv/tag and emits opaque errors for RSA-OAEP vs GCM failures', async (t) => {
    if (!cryptoAvailable) {
      t.ok(true, 'OpenSSL not available; skipping JWE hardening test');
      return;
    }
    const dirKey = await generateJwk({ kty: 'oct', alg: 'dir', length: 256 });
    const dirToken = await jwtEncrypt({ sub: 'u1' }, dirKey, {
      algorithm: 'dir',
      encryption: 'A256GCM',
    });
    const [hdr, , iv, ct, tag] = dirToken.split('.') as [string, string, string, string, string];

    // Empty crit: [] in JWE is rejected.
    const emptyCritJwe = await jwtEncrypt({ sub: 'u1' }, dirKey, {
      algorithm: 'dir',
      encryption: 'A256GCM',
      header: { crit: [] },
    });
    await t.rejects(
      () => jwtDecrypt(emptyCritJwe, dirKey),
      /crit/i,
      'empty crit: [] rejected in JWE',
    );

    // Unknown enc / alg are rejected.
    const bogusEncHdr = encodeBase64Url(
      new TextEncoder().encode(JSON.stringify({ typ: 'JWT', alg: 'dir', enc: 'A192GCM' })),
    );
    await t.rejects(
      () => jwtDecrypt(`${bogusEncHdr}..${iv}.${ct}.${tag}`, dirKey),
      /Unsupported JWE encryption/,
      'unknown JWE enc is rejected',
    );
    const bogusAlgHdr = encodeBase64Url(
      new TextEncoder().encode(JSON.stringify({ typ: 'JWT', alg: 'A256KW', enc: 'A256GCM' })),
    );
    await t.rejects(
      () => jwtDecrypt(`${bogusAlgHdr}..${iv}.${ct}.${tag}`, dirKey),
      /Unsupported JWE algorithm/,
      'unknown JWE alg is rejected',
    );

    // dir requires empty encrypted key segment parts[1] === ''.
    await t.rejects(
      () => jwtDecrypt(`${hdr}.AAAA.${iv}.${ct}.${tag}`, dirKey),
      /^JWE decryption failed$/,
      'dir JWE with non-empty encrypted key is rejected',
    );

    // Non-12-byte IV and non-16-byte tag (including split-boundary malleability) are rejected.
    const shortIv = encodeBase64Url(new Uint8Array(8));
    await t.rejects(
      () => jwtDecrypt(`${hdr}..${shortIv}.${ct}.${tag}`, dirKey),
      /^JWE decryption failed$/,
      'non-12-byte IV is rejected',
    );
    const ctBytes = decodeBase64Url(ct, { strict: true });
    const tagBytes = decodeBase64Url(tag, { strict: true });
    const shiftedCt = new Uint8Array(ctBytes.byteLength + 1);
    shiftedCt.set(ctBytes);
    shiftedCt[ctBytes.byteLength] = tagBytes[0]!;
    const shiftedTag = tagBytes.subarray(1);
    await t.rejects(
      () =>
        jwtDecrypt(
          `${hdr}..${iv}.${encodeBase64Url(shiftedCt)}.${encodeBase64Url(shiftedTag)}`,
          dirKey,
        ),
      /^JWE decryption failed$/,
      'split-boundary non-16-byte tag is rejected',
    );

    // Corrupted RSA-OAEP encrypted key and corrupted GCM tag must return identical opaque errors.
    const rsaKey = await generateJwk({
      kty: 'RSA',
      alg: 'RSA-OAEP-256',
      modulusLength: 2048,
    });
    const rsaToken = await jwtEncrypt({ sub: 'u2' }, rsaKey, {
      algorithm: 'RSA-OAEP-256',
      encryption: 'A256GCM',
    });
    const rsaParts = rsaToken.split('.') as [string, string, string, string, string];
    const badEk = decodeBase64Url(rsaParts[1], { strict: true });
    badEk[0] = (badEk[0]! ^ 0xff) & 0xff;
    const badTag = decodeBase64Url(rsaParts[4], { strict: true });
    badTag[0] = (badTag[0]! ^ 0xff) & 0xff;

    let ekErr: Error | null = null;
    try {
      await jwtDecrypt(
        [rsaParts[0], encodeBase64Url(badEk), rsaParts[2], rsaParts[3], rsaParts[4]].join('.'),
        rsaKey,
      );
    } catch (e) {
      ekErr = e as Error;
    }
    let tagErr: Error | null = null;
    try {
      await jwtDecrypt(
        [rsaParts[0], rsaParts[1], rsaParts[2], rsaParts[3], encodeBase64Url(badTag)].join('.'),
        rsaKey,
      );
    } catch (e) {
      tagErr = e as Error;
    }
    t.ok(ekErr instanceof Error && tagErr instanceof Error, 'both corrupted JWEs fail');
    t.equal(ekErr!.message, 'JWE decryption failed', 'RSA-OAEP error is opaque');
    t.equal(tagErr!.message, ekErr!.message, 'RSA-OAEP and GCM errors are identical');
  });

  it('reuses cached CryptoKeys for repeated Jwk sign/verify while enforcing alg, use, and crit checks every call', async (t) => {
    if (!cryptoAvailable) {
      t.ok(true, 'OpenSSL not available; skipping JWT cache test');
      return;
    }
    const sigKey = await generateJwk({
      kty: 'oct',
      alg: 'HS256',
      use: 'sig',
      kid: 'cache-1',
      length: 256,
    });
    const tokens: string[] = [];
    for (let i = 0; i < 4; i++) {
      tokens.push(await jwtSign({ sub: `u-${i}` }, sigKey, { algorithm: 'HS256' }));
    }
    for (let i = 0; i < tokens.length; i++) {
      const verified = await jwtVerify(tokens[i]!, sigKey, { algorithms: ['HS256'] });
      t.equal(verified.payload.sub, `u-${i}`);
    }

    // Even after warming the WeakMap cache, verifying a token signed with a different alg must fail against HS256-pinned sigKey.
    const hs384Token = await jwtSign({ sub: 'bad' }, sigKey, { algorithm: 'HS384' });
    await t.rejects(() => jwtVerify(hs384Token, sigKey), /algorithm|usage/i);

    // Unsupported crit header must still be rejected before verification.
    const badHeader = encodeBase64Url(
      new TextEncoder().encode(JSON.stringify({ alg: 'HS256', crit: ['x-unsupported'] })),
    );
    const parts = tokens[0]!.split('.');
    await t.rejects(
      () => jwtVerify(`${badHeader}.${parts[1]}.${parts[2]}`, sigKey, { algorithms: ['HS256'] }),
      /crit/i,
    );

    // Wrong key use ('enc') must still be rejected.
    const encKey = await generateJwk({
      kty: 'oct',
      alg: 'HS256',
      use: 'enc',
      kid: 'cache-enc',
      length: 256,
    });
    await t.rejects(
      () => jwtVerify(tokens[0]!, encKey, { algorithms: ['HS256'] }),
      /algorithm|usage/i,
    );
  });
});
