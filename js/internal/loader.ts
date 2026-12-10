/**
 * internal:loader — JS-side module resolution, transpilation, and import.meta population.
 *
 * Importing this module for its side effects installs the runtime's module
 * pipeline. It registers three callbacks with the Rust module loader through the
 * `internal:loader-hooks` bridge, and the Rust loader calls back into them for
 * every filesystem import:
 *
 *   - a resolve hook that turns an import specifier plus the referrer's directory
 *     into a canonical absolute path (handling relative paths, `file://` URLs,
 *     absolute paths, bare package specifiers via the package map, and extension
 *     probing for `.ts`/`.tsx`/`.mts`/`.mdx`/`.jsx`/`.mjs`/`.js`/`.json`);
 *   - an import.meta hook that populates `url`, `filename`, `dirname`, and a
 *     module-local `resolve()` on each filesystem module's `import.meta`;
 *   - a transpile hook that lowers TypeScript, MDX, and `.sql` modules to
 *     executable JavaScript with a source map.
 *
 * Bare specifiers are resolved against the package map produced by
 * `fino install` (surfaced through `internal:loader-hooks`). Resolution is
 * referrer-aware: a dependency is looked up first in the owning package's
 * `dependencies`, then in the root's, so nested packages can pin their own
 * versions. When no package map is present, bare specifiers fall back to being
 * resolved relative to the loader root.
 *
 * This module must remain synchronous — it has no top-level `await` — so it can
 * be statically imported from the bootstrap entry (`internal/main`) before the
 * event loop exists. Its filesystem calls bind through the synchronous
 * `internal:io/loader` family, so a Realm that replaces that family replaces
 * what resolution can observe.
 *
 * Resolution evaluates the Realm's import rules before it probes the
 * filesystem. Specifiers are normalized lexically (like URLs), then walked one
 * component at a time, following symlinks, so a missing file maps to the place
 * an existing one would be. A blocked target is refused with the specifier as
 * written, from a single throw site, whether or not it exists; on a
 * case-insensitive volume names are matched case-insensitively. Resolution uses
 * only builtins captured at load, because it runs in the importing Realm's
 * context. Neither `import()` nor `import.meta.resolve` can therefore be used
 * to discover host paths a Realm may not load.
 *
 * ```ts no_run
 * import 'internal:loader';
 * ```
 *
 * @internal
 */
import { lib } from 'internal:io/loader';
import { os, arch } from 'internal:process';
import {
  registerResolve,
  registerInitMeta,
  registerTranspile,
  getPackageMap,
  importDirective,
} from 'internal:loader-hooks';
import { transpile as transpileTypeScript } from 'fino:format/typescript';
import { compileMdx } from 'fino:format/mdx';
import { parseSqlModule, toSqlModuleSource } from 'fino:database/sql';
// Resolution runs inside the importing Realm, whose code may replace any
// builtin method. Everything below that runs per import uses only intrinsics
// from `internal:primordials`, captured before user code exists, so a guest
// can neither observe resolution (call counts, intermediate paths) nor steer it.
import {
  ArrayBufferCtor,
  ErrorCtor,
  JSONParse,
  NumberCtor,
  ObjectCreate,
  ObjectKeys,
  StringCtor,
  StringFromCharCode,
  StringPrototypeCharCodeAt,
  StringPrototypeEndsWith,
  StringPrototypeIndexOf,
  StringPrototypeLastIndexOf,
  StringPrototypeSlice,
  StringPrototypeStartsWith,
  Uint8ArrayCtor,
  decodeURIComponentIntrinsic,
} from 'internal:primordials';
const IS_DARWIN = os === 'darwin';
// Offset of st_mode in struct stat, and whether it is 16 bits wide.
const STAT_MODE_OFFSET = IS_DARWIN ? 4 : arch === 'aarch64' ? 16 : 24;
const S_IFMT = 61440;
const S_IFDIR = 16384;
const S_IFLNK = 40960;
const S_IFREG = 32768;
const PC_CASE_SENSITIVE = 11; // Darwin pathconf name
const MAX_SYMLINKS = 40; // matches Linux MAXSYMLINKS
const EXTENSIONS = '.ts .tsx .mts .mdx .jsx .mjs .js .json';
const HEX = '0123456789ABCDEF';

