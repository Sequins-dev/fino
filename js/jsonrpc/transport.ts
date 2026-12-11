/**
 * fino:jsonrpc/transport — reusable carriers for JSON-RPC message strings.
 *
 * Useful references:
 *
 * - JSON-RPC 2.0 Specification: https://www.jsonrpc.org/specification
 * - MCP stdio and Streamable HTTP framing: https://modelcontextprotocol.io/specification/2025-06-18/basic/transports
 * - Server-sent events: https://html.spec.whatwg.org/multipage/server-sent-events.html
 *
 * Every factory here returns a `Transport` from `fino:jsonrpc`: an object that
 * sends one complete JSON-RPC message string, yields complete inbound message
 * strings, and closes. `JsonRpcPeer`, `JsonRpcServer`, `MCPClient`,
 * `MCPServer`, and the ACP agent all run over the same contract, so a protocol
 * picks its framing here instead of owning a private copy.
 *
 * ## Design
 *
 * Transports only own framing and connection lifetime. They never parse
 * JSON-RPC envelopes, assign ids, or apply protocol policy; protocol adapters
 * pass protocol names (session headers, version headers, event names) in as
 * options. That keeps MCP's Streamable HTTP and ACP's stdio as thin bindings of
 * these generic carriers.
 *
 * - `streamTransport()` frames newline-delimited JSON over any byte source and
 *   byte sink — process stdio, pipes, sockets, or in-memory buffers.
 * - `stdioTransport()` is `streamTransport()` over a spawned child process.
 * - `httpTransport()` POSTs each message and folds JSON or SSE responses, plus
 *   an optional standalone event stream, into one receive iterable.
 * - `httpSseServerTransport()` is the server-side counterpart: it handles
 *   Streamable HTTP `POST` (single and batch), `GET` SSE channels with
 *   `Last-Event-ID` ring-buffer replay and multi-stream fan-out, `DELETE`
 *   session teardown, and `Origin` validation for any `JsonRpcService`.
 * - `sseTransport()` is the endpoint-event HTTP+SSE pattern: GET an event
 *   stream, learn a POST endpoint from it, and POST outgoing messages there.
 * - `messageTransport()` carries messages over `MessagePort`, Realm ports, a
 *   `WebSocket`, or any object with `postMessage()`/`send()` and `message`
 *   events, so the same JSON-RPC layer runs across Realms and sockets.
 * - `memoryTransportPair()` connects two in-process endpoints for tests and
 *   embedded servers.
 *
 * Every returned transport also implements `Symbol.asyncDispose`, which calls
 * `close()`, so `await using` releases it. `close()` is idempotent.
 *
 * ## Limits
 *
 * Sends on one transport are serialized where the carrier could otherwise
 * interleave bytes (streams). Inbound messages are delivered in arrival order.
 * `messageTransport()` cannot observe a `MessagePort` peer closing — ports
 * have no close event — so the receive iterator ends when the local side
 * closes or the endpoint dispatches `close` (as `WebSocket` does).
 *
 * ```ts no_run
 * import { JsonRpcPeer } from 'fino:jsonrpc';
 * import { stdioTransport } from 'fino:jsonrpc/transport';
 *
 * await using peer = new JsonRpcPeer(stdioTransport({ command: 'language-server' }));
 * const capabilities = await peer.call('initialize', { processId: null });
 * ```
 */
import { INTERNAL_ERROR, INVALID_REQUEST, JsonRpcError, PARSE_ERROR } from 'fino:jsonrpc';
import type { JsonRpcService, Transport } from 'fino:jsonrpc';
import { Process } from 'fino:process';
import { HttpClient } from 'fino:net/http/client';
import { formatSseEvent, parseEventStream } from 'fino:net/http/eventstream';
import { onAbort } from 'internal:abort';
import { decodeUtf8, encodeUtf8 } from 'internal:encoding';
import { Channel, UnboundedChannel } from 'internal:stream';
import type { Writer } from 'internal:stream';
import { readLines } from 'internal:stream/text';
import { SerialExecutor } from 'internal:serial-executor';

/**
 * A `Transport` that also releases itself through `await using`.
 *
 * Every factory in this module returns one. `Symbol.asyncDispose` calls
 * `close()`.
 *
 * ```ts no_run
 * import { streamTransport } from 'fino:jsonrpc/transport';
 * import { stdin, stdout } from 'fino:process';
 *
 * await using transport = streamTransport({ input: stdin(), output: stdout(), close: 'input' });
 * ```
 */
export interface DisposableTransport extends Transport {
  /** Close the transport; equivalent to `close()`. */
  [Symbol.asyncDispose](): Promise<void>;
}

function disposable(transport: Transport): DisposableTransport {
  return Object.assign(transport, {
    async [Symbol.asyncDispose](): Promise<void> {
      await transport.close();
    },
  });
}

/**
 * End a channel's write side without waiting for the reader to drain it;
 * buffered messages stay readable and the reader then sees end-of-stream.
 */
function endChannel(ch: { writer: Writer<string> }): void {
  if (!ch.writer.closed) void ch.writer.close().catch(() => {});
}
/** Serialize async work so a failed step rejects only its own caller. */
function serialQueue(): (work: () => Promise<void>) => Promise<void> {
  const executor = new SerialExecutor();
  return (work) => executor.run(work);
}

// ---------------------------------------------------------------------------
// streamTransport / stdioTransport — newline-delimited JSON over bytes
// ---------------------------------------------------------------------------
/**
 * Byte sink accepted by `streamTransport()`. `FdWriter`, a child process's
 * `stdin`, and other buffered writers satisfy it.
 *
 * ```ts no_run
 * import type { TransportByteSink } from 'fino:jsonrpc/transport';
 *
 * const chunks: Uint8Array[] = [];
 * const sink: TransportByteSink = { write: (bytes) => chunks.push(bytes) };
 * ```
 */
export interface TransportByteSink {
  /** Write one chunk; may buffer until `flush()`. */
  write(bytes: Uint8Array): unknown;
  /** Flush buffered bytes, when the sink buffers. */
  flush?(): unknown;
  /** Close the sink, ending the peer's input. */
  close?(): unknown;
}
/**
 * Options for `streamTransport()`.
 *
 * `input` and `output` are the two directions of the byte stream; `close`
 * chooses which one `close()` shuts.
 *
 * ```ts no_run
 * import type { StreamTransportOptions } from 'fino:jsonrpc/transport';
 * import { stdin, stdout } from 'fino:process';
 *
 * const opts: StreamTransportOptions = { input: stdin(), output: stdout(), close: 'input' };
 * ```
 */
