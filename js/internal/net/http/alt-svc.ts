/**
 * internal:net/http/alt-svc — HTTP Alternative Services (RFC 7838) cache.
 *
 * `parseAltSvc()` parses an `Alt-Svc` field value into alternatives (or the
 * special `clear`), and `AltSvcCache` remembers them per origin:
 *
 * - A new `Alt-Svc` field replaces the origin's alternatives; `clear` removes
 *   them (§3). Each alternative expires after its `ma` (max-age, default 24 h)
 *   seconds; `ma=0` expires it immediately.
 * - `lookup()` returns the first unexpired alternative for a protocol that is
 *   not marked broken.
 * - `markBroken()` records a failed alternative (§2.4 lets clients stop using
 *   one). The alternative is skipped for a backoff that doubles with each
 *   consecutive failure (5 minutes up to 48 hours by default). Broken state
 *   is kept apart from the learned entries, so the next response advertising
 *   the same alternative does not make the client try it again before the
 *   backoff ends. Failures reported while the alternative is already inside
 *   its backoff (for example several requests that shared one failed
 *   connect) do not escalate it again. `markWorking()` resets the backoff.
 *
 * The clock is injectable for deterministic tests.
 *
 * Learn more:
 * - RFC 7838 HTTP Alternative Services: https://www.rfc-editor.org/rfc/rfc7838
 *
 * ```ts no_run
 * import { AltSvcCache } from 'internal:net/http/alt-svc';
 *
 * const cache = new AltSvcCache();
 * cache.learn('https://example.test:443', 'h3=":443"; ma=3600');
 * cache.lookup('https://example.test:443', 'h3'); // { host: 'example.test', port: 443, ... }
 * ```
 *
 * @internal
 */

/** One alternative service for an origin. */
export interface AltService {
  /** ALPN protocol id, for example `h3`. */
  protocol: string;
  /** Alternative host (the origin's host when the field omits it). */
  host: string;
  /** Alternative port. */
  port: number;
  /** Absolute expiry time in milliseconds on the cache clock. */
  expiresAt: number;
}

/** Options for `AltSvcCache`. */
export interface AltSvcCacheOptions {
  /** Clock in milliseconds; defaults to `Date.now`. */
  now?: () => number;
  /** First broken-alternative backoff; defaults to 5 minutes. */
  brokenBaseMs?: number;
  /** Longest broken-alternative backoff; defaults to 48 hours. */
  brokenMaxMs?: number;
}

const DEFAULT_MAX_AGE_S = 86_400;

/** Split on `sep` outside double-quoted strings. */
function splitUnquoted(value: string, sep: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (ch === '"' && value[i - 1] !== '\\') quoted = !quoted;
    if (ch === sep && !quoted) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  parts.push(current);
  return parts;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1).replace(/\\(.)/g, '$1')
    : trimmed;
}

/** WHATWG Fetch bad ports forbidden for HTTP/S requests and Alt-Svc alternatives. */
export const BLOCKED_HTTP_PORTS = new Set([
  0, 1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102,
  103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465,
  512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993,
  995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6e3, 6566, 6665, 6666, 6667, 6668,
  6669, 6679, 6697, 10080,
]);

/** Split an origin key `scheme://host:port` into host (unbracketed) and port. */
function originParts(origin: string): { host: string; port: number } {
  const url = new URL(origin);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  return { host, port };
}

/**
 * Parse an `Alt-Svc` field value for `origin` (`scheme://host:port`).
 *
 * Returns `'clear'` for the `clear` value, otherwise every well-formed
 * alternative in field order. Malformed alternatives are skipped.
 */
export function parseAltSvc(
  value: string,
  origin: string,
  now = Date.now(),
): AltService[] | 'clear' {
  if (value.trim().toLowerCase() === 'clear') return 'clear';
  const { host: originHost } = originParts(origin);
  const out: AltService[] = [];
  for (const alternative of splitUnquoted(value, ',')) {
    const params = splitUnquoted(alternative, ';');
    const first = params.shift()?.trim() ?? '';
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    let protocol: string;
    try {
      protocol = decodeURIComponent(first.slice(0, eq).trim()).toLowerCase();
    } catch {
      continue;
    }
    const authority = unquote(first.slice(eq + 1));
    const colon = authority.lastIndexOf(':');
    if (colon < 0) continue;
    const portText = authority.slice(colon + 1);
    const port = Number(portText);
    if (!/^\d+$/.test(portText) || port <= 0 || port > 65535 || BLOCKED_HTTP_PORTS.has(port)) {
      continue;
    }
    const hostPart = authority.slice(0, colon).replace(/^\[|\]$/g, '');
    let maxAge = DEFAULT_MAX_AGE_S;
    for (const param of params) {
      const peq = param.indexOf('=');
      if (peq < 0) continue;
      if (param.slice(0, peq).trim().toLowerCase() !== 'ma') continue;
      const parsed = Number(unquote(param.slice(peq + 1)));
      if (Number.isFinite(parsed) && parsed >= 0) maxAge = Math.floor(parsed);
    }
    out.push({
      protocol,
      host: hostPart === '' ? originHost : hostPart,
      port,
      expiresAt: now + maxAge * 1e3,
    });
  }
  return out;
}

