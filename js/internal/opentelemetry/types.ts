/**
 * internal:opentelemetry/types — shared record, carrier, resource, and SDK contracts.
 *
 * Pure TypeScript type and interface definitions shared across the OpenTelemetry
 * trace, log, metric, propagation, instrumentation, SDK, and exporter layers.
 * Keeping these declarations separate from runtime code avoids circular imports
 * and lets internal modules import only the shapes they need.
 *
 * @see https://opentelemetry.io/docs/specs/otel/
 * @internal
 */
import type { Baggage, TextMapPropagator } from './propagation.ts';
import type { Resource } from './resource.ts';

/**
 * Open-ended key/value map of attributes attached to spans, logs, metrics, and resources.
 *
 * Values are stored as `unknown` because the OpenTelemetry data model permits
 * strings, numbers, booleans, and homogeneous arrays of those; validation and
 * truncation happen later in `limitAttributeEntries` and `truncateAttributeValue`.
 */
export type Attributes = Record<string, unknown>;

/**
 * Identity of an instrumentation scope — the named library or subsystem that produced a signal.
 *
 * Construct these with `normalizeScope` rather than by hand to guarantee a non-empty name.
 */
export type ScopeInfo = {
  /** Required scope name used for topic routing and OTLP scope grouping. */
  name: string;
  /** Optional instrumentation library version. */
  version?: string;
  /** Optional semantic-convention schema URL. */
  schemaUrl?: string | null;
  /** Optional scope-level attributes. */
  attributes?: Attributes;
  /** Count of scope attributes dropped before construction. */
  droppedAttributesCount?: number;
};

/** The three OpenTelemetry signal families this runtime emits. */
export type SignalName = 'trace' | 'log' | 'metric';

/** Aggregation temporality for a metric stream: period `'delta'` or running `'cumulative'`. */
export type MetricTemporality = 'delta' | 'cumulative';

/** How a metric view aggregates recorded measurements. */
export type MetricAggregationType = 'histogram' | 'lastValue' | 'sum';

/**
 * Duck-typed shape a propagation carrier may take — a plain record and/or a
 * `Headers`-like accessor object with `get`, `set`, and optional `keys`.
 */
export type CarrierLike = {
  [key: string]: unknown;
  /** Read a carrier entry by key. */
  get?(key: string): unknown;
  /** Write a carrier entry by key. */
  set?(key: string, value: unknown): unknown;
  /** Iterate over the carrier's keys. */
  keys?(): Iterable<string>;
};

/**
 * Strategy object that reads, writes, and enumerates keys on a specific carrier type.
 */
export interface CarrierApi<TCarrier = CarrierLike> {
  /** Read `key` from `target`. */
  get(target: TCarrier, key: string): unknown;
  /** Set `key` to `value` on `target`. */
  set(target: TCarrier, key: string, value: unknown): void;
  /** List all keys currently stored in `target`. */
  keys(target: TCarrier): string[];
}

/**
 * Trace-context fields carried across a propagation boundary.
 *
 * `traceId` and `spanId` are lowercase hex, `traceFlags` is the one-byte W3C
 * flags value (bit 0 = sampled), `traceState` is the validated W3C vendor list,
 * and `baggage` holds decoded W3C baggage.
 */
export interface TraceContext {
  /** 32-character lowercase hex trace id. */
  traceId?: string;
  /** 16-character lowercase hex span id. */
  spanId?: string;
  /** One-byte W3C trace flags (bit 0 = sampled). */
  traceFlags?: number;
  /** Validated W3C `tracestate` list. */
  traceState?: string;
  /** Optional W3C baggage set. */
  baggage?: Baggage | null;
}

/** Terminal status attached to a span at end time. */
export interface SpanStatus {
  /** Status code (`'unset'`, `'ok'`, or `'error'`, case-insensitive on export). */
  code?: string;
  /** Human-readable description, meaningful primarily for error statuses. */
  message?: string;
}

/** Minimal reference to another span that a link points at. */
export interface SpanLinkContext {
  /** 32-character lowercase hex trace id of the linked span. */
  traceId: string;
  /** 16-character lowercase hex span id of the linked span. */
  spanId: string;
  /** Optional W3C `tracestate` of the linked span. */
  traceState?: string;
  /** Optional W3C trace flags of the linked span. */
  flags?: number;
}

