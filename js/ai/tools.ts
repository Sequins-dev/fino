/**
 * fino:ai/tools — workspace file and shell tools for coding agents, bounded by explicit grants.
 *
 * `fino:ai/tool` defines one tool; this module ships the set a coding agent
 * needs to work in a project: `list_files`, `read_file` and `search_files`,
 * plus the mutating `write_file`, `edit_file` and `shell`. Each is an ordinary
 * `Tool`, so the set can be handed to an `Agent`, mounted on an MCP server, or
 * invoked directly.
 *
 * ## Grants
 *
 * Every tool reaches files only through a `ScopedFileSystem`
 * (`fino:file/scoped`) built from a `SandboxFilesystemGrant`, the same grant shape
 * `fino:ai/sandbox` uses, checked by the same canonical-path rule. Relative
 * paths resolve against `cwd`. Reads must resolve, after following links,
 * beneath a read root; writes and edits beneath a write root. The default
 * grant is `cwd` for both. Pass `filesystem` to widen it (a neighbouring
 * checkout, a scratch directory) or narrow it (`write: []` for a read-only
 * set). The check bounds what a model asks for; it is not a defence against a
 * hostile local process racing the filesystem.
 *
 * `shell` runs `/bin/sh -c` under the runtime's strict process sandbox, with
 * the same read and write roots, read-only system roots (`/bin`, `/usr` and
 * the like, adjustable through `systemRoots`), and all network access denied.
 * Toolchains installed elsewhere, such as Homebrew or Xcode command-line
 * tools, need their directories in the read grant. Where a strict
 * backend is unavailable the tool fails closed and reports why rather than
 * running unconfined. A caller that wants a different policy, including
 * granting network access or choosing `bestEffort`, passes `sandbox`
 * explicitly. Commands see only the environment variables in `environment`,
 * which defaults to `PATH`, `HOME`, `LANG` and `TERM` from this process.
 *
 * `commandTool()` is the mechanism under `shell`: it turns any program and an
 * argument shape into a tool with the same sandbox, timeout, cancellation and
 * capped-output contract, running the program directly from an argument
 * vector rather than through a shell. Use it to give an agent a narrow,
 * typed command (`git status`, a project's test runner) instead of `shell`.
 *
 * ## Approval and limits
 *
 * Mutating tools declare `requiresApproval` unless `approval` is `'never'`,
 * so a `Session` suspends for a human decision before they run. Outputs are
 * capped (48 000 characters per result, 2 000 lines per read, 500 listed
 * paths, 200 search matches) so one call cannot flood a context window, and
 * each cap is reported in the result so the model can page or narrow.
 *
 * ```ts no_run
 * import { agent } from 'fino:ai/agent';
 * import { openai } from 'fino:ai/model';
 * import { createWorkspaceTools } from 'fino:ai/tools';
 *
 * const coder = agent({
 *   model: openai({ model: 'gpt-4o' }),
 *   tools: createWorkspaceTools({
 *     cwd: '/repo',
 *     filesystem: { read: ['/repo', '/opt/homebrew'], write: ['/repo'] },
 *   }),
 * });
 * ```
 */
import type { Tool } from 'fino:ai/tool';
import type { SandboxFilesystemGrant } from 'fino:ai/sandbox';
import { v } from 'fino:validate';
import { DiskFileSystem, Glob } from 'fino:file';
import { dirname, isAbsolute, join, relative, resolve } from 'fino:file/path';
import { env, os, Process, SIGKILL, type ProcessSandboxOptions } from 'fino:process';
import { FileSystemScopeError, ScopedFileSystem } from 'fino:file/scoped';
import { defineTool } from 'internal:ai/define-tool';
import { onAbort } from 'internal:abort';

/**
 * Options shared by every workspace tool.
 *
 * ```ts no_run
 * import { readFileTool } from 'fino:ai/tools';
 *
 * const read = readFileTool({ cwd: '/repo', filesystem: { read: ['/repo'] } });
 * ```
 */