export interface StreamTransportOptions {
  /** Bytes from the peer: newline-delimited UTF-8 JSON-RPC messages. */
  input: AsyncIterable<Uint8Array> & { close?(): unknown };
  /** Where outgoing messages are written. */
  output: TransportByteSink;
  /**
   * Which side `close()` shuts. `'output'` (the default) ends the peer's
   * input — the stdio shutdown signal for a child server. `'input'` stops
   * reading and leaves the output open, for a process serving over its own
   * `stdout()`, which it does not own.
   */
  close?: 'output' | 'input';
  /**
   * Largest accepted message, in UTF-16 code units, before its newline.
   * Defaults to 16 MiB (`16 * 1024 * 1024`); pass `Infinity` to disable.
   * A longer line ends `receive()` with a `RangeError` so a peer that never
   * sends a newline cannot grow memory without bound.
   */
  maxLineLength?: number;
}
/** Default `streamTransport()` line limit: 16 MiB of UTF-16 code units. */
const DEFAULT_MAX_LINE_LENGTH = 16 * 1024 * 1024;
async function* nonEmptyLines(
  source: AsyncIterable<Uint8Array>,
  maxLineLength: number,
): AsyncIterable<string> {
  try {
    for await (const line of readLines(source, { fatal: true, maxLineLength })) {
      const trimmed = line.trim();
      if (trimmed) yield trimmed;
    }
  } catch (error) {
    if (error instanceof RangeError && /maxLineLength/.test(error.message)) {
      throw new RangeError(
        `JSON-RPC message exceeds maxLineLength (${maxLineLength} characters without a newline)`,
        { cause: error },
      );
    }
    throw error;
  }
}
/**
 * Newline-delimited JSON-RPC over any byte stream pair.
 *
 * This is the stdio framing shared by MCP, ACP, and LSP-style tools without
 * headers: `stdioTransport()` is this over a child process's pipes, and a
 * server launched by a client uses it over its own `stdin()` and `stdout()`.
 *
 * Each `send()` writes one newline-terminated message and flushes it. Sends
 * are serialized, so concurrent responses never interleave on the wire even
 * when the sink writes asynchronously, and a failed write rejects only its
 * own `send()`. `receive()` yields each non-empty input line with surrounding
 * whitespace trimmed, joining lines split across chunks; invalid UTF-8 ends
 * it with an error rather than being replaced, and so does a line longer than
 * `opts.maxLineLength` (16 MiB by default). `close()` waits for pending
 * sends, then shuts the side chosen by `opts.close`; later calls are no-ops.
 *
 * ```ts no_run
 * import { JsonRpcServer, JsonRpcService } from 'fino:jsonrpc';
 * import { streamTransport } from 'fino:jsonrpc/transport';
 * import { stdin, stdout } from 'fino:process';
 *
 * const service = new JsonRpcService();
 * service.method('ping').handle(() => 'pong');
 * await new JsonRpcServer(service).serve(
 *   streamTransport({ input: stdin(), output: stdout(), close: 'input' }),
 * );
 * ```
 */
export function streamTransport(opts: StreamTransportOptions): DisposableTransport {
  const maxLineLength = opts.maxLineLength ?? DEFAULT_MAX_LINE_LENGTH;
  if (maxLineLength !== Infinity && (!Number.isSafeInteger(maxLineLength) || maxLineLength < 1))
    throw new RangeError('maxLineLength must be a positive safe integer or Infinity');
  const enc = new TextEncoder();
  const enqueue = serialQueue();
  let closing: Promise<void> | null = null;
  return disposable({
    send(message: string): Promise<void> {
      return enqueue(async () => {
        await opts.output.write(enc.encode(message + '\n'));
        await opts.output.flush?.();
      });
    },
    receive(): AsyncIterable<string> {
      return nonEmptyLines(opts.input, maxLineLength);
    },
    close(): Promise<void> {
      closing ??= enqueue(async () => {
        if (opts.close === 'input') await opts.input.close?.();
        else await opts.output.close?.();
      });
      return closing;
    },
  });
}
/**
 * Options for launching a JSON-RPC peer process over stdio.
 *
 * ```ts no_run
 * import type { StdioTransportOptions } from 'fino:jsonrpc/transport';
 *
 * const opts: StdioTransportOptions = {
 *   command: 'mcp-filesystem',
 *   args: ['--root', '/srv/data'],
 *   env: { LOG_LEVEL: 'warn' },
 *   cwd: '/srv',
 * };
 * ```
 */
export interface StdioTransportOptions {
  /** Executable to spawn. */
  command: string;
  /** Arguments passed to the executable. */
  args?: string[];
  /** Environment variables for the child process. */
  env?: Record<string, string>;
  /** Working directory for the child process. */
  cwd?: string;
  /** Inbound message size limit; see `StreamTransportOptions.maxLineLength`. */
  maxLineLength?: number;
}
/**
 * Spawn a child process and speak newline-delimited JSON-RPC over its pipes.
 *
 * The process starts immediately. Each `send()` writes one message line to
 * the child's stdin and `receive()` yields non-empty lines from its stdout;
 * stderr is left to the child. `close()` closes the child's stdin — the
 * conventional shutdown signal for stdio servers, which are expected to exit
 * once their input ends.
 *
 * ```ts no_run
 * import { JsonRpcPeer } from 'fino:jsonrpc';
 * import { stdioTransport } from 'fino:jsonrpc/transport';
 *
 * const peer = new JsonRpcPeer(stdioTransport({ command: 'my-rpc-server', args: ['--stdio'] }));
 * console.log(await peer.call('status'));
 * await peer.close();
 * ```
 */
export function stdioTransport(opts: StdioTransportOptions): DisposableTransport {
  const proc = new Process(opts.command, opts.args ?? [], {
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
  });
  return streamTransport({
    input: proc.stdout,
    output: proc.stdin,
    ...(opts.maxLineLength !== undefined ? { maxLineLength: opts.maxLineLength } : {}),
  });
}

// ---------------------------------------------------------------------------
// httpTransport — POST per message, JSON or SSE replies
// ---------------------------------------------------------------------------
/**
 * Options for `httpTransport()`.
 *
 * `sessionHeader` and `eventStream` let a protocol adapter describe its
 * session model without this layer knowing the protocol: MCP passes
 * `sessionHeader: 'mcp-session-id'` and its version header in `headers`.
 *
 * ```ts no_run
 * import type { HttpTransportOptions } from 'fino:jsonrpc/transport';
 *
 * const opts: HttpTransportOptions = {
 *   url: 'https://rpc.example.com/rpc',
 *   headers: { authorization: 'Bearer <token>' },
 * };
 * ```
 */
export interface HttpTransportOptions {
  /** Endpoint URL; every JSON-RPC message is POSTed here. */
  url: string;
  /** Extra headers sent on every request — typically authorization. */
  headers?: Record<string, string>;
  /**
   * Response header that carries a server-issued session id.
   *
   * When a response sets it, the transport echoes the latest value on every
   * later request (POST and GET). Header names are case-insensitive. Values
   * in `headers` win over every header the transport sets itself.
   */
  sessionHeader?: string;
  /**
   * Open a standalone GET `text/event-stream` channel for server-initiated
   * messages.
   *
   * With `sessionHeader`, the channel opens once a POST reply carries a
   * session id and reopens on the next such reply after it drops, sending
   * `Last-Event-ID` so the server can replay missed events. Without
   * `sessionHeader`, it opens once after the first successful POST.
   */
  eventStream?: boolean;
}
/**
 * POST each JSON-RPC message to an HTTP endpoint.
 *
 * Responses may be a JSON body (one message, or empty for notifications) or a
 * `text/event-stream` whose `data` fields are messages; both feed the single
 * `receive()` iterable, as does the optional standalone event stream. SSE
 * `data: [DONE]` sentinels are ignored. Event streams are read only as fast
 * as `receive()` is consumed, so a fast server is paced by the client rather
 * than buffered without bound. `send()` rejects with `JsonRpcError`
 * (`INTERNAL_ERROR`, message `HTTP <status>`) when the endpoint answers with a
 * non-2xx status. `close()` ends `receive()` and releases the HTTP client.
 *
 * ```ts no_run
 * import { JsonRpcPeer } from 'fino:jsonrpc';
 * import { httpTransport } from 'fino:jsonrpc/transport';
 *
 * await using peer = new JsonRpcPeer(httpTransport({
 *   url: 'https://rpc.example.com/rpc',
 *   headers: { authorization: 'Bearer <token>' },
 * }));
 * console.log(await peer.call('math.add', { a: 1, b: 2 }));
 * ```
 */
