import { describe, it } from 'fino:test/test';
import {
  createPkce,
  authorizationUrl,
  discoverOAuthMetadata,
  discoverOpenIdProvider,
  oauthLogin,
  oauthCallback,
  remoteJwks,
  verifyBearerJwt,
  verifyIdToken,
} from 'fino:security/oauth';
import { Jwks, generateJwk } from 'fino:security/jwk';
import { jwtSign } from 'fino:security/jwt';

describe('fino:security/oauth', () => {
  it('creates PKCE material and authorization URLs', async (t) => {
    const pkce = await createPkce({
      verifier: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~',
    });
    t.equal(pkce.method, 'S256');
    t.equal(pkce.challenge, 'ImpiCd8pp4MveCNnbIS7-GXEtB0xF5HMIDoWqvGA5ig');

    const url = authorizationUrl({
      authorizationEndpoint: 'https://issuer.example/authorize',
      clientId: 'client-1',
      redirectUri: 'https://app.example/callback',
      scope: ['openid', 'email'],
      state: 'state-1',
      nonce: 'nonce-1',
      codeChallenge: pkce.challenge,
    });
    t.equal(url.searchParams.get('response_type'), 'code');
    t.equal(url.searchParams.get('client_id'), 'client-1');
    t.equal(url.searchParams.get('scope'), 'openid email');
    t.equal(url.searchParams.get('code_challenge_method'), 'S256');
  });

  it('stores OAuth transaction state in a sealed cookie and clears it on callback', async (t) => {
    const login = oauthLogin({
      provider: {
        authorizationEndpoint: 'https://issuer.example/authorize',
        tokenEndpoint: 'https://issuer.example/token',
        clientId: 'client-1',
        redirectUri: 'https://app.example/callback',
      },
      secret: '0123456789abcdef0123456789abcdef',
      state: 'state-1',
      nonce: 'nonce-1',
      codeVerifier: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~',
    });
    const loginResponse = await login(new Request('https://app.example/login'));
    t.equal(loginResponse.status, 302);
    const cookie = loginResponse.headers
      .getSetCookie()
      .find((value) => value.startsWith('fino_oauth='));
    t.ok(cookie !== undefined, 'transaction cookie is set');

    const callback = oauthCallback({
      provider: {
        authorizationEndpoint: 'https://issuer.example/authorize',
        tokenEndpoint: 'https://issuer.example/token',
        clientId: 'client-1',
        redirectUri: 'https://app.example/callback',
      },
      secret: '0123456789abcdef0123456789abcdef',
      fetch: async (_url, init) => {
        t.equal(init?.method, 'POST');
        const body = new URLSearchParams(String(init?.body));
        t.equal(body.get('grant_type'), 'authorization_code');
        t.equal(body.get('code'), 'code-1');
        t.equal(
          body.get('code_verifier'),
          'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~',
        );
        return Response.json({ access_token: 'access-1', token_type: 'Bearer' });
      },
      onSuccess: (result) => Response.json({ accessToken: result.tokens.access_token }),
    });
    const callbackResponse = await callback(
      new Request('https://app.example/callback?code=code-1&state=state-1', {
        headers: { cookie: cookie!.split(';')[0]! },
      }),
    );
    t.deepEqual(await callbackResponse.json(), { accessToken: 'access-1' });
    t.ok(
      callbackResponse.headers
        .getSetCookie()
        .some((value) => value.startsWith('fino_oauth=') && value.includes('Max-Age=0')),
      'transaction cookie is cleared',
    );
  });

  it('preserves issuer path segments in discovery and rejects issuer mismatch', async (t) => {
    const requested: string[] = [];
    const mockFetch = (async (input: string | URL) => {
      const href = typeof input === 'string' ? input : input.href;
      requested.push(href);
      return Response.json({
        issuer: 'https://idp.example/tenants/a',
        authorization_endpoint: 'https://idp.example/tenants/a/authorize',
        token_endpoint: 'https://idp.example/tenants/a/token',
      });
    }) as unknown as typeof fetch;

    const oauthMeta = await discoverOAuthMetadata('https://idp.example/tenants/a', {
      fetch: mockFetch,
    });
    t.equal(
      requested[0],
      'https://idp.example/.well-known/oauth-authorization-server/tenants/a',
      'RFC 8414 inserts well-known between host and issuer path',
    );
    t.equal(oauthMeta.issuer, 'https://idp.example/tenants/a');

    const oidcMeta = await discoverOpenIdProvider('https://idp.example/tenants/a', {
      fetch: mockFetch,
    });
    t.equal(
      requested[1],
      'https://idp.example/tenants/a/.well-known/openid-configuration',
      'OIDC Discovery appends well-known after issuer path',
    );
    t.equal(oidcMeta.issuer, 'https://idp.example/tenants/a');

    const mismatchedFetch = (async () =>
      Response.json({ issuer: 'https://evil.example' })) as unknown as typeof fetch;
    await t.rejects(
      () => discoverOAuthMetadata('https://idp.example/tenants/a', { fetch: mismatchedFetch }),
      /issuer mismatch/i,
      'OAuth discovery rejects mismatched metadata.issuer',
    );
    await t.rejects(
      () => discoverOpenIdProvider('https://idp.example/tenants/a', { fetch: mismatchedFetch }),
      /issuer mismatch/i,
      'OIDC discovery rejects mismatched metadata.issuer',
    );
  });

  it('validates id_token nonce in oauthCallback and defaults Secure cookie for HTTPS', async (t) => {
    const secret = '0123456789abcdef0123456789abcdef';
    const provider = {
      authorizationEndpoint: 'https://issuer.example/authorize',
      tokenEndpoint: 'https://issuer.example/token',
      clientId: 'client-1',
      redirectUri: 'https://app.example/callback',
    };
    const login = oauthLogin({
      provider,
      secret,
      state: 'state-1',
      nonce: 'expected-nonce',
      codeVerifier: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~',
    });
    const httpsRes = await login(new Request('https://app.example/login'));
    const httpsCookie = httpsRes.headers
      .getSetCookie()
      .find((value) => value.startsWith('fino_oauth='))!;
    t.ok(httpsCookie.includes('; Secure'), 'HTTPS login sets Secure on transaction cookie');

    const httpLogin = oauthLogin({
      provider: { ...provider, redirectUri: 'http://localhost:3000/callback' },
      secret,
      state: 'state-1',
      nonce: 'expected-nonce',
      codeVerifier: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~',
    });
    const httpRes = await httpLogin(new Request('http://localhost:3000/login'));
    const httpCookie = httpRes.headers
      .getSetCookie()
      .find((value) => value.startsWith('fino_oauth='))!;
    t.equal(httpCookie.includes('; Secure'), false, 'plain HTTP login omits Secure by default');

    const key = await generateJwk({ kty: 'oct', alg: 'HS256', kid: 'id-1' });
    const goodIdToken = await jwtSign({ sub: 'u1', nonce: 'expected-nonce' }, key, {
      algorithm: 'HS256',
      header: { kid: 'id-1' },
    });
    const badNonceIdToken = await jwtSign({ sub: 'u1', nonce: 'wrong-nonce' }, key, {
      algorithm: 'HS256',
      header: { kid: 'id-1' },
    });
    const missingNonceIdToken = await jwtSign({ sub: 'u1' }, key, {
      algorithm: 'HS256',
      header: { kid: 'id-1' },
    });

    const cookiePair = httpsCookie.split(';')[0]!;
    for (const [label, idToken] of [
      ['mismatched nonce', badNonceIdToken],
      ['missing nonce', missingNonceIdToken],
    ] as const) {
      let calledOnSuccess = false;
      const cb = oauthCallback({
        provider,
        secret,
        fetch: async () => Response.json({ access_token: 'a1', id_token: idToken }),
        onSuccess: () => {
          calledOnSuccess = true;
          return new Response('ok');
        },
      });
      const res = await cb(
        new Request('https://app.example/callback?code=c1&state=state-1', {
          headers: { cookie: cookiePair },
        }),
      );
      t.equal(res.status, 400, `oauthCallback rejects id_token with ${label}`);
      t.equal(calledOnSuccess, false, `onSuccess not called for ${label}`);
    }

    const okCb = oauthCallback({
      provider,
      secret,
      fetch: async () => Response.json({ access_token: 'a1', id_token: goodIdToken }),
      onSuccess: () => new Response('ok'),
    });
    const okRes = await okCb(
      new Request('https://app.example/callback?code=c1&state=state-1', {
        headers: { cookie: cookiePair },
      }),
    );
    t.equal(okRes.status, 200, 'oauthCallback accepts id_token with matching nonce');

    const badStateRes = await okCb(
      new Request('https://app.example/callback?code=c1&state=state-2', {
        headers: { cookie: cookiePair },
      }),
    );
    t.equal(badStateRes.status, 400, 'oauthCallback rejects mismatched state');

    const verifiedId = await verifyIdToken(goodIdToken, key, { nonce: 'expected-nonce' });
    t.equal(verifiedId.payload.sub, 'u1');
    await t.rejects(
      () => verifyIdToken(badNonceIdToken, key, { nonce: 'expected-nonce' }),
      /nonce mismatch/i,
      'verifyIdToken rejects mismatched nonce when expected nonce is supplied',
    );
  });

  it('verifies bearer JWTs', async (t) => {
    const key = await generateJwk({ kty: 'oct', alg: 'HS256', kid: 'k1' });
    const token = await jwtSign({ sub: 'user-1', aud: 'api', iss: 'https://issuer.example' }, key, {
      algorithm: 'HS256',
      header: { kid: 'k1' },
      expiresIn: 60,
    });
    const result = await verifyBearerJwt(`Bearer ${token}`, key, {
      issuer: 'https://issuer.example',
      audience: 'api',
    });
    t.equal(result.payload.sub, 'user-1');
    await t.rejects(() => verifyBearerJwt('Basic nope', key), /Bearer/);
    const tabbed = await verifyBearerJwt(`BEARER\t\t${token}`, key, { audience: 'api' });
    t.equal(tabbed.payload.sub, 'user-1', 'scheme is case-insensitive with any blank run');
    await t.rejects(() => verifyBearerJwt(`Bearer ${token} ${token}`, key), /Bearer/);
  });
});

