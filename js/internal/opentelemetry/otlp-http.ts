/**
 * internal:opentelemetry/otlp-http — OTLP/HTTP transport, compression, retry, and response parsing.
 *
 * Handles option normalization, signal URL resolution (`/v1/traces`, `/v1/logs`,
 * `/v1/metrics`), optional body compression (`gzip`, `deflate`, `br`),
 * provider-context suppression around outbound `fetch` calls, partial-success
 * JSON parsing, and retry with `Retry-After` support via `fino:retry`.
 *
 * @see https://opentelemetry.io/docs/specs/otlp/#otlphttp
 * @internal
 */
import { brotliAvailable, compress } from 'fino:compress';
import { parseRetryAfter, retry } from 'fino:retry';
import { requireRecord } from './resource.ts';
import type { ExportResult, PartialSuccessResult, RetryOptions } from './types.ts';
import { runWithoutLoggerProvider } from './logs.ts';
import { runWithoutMeterProvider } from './metrics.ts';
import { runWithoutTracerProvider } from './traces.ts';

/** Signal path segment for OTLP/HTTP endpoints. @internal */
export type OtlpSignal = 'traces' | 'logs' | 'metrics';

/** Supported OTLP/HTTP request body encodings. @internal */
export type CompressionKind = 'gzip' | 'deflate' | 'br' | null;

type FetchBody = string | ArrayBufferLike;

/** Configuration accepted by OTLP/HTTP exporters. @internal */
export type OtlpExporterOptions = {
  endpoint?: string;
  endpoints?: {
    traces?: string;
    logs?: string;
    metrics?: string;
  };
  headers?: Record<string, string>;
  timeoutMillis?: number;
  compression?: CompressionKind;
  retry?: RetryOptions;
  onError?: (error: Error) => void;
  onPartialSuccess?: (result: PartialSuccessResult) => void;
  onRequest?: (info: {
    signal: OtlpSignal;
    url: string;
    method: string;
    headers: Record<string, string>;
    contentType: string;
    bodyText?: string;
    bodyBytes?: Uint8Array;
  }) => void;
  onResponse?: (info: {
    signal: OtlpSignal;
    url: string;
    status: number;
    ok: boolean;
    headers: Record<string, string>;
    bodyText: string;
  }) => void;
};

/** Validated and normalized OTLP/HTTP transport configuration. @internal */
export interface NormalizedOtlpOptions {
  baseEndpoint: string;
  signalEndpoints: Record<OtlpSignal, string | undefined>;
  headers: Record<string, string>;
  timeoutMillis: number;
  compression: CompressionKind;
  retry: Required<RetryOptions>;
  onError: ((error: Error) => void) | null;
  onPartialSuccess: ((result: PartialSuccessResult) => void) | null;
  onRequest: OtlpExporterOptions['onRequest'] | null;
  onResponse: OtlpExporterOptions['onResponse'] | null;
}

/** Transport context passed to `postOtlp`. @internal */
export interface OtlpTransportConfig extends NormalizedOtlpOptions {
  /** Returns `true` once the owning exporter has shut down. */
  isShutdown(): boolean;
  /** Aborted by `shutdown()` so a pending retry wait ends immediately. */
  shutdownSignal: AbortSignal;
}

