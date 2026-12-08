/**
 * Tests for the security layers exported by fino:net/http/app: cors() against
 * the Fetch CORS protocol, securityHeaders(), bearerAuth() (RFC 6750), and
 * oauth(), composed in one App middleware stack.
 */
import { describe, it } from 'fino:test/test';
import {
  App,
  bearerAuth,
  cors,
  errorHandler,
  oauth,
  securityHeaders,
  type HttpContext,
} from 'fino:net/http/app';
import { generateJwk } from 'fino:security/jwk';
import { jwtSign } from 'fino:security/jwt';

type Init = { method?: string; headers?: Record<string, string> };

function sender(app: App) {
  return async (path: string, init: Init = {}) =>
    (await app.handle(
      new Request(`https://api.example${path}`, {
        method: init.method ?? 'GET',
        headers: init.headers ?? {},
      }) as never,
    )) as unknown as Response;
}

function corsApp(policy: Parameters<typeof cors>[0]) {
  const app = new App();
  const hits: string[] = [];
  const api = app.layer(cors(policy), errorHandler());
  api.get('/items').handle((ctx) => {
    hits.push(ctx.request.method);
    return Response.json({ ok: true }, { headers: { vary: 'Accept-Encoding' } }) as never;
  });
  api.get('/boom').handle(() => {
    throw new Error('boom');
  });
  return { send: sender(app), hits };
}

const PREFLIGHT = {
  method: 'OPTIONS',
  headers: {
    origin: 'https://app.example',
    'access-control-request-method': 'PUT',
    'access-control-request-headers': 'Content-Type, X-Trace',
  },
};

describe('cors() — Fetch CORS protocol, preflight', () => {
  it('answers a preflight itself with 204 and never dispatches to the route', async (t) => {
    const { send, hits } = corsApp({ allowOrigins: ['https://app.example'], maxAge: 600 });
    const res = await send('/items', PREFLIGHT);
    t.equal(res.status, 204);
    t.equal(res.headers.get('access-control-allow-origin'), 'https://app.example');
    t.equal(res.headers.get('access-control-allow-methods'), 'GET, HEAD, PUT, PATCH, POST, DELETE');
    t.equal(
      res.headers.get('access-control-allow-headers'),
      'content-type, x-trace',
      'requested headers are reflected when allowHeaders is not configured',
    );
    t.equal(res.headers.get('access-control-max-age'), '600');
    t.equal(
      res.headers.get('vary'),
      'Origin, Access-Control-Request-Method, Access-Control-Request-Headers',
    );
    t.equal(res.headers.get('access-control-expose-headers'), null);
    t.deepEqual(hits, [], 'the GET-only route never saw the OPTIONS request');
  });
  it('lists only configured headers and methods', async (t) => {
    const { send } = corsApp({
      allowOrigins: '*',
      methods: ['GET', 'PUT'],
      allowHeaders: ['content-type'],
    });
    const res = await send('/items', PREFLIGHT);
    t.equal(res.headers.get('access-control-allow-origin'), '*');
    t.equal(res.headers.get('access-control-allow-methods'), 'GET, PUT');
    t.equal(res.headers.get('access-control-allow-headers'), 'content-type');
  });
  it('reflects the origin instead of * for credentialed policies', async (t) => {
    const { send } = corsApp({ allowOrigins: '*', credentials: true });
    const res = await send('/items', PREFLIGHT);
    t.equal(res.headers.get('access-control-allow-origin'), 'https://app.example');
    t.equal(res.headers.get('access-control-allow-credentials'), 'true');
  });
  it('fails a preflight from a disallowed origin by omitting CORS headers', async (t) => {
    const { send, hits } = corsApp({ allowOrigins: ['https://app.example'] });
    const res = await send('/items', {
      ...PREFLIGHT,
      headers: { ...PREFLIGHT.headers, origin: 'https://evil.example' },
    });
    t.equal(res.status, 204);
    t.equal(res.headers.get('access-control-allow-origin'), null);
    t.equal(res.headers.get('access-control-allow-methods'), null);
    t.deepEqual(hits, []);
  });
  it('rejects malformed requested header lists without granting anything', async (t) => {
    const { send } = corsApp({ allowOrigins: '*' });
    const res = await send('/items', {
      ...PREFLIGHT,
      headers: { ...PREFLIGHT.headers, 'access-control-request-headers': 'x(bad)' },
    });
    t.equal(res.status, 204);
    t.equal(res.headers.get('access-control-allow-origin'), null);
  });
  it('passes non-preflight OPTIONS and origin-less requests through', async (t) => {
    const { send } = corsApp({ allowOrigins: '*' });
    const plainOptions = await send('/items', {
      method: 'OPTIONS',
      headers: { origin: 'https://app.example' },
    });
    t.equal(plainOptions.status, 405, 'no Access-Control-Request-Method: routed normally');
    const sameOrigin = await send('/items');
    t.equal(sameOrigin.headers.get('access-control-allow-origin'), null);
    t.equal(sameOrigin.headers.get('vary'), 'Accept-Encoding');
  });
  it('rejects an invalid policy when the layer is created', (t) => {
    t.throws(() => cors({ allowOrigins: '*', methods: ['GET POST'] }), /Invalid CORS method/);
  });
});