describe('remoteJwks()', () => {
  const set = (kid: string) => ({ keys: [{ kty: 'oct', kid, k: 'AAAA' }] });
  function source(responses: Array<() => Response | Promise<Response>>) {
    const calls: Array<{ url: string; signal: AbortSignal | undefined }> = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, signal: init?.signal ?? undefined });
      const next = responses.shift();
      if (next === undefined) throw new Error('unexpected fetch');
      return await next();
    }) as unknown as typeof fetch;
    return { calls, fetchImpl };
  }

  it('shares one request between concurrent loads and caches until maxAge', async (t) => {
    let clock = 1_000;
    const { calls, fetchImpl } = source([
      () => Response.json(set('a')),
      () => Response.json(set('b')),
    ]);
    const jwks = remoteJwks('https://id.example/jwks', {
      fetch: fetchImpl,
      cacheMaxAgeMs: 100,
      now: () => clock,
    });
    t.equal(jwks.url, 'https://id.example/jwks');
    const [first, second] = await Promise.all([jwks.keys(), jwks.keys()]);
    t.equal(calls.length, 1, 'single flight');
    t.equal(first, second);
    clock += 99;
    t.equal((await jwks.keys()).keys[0]!.kid, 'a', 'fresh within maxAge');
    clock += 1;
    t.equal((await jwks.keys()).keys[0]!.kid, 'b', 'refetched once stale');
    t.equal(calls.length, 2);
  });

  it('rate-limits forced refreshes with the cooldown', async (t) => {
    let clock = 0;
    const { calls, fetchImpl } = source([
      () => Response.json(set('a')),
      () => Response.json(set('b')),
    ]);
    const jwks = remoteJwks('https://id.example/jwks', {
      fetch: fetchImpl,
      cooldownMs: 50,
      now: () => clock,
    });
    await jwks.keys();
    clock = 49;
    t.equal((await jwks.keys({ refresh: true })).keys[0]!.kid, 'a', 'within cooldown');
    t.equal(calls.length, 1);
    clock = 50;
    t.equal((await jwks.keys({ refresh: true })).keys[0]!.kid, 'b');
  });

  it('serves stale keys when a refresh fails and rejects when it has none', async (t) => {
    let clock = 0;
    const { fetchImpl } = source([
      () => new Response('down', { status: 503 }),
      () => Response.json(set('a')),
      () => Response.json({ nope: true }),
    ]);
    const jwks = remoteJwks('https://id.example/jwks', {
      fetch: fetchImpl,
      cacheMaxAgeMs: 10,
      now: () => clock,
    });
    await t.rejects(() => jwks.keys(), /HTTP 503/);
    t.equal((await jwks.keys()).keys[0]!.kid, 'a', 'the next call retries');
    clock = 10;
    t.equal((await jwks.keys()).keys[0]!.kid, 'a', 'malformed refresh keeps the stale set');
  });

  it('starts the cooldown when refetching an expired set fails', async (t) => {
    let clock = 0;
    const { calls, fetchImpl } = source([
      () => Response.json(set('a')),
      () => new Response('down', { status: 503 }),
      () => Response.json(set('b')),
    ]);
    const jwks = remoteJwks('https://id.example/jwks', {
      fetch: fetchImpl,
      cacheMaxAgeMs: 10,
      cooldownMs: 50,
      now: () => clock,
    });
    await jwks.keys();
    clock = 20;
    t.equal((await jwks.keys()).keys[0]!.kid, 'a', 'the failed refetch serves the stale set');
    t.equal(calls.length, 2);
    clock = 69;
    t.equal((await jwks.keys()).keys[0]!.kid, 'a', 'no refetch during the cooldown');
    t.equal(calls.length, 2, 'requests do not each wait on the failing endpoint');
    clock = 70;
    t.equal((await jwks.keys()).keys[0]!.kid, 'b', 'retried once the cooldown passes');
  });

  it('rejects a payload without a keys array', async (t) => {
    const { fetchImpl } = source([() => Response.json({ keys: 'x' })]);
    const jwks = remoteJwks('https://id.example/jwks', { fetch: fetchImpl });
    await t.rejects(() => jwks.keys(), /no keys array/);
  });

  it('aborts a request that exceeds timeoutMs', async (t) => {
    const { calls, fetchImpl } = source([
      () =>
        new Promise<Response>((_resolve, reject) => {
          const signal = calls[0]!.signal!;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    ]);
    const jwks = remoteJwks('https://id.example/jwks', { fetch: fetchImpl, timeoutMs: 20 });
    await t.rejects(
      () => jwks.keys(),
      (error: unknown) => (error as Error).name === 'TimeoutError',
    );
    t.ok(calls[0]!.signal!.aborted, 'the in-flight request was aborted');
  });

  it('returns Jwks instances and supports per-caller abort signals without starting failure cooldown', async (t) => {
    let clock = 0;
    let release!: (res: Response) => void;
    const { calls, fetchImpl } = source([
      () =>
        new Promise<Response>((resolve, reject) => {
          release = resolve;
          const signal = calls[0]!.signal!;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      () =>
        new Promise<Response>((resolve, reject) => {
          release = resolve;
          const signal = calls[1]!.signal!;
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    ]);
    const jwks = remoteJwks('https://id.example/jwks', {
      fetch: fetchImpl,
      cooldownMs: 50,
      now: () => clock,
    });
    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = jwks.keys({ signal: c1.signal });
    const p2 = jwks.keys({ signal: c2.signal });
    c1.abort(new Error('caller 1 cancelled'));
    await t.rejects(() => p1, /caller 1 cancelled/);
    t.equal(calls[0]!.signal!.aborted, false, 'remaining waiter keeps fetch alive');
    c2.abort(new Error('caller 2 cancelled'));
    await t.rejects(() => p2, /caller 2 cancelled/);
    t.equal(calls[0]!.signal!.aborted, true, 'all waiters aborting cancels underlying fetch');

    // Immediate retry succeeds without hitting failure cooldown.
    const c3 = new AbortController();
    const p3 = jwks.keys({ signal: c3.signal });
    release(Response.json(set('fresh')));
    const loaded = await p3;
    t.ok(loaded instanceof Jwks, 'remoteJwks resolves a Jwks instance');
    t.equal(loaded.select({ kid: 'fresh' })?.kid, 'fresh', 'Jwks.select works on loaded set');
    t.equal(calls.length, 2);
  });
});
