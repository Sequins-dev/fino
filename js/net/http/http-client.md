---
weight: 13
---
# HTTP Client

fino provides two client-side request mechanisms: the global `fetch()` function and `HttpClient` from `fino:net/http/client`. The right one to use depends on what you need beyond a basic response.

## fetch vs HttpClient

The global `fetch()` is right for one-shot requests where you control the full URL, you don't need response metadata beyond status and headers, and you don't need to reuse connection policy across requests:

```ts
const res = await fetch('https://api.example.com/users', {
  method: 'GET',
  headers: { authorization: 'Bearer token' },
});
const data = await res.json();
```

`HttpClient` is right when you need any of the following: a base URL resolved against relative paths, default headers applied to every request, protocol preferences (HTTP/2, HTTP/3), rich response metadata including protocol, timing, and connection information, logical sessions that persist across requests, or built-in SSE and WebSocket helpers that share the client's header and TLS policy.

## Creating a client

```ts
import { HttpClient } from 'fino:net/http/client';

const client = new HttpClient({
  baseUrl: 'https://api.example.com',
  headers: { authorization: 'Bearer token', accept: 'application/json' },
  protocols: ['h2', 'http/1.1'],   // prefer HTTP/2
  tls: { rejectUnauthorized: true },
});
```

`protocols` lists the protocols the client may speak, in priority order. The first entry is used by `request()` and by sessions created without an explicit `protocol`.

### Default negotiation

When `protocols` is omitted (or empty), sessions negotiate (`session.protocol === 'auto'`):

