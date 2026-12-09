/**
 * internal:net/connect — the shared outbound stream dialer: resolve a host,
 * race its addresses with Happy Eyeballs, and optionally layer TLS on the
 * winner, all under one deadline and abort signal.
 *
 * Every client that opens a TCP or TLS connection by host name (fetch,
 * EventSource, the WebSocket client, SMTP) goes through `dial()`, so address
 * selection, IPv6 fallback, cancellation, deadline handling, and connect-phase
 * telemetry behave identically everywhere.
 *
 * ## Algorithm (RFC 8305)
 *
 * 1. IP literals (including bracketed IPv6) skip resolver I/O, though they
 *    still publish a `dns:lookup` start/end pair so spans see every dial.
 *    Otherwise `AAAA` and `A`
 *    lookups start in parallel (§3). Attempts begin as soon as the `AAAA`
 *    answer arrives; if `A` arrives first, the dialer waits the *Resolution
 *    Delay* (`resolutionDelayMs`, default 50 ms) for `AAAA` before starting
 *    with IPv4 alone. Late answers are appended to the remaining queue.
 * 2. Addresses are interleaved by family starting with IPv6 (§4, First Address
 *    Family Count of 1).
 * 3. One attempt starts at a time; the next starts after the *Connection
 *    Attempt Delay* (`attemptDelayMs`, default 250 ms) or immediately when the
 *    current attempt fails (§5). The first connected socket wins; attempts
 *    still in progress are aborted through their `connect` signal (closing
 *    their descriptors), sockets that connect anyway are closed, and
 *    outstanding DNS queries are cancelled.
 * 4. With `tls`, the winning socket is upgraded with `upgradeTls()`,
 *    verifying the certificate against `tls.servername`/`tls.hostname` or the
 *    dialed host name. A failed handshake closes the socket. `upgradeTls()` is
 *    also exported for in-band upgrades such as SMTP STARTTLS.
 *
 * `timeoutMs` bounds the whole operation (DNS, TCP, and TLS) and rejects with a
 * `TimeoutError`; `signal` rejects with its reason. Neither leaks a socket or
 * a timer: an abort during the TLS handshake closes the socket at once, even
 * when the peer has stalled mid-handshake. When a single attempt fails its
 * error is thrown as-is; when several fail, an `AggregateError` lists every
 * attempt's error (`errors`, in attempt order) with the last one's `code` and
 * as its `cause`. When resolution yields no address the `A` lookup's error
 * (or `ENOTFOUND`) is thrown.
 *
 * ## Observability
 *
 * The dialer publishes the runtime topics the OpenTelemetry instrumentations
 * consume — `dns:lookup`, one `socket:connect` per attempt, and
 * `tls:handshake` — with ids derived from `trace.id` and the caller's
 * `requestId`/`hop` correlation fields. It never calls a tracer directly.
 * `socket:connect` covers only the TCP connect of one attempt (its payload
 * says `transport: 'tcp'`); the TLS handshake that follows is the separate
 * `tls:handshake` operation, so a TLS dial's total connect time is the two
 * spans together. An aborted losing attempt ends with `socket:connect:error`.
 *
 * ## Effects
 *
 * `resolve`, `connect`, and `schedule` are injectable so tests and simulations
 * can drive address families, failures, and timing deterministically.
 *
 * Learn more:
 * - RFC 8305 Happy Eyeballs v2: https://www.rfc-editor.org/rfc/rfc8305
 *
 * ```ts no_run
 * import { dial } from 'internal:net/connect';
 *
 * const socket = await dial({
 *   hostname: 'example.com',
 *   port: 443,
 *   tls: { alpn: ['h2', 'http/1.1'] },
 *   timeoutMs: 10_000,
 * });
 * ```
 *
 * @internal
 */
import { abortScope, onAbort, timeoutError, type AbortSource } from 'internal:abort';
import { runtimeEvent, runtimeTopicName } from 'internal:diagnostics';
import { topic } from 'fino:context/topic';
import { lookupAll } from 'fino:net/dns';
import { Socket, type Address } from 'fino:net/socket';
import { TlsSocket, type TlsConnectOptions } from 'fino:net/tls';

/** RFC 8305 §5 recommended Connection Attempt Delay. */
export const DEFAULT_ATTEMPT_DELAY_MS = 250;
/** RFC 8305 §3 recommended Resolution Delay. */
export const DEFAULT_RESOLUTION_DELAY_MS = 50;

