/**
 * fino:commands/mcp — serve the workspace tools to an MCP client.
 *
 * `fino mcp` lets an MCP-compatible client — an editor, a desktop assistant,
 * another agent — use `fino:ai/tools` against one directory. It is a thin
 * binding: `createWorkspaceTools()` mounted on `mcpServer()` and served either
 * over this process's stdin and stdout with `streamTransport()`, or with
 * `--http` as a Streamable HTTP endpoint from `httpHandler()`. There is no
 * second server implementation behind either.
 *
 * ## Boundaries
 *
 * - Every tool is bounded by a filesystem grant of the workspace root
 *   (`--root`, default the current directory): reads and writes outside it
 *   are refused, and `shell` runs under the strict process sandbox with that
 *   root writable and network denied, failing closed where strict mode is
 *   unavailable.
 * - `docs_search` and `docs_show` serve documentation of the project, the
 *   Fino runtime, and the project's installed packages, as in `fino code`.
 *   They run `fino doc` under the same sandbox, writing only the project's
 *   `docs/` index and the shared docs cache.
 * - `--read-only` serves only `list_files`, `read_file`, `search_files` and
 *   the docs tools; `--no-shell` keeps the file-editing tools but omits
 *   `shell`.
 * - Tools run without fino's own approval step. MCP clients confirm tool
 *   calls themselves, and a client has no way to answer a fino approval
 *   suspension.
 * - Over HTTP every request must carry `Authorization: Bearer <token>`, where
 *   the token is `FINO_MCP_TOKEN` or, when that is unset, a random token
 *   printed at startup. Requests from a browser origin other than the
 *   endpoint's own are refused, and the server binds `127.0.0.1` unless
 *   `--host` says otherwise.
 *
 * Over stdio, stdout carries protocol traffic only and the command exits when
 * the client closes stdin or the process is interrupted. Over HTTP, stdout
 * reports the endpoint and the command serves until interrupted.
 *
 * ```sh
 * fino mcp --root ~/src/project
 * fino mcp --read-only
 * fino mcp --http --port 3090
 * ```
 */
import { resolve } from '../file/path.ts';
import { DiskFileSystem } from 'fino:file';
import { cwd, env, stdin, stdout } from '../process.ts';
import { Task } from '../task.ts';
import { createWorkspaceTools } from 'fino:ai/tools';
import { createDocsTools, resolveFinoToolHost } from 'internal:commands/code/fino-tools';
import { mcpServer, type MCPServer } from 'fino:ai/mcp';
import { streamTransport } from 'fino:jsonrpc/transport';
import { serveHttp, type HttpRequestHandler } from 'fino:net/http/server';
import { randomToken } from 'fino:security/random';
import { timingSafeEqualString } from '../internal/security/encoding.ts';
import { version } from 'internal:process';

const HTTP_PATH = '/mcp';
const DEFAULT_PORT = 3090;

async function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolveWait) => {
    signal.addEventListener('abort', () => resolveWait(), { once: true });
  });
}

/** Whether `header` is exactly `Bearer <token>`, compared without early exit. */
function hasBearer(header: string | null, token: string): boolean {
  const match = header === null ? null : /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match !== null && timingSafeEqualString(match[1]!, token);
}

/** Route `path` to the server's Streamable HTTP handler behind a bearer check. */
function authorizedEndpoint(
  server: MCPServer,
  path: string,
  token: string,
): (request: Request) => Promise<Response> {
  const handler = server.httpHandler();
  return async (request) => {
    if (new URL(request.url).pathname !== path) return new Response('Not found', { status: 404 });
    if (!hasBearer(request.headers.get('authorization'), token)) {
      return new Response('Unauthorized', {
        status: 401,
        headers: { 'www-authenticate': 'Bearer' },
      });
    }
    return handler(request);
  };
}

function httpPort(value: unknown): number {
  if (value === undefined) return DEFAULT_PORT;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 65535)
    throw new TypeError('fino mcp: --port must be an integer from 0 to 65535');
  return value;
}

