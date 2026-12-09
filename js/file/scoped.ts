/**
 * fino:file/scoped — a `FileSystem` confined to granted read and write roots.
 *
 * `ScopedFileSystem` wraps any provider (the disk by default) and lets a
 * caller reach only paths beneath the roots it was granted: read roots for
 * `stat`, `open` for reading, directory listing, and `readFile`; write roots
 * for creating, writing, renaming, linking, and removing. Hand one to code you
 * do not fully trust — an AI sandbox, a model-driven file tool, a plugin —
 * instead of the ambient disk. `scopedFileSystem(root, { access })` is the
 * one-root shorthand.
 *
 * ## Containment rules
 *
 * A path is permitted only when its canonical form, with every symbolic link
 * resolved, lies at or beneath the canonical form of a granted root, so `..`
 * segments and links inside a root cannot reach outside it.
 *
 * - Following operations (`stat`, `open`, `readFile`, `writeFile`, `mkdir`,
 *   `dir`, `realpath`) resolve the whole path. A path that does not exist yet
 *   is checked through its nearest existing ancestor, and a dangling link is
 *   refused, because creating it would follow the link to an unchecked place.
 * - Non-following operations (`lstat`, `readlink`, `unlink`, `rmdir`,
 *   `rename`, `symlink`) act on the final component itself, so only its
 *   parent directory is resolved. Removing or renaming a link never touches
 *   its target. A link may point anywhere — following it later is checked.
 * - Write roots do not imply read access; grant both when a caller needs both.
 * - Relative paths resolve against `cwd` when one is configured and are
 *   refused otherwise. Roots that do not exist grant nothing.
 *
 * - Paths containing a NUL byte are refused.
 *
 * Containment is checked before existence, so a scoped caller cannot probe
 * whether a path outside its roots exists: it sees `FileSystemScopeError`
 * (`code: 'EACCES'`) either way.
 *
 * Entries returned by `dir()`, `entry()`, `readdir()`, and `glob()` are
 * bound to the scope, so walking to a child, opening it, creating, or
 * removing through an entry is checked like a direct call.
 *
 * ## Races and links
 *
 * On the local disk every operation runs from a descriptor for the granted
 * root and walks the checked path one component at a time with `openat` and
 * `O_NOFOLLOW` (`internal:file/confined`). A link swapped in between the
 * check and the use, by any process sharing the filesystem, makes the
 * operation fail with `FileSystemScopeError` instead of escaping the root.
 * Hard links are ordinary directory entries: a hard link someone else placed
 * inside a root to a file outside it is followed, so do not grant roots that
 * untrusted users can hard-link into. Other providers (in-memory,
 * simulated) get the policy check followed by the provider's own operation.
 * Synchronous `*Sync` methods are not offered.
 *
 * ## Example
 *
 * ```ts no_run
 * import { scopedFileSystem, ScopedFileSystem } from 'fino:file/scoped';
 *
 * const project = scopedFileSystem('/srv/project', { access: 'read-write' });
 * await project.writeFile('/srv/project/out.txt', new TextEncoder().encode('ok'));
 * await project.readFile('/etc/passwd'); // throws FileSystemScopeError
 *
 * const reviewer = new ScopedFileSystem({ read: ['/srv/project'], write: ['/tmp/review'] });
 * ```
 */
import { DiskFileSystem } from 'fino:file';
import { basename, dirname, isAbsolute, join, normalize, resolve, type Path } from 'fino:file/path';
import { ConfinedDirectory } from 'internal:file/confined';
import { DT_DIR, DT_LNK, DT_REG, DT_UNKNOWN } from 'internal:file/constants';
import { DirEntry, Entry, entryFor } from 'internal:file/entry';
import { glob as globWalk, type GlobOptions } from 'internal:file/glob';
import { FileSystem, HOST_DISK, type FileHandle } from 'internal:file/provider';
import type { Stat } from 'internal:file/stat';

/** Which root list a check uses. */
export type ScopeAccess = 'read' | 'write';

