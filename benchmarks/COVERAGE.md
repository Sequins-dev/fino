# Public Builtin Benchmark Coverage

This map tracks every public `fino:*` builtin registered in `src/loader.rs`.
Benchmark paths mirror the corresponding `js/` source path where one exists.
Synthetic Rust-backed builtins use a top-level benchmark file.
Internal support modules such as `internal:coverage/model` are excluded from
this public-builtin table and are exercised by their owning command workflows.
Runtime-loop and web-global benchmarks live under
`benchmarks/runtime/loop.bench.ts`, `benchmarks/globals/encoding.bench.ts`,
`benchmarks/globals/blob.bench.ts`, and `benchmarks/internal/globals/`.

| Builtin specifier | Benchmark coverage |
| --- | --- |
| `fino:ffi` | `benchmarks/ffi.bench.ts` |
| `fino:commands/root` | not yet benchmarked |
| `fino:commands/preview` | not yet benchmarked |
| `fino:commands/slides` | not yet benchmarked |
| `fino:commands/mcp` | not yet benchmarked |
| `fino:commands/code` | not yet benchmarked |
| `fino:commands/run` | not yet benchmarked |
| `fino:commands/repl` | not yet benchmarked |
| `fino:commands/test` | not yet benchmarked |
| `fino:commands/coverage` | not yet benchmarked |
| `fino:commands/bench` | not yet benchmarked |
| `fino:commands/load` | not yet benchmarked |
| `fino:commands/task` | not yet benchmarked |
| `fino:commands/init` | not yet benchmarked |
| `fino:commands/install` | not yet benchmarked |
| `fino:commands/doc` | not yet benchmarked |
| `fino:commands/doc/theme` | not yet benchmarked |
| `fino:commands/fmt` | not yet benchmarked |
| `fino:commands/lint` | not yet benchmarked |
| `fino:realm` | `benchmarks/realm/index.bench.ts` |
| `fino:module` | `benchmarks/module.bench.ts` |
| `fino:realm/self` | `benchmarks/realm/self.bench.ts` |
| `fino:realm/messaging` | `benchmarks/realm/messaging.bench.ts` |
| `fino:realm/sandbox` | `benchmarks/realm/sandbox.bench.ts` |
| `fino:sim` | not yet benchmarked |
| `fino:database` | not yet benchmarked |
| `fino:database/sql` | `benchmarks/database/sql.bench.ts` |
| `fino:database/migrate` | not yet benchmarked |
| `fino:database/postgres` | not yet benchmarked |
| `fino:database/sqlite` | `benchmarks/database/sqlite.bench.ts` |
| `fino:stream` | `benchmarks/stream.bench.ts` |
| `fino:bytes` | `benchmarks/bytes.bench.ts` |
| `fino:bytes/cursor` | `benchmarks/bytes/cursor.bench.ts` |
| `fino:bytes/checksum` | `benchmarks/bytes/checksum.bench.ts` |
| `fino:bytes/random-access` | `benchmarks/bytes/random-access.bench.ts` |
| `fino:process` | `benchmarks/process.bench.ts` |
| `fino:context` | `benchmarks/context/index.bench.ts` |
| `fino:ui` | `benchmarks/ui.bench.ts` |
| `fino:ui/components` | not yet benchmarked |
| `fino:ui/components/html` | not yet benchmarked |
| `fino:ui/components/theme` | not yet benchmarked |
| `fino:ui/preview` | not yet benchmarked |
| `fino:ui/jsx-runtime` | `benchmarks/ui.bench.ts` |
| `fino:ui/html` | `benchmarks/ui.bench.ts` |
| `fino:ui/portable` | `benchmarks/ui.bench.ts` |
| `fino:ui/realm` | not yet benchmarked |
| `fino:ui/slides` | not yet benchmarked |
| `fino:ui/web` | not yet benchmarked |
| `fino:ui/web/flow` | not yet benchmarked |
| `fino:ui/web/state` | not yet benchmarked |
| `fino:tty` | `benchmarks/tty.bench.ts` |
| `fino:tty/tui` | `benchmarks/tty/tui.bench.ts` |
| `fino:tty/inline` | `benchmarks/tty/inline.bench.ts` |
| `fino:tty/style` | `benchmarks/tty/style.bench.ts` |
| `fino:tty/frame` | `benchmarks/tty/frame.bench.ts` |
| `fino:net/socket` | `benchmarks/net/socket.bench.ts` |
| `fino:net/tls` | `benchmarks/net/tls.bench.ts` |
| `fino:net/dns` | `benchmarks/net/dns.bench.ts` |
| `fino:net/mdns` | `benchmarks/net/mdns.bench.ts` |
| `fino:net/http` | `benchmarks/net/http/index.bench.ts` |
| `fino:net/http/app` | `benchmarks/net/http/app.bench.ts` |
| `fino:net/http/client` | `benchmarks/net/http/client.bench.ts` |
| `fino:net/http/server` | `benchmarks/net/http/server.bench.ts` |
| `fino:net/http/eventsource` | `benchmarks/net/http/eventsource.bench.ts` |
| `fino:net/http/websocket` | `benchmarks/net/http/websocket.bench.ts` |
| `fino:net/http/webtransport` | `benchmarks/net/http/h3.bench.ts` |
| `fino:net/quic` | `benchmarks/net/quic.bench.ts` |
| `fino:net/quic/availability` | `benchmarks/net/quic.bench.ts` |
| `fino:net/quic/connection` | `benchmarks/net/quic.bench.ts` |
| `fino:net/quic/endpoint` | `benchmarks/net/quic.bench.ts` |
| `fino:net/quic/events` | `benchmarks/net/quic.bench.ts` |
| `fino:net/quic/listener` | `benchmarks/net/quic.bench.ts` |
| `fino:net/quic/stream` | `benchmarks/net/quic.bench.ts` |
| `fino:net/quic/types` | `benchmarks/net/quic.bench.ts` |
| `fino:file` | `benchmarks/file/fs.bench.ts` |
| `fino:file/path` | `benchmarks/file/path.bench.ts` |
| `fino:file/watch` | `benchmarks/file/watch.bench.ts` |
| `fino:file/memory` | not yet benchmarked |
| `fino:file/scoped` | not yet benchmarked |
| `fino:archive` | `benchmarks/archive.bench.ts` |
| `fino:cluster` | `benchmarks/cluster.bench.ts` |
| `fino:opentelemetry` | `benchmarks/opentelemetry.bench.ts` |
| `fino:opentelemetry/logs` | `benchmarks/opentelemetry/logs.bench.ts` |
| `fino:opentelemetry/metrics` | `benchmarks/opentelemetry/metrics.bench.ts` |
| `fino:opentelemetry/sdk` | `benchmarks/opentelemetry/sdk.bench.ts` |
| `fino:opentelemetry/traces` | `benchmarks/opentelemetry/traces.bench.ts` |
| `fino:parsing/scanner` | `benchmarks/parsing/scanner.bench.ts` |
| `fino:ratelimit` | `benchmarks/ratelimit.bench.ts` |
| `fino:retry` | `benchmarks/retry.bench.ts` |
| `fino:semver` | `benchmarks/semver.bench.ts` |

