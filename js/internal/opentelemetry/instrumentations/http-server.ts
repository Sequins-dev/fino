/**
 * internal:opentelemetry/instrumentations/http-server — server-side HTTP tracing.
 *
 * Bridges the runtime's HTTP server request lifecycle onto OpenTelemetry server
 * spans. The runtime publishes `http.server request start`, `end`, and `error`
 * events on the shared telemetry topic bus (see `otelRuntimeTopic` in
 * `../common.ts`); this instrumentation subscribes to them, opens a span on each
 * start, and closes it on the matching end or error. It never touches sockets or
 * the HTTP layer directly — it only observes events, so it stays decoupled from
 * `serve.ts` and works for any server that emits the runtime topics.
 *
 * On a start event it extracts inbound W3C propagation context from the request
 * headers (via the SDK's propagator), mints a fresh span id, records the pending
 * span keyed by request id, notifies the SDK with `recordSpanStart`, and installs
 * the span context so the handler and any downstream instrumentations (fetch,
 * DNS, socket, TLS) parent their child spans correctly. The matching end or error
 * event finalizes and emits the span through `recordSpan`. Events whose request
 * id has no recorded start are ignored, so a late or duplicate end is harmless.
 * All handlers no-op while the tracer provider context is disabled, letting the
 * runtime keep emitting events cheaply when tracing is off.
 *
 * This is internal plumbing wired up by the OpenTelemetry SDK, not something
 * applications construct directly; the SDK owns the propagator and span sinks.
 *
 * ```ts no_run
 * import { HttpServerInstrumentation } from 'internal:opentelemetry/instrumentations/http-server';
 *
 * // The SDK supplies the propagator and span recorders; enable() returns a
 * // disposable that tears down every subscription.
 * const instrumentation = new HttpServerInstrumentation();
 * const handle = instrumentation.enable(sdk);
 * // ...serve requests; spans are produced automatically...
 * handle.dispose();
 * ```
 *
 * See the OpenTelemetry HTTP semantic conventions:
 * https://opentelemetry.io/docs/specs/semconv/http/http-spans/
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
 * Turns runtime HTTP server request events into OpenTelemetry server spans.
 *
 * One instance owns a map of in-flight spans keyed by request id. Calling
 * `enable` wires up subscriptions to the `http.server` start, end, and error
 * runtime topics; the returned disposable removes them again. A start event
 * extracts inbound propagation context, records the pending span, and installs
 * the span context for the handler. The matching end or error event finalizes
 * that span: end events attach the response status code and mark 5xx responses
 * as errors, while error events attach the thrown error's message and mark the
 * span as errored. End or error events without a recorded start are ignored, so
 * the instrumentation tolerates duplicate or out-of-order runtime events.
 *
 * The instance is reusable — call `enable` again after disposing to resubscribe.
 * Enabling twice concurrently creates duplicate subscriptions and would record
 * each span twice, so dispose the previous handle first.
 *
 * ```ts no_run
 * import { HttpServerInstrumentation } from 'internal:opentelemetry/instrumentations/http-server';
 *
 * const instrumentation = new HttpServerInstrumentation();
 * const handle = instrumentation.enable(sdk);
 * // Every request the runtime serves now produces a server span through `sdk`.
 * handle.dispose();
 * ```
 *
 * @internal
 */
export class HttpServerInstrumentation {
  /**
   * Subscribe to the HTTP server request topics and begin recording server spans.
   *
   * At request start the incoming `traceparent`/`tracestate` headers are
   * extracted through the SDK propagator; the extracted context becomes the
   * span's parent, otherwise the span is a new root. Span processors are
   * notified at start, and the span context is activated for the handler
   * (the server publishes its start event with `runWithValue`), so handler
   * code and nested instrumentations parent to the request automatically.
   *
   * The finished span is named `<METHOD> <route>` with `http.request.method`,
   * `http.route`, `url.full`, `http.response.status_code`, and `error.message`
   * on handler failure; status is `ERROR` for 5xx responses and failures.
   * Each request also records one `http.server.request.duration` histogram
   * point (seconds, by method, route, and status code).
   *
   * The returned disposable removes every subscription.
   *
   * ```ts no_run
   * import { HttpServerInstrumentation } from 'internal:opentelemetry/instrumentations/http-server';
   *
   * const handle = new HttpServerInstrumentation().enable(sdk);
   * handle.dispose();
   * ```
   *
   * @internal
   */
  enable(sdk: OtelSdkLike): Disposable {
    return instrumentSpans<RuntimeHttpRequestEvent>(sdk, {
      scope: 'http.server',
      topics: runtimeTopics('http.server', 'request'),
      key: (event) => event.requestId,
      kind: 'server',
      name: (start, end) => `${start.method || 'HTTP'} ${start.route || end?.route || '/'}`,
      attributes: (start) => ({
        'http.request.method': start.method,
        'http.route': start.route,
        ...(start.url ? { 'url.full': start.url } : {}),
        ...((start as { protocol?: string }).protocol
          ? { 'network.protocol.version': (start as { protocol?: string }).protocol! }
          : {}),
      }),
      endAttributes: (end) =>
        end.statusCode !== undefined ? { 'http.response.status_code': end.statusCode } : {},
      parent: (start) => start.headers || {},
      remoteParentOnly: true,
      inject: () => undefined,
      recordStart: true,
      status: (end) =>
        (end.statusCode || 0) >= 500
          ? { code: 'ERROR', message: String(end.statusCode) }
          : { code: 'OK' },
      metrics: {
        duration: {
          name: 'http.server.request.duration',
          description: 'Duration of HTTP server requests',
        },
        attributes: (start, end, failed) =>
          definedAttributes({
            'http.request.method': start.method,
            'http.route': start.route,
            'http.response.status_code': failed ? undefined : end?.statusCode,
            ...errorTypeAttributes(end, failed),
          }),
      },
    });
  }
}
