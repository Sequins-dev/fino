/**
 * Benchmarks for fino:ai/mcp (`MCPServer` + `MCPClient` over in-memory JSON-RPC).
 *
 * Covers `listTools`, `tool.invoke()` (`tools/call` with `fino:validate`
 * parameter validation), and batch concurrent tool invocations over
 * `memoryTransportPair()`.
 *
 * Run with: ./target/release/fino bench benchmarks/ai/mcp.bench.ts
 */
import { mcpClient, mcpServer, memoryTransportPair } from 'fino:ai/mcp';
import { tool } from 'fino:ai/tool';
import type { Task, TaskRunContext } from 'fino:task';
import { v } from 'fino:validate';
import { bench } from 'fino:bench';

const TOOL_CTX: TaskRunContext = {
  signal: new AbortController().signal,
  toolCallId: 'bench-call',
  step: 0,
  runId: 'bench-run',
  messages: [],
  suspend() {
    throw new Error('suspend not used in benchmark');
  },
};

async function setupMcpPair() {
  const [clientTransport, serverTransport] = memoryTransportPair();
  const server = mcpServer({
    name: 'bench-mcp',
    tools: [
      tool({
        name: 'add',
        description: 'Add two numbers.',
        parameters: v.object({ a: v.number(), b: v.number() }),
        execute: async ({ a, b }: { a: number; b: number }) => String(a + b),
      }) as unknown as Task,
      tool({
        name: 'echo',
        description: 'Echo a payload string.',
        parameters: v.object({ text: v.string() }),
        execute: async ({ text }: { text: string }) => text,
      }) as unknown as Task,
    ],
  });
  const serverTask = server.serve(serverTransport);
  const client = mcpClient({ transport: clientTransport });
  await client.connect();
  const tools = await client.listTools();
  const addTool = tools.find((t) => t.name === 'add')!;
  const echoTool = tools.find((t) => t.name === 'echo')!;
  return {
    client,
    addTool,
    echoTool,
    serverTask,
    async close() {
      await client.close();
      await serverTask.catch(() => {});
    },
  };
}

const PAYLOAD_1K = 'mcp-tool-argument-'.repeat(58);

bench('ai/mcp in-memory JSON-RPC dispatch', (b) => {
  b.measure('MCPClient.listTools()', {
    setup: setupMcpPair,
    fn: ({ client }) => client.listTools(),
    teardown: (ctx) => ctx.close(),
  });

  b.measure('tools/call small validated args', {
    setup: setupMcpPair,
    fn: ({ addTool }) => addTool.invoke({ a: 19, b: 23 }, TOOL_CTX),
    teardown: (ctx) => ctx.close(),
  });

  b.measure('tools/call 1KiB string arg', {
    setup: setupMcpPair,
    fn: ({ echoTool }) => echoTool.invoke({ text: PAYLOAD_1K }, TOOL_CTX),
    teardown: (ctx) => ctx.close(),
  });

  b.measure('tools/call 16 concurrent calls', {
    setup: setupMcpPair,
    fn: ({ addTool }) =>
      Promise.all(
        Array.from({ length: 16 }, (_, i) => addTool.invoke({ a: i, b: i + 1 }, TOOL_CTX)),
      ),
    teardown: (ctx) => ctx.close(),
  });
});
