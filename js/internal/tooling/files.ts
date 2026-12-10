/**
 * internal:tooling/files — unified source and file discovery for Fino CLI tooling.
 *
 * Centralizes file, directory, and glob expansion for `fino fmt`, `fino lint`,
 * `fino doc`, `fino test`, and `fino bench`. Callers can customize accepted
 * extensions or file predicates, ignored directory sets, hidden-directory
 * skipping, empty-glob and missing-input behavior, explicit-file filtering, and
 * deterministic sort ordering without implementing parallel directory walkers.
 *
 * The default policy matches `fino fmt` and `fino lint`: JavaScript/TypeScript
 * extensions, standard VCS/build/dependency ignores (`node_modules`, `dist`,
 * `build`, `docs`, `target`, `vendor`, `coverage`, hidden directories),
 * recursive `cwd()` scanning when `inputs` is empty, and errors on missing
 * inputs or unmatched globs.
 *
 * @internal
 */
import { cwd } from '../../process.ts';
import { DiskFileSystem } from '../../file/fs.ts';
import { resolve } from '../../file/path.ts';

/** Default JavaScript and TypeScript-family extensions without leading dots. */
export const DEFAULT_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  'js',
  'mjs',
  'cjs',
  'jsx',
  'ts',
  'mts',
  'cts',
  'tsx',
]);

/** Default directory names skipped during recursive source discovery. */
export const DEFAULT_IGNORED_DIRECTORIES: ReadonlySet<string> = new Set([
  '.git',
  '.hg',
  '.svn',
  '.cache',
  '.parcel-cache',
  '.turbo',
  '.next',
  'coverage',
  'dist',
  'build',
  'docs',
  'node_modules',
  'target',
  'vendor',
]);

/** Options controlling parameterized file discovery in {@link discoverSourceFiles}. */
export interface DiscoverSourceFilesOptions {
  /** Base directory for resolving relative paths and globs; defaults to `cwd()`. */
  cwd?: string;
  /** Accepted file extensions without leading dots (matched case-insensitively). */
  extensions?: Iterable<string>;
  /** Custom file predicate; takes precedence over `extensions` when provided. */
  match?: (path: string) => boolean;
  /** Directory names skipped during recursive walks; defaults to `DEFAULT_IGNORED_DIRECTORIES`. */
  ignores?: Iterable<string>;
  /** Whether hidden directories (starting with `.`, excluding `.`) are skipped; defaults to `true`. */
  ignoreHidden?: boolean;
  /** Whether an empty `inputs` array walks `cwd`; defaults to `true`. */
  walkCwdWhenEmpty?: boolean;
  /** Whether a glob input matching zero files throws; defaults to `true`. */
  throwOnEmptyGlob?: boolean;
  /**
   * How non-glob inputs that do not exist on disk are handled:
   * - `'throw'` (default): propagate the underlying filesystem error.
   * - `'skip'`: omit missing inputs without throwing.
   * - `'passthrough'`: keep the original input string unchanged.
   * - `'passthrough-file'`: keep file-like or scheme-qualified inputs unchanged
   *   and skip directory-like missing inputs.
   */
  missingInput?: 'throw' | 'skip' | 'passthrough' | 'passthrough-file';
  /** Whether explicit file inputs must satisfy the file predicate; defaults to `true`. */
  filterExplicitFiles?: boolean;
  /** Whether glob matches must satisfy the file predicate; defaults to `true`. */
  filterGlobs?: boolean;
  /** Keep explicit non-directory input strings verbatim instead of resolving to absolute paths. */
  preserveExplicitPaths?: boolean;
  /** Optional sort comparator; defaults to standard UTF-16 lexicographic order. */
  compare?: (a: string, b: string) => number;
}

/**
 * Return true when `path` has an extension in `extensions` (defaulting to
 * JavaScript/TypeScript source extensions).
 *
 * The check inspects only the final `.`-delimited suffix of the last path
 * segment without touching the filesystem. Leading-dot filenames such as
 * `.eslintrc` have no extension and return false.
 */
export function isSupportedSource(
  path: string,
  extensions: ReadonlySet<string> = DEFAULT_SOURCE_EXTENSIONS,
): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 && extensions.has(name.slice(dot + 1).toLowerCase());
}

/**
 * Return true when a directory segment should be skipped during recursive walks.
 *
 * `name` is a single path segment (not a full path). The current-directory
 * marker `.` is never ignored so scans rooted at `.` still descend.
 */
export function isIgnoredDirectory(
  name: string,
  ignores: ReadonlySet<string> = DEFAULT_IGNORED_DIRECTORIES,
  ignoreHidden = true,
): boolean {
  return ignores.has(name) || (ignoreHidden && name.startsWith('.') && name !== '.');
}

