/**
 * internal:opentelemetry/instrumentations/_topic-spans — declarative topic →
 * span/metric mapping shared by every runtime instrumentation.
 *
 * Runtime subsystems never touch the OpenTelemetry API: they publish on
 * `fino:context/topic` topics (see `internal:diagnostics`). Each instrumentation
 * used to hand-write the same subscribe/start/end/error bookkeeping to turn
 * those topics into spans. This module owns that pattern once, so an
 * instrumentation is a table of declarations:
 *
 * - `instrumentSpans(sdk, family)` maps an operation (a start topic plus
 *   optional end/error topics) to one span per operation, an optional
 *   duration histogram and counter, and optional extra metrics or logs.
 * - `instrumentEvents(sdk, family)` maps a single-phase event topic to an
 *   instant span and/or a counter.
 *
 * ## Correlation
 *
 * Phases are correlated by `family.key(event)` when given (for producers that
 * publish a fresh object per phase, keyed by a request or job id) and by
 * message identity otherwise (the `TracingTopic` contract: one mutable object
 * flows through start → end/error). Identity-correlated state lives in a
 * `WeakMap`, so an operation that never ends cannot leak.
 *
 * ## Parenting, activation, and propagation
 *
 * A span's parent is chosen when the operation starts: the trace context
 * extracted from `family.parent(start)` (default `start.parent`, a string map)
 * when present, otherwise the active span context — unless `remoteParentOnly`
 * is set. `family.links(start)` (default `start.links`) become span links. The
 * started span's context is injected into `family.inject(start)` (default
 * `start.carrier`) through the SDK propagator, so producers can carry it to
 * another Realm, process, node, or store.
 *
 * When the producer uses `TracingTopic.trace()` (or `Topic.runWithValue()`),
 * the span context is also *activated* for the traced callback by binding the
 * active telemetry context to the start topic. Code running inside the
 * operation — fetches, DNS lookups, nested operations, user spans — then
 * parents to it automatically. Plain `publish()` producers get spans but no
 * activation.
 *
 * Nothing is recorded while the tracer provider context is disabled (for
 * example inside the OTLP exporter's own requests).
 *
 * ```ts no_run
 * import { instrumentSpans } from 'internal:opentelemetry/instrumentations/_topic-spans';
 *
 * const handle = instrumentSpans(sdk, {
 *   scope: 'fino.realm',
 *   topics: { start: 'otel:runtime:realm:spawn:start', end: 'otel:runtime:realm:spawn:end' },
 *   name: () => 'realm spawn',
 *   metrics: { duration: { name: 'fino.realm.spawn.duration' } },
 * });
 * handle.dispose();
 * ```
 *
 * @internal
 */
import { subscribeMatching, topic } from '../../../context/topic.ts';
import { runtimeTopicName } from '../../diagnostics.ts';
import type { SubscriptionHandle } from '../../../context/topic.ts';
import { nowUnixNano, randomHex, runWithActiveContext, snapshotCarrier } from '../common.ts';
import type {
  ActiveTelemetryContext,
  Attributes,
  CarrierLike,
  Disposable,
  OtelSdkLike,
  Resource,
  SpanEventRecord,
  SpanLinkRecord,
  SpanRecord,
  SpanStatus,
  TraceContext,
} from '../common.ts';
import { DEFAULT_HISTOGRAM_BOUNDARIES } from '../metrics.ts';
import { getActiveSpanContext, isTracerProviderContextEnabled } from '../traces.ts';

/**
 * Explicit histogram boundaries (seconds) recommended by the OpenTelemetry
 * semantic conventions for operation durations.
 *
 * @internal
 */
export const DURATION_SECONDS_BOUNDARIES = Object.freeze([
  0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10,
]);

/**
 * Name, unit, and description of a metric instrument an instrumentation feeds.
 *
 * @internal
 */
export interface MetricSpec {
  /** Instrument name, e.g. `http.server.request.duration`. */
  name: string;
  /** UCUM unit; durations default to `s`, counters to `{operation}`. */
  unit?: string;
  /** Human-readable instrument description. */
  description?: string;
}

