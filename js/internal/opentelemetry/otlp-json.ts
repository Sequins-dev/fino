/**
 * internal:opentelemetry/otlp-json — OTLP JSON wire encoding and `OTLPHttpJsonExporter`.
 *
 * Serializes spans, logs, and metrics into OTLP/HTTP JSON envelopes
 * (`resourceSpans`, `resourceLogs`, `resourceMetrics`), grouping records by
 * resource and instrumentation scope using `canonicalKey` from
 * `internal:value/canonical`, and posts them via `otlp-http.ts`.
 *
 * @see https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding
 * @internal
 */
import { encodeBase64 } from 'fino:bytes';
import { canonicalKey, canonicalText } from '../value/canonical.ts';
import { Baggage } from './propagation.ts';
import { Resource, nowUnixNano } from './resource.ts';
import type {
  Attributes,
  ExemplarRecord,
  ExportResult,
  LogRecord,
  MetricRecord,
  ScopeInfo,
  SpanRecord,
} from './types.ts';
import { normalizeMetricKind } from './metrics.ts';
import {
  normalizeOtlpOptions,
  postOtlp,
  type NormalizedOtlpOptions,
  type OtlpExporterOptions,
  type OtlpSignal,
} from './otlp-http.ts';

function jsonAnyValue(value: unknown): Record<string, unknown> {
  if (value instanceof Baggage) return { stringValue: value.toString() };
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { boolValue: value };
  if (typeof value === 'number' && Number.isInteger(value)) return { intValue: String(value) };
  if (typeof value === 'number') return { doubleValue: value };
  if (value instanceof Uint8Array) return { bytesValue: encodeBase64(value) };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(jsonAnyValue) } };
  if (value && typeof value === 'object') {
    return {
      kvlistValue: {
        values: Object.entries(value).map(([key, entry]) => ({
          key,
          value: jsonAnyValue(entry),
        })),
      },
    };
  }
  return { stringValue: String(value ?? '') };
}

function jsonAttributes(attributes: Attributes = {}): Array<{
  key: string;
  value: Record<string, unknown>;
}> {
  return Object.entries(attributes).map(([key, value]) => ({
    key,
    value: jsonAnyValue(value),
  }));
}

function jsonResource(resource?: Resource): Record<string, unknown> | undefined {
  if (!(resource instanceof Resource)) return undefined;
  const out: Record<string, unknown> = {};
  const attrs = jsonAttributes(resource.attributes);
  if (attrs.length > 0) out.attributes = attrs;
  if (resource.droppedAttributesCount > 0) {
    out.droppedAttributesCount = resource.droppedAttributesCount;
  }
  if (resource.entityRefs.length > 0) {
    out.entityRefs = resource.entityRefs.map((ref) => ({
      ...(ref.schemaUrl ? { schemaUrl: ref.schemaUrl } : {}),
      ...(ref.type ? { type: ref.type } : {}),
      ...(ref.idKeys.length > 0 ? { idKeys: ref.idKeys } : {}),
    }));
  }
  return out;
}

function jsonScope(scope?: ScopeInfo): Record<string, unknown> | undefined {
  if (!scope) return undefined;
  const out: Record<string, unknown> = { name: scope.name };
  if (scope.version) out.version = scope.version;
  const attrs = jsonAttributes(scope.attributes || {});
  if (attrs.length > 0) out.attributes = attrs;
  if (scope.droppedAttributesCount) out.droppedAttributesCount = scope.droppedAttributesCount;
  return out;
}

function canonicalAttributeKey(attributes: Attributes): string {
  try {
    return canonicalKey(attributes);
  } catch {
    try {
      return canonicalText(attributes);
    } catch {
      return JSON.stringify(Object.entries(attributes).sort());
    }
  }
}

function resourceScopeKey(resource: Resource | undefined, scope: ScopeInfo | undefined): string {
  const rAttrs = resource instanceof Resource ? resource.attributes : {};
  const rKey = `${resource?.schemaUrl ?? ''}:${canonicalAttributeKey(rAttrs)}`;
  const sKey = scope ? `${scope.name}@${scope.version ?? ''}:${scope.schemaUrl ?? ''}` : '';
  return `${rKey}|${sKey}`;
}

function groupByResourceAndScopeJson<
  TRecord extends {
    resource?: Resource;
    scope?: ScopeInfo;
  },
>(
  records: TRecord[],
): Array<{
  resource: Resource | undefined;
  scope: ScopeInfo | undefined;
  items: TRecord[];
}> {
  const order: string[] = [];
  const map = new Map<
    string,
    {
      resource: Resource | undefined;
      scope: ScopeInfo | undefined;
      items: TRecord[];
    }
  >();
  for (const record of records) {
    const key = resourceScopeKey(record.resource, record.scope);
    let group = map.get(key);
    if (!group) {
      group = {
        resource: record.resource,
        scope: record.scope,
        items: [],
      };
      map.set(key, group);
      order.push(key);
    }
    group.items.push(record);
  }
  return order.map((k) => map.get(k)!);
}

