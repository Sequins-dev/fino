/**
 * internal/opentelemetry/instrumentations/index — internal runtime module.
 *
 * Barrel export gathering every runtime OpenTelemetry instrumentation class in
 * one place. Each instrumentation subscribes to the runtime's internal topic
 * bus, converts a subsystem's lifecycle events (HTTP server requests, fetch
 * calls, DNS lookups, socket connects, TLS handshakes, user trace topics,
 * `fino:jobs` executions, Realm and Facade calls, workflows, child processes,
 * cluster spawns, retries, and GenAI agent activity) into spans and metrics, and feeds them to an SDK-like object. The
 * CLI bootstrap enables the full set from the public OpenTelemetry facade; this
 * module keeps the class set grouped for documentation and for direct internal
 * wiring that needs to select individual instrumentations.
 *
 * Every class here shares the same shape: construct it, then call `enable(sdk)`
 * to attach its topic subscriptions and receive a `Disposable` that tears them
 * down again. Spans are only recorded while the SDK's tracer provider context is
 * enabled, so enabling an instrumentation with tracing off is inert until a
 * provider is installed. Nothing is registered globally, so the same class can
 * be enabled independently against different SDK instances.
 *
 * ```ts no_run
 * import {
 *   HttpServerInstrumentation,
 *   FetchInstrumentation,
 *   JobsInstrumentation,
 * } from 'internal:opentelemetry/instrumentations/index';
 *
 * const disposables = [
 *   new HttpServerInstrumentation(),
 *   new FetchInstrumentation(),
 *   new JobsInstrumentation(),
 * ].map((instrumentation) => instrumentation.enable(sdk));
 *
 * // Later, during shutdown, detach every subscription.
 * for (const disposable of disposables) disposable.dispose();
 * ```
 *
 * @internal
 */
/**
 * Runtime HTTP server instrumentation: turns incoming request lifecycle topic
 * events into server spans and installs request trace context for the handler.
 *
 * Extract the incoming propagation context from request headers and produce a
 * span per request. See `internal:opentelemetry/instrumentations/http-server`
 * for the full behavior.
 *
 * ```ts no_run
 * import { HttpServerInstrumentation } from 'internal:opentelemetry/instrumentations/index';
 *
 * const disposable = new HttpServerInstrumentation().enable(sdk);
 * disposable.dispose();
 * ```
 *
 * @internal
 */
export { HttpServerInstrumentation } from './http-server.ts';
/**
 * Runtime fetch client instrumentation: turns outgoing fetch request lifecycle
 * topic events into client spans and injects propagation headers into the
 * request carrier.
 *
 * Allocates a trace/span id at request start, injects propagation headers
 * through the SDK propagator, and records the span on finish. See
 * `internal:opentelemetry/instrumentations/fetch` for the full behavior.
 *
 * ```ts no_run
 * import { FetchInstrumentation } from 'internal:opentelemetry/instrumentations/index';
 *
 * const disposable = new FetchInstrumentation().enable(sdk);
 * disposable.dispose();
 * ```
 *
 * @internal
 */
export { FetchInstrumentation } from './fetch.ts';
/**
 * Runtime trace-topic instrumentation: bridges user-facing scoped trace topic
 * events into OpenTelemetry span records.
 *
 * Subscribes to all scoped trace topics so user code can start spans, mutate
 * attributes, append events and links, update status, rename operations, and
 * end spans. Active spans are evicted after five minutes to bound memory if an
 * end event never arrives. See
 * `internal:opentelemetry/instrumentations/trace-topic` for the full behavior.
 *
 * ```ts no_run
 * import { TraceTopicInstrumentation } from 'internal:opentelemetry/instrumentations/index';
 *
 * const disposable = new TraceTopicInstrumentation().enable(sdk);
 * disposable.dispose();
 * ```
 *
 * @internal
 */
export { TraceTopicInstrumentation } from './trace-topic.ts';
/**
 * Runtime DNS lookup instrumentation: turns DNS lookup lifecycle topic events
 * into client spans. See `internal:opentelemetry/instrumentations/network`.
 *
 * @internal
 */
export { DnsInstrumentation } from './network.ts';
/**
 * Runtime socket connect instrumentation: turns socket connect lifecycle topic
 * events into client spans. See `internal:opentelemetry/instrumentations/network`.
 *
 * @internal
 */
export { SocketInstrumentation } from './network.ts';
/**
 * Runtime TLS handshake instrumentation: turns TLS handshake lifecycle topic
 * events into client spans. See `internal:opentelemetry/instrumentations/network`.
 *
 * @internal
 */
