/**
 * Security layers for `fino:net/http/app`: CORS, response security headers,
 * and OAuth login/callback routing, all as composable `LayerMiddleware`.
 *
 * The policy logic lives in `fino:security/*` (`buildCorsHeaders`,
 * `createSecurityHeaders`, `oauthLogin`, `oauthCallback`, `bearerAuth`); this
 * module only adapts it to the App middleware stack so it composes with every
 * other layer:
 *
 * ```ts no_run
 * import { App, bearerAuth, cors, errorHandler, securityHeaders } from 'fino:net/http/app';
 *
 * const app = new App();
 * const site = app.layer(
 *   cors({ allowOrigins: ['https://app.example'], credentials: true }),
 *   securityHeaders(),
 *   errorHandler(),
 * );
 * site.route('/api').layer(bearerAuth(jwks, { audience: 'api' })).get('/me').handle((ctx) => Response.json(ctx.user));
 * ```
 *
 * Install `cors()` with `app.layer(...)` on the app itself and register routes
 * on the branch it returns: a preflight is an `OPTIONS` request, and only
 * layers registered at the root also run for paths whose routes register other
 * methods (layers added under `route(...)` never see the preflight). Put it
 * outside `errorHandler()` so error responses carry CORS headers too.
 *
 * Learn more:
 * - Fetch CORS protocol: https://fetch.spec.whatwg.org/#http-cors-protocol
 * - RFC 6750 bearer token usage: https://www.rfc-editor.org/rfc/rfc6750
 *
 * @internal
 */
import { buildCorsHeaders, type CorsOptions } from '../../security/cors.ts';
import { createSecurityHeaders, type SecurityHeadersOptions } from '../../security/headers.ts';
import {
  oauthCallback,
  oauthLogin,
  type OAuthCallbackOptions,
  type OAuthLoginOptions,
} from '../../security/oauth.ts';
import { Headers, isResponse, Response, type Request } from './index.ts';
import type { HttpContext, LayerMiddleware } from './app.ts';

/** Methods advertised to preflights when `cors()` is given no `methods`. */
const DEFAULT_CORS_METHODS = ['GET', 'HEAD', 'PUT', 'PATCH', 'POST', 'DELETE'];

/**
 * Policy for the `cors()` layer.
 *
 * This is `CorsOptions` from `fino:security/cors` without `origin`, which the
 * layer reads from each request. `methods` defaults to the common REST verbs.
 * When `allowHeaders` is omitted a preflight's requested headers are
 * reflected, which allows any request header; list them explicitly to
 * restrict it.
 */
export type CorsPolicy = Omit<CorsOptions, 'origin'>;

/**
 * Read a request header, including Fetch forbidden request headers such as
 * `Origin` and `Access-Control-Request-*`, which a `Request` built in user
 * code keeps only in its unsafe store (wire-parsed server requests expose them
 * normally).
 */
function requestHeader(request: Request, name: string): string | null {
  return (
    request.headers.get(name) ??
    (
      request as Request & { _getUnsafeHeader?: (name: string) => string | null }
    )._getUnsafeHeader?.(name) ??
    null
  );
}
/** Append `values` to a response's `Vary` field without duplicating names. */
function appendVary(headers: Headers, values: string[]): void {
  const current = headers.get('vary');
  if (current?.trim() === '*') return;
  const names = current === null ? [] : current.split(',').map((name) => name.trim());
  const lower = new Set(names.map((name) => name.toLowerCase()));
  for (const value of values) {
    if (!lower.has(value.toLowerCase())) names.push(value);
  }
  headers.set('vary', names.filter((name) => name.length > 0).join(', '));
}

/**
 * Parse an `Access-Control-Request-Headers` value into header names, or
 * `null` when it contains something that is not a field-name token.
 */
/**
 * Apply `edit` to a response's headers. Responses with immutable headers
 * (from `fetch()`, or `Response.error()`) are copied first, so a proxy route
 * keeps working instead of failing with a TypeError. Responses whose status
 * cannot be copied (a network error's 0, a 101 takeover) pass through.
 */
