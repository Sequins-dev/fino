/**
 * internal:ui/web/security — shared HTTP security, CSRF, and origin helpers for web UIs.
 *
 * Centralizes guarded header reads, Fetch Metadata (`Sec-Fetch-Site`) and
 * `Origin` verification, sealed CSRF double-submit cookies, and trusted
 * response header appends shared between `fino:ui/web` and `fino:ui/slides`.
 *
 * @internal
 */
import { parseCookieHeader, sealCookie, serializeCookie, unsealCookie } from 'fino:security/cookie';

/** Minimal request shape accepted by web-UI security helpers. */
export interface SecurityRequestLike {
  readonly url: string;
  readonly headers: { get(name: string): string | null };
  _getUnsafeHeader?: (name: string) => string | null;
}

/** Minimal headers shape accepted by `appendTrustedHeader()`. */
export interface TrustedHeadersLike {
  append(name: string, value: string): void;
  _appendTrusted?: (name: string, value: string) => void;
}

/**
 * Read a request header that public Fetch `Request` guards may hide.
 *
 * Wire requests expose every header directly. Requests constructed in JS hide
 * forbidden names such as `cookie`, `origin`, and `sec-fetch-site` behind the
 * Fetch header guard, so fall back to `_getUnsafeHeader()` when available.
 */
export function readRequestHeader(request: SecurityRequestLike, name: string): string | null {
  return request.headers.get(name) ?? request._getUnsafeHeader?.(name) ?? null;
}

/**
 * Verify that a mutating browser request originates from the same origin.
 *
 * Rejects cross-site Fetch Metadata (`Sec-Fetch-Site` other than `same-origin`,
 * `same-site`, or `none`) and mismatched or malformed `Origin` headers.
 */
export function verifyRequestOrigin(request: SecurityRequestLike): boolean {
  const site = readRequestHeader(request, 'sec-fetch-site');
  if (site !== null && site !== 'same-origin' && site !== 'same-site' && site !== 'none') {
    return false;
  }
  const origin = readRequestHeader(request, 'origin');
  if (origin === null) return true;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

/** Return a 403 `Response` when `request` fails origin checks, or `null` when allowed. */
export function rejectCrossOrigin(
  request: SecurityRequestLike,
  message = 'Forbidden: origin',
): Response | null {
  return verifyRequestOrigin(request) ? null : new Response(message, { status: 403 });
}

/** Seal a view-scoped CSRF payload (`{ viewId, nonce }`) using `secret`. */
export function createCsrfToken(viewId: string, nonce: string, secret: string): string {
  return sealCookie(JSON.stringify({ viewId, nonce }), secret);
}

/** Serialize an HttpOnly SameSite=Lax CSRF cookie header value. */
export function serializeCsrfCookie(token: string, cookieName = 'fi_csrf'): string {
  return serializeCookie(cookieName, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
  });
}

/**
 * Verify a double-submit CSRF token from both the request cookie and submitted
 * form fields (`token`, `viewId`, `nonce`).
 */
export function verifyCsrfToken(
  request: SecurityRequestLike,
  expected: { token: string; viewId: string; nonce: string },
  secret: string,
  cookieName = 'fi_csrf',
): boolean {
  const cookies = parseCookieHeader(readRequestHeader(request, 'cookie') ?? '');
  if (expected.token === '' || cookies[cookieName] !== expected.token) return false;
  const payload = unsealCookie(expected.token, secret);
  if (payload === null) return false;
  try {
    const parsed = JSON.parse(payload) as {
      viewId?: unknown;
      nonce?: unknown;
    };
    return parsed.viewId === expected.viewId && parsed.nonce === expected.nonce;
  } catch {
    return false;
  }
}

/** Append a trusted response header such as `set-cookie` even on guarded `Headers`. */
export function appendTrustedHeader(
  headers: TrustedHeadersLike,
  name: string,
  value: string,
): void {
  if (typeof headers._appendTrusted === 'function') {
    headers._appendTrusted(name, value);
    return;
  }
  headers.append(name, value);
}