/**
 * Error thrown when a path falls outside the granted roots, is relative with
 * no `cwd`, or is a dangling link a write would follow.
 */
export class FileSystemScopeError extends Error {
  /** POSIX-style code, so callers that switch on `code` treat it as a denial. */
  readonly code = 'EACCES';
  /** The path as the caller gave it. */
  readonly path: string;
  /** Whether a read or a write root was required. */
  readonly access: ScopeAccess;
  /** Describe a denied `access` to `path`. */
  constructor(path: string, access: ScopeAccess, reason = `outside the granted ${access} roots`) {
    super(`${path} is ${reason}`);
    this.name = 'FileSystemScopeError';
    this.path = path;
    this.access = access;
  }
}

/** Options for `new ScopedFileSystem()`. */
export interface ScopedFileSystemOptions {
  /** Absolute roots beneath which existing paths may be read. */
  read?: readonly string[] | undefined;
  /** Absolute roots beneath which paths may be created, changed, or removed. */
  write?: readonly string[] | undefined;
  /** Absolute directory that relative paths resolve against. */
  cwd?: string | undefined;
  /** Provider the checked operations run on. Defaults to the disk. */
  base?: FileSystem | undefined;
}

/** Options for `scopedFileSystem()`. */
export interface ScopedRootOptions {
  /** `'read'` (default) grants only reads; `'read-write'` grants both. */
  access?: 'read' | 'read-write' | undefined;
  /** Provider the checked operations run on. Defaults to the disk. */
  base?: FileSystem | undefined;
}

/**
 * Confine a provider to one `root`, read-only unless `access` is
 * `'read-write'`. Relative paths resolve against `root`.
 */
export function scopedFileSystem(root: string, options: ScopedRootOptions = {}): ScopedFileSystem {
  const access = options.access ?? 'read';
  if (access !== 'read' && access !== 'read-write') {
    throw new TypeError("access must be 'read' or 'read-write'");
  }
  return new ScopedFileSystem({
    read: [root],
    write: access === 'read-write' ? [root] : [],
    cwd: root,
    base: options.base,
  });
}

function normalizeRoots(name: string, roots: readonly string[] | undefined): readonly string[] {
  return Object.freeze(
    (roots ?? []).map((root) => {
      if (typeof root !== 'string' || !isAbsolute(root))
        throw new TypeError(`${name} roots must be absolute`);
      return normalize(root).toString().replace(/\/+$/, '') || '/';
    }),
  );
}

function isWithin(path: string, root: string): boolean {
  return root === '/' || path === root || path.startsWith(`${root}/`);
}

function missing(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === 'ENOENT';
}

function isWriteMode(mode: string): boolean {
  return /[wax+]/.test(mode);
}

/** A checked path: the caller's absolute form, its canonical target, and the root containing it. */
interface Location {
  path: string;
  canonical: string;
  root: string;
}

function relativeTo(root: string, canonical: string): string {
  if (canonical === root) return '';
  return root === '/' ? canonical.slice(1) : canonical.slice(root.length + 1);
}

function dtypeOf(stat: Stat): number {
  if (stat.isDirectory()) return DT_DIR;
  if (stat.isFile()) return DT_REG;
  if (stat.isSymlink()) return DT_LNK;
  return DT_UNKNOWN;
}

function entryDtype(entry: {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymlink(): boolean;
}): number {
  if (entry.isDirectory()) return DT_DIR;
  if (entry.isFile()) return DT_REG;
  if (entry.isSymlink()) return DT_LNK;
  return DT_UNKNOWN;
}

/** A `FileSystem` that permits only paths beneath its granted roots. */
export class ScopedFileSystem extends FileSystem {
  /** Normalized read roots. */
  readonly readRoots: readonly string[];
  /** Normalized write roots. */
  readonly writeRoots: readonly string[];
  /** Directory relative paths resolve against, or `null`. */
  readonly cwd: string | null;
  #base: FileSystem;