/**
 * One metric measurement produced by an `extra` metrics callback.
 *
 * @internal
 */
export interface MetricMeasurement extends MetricSpec {
  /** `histogram` measurements are bucketed; `counter` measurements are summed. */
  kind: 'histogram' | 'counter';
  /** Measured value. */
  value: number;
  /** Measurement attributes. */
  attributes: Attributes;
  /** Explicit histogram boundaries; defaults to the OpenTelemetry defaults. */
  boundaries?: readonly number[];
}

/** Minimal shape every runtime topic message is treated as. */
type Message = Record<string, any>;

/**
 * Declarative description of an operation topic family.
 *
 * `S` is the start message type and `E` the end/error message type (the same
 * object for `TracingTopic` producers).
 *
 * @internal
 */
export interface SpanFamily<S extends object = Message, E extends object = S> {
  /** Instrumentation scope name stamped on spans and metrics. */
  scope: string;
  /** Full topic names; `end` and `error` are optional. */
  topics: { start: string; end?: string; error?: string };
  /** Correlation key; omit to correlate by message identity. */
  key?(event: S | E): unknown;
  /** Span kind (`internal` by default). */
  kind?: string | ((start: S) => string);
  /** Span name, computed at start (no `end`) and again at end. */
  name(start: S, end?: E): string;
  /** Attributes known when the operation starts. */
  attributes?(start: S): Attributes;
  /** Attributes added when the operation ends successfully. */
  endAttributes?(end: E, start: S): Attributes;
  /** Attributes added on failure; defaults to `error.message`. */
  errorAttributes?(error: E, start: S): Attributes;
  /** Status on success; defaults to `OK`. */
  status?(end: E, start: S): SpanStatus;
  /** Status on failure; defaults to `ERROR` with the error message. */
  errorStatus?(error: E, start: S): SpanStatus;
  /** Append an OpenTelemetry `exception` event on failure. */
  recordException?: boolean;
  /** Span events added when the operation ends successfully. */
  endEvents?(end: E, start: S): SpanEventRecord[];
  /** Remote parent carrier; defaults to `start.parent`. */
  parent?(start: S): CarrierLike | undefined;
  /** Never fall back to the active span when no remote parent is present. */
  remoteParentOnly?: boolean;
  /**
   * Start a new trace instead of parenting on the active span, linking to it.
   * For long-lived spans (such as a Realm's lifetime) that would otherwise
   * outlive the operation that created them. A remote parent still applies.
   */
  root?: boolean;
  /**
   * Also inject the active baggage into the outbound carrier. Only for
   * boundaries into code this Realm trusts (for example a parent calling its
   * own child Realm); the default propagates trace identity and tracestate.
   */
  propagateBaggage?: boolean;
  /** Link carriers; defaults to `start.links`. */
  links?(start: S): CarrierLike[] | undefined;
  /** Carrier to inject the started span into; defaults to `start.carrier`. */
  inject?(start: S): CarrierLike | undefined;
  /** Copy the injected carrier onto the record as `injectedHeaders`. */
  snapshotInjected?: boolean;
  /** Notify span processors when the operation starts (`recordSpanStart`). */
  recordStart?: boolean;
  /** Bind the span context for `runWithValue`/`trace` callers (default `true`). */
  activate?: boolean;
  /** Metrics recorded when the operation finishes. */
  metrics?: {
    /** Duration histogram in seconds. */
    duration?: MetricSpec;
    /** Counter incremented once per finished operation. */
    count?: MetricSpec;
    /** Attributes for `duration` and `count`; defaults to none. */
    attributes?(start: S, end: E | undefined, failed: boolean): Attributes;
    /** Additional measurements derived from the finished operation. */
    extra?(start: S, end: E | undefined, failed: boolean): MetricMeasurement[];
  };
  /** Hook run with the finished span record, e.g. to emit a log event. */
  onFinish?(
    span: SpanRecord,
    start: S,
    end: E | undefined,
    failed: boolean,
    sdk: OtelSdkLike,
  ): void;
}

/**
 * Declarative description of a single-phase event topic.
 *
 * @internal
 */
