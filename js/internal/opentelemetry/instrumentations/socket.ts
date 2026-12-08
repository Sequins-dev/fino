/**
 * internal:opentelemetry/instrumentations/socket — client spans for outbound socket connects.
 *
 * The runtime's networking layer publishes a small lifecycle protocol on the
 * OpenTelemetry runtime topic bus whenever it opens a socket: a
 * `socket.connect.start` event when a connect begins, then exactly one
 * `socket.connect.end` (success) or `socket.connect.error` (failure) when it
 * resolves. This instrumentation subscribes to that protocol and turns each
 * completed connect into a single `client`-kind span named `CONNECT
 * <host>:<port>`, stitched into whatever trace was active on the async context
 * when the connect started (via the shared runtime client-span factory).
 *
 * Correlation is by connect id: the `start` event's payload is stashed in an
 * in-flight map keyed by `connectId`, and the matching `end`/`error` event looks
 * it up, computes the duration, and emits the span. This design means the span
 * is only produced once the outcome is known, so its status and any error
 * message reflect the real result rather than an optimistic guess. Events with
 * no recorded start (for instance if the instrumentation was enabled mid-connect)
 * are silently ignored, and spans are only recorded while tracer-provider context
 * recording is enabled — when tracing is disabled no map entries are created and
 * nothing is emitted, so the instrumentation adds negligible overhead.
 *
 * This module is internal to the OpenTelemetry implementation. Application code
 * does not import it directly; the OTel SDK wires it up alongside the other
 * runtime instrumentations and passes itself in as the span sink.
 *
 * ```ts no_run
 *   import { SocketInstrumentation } from 'internal:opentelemetry/instrumentations/socket';
 *   import { getSpanProcessor } from 'internal:opentelemetry/traces.ts';
 *
 *   const instrumentation = new SocketInstrumentation();
 *   const subscription = instrumentation.enable({
 *     recordSpan(span) {
 *       getSpanProcessor()?.onEnd(span);
 *     },
 *   });
 *
 *   // ... later, during SDK shutdown:
 *   subscription.dispose();
 * ```
 *
 * @internal
 */
import type { Disposable, OtelSdkLike, RuntimeSocketEvent } from '../common.ts';
import { errorTypeAttributes, instrumentSpans, runtimeTopics } from './_topic-spans.ts';
/**
 * Turns runtime socket-connect topic events into client spans.
 *
 * An instance holds the in-flight connect map for a single subscription to the
 * three `socket.connect.*` topics. Construct one, call `enable` to start
 * recording, and hold the returned disposable so the subscriptions can be torn
 * down cleanly at shutdown. A single instance can be enabled once; enabling
 * again would create a second, independent set of subscriptions sharing the same
 * in-flight map, so create a fresh instance per SDK if you need to re-enable.
 *
 * Spans are only emitted while tracer-provider context recording is enabled, and
 * only for connects whose `start` event was observed. A connect that ends or
 * errors without a matching start (or while tracing was disabled at start time)
 * produces no span.
 *
 * ```ts no_run
 *   import { SocketInstrumentation } from 'internal:opentelemetry/instrumentations/socket';
 *
 *   const recorded = [];
 *   const instrumentation = new SocketInstrumentation();
 *   const subscription = instrumentation.enable({
 *     recordSpan(span) {
 *       recorded.push(span);
 *     },
 *   });
 *
 *   // outbound connects flowing through the runtime now produce
 *   // `CONNECT <host>:<port>` client spans in `recorded`.
 *   subscription.dispose();
 * ```
 *
 * @internal
 */
export class SocketInstrumentation {
  /**
   * Subscribes to the socket connect topics and streams completed spans to the sink.
   *
   * Each finished connect produces one client span named
   * `CONNECT <host>:<port>` with `net.transport` (default `tcp`),
   * `net.peer.name`, `net.peer.port`, the originating `runtime.request_id` and
   * `runtime.request_hop` when present, and `error.message` on failure. It
   * also records one `fino.socket.connect.duration` histogram point (seconds,
   * attributed by `net.transport` and `error.type` on failure).
   *
   * The returned disposable removes every subscription; dispose it during SDK
   * shutdown.
   *
   * ```ts no_run
   * import { SocketInstrumentation } from 'internal:opentelemetry/instrumentations/socket';
   *
   * const disposable = new SocketInstrumentation().enable(sdk);
   * disposable.dispose();
   * ```
   *
   * @internal
   */
  enable(sdk: OtelSdkLike): Disposable {
    return instrumentSpans<RuntimeSocketEvent>(sdk, {
      scope: 'socket',
      topics: runtimeTopics('socket', 'connect'),
      key: (event) => event.connectId,
      kind: 'client',
      name: (start) => `CONNECT ${start.host}:${start.port}`,
      attributes: (start) => ({
        'net.transport': start.transport || 'tcp',
        'net.peer.name': start.host,
        'net.peer.port': start.port,
        ...(start.requestId ? { 'runtime.request_id': start.requestId } : {}),
        ...(typeof start.hop === 'number' ? { 'runtime.request_hop': start.hop } : {}),
      }),
      metrics: {
        duration: {
          name: 'fino.socket.connect.duration',
          description: 'Duration of outbound socket connects',
        },
        attributes: (start, end, failed) => ({
          'net.transport': start.transport || 'tcp',
          ...errorTypeAttributes(end, failed),
        }),
      },
    });
  }
}
