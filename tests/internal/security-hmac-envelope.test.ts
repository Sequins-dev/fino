import { describe, it } from 'fino:test/test';
import {
  COOKIE_ENVELOPE_DOMAIN,
  TOKEN_ENVELOPE_DOMAIN,
  signHmacEnvelope,
  signHmacJsonEnvelope,
  signHmacTextEnvelope,
  verifyHmacEnvelope,
  verifyHmacJsonEnvelope,
  verifyHmacTextEnvelope,
} from 'internal:security/hmac-envelope';
import { signCookie, verifyCookie } from 'fino:security/cookie';
import { issueToken, verifyToken } from 'fino:security/token';

describe('internal:security/hmac-envelope', () => {
  const secret = 'envelope-secret-key';

  it('round-trips binary, text, and JSON payloads', (t) => {
    const raw = new Uint8Array([0, 1, 2, 254, 255]);
    const binEnv = signHmacEnvelope(raw, secret);
    t.deepEqual(verifyHmacEnvelope(binEnv, secret), raw);

    const textEnv = signHmacTextEnvelope('hello world', secret);
    t.equal(verifyHmacTextEnvelope(textEnv, secret), 'hello world');

    const jsonEnv = signHmacJsonEnvelope({ sub: 'ada', roles: ['admin'] }, secret);
    t.deepEqual(verifyHmacJsonEnvelope(jsonEnv, secret), { sub: 'ada', roles: ['admin'] });
  });

  it('rejects tampered, wrong-secret, malformed, and non-object JSON envelopes', (t) => {
    const env = signHmacTextEnvelope('payload', secret);
    const [body, sig] = env.split('.');

    t.equal(verifyHmacTextEnvelope(env, 'other-secret'), null);
    t.equal(verifyHmacTextEnvelope(`${body}x.${sig}`, secret), null);
    t.equal(verifyHmacTextEnvelope(`${body}.${sig}x`, secret), null);
    t.equal(verifyHmacTextEnvelope('no-dot-here', secret), null);
    t.equal(verifyHmacTextEnvelope(`${body}.${sig}.extra`, secret), null);

    // Validly signed non-object JSON fails JSON-object envelope verification
    // and cannot be replayed across the cookie-v1/token-v1 domain boundary.
    const arrayEnv = signHmacJsonEnvelope([1, 2, 3], secret);
    t.equal(verifyHmacJsonEnvelope(arrayEnv, secret), null);
    t.equal(verifyHmacTextEnvelope(arrayEnv, secret), null);
    t.equal(verifyHmacTextEnvelope(arrayEnv, secret, TOKEN_ENVELOPE_DOMAIN), '[1,2,3]');
  });

  it('enforces domain separation between cookie and token envelopes under the same secret', (t) => {
    const cookie = signCookie('session-42', secret);
    t.equal(verifyHmacTextEnvelope(cookie, secret), 'session-42');
    t.equal(verifyHmacTextEnvelope(cookie, secret, COOKIE_ENVELOPE_DOMAIN), 'session-42');
    t.equal(verifyCookie(signHmacTextEnvelope('session-42', secret), secret), 'session-42');
    t.equal(verifyHmacEnvelope(cookie, secret), null, 'cookie envelope rejects unprefixed domain');

    const token = issueToken({ sub: 'u1' }, secret, { purpose: 'auth' });
    t.deepEqual(verifyHmacJsonEnvelope(token, secret), { sub: 'u1', purpose: 'auth' });
    t.deepEqual(verifyHmacJsonEnvelope(token, secret, TOKEN_ENVELOPE_DOMAIN), {
      sub: 'u1',
      purpose: 'auth',
    });
    t.deepEqual(
      verifyToken(signHmacJsonEnvelope({ sub: 'u1', purpose: 'auth' }, secret), secret, {
        purpose: 'auth',
      }),
      { sub: 'u1', purpose: 'auth' },
    );

    // Cross-protocol replay under the same secret must fail in both directions.
    const jsonCookie = signCookie(JSON.stringify({ sub: 'u1', purpose: 'auth' }), secret);
    t.equal(
      verifyToken(jsonCookie, secret, { purpose: 'auth' }),
      null,
      'signed cookie cannot be replayed as a signed token',
    );
    t.equal(
      verifyCookie(token, secret),
      null,
      'signed token cannot be replayed as a signed cookie',
    );
  });
});
