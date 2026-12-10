/**
 * internal:diagnostics — telemetry-neutral runtime topic names and trace
 * context lookup for builtin producers.
 *
 * Runtime subsystems (HTTP, fetch, jobs, Realms, workflows, AI agents, …)
 * describe what they do by publishing on `fino:context/topic` topics. They
 * must never call a tracing, metrics, or logging SDK directly: an
 * instrumentation layer (today `internal:opentelemetry/instrumentations/*`)
 * subscribes to these topics and decides what spans, metrics, or logs to
 * produce. This module is the only vocabulary producers share with that layer,
 * and it deliberately imports nothing from any telemetry implementation.
 *
 * ## Topic names
 *
 * Runtime topics are named `otel:runtime:<domain>:<operation>:<phase>`, each
 * segment percent-encoded. The `otel:` prefix is historical and kept so
 * existing subscribers continue to work; nothing about the topics is specific
 * to OpenTelemetry. Two shapes exist:
 *
 * - **Operations** use a `TracingTopic` (`runtimeTracingTopic(domain, op)`)
 *   whose `start`/`end`/`error` phases share one mutable message object.
 *   Producers call `family.trace(message, fn)`, which costs a single
 *   `hasSubscribers` check when nobody listens.
 * - **Events** are single topics (`runtimeTopicName(domain, op, phase)`)
 *   published with `topic.publish()` after a `hasSubscribers` check.
 *
 * Messages may carry `carrier`, `parent`, and `links` string maps (see
 * `TraceCarriers` in `fino:context/topic`) to move trace context across Realm,
 * process, node, and storage boundaries without the producer understanding
 * the format.
 *
 * ## Trace context lookup
 *
 * Some producers attach the active trace identity to their own records (for
 * example `fino:log` correlates log records with spans). They read it through
 * `getActiveTraceContext()`, which returns `null` until a telemetry
 * implementation registers a getter with `setActiveTraceContextGetter()`.
 *
 * ```ts no_run
 * import { runtimeTracingTopic } from 'internal:diagnostics';
 *
 * const calls = runtimeTracingTopic('facade', 'call');
 * const result = await calls.trace({ specifier: 'app:api', method: 'version' }, () =>
 *   Promise.resolve('1.0.0'),
 * );
 * ```
 *
 * @internal
 */
import { topic, tracingTopic } from '../context/topic.ts';
import type { Topic, TracingTopic } from '../context/topic.ts';

/** Schema version stamped on runtime event envelopes. @internal */
export const RUNTIME_EVENT_SCHEMA_VERSION = 1;

function encodeSegment(value: unknown): string {
  return encodeURIComponent(String(value));
}

/**
 * Name of a runtime event topic: `otel:runtime:<domain>:<operation>:<phase>`.
 *
 * ```ts no_run
 * import { runtimeTopicName } from 'internal:diagnostics';
 *
 * runtimeTopicName('dns', 'lookup', 'start'); // 'otel:runtime:dns:lookup:start'
 * ```
 *
 * @internal
 */
export function runtimeTopicName(domain: string, operation: string, phase: string): string {
  return `otel:runtime:${encodeSegment(domain)}:${encodeSegment(operation)}:${encodeSegment(phase)}`;
}

/**
 * The shared registry topic for a runtime event.
 *
 * ```ts no_run
 * import { runtimeTopic } from 'internal:diagnostics';
 *
 * const retries = runtimeTopic('jobs', 'job', 'retry');
 * if (retries.hasSubscribers) retries.publish({ jobId: 'j1' });
 * ```
 *
 * @internal
 */
export function runtimeTopic<T = unknown>(
  domain: string,
  operation: string,
  phase: string,
): Topic<T> {
  return topic<T>(runtimeTopicName(domain, operation, phase));
}

/**
 * The shared `TracingTopic` for a runtime operation; its phases are the
 * runtime topics `<domain>:<operation>:start|end|error`.
 *
 * ```ts no_run
 * import { runtimeTracingTopic } from 'internal:diagnostics';
 *
 * const spawn = runtimeTracingTopic('realm', 'spawn');
 * spawn.start.name; // 'otel:runtime:realm:spawn:start'
 * ```
 *
 * @internal
 */