/** Validate and normalize OTLP/HTTP exporter options eagerly. @internal */
export function normalizeOtlpOptions(
  kind: string,
  options: OtlpExporterOptions = {},
  defaultEndpoint: string,
): NormalizedOtlpOptions {
  const baseEndpoint = String(options.endpoint || defaultEndpoint);
  const endpoints = requireRecord(`${kind} endpoints`, options.endpoints);
  const signalEndpoints: Record<OtlpSignal, string | undefined> = {
    traces: undefined,
    logs: undefined,
    metrics: undefined,
  };
  for (const signal of ['traces', 'logs', 'metrics'] as const) {
    if (endpoints[signal] == null) continue;
    if (typeof endpoints[signal] !== 'string' || !String(endpoints[signal]).trim()) {
      throw new TypeError(`${kind} endpoint for ${signal} must be a non-empty string`);
    }
    signalEndpoints[signal] = String(endpoints[signal]);
  }
  const headers = requireRecord(`${kind} headers`, options.headers) as Record<string, string>;
  const timeoutMillis = Math.max(0, Number(options.timeoutMillis || 0));
  if (!Number.isFinite(timeoutMillis)) throw new TypeError(`${kind} timeoutMillis must be finite`);
  const compression = options.compression || null;
  if (compression !== null && !['gzip', 'deflate', 'br'].includes(compression)) {
    throw new TypeError(`${kind} compression must be one of: gzip, deflate, br`);
  }
  const retryConfig = {
    maxAttempts: Math.max(1, Number(options.retry?.maxAttempts || 1)),
    initialBackoffMillis: Math.max(0, Number(options.retry?.initialBackoffMillis || 0)),
  };
  if (
    !Number.isFinite(retryConfig.maxAttempts) ||
    !Number.isFinite(retryConfig.initialBackoffMillis)
  ) {
    throw new TypeError(`${kind} retry options must be finite`);
  }
  return {
    baseEndpoint,
    signalEndpoints,
    headers,
    timeoutMillis,
    compression,
    retry: retryConfig,
    onError: typeof options.onError === 'function' ? options.onError : null,
    onPartialSuccess:
      typeof options.onPartialSuccess === 'function' ? options.onPartialSuccess : null,
    onRequest: typeof options.onRequest === 'function' ? options.onRequest : null,
    onResponse: typeof options.onResponse === 'function' ? options.onResponse : null,
  };
}

const SIGNAL_SUFFIX_RE = /\/v1\/(?:traces|metrics|logs)\/?$/;

/** Resolve the full signal endpoint URL from base endpoint and per-signal overrides. @internal */
export function signalUrl(
  baseEndpoint: string,
  signalEndpoints: Record<OtlpSignal, string | undefined>,
  path: OtlpSignal,
): string {
  if (signalEndpoints[path]) return signalEndpoints[path]!;
  try {
    const parsed = new URL(baseEndpoint);
    if (SIGNAL_SUFFIX_RE.test(parsed.pathname)) return baseEndpoint;
    if (parsed.search || parsed.hash) {
      parsed.pathname = parsed.pathname.replace(/\/$/, '') + `/v1/${path}`;
      return parsed.toString();
    }
  } catch {
    if (SIGNAL_SUFFIX_RE.test(baseEndpoint)) return baseEndpoint;
  }
  return baseEndpoint.replace(/\/$/, '') + `/v1/${path}`;
}

function withoutProviderContexts<R>(fn: () => R): R {
  return runWithoutTracerProvider(() =>
    runWithoutLoggerProvider(() => runWithoutMeterProvider(fn)),
  );
}

function encodeCompressedBody(
  body: Uint8Array,
  compression: CompressionKind,
): {
  body: Uint8Array;
  encoding: CompressionKind;
} {
  if (compression === 'gzip') {
    return { body: compress(body, { format: 'gzip' }), encoding: 'gzip' };
  }
  if (compression === 'deflate') {
    return { body: compress(body, { format: 'deflate' }), encoding: 'deflate' };
  }
  if (compression === 'br' && brotliAvailable) {
    return { body: compress(body, { format: 'brotli' }), encoding: 'br' };
  }
  return { body, encoding: null };
}

function toFetchBody(body: Uint8Array | string): FetchBody {
  if (typeof body === 'string') return body;
  return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength);
}

function parsePartialSuccessText(text: string): PartialSuccessResult | null {
  if (!text) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const partial = (parsed.partialSuccess || parsed.partial_success) as
    | Record<string, unknown>
    | undefined;
  if (!partial) return null;
  return {
    rejectedSpans: Number(partial.rejectedSpans ?? partial.rejected_spans ?? 0),
    rejectedLogs: Number(partial.rejectedLogs ?? partial.rejected_logs ?? 0),
    rejectedDataPoints: Number(partial.rejectedDataPoints ?? partial.rejected_data_points ?? 0),
    errorMessage: String(partial.errorMessage ?? partial.error_message ?? ''),
  };
}

function responseHeadersObject(response: Response): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof response?.headers?.entries !== 'function') return out;
  for (const [key, value] of response.headers.entries()) out[key] = value;
  return out;
}

