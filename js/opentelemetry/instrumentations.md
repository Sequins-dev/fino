---
weight: 25
---
# Runtime Instrumentations

Instrumentations produce spans and metrics automatically for runtime events without requiring changes to application code. Runtime subsystems never call the OpenTelemetry API themselves: they publish what they do on `fino:context/topic` topics, and the instrumentations subscribe to those topics and record spans, metrics, and logs through the SDK. Each instrumentation is a class that implements `enable(sdk)`. With no instrumentation enabled, nothing subscribes, and the topics cost one `hasSubscribers` check.

All instrumentation classes are imported from `fino:opentelemetry/sdk`.

## Installing instrumentations

Pass instrumentation instances in the `instrumentations` array when constructing `OtelSDK`:

```typescript
import {
  DnsInstrumentation,
  FetchInstrumentation,
  HttpServerInstrumentation,
  OtelSDK,
  SocketInstrumentation,
  TlsInstrumentation,
  TraceTopicInstrumentation,
} from 'fino:opentelemetry/sdk';

const sdk = new OtelSDK({
  instrumentations: [
    new TraceTopicInstrumentation(),
    new HttpServerInstrumentation(),
    new FetchInstrumentation(),
    new DnsInstrumentation(),
    new SocketInstrumentation(),
    new TlsInstrumentation(),
  ],
}).start();
```

`start()` calls `enable(sdk)` on each instrumentation, which installs topic subscriptions. `shutdown()` calls `dispose()` on each, which removes subscriptions and clears buffered state.