/** Correlation fields copied onto every topic event the dialer publishes. */
export interface DialTrace {
  /**
   * Base id for this dial. Events use `dns-<id>`, `socket-<id>` (with
   * `-<n>` appended for the n-th attempt after the first), and `tls-<id>`.
   */
  id?: string | undefined;
  /** Request correlation id (for example fetch's request id). */
  requestId?: string | undefined;
  /** Redirect hop or retry ordinal for the request. */
  hop?: number | undefined;
}

/** TLS options for `dial()`; keys set to `undefined` are ignored. */
export type DialTlsOptions = { [K in keyof TlsConnectOptions]?: TlsConnectOptions[K] | undefined };

/** Options for `dial()`. */
export interface DialOptions {
  /** Host name, IPv4 literal, or IPv6 literal (bracketed or bare). */
  hostname: string;
  /** Destination TCP port. */
  port: number;
  /**
   * Upgrade the winning socket to TLS with these options. `servername` /
   * `hostname` default to the dialed host name, which is also what the
   * certificate is verified against.
   */
  tls?: DialTlsOptions | null | undefined;
  /** Cancels the whole dial; rejects with the signal's reason. */
  signal?: AbortSource | null | undefined;
  /** Deadline in milliseconds for DNS, TCP, and TLS together. */
  timeoutMs?: number;
  /** Message for the `TimeoutError` raised when `timeoutMs` expires. */
  timeoutMessage?: string;
  /** Connection Attempt Delay; defaults to 250 ms. */
  attemptDelayMs?: number;
  /** Resolution Delay; defaults to 50 ms. */
  resolutionDelayMs?: number;
  /** Set TCP_NODELAY on the connected socket. */
  noDelay?: boolean;
  /** Correlation fields for published topics. */
  trace?: DialTrace;
  /** Resolve `hostname` to addresses of one family. Defaults to `fino:net/dns`. */
  resolve?: (hostname: string, family: 4 | 6, signal: AbortSignal) => Promise<string[]>;
  /**
   * Open a TCP connection, abandoning it when `signal` aborts (the dialer
   * aborts every losing attempt). Defaults to `Socket.connect()`.
   */
  connect?: (address: Address, signal: AbortSignal) => Promise<Socket>;
  /** Schedule a delayed callback and return its cancellation. Defaults to `setTimeout`. */
  schedule?: (callback: () => void, delayMs: number) => () => void;
}

let _dialSeq = 0;

function defaultSchedule(callback: () => void, delayMs: number): () => void {
  const timer = setTimeout(callback, delayMs);
  return () => clearTimeout(timer);
}

async function defaultResolve(
  hostname: string,
  family: 4 | 6,
  signal: AbortSignal,
): Promise<string[]> {
  return (await lookupAll(hostname, { family, signal })).map((result) => result.address);
}

/** Dotted-quad IPv4 with every octet in 0–255 (no leading zeros). */
const IPV4_LITERAL =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

/** Return the family of an IP literal, or `null` for a host name. */
function literalFamily(hostname: string): 4 | 6 | null {
  if (IPV4_LITERAL.test(hostname)) return 4;
  if (hostname.includes(':')) return 6;
  return null;
}

function toAddress(ip: string, port: number): Address {
  return ip.includes(':') ? { family: 'ipv6', ip, port } : { family: 'ipv4', ip, port };
}

/** RFC 8305 §4 interleaving: alternate families, starting with `first`. */
function interleave(first: string[], second: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < Math.max(first.length, second.length); i++) {
    if (i < first.length) out.push(first[i]!);
    if (i < second.length) out.push(second[i]!);
  }
  return out;
}

const isV6 = (ip: string) => ip.includes(':');

function publish(
  domain: string,
  operation: string,
  phase: string,
  payload: Record<string, unknown>,
): void {
  const t = topic(runtimeTopicName(domain, operation, phase));
  if (t.hasSubscribers) {
    t.publish(
      runtimeEvent(domain, operation, phase, { ...payload, timeUnixNano: Date.now() * 1e6 }),
    );
  }
}

function closeQuietly(socket: { close(): void }): void {
  try {
    socket.close();
  } catch {}
}

interface RaceContext {
  hostname: string;
  port: number;
  signal: AbortSignal;
  attemptDelayMs: number;
  resolutionDelayMs: number;
  resolve: NonNullable<DialOptions['resolve']>;
  connect: NonNullable<DialOptions['connect']>;
  schedule: NonNullable<DialOptions['schedule']>;
  baseId: string;
  correlation: { requestId?: string; hop?: number };
}

