/**
 * internal:ai/mcp/types — shared MCP 2025-06-18 types, constants, and
 * parameter validation schemas.
 *
 * Public types are re-exported by `fino:ai/mcp`. Internal protocol constants
 * and `fino:validate` schemas are shared by `internal:ai/mcp/client` and
 * `internal:ai/mcp/server`.
 */
import type { Transport } from 'fino:jsonrpc';
import type { Task } from 'fino:task';
import { v } from 'fino:validate';

/**
 * MCP protocol version negotiated by `MCPClient` and `MCPServer`.
 *
 * @internal
 */
export const MCP_PROTOCOL_VERSION = '2025-06-18';

/**
 * Default client implementation metadata sent during `initialize`.
 *
 * @internal
 */
export const CLIENT_INFO = {
  name: 'fino',
  version: '0.1.0',
};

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

/**
 * Wire shape of a tool entry returned by MCP `tools/list`.
 *
 * @internal
 */
export interface McpToolDef {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

/**
 * Wire shape of a result returned by MCP `tools/call`.
 *
 * @internal
 */
export interface McpCallResult {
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

/** @internal */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Param schemas for MCP methods. Objects keep unknown members (such as
// `_meta`) so spec extensions pass through; absent list params default to {}.

/** @internal */
export const listParams = [
  v.object({ cursor: v.string().optional() }).default({}),
  {
    message: (issues: Array<{ path: string }>) =>
      issues[0]?.path === 'cursor' ? 'Invalid list cursor' : 'Invalid list params',
  },
] as const;

/** @internal */
export const toolCallParams = v.object({
  name: v.string(),
  // Absent or null arguments mean none; other non-objects are rejected.
  arguments: v.object({}).nullable().optional(),
});

/** @internal */
export const uriParams = v.object({ uri: v.string() });

/** @internal */
export const promptGetParams = v.object({
  name: v.string(),
  // Absent or null arguments mean none; other non-objects are rejected.
  arguments: v.object({}).nullable().optional(),
});

// roots/list takes no params beyond the optional `_meta` every request allows.
/** @internal */
export const rootsListParams = v
  .object({ _meta: v.object({}).optional() })
  .additionalProperties(false)
  .default({});

/** @internal */
export const samplingParams = v.object({ messages: v.array(v.any()) });

/** @internal */
export const elicitationParams = v.object({ message: v.string() });

/** @internal */
export function listParamsOf(params: unknown): McpListParams {
  const cursor = (params as { cursor?: string }).cursor;
  return cursor !== undefined ? { cursor } : {};
}