interface PackageMapPackage {
  dir: string;
  entrypoints?: Record<string, string>;
  dependencies?: Record<string, string>;
}
interface PackageMap {
  root: string;
  rootDependencies?: Record<string, string>;
  packages: Record<string, PackageMapPackage>;
}
/** A copy of `record` without a prototype, so lookups never reach guest-visible objects. */
function bare<T>(record: Record<string, T> | undefined): Record<string, T> {
  const out = ObjectCreate(null) as Record<string, T>;
  if (record === undefined || record === null) return out;
  const keys = ObjectKeys(record);
  for (let i = 0; i < keys.length; i++) out[keys[i]!] = record[keys[i]!]!;
  return out;
}
const packageMapJson = getPackageMap();
const parsedPackageMap: PackageMap | null = packageMapJson
  ? (JSONParse(packageMapJson) as PackageMap)
  : null;
const packageMap = parsedPackageMap
  ? {
      root: StringCtor(parsedPackageMap.root),
      rootDependencies: bare(parsedPackageMap.rootDependencies),
      packages: bare(
        (() => {
          const packages = bare(parsedPackageMap.packages);
          const out: Record<string, PackageMapPackage> = ObjectCreate(null);
          const ids = ObjectKeys(packages);
          for (let i = 0; i < ids.length; i++) {
            const pkg = packages[ids[i]!]!;
            out[ids[i]!] = {
              dir: StringCtor(pkg.dir),
              entrypoints: bare(pkg.entrypoints),
              dependencies: bare(pkg.dependencies),
            };
          }
          return out;
        })(),
      ),
    }
  : null;
// Longest prefix first, so the innermost owning package wins.
const packageOwners = packageMap
  ? ObjectKeys(packageMap.packages)
      .map((id) => ({
        prefix: packageMap.root + '/' + packageMap.packages[id]!.dir.replace(/\\/g, '/'),
        dependencies: packageMap.packages[id]!.dependencies!,
      }))
      .sort((a, b) => b.prefix.length - a.prefix.length)
  : [];

function encodeUtf8(value: string, terminate: boolean): Uint8Array {
  let length = 0;
  for (let i = 0; i < value.length; i++) {
    const code = StringPrototypeCharCodeAt(value, i);
    if (code < 128) length += 1;
    else if (code < 2048) length += 2;
    else if (code >= 55296 && code <= 56319 && i + 1 < value.length) {
      const low = StringPrototypeCharCodeAt(value, i + 1);
      if (low >= 56320 && low <= 57343) {
        length += 4;
        i++;
      } else length += 3;
    } else length += 3;
  }
  const bytes = new Uint8ArrayCtor(terminate ? length + 1 : length);
  let at = 0;
  for (let i = 0; i < value.length; i++) {
    let code = StringPrototypeCharCodeAt(value, i);
    if (code >= 55296 && code <= 56319 && i + 1 < value.length) {
      const low = StringPrototypeCharCodeAt(value, i + 1);
      if (low >= 56320 && low <= 57343) {
        code = 65536 + ((code - 55296) << 10) + (low - 56320);
        i++;
      } else code = 65533;
    } else if (code >= 55296 && code <= 57343) code = 65533;
    if (code < 128) bytes[at++] = code;
    else if (code < 2048) {
      bytes[at++] = 192 | (code >> 6);
      bytes[at++] = 128 | (code & 63);
    } else if (code < 65536) {
      bytes[at++] = 224 | (code >> 12);
      bytes[at++] = 128 | ((code >> 6) & 63);
      bytes[at++] = 128 | (code & 63);
    } else {
      bytes[at++] = 240 | (code >> 18);
      bytes[at++] = 128 | ((code >> 12) & 63);
      bytes[at++] = 128 | ((code >> 6) & 63);
      bytes[at++] = 128 | (code & 63);
    }
  }
  return bytes;
}
function decodeUtf8(bytes: Uint8Array, length: number): string {
  let out = '';
  for (let i = 0; i < length; ) {
    const lead = bytes[i]!;
    let code = 65533;
    let width = 1;
    if (lead < 128) code = lead;
    else if (lead >= 194 && lead < 224 && i + 1 < length) {
      code = ((lead & 31) << 6) | (bytes[i + 1]! & 63);
      width = 2;
    } else if (lead >= 224 && lead < 240 && i + 2 < length) {
      code = ((lead & 15) << 12) | ((bytes[i + 1]! & 63) << 6) | (bytes[i + 2]! & 63);
      width = 3;
    } else if (lead >= 240 && lead < 245 && i + 3 < length) {
      code =
        ((lead & 7) << 18) |
        ((bytes[i + 1]! & 63) << 12) |
        ((bytes[i + 2]! & 63) << 6) |
        (bytes[i + 3]! & 63);
      width = 4;
    }
    if (code >= 65536) {
      code -= 65536;
      out += StringFromCharCode(55296 + (code >> 10), 56320 + (code & 1023));
    } else out += StringFromCharCode(code);
    i += width;
  }
  return out;
}

