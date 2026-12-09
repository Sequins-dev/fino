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
  remoteJwks,
  securityHeaders,
  type HttpContext,
} from 'fino:net/http/app';
import { generateJwk } from 'fino:security/jwk';
import { jwtSign } from 'fino:security/jwt';

const tlsAvailable = (globalThis as typeof globalThis & { tlsAvailable?: boolean }).tlsAvailable;
const skipTls = !tlsAvailable && 'OpenSSL (libssl) not available';
const CERT_PATH = new URL('./fixtures/test.crt', import.meta.url).pathname;
const KEY_PATH = new URL('./fixtures/test.key', import.meta.url).pathname;

/** A parsed HTTP/1.1 request exactly as the server sees it, Host included or not. */
async function wireRequest(head: string): Promise<Request> {
  const bytes = new TextEncoder().encode(head);
  return (await (
    Request as unknown as { from(bytes: AsyncIterable<Uint8Array>): Promise<unknown> }
  ).from(
    (async function* () {
      yield bytes;
    })(),
  )) as unknown as Request;
}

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
  it("refuses a '*' policy with credentials instead of reflecting every origin", (t) => {
    t.throws(() => cors({ allowOrigins: '*', credentials: true }), /cannot be combined/);
  });
  it('admits the opaque null origin only when it is listed explicitly', async (t) => {
    const nullPreflight = { ...PREFLIGHT, headers: { ...PREFLIGHT.headers, origin: 'null' } };
    const predicate = corsApp({ allowOrigins: () => true, credentials: true });
    const viaPredicate = await predicate.send('/items', nullPreflight);
    t.equal(viaPredicate.headers.get('access-control-allow-origin'), null, 'never asks predicates');
    const unlisted = corsApp({ allowOrigins: ['https://app.example'], credentials: true });
    const denied = await unlisted.send('/items', { headers: { origin: 'null' } });
    t.equal(denied.headers.get('access-control-allow-origin'), null);
    const listed = corsApp({ allowOrigins: ['null'], credentials: true });
    const allowed = await listed.send('/items', { headers: { origin: 'null' } });
    t.equal(allowed.headers.get('access-control-allow-origin'), 'null');
    const wildcard = corsApp({ allowOrigins: '*' });
    const literal = await wildcard.send('/items', { headers: { origin: 'null' } });
    t.equal(literal.headers.get('access-control-allow-origin'), '*', 'wildcard never reflects');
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
    t.equal(sameOrigin.headers.get('vary'), 'Accept-Encoding', "'*' answers never vary by origin");
  });
  it('varies origin-less responses on Origin when the policy depends on it', async (t) => {
    const { send } = corsApp({ allowOrigins: ['https://app.example'] });
    const sameOrigin = await send('/items');
    t.equal(sameOrigin.headers.get('access-control-allow-origin'), null);
    t.equal(sameOrigin.headers.get('vary'), 'Accept-Encoding, Origin');
    const error = await send('/boom');
    t.equal(error.headers.get('vary'), 'Origin', 'error responses vary too');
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
  it('decorates responses whose headers are immutable instead of failing', async (t) => {
    const app = new App();
    const api = app.layer(cors({ allowOrigins: '*' }), securityHeaders());
    // A response parsed off the wire has immutable headers, exactly like the
    // fetch() response a proxy route returns.
    api.get('/away').handle(async () => {
      const head =
        'HTTP/1.1 302 Found\r\nlocation: https://elsewhere.example/\r\ncontent-length: 0\r\n\r\n';
      const bytes = new TextEncoder().encode(head);
      return (await (
        Response as unknown as { from(b: AsyncIterable<Uint8Array>): Promise<unknown> }
      ).from(
        (async function* () {
          yield bytes;
        })(),
      )) as never;
    });
    const res = await sender(app)('/away', { headers: { origin: 'https://app.example' } });
    t.equal(res.status, 302, 'the route keeps its status');
    t.equal(res.headers.get('location'), 'https://elsewhere.example/');
    t.equal(res.headers.get('access-control-allow-origin'), '*');
    t.equal(res.headers.get('x-content-type-options'), 'nosniff');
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
    t.equal(res.headers.get('strict-transport-security'), 'max-age=31536000; includeSubDomains');
  });
  it('sends HSTS only on secure requests or a trusted forwarded proto', async (t) => {
    const build = (trustProxy?: boolean) => {
      const app = new App();
      const site = app.layer(securityHeaders(trustProxy === undefined ? {} : { trustProxy }));
      site.get('/').handle(() => new Response('ok') as never);
      return async (url: string, headers: Record<string, string> = {}) =>
        (await app.handle(new Request(url, { headers }) as never)) as unknown as Response;
    };
    const plain = build();
    const http = await plain('http://api.example/');
    t.equal(http.headers.get('strict-transport-security'), null, 'never over plain HTTP');
    t.equal(http.headers.get('x-content-type-options'), 'nosniff', 'other defaults still apply');
    const forged = await plain('http://api.example/', { 'x-forwarded-proto': 'https' });
    t.equal(forged.headers.get('strict-transport-security'), null, 'proxy header untrusted');
    t.ok((await plain('https://api.example/')).headers.get('strict-transport-security'));
    const proxied = build(true);
    const viaProxy = await proxied('http://api.example/', { 'x-forwarded-proto': 'HTTPS, http' });
    t.ok(viaProxy.headers.get('strict-transport-security'), 'first forwarded value wins');
    const insecure = await proxied('http://api.example/', { 'x-forwarded-proto': 'http, https' });
    t.equal(insecure.headers.get('strict-transport-security'), null);
  });
});

