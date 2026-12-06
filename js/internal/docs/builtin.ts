/**
 * internal:docs/builtin — documentation for the Fino runtime itself, built on demand.
 *
 * Every Fino binary embeds the original TypeScript of its builtin modules (in
 * their source maps), the Markdown guides under `js/`, and
 * `runtime-builtins.d.ts`. `writeBuiltinDocSources()` writes those out as the
 * repository-shaped tree the documentation site is built from, and
 * `ensureBuiltinDocs()` builds that tree once per binary into the user cache
 * with `internal:docs/cache`, keyed by the version and a digest of everything
 * embedded. The first call takes as long as `fino doc build` over the runtime;
 * later calls, from any process, reuse the result.
 *
 * @internal
 */
import { DiskFileSystem } from '../../file/fs.ts';
import {
  builtinAssets,
  builtinDigest,
  builtinSourceMap,
  builtinSources,
} from 'internal:loader-hooks';
import { version } from 'internal:process';
import { makeTree } from '../file/tree.ts';
import { userCacheDir } from '../user-cache.ts';
import { ensureDocsBuild, pruneDocsBuilds, type DocsBuild } from './cache.ts';

const fs = new DiskFileSystem();
const encoder = new TextEncoder();
const SOURCE_EXTENSION = /\.(m?ts|tsx|m?js)$/;

async function writeText(path: string, text: string): Promise<void> {
  await makeTree(path.slice(0, path.lastIndexOf('/')));
  await fs.writeFile(path, encoder.encode(text));
}

/** The original source of one builtin and the extension it was written with. */
function originalSource(specifier: string): { text: string; extension: string } | undefined {
  const json = builtinSourceMap(specifier);
  if (json === null) return undefined;
  const map = JSON.parse(json) as { sources?: string[]; sourcesContent?: (string | null)[] };
  const text = map.sourcesContent?.[0];
  if (typeof text !== 'string') return undefined;
  const extension = SOURCE_EXTENSION.exec(map.sources?.[0] ?? '')?.[0] ?? '.ts';
  return { text, extension };
}

/**
 * Write this binary's documentation inputs under `dir`: each source builtin at
 * `js/<path>.<ext>`, each guide at its `js/` path, and `runtime-builtins.d.ts`
 * at the top. Returns the number of files written.
 */
export async function writeBuiltinDocSources(dir: string): Promise<number> {
  const root = dir.replace(/\/+$/, '');
  let written = 0;
  for (const [specifier, path] of builtinSources()) {
    const source = originalSource(specifier);
    if (source === undefined) continue;
    await writeText(`${root}/js/${path}${source.extension}`, source.text);
    written++;
  }
  for (const [path, text] of builtinAssets()) {
    await writeText(`${root}/${path}`, text);
    written++;
  }
  return written;
}

/** The cache key for this binary's documentation. */
export function builtinDocsKey(): string {
  return `fino-${version.replace(/[^A-Za-z0-9._+-]/g, '_')}-${builtinDigest()}`;
}

/** Options for {@link ensureBuiltinDocs}. */
export interface BuiltinDocsOptions {
  /** Directory holding cached builds; defaults to `docs/` in the user cache. */
  cacheRoot?: string;
  /** Aborts a build in progress. */
  signal?: AbortSignal;
}

/** The default cache root for generated documentation. */
export function defaultDocsCacheRoot(): string {
  return `${userCacheDir() ?? '/tmp/fino'}/docs`;
}

/** How many of the runtime's documentation builds, the current one included, the cache keeps. */
export const KEPT_BUILTIN_DOCS = 3;

/**
 * Return this binary's documentation, building it into the cache on first use.
 *
 * A fresh build prunes older runtime builds beyond {@link KEPT_BUILTIN_DOCS},
 * so upgrading does not accumulate copies while switching between a few
 * binaries does not rebuild each time.
 */
export async function ensureBuiltinDocs(options: BuiltinDocsOptions = {}): Promise<DocsBuild> {
  const root = options.cacheRoot ?? defaultDocsCacheRoot();
  const key = builtinDocsKey();
  const build = await ensureDocsBuild({
    root,
    key,
    write: async (staging) => {
      await writeBuiltinDocSources(staging);
    },
    inputs: ['js'],
    types: ['runtime-builtins.d.ts'],
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (build.built) await pruneDocsBuilds(root, 'fino-', KEPT_BUILTIN_DOCS, key);
  return build;
}