const KIND_MISSING = 0;
const KIND_FILE = 1;
const KIND_DIR = 2;
const KIND_LINK = 3;
// Devices, FIFOs, and sockets: never a module, and reading one may not end.
const KIND_OTHER = 4;
const statBuffer = new ArrayBufferCtor(256);
const statBytes = new Uint8ArrayCtor(statBuffer);
const pathBuffer = new ArrayBufferCtor(4096);
const pathBytes = new Uint8ArrayCtor(pathBuffer);

/**
 * File type of `path` without following a final symlink; any failure is
 * missing. Only a regular file is `KIND_FILE`.
 */
function lstatKind(path: string): number {
  if (lib.symbols.lstat(encodeUtf8(path, true), statBuffer) !== 0) return KIND_MISSING;
  const at = STAT_MODE_OFFSET;
  const mode = IS_DARWIN
    ? statBytes[at]! | (statBytes[at + 1]! << 8)
    : statBytes[at]! | (statBytes[at + 1]! << 8) | (statBytes[at + 2]! << 16);
  const type = mode & S_IFMT;
  if (type === S_IFLNK) return KIND_LINK;
  if (type === S_IFDIR) return KIND_DIR;
  return type === S_IFREG ? KIND_FILE : KIND_OTHER;
}
/** The device of the last successful `lstatKind`, on Darwin (`dev_t` is 32-bit there). */
function lastDevice(): number {
  return statBytes[0]! + statBytes[1]! * 256 + statBytes[2]! * 65536 + statBytes[3]! * 16777216;
}
function readlink(path: string): string | null {
  const length = NumberCtor(lib.symbols.readlink(encodeUtf8(path, true), pathBuffer, 4096));
  if (length < 0 || length >= 4096) return null;
  return decodeUtf8(pathBytes, length);
}
/** Letter-case canonical form of an existing, symlink-free path. */
function canonicalCase(path: string): string {
  if (lib.symbols.realpath(encodeUtf8(path, true), pathBuffer) === null) return path;
  let length = 0;
  while (length < 4096 && pathBytes[length] !== 0) length++;
  return decodeUtf8(pathBytes, length);
}
/**
 * Whether names under `dir` compare case-insensitively.
 *
 * On macOS, fails safe (`true`) when `pathconf(_PC_CASE_SENSITIVE)` returns
 * `-1` (e.g. `EACCES`, `EPERM`, `EINVAL`, `ENOTSUP`, `ENOENT`): only an
 * explicit `1` disables case folding.
 */
function foldsCase(dir: string): boolean {
  return (
    IS_DARWIN && NumberCtor(lib.symbols.pathconf(encodeUtf8(dir, true), PC_CASE_SENSITIVE)) !== 1
  );
}

/** Collapse `.`, `..`, and repeated slashes in an absolute path without touching the disk. */
function normalizePath(path: string): string {
  let out = '';
  let start = 0;
  while (start <= path.length) {
    let end = StringPrototypeIndexOf(path, '/', start);
    if (end < 0) end = path.length;
    const segment = StringPrototypeSlice(path, start, end);
    if (segment === '..') {
      const slash = StringPrototypeLastIndexOf(out, '/');
      out = slash <= 0 ? '' : StringPrototypeSlice(out, 0, slash);
    } else if (segment !== '' && segment !== '.') {
      out = out + '/' + segment;
    }
    start = end + 1;
  }
  return out === '' ? '/' : out;
}

