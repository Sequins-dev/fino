/**
 * internal:net/http/semantics — shared HTTP protocol semantics across HTTP/1.1,
 * HTTP/2, HTTP/3, and Fetch.
 *
 * Centralizes protocol-invariant HTTP rules so client transports, servers, and
 * wire parsers agree on:
 * - connection-specific / hop-by-hop header fields (including `Connection`-listed
 *   header names and the `TE: trailers` rule for multiplexed protocols);
 * - bodyless response statuses (`1xx`, `204`, `205`, `304`) and `HEAD` requests;
 * - redirect status codes and safe/idempotent request methods.
 *
 * Learn more:
 * - HTTP Semantics: https://www.rfc-editor.org/rfc/rfc9110
 * - HTTP/1.1 Messaging: https://www.rfc-editor.org/rfc/rfc9112
 * - HTTP/2: https://www.rfc-editor.org/rfc/rfc9113
 * - HTTP/3: https://www.rfc-editor.org/rfc/rfc9114
 * - WHATWG Fetch Standard: https://fetch.spec.whatwg.org/
 *
 * @internal
 */

/**
 * Connection-specific header fields forbidden in HTTP/2 (RFC 9113 §8.2.2) and
 * HTTP/3 (RFC 9114 §4.2), and stripped as hop-by-hop fields per RFC 9110 §7.6.1.
 *
 * `te` is handled separately because RFC 9113 §8.2.2 and RFC 9114 §4.2 permit
 * `te: trailers` on requests while forbidding all other values and all response
 * `te` fields.
 */
export const CONNECTION_SPECIFIC_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
]);

/** HTTP status codes treated as redirects by Fetch and HTTP clients (RFC 9110 §15.4). */
export const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** HTTP methods considered idempotent for retry and fallback decisions (RFC 9110 §9.2.2). */
export const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'HEAD',
  'OPTIONS',
  'TRACE',
  'PUT',
  'DELETE',
]);

/** HTTP methods considered safe / read-only (RFC 9110 §9.2.1), e.g. for 0-RTT early data. */
export const SAFE_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE']);

/**
 * Parse a comma-delimited `Connection` header value into a lowercase set of
 * connection-option tokens (RFC 9110 §7.6.1).
 */
export function parseConnectionTokens(value: string | null | undefined): Set<string> {
  const tokens = new Set<string>();
  if (value == null || value === '') return tokens;
  for (const part of value.split(',')) {
    const token = part.trim().toLowerCase();
    if (token !== '') tokens.add(token);
  }
  return tokens;
}

/** Whether a `Connection` header value contains the `close` token (RFC 9112 §9.6). */
export function hasConnectionClose(connectionHeader: string | null | undefined): boolean {
  return parseConnectionTokens(connectionHeader).has('close');
}

/** Whether `name` is one of the fixed connection-specific hop-by-hop headers. */
export function isConnectionSpecificHeader(name: string): boolean {
  return CONNECTION_SPECIFIC_HEADERS.has(name.toLowerCase());
}

/**
 * Whether a header field is forbidden in HTTP/2 (RFC 9113 §8.2.2) or HTTP/3
 * (RFC 9114 §4.2).
 *
 * Connection-specific fields (`connection`, `keep-alive`, `proxy-connection`,
 * `transfer-encoding`, `upgrade`) are always forbidden. `te` is permitted on
 * requests only when its value is `"trailers"`, and is always forbidden on
 * responses.
 */
export function isForbiddenMultiplexedHeader(
  name: string,
  value?: string,
  options: { isRequest?: boolean } = {},
): boolean {
  const lc = name.toLowerCase();
  if (CONNECTION_SPECIFIC_HEADERS.has(lc)) return true;
  if (lc === 'te') {
    if (options.isRequest === false) return true;
    return value !== 'trailers';
  }
  return false;
}

/** Options controlling `stripHopByHopHeaders`. */
export interface StripHopByHopOptions {
  /** Also strip `host` (e.g. when translating to H2/H3 `:authority`). Defaults to `false`. */
  stripHost?: boolean;
  /** Strip HTTP/2 and HTTP/3 pseudo-headers (`:name`). Defaults to `true`. */
  stripPseudoHeaders?: boolean;
  /**
   * Preserve `te: trailers` (case-insensitive value match, normalized to
   * `"trailers"`). Defaults to `false`, stripping all `te` fields.
   */
  allowTeTrailers?: boolean;
  /** Additional lowercase header names to strip (e.g. `http2-settings` on h2c upgrade). */
  extra?: ReadonlySet<string>;
}