function kindNumber(kind?: string): number {
  if (kind === 'server') return 2;
  if (kind === 'client') return 3;
  if (kind === 'producer') return 4;
  if (kind === 'consumer') return 5;
  return 1;
}

function normalizeStatus(status: { code?: string } | null | undefined): number {
  const code = String(status?.code || '').toUpperCase();
  if (code === 'OK') return 1;
  if (code === 'ERROR') return 2;
  return 0;
}

/** Encode spans into an OTLP/HTTP JSON `resourceSpans` envelope. @internal */
export function jsonTraceExport(spans: SpanRecord[]): Record<string, unknown> {
  return {
    resourceSpans: groupByResourceAndScopeJson(spans).map((group) => ({
      ...(jsonResource(group.resource) ? { resource: jsonResource(group.resource) } : {}),
      ...(group.resource?.schemaUrl ? { schemaUrl: group.resource.schemaUrl } : {}),
      scopeSpans: [
        {
          ...(jsonScope(group.scope) ? { scope: jsonScope(group.scope) } : {}),
          ...(group.scope?.schemaUrl ? { schemaUrl: group.scope.schemaUrl } : {}),
          spans: group.items.map((span) => ({
            traceId: span.traceId,
            spanId: span.spanId,
            ...(span.traceState ? { traceState: span.traceState } : {}),
            ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
            name: span.name || '',
            kind: kindNumber(span.kind),
            startTimeUnixNano: String(span.startTimeUnixNano || 0),
            endTimeUnixNano: String(span.endTimeUnixNano || span.startTimeUnixNano || 0),
            ...(span.attributes ? { attributes: jsonAttributes(span.attributes) } : {}),
            ...(span.droppedAttributesCount
              ? { droppedAttributesCount: span.droppedAttributesCount }
              : {}),
            ...(span.events?.length
              ? {
                  events: span.events.map((event) => ({
                    timeUnixNano: String(
                      event.timeUnixNano || span.endTimeUnixNano || span.startTimeUnixNano || 0,
                    ),
                    name: event.name || 'event',
                    ...(event.attributes ? { attributes: jsonAttributes(event.attributes) } : {}),
                    ...(event.droppedAttributesCount
                      ? { droppedAttributesCount: event.droppedAttributesCount }
                      : {}),
                  })),
                }
              : {}),
            ...(span.droppedEventsCount ? { droppedEventsCount: span.droppedEventsCount } : {}),
            ...(span.links?.length
              ? {
                  links: span.links.map((link) => ({
                    traceId: link.traceId,
                    spanId: link.spanId,
                    ...(link.traceState ? { traceState: link.traceState } : {}),
                    ...(link.attributes ? { attributes: jsonAttributes(link.attributes) } : {}),
                    ...(link.droppedAttributesCount
                      ? { droppedAttributesCount: link.droppedAttributesCount }
                      : {}),
                    ...(link.flags ? { flags: link.flags } : {}),
                  })),
                }
              : {}),
            ...(span.droppedLinksCount ? { droppedLinksCount: span.droppedLinksCount } : {}),
            ...(span.status
              ? {
                  status: {
                    ...(span.status.message ? { message: span.status.message } : {}),
                    code: normalizeStatus(span.status),
                  },
                }
              : {}),
            flags: span.flags ?? 1,
          })),
        },
      ],
    })),
  };
}

/** Encode log records into an OTLP/HTTP JSON `resourceLogs` envelope. @internal */
export function jsonLogsExport(logs: LogRecord[]): Record<string, unknown> {
  return {
    resourceLogs: groupByResourceAndScopeJson(logs).map((group) => ({
      ...(jsonResource(group.resource) ? { resource: jsonResource(group.resource) } : {}),
      ...(group.resource?.schemaUrl ? { schemaUrl: group.resource.schemaUrl } : {}),
      scopeLogs: [
        {
          ...(jsonScope(group.scope) ? { scope: jsonScope(group.scope) } : {}),
          ...(group.scope?.schemaUrl ? { schemaUrl: group.scope.schemaUrl } : {}),
          logRecords: group.items.map((log) => {
            // OTLP log `flags` carries the W3C trace context flags (bits 0-7).
            // Prefer the explicit `flags` field; fall back to `traceFlags` (W3C sampled bit).
            const flags =
              log.flags ?? (log.traceFlags !== undefined ? log.traceFlags & 255 : undefined);
            return {
              timeUnixNano: String(log.timeUnixNano || nowUnixNano()),
              observedTimeUnixNano: String(
                log.observedTimeUnixNano || log.timeUnixNano || nowUnixNano(),
              ),
              severityNumber: log.severityNumber || 9,
              severityText: log.severityText || 'INFO',
              body: jsonAnyValue(log.body),
              ...(log.attributes ? { attributes: jsonAttributes(log.attributes) } : {}),
              ...(log.droppedAttributesCount
                ? { droppedAttributesCount: log.droppedAttributesCount }
                : {}),
              ...(flags !== undefined ? { flags } : {}),
              ...(log.traceId ? { traceId: log.traceId } : {}),
              ...(log.spanId ? { spanId: log.spanId } : {}),
            };
          }),
        },
      ],
    })),
  };
}

