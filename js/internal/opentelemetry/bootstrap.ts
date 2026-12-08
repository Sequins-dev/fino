/**
 * internal/opentelemetry/bootstrap — internal runtime module.
 *
 * Creates the OpenTelemetry runtime used by CLI script execution when
 * `--otlp-endpoint` or `OTEL_EXPORTER_OTLP_ENDPOINT` is supplied. It configures
 * OTLP/HTTP JSON export, resource attributes, runtime instrumentations,
 * processors, readers, and a shutdown hook that flushes providers before the
 * CLI exits.
 *
 * The release baseline covers built-in HTTP server, fetch, DNS, socket, TLS,
 * and trace-topic instrumentations plus OTLP/HTTP JSON export. `OTEL_EXPORTER_OTLP_ENDPOINT`,
 * per-signal endpoint env vars, comma-separated `OTEL_EXPORTER_OTLP_HEADERS`,
 * `OTEL_EXPORTER_OTLP_COMPRESSION=none|gzip`, `OTEL_RESOURCE_ATTRIBUTES`, and
 * `OTEL_SERVICE_NAME` are supported for CLI bootstrap. OTLP protobuf/gRPC,
 * auto-discovery of third-party instrumentation packages, and upstream Node SDK
 * bootstrap parity are intentionally outside this module.
 *
 * This module is not meant to be imported by application code. The CLI calls
 * `createCliOtelRuntime` once during startup when an OTLP endpoint is present;
 * the returned providers are installed as the process-wide OpenTelemetry
 * runtime and the module registers its own shutdown hook to flush pending
 * telemetry before exit. There is no teardown API to call yourself.
 *
 * ```ts no_run
 *   import { createCliOtelRuntime } from 'internal:opentelemetry/bootstrap';
 *
 *   const endpoint = process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? 'http://127.0.0.1:4318';
 *   const { tracerProvider, loggerProvider, meterProvider } =
 *     await createCliOtelRuntime(endpoint, 'server.ts');
 *
 *   const tracer = tracerProvider.getTracer('cli');
 *   const span = tracer.startSpan('startup');
 *   span.end();
 * ```
 *
 * OpenTelemetry OTLP/HTTP specification: https://opentelemetry.io/docs/specs/otlp/
 *
 * @internal
 */
import { cwd, env } from '../../process.ts';
import { DiskFileSystem } from '../../file/fs.ts';
import {
  BatchLogRecordProcessor,
  BatchSpanProcessor,
  defaultInstrumentations,
  LoggerProvider,
  MeterProvider,
  OtelSDK,
  OTLPHttpJsonExporter,
  PeriodicMetricReader,
  Resource,
  TracerProvider,
} from '../../opentelemetry.ts';
import { registerShutdownHook } from '../shutdown.ts';
import { sanitizeTraceCarrier } from '../diagnostics.ts';
import { setProcessRootTelemetryContext } from './common.ts';
import type { TextMapPropagator } from './common.ts';
/**
 * Join the launching process's trace: when the environment carries a valid
 * `TRACEPARENT` (and optionally `TRACESTATE`), the OpenTelemetry environment
 * carrier, make it the parent of this process's root spans. The inherited
 * environment is untrusted input, so only a validated traceparent and a
 * bounded tracestate are adopted. Returns whether a context was adopted.
 *
 * ```ts no_run
 * import { adoptEnvironmentTraceContext } from 'internal:opentelemetry/bootstrap';
 *
 * adoptEnvironmentTraceContext({ TRACEPARENT: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01' }, sdk.propagator);
 * ```
 *
 * @internal
 */