/**
 * Strip hop-by-hop / connection-specific headers from a header sequence
 * according to RFC 9110 §7.6.1, RFC 9113 §8.2.2, and RFC 9114 §4.2.
 *
 * Any field name listed as a token in a `Connection` header is stripped in
 * addition to the fixed connection-specific headers (`connection`,
 * `keep-alive`, `proxy-connection`, `transfer-encoding`, `upgrade`) and `te`
 * (unless `allowTeTrailers` is true and the value is `"trailers"`). Returned
 * field names are lowercased.
 */
export function stripHopByHopHeaders(
  headers: Iterable<readonly [string, string]>,
  options: StripHopByHopOptions = {},
): Array<[string, string]> {
  const stripHost = options.stripHost === true;
  const stripPseudo = options.stripPseudoHeaders !== false;
  const allowTeTrailers = options.allowTeTrailers === true;
  const extra = options.extra;

  const entries: Array<[string, string]> = [];
  const connectionListed = new Set<string>();

  for (const [rawName, value] of headers) {
    const lc = rawName.toLowerCase();
    entries.push([lc, value]);
    if (lc === 'connection') {
      for (const token of parseConnectionTokens(value)) {
        connectionListed.add(token);
      }
    }
  }

  const out: Array<[string, string]> = [];
  for (const [name, value] of entries) {
    if (stripPseudo && name.startsWith(':')) continue;
    if (stripHost && name === 'host') continue;
    if (CONNECTION_SPECIFIC_HEADERS.has(name)) continue;
    if (connectionListed.has(name)) continue;
    if (extra !== undefined && extra.has(name)) continue;
    if (name === 'te') {
      if (allowTeTrailers && value.trim().toLowerCase() === 'trailers') {
        out.push(['te', 'trailers']);
      }
      continue;
    }
    out.push([name, value]);
  }
  return out;
}

/**
 * Filter regular request header fields for HTTP/2 or HTTP/3 `HEADERS`: strips
 * pseudo-headers, `host` (carried in `:authority`), connection-specific fields,
 * `Connection`-listed fields, and any `te` other than `te: trailers`.
 */
export function multiplexedRequestHeaders(
  headers: Iterable<readonly [string, string]>,
): Array<[string, string]> {
  return stripHopByHopHeaders(headers, {
    stripHost: true,
    stripPseudoHeaders: true,
    allowTeTrailers: true,
  });
}

/**
 * Filter regular response or trailer header fields for HTTP/2 or HTTP/3
 * `HEADERS`: strips pseudo-headers, connection-specific fields,
 * `Connection`-listed fields, and `te`.
 */
export function multiplexedResponseHeaders(
  headers: Iterable<readonly [string, string]>,
): Array<[string, string]> {
  return stripHopByHopHeaders(headers, {
    stripHost: false,
    stripPseudoHeaders: true,
    allowTeTrailers: false,
  });
}

/** Whether `status` is an HTTP 1xx informational status code (RFC 9110 §15.2). */
export function isInformationalStatus(status: number): boolean {
  return status >= 100 && status < 200;
}

/**
 * Whether `status` MUST NOT carry a response body across HTTP/1.1, HTTP/2,
 * HTTP/3, and Fetch: `1xx`, `204 No Content`, `205 Reset Content`, and
 * `304 Not Modified` (RFC 9110 §15.2/§15.3.5/§15.3.6/§15.4.5, WHATWG Fetch).
 */
export function isBodylessStatus(status: number): boolean {
  return isInformationalStatus(status) || status === 204 || status === 205 || status === 304;
}

/**
 * Whether a response with `status` to a request with `method` may carry a body.
 *
 * Returns `false` for `HEAD` requests and for all bodyless statuses (`1xx`,
 * `204`, `205`, `304`).
 */
export function responseHasBody(status: number, method?: string): boolean {
  if (method !== undefined && method.toUpperCase() === 'HEAD') return false;
  return !isBodylessStatus(status);
}

/** Whether `status` is an HTTP redirect status code (`301`, `302`, `303`, `307`, `308`). */
export function isRedirectStatus(status: number): boolean {
  return REDIRECT_STATUSES.has(status);
}

/** Whether `method` is idempotent (`GET`, `HEAD`, `OPTIONS`, `TRACE`, `PUT`, `DELETE`). */
export function isIdempotentMethod(method: string): boolean {
  return IDEMPOTENT_METHODS.has(method.toUpperCase());
}

/** Whether `method` is safe (`GET`, `HEAD`, `OPTIONS`, `TRACE`). */
export function isSafeMethod(method: string): boolean {
  return SAFE_METHODS.has(method.toUpperCase());
}