/** A span link enriched with its own attributes for export. */
export interface SpanLinkRecord extends SpanLinkContext {
  /** Attributes describing the link relationship. */
  attributes?: Attributes;
  /** Number of link attributes dropped due to span limits. */
  droppedAttributesCount?: number;
}

/** A timestamped, named event recorded within a span's lifetime. */
export interface SpanEventRecord {
  /** Event name (e.g. `'exception'`). */
  name: string;
  /** Structured attributes attached to the event. */
  attributes?: Attributes;
  /** Unix epoch timestamp in nanoseconds. */
  timeUnixNano?: number;
  /** Number of event attributes dropped due to span limits. */
  droppedAttributesCount?: number;
}

/** Full serialized shape of a span flowing across topics and into exporters. */
export interface SpanRecord {
  /** Internal runtime event schema version. */
  schemaVersion?: number;
  /** Operation verb for incremental trace topic updates. */
  operation?: string;
  /** Human-readable span name. */
  name?: string;
  /** 32-character lowercase hex trace id. */
  traceId: string;
  /** 16-character lowercase hex span id. */
  spanId: string;
  /** Parent span id, or `null` for root spans. */
  parentSpanId?: string | null;
  /** W3C `tracestate` list. */
  traceState?: string;
  /** Event timestamp in Unix nanoseconds for incremental updates. */
  timeUnixNano?: number;
  /** Span start timestamp in Unix nanoseconds. */
  startTimeUnixNano?: number;
  /** Span end timestamp in Unix nanoseconds. */
  endTimeUnixNano?: number;
  /** Span attributes. */
  attributes?: Attributes;
  /** Instrumentation scope that created the span. */
  scope?: ScopeInfo;
  /** Resource identifying the emitting entity. */
  resource?: Resource;
  /** Span kind (`'internal'`, `'server'`, `'client'`, `'producer'`, `'consumer'`). */
  kind?: string;
  /** Terminal span status. */
  status?: SpanStatus | null;
  /** Timestamped span events. */
  events?: SpanEventRecord[];
  /** Links to related spans. */
  links?: SpanLinkRecord[];
  /** Count of dropped span attributes. */
  droppedAttributesCount?: number;
  /** Count of dropped span events. */
  droppedEventsCount?: number;
  /** Count of dropped span links. */
  droppedLinksCount?: number;
  /** W3C trace flags bitmask. */
  flags?: number;
  /** Snapshot of outbound propagation headers injected for client spans. */
  injectedHeaders?: Record<string, unknown>;
}

/** Serialized shape of a single log record in the OpenTelemetry data model. */
export interface LogRecord {
  /** Internal runtime event schema version. */
  schemaVersion?: number;
  /** Log payload (string or structured value). */
  body?: unknown;
  /** Human-readable severity label (e.g. `'INFO'`). */
  severityText?: string;
  /** Numeric OpenTelemetry severity (`1`–`24`). */
  severityNumber?: number;
  /** Event timestamp in Unix nanoseconds. */
  timeUnixNano?: number;
  /** Observation timestamp in Unix nanoseconds. */
  observedTimeUnixNano?: number;
  /** Structured attributes attached to the log record. */
  attributes?: Attributes;
  /** Count of attributes dropped due to log limits. */
  droppedAttributesCount?: number;
  /** Instrumentation scope that emitted the log. */
  scope?: ScopeInfo;
  /** Resource identifying the emitting entity. */
  resource?: Resource;
  /** Correlated active trace id. */
  traceId?: string;
  /** Correlated active span id. */
  spanId?: string;
  /** Correlated W3C trace flags. */
  traceFlags?: number;
  /** Correlated active W3C baggage. */
  baggage?: Baggage | null;
  /** Semantic event name for structured event logs. */
  eventName?: string;
  /** Optional category name grouping related logs. */
  categoryName?: string;
  /** Explicit OTLP log flags override. */
  flags?: number;
}

/** A sampled measurement linking a metric data point back to a trace. */
export interface ExemplarRecord {
  /** Observation timestamp in Unix nanoseconds. */
  timeUnixNano?: number;
  /** Trace id active when the measurement was taken. */
  traceId?: string;
  /** Span id active when the measurement was taken. */
  spanId?: string;
  /** Generic numeric measurement value. */
  value?: number;
  /** Explicit integer exemplar value. */
  asInt?: number;
  /** Explicit floating-point exemplar value. */
  asDouble?: number;
  /** Attributes dropped by a view but preserved on the exemplar. */
  filteredAttributes?: Attributes;
}