export interface WorkspaceToolOptions {
  /** Absolute workspace root that relative tool paths resolve against. */
  cwd: string;
  /**
   * Roots the tools may read and write. Defaults to `cwd` for both; an
   * explicit grant is used exactly as given, so omit `write` for read-only.
   */
  filesystem?: SandboxFilesystemGrant;
  /**
   * `'mutations'` (the default) marks `write_file`, `edit_file` and `shell`
   * with `requiresApproval`; `'never'` runs them without suspending.
   */
  approval?: 'mutations' | 'never';
}

/**
 * Options for `shellTool()`.
 *
 * ```ts no_run
 * import { shellTool } from 'fino:ai/tools';
 *
 * const shell = shellTool({ cwd: '/repo', environment: { PATH: '/usr/bin:/bin' } });
 * ```
 */
export interface ShellToolOptions extends WorkspaceToolOptions {
  /**
   * Complete environment for commands. Defaults to `PATH`, `HOME`, `LANG` and
   * `TERM` copied from this process when set.
   */
  environment?: Record<string, string>;
  /**
   * Process sandbox policy, replacing the default derived from `filesystem`
   * (strict mode, read and write roots, all network denied).
   */
  sandbox?: ProcessSandboxOptions;
  /**
   * Read-only system roots added to the default policy so commands can find
   * and load system binaries. Defaults to `/bin`, `/sbin`, `/usr` and
   * `/private/etc` on macOS, plus `/lib`, `/lib64` and `/etc` on Linux; roots
   * missing on the host are skipped. Ignored when `sandbox` is given.
   */
  systemRoots?: string[];
  /** Longest timeout a call may request, in milliseconds. Defaults to 600 000. */
  maxTimeoutMs?: number;
}

/**
 * Options for `createWorkspaceTools()`.
 *
 * ```ts no_run
 * import { createWorkspaceTools, type WorkspaceToolsOptions } from 'fino:ai/tools';
 *
 * const planning: WorkspaceToolsOptions = { cwd: '/repo', writes: false };
 * const tools = createWorkspaceTools(planning);
 * ```
 */
export interface WorkspaceToolsOptions extends WorkspaceToolOptions {
  /** Include `write_file`, `edit_file` and `shell`. Defaults to `true`. */
  writes?: boolean;
  /** Shell-specific options, or `false` to omit `shell` from a writable set. */
  shell?:
    | Pick<ShellToolOptions, 'environment' | 'sandbox' | 'systemRoots' | 'maxTimeoutMs'>
    | false;
}

const MAX_OUTPUT_CHARS = 48_000;
const MAX_FILE_LINES = 2_000;
const MAX_LINE_CHARS = 500;
const MAX_LIST_ENTRIES = 500;
const MAX_SEARCH_MATCHES = 200;
const MAX_SEARCH_FILE_BYTES = 1_048_576;
const MAX_PROCESS_BYTES = 1_048_576;
const DEFAULT_SHELL_TIMEOUT_MS = 120_000;
// How long output pipes may keep draining after the shell exits.
const PIPE_DRAIN_MS = 1_000;
const SKIP_DIRS = new Set(['.git', '.fino', 'node_modules', 'target', 'dist', 'build', 'coverage']);

const fs = new DiskFileSystem();
const decoder = new TextDecoder();
const encoder = new TextEncoder();

interface Workspace {
  cwd: string;
  files: ScopedFileSystem;
  approval: boolean;
}

function workspace(opts: WorkspaceToolOptions): Workspace {
  if (typeof opts?.cwd !== 'string' || !isAbsolute(opts.cwd)) {
    throw new TypeError('workspace tools require an absolute cwd');
  }
  const cwd = resolve(opts.cwd).toString();
  const approval = opts.approval ?? 'mutations';
  if (approval !== 'mutations' && approval !== 'never') {
    throw new TypeError("approval must be 'mutations' or 'never'");
  }
  return {
    cwd,
    files: new ScopedFileSystem({ ...(opts.filesystem ?? { read: [cwd], write: [cwd] }), cwd }),
    approval: approval === 'mutations',
  };
}