Internal HTTP protocol driver benchmarks live beside the public HTTP
benchmarks, but they are not public builtin coverage targets:
`benchmarks/net/http/driver.bench.ts`, `benchmarks/net/http/h1.bench.ts`,
`benchmarks/net/http/h2.bench.ts`, and `benchmarks/net/http/h3.bench.ts`.
| `fino:uuid` | `benchmarks/uuid.bench.ts` |
| `fino:tensor` | `benchmarks/tensor.bench.ts` |
| `fino:tensor/nn` | `benchmarks/tensor/nn.bench.ts` |
| `fino:tensor/optim` | `benchmarks/tensor/optim.bench.ts` |
| `fino:tensor/io` | `benchmarks/tensor/io.bench.ts` |
| `fino:tensor/graph` | `benchmarks/tensor/graph.bench.ts` |
| `fino:tensor/backend` | `benchmarks/tensor/backend.bench.ts` |
| `fino:tensor/conformance` | `benchmarks/tensor/conformance.bench.ts` |
| `fino:format/markdown` | `benchmarks/format/markdown.bench.ts` |
| `fino:format/mdx` | not yet benchmarked |
| `fino:template` | `benchmarks/template.bench.ts` |
| `fino:log` | `benchmarks/log.bench.ts` |
| `fino:validate` | `benchmarks/validate.bench.ts` |
| `fino:config` | `benchmarks/config.bench.ts` |
| `fino:webhooks` | not yet benchmarked |
| `fino:security` | `benchmarks/security/index.bench.ts` |
| `fino:security/oauth` | not yet benchmarked |
| `fino:security/random` | `benchmarks/security/random.bench.ts` |
| `fino:security/headers` | `benchmarks/security/headers.bench.ts` |
| `fino:security/cors` | `benchmarks/security/cors.bench.ts` |
| `fino:security/cookie` | `benchmarks/security/cookie.bench.ts` |
| `fino:security/token` | `benchmarks/security/token.bench.ts` |
| `fino:security/password` | `benchmarks/security/password.bench.ts` |
| `fino:security/jwk` | `benchmarks/security/jwk.bench.ts` |
| `fino:security/jwt` | `benchmarks/security/jwt.bench.ts` |
| `fino:data` | `benchmarks/data/arrow.bench.ts` |
| `fino:data/arrow` | `benchmarks/data/arrow.bench.ts` |
| `fino:data/arrow/cdata` | `benchmarks/data/arrow.bench.ts` |
| `fino:data/dataset` | `benchmarks/data/dataset.bench.ts` |
| `fino:data/frame` | `benchmarks/data/frame.bench.ts` |
| `fino:text/tokenizer` | `benchmarks/text/tokenizer.bench.ts` |
| `fino:text/stop` | not yet benchmarked |
| `fino:model/hub` | not yet benchmarked |
| `fino:data/parquet` | `benchmarks/data/parquet.bench.ts` |
| `fino:data/schema` | `benchmarks/data/schema.bench.ts` |
| `fino:data/sql` | `benchmarks/data/sql.bench.ts` |
| `fino:ml/metrics` | `benchmarks/ml/metrics.bench.ts` |
| `fino:ml/sampling` | `benchmarks/ml/sampling.bench.ts` |
| `fino:ml/vector` | `benchmarks/ml/vector.bench.ts` |
| `fino:format/csv` | `benchmarks/format/csv.bench.ts` |
| `fino:format/flatbuffers` | `benchmarks/format/flatbuffers.bench.ts` |
| `fino:format/protobuf` | `benchmarks/format/protobuf.bench.ts` |
| `fino:format/gguf` | `benchmarks/format/gguf.bench.ts` |
| `fino:format/jinja` | `benchmarks/format/jinja.bench.ts` |
| `fino:format/ndjson` | `benchmarks/format/ndjson.bench.ts` |
| `fino:format/safetensors` | `benchmarks/format/safetensors.bench.ts` |
| `fino:format/thrift` | `benchmarks/format/thrift.bench.ts` |
| `fino:format/typescript` | `benchmarks/format/typescript.bench.ts` |
| `fino:format/toml` | `benchmarks/format/toml.bench.ts` |
| `fino:format/xml` | `benchmarks/format/xml.bench.ts` |
| `fino:format/yaml` | `benchmarks/format/yaml.bench.ts` |
| `fino:test/assert` | `benchmarks/test/assert.bench.ts` |
| `fino:test/test` | `benchmarks/test/test.bench.ts` |
| `fino:test/bench` | `benchmarks/test/bench.bench.ts` |
| `fino:test/pty` | not yet benchmarked |
| `fino:bench` | `benchmarks/test/bench.bench.ts` |
| `fino:test/mock` | `benchmarks/test/mock.bench.ts` |
| `fino:test/sim` | not yet benchmarked |
| `fino:compress` | `benchmarks/compress.bench.ts` |
| `fino:store` | `benchmarks/store.bench.ts` |
| `fino:cache` | not yet benchmarked |
| `fino:email` | not yet benchmarked |
| `fino:signals` | not yet benchmarked |
| `fino:storage` | not yet benchmarked |
| `fino:process/argv` | `benchmarks/process/argv.bench.ts` |
| `fino:tty/prompt` | `benchmarks/tty/prompt.bench.ts` |
| `fino:context/topic` | `benchmarks/context/topic.bench.ts` |
| `fino:profiler` | `benchmarks/profiler.bench.ts` |
| `fino:net/http/eventstream` | `benchmarks/net/http/eventsource.bench.ts` |
| `fino:ai/context` | `benchmarks/ai/context.bench.ts` |
| `fino:ai/cache` | `benchmarks/ai/cache.bench.ts` |
| `fino:ai/budget` | not yet benchmarked |
| `fino:ai/gateway` | not yet benchmarked |
| `fino:ai/sandbox` | not yet benchmarked |
| `fino:ai/tools` | not yet benchmarked |
| `fino:ai/threads` | not yet benchmarked |
| `fino:ai/subagents` | not yet benchmarked |
| `fino:ai/agent-workflow` | not yet benchmarked |
| `fino:ai/realm-agent` | not yet benchmarked |
| `fino:ai` | not yet benchmarked |
| `fino:ai/model` | not yet benchmarked |
| `fino:ai/model/anthropic` | not yet benchmarked |
| `fino:ai/model/local` | not yet benchmarked |
| `fino:ai/model/openai` | not yet benchmarked |
| `fino:ai/tool` | not yet benchmarked |
| `fino:ai/harness` | not yet benchmarked |
| `fino:ai/runtime` | not yet benchmarked |
| `fino:ai/agent` | not yet benchmarked |
| `fino:ai/acp` | not yet benchmarked |
| `fino:ai/memory` | not yet benchmarked |
| `fino:ai/session` | not yet benchmarked |
| `fino:ai/skill` | not yet benchmarked |
| `fino:ai/eval` | not yet benchmarked |
| `fino:jsonrpc` | not yet benchmarked |
| `fino:jsonrpc/transport` | not yet benchmarked |
| `fino:ai/mcp` | `benchmarks/ai/mcp.bench.ts` |
| `fino:workflow` | `benchmarks/workflow.bench.ts` |
| `fino:task` | not yet benchmarked |
| `fino:task/durable` | not yet benchmarked |
| `fino:load` | not yet benchmarked |
| `fino:jobs` | `benchmarks/jobs.bench.ts` |

## Release Stress And Failure Coverage

The table above tracks existence for every public builtin. The release audit
also requires deeper stress/failure lanes for subsystems that were previously
smoke-only:

| Area | Stress/failure benchmark coverage |
| --- | --- |
| Cluster | `benchmarks/cluster.bench.ts` covers loopback lifecycle, remote spawn/call throughput, and worker-loss cleanup. |
| OpenTelemetry | `benchmarks/opentelemetry.bench.ts` and `benchmarks/opentelemetry/sdk.bench.ts` cover runtime instrumentation traffic, processor queue pressure, exporter failure paths, and shutdown drains. |
| Logging sinks | `benchmarks/log.bench.ts` covers JSON, console, OpenTelemetry sink forwarding, and sink level filtering. |