export function httpTransport(opts: HttpTransportOptions): DisposableTransport {
  // Rendezvous: each write waits for the reader, so a fast server cannot
  // grow client memory without bound; it is paced by the consumer.
  const ch = new Channel<string>();
  // When eventStream is enabled, reserve a second HTTP/1.1 connection so the
  // long-lived GET SSE channel never starves subsequent POST requests.
  const client = new HttpClient({
    baseUrl: opts.url,
    ...(opts.eventStream ? { connections: 2 } : {}),
  });
  const streamAbort = new AbortController();
  const extraHeaders = opts.headers ?? {};
  const sessionHeader = opts.sessionHeader?.toLowerCase();
  let sessionId: string | undefined;
  let lastEventId: string | undefined;
  let streamOpen = false;
  let streamTried = false;
  let closed = false;
  const sessionHeaders = (): Record<string, string> =>
    sessionHeader && sessionId ? { [sessionHeader]: sessionId } : {};
  const drain = (body: AsyncIterable<Uint8Array>) =>
    drainEventStream(body, ch.writer, (id) => {
      lastEventId = id;
    });
  const openStream = (): void => {
    if (!opts.eventStream || streamOpen || closed) return;
    if (sessionHeader && !sessionId) return;
    streamOpen = true;
    streamTried = true;
    void (async () => {
      try {
        const res = await client.request('', {
          method: 'GET',
          signal: streamAbort.signal,
          headers: {
            accept: 'text/event-stream',
            ...sessionHeaders(),
            ...(lastEventId ? { 'last-event-id': lastEventId } : {}),
            ...extraHeaders,
          },
        });
        if (res.status === 200 && res.body) await drain(res.body);
      } catch {
      } finally {
        streamOpen = false;
      }
    })();
  };
  return disposable({
    async send(message: string): Promise<void> {
      if (closed) throw new JsonRpcError('HTTP transport is closed', INTERNAL_ERROR);
      const res = await client.request('', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...sessionHeaders(),
          ...extraHeaders,
        },
        body: message,
      });
      if (res.status < 200 || res.status >= 300) {
        throw new JsonRpcError(`HTTP ${res.status}`, INTERNAL_ERROR);
      }
      const nextSession = sessionHeader ? res.headers.get(sessionHeader) : null;
      if (nextSession) sessionId = nextSession;
      // A session-carrying reply (or, sessionless, the first reply) (re)opens
      // the standalone stream; it is a no-op while one is already open.
      if (sessionHeader ? nextSession : !streamTried) openStream();
      const contentType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim();
      if (contentType === 'text/event-stream' && res.body) {
        // The server chose to stream this reply; deliver events as they arrive.
        void drain(res.body);
        return;
      }
      const text = (await res.text()).trim();
      // Hand the reply over without waiting for the reader: a peer's receive
      // loop may itself be the caller of send(). The body is already in memory,
      // and outstanding replies are bounded by outstanding sends.
      if (text && !ch.writer.closed) void ch.writer.write(text).catch(() => {});
    },
    receive(): AsyncIterable<string> {
      return ch.reader;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      streamAbort.abort();
      endChannel(ch);
      await client.close();
    },
  });
}
async function drainEventStream(
  body: AsyncIterable<Uint8Array>,
  writer: Writer<string>,
  onEventId?: (id: string) => void,
): Promise<void> {
  try {
    for await (const event of parseEventStream(body)) {
      if (event.id) onEventId?.(event.id);
      if (writer.closed) return;
      if (event.data && event.data !== '[DONE]') await writer.write(event.data);
    }
  } catch {}
}

// ---------------------------------------------------------------------------
// sseTransport — endpoint-event HTTP+SSE
// ---------------------------------------------------------------------------
/**
 * Minimal HTTP response consumed by the injectable `sseTransport()` request
 * effect.
 *
 * ```ts no_run
 * import type { SseHttpResponse } from 'fino:jsonrpc/transport';
 *
 * const accepted: SseHttpResponse = { status: 202, body: null };
 * ```
 */
export interface SseHttpResponse {
  /** HTTP status code. */
  status: number;
  /** Streaming response body, when present. */
  body: AsyncIterable<Uint8Array> | null;
}
/**
 * Injectable HTTP effect used by `sseTransport()`.
 *
 * Supply one to simulate the server or to route requests through custom
 * networking policy; the default uses `fino:net/http/client`.
 *
 * ```ts no_run
 * import type { SseHttpRequest } from 'fino:jsonrpc/transport';
 *
 * const request: SseHttpRequest = async (url, init) => {
 *   const res = await fetch(url, init);
 *   return { status: res.status, body: res.body };
 * };
 * ```
 */
export type SseHttpRequest = (
  url: string,
  init: {
    method: 'GET' | 'POST';
    headers: Record<string, string>;
    body?: string;
  },
) => Promise<SseHttpResponse>;
/**
 * Options for `sseTransport()`.
 *
 * ```ts no_run
 * import type { SseTransportOptions } from 'fino:jsonrpc/transport';
 *
 * const opts: SseTransportOptions = {
 *   url: 'https://tools.example.com/sse',
 *   headers: { authorization: 'Bearer <token>' },
 * };
 * ```
 */
export interface SseTransportOptions {
  /** URL whose GET response is the event stream. */
  url: string;
  /** Extra headers sent with the event-stream GET and message POSTs. */
  headers?: Record<string, string>;
  /** Event type that announces the POST endpoint. Defaults to `'endpoint'`. */
  endpointEvent?: string;
  /** Event type whose data is an inbound message. Defaults to `'message'`. */
  messageEvent?: string;
  /**
   * Allow the server's `endpoint` event to target a different origin than `url`.
   *
   * Defaults to `false` (cross-origin endpoints are rejected to prevent SSRF
   * and credential leakage). When opted in, `authorization` and `cookie`
   * headers are still stripped from cross-origin POST requests.
   */
  allowCrossOriginEndpoint?: boolean;
  /** Injectable HTTP request effect for simulation and custom networking policy. */
  request?: SseHttpRequest;
  /** Cleanup paired with an injected `request` effect, run by `close()`. */
  close?(): void | Promise<void>;
}
/**
 * Endpoint-event HTTP+SSE client transport.
 *
 * The transport GETs `opts.url` as an event stream, waits for its endpoint
 * event (resolved relative to `opts.url`), POSTs every outgoing message to
 * that endpoint, and yields message-event payloads. This is the MCP
 * 2024-11-05 HTTP+SSE transport that ACP v1 still negotiates; the event names
 * are options so other services using the same shape can reuse it.
 *
 * `send()` waits for the endpoint and rejects with `JsonRpcError` when the
 * stream fails or closes first, when the POST answers non-2xx, or after
 * `close()`.
 *
 * ```ts no_run
 * import { JsonRpcPeer } from 'fino:jsonrpc';
 * import { sseTransport } from 'fino:jsonrpc/transport';
 *
 * await using peer = new JsonRpcPeer(sseTransport({ url: 'https://tools.example.com/sse' }));
 * console.log(await peer.call('ping'));
 * ```
 */