export interface EventFamily<E extends object = Message> {
  /** Instrumentation scope name stamped on spans and metrics. */
  scope: string;
  /**
   * Full topic name, or a predicate over topic names: every topic it accepts
   * (now or when later created) is recorded, and each callback receives the
   * topic's name. Matching subscribes only once a matching topic exists.
   */
  topic: string | ((name: string) => boolean);
  /** Instant span to record per event; omit for metrics-only events. */
  span?: {
    /** Span name. */
    name(event: E, topic: string): string;
    /** Span kind (`internal` by default). */
    kind?: string;
    /** Span attributes. */
    attributes?(event: E, topic: string): Attributes;
    /** Span status; defaults to `OK`. */
    status?(event: E, topic: string): SpanStatus;
    /** Record a span only for events this accepts (metrics still count all). */
    when?(event: E, topic: string): boolean;
  };
  /** Metrics recorded per event. */
  metrics?: {
    /** Counter incremented once per event. */
    count?: MetricSpec;
    /** Attributes for `count`. */
    attributes?(event: E, topic: string): Attributes;
    /** Additional measurements derived from the event. */
    extra?(event: E, topic: string): MetricMeasurement[];
  };
  /** Hook run per event, e.g. to emit a log record. */
  onEvent?(event: E, sdk: OtelSdkLike, topic: string): void;
}

interface SpanState {
  start: object;
  /** False when a non-sampled parent means the span is not recorded. */
  recording: boolean;
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  startTimeUnixNano: number;
  kind: string;
  attributes: Attributes;
  links: SpanLinkRecord[];
  injectedHeaders?: Record<string, unknown>;
  context: ActiveTelemetryContext;
}

/** Binding target that activates a span context for a traced callback. */
const activeContextBinding = {
  runWithValue<R>(context: ActiveTelemetryContext | undefined, fn: () => R): R {
    return context ? runWithActiveContext(context, fn) : fn();
  },
};

/** Report a failure inside an instrumentation without disturbing the producer. */
function reportInstrumentationError(scope: string, error: unknown): void {
  try {
    topic('execution-flow:error').publish({
      error: error instanceof Error ? error : new Error(String(error)),
      topicName: `instrumentation:${scope}`,
    });
  } catch (_) {}
}

/**
 * Extract a string message from an error-like value, falling back to `String(error)`.
 *
 * @internal
 */
export function errorMessage(error: unknown): string {
  return String((error as Error)?.message || error);
}

/**
 * Extract an error class/type name from an error-like value, defaulting to `'Error'`.
 *
 * @internal
 */
export function errorName(error: unknown): string {
  return (error as Error)?.name || 'Error';
}

/**
 * Extract `runtime.request_id` and `runtime.request_hop` attributes when present on an event.
 *
 * @internal
 */
export function requestAttributes(event: { requestId?: string; hop?: number }): Attributes {
  return {
    ...(event.requestId ? { 'runtime.request_id': event.requestId } : {}),
    ...(typeof event.hop === 'number' ? { 'runtime.request_hop': event.hop } : {}),
  };
}

function nonEmptyCarrier(carrier: unknown): carrier is CarrierLike {
  if (carrier === null || typeof carrier !== 'object') return false;
  // Header-like carriers expose entries through get()/keys(), not own keys.
  return typeof (carrier as CarrierLike).get === 'function' || Object.keys(carrier).length > 0;
}

function extract(sdk: OtelSdkLike, carrier: unknown): TraceContext | null {
  if (!nonEmptyCarrier(carrier)) return null;
  const extracted = sdk.propagator.extract(carrier);
  return extracted?.traceId && extracted.spanId ? extracted : null;
}

function timeOf(event: object | undefined): number {
  const time = (event as { timeUnixNano?: number } | undefined)?.timeUnixNano;
  return typeof time === 'number' && time > 0 ? time : nowUnixNano();
}

function resourceOf(...events: Array<object | undefined>): Resource | undefined {
  for (const event of events) {
    const resource = (event as { resource?: Resource } | undefined)?.resource;
    if (resource) return resource;
  }
  return undefined;
}

/**
 * Record one metric measurement on `sdk` under `scope`.
 *
 * @internal
 */
