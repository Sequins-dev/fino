/**
 * internal:file/tree — create and remove directory trees on the disk filesystem.
 *
 * `makeTree()` is `mkdir -p`: it creates a directory and any missing parents
 * and tolerates a concurrent creator. `removeTree()` is `rm -rf` without
 * following symbolic links: a link is unlinked, never descended into.
 *
 * @internal
 */
import { DiskFileSystem } from '../../file/fs.ts';

const fs = new DiskFileSystem();

async function present(path: string): Promise<boolean> {
  try {
    await fs.lstat(path);
    return true;
  } catch {
    return false;
  }
}

function parentOf(path: string): string {
  const index = path.replace(/\/+$/, '').lastIndexOf('/');
  return index <= 0 ? '/' : path.slice(0, index);
}

/** Create `path` and any missing parents; an existing directory is left alone. */
export async function makeTree(path: string): Promise<void> {
  if (path === '' || path === '/' || (await present(path))) return;
  await makeTree(parentOf(path));
  try {
    await fs.mkdir(path);
  } catch (error) {
    // Another writer may have created it between the check and the call.
    if (!(await present(path))) throw error;
  }
}

/** Remove `path` and everything under it; a missing path is not an error. */
export async function removeTree(path: string): Promise<void> {
  let stat;
  try {
    stat = await fs.lstat(path);
  } catch {
    return;
  }
  if (!stat.isDirectory()) {
    await fs.unlink(path);
    return;
  }
  const dir = await fs.dir(path);
  for (const child of await dir.entries()) await removeTree(child.path.toString());
  await fs.rmdir(path);
}
