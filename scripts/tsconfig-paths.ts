/**
 * Derives TypeScript `paths` mappings for builtin specifiers from the
 * registration rules in `build.rs` and the module tree under `js/`.
 *
 * Synthetic Rust-backed modules have no TypeScript source; their types come
 * from `runtime-builtins.d.ts`, so they are intentionally absent here.
 */

/** One source builtin `(specifier, path)` registration. */
export interface BuiltinRegistration {
  specifier: string;
  /** Source path relative to `js/`, without extension. */
  path: string;
}

/** Builtin mapping rules extracted from `build.rs`. */
export interface BuiltinRules {
  excludedPaths: string[];
  internalDirs: string[];
  overrides: Array<[relPath: string, specifier: string]>;
  aliases: Array<[specifier: string, relPath: string]>;
}

/** Generated tsconfig fragment that the root `tsconfig.json` extends. */
export interface TsconfigPathsFile {
  compilerOptions: { paths: Record<string, string[]> };
}

const STRING_LITERAL = /"([^"]+)"/g;
const TUPLE_LITERAL = /\(\s*"([^"]+)"\s*,\s*"([^"]+)"\s*,?\s*\)/g;
const SOURCE_EXT = /\.(?:ts|tsx|mts)$/;
const DECLARATION_EXT = /\.d\.m?ts$/;

function extractConstSlice(source: string, name: string): string {
  const pattern = new RegExp(`const\\s+${name}:[^=]+=\\s*&\\[([\\s\\S]*?)\\];`);
  const match = pattern.exec(source);
  if (!match) {
    throw new Error(`could not find ${name} in build.rs`);
  }
  return match[1]!.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

function parseStringList(body: string): string[] {
  const items: string[] = [];
  for (const match of body.matchAll(STRING_LITERAL)) {
    items.push(match[1]!);
  }
  return items;
}

function parseTupleList(body: string): Array<[string, string]> {
  const items: Array<[string, string]> = [];
  for (const match of body.matchAll(TUPLE_LITERAL)) {
    items.push([match[1]!, match[2]!]);
  }
  return items;
}

/** Parse the builtin registration rule constants from `build.rs`. */
export function parseBuiltinRules(buildRsSource: string): BuiltinRules {
  return {
    excludedPaths: parseStringList(extractConstSlice(buildRsSource, 'EXCLUDED_BUILTIN_PATHS')),
    internalDirs: parseStringList(extractConstSlice(buildRsSource, 'INTERNAL_BUILTIN_DIRS')),
    overrides: parseTupleList(extractConstSlice(buildRsSource, 'BUILTIN_SPECIFIER_OVERRIDES')),
    aliases: parseTupleList(extractConstSlice(buildRsSource, 'BUILTIN_SPECIFIER_ALIASES')),
  };
}

/**
 * Derive every source builtin registration from `js/`-relative module paths
 * (without extension) and the rules parsed from `build.rs`.
 */
export function deriveBuiltinRegistrations(
  sourcePaths: readonly string[],
  rules: BuiltinRules,
): BuiltinRegistration[] {
  const pathSet = new Set(sourcePaths);
  const excluded = new Set(rules.excludedPaths);
  const overrides = new Map(rules.overrides);

  for (const rel of excluded) {
    if (!pathSet.has(rel)) {
      throw new Error(`EXCLUDED_BUILTIN_PATHS entry does not exist under js/: ${rel}`);
    }
  }
  for (const [rel] of overrides) {
    if (!pathSet.has(rel)) {
      throw new Error(`BUILTIN_SPECIFIER_OVERRIDES entry does not exist under js/: ${rel}`);
    }
  }

  const registrations: BuiltinRegistration[] = [];
  for (const rel of sourcePaths) {
    if (excluded.has(rel)) continue;
    let specifier = overrides.get(rel);
    if (specifier === undefined) {
      if (rel.startsWith('internal/')) {
        const rest = rel.slice('internal/'.length);
        const stripped = rest.endsWith('/index') ? rest.slice(0, -'/index'.length) : rest;
        specifier = `internal:${stripped}`;
      } else if (rel.endsWith('/index')) {
        specifier = `fino:${rel.slice(0, -'/index'.length)}`;
      } else if (rules.internalDirs.some((prefix) => rel.startsWith(prefix))) {
        specifier = `internal:${rel}`;
      } else {
        specifier = `fino:${rel}`;
      }
    }
    registrations.push({ specifier, path: rel });
  }

  for (const [specifier, rel] of rules.aliases) {
    if (!pathSet.has(rel)) {
      throw new Error(`BUILTIN_SPECIFIER_ALIASES entry does not exist under js/: ${rel}`);
    }
    registrations.push({ specifier, path: rel });
  }

  registrations.sort((a, b) =>
    a.specifier < b.specifier ? -1 : a.specifier > b.specifier ? 1 : 0,
  );
  return registrations;
}

/**
 * Walk `js/` via `listDir` and return sorted extension-stripped module paths
 * for `.ts`, `.tsx`, and `.mts` files (excluding `.d.ts` / `.d.mts`).
 */
export async function collectJsSourcePaths(
  listDir: (dir: string) => Promise<readonly { name: string; isDirectory(): boolean }[]>,
  root = 'js',
): Promise<string[]> {
  const paths: string[] = [];
  async function walk(dir: string, prefix: string): Promise<void> {
    const entries = await listDir(dir);
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(full, rel);
      } else if (!DECLARATION_EXT.test(entry.name) && SOURCE_EXT.test(entry.name)) {
        paths.push(rel.replace(SOURCE_EXT, ''));
      }
    }
  }
  await walk(root, '');
  paths.sort();
  return paths;
}

