/**
 * internal:file/tree — create and remove directory trees on the disk filesystem.
 *
 * Thin disk-backed delegates over `FileSystem.prototype.mkdirRecursive()` and
 * `FileSystem.prototype.removeTree()`. `makeTree()` is `mkdir -p`: it creates a
 * directory and any missing parents and tolerates a concurrent creator.
 * `removeTree()` is `rm -rf` without following symbolic links: a link is
 * unlinked, never descended into.
 *
 * @internal
 */
import { DiskFileSystem } from '../../file/fs.ts';

const fs = new DiskFileSystem();

/** Create `path` and any missing parents; an existing directory is left alone. */
export function makeTree(path: string): Promise<void> {
  return fs.mkdirRecursive(path);
}

/** Remove `path` and everything under it; a missing path is not an error. */
export function removeTree(path: string): Promise<void> {
  return fs.removeTree(path);
}
