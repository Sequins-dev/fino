/**
 * fino:commands/doc — reusable API documentation command task.
 *
 * Builds the `fino doc` command tree as a thin `Task` adapter over the
 * internal documentation pipeline (`internal:docs/extract`,
 * `internal:docs/highlight`, `internal:docs/render`, `internal:docs/index`, and
 * `internal:docs/doctest`). The `build` path parses commented TypeScript and
 * JavaScript sources (plus Markdown guide pages), extracts module and symbol
 * doc comments, resolves supported re-exports, and writes generated
 * documentation under `docs/`: one Markdown and/or HTML page per module and
 * guide, an `api.json` snapshot, and a SQLite index (`docs.db`) with full-text
 * search. Stale generated pages are pruned after each build, and per-file
 * parse results are cached in the index keyed by size and mtime so unchanged
 * files are not re-parsed.
 *
 * `show` and `search` query the generated index, transparently refreshing it
 * from the recorded input roots when a lookup misses. `test` extracts fenced
 * `ts`/`js` code blocks from doc comments and executes each one in an
 * isolated realm: blocks tagged `no_run` or `ignore` are skipped, and blocks
 * tagged `throws` must reject.
 *
 * Use this module when another interface needs to mount the built-in docs
 * workflow as a `Task`.
 *
 * ## Example
 *
 * ```ts no_run
 * import docCommand from 'fino:commands/doc';
 *
 * await docCommand.parse([
 *   'build',
 *   '--format',
 *   'markdown',
 *   'js/internal/stream.ts',
 * ]);
 * ```
 *
 */
import { DiskFileSystem } from '../file/fs.ts';
import { Task, type TaskContext } from '../task.ts';
import { cwd } from '../process.ts';
import { mapConcurrent } from 'internal:map-concurrent';
import { ensureBuiltinDocs } from '../internal/docs/builtin.ts';
import { defaultDocsCacheRoot, type DocsBuild } from '../internal/docs/cache.ts';
import {
  ensurePackageDocs,
  installedPackages,
  type InstalledPackage,
} from '../internal/docs/packages.ts';
import {
  apiJsonPath,
  compareAscii,
  docDiscoveryRoots,
  docsDbPath,
  docsDir,
  expandDocInputs,
  expandInputs,
  type ApiDoc,
  type DocBlock,
  type DocBlockItem,
  type DocExport,
  type DocInputMetadata,
  type DocMember,
  type DocTag,
  type GuideDoc,
  type Location,
  type ModuleDoc,
  type ReExportDoc,
} from '../internal/docs/extract.ts';
import {
  ApiDocModel,
  DEFAULT_DOCS_THEME,
  inferDocsTitle,
  pruneGeneratedOutputs,
  writeStaticSite,
  type HtmlExport,
  type HtmlGroup,
  type HtmlGuide,
  type HtmlMember,
  type HtmlModule,
} from '../internal/docs/render.ts';
import {
  SEARCH_LIMIT,
  ensureApiJson,
  extractDocsCached,
  isNoResults,
  readApi,
  readExistingApiJson,
  refreshDocsForQuery,
  renderSearchHits,
  searchProjectDocs,
  searchSqlite,
  searchSqliteHits,
  withDocsWriteLock,
  writeSqliteIndex,
  type SearchHit,
} from '../internal/docs/index.ts';
import { runDocTests } from '../internal/docs/doctest.ts';

export type {
  ApiDoc,
  DocBlock,
  DocBlockItem,
  DocExport,
  DocInputMetadata,
  DocMember,
  DocTag,
  GuideDoc,
  HtmlExport,
  HtmlGroup,
  HtmlGuide,
  HtmlMember,
  HtmlModule,
  Location,
  ModuleDoc,
  ReExportDoc,
};

const fs = new DiskFileSystem();
/** Concurrent package docs builds, capped so a first search does not fork a build per package at once. */
const PACKAGE_BUILD_CONCURRENCY = 4;

type PackageBuild = { pkg: InstalledPackage } & (
  | { build: DocsBuild; error?: undefined }
  | { build?: undefined; error: string }
);

