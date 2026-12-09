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
 * The `Ms` spelling wins when a caller passes both. Throws a `RangeError` for a
 * negative or NaN `unreadBodyTimeoutMs`. Used by `HttpClient` and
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
  const unread = input.unreadBodyTimeoutMs;
  if (unread !== undefined) {
    // Infinity disables the timeout; NaN or a negative value would fire at once.
    if (typeof unread !== 'number' || Number.isNaN(unread) || unread < 0) {
      throw new RangeError(
        `unreadBodyTimeoutMs must be a non-negative number or Infinity, got ${String(unread)}`,
      );
    }
    out.unreadBodyTimeoutMs = unread;
  }
  return out;
}

/**
 * Make a canonical timeouts object readable through its deprecated keys.
 *
 * `HttpClient.timeouts` reports the `...TimeoutMs` keys, but code written
 * against the old shape still reads `connect`, `headers`, `bodyIdle`, and
 * `total`. Those are added as non-enumerable accessors, so spreading, JSON, and
 * key iteration see only the canonical shape while old reads and writes keep
 * working; a write through an old key updates its canonical key.
 *
 * ```ts no_run
 * import {
 *   normalizeHttpClientTimeouts,
 *   withLegacyTimeoutKeys,
 * } from 'internal:net/http/client-timeouts';
 *
 * withLegacyTimeoutKeys(normalizeHttpClientTimeouts({ total: 5_000 })).total; // 5000
 * ```
 */
export function withLegacyTimeoutKeys(timeouts: HttpClientTimeouts): HttpClientTimeouts {
  const aliases = {
    connect: 'connectTimeoutMs',
    headers: 'headersTimeoutMs',
    bodyIdle: 'bodyIdleTimeoutMs',
    total: 'timeoutMs',
  } as const;
  for (const [legacy, canonical] of Object.entries(aliases)) {
    Object.defineProperty(timeouts, legacy, {
      get: () => timeouts[canonical],
      set: (value: number | undefined) => {
        if (value === undefined) delete timeouts[canonical];
        else timeouts[canonical] = value;
      },
      enumerable: false,
      configurable: true,
    });
  }
  return timeouts;
}