export function sseTransport(opts: SseTransportOptions): DisposableTransport {
  // Rendezvous: each write waits for the reader, so a fast server cannot
  // grow client memory without bound; it is paced by the consumer.
  const ch = new Channel<string>();
  const headers = opts.headers ?? {};
  const endpointEvent = opts.endpointEvent ?? 'endpoint';
  const messageEvent = opts.messageEvent ?? 'message';
  const allowCrossOriginEndpoint = opts.allowCrossOriginEndpoint ?? false;
  const baseUrl = new URL(opts.url);
  if (baseUrl.protocol !== 'http:' && baseUrl.protocol !== 'https:') {
    throw new JsonRpcError(
      `SSE transport URL must use http: or https: (got ${baseUrl.protocol})`,
      INTERNAL_ERROR,
    );
  }
  const httpClient = opts.request ? null : new HttpClient();
  const request: SseHttpRequest = opts.request ?? ((url, init) => httpClient!.request(url, init));
  const {
    promise: endpoint,
    resolve: endpointResolve,
    reject: endpointReject,
  } = Promise.withResolvers<{ url: string; crossOrigin: boolean }>();
  let endpointSettled = false;
  let closed = false;
  let body: (AsyncIterable<Uint8Array> & { close?(): Promise<void> | void }) | null = null;
  void endpoint.catch(() => {});
  void (async () => {
    try {
      const response = await request(opts.url, {
        method: 'GET',
        headers: { accept: 'text/event-stream', ...headers },
      });
      if (response.status < 200 || response.status >= 300 || !response.body) {
        throw new JsonRpcError(`SSE HTTP ${response.status}`, INTERNAL_ERROR);
      }
      body = response.body as unknown as typeof body;
      for await (const event of parseEventStream(response.body)) {
        if (closed) break;
        if (event.type === endpointEvent) {
          if (!endpointSettled) {
            let resolved: URL;
            try {
              resolved = new URL(event.data, baseUrl);
            } catch {
              throw new JsonRpcError('SSE endpoint event is not a valid URL', INTERNAL_ERROR);
            }
            if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
              throw new JsonRpcError(
                `SSE endpoint URL must use http: or https: (got ${resolved.protocol})`,
                INTERNAL_ERROR,
              );
            }
            const crossOrigin = resolved.origin !== baseUrl.origin;
            if (crossOrigin && !allowCrossOriginEndpoint) {
              throw new JsonRpcError(
                `SSE endpoint origin ${resolved.origin} does not match ${baseUrl.origin}`,
                INTERNAL_ERROR,
              );
            }
            endpointSettled = true;
            endpointResolve({ url: resolved.toString(), crossOrigin });
          }
        } else if (event.type === messageEvent && event.data) {
          await ch.writer.write(event.data);
        }
      }
      if (!closed && !endpointSettled) {
        throw new JsonRpcError('SSE stream closed before endpoint event', INTERNAL_ERROR);
      }
    } catch (error) {
      if (!endpointSettled) {
        endpointSettled = true;
        endpointReject(error);
      }
    } finally {
      endChannel(ch);
    }
  })();
  return disposable({
    async send(message: string): Promise<void> {
      if (closed) throw new JsonRpcError('SSE transport is closed', INTERNAL_ERROR);
      const target = await endpoint;
      const postHeaders: Record<string, string> = { 'content-type': 'application/json' };
      for (const [key, value] of Object.entries(headers)) {
        const lower = key.toLowerCase();
        if (target.crossOrigin && (lower === 'authorization' || lower === 'cookie')) continue;
        postHeaders[key] = value;
      }
      const response = await request(target.url, {
        method: 'POST',
        headers: postHeaders,
        body: message,
      });
      if (response.status < 200 || response.status >= 300) {
        throw new JsonRpcError(`SSE message HTTP ${response.status}`, INTERNAL_ERROR);
      }
    },
    receive(): AsyncIterable<string> {
      return ch.reader;
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      if (!endpointSettled) {
        endpointSettled = true;
        endpointReject(new JsonRpcError('SSE transport is closed', INTERNAL_ERROR));
      }
      await body?.close?.();
      endChannel(ch);
      await Promise.all([httpClient?.close(), opts.close?.()]);
    },
  });
}

// ---------------------------------------------------------------------------
// messageTransport — MessagePort, Realm ports, WebSocket
// ---------------------------------------------------------------------------
/**
 * Message-event endpoint accepted by `messageTransport()`.
 *
 * `MessagePort`, a Realm's `port` (and `fino:realm/self`'s `port` inside the
 * child), `BroadcastChannel`, and `WebSocket` all satisfy it. The endpoint
 * must provide `postMessage()` or `send()`, dispatch `message` events whose
 * `data` is a string (or UTF-8 bytes), and may dispatch `close`. Realm ports
 * dispatch `close` when they close, which happens when the Realm exits or is
 * terminated; `WebSocket` dispatches it when the socket closes.
 *
 * ```ts no_run
 * import type { MessageEndpoint } from 'fino:jsonrpc/transport';
 *
 * const { port1 } = new MessageChannel();
 * const endpoint: MessageEndpoint = port1;
 * ```
 */
export interface MessageEndpoint {
  /** Post one message (MessagePort, Realm ports, BroadcastChannel). */
  postMessage?(message: string): void;
  /** Send one message (WebSocket). Used when `postMessage` is absent. */
  send?(message: string): void;
  /** Register a `message`, `open`, or `close` listener. */
  addEventListener(type: string, listener: (event: any) => void): void;
  /** Remove a listener registered with `addEventListener`. */
  removeEventListener(type: string, listener: (event: any) => void): void;
  /** Begin delivery on ports that queue messages until started. */
  start?(): void;
  /** Close the endpoint. */
  close?(): void;
  /** WebSocket ready state; `0` (connecting) defers sends until `open`. */
  readonly readyState?: number;
}
/**
 * Options for `messageTransport()`.
 *
 * ```ts no_run
 * import type { MessageTransportOptions } from 'fino:jsonrpc/transport';
 *
 * const opts: MessageTransportOptions = { closeEndpoint: false };
 * ```
 */
