/**
 * fino:ai/mcp — Model Context Protocol client and server adapters for agents.
 *
 * Useful references:
 *
 * - Model Context Protocol: https://modelcontextprotocol.io/
 * - Lifecycle: https://modelcontextprotocol.io/specification/2025-06-18/basic/lifecycle
 * - Streamable HTTP transport: https://modelcontextprotocol.io/specification/2025-06-18/basic/transports
 * - Tools: https://modelcontextprotocol.io/specification/2025-06-18/server/tools
 * - Resources: https://modelcontextprotocol.io/specification/2025-06-18/server/resources
 * - Prompts: https://modelcontextprotocol.io/specification/2025-06-18/server/prompts
 *
 * `MCPClient` connects to an MCP server, performs the initialize handshake,
 * lists remote tools and resources, and converts remote MCP tools into Fino
 * `Tool` instances that can be passed directly to an `Agent`. `MCPServer`
 * exposes local Fino tools and resources to MCP-compatible clients over stdio,
 * custom transports, or a Streamable HTTP endpoint.
 *
 * ## Protocol model
 *
 * Transports are intentionally small: a transport only sends JSON-RPC strings,
 * receives JSON-RPC strings, and closes. MCP shares the generic carriers in
 * `fino:jsonrpc/transport` (stdio and stream framing, legacy HTTP+SSE,
 * MessagePort/Realm/WebSocket messages, in-memory pairs) and re-exports them
 * here; only `httpTransport()` is MCP-specific, binding the generic HTTP
 * transport to the Streamable HTTP session and version headers. Applications
 * can provide custom transports for nonstandard deployment environments.
 *
 * Request params are validated with `fino:validate` schemas through
 * `JsonRpcService`, so malformed params fail with `INVALID_PARAMS` (-32602)
 * and a method-specific message before any handler runs.
 *
 * The server API is endpoint-first. Mount `server.httpHandler()` in an
 * application router when you need auth, CORS, logging, sessions, or other
 * middleware around the MCP endpoint. `listen()` is only a convenience wrapper
 * for local tools and tests; it should not replace the application router in a
 * composed service.
 *
 * ## Current protocol coverage
 *
 * The implementation covers MCP 2025-06-18 initialization, tools, resources,
 * resource templates, prompts, stdio-style transports, Streamable HTTP POST and
 * GET SSE, client-side roots, sampling, elicitation handlers, cursor-aware
 * list methods, list-change notifications, and resource subscriptions. OAuth
 * and authorization policy stay with application middleware around the mounted
 * endpoint.
 *
 * ```ts no_run
 * import { App } from 'fino:net/http/app';
 * import { mcpServer, mountMcp } from 'fino:ai/mcp';
 * import { tool } from 'fino:ai/tool';
 * import { v } from 'fino:validate';
 *
 * const server = mcpServer({
 *   name: 'support-tools',
 *   tools: [tool({
 *     name: 'lookup_ticket',
 *     description: 'Look up a support ticket by id.',
 *     parameters: v.object({ id: v.string().describe('Support ticket id') }),
 *     execute: async ({ id }: { id: string }) => `ticket:${id}`,
 *   })],
 * });
 *
 * const app = new App();
 * mountMcp(app, '/mcp', server);
 * ```
 */
import {
  JsonRpcPeer,
  JsonRpcError,
  JsonRpcService,
  INTERNAL_ERROR,
  INVALID_PARAMS,
  INVALID_REQUEST,
  PARSE_ERROR,
  listenHttp,
} from 'fino:jsonrpc';
import type { ListenOptions, ServerHandle, Transport } from 'fino:jsonrpc';
import { httpTransport as jsonRpcHttpTransport } from 'fino:jsonrpc/transport';
import type { DisposableTransport } from 'fino:jsonrpc/transport';
import type { ContentPart, ModelMessage } from 'fino:ai/model';
import { Tool } from 'fino:ai/tool';
import type { ToolRunContext } from 'fino:ai/tool';
import type { Task } from 'fino:task';
import { v } from 'fino:validate';
import { Channel } from 'internal:stream';
import { encodeUtf8 } from 'internal:encoding';
import { formatSseEvent } from 'fino:net/http/eventstream';
import { lazy } from 'fino:signals';
import type { ReadonlySignal } from 'fino:signals';
const MCP_PROTOCOL_VERSION = '2025-06-18';
const CLIENT_INFO = {
  name: 'fino',
  version: '0.1.0',
};
/**
 * Re-export of the JSON-RPC `Transport` interface from `fino:jsonrpc`.
 *
 * An MCP transport only sends JSON-RPC strings, yields received strings, and
 * closes. `stdioTransport()`, `streamTransport()`, `httpTransport()`,
 * `sseTransport()`, `messageTransport()`, and `memoryTransportPair()` are
 * the bundled implementations (all but `httpTransport()` come from
 * `fino:jsonrpc/transport`); supply a custom object with the same three
 * members for embedded servers or nonstandard deployments.
 */
export type { Transport };
// ---------------------------------------------------------------------------
// Transports — generic carriers from fino:jsonrpc/transport
// ---------------------------------------------------------------------------
// MCP's stdio framing (newline-delimited JSON) and the legacy HTTP+SSE
// endpoint-event pattern are generic JSON-RPC carriers, so they live in
// `fino:jsonrpc/transport` and are re-exported here for compatibility. Only
// Streamable HTTP's MCP header names stay in this module.
export {
  memoryTransportPair,
  messageTransport,
  sseTransport,
  stdioTransport,
  streamTransport,
} from 'fino:jsonrpc/transport';
export type {
  DisposableTransport,
  MessageEndpoint,
  MessageTransportOptions,
  SseHttpRequest,
  SseHttpResponse,
  SseTransportOptions,
  StdioTransportOptions,
  StreamTransportOptions,
  TransportByteSink,
} from 'fino:jsonrpc/transport';
// ---------------------------------------------------------------------------
// httpTransport — MCP Streamable HTTP binding
// ---------------------------------------------------------------------------
/**
 * Options for connecting to an MCP server over Streamable HTTP.
 *
 * ```ts no_run
 * import { httpTransport } from 'fino:ai/mcp';
 *
 * const transport = httpTransport({
 *   url: 'https://tools.example.com/mcp',
 *   headers: { authorization: 'Bearer <token>' },
 *   sseChannel: true,
 * });
 * ```
 */
export interface HttpTransportOptions {
  /**
   * MCP endpoint URL; every JSON-RPC message is POSTed here.
   */
  url: string;
  /**
   * Extra headers sent on every request — typically authorization.
   */
  headers?: Record<string, string>;
  /**
   * Open a GET SSE channel to receive server-initiated messages.
   *
   * The channel opens only after the server issues an `Mcp-Session-Id`, and
   * resumes with `Last-Event-ID` when the stream drops.
   */
  sseChannel?: boolean;
}
/**
 * Create a Streamable HTTP transport for an MCP server.
 *
 * This binds the generic `httpTransport()` from `fino:jsonrpc/transport` to
 * MCP's header names: every request carries `MCP-Protocol-Version`, and the
 * `Mcp-Session-Id` a server issues is pinned on all later requests. With
 * `sseChannel`, a GET `text/event-stream` channel delivers server-initiated
 * messages. Servers may answer a POST with a JSON body or an SSE stream; both
 * are folded into the single `receive()` iterable.
 *
 * `send()` rejects with `JsonRpcError` when the endpoint responds with a
 * non-2xx status. `close()` ends `receive()` and releases the HTTP client.
 *
 * ```ts no_run
 * import { MCPClient, httpTransport } from 'fino:ai/mcp';
 *
 * const client = new MCPClient({
 *   transport: httpTransport({
 *     url: 'https://tools.example.com/mcp',
 *     headers: { authorization: 'Bearer <token>' },
 *     sseChannel: true,
 *   }),
 * });
 * await client.connect();
 * ```
 */
export function httpTransport(opts: HttpTransportOptions): DisposableTransport {
  return jsonRpcHttpTransport({
    url: opts.url,
    headers: { 'mcp-protocol-version': MCP_PROTOCOL_VERSION, ...opts.headers },
    sessionHeader: 'mcp-session-id',
    ...(opts.sseChannel ? { eventStream: true } : {}),
  });
}
// ---------------------------------------------------------------------------
// MCPClient
// ---------------------------------------------------------------------------
/**
 * Options for `MCPClient`.
 *
 * Only `transport` is required. Providing `roots`, `sampling`, or
 * `elicitation` also advertises the matching client capability during the
 * `initialize` handshake so the server knows it may call back; a server that
 * calls an unconfigured handler receives a JSON-RPC error. The `on*` callbacks
 * observe server notifications after the client has already scheduled a
 * refresh of its retained list signals.
 *
 * ```ts no_run
 * import { MCPClient, httpTransport } from 'fino:ai/mcp';
 *
 * const client = new MCPClient({
 *   transport: httpTransport({ url: 'https://tools.example.com/mcp' }),
 *   roots: [{ uri: 'file:///srv/project', name: 'project' }],
 *   elicitation: async ({ message }) => ({ action: 'decline' }),
 *   onToolsChanged: () => console.log('remote tool list changed'),
 * });
 * ```
 */