  /** Create a scope. Throws `TypeError` for a relative root or `cwd`. */
  constructor(options: ScopedFileSystemOptions = {}) {
    super();
    this.readRoots = normalizeRoots('read', options.read);
    this.writeRoots = normalizeRoots('write', options.write);
    if (
      options.cwd !== undefined &&
      (typeof options.cwd !== 'string' || !isAbsolute(options.cwd))
    ) {
      throw new TypeError('cwd must be absolute');
    }
    this.cwd = options.cwd === undefined ? null : normalize(options.cwd).toString();
    // DiskFileSystem implements the contract with wider optional signatures.
    this.#base = options.base ?? (new DiskFileSystem() as unknown as FileSystem);
  }

  /**
   * Return the canonical path a following operation on `path` reaches, or
   * throw `FileSystemScopeError` when it is outside the `access` roots. The
   * path may not exist yet.
   */
  async resolve(path: Path | string, access: ScopeAccess): Promise<string> {
    return (await this.#locate(path, access, true)).canonical;
  }

  /**
   * Return the location a non-following operation on `path` acts on — its
   * canonical parent joined with its own name — or throw
   * `FileSystemScopeError` when that is outside the `access` roots.
   */
  async resolveEntry(path: Path | string, access: ScopeAccess): Promise<string> {
    return (await this.#locate(path, access, false)).canonical;
  }

  /** `stat` an existing path beneath a read root. */
  async stat(path: Path | string): Promise<Stat> {
    const at = await this.#locate(path, 'read', true);
    return this.#run(
      at,
      'read',
      (dir, rel) => dir.stat(rel),
      () => this.#base.stat(at.canonical),
    );
  }

  /** `lstat` a path whose parent is beneath a read root. */
  async lstat(path: Path | string): Promise<Stat> {
    const at = await this.#locate(path, 'read', false);
    return this.#run(
      at,
      'read',
      (dir, rel) => dir.lstat(rel),
      () => this.#base.lstat(at.canonical),
    );
  }

  /**
   * Open a file. Modes that write (`w`, `a`, `x`, or `+`) need a write root;
   * `+` modes also need a read root.
   */
  async open(path: Path | string, mode = 'r'): Promise<FileHandle> {
    const access: ScopeAccess = isWriteMode(mode) ? 'write' : 'read';
    const at = await this.#locate(path, access, true);
    if (access === 'write' && mode.includes('+') && !(await this.#rootOf('read', at.canonical))) {
      throw new FileSystemScopeError(String(path), 'read');
    }
    return this.#run(
      at,
      access,
      (dir, rel) => dir.open(rel, mode, this) as unknown as FileHandle,
      () => this.#base.open(at.canonical, mode),
    );
  }

  /** Open a directory beneath a read root as an entry bound to this scope. */
  async dir(path: Path | string): Promise<DirEntry> {
    const stat = await this.stat(path);
    const text = this.#absolute(path, 'read');
    if (!stat.isDirectory()) throw new Error(`'${text}' is not a directory`);
    return new DirEntry(basename(text), text, this, DT_DIR);
  }

  /** Describe one entry beneath a read root, bound to this scope. */
  async entry(path: Path | string): Promise<Entry> {
    const stat = await this.lstat(path);
    const text = this.#absolute(path, 'read');
    return entryFor(basename(text), text, this, dtypeOf(stat));
  }

