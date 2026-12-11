/**
 * fino:security/oauth - OAuth/OIDC client helpers for application middleware.
 *
 * Useful references:
 * - OAuth 2.1 draft: https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1
 * - PKCE: https://www.rfc-editor.org/rfc/rfc7636
 * - Authorization server metadata: https://www.rfc-editor.org/rfc/rfc8414
 * - OpenID Connect Core: https://openid.net/specs/openid-connect-core-1_0.html
 *
 * This module implements the application-client side of OAuth: PKCE material,
 * authorization URLs, code exchange, refresh, sealed-cookie login state, and
 * JWT bearer validation. It is not an identity provider and intentionally does
 * not implement opaque-token introspection, DPoP, mTLS, device code, or dynamic
 * client registration.
 *
 * ```ts no_run
 * import { oauthLogin, oauthCallback } from 'fino:security/oauth';
 *
 * const provider = {
 *   authorizationEndpoint: 'https://issuer.example/authorize',
 *   tokenEndpoint: 'https://issuer.example/token',
 *   clientId: 'client',
 *   redirectUri: 'https://app.example/callback',
 * };
 * ```
 */
import {
  sealCookie,
  unsealCookie,
  serializeCookie,
  parseCookieHeader,
  type BufferLike,
  type CookieOptions,
} from './cookie.ts';
import { randomBase64Url } from './random.ts';
import { jwtVerify, type JwtKeyInput, type JwtResult, type JwtVerifyOptions } from './jwt.ts';
import { Jwks, type JsonWebKeySet } from './jwk.ts';
import { timeoutError, withDeadline } from '../internal/abort.ts';
import { SharedFlights } from '../internal/shared-flight.ts';
import {
  parseBase64urlJson,
  sha256Base64url,
  timingSafeEqualString,
} from '../internal/security/encoding.ts';

/**
 * Static client configuration for one OAuth or OpenID Connect provider.
 */
export interface OAuthProvider {
  /** Authorization endpoint used to start the browser redirect flow. */
  authorizationEndpoint: string;
  /** Token endpoint used for authorization-code and refresh-token grants. */
  tokenEndpoint: string;
  /** Client identifier registered with the provider. */
  clientId: string;
  /** Optional confidential-client secret. Public PKCE clients omit this. */
  clientSecret?: string;
  /** Redirect URI registered with the provider and sent during code exchange. */
  redirectUri: string;
}

/** Provider metadata returned by OAuth/OIDC discovery endpoints. */
export type OAuthMetadata = Record<string, unknown> & {
  /** Authorization endpoint advertised by the provider. */
  authorization_endpoint?: string;
  /** Token endpoint advertised by the provider. */
  token_endpoint?: string;
  /** JWKS endpoint for OIDC and JWT validation. */
  jwks_uri?: string;
  /** Issuer identifier for OIDC token validation. */
  issuer?: string;
};

/**
 * Options for OAuth/OIDC discovery requests.
 */
export interface OAuthDiscoveryOptions {
  /** Fetch implementation used to load provider metadata. */
  fetch?: typeof fetch;
}