export interface MCPClientOptions {
  /**
   * Transport used to exchange JSON-RPC messages with the server.
   */
  transport: Transport;
  /**
   * Root URIs, or a provider for them, answered to server `roots/list` calls.
   */
  roots?: McpRoot[] | (() => McpRoot[] | Promise<McpRoot[]>);
  /**
   * Handler for server-initiated `sampling/createMessage` requests.
   */
  sampling?: (params: McpSamplingRequest) => McpSamplingResult | Promise<McpSamplingResult>;
  /**
   * Handler for server-initiated `elicitation/create` requests.
   */
  elicitation?: (
    params: McpElicitationRequest,
  ) => McpElicitationResult | Promise<McpElicitationResult>;
  /**
   * Called after the server signals that its tool list changed.
   */
  onToolsChanged?: () => void | Promise<void>;
  /**
   * Called after the server signals that its resource list changed.
   */
  onResourcesChanged?: () => void | Promise<void>;
  /**
   * Called after the server signals that its prompt list changed.
   */
  onPromptsChanged?: () => void | Promise<void>;
  /**
   * Called when a resource URI subscribed via `subscribeResource()` updates.
   */
  onResourceUpdated?: (uri: string) => void | Promise<void>;
}
interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}
interface McpCallResult {
  content: Array<{
    type: string;
    text?: string;
  }>;
  isError?: boolean;
}
/**
 * Content part used by MCP prompts, sampling, and tool/resource responses.
 *
 * `text` carries plain text, `image` carries base64-encoded data with a MIME
 * type, and `resource` embeds a full `McpResourceContent` object inline.
 */
export type McpContent =
  | {
      type: 'text';
      text: string;
    }
  | {
      type: 'image';
      data: string;
      mimeType: string;
    }
  | {
      type: 'resource';
      resource: McpResourceContent;
    };
/**
 * Resource descriptor returned by an MCP server.
 *
 * Descriptors identify what a server can serve; pass the `uri` to
 * `MCPClient.readResource()` to fetch the content itself.
 *
 * ```ts no_run
 * const resources = await client.listResources();
 * for (const res of resources) {
 *   console.log(res.uri, res.mimeType ?? 'unknown type');
 * }
 * ```
 */
export interface McpResource {
  /**
   * Unique URI identifying the resource.
   */
  uri: string;
  /**
   * Human-readable resource name.
   */
  name?: string;
  /**
   * Description of what the resource contains.
   */
  description?: string;
  /**
   * MIME type of the resource content.
   */
  mimeType?: string;
}
/**
 * Resource template descriptor returned by an MCP server.
 *
 * Templates describe parameterized URIs (RFC 6570) that clients expand
 * themselves before calling `readResource()`.
 *
 * ```ts no_run
 * const templates = await client.listResourceTemplates();
 * const uri = templates[0].uriTemplate.replace('{name}', 'report');
 * const contents = await client.readResource(uri);
 * ```
 */
export interface McpResourceTemplate {
  /**
   * RFC 6570 URI template, e.g. `file:///data/{name}.txt`.
   */
  uriTemplate: string;
  /**
   * Human-readable template name.
   */
  name?: string;
  /**
   * Description of the resources the template expands to.
   */
  description?: string;
  /**
   * MIME type shared by resources matching the template.
   */
  mimeType?: string;
}
/**
 * Resource content returned from `readResource()`.
 *
 * A content object carries either `text` (for textual resources) or `blob`
 * (base64-encoded binary), not both.
 *
 * ```ts no_run
 * const [content] = await client.readResource('file:///data/report.txt');
 * if (content.text !== undefined) console.log(content.text);
 * ```
 */
export interface McpResourceContent {
  /**
   * URI of the resource this content belongs to.
   */
  uri: string;
  /**
   * MIME type of the content.
   */
  mimeType?: string;
  /**
   * Textual content, when the resource is text.
   */
  text?: string;
  /**
   * Base64-encoded binary content, when the resource is binary.
   */
  blob?: string;
}
/**
 * Prompt argument descriptor returned by an MCP server.
 *
 * ```ts no_run
 * const [prompt] = await client.listPrompts();
 * const required = (prompt.arguments ?? []).filter((arg) => arg.required);
 * ```
 */
export interface McpPromptArgument {
  /**
   * Argument name, used as a key in the `getPrompt()` args object.
   */
  name: string;
  /**
   * Description of what the argument controls.
   */
  description?: string;
  /**
   * Whether the argument must be supplied to `getPrompt()`.
   */
  required?: boolean;
}
/**
 * Prompt descriptor returned by an MCP server.
 *
 * Descriptors come from `listPrompts()`; render one into messages with
 * `getPrompt()`.
 *
 * ```ts no_run
 * const prompts = await client.listPrompts();
 * const summarize = prompts.find((p) => p.name === 'summarize');
 * ```
 */
export interface McpPrompt {
  /**
   * Prompt name passed to `getPrompt()`.
   */
  name: string;
  /**
   * Description of what the prompt produces.
   */
  description?: string;
  /**
   * Arguments the prompt accepts.
   */
  arguments?: McpPromptArgument[];
}
/**
 * Prompt message returned by `getPrompt()`.
 *
 * ```ts no_run
 * const { messages } = await client.getPrompt('summarize', { text: '...' });
 * for (const msg of messages) {
 *   if (msg.content.type === 'text') console.log(msg.role, msg.content.text);
 * }
 * ```
 */
export interface McpPromptMessage {
  /**
   * Conversation role the message belongs to.
   */
  role: 'user' | 'assistant';
  /**
   * Message content part.
   */
  content: McpContent;
}
/**
 * Prompt content returned by `getPrompt()`.
 *
 * ```ts no_run
 * const result = await client.getPrompt('summarize', { text: 'long text' });
 * console.log(result.description, result.messages.length);
 * ```
 */
export interface McpPromptResult {
  /**
   * Description of the rendered prompt.
   */
  description?: string;
  /**
   * Rendered conversation messages, ready to feed to a model.
   */
  messages: McpPromptMessage[];
}
/**
 * Root URI exposed by an MCP client.
 *
 * Roots tell a server which locations the client considers in scope. They are
 * served to the peer when it calls `roots/list`.
 *
 * ```ts no_run
 * const client = new MCPClient({
 *   transport,
 *   roots: [{ uri: 'file:///srv/project', name: 'project' }],
 * });
 * ```
 */
export interface McpRoot {
  /**
   * Root URI, typically a `file://` URL.
   */
  uri: string;
  /**
   * Human-readable root name.
   */
  name?: string;
}
/**
 * Server-initiated sampling request delivered to an MCP client.
 *
 * Sampling lets a server borrow the client's model access: the server sends a
 * conversation and generation parameters, and the client's `sampling` handler
 * decides whether and how to run the completion.
 *
 * ```ts no_run
 * const client = new MCPClient({
 *   transport,
 *   sampling: async (req) => {
 *     const answer = await runModel(req.messages, { maxTokens: req.maxTokens });
 *     return { role: 'assistant', content: { type: 'text', text: answer } };
 *   },
 * });
 * ```
 */
export interface McpSamplingRequest {
  /**
   * Conversation to complete.
   */
  messages: McpPromptMessage[];
  /**
   * Maximum tokens the server wants generated.
   */
  maxTokens?: number;
  /**
   * System prompt requested by the server.
   */
  systemPrompt?: string;
  /**
   * How much MCP context to include, per the MCP sampling spec.
   */
  includeContext?: string;
  /**
   * Requested sampling temperature.
   */
  temperature?: number;
  /**
   * Sequences that should stop generation.
   */
  stopSequences?: string[];
  /**
   * Provider-specific metadata passed through unchanged.
   */
  metadata?: Record<string, unknown>;
  /**
   * Model selection hints from the server.
   */
  modelPreferences?: Record<string, unknown>;
}
/**
 * Sampling result returned by an MCP client.
 *
 * ```ts no_run
 * const result: McpSamplingResult = {
 *   role: 'assistant',
 *   content: { type: 'text', text: 'Paris is the capital of France.' },
 *   model: 'gpt-4o',
 *   stopReason: 'endTurn',
 * };
 * ```
 */
