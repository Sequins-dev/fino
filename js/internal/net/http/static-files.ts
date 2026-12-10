/**
 * internal:net/http/static-files — static file serving layer middleware for
 * `fino:net/http/app`.
 *
 * Handles path normalization, dotfile policy, symlink confinement, directory
 * index redirects, conditional requests (`ETag`/`Last-Modified`), byte-range
 * responses (`Range`/`If-Range`/`206`/`416`), MIME lookup, and chunked range
 * streaming over any `FileSystem` implementation.
 *
 * @internal
 */
import { DiskFileSystem, type FileSystem } from '../../../file/fs.ts';
import { join, normalize } from '../../../file/path.ts';
import { evaluatePreconditions, formatHttpDate, selectRange } from './conditional.ts';
import { contentTypeFor } from './mime.ts';
import { Headers } from './headers.ts';
import { Request, Response } from './message.ts';
import { attachOperationMeta } from './openapi.ts';
import type { HttpContext, HttpHandlerResult, LayerMiddleware } from '../../../net/http/app.ts';

/** Options for `staticFiles()`. */
export interface StaticFilesOptions {
  /**
   * File served for a directory request that ends in `/` (default
   * `index.html`). `false` disables index files, so directories fall through.
   */
  index?: string | false;
  /**
   * Treatment of paths with a segment starting with `.` (`/.env`,
   * `/.git/config`): `'ignore'` (default) falls through as if the file did
   * not exist, `'deny'` answers 403, and `'allow'` serves them.
   */
  dotfiles?: 'ignore' | 'deny' | 'allow';
  /**
   * Serve files reached through a symlink that resolves outside `root`
   * (default `false`: such requests get 403). Links that stay inside the root
   * are always followed.
   */
  followSymlinks?: boolean;
  /** URL path prefix the middleware answers under (default `/`). */
  prefix?: string;
  /**
   * File system to read from. Defaults to a `DiskFileSystem`; pass a
   * `MemoryFileSystem` (or any `FileSystem`) to serve from memory or from a
   * simulation.
   */
  fs?: FileSystem;
  /** Send an `ETag` and honor `If-Match`/`If-None-Match` (default `true`). */
  etag?: boolean;
  /**
   * Send `Last-Modified` and honor `If-Modified-Since`/`If-Unmodified-Since`
   * (default `true`).
   */
  lastModified?: boolean;
  /** Extra or replacement media types keyed by lowercase extension, e.g. `{ md: 'text/plain' }`. */
  mimeTypes?: Record<string, string>;
  /** `Cache-Control` value added to 200, 206, and 304 responses when set. */
  cacheControl?: string;
}

const STATIC_CHUNK_BYTES = 64 * 1024;

function pathFromRequest(req: Request): string {
  const trusted = (req as { _trustedPath?: () => string | null })._trustedPath?.();
  if (trusted !== undefined && trusted !== null) {
    const query = trusted.indexOf('?');
    return query < 0 ? trusted : trusted.slice(0, query);
  }
  try {
    return new URL(req.url).pathname;
  } catch {
    return req.url.startsWith('/') ? req.url.split('?')[0]! : '/';
  }
}

function responseWithBody(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}

/**
 * Stream `[start, end]` (inclusive) of `path` without holding the whole file.
 *
 * The handle is opened lazily on first read and closed when iteration ends or
 * is abandoned, so a response that is never consumed holds no descriptor.
 */
async function* readFileRange(
  fs: FileSystem,
  path: string,
  start: number,
  end: number,
): AsyncGenerator<Uint8Array> {
  const handle = await fs.open(path);
  try {
    let position = start;
    while (position <= end) {
      const chunk = await handle.pread(position, Math.min(STATIC_CHUNK_BYTES, end - position + 1));
      // Content-Length already promised end-start+1 bytes. A file that shrank
      // after stat must fail the body (aborting the response) rather than end
      // it short, which a client would misread as a complete, valid file.
      if (chunk.byteLength === 0) {
        throw new Error(`staticFiles: ${path} shrank while it was being served`);
      }
      position += chunk.byteLength;
      yield chunk;
    }
  } finally {
    handle.close();
  }
}

/** Serve files from a root directory, short-circuiting matched requests.
 *
 * The request path must start with `opts.prefix` (default `/`). Paths are
 * percent-decoded and normalized, and `..` traversal is rejected with 403.
 * Only `GET` and `HEAD` are served; other methods and missing files fall
 * through to downstream middleware.
 *
 * - Dotfiles (any segment starting with `.`) fall through by default; see
 *   `opts.dotfiles`.
 * - The resolved file must stay inside the resolved root, so a symlink that
 *   escapes it answers 403 unless `opts.followSymlinks` is set.
 * - A directory path ending in `/` serves `opts.index`; without the slash it
 *   is redirected (301) to the slash form, keeping the query.
 *
 * Files are read through `opts.fs` (a `DiskFileSystem` by default), so a
 * `MemoryFileSystem` or simulated file system works unchanged. Responses
 * stream the file in chunks and carry:
 *
 * - `Content-Type` from the extension (unknown types are
 *   `application/octet-stream`), overridable with `opts.mimeTypes`;
 * - a strong `ETag` derived from size and modification time, and
 *   `Last-Modified`; conditional requests (`If-None-Match`,
 *   `If-Modified-Since`, `If-Match`, `If-Unmodified-Since`) yield 304 or 412
 *   per RFC 9110 §13.2.2;
 * - `Accept-Ranges: bytes`; a single-range `Range` on `GET` yields 206 with
 *   `Content-Range`, an unsatisfiable one yields 416, and `If-Range` is
 *   honored. Multi-range requests receive the full file (200).
 *
 * ```ts no_run
 * import { MemoryFileSystem } from 'fino:file/memory';
 *
 * app.layer(staticFiles('/var/www', { index: 'index.html', prefix: '/' }));
 * app.layer(
 *   staticFiles('/site', { fs: new MemoryFileSystem({ '/site/index.html': '<h1>hi</h1>' }) }),
 * );
 * ```
 */
