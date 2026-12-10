/**
 * internal:package-exports — Node `package.json` `exports` and subpath resolver.
 *
 * Computes the runtime entrypoint map for an extracted npm package from its
 * `package.json` `exports` field (supporting string, array, conditional
 * `import`/`default`, and wildcard `*` pattern forms), falling back to
 * `module`/`main`/`index.js` and deep-import probing when `exports` is absent.
 *
 * @internal
 */
import { DiskFileSystem } from 'fino:file';
import { extname } from 'fino:file/path';
import { Scanner } from 'fino:parsing/scanner';

const defaultFs = new DiskFileSystem();
const PROBE_EXTENSIONS = ['.mjs', '.js', '.json', '.ts'];

/** Minimal filesystem capability needed to scan a package directory. */
export type PackageExportsFs = Pick<DiskFileSystem, 'dir'>;

/** Normalize a package-relative path to POSIX forward slashes without leading `.` or `..` segments. */
export function normalizeRelativePath(path: string): string {
  const parts: string[] = [];
  const scanner = new Scanner(String(path).replace(/\\/g, '/'), {
    encoding: 'utf-8',
    format: 'package-path',
  });
  while (!scanner.done) {
    const start = scanner.mark();
    scanner.eatUntil((code) => code === 47);
    const part = scanner.text(start);
    scanner.eatChar('/');
    if (!part || part === '.') continue;
    if (part === '..') {
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join('/');
}

function addEntrypoint(entrypoints: Record<string, string>, subpath: string, target: string): void {
  const cleanSubpath = subpath === '.' ? '.' : subpath;
  const normalizedTarget = normalizeRelativePath(target);
  if (!normalizedTarget) return;
  entrypoints[cleanSubpath] = normalizedTarget;
}

function addDeepImportEntrypoints(
  entrypoints: Record<string, string>,
  files: readonly string[],
): void {
  for (const file of files) {
    addEntrypoint(entrypoints, './' + file, file);
    const ext = extname(file);
    if (PROBE_EXTENSIONS.includes(ext)) {
      const withoutExt = file.slice(0, -ext.length);
      addEntrypoint(entrypoints, './' + withoutExt, file);
      if (withoutExt.endsWith('/index')) {
        const dir = withoutExt.slice(0, -'/index'.length);
        addEntrypoint(entrypoints, dir ? './' + dir : '.', file);
      }
    }
  }
}

/**
 * Resolve an `exports` target entry (string, fallback array, or conditional
 * object favoring `import` then `default`) into a concrete relative path.
 */
export function resolveExportsTarget(target: unknown): string | null {
  if (typeof target === 'string') return target;
  if (Array.isArray(target)) {
    for (const item of target) {
      const resolved = resolveExportsTarget(item);
      if (resolved) return resolved;
    }
    return null;
  }
  if (target && typeof target === 'object') {
    const record = target as Record<string, unknown>;
    if (record.import) return resolveExportsTarget(record.import);
    if (record.default) return resolveExportsTarget(record.default);
  }
  return null;
}

/** Split a single-wildcard export pattern such as `./dist/*.js` into prefix and suffix. */
export function splitExportPattern(pattern: string): {
  prefix: string;
  suffix: string;
} | null {
  const scanner = new Scanner(pattern, {
    encoding: 'utf-8',
    format: 'package-exports',
  });
  const prefixStart = scanner.mark();
  scanner.eatUntil((code) => code === 42);
  const prefix = scanner.text(prefixStart);
  if (!scanner.eatChar('*')) return null;
  const suffixStart = scanner.mark();
  scanner.eatUntil((code) => code === 42);
  const suffix = scanner.text(suffixStart);
  if (!scanner.done) return null;
  return {
    prefix,
    suffix,
  };
}

/** Expand a wildcard `exports` pattern (`key` -> `target`) against a package's relative file list. */
export function expandPatternEntrypoints(
  entrypoints: Record<string, string>,
  key: string,
  target: string,
  files: readonly string[],
): void {
  const keyParts = splitExportPattern(key);
  const targetParts = splitExportPattern(target);
  if (!keyParts || !targetParts) return;
  let targetPrefix = normalizeRelativePath(targetParts.prefix);
  if (targetPrefix && /[\\/]$/.test(targetParts.prefix)) targetPrefix += '/';
  const targetSuffix = normalizeRelativePath(targetParts.suffix);
  for (const file of files) {
    if (!file.startsWith(targetPrefix) || !file.endsWith(targetSuffix)) continue;
    const matched = file.slice(targetPrefix.length, file.length - targetSuffix.length);
    addEntrypoint(entrypoints, keyParts.prefix + matched + keyParts.suffix, file);
  }
}

async function walkFiles(
  fs: PackageExportsFs,
  rootDir: string,
  relativeDir: string = '',
): Promise<string[]> {
  const currentDir = relativeDir ? `${rootDir}/${relativeDir}` : rootDir;
  const dir = await fs.dir(currentDir);
  const out: string[] = [];
  for (const child of await dir.entries()) {
    const rel = relativeDir ? `${relativeDir}/${child.name}` : child.name;
    if (child.isDirectory()) {
      const nested = await walkFiles(fs, rootDir, rel);
      for (const entry of nested) out.push(entry);
    } else {
      out.push(rel);
    }
  }
  return out.sort();
}

/** Compute package entrypoints from a pre-collected relative file list and parsed `package.json`. */
export function computeEntrypointsFromFiles(
  files: readonly string[],
  pkgJson: Record<string, unknown>,
): Record<string, string> {
  const entrypoints: Record<string, string> = {};
  const exportsField = pkgJson.exports;
  if (
    typeof exportsField === 'string' ||
    Array.isArray(exportsField) ||
    (exportsField &&
      typeof exportsField === 'object' &&
      !Object.keys(exportsField).some((key) => key.startsWith('.')))
  ) {
    const target = resolveExportsTarget(exportsField);
    if (target) addEntrypoint(entrypoints, '.', target);
  } else if (exportsField && typeof exportsField === 'object') {
    for (const [key, value] of Object.entries(exportsField)) {
      const target = resolveExportsTarget(value);
      if (!target) continue;
      if (key.includes('*') && target.includes('*')) {
        expandPatternEntrypoints(entrypoints, key, target, files);
      } else {
        addEntrypoint(entrypoints, key, target);
      }
    }
  }
  if (!entrypoints['.']) {
    const fallback = (pkgJson.module ?? pkgJson.main ?? 'index.js') as string;
    addEntrypoint(entrypoints, '.', fallback);
  }
  if (exportsField == null) addDeepImportEntrypoints(entrypoints, files);
  return entrypoints;
}

/** Walk `packageDir` and compute its runtime entrypoint map from `pkgJson`. */
export async function computeEntrypoints(
  packageDir: string,
  pkgJson: Record<string, unknown>,
  fs: PackageExportsFs = defaultFs,
): Promise<Record<string, string>> {
  const files = await walkFiles(fs, packageDir);
  return computeEntrypointsFromFiles(files, pkgJson);
}