/** A single quantile/value pair in a summary metric point. */
export interface QuantileValueRecord {
  /** Quantile in the range `0..1`. */
  quantile: number;
  /** Estimated measurement at `quantile`. */
  value: number;
}

/** One side (positive or negative) of an exponential histogram's bucket counts. */
export interface ExponentialBuckets {
  /** Index of the first populated bucket relative to the scale. */
  offset?: number;
  /** Per-bucket counts starting at `offset`. */
  bucketCounts?: Array<number | bigint>;
}

/** Trace context captured when a metric measurement is recorded, used to build exemplars. */
export interface MetricExemplarContext {
  /** Active trace id. */
  traceId?: string;
  /** Active span id. */
  spanId?: string;
  /** Active W3C trace flags. */
  traceFlags?: number;
}

/** Serialized shape of a single metric data point across every instrument kind. */
export interface MetricRecord {
  /** Internal runtime event schema version. */
  schemaVersion?: number;
  /** Metric instrument name. */
  name: string;
  /** Point value for sums and gauges. */
  value?: number;
  /** Observation count for histograms and summaries. */
  count?: number;
  /** Sum of observations for histograms and summaries. */
  sum?: number;
  /** Minimum observed value for histograms. */
  min?: number;
  /** Maximum observed value for histograms. */
  max?: number;
  /** UCUM unit string. */
  unit?: string;
  /** Human-readable description. */
  description?: string;
  /** Instrument kind (e.g. `'counter'`, `'histogram'`, `'gauge'`). */
  kind?: string;
  /** Resolved aggregation kind used during reduction and export. */
  aggregationKind?: string;
  /** Numeric OTLP aggregation temporality (`1` = delta, `2` = cumulative). */
  aggregationTemporality?: number;
  /** Whether a sum metric is monotonic. */
  isMonotonic?: boolean;
  /** Metric series attributes. */
  attributes?: Attributes;
  /** Optional OTLP metric metadata attributes. */
  metadata?: Attributes;
  /** Instrumentation scope that recorded the metric. */
  scope?: ScopeInfo;
  /** Resource identifying the emitting entity. */
  resource?: Resource;
  /** Observation timestamp in Unix nanoseconds. */
  timeUnixNano?: number;
  /** Start of the aggregation window in Unix nanoseconds. */
  startTimeUnixNano?: number;
  /** Explicit upper bucket boundaries for histograms. */
  explicitBounds?: number[];
  /** Per-bucket counts for explicit histograms. */
  bucketCounts?: Array<number | bigint>;
  /** Quantile values for summary metrics. */
  quantileValues?: QuantileValueRecord[];
  /** Exemplars attached to the aggregated data point. */
  exemplars?: ExemplarRecord[];
  /** OTLP data-point flags. */
  flags?: number;
  /** Active trace context captured at record time. */
  exemplarContext?: MetricExemplarContext | null;
  /** Resolution scale for exponential histograms. */
  scale?: number;
  /** Zero-bucket count for exponential histograms. */
  zeroCount?: number;
  /** Zero-bucket threshold for exponential histograms. */
  zeroThreshold?: number;
  /** Positive-value buckets for exponential histograms. */
  positive?: ExponentialBuckets;
  /** Negative-value buckets for exponential histograms. */
  negative?: ExponentialBuckets;
}

/** One value produced by an observable (asynchronous) instrument's callback. */
export interface ObservableMetricObservation {
  /** Measured numeric value. */
  value: number;
  /** Attributes distinguishing concurrent series for the same instrument. */
  attributes?: Attributes;
  /** Optional observation timestamp override in Unix nanoseconds. */
  timeUnixNano?: number;
}

/** Registered observable instrument and its collection callback. */
export interface ObservableMetricRegistration {
  /** Registered instrument kind. */
  kind: string;
  /** Instrument name. */
  name: string;
  /** UCUM unit string. */
  unit: string;
  /** Instrument description. */
  description: string;
  /** Instrumentation scope. */
  scope: ScopeInfo;
  /** Provider resource. */
  resource: Resource;
  /** Callback polled on each collection cycle. */
  callback: () => ObservableMetricObservation | ObservableMetricObservation[] | null | undefined;
}

