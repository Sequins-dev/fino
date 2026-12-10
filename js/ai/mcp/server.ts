/**
 * internal:ai/mcp/server — Model Context Protocol server implementation.
 *
 * Exposes local Fino tools, resources, resource templates, and prompts over
 * any JSON-RPC string `Transport` (`serve()`) or over Streamable HTTP + SSE
 * via `httpSseServerTransport()` from `fino:jsonrpc/transport`.
 */
import {
  INVALID_PARAMS,
  JsonRpcError,
  JsonRpcPeer,
  JsonRpcService,
  listenHttp,
} from 'fino:jsonrpc';
import type { ListenOptions, ServerHandle, Transport } from 'fino:jsonrpc';
import { httpSseServerTransport } from 'fino:jsonrpc/transport';
import type { HttpSseServerTransport, HttpSseSessionContext } from 'fino:jsonrpc/transport';
import type { ContentPart, ModelMessage } from 'fino:ai/model';
import type { ToolRunContext } from 'fino:ai/tool';
import type { Task } from 'fino:task';
import {
  MCP_PROTOCOL_VERSION,
  isRecord,
  listParams,
  listParamsOf,
  promptGetParams,
  toolCallParams,
  uriParams,
} from 'internal:ai/mcp/types';
import type {
  MCPRouteTarget,
  MCPServerOptions,
  McpContent,
  McpListPage,
  McpListParams,
  McpPrompt,
  McpResource,
  McpResourceContent,
  McpResourceTemplate,
  McpToolDef,
} from 'internal:ai/mcp/types';

