/**
 * internal:ai/mcp/client — Model Context Protocol client and Streamable HTTP
 * client transport binding.
 *
 * `MCPClient` connects over any `fino:jsonrpc` `Transport`, negotiates the
 * MCP 2025-06-18 `initialize` handshake, exposes remote tools as Fino `Tool`
 * instances, and answers server-initiated roots, sampling, and elicitation
 * requests.
 */
import {
  INVALID_REQUEST,
  JsonRpcError,
  JsonRpcPeer,
  JsonRpcService,
  METHOD_NOT_FOUND,
} from 'fino:jsonrpc';
import { httpTransport as jsonRpcHttpTransport } from 'fino:jsonrpc/transport';
import type { DisposableTransport } from 'fino:jsonrpc/transport';
import { Tool } from 'fino:ai/tool';
import { lazy } from 'fino:signals';
import type { ReadonlySignal } from 'fino:signals';
import {
  CLIENT_INFO,
  MCP_PROTOCOL_VERSION,
  elicitationParams,
  rootsListParams,
  samplingParams,
  uriParams,
} from 'internal:ai/mcp/types';
import type {
  HttpTransportOptions,
  MCPClientOptions,
  McpCallResult,
  McpElicitationRequest,
  McpListPage,
  McpListParams,
  McpPrompt,
  McpPromptResult,
  McpResource,
  McpResourceContent,
  McpResourceTemplate,
  McpSamplingRequest,
  McpToolDef,
} from 'internal:ai/mcp/types';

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
    this.#runBackgroundRefresh(this.#refreshTools(set));
    return () => {
      this.#toolSetters.delete(set);
    };
  });
  #resourcesSignal = lazy<McpResource[]>([], (set) => {
    this.#resourceSetters.add(set);
    this.#runBackgroundRefresh(this.#refreshResources(set));
    return () => {
      this.#resourceSetters.delete(set);
    };
  });
  #resourceTemplatesSignal = lazy<McpResourceTemplate[]>([], (set) => {
    this.#resourceTemplateSetters.add(set);
    this.#runBackgroundRefresh(this.#refreshResourceTemplates(set));
    return () => {
      this.#resourceTemplateSetters.delete(set);
    };
  });
  #promptsSignal = lazy<McpPrompt[]>([], (set) => {
    this.#promptSetters.add(set);
    this.#runBackgroundRefresh(this.#refreshPrompts(set));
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
        this.#runBackgroundRefresh(this.#refreshTools());
        await opts.onToolsChanged?.();
      })
      .method('notifications/resources/list_changed')
      .handle(async () => {
        this.#runBackgroundRefresh(
          Promise.all([this.#refreshResources(), this.#refreshResourceTemplates()]).then(() => {}),
        );
        await opts.onResourcesChanged?.();
      })
      .method('notifications/prompts/list_changed')
      .handle(async () => {
        this.#runBackgroundRefresh(this.#refreshPrompts());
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

  #runBackgroundRefresh(task: Promise<void>): void {
    void task.catch(() => {
      // Background signal refreshes are triggered by lazy activation and
      // server notifications; closed transports or server errors must not
      // leak as unhandled promise rejections.
    });
  }

  async #refreshTools(one?: (items: Tool[]) => void): Promise<void> {
    if (!this.#connected) return;
    if (!one && this.#toolSetters.size === 0) return;
    const items = await this.listTools();
    if (one) {
      if (this.#toolSetters.has(one)) one(items);
    } else {
      for (const set of this.#toolSetters) set(items);
    }
  }

  async #refreshResources(one?: (items: McpResource[]) => void): Promise<void> {
    if (!this.#connected) return;
    if (!one && this.#resourceSetters.size === 0) return;
    const items = await this.listResources();
    if (one) {
      if (this.#resourceSetters.has(one)) one(items);
    } else {
      for (const set of this.#resourceSetters) set(items);
    }
  }

  async #refreshResourceTemplates(one?: (items: McpResourceTemplate[]) => void): Promise<void> {
    if (!this.#connected) return;
    if (!one && this.#resourceTemplateSetters.size === 0) return;
    let items: McpResourceTemplate[];
    try {
      items = await this.listResourceTemplates();
    } catch (error) {
      if (error instanceof JsonRpcError && error.code === METHOD_NOT_FOUND) return;
      throw error;
    }
    if (one) {
      if (this.#resourceTemplateSetters.has(one)) one(items);
    } else {
      for (const set of this.#resourceTemplateSetters) set(items);
    }
  }

  async #refreshPrompts(one?: (items: McpPrompt[]) => void): Promise<void> {
    if (!this.#connected) return;
    if (!one && this.#promptSetters.size === 0) return;
    const items = await this.listPrompts();
    if (one) {
      if (this.#promptSetters.has(one)) one(items);
    } else {
      for (const set of this.#promptSetters) set(items);
    }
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
    const refreshes: Promise<void>[] = [];
    if (this.#toolSetters.size > 0) refreshes.push(this.#refreshTools().catch(() => {}));
    if (this.#resourceSetters.size > 0) refreshes.push(this.#refreshResources().catch(() => {}));
    if (this.#resourceTemplateSetters.size > 0) {
      refreshes.push(this.#refreshResourceTemplates().catch(() => {}));
    }
    if (this.#promptSetters.size > 0) refreshes.push(this.#refreshPrompts().catch(() => {}));
    if (refreshes.length > 0) await Promise.all(refreshes);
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
    this.#connected = false;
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
