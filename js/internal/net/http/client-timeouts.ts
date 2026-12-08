/**
 * internal:net/http/client-timeouts — canonical HttpClient deadline keys.
 *
 * Kept out of `fino:net/http/client` so the public HTTP barrel exposes only
 * the `HttpClientTimeouts` shape, not the alias-resolution helper shared by
 * `HttpClient` and `fino:load`.
 *
 * @module
 */
import type { HttpClientTimeouts } from '../../../net/http/client.ts';

/**
 * Resolve deprecated `HttpClientTimeouts` aliases into the canonical
 * `...TimeoutMs` keys, dropping unset phases.
 *
 * The `Ms` spelling wins when a caller passes both. Used by `HttpClient` and
 * `fino:load` so every consumer reads one shape.
 *
 * ```ts no_run
 * import { normalizeHttpClientTimeouts } from 'internal:net/http/client-timeouts';
 *
 * normalizeHttpClientTimeouts({ total: 5_000 }); // { timeoutMs: 5000 }
 * ```
 */
export function normalizeHttpClientTimeouts(
  input: HttpClientTimeouts | undefined,
): HttpClientTimeouts {
  const out: HttpClientTimeouts = {};
  if (input === undefined) return out;
  const connect = input.connectTimeoutMs ?? input.connect;
  const headers = input.headersTimeoutMs ?? input.headers;
  const bodyIdle = input.bodyIdleTimeoutMs ?? input.bodyIdle;
  const total = input.timeoutMs ?? input.total;
  if (connect !== undefined) out.connectTimeoutMs = connect;
  if (headers !== undefined) out.headersTimeoutMs = headers;
  if (bodyIdle !== undefined) out.bodyIdleTimeoutMs = bodyIdle;
  if (total !== undefined) out.timeoutMs = total;
  return out;
}
