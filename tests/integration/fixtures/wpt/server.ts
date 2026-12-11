/**
 * Opt-in WPT server harness and `.sub` template substitution utilities.
 *
 * Supports running server-backed and `.sub` WPT suites against either an
 * already-running server (`FINO_WPT_ORIGIN`) or a managed local `wpt serve`
 * process (`FINO_WPT_SERVER=1`). Default offline WPT runs do not start any
 * server or require network access.
 */
import { env, Process, SIGKILL, SIGTERM } from 'fino:process';
import { join } from 'fino:file/path';

/** Port table mirroring WPT `wptserve` configuration keys. */
export type WptServerPorts = Record<string, readonly number[]>;

/** Configuration used for `.sub` template expansion and `location` URLs. */
export interface WptServerConfig {
  /** Primary WPT host name (`{{host}}`), defaulting to `'web-platform.test'`. */
  host: string;
  /** Alternate host map (`{{hosts[alt][...]}}`). */
  alternateHosts: Readonly<Record<string, string>>;
  /** Port arrays keyed by WPT scheme/protocol name (`http`, `https`, `ws`, `wss`, `h2`, `webtransport-h3`). */
  ports: WptServerPorts;
  /** Default scheme when `FINO_WPT_ORIGIN` specifies one. */
  defaultScheme?: 'http' | 'https';
}

/** Resolved runtime server-mode settings derived from environment variables. */
export interface WptServerMode {
  /** True when either `FINO_WPT_SERVER=1` or `FINO_WPT_ORIGIN` is configured. */
  enabled: boolean;
  /** Explicit server origin from `FINO_WPT_ORIGIN`, or `null` when unset. */
  origin: string | null;
  /** True when `FINO_WPT_SERVER=1` was requested without an external `FINO_WPT_ORIGIN`. */
  autoSpawn: boolean;
  /** Effective host and port configuration for `.sub` expansion and `location`. */
  config: WptServerConfig;
}

/** Context passed to `substituteWptTemplate()`. */
export interface WptSubstitutionContext {
  config: WptServerConfig;
  /** Request scheme without trailing colon (`'http'` or `'https'`). */
  scheme?: 'http' | 'https';
  /** Active location URL string or `URL` (used for `{{location[...]}}` and `{{GET[...]}}`). */
  locationUrl?: string | URL;
  /** Optional query string or variant (e.g. `'?encoding=utf-8'`). */
  query?: string;
  /** Optional request header values for `{{headers[...]}}`. */
  headers?: Readonly<Record<string, string>>;
  /** Optional UUID generator override for deterministic tests. */
  uuid?: () => string;
}

/** Options for starting or connecting to a WPT server via `startWptServer()`. */
export interface StartWptServerOptions {
  /** Root directory of the WPT checkout (used when spawning `<wptRoot>/wpt serve`). */
  wptRoot: string;
  /** Optional environment variables map (defaults to `fino:process` `env`). */
  vars?: Record<string, string | undefined>;
  /** Explicit origin to connect to without spawning a server. */
  origin?: string;
  /** Override command executable when spawning a managed server (primarily for tests). */
  command?: string;
  /** Override command arguments when spawning a managed server (primarily for tests). */
  args?: readonly string[];
  /** Readiness poll timeout in milliseconds (defaults to `15_000`). */
  readyTimeoutMs?: number;
  /** Readiness poll interval in milliseconds (defaults to `100`). */
  pollIntervalMs?: number;
  /** Relative path to probe for readiness (defaults to `'/'`). */
  probePath?: string;
}

/** Handle to an active WPT server (external or managed subprocess). */
export interface WptServerHandle extends AsyncDisposable {
  /** Base HTTP origin of the active WPT server (no trailing slash). */
  readonly origin: string;
  /** Effective substitution and location configuration for this server. */
  readonly config: WptServerConfig;
  /** True when this handle owns a spawned child process that `stop()` will terminate. */
  readonly managed: boolean;
  /** Stop the managed server process (no-op for external servers). */
  stop(): Promise<void>;
}

const DEFAULT_WPT_PORTS: WptServerPorts = {
  http: [8000, 8001],
  'http-local': [8000],
  'http-public': [8000],
  https: [8443, 8444],
  'https-local': [8443],
  'https-public': [8443],
  h2: [9000],
  ws: [8888],
  wss: [8889],
  'webtransport-h3': [11000],
};

const DEFAULT_ALTERNATE_HOSTS: Readonly<Record<string, string>> = {
  alt: 'not-web-platform.test',
};

const SERVER_GATED_SKIP_REASONS = new Set([
  'requires upstream WPT server and host setup',
  'requires WPT server .sub preprocessing',
]);

