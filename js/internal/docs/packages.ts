/**
 * internal:docs/packages — documentation for a project's installed packages, built on demand.
 *
 * `fino install` records every package it extracts under `.fino/packages` in
 * `.fino/package-map.json`. `installedPackages()` reads that map, and
 * `ensurePackageDocs()` builds one package's documentation once into the
 * shared docs cache with `internal:docs/cache`, keyed by name and version, so
 * every project using the same release reuses one build.
 *
 * A package's API is its type declarations when it ships any (`.d.ts`,
 * `.d.mts`, `.d.cts`), otherwise its TypeScript or JavaScript sources;
 * minified bundles, nested `node_modules` and hidden directories are skipped.
 * Its top-level README is included as a guide. Files are copied, not linked,
 * so the build never reads outside its staging directory.
 *
 * @internal
 */
import { DiskFileSystem } from '../../file/fs.ts';
import { makeTree } from '../file/tree.ts';
import { ensureDocsBuild, type DocsBuild } from './cache.ts';

const fs = new DiskFileSystem();
const decoder = new TextDecoder();
const DECLARATION = /\.d\.[cm]?ts$/;
const SOURCE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;
const MINIFIED = /\.min\.[cm]?js$/;
const README = /^readme\.md$/i;
const SKIPPED_DIRECTORY = /^(?:node_modules|\..*)$/;
// An optional scope and a name, neither starting with `.` (a path segment) or
// `-` (an option, when a name is passed on a command line).
const PACKAGE_NAME = /^(?:@[a-z0-9_~][a-z0-9._~-]*\/)?[a-z0-9_~][a-z0-9._~-]*$/i;

/**
 * Whether `name` is a package name `installedPackages()` accepts: an optional
 * `@scope/` and a name of letters, digits and `._~-`, neither part starting
 * with `.` or `-`.
 */
export function isPackageName(name: string): boolean {
  return PACKAGE_NAME.test(name);
}

/** One package recorded in `.fino/package-map.json`. */
export interface InstalledPackage {
  /** Package name, such as `zod` or `@scope/name`. */
  name: string;
  version: string;
  /** `name@version`. */
  id: string;
  /** Absolute directory holding the extracted package. */
  dir: string;
  /** Whether the project depends on it directly rather than through another package. */
  direct: boolean;
}

interface PackageMapRecord {
  name?: unknown;
  version?: unknown;
  dir?: unknown;
}

interface PackageMap {
  rootDependencies?: Record<string, unknown>;
  packages?: Record<string, PackageMapRecord>;
}

/**
 * List the packages installed for the project at `root`, direct dependencies
 * first and each group by id. A project without a package map has none.
 */
export async function installedPackages(root: string): Promise<InstalledPackage[]> {
  const base = root.replace(/\/+$/, '');
  let map: PackageMap;
  try {
    map = JSON.parse(decoder.decode(await fs.readFile(`${base}/.fino/package-map.json`)));
  } catch {
    return [];
  }
  const direct = new Set(Object.values(map.rootDependencies ?? {}).map(String));
  const out: InstalledPackage[] = [];
  for (const record of Object.values(map.packages ?? {})) {
    const { name, version, dir } = record;
    if (typeof name !== 'string' || typeof version !== 'string' || typeof dir !== 'string')
      continue;
    // The map is written by `fino install`; refuse entries that would leave the
    // project, or whose name would leave the staging directory it is copied to.
    if (dir.startsWith('/') || dir.split('/').includes('..')) continue;
    if (!isPackageName(name)) continue;
    const id = `${name}@${version}`;
    out.push({ name, version, id, dir: `${base}/${dir}`, direct: direct.has(id) });
  }
  return out.sort(
    (a, b) => Number(b.direct) - Number(a.direct) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** The docs cache key for one package release. */
export function packageDocsKey(pkg: Pick<InstalledPackage, 'name' | 'version'>): string {
  return `pkg-${pkg.name.replace(/\//g, '+')}@${pkg.version}`.replace(/[^A-Za-z0-9._@+-]/g, '_');
}

async function walk(dir: string, rel: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await (await fs.dir(dir)).entries();
  } catch {
    return;
  }
  for (const entry of entries) {
    const name = entry.path.toString().slice(dir.length + 1);
    const path = `${dir}/${name}`;
    const stat = await fs.lstat(path).catch(() => null);
    if (stat === null || stat.isSymlink()) continue;
    const childRel = rel === '' ? name : `${rel}/${name}`;
    if (stat.isDirectory()) {
      if (!SKIPPED_DIRECTORY.test(name)) await walk(path, childRel, out);
    } else if (stat.isFile()) {
      out.push(childRel);
    }
  }
}

/**
 * Copy the files documenting `pkg` to `<staging>/<name>/`, keeping their
 * paths within the package. Returns the number of files copied.
 */
export async function writePackageDocSources(
  pkg: Pick<InstalledPackage, 'name' | 'dir'>,
  staging: string,
): Promise<number> {
  const files: string[] = [];
  await walk(pkg.dir.replace(/\/+$/, ''), '', files);
  const declarations = files.filter((file) => DECLARATION.test(file));
  const api =
    declarations.length > 0
      ? declarations
      : files.filter((file) => SOURCE.test(file) && !MINIFIED.test(file));
  const readme = files.filter((file) => README.test(file));
  const target = `${staging.replace(/\/+$/, '')}/${pkg.name}`;
  let copied = 0;
  for (const file of [...api, ...readme].sort()) {
    const dest = `${target}/${file}`;
    await makeTree(dest.slice(0, dest.lastIndexOf('/')));
    await fs.writeFile(dest, await fs.readFile(`${pkg.dir}/${file}`));
    copied++;
  }
  return copied;
}

/** Options for {@link ensurePackageDocs}. */
export interface PackageDocsOptions {
  /** Directory holding cached builds. */
  cacheRoot: string;
  /** Aborts a build in progress. */
  signal?: AbortSignal | undefined;
}

/** Return one package's documentation, building it into the cache on first use. */
export function ensurePackageDocs(
  pkg: InstalledPackage,
  options: PackageDocsOptions,
): Promise<DocsBuild> {
  return ensureDocsBuild({
    root: options.cacheRoot,
    key: packageDocsKey(pkg),
    write: async (staging) => {
      if ((await writePackageDocSources(pkg, staging)) === 0) {
        throw new Error(`${pkg.id} has no declarations, sources or README to document`);
      }
    },
    inputs: [pkg.name],
    ...(options.signal ? { signal: options.signal } : {}),
  });
}
