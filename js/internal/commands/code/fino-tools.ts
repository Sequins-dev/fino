/**
 * internal:commands/code/fino-tools — Fino's own commands as typed agent tools.
 *
 * `fino code` gives its agent the project's documentation, linter, formatter,
 * test runner and benchmark runner as narrow tools rather than leaving it to
 * spell `fino …` command lines through `shell`. Each tool is a
 * `commandTool()` from `fino:ai/tools` that runs this Fino binary with a fixed
 * subcommand, so every call sees the current sources and runs under the same
 * strict sandbox as `shell`: the project root, the binary's own directory, the
 * SQLite library Fino loaded, and the system roots readable; no network.
 *
 * - `docs_search` and `docs_show` query the project's `fino doc build` index.
 *   They may refresh it, so they can write inside the existing `docs/`
 *   directory and nowhere else; without one they refuse and say how to build
 *   it rather than creating it.
 * - `fino_lint` reports diagnostics and writes nothing.
 * - `fino_fmt` rewrites layout in place (or checks it), and `fino_test` and
 *   `fino_bench` execute project code. These three are offered only to a
 *   writable agent and ask for approval unless approvals are off.
 *
 * Not carried over from the first prototype: package installation (it needs
 * network the sandbox denies) and project scaffolding (`write_file` covers it).
 *
 * ```ts no_run
 * import { createFinoTools } from 'internal:commands/code/fino-tools';
 * import { execPath } from 'fino:process';
 *
 * const tools = createFinoTools({ cwd: '/repo', finoPath: execPath, readOnly: false });
 * ```
 *
 * @internal
 */
import type { Tool } from 'fino:ai/tool';
import { commandTool, type CommandToolOptions } from 'fino:ai/tools';
import { DiskFileSystem } from 'fino:file';
import { dirname, join } from 'fino:file/path';
import { env } from 'fino:process';
import { v } from 'fino:validate';

/** Options for `createFinoTools()`. */
export interface FinoToolsOptions {
  /** Absolute project root the commands run in. */
  cwd: string;
  /** Absolute, canonical path of the Fino binary to run. */
  finoPath: string;
  /** Withhold `fino_fmt`, `fino_test` and `fino_bench`. */
  readOnly: boolean;
  /** `'never'` runs the mutating tools without approval. Defaults to `'mutations'`. */
  approval?: 'mutations' | 'never';
  /**
   * Complete environment for the commands. Defaults to `PATH`, `HOME`, `LANG`
   * and `TERM` copied from this process when set.
   */
  environment?: Record<string, string>;
  /**
   * Absolute, canonical path of the `libsqlite3` the commands should load.
   * Its directory becomes readable and it is passed as
   * `FINO_SQLITE_LIBRARY`, so `fino doc` finds the same library in the
   * sandbox as outside it.
   */
  sqliteLibrary?: string;
}

/** Longest a Fino tool call may run, in milliseconds. */
const MAX_TIMEOUT_MS = 1_800_000;

const NO_DOC_BUILD =
  'This project has no documentation index (no docs/ directory). ' +
  'Ask the user to run `fino doc build` with its sources first.';

const fs = new DiskFileSystem();