export function recordMeasurement(
  sdk: OtelSdkLike,
  scope: string,
  measurement: MetricMeasurement,
  timeUnixNano: number = nowUnixNano(),
): void {
  sdk.recordMetric({
    name: measurement.name,
    kind: measurement.kind,
    unit: measurement.unit ?? (measurement.kind === 'counter' ? '{operation}' : 's'),
    ...(measurement.description ? { description: measurement.description } : {}),
    value: measurement.value,
    attributes: measurement.attributes,
    scope: { name: scope },
    timeUnixNano,
    ...(measurement.kind === 'histogram'
      ? { explicitBounds: [...(measurement.boundaries ?? DEFAULT_HISTOGRAM_BOUNDARIES)] }
      : {}),
  });
}

function startContext(
  remote: TraceContext | null,
  remoteParentOnly: boolean,
): { parent: TraceContext | null; inherited: TraceContext | null } {
  if (remote) return { parent: remote, inherited: remote };
  const active = getActiveSpanContext();
  if (remoteParentOnly) return { parent: null, inherited: null };
  return { parent: active?.traceId && active.spanId ? active : null, inherited: active };
}

function withCreatorLink(
  links: SpanLinkRecord[],
  creator: TraceContext | null | undefined,
): SpanLinkRecord[] {
  if (!creator?.traceId || !creator.spanId) return links;
  links.push({
    traceId: creator.traceId,
    spanId: creator.spanId,
    ...(creator.traceState ? { traceState: creator.traceState } : {}),
  });
  return links;
}

function linkRecords(sdk: OtelSdkLike, carriers: CarrierLike[] | undefined): SpanLinkRecord[] {
  if (!Array.isArray(carriers)) return [];
  const links: SpanLinkRecord[] = [];
  for (const carrier of carriers) {
    const context = extract(sdk, carrier);
    if (!context) continue;
    links.push({
      traceId: context.traceId!,
      spanId: context.spanId!,
      ...(context.traceState ? { traceState: context.traceState } : {}),
    });
  }
  return links;
}

/**
 * Turn an operation topic family into spans and metrics on `sdk`.
 *
 * Returns a disposable that removes every subscription and context binding.
 * See the module overview for correlation, parenting, and activation rules.
 *
 * ```ts no_run
 * import { instrumentSpans } from 'internal:opentelemetry/instrumentations/_topic-spans';
 *
 * const handle = instrumentSpans(sdk, {
 *   scope: 'dns',
 *   topics: {
 *     start: 'otel:runtime:dns:lookup:start',
 *     end: 'otel:runtime:dns:lookup:end',
 *     error: 'otel:runtime:dns:lookup:error',
 *   },
 *   key: (event) => event.lookupId,
 *   kind: 'client',
 *   name: (start) => `DNS ${start.hostname}`,
 * });
 * handle.dispose();
 * ```
 *
 * @internal
 */