interface BrokenState {
  failures: number;
  until: number;
}

/** Origin-keyed Alt-Svc cache with broken-alternative backoff. */
export class AltSvcCache {
  #entries = new Map<string, AltService[]>();
  #broken = new Map<string, BrokenState>();
  #now: () => number;
  #baseMs: number;
  #maxMs: number;

  /** Create an empty cache. */
  constructor(options: AltSvcCacheOptions = {}) {
    this.#now = options.now ?? Date.now;
    this.#baseMs = options.brokenBaseMs ?? 5 * 60_000;
    this.#maxMs = options.brokenMaxMs ?? 48 * 3_600_000;
  }

  #brokenKey(origin: string, alt: Pick<AltService, 'protocol' | 'host' | 'port'>): string {
    return `${origin}|${alt.protocol}|${alt.host}|${alt.port}`;
  }

  /**
   * Apply an `Alt-Svc` field received on a response for `origin`.
   * Returns `'clear'` when the field cleared the origin's alternatives.
   */
  learn(origin: string, value: string): 'clear' | 'updated' | 'ignored' {
    let parsed: AltService[] | 'clear';
    try {
      parsed = parseAltSvc(value, origin, this.#now());
    } catch {
      return 'ignored';
    }
    if (parsed === 'clear') {
      this.#entries.delete(origin);
      return 'clear';
    }
    if (parsed.length === 0) return 'ignored';
    this.#entries.set(origin, parsed);
    return 'updated';
  }

  /** First usable (unexpired, not broken) alternative for `protocol`, or null. */
  lookup(origin: string, protocol = 'h3'): AltService | null {
    const entries = this.#entries.get(origin);
    if (entries === undefined) return null;
    const now = this.#now();
    const live = entries.filter((alt) => alt.expiresAt > now);
    if (live.length !== entries.length) {
      if (live.length === 0) this.#entries.delete(origin);
      else this.#entries.set(origin, live);
    }
    for (const alt of live) {
      if (alt.protocol === protocol && !this.isBroken(origin, alt)) return alt;
    }
    return null;
  }

  /** Whether `alt` is inside a broken-alternative backoff for `origin`. */
  isBroken(origin: string, alt: Pick<AltService, 'protocol' | 'host' | 'port'>): boolean {
    const state = this.#broken.get(this.#brokenKey(origin, alt));
    return state !== undefined && state.until > this.#now();
  }

  /**
   * Record that `alt` failed; it is skipped for an exponentially growing
   * backoff. While it is already broken the call changes nothing and returns
   * the time left, so concurrent failures count once. Returns the backoff in
   * milliseconds.
   */
  markBroken(origin: string, alt: Pick<AltService, 'protocol' | 'host' | 'port'>): number {
    const key = this.#brokenKey(origin, alt);
    const current = this.#broken.get(key);
    const now = this.#now();
    if (current !== undefined && current.until > now) return current.until - now;
    const failures = (current?.failures ?? 0) + 1;
    const backoff = Math.min(this.#maxMs, this.#baseMs * 2 ** (failures - 1));
    this.#broken.set(key, { failures, until: now + backoff });
    return backoff;
  }

  /** Record that `alt` worked, resetting its backoff. */
  markWorking(origin: string, alt: Pick<AltService, 'protocol' | 'host' | 'port'>): void {
    this.#broken.delete(this.#brokenKey(origin, alt));
  }

  /** Forget everything, or only what is known about `origin`. */
  clear(origin?: string): void {
    if (origin === undefined) {
      this.#entries.clear();
      this.#broken.clear();
      return;
    }
    this.#entries.delete(origin);
    for (const key of [...this.#broken.keys()]) {
      if (key.startsWith(`${origin}|`)) this.#broken.delete(key);
    }
  }
}
