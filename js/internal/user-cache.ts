/**
 * internal:user-cache — the per-user directory for Fino's derived caches.
 *
 * Caches that can be rebuilt from other data (downloaded models, generated
 * documentation indexes) live under `$XDG_CACHE_HOME/fino`, or
 * `$HOME/.cache/fino` when `XDG_CACHE_HOME` is unset. Each cache takes its
 * own subdirectory.
 *
 * @internal
 */
import { env } from '../process.ts';

function trimSlash(path: string): string {
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

/**
 * Return Fino's per-user cache directory, or `undefined` when neither
 * `XDG_CACHE_HOME` nor `HOME` is set.
 */
export function userCacheDir(vars: Record<string, string | undefined> = env): string | undefined {
  const xdg = vars.XDG_CACHE_HOME;
  if (typeof xdg === 'string' && xdg !== '') return `${trimSlash(xdg)}/fino`;
  const home = vars.HOME;
  if (typeof home === 'string' && home !== '') return `${trimSlash(home)}/.cache/fino`;
  return undefined;
}
