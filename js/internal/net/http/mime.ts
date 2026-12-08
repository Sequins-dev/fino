/**
 * internal:net/http/mime — file-extension to media-type lookup for serving
 * files over HTTP.
 *
 * The table covers the formats a web or asset server commonly delivers: web
 * documents and scripts, data formats, images, fonts, audio/video, archives,
 * and WebAssembly. Text formats carry `charset=utf-8` because Fino writes and
 * serves UTF-8. Unknown extensions resolve to `application/octet-stream`, the
 * RFC 9110 §8.3 default for content of unknown type, so the client never
 * sniffs a guess. Callers may pass overrides keyed by lowercase extension
 * (without the dot) to add or replace entries.
 *
 * Learn more:
 * - RFC 9110 §8.3 Content-Type: https://www.rfc-editor.org/rfc/rfc9110#section-8.3
 * - IANA media types registry: https://www.iana.org/assignments/media-types/
 *
 * ```ts no_run
 * import { contentTypeFor } from 'internal:net/http/mime';
 *
 * contentTypeFor('/assets/app.js'); // 'text/javascript; charset=utf-8'
 * contentTypeFor('/data.bin'); // 'application/octet-stream'
 * ```
 *
 * @internal
 */

const UTF8 = '; charset=utf-8';

/** Built-in extension (lowercase, without the dot) to media-type table. */
export const MIME_TYPES: Readonly<Record<string, string>> = Object.freeze({
  // Web documents, styles, and scripts.
  html: `text/html${UTF8}`,
  htm: `text/html${UTF8}`,
  xhtml: 'application/xhtml+xml',
  css: `text/css${UTF8}`,
  js: `text/javascript${UTF8}`,
  mjs: `text/javascript${UTF8}`,
  cjs: `text/javascript${UTF8}`,
  map: `application/json${UTF8}`,
  wasm: 'application/wasm',
  webmanifest: 'application/manifest+json',
  // Text and structured data.
  txt: `text/plain${UTF8}`,
  md: `text/markdown${UTF8}`,
  csv: `text/csv${UTF8}`,
  tsv: `text/tab-separated-values${UTF8}`,
  json: `application/json${UTF8}`,
  jsonld: 'application/ld+json',
  xml: `application/xml${UTF8}`,
  rss: 'application/rss+xml',
  atom: 'application/atom+xml',
  yaml: `application/yaml${UTF8}`,
  yml: `application/yaml${UTF8}`,
  toml: `application/toml${UTF8}`,
  ics: `text/calendar${UTF8}`,
  // Images.
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  svg: 'image/svg+xml',
  ico: 'image/vnd.microsoft.icon',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  // Fonts.
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  // Audio and video.
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  oga: 'audio/ogg',
  ogg: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  flac: 'audio/flac',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  ogv: 'video/ogg',
  mov: 'video/quicktime',
  // Documents and archives.
  pdf: 'application/pdf',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  zst: 'application/zstd',
  br: 'application/x-brotli',
});

/** Default media type for content of unknown type (RFC 9110 §8.3). */
export const DEFAULT_CONTENT_TYPE = 'application/octet-stream';

/**
 * Return the media type for `path` based on its final extension.
 *
 * `overrides` is consulted before the built-in table; keys are lowercase
 * extensions without the dot. Paths without an extension, and dotfiles such
 * as `.env`, resolve to `application/octet-stream`.
 */
export function contentTypeFor(path: string, overrides?: Readonly<Record<string, string>>): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return DEFAULT_CONTENT_TYPE;
  const ext = base.slice(dot + 1).toLowerCase();
  // Own-property lookups so names like `constructor` never hit Object.prototype.
  if (overrides !== undefined && Object.hasOwn(overrides, ext)) return overrides[ext]!;
  return Object.hasOwn(MIME_TYPES, ext) ? MIME_TYPES[ext]! : DEFAULT_CONTENT_TYPE;
}
