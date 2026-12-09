/**
 * internal:model/source — resolve where a model file comes from to a local
 * path, independent of the inference engine that will read it.
 *
 * Every local inference engine (llama.cpp today, Fino's tensor engine later)
 * needs the same answer: "this source names a file; where is it on disk?".
 * Sources are tried in this order of preference, which is also the order the
 * public docs present them in:
 *
 * 1. A local path, as a string or `{ path }`. It is returned as given and
 *    never touches the cache, a hub, or the network.
 * 2. `{ repo, file, revision? }` on a Hugging Face-compatible hub — the
 *    public Hugging Face hub unless an `endpoint` or `hub` client says
 *    otherwise. Files are content-addressed in the shared model cache and
 *    load offline once cached, without a lockfile.
 * 3. `{ url, sha256 }` for any HTTP(S) location. The digest is required: the
 *    bytes are verified while they stream and before the path is returned,
 *    and a cached blob with that digest is used without a request.
 *
 * Engines validate the file name (for example "must be `.gguf`") through
 * `accept`, so policy about formats stays with the engine.
 *
 * @internal
 */
import { join } from 'fino:file/path';
import { HubClient, type HubClientOptions } from 'fino:model/hub';
import { ModelCache, defaultCacheRoot, exists } from 'internal:model/hub/cache';
import { transfer, type FetchLike } from 'internal:model/hub/download';

/** A model file on disk, on a hub, or at a verified URL. */
export type ModelFileSource =
  | string
  | { path: string }
  | { repo: string; file: string; revision?: string }
  | { url: string; sha256: string };

/** Options for `resolveModelFile()`. */
export interface ResolveModelFileOptions {
  /** Model cache root. Defaults to the shared `fino:model/hub` cache. */
  cacheDir?: string | undefined;
  /** Hub bearer token. Defaults to the hub client's environment lookup. */
  token?: string | undefined;
  /** Hub root for `{ repo, file }` sources. Defaults to Hugging Face. */
  endpoint?: string | undefined;
  /**
   * Lockfile that pins hub downloads. Defaults to none: resolving a model
   * never writes a file the caller did not ask for.
   */
  lockfile?: string | undefined;
  /** Hub client for `{ repo, file }` sources; overrides the options above. */
  hub?: HubClient | undefined;
  /** Transport for `{ url, sha256 }` sources and default hub clients. */
  fetch?: FetchLike | undefined;
  /**
   * A directory using the pre-hub `<owner>__<name>/<revision>/<file>`
   * layout. A file found there is reused instead of downloaded again.
   */
  legacyCacheDir?: string | undefined;
  /** Aborts a download in progress. */
  signal?: AbortSignal | undefined;
  /** Throws when the engine cannot read a file with this name. */
  accept?: ((name: string) => void) | undefined;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Default hub clients, one per configuration, so downloads are shared. */
const hubs = new Map<string, HubClient>();
/** URL downloads in progress, keyed by cache root and digest. */
const urlFlights = new Map<string, Promise<string>>();

/** A stable display identity for `source`, used as a default model id. */
export function modelSourceId(source: ModelFileSource): string {
  if (typeof source === 'string') return source;
  if ('path' in source) return source.path;
  if ('url' in source) return source.url;
  return `${source.repo}/${source.file}`;
}

/** The hub client the default options resolve to, shared per configuration. */
export function sharedHubClient(opts: ResolveModelFileOptions = {}): HubClient {
  const key = JSON.stringify([
    opts.cacheDir ?? null,
    opts.token ?? null,
    opts.endpoint ?? null,
    opts.lockfile ?? null,
  ]);
  let hub = hubs.get(key);
  if (hub === undefined) {
    const options: HubClientOptions = { lockfile: opts.lockfile ?? null };
    if (opts.cacheDir !== undefined) options.cacheDir = opts.cacheDir;
    if (opts.token !== undefined) options.token = opts.token;
    if (opts.endpoint !== undefined) options.endpoint = opts.endpoint;
    if (opts.fetch !== undefined) options.fetch = opts.fetch;
    hub = new HubClient(options);
    // An injected transport is test- or caller-specific; never share it.
    if (opts.fetch === undefined) hubs.set(key, hub);
  }
  return hub;
}

/**
 * Resolve `source` to a local file path, downloading into the model cache
 * when needed. See the module comment for the order and guarantees.
 */
export async function resolveModelFile(
  source: ModelFileSource,
  opts: ResolveModelFileOptions = {},
): Promise<string> {
  if (typeof source === 'string') {
    opts.accept?.(source);
    return source;
  }
  if (source === null || typeof source !== 'object') {
    throw new TypeError(
      'model source must be a path, { path }, { repo, file }, or { url, sha256 }',
    );
  }
  if ('path' in source) {
    if (typeof source.path !== 'string' || source.path === '') {
      throw new TypeError('model source path must be a non-empty string');
    }
    opts.accept?.(source.path);
    return source.path;
  }
  if ('url' in source) return resolveUrl(source, opts);
  if (typeof source.repo !== 'string' || typeof source.file !== 'string') {
    throw new TypeError('model source needs repo and file strings');
  }
  opts.accept?.(source.file);
  const revision = source.revision ?? 'main';
  if (opts.legacyCacheDir !== undefined) {
    const legacy = join(
      opts.legacyCacheDir,
      source.repo.replace(/\//g, '__'),
      revision,
      source.file,
    ).toString();
    if (await exists(legacy)) return legacy;
  }
  const hub = opts.hub ?? sharedHubClient(opts);
  const file = await hub.download(
    { repo: source.repo, revision },
    source.file,
    opts.signal ? { signal: opts.signal } : {},
  );
  return file.path;
}

async function resolveUrl(
  source: { url: string; sha256: string },
  opts: ResolveModelFileOptions,
): Promise<string> {
  let url: URL;
  try {
    url = new URL(source.url);
  } catch {
    throw new TypeError(`model source url is not a valid URL: ${String(source.url)}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new TypeError(`model source url must be http(s); got ${url.protocol}`);
  }
  const sha256 = typeof source.sha256 === 'string' ? source.sha256.toLowerCase() : '';
  if (!SHA256_HEX.test(sha256)) {
    throw new TypeError('model source { url } requires a 64-character hex sha256');
  }
  const name = decodeURIComponent(url.pathname.split('/').pop() ?? '');
  opts.accept?.(name);
  const cache = new ModelCache(opts.cacheDir ?? defaultCacheRoot());
  if (await cache.hasBlob(sha256)) return cache.blobPath(sha256);
  const key = `${cache.root}\0${sha256}`;
  let flight = urlFlights.get(key);
  if (flight === undefined) {
    const partial = cache.partialPath('model', `url:${url.host}`, sha256, name);
    flight = (async () => {
      await transfer(url.href, partial, {
        expectedSha256: sha256,
        ...(opts.fetch ? { fetch: opts.fetch } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      return cache.commitBlob(partial, sha256);
    })().finally(() => urlFlights.delete(key));
    urlFlights.set(key, flight);
  }
  return flight;
}