  /** List a directory beneath a read root; the entries are bound to this scope. */
  async readdir(path: Path | string): Promise<Entry[]> {
    const at = await this.#locate(path, 'read', true);
    const listed = await this.#run(
      at,
      'read',
      (dir, rel) => dir.list(rel),
      async () => {
        const children = this.#base.readdir
          ? await this.#base.readdir(at.canonical)
          : await ((await this.#base.dir(at.canonical)) as DirEntry).entries();
        return (children as Entry[]).map((child) => ({
          name: child.name,
          dtype: entryDtype(child),
        }));
      },
    );
    return listed.map(({ name, dtype }) => entryFor(name, join(at.path, name), this, dtype));
  }

  /**
   * Walk the scope matching entries against a glob pattern. Directories
   * outside the read roots are skipped, as are their contents.
   */
  glob(pattern: string, options?: GlobOptions): AsyncGenerator<Entry> {
    const listDir = async (dir: string): Promise<Entry[]> => {
      try {
        return await this.readdir(dir);
      } catch (error) {
        if (error instanceof FileSystemScopeError) return [];
        throw error;
      }
    };
    return globWalk(listDir, pattern, {
      ...options,
      ...(options?.cwd === undefined && this.cwd !== null ? { cwd: this.cwd } : {}),
    }) as AsyncGenerator<Entry>;
  }

  /** Create a directory beneath a write root. */
  async mkdir(path: Path | string, mode?: number): Promise<void> {
    const at = await this.#locate(path, 'write', true);
    return this.#run(
      at,
      'write',
      (dir, rel) => dir.mkdir(rel, mode ?? 0o755),
      () => this.#base.mkdir(at.canonical, mode),
    );
  }