/** Return true when a manifest skip reason is solely due to missing WPT server infrastructure. */
export function isServerGatedSkipReason(reason: string | null): boolean {
  return reason !== null && SERVER_GATED_SKIP_REASONS.has(reason);
}

/** Return true when a WPT file path or query requests `.sub` template substitution. */
export function isSubTemplatePath(path: string): boolean {
  const [pathname, query = ''] = path.split('?', 2);
  if (pathname!.includes('.sub.')) return true;
  return /(?:^|&)pipe=[^&]*\bsub\b/.test(query);
}

/** Create a fresh default `WptServerConfig` matching upstream `wpt serve` defaults. */
export function defaultWptServerConfig(): WptServerConfig {
  const ports: Record<string, readonly number[]> = {};
  for (const [key, list] of Object.entries(DEFAULT_WPT_PORTS)) {
    ports[key] = [...list];
  }
  return {
    host: 'web-platform.test',
    alternateHosts: { ...DEFAULT_ALTERNATE_HOSTS },
    ports,
  };
}

function defaultPortForScheme(scheme: string): number {
  return scheme === 'https' || scheme === 'wss' ? 443 : 80;
}

function parsePortOverrides(raw: string | undefined): WptServerPorts {
  if (raw === undefined || raw.trim().length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid FINO_WPT_PORTS JSON: ${detail}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      'Invalid FINO_WPT_PORTS: expected a JSON object mapping protocol names to port arrays',
    );
  }
  const out: Record<string, readonly number[]> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    const list = Array.isArray(value) ? value : [value];
    const nums = list.map((item) => Number(item));
    if (nums.some((n) => !Number.isInteger(n) || n <= 0 || n > 65535)) {
      throw new Error(`Invalid FINO_WPT_PORTS entry for '${key}': expected port numbers 1..65535`);
    }
    out[key] = nums;
  }
  return out;
}

/**
 * Resolve opt-in WPT server mode from environment variables:
 * - `FINO_WPT_ORIGIN`: connect to an already-running server at this origin (e.g. `http://127.0.0.1:8000`).
 * - `FINO_WPT_SERVER=1`: enable server mode and spawn local `wpt serve` when `FINO_WPT_ORIGIN` is unset.
 * - `FINO_WPT_PORTS`: optional JSON object overriding port arrays (e.g. `{"http":[8000,8001],"ws":[8888]}`).
 */
export function resolveWptServerMode(
  vars: Record<string, string | undefined> = env,
): WptServerMode {
  const config = defaultWptServerConfig();
  const overrides = parsePortOverrides(vars.FINO_WPT_PORTS);
  for (const [key, list] of Object.entries(overrides)) {
    config.ports[key] = list;
  }

  const rawOrigin = vars.FINO_WPT_ORIGIN?.trim() ?? '';
  const serverFlag = vars.FINO_WPT_SERVER === '1' || vars.FINO_WPT_SERVER === 'true';

  if (rawOrigin.length > 0) {
    let parsed: URL;
    try {
      parsed = new URL(rawOrigin);
    } catch {
      throw new Error(`Invalid FINO_WPT_ORIGIN URL: '${rawOrigin}'`);
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`FINO_WPT_ORIGIN must use http: or https:, got '${parsed.protocol}'`);
    }
    const scheme = parsed.protocol === 'https:' ? 'https' : 'http';
    const port = parsed.port.length > 0 ? Number(parsed.port) : defaultPortForScheme(scheme);
    config.host = parsed.hostname;
    config.defaultScheme = scheme;
    if (overrides[scheme] === undefined) {
      const existing = config.ports[scheme] ?? [port];
      config.ports[scheme] = [port, ...existing.slice(1)];
    }
    return {
      enabled: true,
      origin: parsed.origin,
      autoSpawn: false,
      config,
    };
  }

  return {
    enabled: serverFlag,
    origin: null,
    autoSpawn: serverFlag,
    config,
  };
}

/**
 * Build the `location` URL for a WPT test entry.
 *
 * In offline mode, preserves the legacy `http(s)://web-platform.test/<path><variant>`
 * URL. In server mode, points to the configured server host and port (or explicit
 * `FINO_WPT_ORIGIN`).
 */