/**
 * Resolve and race TCP connection attempts. Resolves with the first socket to
 * connect; every other socket is closed and pending DNS is cancelled.
 */
function raceConnect(ctx: RaceContext): Promise<Socket> {
  return new Promise<Socket>((resolveDial, rejectDial) => {
    const dnsAbort = new AbortController();
    const queue: string[] = [];
    let v6: string[] | null = null;
    let v4: string[] | null = null;
    let v6Error: unknown = null;
    let v4Error: unknown = null;
    let started = false;
    let settled = false;
    let inflight = 0;
    let attempts = 0;
    const attemptErrors: unknown[] = [];
    const attemptAborts = new Set<AbortController>();
    let lastWasV6 = false;
    let attemptTimerArmed = false;
    let cancelAttemptTimerFn = () => {};
    const cancelAttemptTimer = () => {
      attemptTimerArmed = false;
      cancelAttemptTimerFn();
    };
    const armAttemptTimer = () => {
      if (attemptTimerArmed || settled || queue.length === 0) return;
      attemptTimerArmed = true;
      cancelAttemptTimerFn = ctx.schedule(startNext, ctx.attemptDelayMs);
    };
    let cancelResolutionTimer = () => {};
    const lookupId = `dns-${ctx.baseId}`;
    const literal = literalFamily(ctx.hostname);
    // True between the lookup's start and its end or error, so a dial that
    // settles mid-resolution (abort, timeout) still closes the span.
    let lookupOpen = false;
    const endLookup = (phase: 'end' | 'error', fields: Record<string, unknown>) => {
      if (!lookupOpen) return;
      lookupOpen = false;
      publish('dns', 'lookup', phase, {
        lookupId,
        ...ctx.correlation,
        hostname: ctx.hostname,
        ...fields,
      });
    };

    const finish = (error: unknown, socket?: Socket) => {
      if (settled) return;
      settled = true;
      cancelAttemptTimer();
      cancelResolutionTimer();
      stopAbort();
      dnsAbort.abort();
      if (socket === undefined) endLookup('error', { error });
      // Losing attempts still connecting are abandoned rather than left to
      // finish and be closed: their descriptors close now.
      const reason = socket !== undefined ? new Error('dial: another attempt won') : error;
      for (const attempt of attemptAborts) attempt.abort(reason);
      attemptAborts.clear();
      if (socket !== undefined) resolveDial(socket);
      else rejectDial(error);
    };
    const stopAbort = onAbort(ctx.signal, (reason) => finish(reason));
    if (settled) return;

    const dnsDone = () => literal !== null || (v6 !== null && v4 !== null);
    const failIfExhausted = () => {
      if (settled || inflight > 0 || queue.length > 0 || !dnsDone()) return;
      if (attempts > 0) return finish(attemptsFailed());
      const error =
        v4Error ??
        v6Error ??
        Object.assign(new Error(`dial: no addresses for '${ctx.hostname}'`), {
          code: 'ENOTFOUND',
          hostname: ctx.hostname,
        });
      endLookup('error', { error });
      finish(error);
    };

    const attemptsFailed = (): unknown => {
      if (attemptErrors.length === 1) return attemptErrors[0];
      const last = attemptErrors.at(-1) as { code?: unknown } | undefined;
      const detail = attemptErrors
        .map((error) => (error instanceof Error ? error.message : String(error)))
        .join('; ');
      return Object.assign(
        new AggregateError(
          attemptErrors,
          `dial: all ${attemptErrors.length} attempts to ${ctx.hostname}:${ctx.port} failed: ${detail}`,
          { cause: last },
        ),
        last?.code !== undefined ? { code: last.code } : {},
      );
    };

    const startNext = () => {
      cancelAttemptTimer();
      if (settled) return;
      const ip = queue.shift();
      if (ip === undefined) return failIfExhausted();
      const attempt = ++attempts;
      lastWasV6 = isV6(ip);
      const connectId = attempt === 1 ? `socket-${ctx.baseId}` : `socket-${ctx.baseId}-${attempt}`;
      inflight++;
      publish('socket', 'connect', 'start', {
        connectId,
        ...ctx.correlation,
        host: ip,
        port: ctx.port,
        transport: 'tcp',
      });
      const attemptAbort = new AbortController();
      attemptAborts.add(attemptAbort);
      let attemptPromise: Promise<Socket>;
      try {
        attemptPromise = ctx.connect(toAddress(ip, ctx.port), attemptAbort.signal);
      } catch (error) {
        attemptPromise = Promise.reject(error);
      }
      attemptPromise.then(
        (socket) => {
          inflight--;
          attemptAborts.delete(attemptAbort);
          publish('socket', 'connect', 'end', {
            connectId,
            ...ctx.correlation,
            host: ip,
            port: ctx.port,
            transport: 'tcp',
          });
          if (settled) return closeQuietly(socket);
          finish(null, socket);
        },
        (error) => {
          inflight--;
          attemptAborts.delete(attemptAbort);
          if (!settled) attemptErrors.push(error);
          publish('socket', 'connect', 'error', {
            connectId,
            ...ctx.correlation,
            host: ip,
            port: ctx.port,
            transport: 'tcp',
            error,
          });
          // §5: a failed attempt starts the next one without waiting.
          if (!settled) startNext();
        },
      );
      armAttemptTimer();
    };

    const begin = () => {
      if (started || settled) return;
      started = true;
      cancelResolutionTimer();
      queue.push(...interleave(v6 ?? [], v4 ?? []));
      // An empty start only happens once both lookups have answered;
      // failIfExhausted() then publishes the lookup error exactly once.
      if (queue.length === 0) return failIfExhausted();
      endLookup('end', {
        address: queue[0],
        family: queue[0]!.includes(':') ? 6 : 4,
      });
      startNext();
    };

    /**
     * Merge addresses that arrive after attempts started (§3), keeping the
     * family alternation going from the last attempted address.
     */
    const addLate = (ips: string[]) => {
      if (settled || ips.length === 0) return;
      const all = [...queue, ...ips];
      const v6s = all.filter(isV6);
      const v4s = all.filter((ip) => !isV6(ip));
      queue.length = 0;
      queue.push(...(lastWasV6 ? interleave(v4s, v6s) : interleave(v6s, v4s)));
      if (inflight === 0) startNext();
      else armAttemptTimer();
    };

    // Literals still report a (zero-cost) lookup so DNS spans and metrics
    // see every dial, matching `fino:net/dns` lookup() of a literal.
    publish('dns', 'lookup', 'start', { lookupId, ...ctx.correlation, hostname: ctx.hostname });
    lookupOpen = true;
    if (literal !== null) {
      if (literal === 6) v6 = [ctx.hostname];
      else v4 = [ctx.hostname];
      begin();
      return;
    }

    const lookup = (family: 4 | 6): Promise<string[]> =>
      ctx.resolve(ctx.hostname, family, dnsAbort.signal).then(
        (ips) => ips,
        (error) => {
          if (family === 6) v6Error = error;
          else v4Error = error;
          return [];
        },
      );
    lookup(6).then((ips) => {
      v6 = ips;
      if (started) addLate(ips);
      // An empty AAAA answer starts nothing: wait for A rather than report a
      // failed lookup while it is still pending.
      else if (ips.length > 0 || v4 !== null) begin();
      failIfExhausted();
    });
    lookup(4).then((ips) => {
      v4 = ips;
      if (started) {
        addLate(ips);
        failIfExhausted();
      } else if (v6 !== null) {
        begin();
      } else if (ips.length === 0) {
        // Nothing to start with yet; wait for AAAA.
      } else {
        cancelResolutionTimer = ctx.schedule(begin, ctx.resolutionDelayMs);
      }
    });
  });
}

