/**
 * internal:archive/extract — path validation, normalization, and confined
 * filesystem extraction targets for `fino:archive`.
 *
 * Isolates archive path-traversal guards (`isUnsafeExtractPath`,
 * `writableEntryName`, `normalizedArchivePath`) and filesystem extraction
 * confinement (`ExtractTarget`, `FileSystemExtractTarget`, `openExtractTarget`)
 * from archive format codecs and the public `Archive` container.
 *
 * @internal
 */
import { DiskFileSystem } from '../../file/fs.ts';
import { ConfinedDirectory } from '../file/confined.ts';
import type { FileSystem } from '../file/provider.ts';

/** Normalize an archive entry path to forward-slash form with empty/`. ` segments removed. */
export function normalizedArchivePath(input: string): string {
  const text = String(input).replace(/\\/g, '/');
  const parts: string[] = [];
  for (const part of text.split('/')) {
    if (part === '' || part === '.') continue;
    parts.push(part);
  }
  return parts.join('/');
}

/** Normalize a name for writing, refusing `..` components outright. */
export function writableEntryName(input: string): string {
  if (String(input).replace(/\\/g, '/').split('/').includes('..')) {
    throw new TypeError(`Archive entry name '${input}' contains a '..' component`);
  }
  return normalizedArchivePath(input);
}

/** Whether an archive path is absolute, drive-prefixed, or traverses above root. */
export function isUnsafeExtractPath(name: string): boolean {
  const raw = String(name).replace(/\\/g, '/');
  if (raw.startsWith('/') || /^[A-Za-z]:\//.test(raw)) return true;
  const parts = raw.split('/');
  let depth = 0;
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      depth--;
      if (depth < 0) return true;
    } else {
      depth++;
    }
  }
  return false;
}

/** Parent directory of a normalized archive path, or `''` at top level. */
export function dirname(path: string): string {
  const normalized = normalizedArchivePath(path);
  const idx = normalized.lastIndexOf('/');
  return idx < 0 ? '' : normalized.slice(0, idx);
}

/** Parent directory of a host filesystem path. */
export function hostDirname(path: string): string {
  const text = String(path);
  const idx = text.lastIndexOf('/');
  if (idx < 0) return '';
  if (idx === 0) return '/';
  return text.slice(0, idx);
}

/** Final path component of a normalized archive path. */
export function basename(path: string): string {
  const normalized = normalizedArchivePath(path);
  const idx = normalized.lastIndexOf('/');
  return idx < 0 ? normalized : normalized.slice(idx + 1);
}

/** Read a complete file from `fs` into a `Uint8Array`. */
export async function readFileBytes(fs: FileSystem, path: string): Promise<Uint8Array> {
  const file = await fs.open(path, 'r');
  try {
    return await file.bytes();
  } finally {
    await file.close();
  }
}

/** Whether `path` exists according to `lstat()`. */
export async function exists(fs: FileSystem, path: string): Promise<boolean> {
  try {
    await fs.lstat(path);
    return true;
  } catch (_) {
    return false;
  }
}

/** Recursively create `path` on `fs` if missing. */
export async function ensureHostDir(fs: FileSystem, path: string): Promise<void> {
  if (!path || path === '/') return;
  if (await exists(fs, path)) return;
  const idx = path.lastIndexOf('/');
  if (idx > 0) await ensureHostDir(fs, path.slice(0, idx));
  if (!(await exists(fs, path))) await fs.mkdir(path);
}

/** Allocate a non-colliding sibling temporary path for atomic saves. */
export async function uniqueTempPath(fs: FileSystem, path: string): Promise<string> {
  for (let i = 0; i < 32; i++) {
    const candidate = `${path}.tmp-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    if (!(await exists(fs, candidate))) return candidate;
  }
  throw new Error(`Could not allocate temporary path for '${path}'`);
}

/** Where extraction writes: confined beneath one root, never following links. */
export interface ExtractTarget extends Disposable {
  ensureDirectory(relative: string): Promise<void> | void;
  writeFile(relative: string, data: Uint8Array): Promise<void>;
}

/**
 * Open a confined extraction target rooted at `root`.
 *
 * Uses `ConfinedDirectory` (`openat`/`O_NOFOLLOW`) on `DiskFileSystem` and
 * `FileSystemExtractTarget` on virtual/memory providers.
 */
export function openExtractTarget(fs: FileSystem, root: string): ExtractTarget {
  if (fs instanceof DiskFileSystem) {
    const confined = ConfinedDirectory.open(root);
    return {
      ensureDirectory: (relative) => confined.ensureDirectory(relative),
      writeFile: (relative, data) => confined.writeFile(relative, data),
      [Symbol.dispose]: () => confined.close(),
    };
  }
  return new FileSystemExtractTarget(fs, root);
}

/**
 * Confined extraction over any `FileSystem` provider.
 *
 * Each component is checked with `lstat()` before use: an existing symbolic
 * link or non-directory at a directory position is an error, and a symbolic
 * link at the output file position is removed and replaced by a regular file.
 * Unlike the host-disk path this is check-then-act, so it does not defend
 * against a concurrent writer swapping in a link mid-extraction; providers
 * such as memory and simulated filesystems have no such writer.
 */
export class FileSystemExtractTarget implements ExtractTarget {
  readonly #fs: FileSystem;
  readonly #root: string;

  constructor(fs: FileSystem, root: string) {
    this.#fs = fs;
    this.#root = root.replace(/\/+$/, '') || '/';
  }

  #join(parts: string[]): string {
    return this.#root === '/' ? `/${parts.join('/')}` : `${this.#root}/${parts.join('/')}`;
  }

  async #lstat(path: string) {
    try {
      return await this.#fs.lstat(path);
    } catch {
      return null;
    }
  }

  async ensureDirectory(relative: string): Promise<void> {
    const parts = normalizedArchivePath(relative).split('/').filter(Boolean);
    for (let i = 1; i <= parts.length; i++) {
      const path = this.#join(parts.slice(0, i));
      const stat = await this.#lstat(path);
      if (stat === null) {
        await this.#fs.mkdir(path);
        continue;
      }
      if (stat.isSymlink() || !stat.isDirectory()) {
        throw new Error(
          `Confined path '${parts.slice(0, i).join('/')}' under '${this.#root}' is a symbolic link or not a directory`,
        );
      }
    }
  }

  async writeFile(relative: string, data: Uint8Array): Promise<void> {
    const parts = normalizedArchivePath(relative).split('/').filter(Boolean);
    const leaf = parts.pop();
    if (leaf === undefined) throw new Error(`Confined path '${relative}' names no file`);
    await this.ensureDirectory(parts.join('/'));
    const path = this.#join([...parts, leaf]);
    const stat = await this.#lstat(path);
    if (stat?.isSymlink()) await this.#fs.unlink(path);
    else if (stat && !stat.isFile()) {
      throw new Error(`Confined path '${relative}' under '${this.#root}' is not a regular file`);
    }
    await this.#fs.writeFile(path, data);
  }

  [Symbol.dispose](): void {}
}