/** Where a module path leads, from walking it one component at a time. */
interface Walk {
  /** The target: canonical when it exists, otherwise where it would be. */
  path: string;
  kind: number;
  /** Whether the directory holding the target compares names case-insensitively. */
  folded: boolean;
}
/**
 * Walk a normalized absolute path component by component, following symlinks
 * (including dangling ones) the way the kernel would. Returns `null` when
 * `importer`'s rules block any name the walk would pass.
 *
 * Every name is checked before it is examined: each directory entered, each
 * symlink before it is followed, and each component its target names. A
 * directory name is refused when the rules block everything beneath it, the
 * final name when the rules block it. So no blocked directory is traversed,
 * even through a link or a `..`, and a refusal never depends on what lies
 * inside one. Each name is matched with the case rule of the volume that holds
 * it. A missing component ends the walk: the existing prefix is canonicalized,
 * the remainder appended lexically, and every remaining prefix checked, so a
 * missing file maps to (and is refused like) the place an existing sibling
 * would be.
 */
function walk(start: string, importer: string | null): Walk | null {
  let resolved = '';
  let rest = start;
  let links = 0;
  let kind = KIND_DIR;
  // Case rule for names inside `resolved`, and the device it was read for.
  let folded = foldsCase('/');
  let device = IS_DARWIN && lstatKind('/') === KIND_DIR ? lastDevice() : 0;
  // Case rule under which the last component was named.
  let namedFolded = folded;
  for (;;) {
    let from = 0;
    while (from < rest.length && StringPrototypeCharCodeAt(rest, from) === 47) from++;
    if (from >= rest.length) break;
    let end = StringPrototypeIndexOf(rest, '/', from);
    if (end < 0) end = rest.length;
    const segment = StringPrototypeSlice(rest, from, end);
    rest = StringPrototypeSlice(rest, end);
    if (segment === '.') continue;
    if (segment === '..') {
      // POSIX: `..` after a non-directory fails with ENOTDIR.
      if (kind !== KIND_DIR) return missing(resolved, '/..' + rest, folded, importer);
      const slash = StringPrototypeLastIndexOf(resolved, '/');
      resolved = slash <= 0 ? '' : StringPrototypeSlice(resolved, 0, slash);
      const dir = resolved === '' ? '/' : resolved;
      folded = foldsCase(dir);
      if (IS_DARWIN && lstatKind(dir) === KIND_DIR) device = lastDevice();
      continue;
    }
    const candidate = resolved + '/' + segment;
    if ((isLast(rest) ? blocked : dirBlocked)(importer, candidate, folded)) return null;
    namedFolded = folded;
    kind = lstatKind(candidate);
    if (kind === KIND_LINK) {
      const target = ++links > MAX_SYMLINKS ? null : readlink(candidate);
      if (target !== null) {
        if (StringPrototypeStartsWith(target, '/')) {
          resolved = '';
          folded = foldsCase('/');
          device = IS_DARWIN && lstatKind('/') === KIND_DIR ? lastDevice() : 0;
        }
        kind = KIND_DIR;
        rest = '/' + target + rest;
        if (expandedTargetBlocked(resolved, rest, importer, folded)) return null;
        continue;
      }
      kind = KIND_MISSING;
    }
    if (kind === KIND_MISSING) return missing(resolved, '/' + segment + rest, folded, importer);
    if (kind === KIND_DIR && IS_DARWIN && lastDevice() !== device) {
      device = lastDevice();
      folded = foldsCase(candidate);
    }
    resolved = candidate;
  }
  return { path: canonicalCase(resolved === '' ? '/' : resolved), kind, folded: namedFolded };
}
/**
 * The would-be target when `tail` (from component `..` or a missing name on)
 * cannot be walked under the existing, symlink-free `resolved`, or `null` if
 * any prefix of it is blocked under the case rule `folded` of `resolved`.
 */
function missing(
  resolved: string,
  tail: string,
  folded: boolean,
  importer: string | null,
): Walk | null {
  const base = resolved === '' ? '' : canonicalCase(resolved);
  const path = normalizePath(base + tail);
  let at = StringPrototypeStartsWith(path, base + '/') ? base.length + 1 : 1;
  while (at < path.length) {
    let end = StringPrototypeIndexOf(path, '/', at);
    if (end < 0) end = path.length;
    const prefix = StringPrototypeSlice(path, 0, end);
    if ((end === path.length ? blocked : dirBlocked)(importer, prefix, folded)) return null;
    at = end + 1;
  }
  return { path, kind: KIND_MISSING, folded };
}

