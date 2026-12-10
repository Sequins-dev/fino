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
 * `fino:jsonrpc/transport` (stdio and stream framing, server-side
 * `httpSseServerTransport()`, legacy HTTP+SSE, MessagePort/Realm/WebSocket
 * messages, and in-memory pairs) and re-exports the client carriers here;
 * `httpTransport()` binds the generic HTTP transport to MCP's Streamable HTTP
 * session and version headers. Applications can provide custom transports for
 * nonstandard deployment environments.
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
export type { Transport } from 'fino:jsonrpc';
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
export { MCPClient, httpTransport, mcpClient } from 'internal:ai/mcp/client';
export { MCPServer, mcpServer, mountMcp } from 'internal:ai/mcp/server';
export type {
  HttpTransportOptions,
  MCPClientOptions,
  MCPRouteMethod,
  MCPRouteTarget,
  MCPServerContext,
  MCPServerOptions,
  McpContent,
  McpElicitationRequest,
  McpElicitationResult,
  McpListPage,
  McpListParams,
  McpPrompt,
  McpPromptArgument,
  McpPromptMessage,
  McpPromptResult,
  McpResource,
  McpResourceContent,
  McpResourceTemplate,
  McpRoot,
  McpSamplingRequest,
  McpSamplingResult,
} from 'internal:ai/mcp/types';