function withHeaders(response: Response, edit: (headers: Headers) => void): Response {
  try {
    edit(response.headers);
    return response;
  } catch (error) {
    if (!(error instanceof TypeError)) throw error;
  }
  if (response.status < 200 || response.status > 599) return response;
  const copy = new Response(response.body as never, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  edit(copy.headers);
  return copy;
}

/** The request URL, or `null` when it cannot be parsed (no usable Host). */
function requestUrl(request: Request): URL | null {
  try {
    return new URL(request.url);
  } catch {
    return null;
  }
}

function requestedHeaders(value: string | null): string[] | null {
  if (value === null) return [];
  const names = value
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name.length > 0);
  return names.every((name) => /^[!#$%&'*+\-.^_`|~0-9a-z]+$/.test(name)) ? names : null;
}

/**
 * CORS layer implementing the server side of the Fetch CORS protocol.
 *
 * - A **CORS-preflight request** (`OPTIONS` with `Origin` and
 *   `Access-Control-Request-Method`) is answered directly with `204` and is
 *   never dispatched to a route. For an allowed origin the response carries
 *   `Access-Control-Allow-Origin`, `-Allow-Methods`, `-Allow-Headers` (the
 *   configured list, or the requested names when none is configured),
 *   `-Allow-Credentials`, and `-Max-Age`. A disallowed origin gets a `204`
 *   with none of them, which the browser treats as a failed preflight.
 * - A **CORS request** (any other request with `Origin`) runs downstream
 *   normally; for an allowed origin the response gains
 *   `Access-Control-Allow-Origin`, `-Allow-Credentials`, and
 *   `-Expose-Headers`.
 * - Responses vary on `Origin` (and, for preflights, on the request-method
 *   and request-headers fields) so shared caches key them correctly. Unless
 *   the policy is `'*'` (whose answer never depends on the origin), that
 *   includes responses to requests that sent no `Origin`, so a cache cannot
 *   serve a header-less copy to a cross-origin caller or vice versa.
 *
 * `allowOrigins: '*'` cannot be combined with `credentials: true`, and the
 * opaque origin `null` is admitted only when listed explicitly; see
 * `CorsOptions` in `fino:security/cors`. Invalid policies throw when the
 * layer is created. A response with immutable headers, such as a proxied
 * `fetch()` response, is copied before CORS headers are added.
 *
 * ```ts no_run
 * app.layer(cors({ allowOrigins: ['https://app.example'], allowHeaders: ['authorization'] }));
 * ```
 */
export function cors(policy: CorsPolicy): LayerMiddleware {
  const methods = policy.methods ?? DEFAULT_CORS_METHODS;
  // Validate the static policy once, up front, rather than on first request.
  buildCorsHeaders({ ...policy, methods, origin: null });
  return async (ctx: HttpContext, next) => {
    const request = ctx.request;
    const origin = requestHeader(request, 'origin');
    if (origin === null) {
      const result = await next();
      if (policy.allowOrigins !== '*' && isResponse(result)) {
        return withHeaders(result, (headers) => appendVary(headers, ['Origin']));
      }
      return result;
    }
    const requestMethod = requestHeader(request, 'access-control-request-method');
    if (request.method === 'OPTIONS' && requestMethod !== null) {
      const headers = new Headers();
      appendVary(headers, [
        'Origin',
        'Access-Control-Request-Method',
        'Access-Control-Request-Headers',
      ]);
      const requested = requestedHeaders(requestHeader(request, 'access-control-request-headers'));
      if (requested === null) return new Response(null, { status: 204, headers });
      const built = buildCorsHeaders({
        ...policy,
        origin,
        methods,
        allowHeaders: policy.allowHeaders ?? requested,
      });
      if (built['access-control-allow-origin'] !== undefined) {
        for (const [name, value] of Object.entries(built)) {
          if (name !== 'vary' && name !== 'access-control-expose-headers') {
            headers.set(name, value);
          }
        }
      }
      return new Response(null, { status: 204, headers });
    }
    const result = await next();
    if (!isResponse(result)) return result;
    const built = buildCorsHeaders({
      origin,
      allowOrigins: policy.allowOrigins,
      ...(policy.credentials !== undefined ? { credentials: policy.credentials } : {}),
      ...(policy.exposeHeaders !== undefined ? { exposeHeaders: policy.exposeHeaders } : {}),
    });
    return withHeaders(result, (headers) => {
      appendVary(headers, ['Origin']);
      if (built['access-control-allow-origin'] === undefined) return;
      for (const [name, value] of Object.entries(built)) {
        if (name !== 'vary') headers.set(name, value);
      }
    });
  };
}

/**
 * Layer that adds `createSecurityHeaders(options)` to every response.
 *
 * Headers the downstream handler already set are left untouched, so a route
 * can send its own `Content-Security-Policy` or `X-Frame-Options`. Options and
 * defaults are those of `createSecurityHeaders()` in `fino:security/headers`
 * (`nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, HSTS,
 * and COOP). Protocol takeovers such as WebSockets pass through unchanged.
 * A response with immutable headers, such as a proxied `fetch()` response,
 * is copied before its headers are added.
 *
 * `Strict-Transport-Security` is sent only on secure requests: those that
 * arrived over TLS or QUIC, those whose URL is `https:`, or, with `trustProxy: true`, whose first `X-Forwarded-Proto`
 * value is `https`. RFC 6797 §7.2 forbids it over plain HTTP, where an
 * attacker could forge or strip it anyway. Enable `trustProxy` only behind a
 * proxy that overwrites `X-Forwarded-Proto`.
 *
 * ```ts no_run
 * app.layer(securityHeaders({ contentSecurityPolicy: "default-src 'self'", trustProxy: true }));
 * ```
 */
export function securityHeaders(options: SecurityHeadersLayerOptions = {}): LayerMiddleware {
  const { trustProxy = false, ...headerOptions } = options;
  const defaults = Object.entries(createSecurityHeaders(headerOptions));
  return async (ctx: HttpContext, next) => {
    const result = await next();
    if (!isResponse(result)) return result;
    const secure = isSecureRequest(ctx, trustProxy);
    return withHeaders(result, (headers) => {
      for (const [name, value] of defaults) {
        if (name === 'strict-transport-security' && !secure) continue;
        if (!headers.has(name)) headers.set(name, value);
      }
    });
  };
}

/** Options for the `securityHeaders()` layer. */
export interface SecurityHeadersLayerOptions extends SecurityHeadersOptions {
  /**
   * Treat `X-Forwarded-Proto: https` as a secure request when deciding
   * whether to send HSTS. Default `false`, since clients can set the header.
   */
  trustProxy?: boolean;
}

function isSecureRequest(ctx: HttpContext, trustProxy: boolean): boolean {
  // The connection is authoritative: the HTTP/1.1 server builds http:// URLs
  // even for requests that arrived over TLS.
  if (ctx.connection?.secure === true) return true;
  if (requestUrl(ctx.request)?.protocol === 'https:') return true;
  if (!trustProxy) return false;
  const forwarded = ctx.request.headers.get('x-forwarded-proto');
  return forwarded?.split(',')[0]?.trim().toLowerCase() === 'https';
}

/** Options for the `oauth()` layer. */
export interface OAuthLayerOptions extends OAuthLoginOptions {
  /** Path that starts a login redirect. Defaults to `/auth/login`. */
  loginPath?: string;
  /** Path the provider redirects back to. Defaults to `/auth/callback`. */
  callbackPath?: string;
  /** Token-endpoint `fetch` implementation, forwarded to `oauthCallback()`. */
  fetch?: OAuthCallbackOptions['fetch'];
  /** Builds the final callback response, forwarded to `oauthCallback()`. */
  onSuccess?: OAuthCallbackOptions['onSuccess'];
}

/**
 * Layer that serves an OAuth 2.0 authorization-code + PKCE login flow.
 *
 * `GET loginPath` answers with `oauthLogin()` (a `302` to the provider with a
 * sealed transaction cookie) and `GET callbackPath` with `oauthCallback()`
 * (state check, code exchange, and `onSuccess`). Every other request passes
 * through, so the layer composes with the rest of the stack.
 *
 * ```ts no_run
 * app.layer(oauth({ provider, secret, onSuccess: ({ tokens }) => startSession(tokens) }));
 * ```
 */
export function oauth(options: OAuthLayerOptions): LayerMiddleware {
  const loginPath = options.loginPath ?? '/auth/login';
  const callbackPath = options.callbackPath ?? '/auth/callback';
  const login = oauthLogin(options);
  const callback = oauthCallback({
    provider: options.provider,
    secret: options.secret,
    ...(options.cookie !== undefined ? { cookie: options.cookie } : {}),
    ...(options.cookieOptions !== undefined ? { cookieOptions: options.cookieOptions } : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.onSuccess !== undefined ? { onSuccess: options.onSuccess } : {}),
  });
  return async (ctx: HttpContext, next) => {
    if (ctx.request.method !== 'GET') return next();
    const path = requestUrl(ctx.request)?.pathname;
    if (path === loginPath) return (await login(ctx.request as never)) as never;
    if (path === callbackPath) return (await callback(ctx.request as never)) as never;
    return next();
  };
}