function contentPartsToMcpContent(content: string | ContentPart[]): McpContent[] {
  if (typeof content === 'string') {
    return [{ type: 'text', text: content }];
  }
  const out: McpContent[] = [];
  for (const part of content) {
    if (part.type === 'text') {
      out.push({ type: 'text', text: part.text });
    } else if (part.type === 'image') {
      out.push({ type: 'image', data: part.data, mimeType: part.mediaType });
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
  if (out.length === 0) out.push({ type: 'text', text: '' });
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

function isPage<T>(value: T[] | McpListPage<T>): value is McpListPage<T> {
  return isRecord(value) && Array.isArray(value.items);
}

function pageResult<T, K extends string>(
  key: K,
  value: T[] | McpListPage<T>,
): Record<K, T[]> & { nextCursor?: string } {
  const page = isPage(value) ? value : { items: value };
  return {
    [key]: page.items,
    ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
  } as Record<K, T[]> & { nextCursor?: string };
}

interface McpPeerRecord {
  peer: JsonRpcPeer;
  subscriptions: Set<string>;
  closed: boolean;
}

/**
 * MCP server backed by local Fino tools and resources.
 *
 * Use `serve()` for stdio or custom transports, `httpHandler()` for a
 * Streamable HTTP route, or `listen()` for small standalone tools. HTTP
 * sessions are tracked in memory through `httpSseServerTransport()` from
 * `fino:jsonrpc/transport` and are scoped to this server instance, so a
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
  #http: HttpSseServerTransport;
  #tools: NonNullable<MCPServerOptions['tools']>;
  #resources: MCPServerOptions['resources'];
  #resourceTemplates: MCPServerOptions['resourceTemplates'];
  #readResource?: MCPServerOptions['readResource'];
  #prompts: MCPServerOptions['prompts'];
  #getPrompt?: MCPServerOptions['getPrompt'];
  #listChanged: NonNullable<MCPServerOptions['listChanged']>;
  #sessionSubscriptions = new Map<string, Set<string>>();
  #peers = new Set<McpPeerRecord>();
  #recordBySignal = new WeakMap<AbortSignal, McpPeerRecord>();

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
    this.#listChanged = opts.listChanged ?? {};
    const serverInfo = {
      name: opts.name ?? 'fino',
      version: opts.version ?? '0.1.0',
    };
    const sessionIdOf = (ctx: { context?: unknown }): string | undefined =>
      (ctx.context as HttpSseSessionContext | undefined)?.sessionId;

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
        const listed = await this.#listTools({});
        const items = isPage(listed) ? listed.items : listed;
        const selected = items.find((tool) => tool.name === params.name);
        if (!selected) throw new JsonRpcError(`Unknown tool: ${params.name}`, INVALID_PARAMS);
        const toolCtx: ToolRunContext = {
          signal: ctx.signal,
          toolCallId:
            typeof ctx.id === 'string' || typeof ctx.id === 'number' ? String(ctx.id) : params.name,
          step: 0,
          runId: sessionIdOf(ctx) ?? 'mcp',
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
        if (!this.#readResource) {
          throw new JsonRpcError(`Unknown resource: ${params.uri}`, INVALID_PARAMS);
        }
        const sid = sessionIdOf(ctx);
        const content = await this.#readResource(params.uri, {
          signal: ctx.signal,
          ...(sid !== undefined ? { sessionId: sid } : {}),
        });
        return { contents: normalizeResourceContent(params.uri, content) };
      })
      .method('resources/subscribe')
      .params(uriParams, { message: 'Invalid resources/subscribe params' })
      .handle((raw, ctx) => {
        const params = raw as { uri: string };
        const sessionId = sessionIdOf(ctx);
        if (sessionId !== undefined) {
          this.#sessionSubscriptions.get(sessionId)?.add(params.uri);
        } else {
          const record =
            this.#recordBySignal.get(ctx.connectionSignal ?? ctx.signal) ??
            (this.#peers.size === 1 ? [...this.#peers][0] : undefined);
          if (record) record.subscriptions.add(params.uri);
        }
        return {};
      })
      .method('resources/unsubscribe')
      .params(uriParams, { message: 'Invalid resources/unsubscribe params' })
      .handle((raw, ctx) => {
        const params = raw as { uri: string };
        const sessionId = sessionIdOf(ctx);
        if (sessionId !== undefined) {
          this.#sessionSubscriptions.get(sessionId)?.delete(params.uri);
        } else {
          const record =
            this.#recordBySignal.get(ctx.connectionSignal ?? ctx.signal) ??
            (this.#peers.size === 1 ? [...this.#peers][0] : undefined);
          if (record) record.subscriptions.delete(params.uri);
        }
        return {};
      })
      .method('prompts/list')
      .params(...listParams)
      .handle(async (params) => this.#promptsListResult(listParamsOf(params)))
      .method('prompts/get')
      .params(promptGetParams, { message: 'Invalid prompts/get params' })
      .handle(async (raw, ctx) => {
        const params = raw as { name: string; arguments?: Record<string, unknown> | null };
        if (!this.#getPrompt) {
          throw new JsonRpcError(`Unknown prompt: ${params.name}`, INVALID_PARAMS);
        }
        const sid = sessionIdOf(ctx);
        return this.#getPrompt(params.name, params.arguments ?? {}, {
          signal: ctx.signal,
          ...(sid !== undefined ? { sessionId: sid } : {}),
        });
      });

    this.#http = httpSseServerTransport({
      service: this.#service,
      sessionHeader: 'mcp-session-id',
      initMethod: 'initialize',
      ...(opts.allowedOrigins !== undefined ? { allowedOrigins: opts.allowedOrigins } : {}),
      onSessionOpen: (id) => {
        this.#sessionSubscriptions.set(id, new Set());
      },
      onSessionClose: (id) => {
        this.#sessionSubscriptions.delete(id);
      },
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
        ...(tool.description !== undefined ? { description: tool.description } : {}),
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

  async #broadcast(
    method: string,
    params?: unknown,
    filters: {
      session?: (sessionId: string) => boolean;
      peer?: (record: McpPeerRecord) => boolean;
    } = {},
  ): Promise<void> {
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    });
    const peers = [...this.#peers].filter(
      (record) => !record.closed && (!filters.peer || filters.peer(record)),
    );
    await Promise.all([
      this.#http.broadcast(payload, filters.session),
      ...peers.map((record) => record.peer.notify(method, params)),
    ]);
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
    await this.#broadcast(
      'notifications/resources/updated',
      { uri },
      {
        session: (id) => this.#sessionSubscriptions.get(id)?.has(uri) === true,
        peer: (record) => record.subscriptions.has(uri),
      },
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
    const controller = new AbortController();
    const peer = new JsonRpcPeer(transport, this.#service, { signal: controller.signal });
    const record: McpPeerRecord = {
      peer,
      subscriptions: new Set(),
      closed: false,
    };
    this.#recordBySignal.set(controller.signal, record);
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
    return this.#http.handle;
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
