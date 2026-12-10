/**
 * Shared on-demand WPT checkout manager.
 *
 * Instead of cloning the multi-gigabyte web-platform-tests repository as a git
 * submodule inside every worktree, Fino fetches the pinned commit once into a
 * per-user shared cache (`$XDG_CACHE_HOME/fino/wpt/<sha>` or
 * `~/.cache/fino/wpt/<sha>`, overridable via `FINO_WPT_DIR`) with `--depth 1`.
 */
import { DiskFileSystem } from 'fino:file';
import { dirname, join } from 'fino:file/path';
import { env, pid, Process } from 'fino:process';

export const WPT_REPO = 'https://github.com/web-platform-tests/wpt.git';
export const WPT_COMMIT = 'd8a9dbef4d9623b05c0d69a822ce8a0067cc23d2';

const fs = new DiskFileSystem();
const decoder = new TextDecoder();

function trimTrailingSlash(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

/**
 * Resolve the shared WPT checkout path for the given environment and commit.
 */
export function wptCheckoutDir(
  vars: Record<string, string | undefined> = env,
  commit: string = WPT_COMMIT,
): string {
  const override = vars.FINO_WPT_DIR;
  if (typeof override === 'string' && override.length > 0) {
    return trimTrailingSlash(override);
  }
  const xdg = vars.XDG_CACHE_HOME;
  if (typeof xdg === 'string' && xdg.length > 0) {
    return `${trimTrailingSlash(xdg)}/fino/wpt/${commit}`;
  }
  const home = vars.HOME;
  if (typeof home === 'string' && home.length > 0) {
    return `${trimTrailingSlash(home)}/.cache/fino/wpt/${commit}`;
  }
  return `/tmp/fino-cache/wpt/${commit}`;
}

export async function hasWptCheckout(dir: string): Promise<boolean> {
  try {
    await fs.lstat(join(dir, 'resources/testharness.js').toString());
    return true;
  } catch {
    return false;
  }
}

async function mkdirRecursive(dir: string): Promise<void> {
  if (dir === '' || dir === '/') return;
  try {
    await fs.lstat(dir);
    return;
  } catch {
    // create parent first
  }
  const parent = dirname(dir).toString();
  if (parent !== dir) await mkdirRecursive(parent);
  try {
    await fs.mkdir(dir, 0o755);
  } catch {
    // ignore EEXIST race from concurrent callers
    await fs.lstat(dir);
  }
}

async function removeTree(path: string): Promise<void> {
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
  for (const child of await dir.entries()) {
    await removeTree(child.path.toString());
  }
  await fs.rmdir(path);
}

async function readAll(readable: AsyncIterable<Uint8Array>): Promise<string> {
  let out = '';
  for await (const chunk of readable) out += decoder.decode(chunk, { stream: true });
  out += decoder.decode();
  return out;
}

async function runGit(args: string[], cwdPath: string): Promise<void> {
  const proc = new Process('git', args, { cwd: cwdPath });
  proc.stdin.close();
  const [stdout, stderr, status] = await Promise.all([
    readAll(proc.stdout),
    readAll(proc.stderr),
    proc.wait(),
  ]);
  if (status.code !== 0) {
    const detail = (stderr.trim() || stdout.trim() || `exit code ${status.code}`).slice(0, 1000);
    throw new Error(`git ${args.join(' ')} failed: ${detail}`);
  }
}

export interface EnsureWptOptions {
  vars?: Record<string, string | undefined>;
  repo?: string;
  commit?: string;
}

/**
 * Return the path to a ready WPT checkout, fetching the pinned commit shallowly
 * into the shared cache directory on first use.
 */
export async function ensureWptCheckout(options: EnsureWptOptions = {}): Promise<string> {
  const vars = options.vars ?? env;
  const repo = options.repo ?? WPT_REPO;
  const commit = options.commit ?? WPT_COMMIT;
  const dir = wptCheckoutDir(vars, commit);

  if (await hasWptCheckout(dir)) return dir;

  if (typeof vars.FINO_WPT_DIR === 'string' && vars.FINO_WPT_DIR.length > 0) {
    throw new Error(
      `FINO_WPT_DIR=${dir} is missing resources/testharness.js. Point FINO_WPT_DIR to a valid WPT checkout or unset it to fetch automatically.`,
    );
  }

  const parent = dirname(dir).toString();
  await mkdirRecursive(parent);
  const staging = `${dir}.tmp-${pid}-${crypto.randomUUID()}`;
  await mkdirRecursive(staging);

  try {
    await runGit(['init', '-q'], staging);
    await runGit(['remote', 'add', 'origin', repo], staging);
    await runGit(['fetch', '--depth', '1', '--no-tags', 'origin', commit], staging);
    await runGit(
      ['-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', 'FETCH_HEAD'],
      staging,
    );

    try {
      await fs.rename(staging, dir);
    } catch (err) {
      if (await hasWptCheckout(dir)) {
        await removeTree(staging);
        return dir;
      }
      throw err;
    }

    if (!(await hasWptCheckout(dir))) {
      throw new Error(
        `Fetched WPT commit ${commit} into ${dir}, but resources/testharness.js is missing.`,
      );
    }
    return dir;
  } catch (err) {
    await removeTree(staging);
    throw err;
  }
}