function fileUrlFromPath(path: string): string {
  const bytes = encodeUtf8(path, false);
  let encoded = 'file://';
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i]!;
    if (
      byte === 47 ||
      (byte >= 48 && byte <= 57) ||
      (byte >= 65 && byte <= 90) ||
      (byte >= 97 && byte <= 122) ||
      byte === 45 ||
      byte === 46 ||
      byte === 95 ||
      byte === 126
    ) {
      encoded += StringFromCharCode(byte);
    } else {
      encoded += '%' + HEX[byte >> 4] + HEX[byte & 15];
    }
  }
  return encoded;
}

const OUTCOME_BLOCKED = 1;
const OUTCOME_MISSING = 2;
const OUTCOME_INVALID = 3;
const OUTCOME_PACKAGE_MISSING = 4;
/** Resolution outcome: a canonical path, or an `OUTCOME_*` code. */
type Outcome = string | number;

function blocked(from: string | null, path: string, folded: boolean): boolean {
  return importDirective(from, path, folded, false) === 'block';
}
/** Whether every path under the directory `path` is blocked, so a walk may not pass it. */
function dirBlocked(from: string | null, path: string, folded: boolean): boolean {
  return importDirective(from, path + '/', folded, true) === 'block';
}
/** Whether `rest` names no further component. */
function isLast(rest: string): boolean {
  for (let i = 0; i < rest.length; i++) if (StringPrototypeCharCodeAt(rest, i) !== 47) return false;
  return true;
}
function walkBlocked(from: string | null, target: Walk): boolean {
  return blocked(from, target.path, target.folded);
}
/**
 * Check an expanded symlink target (`resolved` + `rest`) against `importer`'s
 * rules before `walk()` follows any symlinked directories inside `target`.
 *
 * Leading `..` segments are collapsed lexically against the already-walked,
 * symlink-free `resolved` prefix (matching kernel resolution). Any `..` after
 * a normal segment stops the expansion and checks the `..`-free prefix as a
 * directory so symlinks before `..` are never collapsed out of order.
 */
function expandedTargetBlocked(
  resolved: string,
  rest: string,
  importer: string | null,
  folded: boolean,
): boolean {
  let base = resolved;
  let anchor = resolved;
  let sawNormal = false;
  let stoppedAtParent = false;
  let pos = 0;
  while (pos < rest.length) {
    while (pos < rest.length && StringPrototypeCharCodeAt(rest, pos) === 47) pos++;
    if (pos >= rest.length) break;
    let end = StringPrototypeIndexOf(rest, '/', pos);
    if (end < 0) end = rest.length;
    const segment = StringPrototypeSlice(rest, pos, end);
    pos = end;
    if (segment === '.') continue;
    if (segment === '..') {
      if (sawNormal) {
        stoppedAtParent = true;
        break;
      }
      const slash = StringPrototypeLastIndexOf(base, '/');
      base = slash <= 0 ? '' : StringPrototypeSlice(base, 0, slash);
      anchor = base;
      continue;
    }
    sawNormal = true;
    base = base + '/' + segment;
  }
  const expanded = base === '' ? '/' : base;
  const checkFolded = anchor === resolved ? folded : foldsCase(anchor === '' ? '/' : anchor);
  const directory = stoppedAtParent || StringPrototypeEndsWith(rest, '/');
  return lexicalBlocked(importer, expanded, checkFolded, directory);
}
/**
 * Whether the normalized pre-symlink path `path` or any of its directory
 * prefixes is blocked under `folded` case matching. Checking this before
 * `walk()` ensures a block naming a symlinked directory (such as `/tmp/*` on
 * macOS or an aliased tree) cannot be stripped when symlinks are dereferenced.
 */