function httpHost(value: unknown): string {
  if (value === undefined) return '127.0.0.1';
  if (typeof value !== 'string' || value.length === 0)
    throw new TypeError('fino mcp: --host must be a nonempty address');
  return value;
}

/** Serve the workspace tool set over MCP until the client disconnects or the command stops. */
const command = new Task({
  name: 'mcp',
  description: 'Serve the workspace tools to an MCP client over stdio or HTTP',
  outputMode: 'text',
  run: async function runMcpCommand(
    input: {
      root?: unknown;
      readOnly?: unknown;
      noShell?: unknown;
      http?: unknown;
      port?: unknown;
      host?: unknown;
    },
    ctx,
  ) {
    const http = input.http === true;
    if (!http && (input.port !== undefined || input.host !== undefined))
      throw new TypeError('fino mcp: --port and --host require --http');
    const port = http ? httpPort(input.port) : 0;
    const host = http ? httpHost(input.host) : '';
    const root = resolve(ctx.cwd ?? cwd(), input.root === undefined ? '.' : String(input.root));
    if (typeof input.root === 'string' && input.root.length === 0)
      throw new TypeError('fino mcp: --root must be a nonempty path');
    const stat = await new DiskFileSystem().stat(root).catch(() => null);
    if (!stat?.isDirectory()) throw new TypeError(`fino mcp: ${root} is not a directory`);
    const realRoot = await new DiskFileSystem().realpath(root);
    const tools = [
      ...createWorkspaceTools({
        cwd: realRoot,
        approval: 'never',
        writes: input.readOnly !== true,
        ...(input.noShell === true ? { shell: false as const } : {}),
      }),
      ...createDocsTools({ ...(await resolveFinoToolHost()), cwd: realRoot }),
    ];
    const server = mcpServer({ name: 'fino', version, tools });
    if (!http) {
      const transport = streamTransport({ input: stdin(), output: stdout(), close: 'input' });
      const served = server.serve(transport);
      await Promise.race([served, waitForAbort(ctx.signal)]);
      if (ctx.signal.aborted) await transport.close();
      return;
    }
    const configured = env.FINO_MCP_TOKEN;
    const token = configured === undefined || configured === '' ? randomToken() : configured;
    // The global Request/Response and the server's are the same classes at runtime.
    const endpoint = authorizedEndpoint(server, HTTP_PATH, token) as unknown as HttpRequestHandler;
    const listener = serveHttp({ port, hostname: host }, endpoint);
    try {
      await listener.ready;
      const shown = host.includes(':') ? `[${host}]` : host;
      const url = `http://${shown}:${listener.port}${HTTP_PATH}`;
      const generated = configured === undefined || configured === '';
      if (ctx.writer.mode === 'text') {
        await ctx.writer.writeText(
          `fino mcp serving on ${url}\n${generated ? `token: ${token}\n` : ''}`,
        );
      }
      await waitForAbort(ctx.signal);
    } finally {
      await listener.close();
    }
  },
  cli: {
    options: [
      {
        flags: '--root',
        type: 'string',
        description: 'Workspace directory the tools are bounded to (default: current directory)',
      },
      {
        flags: '--read-only',
        name: 'readOnly',
        type: 'boolean',
        description: 'Serve only list_files, read_file, search_files and the docs tools',
      },
      {
        flags: '--no-shell',
        name: 'noShell',
        type: 'boolean',
        description: 'Omit the sandboxed shell tool',
      },
      {
        flags: '--http',
        type: 'boolean',
        description: 'Serve Streamable HTTP instead of stdio',
      },
      {
        flags: '--port',
        type: 'number',
        description: `Port for --http, 0 for any free port (default ${DEFAULT_PORT})`,
      },
      {
        flags: '--host',
        type: 'string',
        description: 'Address for --http to bind (default 127.0.0.1)',
      },
    ],
  },
});

export { command as default };