async function selectedPackages(
  input: Record<string, unknown>,
): Promise<InstalledPackage[] | undefined> {
  const names = (Array.isArray(input.package) ? input.package : [input.package])
    .filter((name) => typeof name === 'string' && name !== '')
    .map(String);
  if (input.packages !== true && names.length === 0) return undefined;
  if (input.fino === true)
    throw new TypeError('fino doc: --fino cannot be combined with --packages or --package');
  const installed = await installedPackages(cwd());
  if (installed.length === 0)
    throw new Error('fino doc: no installed packages; run `fino install` first');
  if (names.length === 0) return installed.filter((pkg) => pkg.direct);
  return names.map((name) => {
    const match = installed.find((pkg) => pkg.name === name || pkg.id === name);
    if (match === undefined) throw new Error(`fino doc: package ${name} is not installed`);
    return match;
  });
}

async function packageBuilds(
  packages: InstalledPackage[],
  signal: AbortSignal | undefined,
): Promise<PackageBuild[]> {
  const cacheRoot = defaultDocsCacheRoot();
  return mapConcurrent(packages, PACKAGE_BUILD_CONCURRENCY, async (pkg): Promise<PackageBuild> => {
    try {
      return { pkg, build: await ensurePackageDocs(pkg, { cacheRoot, signal }) };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { pkg, error: error instanceof Error ? error.message : String(error) };
    }
  });
}

function renderUndocumented(builds: PackageBuild[]): string {
  const failed = builds.filter((entry) => entry.error !== undefined);
  if (failed.length === 0) return '';
  return `\nNot documented:\n${failed.map((entry) => `  ${entry.pkg.id}: ${entry.error}`).join('\n')}\n`;
}

async function searchPackageDocs(
  packages: InstalledPackage[],
  query: string,
  signal: AbortSignal | undefined,
): Promise<string> {
  const builds = await packageBuilds(packages, signal);
  const hits: SearchHit[] = [];
  for (const entry of builds) {
    if (entry.build === undefined) continue;
    for (const hit of await searchSqliteHits(entry.build.dbPath, query))
      hits.push({ ...hit, source: entry.pkg.id });
  }
  // bm25 ranks from separate indexes are only roughly comparable; ties fall back to stable names.
  hits.sort(
    (a, b) =>
      a.score - b.score || compareAscii(a.source ?? '', b.source ?? '') || compareAscii(a.id, b.id),
  );
  return renderSearchHits(hits.slice(0, SEARCH_LIMIT), query) + renderUndocumented(builds);
}

async function showPackageDocs(
  packages: InstalledPackage[],
  symbol: string,
  signal: AbortSignal | undefined,
): Promise<{ found: boolean; output: string }> {
  const builds = await packageBuilds(packages, signal);
  const found: string[] = [];
  const misses: string[] = [];
  for (const entry of builds) {
    if (entry.build === undefined) continue;
    const { found: hit, output } = ApiDocModel.from(await readApi(entry.build.apiPath)).show(
      symbol,
    );
    if (hit) found.push(`# ${entry.pkg.id}\n\n${output}`);
    else if (!output.startsWith('No documentation found'))
      misses.push(`# ${entry.pkg.id}\n\n${output}`);
  }
  const undocumented = renderUndocumented(builds);
  if (found.length > 0) return { found: true, output: found.join('\n') + undocumented };
  const scope = packages.map((pkg) => pkg.id).join(', ');
  const output =
    misses.length > 0 ? misses.join('\n') : `No documentation found for ${symbol} in ${scope}\n`;
  return { found: false, output: output + undocumented };
}