export function adoptEnvironmentTraceContext(
  environment: Record<string, string | undefined>,
  propagator: TextMapPropagator,
): boolean {
  const carrier = sanitizeTraceCarrier({
    traceparent: environment.TRACEPARENT,
    tracestate: environment.TRACESTATE,
  });
  if (carrier === undefined) return false;
  const context = propagator.extract(carrier);
  if (!context?.traceId || !context.spanId) return false;
  setProcessRootTelemetryContext({
    traceId: context.traceId,
    spanId: context.spanId,
    traceFlags: context.traceFlags ?? 1,
    ...(context.traceState ? { traceState: context.traceState } : {}),
  });
  return true;
}
function logOtelDebug(prefix: string, value: unknown): void {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  console.error(`[otel] ${prefix}: ${text}`);
}
function inferServiceName(script: string): string {
  const trimmed = String(script || '').trim();
  if (!trimmed) return 'unknown_service';
  const normalized = trimmed.replace(/[?#].*$/, '').replace(/\/+$/, '');
  const parts = normalized.split(/[/:]/).filter(Boolean);
  const last = parts.at(-1) || '';
  const basename = last.replace(/\.[^.]+$/, '');
  return basename || 'unknown_service';
}
const fs = new DiskFileSystem();
function envString(key: string): string {
  const value = env[key];
  return typeof value === 'string' ? value.trim() : '';
}
function parseCommaKeyValues(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of text.split(',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const separator = trimmed.indexOf('=');
    if (separator <= 0) continue;
    const key = trimmed.slice(0, separator).trim();
    const value = trimmed.slice(separator + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}
function envSignalEndpoints(): {
  traces?: string;
  logs?: string;
  metrics?: string;
} {
  const endpoints: {
    traces?: string;
    logs?: string;
    metrics?: string;
  } = {};
  const traces = envString('OTEL_EXPORTER_OTLP_TRACES_ENDPOINT');
  const logs = envString('OTEL_EXPORTER_OTLP_LOGS_ENDPOINT');
  const metrics = envString('OTEL_EXPORTER_OTLP_METRICS_ENDPOINT');
  if (traces) endpoints.traces = traces;
  if (logs) endpoints.logs = logs;
  if (metrics) endpoints.metrics = metrics;
  return endpoints;
}
function envHeaders(): Record<string, string> {
  const text = envString('OTEL_EXPORTER_OTLP_HEADERS');
  return text ? parseCommaKeyValues(text) : {};
}
function envCompression(): 'gzip' | null {
  const value = envString('OTEL_EXPORTER_OTLP_COMPRESSION').toLowerCase();
  if (!value || value === 'none') return null;
  if (value === 'gzip') return 'gzip';
  throw new TypeError('OTEL_EXPORTER_OTLP_COMPRESSION must be "none" or "gzip"');
}
function exportIntervalMs(): number {
  const value = envString('FINO_OTEL_EXPORT_INTERVAL_MS');
  if (!value) return 1e3;
  const interval = Number(value);
  return Number.isFinite(interval) && interval >= 0 ? interval : 1e3;
}
function envResourceAttributes(): Record<string, unknown> {
  const text = envString('OTEL_RESOURCE_ATTRIBUTES');
  return text ? parseCommaKeyValues(text) : {};
}
async function loadCliResource(script: string): Promise<Resource> {
  const attributes: Record<string, unknown> = {};
  try {
    const pkgText = new TextDecoder().decode(await fs.readFile(`${cwd()}/package.json`));
    const pkg = JSON.parse(pkgText);
    if (typeof pkg?.name === 'string' && pkg.name.trim())
      attributes['service.name'] = pkg.name.trim();
    if (typeof pkg?.version === 'string' && pkg.version.trim())
      attributes['service.version'] = pkg.version.trim();
  } catch {}
  Object.assign(attributes, envResourceAttributes());
  const serviceName = envString('OTEL_SERVICE_NAME');
  if (serviceName) attributes['service.name'] = serviceName;
  if (!attributes['service.name']) attributes['service.name'] = inferServiceName(script);
  return new Resource(attributes);
}
/**
 * Build and start the tracer, logger, and meter providers for an instrumented CLI script.
 *
 * `endpoint` is the base OTLP/HTTP collector URL; per-signal overrides from
 * `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `..._LOGS_ENDPOINT`, and
 * `..._METRICS_ENDPOINT` are layered on top of it. `script` is the path or
 * specifier of the entry script and is only used to derive a fallback
 * `service.name` when neither `package.json`, `OTEL_RESOURCE_ATTRIBUTES`, nor
 * `OTEL_SERVICE_NAME` supply one. Passing `debug` as true logs every exporter
 * request and response to stderr under the `[otel]` prefix, including request
 * headers and bodies — useful for diagnosing collector connectivity, verbose
 * enough to avoid in production.
 *
 * A single `OTLPHttpJsonExporter` is shared by a `BatchSpanProcessor`, a
 * `BatchLogRecordProcessor`, and a `PeriodicMetricReader`. The batch delay and
 * metric interval both come from `FINO_OTEL_EXPORT_INTERVAL_MS` (default 1000ms).
 * Export failures and OTLP partial-success responses are always reported to
 * stderr regardless of `debug`. The full built-in instrumentation set — trace
 * topic, HTTP server, fetch, DNS, socket, TLS, and jobs — is installed and
 * started before this function returns.
 *
 * The whole runtime is driven by an `OtelSDK` instance that is started
 * immediately, and a shutdown hook is registered so the SDK flushes buffered
 * telemetry and stops on process exit; the caller does not manage teardown.
 * The returned object exposes the freshly constructed `tracerProvider`,
 * `loggerProvider`, and `meterProvider` for the CLI to install as the global
 * OpenTelemetry providers.
 *
 * Throws a `TypeError` if `OTEL_EXPORTER_OTLP_COMPRESSION` is set to anything
 * other than `none` or `gzip`. A missing or unreadable `package.json` is not an
 * error — resource discovery silently falls back to the environment and the
 * inferred service name.
 *
 * ```ts no_run
 *   import { createCliOtelRuntime } from 'internal:opentelemetry/bootstrap';
 *
 *   const { tracerProvider, meterProvider } = await createCliOtelRuntime(
 *     'http://127.0.0.1:4318',
 *     '/srv/app/server.ts',
 *     true, // verbose exporter logging
 *   );
 *
 *   const tracer = tracerProvider.getTracer('request');
 *   const meter = meterProvider.getMeter('request');
 *   const requests = meter.createCounter('http.server.requests');
 *
 *   const span = tracer.startSpan('handle');
 *   requests.add(1);
 *   span.end();
 * ```
 *
 * @internal
 */
export async function createCliOtelRuntime(endpoint: string, script: string, debug = false) {
  const exporter = new OTLPHttpJsonExporter({
    endpoint,
    endpoints: envSignalEndpoints(),
    headers: envHeaders(),
    compression: envCompression(),
    onError(error) {
      console.error(`[otel] export to ${endpoint} failed: ${error.message}`);
    },
    onPartialSuccess(result) {
      const details = [
        `rejectedSpans=${result.rejectedSpans || 0}`,
        `rejectedLogs=${result.rejectedLogs || 0}`,
        `rejectedDataPoints=${result.rejectedDataPoints || 0}`,
      ];
      if (result.errorMessage) details.push(`message=${result.errorMessage}`);
      console.error(`[otel] partial success from ${endpoint}: ${details.join(' ')}`);
    },
    onRequest(info) {
      if (!debug) return;
      logOtelDebug(`request ${info.signal} ${info.method} ${info.url}`, {
        headers: info.headers,
        body: info.bodyText || (info.bodyBytes ? `[${info.bodyBytes.byteLength} bytes]` : ''),
      });
    },
    onResponse(info) {
      if (!debug) return;
      logOtelDebug(`response ${info.signal} ${info.status} ${info.url}`, {
        headers: info.headers,
        body: info.bodyText,
      });
    },
  });
  const tracerProvider = new TracerProvider();
  const loggerProvider = new LoggerProvider();
  const meterProvider = new MeterProvider();
  const resource = await loadCliResource(script);
  const intervalMs = exportIntervalMs();
  const sdk = new OtelSDK({
    resource,
    exporters: [exporter],
    spanProcessors: [new BatchSpanProcessor(exporter, { scheduledDelayMillis: intervalMs })],
    logRecordProcessors: [
      new BatchLogRecordProcessor(exporter, { scheduledDelayMillis: intervalMs }),
    ],
    metricReaders: [new PeriodicMetricReader(exporter, { intervalMs })],
    instrumentations: defaultInstrumentations(),
  }).start();
  adoptEnvironmentTraceContext(env as Record<string, string | undefined>, sdk.propagator);
  registerShutdownHook(async () => {
    await sdk.shutdown();
  });
  return {
    tracerProvider,
    loggerProvider,
    meterProvider,
  };
}