/**
 * POST an encoded OTLP payload over HTTP with optional compression, timeout,
 * provider suppression, partial-success reporting, and retry.
 *
 * @internal
 */
export async function postOtlp(
  cfg: OtlpTransportConfig,
  path: OtlpSignal,
  rawBody: Uint8Array | string,
  contentType: string,
): Promise<ExportResult> {
  if (cfg.isShutdown()) return { code: 'failure' };
  const sourceBody = typeof rawBody === 'string' ? new TextEncoder().encode(rawBody) : rawBody;
  const { body, encoding } = encodeCompressedBody(sourceBody, cfg.compression);
  const requestBody = toFetchBody(encoding ? body : typeof rawBody === 'string' ? rawBody : body);
  const url = signalUrl(cfg.baseEndpoint, cfg.signalEndpoints, path);
  const attemptExport = async (): Promise<ExportResult> => {
    if (cfg.isShutdown()) return { code: 'failure' };
    let timeoutController: AbortController | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    if (cfg.timeoutMillis > 0) {
      timeoutController = new AbortController();
      timeoutId = setTimeout(() => {
        const timeoutErr = new Error('The operation timed out.');
        timeoutErr.name = 'TimeoutError';
        timeoutController!.abort(timeoutErr);
      }, cfg.timeoutMillis);
    }
    const signals: AbortSignal[] = [];
    if (cfg.shutdownSignal) signals.push(cfg.shutdownSignal);
    if (timeoutController) signals.push(timeoutController.signal);
    const signal =
      signals.length === 0
        ? undefined
        : signals.length === 1
          ? signals[0]
          : AbortSignal.any(signals);
    const requestHeaders = {
      'content-type': contentType,
      ...(encoding ? { 'content-encoding': encoding } : {}),
      ...cfg.headers,
    };
    cfg.onRequest?.({
      signal: path,
      url,
      method: 'POST',
      headers: requestHeaders,
      contentType,
      ...(typeof requestBody === 'string'
        ? { bodyText: requestBody }
        : { bodyBytes: new Uint8Array(requestBody) }),
    });
    let response: Response;
    let responseText = '';
    try {
      try {
        response = await withoutProviderContexts(() => {
          const init: RequestInit = {
            method: 'POST',
            headers: requestHeaders,
            body: requestBody as BodyInit,
            ...(signal ? { signal } : {}),
          };
          return globalThis.fetch(url, init);
        });
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        cfg.onError?.(failure);
        throw failure;
      }
      try {
        responseText = await response.text();
      } catch {
        responseText = '';
      }
    } finally {
      if (timeoutId !== null) clearTimeout(timeoutId);
    }
    const responseHeaders = responseHeadersObject(response);
    cfg.onResponse?.({
      signal: path,
      url,
      status: response.status,
      ok: Boolean(response.ok),
      headers: responseHeaders,
      bodyText: responseText,
    });
    const partialSuccess = response.ok ? parsePartialSuccessText(responseText) : null;
    if (partialSuccess) cfg.onPartialSuccess?.(partialSuccess);
    if (response.ok) return { code: 'success' };
    const failure = new Error(
      `OTLP ${path} export failed with status ${response.status}${responseText ? ` body=${responseText}` : ''}`,
    );
    cfg.onError?.(failure);
    // 4xx errors (except 429 Too Many Requests) are not retryable.
    if (response.status >= 400 && response.status < 500 && response.status !== 429) {
      return { code: 'failure' };
    }
    // A Retry-After header (seconds or HTTP-date) overrides the backoff.
    const retryAfterMs = parseRetryAfter(responseHeaders['retry-after']);
    throw retryAfterMs === undefined ? failure : Object.assign(failure, { retryAfterMs });
  };
  try {
    return await retry(attemptExport, {
      name: 'fino:opentelemetry/exporter',
      maxAttempts: cfg.retry.maxAttempts,
      // Deterministic doubling from initialBackoffMillis, unbounded.
      baseDelayMs: cfg.retry.initialBackoffMillis,
      factor: 2,
      maxDelayMs: Infinity,
      jitter: 'none',
      signal: cfg.shutdownSignal,
    });
  } catch {
    return { code: 'failure' };
  }
}
