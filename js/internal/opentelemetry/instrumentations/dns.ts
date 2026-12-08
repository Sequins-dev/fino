/**
 * internal/opentelemetry/instrumentations/dns — internal runtime module.
 *
 * Converts the runtime's DNS lookup lifecycle into OpenTelemetry client spans.
 * The runtime publishes `dns.lookup.start`, `dns.lookup.end`, and
 * `dns.lookup.error` topic events for each name resolution it performs; this
 * instrumentation subscribes to all three and correlates them by lookup id.
 *
 * A start event opens an in-flight entry that captures the hostname, the
 * originating request id and hop (when the lookup was triggered while handling
 * an instrumented request), and a start timestamp. The matching end or error
 * event closes the entry and emits a single `DNS <hostname>` client span
 * through the SDK sink. Spans are only recorded while tracer-context recording
 * is enabled, so instrumentation left enabled across a provider shutdown stops
 * producing data without needing to be torn down. End or error events whose
 * lookup id was never opened — for example because recording was disabled when
 * the lookup began — are ignored rather than producing an orphan span.
 *
 * This is internal plumbing wired up by the OpenTelemetry SDK, not something
 * applications construct directly. It is documented here for runtime
 * maintainers; the private state is visible only when docs are built with
 * `--include-private`.
 *
 * ```ts no_run
 * import { DnsInstrumentation } from 'internal:opentelemetry/instrumentations/dns';
 *
 * const instrumentation = new DnsInstrumentation();
 * const disposable = instrumentation.enable({
 *   recordSpan(span) {
 *     console.log(span.name); // e.g. "DNS example.com"
 *   },
 * });
 *
 * // On SDK shutdown:
 * disposable.dispose();
 * ```
 *
 * @internal
 */
import type { Disposable, OtelSdkLike, RuntimeDnsEvent } from '../common.ts';
import { errorTypeAttributes, instrumentSpans, runtimeTopics } from './_topic-spans.ts';
/**
 * Turns runtime DNS lookup events into client spans.
 *
 * A single instance owns the map of in-flight lookups keyed by lookup id. It
 * holds no configuration: construct it, call `enable` once with the SDK sink
 * that should receive completed spans, and keep the
 * returned disposable to unsubscribe at shutdown. Recording is gated on the
 * tracer provider's context recording flag, so spans are suppressed while
 * tracing is paused even though the subscriptions stay live.
 *
 * ```ts no_run
 * import { DnsInstrumentation } from 'internal:opentelemetry/instrumentations/dns';
 *
 * const spans: unknown[] = [];
 * const instrumentation = new DnsInstrumentation();
 * const disposable = instrumentation.enable({
 *   recordSpan(span) {
 *     spans.push(span);
 *   },
 * });
 *
 * // ...run instrumented DNS lookups, then tear down:
 * disposable.dispose();
 * ```
 *
 * @internal
 */
export class DnsInstrumentation {
  /**
   * Subscribes to the DNS lookup topics and streams completed spans to the sink.
   *
   * Each finished lookup produces one client span named `DNS <hostname>`
   * carrying `dns.question.name`, `dns.answer.address` and `net.sock.family`
   * when resolved, `runtime.request_id`/`runtime.request_hop` when triggered
   * inside an instrumented request, and `error.message` on failure. End events
   * yield an `OK` status and error events an `ERROR` status with the message.
   * Each lookup also records one `dns.lookup.duration` histogram point
   * (seconds, `error.type` on failure). The span joins the trace active when
   * the lookup started, or starts a new one.
   *
   * The returned disposable removes every subscription; dispose it during SDK
   * shutdown.
   *
   * ```ts no_run
   * import { DnsInstrumentation } from 'internal:opentelemetry/instrumentations/dns';
   *
   * const disposable = new DnsInstrumentation().enable(sdk);
   * disposable.dispose();
   * ```
   *
   * @internal
   */
  enable(sdk: OtelSdkLike): Disposable {
    const resolved = (event: RuntimeDnsEvent) => ({
      ...(event.address ? { 'dns.answer.address': event.address } : {}),
      ...(event.family ? { 'net.sock.family': event.family } : {}),
    });
    return instrumentSpans<RuntimeDnsEvent>(sdk, {
      scope: 'dns',
      topics: runtimeTopics('dns', 'lookup'),
      key: (event) => event.lookupId,
      kind: 'client',
      name: (start) => `DNS ${start.hostname}`,
      attributes: (start) => ({
        'dns.question.name': start.hostname,
        ...(start.requestId ? { 'runtime.request_id': start.requestId } : {}),
        ...(typeof start.hop === 'number' ? { 'runtime.request_hop': start.hop } : {}),
      }),
      endAttributes: resolved,
      errorAttributes: (event) => ({
        ...resolved(event),
        'error.message': String((event.error as Error)?.message || event.error),
      }),
      metrics: {
        duration: { name: 'dns.lookup.duration', description: 'Duration of DNS lookups' },
        attributes: (_start, end, failed) => errorTypeAttributes(end, failed),
      },
    });
  }
}