export { TlsInstrumentation } from './network.ts';
/**
 * Runtime jobs instrumentation: turns `fino:jobs` job lifecycle topic events
 * into spans.
 *
 * Tracks active job executions by job id from `jobs.job.start` until the
 * matching `jobs.job.end`, whose status distinguishes completions, parks, and
 * failures. See `internal:opentelemetry/instrumentations/jobs` for the full
 * behavior.
 *
 * ```ts no_run
 * import { JobsInstrumentation } from 'internal:opentelemetry/instrumentations/index';
 *
 * const disposable = new JobsInstrumentation().enable(sdk);
 * disposable.dispose();
 * ```
 *
 * @internal
 */
export { JobsInstrumentation } from './jobs.ts';
/**
 * GenAI semantic-convention spans, metrics, and log events from the `gen_ai` topics published by `fino:ai` agents and evaluations.
 *
 * See `internal:opentelemetry/instrumentations/gen-ai` for the full mapping.
 *
 * ```ts no_run
 * import { GenAiInstrumentation } from 'internal:opentelemetry/instrumentations/index';
 *
 * const disposable = new GenAiInstrumentation().enable(sdk);
 * disposable.dispose();
 * ```
 *
 * @internal
 */
export { GenAiInstrumentation } from './gen-ai.ts';
/**
 * Spans and metrics for Realm spawns, Realm calls, and Facade RPC, continuing the caller's trace across the Realm boundary.
 *
 * See `internal:opentelemetry/instrumentations/realm` for the full mapping.
 *
 * ```ts no_run
 * import { RealmInstrumentation } from 'internal:opentelemetry/instrumentations/index';
 *
 * const disposable = new RealmInstrumentation().enable(sdk);
 * disposable.dispose();
 * ```
 *
 * @internal
 */
export { RealmInstrumentation } from './realm.ts';
/**
 * Spans and metrics for durable workflow runs, steps, waits, and signals; resumes link to the run's start.
 *
 * See `internal:opentelemetry/instrumentations/workflow` for the full mapping.
 *
 * ```ts no_run
 * import { WorkflowInstrumentation } from 'internal:opentelemetry/instrumentations/index';
 *
 * const disposable = new WorkflowInstrumentation().enable(sdk);
 * disposable.dispose();
 * ```
 *
 * @internal
 */
export { WorkflowInstrumentation } from './workflow.ts';
/**
 * Spans and metrics for `fino:process` children; the span context is passed to
 * the child as `TRACEPARENT`. See `internal:opentelemetry/instrumentations/runtime`.
 *
 * @internal
 */
export { ProcessInstrumentation } from './runtime.ts';
/**
 * Spans and metrics for `fino:cluster` remote spawns and membership; spawn context travels on the SPAWN message.
 *
 * See `internal:opentelemetry/instrumentations/cluster` for the full mapping.
 *
 * ```ts no_run
 * import { ClusterInstrumentation } from 'internal:opentelemetry/instrumentations/index';
 *
 * const disposable = new ClusterInstrumentation().enable(sdk);
 * disposable.dispose();
 * ```
 *
 * @internal
 */
export { ClusterInstrumentation } from './cluster.ts';
/**
 * Instant spans and a counter for every `fino:retry` attempt.
 * See `internal:opentelemetry/instrumentations/runtime`.
 *
 * @internal
 */
export { RetryInstrumentation } from './runtime.ts';
/**
 * Spans for application-defined tracing topics (`tracingTopic(name)`).
 *
 * See `internal:opentelemetry/instrumentations/application-topic` for the mapping.
 *
 * ```ts no_run
 * import { ApplicationTopicInstrumentation } from 'internal:opentelemetry/instrumentations/index';
 *
 * const disposable = new ApplicationTopicInstrumentation({ topics: ['app:job'] }).enable(sdk);
 * disposable.dispose();
 * ```
 *
 * @internal
 */
export { ApplicationTopicInstrumentation } from './application-topic.ts';
export type {
  ApplicationTopicInstrumentationOptions,
  ApplicationTopicSpec,
} from './application-topic.ts';
/**
 * QUIC session and stream lifetime spans, HTTP/3 client request spans, and
 * QUIC event metrics.
 *
 * See `internal:opentelemetry/instrumentations/quic` for the mapping.
 *
 * ```ts no_run
 * import { QuicInstrumentation } from 'internal:opentelemetry/instrumentations/index';
 *
 * const disposable = new QuicInstrumentation().enable(sdk);
 * disposable.dispose();
 * ```
 *
 * @internal
 */
export { QuicInstrumentation } from './quic.ts';
/**
 * Sandbox audit, UI error, process signal, and subscriber-error telemetry.
 * See `internal:opentelemetry/instrumentations/runtime`.
 *
 * @internal
 */
export { RuntimeEventsInstrumentation } from './runtime.ts';