async function runBuildCommand(
  input: Record<string, unknown>,
  ctx: TaskContext,
): Promise<string | Record<string, unknown>> {
  const outDir = docsDir();
  const format = String(input.format ?? 'markdown');
  const title = ctx.optionProvided?.('title') ? String(input.title ?? '') : await inferDocsTitle();
  const includePrivate = input['include-private'] === true;
  const theme = input.theme === undefined ? DEFAULT_DOCS_THEME : String(input.theme);
  const inputRoots = await docDiscoveryRoots(input.files);
  const typeRoots = await docDiscoveryRoots(input.types);
  const inputs = await expandDocInputs(input.files);
  const typeInputs = await expandDocInputs(input.types);
  inputs.sourceFiles = [...new Set([...inputs.sourceFiles, ...typeInputs.sourceFiles])].sort(
    compareAscii,
  );
  inputs.guideFiles = [...new Set([...inputs.guideFiles, ...typeInputs.guideFiles])].sort(
    compareAscii,
  );
  inputs.outputPaths = {
    ...inputs.outputPaths,
    ...typeInputs.outputPaths,
  };
  if (inputs.sourceFiles.length === 0 && inputs.guideFiles.length === 0)
    throw new Error('fino doc: no source files specified');
  await fs.mkdirRecursive(outDir);
  const api = await extractDocsCached(inputs, includePrivate);
  const model = ApiDocModel.from(api);
  model.disambiguateGuideOutputPaths();
  api.input = {
    files: inputRoots,
    types: typeRoots,
  };
  model.validateOutputPaths(format);
  const expectedOutputs = model.expectedOutputs(format);
  const written = await writeStaticSite(model, {
    outDir,
    format,
    title,
    theme,
    apiPath: apiJsonPath(),
  });
  await pruneGeneratedOutputs(expectedOutputs);
  await withDocsWriteLock(async () => {
    written.push(
      await writeSqliteIndex(api, docsDbPath(), async (store) => {
        await store.replaceOutputManifest(expectedOutputs);
        await store.storeInputMetadata(inputRoots, typeRoots);
      }),
    );
  });
  const message = written.join('\n');
  if (ctx.writer.mode === 'json') {
    const result = {
      command: 'doc build',
      ok: true,
      format,
      title,
      includePrivate,
      sourceFiles: inputs.sourceFiles,
      guideFiles: inputs.guideFiles,
      written,
      message,
    };
    await ctx.writer.writeJson(result);
    return result;
  }
  return message;
}

async function runShowCommand(
  input: Record<string, unknown>,
  ctx: TaskContext,
): Promise<string | Record<string, unknown>> {
  const symbol = String(input.symbol ?? '');
  const packages = await selectedPackages(input);
  if (packages !== undefined || input.fino === true) {
    // The runtime's and packages' docs are built once and never refreshed.
    const { found, output } =
      packages !== undefined
        ? await showPackageDocs(packages, symbol, ctx.signal)
        : ApiDocModel.from(
            await readApi((await ensureBuiltinDocs({ signal: ctx.signal })).apiPath),
          ).show(symbol);
    if (ctx.writer.mode !== 'json') return output;
    const result = { command: 'doc show', ok: true, symbol, found, output };
    await ctx.writer.writeJson(result);
    return result;
  }
  const existingApi = await readExistingApiJson();
  const existing = existingApi ? ApiDocModel.from(existingApi).renderShowResult(symbol) : undefined;
  if (existing !== undefined) {
    if (ctx.writer.mode === 'json') {
      const result = {
        command: 'doc show',
        ok: true,
        symbol,
        found: true,
        output: existing,
      };
      await ctx.writer.writeJson(result);
      return result;
    }
    return existing;
  }
  const api = existingApi ? await refreshDocsForQuery(symbol) : await ensureApiJson();
  const model = ApiDocModel.from(api);
  const output = model.renderShowResult(symbol);
  const message = output ?? model.renderShowMiss(symbol);
  if (ctx.writer.mode === 'json') {
    const result = {
      command: 'doc show',
      ok: true,
      symbol,
      found: output !== undefined,
      output: message,
    };
    await ctx.writer.writeJson(result);
    return result;
  }
  return message;
}

async function runSearchCommand(
  input: Record<string, unknown>,
  ctx: TaskContext,
): Promise<string | Record<string, unknown>> {
  const parts = Array.isArray(input.query) ? input.query.map(String) : [String(input.query ?? '')];
  const query = parts.join(' ').trim();
  // The runtime's and packages' docs indexes are immutable once built, so they need no lock.
  const packages = await selectedPackages(input);
  const output =
    packages !== undefined
      ? await searchPackageDocs(packages, query, ctx.signal)
      : input.fino === true
        ? await searchSqlite((await ensureBuiltinDocs({ signal: ctx.signal })).dbPath, query)
        : await searchProjectDocs(query);
  if (ctx.writer.mode === 'json') {
    const result = {
      command: 'doc search',
      ok: true,
      query,
      found: !isNoResults(output, query),
      output,
    };
    await ctx.writer.writeJson(result);
    return result;
  }
  return output;
}

async function runDocTestCommand(
  input: Record<string, unknown>,
  ctx: TaskContext,
): Promise<string | Record<string, unknown>> {
  const files = await expandInputs(input.files);
  const { runnable, ignored, message } = await runDocTests(files);
  if (ctx.writer.mode === 'json') {
    const result = {
      command: 'doc test',
      ok: true,
      files,
      runnable,
      ignored,
      message,
    };
    await ctx.writer.writeJson(result);
    return result;
  }
  return message;
}

