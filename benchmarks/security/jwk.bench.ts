/**
 * Benchmarks for fino:security/jwk
 *
 * Covers `jwkFromSecret`, `selectJwk` (1-key and 20-key JWKS), RFC 7638
 * `jwkThumbprint` (oct/EC/RSA), `exportPublicJwk`, and `Jwk.toCryptoKey`.
 *
 * Run with: ./target/release/fino bench benchmarks/security/jwk.bench.ts
 */
import {
  Jwk,
  Jwks,
  exportPublicJwk,
  jwkFromSecret,
  jwkThumbprint,
  selectJwk,
} from 'fino:security/jwk';
import { bench } from 'fino:bench';

const cryptoAvailable = Boolean(
  (globalThis as typeof globalThis & { cryptoAvailable?: boolean }).cryptoAvailable,
);

const octKey = jwkFromSecret('bench-secret-material-32-bytes!!', 'HS256', 'bench-target');
const keySet20 = {
  keys: [
    ...Array.from({ length: 19 }, (_, i) => jwkFromSecret(`secret-${i}`, 'HS256', `kid-${i}`)),
    octKey,
  ],
};
const jwks20 = Jwks.from(keySet20.keys);

bench('security/jwk', (b) => {
  b.measure('jwkFromSecret()', () =>
    jwkFromSecret('bench-secret-material-32-bytes!!', 'HS256', 'k'),
  );
  b.measure('selectJwk() 1-key hit', () => selectJwk({ keys: [octKey] }, { kid: 'bench-target' }));
  b.measure('selectJwk() 20-key tail hit', () =>
    selectJwk(keySet20, { kid: 'bench-target', alg: 'HS256' }),
  );
  b.measure('Jwks.select() 20-key tail hit', () =>
    jwks20.select({ kid: 'bench-target', alg: 'HS256' }),
  );

  if (cryptoAvailable) {
    b.measure('jwkThumbprint() oct (HS256)', () => jwkThumbprint(octKey));
    b.measure('jwkThumbprint() EC P-256', {
      async setup() {
        const ec = await Jwk.generate({ kty: 'EC', alg: 'ES256', kid: 'ec-thumb' });
        return ec.toPublic();
      },
      fn: (ecPub) => jwkThumbprint(ecPub),
    });
    b.measure('exportPublicJwk() EC P-256', {
      setup: () => Jwk.generate({ kty: 'EC', alg: 'ES256', kid: 'ec-pub' }),
      fn: (ecPriv) => exportPublicJwk(ecPriv),
    });
    b.measure('Jwk.toCryptoKey() oct HS256', {
      setup: () => Jwk.from(octKey),
      fn: (jwk) => jwk.toCryptoKey(['sign', 'verify']),
    });
    b.measure('Jwk.toCryptoKey() EC P-256 verify', {
      async setup() {
        const ec = await Jwk.generate({ kty: 'EC', alg: 'ES256', kid: 'ec-imp' });
        return ec.toPublic();
      },
      fn: (ecPub) => ecPub.toCryptoKey(['verify']),
    });
  }
});
