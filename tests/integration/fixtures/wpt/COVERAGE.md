# WPT coverage audit

This audit describes the generated Web Platform Test schedule in
`manifest.generated.ts`. That generated file remains the source of truth for
which upstream WPT files Fino runs, skips, or defers. Refresh the category
counts with:

```sh
./target/release/fino tests/integration/fixtures/wpt/coverage-summary.ts
```

The summary command is read-only. The active issue table below omits categories
whose server-applicable WPT files pass and whose remaining skipped files are only
browser-document compatibility differences or helper scripts. It groups skip
reasons into:

- `server-runtime not applicable`: browser document, `window`, navigation, and
  lifecycle tests that do not apply to Fino's server runtime unless Fino chooses
  to claim that browser surface.
- `harness infrastructure gap`: upstream WPT server or host setup, `.sub`
  preprocessing, and missing WPT helper scripts for otherwise relevant APIs.
- `missing runtime global`: Worker, ServiceWorker, Cache API, browser worker
  exposure modeling, and related globals that Fino does not currently install.
- `known conformance debt`: installed or intended web APIs where the skip is a
  real implementation or policy gap.
- `not a test`: standalone WPT helper scripts discovered in the category tree.

## Category summary

| Category | Globals | Runnable / total | Server-runtime not applicable | Harness infrastructure gap | Missing runtime global | Known conformance debt | Not a test | Classification | Next action |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |
| `url` | `URL`, `URLSearchParams` | 23 / 34 | 9 | 0 | 0 | 0 | 2 | passing | All server-applicable URL WPT files (constructor, origin, setters, idlharness, and UTS #46 IdnaTestV2) are runnable and green. |
| `urlpattern` | `URLPattern` | 7 / 11 | 1 | 0 | 0 | 0 | 3 | passing | All server-applicable URLPattern WPT files (including data-driven `urlpattern*.any.js`) are runnable and green. |
| `encoding` | `TextEncoder`, `TextDecoder` | 34 / 225 | 163 | 2 | 1 | 0 | 25 | passing | Active and green across UTF-8, UTF-16, streams, and legacy encodings; remaining skips are HTML document tests or WPT-server fixtures. |
| `dom/events` | `Event`, `CustomEvent`, `EventTarget` | 9 / 187 | 162 | 9 | 1 | 0 | 6 | browser-only | Separate pure EventTarget behavior from document event propagation before using these skips as runtime conformance work. |
| `streams` | `ReadableStream`, `WritableStream`, `TransformStream` | 69 / 112 | 23 | 0 | 2 | 4 | 14 | known conformance debt | `streams/idlharness.any.js` is runnable and green; remaining debt is `readable-byte-streams/templated.any.js` (`getReader({ mode: "" })`) plus 3 tentative `owning-type` files. |
| `fetch` | `fetch`, `Headers`, `Request`, `Response` | 48 / 620 | 203 | 284 | 21 | 3 | 61 | harness gap | Opt-in WPT server & `.sub` harness is wired via `FINO_WPT_SERVER=1` / `FINO_WPT_ORIGIN`; remaining offline debt is empty FormData consume alignment (2 files) and broken-then stream isolation (1 file). |
| `FileAPI` | `Blob`, `File`, `FormData`, `FileReader`, `FileReaderSync` | 34 / 98 | 33 | 10 | 13 | 1 | 7 | known conformance debt | Remaining offline debt is `Blob-constructor.any.js` (WebIDL argument conversion order & primitive iterable rejection), plus server/worker-gated files. |
| `WebCryptoAPI` | `crypto`, `crypto.subtle`, `CryptoKey` | 70 / 181 | 1 | 1 | 0 | 53 | 56 | known conformance debt | All 70 core Level 1 & CFRG Curve25519 suites (`idlharness`, `derived_bits_length`, `AES-CTR`/`KW`/`CBC`/`GCM`, `RSA-*`, `ECDSA`/`ECDH`, `X25519`/`Ed25519`, `HKDF`/`PBKDF2`, `wrapKey`/`unwrapKey`, serialization) are runnable and green; remaining debt is 50 tentative Level 2/PQC suites plus `ec_importKey`, `eddsa_small_order_points`, and non-secure `historical`. |
| `html/webappapis/scripting/processing-model-2` | `reportError` | 0 / 74 | 63 | 0 | 3 | 0 | 8 | browser-only | Do not infer `reportError` browser processing-model or Window `[[CanBlock]]=false` obligations unless Fino claims window/worker reporting. |
| `html/browsers/the-window-object` | `self` | 0 / 134 | 131 | 1 | 0 | 0 | 2 | browser-only | Leave as a compatibility difference unless Fino chooses to emulate browser `Window` identity and navigation. |
| `html/webappapis/system-state-and-capabilities/the-navigator-object` | `navigator` | 0 / 29 | 26 | 1 | 0 | 0 | 2 | browser-only | Browser navigator document/XHR tests; keep tracked under the upstream navigator path. |
| `html/webappapis/structured-clone` | `structuredClone` | 0 / 6 | 2 | 0 | 0 | 1 | 3 | known conformance debt | Resolve remaining `structuredClone` battery-of-tests gaps (e.g. length-tracking DataView transfer) before enabling `structured-clone.any.js`. |
| `webmessaging` | `MessageEvent`, `MessageChannel`, `MessagePort`, `BroadcastChannel` | 19 / 132 | 85 | 6 | 13 | 2 | 7 | known conformance debt | Remaining offline debt is 2 `MessagePort` transfer-ordering tests; `user-activation.tentative.any.js` requires browser `navigator.userActivation`. |
| `eventsource` | `EventSource` | 4 / 62 | 12 | 29 | 1 | 0 | 16 | harness gap | Run with `FINO_WPT_SERVER=1` / `FINO_WPT_ORIGIN` to exercise the 29 server-backed EventSource files. |
| `compression` | `CompressionStream`, `DecompressionStream` | 19 / 24 | 0 | 0 | 0 | 0 | 5 | passing | 100% of test entries runnable and green. |
| `websockets` | `WebSocket`, `CloseEvent`, `ErrorEvent` | 4 / 225 | 135 | 75 | 10 | 0 | 1 | harness gap | Run with `FINO_WPT_SERVER=1` / `FINO_WPT_ORIGIN` to exercise the 75 server-backed WebSocket files; tentative `WebSocketStream` (`WebSocketError` global) is not installed globally. |
| `webtransport` | `WebTransport` | 0 / 26 | 4 | 18 | 4 | 0 | 0 | harness gap | Core WebTransport runtime classes and WebIDL descriptors are installed; opt-in WPT server & `.sub` harness is wired via `FINO_WPT_SERVER=1` / `FINO_WPT_ORIGIN`. |

## Priority notes

The largest useful conformance unlock is infrastructure, not runtime behavior:
`fetch`, `websockets`, `eventsource`, and `webtransport` are mostly blocked by
WPT server, host, `.sub`, or helper-script support. Those categories should not
be treated as green merely because their skipped files are not currently
runnable.

Unsupported globals are separate product decisions. Cache API, Worker,
ServiceWorker, browser worker exposure modeling, browser document lifecycle,
navigation, implicit cookie jars, and a browser CORS policy engine remain out of
scope for this audit unless Fino intentionally claims those surfaces.

Known conformance debt is intentionally explicit in this snapshot: URL parser,
origin, setter, and WebIDL shape behavior; remaining URLPattern tokenizer edge
cases, URL component-canonicalization cases, and strict constructor validation;
WebCrypto algorithm and key-format parity beyond the current release subset; Web
Streams WebIDL descriptor/brand-check behavior plus tentative owning-transfer
semantics; and the deferred Encoding category.
FileReader and FileReaderSync coverage is mostly blocked on document and worker
exposure modeling, so that work should be scoped before changing runtime
behavior.
