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
import { INTERNAL_ERROR, JsonRpcError } from 'fino:jsonrpc';
import type { Transport } from 'fino:jsonrpc';
import { Process } from 'fino:process';
import { HttpClient } from 'fino:net/http/client';
import { parseEventStream } from 'fino:net/http/eventstream';
import { Channel, UnboundedChannel } from 'internal:stream';
import type { Writer } from 'internal:stream';
import { readLines } from 'internal:stream/text';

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
  let pending: Promise<unknown> = Promise.resolve();
  return (work) => {
    const next = pending.then(work);
    pending = next.catch(() => {});
    return next;
  };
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
  const client = new HttpClient({ baseUrl: opts.url });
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
  const httpClient = opts.request ? null : new HttpClient();
  const request: SseHttpRequest = opts.request ?? ((url, init) => httpClient!.request(url, init));
  let endpointResolve!: (endpoint: string) => void;
  let endpointReject!: (error: unknown) => void;
  let endpointSettled = false;
  let closed = false;
  let body: (AsyncIterable<Uint8Array> & { close?(): Promise<void> | void }) | null = null;
  const endpoint = new Promise<string>((resolve, reject) => {
    endpointResolve = resolve;
    endpointReject = reject;
  });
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
            endpointSettled = true;
            endpointResolve(new URL(event.data, opts.url).toString());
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
      const messageUrl = await endpoint;
      const response = await request(messageUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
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