Instrumentations only record spans while a tracer provider context is active. If the tracer provider context is suppressed (for example, inside the OTLP exporter's recursive-instrumentation guard), no spans are emitted.

## HttpServerInstrumentation

Produces server spans for incoming HTTP requests handled by fino's HTTP server.

**Span name:** `<METHOD> <route>` — for example, `GET /orders/:id`

**Span kind:** `server`

**Attributes:**

| Attribute | Value |
|---|---|
| `http.request.method` | HTTP method (`GET`, `POST`, etc.) |
| `http.route` | Matched route pattern |
| `url.full` | Full request URL |
| `http.response.status_code` | Response status code (on end or error) |
| `error.message` | Error message (on error events) |

**Status:** `OK` for responses with status codes below 500; `ERROR` for 500 and above.

**Propagation:** Incoming `traceparent` and `tracestate` headers are extracted using the SDK's propagator. The extracted context becomes the parent of the server span. The span context is then installed for the duration of the request handler, so any child spans created by handler code are automatically parented.

## FetchInstrumentation

Produces client spans for outgoing `fetch` requests.

**Span name:** `<METHOD> <url>` — for example, `POST https://api.example.com/orders`

**Span kind:** `client`

**Attributes:**

| Attribute | Value |
|---|---|
| `http.request.method` | HTTP method |
| `url.full` | Request URL |
| `http.response.status_code` | Response status code (on end) |
| `error.message` | Error message (on network failure) |

**Status:** `OK` for responses with status codes below 500; `ERROR` for 500 and above, or for network failures.

**Propagation:** The instrumentation injects the current trace context into the outgoing request headers using the SDK's propagator. The `traceparent` header is set automatically. You do not need to call `inject` manually for fetch requests.

## DnsInstrumentation

Produces client spans for DNS lookups performed by the runtime networking layer.

**Span name:** `DNS <hostname>` — for example, `DNS api.example.com`

**Span kind:** `client`

**Attributes:**

| Attribute | Value |
|---|---|
| `dns.question.name` | Hostname being resolved |
| `dns.answer.address` | Resolved IP address (on success) |
| `net.sock.family` | Socket family (`inet`, `inet6`) |
| `runtime.request_id` | Correlates with the HTTP request that triggered this lookup |
| `runtime.request_hop` | Hop count within the request pipeline |
| `error.message` | Error message (on failure) |

**Parent:** DNS spans are typically children of an HTTP client or socket span from the same request pipeline, when those instrumentations are also installed.

## SocketInstrumentation

Produces client spans for TCP/UDP socket connections.

**Span name:** `CONNECT <host>:<port>` — for example, `CONNECT 93.184.216.34:443`

**Span kind:** `client`

**Attributes:**

| Attribute | Value |
|---|---|
| `net.transport` | Transport protocol (`tcp`, `udp`) |
| `net.peer.name` | Target hostname or IP |
| `net.peer.port` | Target port number |
| `runtime.request_id` | Correlates with the enclosing HTTP request |
| `runtime.request_hop` | Hop count within the request pipeline |
| `error.message` | Error message (on connection failure) |

## TlsInstrumentation

Produces client spans for TLS handshakes.

**Span name:** `TLS <hostname>:<port>` — for example, `TLS api.example.com:443`

**Span kind:** `client`

**Attributes:**

| Attribute | Value |
|---|---|
| `server.address` | Hostname presented to the TLS handshake |
| `server.port` | Port number |
| `tls.protocol.name` | TLS protocol version (e.g., `TLSv1.3`) |
| `runtime.request_id` | Correlates with the enclosing HTTP request |
| `runtime.request_hop` | Hop count within the request pipeline |
| `error.message` | Error message (on handshake failure) |

## JobsInstrumentation

Traces `fino:jobs` work from enqueue to completion.

| Span | Kind | Notes |
|---|---|---|
| `enqueue <task>` | `producer` | Recorded around `push()`. Its trace context is stored with the job. |
| `JOB <task>` | `client` | One span per attempt, linked to the enqueue span, even across restarts and across processes that share the database. `job.outcome` holds the attempt result. Failed attempts have `ERROR` status. |
| `JOB retry`, `JOB dead`, `JOB park`, `JOB cancel`, `JOB requeue`, `JOB schedule fire`, `JOB lease expire` | `internal` | Instant spans for lifecycle transitions. |

**Metrics:** `fino.job.enqueued`, `fino.job.duration` (seconds), plus one counter per lifecycle transition: `fino.job.retries`, `fino.job.dead`, `fino.job.parked`, `fino.job.cancelled`, `fino.job.requeued`, `fino.job.schedule.fires`, and `fino.job.lease.expirations`.

## GenAiInstrumentation

Records the OpenTelemetry GenAI semantic conventions for `fino:ai` agents and evaluations.

| Span | Kind | Notes |
|---|---|---|
| `invoke_agent` | `internal` | One per agent run, with `gen_ai.conversation.id`, `gen_ai.agent.name`, finish reasons, and token usage. |
| `chat <model>` | `client` | One per model step. `gen_ai.request.model` and `gen_ai.provider.name` name the model that answered, after any fallback. |
| `execute_tool <name>` | `internal` | One per tool call. A tool result flagged `isError` sets `error.type` and `ERROR` status. |
| `evaluation <name>` | `internal` | One per scored evaluation case. |

**Metrics:** `gen_ai.client.operation.duration`, `gen_ai.client.token.usage` (input and output), and `gen_ai.client.evaluation.score`.

**Logs:** `gen_ai.client.inference.operation.details` is correlated to the chat span. It includes message content only when the agent captures content. Evaluations also produce `gen_ai.evaluation.result`.

Agent and evaluation telemetry requires this instrumentation. `OpenTelemetryReporter` installs it on its own SDK.

## RealmInstrumentation

Traces Realm lifecycle and cross-Realm calls, and carries the trace across the Realm boundary.

| Span | Kind | Notes |
|---|---|---|
| `realm spawn` | `internal` | Instant span per Realm constructed. |
| `realm call` | `client` | Parent side of `realm.call()`. |
| `realm serve` | `server` | Child side, parented on the caller's `realm call` span. |
| `workload <kind>` | `internal` | Lifetime of an orchestrator workload (the `fino run` app Realm or a job pool), with `ERROR` status when it fails. |
| `facade <specifier>#<method>` | `client` / `server` | A child-side Facade call (`client`) and the parent handler that serves it (`server`). The handler span is the call span's child. |

**Metrics:** `fino.realm.spawns`, `fino.realm.call.duration`, `fino.realm.serve.duration`, `fino.facade.call.duration`, `fino.facade.serve.duration`, and `fino.workload.duration`.

## WorkflowInstrumentation

Traces `fino:workflow` runs.

| Span | Kind | Notes |
|---|---|---|
| `workflow <id>` | `internal` | One per run segment; `workflow.run.mode` is `start` or `resume`. The run state stores the trace context of the starting span, so each resumed segment links to it. |
| `workflow step <id>` | `internal` | One per step that executes. Replayed steps are not traced. |
| `workflow wait` | `internal` | Instant span when a run parks on a timer or a signal. |
| `workflow signal <name>` | `producer` | Instant span when a signal is delivered. |

**Metrics:** `fino.workflow.run.duration`, `fino.workflow.step.duration`, `fino.workflow.waits`, and `fino.workflow.signals`.

## ProcessInstrumentation

**Span name:** `exec <executable>`, kind `client`. The span lasts from spawn until `wait()` observes the exit, and has `ERROR` status for a non-zero exit code or a signal.

**Propagation:** The child's environment receives `TRACEPARENT`, plus `TRACESTATE` when set. These are the OpenTelemetry environment-variable carrier names, so instrumented children join the trace.

**Metrics:** `fino.process.duration`.

## ClusterInstrumentation

| Span | Kind | Notes |
|---|---|---|
| `cluster spawn` | `client` | On the node requesting a remote Realm spawn. Its context travels in the `SPAWN` frame. |
| `cluster accept` | `server` | On the accepting node, parented on the remote `cluster spawn` span. |
| `cluster peer up`, `cluster peer down`, `cluster realm exit` | `internal` | Instant spans for membership and lifecycle changes. |

**Metrics:** `fino.cluster.spawn.duration`, `fino.cluster.accept.duration`, `fino.cluster.peer.changes`, and `fino.cluster.realm.exits`.

## RetryInstrumentation

Subscribes to the public `fino:retry` topic. Each retry that `retry()` schedules produces an instant `retry <name>` span and increments the `fino.retry.attempts` counter. The span records the attempt number, the delay, whether `Retry-After` was used, and the error type.

## Network metrics

The network instrumentations also record duration histograms in seconds: `http.server.request.duration`, `http.client.request.duration`, `dns.lookup.duration`, `fino.socket.connect.duration`, and `fino.tls.handshake.duration`.

## Instrumenting your own topics

The runtime instrumentations are built on tracing topics. Library code can use the same mechanism to stay observable without depending on OpenTelemetry. `tracingTopic(name)` from `fino:context/topic` publishes one shared message object on `<name>:start`, then on `<name>:error` if the operation fails, then on `<name>:end`. When nothing subscribes, `trace()` is exactly `fn()`.

```typescript
import { tracingTopic } from 'fino:context/topic';

interface ChargeMessage {
  orderId: string;
  carrier?: Record<string, string>;
  error?: unknown;
}
const charges = tracingTopic<ChargeMessage>('app:billing:charge');

export function charge(orderId: string, send: (trace?: Record<string, string>) => Promise<void>) {
  const message: ChargeMessage = { orderId, carrier: {} };
  return charges.trace(message, () => send(message.carrier));
}
```

A message can carry three optional trace fields, and the built-in subsystems use them to propagate traces:

- `carrier`: an instrumentation injects the span context into it, so the producer can forward it.
- `parent`: a carrier received from elsewhere, used as the span's parent.
- `links`: stored carriers, recorded as span links.

## TraceTopicInstrumentation

Bridges user-created spans (from `getTracerProvider().getTracer(...)`) into the SDK span pipeline. Without this instrumentation, spans published through the trace API topic are not delivered to the SDK's span processors.

This instrumentation is required for manual tracing to work end-to-end with the SDK. Include it in every production SDK configuration. It is always included when using the `--otlp-endpoint` CLI bootstrap.

`TraceTopicInstrumentation` subscribes to scoped trace topics. It buffers in-flight spans keyed by span ID, accumulates mutations (attribute, event, link, status, rename), and delivers the final assembled record to the SDK's processors when the span ends. Spans that have been open for more than five minutes without an end event are evicted automatically.

## When to enable each instrumentation

The CLI bootstrap (`--otlp-endpoint`) installs every built-in instrumentation automatically. For custom SDK configurations:

- Enable `TraceTopicInstrumentation` whenever you use manual tracing. Without it, spans never reach your exporters.
- Enable `HttpServerInstrumentation` on any process that handles HTTP requests through fino's server.
- Enable `FetchInstrumentation` on any process that makes outgoing `fetch` calls.
- Enable `DnsInstrumentation`, `SocketInstrumentation`, and `TlsInstrumentation` when you want network-level visibility inside traces. These produce child spans that make latency breakdowns visible in trace viewers.
- Enable `GenAiInstrumentation` for agent and evaluation telemetry.
- Enable `JobsInstrumentation`, `WorkflowInstrumentation`, `RealmInstrumentation`, `ProcessInstrumentation`, `ClusterInstrumentation`, and `RetryInstrumentation` for the matching subsystems. Enable them on both sides of a boundary to propagate traces across it.

Unused instrumentations have no overhead when disabled.
