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
 * Containment is checked before existence, so a scoped caller cannot probe
 * whether a path outside its roots exists: it sees `FileSystemScopeError`
 * (`code: 'EACCES'`) either way.
 *
 * ## Limits
 *
 * This is a policy check followed by an ordinary operation on the base
 * provider, not `openat`-based confinement: a local process that can swap a
 * directory for a link between the check and the use can still win that
 * race. It bounds what a caller asks for, not what a hostile process sharing
 * the filesystem can do; combine it with an OS sandbox for that. Synchronous
 * `*Sync` methods are not offered.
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
import { FileSystem, type FileHandle } from 'internal:file/provider';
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
    const text = this.#absolute(path, access);
    const canonical = await this.#canonicalTarget(text);
    if (canonical === null) throw new FileSystemScopeError(String(path), access);
    if (!(await this.#contains(access, canonical)))
      throw new FileSystemScopeError(String(path), access);
    return canonical;
  }

  /**
   * Return the location a non-following operation on `path` acts on — its
   * canonical parent joined with its own name — or throw
   * `FileSystemScopeError` when that is outside the `access` roots.
   */
  async resolveEntry(path: Path | string, access: ScopeAccess): Promise<string> {
    const text = this.#absolute(path, access);
    const parent = dirname(text).toString();
    const name = basename(text);
    if (parent === text || name === '' || name === '.' || name === '..') {
      return this.resolve(path, access);
    }
    const canonicalParent = await this.#canonicalTarget(parent);
    if (canonicalParent === null) throw new FileSystemScopeError(String(path), access);
    const entry = join(canonicalParent, name).toString();
    if (!(await this.#contains(access, entry)))
      throw new FileSystemScopeError(String(path), access);
    return entry;
  }

  /** `stat` an existing path beneath a read root. */
  async stat(path: Path | string): Promise<Stat> {
    return this.#base.stat(await this.resolve(path, 'read'));
  }

  /** `lstat` a path whose parent is beneath a read root. */
  async lstat(path: Path | string): Promise<Stat> {
    return this.#base.lstat(await this.resolveEntry(path, 'read'));
  }

  /**
   * Open a file. Modes that write (`w`, `a`, `x`, or `+`) need a write root;
   * `+` modes also need a read root.
   */
  async open(path: Path | string, mode = 'r'): Promise<FileHandle> {
    if (!isWriteMode(mode)) return this.#base.open(await this.resolve(path, 'read'), mode);
    const target = await this.resolve(path, 'write');
    if (mode.includes('+')) await this.resolve(target, 'read');
    return this.#base.open(target, mode);
  }

  /** Open a directory beneath a read root. */
  async dir(path: Path | string): Promise<unknown> {
    return this.#base.dir(await this.resolve(path, 'read'));
  }

  /** Describe one entry beneath a read root. */
  async entry(path: Path | string): Promise<unknown> {
    return this.#base.entry(await this.resolve(path, 'read'));
  }

  /** List a directory beneath a read root, when the base provider can. */
  async readdir(path: Path | string): Promise<unknown[]> {
    if (!this.#base.readdir) throw new Error('The base filesystem does not support readdir');
    return this.#base.readdir(await this.resolve(path, 'read'));
  }

  /** Create a directory beneath a write root. */
  async mkdir(path: Path | string, mode?: number): Promise<void> {
    return this.#base.mkdir(await this.resolve(path, 'write'), mode);
  }

  /** Remove an empty directory beneath a write root, without following a link. */
  async rmdir(path: Path | string): Promise<void> {
    return this.#base.rmdir(await this.resolveEntry(path, 'write'));
  }

  /** Remove a file or link beneath a write root, without following a link. */
  async unlink(path: Path | string): Promise<void> {
    return this.#base.unlink(await this.resolveEntry(path, 'write'));
  }

  /** Rename within write roots; neither end follows a final link. */
  async rename(oldPath: Path | string, newPath: Path | string): Promise<void> {
    const from = await this.resolveEntry(oldPath, 'write');
    const to = await this.resolveEntry(newPath, 'write');
    return this.#base.rename(from, to);
  }

  /** Read a link whose parent is beneath a read root. */
  async readlink(path: Path | string): Promise<string> {
    return this.#base.readlink(await this.resolveEntry(path, 'read'));
  }

  /**
   * Create `linkpath` beneath a write root. The `target` text is stored as
   * given; operations that later follow the link are checked against the
   * roots where it actually leads.
   */
  async symlink(target: Path | string, linkpath: Path | string): Promise<void> {
    return this.#base.symlink(target, await this.resolveEntry(linkpath, 'write'));
  }

  /** Canonical path of an existing path beneath a read root. */
  async realpath(path: Path | string): Promise<string> {
    return this.#base.realpath(await this.resolve(path, 'read'));
  }

  /** Read a whole file beneath a read root. */
  override async readFile(path: Path | string): Promise<Uint8Array> {
    return this.#base.readFile(await this.resolve(path, 'read'));
  }

  /** Create or replace a whole file beneath a write root. */
  override async writeFile(
    path: Path | string,
    data: Uint8Array | ArrayBuffer | ArrayBufferView,
  ): Promise<void> {
    return this.#base.writeFile(await this.resolve(path, 'write'), data);
  }

  #absolute(path: Path | string, access: ScopeAccess): string {
    const text = String(path);
    if (isAbsolute(text)) return normalize(text).toString();
    if (this.cwd === null)
      throw new FileSystemScopeError(text, access, 'relative and no cwd is set');
    return resolve(this.cwd, text).toString();
  }

  async #contains(access: ScopeAccess, canonical: string): Promise<boolean> {
    for (const root of access === 'read' ? this.readRoots : this.writeRoots) {
      let canonicalRoot: string;
      try {
        canonicalRoot = await this.#base.realpath(root);
      } catch (error) {
        if (missing(error)) continue;
        throw error;
      }
      if (isWithin(canonical, canonicalRoot)) return true;
    }
    return false;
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