/**
 * Build the tsconfig fragment. `resolveSource` maps a `js/`-relative path
 * without extension to the existing source file (`.ts`, `.tsx`, or `.mts`),
 * or `null` when no source exists, which is reported as an error rather than
 * skipped.
 */
export function buildTsconfigPaths(
  registrations: readonly BuiltinRegistration[],
  resolveSource: (path: string) => string | null,
): TsconfigPathsFile {
  const entries: [string, string[]][] = [];
  const seen = new Map<string, string>();
  const missing: string[] = [];
  for (const { specifier, path } of registrations) {
    const previous = seen.get(specifier);
    if (previous !== undefined) {
      throw new Error(`duplicate builtin registration ${specifier} (${previous}, ${path})`);
    }
    seen.set(specifier, path);
    const source = resolveSource(path);
    if (source === null) {
      missing.push(`${specifier} -> js/${path}`);
      continue;
    }
    entries.push([specifier, [`./js/${source}`]]);
  }
  if (missing.length > 0) {
    throw new Error(`builtin registrations without sources:\n  ${missing.join('\n  ')}`);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return { compilerOptions: { paths: Object.fromEntries(entries) } };
}

/**
 * Resolve each registration's source file (`.ts`, `.tsx`, then `.mts`) beneath
 * `js/`, returning a lookup suitable for {@link buildTsconfigPaths}.
 */
export async function resolveBuiltinSources(
  registrations: readonly BuiltinRegistration[],
  exists: (path: string) => Promise<boolean>,
): Promise<(path: string) => string | null> {
  const sources = new Map<string, string | null>();
  for (const { path } of registrations) {
    let source: string | null = null;
    for (const ext of ['.ts', '.tsx', '.mts']) {
      if (await exists(`js/${path}${ext}`)) {
        source = `${path}${ext}`;
        break;
      }
    }
    sources.set(path, source);
  }
  return (path) => sources.get(path) ?? null;
}

/** Serialize the fragment exactly as it is committed. */
export function formatTsconfigPaths(file: TsconfigPathsFile): string {
  return `${JSON.stringify(file, null, 2)}\n`;
}