export function runtimeTracingTopic<T extends object = Record<string, unknown>>(
  domain: string,
  operation: string,
): TracingTopic<T> {
  return tracingTopic<T>(`otel:runtime:${encodeSegment(domain)}:${encodeSegment(operation)}`);
}

/**
 * Wrap a runtime event payload with the standard envelope fields
 * (`schemaVersion`, `topic`, `family`, `domain`, `operation`, `phase`, and a
 * best-effort `correlationId`). Payload keys win over envelope keys.
 *
 * ```ts no_run
 * import { runtimeEvent } from 'internal:diagnostics';
 *
 * runtimeEvent('dns', 'lookup', 'start', { lookupId: 'dns-1' });
 * ```
 *
 * @internal
 */
export function runtimeEvent<TPayload extends Record<string, unknown>>(
  domain: string,
  operation: string,
  phase: string,
  payload: TPayload = {} as TPayload,
): TPayload & {
  schemaVersion: number;
  topic: string;
  family: string;
  domain: string;
  operation: string;
  phase: string;
  correlationId: unknown;
} {
  return {
    schemaVersion: RUNTIME_EVENT_SCHEMA_VERSION,
    topic: runtimeTopicName(domain, operation, phase),
    family: 'runtime',
    domain,
    operation,
    phase,
    correlationId:
      payload.requestId ||
      payload.lookupId ||
      payload.connectId ||
      payload.handshakeId ||
      payload.spanId ||
      null,
    ...payload,
  };
}

/**
 * Active trace identity as seen by producers that correlate their own records.
 *
 * ```ts no_run
 * import type { ActiveTraceContext } from 'internal:diagnostics';
 *
 * const context: ActiveTraceContext = { traceId: 'abc', spanId: 'def', traceFlags: 1 };
 * ```
 *
 * @internal
 */
export interface ActiveTraceContext {
  /** Hex trace id of the active span, when one is in scope. */
  traceId?: string;
  /** Hex span id of the active span, when one is in scope. */
  spanId?: string;
  /** W3C trace flags of the active span. */
  traceFlags?: number;
}

let activeTraceContextGetter: () => ActiveTraceContext | null = () => null;

/**
 * Register how to read the active trace context. Telemetry implementations
 * call this once when they load; the last registration wins.
 *
 * ```ts no_run
 * import { setActiveTraceContextGetter } from 'internal:diagnostics';
 *
 * setActiveTraceContextGetter(() => null);
 * ```
 *
 * @internal
 */
export function setActiveTraceContextGetter(getter: () => ActiveTraceContext | null): void {
  activeTraceContextGetter = getter;
}

/**
 * The active trace context, or `null` when no telemetry implementation is
 * loaded or no span is in scope.
 *
 * ```ts no_run
 * import { getActiveTraceContext } from 'internal:diagnostics';
 *
 * const traceId = getActiveTraceContext()?.traceId;
 * ```
 *
 * @internal
 */
export function getActiveTraceContext(): ActiveTraceContext | null {
  return activeTraceContextGetter();
}

/**
 * Upper bound on an accepted `tracestate` header length after normalization.
 *
 * W3C caps `tracestate` at 32 list members; Fino also caps its serialized
 * length so untrusted carriers cannot grow propagated context without bound.
 *
 * @internal
 */
export const MAX_TRACESTATE_LENGTH = 512;
/**
 * Maximum number of `tracestate` list members retained (W3C Trace Context cap).
 *
 * @internal
 */
export const MAX_TRACESTATE_MEMBERS = 32;
/**
 * Upper bound on an accepted future-version `traceparent` length so parsing
 * stays bounded.
 *
 * @internal
 */
export const MAX_TRACEPARENT_LENGTH = 512;
const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const TRACESTATE_KEY =
  /^(?:[a-z][a-z0-9_\-*/]{0,255}|[a-z0-9][a-z0-9_\-*/]{0,240}@[a-z][a-z0-9_\-*/]{0,13})$/;
