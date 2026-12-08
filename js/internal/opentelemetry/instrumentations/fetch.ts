/**
 * internal:opentelemetry/instrumentations/fetch — client spans for outgoing fetch requests.
 *
 * This instrumentation turns the runtime's fetch request lifecycle into
 * OpenTelemetry client spans. The runtime publishes `fetch.request.start`,
 * `fetch.request.end`, and `fetch.request.error` events on the shared topic bus
 * for every outgoing `fetch()` call; this module subscribes to those topics,
 * correlates them by request id, and emits one span per request through the SDK
 * it is enabled with. Because the runtime, not this module, owns the fetch call
 * site, instrumentation is fully out-of-band: application code keeps using the
 * standard `fetch()` global and never references this class directly.
 *
 * On a start event the active span context (if any) supplies the parent trace
 * id and parent span id; when there is no active context a fresh 128-bit trace
 * id is generated so the outgoing request still carries a valid W3C trace. The
 * SDK propagator is asked to inject `traceparent`/`tracestate` into the request
 * header carrier, so the downstream service continues the same trace. A snapshot
 * of the injected headers is retained and attached to the finished span for
 * debugging. On finish the span is named `<method> <url>`, tagged with
 * `http.request.method`, `url.full`, and `http.response.status_code`, and marked
 * as an error when the response status is 500 or higher or when the request
 * rejected. Spans are only produced while tracer-provider context recording is
 * enabled; when it is disabled, start and finish events are dropped and no state
 * accumulates. End or error events without a matching start (for example, a
 * request that began while recording was off) are ignored.
 *
 * This is internal plumbing wired up by the OpenTelemetry SDK's instrumentation
 * registry, not a public API. Enable it through the SDK rather than constructing
 * it yourself.
 *
 * ```ts no_run
 * import { FetchInstrumentation } from 'internal:opentelemetry/instrumentations/fetch';
 *
 * const disposable = new FetchInstrumentation().enable({
 *   propagator: {
 *     inject(carrier, ctx) { carrier.traceparent = `00-${ctx.traceId}-${ctx.spanId}-01`; },
 *   },
 *   recordSpan(span) { console.log(span.name, span.status?.code); },
 * });
 *
 * await fetch('https://example.com/api');  // emits a "GET https://example.com/api" span
 * disposable.dispose();
 * ```
 *
 * See the W3C Trace Context specification: https://www.w3.org/TR/trace-context/
 *
 * @internal
 */
import type { Disposable, OtelSdkLike, RuntimeHttpRequestEvent } from '../common.ts';
import {
  definedAttributes,
  errorTypeAttributes,
  instrumentSpans,
  runtimeTopics,
} from './_topic-spans.ts';
/**
 * Runtime fetch client instrumentation.
 *
 * Instances are stateless until `enable()` is called. The class holds a map of
 * in-flight requests keyed by request id: a start event inserts an entry that
 * records the allocated trace and span ids, the parent span id, the start
 * timestamp, and the snapshot of injected headers; the matching end or error
 * event removes the entry and hands the assembled span to the SDK. Requests that
 * never receive a start event (or that start while recording is disabled) leave
 * no entry, so their end events are silently ignored.
 *
 * One `FetchInstrumentation` can be enabled against exactly one SDK at a time.
 * Enabling twice creates independent subscriptions; dispose each returned
 * handle to unsubscribe. The class does not deduplicate or throttle — every
 * fetch lifecycle produces at most one span while recording is enabled.
 *
 * ```ts no_run
 * import { FetchInstrumentation } from 'internal:opentelemetry/instrumentations/fetch';
 *
 * const spans: unknown[] = [];
 * const instrumentation = new FetchInstrumentation();
 * const disposable = instrumentation.enable({
 *   propagator: { inject() {} },
 *   recordSpan(span) { spans.push(span); },
 * });
 * // ... application makes fetch() calls ...
 * disposable.dispose();
 * ```
 *
 * @internal
 */
export class FetchInstrumentation {
  /**
   * Subscribe to the fetch request topics and begin recording client spans.
   *
   * At request start a span id is allocated (joining the active trace when one
   * exists) and its context is injected into the outgoing request headers via
   * the SDK propagator, so the remote server sees a `traceparent`. The
   * finished span is named `<METHOD> <url>` with `http.request.method`,
   * `url.full`, `http.response.status_code`, and `error.message` on network
   * failure, and carries the injected headers as `injectedHeaders`. Status is
   * `ERROR` for 5xx responses and failures. Each request also records one
   * `http.client.request.duration` histogram point (seconds, by method and
   * status code).
   *
   * The returned disposable removes every subscription.
   *
   * ```ts no_run
   * import { FetchInstrumentation } from 'internal:opentelemetry/instrumentations/fetch';
   *
   * const handle = new FetchInstrumentation().enable(sdk);
   * handle.dispose();
   * ```
   *
   * @internal
   */
  enable(sdk: OtelSdkLike): Disposable {
    return instrumentSpans<RuntimeHttpRequestEvent>(sdk, {
      scope: 'fetch',
      topics: runtimeTopics('fetch', 'request'),
      key: (event) => event.requestId,
      kind: 'client',
      name: (start) => `${start.method} ${start.url}`,
      attributes: (start) => ({
        ...(start.method ? { 'http.request.method': start.method } : {}),
        ...(start.url ? { 'url.full': start.url } : {}),
      }),
      endAttributes: (end) =>
        end.statusCode ? { 'http.response.status_code': end.statusCode } : {},
      // A refused redirect fails with the response status still known.
      errorAttributes: (error) => ({
        ...(error.statusCode ? { 'http.response.status_code': error.statusCode } : {}),
        ...(error.error !== undefined
          ? { 'error.message': String((error.error as Error)?.message || error.error) }
          : {}),
      }),
      inject: (start) => start.headers || {},
      snapshotInjected: true,
      status: (end) =>
        (end.statusCode || 0) >= 500
          ? { code: 'ERROR', message: String(end.statusCode) }
          : { code: 'OK' },
      activate: false,
      metrics: {
        duration: {
          name: 'http.client.request.duration',
          description: 'Duration of HTTP client requests',
        },
        attributes: (start, end, failed) =>
          definedAttributes({
            'http.request.method': start.method,
            'http.response.status_code': end?.statusCode,
            ...errorTypeAttributes(end, failed),
          }),
      },
    });
  }
}