export interface McpSamplingResult {
  /**
   * Role of the generated message.
   */
  role: 'assistant' | 'user';
  /**
   * Generated content.
   */
  content: McpContent;
  /**
   * Name of the model that produced the completion.
   */
  model?: string;
  /**
   * Why generation stopped.
   */
  stopReason?: string;
}
/**
 * Server-initiated elicitation request delivered to an MCP client.
 *
 * Elicitation lets a server ask the user for structured input mid-operation.
 * The client's `elicitation` handler surfaces the message, collects a
 * response, and reports whether the user accepted, declined, or cancelled.
 *
 * ```ts no_run
 * const client = new MCPClient({
 *   transport,
 *   elicitation: async ({ message }) => {
 *     const email = await askUser(message);
 *     if (email === null) return { action: 'cancel' };
 *     return { action: 'accept', content: { email } };
 *   },
 * });
 * ```
 */
export interface McpElicitationRequest {
  /**
   * Human-readable request to show the user.
   */
  message: string;
  /**
   * JSON schema the accepted `content` should conform to.
   */
  requestedSchema?: Record<string, unknown>;
  /**
   * Provider-specific metadata passed through unchanged.
   */
  metadata?: Record<string, unknown>;
}
/**
 * Elicitation result returned by an MCP client.
 *
 * ```ts no_run
 * const accepted: McpElicitationResult = {
 *   action: 'accept',
 *   content: { email: 'user@example.com' },
 * };
 * ```
 */
export interface McpElicitationResult {
  /**
   * Whether the user accepted, declined, or cancelled the request.
   */
  action: 'accept' | 'decline' | 'cancel';
  /**
   * User-provided values when the action is `accept`.
   */
  content?: Record<string, unknown>;
}
/**
 * Cursor accepted by MCP list methods.
 *
 * Pass the `nextCursor` from a previous `McpListPage` to fetch the following
 * page; omit it to start from the beginning.
 *
 * ```ts no_run
 * let cursor: string | undefined;
 * do {
 *   const page = await client.listToolsPage(cursor ? { cursor } : {});
 *   use(page.items);
 *   cursor = page.nextCursor;
 * } while (cursor !== undefined);
 * ```
 */
export interface McpListParams {
  /**
   * Opaque cursor from a previous page's `nextCursor`.
   */
  cursor?: string;
}
/**
 * One page of an MCP list result.
 *
 * `nextCursor` is present only when more items are available; feed it back as
 * `McpListParams.cursor` to continue. Server option callbacks (`tools`,
 * `resources`, `prompts`, ...) may also return this shape to serve paginated
 * lists.
 *
 * ```ts no_run
 * const page = await client.listResourcesPage();
 * if (page.nextCursor !== undefined) {
 *   const more = await client.listResourcesPage({ cursor: page.nextCursor });
 * }
 * ```
 */
export interface McpListPage<T> {
  /**
   * Items in this page.
   */
  items: T[];
  /**
   * Cursor for the next page, absent on the final page.
   */
  nextCursor?: string;
}
/**
 * Context passed to MCP server resource readers and prompt renderers.
 *
 * ```ts no_run
 * const server = mcpServer({
 *   readResource: async (uri, ctx) => {
 *     const text = await loadDocument(uri, ctx.signal);
 *     return { uri, mimeType: 'text/plain', text };
 *   },
 * });
 * ```
 */
export interface MCPServerContext {
  /**
   * Abort signal for the current MCP request.
   */
  signal: AbortSignal;
  /**
   * Streamable HTTP session id when the request arrived over HTTP.
   *
   * Custom and stdio transports do not create HTTP sessions, so this is absent
   * for those calls.
   */
  sessionId?: string;
}
/**
 * Options for exposing local Fino capabilities as an MCP server.
 *
 * Every capability is optional; the server only advertises what is configured.
 * `tools`, `resources`, `resourceTemplates`, and `prompts` accept either a
 * static array or a callback receiving `McpListParams`, which allows
 * cursor-based pagination by returning an `McpListPage`.
 *
 * ```ts no_run
 * import { mcpServer } from 'fino:ai/mcp';
 * import { tool } from 'fino:ai/tool';
 * import { v } from 'fino:validate';
 *
 * const server = mcpServer({
 *   name: 'docs',
 *   instructions: 'Read-only access to project documentation.',
 *   tools: [tool({
 *     name: 'search_docs',
 *     description: 'Search documentation by keyword.',
 *     parameters: v.object({ query: v.string().describe('Search query') }),
 *     execute: async ({ query }: { query: string }) => searchDocs(query),
 *   })],
 *   resources: [{ uri: 'doc://readme', name: 'README', mimeType: 'text/markdown' }],
 *   readResource: (uri) => ({ uri, mimeType: 'text/markdown', text: loadDoc(uri) }),
 *   listChanged: { tools: true, resources: true },
 * });
 * ```
 */
export interface MCPServerOptions {
  /**
   * Implementation name returned from `initialize`.
   */
  name?: string;
  /**
   * Implementation version returned from `initialize`.
   */
  version?: string;
  /**
   * Optional human-readable guidance returned from `initialize`.
   */
  instructions?: string;
  /**
   * Local Fino tools exposed through MCP `tools/list` and `tools/call`.
   */
  tools?:
    | Task[]
    | ((params: McpListParams) => Task[] | McpListPage<Task> | Promise<Task[] | McpListPage<Task>>);
  /**
   * Static or lazy resource descriptors returned from `resources/list`.
   */
  resources?:
    | McpResource[]
    | ((
        params: McpListParams,
      ) =>
        | McpResource[]
        | McpListPage<McpResource>
        | Promise<McpResource[] | McpListPage<McpResource>>);
  /**
   * Static or lazy resource templates returned from `resources/templates/list`.
   */
  resourceTemplates?:
    | McpResourceTemplate[]
    | ((
        params: McpListParams,
      ) =>
        | McpResourceTemplate[]
        | McpListPage<McpResourceTemplate>
        | Promise<McpResourceTemplate[] | McpListPage<McpResourceTemplate>>);
  /**
   * Reader used by `resources/read`.
   *
   * Throw `JsonRpcError` for protocol failures, or return one or more content
   * objects for the requested URI.
   */
  readResource?: (
    uri: string,
    ctx: MCPServerContext,
  ) =>
    | McpResourceContent
    | McpResourceContent[]
    | Promise<McpResourceContent | McpResourceContent[]>;
  /**
   * Static or lazy prompt descriptors returned from `prompts/list`.
   */
  prompts?:
    | McpPrompt[]
    | ((
        params: McpListParams,
      ) => McpPrompt[] | McpListPage<McpPrompt> | Promise<McpPrompt[] | McpListPage<McpPrompt>>);
  /**
   * Prompt renderer used by `prompts/get`.
   */
  getPrompt?: (
    name: string,
    args: Record<string, unknown>,
    ctx: MCPServerContext,
  ) => McpPromptResult | Promise<McpPromptResult>;
  /**
   * Streamable HTTP `Origin` policy.
   *
   * By default requests with no `Origin` are allowed and requests with an
   * `Origin` must match the request URL origin. Pass an allow-list or predicate
   * when mounting behind a trusted cross-origin gateway.
   */
  allowedOrigins?: string[] | ((origin: string, request: Request) => boolean | Promise<boolean>);
  /**
   * Advertise and emit MCP list-changed notifications.
   */
  listChanged?: {
    tools?: boolean;
    resources?: boolean;
    prompts?: boolean;
  };
}
/**
 * Minimal route target accepted by `mountMcp()`.
 *
 * `App` and `Router` from `fino:net/http/app` both satisfy this shape, so MCP
 * endpoints can be mounted at the application root or inside a nested router
 * with its own middleware stack.
 *
 * ```ts no_run
 * import { App } from 'fino:net/http/app';
 * import { mcpServer, mountMcp } from 'fino:ai/mcp';
 *
 * const app = new App();
 * mountMcp(app, '/mcp', mcpServer({ name: 'tools' }));
 * ```
 */
export interface MCPRouteTarget {
  /**
   * Start a GET method branch for the MCP endpoint.
   */
  get(path: string): MCPRouteMethod;
  /**
   * Start a POST method branch for the MCP endpoint.
   */
  post(path: string): MCPRouteMethod;
  /**
   * Start a DELETE method branch for the MCP endpoint.
   */
  delete(path: string): MCPRouteMethod;
}
/**
 * Method branch returned by an `MCPRouteTarget` verb; `handle()` registers.
 *
 * This mirrors the fluent `app.get(path).handle(fn)` route-registration shape
 * of `fino:net/http/app`, so `mountMcp()` can register the same handler for
 * each HTTP method without depending on the full router API.
 *
 * ```ts no_run
 * const handler = server.httpHandler();
 * app.post('/mcp').handle((ctx) => handler(ctx.request));
 * ```
 */