const TRACESTATE_VALUE = /^[\x20-\x2b\x2d-\x3c\x3e-\x7e]{0,255}[\x21-\x2b\x2d-\x3c\x3e-\x7e]$/;

/**
 * Validated fields parsed from a W3C `traceparent` header.
 *
 * `version`, `traceId`, and `spanId` are lowercase hexadecimal strings (2, 32,
 * and 16 characters respectively); `traceFlags` is the decoded 8-bit flags
 * value (bit 0 is the W3C sampled flag).
 *
 * @see https://www.w3.org/TR/trace-context/
 * @internal
 */
export interface ParsedTraceparent {
  /** Two-digit lowercase hex version (never `'ff'`). */
  version: string;
  /** 32-character lowercase hex trace id (never all zeros). */
  traceId: string;
  /** 16-character lowercase hex parent span id (never all zeros). */
  spanId: string;
  /** Decoded 8-bit W3C trace flags value (`0`–`255`). */
  traceFlags: number;
}

function carrierValue(carrier: Record<string, unknown>, name: string): unknown {
  if (Object.hasOwn(carrier, name)) return carrier[name];
  for (const key of Object.keys(carrier)) if (key.toLowerCase() === name) return carrier[key];
  return undefined;
}

/**
 * Parse and validate a W3C `traceparent` header value, returning `null` when
 * malformed.
 *
 * Rejects inputs longer than `MAX_TRACEPARENT_LENGTH`, uppercase hex, version
 * `'ff'`, all-zero trace or span IDs, version `'00'` headers with trailing
 * data, and higher-version headers whose extra fields are not separated by
 * `'-'` at index 55. Leading and trailing whitespace is trimmed after the
 * length cap check.
 *
 * @see https://www.w3.org/TR/trace-context/#traceparent-header
 * @internal
 */
export function parseTraceparent(value: unknown): ParsedTraceparent | null {
  if (typeof value !== 'string' || value.length > MAX_TRACEPARENT_LENGTH) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length < 55) return null;
  const version = trimmed.slice(0, 2);
  if (version === '00' ? trimmed.length !== 55 : trimmed.length > 55 && trimmed[55] !== '-') {
    return null;
  }
  const match = TRACEPARENT.exec(trimmed.slice(0, 55));
  if (match === null) return null;
  const [, , traceId, spanId, flags] = match;
  if (version === 'ff' || /^0+$/.test(traceId!) || /^0+$/.test(spanId!)) return null;
  return {
    version,
    traceId: traceId!,
    spanId: spanId!,
    traceFlags: parseInt(flags!, 16) & 255,
  };
}

/**
 * Format trace identity fields as a version-`00` W3C `traceparent` header.
 *
 * `traceFlags` is masked to one byte and encoded as two lowercase hex digits.
 *
 * @see https://www.w3.org/TR/trace-context/#traceparent-header
 * @internal
 */
export function formatTraceparent(traceId: string, spanId: string, traceFlags = 0): string {
  const flags = Number(traceFlags || 0) & 255;
  return `00-${traceId}-${spanId}-${flags.toString(16).padStart(2, '0')}`;
}

/**
 * Validate and normalize a W3C `tracestate` header value, returning
 * `undefined` when empty, malformed, or containing duplicate vendor keys.
 *
 * Input over 64 KiB is rejected before splitting. Lists exceeding
 * `MAX_TRACESTATE_MEMBERS` (32) or `MAX_TRACESTATE_LENGTH` (512) keep their
 * leading members and drop trailing ones, as W3C allows when truncating.
 *
 * @see https://www.w3.org/TR/trace-context/#tracestate-header
 * @internal
 */
