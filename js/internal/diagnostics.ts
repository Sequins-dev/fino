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