/** A map that holds object keys weakly and primitive keys strongly. */
class WeakableMap<V> {
  #objects = new WeakMap<object, V>();
  #primitives = new Map<unknown, V>();
  #isObject(key: unknown): key is object {
    return (typeof key === 'object' && key !== null) || typeof key === 'function';
  }
  get(key: unknown): V | undefined {
    return this.#isObject(key) ? this.#objects.get(key) : this.#primitives.get(key);
  }
  set(key: unknown, value: V): void {
    if (this.#isObject(key)) this.#objects.set(key, value);
    else this.#primitives.set(key, value);
  }
  delete(key: unknown): void {
    if (this.#isObject(key)) this.#objects.delete(key);
    else this.#primitives.delete(key);
  }
}

export function instrumentSpans<S extends object = Message, E extends object = S>(
  sdk: OtelSdkLike,
  family: SpanFamily<S, E>,
): Disposable {
  // Object keys (a connection, a stream) are held weakly, so a span whose end
  // never arrives does not keep its transport object alive.
  const keyed = new WeakableMap<SpanState>();
  const byIdentity = new WeakMap<object, SpanState>();
  const keyOf = family.key;
  const lookup = (event: S | E): SpanState | undefined =>
    keyOf ? keyed.get(keyOf(event)) : byIdentity.get(event);
  const take = (event: S | E): SpanState | undefined => {
    if (keyOf) {
      const key = keyOf(event);
      const state = keyed.get(key);
      if (state) keyed.delete(key);
      return state;
    }
    const state = byIdentity.get(event);
    if (state) byIdentity.delete(event);
    return state;
  };

  // Observer failures (a throwing propagator, extractor, or attribute
  // builder) must never fail the instrumented operation.
  const begin = (start: S): SpanState | undefined => {
    try {
      return beginUnsafe(start);
    } catch (error) {
      reportInstrumentationError(family.scope, error);
      return undefined;
    }
  };
  const beginUnsafe = (start: S): SpanState | undefined => {
    if (!isTracerProviderContextEnabled()) return undefined;
    if (keyOf && keyOf(start) === undefined) return undefined;
    const existing = lookup(start);
    if (existing) return existing;
    const message = start as Message;
    const remote = extract(sdk, family.parent ? family.parent(start) : message.parent);
    const creator = family.root === true && !remote ? getActiveSpanContext() : undefined;
    const { parent, inherited } = startContext(
      remote,
      family.remoteParentOnly === true || family.root === true,
    );
    const traceId = parent?.traceId || randomHex(32);
    const spanId = randomHex(16);
    const traceFlags = inherited?.traceFlags ?? 1;
    // Parent-based sampling: a parent that was not sampled keeps its children
    // unrecorded, while the context still propagates with the same flags.
    const recording = (traceFlags & 1) === 1;
    const kind =
      typeof family.kind === 'function' ? family.kind(start) : (family.kind ?? 'internal');
    const state: SpanState = {
      start,
      recording,
      traceId,
      spanId,
      parentSpanId: parent?.spanId || null,
      startTimeUnixNano: timeOf(start),
      kind,
      attributes: family.attributes ? family.attributes(start) : {},
      links: withCreatorLink(
        linkRecords(sdk, family.links ? family.links(start) : message.links),
        creator,
      ),
      context: {
        traceId,
        spanId,
        traceFlags,
        ...(inherited?.traceState ? { traceState: inherited.traceState } : {}),
        ...(inherited?.baggage ? { baggage: inherited.baggage } : {}),
      },
    };
    const carrier = family.inject ? family.inject(start) : message.carrier;
    if (carrier !== null && typeof carrier === 'object') {
      sdk.propagator.inject(carrier, {
        traceId,
        spanId,
        traceFlags,
        ...(inherited?.traceState ? { traceState: inherited.traceState } : {}),
        ...(family.propagateBaggage && inherited?.baggage ? { baggage: inherited.baggage } : {}),
      });
      if (family.snapshotInjected) state.injectedHeaders = snapshotCarrier(carrier);
    }
    if (keyOf) keyed.set(keyOf(start), state);
    else byIdentity.set(start, state);
    if (family.recordStart && recording) {
      const resource = resourceOf(start);
      sdk.recordSpanStart({
        name: family.name(start),
        kind,
        traceId,
        spanId,
        parentSpanId: state.parentSpanId,
        startTimeUnixNano: state.startTimeUnixNano,
        attributes: state.attributes,
        scope: { name: family.scope },
        ...(resource ? { resource } : {}),
      });
    }
    return state;
  };

  const finish = (event: E, failed: boolean): void => {
    const state = take(event);
    if (!state || !isTracerProviderContextEnabled()) return;
    try {
      finishState(state, event, failed);
    } catch (error) {
      reportInstrumentationError(family.scope, error);
    }
  };
  const finishState = (state: SpanState, event: E, failed: boolean): void => {
    const start = state.start as S;
    const error = (event as Message).error;
    const endTimeUnixNano = timeOf(event);
    const attributes: Attributes = {
      ...state.attributes,
      ...(failed
        ? family.errorAttributes
          ? family.errorAttributes(event, start)
          : { 'error.message': errorMessage(error) }
        : {
            // An end event can still report a failure (for example a redirect
            // the caller refused); keep its message unless the family overrides.
            ...(error instanceof Error || (typeof error === 'string' && error)
              ? { 'error.message': errorMessage(error) }
              : {}),
            ...(family.endAttributes ? family.endAttributes(event, start) : {}),
            ...((event as Message).abandoned === true ? { 'fino.abandoned': true } : {}),
          }),
    };
    const abandoned = !failed && (event as Message).abandoned === true;
    const status: SpanStatus = failed
      ? family.errorStatus
        ? family.errorStatus(event, start)
        : { code: 'ERROR', message: errorMessage(error) }
      : abandoned
        ? { code: 'ERROR', message: 'abandoned' }
        : family.status
          ? family.status(event, start)
          : { code: 'OK' };
    const events: SpanEventRecord[] = failed ? [] : (family.endEvents?.(event, start) ?? []);
    if (failed && family.recordException && error !== undefined) {
      events.push({
        name: 'exception',
        timeUnixNano: endTimeUnixNano,
        attributes: {
          'exception.type': errorName(error),
          'exception.message': errorMessage(error),
          ...((error as Error)?.stack ? { 'exception.stacktrace': (error as Error).stack } : {}),
        },
      });
    }
    const resource = resourceOf(event, start);
    const span: SpanRecord = {
      name: family.name(start, event),
      kind: state.kind,
      traceId: state.traceId,
      spanId: state.spanId,
      ...(state.parentSpanId ? { parentSpanId: state.parentSpanId } : {}),
      startTimeUnixNano: state.startTimeUnixNano,
      endTimeUnixNano,
      attributes,
      scope: { name: family.scope },
      ...(resource ? { resource } : {}),
      ...(state.links.length > 0 ? { links: state.links } : {}),
      ...(events.length > 0 ? { events } : {}),
      ...(state.injectedHeaders ? { injectedHeaders: state.injectedHeaders } : {}),
      status,
    };
    if (state.recording) sdk.recordSpan(span);
    const metrics = family.metrics;
    if (metrics) {
      const metricAttributes = metrics.attributes ? metrics.attributes(start, event, failed) : {};
      if (metrics.duration) {
        recordMeasurement(
          sdk,
          family.scope,
          {
            ...metrics.duration,
            kind: 'histogram',
            value: Math.max(0, endTimeUnixNano - state.startTimeUnixNano) / 1e9,
            attributes: metricAttributes,
            boundaries: DURATION_SECONDS_BOUNDARIES,
          },
          endTimeUnixNano,
        );
      }
      if (metrics.count) {
        recordMeasurement(
          sdk,
          family.scope,
          { ...metrics.count, kind: 'counter', value: 1, attributes: metricAttributes },
          endTimeUnixNano,
        );
      }
      for (const measurement of metrics.extra?.(start, event, failed) ?? []) {
        recordMeasurement(sdk, family.scope, measurement, endTimeUnixNano);
      }
    }
    family.onFinish?.(span, start, event, failed, sdk);
  };

  const handles: Array<{ dispose(): void }> = [];
  const startTopic = topic<S>(family.topics.start);
  if (family.activate !== false) {
    handles.push(startTopic.bindContext(activeContextBinding, (start) => begin(start)?.context));
  }
  handles.push(startTopic.subscribe((start) => void begin(start)));
  if (family.topics.end) {
    handles.push(topic<E>(family.topics.end).subscribe((end) => finish(end, false)));
  }
  if (family.topics.error) {
    handles.push(topic<E>(family.topics.error).subscribe((error) => finish(error, true)));
  }
  return disposeAll(handles);
}

/**
 * Turn a single-phase event topic into instant spans and/or metrics on `sdk`.
 *
 * Instant spans start and end at the event's `timeUnixNano` (or now), parent
 * to `event.parent` or the active span, and link to `event.links`.
 *
 * ```ts no_run
 * import { instrumentEvents } from 'internal:opentelemetry/instrumentations/_topic-spans';
 *
 * const handle = instrumentEvents(sdk, {
 *   scope: 'fino.retry',
 *   topic: 'fino:retry',
 *   span: { name: (event) => `retry ${event.name ?? 'operation'}` },
 *   metrics: { count: { name: 'fino.retry.attempts' } },
 * });
 * handle.dispose();
 * ```
 *
 * @internal
 */
export function instrumentEvents<E extends object = Message>(
  sdk: OtelSdkLike,
  family: EventFamily<E>,
): Disposable {
  const record = (event: E, name: string): void => {
    if (!isTracerProviderContextEnabled()) return;
    const message = event as Message;
    const time = timeOf(event);
    if (family.span && (family.span.when === undefined || family.span.when(event, name))) {
      const remote = extract(sdk, message.parent);
      const { parent, inherited } = startContext(remote, false);
      const resource = resourceOf(event);
      const links = linkRecords(sdk, message.links);
      // Parent-based sampling, as for operation spans.
      if (((inherited?.traceFlags ?? 1) & 1) === 1)
        sdk.recordSpan({
          name: family.span.name(event, name),
          kind: family.span.kind ?? 'internal',
          traceId: parent?.traceId || randomHex(32),
          spanId: randomHex(16),
          ...(parent?.spanId ? { parentSpanId: parent.spanId } : {}),
          startTimeUnixNano: time,
          endTimeUnixNano: time,
          attributes: family.span.attributes ? family.span.attributes(event, name) : {},
          scope: { name: family.scope },
          ...(resource ? { resource } : {}),
          ...(links.length > 0 ? { links } : {}),
          status: family.span.status ? family.span.status(event, name) : { code: 'OK' },
        });
    }
    const metrics = family.metrics;
    if (metrics?.count) {
      recordMeasurement(
        sdk,
        family.scope,
        {
          ...metrics.count,
          kind: 'counter',
          value: 1,
          attributes: metrics.attributes ? metrics.attributes(event, name) : {},
        },
        time,
      );
    }
    for (const measurement of metrics?.extra?.(event, name) ?? []) {
      recordMeasurement(sdk, family.scope, measurement, time);
    }
    family.onEvent?.(event, sdk, name);
  };
  const source = family.topic;
  const handle: SubscriptionHandle =
    typeof source === 'string'
      ? topic<E>(source).subscribe((event) => record(event, source))
      : subscribeMatching<E>(source, record);
  return handle;
}

/**
 * Combine disposables into one that disposes each exactly once, in order.
 *
 * ```ts no_run
 * import { disposeAll } from 'internal:opentelemetry/instrumentations/_topic-spans';
 *
 * const handle = disposeAll([first, second]);
 * handle.dispose();
 * ```
 *
 * @internal
 */
export function disposeAll(disposables: Array<{ dispose(): void }>): Disposable {
  let disposed = false;
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const disposable of disposables) disposable.dispose();
    },
  };
}