function lexicalBlocked(
  from: string | null,
  path: string,
  folded: boolean,
  directory: boolean,
): boolean {
  let at = 1;
  while (at < path.length) {
    let end = StringPrototypeIndexOf(path, '/', at);
    if (end < 0) end = path.length;
    const prefix = StringPrototypeSlice(path, 0, end);
    const isFinal = end === path.length;
    if ((isFinal && !directory ? blocked : dirBlocked)(from, prefix, folded)) return true;
    at = end + 1;
  }
  return blocked(from, path, folded) || (directory && dirBlocked(from, path, folded));
}
/**
 * Resolve the normalized path `lexical` to a module file under `from`'s rules.
 *
 * Each lexical candidate (`lexical`, then `lexical + ext`) and every one of
 * its directory prefixes is checked before any probe or symlink dereference,
 * with case folding on case-insensitive volumes. Each candidate is then walked
 * in order, checking every name it passes: a blocked candidate refuses the
 * import whether or not it exists, and the first existing regular file wins. A
 * refusal therefore never depends on whether a blocked file exists. `exact`
 * disables extension probing; `directory` marks a specifier with a trailing
 * slash, which names a directory and so never a module.
 */
function resolvePath(
  lexical: string,
  from: string | null,
  exact: boolean,
  directory: boolean,
): Outcome {
  const rootFolded = foldsCase('/');
  if (lexicalBlocked(from, lexical, rootFolded, directory)) return OUTCOME_BLOCKED;
  const base = walk(lexical, from);
  if (
    base === null ||
    walkBlocked(from, base) ||
    (base.folded && !rootFolded && lexicalBlocked(from, lexical, true, directory))
  ) {
    return OUTCOME_BLOCKED;
  }
  if (directory) return OUTCOME_MISSING;
  if (base.kind === KIND_FILE) return base.path;
  if (exact) return OUTCOME_MISSING;
  let start = 0;
  while (start < EXTENSIONS.length) {
    let end = StringPrototypeIndexOf(EXTENSIONS, ' ', start);
    if (end < 0) end = EXTENSIONS.length;
    const candidate = lexical + StringPrototypeSlice(EXTENSIONS, start, end);
    start = end + 1;
    if (lexicalBlocked(from, candidate, rootFolded, false)) return OUTCOME_BLOCKED;
    const probed = walk(candidate, from);
    if (
      probed === null ||
      walkBlocked(from, probed) ||
      (probed.folded && !rootFolded && lexicalBlocked(from, candidate, true, false))
    ) {
      return OUTCOME_BLOCKED;
    }
    if (probed.kind === KIND_FILE) return probed.path;
  }
  return OUTCOME_MISSING;
}

function normalizeFileUrl(specifier: string): string | null {
  const rest = StringPrototypeSlice(specifier, 7);
  let path: string;
  if (StringPrototypeStartsWith(rest, '/')) path = rest;
  else if (StringPrototypeStartsWith(rest, 'localhost/')) path = StringPrototypeSlice(rest, 9);
  else throw new ErrorCtor(`Invalid file URL '${specifier}': non-local hosts are not supported`);
  try {
    return decodeURIComponentIntrinsic(path);
  } catch {
    throw new ErrorCtor(`Invalid file URL '${specifier}': malformed percent escape`);
  }
}
/** The package-map path for a bare specifier, or `null` without a package map. */
function packagePath(specifier: string, referrerDir: string | null): string | null {
  if (packageMap === null) return null;
  let packageName = specifier;
  let subpath = '.';
  const firstSlash = StringPrototypeIndexOf(specifier, '/');
  const nameEnd = StringPrototypeStartsWith(specifier, '@')
    ? firstSlash < 0
      ? -1
      : StringPrototypeIndexOf(specifier, '/', firstSlash + 1)
    : firstSlash;
  if (nameEnd >= 0) {
    packageName = StringPrototypeSlice(specifier, 0, nameEnd);
    subpath = './' + StringPrototypeSlice(specifier, nameEnd + 1);
  }
  let packageId: string | undefined = packageMap.rootDependencies[packageName];
  if (referrerDir !== null) {
    for (let i = 0; i < packageOwners.length; i++) {
      const owner = packageOwners[i]!;
      if (
        referrerDir === owner.prefix ||
        StringPrototypeStartsWith(referrerDir, owner.prefix + '/')
      ) {
        packageId = owner.dependencies[packageName] ?? packageId;
        break;
      }
    }
  }
  if (packageId === undefined) {
    throw new ErrorCtor(
      `Cannot resolve package '${specifier}': no package-map entry. Run 'fino install'.`,
    );
  }
  const pkg = packageMap.packages[packageId];
  if (pkg === undefined) {
    throw new ErrorCtor(
      `Cannot resolve package '${specifier}': missing package-map record for '${packageId}'`,
    );
  }
  const target = pkg.entrypoints![subpath];
  if (target === undefined) {
    throw new ErrorCtor(`Cannot resolve package subpath '${specifier}' from package map`);
  }
  return normalizePath(packageMap.root + '/' + pkg.dir + '/' + target);
}
/**
 * Classify `specifier` as a canonical path or an `OUTCOME_*` code.
 *
 * `from` is the importer whose rules apply, or `null` for an importer with no
 * specifier. The specifier is checked as written, then every path is resolved
 * through `resolvePath`. Specifiers containing NUL are invalid: C path APIs
 * would read only their prefix.
 */
