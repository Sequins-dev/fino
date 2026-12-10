/**
 * internal:package-map — shared schema, validation, and I/O for `.fino/package-map.json`.
 *
 * `fino install` writes `.fino/package-map.json` to record the flat resolved
 * dependency graph and each package's extracted directory and entrypoints.
 * Both `internal:package_manager` and `internal:docs/packages` share this
 * module so schema validation, path safety checks, and serialization stay
 * consistent.
 *
 * @internal
 */
import { DiskFileSystem } from 'fino:file';
import { dirname, join } from 'fino:file/path';

const defaultFs = new DiskFileSystem();
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Minimal filesystem capability needed to read and write `.fino/package-map.json`. */
export type PackageMapFs = Pick<DiskFileSystem, 'readFile' | 'writeFile' | 'mkdirRecursive'>;

/** Current `.fino/package-map.json` schema version. */
export const PACKAGE_MAP_VERSION = 1;

/** Project-relative path of the package map artifact. */
export const PACKAGE_MAP_RELATIVE_PATH = '.fino/package-map.json';

// An optional scope and a name, neither starting with `.` (a path segment) or
// `-` (an option, when a name is passed on a command line).
const PACKAGE_NAME = /^(?:@[a-z0-9_~][a-z0-9._~-]*\/)?[a-z0-9_~][a-z0-9._~-]*$/i;

/** One installed package record inside `.fino/package-map.json`. */
export interface PackageMapEntry {
  name: string;
  version: string;
  dir: string;
  entrypoints: Record<string, string>;
  dependencies: Record<string, string>;
}

/** Normalized schema of `.fino/package-map.json`. */
export interface PackageMap {
  version: number;
  root: string;
  registry?: string;
  rootDependencies: Record<string, string>;
  packages: Record<string, PackageMapEntry>;
}

/**
 * Whether `name` is a valid package name: an optional `@scope/` and a name of
 * letters, digits, and `._~-`, neither part starting with `.` or `-`.
 */
export function isPackageName(name: string): boolean {
  return PACKAGE_NAME.test(name);
}

/** Whether `dir` stays strictly relative to the project root without parent traversal. */
export function isSafePackageDir(dir: string): boolean {
  return dir.length > 0 && !dir.startsWith('/') && !dir.split('/').includes('..');
}

/** Return the `.fino/package-map.json` path under `root`. */
export function packageMapPath(root: string): string {
  const base = root.replace(/\/+$/, '');
  return join(base === '' ? '/' : base, PACKAGE_MAP_RELATIVE_PATH).toString();
}

function stringRecord(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value !== undefined && value !== null) out[key] = String(value);
  }
  return out;
}

/**
 * Validate and normalize a parsed JSON payload into a `PackageMap`, returning
 * `null` if the top-level value is not an object. Malformed package records
 * missing string `name`, `version`, or `dir` fields are skipped.
 */
export function parsePackageMap(raw: unknown): PackageMap | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const version = typeof obj.version === 'number' ? obj.version : PACKAGE_MAP_VERSION;
  const root = typeof obj.root === 'string' ? obj.root : '';
  const registry = typeof obj.registry === 'string' ? obj.registry : undefined;
  const rootDependencies = stringRecord(obj.rootDependencies);
  const packages: Record<string, PackageMapEntry> = {};
  if (obj.packages && typeof obj.packages === 'object' && !Array.isArray(obj.packages)) {
    for (const [id, entry] of Object.entries(obj.packages)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      if (
        typeof rec.name !== 'string' ||
        typeof rec.version !== 'string' ||
        typeof rec.dir !== 'string'
      ) {
        continue;
      }
      packages[id] = {
        name: rec.name,
        version: rec.version,
        dir: rec.dir,
        entrypoints: stringRecord(rec.entrypoints),
        dependencies: stringRecord(rec.dependencies),
      };
    }
  }
  return {
    version,
    root,
    ...(registry !== undefined ? { registry } : {}),
    rootDependencies,
    packages,
  };
}

/** Read and parse `.fino/package-map.json` under `root`, returning `null` if missing or invalid. */
export async function readPackageMap(
  root: string,
  fs: PackageMapFs = defaultFs,
): Promise<PackageMap | null> {
  try {
    const raw = JSON.parse(textDecoder.decode(await fs.readFile(packageMapPath(root))));
    return parsePackageMap(raw);
  } catch {
    return null;
  }
}

/** Serialize `map` deterministically (with sorted package keys) to `.fino/package-map.json`. */
export async function writePackageMap(
  root: string,
  map: PackageMap,
  fs: PackageMapFs = defaultFs,
): Promise<void> {
  const path = packageMapPath(root);
  const sortedPackages = Object.fromEntries(
    Object.entries(map.packages).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
  const payload: PackageMap = {
    version: map.version,
    root: map.root,
    ...(map.registry !== undefined ? { registry: map.registry } : {}),
    rootDependencies: map.rootDependencies,
    packages: sortedPackages,
  };
  await fs.mkdirRecursive(dirname(path));
  await fs.writeFile(path, textEncoder.encode(JSON.stringify(payload, null, 2) + '\n'));
}