export function buildWptLocationUrl(
  testPath: string,
  variant: string,
  mode?: Pick<WptServerMode, 'enabled' | 'origin' | 'config'>,
): URL {
  const normalizedPath = testPath.startsWith('/') ? testPath : `/${testPath}`;
  const isHttpsTest = /\.https(?:\.|$)/.test(testPath);

  if (mode === undefined || !mode.enabled) {
    const scheme = isHttpsTest ? 'https' : 'http';
    return new URL(`${scheme}://web-platform.test${normalizedPath}${variant}`);
  }

  if (mode.origin !== null && (!isHttpsTest || mode.config.defaultScheme === 'https')) {
    return new URL(`${normalizedPath}${variant}`, `${mode.origin}/`);
  }

  const scheme: 'http' | 'https' = isHttpsTest ? 'https' : (mode.config.defaultScheme ?? 'http');
  const port = mode.config.ports[scheme]?.[0] ?? defaultPortForScheme(scheme);
  const portPart = port === defaultPortForScheme(scheme) ? '' : `:${port}`;
  const hostPart = mode.config.host.includes(':') ? `[${mode.config.host}]` : mode.config.host;
  return new URL(`${scheme}://${hostPart}${portPart}${normalizedPath}${variant}`);
}

function encodeDomainHost(subdomain: string, baseHost: string): string {
  const combined = subdomain.length > 0 ? `${subdomain}.${baseHost}` : baseHost;
  try {
    return new URL(`http://${combined}/`).hostname;
  } catch {
    return combined;
  }
}

function lookupHeader(headers: Readonly<Record<string, string>> | undefined, name: string): string {
  if (headers === undefined) return '';
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return '';
}

/**
 * Expand WPT `.sub` template placeholders (`{{host}}`, `{{domains[...]}}`,
 * `{{hosts[...][...]}}`, `{{ports[...][...]}}`, `{{location[...]}}`,
 * `{{GET[...]}}`, `{{headers[...]}}`, `{{uuid()}}`).
 *
 * Unknown `{{...}}` tokens are preserved verbatim.
 */
export function substituteWptTemplate(source: string, context: WptSubstitutionContext): string {
  if (!source.includes('{{')) return source;

  const { config } = context;
  let locUrl: URL;
  if (context.locationUrl instanceof URL) {
    locUrl = context.locationUrl;
  } else if (typeof context.locationUrl === 'string' && context.locationUrl.length > 0) {
    locUrl = new URL(context.locationUrl);
  } else {
    const scheme = context.scheme ?? config.defaultScheme ?? 'http';
    const port = config.ports[scheme]?.[0] ?? defaultPortForScheme(scheme);
    const portPart = port === defaultPortForScheme(scheme) ? '' : `:${port}`;
    const hostPart = config.host.includes(':') ? `[${config.host}]` : config.host;
    locUrl = new URL(`${scheme}://${hostPart}${portPart}/${context.query ?? ''}`);
  }

  const scheme = context.scheme ?? (locUrl.protocol === 'https:' ? 'https' : 'http');
  const querySource = context.query !== undefined ? context.query : locUrl.search;
  const queryParams = new URLSearchParams(
    querySource.startsWith('?') ? querySource.slice(1) : querySource,
  );
  const makeUuid = context.uuid ?? (() => crypto.randomUUID());

  return source.replace(/\{\{([^}]+)\}\}/g, (full, rawExpr: string) => {
    const expr = rawExpr.trim();

    if (expr === 'host') {
      return config.host;
    }
    if (expr === 'uuid()') {
      return makeUuid();
    }

    const domainMatch = /^domains\[([^\]]*)\]$/.exec(expr);
    if (domainMatch !== null) {
      return encodeDomainHost(domainMatch[1]!.trim(), config.host);
    }

    const hostsMatch = /^hosts\[([^\]]*)\]\[([^\]]*)\]$/.exec(expr);
    if (hostsMatch !== null) {
      const hostKey = hostsMatch[1]!.trim();
      const subKey = hostsMatch[2]!.trim();
      const baseHost =
        hostKey.length === 0 ? config.host : (config.alternateHosts[hostKey] ?? config.host);
      return encodeDomainHost(subKey, baseHost);
    }

    const portsMatch = /^ports\[([^\]]+)\]\[(\d+)\]$/.exec(expr);
    if (portsMatch !== null) {
      const proto = portsMatch[1]!.trim();
      const index = Number(portsMatch[2]!);
      const port = config.ports[proto]?.[index];
      return port !== undefined ? String(port) : '';
    }

    const locationMatch = /^location\[([^\]]+)\]$/.exec(expr);
    if (locationMatch !== null) {
      const field = locationMatch[1]!.trim();
      if (field === 'scheme') return scheme;
      if (field === 'host') return locUrl.host;
      if (field === 'hostname') return locUrl.hostname;
      if (field === 'port') return locUrl.port;
      if (field === 'server') return locUrl.origin;
      return full;
    }

    const getMatch = /^GET\[([^\]]+)\]$/.exec(expr);
    if (getMatch !== null) {
      return queryParams.get(getMatch[1]!.trim()) ?? '';
    }

    const headersMatch = /^headers\[([^\]]+)\]$/.exec(expr);
    if (headersMatch !== null) {
      return lookupHeader(context.headers, headersMatch[1]!.trim());
    }

    return full;
  });
}