- Every connection starts HTTP/1.1-capable. Over `https:` the TLS handshake offers `h2, http/1.1` through ALPN, so the server's selection is its advertisement of HTTP/2 support ([RFC 9113 §3.2](https://www.rfc-editor.org/rfc/rfc9113#section-3.2), [RFC 7301](https://www.rfc-editor.org/rfc/rfc7301)). A server that does not select `h2` is spoken to over HTTP/1.1.
- Cleartext `http:` stays on HTTP/1.1. The `Upgrade: h2c` mechanism is deliberately not used because [RFC 9113 §3.1](https://www.rfc-editor.org/rfc/rfc9113#section-3.1) deprecates it.
- Negotiating sessions do not follow `Alt-Svc` advertisements to HTTP/3 unless the client opts in with `altSvc: true`. Use `protocols: ['h3']` (or an explicit H3 session) to always speak HTTP/3.

### HTTP/3 and Alt-Svc

`HttpClient` and global `fetch()` share one connection pool. It keeps HTTP/1.1 keep-alive sockets, multiplexed h2 sessions, and h3 QUIC sessions, keyed by origin, security policy, and session slot. One `Alt-Svc` cache ([RFC 7838](https://www.rfc-editor.org/rfc/rfc7838)) serves both:

- Each `Alt-Svc` field replaces the origin's alternatives. This applies to fields on h3 responses too. `ma` sets their lifetime, and `clear` removes them. After `clear`, existing h3 connections take no new requests, but in-flight ones finish.
- An alternative's TLS name is always the **origin** host, never the alternative host, and the certificate is verified against it.
- An alternative's QUIC handshake gets about one second. If it fails, the request falls back to TCP, and the alternative is marked broken for a backoff that starts at five minutes and doubles with each failure. Re-advertising the alternative does not shorten the backoff, so UDP-blocked networks stall at most once per backoff period.
- Concurrent requests share one in-flight QUIC connect. A pooled connection idle past its QUIC idle timeout is discarded before reuse. A request that fails before reaching the peer on a reused connection retries on a fresh one.
- Aborting a request, or a request timing out, never closes a connection other requests share.

### Address selection

TCP connections from `fetch()`, `HttpClient`, `EventSource`, and the WebSocket client all go through one dialer that implements Happy Eyeballs v2 ([RFC 8305](https://www.rfc-editor.org/rfc/rfc8305)). The dialer resolves `AAAA` and `A` in parallel and waits up to 50 ms for `AAAA` once `A` has answered. It alternates address families starting with IPv6 and starts another attempt every 250 ms, or immediately after a failure. The first socket to connect wins; attempts still in progress are aborted and their sockets closed. A dual-stack host therefore works even when one family is unreachable. The connect deadline (`HttpClient`'s `timeouts.connect`) and the request's abort signal cover DNS, every TCP attempt, and the TLS handshake together. When every attempt fails, the error is an `AggregateError` listing each attempt's error, with the last one's `code`. The dialer publishes `dns:lookup`, a `socket:connect` event for each attempt, and `tls:handshake` on the runtime telemetry topics. `socket:connect` covers only an attempt's TCP connect; the TLS handshake is the separate `tls:handshake` span, so for HTTPS the connect phase is the two together.

`response.protocol` and `response.connection.protocol` (also `session.currentConnection.protocol`) report what each request was actually served on:

```ts
const client = new HttpClient({ baseUrl: 'https://api.example.com' });
const res = await client.request('/users');
console.log(res.session.protocol, res.protocol); // 'auto' 'h2' (when the server selects h2)
```

### Explicit protocol lists

An explicit list pins behavior. `['http/1.1']` never offers `h2`. With `['h2', 'http/1.1']`, HTTPS requests offer both through TLS ALPN: the peer's choice wins, and `response.protocol` reports `'http/1.1'` when a server cannot speak HTTP/2. With `['h2']` alone, a request to such a server fails instead of falling back. Use `['h3']` to require HTTP/3.

## request() and fetch()

`client.request()` returns an `HttpResponse` that includes request metadata, session information, connection details, protocol, timing, and trailers, in addition to the usual status and headers:

```ts
const response = await client.request('/users');

console.log(response.status);         // HTTP status
console.log(response.protocol);       // 'http/1.1' | 'h2' | 'h3'
console.log(response.timing);         // { startTime, responseHeadersEnd, bodyEnd }
console.log(response.request.method); // 'GET'
console.log(response.connection);     // connection info or null

const users = await response.json();
```

`client.fetch()` is a convenience wrapper that calls `request()` and adapts the result to a standard Fetch `Response` via `toFetchResponse()`. Use it when code downstream expects a plain `Response`:

```ts
const res: Response = await client.fetch('/users');
```

Both methods accept per-request options including `method`, `headers`, `body`, `signal`, `redirect`, `integrity`, and `trailers`:

```ts
const response = await client.request('/users', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ name: 'Alice' }),
});
```

## Consuming an HttpResponse body

`HttpResponse` provides `text()`, `json()`, `bytes()`, and `arrayBuffer()` for buffered consumption, and `body` as an `AsyncIterable<Uint8Array>` for streaming:

```ts
// Buffered
const text = await response.text();
const data = await response.json();
const buf  = await response.bytes();

// Streaming
for await (const chunk of response.body ?? []) {
  process(chunk);
}
```

Calling any body method or iterating `body` marks the response as consumed. To cancel the body without reading it, call `response.close()`.

A response holds its connection slot until its body is released. The client reads each body up to 64 KiB ahead of your code. A body that fits is received in full and frees its slot even if you never read it. Past that window an unread HTTP/1.1 body stops being read, so TCP backpressure reaches the server instead of the body being buffered in memory. HTTP/2 and HTTP/3 grant flow-control credit as data arrives, not as you read it, so their transport keeps receiving an unread body (HTTP/2 buffers up to `maxBufferedResponseBytes`); in exchange, an HTTP/2 or HTTP/3 body that fully arrives frees its slot at once, however large. If the connection closes or fails first, the slot is freed and reading the body rejects with the transport error after the bytes already read ahead. HTTP/2 and HTTP/3 report that even past the 64 KiB window; HTTP/1.1 notices it only within the window. A body you neither read nor take for `timeouts.unreadBodyTimeoutMs` (60 s by default; `Infinity` disables it) is cancelled and its slot freed. Once you start reading it, that timeout no longer applies, however slowly you consume it. On HTTP/1.1 that closes the connection; on HTTP/2 and HTTP/3 it resets only the stream. A body that becomes unreachable before it is fully read (no response, `body` iterator, or `toFetchResponse()` Response holds it) also frees its slot when it is garbage-collected. Close responses you will not read anyway, so their slots come back at once.

To pass an `HttpResponse` to code that expects a Fetch `Response`, call `toFetchResponse()`. This also marks the body as consumed from the `HttpResponse` side:

```ts
const fetchRes = response.toFetchResponse();
```

## Logical sessions

A logical session is an origin-scoped relationship that carries stable identity, a pinned protocol, default headers, and connection metadata across multiple requests. Create one with `client.session()`:

```ts
const session = await client.session('https://api.example.com', {
  protocol: 'h2',
});

const r1 = await session.request({ path: '/users' });
const r2 = await session.request({ path: '/users/42', method: 'GET' });
```

Session events record the lifecycle transitions of the session's underlying connection:

```ts
for await (const event of session.events) {
  console.log(event.type, event.session.id);
}
```

For HTTP/3 sessions, `session` opens and holds a QUIC connection that persists across requests — this is how HTTP/3 multiplexing works without per-request QUIC setup. For HTTP/1.1, the session is a logical policy container; individual requests still use one connection each.

Sessions support `reconnect()` to replace the underlying connection while preserving the logical session identity and queued events:

```ts
await session.reconnect({ reason: 'periodic refresh' });
```

Close the session when the logical relationship is done:

```ts
await session.close();
```

## SSE, WebSocket, and WebTransport helpers

`HttpClient` has helpers for opening persistent connections that share the client's default headers and TLS policy:

```ts
// Server-sent events — returns an EventSource (global)
const es = client.sse('/events');
es.onmessage = (e) => console.log(e.data);

// WebSocket — returns a WebSocketConnection
const ws = await client.websocket('/chat', { protocols: ['chat.v1'] });
ws.addEventListener('open', () => ws.send('hello'));

// WebTransport (requires an H3 session internally)
const wt = await client.webtransport('/session');
await wt.ready;
```

The same helpers are available on `HttpSession`:

```ts
const session = await client.session('https://api.example.com');
const ws = await session.websocket('/chat');
```

## Closing the client

`client.close()` closes all logical sessions and marks the client as closed. Subsequent calls to `request()`, `fetch()`, or `session()` throw:

```ts
await client.close();
```

`client.closeIdleSessions()` closes all currently open sessions without closing the client itself.

## Connection pooling and HTTP/2 multiplexing

Connection reuse for HTTP/1.1 requests goes through the global `fetch()` connection pool, which is shared with code that calls `fetch()` directly. HTTP/2 sessions created through an explicit `HttpSession` with `protocol: 'h2'` close the pool entry for that origin when `session.close()` is called. HTTP/3 sessions managed through `HttpSession` hold one QUIC connection per session for the duration of the session's lifetime, enabling full HTTP/3 request multiplexing without reconnecting for each request.