export interface MCPRouteMethod {
  /**
   * Register the MCP endpoint handler for this method.
   */
  handle(handler: (ctx: { request: Request }) => Response | Promise<Response>): unknown;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isInitializeRequest(value: unknown): boolean {
  return isRecord(value) && value.method === 'initialize' && 'id' in value;
}
function isRequest(value: unknown): boolean {
  return isRecord(value) && typeof value.method === 'string' && 'id' in value;
}
function isNotification(value: unknown): boolean {
  return isRecord(value) && typeof value.method === 'string' && !('id' in value);
}
function jsonRpcError(code: number, message: string, id: unknown = null): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    error: {
      code,
      message,
    },
    id,
  });
}
function randomSessionId(): string {
  const cryptoLike = (
    globalThis as {
      crypto?: {
        randomUUID?: () => string;
      };
    }
  ).crypto;
  if (cryptoLike?.randomUUID) return cryptoLike.randomUUID();
  return `mcp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
function sameOrigin(request: Request, origin: string): boolean {
  try {
    return origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}
function requestOrigin(request: Request): string | null {
  const visible = request.headers.get('origin');
  if (visible) return visible;
  const unsafe = request as Request & {
    _getUnsafeHeader?: (name: string) => string | null;
  };
  return unsafe._getUnsafeHeader?.('origin') ?? null;
}
function contentPartsToMcpContent(content: string | ContentPart[]): McpContent[] {
  if (typeof content === 'string')
    return [
      {
        type: 'text',
        text: content,
      },
    ];
  const out: McpContent[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      out.push({
        type: 'text',
        text: part.text,
      });
    } else if (part.type === 'image') {
      out.push({
        type: 'image',
        data: part.data,
        mimeType: part.mediaType,
      });
    } else if (part.type === 'audio') {
      out.push({
        type: 'resource',
        resource: {
          uri: 'audio://inline',
          mimeType: part.mediaType,
          blob: part.data,
        },
      });
    } else if (part.type === 'document') {
      out.push({
        type: 'resource',
        resource: {
          uri: part.name ? `document://${encodeURIComponent(part.name)}` : 'document://inline',
          mimeType: part.mediaType,
          blob: part.data,
        },
      });
    }
  }
  if (out.length === 0)
    out.push({
      type: 'text',
      text: '',
    });
  return out;
}
function normalizeResourceContent(
  uri: string,
  value: McpResourceContent | McpResourceContent[],
): McpResourceContent[] {
  const list = Array.isArray(value) ? value : [value];
  return list.map((item) => ({
    ...item,
    uri: item.uri ?? uri,
  }));
}
interface SseEvent {
  id: string;
  data: string;
}
interface McpConnectionRecord {
  id: string;
  peer?: JsonRpcPeer;
  outbox?: Channel<SseEvent>;
  outboxes: Set<Channel<SseEvent>>;
  replay: SseEvent[];
  subscriptions: Set<string>;
  closed: boolean;
  eventSeq: number;
}
function isPage<T>(value: T[] | McpListPage<T>): value is McpListPage<T> {
  return isRecord(value) && Array.isArray(value.items);
}
function pageResult<T, K extends string>(
  key: K,
  value: T[] | McpListPage<T>,
): Record<K, T[]> & {
  nextCursor?: string;
} {
  const page = isPage(value) ? value : { items: value };
  return {
    [key]: page.items,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  } as Record<K, T[]> & {
    nextCursor?: string;
  };
}
// Param schemas for MCP methods. Objects keep unknown members (such as
// `_meta`) so spec extensions pass through; absent list params default to {}.
const listParams = [
  v.object({ cursor: v.string().optional() }).default({}),
  {
    message: (issues: Array<{ path: string }>) =>
      issues[0]?.path === 'cursor' ? 'Invalid list cursor' : 'Invalid list params',
  },
] as const;
const toolCallParams = v.object({
  name: v.string(),
  // Absent or null arguments mean none; other non-objects are rejected.
  arguments: v.object({}).nullable().optional(),
});
const uriParams = v.object({ uri: v.string() });
const promptGetParams = v.object({
  name: v.string(),
  // Absent or null arguments mean none; other non-objects are rejected.
  arguments: v.object({}).nullable().optional(),
});
// roots/list takes no params beyond the optional `_meta` every request allows.
const rootsListParams = v
  .object({ _meta: v.object({}).optional() })
  .additionalProperties(false)
  .default({});
const samplingParams = v.object({ messages: v.array(v.any()) });
const elicitationParams = v.object({ message: v.string() });
function listParamsOf(params: unknown): McpListParams {
  const cursor = (params as { cursor?: string }).cursor;
  return cursor !== undefined ? { cursor } : {};
}
function ssePayload(event: SseEvent): Uint8Array {
  return encodeUtf8(formatSseEvent({ id: event.id, event: 'message', data: event.data }));
}
// ---------------------------------------------------------------------------
// MCPServer
// ---------------------------------------------------------------------------
/**
 * MCP server backed by local Fino tools and resources.
 *
 * Use `serve()` for stdio or custom transports, `httpHandler()` for a
 * Streamable HTTP route, or `listen()` for small standalone tools. HTTP
 * sessions are tracked in memory and are scoped to this server instance, so a
 * load-balanced deployment must pin clients to the instance that created
 * their session.
 *
 * Tool calls dispatch to `Tool.invoke()` with a synthetic run context whose
 * `suspend()` throws — MCP has no suspension protocol, so suspendable tools
 * fail the call instead of pausing. Tool results are converted from Fino
 * content parts to MCP content (text, image, and document-as-resource parts).
 *
 * ```ts no_run
 * import { MCPServer } from 'fino:ai/mcp';
 * import { tool } from 'fino:ai/tool';
 * import { v } from 'fino:validate';
 *
 * const server = new MCPServer({
 *   name: 'support-tools',
 *   tools: [tool({
 *     name: 'lookup_ticket',
 *     description: 'Look up a support ticket by id.',
 *     parameters: v.object({ id: v.string().describe('Ticket id') }),
 *     execute: async ({ id }: { id: string }) => `ticket:${id}`,
 *   })],
 * });
 *
 * const handle = server.listen({ port: 8080, path: '/mcp' });
 * await handle.ready;
 * ```
 */