/** Descriptive options supplied when creating a metric instrument. */
export interface MetricInstrumentOptions {
  /** UCUM unit string. */
  unit?: string;
  /** Human-readable description. */
  description?: string;
  /** Default attributes merged into every measurement. */
  attributes?: Attributes;
  /** Explicit instrument kind override. */
  kind?: string;
}

/** A view that reshapes how a matched instrument is aggregated and exported. */
export interface MetricView {
  /** Target instrument name to match (omit to match all instruments). */
  instrumentName?: string;
  /** Replacement metric name. */
  name?: string;
  /** Replacement metric description. */
  description?: string;
  /** Allowlist of attribute keys to retain. */
  attributeKeys?: string[];
  /** Aggregation override for matching records. */
  aggregation?: {
    type: MetricAggregationType;
    boundaries?: number[];
    monotonic?: boolean;
  };
}

/** The `partialSuccess` payload an OTLP endpoint returns when it rejects part of a batch. */
export interface PartialSuccessResult {
  /** Count of rejected spans. */
  rejectedSpans: number;
  /** Count of rejected log records. */
  rejectedLogs: number;
  /** Count of rejected metric data points. */
  rejectedDataPoints: number;
  /** Collector diagnostic message, or `''`. */
  errorMessage: string;
}

/** Outcome an exporter resolves with after attempting to send a batch. */
export interface ExportResult {
  /** `'success'` when delivered (including accepted partial success), else `'failure'`. */
  code: 'success' | 'failure';
}

/** Contract implemented by telemetry exporters receiving batched records. */
export interface OtelExporter {
  /** Export a batch of finished span records. */
  exportSpans(spans: SpanRecord[]): Promise<ExportResult>;
  /** Export a batch of log records. */
  exportLogs(logs: LogRecord[]): Promise<ExportResult>;
  /** Export a batch of metric records. */
  exportMetrics(metrics: MetricRecord[]): Promise<ExportResult>;
  /** Release transport resources and stop accepting exports. */
  shutdown?(): Promise<void>;
}

/** Minimal SDK surface an `Instrumentation` needs to record signals and propagate context. */
export interface OtelSdkLike {
  /** Active text-map propagator. */
  readonly propagator: TextMapPropagator;
  /** Record a span start event. */
  recordSpanStart(span: SpanRecord): void;
  /** Record a completed span. */
  recordSpan(span: SpanRecord): void;
  /** Record a log entry. */
  recordLog(log: LogRecord): void;
  /** Record a metric measurement. */
  recordMetric(metric: MetricRecord): void;
}

/** Teardown handle returned by an instrumentation's `enable()`. */
export interface Disposable {
  /** Reverse installed subscriptions or hooks. Must be idempotent. */
  dispose(): void;
}

/** Pluggable instrumentation that wires runtime events into the SDK when enabled. */
export interface Instrumentation {
  /** Attach instrumentation hooks to `sdk` and return optional teardown handles. */
  enable(sdk: OtelSdkLike): void | Disposable | Disposable[];
}

/** Payload published on `otel:runtime:http.server`/`fetch` topics for an HTTP request lifecycle. */
export interface RuntimeHttpRequestEvent {
  /** Correlation id tying start, end, and error phases together. */
  requestId: string;
  /** HTTP request method. */
  method?: string;
  /** Matched route template. */
  route?: string;
  /** Full request URL. */
  url?: string;
  /** Request headers carrier. */
  headers?: CarrierLike;
  /** HTTP response status code. */
  statusCode?: number;
  /** Error object or message on failure. */
  error?: unknown;
  /** Event timestamp in Unix nanoseconds. */
  timeUnixNano?: number;
  /** Optional resource override. */
  resource?: Resource;
}