function defaultEnvironment(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ['PATH', 'HOME', 'LANG', 'TERM']) {
    const value = env[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

function pathsParameter(what: string) {
  return v
    .array(v.string())
    .optional()
    .describe(`Files, directories, or globs to ${what}; defaults to the whole project`);
}

function patternsParameter(example: string) {
  return v.array(v.string()).describe(`Files, directories, or globs, e.g. ${example}`);
}

function filterParameter(what: string) {
  return v.string().optional().describe(`Only run ${what} whose full path contains this text`);
}

/** Positional operands after `--`, so none of them is read as an option. */
function operands(values: readonly string[] | undefined): string[] {
  return values === undefined || values.length === 0 ? [] : ['--', ...values];
}

/**
 * Build the Fino tool set for one capability policy.
 *
 * `docs_search`, `docs_show` and `fino_lint` are always included and never
 * ask for approval. Unless `readOnly`, `fino_fmt`, `fino_test` and
 * `fino_bench` follow, each asking for approval unless `approval` is
 * `'never'`.
 */
export function createFinoTools(opts: FinoToolsOptions): Tool[] {
  const { cwd, finoPath, readOnly, sqliteLibrary } = opts;
  const environment = { ...(opts.environment ?? defaultEnvironment()) };
  const read = [cwd, dirname(finoPath).toString()];
  if (sqliteLibrary !== undefined) {
    environment.FINO_SQLITE_LIBRARY = sqliteLibrary;
    read.push(dirname(sqliteLibrary).toString());
  }
  const docsDir = join(cwd, 'docs').toString();
  const approval = opts.approval ?? 'mutations';
  const base = { cwd, approval, environment, maxTimeoutMs: MAX_TIMEOUT_MS };
  const reading = { ...base, filesystem: { read } };
  const docs = { ...base, filesystem: { read, write: [docsDir] } };
  const writing = { ...base, filesystem: { read, write: [cwd] } };
  // `command` returns the subcommand and its arguments; the binary is prepended.
  const define = <Args extends object>(
    shared: typeof reading,
    options: Omit<CommandToolOptions<Args>, 'cwd'>,
  ): Tool =>
    commandTool<Args>({
      ...shared,
      ...options,
      command: async (args) => [finoPath, ...(await options.command(args))],
    });
  const requireDocs = async (): Promise<void> => {
    const built = await fs.stat(docsDir).then(
      (stat) => stat.isDirectory(),
      () => false,
    );
    if (!built) throw new Error(NO_DOC_BUILD);
  };

  const tools: Tool[] = [
    define<{ query: string }>(docs, {
      name: 'docs_search',
      description:
        "Full-text search the project's documentation index (`fino doc build` output: " +
        'guides and generated API reference) for modules, symbols, and guide sections.',
      parameters: {
        query: v.string().describe('Search terms, e.g. "http server routing"'),
      },
      mutates: false,
      command: async ({ query }) => {
        await requireDocs();
        return ['doc', 'search', '--', ...query.split(/\s+/).filter(Boolean)];
      },
    }),
    define<{ symbol: string }>(docs, {
      name: 'docs_show',
      description:
        "Show the project's generated API reference for one symbol or module by " +
        'qualified name, e.g. "agent" or "Session.approveTool".',
      parameters: {
        symbol: v.string().describe('Symbol or module name, optionally member-qualified'),
      },
      mutates: false,
      command: async ({ symbol }) => {
        await requireDocs();
        return ['doc', 'show', '--', symbol];
      },
    }),
    define<{ paths?: string[] }>(reading, {
      name: 'fino_lint',
      description:
        "Run Fino's TypeScript/JavaScript linter and report diagnostics grouped by file. " +
        'Errors when any diagnostic remains. Writes nothing.',
      parameters: { paths: pathsParameter('lint') },
      mutates: false,
      command: ({ paths }) => ['lint', ...operands(paths)],
    }),
  ];
  if (readOnly) return tools;
  tools.push(
    define<{ paths?: string[]; check?: boolean }>(writing, {
      name: 'fino_fmt',
      description:
        "Run Fino's TypeScript/JavaScript formatter, rewriting layout in place. Set check " +
        'to report which files would change without writing them.',
      parameters: {
        paths: pathsParameter('format'),
        check: v
          .boolean()
          .optional()
          .describe('Report files that would change instead of writing them'),
      },
      risk: 'rewrites source files',
      command: ({ paths, check }) => [
        'fmt',
        ...(check === true ? ['--check'] : []),
        ...operands(paths),
      ],
    }),
    define<{ patterns: string[]; filter?: string; showOutput?: string }>(writing, {
      name: 'fino_test',
      description:
        "Run Fino's test runner over test files, directories, or globs and return its TAP " +
        'output. Errors when any test fails. Executes project code in a fresh process, so ' +
        'every call sees the current source.',
      parameters: {
        patterns: patternsParameter('["tests/"]'),
        filter: filterParameter('describe groups'),
        showOutput: v
          .enum(['failures', 'always', 'never'])
          .optional()
          .describe('When to include captured console output (default failures)'),
      },
      risk: 'executes project code',
      command: ({ patterns, filter, showOutput }) => {
        if (patterns.length === 0) throw new Error('patterns must name at least one test file');
        return [
          'test',
          ...(filter === undefined ? [] : ['--filter', filter]),
          ...(showOutput === undefined ? [] : ['--show-output', showOutput]),
          ...operands(patterns),
        ];
      },
    }),
    define<{ patterns: string[]; filter?: string }>(writing, {
      name: 'fino_bench',
      description:
        "Run Fino's benchmark runner over benchmark files, directories, or globs and " +
        'return its measurements. Executes project code in a fresh process.',
      parameters: {
        patterns: patternsParameter('["benchmarks/"]'),
        filter: filterParameter('benchmark groups'),
      },
      risk: 'executes project code',
      command: ({ patterns, filter }) => {
        if (patterns.length === 0)
          throw new Error('patterns must name at least one benchmark file');
        return [
          'bench',
          ...(filter === undefined ? [] : ['--filter', filter]),
          ...operands(patterns),
        ];
      },
    }),
  );
  return tools;
}