export interface MessageTransportOptions {
  /**
   * Close the endpoint when the transport closes. Defaults to `true`. Pass
   * `false` when the endpoint is shared or owned elsewhere, such as a Realm's
   * own `fino:realm/self` port.
   */
  closeEndpoint?: boolean;
  /**
   * Close the transport when this signal aborts.
   *
   * Use it for endpoints that cannot report their peer going away, such as a
   * plain `MessagePort` (ports have no close event): pending calls on a
   * `JsonRpcPeer` then reject instead of waiting forever.
   */
  signal?: AbortSignal;
}
const textDecoder = new TextDecoder('utf-8', { fatal: true });
function messageText(data: unknown): string | null {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return textDecoder.decode(data);
  if (ArrayBuffer.isView(data)) return textDecoder.decode(data);
  return null;
}
/**
 * Carry JSON-RPC message strings over a message-event endpoint.
 *
 * Each `send()` posts one string, so message boundaries come from the carrier
 * and no extra framing is added. Inbound `message` events whose `data` is a
 * string, `ArrayBuffer`, or byte view (decoded as UTF-8) are yielded in
 * order; other data types are ignored. The endpoint is started immediately
 * (ports queue messages until started) and inbound messages are buffered
 * until read, so nothing is lost before `receive()` is iterated.
 *
 * On a `WebSocket` still connecting, sends wait for `open` and reject if it
 * closes first. The transport closes when the endpoint dispatches `close`
 * (a Realm port closing because its Realm exited, or a socket closing), when
 * `opts.signal` aborts, or on `close()`: `receive()` ends — so a
 * `JsonRpcPeer` rejects its pending calls — and later sends reject with
 * `JsonRpcError('Connection closed')`. `close()` also closes the endpoint
 * unless `opts.closeEndpoint` is `false`.
 *
 * ```ts no_run
 * import { JsonRpcPeer } from 'fino:jsonrpc';
 * import { messageTransport } from 'fino:jsonrpc/transport';
 * import { Realm } from 'fino:realm';
 *
 * const realm = new Realm({ entry: './worker.ts' });
 * const running = realm.run();
 * await using peer = new JsonRpcPeer(messageTransport(realm.port));
 * console.log(await peer.call('work', { size: 10 }));
 * ```
 */
export function messageTransport(
  endpoint: MessageEndpoint,
  opts: MessageTransportOptions = {},
): DisposableTransport {
  // Inbound events cannot be paused, so arrivals are buffered until read.
  const ch = new UnboundedChannel<string>();
  let closed = false;
  let opened: Promise<void> | null = null;
  let stopOpenWait: (() => void) | null = null;
  const onMessage = (event: { data?: unknown }): void => {
    if (closed) return;
    let text: string | null;
    try {
      text = messageText(event.data);
    } catch {
      return;
    }
    if (text !== null) void ch.writer.write(text).catch(() => {});
  };
  const onAbort = (): void => closeTransport();
  // Stop listening and end receive(); idempotent. Runs for remote closure
  // (`close` event), an aborted signal, and local close().
  const finish = (): void => {
    if (closed) return;
    closed = true;
    endpoint.removeEventListener('message', onMessage);
    endpoint.removeEventListener('close', finish);
    opts.signal?.removeEventListener('abort', onAbort);
    stopOpenWait?.();
    endChannel(ch);
  };
  const closeTransport = (): void => {
    if (closed) return;
    finish();
    if (opts.closeEndpoint !== false) endpoint.close?.();
  };
  endpoint.addEventListener('message', onMessage);
  endpoint.addEventListener('close', finish);
  endpoint.start?.();
  if (endpoint.readyState === 0) {
    opened = new Promise<void>((resolve, reject) => {
      const onOpen = (): void => {
        stopOpenWait = null;
        endpoint.removeEventListener('open', onOpen);
        resolve();
      };
      stopOpenWait = (): void => {
        stopOpenWait = null;
        endpoint.removeEventListener('open', onOpen);
        reject(new JsonRpcError('Connection closed', INTERNAL_ERROR));
      };
      endpoint.addEventListener('open', onOpen);
    });
    void opened.catch(() => {});
  }
  if (opts.signal?.aborted) closeTransport();
  else opts.signal?.addEventListener('abort', onAbort, { once: true });
  const post = (message: string): void => {
    if (endpoint.postMessage) endpoint.postMessage(message);
    else if (endpoint.send) endpoint.send(message);
    else throw new TypeError('message endpoint has neither postMessage() nor send()');
  };
  return disposable({
    async send(message: string): Promise<void> {
      if (closed) throw new JsonRpcError('Connection closed', INTERNAL_ERROR);
      if (opened) await opened;
      if (closed) throw new JsonRpcError('Connection closed', INTERNAL_ERROR);
      post(message);
    },
    receive(): AsyncIterable<string> {
      return ch.reader;
    },
    close(): void {
      closeTransport();
    },
  });
}

// ---------------------------------------------------------------------------
// memoryTransportPair — in-process loopback
// ---------------------------------------------------------------------------
/**
 * Create two connected in-process transports.
 *
 * A message sent on one side is received by the other, in order. Closing
 * either side ends both receive iterators and makes later sends reject. Use
 * it to run a client and server in one Realm — tests, embedded servers, or a
 * local adapter in front of a remote service.
 *
 * ```ts no_run
 * import { JsonRpcPeer, JsonRpcServer, JsonRpcService } from 'fino:jsonrpc';
 * import { memoryTransportPair } from 'fino:jsonrpc/transport';
 *
 * const service = new JsonRpcService();
 * service.method('ping').handle(() => 'pong');
 * const [clientSide, serverSide] = memoryTransportPair();
 * void new JsonRpcServer(service).serve(serverSide);
 * await using peer = new JsonRpcPeer(clientSide);
 * console.log(await peer.call('ping'));
 * ```
 */
export function memoryTransportPair(): [DisposableTransport, DisposableTransport] {
  const aToB = new UnboundedChannel<string>();
  const bToA = new UnboundedChannel<string>();
  let closed = false;
  const closeBoth = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    endChannel(aToB);
    endChannel(bToA);
  };
  const side = (out: UnboundedChannel<string>, inbound: UnboundedChannel<string>) =>
    disposable({
      async send(message: string): Promise<void> {
        if (closed) throw new JsonRpcError('Connection closed', INTERNAL_ERROR);
        await out.writer.write(message);
      },
      receive: (): AsyncIterable<string> => inbound.reader,
      close: closeBoth,
    });
  return [side(aToB, bToA), side(bToA, aToB)];
}

// ---------------------------------------------------------------------------
// httpSseServerTransport — server-side Streamable HTTP + SSE carrier
// ---------------------------------------------------------------------------

/**
 * Request metadata attached to `RequestContext.context` when
 * `httpSseServerTransport()` dispatches to a `JsonRpcService`.
 *
 * ```ts no_run
 * import { JsonRpcService } from 'fino:jsonrpc';
 * import type { HttpSseSessionContext } from 'fino:jsonrpc/transport';
 *
 * const service = new JsonRpcService().method('whoami').handle((_params, ctx) => {
 *   const { sessionId } = ctx.context as HttpSseSessionContext;
 *   return { sessionId };
 * });
 * ```
 */
export interface HttpSseSessionContext {
  /** Active HTTP session id, absent during the initial session-creating request. */
  sessionId?: string;
  /** Underlying HTTP request that carried this JSON-RPC message. */
  request: Request;
}

/**
 * Custom per-message dispatcher accepted by `httpSseServerTransport()`.
 *
 * Receives one serialized JSON-RPC request or notification string together
 * with the request abort signal, optional session abort signal, session id,
 * and raw `Request`, and returns the serialized JSON-RPC response string or
 * `null` for notifications.
 */
export type HttpSseServerDispatcher = (
  raw: string,
  ctx: {
    signal: AbortSignal;
    connectionSignal?: AbortSignal;
    sessionId?: string;
    request: Request;
  },
) => Promise<string | null> | string | null;

