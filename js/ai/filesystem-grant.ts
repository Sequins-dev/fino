/**
 * Canonical filesystem root checks shared by `fino:ai/sandbox` and `fino:ai/tools`.
 *
 * A grant names absolute read roots and write roots. A path is permitted only
 * when its canonical form, with every symbolic link resolved, lies at or
 * beneath the canonical form of a matching root, so `..` segments and links
 * inside a root cannot reach outside it. Write checks resolve the final
 * component as well: writing through an existing link checks the link's
 * target, and a dangling link is refused, because creating the file would
 * follow it to an unchecked location. Paths that do not exist yet are checked
 * through their nearest existing ancestor.
 *
 * This is a policy check followed by an ordinary open, not an `openat`-based
 * confinement: a process that can swap a directory for a link between the
 * check and the open can still win that race. It bounds what a model asks for,
 * not what a hostile local process can do. Roots that do not exist contain
 * nothing and grant nothing.
 *
 * @internal
 */
import { DiskFileSystem } from 'fino:file';
import { basename, dirname, isAbsolute, join, normalize } from 'fino:file/path';

/** Absolute roots that reads and writes may reach. Omitted lists grant nothing. */
export interface FilesystemRoots {
  /** Absolute roots beneath which existing paths may be read. */
  read?: string[];
  /** Absolute roots beneath which paths may be created or overwritten. */
  write?: string[];
}

const fs = new DiskFileSystem();

/** Validate and lexically normalize roots; `name` labels errors. */
export function normalizeRoots(name: string, roots: readonly string[] | undefined): string[] {
  return (roots ?? []).map((root) => {
    if (typeof root !== 'string' || !isAbsolute(root)) {
      throw new TypeError(`${name} roots must be absolute`);
    }
    return normalize(root).toString().replace(/\/+$/, '') || '/';
  });
}

/** Whether `path` is `root` or lies beneath it; both must already be canonical. */
export function isWithin(path: string, root: string): boolean {
  return root === '/' || path === root || path.startsWith(`${root}/`);
}

function missing(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === 'ENOENT';
}

async function isLink(path: string): Promise<boolean> {
  try {
    return (await fs.lstat(path)).isSymlink();
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

/** Resolve a path that may not exist through its nearest existing ancestor. */
async function canonicalTarget(clean: string): Promise<string | null> {
  const suffix: string[] = [];
  let current = clean;
  for (;;) {
    try {
      const base = await fs.realpath(current);
      return suffix.length === 0 ? base : join(base, ...suffix).toString();
    } catch (error) {
      if (!missing(error)) throw error;
    }
    // A dangling link would be followed by the eventual create.
    if (await isLink(current)) return null;
    const parent = dirname(current).toString();
    if (parent === current) return null;
    suffix.unshift(basename(current));
    current = parent;
  }
}

/** Read and write root checks for one grant. Construct once and reuse. */
export class FilesystemGrant {
  /** Normalized read roots. */
  readonly read: readonly string[];
  /** Normalized write roots. */
  readonly write: readonly string[];

  constructor(roots: FilesystemRoots = {}) {
    this.read = Object.freeze(normalizeRoots('filesystem.read', roots.read));
    this.write = Object.freeze(normalizeRoots('filesystem.write', roots.write));
  }

  /**
   * Return the canonical path of an existing absolute `path` beneath a read
   * root, or null when it is relative or outside every root. Missing paths
   * propagate the filesystem error.
   */
  async readable(path: string): Promise<string | null> {
    if (!isAbsolute(path)) return null;
    const resolved = await fs.realpath(normalize(path).toString());
    return (await this.#contains(this.read, resolved)) ? resolved : null;
  }

  /**
   * Return the canonical location a write to absolute `path` would reach, or
   * null when it is relative, outside every write root, or a dangling link.
   */
  async writable(path: string): Promise<string | null> {
    if (!isAbsolute(path)) return null;
    const resolved = await canonicalTarget(normalize(path).toString());
    if (resolved === null) return null;
    return (await this.#contains(this.write, resolved)) ? resolved : null;
  }

  async #contains(roots: readonly string[], resolved: string): Promise<boolean> {
    for (const root of roots) {
      let canonicalRoot: string;
      try {
        canonicalRoot = await fs.realpath(root);
      } catch (error) {
        if (missing(error)) continue;
        throw error;
      }
      if (isWithin(resolved, canonicalRoot)) return true;
    }
    return false;
  }
}