/** Return true when `path` contains glob metacharacters (`*`, `?`, `{`, `[`). */
export function hasGlobSyntax(path: string): boolean {
  return path.includes('*') || path.includes('?') || path.includes('{') || path.includes('[');
}

function looksLikeDirectory(input: string): boolean {
  if (input.includes(':')) return false;
  return input.endsWith('/') || !/\.[^/]+$/.test(input);
}

async function walkFiles(
  fs: DiskFileSystem,
  root: string,
  match: (path: string) => boolean,
  ignores: ReadonlySet<string>,
  ignoreHidden: boolean,
  out: string[],
): Promise<void> {
  const dir = await fs.dir(root);
  for await (const entry of dir) {
    const path = entry.path.toString();
    if (entry.isDirectory()) {
      if (!isIgnoredDirectory(entry.name, ignores, ignoreHidden)) {
        await walkFiles(fs, path, match, ignores, ignoreHidden, out);
      }
    } else if (entry.isFile() && match(path)) {
      out.push(path);
    }
  }
}

/**
 * Discover files from explicit CLI inputs (files, directories, globs) or
 * recursively from `cwd`.
 *
 * Results are always deduplicated and deterministically sorted. With default
 * options, matches the JavaScript/TypeScript tooling policy used by `fino fmt`
 * and `fino lint`.
 */
export async function discoverSourceFiles(
  inputs: readonly string[],
  options: DiscoverSourceFilesOptions = {},
): Promise<string[]> {
  const fs = new DiskFileSystem();
  const base = options.cwd ?? cwd();
  const extensions =
    options.extensions === undefined
      ? DEFAULT_SOURCE_EXTENSIONS
      : new Set(Array.from(options.extensions, (ext) => ext.replace(/^\./, '').toLowerCase()));
  const match = options.match ?? ((path: string) => isSupportedSource(path, extensions));
  const ignores =
    options.ignores === undefined ? DEFAULT_IGNORED_DIRECTORIES : new Set(options.ignores);
  const ignoreHidden = options.ignoreHidden ?? true;
  const walkCwdWhenEmpty = options.walkCwdWhenEmpty ?? true;
  const throwOnEmptyGlob = options.throwOnEmptyGlob ?? true;
  const missingInput = options.missingInput ?? 'throw';
  const filterExplicitFiles = options.filterExplicitFiles ?? true;
  const filterGlobs = options.filterGlobs ?? true;
  const preserveExplicitPaths = options.preserveExplicitPaths ?? false;
  const sortFiles = (set: Set<string>): string[] => {
    const list = [...set];
    return options.compare ? list.sort(options.compare) : list.sort();
  };

  const files = new Set<string>();
  if (inputs.length === 0) {
    if (!walkCwdWhenEmpty) return [];
    const discovered: string[] = [];
    await walkFiles(fs, base, match, ignores, ignoreHidden, discovered);
    for (const file of discovered) files.add(file);
    return sortFiles(files);
  }

  for (const input of inputs) {
    if (hasGlobSyntax(input)) {
      let matched = 0;
      for await (const entry of fs.glob(input, {
        cwd: base,
        onlyFiles: true,
      })) {
        const path = entry.path.toString();
        if (!filterGlobs || match(path)) {
          files.add(path);
          matched++;
        }
      }
      if (matched === 0 && throwOnEmptyGlob) {
        throw new Error(`no source files matched ${input}`);
      }
      continue;
    }

    const resolved = resolve(base, input).toString();
    let stat;
    try {
      stat = await fs.stat(resolved);
    } catch (error) {
      if (missingInput === 'throw') throw error;
      if (missingInput === 'passthrough') {
        files.add(preserveExplicitPaths ? input : resolved);
      } else if (missingInput === 'passthrough-file' && !looksLikeDirectory(input)) {
        files.add(preserveExplicitPaths ? input : resolved);
      }
      continue;
    }

    if (stat.isDirectory()) {
      const discovered: string[] = [];
      await walkFiles(fs, resolved, match, ignores, ignoreHidden, discovered);
      for (const file of discovered) files.add(file);
    } else if (stat.isFile()) {
      const entryPath = preserveExplicitPaths ? input : resolved;
      if (!filterExplicitFiles || match(resolved)) {
        files.add(entryPath);
      }
    }
  }

  return sortFiles(files);
}

/** Read a UTF-8 source file. */
export async function readSourceFile(path: string): Promise<string> {
  return new TextDecoder().decode(await new DiskFileSystem().readFile(path));
}

/** Write a UTF-8 source file. */
export async function writeSourceFile(path: string, source: string): Promise<void> {
  await new DiskFileSystem().writeFile(path, new TextEncoder().encode(source));
}