/**
 * Options for `httpSseServerTransport()`.
 *
 * Pass either `service` (a `JsonRpcService`) or a custom `dispatch` function.
 * Protocol adapters such as `MCPServer` configure `sessionHeader` (for example
 * `'mcp-session-id'`) and `initMethod` (default `'initialize'`) without
 * embedding protocol semantics in this transport.
 *
 * ```ts no_run
 * import { JsonRpcService } from 'fino:jsonrpc';
 * import { httpSseServerTransport } from 'fino:jsonrpc/transport';
 *
 * const service = new JsonRpcService()
 *   .method('initialize')
 *   .handle(() => ({ ok: true }));
 * const transport = httpSseServerTransport({
 *   service,
 *   sessionHeader: 'x-rpc-session-id',
 *   replayBufferSize: 64,
 * });
 * ```
 */
export interface HttpSseServerTransportOptions {
  /**
   * `JsonRpcService` invoked for each decoded JSON-RPC message. Handlers
   * receive `{ sessionId, request }` as `ctx.context` and a session-lifetime
   * `AbortSignal` as `ctx.connectionSignal`.
   */
  service?: JsonRpcService;
  /**
   * Custom per-message dispatcher used instead of `service`.
   */
  dispatch?: HttpSseServerDispatcher;
  /**
   * HTTP header name carrying the session id on responses and subsequent
   * requests. Case-insensitive; defaults to `'x-jsonrpc-session-id'`.
   */
  sessionHeader?: string;
  /**
   * JSON-RPC method name whose single (non-batched) request creates a new
   * session. Defaults to `'initialize'`. Batching a request for this method
   * returns HTTP `400` with a JSON-RPC `INVALID_REQUEST` error.
   */
  initMethod?: string;
  /**
   * Allowed `Origin` policy for incoming HTTP requests.
   *
   * By default, requests without an `Origin` header are allowed and requests
   * with an `Origin` header must match the request URL's origin. Pass an
   * allow-list or predicate when mounting behind a trusted cross-origin
   * gateway. Rejected requests receive HTTP `403`.
   */
  allowedOrigins?: string[] | ((origin: string, request: Request) => boolean | Promise<boolean>);
  /**
   * Host header allow-list or predicate to defend against DNS rebinding.
   *
   * Entries may be hostnames (`'127.0.0.1'`, `'localhost'`, `'[::1]'`) or
   * explicit `host:port` pairs. Rejected requests receive HTTP `403`.
   */
  allowedHosts?: string[] | ((host: string, request: Request) => boolean | Promise<boolean>);
  /**
   * Maximum POST request body size in bytes. Defaults to `4 MiB` (`4_194_304`).
   * Requests exceeding this limit receive HTTP `413`.
   */
  maxBodyBytes?: number;
  /**
   * Maximum number of concurrent active sessions. Defaults to `1024`.
   * When full, the least-recently-active session is evicted before creating a new one.
   */
  maxSessions?: number;
  /**
   * Idle timeout in milliseconds before inactive sessions become eligible for
   * eviction on new session creation. Defaults to `1_800_000` (30 minutes);
   * pass `0` to disable time-based idle eviction.
   */
  sessionIdleTimeoutMs?: number;
  /**
   * Maximum number of server-pushed SSE events retained per session for
   * `Last-Event-ID` replay on reconnect. Defaults to `32`; pass `0` to
   * disable replay buffering.
   */
  replayBufferSize?: number;
  /**
   * SSE `event:` type emitted for server-pushed JSON-RPC messages. Defaults
   * to `'message'`.
   */
  eventName?: string;
  /**
   * Session id generator called when a new session is issued. Defaults to
   * `crypto.randomUUID()`.
   */
  generateSessionId?: () => string;
  /** Called immediately after a new session is created. */
  onSessionOpen?: (sessionId: string) => void;
  /** Called when a session is terminated via `DELETE`, `closeSession()`, or `close()`. */
  onSessionClose?: (sessionId: string) => void;
}

/**
 * Server-side Streamable HTTP + SSE JSON-RPC transport returned by
 * `httpSseServerTransport()`.
 *
 * Mount `handle` on `GET`, `POST`, and `DELETE` for a single endpoint path
 * (for example with `fino:net/http/app` or `listenHttp()`), and push
 * server-initiated notifications or requests to connected sessions with
 * `send()` or `broadcast()`. Call `close()` (or hold with `await using`) to
 * terminate every open session and SSE stream cleanly.
 *
 * ```ts no_run
 * import { JsonRpcService, listenHttp } from 'fino:jsonrpc';
 * import { httpSseServerTransport } from 'fino:jsonrpc/transport';
 *
 * const service = new JsonRpcService()
 *   .method('initialize')
 *   .handle(() => ({ ready: true }))
 *   .method('ping')
 *   .handle(() => 'pong');
 *
 * await using serverTransport = httpSseServerTransport({ service });
 * await using listener = listenHttp(serverTransport.handle, { port: 0, path: '/rpc' });
 * await listener.ready;
 * ```
 */
export interface HttpSseServerTransport {
  /** Handle one `POST`, `GET`, or `DELETE` HTTP request for the endpoint. */
  handle(request: Request): Promise<Response>;
  /**
   * Push one serialized JSON-RPC message to all open SSE streams for
   * `sessionId` and append it to that session's `Last-Event-ID` replay buffer.
   *
   * Returns `true` if the session is active, or `false` if it does not exist
   * or has already been closed.
   */
  send(sessionId: string, message: string): Promise<boolean>;
  /**
   * Push one serialized JSON-RPC message to every active session, or to the
   * subset for which `filter(sessionId)` returns `true`.
   */
  broadcast(message: string, filter?: (sessionId: string) => boolean): Promise<void>;
  /** Snapshot of active session ids in creation order. */
  sessions(): string[];
  /** Whether `sessionId` refers to an active session. */
  hasSession(sessionId: string): boolean;
  /**
   * Terminate one session, closing all of its open SSE streams.
   * Returns `true` if the session existed and was closed.
   */
  closeSession(sessionId: string): Promise<boolean>;
  /** Terminate all active sessions and close every open SSE stream. Idempotent. */
  close(): Promise<void>;
  /** Dispose asynchronously; equivalent to `close()`. */
  [Symbol.asyncDispose](): Promise<void>;
}

interface ServerSseEvent {
  id: string;
  data: string;
}

interface ServerHttpSession {
  id: string;
  controller: AbortController;
  outboxes: Set<Channel<ServerSseEvent>>;
  replay: ServerSseEvent[];
  closed: boolean;
  eventSeq: number;
  lastActiveAt: number;
}

const DEFAULT_SERVER_SESSION_HEADER = 'x-jsonrpc-session-id';
const DEFAULT_INIT_METHOD = 'initialize';
const DEFAULT_REPLAY_BUFFER_SIZE = 32;
const DEFAULT_MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_SESSIONS = 1024;
const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 30 * 60_000;

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isJsonRpcRequest(value: unknown): boolean {
  return isJsonRecord(value) && typeof value.method === 'string' && 'id' in value;
}

function isJsonRpcNotification(value: unknown): boolean {
  return isJsonRecord(value) && typeof value.method === 'string' && !('id' in value);
}

function formatJsonRpcError(code: number, message: string, id: unknown = null): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    error: { code, message },
    id,
  });
}