/**
 * Open a TCP (or, with `tls`, TLS) connection to `hostname:port` using RFC 8305
 * Happy Eyeballs. See the module documentation for the full contract.
 */
export async function dial(options: DialOptions): Promise<Socket | TlsSocket> {
  const hostname =
    options.hostname.startsWith('[') && options.hostname.endsWith(']')
      ? options.hostname.slice(1, -1)
      : options.hostname;
  const trace = options.trace ?? {};
  const baseId = trace.id ?? `dial-${++_dialSeq}`;
  const correlation = {
    ...(trace.requestId !== undefined ? { requestId: trace.requestId } : {}),
    ...(trace.hop !== undefined ? { hop: trace.hop } : {}),
  };
  if (options.signal?.aborted) throw options.signal.reason;
  // An expired budget fails before any effect, even for an IP literal whose
  // connect could otherwise complete before a zero-delay timer fires.
  if (options.timeoutMs !== undefined && options.timeoutMs <= 0) {
    throw timeoutError(options.timeoutMessage ?? 'connection timeout');
  }
  const scope = abortScope({
    signal: options.signal ?? null,
    ...(options.timeoutMs !== undefined
      ? {
          timeoutMs: options.timeoutMs,
          timeoutReason: timeoutError(options.timeoutMessage ?? 'connection timeout'),
        }
      : {}),
  });
  try {
    const noDelay = options.noDelay;
    const socket = await raceConnect({
      hostname,
      port: options.port,
      signal: scope.signal,
      attemptDelayMs: options.attemptDelayMs ?? DEFAULT_ATTEMPT_DELAY_MS,
      resolutionDelayMs: options.resolutionDelayMs ?? DEFAULT_RESOLUTION_DELAY_MS,
      resolve: options.resolve ?? defaultResolve,
      connect:
        options.connect ??
        ((address, signal) =>
          Socket.connect(address, noDelay === undefined ? { signal } : { noDelay, signal })),
      schedule: options.schedule ?? defaultSchedule,
      baseId,
      correlation,
    });
    const tls = options.tls;
    if (tls === undefined || tls === null) return socket;
    return await upgradeTls(socket, {
      hostname,
      port: options.port,
      tls,
      signal: scope.signal,
      trace: { ...correlation, id: baseId },
    });
  } finally {
    scope.dispose();
  }
}