function buildOptions() {
  return [
    {
      flags: '--format',
      type: 'string' as const,
      description: 'Output format: markdown, html, or both',
      default: 'markdown',
    },
    {
      flags: '--title',
      type: 'string' as const,
      description: 'Title used for generated HTML pages',
    },
    {
      flags: '--include-private',
      type: 'boolean' as const,
      description: 'Include private and internal members',
    },
    {
      flags: '--theme',
      type: 'string' as const,
      description: 'Module whose default export is the component rendering each HTML page',
    },
    {
      flags: '--types',
      type: 'string' as const,
      multiple: true,
      description: 'Additional declaration files, directories, or globs to merge into the API docs',
    },
  ];
}

function docsScopeOptions() {
  return [
    {
      flags: '--fino',
      type: 'boolean' as const,
      description: "Use the Fino runtime's own documentation, built once per binary on first use",
    },
    {
      flags: '--packages',
      type: 'boolean' as const,
      description: "Use the documentation of the project's direct dependencies, built on first use",
    },
    {
      flags: '--package',
      type: 'string' as const,
      multiple: true,
      description: 'Use the documentation of one installed package (repeatable)',
    },
  ];
}

function filesPositional() {
  return [
    {
      name: 'files',
      type: 'string' as const,
      multiple: true,
      required: true,
      description: 'Source files, directories, or globs to document',
    },
  ];
}

/**
 * The `doc` command task mounted as `fino doc` by the root CLI.
 *
 * Invoking the command without a subcommand runs the build path. Four
 * subcommands are available:
 *
 * - `build <files...>` — generate documentation from source files,
 *   directories, or globs. `--format` selects `markdown` (default), `html`,
 *   or `both`; `--title` overrides the page title otherwise inferred from
 *   `package.json` or `Cargo.toml`; `--types` merges additional declaration
 *   inputs into the same docs; `--include-private` also documents `@internal`
 *   and private declarations.
 * - `show <symbol>` — print one documented symbol as Markdown by id or name,
 *   with "did you mean" suggestions when nothing matches exactly.
 * - `search <query...>` — full-text search over the generated docs index.
 * - `test <files...>` — extract fenced examples from doc comments and run
 *   each one in an isolated realm.
 *
 * `show` and `search` take `--fino` to query the running binary's own
 * documentation, built from its embedded sources into the user cache on first
 * use, instead of the project's.
 *
 * Parser, filesystem, rendering, and doc-test failures propagate as command
 * errors. Throws from `build` and `test` if no source files are specified,
 * and from `show` and `search` when no prior doc build exists to refresh
 * from.
 *
 * ```ts no_run
 * import doc from 'fino:commands/doc';
 *
 * await doc.parse(['build', '--format', 'both', 'js/internal/stream.ts']);
 * await doc.parse(['search', 'Stream']);
 * await doc.parse(['show', 'stream.Stream']);
 * ```
 *
 */
const command = new Task({
  name: 'doc',
  description: 'Generate, search, and test API docs from commented source files',
  outputMode: 'both',
  run: runBuildCommand,
  cli: {
    options: buildOptions(),
    positionals: filesPositional(),
  },
  children: [
    new Task({
      name: 'build',
      description: 'Generate API docs',
      outputMode: 'both',
      run: runBuildCommand,
      cli: {
        options: buildOptions(),
        positionals: filesPositional(),
      },
    }),
    new Task({
      name: 'show',
      description: 'Print one documented symbol as Markdown',
      outputMode: 'both',
      run: runShowCommand,
      cli: {
        options: docsScopeOptions(),
        positionals: [
          {
            name: 'symbol',
            type: 'string',
            required: true,
            description: 'Symbol id or name to show',
          },
        ],
      },
    }),
    new Task({
      name: 'search',
      description: 'Search generated docs',
      outputMode: 'both',
      run: runSearchCommand,
      cli: {
        options: docsScopeOptions(),
        positionals: [
          {
            name: 'query',
            type: 'string',
            multiple: true,
            required: true,
            description: 'Search query',
          },
        ],
      },
    }),
    new Task({
      name: 'test',
      description: 'Run examples from documentation comments',
      outputMode: 'both',
      run: runDocTestCommand,
      cli: { positionals: filesPositional() },
    }),
  ],
});

export { command as default };