export function staticFiles(root: string, opts: StaticFilesOptions = {}): LayerMiddleware {
  const index = opts.index ?? 'index.html';
  const prefix = opts.prefix ?? '/';
  const dotfiles = opts.dotfiles ?? 'ignore';
  const followSymlinks = opts.followSymlinks ?? false;
  // DiskFileSystem implements FileSystem at runtime; its writer() signature is
  // wider than the abstract declaration, which only matters for writes.
  const fs: FileSystem = opts.fs ?? (new DiskFileSystem() as unknown as FileSystem);
  const useEtag = opts.etag ?? true;
  const useLastModified = opts.lastModified ?? true;
  const layer: LayerMiddleware = async (
    ctx: HttpContext,
    next: () => Promise<HttpHandlerResult>,
  ) => {
    const method = ctx.request.method;
    if (method !== 'GET' && method !== 'HEAD') return next();
    const pathname = pathFromRequest(ctx.request);
    if (!pathname.startsWith(prefix)) return next();
    let relative: string;
    try {
      // Decode before normalizing so an encoded separator or dot segment
      // (`..%2F`) is subject to the same traversal check as a literal one.
      relative = decodeURIComponent(pathname.slice(prefix.length)).replace(/^\/+/, '');
    } catch {
      return responseWithBody(400, 'Bad Request');
    }
    const wantsDirectory = relative === '' || relative.endsWith('/');
    if (relative.includes('\0')) return responseWithBody(400, 'Bad Request');
    const normalized = normalize(relative).toString();
    if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
      return responseWithBody(403, 'Forbidden');
    }
    if (
      dotfiles !== 'allow' &&
      normalized.split('/').some((part) => part.startsWith('.') && part !== '.')
    ) {
      return dotfiles === 'deny' ? responseWithBody(403, 'Forbidden') : next();
    }
    let file = join(root, normalized).toString();
    let size: number;
    let mtimeMs: number;
    // The media type follows the requested name, not a symlink's target.
    let named = file;
    try {
      let info = await fs.stat(file);
      if (info.isDirectory()) {
        // RFC 3986 relative references resolve against the directory only
        // when its URL ends in '/', so a bare directory path is redirected.
        if (!wantsDirectory) {
          // Rebuild the target from the validated, normalized path rather than
          // echoing the raw request path: a raw '//host' path would become a
          // protocol-relative Location that redirects off-site.
          const base = prefix.endsWith('/') ? prefix : `${prefix}/`;
          const segments = normalized.split('/').map((part) => encodeURIComponent(part));
          const location = `${base}${segments.join('/')}/`.replace(/^\/+/, '/');
          return new Response(null, {
            status: 301,
            headers: { location: `${location}${new URL(ctx.request.url).search}` },
          });
        }
        if (index === false) return next();
        file = join(file, index).toString();
        info = await fs.stat(file);
      }
      if (!info.isFile()) return next();
      named = file;
      // Confine the resolved file to the resolved root: a symlink inside the
      // tree must not expose files outside it unless explicitly allowed.
      const real = await fs.realpath(file);
      if (!followSymlinks) {
        const realRoot = await fs.realpath(root);
        const base = realRoot.endsWith('/') ? realRoot : `${realRoot}/`;
        if (real !== realRoot && !real.startsWith(base)) return responseWithBody(403, 'Forbidden');
      }
      file = real;
      size = Number(info.size);
      mtimeMs = info.mtimeMs;
    } catch {
      return next();
    }
    const validators = {
      etag: useEtag ? `"${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"` : null,
      lastModified: useLastModified ? mtimeMs : null,
    };
    const headers = new Headers();
    if (validators.etag !== null) headers.set('etag', validators.etag);
    if (validators.lastModified !== null) {
      headers.set('last-modified', formatHttpDate(validators.lastModified));
    }
    if (opts.cacheControl !== undefined) headers.set('cache-control', opts.cacheControl);
    const precondition = evaluatePreconditions(method, ctx.request.headers, validators);
    if (precondition === 'not-modified') return new Response(null, { status: 304, headers });
    if (precondition === 'precondition-failed') return new Response(null, { status: 412 });
    headers.set('accept-ranges', 'bytes');
    const range = selectRange(method, ctx.request.headers, validators, size);
    if (range.kind === 'unsatisfiable') {
      headers.set('content-range', `bytes */${size}`);
      return new Response(null, { status: 416, headers });
    }
    headers.set('content-type', contentTypeFor(named, opts.mimeTypes));
    const start = range.kind === 'range' ? range.start : 0;
    const end = range.kind === 'range' ? range.end : size - 1;
    const status = range.kind === 'range' ? 206 : 200;
    if (range.kind === 'range') headers.set('content-range', `bytes ${start}-${end}/${size}`);
    headers.set('content-length', String(end - start + 1));
    if (method === 'HEAD' || end < start) return new Response(null, { status, headers });
    // The runtime Response accepts async-iterable bodies; the DOM BodyInit type does not.
    return new Response(readFileRange(fs, file, start, end) as never, { status, headers });
  };
  return attachOperationMeta(layer);
}