export class MCPServer {
  #service: JsonRpcService;
  #tools: NonNullable<MCPServerOptions['tools']>;
  #resources: MCPServerOptions['resources'];
  #resourceTemplates: MCPServerOptions['resourceTemplates'];
  #readResource?: MCPServerOptions['readResource'];
  #prompts: MCPServerOptions['prompts'];
  #getPrompt?: MCPServerOptions['getPrompt'];
  #allowedOrigins?: MCPServerOptions['allowedOrigins'];
  #listChanged: NonNullable<MCPServerOptions['listChanged']>;
  #sessions = new Map<string, McpConnectionRecord>();
  #peers = new Set<McpConnectionRecord>();
  #terminatedSessions = new Set<string>();
  #sessionBySignal = new WeakMap<AbortSignal, string>();
  #recordBySignal = new WeakMap<AbortSignal, McpConnectionRecord>();
  /**
   * Create an MCP server from the given capabilities.
   *
   * The advertised MCP capabilities are derived from which options are
   * present: configuring `tools` advertises tools, any of `resources` /
   * `resourceTemplates` / `readResource` advertises resources, and `prompts` /
   * `getPrompt` advertises prompts. `listChanged` flags add the corresponding
   * `listChanged` (and, for resources, `subscribe`) capability markers.
   */
  constructor(opts: MCPServerOptions = {}) {
    this.#tools = opts.tools ?? [];
    this.#resources = opts.resources;
    this.#resourceTemplates = opts.resourceTemplates;
    this.#readResource = opts.readResource;
    this.#prompts = opts.prompts;
    this.#getPrompt = opts.getPrompt;
    this.#allowedOrigins = opts.allowedOrigins;
    this.#listChanged = opts.listChanged ?? {};
    const serverInfo = {
      name: opts.name ?? 'fino',
      version: opts.version ?? '0.1.0',
    };
    this.#service = new JsonRpcService()
      .method('initialize')
      .handle((params) => {
        const requested =
          isRecord(params) && typeof params.protocolVersion === 'string'
            ? params.protocolVersion
            : MCP_PROTOCOL_VERSION;
        const result: Record<string, unknown> = {
          protocolVersion: requested === MCP_PROTOCOL_VERSION ? requested : MCP_PROTOCOL_VERSION,
          capabilities: this.#capabilities(),
          serverInfo,
        };
        if (opts.instructions !== undefined) result.instructions = opts.instructions;
        return result;
      })
      .method('notifications/initialized')
      .handle(() => undefined)
      .method('tools/list')
      .params(...listParams)
      .handle(async (params) => this.#toolsListResult(listParamsOf(params)))
      .method('tools/call')
      .params(toolCallParams, { message: 'Invalid tools/call params' })
      .handle(async (raw, ctx) => {
        const params = raw as { name: string; arguments?: Record<string, unknown> | null };
        const selected = this.#tools.find((tool) => tool.name === params.name);
        if (!selected) throw new JsonRpcError(`Unknown tool: ${params.name}`, INVALID_PARAMS);
        const toolCtx: ToolRunContext = {
          signal: ctx.signal,
          toolCallId:
            typeof ctx.id === 'string' || typeof ctx.id === 'number' ? String(ctx.id) : params.name,
          step: 0,
          runId: this.#sessionBySignal.get(ctx.connectionSignal ?? ctx.signal) ?? 'mcp',
          messages: [] satisfies ModelMessage[],
          suspend(suspendOpts = {}): never {
            throw new Error(suspendOpts.reason ?? 'Tool suspended');
          },
        };
        const result = await selected.invoke(params.arguments ?? {}, toolCtx);
        return {
          content: contentPartsToMcpContent(result.content),
          ...(result.isError !== undefined ? { isError: result.isError } : {}),
        };
      })
      .method('resources/list')
      .params(...listParams)
      .handle(async (params) => this.#resourcesListResult(listParamsOf(params)))
      .method('resources/templates/list')
      .params(...listParams)
      .handle(async (params) => this.#resourceTemplatesListResult(listParamsOf(params)))
      .method('resources/read')
      .params(uriParams, { message: 'Invalid resources/read params' })
      .handle(async (raw, ctx) => {
        const params = raw as { uri: string };
        if (!this.#readResource)
          throw new JsonRpcError(`Unknown resource: ${params.uri}`, INVALID_PARAMS);
        const content = await this.#readResource(params.uri, {
          signal: ctx.signal,
          sessionId: this.#sessionBySignal.get(ctx.connectionSignal ?? ctx.signal),
        });
        return { contents: normalizeResourceContent(params.uri, content) };
      })
      .method('resources/subscribe')
      .params(uriParams, { message: 'Invalid resources/subscribe params' })
      .handle((raw, ctx) => {
        const params = raw as { uri: string };
        const record =
          this.#recordBySignal.get(ctx.connectionSignal ?? ctx.signal) ??
          (this.#peers.size === 1 ? [...this.#peers][0] : undefined);
        if (record) record.subscriptions.add(params.uri);
        return {};
      })
      .method('resources/unsubscribe')
      .params(uriParams, { message: 'Invalid resources/unsubscribe params' })
      .handle((raw, ctx) => {
        const params = raw as { uri: string };
        const record =
          this.#recordBySignal.get(ctx.connectionSignal ?? ctx.signal) ??
          (this.#peers.size === 1 ? [...this.#peers][0] : undefined);
        if (record) record.subscriptions.delete(params.uri);
        return {};
      })
      .method('prompts/list')
      .params(...listParams)
      .handle(async (params) => this.#promptsListResult(listParamsOf(params)))
      .method('prompts/get')
      .params(promptGetParams, { message: 'Invalid prompts/get params' })
      .handle(async (raw, ctx) => {
        const params = raw as { name: string; arguments?: Record<string, unknown> | null };
        if (!this.#getPrompt)
          throw new JsonRpcError(`Unknown prompt: ${params.name}`, INVALID_PARAMS);
        return this.#getPrompt(params.name, params.arguments ?? {}, {
          signal: ctx.signal,
          sessionId: this.#sessionBySignal.get(ctx.connectionSignal ?? ctx.signal),
        });
      });
  }
  #capabilities(): Record<string, unknown> {
    const capabilities: Record<string, unknown> = {};
    const toolsList = Array.isArray(this.#tools) ? this.#tools : [];
    if (toolsList.length > 0 || typeof this.#tools === 'function')
      capabilities.tools = this.#listChanged.tools ? { listChanged: true } : {};
    if (
      this.#resources !== undefined ||
      this.#resourceTemplates !== undefined ||
      this.#readResource !== undefined
    )
      capabilities.resources = {};
    if (capabilities.resources && this.#listChanged.resources)
      capabilities.resources = {
        listChanged: true,
        subscribe: true,
      };
    if (this.#prompts !== undefined || this.#getPrompt !== undefined)
      capabilities.prompts = this.#listChanged.prompts ? { listChanged: true } : {};
    return capabilities;
  }
  async #listTools(params: McpListParams): Promise<Task[] | McpListPage<Task>> {
    return typeof this.#tools === 'function' ? await this.#tools(params) : this.#tools;
  }
  async #toolsListResult(params: McpListParams): Promise<{
    tools: McpToolDef[];
    nextCursor?: string;
  }> {
    const page = await this.#listTools(params);
    const normalized = isPage(page) ? page : { items: page };
    return {
      tools: normalized.items.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters,
      })),
      ...(normalized.nextCursor !== undefined ? { nextCursor: normalized.nextCursor } : {}),
    };
  }
  async #listResources(params: McpListParams): Promise<McpResource[] | McpListPage<McpResource>> {
    const resources =
      typeof this.#resources === 'function' ? await this.#resources(params) : this.#resources;
    return resources ?? [];
  }
  async #resourcesListResult(params: McpListParams): Promise<{
    resources: McpResource[];
    nextCursor?: string;
  }> {
    return pageResult('resources', await this.#listResources(params));
  }
  async #listResourceTemplates(
    params: McpListParams,
  ): Promise<McpResourceTemplate[] | McpListPage<McpResourceTemplate>> {
    const templates =
      typeof this.#resourceTemplates === 'function'
        ? await this.#resourceTemplates(params)
        : this.#resourceTemplates;
    return templates ?? [];
  }
  async #resourceTemplatesListResult(params: McpListParams): Promise<{
    resourceTemplates: McpResourceTemplate[];
    nextCursor?: string;
  }> {
    return pageResult('resourceTemplates', await this.#listResourceTemplates(params));
  }
  async #listPrompts(params: McpListParams): Promise<McpPrompt[] | McpListPage<McpPrompt>> {
    const prompts =
      typeof this.#prompts === 'function' ? await this.#prompts(params) : this.#prompts;
    return prompts ?? [];
  }
  async #promptsListResult(params: McpListParams): Promise<{
    prompts: McpPrompt[];
    nextCursor?: string;
  }> {
    return pageResult('prompts', await this.#listPrompts(params));
  }
  async #originAllowed(request: Request): Promise<boolean> {
    const origin = requestOrigin(request);
    if (!origin) return true;
    if (Array.isArray(this.#allowedOrigins)) return this.#allowedOrigins.includes(origin);
    if (typeof this.#allowedOrigins === 'function') return this.#allowedOrigins(origin, request);
    return sameOrigin(request, origin);
  }
  #sessionStatus(request: Request, message: unknown): 'ok' | 'missing' | 'unknown' {
    if (isInitializeRequest(message)) return 'ok';
    const sessionId = request.headers.get('mcp-session-id');
    if (!sessionId) return 'missing';
    if (this.#sessions.has(sessionId)) return 'ok';
    return 'unknown';
  }
  async #dispatchMessage(
    message: unknown,
    signal: AbortSignal,
    sessionId?: string,
  ): Promise<string | null> {
    if (sessionId) {
      this.#sessionBySignal.set(signal, sessionId);
      const record = this.#sessions.get(sessionId);
      if (record) this.#recordBySignal.set(signal, record);
    }
    return this.#service.handle(JSON.stringify(message), signal);
  }
  #newRecord(id: string): McpConnectionRecord {
    return {
      id,
      outboxes: new Set(),
      replay: [],
      subscriptions: new Set(),
      closed: false,
      eventSeq: 0,
    };
  }
  async #sendToRecord(
    record: McpConnectionRecord,
    method: string,
    params?: unknown,
  ): Promise<void> {
    if (record.closed) return;
    if (record.peer) {
      await record.peer.notify(method, params);
      return;
    }
    const event: SseEvent = {
      id: `${record.id}-${++record.eventSeq}`,
      data: JSON.stringify({
        jsonrpc: '2.0',
        method,
        ...(params !== undefined ? { params } : {}),
      }),
    };
    record.replay.push(event);
    if (record.replay.length > 32) record.replay.shift();
    const outbox = record.outbox ?? [...record.outboxes][0];
    if (outbox) await outbox.writer.write(event);
  }
  async #broadcast(
    method: string,
    params?: unknown,
    filter?: (record: McpConnectionRecord) => boolean,
  ): Promise<void> {
    const records = [...this.#sessions.values(), ...this.#peers];
    await Promise.all(
      records
        .filter((record) => !filter || filter(record))
        .map((record) => this.#sendToRecord(record, method, params)),
    );
  }
  async #handleGet(request: Request): Promise<Response> {
    const id = request.headers.get('mcp-session-id');
    if (!id) return new Response('Missing Mcp-Session-Id', { status: 400 });
    const record = this.#sessions.get(id);
    if (!record || record.closed) return new Response('Unknown MCP session', { status: 404 });
    const accept = request.headers.get('accept') ?? '';
    if (!accept.includes('text/event-stream'))
      return new Response('Not acceptable', { status: 406 });
    const lastId = request.headers.get('last-event-id');
    const outbox = new Channel<SseEvent>();
    record.outbox = outbox;
    record.outboxes.add(outbox);
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        void (async () => {
          try {
            const replay = lastId
              ? record.replay.slice(record.replay.findIndex((event) => event.id === lastId) + 1)
              : [];
            for (const event of replay) controller.enqueue(ssePayload(event));
            for await (const event of outbox.reader) {
              controller.enqueue(ssePayload(event));
            }
            controller.close();
          } catch (err) {
            controller.error(err);
          } finally {
            record.outboxes.delete(outbox);
            if (record.outbox === outbox) record.outbox = [...record.outboxes][0];
          }
        })();
      },
      cancel: () => {
        record.outboxes.delete(outbox);
        if (record.outbox === outbox) record.outbox = [...record.outboxes][0];
        void outbox.writer.close();
      },
    });
    return new Response(stream, {
      headers: {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      },
    });
  }
  async #handlePost(request: Request): Promise<Response> {
    let message: unknown;
    try {
      message = JSON.parse(await request.text());
    } catch {
      return new Response(jsonRpcError(PARSE_ERROR, 'Parse error'), {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (Array.isArray(message) && message.some(isInitializeRequest)) {
      return new Response(jsonRpcError(INVALID_REQUEST, 'initialize cannot be batched'), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    const status = this.#sessionStatus(request, message);
    if (status === 'missing') return new Response('Missing Mcp-Session-Id', { status: 400 });
    if (status === 'unknown') return new Response('Unknown MCP session', { status: 404 });
    const sessionId = request.headers.get('mcp-session-id') ?? undefined;
    if (Array.isArray(message)) {
      if (!message.some(isRequest)) {
        await Promise.all(
          message
            .filter(isNotification)
            .map((item) => this.#dispatchMessage(item, request.signal, sessionId)),
        );
        return new Response(null, { status: 202 });
      }
      const responses: string[] = [];
      for (const item of message) {
        const response = await this.#dispatchMessage(item, request.signal, sessionId);
        if (response !== null) responses.push(response);
      }
      return new Response(`[${responses.join(',')}]`, {
        headers: { 'content-type': 'application/json' },
      });
    }
    if (!isRequest(message)) {
      if (isNotification(message)) await this.#dispatchMessage(message, request.signal, sessionId);
      return new Response(null, { status: 202 });
    }
    const initializing = isInitializeRequest(message);
    const response = await this.#dispatchMessage(message, request.signal, sessionId);
    if (response === null) return new Response(null, { status: 202 });
    const headers = new Headers({ 'content-type': 'application/json' });
    if (initializing) {
      const id = randomSessionId();
      this.#sessions.set(id, this.#newRecord(id));
      headers.set('mcp-session-id', id);
    }
    return new Response(response, { headers });
  }
  /**
   * Notify clients that the server tool list changed.
   *
   * Broadcasts `notifications/tools/list_changed` to every connected peer and
   * HTTP session. No-op unless `listChanged.tools` was enabled — the
   * capability must be advertised before clients can rely on the signal.
   *
   * ```ts no_run
   * const server = mcpServer({ tools: () => currentTools, listChanged: { tools: true } });
   * currentTools.push(newTool);
   * await server.notifyToolsChanged();
   * ```
   */
  async notifyToolsChanged(): Promise<void> {
    if (!this.#listChanged.tools) return;
    await this.#broadcast('notifications/tools/list_changed');
  }
  /**
   * Notify clients that the server resource list changed.
   *
   * Broadcasts `notifications/resources/list_changed` to every connected peer
   * and HTTP session. No-op unless `listChanged.resources` was enabled.
   */
  async notifyResourcesChanged(): Promise<void> {
    if (!this.#listChanged.resources) return;
    await this.#broadcast('notifications/resources/list_changed');
  }
  /**
   * Notify clients that the server prompt list changed.
   *
   * Broadcasts `notifications/prompts/list_changed` to every connected peer
   * and HTTP session. No-op unless `listChanged.prompts` was enabled.
   */
  async notifyPromptsChanged(): Promise<void> {
    if (!this.#listChanged.prompts) return;
    await this.#broadcast('notifications/prompts/list_changed');
  }
  /**
   * Notify subscribed clients that a resource URI was updated.
   *
   * Sends `notifications/resources/updated` only to connections that
   * subscribed to this exact URI via `resources/subscribe`; unlike the list
   * change notifications it is not gated on a `listChanged` flag.
   *
   * ```ts no_run
   * await saveDocument('doc://readme', updated);
   * await server.notifyResourceUpdated('doc://readme');
   * ```
   */
  async notifyResourceUpdated(uri: string): Promise<void> {
    await this.#broadcast('notifications/resources/updated', { uri }, (record) =>
      record.subscriptions.has(uri),
    );
  }
  /**
   * Serve this MCP endpoint over any JSON-RPC string transport.
   *
   * Handles one peer per call and resolves when the transport ends. Use this
   * to run the server over a stdio pair, an in-memory duplex in tests, or any
   * custom transport; server-initiated notifications flow back through the
   * same peer.
   *
   * ```ts no_run
   * const [clientSide, serverSide] = memoryTransportPair();
   * void server.serve(serverSide);
   *
   * const client = new MCPClient({ transport: clientSide });
   * await client.connect();
   * ```
   */
  async serve(transport: Transport): Promise<void> {
    const record = this.#newRecord(`transport-${randomSessionId()}`);
    const controller = new AbortController();
    this.#recordBySignal.set(controller.signal, record);
    const peer = new JsonRpcPeer(transport, this.#service, { signal: controller.signal });
    record.peer = peer;
    this.#peers.add(record);
    try {
      await peer.done;
    } finally {
      controller.abort();
      record.closed = true;
      this.#peers.delete(record);
    }
  }
  /**
   * Create a Streamable HTTP handler for this MCP endpoint.
   *
   * Mount the returned handler on one path for `GET`, `POST`, and `DELETE` —
   * `mountMcp()` does exactly that. `POST` carries client JSON-RPC traffic: an
   * `initialize` request creates a session whose id is returned in the
   * `Mcp-Session-Id` response header, and every later request must echo that
   * header (missing ids get `400`, unknown ids `404`). `GET` opens the
   * standalone SSE channel for server-initiated notifications and replays
   * missed events when a client reconnects with `Last-Event-ID` (the last 32
   * events per session are retained). `DELETE` terminates the session.
   *
   * Requests failing the `allowedOrigins` policy are rejected with `403`;
   * other methods get `405`.
   *
   * ```ts no_run
   * import { App } from 'fino:net/http/app';
   *
   * const app = new App();
   * const handler = server.httpHandler();
   * app.get('/mcp').handle((ctx) => handler(ctx.request));
   * app.post('/mcp').handle((ctx) => handler(ctx.request));
   * app.delete('/mcp').handle((ctx) => handler(ctx.request));
   * ```
   */
  httpHandler(): (request: Request) => Promise<Response> {
    return async (request: Request): Promise<Response> => {
      if (!(await this.#originAllowed(request))) return new Response('Forbidden', { status: 403 });
      if (request.method === 'POST') return this.#handlePost(request);
      if (request.method === 'GET') return this.#handleGet(request);
      if (request.method === 'DELETE') {
        const id = request.headers.get('mcp-session-id');
        if (!id) return new Response('Missing Mcp-Session-Id', { status: 400 });
        const record = this.#sessions.get(id);
        if (!record) return new Response('Unknown MCP session', { status: 404 });
        record.closed = true;
        await Promise.all([...record.outboxes].map((outbox) => outbox.writer.close()));
        this.#sessions.delete(id);
        this.#terminatedSessions.add(id);
        return new Response(null, { status: 202 });
      }
      return new Response('Method not allowed', { status: 405 });
    };
  }
  /**
   * Start a small standalone HTTP MCP server.
   *
   * Binds a bare HTTP server and dispatches only the configured path (default
   * `/`); anything else responds `404`. Prefer mounting `httpHandler()` into
   * `fino:net/http/app` for production services so application middleware
   * controls authentication and policy.
   *
   * ```ts no_run
   * const handle = server.listen({ port: 0, path: '/mcp' });
   * await handle.ready;
   * console.log(`listening on ${handle.port}`);
   * handle.close();
   * ```
   */
  listen(opts: ListenOptions): ServerHandle {
    return listenHttp(this.httpHandler(), opts);
  }
}
/**
 * Create an MCP server from local Fino tools and resource readers.
 *
 * Convenience wrapper around `new MCPServer(opts)`.
 *
 * ```ts no_run
 * import { mcpServer } from 'fino:ai/mcp';
 * import { tool } from 'fino:ai/tool';
 * import { v } from 'fino:validate';
 *
 * const server = mcpServer({
 *   name: 'calculator',
 *   tools: [tool({
 *     name: 'add',
 *     description: 'Add two numbers.',
 *     parameters: v.object({ a: v.number(), b: v.number() }),
 *     execute: ({ a, b }: { a: number; b: number }) => String(a + b),
 *   })],
 * });
 * ```
 */
export function mcpServer(opts: MCPServerOptions = {}): MCPServer {
  return new MCPServer(opts);
}
/**
 * Mount an MCP server on a Fino `App` or `Router`.
 *
 * Registers the server's Streamable HTTP handler for `GET`, `POST`, and
 * `DELETE` on the given path and returns the target for chaining. The
 * target's middleware remains responsible for authentication, authorization,
 * logging, and rate limiting around the MCP endpoint.
 *
 * ```ts no_run
 * import { App } from 'fino:net/http/app';
 * import { mcpServer, mountMcp } from 'fino:ai/mcp';
 *
 * const app = new App();
 * app.use(requireBearerToken);
 * mountMcp(app, '/mcp', mcpServer({ name: 'internal-tools' }));
 * app.listen({ port: 8080 });
 * ```
 */
export function mountMcp(target: MCPRouteTarget, path: string, server: MCPServer): MCPRouteTarget {
  const handler = server.httpHandler();
  target.get(path).handle((ctx) => handler(ctx.request));
  target.post(path).handle((ctx) => handler(ctx.request));
  target.delete(path).handle((ctx) => handler(ctx.request));
  return target;
}
/**
 * Client for MCP tools and resources.
 *
 * Construct with a transport, call `connect()` to perform the `initialize`
 * handshake, then use the list and read methods. Remote MCP tools are
 * converted into Fino `Tool` instances whose `execute` proxies `tools/call`
 * over the transport, so they can be passed directly to an `Agent`.
 *
 * The client also answers server-initiated requests: `roots/list` when
 * `roots` is configured, `sampling/createMessage` when `sampling` is
 * configured, and `elicitation/create` when `elicitation` is configured.
 * List-changed notifications from the server refresh the retained `tools`,
 * `resources`, `resourceTemplates`, and `prompts` signals automatically.
 *
 * Every request method throws if called before `connect()`.
 *
 * ```ts no_run
 * import { MCPClient, stdioTransport } from 'fino:ai/mcp';
 * import { agent, streamText } from 'fino:ai/agent';
 * import { openai } from 'fino:ai/model';
 *
 * const mcp = new MCPClient({
 *   transport: stdioTransport({ command: 'mcp-filesystem', args: ['/srv/data'] }),
 * });
 * await mcp.connect();
 *
 * const bot = agent({
 *   model: openai({ model: 'gpt-4o' }),
 *   tools: await mcp.listTools(),
 * });
 * const stream = bot.stream('Summarize the monthly report.');
 * for await (const text of streamText(stream)) console.log(text);
 * await mcp.close();
 * ```
 */
export class MCPClient {
  #peer: JsonRpcPeer;
  #connected = false;
  #opts: MCPClientOptions;
  #toolSetters = new Set<(items: Tool[]) => void>();
  #resourceSetters = new Set<(items: McpResource[]) => void>();
  #resourceTemplateSetters = new Set<(items: McpResourceTemplate[]) => void>();
  #promptSetters = new Set<(items: McpPrompt[]) => void>();
  #toolsSignal = lazy<Tool[]>([], (set) => {
    this.#toolSetters.add(set);
    void this.#refreshTools(set);
    return () => {
      this.#toolSetters.delete(set);
    };
  });
  #resourcesSignal = lazy<McpResource[]>([], (set) => {
    this.#resourceSetters.add(set);
    void this.#refreshResources(set);
    return () => {
      this.#resourceSetters.delete(set);
    };
  });
  #resourceTemplatesSignal = lazy<McpResourceTemplate[]>([], (set) => {
    this.#resourceTemplateSetters.add(set);
    void this.#refreshResourceTemplates(set);
    return () => {
      this.#resourceTemplateSetters.delete(set);
    };
  });
  #promptsSignal = lazy<McpPrompt[]>([], (set) => {
    this.#promptSetters.add(set);
    void this.#refreshPrompts(set);
    return () => {
      this.#promptSetters.delete(set);
    };
  });
  /**
   * Create a client on the given transport.
   *
   * The JSON-RPC peer starts reading from the transport immediately so
   * server-initiated requests and notifications can be answered, but no MCP
   * traffic is sent until `connect()` runs the `initialize` handshake.
   */
  constructor(opts: MCPClientOptions) {
    this.#opts = opts;
    const service = new JsonRpcService()
      .method('roots/list')
      .params(rootsListParams, { message: 'Invalid roots/list params' })
      .handle(async () => {
        const roots = typeof opts.roots === 'function' ? await opts.roots() : opts.roots;
        return { roots: roots ?? [] };
      })
      .method('sampling/createMessage')
      .params(samplingParams, { message: 'Invalid sampling params' })
      .handle(async (params) => {
        if (!opts.sampling) throw new JsonRpcError('Sampling is not configured', INVALID_REQUEST);
        return await opts.sampling(params as McpSamplingRequest);
      })
      .method('elicitation/create')
      .params(elicitationParams, { message: 'Invalid elicitation params' })
      .handle(async (params) => {
        if (!opts.elicitation)
          throw new JsonRpcError('Elicitation is not configured', INVALID_REQUEST);
        return await opts.elicitation(params as McpElicitationRequest);
      })
      .method('notifications/tools/list_changed')
      .handle(async () => {
        void this.#refreshTools();
        await opts.onToolsChanged?.();
      })
      .method('notifications/resources/list_changed')
      .handle(async () => {
        void Promise.all([this.#refreshResources(), this.#refreshResourceTemplates()]);
        await opts.onResourcesChanged?.();
      })
      .method('notifications/prompts/list_changed')
      .handle(async () => {
        void this.#refreshPrompts();
        await opts.onPromptsChanged?.();
      })
      .method('notifications/resources/updated')
      .params(uriParams, { message: 'Invalid resource update params' })
      .handle(async (params) => {
        await opts.onResourceUpdated?.((params as { uri: string }).uri);
      });
    this.#peer = new JsonRpcPeer(opts.transport, service);
  }
  /**
   * Retained first-page list of remote tools.
   *
   * The signal starts empty, fetches lazily on first observation, and
   * refreshes automatically when the server emits
   * `notifications/tools/list_changed`. Use `listTools()` /
   * `listToolsPage()` for an explicit fetch or for pagination.
   *
   * ```ts no_run
   * import { effect } from 'fino:signals';
   *
   * effect(() => {
   *   console.log('tools:', mcp.tools.value.map((t) => t.name));
   * });
   * ```
   */
  get tools(): ReadonlySignal<Tool[]> {
    return this.#toolsSignal;
  }
  /**
   * Retained first-page list of remote resources.
   *
   * Fetches lazily on first observation and refreshes when the server emits
   * `notifications/resources/list_changed`.
   */
  get resources(): ReadonlySignal<McpResource[]> {
    return this.#resourcesSignal;
  }
  /**
   * Retained first-page list of remote resource templates.
   *
   * Fetches lazily on first observation and refreshes when the server emits
   * `notifications/resources/list_changed`.
   */
  get resourceTemplates(): ReadonlySignal<McpResourceTemplate[]> {
    return this.#resourceTemplatesSignal;
  }
  /**
   * Retained first-page list of remote prompts.
   *
   * Fetches lazily on first observation and refreshes when the server emits
   * `notifications/prompts/list_changed`.
   */
  get prompts(): ReadonlySignal<McpPrompt[]> {
    return this.#promptsSignal;
  }
  async #refreshTools(one?: (items: Tool[]) => void): Promise<void> {
    if (!this.#connected) return;
    const items = await this.listTools();
    if (one) one(items);
    else for (const set of this.#toolSetters) set(items);
  }
  async #refreshResources(one?: (items: McpResource[]) => void): Promise<void> {
    if (!this.#connected) return;
    const items = await this.listResources();
    if (one) one(items);
    else for (const set of this.#resourceSetters) set(items);
  }
  async #refreshResourceTemplates(one?: (items: McpResourceTemplate[]) => void): Promise<void> {
    if (!this.#connected) return;
    const items = await this.listResourceTemplates();
    if (one) one(items);
    else for (const set of this.#resourceTemplateSetters) set(items);
  }
  async #refreshPrompts(one?: (items: McpPrompt[]) => void): Promise<void> {
    if (!this.#connected) return;
    const items = await this.listPrompts();
    if (one) one(items);
    else for (const set of this.#promptSetters) set(items);
  }
  /**
   * Perform the MCP `initialize` handshake.
   *
   * Advertises the client capabilities implied by the configured options
   * (`roots`, `sampling`, `elicitation`), then sends
   * `notifications/initialized`. Must complete before any list, read, or
   * subscribe method is used — those throw until the client is connected.
   */
  async connect(): Promise<void> {
    const capabilities: Record<string, unknown> = {};
    if (this.#opts.roots !== undefined) capabilities.roots = {};
    if (this.#opts.sampling !== undefined) capabilities.sampling = {};
    if (this.#opts.elicitation !== undefined) capabilities.elicitation = {};
    await this.#peer.call('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities,
      clientInfo: CLIENT_INFO,
    });
    await this.#peer.notify('notifications/initialized');
    this.#connected = true;
  }
  #assertConnected(): void {
    if (!this.#connected) throw new Error('MCPClient: call connect() first');
  }
  /**
   * List remote tools as Fino `Tool` instances.
   *
   * Returns one `tools/list` page without cursor metadata — the convenience
   * form for servers that fit their tool list in a single page. Each returned
   * `Tool` proxies its execution through `tools/call` on this client; text
   * content parts of the result are concatenated, and a result flagged
   * `isError` is surfaced as a tool error rather than a thrown exception.
   *
   * Throws if called before `connect()`.
   *
   * ```ts no_run
   * const tools = await mcp.listTools();
   * const bot = agent({ model, tools });
   * ```
   */
  async listTools(params: McpListParams = {}): Promise<Tool[]> {
    return (await this.listToolsPage(params)).items;
  }
  /**
   * Return one MCP `tools/list` page with the server-provided cursor metadata.
   *
   * Use this when a remote server may paginate large tool lists. `listTools()`
   * remains the compatibility helper for one-page servers and returns only the
   * current page's `Tool` instances.
   *
   * Throws if called before `connect()`.
   *
   * ```ts no_run
   * const all: Tool[] = [];
   * let cursor: string | undefined;
   * do {
   *   const page = await mcp.listToolsPage(cursor ? { cursor } : {});
   *   all.push(...page.items);
   *   cursor = page.nextCursor;
   * } while (cursor !== undefined);
   * ```
   */
  async listToolsPage(params: McpListParams = {}): Promise<McpListPage<Tool>> {
    this.#assertConnected();
    const result = (await this.#peer.call('tools/list', params)) as {
      tools?: McpToolDef[];
      nextCursor?: string;
    };
    const defs = result.tools ?? [];
    return {
      items: defs.map(
        (def) =>
          new Tool({
            name: def.name,
            description: def.description ?? '',
            parameters: def.inputSchema ?? {
              type: 'object',
              properties: {},
            },
            execute: async (args) => {
              const res = (await this.#peer.call('tools/call', {
                name: def.name,
                arguments: args,
              })) as McpCallResult;
              const text = res.content
                .filter((c) => c.type === 'text')
                .map((c) => c.text ?? '')
                .join('');
              if (res.isError)
                return {
                  content: text,
                  isError: true,
                };
              return text;
            },
          }),
      ),
      ...(result.nextCursor !== undefined ? { nextCursor: result.nextCursor } : {}),
    };
  }
  /**
   * List remote resource descriptors.
   *
   * Returns one `resources/list` page without cursor metadata; use
   * `listResourcesPage()` when the server paginates. Throws if called before
   * `connect()`.
   */
  async listResources(params: McpListParams = {}): Promise<McpResource[]> {
    return (await this.listResourcesPage(params)).items;
  }
  /**
   * Return one MCP `resources/list` page with cursor metadata.
   *
   * Throws if called before `connect()`.
   */
  async listResourcesPage(params: McpListParams = {}): Promise<McpListPage<McpResource>> {
    this.#assertConnected();
    const result = (await this.#peer.call('resources/list', params)) as {
      resources?: McpResource[];
      nextCursor?: string;
    };
    return {
      items: result.resources ?? [],
      ...(result.nextCursor !== undefined ? { nextCursor: result.nextCursor } : {}),
    };
  }
  /**
   * List remote resource templates.
   *
   * Returns one `resources/templates/list` page without cursor metadata; use
   * `listResourceTemplatesPage()` when the server paginates. Throws if called
   * before `connect()`.
   */
  async listResourceTemplates(params: McpListParams = {}): Promise<McpResourceTemplate[]> {
    return (await this.listResourceTemplatesPage(params)).items;
  }
  /**
   * Return one MCP `resources/templates/list` page with cursor metadata.
   *
   * Throws if called before `connect()`.
   */
  async listResourceTemplatesPage(
    params: McpListParams = {},
  ): Promise<McpListPage<McpResourceTemplate>> {
    this.#assertConnected();
    const result = (await this.#peer.call('resources/templates/list', params)) as {
      resourceTemplates?: McpResourceTemplate[];
      nextCursor?: string;
    };
    return {
      items: result.resourceTemplates ?? [],
      ...(result.nextCursor !== undefined ? { nextCursor: result.nextCursor } : {}),
    };
  }
  /**
   * Read the content of a resource by URI.
   *
   * Returns the server's content list — usually one entry, but servers may
   * return several (e.g. a directory URI expanding to its files). Throws if
   * called before `connect()`; unknown URIs surface as `JsonRpcError` from the
   * server.
   *
   * ```ts no_run
   * const [content] = await mcp.readResource('file:///data/report.txt');
   * console.log(content.text);
   * ```
   */
  async readResource(uri: string): Promise<McpResourceContent[]> {
    this.#assertConnected();
    const result = (await this.#peer.call('resources/read', { uri })) as {
      contents?: McpResourceContent[];
    };
    return result.contents ?? [];
  }
  /**
   * List remote prompt descriptors.
   *
   * Returns one `prompts/list` page without cursor metadata; use
   * `listPromptsPage()` when the server paginates. Throws if called before
   * `connect()`.
   */
  async listPrompts(params: McpListParams = {}): Promise<McpPrompt[]> {
    return (await this.listPromptsPage(params)).items;
  }
  /**
   * Return one MCP `prompts/list` page with cursor metadata.
   *
   * Throws if called before `connect()`.
   */
  async listPromptsPage(params: McpListParams = {}): Promise<McpListPage<McpPrompt>> {
    this.#assertConnected();
    const result = (await this.#peer.call('prompts/list', params)) as {
      prompts?: McpPrompt[];
      nextCursor?: string;
    };
    return {
      items: result.prompts ?? [],
      ...(result.nextCursor !== undefined ? { nextCursor: result.nextCursor } : {}),
    };
  }
  /**
   * Render a remote prompt into conversation messages.
   *
   * Calls `prompts/get` with the given argument values. Throws if called
   * before `connect()`; unknown prompt names surface as `JsonRpcError` from
   * the server.
   *
   * ```ts no_run
   * const { messages } = await mcp.getPrompt('summarize', { text: longText });
   * ```
   */
  async getPrompt(name: string, args: Record<string, unknown> = {}): Promise<McpPromptResult> {
    this.#assertConnected();
    return (await this.#peer.call('prompts/get', {
      name,
      arguments: args,
    })) as McpPromptResult;
  }
  /**
   * Subscribe to update notifications for a resource URI.
   *
   * Updates arrive through the `onResourceUpdated` callback configured on the
   * client. Throws if called before `connect()`.
   *
   * ```ts no_run
   * const mcp = new MCPClient({
   *   transport,
   *   onResourceUpdated: (uri) => console.log('updated:', uri),
   * });
   * await mcp.connect();
   * await mcp.subscribeResource('file:///data/report.txt');
   * ```
   */
  async subscribeResource(uri: string): Promise<void> {
    this.#assertConnected();
    await this.#peer.call('resources/subscribe', { uri });
  }
  /**
   * Cancel a resource subscription made with `subscribeResource()`.
   *
   * Throws if called before `connect()`.
   */
  async unsubscribeResource(uri: string): Promise<void> {
    this.#assertConnected();
    await this.#peer.call('resources/unsubscribe', { uri });
  }
  /**
   * Close the underlying peer and transport.
   *
   * For stdio transports this closes the child's stdin so the server process
   * can exit. The client cannot be reused after closing.
   */
  async close(): Promise<void> {
    await this.#peer.close();
  }
  /**
   * Dispose asynchronously: equivalent to `close()`, so the value works with
   * `await using`. Repeated disposal is harmless.
   */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}
/**
 * Create an `MCPClient`.
 *
 * Convenience wrapper around `new MCPClient(opts)`; the returned client still
 * needs `connect()` before use.
 *
 * ```ts no_run
 * import { mcpClient, httpTransport } from 'fino:ai/mcp';
 *
 * const client = mcpClient({
 *   transport: httpTransport({ url: 'https://tools.example.com/mcp' }),
 * });
 * await client.connect();
 * const tools = await client.listTools();
 * ```
 */
export function mcpClient(opts: MCPClientOptions): MCPClient {
  return new MCPClient(opts);
}