describe('cors() — Fetch CORS protocol, actual requests', () => {
  it('adds allow-origin, credentials, and exposed headers to allowed responses', async (t) => {
    const { send, hits } = corsApp({
      allowOrigins: ['https://app.example'],
      credentials: true,
      exposeHeaders: ['x-request-id'],
      maxAge: 600,
    });
    const res = await send('/items', { headers: { origin: 'https://app.example' } });
    t.equal(res.status, 200);
    t.equal(res.headers.get('access-control-allow-origin'), 'https://app.example');
    t.equal(res.headers.get('access-control-allow-credentials'), 'true');
    t.equal(res.headers.get('access-control-expose-headers'), 'x-request-id');
    t.equal(res.headers.get('access-control-max-age'), null, 'preflight-only header omitted');
    t.equal(res.headers.get('vary'), 'Accept-Encoding, Origin', 'Vary is appended, not replaced');
    t.deepEqual(hits, ['GET']);
  });
  it('leaves responses to disallowed origins without allow-origin', async (t) => {
    const { send } = corsApp({ allowOrigins: ['https://app.example'] });
    const res = await send('/items', { headers: { origin: 'https://evil.example' } });
    t.equal(res.status, 200);
    t.equal(res.headers.get('access-control-allow-origin'), null);
    t.equal(res.headers.get('vary'), 'Accept-Encoding, Origin');
  });
  it('decorates error responses produced inside the layer', async (t) => {
    const { send } = corsApp({ allowOrigins: '*' });
    const res = await send('/boom', { headers: { origin: 'https://app.example' } });
    t.equal(res.status, 500);
    t.equal(res.headers.get('access-control-allow-origin'), '*');
  });
});

describe('securityHeaders()', () => {
  it('adds defaults without overriding headers the handler set', async (t) => {
    const app = new App();
    const site = app.layer(securityHeaders({ contentSecurityPolicy: "default-src 'self'" }));
    site.get('/').handle(() => new Response('ok') as never);
    site
      .get('/framed')
      .handle(() => new Response('ok', { headers: { 'x-frame-options': 'SAMEORIGIN' } }) as never);
    const send = sender(app);
    const res = await send('/');
    t.equal(res.headers.get('x-content-type-options'), 'nosniff');
    t.equal(res.headers.get('x-frame-options'), 'DENY');
    t.equal(res.headers.get('content-security-policy'), "default-src 'self'");
    t.equal((await send('/framed')).headers.get('x-frame-options'), 'SAMEORIGIN');
    t.equal((await send('/missing')).headers.get('x-content-type-options'), 'nosniff');
  });
});

describe('bearerAuth() — RFC 6750', () => {
  it('challenges missing and invalid tokens and exposes verified claims', async (t) => {
    const key = await generateJwk({ kty: 'oct', alg: 'HS256', kid: 'k1' });
    const token = await jwtSign({ sub: 'user-1', aud: 'api' }, key, {
      algorithm: 'HS256',
      header: { kid: 'k1' },
      expiresIn: 60,
    });
    const app = new App();
    app
      .route('/me')
      .layer(bearerAuth(key, { audience: 'api' }))
      .get()
      .handle(
        (ctx: HttpContext) =>
          Response.json({ sub: (ctx.user as { payload: { sub: string } }).payload.sub }) as never,
      );
    const send = sender(app);
    const missing = await send('/me');
    t.equal(missing.status, 401);
    t.equal(missing.headers.get('www-authenticate'), 'Bearer', 'no error code without a token');
    const basic = await send('/me', { headers: { authorization: 'Basic abc' } });
    t.equal(basic.headers.get('www-authenticate'), 'Bearer');
    const invalid = await send('/me', { headers: { authorization: 'Bearer not-a-jwt' } });
    t.equal(invalid.status, 401);
    t.equal(invalid.headers.get('www-authenticate'), 'Bearer error="invalid_token"');
    const ok = await send('/me', { headers: { authorization: `Bearer ${token}` } });
    t.equal(ok.status, 200);
    t.deepEqual(await ok.json(), { sub: 'user-1' });
  });
});

describe('oauth()', () => {
  it('serves login and callback paths and passes everything else through', async (t) => {
    const provider = {
      authorizationEndpoint: 'https://issuer.example/authorize',
      tokenEndpoint: 'https://issuer.example/token',
      clientId: 'client-1',
      redirectUri: 'https://api.example/auth/callback',
    };
    const app = new App();
    const site = app.layer(
      securityHeaders(),
      oauth({
        provider,
        secret: '0123456789abcdef0123456789abcdef',
        state: 'state-1',
        fetch: async () => Response.json({ access_token: 'access-1', token_type: 'Bearer' }),
        onSuccess: ({ tokens }) => Response.json({ token: tokens.access_token }),
      }),
    );
    site.get('/other').handle(() => new Response('other') as never);
    const send = sender(app);
    const login = await send('/auth/login');
    t.equal(login.status, 302);
    t.ok(login.headers.get('location')!.startsWith(provider.authorizationEndpoint));
    t.equal(login.headers.get('x-content-type-options'), 'nosniff', 'composes with other layers');
    const cookie = login.headers.getSetCookie().find((value) => value.startsWith('fino_oauth='))!;
    const callback = await send('/auth/callback?code=c&state=state-1', {
      headers: { cookie: cookie.split(';')[0]! },
    });
    t.deepEqual(await callback.json(), { token: 'access-1' });
    t.equal(await (await send('/other')).text(), 'other');
    t.equal((await send('/auth/login', { method: 'POST' })).status, 404);
  });
});