function jsonExemplar(exemplar: ExemplarRecord): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (exemplar.filteredAttributes) {
    out.filteredAttributes = jsonAttributes(exemplar.filteredAttributes);
  }
  if (exemplar.timeUnixNano) out.timeUnixNano = String(exemplar.timeUnixNano);
  if (exemplar.spanId) out.spanId = exemplar.spanId;
  if (exemplar.traceId) out.traceId = exemplar.traceId;
  if (typeof exemplar.asInt === 'number') out.asInt = String(exemplar.asInt);
  else if (typeof exemplar.value === 'number' && Number.isInteger(exemplar.value)) {
    out.asInt = String(exemplar.value);
  } else {
    out.asDouble = Number(exemplar.asDouble ?? exemplar.value ?? 0);
  }
  return out;
}

function jsonMetric(metric: MetricRecord): Record<string, unknown> {
  const basePoint: Record<string, unknown> = {
    ...(metric.attributes ? { attributes: jsonAttributes(metric.attributes) } : {}),
    startTimeUnixNano: String(metric.startTimeUnixNano || metric.timeUnixNano || nowUnixNano()),
    timeUnixNano: String(metric.timeUnixNano || nowUnixNano()),
    ...(metric.flags ? { flags: metric.flags } : {}),
  };
  const kind = String(
    normalizeMetricKind(metric.aggregationKind || metric.kind || ''),
  ).toLowerCase();
  let data: Record<string, unknown>;
  if (kind === 'sum' || kind === 'counter' || kind === 'updowncounter') {
    data = {
      sum: {
        dataPoints: [
          {
            ...basePoint,
            ...(typeof metric.value === 'number' && Number.isInteger(metric.value)
              ? { asInt: String(metric.value) }
              : { asDouble: Number(metric.value || 0) }),
            ...(metric.exemplars?.length ? { exemplars: metric.exemplars.map(jsonExemplar) } : {}),
          },
        ],
        aggregationTemporality: metric.aggregationTemporality || 2,
        isMonotonic: metric.isMonotonic === false ? false : true,
      },
    };
  } else if (kind === 'histogram') {
    data = {
      histogram: {
        dataPoints: [
          {
            ...basePoint,
            count: String(metric.count || 0),
            ...(typeof metric.sum === 'number' ? { sum: metric.sum } : {}),
            ...(metric.bucketCounts
              ? { bucketCounts: metric.bucketCounts.map((v) => String(v)) }
              : {}),
            ...(metric.explicitBounds ? { explicitBounds: metric.explicitBounds } : {}),
            ...(metric.exemplars?.length ? { exemplars: metric.exemplars.map(jsonExemplar) } : {}),
            ...(typeof metric.min === 'number' ? { min: metric.min } : {}),
            ...(typeof metric.max === 'number' ? { max: metric.max } : {}),
          },
        ],
        aggregationTemporality: metric.aggregationTemporality || 2,
      },
    };
  } else if (kind === 'exponentialhistogram' || kind === 'exponential_histogram') {
    data = {
      exponentialHistogram: {
        dataPoints: [
          {
            ...basePoint,
            count: String(metric.count || 0),
            ...(metric.scale ? { scale: metric.scale } : {}),
            ...(metric.zeroCount ? { zeroCount: String(metric.zeroCount) } : {}),
            ...(typeof metric.sum === 'number' ? { sum: metric.sum } : {}),
            ...(metric.positive
              ? {
                  positive: {
                    ...(metric.positive.offset ? { offset: metric.positive.offset } : {}),
                    ...(metric.positive.bucketCounts
                      ? { bucketCounts: metric.positive.bucketCounts.map((v) => String(v)) }
                      : {}),
                  },
                }
              : {}),
            ...(metric.negative
              ? {
                  negative: {
                    ...(metric.negative.offset ? { offset: metric.negative.offset } : {}),
                    ...(metric.negative.bucketCounts
                      ? { bucketCounts: metric.negative.bucketCounts.map((v) => String(v)) }
                      : {}),
                  },
                }
              : {}),
            ...(typeof metric.min === 'number' ? { min: metric.min } : {}),
            ...(typeof metric.max === 'number' ? { max: metric.max } : {}),
            ...(metric.zeroThreshold ? { zeroThreshold: metric.zeroThreshold } : {}),
            ...(metric.exemplars?.length ? { exemplars: metric.exemplars.map(jsonExemplar) } : {}),
          },
        ],
        aggregationTemporality: metric.aggregationTemporality || 2,
      },
    };
  } else if (kind === 'summary') {
    data = {
      summary: {
        dataPoints: [
          {
            ...basePoint,
            count: String(metric.count || 0),
            sum: Number(metric.sum || 0),
            ...(metric.quantileValues
              ? {
                  quantileValues: metric.quantileValues.map((v) => ({
                    quantile: Number(v.quantile || 0),
                    value: Number(v.value || 0),
                  })),
                }
              : {}),
          },
        ],
      },
    };
  } else {
    data = {
      gauge: {
        dataPoints: [
          {
            ...basePoint,
            ...(typeof metric.value === 'number' && Number.isInteger(metric.value)
              ? { asInt: String(metric.value) }
              : { asDouble: Number(metric.value || 0) }),
            ...(metric.exemplars?.length ? { exemplars: metric.exemplars.map(jsonExemplar) } : {}),
          },
        ],
      },
    };
  }
  return {
    name: metric.name || 'metric',
    ...(metric.description ? { description: metric.description } : {}),
    ...(metric.unit ? { unit: metric.unit } : {}),
    ...data,
    ...(metric.metadata ? { metadata: jsonAttributes(metric.metadata) } : {}),
  };
}