  /** Remove an empty directory beneath a write root, without following a link. */
  async rmdir(path: Path | string): Promise<void> {
    const at = await this.#locate(path, 'write', false);
    return this.#run(
      at,
      'write',
      (dir, rel) => dir.rmdir(rel),
      () => this.#base.rmdir(at.canonical),
    );
  }

  /** Remove a file or link beneath a write root, without following a link. */
  async unlink(path: Path | string): Promise<void> {
    const at = await this.#locate(path, 'write', false);
    return this.#run(
      at,
      'write',
      (dir, rel) => dir.unlink(rel),
      () => this.#base.unlink(at.canonical),
    );
  }

  /** Rename within write roots; neither end follows a final link. */
  async rename(oldPath: Path | string, newPath: Path | string): Promise<void> {
    const from = await this.#locate(oldPath, 'write', false);
    const to = await this.#locate(newPath, 'write', false);
    if (!this.#hostDisk) return this.#base.rename(from.canonical, to.canonical);
    return this.#run(from, 'write', (dir, rel) => {
      if (to.root === from.root) return dir.rename(rel, dir, relativeTo(to.root, to.canonical));
      const target = ConfinedDirectory.open(to.root);
      try {
        return dir.rename(rel, target, relativeTo(to.root, to.canonical));
      } finally {
        target.close();
      }
    });
  }

  /** Read a link whose parent is beneath a read root. */
  async readlink(path: Path | string): Promise<string> {
    const at = await this.#locate(path, 'read', false);
    return this.#run(
      at,
      'read',
      (dir, rel) => dir.readlink(rel),
      () => this.#base.readlink(at.canonical),
    );
  }

  /**
   * Create `linkpath` beneath a write root. The `target` text is stored as
   * given; operations that later follow the link are checked against the
   * roots where it actually leads.
   */
  async symlink(target: Path | string, linkpath: Path | string): Promise<void> {
    const at = await this.#locate(linkpath, 'write', false);
    return this.#run(
      at,
      'write',
      (dir, rel) => dir.symlink(String(target), rel),
      () => this.#base.symlink(target, at.canonical),
    );
  }

  /** Canonical path of an existing path beneath a read root. */
  async realpath(path: Path | string): Promise<string> {
    const at = await this.#locate(path, 'read', true);
    await this.stat(at.canonical);
    return at.canonical;
  }

  /** Read a whole file beneath a read root. */
  override async readFile(path: Path | string): Promise<Uint8Array> {
    const file = await this.open(path, 'r');
    try {
      return await file.bytes();
    } finally {
      await file.close();
    }
  }

  /** Create or replace a whole file beneath a write root. */
  override async writeFile(
    path: Path | string,
    data: Uint8Array | ArrayBuffer | ArrayBufferView,
  ): Promise<void> {
    if (
      !(data instanceof Uint8Array) &&
      !(data instanceof ArrayBuffer) &&
      !ArrayBuffer.isView(data)
    ) {
      throw new TypeError('writeFile data must be a Uint8Array, ArrayBuffer, or ArrayBufferView');
    }
    const bytes =
      data instanceof Uint8Array
        ? data
        : data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const file = await this.open(path, 'w');
    try {
      const writer = file.writer();
      await writer.write(bytes);
      await writer.close();
    } finally {
      await file.close();
    }
  }

  get #hostDisk(): boolean {
    return (this.#base as unknown as Record<symbol, unknown>)[HOST_DISK] === true;
  }

  /** Check `path` for a following or non-following operation. */
  async #locate(path: Path | string, access: ScopeAccess, follow: boolean): Promise<Location> {
    const text = this.#absolute(path, access);
    const parent = dirname(text).toString();
    const name = basename(text);
    let canonical: string | null;
    if (follow || parent === text || name === '' || name === '.' || name === '..') {
      canonical = await this.#canonicalTarget(text);
    } else {
      const canonicalParent = await this.#canonicalTarget(parent);
      canonical = canonicalParent === null ? null : join(canonicalParent, name).toString();
    }
    if (canonical === null) throw new FileSystemScopeError(String(path), access);
    const root = await this.#rootOf(access, canonical);
    if (root === null) throw new FileSystemScopeError(String(path), access);
    return { path: text, canonical, root };
  }

  /**
   * Run a checked operation: on the host disk, beneath a descriptor for the
   * containing root without following links; elsewhere, through `fallback`.
   */
  async #run<T>(
    at: Location,
    access: ScopeAccess,
    confined: (dir: ConfinedDirectory, relative: string) => T | Promise<T>,
    fallback?: () => Promise<T>,
  ): Promise<T> {
    if (!this.#hostDisk && fallback) return fallback();
    let dir: ConfinedDirectory;
    try {
      dir = ConfinedDirectory.open(at.root);
    } catch (error) {
      if (missing(error)) throw new FileSystemScopeError(at.path, access);
      throw error;
    }
    try {
      return await confined(dir, relativeTo(at.root, at.canonical));
    } catch (error) {
      // The checked path no longer resolves without links: it changed. (Darwin
      // reports a link where a directory is required as ENOTDIR.) A path that
      // was never valid fails the check above, before reaching here.
      const code = (error as { code?: string } | null)?.code;
      if (code === 'ELOOP' || code === 'ENOTDIR') {
        throw new FileSystemScopeError(at.path, access, 'changed while it was being checked');
      }
      throw error;
    } finally {
      dir.close();
    }
  }

  #absolute(path: Path | string, access: ScopeAccess): string {
    const text = String(path);
    if (text.includes('\0')) throw new FileSystemScopeError(text, access, 'a path with a NUL byte');
    if (isAbsolute(text)) return normalize(text).toString();
    if (this.cwd === null)
      throw new FileSystemScopeError(text, access, 'relative and no cwd is set');
    return resolve(this.cwd, text).toString();
  }

  /** The canonical granted root containing `canonical`, or `null`. */
  async #rootOf(access: ScopeAccess, canonical: string): Promise<string | null> {
    for (const root of access === 'read' ? this.readRoots : this.writeRoots) {
      let canonicalRoot: string;
      try {
        canonicalRoot = await this.#base.realpath(root);
      } catch (error) {
        if (missing(error)) continue;
        throw error;
      }
      if (isWithin(canonical, canonicalRoot)) return canonicalRoot;
    }
    return null;
  }

  async #isLink(path: string): Promise<boolean> {
    try {
      return (await this.#base.lstat(path)).isSymlink();
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  }

  /** Resolve a path that may not exist through its nearest existing ancestor. */
  async #canonicalTarget(clean: string): Promise<string | null> {
    const suffix: string[] = [];
    let current = clean;
    for (;;) {
      try {
        const base = await this.#base.realpath(current);
        return suffix.length === 0 ? base : join(base, ...suffix).toString();
      } catch (error) {
        if (!missing(error)) throw error;
      }
      // A dangling link would be followed by the eventual create.
      if (await this.#isLink(current)) return null;
      const parent = dirname(current).toString();
      if (parent === current) return null;
      suffix.unshift(basename(current));
      current = parent;
    }
  }
}