function classify(
  specifier: string,
  referrerDir: string | null,
  root: string,
  from: string | null,
): Outcome {
  if (StringPrototypeIndexOf(specifier, '\0') >= 0) return OUTCOME_INVALID;
  if (importDirective(from, specifier, false, false) === 'block') {
    return OUTCOME_BLOCKED;
  }
  const directory = StringPrototypeEndsWith(specifier, '/');
  let raw: string;
  if (StringPrototypeStartsWith(specifier, './') || StringPrototypeStartsWith(specifier, '../')) {
    raw = (referrerDir ?? root) + '/' + specifier;
  } else if (StringPrototypeStartsWith(specifier, 'file://')) {
    raw = normalizeFileUrl(specifier)!;
    if (StringPrototypeIndexOf(raw, '\0') >= 0) return OUTCOME_INVALID;
  } else if (StringPrototypeStartsWith(specifier, '/')) {
    raw = specifier;
  } else {
    const mapped = packagePath(specifier, referrerDir);
    if (mapped !== null) {
      const outcome = resolvePath(mapped, from, true, false);
      return outcome === OUTCOME_MISSING ? OUTCOME_PACKAGE_MISSING : outcome;
    }
    raw = root + '/' + specifier;
  }
  return resolvePath(normalizePath(raw), from, false, directory);
}
/** Resolve `specifier` to a canonical path, throwing from this one site on failure. */
function resolveTarget(
  specifier: string,
  referrerDir: string | null,
  root: string,
  from: string | null,
  notFound: string,
): string {
  const outcome = classify(specifier, referrerDir, root, from);
  if (typeof outcome === 'string') return outcome;
  throw new ErrorCtor(
    outcome === OUTCOME_BLOCKED
      ? `Import of '${specifier}' is blocked in this Realm`
      : outcome === OUTCOME_INVALID
        ? `Invalid module specifier '${specifier}': contains a NUL byte`
        : outcome === OUTCOME_PACKAGE_MISSING
          ? `Cannot resolve package '${specifier}': mapped file not found`
          : `${notFound} '${specifier}': No such file or directory`,
  );
}
/**
 * Resolve a module specifier to a canonical absolute path.
 *
 * This is the resolve hook the Rust module loader invokes for every filesystem
 * import. `referrerDir` is the directory of the importing module, or `null` when
 * there is no filesystem referrer (built-in or realm entry), in which case
 * resolution is anchored at `root`, the loader's root directory.
 *
 * Relative specifiers (`./`, `../`) resolve against the referrer directory,
 * `file://` URLs are normalized to a local path, and absolute specifiers are
 * used as-is. Anything else is treated as a bare package specifier and looked up
 * in the package map; if that yields nothing, it falls back to being resolved
 * relative to `root`. The chosen path is normalized lexically and walked with
 * symlinks followed; if it is not a file (and has no trailing slash) the loader
 * probes `.ts`, `.tsx`, `.mts`, `.mdx`, `.jsx`, `.mjs`, `.js`, and `.json`
 * extensions in that order. Specifiers containing NUL are rejected.
 *
 * `from`'s import rules (or the host's scoped rule view when loading a Realm
 * entry or unattributed user import) are always enforced before and during the
 * filesystem walk (see `resolvePath`).
 *
 * Throws if the target is blocked, if the specifier cannot be resolved to an
 * existing file, and (via the package-map lookup) if a bare specifier has no
 * package-map entry — the error message suggests running `fino install`.
 */