/** Encode metric records into an OTLP/HTTP JSON `resourceMetrics` envelope. @internal */
export function jsonMetricsExport(metrics: MetricRecord[]): Record<string, unknown> {
  return {
    resourceMetrics: groupByResourceAndScopeJson(metrics).map((group) => ({
      ...(jsonResource(group.resource) ? { resource: jsonResource(group.resource) } : {}),
      ...(group.resource?.schemaUrl ? { schemaUrl: group.resource.schemaUrl } : {}),
      scopeMetrics: [
        {
          ...(jsonScope(group.scope) ? { scope: jsonScope(group.scope) } : {}),
          ...(group.scope?.schemaUrl ? { schemaUrl: group.scope.schemaUrl } : {}),
          metrics: group.items.map(jsonMetric),
        },
      ],
    })),
  };
}

/**
 * OTLP/HTTP JSON exporter for spans, logs, and metrics.
 *
 * Construct one exporter and reuse it for all three signals. Each `export*`
 * method serializes its records into the matching OTLP JSON envelope
 * (`resourceSpans`, `resourceLogs`, or `resourceMetrics`), groups records that
 * share a resource and instrumentation scope, optionally compresses the body,
 * and POSTs it to the collector via `postOtlp`.
 *
 * Every method resolves to an `ExportResult` (`{ code: 'success' }` or
 * `{ code: 'failure' }`) and never throws for transport errors.
 */
export class OTLPHttpJsonExporter {
  #options: NormalizedOtlpOptions;
  #isShutdown = false;
  #shutdown = new AbortController();

  /** Creates an exporter bound to a collector endpoint and export policy. */
  constructor(options: OtlpExporterOptions = {}) {
    this.#options = normalizeOtlpOptions(
      'OTLP HTTP JSON exporter',
      options,
      'http://127.0.0.1:4318',
    );
  }

  async #post(path: OtlpSignal, payload: Record<string, unknown>): Promise<ExportResult> {
    return postOtlp(
      {
        ...this.#options,
        isShutdown: () => this.#isShutdown,
        shutdownSignal: this.#shutdown.signal,
      },
      path,
      JSON.stringify(payload),
      'application/json',
    );
  }

  /** Serializes finished spans into a `resourceSpans` envelope and posts them. */
  async exportSpans(spans: SpanRecord[]): Promise<ExportResult> {
    return this.#post('traces', jsonTraceExport(spans));
  }

  /** Serializes log records into a `resourceLogs` envelope and posts them. */
  async exportLogs(logs: LogRecord[]): Promise<ExportResult> {
    return this.#post('logs', jsonLogsExport(logs));
  }

  /** Serializes metric records into a `resourceMetrics` envelope and posts them. */
  async exportMetrics(metrics: MetricRecord[]): Promise<ExportResult> {
    return this.#post('metrics', jsonMetricsExport(metrics));
  }

  /** Marks the exporter shut down and cancels any pending retry wait. */
  async shutdown(): Promise<void> {
    this.#isShutdown = true;
    this.#shutdown.abort(new Error('OTLP exporter shut down'));
  }

  /** Dispose asynchronously: equivalent to `shutdown()`, for `await using`. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.shutdown();
  }
}