function buildDiscoveryUrl(
  issuer: string | URL,
  wellKnown: 'oauth-authorization-server' | 'openid-configuration',
): URL {
  const parsed = new URL(typeof issuer === 'string' ? issuer : issuer.href);
  if (parsed.search || parsed.hash) {
    throw new Error('OAuth issuer URL must not contain query or fragment components');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  const discoveryPath =
    wellKnown === 'oauth-authorization-server'
      ? cleanPath
        ? `/.well-known/oauth-authorization-server${cleanPath}`
        : '/.well-known/oauth-authorization-server'
      : cleanPath
        ? `${cleanPath}/.well-known/openid-configuration`
        : '/.well-known/openid-configuration';
  return new URL(discoveryPath, parsed.origin);
}

function assertDiscoveryIssuer(issuer: string | URL, metadata: unknown): OAuthMetadata {
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new Error('OAuth discovery metadata must be a JSON object');
  }
  const record = metadata as OAuthMetadata;
  const expected = typeof issuer === 'string' ? issuer : issuer.href;
  const matched =
    typeof record.issuer === 'string' &&
    (typeof issuer === 'string'
      ? record.issuer === issuer
      : issuer.pathname === '/'
        ? record.issuer === issuer.origin || record.issuer === issuer.href
        : record.issuer === issuer.href);
  if (!matched) {
    throw new Error(`OAuth discovery issuer mismatch: expected ${expected}`);
  }
  return record;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Fetch RFC 8414 OAuth authorization-server metadata for an issuer URL.
 *
 * Preserves issuer path segments per RFC 8414 §3 by inserting
 * `/.well-known/oauth-authorization-server` between the host and any issuer
 * path, and asserts that `metadata.issuer` matches the requested issuer
 * (RFC 8414 §3.3). Non-success HTTP responses reject with an error that
 * includes the response status code.
 */
export async function discoverOAuthMetadata(
  issuer: string | URL,
  options: OAuthDiscoveryOptions = {},
): Promise<OAuthMetadata> {
  const url = buildDiscoveryUrl(issuer, 'oauth-authorization-server');
  const res = await (options.fetch ?? fetch)(url);
  if (!res.ok) throw new Error(`OAuth metadata discovery failed with HTTP ${res.status}`);
  return assertDiscoveryIssuer(issuer, await res.json());
}

/**
 * Fetch OpenID Provider metadata for an issuer URL.
 *
 * Preserves issuer path segments per OpenID Connect Discovery 1.0 §4.1 by
 * appending `/.well-known/openid-configuration` to the issuer path, and
 * asserts that `metadata.issuer` matches the requested issuer (§4.3). The
 * returned object is intentionally loose because providers commonly include
 * extension metadata alongside the standard OIDC fields.
 */
export async function discoverOpenIdProvider(
  issuer: string | URL,
  options: OAuthDiscoveryOptions = {},
): Promise<OAuthMetadata> {
  const url = buildDiscoveryUrl(issuer, 'openid-configuration');
  const res = await (options.fetch ?? fetch)(url);
  if (!res.ok) throw new Error(`OIDC discovery failed with HTTP ${res.status}`);
  return assertDiscoveryIssuer(issuer, await res.json());
}

/**
 * PKCE verifier and challenge pair for an authorization-code flow.
 */
export interface PkceMaterial {
  /** High-entropy verifier retained server-side until the callback. */
  verifier: string;
  /** Base64url SHA-256 challenge sent to the authorization endpoint. */
  challenge: string;
  /** PKCE challenge method. Fino currently emits only `S256`. */
  method: 'S256';
}

/**
 * Options for `createPkce()`.
 */
export interface PkceOptions {
  /** Optional verifier to validate and derive instead of generating one. */
  verifier?: string;
}

/**
 * Create RFC 7636 S256 PKCE verifier and challenge material.
 *
 * Generated verifiers use 32 random bytes encoded as base64url. Supplied
 * verifiers must satisfy the RFC 7636 character set and 43-128 character
 * length constraints.
 */
export async function createPkce(options: PkceOptions = {}): Promise<PkceMaterial> {
  const verifier = options.verifier ?? randomBase64Url(32);
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw new Error('Invalid PKCE verifier');
  return { verifier, challenge: sha256Base64url(verifier), method: 'S256' };
}

/**
 * Inputs used to build an authorization-code redirect URL.
 */
export interface AuthorizationUrlOptions {
  /** Provider authorization endpoint. */
  authorizationEndpoint: string;
  /** Client identifier registered with the provider. */
  clientId: string;
  /** Redirect URI that will receive the callback. */
  redirectUri: string;
  /** Optional scopes, either pre-joined or supplied as individual tokens. */
  scope?: string | readonly string[];
  /** CSRF token that must match on callback. */
  state: string;
  /** Optional OIDC nonce to bind an ID token to this login attempt. */
  nonce?: string;
  /** PKCE S256 challenge derived from the retained verifier. */
  codeChallenge: string;
}

/**
 * Build an OAuth authorization-code redirect URL with PKCE parameters.
 *
 * The returned URL includes `response_type=code`, the provided `state`, and an
 * `S256` PKCE challenge. The function only constructs the URL; callers remain
 * responsible for storing the verifier until callback handling.
 */
export function authorizationUrl(options: AuthorizationUrlOptions): URL {
  const url = new URL(options.authorizationEndpoint);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', options.clientId);
  url.searchParams.set('redirect_uri', options.redirectUri);
  if (options.scope !== undefined)
    url.searchParams.set(
      'scope',
      Array.isArray(options.scope) ? options.scope.join(' ') : options.scope,
    );
  url.searchParams.set('state', options.state);
  if (options.nonce !== undefined) url.searchParams.set('nonce', options.nonce);
  url.searchParams.set('code_challenge', options.codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url;
}

/**
 * Options for exchanging an authorization code.
 */
export interface ExchangeAuthorizationCodeOptions {
  /** Provider configuration that supplies the token endpoint and client id. */
  provider: OAuthProvider;
  /** Authorization code received from the callback request. */
  code: string;
  /** PKCE verifier originally paired with the authorization redirect. */
  codeVerifier: string;
  /** Fetch implementation used to call the provider token endpoint. */
  fetch?: typeof fetch;
}

/**
 * Exchange an authorization code for provider tokens.
 *
 * The request uses the `authorization_code` grant and
 * `application/x-www-form-urlencoded` body encoding. Confidential clients send
 * `client_secret` when `provider.clientSecret` is present.
 */
export async function exchangeAuthorizationCode(
  options: ExchangeAuthorizationCodeOptions,
): Promise<Record<string, unknown>> {
  const body = new URLSearchParams();
  body.set('grant_type', 'authorization_code');
  body.set('code', options.code);
  body.set('redirect_uri', options.provider.redirectUri);
  body.set('client_id', options.provider.clientId);
  body.set('code_verifier', options.codeVerifier);
  if (options.provider.clientSecret !== undefined)
    body.set('client_secret', options.provider.clientSecret);
  const res = await (options.fetch ?? fetch)(options.provider.tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) throw new Error(`OAuth token exchange failed with HTTP ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

/**
 * Options for refreshing a provider access token.
 */
export interface RefreshAccessTokenOptions {
  /** Provider configuration that supplies the token endpoint and client id. */
  provider: OAuthProvider;
  /** Refresh token previously issued by the provider. */
  refreshToken: string;
  /** Fetch implementation used to call the provider token endpoint. */
  fetch?: typeof fetch;
}

/**
 * Refresh an access token with a refresh token.
 *
 * The request uses the `refresh_token` grant and returns the provider's token
 * response as a plain record so provider-specific fields are preserved.
 */
export async function refreshAccessToken(
  options: RefreshAccessTokenOptions,
): Promise<Record<string, unknown>> {
  const body = new URLSearchParams();
  body.set('grant_type', 'refresh_token');
  body.set('refresh_token', options.refreshToken);
  body.set('client_id', options.provider.clientId);
  if (options.provider.clientSecret !== undefined)
    body.set('client_secret', options.provider.clientSecret);
  const res = await (options.fetch ?? fetch)(options.provider.tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) throw new Error(`OAuth token refresh failed with HTTP ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

function setCookie(headers: Headers, value: string): void {
  (
    headers as Headers & { _appendTrusted?: (name: string, value: string) => void }
  )._appendTrusted?.('set-cookie', value) ?? headers.append('set-cookie', value);
}

/**
 * Options for `oauthLogin()`.
 */
export interface OAuthLoginOptions {
  /** Provider configuration for redirect URL construction. */
  provider: OAuthProvider;
  /** Cookie sealing secret used to protect state, nonce, and verifier data. */
  secret: BufferLike;
  /** Optional scopes requested from the provider. */
  scope?: string | readonly string[];
  /** Transaction cookie name. Defaults to `fino_oauth`. */
  cookie?: string;
  /** Additional attributes for the transaction cookie. */
  cookieOptions?: CookieOptions;
  /** Optional fixed state value, mostly useful for tests. */
  state?: string;
  /** Optional fixed OIDC nonce, mostly useful for tests. */
  nonce?: string;
  /** Optional fixed PKCE verifier, mostly useful for tests. */
  codeVerifier?: string;
  /** Transaction lifetime in seconds. Defaults to 600. */
  maxAgeSeconds?: number;
}

/**
 * Create a login handler that redirects to the provider authorization URL.
 *
 * The handler stores OAuth transaction state in a sealed HTTP-only cookie and
 * returns a `302` response with a `Location` header pointing at the provider.
 */
export function oauthLogin(options: OAuthLoginOptions) {
  const cookie = options.cookie ?? 'fino_oauth';
  return async function handleOAuthLogin(req: Request): Promise<Response> {
    const pkce = await createPkce({ verifier: options.codeVerifier });
    const state = options.state ?? randomBase64Url(24);
    const nonce = options.nonce ?? randomBase64Url(24);
    const maxAge = options.maxAgeSeconds ?? 600;
    const url = authorizationUrl({
      authorizationEndpoint: options.provider.authorizationEndpoint,
      clientId: options.provider.clientId,
      redirectUri: options.provider.redirectUri,
      scope: options.scope,
      state,
      nonce,
      codeChallenge: pkce.challenge,
    });
    const sealed = sealCookie(
      JSON.stringify({
        state,
        nonce,
        codeVerifier: pkce.verifier,
        exp: Math.floor(Date.now() / 1000) + maxAge,
      }),
      options.secret,
    );
    const res = new Response(null, { status: 302, headers: { location: url.toString() } });
    const defaultSecure = isHttpsUrl(req.url) || isHttpsUrl(options.provider.redirectUri);
    setCookie(
      res.headers,
      serializeCookie(cookie, sealed, {
        path: '/',
        httpOnly: true,
        secure: defaultSecure,
        sameSite: 'Lax',
        maxAge,
        ...options.cookieOptions,
      }),
    );
    return res;
  };
}

/**
 * Result passed to an OAuth callback success hook.
 */
export interface OAuthCallbackResult {
  /** Token response returned by the provider. */
  tokens: Record<string, unknown>;
  /** Unsealed transaction state saved by `oauthLogin()`. */
  transaction: Record<string, unknown>;
}

/**
 * Options for `oauthCallback()`.
 */
export interface OAuthCallbackOptions {
  /** Provider configuration for token exchange. */
  provider: OAuthProvider;
  /** Cookie sealing secret used to unseal transaction data. */
  secret: BufferLike;
  /** Transaction cookie name. Defaults to `fino_oauth`. */
  cookie?: string;
  /** Additional attributes used when clearing the transaction cookie. */
  cookieOptions?: CookieOptions;
  /** Fetch implementation used to call the provider token endpoint. */
  fetch?: typeof fetch;
  /** Optional hook that builds the final response after token exchange. */
  onSuccess?: (result: OAuthCallbackResult) => Response | Promise<Response>;
}

/**
 * Create a callback handler that validates sealed state and exchanges code.
 *
 * The returned handler rejects missing parameters, state mismatches, expired
 * transactions, and malformed transaction cookies with `400` responses. On
 * success it clears the transaction cookie and returns either `onSuccess()`
 * or a JSON response containing the provider tokens.
 */
export function oauthCallback(options: OAuthCallbackOptions) {
  const cookie = options.cookie ?? 'fino_oauth';
  return async function handleOAuthCallback(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    if (code === null || state === null)
      return new Response('Missing OAuth callback parameters', { status: 400 });
    const unsafeCookie =
      (req as Request & { _getUnsafeHeader?: (name: string) => string | null })._getUnsafeHeader?.(
        'cookie',
      ) ?? null;
    const cookies = parseCookieHeader(req.headers.get('cookie') ?? unsafeCookie ?? '');
    const raw = cookies[cookie];
    const unsealed = raw === undefined ? null : unsealCookie(raw, options.secret);
    if (unsealed === null) return new Response('Missing OAuth transaction', { status: 400 });
    const transaction = JSON.parse(unsealed) as Record<string, unknown>;
    if (typeof transaction.state !== 'string' || !timingSafeEqualString(transaction.state, state)) {
      return new Response('Invalid OAuth state', { status: 400 });
    }
    if (typeof transaction.exp === 'number' && Math.floor(Date.now() / 1000) > transaction.exp)
      return new Response('Expired OAuth transaction', { status: 400 });
    if (typeof transaction.codeVerifier !== 'string')
      return new Response('Invalid OAuth transaction', { status: 400 });
    const tokens = await exchangeAuthorizationCode({
      provider: options.provider,
      code,
      codeVerifier: transaction.codeVerifier,
      fetch: options.fetch,
    });
    if (tokens.id_token !== undefined) {
      if (typeof tokens.id_token !== 'string' || typeof transaction.nonce !== 'string') {
        return new Response('Invalid OIDC nonce', { status: 400 });
      }
      const idTokenParts = tokens.id_token.split('.');
      if (idTokenParts.length !== 3) {
        return new Response('Invalid OIDC id_token', { status: 400 });
      }
      let idTokenPayload: Record<string, unknown>;
      try {
        idTokenPayload = parseBase64urlJson(idTokenParts[1]!);
      } catch {
        return new Response('Invalid OIDC id_token', { status: 400 });
      }
      if (
        typeof idTokenPayload.nonce !== 'string' ||
        !timingSafeEqualString(idTokenPayload.nonce, transaction.nonce)
      ) {
        return new Response('Invalid OIDC nonce', { status: 400 });
      }
    }
    const res = await (options.onSuccess?.({ tokens, transaction }) ?? Response.json({ tokens }));
    const defaultSecure = isHttpsUrl(req.url) || isHttpsUrl(options.provider.redirectUri);
    setCookie(
      res.headers,
      serializeCookie(cookie, '', {
        path: '/',
        httpOnly: true,
        secure: defaultSecure,
        sameSite: 'Lax',
        ...options.cookieOptions,
        maxAge: 0,
        expires: new Date(0),
      }),
    );
    return res;
  };
}

/** Options for `verifyIdToken()`. */
export interface VerifyIdTokenOptions extends JwtVerifyOptions {
  /** Expected OIDC `nonce` claim bound to the login transaction. */
  nonce?: string;
}

/**
 * Verify an OIDC ID token using the existing JWT/JWKS verifier.
 *
 * The helper defaults `typ` to `JWT`/`jwt`, optionally validates the `nonce`
 * claim using constant-time comparison, and forwards remaining options to
 * `jwtVerify()`, including issuer, audience, algorithm, and clock settings.
 */
export async function verifyIdToken(
  token: string,
  keys: JwtKeyInput,
  options: VerifyIdTokenOptions = {},
) {
  const { nonce, ...jwtOptions } = options;
  const result = await jwtVerify(token, keys, { typ: ['JWT', 'jwt'], ...jwtOptions });
  if (nonce !== undefined) {
    if (
      typeof result.payload.nonce !== 'string' ||
      !timingSafeEqualString(result.payload.nonce, nonce)
    ) {
      throw new Error('OIDC nonce mismatch');
    }
  }
  return result;
}

/** Options for `remoteJwks()`. */
export interface RemoteJwksOptions {
  /** Fetch implementation used to load the key set. */
  fetch?: typeof fetch;
  /** How long a fetched key set is reused before it is refetched (default 10 minutes). */
  cacheMaxAgeMs?: number;
  /**
   * Minimum gap between refetches forced by an unknown `kid` (default 30
   * seconds), so tokens naming keys that do not exist cannot hammer the
   * provider.
   */
  cooldownMs?: number;
  /** Deadline for each key-set request, including reading its body (default 5 seconds). */
  timeoutMs?: number;
  /** Clock in milliseconds; inject one to drive cache expiry deterministically. */
  now?: () => number;
}

/** A remote JSON Web Key Set, fetched on demand and cached. */
export interface RemoteJwks {
  /** The key-set URL. */
  readonly url: string;
  /**
   * Resolve the current key set as a `Jwks` instance. A fresh cached set is
   * returned without I/O; `refresh: true` refetches unless the last fetch is
   * within the cooldown. Pass `signal` to cancel this caller's wait without
   * aborting other concurrent waiters. When a refetch fails and a set was
   * fetched before, the stale set is returned rather than failing every
   * request during a provider outage.
   */
  keys(options?: { refresh?: boolean; signal?: AbortSignal }): Promise<Jwks>;
}

/**
 * Load signing keys from a provider's `jwks_uri`, with caching and rotation.
 *
 * Concurrent loads share one request via `SharedFlights`. Pass the result to
 * `bearerAuth()`, which refreshes it once (subject to `cooldownMs`) when a
 * token names a key the cached set does not contain, so key rotation needs no
 * restart.
 *
 * ```ts no_run
 * import { bearerAuth, remoteJwks } from 'fino:security/oauth';
 *
 * const jwks = remoteJwks('https://id.example/.well-known/jwks.json');
 * app.layer(bearerAuth(jwks, { issuer: 'https://id.example', audience: 'api' }));
 * ```
 */
export function remoteJwks(url: string | URL, options: RemoteJwksOptions = {}): RemoteJwks {
  const href = new URL(url).href;
  const fetchImpl = options.fetch ?? fetch;
  const cacheMaxAgeMs = options.cacheMaxAgeMs ?? 10 * 60_000;
  const cooldownMs = options.cooldownMs ?? 30_000;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const now = options.now ?? Date.now;
  let cached: { set: Jwks; fetchedAt: number } | null = null;
  let lastAttempt = Number.NEGATIVE_INFINITY;
  // When the last fetch failed; a stale set is served without refetching
  // until the cooldown passes, so an outage does not stall every request.
  let failedAt = Number.NEGATIVE_INFINITY;
  const flights = new SharedFlights<Jwks>();
  const load = (callerSignal?: AbortSignal): Promise<Jwks> =>
    flights.run(
      href,
      async (flightSignal) => {
        lastAttempt = now();
        try {
          const set = await withDeadline(
            async (signal) => {
              const res = await fetchImpl(href, {
                signal,
                headers: { accept: 'application/jwk-set+json, application/json' },
              });
              if (!res.ok) throw new Error(`JWKS fetch failed with HTTP ${res.status}`);
              const body = (await res.json()) as { keys?: unknown };
              if (body === null || typeof body !== 'object' || !Array.isArray(body.keys)) {
                throw new Error('JWKS response has no keys array');
              }
              return Jwks.from(body as JsonWebKeySet);
            },
            {
              signal: flightSignal,
              timeoutMs,
              timeoutReason: timeoutError(`JWKS request to ${href} timed out`),
            },
          );
          cached = { set, fetchedAt: now() };
          failedAt = Number.NEGATIVE_INFINITY;
          return set;
        } catch (error) {
          if (!flightSignal.aborted) failedAt = now();
          throw error;
        }
      },
      callerSignal,
    );
  return {
    url: href,
    async keys(request = {}) {
      if (request.signal?.aborted) throw request.signal.reason;
      const at = now();
      if (cached !== null) {
        if (!request.refresh && at - cached.fetchedAt < cacheMaxAgeMs) return cached.set;
        if (request.refresh && at - lastAttempt < cooldownMs) return cached.set;
        if (at - failedAt < cooldownMs) return cached.set;
      }
      try {
        return await load(request.signal);
      } catch (error) {
        if (request.signal?.aborted) throw error;
        if (cached !== null) return cached.set;
        throw error;
      }
    },
  };
}

function isRemoteJwks(keys: JwtKeyInput | RemoteJwks): keys is RemoteJwks {
  return typeof (keys as { keys?: unknown }).keys === 'function';
}

/** Verify against static keys, or a remote set refreshed once for an unknown `kid`. */
async function verifyWithKeys(
  token: string,
  keys: JwtKeyInput | RemoteJwks,
  options: JwtVerifyOptions,
): Promise<JwtResult> {
  if (!isRemoteJwks(keys)) return await jwtVerify(token, keys, options);
  try {
    return await jwtVerify(token, await keys.keys(), options);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'No matching JWK found') throw error;
    return await jwtVerify(token, await keys.keys({ refresh: true }), options);
  }
}

/**
 * Extract the token from an `Authorization` value using the `Bearer` scheme.
 *
 * The scheme is matched case-insensitively (RFC 9110 §11.1) and may be
 * followed by any run of spaces or tabs; the credential must be a single
 * RFC 6750 `b64token`. Anything else yields `null`.
 */
function bearerToken(header: string | null): string | null {
  if (header === null) return null;
  const match = /^Bearer[ \t]+([A-Za-z0-9\-._~+/]+=*)[ \t]*$/i.exec(header);
  return match === null ? null : match[1]!;
}

/**
 * Verify an HTTP `Authorization: Bearer <jwt>` header.
 *
 * Missing or non-bearer headers reject before JWT verification. The scheme is
 * case-insensitive and may be followed by any spaces or tabs. `keys` may be a
 * static key input or a `remoteJwks()` set. The returned value is the decoded
 * verification result from `jwtVerify()`.
 */
export async function verifyBearerJwt(
  header: string | null,
  keys: JwtKeyInput | RemoteJwks,
  options: JwtVerifyOptions = {},
) {
  const token = bearerToken(header);
  if (token === null) throw new Error('Expected Bearer authorization header');
  return await verifyWithKeys(token, keys, options);
}

/** Options for `bearerAuth()`. */
export interface BearerAuthOptions extends JwtVerifyOptions {
  /**
   * Accept tokens with no `exp` claim. Default `false`: a token that never
   * expires is rejected, since a leaked one would be valid forever.
   */
  allowMissingExpiration?: boolean;
  /**
   * Accept tokens for any audience. Default `false`: `audience` must be set,
   * so a token minted for another service cannot be replayed here.
   */
  allowAnyAudience?: boolean;
  /**
   * Scopes the token must grant, all of them, read from the space-delimited
   * `scope` claim (RFC 8693) or an `scp` array. A valid token missing one
   * gets `403` with `error="insufficient_scope"`.
   */
  scopes?: string[];
}

function grantedScopes(payload: Record<string, unknown>): Set<string> {
  const granted = new Set<string>();
  if (typeof payload.scope === 'string') {
    for (const scope of payload.scope.split(/\s+/)) if (scope) granted.add(scope);
  }
  if (Array.isArray(payload.scp)) {
    for (const scope of payload.scp) if (typeof scope === 'string') granted.add(scope);
  }
  return granted;
}

/**
 * App middleware that validates a JWT bearer token and stores it on `ctx.user`.
 *
 * On success it writes the verified JWT result to `ctx.user` and calls
 * `next()`. Otherwise it answers with the RFC 6750 §3 challenge:
 *
 * - `401` with `WWW-Authenticate: Bearer` when the request carried no bearer
 *   token;
 * - `401` with `Bearer error="invalid_token"` when a token was present but
 *   did not verify;
 * - `403` with `Bearer error="insufficient_scope", scope="..."` when it
 *   verified but lacks a scope listed in `options.scopes`.
 *
 * By default the token must carry `exp`, and `options.audience` is required
 * (creating the layer without one throws). Opt out with
 * `allowMissingExpiration` and `allowAnyAudience`. `keys` may be static or a
 * `remoteJwks()` set.
 *
 * ```ts no_run
 * import { bearerAuth, remoteJwks } from 'fino:security/oauth';
 *
 * const jwks = remoteJwks('https://id.example/.well-known/jwks.json');
 * app
 *   .route('/api')
 *   .layer(bearerAuth(jwks, { issuer: 'https://id.example', audience: 'api', scopes: ['read'] }));
 * ```
 */
export function bearerAuth(keys: JwtKeyInput | RemoteJwks, options: BearerAuthOptions = {}) {
  const { allowMissingExpiration, allowAnyAudience, scopes, ...verify } = options;
  if (verify.audience === undefined && allowAnyAudience !== true) {
    throw new TypeError(
      'bearerAuth requires an audience; pass allowAnyAudience: true to accept any audience',
    );
  }
  const requiredClaims = new Set(verify.requiredClaims ?? []);
  if (allowMissingExpiration !== true) requiredClaims.add('exp');
  const verifyOptions: JwtVerifyOptions = { ...verify, requiredClaims: [...requiredClaims] };
  const required = scopes ?? [];
  for (const scope of required) {
    if (!/^[\x21\x23-\x5B\x5D-\x7E]+$/.test(scope)) throw new TypeError(`Invalid scope: ${scope}`);
  }
  return async function bearerAuthMiddleware(
    // Structural so it fits App contexts and any other { request } carrier.
    ctx: { request: { headers: { get(name: string): string | null } }; user?: unknown },
    next: () => Promise<unknown>,
  ): Promise<any> {
    const token = bearerToken(ctx.request.headers.get('authorization'));
    if (token === null) {
      return new Response('Unauthorized', {
        status: 401,
        headers: { 'www-authenticate': 'Bearer' },
      });
    }
    let result: JwtResult;
    try {
      result = await verifyWithKeys(token, keys, verifyOptions);
    } catch {
      return new Response('Unauthorized', {
        status: 401,
        headers: { 'www-authenticate': 'Bearer error="invalid_token"' },
      });
    }
    if (required.length > 0) {
      const granted = grantedScopes(result.payload as Record<string, unknown>);
      if (!required.every((scope) => granted.has(scope))) {
        return new Response('Forbidden', {
          status: 403,
          headers: {
            'www-authenticate': `Bearer error="insufficient_scope", scope="${required.join(' ')}"`,
          },
        });
      }
    }
    ctx.user = result;
    return await next();
  };
}