describe('security layers on real requests', () => {
  it('sends HSTS for HTTP/1.1 over TLS', { skip: skipTls }, async (t) => {
    const app = new App();
    app
      .layer(securityHeaders())
      .get('/')
      .handle(() => new Response('ok') as never);
    const server = app.listen({
      port: 0,
      hostname: '127.0.0.1',
      tls: { cert: CERT_PATH, key: KEY_PATH },
    });
    try {
      const res = await fetch(`https://127.0.0.1:${server.port}/`, {
        tls: { rejectUnauthorized: false },
        protocol: 'http/1.1',
      } as RequestInit);
      await res.text();
      t.equal(
        res.headers.get('strict-transport-security'),
        'max-age=31536000; includeSubDomains',
        'a TLS connection is secure even though the h1 request URL is http://',
      );
    } finally {
      await server.close();
    }
  });
  it('handles a request without a Host header', async (t) => {
    const app = new App();
    app
      .layer(
        cors({ allowOrigins: ['https://app.example'] }),
        securityHeaders({ trustProxy: true }),
        oauth({
          provider: {
            authorizationEndpoint: 'https://issuer.example/authorize',
            tokenEndpoint: 'https://issuer.example/token',
            clientId: 'client',
            redirectUri: 'https://app.example/auth/callback',
          },
          secret: 'x'.repeat(32),
        } as never),
      )
      .get('/')
      .handle(() => new Response('ok') as never);
    const request = await wireRequest('GET / HTTP/1.1\r\norigin: https://app.example\r\n\r\n');
    const res = (await app.handle(request as never)) as unknown as Response;
    t.notEqual(res.status, 500, 'the layers do not throw on an unparseable URL');
    t.equal(res.headers.get('strict-transport-security'), null, 'not treated as secure');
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
    const spaced = await send('/me', { headers: { authorization: `bearer \t  ${token} ` } });
    t.equal(spaced.status, 200, 'case-insensitive scheme with any spaces or tabs');
    const twoTokens = await send('/me', { headers: { authorization: `Bearer ${token} extra` } });
    t.equal(twoTokens.headers.get('www-authenticate'), 'Bearer', 'not a single b64token');
  });
  it('requires an audience unless allowAnyAudience opts out', async (t) => {
    const key = await generateJwk({ kty: 'oct', alg: 'HS256', kid: 'k1' });
    t.throws(() => bearerAuth(key), /requires an audience/);
    const other = await jwtSign({ sub: 'u', aud: 'other' }, key, {
      algorithm: 'HS256',
      header: { kid: 'k1' },
      expiresIn: 60,
    });
    const send = guarded(bearerAuth(key, { allowAnyAudience: true }));
    t.equal((await send('/me', { headers: { authorization: `Bearer ${other}` } })).status, 200);
  });
  it('rejects tokens without exp unless allowMissingExpiration opts out', async (t) => {
    const key = await generateJwk({ kty: 'oct', alg: 'HS256', kid: 'k1' });
    const forever = await jwtSign({ sub: 'u', aud: 'api' }, key, {
      algorithm: 'HS256',
      header: { kid: 'k1' },
    });
    const auth = { headers: { authorization: `Bearer ${forever}` } };
    const strict = await guarded(bearerAuth(key, { audience: 'api' }))('/me', auth);
    t.equal(strict.status, 401);
    t.equal(strict.headers.get('www-authenticate'), 'Bearer error="invalid_token"');
    const lax = guarded(bearerAuth(key, { audience: 'api', allowMissingExpiration: true }));
    t.equal((await lax('/me', auth)).status, 200);
  });
  it('answers 403 insufficient_scope when a verified token lacks a scope', async (t) => {
    const key = await generateJwk({ kty: 'oct', alg: 'HS256', kid: 'k1' });
    const sign = (claims: Record<string, unknown>) =>
      jwtSign({ aud: 'api', ...claims }, key, {
        algorithm: 'HS256',
        header: { kid: 'k1' },
        expiresIn: 60,
      });
    const send = guarded(bearerAuth(key, { audience: 'api', scopes: ['read', 'write'] }));
    const as = async (claims: Record<string, unknown>) =>
      await send('/me', { headers: { authorization: `Bearer ${await sign(claims)}` } });
    const partial = await as({ scope: 'read' });
    t.equal(partial.status, 403);
    t.equal(
      partial.headers.get('www-authenticate'),
      'Bearer error="insufficient_scope", scope="read write"',
    );
    t.equal((await as({ scope: 'write  read admin' })).status, 200, 'space-delimited scope');
    t.equal((await as({ scp: ['read', 'write'] })).status, 200, 'scp array');
    t.equal((await as({})).status, 403);
    t.throws(() => bearerAuth(key, { audience: 'api', scopes: ['bad"scope'] }), /Invalid scope/);
  });
  it('picks up rotated keys from a remote JWKS', async (t) => {
    const k1 = await generateJwk({ kty: 'oct', alg: 'HS256', kid: 'k1' });
    const k2 = await generateJwk({ kty: 'oct', alg: 'HS256', kid: 'k2' });
    let published = [k1];
    let fetches = 0;
    const jwks = remoteJwks('https://id.example/jwks', {
      cooldownMs: 0,
      fetch: (async () => {
        fetches++;
        return Response.json({ keys: published });
      }) as typeof fetch,
    });
    const send = guarded(bearerAuth(jwks, { audience: 'api' }));
    const token = async (key: typeof k1, kid: string) =>
      await jwtSign({ aud: 'api' }, key, { algorithm: 'HS256', header: { kid }, expiresIn: 60 });
    const auth = async (key: typeof k1, kid: string) => ({
      headers: { authorization: `Bearer ${await token(key, kid)}` },
    });
    t.equal((await send('/me', await auth(k1, 'k1'))).status, 200);
    t.equal((await send('/me', await auth(k1, 'k1'))).status, 200);
    t.equal(fetches, 1, 'cached between requests');
    published = [k1, k2];
    t.equal((await send('/me', await auth(k2, 'k2'))).status, 200, 'unknown kid refreshes');
    t.equal(fetches, 2);
  });
});

function guarded(layer: ReturnType<typeof bearerAuth>) {
  const app = new App();
  app
    .route('/me')
    .layer(layer)
    .get()
    .handle(() => new Response('ok') as never);
  return sender(app);
}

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
