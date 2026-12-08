/**
 * internal/opentelemetry/instrumentations/tls — internal runtime module.
 *
 * Turns the runtime's internal TLS handshake lifecycle into OpenTelemetry client
 * spans. The runtime publishes `tls.handshake.start`, `tls.handshake.end`, and
 * `tls.handshake.error` events on the internal topic bus whenever a socket
 * negotiates TLS; this instrumentation subscribes to those topics and emits one
 * `TLS <hostname>:<port>` client span per completed handshake, tagged with the
 * peer address, negotiated protocol, and the originating runtime request when
 * the handshake belongs to an outgoing fetch or proxy hop.
 *
 * Each in-flight handshake is keyed by its handshake id from the start event
 * until the matching end or error event arrives, so overlapping handshakes on
 * different connections are tracked independently. A handshake whose start event
 * was never seen (for instance because tracing was enabled mid-handshake) is
 * ignored rather than producing a span with missing timing. Spans are recorded
 * only while the tracer provider context is enabled, so enabling the
 * instrumentation while tracing is off is inert until a provider is installed.
 *
 * This is internal wiring behind the public OpenTelemetry facade — application
 * code enables the full instrumentation set through the SDK rather than
 * constructing this class directly. Use it directly only when selectively wiring
 * runtime instrumentations against a custom SDK-like sink.
 *
 * ```ts no_run
 * import { TlsInstrumentation } from 'internal:opentelemetry/instrumentations/tls';
 *
 * const instrumentation = new TlsInstrumentation();
 * const disposable = instrumentation.enable(sdk);
 *
 * // TLS handshakes now record `TLS host:port` client spans through `sdk`.
 * // Detach the topic subscriptions during shutdown.
 * disposable.dispose();
 * ```
 *
 * @internal
 */
import type { Disposable, OtelSdkLike, RuntimeTlsEvent } from '../common.ts';
import { errorTypeAttributes, instrumentSpans, runtimeTopics } from './_topic-spans.ts';
/**
 * Runtime TLS handshake instrumentation.
 *
 * Construct once, then call `enable(sdk)` to attach the topic subscriptions and
 * receive a `Disposable` that removes them again. The class holds no global
 * state, so the same instrumentation type can be enabled independently against
 * several SDK instances; a single instance, however, keeps one live map of
 * in-flight handshakes and should be `enable`d once at a time.
 *
 * Only handshakes that both start and finish while the tracer provider context
 * is enabled produce a span. A start observed with tracing off leaves nothing to
 * correlate the later end against, and an end or error whose start was never
 * recorded is silently dropped.
 *
 * ```ts no_run
 * import { TlsInstrumentation } from 'internal:opentelemetry/instrumentations/tls';
 *
 * const spans: unknown[] = [];
 * const sdk = { recordSpan: (span: unknown) => spans.push(span) };
 *
 * const disposable = new TlsInstrumentation().enable(sdk);
 * // ... run TLS traffic; each handshake pushes a span into `spans` ...
 * disposable.dispose();
 * ```
 *
 * @internal
 */
export class TlsInstrumentation {
  /**
   * Subscribes to the TLS handshake topics and streams completed spans to the sink.
   *
   * Each finished handshake produces one client span named
   * `TLS <hostname>:<port>` with `server.address`, `server.port`,
   * `tls.protocol.name` when negotiated, the originating `runtime.request_id`
   * and `runtime.request_hop` when present, and `error.message` on failure. It
   * also records one `fino.tls.handshake.duration` histogram point (seconds,
   * `error.type` on failure).
   *
   * The returned disposable removes every subscription; dispose it during SDK
   * shutdown.
   *
   * ```ts no_run
   * import { TlsInstrumentation } from 'internal:opentelemetry/instrumentations/tls';
   *
   * const disposable = new TlsInstrumentation().enable(sdk);
   * disposable.dispose();
   * ```
   *
   * @internal
   */
  enable(sdk: OtelSdkLike): Disposable {
    const protocol = (event: RuntimeTlsEvent) =>
      event.protocol ? { 'tls.protocol.name': event.protocol } : {};
    return instrumentSpans<RuntimeTlsEvent>(sdk, {
      scope: 'tls',
      topics: runtimeTopics('tls', 'handshake'),
      key: (event) => event.handshakeId,
      kind: 'client',
      name: (start) => `TLS ${start.hostname}:${start.port}`,
      attributes: (start) => ({
        'server.address': start.hostname,
        'server.port': start.port,
        ...(start.requestId ? { 'runtime.request_id': start.requestId } : {}),
        ...(typeof start.hop === 'number' ? { 'runtime.request_hop': start.hop } : {}),
      }),
      endAttributes: protocol,
      errorAttributes: (event) => ({
        ...protocol(event),
        'error.message': String((event.error as Error)?.message || event.error),
      }),
      metrics: {
        duration: {
          name: 'fino.tls.handshake.duration',
          description: 'Duration of TLS client handshakes',
        },
        attributes: (_start, end, failed) => errorTypeAttributes(end, failed),
      },
    });
  }
}