/** Options for `upgradeTls()`. */
export interface UpgradeTlsOptions {
  /** Host name verified against the certificate unless `tls` names another. */
  hostname: string;
  /** Peer port, reported on telemetry events. */
  port: number;
  /** TLS options; `servername`/`hostname` override `hostname` for SNI and verification. */
  tls?: DialTlsOptions | null | undefined;
  /** Abandons the handshake with the signal's reason. */
  signal?: AbortSource | null | undefined;
  /** Handshake deadline in milliseconds; none when omitted. */
  timeoutMs?: number | undefined;
  /** Message of the `TimeoutError` raised when `timeoutMs` expires. */
  timeoutMessage?: string | undefined;
  /** Correlation fields; the handshake event id is `tls-<id>`. */
  trace?: DialTrace | undefined;
}

/**
 * Run a client TLS handshake on a connected socket, publishing the
 * `tls:handshake` topics. Used by `dial()` and by in-band upgrades such as
 * SMTP STARTTLS.
 *
 * On failure, abort, or timeout the plain socket is closed. An abort settles
 * the handshake at once, even when the peer has stalled mid-handshake.
 */
export async function upgradeTls(socket: Socket, options: UpgradeTlsOptions): Promise<TlsSocket> {
  const tls = options.tls ?? {};
  const servername = tls.servername ?? tls.hostname ?? options.hostname;
  const trace = options.trace ?? {};
  const correlation = {
    ...(trace.requestId !== undefined ? { requestId: trace.requestId } : {}),
    ...(trace.hop !== undefined ? { hop: trace.hop } : {}),
  };
  const handshakeId = `tls-${trace.id ?? `dial-${++_dialSeq}`}`;
  publish('tls', 'handshake', 'start', {
    handshakeId,
    ...correlation,
    hostname: servername,
    port: options.port,
  });
  const tlsOptions: Record<string, unknown> = { hostname: servername, servername };
  for (const [key, value] of Object.entries(tls)) {
    if (value !== undefined && key !== 'hostname' && key !== 'servername') tlsOptions[key] = value;
  }
  // The handshake honours the signal and deadline: on abort it withdraws its
  // readiness watch, frees the SSL objects, and rejects, leaving the TCP
  // socket ours to close.
  const scope = abortScope({
    signal: options.signal ?? null,
    ...(options.timeoutMs !== undefined
      ? {
          timeoutMs: options.timeoutMs,
          timeoutReason: timeoutError(options.timeoutMessage ?? 'TLS handshake timeout'),
        }
      : {}),
  });
  tlsOptions.signal = scope.signal;
  try {
    const secured = await TlsSocket.upgrade(socket, tlsOptions as TlsConnectOptions);
    publish('tls', 'handshake', 'end', {
      handshakeId,
      ...correlation,
      hostname: servername,
      port: options.port,
      protocol: 'tls',
    });
    return secured;
  } catch (error) {
    closeQuietly(socket);
    publish('tls', 'handshake', 'error', {
      handshakeId,
      ...correlation,
      hostname: servername,
      port: options.port,
      error,
    });
    throw error;
  } finally {
    scope.dispose();
  }
}
