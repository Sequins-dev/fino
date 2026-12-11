/**
 * internal:net/http/transpile-files — transpile-on-request HTTP middleware for TypeScript modules.
 *
 * Serves `.ts` and `.tsx` files under a root directory as browser-loadable ES
 * modules using Fino's OXC-backed TypeScript transpiler. Module scope stays
 * free of runtime imports of the filesystem and HTTP stacks because
 * `fino:format/typescript` re-exports `transpileFiles` and is imported during
 * loader bootstrap before globals and I/O modules exist.
 *
 * @internal
 */
import { transpile as transpileNative } from 'internal:format/typescript';
import type { HttpHandlerResult, LayerMiddleware } from 'fino:net/http/app';
import type { TranspileResult } from '../../../format/typescript.ts';

interface ServeCacheEntry {
  mtimeMs: number;
  size: number;
  code: string;
}

/**
 * Options for `transpileFiles()`.
 *
 * ```ts no_run
 * import { transpileFiles, type TranspileFilesOptions } from 'fino:format/typescript';
 *
 * const options: TranspileFilesOptions = { prefix: '/client/' };
 * ```
 */
export interface TranspileFilesOptions {
  /** URL path prefix to serve from. Defaults to `/`. */
  prefix?: string;
  /**
   * Treatment of paths with a segment starting with `.` (`/.env.ts`,
   * `/.git/foo.ts`): `'ignore'` (default) falls through as if the file did
   * not exist, `'deny'` answers `403`, and `'allow'` serves them.
   */
  dotfiles?: 'ignore' | 'deny' | 'allow';
  /**
   * Serve files reached through a symlink that resolves outside `root`
   * (default `false`: such requests get `403`).
   */
  followSymlinks?: boolean;
}

function requestPath(req: { url: string; _trustedPath?: () => string | null }): string {
  const trusted = req._trustedPath?.();
  const path = trusted ?? new URL(req.url).pathname;
  const query = path.indexOf('?');
  return query < 0 ? path : path.slice(0, query);
}

function responseOf(body: string, init?: ResponseInit): HttpHandlerResult {
  return new Response(body, init) as unknown as HttpHandlerResult;
}

function isTypeScriptPath(path: string): boolean {
  return path.endsWith('.ts') || path.endsWith('.tsx');
}

/**
 * Serve TypeScript files under `root` as browser-loadable JavaScript modules.
 *
 * This middleware serves `.ts` and `.tsx` files as JavaScript ES modules using
 * the same OXC-backed `transpile()` as `fino:format/typescript`. It is intended
 * for small browser-side modules in Fino apps that do not need a bundler: it
 * only strips TypeScript syntax, and does not bundle imports, rewrite package
 * specifiers, minify, or hide source code.
 *
 * Requests outside `prefix`, non-TypeScript paths, and files missing from
 * `root` fall through to the next middleware. Path traversal attempts return
 * `403`, and source that fails to transpile returns `500` with the diagnostic
 * messages as the body. Transpiled output is cached per file and invalidated
 * when the file's mtime or size changes, so edits are picked up on the next
 * request without restarting the server.
 *
 * ```ts no_run
 * import { App } from 'fino:net/http/app';
 * import { transpileFiles } from 'fino:format/typescript';
 *
 * const app = new App();
 * app.layer(transpileFiles('./client', { prefix: '/client/' }));
 * ```
 */
export function transpileFiles(root: string, opts: TranspileFilesOptions = {}): LayerMiddleware {
  const prefix = opts.prefix ?? '/';
  const dotfiles = opts.dotfiles ?? 'ignore';
  const followSymlinks = opts.followSymlinks ?? false;
  const cache = new Map<string, ServeCacheEntry>();
  const deps = async () => {
    const [{ DiskFileSystem }, { join, normalize }] = await Promise.all([
      import('fino:file'),
      import('fino:file/path'),
    ]);
    return {
      fs: new DiskFileSystem(),
      join,
      normalize,
    };
  };
  let loaded: ReturnType<typeof deps> | undefined;
  return async (ctx, next) => {
    const pathname = requestPath(ctx.request);
    if (!pathname.startsWith(prefix)) return next();
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname.slice(prefix.length)).replace(/^\/+/, '');
    } catch {
      return responseOf('Bad Request', { status: 400 });
    }
    if (decoded.includes('\0')) return responseOf('Bad Request', { status: 400 });
    if (!isTypeScriptPath(decoded)) return next();
    const { fs, join, normalize } = await (loaded ??= deps());
    const normalized = normalize(decoded).toString();
    if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
      return responseOf('Forbidden', { status: 403 });
    }
    if (
      dotfiles !== 'allow' &&
      normalized.split('/').some((part) => part.startsWith('.') && part !== '.')
    ) {
      return dotfiles === 'deny' ? responseOf('Forbidden', { status: 403 }) : next();
    }
    let file = join(root, normalized).toString();
    let stat;
    try {
      stat = await fs.stat(file);
      if (!stat.isFile()) return next();
      const real = await fs.realpath(file);
      if (!followSymlinks) {
        const realRoot = await fs.realpath(root);
        const base = realRoot.endsWith('/') ? realRoot : `${realRoot}/`;
        if (real !== realRoot && !real.startsWith(base)) {
          return responseOf('Forbidden', { status: 403 });
        }
      }
      file = real;
    } catch {
      return next();
    }
    const cached = cache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return responseOf(cached.code, {
        headers: { 'content-type': 'text/javascript; charset=utf-8' },
      });
    }
    const handle = await fs.open(file);
    try {
      const source = await handle.text();
      const result = transpileNative(source, {
        filename: file,
        sourceType: normalized.endsWith('.tsx') ? 'tsx' : 'ts',
      }) as TranspileResult;
      if (!result.ok)
        return responseOf(result.errors.map((error) => error.message).join('\n'), {
          status: 500,
        });
      cache.set(file, {
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        code: result.code,
      });
      return responseOf(result.code, {
        headers: { 'content-type': 'text/javascript; charset=utf-8' },
      });
    } finally {
      handle.close();
    }
  };
}
