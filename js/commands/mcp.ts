/**
 * fino:commands/mcp — serve the workspace tools to an MCP client over stdio.
 *
 * `fino mcp` lets an MCP-compatible client — an editor, a desktop assistant,
 * another agent — use `fino:ai/tools` against one directory. It is a thin
 * binding: `createWorkspaceTools()` mounted on `mcpServer()` and served over
 * this process's stdin and stdout with `streamTransport()`. There is no
 * second server implementation behind it.
 *
 * ## Boundaries
 *
 * - Every tool is bounded by a filesystem grant of the workspace root
 *   (`--root`, default the current directory): reads and writes outside it
 *   are refused, and `shell` runs under the strict process sandbox with that
 *   root writable and network denied, failing closed where strict mode is
 *   unavailable.
 * - `--read-only` serves only `list_files`, `read_file` and `search_files`;
 *   `--no-shell` keeps the file-editing tools but omits `shell`.
 * - Tools run without fino's own approval step. MCP clients confirm tool
 *   calls themselves, and a client has no way to answer a fino approval
 *   suspension.
 *
 * stdout carries protocol traffic only. The command exits when the client
 * closes stdin or the process is interrupted.
 *
 * ```sh
 * fino mcp --root ~/src/project
 * fino mcp --read-only
 * ```
 */
import { resolve } from '../file/path.ts';
import { DiskFileSystem } from 'fino:file';
import { cwd, stdin, stdout } from '../process.ts';
import { Task } from '../task.ts';
import { createWorkspaceTools } from 'fino:ai/tools';
import { mcpServer, streamTransport } from 'fino:ai/mcp';
import { version } from 'internal:process';

async function waitForAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolveWait) => {
    signal.addEventListener('abort', () => resolveWait(), { once: true });
  });
}

/** Serve the workspace tool set over MCP stdio until the client disconnects. */
const command = new Task({
  name: 'mcp',
  description: 'Serve the workspace tools to an MCP client over stdio',
  outputMode: 'text',
  run: async function runMcpCommand(
    input: { root?: unknown; readOnly?: unknown; noShell?: unknown },
    ctx,
  ) {
    const root = resolve(ctx.cwd ?? cwd(), input.root === undefined ? '.' : String(input.root));
    if (typeof input.root === 'string' && input.root.length === 0)
      throw new TypeError('fino mcp: --root must be a nonempty path');
    const stat = await new DiskFileSystem().stat(root).catch(() => null);
    if (!stat?.isDirectory()) throw new TypeError(`fino mcp: ${root} is not a directory`);
    const realRoot = await new DiskFileSystem().realpath(root);
    const tools = createWorkspaceTools({
      cwd: realRoot,
      approval: 'never',
      writes: input.readOnly !== true,
      ...(input.noShell === true ? { shell: false as const } : {}),
    });
    const server = mcpServer({ name: 'fino', version, tools });
    const transport = streamTransport({ input: stdin(), output: stdout(), close: 'input' });
    const served = server.serve(transport);
    await Promise.race([served, waitForAbort(ctx.signal)]);
    if (ctx.signal.aborted) await transport.close();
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
        description: 'Serve only list_files, read_file and search_files',
      },
      {
        flags: '--no-shell',
        name: 'noShell',
        type: 'boolean',
        description: 'Omit the sandboxed shell tool',
      },
    ],
  },
});

export { command as default };