async function probeServerOrigin(origin: string, probePath: string): Promise<boolean> {
  try {
    const url = new URL(probePath, `${origin}/`).href;
    const response = await fetch(url);
    await response.arrayBuffer();
    return true;
  } catch {
    return false;
  }
}

function waitWithTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForServerReady(
  origin: string,
  probePath: string,
  timeoutMs: number,
  pollIntervalMs: number,
  exited?: () => { done: boolean; code?: number | null },
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (exited !== undefined) {
      const state = exited();
      if (state.done) {
        throw new Error(
          `WPT server process exited before becoming ready at ${origin} (exit code ${state.code ?? 'unknown'})`,
        );
      }
    }
    if (await probeServerOrigin(origin, probePath)) return;
    await sleep(pollIntervalMs);
  }
  throw new Error(`Timed out waiting for WPT server at ${origin} after ${timeoutMs}ms`);
}

async function drainReadable(readable: AsyncIterable<Uint8Array>): Promise<void> {
  try {
    for await (const _chunk of readable) {
      // Drain pipe to prevent child process blocking on stdout/stderr buffers.
    }
  } catch {
    // Ignore close/abort errors during teardown.
  }
}

/**
 * Connect to an existing WPT server or spawn a managed `wpt serve` subprocess.
 *
 * Call `handle.stop()` (or use `await using`) to terminate any spawned process.
 */
export async function startWptServer(options: StartWptServerOptions): Promise<WptServerHandle> {
  const vars = options.vars ?? env;
  const effectiveVars =
    options.origin !== undefined ? { ...vars, FINO_WPT_ORIGIN: options.origin } : vars;
  const mode = resolveWptServerMode(effectiveVars);
  const probePath = options.probePath ?? '/';
  const readyTimeoutMs = options.readyTimeoutMs ?? 15_000;
  const pollIntervalMs = options.pollIntervalMs ?? 100;

  if (mode.origin !== null && options.command === undefined) {
    const ready = await probeServerOrigin(mode.origin, probePath);
    if (!ready) {
      throw new Error(
        `Configured FINO_WPT_ORIGIN (${mode.origin}) is not reachable at ${probePath}. Start the WPT server first or verify the origin.`,
      );
    }
    const origin = mode.origin;
    const handle: WptServerHandle = {
      origin,
      config: mode.config,
      managed: false,
      async stop() {},
      async [Symbol.asyncDispose]() {},
    };
    return handle;
  }

  const httpPort = mode.config.ports.http?.[0] ?? 8000;
  const hostPart = mode.config.host.includes(':') ? `[${mode.config.host}]` : mode.config.host;
  const origin = mode.origin ?? `http://${hostPart}:${httpPort}`;
  const command = options.command ?? join(options.wptRoot, 'wpt').toString();
  const args = options.args ? [...options.args] : ['serve', '--no-h2'];

  const proc = new Process(command, args, {
    cwd: options.wptRoot,
    env: vars as Record<string, string>,
  });
  proc.stdin.close();
  const stdoutDrain = drainReadable(proc.stdout);
  const stderrDrain = drainReadable(proc.stderr);

  let exitState: { done: boolean; code?: number | null } = { done: false };
  const waitPromise = proc.wait().then(
    (status) => {
      exitState = { done: true, code: status.code };
      return status;
    },
    () => {
      exitState = { done: true };
      return { code: -1 };
    },
  );

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (!exitState.done) {
      try {
        proc.kill(SIGTERM);
      } catch {
        // Process already exited.
      }
      await waitWithTimeout(waitPromise, 3000);
      if (!exitState.done) {
        try {
          proc.kill(SIGKILL);
        } catch {
          // Process already exited.
        }
        await waitWithTimeout(waitPromise, 1000);
      }
    }
    await Promise.all([stdoutDrain, stderrDrain]);
  };

  try {
    await waitForServerReady(origin, probePath, readyTimeoutMs, pollIntervalMs, () => exitState);
  } catch (err) {
    await stop();
    throw err;
  }

  return {
    origin,
    config: mode.config,
    managed: true,
    stop,
    async [Symbol.asyncDispose]() {
      await stop();
    },
  };
}
