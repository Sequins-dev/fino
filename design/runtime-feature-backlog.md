# Runtime feature backlog

Status: backlog only. Nothing here is scheduled.

A whole-codebase review in December 2026 looked for features a general-purpose
server-side TypeScript runtime would be expected to have, and that Fino could
build mostly from layers it already has. Each item below was checked by
searching the tree for an existing implementation. Each entry names what it
would build on, so that it can be added as a thin composition rather than as a
new subsystem.

This list is deliberately separate from the coherence work that came out of
the same review: shared retry, the JSON-RPC transport layer, telemetry through
topics, a bytes module, shared FFI loading, `Symbol.asyncDispose` on every
closable, and unified channels. That work comes first. Several items here
become much smaller once it lands, and they say so.

## Operations

| Feature | Builds on | Notes |
| --- | --- | --- |
| Graceful shutdown | `internal:shutdown`, the orchestrator, `beforeunload` | Nothing in `js/` or `src/` handles SIGTERM today, and SIGINT terminates the Realm directly. Expose a public, Realm-scoped drain hook with a deadline: stop accepting work, drain jobs, close servers, flush telemetry, then exit. `net/http/serving.md` already documents a `process.on('SIGTERM')` that does not exist. |
| Health and readiness | `fino:signals`, the orchestrator workload registry | A per-workload health signal, plus an HTTP adapter that serves liveness and readiness from it. |
| Permission flags on `fino run` | `ImportMap.deny`, the sandbox launcher | `run` accepts only `--watch`, `--otlp-endpoint`, `--profile` and `--version`. Add import-map and allow/deny flags so the capability model reaches the CLI. |
| `--env-file` | The `dotenv` source in `fino:config` | Small. |
| Semaphore, circuit breaker, HTTP rate-limit middleware | `AtomicExpiringStore`, `fino:ratelimit` | The keyed limiter (fixed window, sliding window, token bucket) now lives in `fino:ratelimit` and backs `GatewayPolicy`. Remaining: a semaphore, a circuit breaker, and HTTP middleware over the limiter. `net/http/app.ts` already shows a user-supplied `rateLimit` in a doc example. Pairs naturally with the shared retry module. |
| Leases and locks | The job lease in `internal/jobs/store.ts` | Generalize into store-backed leases with fencing tokens. `workflow.ts` notes that it has none. |
| Feature flags | `fino:config`, `fino:signals` | Lower priority. |

## HTTP and networking

| Feature | Builds on | Notes |
| --- | --- | --- |
| Outbound proxy (`HTTP(S)_PROXY`, `NO_PROXY`) | The planned shared dialer | `fetch`, `HttpClient` and the WebSocket client all lack it. It is far simpler once all three share one dialer. |
| Server response compression | `fino:compress`, App middleware | Only `fetch` decompresses today. |
| CORS, CSRF, basic-auth and rate-limit middleware | `fino:security`, App `LayerMiddleware` | The CORS header builder exists but nothing serves preflight. `ui/web` has its own CSRF. |
| Conditional and range requests for static files | `staticFiles`, the `FileSystem` provider | ETag, `If-None-Match`, 304, `Range`/206 and a MIME-type map. `staticFiles` currently reads whole files and sets no `Content-Type`. |
| Cookie store for clients | `security/cookie.ts` | An opt-in cookie jar for `fetch` and `HttpClient`. |
| Remote JWKS fetch and cache | `fino:security/oauth`, `fino:cache` | Discovery returns `jwks_uri`, but `verifyIdToken` needs keys passed in. |
| `fetch` over unix sockets | `Socket` unix addresses | |
| WebSocket over HTTP/2 and HTTP/3 (RFC 8441, RFC 9220) | The H3 extended-CONNECT code used by WebTransport | |
| gRPC | `fino:format/protobuf`, h2, the JSON-RPC-style service layer | `opentelemetry.ts` currently lists gRPC export as an intentional limit. |
| Real SMTP client | The shared dialer, `fino:net/tls` | `SmtpClient` currently replays pre-scripted replies. It needs a socket transport, STARTTLS, multi-line EHLO parsing, and `cc`/`bcc`. |

## Data and storage

| Feature | Builds on | Notes |
| --- | --- | --- |
| CBOR or MessagePack codec | The planned bytes module | `fino:store` uses a custom tagged-JSON codec, and the V8 serializer is not stable across versions, so it is unsafe for persistence. |
| Streaming JSON and JSON Lines module | `readLines`, strict JSON limits | `jsonlDataset` hand-rolls one today. JSON5/JSONC, JSON Patch and JSONPath are also absent. |
| S3-backed `fino:store` provider | `S3FileSystem` | Also add delimiter (`CommonPrefixes`) listing and streaming multipart upload from a `ReadableStream`. |
| Streaming zip and tar, plus `tar.zst` | `fino:archive`, `fino:compress` | `archive` is whole-buffer only and has no zstd. |
| Redis client | The shared dialer | `fino:cache` already mentions Redis. A MySQL client is a lower priority. |
| Query builder and schema-to-types | The `sql` tag, `fino:database` | Generate TypeScript types from a live schema. |
| Public synchronous hashing, and ULID | `internal/openssl.ts`, `fino:uuid` | Only WebCrypto's async digest is public. |

## AI

| Feature | Builds on | Notes |
| --- | --- | --- |
| Scripted and record/replay test models | `fino:sim`, the `Model` interface | About 21 test files build models by hand. Export a `fino:ai/model/testing`. |
| Local embedding model on the tensor engine | `fino:tensor/nn`, `fino:text/tokenizer`, `fino:model/hub` | Nothing outside the OpenAI adapter implements `EmbeddingModel`. |
| Tools Facade for child-Realm agents | `modelFacade` in `fino:ai/gateway` | Lets an agent in a child Realm call tools owned by its parent through a narrow capability. |

## Toolchain

| Feature | Builds on | Notes |
| --- | --- | --- |
| `--watch` for `test`, `doc` and `preview` | Realm module-graph watch | Only `run` has it. Extract a reusable "reload on module-graph change" primitive first. |
| Test runner additions | `fino:test` | `only`/`todo`, snapshot assertions, `--shard`, JUnit output, `--bail` and `.each`. |
| Debugger endpoint (`--inspect`) | `src/inspector_module.rs` | The inspector binding drives `Runtime.evaluate` for the REPL only. This one likely needs Rust: it requires V8 inspector protocol access. |
| Shell completions | The `argv` command tree | Generated, so cheap. |
| Packaging | The loader, builtin embedding | A bundler, compile to a standalone binary, and `publish`/`outdated`/`upgrade` (`install` only adds). |
| REPL history and completion | `tty/inline`, the shared key decoder | |