/**
 * Drop `undefined` and `null` values from an attribute bag.
 *
 * ```ts no_run
 * import { definedAttributes } from 'internal:opentelemetry/instrumentations/_topic-spans';
 *
 * definedAttributes({ a: 1, b: undefined }); // { a: 1 }
 * ```
 *
 * @internal
 */
export function definedAttributes(attributes: Attributes): Attributes {
  const out: Attributes = {};
  for (const key in attributes) {
    const value = attributes[key];
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out;
}

/**
 * The `start`/`end`/`error` topic names of a runtime operation family
 * (`otel:runtime:<domain>:<operation>:<phase>`).
 *
 * ```ts no_run
 * import { runtimeTopics } from 'internal:opentelemetry/instrumentations/_topic-spans';
 *
 * runtimeTopics('dns', 'lookup').start; // 'otel:runtime:dns:lookup:start'
 * ```
 *
 * @internal
 */
export function runtimeTopics(
  domain: string,
  operation: string,
): { start: string; end: string; error: string } {
  return {
    start: runtimeTopicName(domain, operation, 'start'),
    end: runtimeTopicName(domain, operation, 'end'),
    error: runtimeTopicName(domain, operation, 'error'),
  };
}

/**
 * Attributes describing a failure for metric series: `error.type` set to the
 * error's class name when `failed`, otherwise nothing.
 *
 * @internal
 */
export function errorTypeAttributes(event: object | undefined, failed: boolean): Attributes {
  if (!failed) return {};
  return { 'error.type': errorName((event as Message | undefined)?.error) };
}
