/**
 * internal:docs/cache — build a documentation index once and reuse it.
 *
 * `ensureDocsBuild()` keeps generated documentation for immutable inputs, such
 * as the sources embedded in this binary or an installed package version,
 * under `<root>/<key>/docs/`. The first call writes the inputs into a private
 * staging directory, runs `fino doc build` there in a child process, and
 * renames the finished directory into place; later calls with the same key
 * return the existing build without touching the inputs.
 *
 * The key must change whenever the inputs do: nothing is rebuilt for an
 * existing key. The rename makes a build visible all at once, so concurrent
 * builders of the same key never see each other's partial output. Whichever
 * renames first wins and the others discard their staging copies.
 *
 * @internal
 */
import { DiskFileSystem } from '../../file/fs.ts';
import { Process, env, execPath, pid } from '../../process.ts';
import { makeTree, removeTree } from '../file/tree.ts';
import { userCacheDir } from '../user-cache.ts';
import { onAbort } from 'internal:abort';

const fs = new DiskFileSystem();
const KEY = /^[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*$/;
let stagingSerial = 0;

/** Where a cached documentation build lives. */
export interface DocsBuild {
  /** `<root>/<key>`, the directory the build ran in. */
  dir: string;
  /** The generated `docs/` directory holding pages, `api.json` and `docs.db`. */
  docsDir: string;
  /** The SQLite full-text index. */
  dbPath: string;
  /** The JSON API snapshot. */
  apiPath: string;
  /** Whether this call produced the build rather than finding it. */
  built: boolean;
}

/** Inputs for {@link ensureDocsBuild}. */
export interface DocsBuildOptions {
  /** Directory holding one subdirectory per key. */
  root: string;
  /** Identifies the inputs; letters, digits and `._@+-`, not starting with `.`. */
  key: string;
  /** Write the inputs into `staging`, an empty directory the build will run in. */
  write(staging: string): Promise<void>;
  /** Paths, relative to the staging directory, passed to `fino doc build`. */
  inputs: string[];
  /** Declaration inputs passed as `--types`. */
  types?: string[];
  /** Aborts the build, killing the child process. */
  signal?: AbortSignal;
}

/**
 * The default directory for cached documentation builds: `FINO_DOCS_CACHE`
 * when set, otherwise `docs/` in the user cache.
 *
 * `FINO_DOCS_CACHE` lets a parent hand a child process the exact root it
 * granted, such as a sandboxed `fino doc` run whose environment is reduced.
 */
export function defaultDocsCacheRoot(vars: Record<string, string | undefined> = env): string {
  const configured = vars.FINO_DOCS_CACHE;
  if (typeof configured === 'string' && configured.startsWith('/')) {
    return configured.replace(/\/+$/, '') || '/';
  }
  return `${userCacheDir(vars) ?? '/tmp/fino'}/docs`;
}

function locate(dir: string): Omit<DocsBuild, 'built'> {
  const docsDir = `${dir}/docs`;
  return { dir, docsDir, dbPath: `${docsDir}/docs.db`, apiPath: `${docsDir}/api.json` };
}

async function complete(build: Omit<DocsBuild, 'built'>): Promise<boolean> {
  try {
    await fs.stat(build.dbPath);
    await fs.stat(build.apiPath);
    return true;
  } catch {
    return false;
  }
}

/** Drain an async UTF-8 byte stream with its own streaming decoder instance. @internal */
export async function readAll(stream: AsyncIterable<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
  return text + decoder.decode();
}

async function runDocBuild(
  cwd: string,
  inputs: string[],
  types: string[],
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const args = ['doc', 'build', '--format', 'markdown'];
  for (const type of types) args.push('--types', type);
  const child = new Process(execPath, [...args, ...inputs], { cwd });
  child.stdin.close();
  const kill = () => child.kill();
  const releaseAbort = onAbort(signal, kill);
  try {
    const [, stderr, status] = await Promise.all([
      readAll(child.stdout),
      readAll(child.stderr),
      child.wait(),
    ]);
    signal?.throwIfAborted();
    if (status.code !== 0) {
      throw new Error(`fino doc build exited with ${status.code}: ${stderr.trim().slice(-2000)}`);
    }
  } finally {
    releaseAbort();
  }
}

/**
 * Remove builds under `root` whose key starts with `prefix`, keeping the
 * `keep` most recently built and always `current`. Returns the removed keys.
 */
export async function pruneDocsBuilds(
  root: string,
  prefix: string,
  keep: number,
  current: string,
): Promise<string[]> {
  const base = root.replace(/\/+$/, '');
  let entries;
  try {
    entries = await (await fs.dir(base)).entries();
  } catch {
    return [];
  }
  const builds: { key: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    const key = entry.path.toString().slice(base.length + 1);
    if (key === current || !key.startsWith(prefix) || !KEY.test(key)) continue;
    const stat = await fs.lstat(`${base}/${key}`).catch(() => null);
    if (stat?.isDirectory()) builds.push({ key, mtimeMs: stat.mtimeMs });
  }
  builds.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.key < b.key ? -1 : 1));
  const removed = builds.slice(Math.max(0, keep - 1)).map((build) => build.key);
  for (const key of removed) await removeTree(`${base}/${key}`);
  return removed;
}

/** Return the documentation built for `key`, building it first if it is missing. */
export async function ensureDocsBuild(options: DocsBuildOptions): Promise<DocsBuild> {
  if (!KEY.test(options.key)) throw new TypeError(`invalid docs cache key: ${options.key}`);
  const root = options.root.replace(/\/+$/, '');
  const target = locate(`${root}/${options.key}`);
  if (await complete(target)) return { ...target, built: false };
  await makeTree(root);
  // Unique per process and call without a CSPRNG, which would need libcrypto
  // readable inside the sandboxes that build documentation.
  const staging = `${root}/.${options.key}.${pid}.${Date.now().toString(36)}.${stagingSerial++}`;
  try {
    await fs.mkdir(staging);
    await options.write(staging);
    await runDocBuild(staging, options.inputs, options.types ?? [], options.signal);
    try {
      await fs.rename(staging, target.dir);
    } catch (error) {
      if (await complete(target)) return { ...target, built: false };
      throw error;
    }
    return { ...target, built: true };
  } finally {
    await removeTree(staging);
  }
}