/** Payload published on `otel:runtime:dns` topics for a DNS lookup lifecycle. */
export interface RuntimeDnsEvent {
  /** Correlation id tying lookup phases together. */
  lookupId: string;
  /** Originating runtime request id, if triggered by a request. */
  requestId?: string;
  /** Hop number within the originating request. */
  hop?: number;
  /** Queried hostname. */
  hostname?: string;
  /** Resolved IP address. */
  address?: string;
  /** Resolved address family (`4`, `6`, or family name). */
  family?: string | number;
  /** Error object or message on failure. */
  error?: unknown;
  /** Event timestamp in Unix nanoseconds. */
  timeUnixNano?: number;
  /** Optional resource override. */
  resource?: Resource;
}

/** Payload published on `otel:runtime:socket` topics for a socket connect lifecycle. */
export interface RuntimeSocketEvent {
  /** Correlation id tying connect phases together. */
  connectId: string;
  /** Originating runtime request id, if triggered by a request. */
  requestId?: string;
  /** Hop number within the originating request. */
  hop?: number;
  /** Remote host or IP address. */
  host?: string;
  /** Remote port number. */
  port?: number;
  /** Transport name (e.g. `'tcp'`). */
  transport?: string;
  /** Error object or message on failure. */
  error?: unknown;
  /** Event timestamp in Unix nanoseconds. */
  timeUnixNano?: number;
  /** Optional resource override. */
  resource?: Resource;
}

/** Payload published on `otel:runtime:tls` topics for a TLS handshake lifecycle. */
export interface RuntimeTlsEvent {
  /** Correlation id tying handshake phases together. */
  handshakeId: string;
  /** Originating runtime request id, if triggered by a request. */
  requestId?: string;
  /** Hop number within the originating request. */
  hop?: number;
  /** Remote server hostname. */
  hostname?: string;
  /** Remote server port. */
  port?: number;
  /** Negotiated TLS protocol version. */
  protocol?: string;
  /** Error object or message on failure. */
  error?: unknown;
  /** Event timestamp in Unix nanoseconds. */
  timeUnixNano?: number;
  /** Optional resource override. */
  resource?: Resource;
}

/** Secondary options for constructing a `Resource` beyond its attribute map. */
export interface ResourceOptions {
  /** Count of resource attributes dropped before construction. */
  droppedAttributesCount?: number;
  /** OTel entity references identifying the resource. */
  entityRefs?: Array<{
    schemaUrl?: string;
    type?: string;
    idKeys?: string[];
  }>;
  /** Semantic-convention schema URL. */
  schemaUrl?: string | null;
}

/** Options shared by every signal provider (tracer, meter, logger). */
export interface ProviderOptions {
  /** Entity resource, plain attribute map, or `null` for the default resource. */
  resource?: Resource | Attributes | null;
}

/** Options for starting a span. */
export interface SpanStartOptions {
  /** Explicit trace id override. */
  traceId?: string;
  /** Explicit parent span id (`null` forces a root span). */
  parentSpanId?: string | null;
  /** Initial span attributes. */
  attributes?: Attributes;
  /** Initial span links. */
  links?: SpanLinkRecord[];
  /** Span kind (`'internal'`, `'server'`, `'client'`, `'producer'`, `'consumer'`). */
  kind?: string;
}

/** Options for ending a span. */
export interface SpanEndOptions {
  /** Final attributes merged into the span at end time. */
  attributes?: Attributes;
  /** Terminal status (`null` leaves any existing status untouched). */
  status?: SpanStatus | null;
}

/** Trace context stored in the ambient async-context store as currently active. */
export interface ActiveTelemetryContext extends TraceContext {}

/** Decision a sampler returns for a candidate span. */
export interface SamplingResult {
  /** Whether the span should be recorded and exported. */
  sample: boolean;
  /** Optional attributes added to the span when sampled. */
  attributes?: Attributes;
  /** Optional amended W3C `tracestate`. */
  traceState?: string;
}

/** Caps applied to a span's attributes, events, and links before export. */
export interface SpanLimits {
  /** Maximum attributes retained per span. */
  attributeCountLimit?: number;
  /** Maximum character length for string attribute values. */
  attributeValueLengthLimit?: number;
  /** Maximum events retained per span. */
  eventCountLimit?: number;
  /** Maximum links retained per span. */
  linkCountLimit?: number;
}

/** Exporter retry policy for transient export failures. */
export interface RetryOptions {
  /** Maximum total attempts including the initial try. */
  maxAttempts?: number;
  /** Initial backoff delay in milliseconds before exponential doubling. */
  initialBackoffMillis?: number;
}