function resolve(
  specifier: string,
  referrerDir: string | null,
  root: string,
  from: string | null = null,
): string {
  return resolveTarget(StringCtor(specifier), referrerDir, root, from, 'Cannot resolve module');
}
/**
 * Populate `import.meta` for a filesystem module.
 *
 * This is the import.meta hook the Rust module loader invokes after a filesystem
 * module is parsed, with `filename` set to the module's absolute canonical path
 * and `root` the loader root. It sets `import.meta.url` to the module's
 * `file://` URL, `import.meta.filename` to the canonical path, and
 * `import.meta.dirname` to the containing directory (falling back to `root` for
 * a path with no parent directory).
 *
 * It also installs `import.meta.resolve(specifier)`, a synchronous resolver
 * scoped to this module. Built-in specifiers (`fino:*`, `internal:*`) are
 * returned unchanged, as is a specifier the Realm's rules route through a
 * Remap, Source, Facade, or Installed directive; every other specifier is
 * resolved with the same rules as
 * the loader's resolve hook — relative to the module's own directory, and
 * subject to the Realm's import rules for this module — and the result is
 * returned as a `file://` URL. The scoped resolver throws if the target is
 * blocked or cannot be resolved to an existing file.
 */
function initImportMeta(
  importMeta: ImportMeta & {
    url?: string;
    filename?: string;
    dirname?: string;
    resolve?: (spec: string) => string;
  },
  filename: string,
  root: string,
): void {
  const from = fileUrlFromPath(filename);
  importMeta.url = from;
  importMeta.filename = filename;
  const lastSlash = StringPrototypeLastIndexOf(filename, '/');
  const dirname = lastSlash > 0 ? StringPrototypeSlice(filename, 0, lastSlash) : root;
  importMeta.dirname = dirname;
  importMeta.resolve = function resolve(value) {
    const spec = StringCtor(value);
    if (StringPrototypeStartsWith(spec, 'fino:') || StringPrototypeStartsWith(spec, 'internal:')) {
      return spec;
    }
    // A specifier the rules route elsewhere is resolved by the loader, not the
    // filesystem, so it names itself without any probe.
    const directive = importDirective(from, spec, false, false);
    if (
      directive === 'remap' ||
      directive === 'source' ||
      directive === 'facade' ||
      directive === 'installed'
    ) {
      return spec;
    }
    return fileUrlFromPath(resolveTarget(spec, dirname, root, from, 'Cannot resolve'));
  };
}
/**
 * Lower a module's source to executable JavaScript with a source map.
 *
 * This is the transpile hook the Rust module loader invokes for source it cannot
 * run directly. `filename` selects the pipeline: a `.sql` path is first parsed as
 * a SQL module and rewritten to a TypeScript wrapper, and everything else is
 * transpiled as TypeScript. Both paths run through `fino:format/typescript`, so
 * the returned `code` is JavaScript and `map` is its source map.
 *
 * Throws if compilation fails, joining the underlying diagnostic messages into
 * the error (with a generic fallback message when none are reported).
 */
function transpile(
  source: string,
  filename: string,
): {
  code: string;
  map: string;
} {
  if (StringPrototypeEndsWith(filename, '.mdx')) {
    const result = compileMdx(source, { filename });
    if (!result.ok) {
      throw new Error(
        result.diagnostics
          .map((diagnostic) => `${diagnostic.line}:${diagnostic.column} ${diagnostic.message}`)
          .join('\n') || `Unable to compile MDX module ${filename}`,
      );
    }
    return {
      code: result.code,
      map: result.map,
    };
  }
  if (StringPrototypeEndsWith(filename, '.sql')) {
    const generated = toSqlModuleSource(parseSqlModule(source, { source: filename }));
    const result = transpileTypeScript(generated, { filename: filename + '.ts' });
    if (!result.ok) {
      throw new Error(
        result.errors.map((error) => error.message).join('\n') ||
          `Unable to compile SQL module ${filename}`,
      );
    }
    return {
      code: result.code,
      map: result.map,
    };
  }
  const result = transpileTypeScript(source, { filename });
  if (!result.ok) {
    throw new Error(
      result.errors.map((error) => error.message).join('\n') || `Unable to transpile ${filename}`,
    );
  }
  return {
    code: result.code,
    map: result.map,
  };
}
registerResolve(resolve);
registerInitMeta(initImportMeta);
registerTranspile(transpile);