function defaultSessionId(): string {
  const cryptoLike = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoLike?.randomUUID) return cryptoLike.randomUUID();
  return `rpc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function requestOrigin(request: Request): string | null {
  const visible = request.headers.get('origin');
  if (visible) return visible;
  const unsafe = request as Request & {
    _getUnsafeHeader?: (name: string) => string | null;
  };
  return unsafe._getUnsafeHeader?.('origin') ?? null;
}

function sameOrigin(request: Request, origin: string): boolean {
  try {
    return origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

function requestHost(request: Request): string | null {
  const unsafe = request as Request & {
    _getUnsafeHeader?: (name: string) => string | null;
  };
  const header = request.headers.get('host') ?? unsafe._getUnsafeHeader?.('host') ?? null;
  if (header !== null) return header.trim().toLowerCase();
  try {
    return new URL(request.url).host.toLowerCase();
  } catch {
    return null;
  }
}

function stripPortFromHost(host: string): string {
  if (host.startsWith('[')) {
    const close = host.indexOf(']');
    return close >= 0 ? host.slice(0, close + 1) : host;
  }
  const colon = host.indexOf(':');
  return colon >= 0 ? host.slice(0, colon) : host;
}

async function readBoundedText(request: Request, maxBytes: number): Promise<string | null> {
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const len = Number(declared);
    if (Number.isFinite(len) && len > maxBytes) return null;
  }
  const body = request.body;
  if (body === null) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const raw of body as AsyncIterable<Uint8Array | ArrayBuffer>) {
    const u8 = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    total += u8.byteLength;
    if (total > maxBytes) return null;
    chunks.push(u8);
  }
  if (chunks.length === 0) return '';
  if (chunks.length === 1) return decodeUtf8(chunks[0]!);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return decodeUtf8(out);
}

/**
 * Create a server-side Streamable HTTP + SSE JSON-RPC transport.
 *
 * This is the server-side counterpart to `httpTransport()`:
 *
 * - `POST` accepts a single JSON-RPC message or a JSON array batch. A single
 *   request matching `initMethod` (default `'initialize'`) issues a new
 *   session id in the configured `sessionHeader` response header; batching
 *   that method returns HTTP `400` with JSON-RPC `INVALID_REQUEST`. All other
 *   `POST` requests must echo an active session id (`400` when missing, `404`
 *   when unknown or terminated). Notification-only requests and batches return
 *   `202`; request batches execute in order and return a JSON array response.
 * - `GET` (with `Accept: text/event-stream` and an active session id) opens a
 *   server-sent event stream for server-pushed messages, fans out every
 *   `send()` / `broadcast()` to all open streams on that session, replays
 *   missed events from the per-session ring buffer when `Last-Event-ID` is
 *   supplied, and cleans up streams on client disconnect or session teardown.
 * - `DELETE` terminates the named session, closes its open SSE streams, and
 *   responds `202`.
 * - Every request is checked against `allowedOrigins` (same-origin by default
 *   when an `Origin` header is present; `403` when rejected). Other HTTP
 *   methods receive `405`.
 *
 * Throws `TypeError` when neither `service` nor `dispatch` is provided, and
 * `RangeError` when `replayBufferSize` is negative or not a safe integer.
 *
 * ```ts no_run
 * import { JsonRpcService, listenHttp } from 'fino:jsonrpc';
 * import { httpSseServerTransport, httpTransport } from 'fino:jsonrpc/transport';
 *
 * const service = new JsonRpcService()
 *   .method('initialize')
 *   .handle(() => ({ ok: true }))
 *   .method('echo')
 *   .handle((params) => params);
 *
 * await using serverTransport = httpSseServerTransport({ service });
 * await using listener = listenHttp(serverTransport.handle, { port: 0, path: '/rpc' });
 * await listener.ready;
 * ```
 */
export function httpSseServerTransport(
  opts: HttpSseServerTransportOptions,
): HttpSseServerTransport {
  if (!opts.service && !opts.dispatch) {
    throw new TypeError('httpSseServerTransport requires either service or dispatch');
  }
  const replayBufferSize = opts.replayBufferSize ?? DEFAULT_REPLAY_BUFFER_SIZE;
  if (!Number.isSafeInteger(replayBufferSize) || replayBufferSize < 0) {
    throw new RangeError('replayBufferSize must be a non-negative safe integer');
  }
  const maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0) {
    throw new RangeError('maxBodyBytes must be a non-negative safe integer');
  }
  const maxSessions = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
  if (!Number.isSafeInteger(maxSessions) || maxSessions < 1) {
    throw new RangeError('maxSessions must be a positive safe integer');
  }
  const sessionIdleTimeoutMs = opts.sessionIdleTimeoutMs ?? DEFAULT_SESSION_IDLE_TIMEOUT_MS;
  if (!Number.isSafeInteger(sessionIdleTimeoutMs) || sessionIdleTimeoutMs < 0) {
    throw new RangeError('sessionIdleTimeoutMs must be a non-negative safe integer');
  }
  const allowedHostsLower = Array.isArray(opts.allowedHosts)
    ? opts.allowedHosts.map((h) => h.trim().toLowerCase())
    : null;
  const sessionHeaderDisplay = opts.sessionHeader ?? DEFAULT_SERVER_SESSION_HEADER;
  const sessionHeader = sessionHeaderDisplay.toLowerCase();
  const initMethod = opts.initMethod ?? DEFAULT_INIT_METHOD;
  const eventName = opts.eventName ?? 'message';
  const generateId = opts.generateSessionId ?? defaultSessionId;
  const sessions = new Map<string, ServerHttpSession>();

  const isInitRequest = (value: unknown): boolean =>
    isJsonRecord(value) && value.method === initMethod && 'id' in value;

  const hostAllowed = async (request: Request): Promise<boolean> => {
    const host = requestHost(request);
    if (host === null || host === '') return false;
    if (allowedHostsLower !== null) {
      const hostname = stripPortFromHost(host);
      return allowedHostsLower.some((allowed) => allowed === host || allowed === hostname);
    }
    if (typeof opts.allowedHosts === 'function') return opts.allowedHosts(host, request);
    return true;
  };

  const originAllowed = async (request: Request): Promise<boolean> => {
    if (!(await hostAllowed(request))) return false;
    const origin = requestOrigin(request);
    if (!origin) return true;
    if (Array.isArray(opts.allowedOrigins)) return opts.allowedOrigins.includes(origin);
    if (typeof opts.allowedOrigins === 'function') return opts.allowedOrigins(origin, request);
    return sameOrigin(request, origin);
  };

  const dispatchMessage = async (
    message: unknown,
    request: Request,
    session?: ServerHttpSession,
  ): Promise<string | null> => {
    const raw = JSON.stringify(message);
    if (opts.dispatch) {
      return await opts.dispatch(raw, {
        signal: request.signal,
        ...(session ? { connectionSignal: session.controller.signal, sessionId: session.id } : {}),
        request,
      });
    }
    const context: HttpSseSessionContext = {
      ...(session ? { sessionId: session.id } : {}),
      request,
    };
    return await opts.service!.handle(raw, {
      signal: request.signal,
      ...(session ? { connectionSignal: session.controller.signal } : {}),
      context,
    });
  };

  const formatSsePayload = (event: ServerSseEvent): Uint8Array =>
    encodeUtf8(formatSseEvent({ id: event.id, event: eventName, data: event.data }));

  const evictIdleSessions = (now: number): void => {
    if (sessionIdleTimeoutMs <= 0) return;
    for (const session of [...sessions.values()]) {
      if (session.outboxes.size === 0 && now - session.lastActiveAt >= sessionIdleTimeoutMs) {
        void closeSessionRecord(session);
      }
    }
  };

  const createSession = (): ServerHttpSession => {
    const now = Date.now();
    evictIdleSessions(now);
    while (sessions.size >= maxSessions) {
      let victim: ServerHttpSession | undefined;
      for (const candidate of sessions.values()) {
        if (victim === undefined) {
          victim = candidate;
          continue;
        }
        const victimHasStreams = victim.outboxes.size > 0;
        const candidateHasStreams = candidate.outboxes.size > 0;
        if (victimHasStreams && !candidateHasStreams) {
          victim = candidate;
        } else if (
          victimHasStreams === candidateHasStreams &&
          candidate.lastActiveAt < victim.lastActiveAt
        ) {
          victim = candidate;
        }
      }
      if (victim === undefined) break;
      void closeSessionRecord(victim);
    }
    const id = generateId();
    const record: ServerHttpSession = {
      id,
      controller: new AbortController(),
      outboxes: new Set(),
      replay: [],
      closed: false,
      eventSeq: 0,
      lastActiveAt: now,
    };
    sessions.set(id, record);
    opts.onSessionOpen?.(id);
    return record;
  };

  const closeSessionRecord = async (session: ServerHttpSession): Promise<void> => {
    if (session.closed) return;
    session.closed = true;
    sessions.delete(session.id);
    session.controller.abort(new Error('HTTP SSE session closed'));
    const open = [...session.outboxes];
    session.outboxes.clear();
    await Promise.all(open.map((outbox) => outbox.writer.close().catch(() => {})));
    opts.onSessionClose?.(session.id);
  };

  const handleGet = async (request: Request): Promise<Response> => {
    const id = request.headers.get(sessionHeader);
    if (!id) return new Response(`Missing ${sessionHeaderDisplay}`, { status: 400 });
    const session = sessions.get(id);
    if (!session || session.closed) return new Response('Unknown session', { status: 404 });
    session.lastActiveAt = Date.now();
    const accept = request.headers.get('accept') ?? '';
    if (!accept.includes('text/event-stream')) {
      return new Response('Not acceptable', { status: 406 });
    }
    const lastId = request.headers.get('last-event-id');
    const outbox = new Channel<ServerSseEvent>();
    session.outboxes.add(outbox);
    let cleaned = false;
    let stopAbort = () => {};
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      stopAbort();
      session.outboxes.delete(outbox);
      if (!outbox.writer.closed) void outbox.writer.close().catch(() => {});
    };
    stopAbort = onAbort(request.signal, cleanup);
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        void (async () => {
          try {
            const replay = lastId
              ? session.replay.slice(session.replay.findIndex((event) => event.id === lastId) + 1)
              : [];
            for (const event of replay) {
              if (cleaned) break;
              controller.enqueue(formatSsePayload(event));
            }
            for await (const event of outbox.reader) {
              if (cleaned) break;
              controller.enqueue(formatSsePayload(event));
            }
            if (!cleaned) controller.close();
          } catch (err) {
            if (!cleaned) controller.error(err);
          } finally {
            cleanup();
          }
        })();
      },
      cancel: () => {
        cleanup();
      },
    });
    return new Response(stream, {
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      },
    });
  };

  const handlePost = async (request: Request): Promise<Response> => {
    const rawBody = await readBoundedText(request, maxBodyBytes);
    if (rawBody === null) {
      return new Response('Payload Too Large', { status: 413 });
    }
    let message: unknown;
    try {
      message = JSON.parse(rawBody);
    } catch {
      return new Response(formatJsonRpcError(PARSE_ERROR, 'Parse error'), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (Array.isArray(message) && message.some(isInitRequest)) {
      return new Response(formatJsonRpcError(INVALID_REQUEST, `${initMethod} cannot be batched`), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    const initializing = isInitRequest(message);
    let session: ServerHttpSession | undefined;
    if (!initializing) {
      const id = request.headers.get(sessionHeader);
      if (!id) return new Response(`Missing ${sessionHeaderDisplay}`, { status: 400 });
      session = sessions.get(id);
      if (!session || session.closed) return new Response('Unknown session', { status: 404 });
      session.lastActiveAt = Date.now();
    }
    if (Array.isArray(message)) {
      if (!message.some(isJsonRpcRequest)) {
        await Promise.all(
          message
            .filter(isJsonRpcNotification)
            .map((item) => dispatchMessage(item, request, session)),
        );
        return new Response(null, { status: 202 });
      }
      const responses: string[] = [];
      for (const item of message) {
        const response = await dispatchMessage(item, request, session);
        if (response !== null) responses.push(response);
      }
      return new Response(`[${responses.join(',')}]`, {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (!isJsonRpcRequest(message)) {
      if (isJsonRpcNotification(message)) await dispatchMessage(message, request, session);
      return new Response(null, { status: 202 });
    }
    const response = await dispatchMessage(message, request, session);
    if (response === null) return new Response(null, { status: 202 });
    const headers = new Headers({ 'content-type': 'application/json' });
    if (initializing) {
      const created = createSession();
      headers.set(sessionHeader, created.id);
    }
    return new Response(response, { headers });
  };

  const handleDelete = async (request: Request): Promise<Response> => {
    const id = request.headers.get(sessionHeader);
    if (!id) return new Response(`Missing ${sessionHeaderDisplay}`, { status: 400 });
    const session = sessions.get(id);
    if (!session || session.closed) return new Response('Unknown session', { status: 404 });
    session.lastActiveAt = Date.now();
    await closeSessionRecord(session);
    return new Response(null, { status: 202 });
  };

  const handle = async (request: Request): Promise<Response> => {
    if (!(await originAllowed(request))) return new Response('Forbidden', { status: 403 });
    if (request.method === 'POST') return handlePost(request);
    if (request.method === 'GET') return handleGet(request);
    if (request.method === 'DELETE') return handleDelete(request);
    return new Response('Method not allowed', { status: 405 });
  };

  const send = async (sessionId: string, message: string): Promise<boolean> => {
    const session = sessions.get(sessionId);
    if (!session || session.closed) return false;
    const event: ServerSseEvent = {
      id: `${session.id}-${++session.eventSeq}`,
      data: message,
    };
    if (replayBufferSize > 0) {
      session.replay.push(event);
      if (session.replay.length > replayBufferSize) session.replay.shift();
    }
    // Fan out to every active GET SSE stream attached to this session.
    const targets = [...session.outboxes];
    await Promise.all(targets.map((outbox) => outbox.writer.write(event).catch(() => {})));
    return true;
  };

  const broadcast = async (
    message: string,
    filter?: (sessionId: string) => boolean,
  ): Promise<void> => {
    const ids = [...sessions.keys()].filter((id) => !filter || filter(id));
    await Promise.all(ids.map((id) => send(id, message)));
  };

  const closeSession = async (sessionId: string): Promise<boolean> => {
    const session = sessions.get(sessionId);
    if (!session || session.closed) return false;
    await closeSessionRecord(session);
    return true;
  };

  const close = async (): Promise<void> => {
    const active = [...sessions.values()];
    await Promise.all(active.map((session) => closeSessionRecord(session)));
  };

  return {
    handle,
    send,
    broadcast,
    sessions: () => [...sessions.keys()],
    hasSession: (sessionId: string) => {
      const session = sessions.get(sessionId);
      return session !== undefined && !session.closed;
    },
    closeSession,
    close,
    async [Symbol.asyncDispose](): Promise<void> {
      await close();
    },
  };
}