export function parseTracestate(value: unknown): string | undefined {
  // Bound the work done on hostile input before splitting it.
  if (typeof value !== 'string' || value.length === 0 || value.length > 64 * 1024) {
    return undefined;
  }
  const members = value
    .split(',')
    .map((member) => member.trim())
    .filter((member) => member.length > 0);
  if (members.length === 0) return undefined;
  const keys = new Set<string>();
  for (const member of members) {
    const eq = member.indexOf('=');
    if (eq <= 0) return undefined;
    const key = member.slice(0, eq);
    if (!TRACESTATE_KEY.test(key) || !TRACESTATE_VALUE.test(member.slice(eq + 1))) return undefined;
    if (keys.has(key)) return undefined;
    keys.add(key);
  }
  let kept = 0;
  let length = 0;
  for (const member of members) {
    const next = length + (kept > 0 ? 1 : 0) + member.length;
    if (kept === MAX_TRACESTATE_MEMBERS || next > MAX_TRACESTATE_LENGTH) break;
    length = next;
    kept++;
  }
  return kept === 0 ? undefined : members.slice(0, kept).join(',');
}

/**
 * Reduce a trace carrier received from a less-trusted source (a child Realm,
 * a database row, a cluster peer, an inherited environment) to a validated
 * `traceparent` plus an optional bounded, well-formed `tracestate`.
 *
 * Everything else (notably `baggage`) is dropped, so an untrusted producer
 * can neither inject baggage into this Realm's active context nor grow the
 * context that propagates onward. Returns `undefined` when no valid
 * `traceparent` is present. Keys are matched case-insensitively.
 *
 * ```ts no_run
 * import { sanitizeTraceCarrier } from 'internal:diagnostics';
 *
 * const parent = sanitizeTraceCarrier(frame.trace);
 * ```
 *
 * @internal
 */
export function sanitizeTraceCarrier(carrier: unknown): Record<string, string> | undefined {
  if (carrier === null || typeof carrier !== 'object' || Array.isArray(carrier)) return undefined;
  const record = carrier as Record<string, unknown>;
  const parsed = parseTraceparent(carrierValue(record, 'traceparent'));
  if (parsed === null) return undefined;
  const traceparent = formatTraceparent(parsed.traceId, parsed.spanId, parsed.traceFlags);
  const tracestate = parseTracestate(carrierValue(record, 'tracestate'));
  return tracestate === undefined ? { traceparent } : { traceparent, tracestate };
}

/**
 * A log record handed to the telemetry log pipeline (OTel log data model
 * field names), without depending on any telemetry implementation.
 *
 * ```ts no_run
 * import type { DiagnosticLogRecord } from 'internal:diagnostics';
 *
 * const record: DiagnosticLogRecord = { body: 'started', severityText: 'INFO', severityNumber: 9 };
 * ```
 *
 * @internal
 */
export interface DiagnosticLogRecord {
  body: string;
  severityText: string;
  severityNumber: number;
  attributes?: Record<string, unknown>;
  traceId?: string;
  spanId?: string;
  traceFlags?: number;
}

let logRecordEmitter: ((scope: string, record: DiagnosticLogRecord) => void) | null = null;

/**
 * Install the function that delivers log records to the telemetry log
 * pipeline. The OpenTelemetry logs module registers itself when loaded.
 *
 * ```ts no_run
 * import { setLogRecordEmitter } from 'internal:diagnostics';
 *
 * setLogRecordEmitter((scope, record) => provider.getLogger(scope).emitRecord(record));
 * ```
 *
 * @internal
 */
export function setLogRecordEmitter(
  emitter: ((scope: string, record: DiagnosticLogRecord) => void) | null,
): void {
  logRecordEmitter = emitter;
}

/**
 * Deliver `record` to the telemetry log pipeline under logger `scope`.
 * Returns `false` (dropping the record) when no telemetry implementation is
 * loaded, which is also when no log exporter could exist.
 *
 * ```ts no_run
 * import { emitLogRecord } from 'internal:diagnostics';
 *
 * emitLogRecord('app', { body: 'started', severityText: 'INFO', severityNumber: 9 });
 * ```
 *
 * @internal
 */
export function emitLogRecord(scope: string, record: DiagnosticLogRecord): boolean {
  if (logRecordEmitter === null) return false;
  logRecordEmitter(scope, record);
  return true;
}