function failure(content: string) {
  return { content, isError: true as const };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function truncate(text: string, limit = MAX_OUTPUT_CHARS): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}\n[output truncated at ${limit} characters]`;
}

function clip(line: string): string {
  return line.length > MAX_LINE_CHARS ? line.slice(0, MAX_LINE_CHARS) + '…' : line;
}

function display(ws: Workspace, path: string): string {
  const rel = relative(ws.cwd, path).toString();
  return rel.length > 0 && !rel.startsWith('..') ? rel : path;
}

/** Resolve a readable path, or describe why not. */
async function readablePath(ws: Workspace, path: string): Promise<string | { error: string }> {
  try {
    return await ws.files.resolve(path, 'read');
  } catch (error) {
    if (error instanceof FileSystemScopeError) {
      return { error: error.message.replace(error.path, path) };
    }
    return { error: `Cannot read ${path}: ${message(error)}` };
  }
}

/** Resolve a writable path, or describe why not. */
async function writablePath(ws: Workspace, path: string): Promise<string | { error: string }> {
  try {
    return await ws.files.resolve(path, 'write');
  } catch (error) {
    if (error instanceof FileSystemScopeError) {
      return { error: error.message.replace(error.path, path) };
    }
    return { error: `Cannot write ${path}: ${message(error)}` };
  }
}

/**
 * Build `list_files`: glob for file paths beneath `cwd`.
 *
 * The walk goes through the workspace scope, so directories outside the read
 * roots are never listed and matches outside them are omitted. Results are sorted, reported
 * relative to `cwd`, and capped at 500 entries. Read-only.
 *
 * ```ts no_run
 * import { listFilesTool } from 'fino:ai/tools';
 *
 * const list = listFilesTool({ cwd: '/repo' });
 * ```
 */
export function listFilesTool(opts: WorkspaceToolOptions): Tool {
  const ws = workspace(opts);
  return defineTool({
    name: 'list_files',
    description:
      'List files matching a glob pattern relative to the project root, e.g. "js/**/*.ts". ' +
      'Prefer specific patterns; "**" walks everything including build output. Read-only.',
    parameters: v.object({
      pattern: v.string().describe('Glob pattern; ** matches across path segments'),
    }),
    execute: async ({ pattern }: { pattern: string }, ctx) => {
      const paths: string[] = [];
      let truncated = false;
      try {
        for await (const entry of ws.files.glob(pattern, { cwd: ws.cwd, onlyFiles: true })) {
          ctx.signal.throwIfAborted();
          const absolute = resolve(ws.cwd, entry.path.toString()).toString();
          if (typeof (await readablePath(ws, absolute)) !== 'string') continue;
          if (paths.length >= MAX_LIST_ENTRIES) {
            truncated = true;
            break;
          }
          paths.push(display(ws, absolute));
        }
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        return failure(`Cannot list ${pattern}: ${message(error)}`);
      }
      if (paths.length === 0) return `No files match ${pattern}`;
      paths.sort();
      return paths.join('\n') + (truncated ? `\n[truncated at ${MAX_LIST_ENTRIES} entries]` : '');
    },
  });
}

/**
 * Build `read_file`: read a text file with line numbers.
 *
 * Long lines are clipped to 500 characters, a page is at most 2 000 lines,
 * and the result names the offset to continue from. Read-only.
 *
 * ```ts no_run
 * import { readFileTool } from 'fino:ai/tools';
 *
 * const read = readFileTool({ cwd: '/repo' });
 * ```
 */
export function readFileTool(opts: WorkspaceToolOptions): Tool {
  const ws = workspace(opts);
  return defineTool({
    name: 'read_file',
    description:
      'Read a text file with line numbers. Use offset/limit to page through large files. Read-only.',
    parameters: v.object({
      path: v.string().describe('File path, relative to the project root or absolute'),
      offset: v.integer().min(1).optional().describe('1-based first line to read'),
      limit: v.integer().min(1).optional().describe(`Line count, at most ${MAX_FILE_LINES}`),
    }),
    execute: async ({
      path,
      offset = 1,
      limit = MAX_FILE_LINES,
    }: {
      path: string;
      offset?: number;
      limit?: number;
    }) => {
      const target = await readablePath(ws, path);
      if (typeof target !== 'string') return failure(target.error);
      let text: string;
      try {
        text = decoder.decode(await ws.files.readFile(target));
      } catch (error) {
        return failure(`Cannot read ${path}: ${message(error)}`);
      }
      const lines = text.split('\n');
      if (offset > lines.length) {
        return failure(`${path} has ${lines.length} lines; offset ${offset} is past the end`);
      }
      const start = offset - 1;
      const slice = lines.slice(start, start + Math.min(limit, MAX_FILE_LINES));
      const numbered = slice.map(
        (line, index) => `${String(start + index + 1).padStart(5)}\t${clip(line)}`,
      );
      const remaining = lines.length - (start + slice.length);
      const suffix =
        remaining > 0
          ? `\n[${remaining} more lines; continue with offset=${start + slice.length + 1}]`
          : '';
      return truncate(numbered.join('\n') + suffix);
    },
  });
}

/**
 * Walk regular files beneath `dir` in name order, without following links or
 * entering skipped dirs. Sorting makes results independent of directory order.
 * A file `dir` yields itself. Subdirectories that cannot be read are skipped
 * rather than ending the walk.
 */
async function* walkFiles(
  files: ScopedFileSystem,
  dir: string,
  signal: AbortSignal,
  top = true,
): AsyncGenerator<string> {
  if (top && (await files.stat(dir)).isFile()) {
    yield dir;
    return;
  }
  let entries: Awaited<ReturnType<ScopedFileSystem['readdir']>>;
  try {
    entries = await files.readdir(dir);
  } catch (error) {
    const code = (error as { code?: string } | null)?.code;
    if (
      !top &&
      (code === 'EACCES' || code === 'EPERM') &&
      !(error instanceof FileSystemScopeError)
    ) {
      return;
    }
    throw error;
  }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    signal.throwIfAborted();
    const path = join(dir, entry.name).toString();
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) yield* walkFiles(files, path, signal, false);
    } else if (entry.isFile()) {
      yield path;
    }
  }
}

/**
 * Build `search_files`: grep beneath a directory with a regular expression.
 *
 * The walk starts at `path` (default `cwd`), which must be beneath a read
 * root; a file `path` searches just that file. It never follows links, so
 * it cannot leave that directory, skips subdirectories it cannot read, and
 * skips VCS metadata and common build output, files over 1 MiB, and files
 * with NUL bytes in their first 4 KiB. Results are capped at 200 matches.
 * Read-only.
 *
 * ```ts no_run
 * import { searchFilesTool } from 'fino:ai/tools';
 *
 * const search = searchFilesTool({ cwd: '/repo' });
 * ```
 */
export function searchFilesTool(opts: WorkspaceToolOptions): Tool {
  const ws = workspace(opts);
  return defineTool({
    name: 'search_files',
    description:
      'Search files line by line with a regular expression, like grep. Skips .git, ' +
      'node_modules, target, dist, build, coverage, large files, and binary files. ' +
      'Returns path:line: text matches. Read-only.',
    parameters: v.object({
      pattern: v.string().describe('JavaScript regular expression source'),
      path: v.string().optional().describe('Directory to search; defaults to the project root'),
      glob: v
        .string()
        .optional()
        .describe('Only search paths (relative to the project root) matching this glob'),
      ignoreCase: v.boolean().optional().describe('Case-insensitive matching'),
    }),
    execute: async (
      {
        pattern,
        path = '.',
        glob,
        ignoreCase = false,
      }: { pattern: string; path?: string; glob?: string; ignoreCase?: boolean },
      ctx,
    ) => {
      let re: RegExp;
      try {
        re = new RegExp(pattern, ignoreCase ? 'i' : undefined);
      } catch (error) {
        return failure(`Invalid pattern: ${message(error)}`);
      }
      const root = await readablePath(ws, path);
      if (typeof root !== 'string') return failure(root.error);
      const filter = glob ? new Glob(glob) : null;
      const matches: string[] = [];
      let truncated = false;
      try {
        for await (const file of walkFiles(ws.files, root, ctx.signal)) {
          const shown = display(ws, file);
          if (filter && !filter.test(shown)) continue;
          let bytes: Uint8Array;
          try {
            if ((await ws.files.stat(file)).size > MAX_SEARCH_FILE_BYTES) continue;
            bytes = await ws.files.readFile(file);
          } catch {
            continue;
          }
          if (bytes.subarray(0, 4096).includes(0)) continue;
          const lines = decoder.decode(bytes).split('\n');
          for (let index = 0; index < lines.length; index++) {
            if (!re.test(lines[index]!)) continue;
            if (matches.length >= MAX_SEARCH_MATCHES) {
              truncated = true;
              break;
            }
            matches.push(`${shown}:${index + 1}: ${clip(lines[index]!).trim()}`);
          }
          if (truncated) break;
        }
      } catch (error) {
        if (ctx.signal.aborted) throw error;
        return failure(`Cannot search ${path}: ${message(error)}`);
      }
      if (matches.length === 0) return `No matches for /${pattern}/`;
      return truncate(
        matches.join('\n') + (truncated ? `\n[truncated at ${MAX_SEARCH_MATCHES} matches]` : ''),
      );
    },
  });
}

/** Create `dir` and any missing parents. */
async function makeDirectories(files: ScopedFileSystem, dir: string): Promise<void> {
  try {
    if ((await files.stat(dir)).isDirectory()) return;
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') throw error;
  }
  const parent = dirname(dir).toString();
  if (parent !== dir) await makeDirectories(files, parent);
  try {
    await files.mkdir(dir);
  } catch (error) {
    if ((error as { code?: string }).code !== 'EEXIST') throw error;
  }
}

/**
 * Build `write_file`: create or overwrite one file beneath a write root.
 *
 * Missing parent directories are created. Requires approval unless `approval`
 * is `'never'`.
 *
 * ```ts no_run
 * import { writeFileTool } from 'fino:ai/tools';
 *
 * const write = writeFileTool({ cwd: '/repo' });
 * ```
 */
export function writeFileTool(opts: WorkspaceToolOptions): Tool {
  const ws = workspace(opts);
  return defineTool({
    name: 'write_file',
    description:
      'Create or overwrite one file with the given content, creating parent directories as ' +
      'needed. Prefer edit_file for small changes to existing files.',
    parameters: v.object({
      path: v.string().describe('File path, relative to the project root or absolute'),
      content: v.string().describe('Full new file content'),
    }),
    risk: 'writes files',
    sideEffects: true,
    requiresApproval: ws.approval,
    execute: async ({ path, content }: { path: string; content: string }) => {
      const target = await writablePath(ws, path);
      if (typeof target !== 'string') return failure(target.error);
      try {
        await makeDirectories(ws.files, dirname(target).toString());
        await ws.files.writeFile(target, encoder.encode(content));
      } catch (error) {
        return failure(`Cannot write ${path}: ${message(error)}`);
      }
      return `Wrote ${content.length} characters to ${path}`;
    },
  });
}

/**
 * Build `edit_file`: replace exact text in one existing file beneath a write root.
 *
 * `oldText` must match exactly once unless `replaceAll` is set, so an
 * ambiguous edit fails instead of guessing. Requires approval unless
 * `approval` is `'never'`.
 *
 * ```ts no_run
 * import { editFileTool } from 'fino:ai/tools';
 *
 * const edit = editFileTool({ cwd: '/repo' });
 * ```
 */
export function editFileTool(opts: WorkspaceToolOptions): Tool {
  const ws = workspace(opts);
  return defineTool({
    name: 'edit_file',
    description:
      'Replace text in one file. oldText must match exactly once unless replaceAll is set; ' +
      'include enough surrounding context to make it unique.',
    parameters: v.object({
      path: v.string().describe('File path, relative to the project root or absolute'),
      oldText: v.string().describe('Exact text to replace'),
      newText: v.string().describe('Replacement text'),
      replaceAll: v.boolean().optional().describe('Replace every occurrence'),
    }),
    risk: 'writes files',
    sideEffects: true,
    requiresApproval: ws.approval,
    execute: async ({
      path,
      oldText,
      newText,
      replaceAll = false,
    }: {
      path: string;
      oldText: string;
      newText: string;
      replaceAll?: boolean;
    }) => {
      if (oldText.length === 0) return failure('oldText must not be empty');
      const target = await writablePath(ws, path);
      if (typeof target !== 'string') return failure(target.error);
      let text: string;
      try {
        text = decoder.decode(await ws.files.readFile(target));
      } catch (error) {
        return failure(`Cannot read ${path}: ${message(error)}`);
      }
      const parts = text.split(oldText);
      const count = parts.length - 1;
      if (count === 0) return failure(`oldText not found in ${path}`);
      if (count > 1 && !replaceAll) {
        return failure(`oldText matches ${count} times in ${path}; add context or set replaceAll`);
      }
      // Split/join avoids String.replace's `$` substitution patterns in newText.
      const next = replaceAll
        ? parts.join(newText)
        : parts[0] + newText + parts.slice(1).join(oldText);
      try {
        await ws.files.writeFile(target, encoder.encode(next));
      } catch (error) {
        return failure(`Cannot write ${path}: ${message(error)}`);
      }
      const replaced = replaceAll ? count : 1;
      return `Edited ${path} (${replaced} replacement${replaced === 1 ? '' : 's'})`;
    },
  });
}

/**
 * Collect a stream, keeping at most `limit` bytes and counting the rest.
 * Reading stops once `released` settles, so a descendant that inherited the
 * pipe cannot hold the call open after the shell itself has exited.
 */
async function collectCapped(
  source: AsyncIterable<Uint8Array>,
  limit: number,
  released: Promise<void>,
) {
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let dropped = 0;
  let abandoned = false;
  const iterator = source[Symbol.asyncIterator]();
  const stop = released.then(() => null);
  for (;;) {
    const next = await Promise.race([iterator.next(), stop]);
    if (next === null) {
      abandoned = true;
      void iterator.return?.()?.catch?.(() => {});
      break;
    }
    if (next.done) break;
    const chunk = next.value;
    const room = limit - kept;
    if (room > 0) {
      const part = chunk.byteLength <= room ? chunk : chunk.subarray(0, room);
      chunks.push(part.slice());
      kept += part.byteLength;
    }
    dropped += chunk.byteLength - Math.min(chunk.byteLength, Math.max(room, 0));
  }
  const bytes = new Uint8Array(kept);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text = decoder.decode(bytes).trimEnd();
  if (dropped > 0) text += `\n[${dropped} more bytes discarded]`;
  if (abandoned) text += `\n[stopped reading output ${PIPE_DRAIN_MS} ms after the shell exited]`;
  return text;
}

function defaultEnvironment(): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const name of ['PATH', 'HOME', 'LANG', 'TERM']) {
    const value = env[name];
    if (value !== undefined) environment[name] = value;
  }
  return environment;
}

const SYSTEM_ROOTS =
  os === 'darwin'
    ? ['/bin', '/sbin', '/usr', '/private/etc']
    : ['/bin', '/sbin', '/usr', '/lib', '/lib64', '/etc'];

async function existing(roots: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const root of roots) {
    if (
      await fs.stat(root).then(
        () => true,
        () => false,
      )
    )
      found.push(root);
  }
  return found;
}

/** The strict default: granted roots plus system roots, no network in either direction. */
async function defaultSandbox(
  files: ScopedFileSystem,
  systemRoots: readonly string[],
): Promise<ProcessSandboxOptions> {
  const deny = [{ action: 'deny' as const, destination: '*' }];
  return {
    mode: 'strict',
    filesystem: {
      readonly: [...(await existing([...systemRoots, ...files.readRoots]))],
      writable: [...(await existing(files.writeRoots))],
    },
    network: { outbound: deny, inbound: deny },
  };
}

/**
 * Options for `commandTool()`: the shell options plus the command's name,
 * description, arguments and argument vector.
 *
 * ```ts no_run
 * import { commandTool, type CommandToolOptions } from 'fino:ai/tools';
 * import { v } from 'fino:validate';
 *
 * const options: CommandToolOptions<{ path: string }> = {
 *   cwd: '/repo',
 *   name: 'word_count',
 *   description: 'Count the lines, words and bytes in a project file.',
 *   parameters: { path: v.string().describe('File path relative to the project root') },
 *   command: ({ path }) => ['/usr/bin/wc', '--', path],
 *   mutates: false,
 * };
 * const wordCount = commandTool(options);
 * ```
 */
export interface CommandToolOptions<Args extends object> extends ShellToolOptions {
  /** Tool name shown to the model. */
  name: string;
  /** What the command does and when to use it. */
  description: string;
  /**
   * Property shape of the call arguments, as passed to `v.object()`. The tool
   * adds an optional `timeoutMs` property, so the shape may not declare one.
   */
  parameters?: Record<string, unknown>;
  /**
   * Argument vector for one validated call, or a promise of one. The first
   * element is the absolute path of the program; it is run directly, not
   * through a shell. Throwing (or rejecting) refuses the call with the error
   * message as its result.
   */
  command: (args: Args) => string[] | Promise<string[]>;
  /**
   * Whether a call may change files or run project code. Mutating tools are
   * marked with side effects and, unless `approval` is `'never'`,
   * `requiresApproval`. Defaults to `true`.
   */
  mutates?: boolean;
  /** Risk category for approval UIs. Defaults to `'executes commands'`. */
  risk?: string;
}

/**
 * Build a tool that runs one program from `cwd` under the strict process
 * sandbox, with arguments derived from the call.
 *
 * The program runs directly from the argument vector `command` returns, with
 * the grant's read and write roots, read-only `systemRoots`, no network
 * access, and only `environment` (or under `sandbox` when given). It is killed
 * on timeout or run cancellation. Descendants it started are not, because the
 * runtime has no process-group kill yet, but the tool stops reading their
 * output 1 s after the program exits, so a background process cannot hold a
 * call open. The result reports the exit code and capped stdout and stderr; a
 * non-zero exit, a timeout, an invalid argument vector, or a sandbox that
 * cannot be enforced is an error result.
 *
 * ```ts no_run
 * import { commandTool } from 'fino:ai/tools';
 *
 * const status = commandTool<Record<string, never>>({
 *   cwd: '/repo',
 *   name: 'git_status',
 *   description: 'Show the working tree status.',
 *   command: () => ['/usr/bin/git', 'status', '--short'],
 *   mutates: false,
 * });
 * ```
 */
export function commandTool<Args extends object>(opts: CommandToolOptions<Args>): Tool {
  const ws = workspace(opts);
  if (typeof opts.name !== 'string' || opts.name.length === 0) {
    throw new TypeError('commandTool requires a name');
  }
  if (typeof opts.command !== 'function') {
    throw new TypeError('commandTool requires a command function');
  }
  const shape = opts.parameters ?? {};
  if (Object.hasOwn(shape, 'timeoutMs')) {
    throw new TypeError('commandTool parameters may not declare timeoutMs');
  }
  const environment = { ...(opts.environment ?? defaultEnvironment()) };
  const systemRoots = opts.systemRoots ?? SYSTEM_ROOTS;
  if (!Array.isArray(systemRoots) || systemRoots.some((root) => !isAbsolute(root))) {
    throw new TypeError('systemRoots must be absolute paths');
  }
  // Resolved per call so roots created after construction are honoured.
  const policy = async () => opts.sandbox ?? defaultSandbox(ws.files, systemRoots);
  const maxTimeoutMs = opts.maxTimeoutMs ?? 600_000;
  if (!Number.isSafeInteger(maxTimeoutMs) || maxTimeoutMs < 1) {
    throw new RangeError('maxTimeoutMs must be a positive integer');
  }
  const defaultTimeoutMs = Math.min(DEFAULT_SHELL_TIMEOUT_MS, maxTimeoutMs);
  const mutates = opts.mutates ?? true;
  return defineTool({
    name: opts.name,
    description: opts.description,
    parameters: v.object({
      ...shape,
      timeoutMs: v
        .integer()
        .min(1)
        .max(maxTimeoutMs)
        .optional()
        .describe(`Kill the command after this many milliseconds (default ${defaultTimeoutMs})`),
    }),
    risk: opts.risk ?? 'executes commands',
    sideEffects: mutates,
    requiresApproval: mutates && ws.approval,
    execute: async (input: Args & { timeoutMs?: number }, ctx) => {
      ctx.signal.throwIfAborted();
      const { timeoutMs = defaultTimeoutMs, ...args } = input;
      let argv: string[];
      try {
        argv = await opts.command(args as unknown as Args);
      } catch (error) {
        return failure(message(error));
      }
      const program = Array.isArray(argv) ? argv[0] : undefined;
      if (
        typeof program !== 'string' ||
        !isAbsolute(program) ||
        argv.some((arg) => typeof arg !== 'string')
      ) {
        return failure('The command must be a non-empty argument vector with an absolute program');
      }
      let proc: Process;
      try {
        proc = new Process(program, argv.slice(1), {
          cwd: ws.cwd,
          env: environment,
          sandbox: await policy(),
        });
      } catch (error) {
        return failure(`Cannot run the command in the process sandbox: ${message(error)}`);
      }
      proc.stdin.close();
      let timedOut = false;
      const stop = () => {
        try {
          proc.kill(SIGKILL);
        } catch {
          // Already exited.
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        stop();
      }, timeoutMs);
      const releaseAbort = onAbort(ctx.signal, stop);
      try {
        try {
          await proc.ready;
        } catch (error) {
          // The launcher has been killed; reap it and release the pipes.
          await Promise.allSettled([proc.wait(), proc.stdout.close(), proc.stderr.close()]);
          ctx.signal.throwIfAborted();
          return failure(
            timedOut
              ? `[killed after ${timeoutMs}ms]`
              : `Cannot run the command in the process sandbox: ${message(error)}`,
          );
        }
        const exited = proc.wait();
        const released = exited.then(
          () => new Promise<void>((resolve) => setTimeout(resolve, PIPE_DRAIN_MS)),
        );
        const [stdout, stderr, result] = await Promise.all([
          collectCapped(proc.stdout, MAX_PROCESS_BYTES, released),
          collectCapped(proc.stderr, MAX_PROCESS_BYTES, released),
          exited,
        ]);
        ctx.signal.throwIfAborted();
        const sections = [
          timedOut
            ? `[killed after ${timeoutMs}ms]`
            : `exit code: ${result.code ?? `signal ${result.signal ?? 'unknown'}`}`,
        ];
        if (stdout.length > 0) sections.push(`stdout:\n${stdout}`);
        if (stderr.length > 0) sections.push(`stderr:\n${stderr}`);
        const content = truncate(sections.join('\n'));
        return timedOut || result.code !== 0 ? failure(content) : content;
      } finally {
        clearTimeout(timer);
        releaseAbort();
      }
    },
  });
}

/**
 * Build `shell`: run a command line from `cwd` under the strict process
 * sandbox.
 *
 * `shell` is the `commandTool()` that runs `/bin/sh -c <command>`, so it has
 * the same sandbox, environment, timeout, cancellation and output contract.
 * Requires approval unless `approval` is `'never'`.
 *
 * ```ts no_run
 * import { shellTool } from 'fino:ai/tools';
 *
 * const shell = shellTool({ cwd: '/repo' });
 * ```
 */
export function shellTool(opts: ShellToolOptions): Tool {
  return commandTool<{ command: string }>({
    ...opts,
    name: 'shell',
    description:
      'Run a shell command from the project root and return its exit code, stdout, and ' +
      'stderr. Use for builds, tests, git, and other project commands. Runs in a sandbox ' +
      'limited to the project files, without network access.',
    parameters: { command: v.string().describe('Command line passed to /bin/sh -c') },
    command: ({ command }) => ['/bin/sh', '-c', command],
  });
}

/**
 * Build the workspace tool set.
 *
 * Always includes `list_files`, `read_file` and `search_files`. Unless
 * `writes` is `false`, also includes `write_file`, `edit_file` and, unless
 * `shell` is `false`, `shell`. Every tool shares one grant, `cwd` and
 * approval policy.
 *
 * ```ts no_run
 * import { createWorkspaceTools } from 'fino:ai/tools';
 *
 * const planning = createWorkspaceTools({ cwd: '/repo', writes: false });
 * const unattended = createWorkspaceTools({ cwd: '/repo', approval: 'never', shell: false });
 * ```
 */
export function createWorkspaceTools(opts: WorkspaceToolsOptions): Tool[] {
  const { writes, shell, ...shared } = opts;
  const tools = [listFilesTool(shared), readFileTool(shared), searchFilesTool(shared)];
  if (writes ?? true) {
    tools.push(writeFileTool(shared), editFileTool(shared));
    if (shell !== false) tools.push(shellTool({ ...shared, ...shell }));
  }
  return tools;
}
