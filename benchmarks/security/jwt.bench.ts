/**
 * Benchmarks for fino:security/jwt (JWS sign/verify & JWE encrypt/decrypt).
 *
 * Covers HS256, ES256, and RS256 signing & verification (single JWK and
 * 10-key JWKS) as well as JWE direct AES-256-GCM encrypt/decrypt.
 *
 * Run with: ./target/release/fino bench benchmarks/security/jwt.bench.ts
 */
import { Jwk, Jwks, jwkFromSecret } from 'fino:security/jwk';
import { jwtDecrypt, jwtEncrypt, jwtSign, jwtVerify } from 'fino:security/jwt';
import { bench } from 'fino:bench';

const cryptoAvailable = Boolean(
  (globalThis as typeof globalThis & { cryptoAvailable?: boolean }).cryptoAvailable,
);

const CLAIMS = {
  sub: 'user-123456',
  iss: 'https://auth.example.test',
  aud: 'api.example.test',
  role: 'admin',
  scopes: ['read', 'write'],
};

if (!cryptoAvailable) {
  bench('security/jwt', (b) => {
    b.measure('API references', () => {
      void jwtSign;
      void jwtVerify;
      void jwtEncrypt;
      void jwtDecrypt;
    });
  });
} else {
  const hsKey = jwkFromSecret('super-secret-benchmark-signing-key-32b', 'HS256', 'hs-1');
  const dirKeyBytes = new Uint8Array(32);
  crypto.getRandomValues(dirKeyBytes);
  const dirKey = jwkFromSecret(dirKeyBytes, 'dir', 'dir-1');

  bench('security/jwt HS256', (b) => {
    b.measure('jwtSign HS256', () =>
      jwtSign(CLAIMS, hsKey, { algorithm: 'HS256', expiresIn: 3600 }),
    );

    b.measure('jwtVerify HS256 (single JWK)', {
      async setup() {
        return await jwtSign(CLAIMS, hsKey, { algorithm: 'HS256', expiresIn: 3600 });
      },
      fn: (token) => jwtVerify(token, hsKey),
    });

    b.measure('jwtVerify HS256 (10-key JWKS)', {
      async setup() {
        const keys = Array.from({ length: 9 }, (_, i) =>
          jwkFromSecret(`other-secret-key-${i}-0123456789abcdef`, 'HS256', `old-${i}`),
        );
        keys.push(hsKey);
        const jwks = Jwks.from(keys);
        const token = await jwtSign(CLAIMS, hsKey, {
          algorithm: 'HS256',
          expiresIn: 3600,
          header: { kid: 'hs-1' },
        });
        return { token, jwks };
      },
      fn: ({ token, jwks }) => jwtVerify(token, jwks),
    });
  });

  bench('security/jwt ES256 & RS256', (b) => {
    b.measure('jwtSign ES256', {
      setup: () => Jwk.generate({ kty: 'EC', alg: 'ES256', kid: 'ec-1' }),
      fn: (ecPriv) => jwtSign(CLAIMS, ecPriv, { algorithm: 'ES256', expiresIn: 3600 }),
    });

    b.measure('jwtVerify ES256', {
      async setup() {
        const ecPriv = await Jwk.generate({ kty: 'EC', alg: 'ES256', kid: 'ec-1' });
        const ecPub = ecPriv.toPublic();
        const token = await jwtSign(CLAIMS, ecPriv, { algorithm: 'ES256', expiresIn: 3600 });
        return { ecPub, token };
      },
      fn: ({ ecPub, token }) => jwtVerify(token, ecPub),
    });

    b.measure('jwtSign RS256', {
      setup: () => Jwk.generate({ kty: 'RSA', alg: 'RS256', kid: 'rsa-1' }),
      fn: (rsaPriv) => jwtSign(CLAIMS, rsaPriv, { algorithm: 'RS256', expiresIn: 3600 }),
    });

    b.measure('jwtVerify RS256', {
      async setup() {
        const rsaPriv = await Jwk.generate({ kty: 'RSA', alg: 'RS256', kid: 'rsa-1' });
        const rsaPub = rsaPriv.toPublic();
        const token = await jwtSign(CLAIMS, rsaPriv, { algorithm: 'RS256', expiresIn: 3600 });
        return { rsaPub, token };
      },
      fn: ({ rsaPub, token }) => jwtVerify(token, rsaPub),
    });
  });

  bench('security/jwt JWE (dir + A256GCM)', (b) => {
    b.measure('jwtEncrypt dir/A256GCM', () =>
      jwtEncrypt(CLAIMS, dirKey, { algorithm: 'dir', encryption: 'A256GCM' }),
    );

    b.measure('jwtDecrypt dir/A256GCM', {
      setup: () => jwtEncrypt(CLAIMS, dirKey, { algorithm: 'dir', encryption: 'A256GCM' }),
      fn: (jwe) => jwtDecrypt(jwe, dirKey),
    });
  });
}
