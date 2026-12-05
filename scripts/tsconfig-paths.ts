/**
 * Derives TypeScript `paths` mappings for builtin specifiers from the
 * registrations in `src/loader.rs`, which is the single source of truth for
 * which `fino:*` and `internal:*` specifiers exist and where their sources live.
 *
 * Synthetic Rust-backed modules have no TypeScript source; their types come
 * from `runtime-builtins.d.ts`, so they are intentionally absent here.
 */

/** One `source_builtin!(specifier, path)` registration. */
export interface BuiltinRegistration {
  specifier: string;
  /** Source path relative to `js/`, without extension. */
  path: string;
}

/** Generated tsconfig fragment that the root `tsconfig.json` extends. */
export interface TsconfigPathsFile {
  compilerOptions: { paths: Record<string, string[]> };
}

const REGISTRATION = /source_builtin!\(\s*"([^"]+)",\s*"([^"]+)"\s*,?\s*\)/g;

/** Extract every source builtin registration, in declaration order. */
export function parseBuiltinRegistrations(loaderSource: string): BuiltinRegistration[] {
  const registrations: BuiltinRegistration[] = [];
  for (const match of loaderSource.matchAll(REGISTRATION)) {
    registrations.push({ specifier: match[1]!, path: match[2]! });
  }
  return registrations;
}

/**
 * Build the tsconfig fragment. `resolveSource` maps a `js/`-relative path
 * without extension to the existing source file (`.ts` or `.tsx`), or `null`
 * when no source exists, which is reported as an error rather than skipped.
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
 * Resolve each registration's source file (`.ts`, then `.tsx`) beneath `js/`,
 * returning a lookup suitable for {@link buildTsconfigPaths}.
 */
export async function resolveBuiltinSources(
  registrations: readonly BuiltinRegistration[],
  exists: (path: string) => Promise<boolean>,
): Promise<(path: string) => string | null> {
  const sources = new Map<string, string | null>();
  for (const { path } of registrations) {
    let source: string | null = null;
    for (const ext of ['.ts', '.tsx']) {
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
