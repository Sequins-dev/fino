/**
 * fino:archive — zip, tar, and tar.gz archive helpers implemented in JS.
 *
 * This module reads, edits, creates, lists, and extracts common archive files
 * without shelling out to platform tools. It is intended for application-level
 * packaging workflows: bundling generated files, accepting uploaded archives,
 * unpacking fixture data, or producing portable build artifacts from Fino code.
 *
 * Supported formats:
 *   - `zip`: local file headers plus a central directory, with stored or raw
 *     DEFLATE-compressed file entries.
 *   - `tar`: POSIX ustar-style 512-byte records with regular files and
 *     directories.
 *   - `tar.gz`: tar content wrapped in gzip compression via `fino:compress`.
 *
 * Format detection is based on the destination path extension unless
 * `ArchiveOpenOptions.format` is supplied. Writable archive handles keep an
 * in-memory entry table and write the whole archive atomically through a
 * temporary file on `save()` or `close()`. Read-only helpers such as
 * `listArchive()` and `extractArchive()` open the archive, perform the single
 * operation, and close it for you. `Archive` holds the whole archive in memory.
 *
 * Every `Archive` operation goes through a `FileSystem` (`fino:file`), the
 * host disk by default. Pass `ArchiveOpenOptions.fs` to work over
 * `MemoryFileSystem` or a simulated filesystem instead, and
 * `ArchiveExtractOptions.fs` to extract into a different filesystem from the
 * one the archive was read from.
 *
 * ## Streaming
 *
 * `readArchiveStream()` yields entries one at a time from any chunk source
 * (a file reader, a network body, an async generator) and
 * `writeArchiveStream()` produces archive bytes as an async iterable, so large
 * archives never need to be held whole. Tar and tar.gz stream entry content
 * end to end; zip reading walks local headers forward (no data descriptors or
 * ZIP64) and zip writing buffers one entry at a time because its local header
 * records the CRC and sizes before the data.
 *
 * This release baseline intentionally supports a small, predictable archive
 * subset. ZIP64 records, ZIP data descriptors, tar PAX headers, GNU long-name
 * records, symlink restoration, and hardlink restoration are not supported.
 * Unsupported ZIP and tar extensions are rejected or skipped before extraction
 * writes file contents.
 *
 * ## Supported subset and validation map
 *
 * - ZIP entries use local headers plus central-directory records. Opening
 *   rejects truncated records, ZIP64 markers, data-descriptor entries, and
 *   central/local disagreement for flags, method, CRC, sizes, and name.
 * - ZIP file data is accepted only for stored and raw DEFLATE entries. Reads
 *   and extraction verify CRC-32 and enforce the decompressed entry-size limit.
 * - Tar parsing accepts regular files, directories, and POSIX ustar names.
 *   Header checksums, octal numeric fields, and payload lengths are validated.
 * - Tar symlink and hardlink typeflags are ignored during extraction; PAX and
 *   GNU long-name extensions are rejected because this module does not merge
 *   extension metadata into following entries.
 * - Archive paths are normalized to slash-separated relative names. Extraction
 *   rejects absolute paths and parent-directory escapes before touching output.
 * - `ArchiveExtractOptions.maxEntries` and `maxTotalBytes` add caller-supplied
 *   extraction limits on top of the built-in per-entry decompressed-size limit.
 * - `tar.gz` relies on `fino:compress` gzip member validation for the wrapping
 *   stream, caps the decoded tar payload, then applies the same tar validation
 *   as plain `.tar` archives.
 *
 * ## Safety model
 *
 * Extraction rejects absolute paths and parent-directory escapes before writing
 * to disk and ignores tar hardlink/symlink entries. Every path beneath the
 * destination is resolved from the destination directory without following
 * symbolic links: an existing link at a directory position is an error, and a
 * link at an output file position is replaced by a regular file rather than
 * followed, so nothing is written outside the destination. ZIP and tar parsing also enforce a maximum
 * decompressed entry size to reduce zip-bomb style expansion risks. Archives
 * are still untrusted input: callers should extract into a dedicated directory
 * and apply their own file-count, total-size, and business-policy limits.
 *
 * ## Examples
 *
 * ```ts no_run
 * import { Archive, extractArchive, listArchive } from 'fino:archive';
 *
 * const archive = await Archive.create('bundle.zip');
 * await archive.write('README.md', '# Project\n');
 * await archive.addFile('dist/app.js', 'app.js');
 * await archive.close();
 *
 * const entries = await listArchive('bundle.zip');
 * await extractArchive('bundle.zip', 'unpacked');
 * ```
 *
 * ```ts no_run
 * import { readArchiveStream, writeArchiveStream } from 'fino:archive';
 *
 * const bytes = writeArchiveStream([{ name: 'notes.txt', data: 'hi' }], { format: 'tar.gz' });
 * for await (const entry of readArchiveStream(bytes, { format: 'tar.gz' })) {
 *   console.log(entry.name, await entry.text());
 * }
 * ```
 *
 * ```ts no_run
 * import { createArchive } from 'fino:archive';
 *
 * const archive = await createArchive('release.tar.gz');
 * await archive.addDirectory('dist', 'package');
 * await archive.save();
 * await archive.close();
 * ```
 *
 * Useful references:
 *   - ZIP APPNOTE: https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT
 *   - POSIX pax/tar format: https://pubs.opengroup.org/onlinepubs/9699919799/utilities/pax.html
 *   - gzip file format: https://www.rfc-editor.org/rfc/rfc1952
 */
import { crc32 } from 'fino:bytes/checksum';
import { DiskFileSystem } from './file/fs.ts';
import { ConfinedDirectory } from './internal/file/confined.ts';
import type { FileSystem } from './internal/file/provider.ts';
import { Compressor, Decompressor, compress, decompress } from 'fino:compress';
// DiskFileSystem.open() returns the richer File type, which is a FileHandle at
// runtime but not structurally assignable under exactOptionalPropertyTypes.
const diskFs = new DiskFileSystem() as unknown as FileSystem;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const ZIP_LOCAL_FILE_HEADER = 67324752;
const ZIP_CENTRAL_FILE_HEADER = 33639248;
const ZIP_END_OF_CENTRAL_DIR = 101010256;
// General-purpose flags: traditional (bit 0) and strong (bit 6) encryption,
// data descriptor (bit 3), and UTF-8 names (bit 11).
const ZIP_FLAG_ENCRYPTED = 0x41;
const ZIP_FLAG_DESCRIPTOR = 0x8;
const ZIP_FLAG_UTF8 = 0x800;
// "Version made by": host 3 (Unix) in the high byte, so readers honour the
// mode bits in the external attributes; spec version 2.0 in the low byte.
const ZIP_MADE_BY_UNIX = (3 << 8) | 20;
// Bound on one GNU long-name or PAX extended header's data.
const MAX_TAR_EXTENSION_BYTES = 1024 * 1024;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;
const DEFAULT_MODE = 420;
const DEFAULT_DIR_MODE = 493;
// Max decompressed bytes per entry, and for a whole in-memory tar.gz payload.
const MAX_DECOMPRESSED_BYTES = 512 * 1024 * 1024;
/**
 * Archive container format supported by `Archive`.
 *
 * `zip` supports mutation and per-entry compression. `tar` and `tar.gz` use
 * tar headers, with `tar.gz` applying gzip compression to the whole archive.
 */
export type ArchiveFormat = 'zip' | 'tar' | 'tar.gz';
/**
 * Entry kind stored in archive metadata.
 *
 * File entries carry payload bytes. Directory entries carry no payload and
 * read back as empty byte arrays.
 */
export type ArchiveKind = 'file' | 'directory';
/**
 * ZIP per-entry compression mode.
 *
 * `deflate` compresses file data and is the default. `store` writes the bytes
 * unchanged and is useful for already-compressed assets.
 */
export type ZipCompression = 'store' | 'deflate';
/**
 * Binary or text input accepted by archive write helpers.
 *
 * Strings are encoded as UTF-8. `Uint8Array` and `ArrayBuffer` inputs are
 * copied into the archive entry payload.
 */
export type ArchiveInput = string | Uint8Array | ArrayBuffer;
type ArchiveLoader = () => Promise<Uint8Array>;
/**
 * Options for opening or creating an archive.
 *
 * Format detection normally follows the archive path extension. `readOnly`
 * applies to opened handles and prevents mutating methods from writing.
 *
 * ```ts no_run
 * import { Archive, type ArchiveOpenOptions } from 'fino:archive';
 *
 * const options: ArchiveOpenOptions = {
 *   format: 'tar.gz',
 *   readOnly: true,
 * };
 * const archive = await Archive.open('release.artifact', options);
 * await archive.extract('release');
 * await archive.close();
 * ```
 */
export interface ArchiveOpenOptions {
  /**
   * Override format detection from the archive file extension.
   *
   * Use this when the path does not end with `.zip`, `.tar`, `.tar.gz`, or
   * `.tgz`. Unsupported values are rejected by TypeScript and should not be
   * supplied dynamically.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.data', { format: 'zip' });
   * await archive.write('README.md', 'hello');
   * await archive.close();
   * ```
   */
  format?: ArchiveFormat;
  /**
   * Prevent write operations on the opened archive.
   *
   * Read-only handles can list, read, and extract entries. Mutating methods
   * such as `write()`, `remove()`, `rename()`, and `save()` throw.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.open('bundle.zip', { readOnly: true });
   * const entries = await archive.entries();
   * await archive.close();
   * ```
   */
  readOnly?: boolean;
  /**
   * Filesystem that holds the archive, the sources read by `addFile()` and
   * `addDirectory()`, and the extraction destination. Defaults to the host
   * disk. Any `fino:file` provider works, including `MemoryFileSystem` and
   * simulated filesystems.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   * import { MemoryFileSystem } from 'fino:file/memory';
   *
   * const fs = new MemoryFileSystem();
   * const archive = await Archive.create('/out/bundle.zip', { fs });
   * await archive.write('hello.txt', 'hi');
   * await archive.close();
   * ```
   */
  fs?: FileSystem;
}
/**
 * Optional extraction policy limits.
 *
 * Limits are opt-in so existing extraction behavior remains unchanged unless a
 * caller supplies an explicit cap. `maxEntries` counts regular file entries
 * written to disk. `maxTotalBytes` counts uncompressed file payload bytes.
 */
export interface ArchiveExtractOptions extends ArchiveOpenOptions {
  /** Maximum number of regular file entries to extract. */
  maxEntries?: number;
  /** Maximum total uncompressed bytes to extract across regular files. */
  maxTotalBytes?: number;
}
/**
 * Metadata used when creating or replacing an archive entry.
 *
 * Omitted fields use archive defaults: file entries default to mode `0o644`,
 * directory entries default to `0o755`, timestamps default to the current time,
 * and ZIP entries default to deflate compression.
 *
 * ```ts no_run
 * import { Archive, type ArchiveWriteOptions } from 'fino:archive';
 *
 * const options: ArchiveWriteOptions = {
 *   compression: 'store',
 *   mode: 0o600,
 * };
 * const archive = await Archive.create('secrets.zip');
 * await archive.write('token.txt', new Uint8Array([1, 2, 3]), options);
 * await archive.close();
 * ```
 */
export interface ArchiveWriteOptions {
  /**
   * Whether the entry should be stored as a file or directory.
   *
   * When omitted, names ending with `/` are directories and all other entries
   * are files. Directory entries read back as empty byte arrays.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('site.tar');
   * await archive.write('assets/', new Uint8Array(), { kind: 'directory' });
   * await archive.close();
   * ```
   */
  kind?: ArchiveKind;
  /**
   * ZIP compression mode.
   *
   * Tar archives ignore this option. `deflate` is the default for file entries;
   * `store` writes uncompressed ZIP file data.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('assets.zip');
   * await archive.write('image.bin', new Uint8Array([1, 2, 3]), { compression: 'store' });
   * await archive.close();
   * ```
   */
  compression?: ZipCompression;
  /**
   * Modification timestamp stored in the archive entry.
   *
   * A `Date` is used directly; a number is interpreted by `Date` as
   * milliseconds since the Unix epoch. ZIP timestamps are stored in DOS date
   * form and may lose precision.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('snapshot.zip');
   * await archive.write('README.md', 'hello', {
   *   mtime: new Date('2026-01-01T00:00:00Z'),
   * });
   * await archive.close();
   * ```
   */
  mtime?: Date | number;
  /**
   * POSIX file mode stored in tar or ZIP metadata.
   *
   * Only metadata is stored; extraction currently writes file contents and
   * directories but does not apply every archived mode bit.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('tools.tar');
   * await archive.write('bin/run.sh', '#!/bin/sh\n', { mode: 0o755 });
   * await archive.close();
   * ```
   */
  mode?: number;
}
/**
 * Normalized metadata for one archive entry.
 *
 * Returned by listing APIs and entry handles. Paths are normalized to archive
 * form with forward slashes and no leading slash.
 *
 * ```ts no_run
 * import { listArchive, type ArchiveEntryInfo } from 'fino:archive';
 *
 * const entries: ArchiveEntryInfo[] = await listArchive('bundle.zip');
 * const files = entries.filter((entry) => entry.kind === 'file');
 * const firstFile = files[0];
 * ```
 */
export interface ArchiveEntryInfo {
  /**
   * Normalized archive path.
   *
   * Names use `/` separators and omit leading slashes. Empty names are not
   * valid for writable entries.
   *
   * ```ts no_run
   * import { listArchive } from 'fino:archive';
   *
   * const readme = (await listArchive('bundle.zip'))
   *   .find((entry) => entry.name === 'README.md');
   * ```
   */
  name: string;
  /**
   * Entry kind.
   *
   * Directory entries do not carry file payloads and read as empty byte arrays.
   *
   * ```ts no_run
   * import { listArchive } from 'fino:archive';
   *
   * const directories = (await listArchive('bundle.tar'))
   *   .filter((entry) => entry.kind === 'directory');
   * ```
   */
  kind: ArchiveKind;
  /**
   * Uncompressed entry size in bytes.
   *
   * Directory entries report `0`. ZIP entries may load data lazily, but this
   * value is available from archive metadata.
   *
   * ```ts no_run
   * import { listArchive } from 'fino:archive';
   *
   * const largeFiles = (await listArchive('bundle.zip'))
   *   .filter((entry) => entry.kind === 'file' && entry.size > 1_000_000);
   * ```
   */
  size: number;
  /**
   * Compressed size in bytes.
   *
   * For tar entries this is the same as `size`. For ZIP entries it reflects
   * the stored compressed payload size.
   *
   * ```ts no_run
   * import { listArchive } from 'fino:archive';
   *
   * const compressedFiles = (await listArchive('bundle.zip'))
   *   .filter((entry) => entry.compressedSize < entry.size);
   * ```
   */
  compressedSize: number;
  /**
   * Modification time stored in the archive, when available.
   *
   * Some archive entries do not carry a timestamp and return `null`.
   *
   * ```ts no_run
   * import { listArchive } from 'fino:archive';
   *
   * const cutoff = new Date('2026-01-01T00:00:00Z');
   * const recentEntries = (await listArchive('bundle.zip'))
   *   .filter((entry) => entry.mtime !== null && entry.mtime >= cutoff);
   * ```
   */
  mtime: Date | null;
  /**
   * POSIX mode stored in archive metadata, when available.
   *
   * The value may be `null` when the source archive did not provide usable mode
   * metadata.
   *
   * ```ts no_run
   * import { listArchive } from 'fino:archive';
   *
   * const executableEntries = (await listArchive('tools.tar'))
   *   .filter((entry) => entry.mode !== null && (entry.mode & 0o111) !== 0);
   * ```
   */
  mode: number | null;
}
/**
 * Result returned by extraction helpers.
 *
 * Counts regular file entries written to disk. Directory entries are created as
 * needed but are not included in the count.
 *
 * ```ts no_run
 * import { extractArchive, type ExtractResult } from 'fino:archive';
 *
 * const result: ExtractResult = await extractArchive('bundle.zip', 'out');
 * if (result.entries === 0) throw new Error('archive did not contain files');
 * ```
 */
export interface ExtractResult {
  /**
   * Number of file entries written to disk.
   *
   * Directory entries are not counted. If extraction throws partway through,
   * no `ExtractResult` is returned and previously written files remain on disk.
   *
   * ```ts no_run
   * import { extractArchive } from 'fino:archive';
   *
   * const result = await extractArchive('bundle.zip', 'out');
   * if (result.entries > 1000) throw new Error('unexpectedly large archive');
   * ```
   */
  entries: number;
}
interface LoadedArchiveEntry {
  name: string;
  kind: ArchiveKind;
  size: number;
  compressedSize: number;
  mtime: Date | null;
  mode: number;
  method: number;
  crc32?: number;
  data?: Uint8Array;
  loader?: ArchiveLoader;
}
interface DosDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}
interface DosTimestamp {
  dosTime: number;
  dosDate: number;
}
function toU8(data: ArchiveInput): Uint8Array {
  if (typeof data === 'string') return textEncoder.encode(data);
  if (data instanceof Uint8Array) return data;
  return new Uint8Array(data);
}
function decodeUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}
function concatBytes(parts: Uint8Array[], total: number | null = null): Uint8Array {
  if (parts.length === 0) return new Uint8Array(0);
  if (parts.length === 1) return parts[0]!;
  if (total === null) {
    total = 0;
    for (const part of parts) total += part.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}
function normalizedArchivePath(input: string): string {
  const text = String(input).replace(/\\/g, '/');
  const parts: string[] = [];
  for (const part of text.split('/')) {
    if (part === '' || part === '.') continue;
    parts.push(part);
  }
  return parts.join('/');
}
/** Normalize a name for writing, refusing `..` components outright. */
function writableEntryName(input: string): string {
  if (String(input).replace(/\\/g, '/').split('/').includes('..')) {
    throw new TypeError(`Archive entry name '${input}' contains a '..' component`);
  }
  return normalizedArchivePath(input);
}
function isUnsafeExtractPath(name: string): boolean {
  const raw = String(name).replace(/\\/g, '/');
  if (raw.startsWith('/') || /^[A-Za-z]:\//.test(raw)) return true;
  const parts = raw.split('/');
  let depth = 0;
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      depth--;
      if (depth < 0) return true;
    } else {
      depth++;
    }
  }
  return false;
}
function dirname(path: string): string {
  const normalized = normalizedArchivePath(path);
  const idx = normalized.lastIndexOf('/');
  return idx < 0 ? '' : normalized.slice(0, idx);
}
function hostDirname(path: string): string {
  const text = String(path);
  const idx = text.lastIndexOf('/');
  if (idx < 0) return '';
  if (idx === 0) return '/';
  return text.slice(0, idx);
}
function basename(path: string): string {
  const normalized = normalizedArchivePath(path);
  const idx = normalized.lastIndexOf('/');
  return idx < 0 ? normalized : normalized.slice(idx + 1);
}
function inferFormat(path: string, options: ArchiveOpenOptions = {}): ArchiveFormat {
  if (options.format) return options.format;
  const text = String(path).toLowerCase();
  if (text.endsWith('.tar.gz') || text.endsWith('.tgz')) return 'tar.gz';
  if (text.endsWith('.tar')) return 'tar';
  if (text.endsWith('.zip')) return 'zip';
  throw new Error(`Unsupported archive format for '${path}'`);
}
async function readFileBytes(fs: FileSystem, path: string): Promise<Uint8Array> {
  const file = await fs.open(path, 'r');
  try {
    return await file.bytes();
  } finally {
    await file.close();
  }
}
async function exists(fs: FileSystem, path: string): Promise<boolean> {
  try {
    await fs.lstat(path);
    return true;
  } catch (_) {
    return false;
  }
}
async function ensureHostDir(fs: FileSystem, path: string): Promise<void> {
  if (!path || path === '/') return;
  if (await exists(fs, path)) return;
  const idx = path.lastIndexOf('/');
  if (idx > 0) await ensureHostDir(fs, path.slice(0, idx));
  if (!(await exists(fs, path))) await fs.mkdir(path);
}
async function uniqueTempPath(fs: FileSystem, path: string): Promise<string> {
  for (let i = 0; i < 32; i++) {
    const candidate = `${path}.tmp-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    if (!(await exists(fs, candidate))) return candidate;
  }
  throw new Error(`Could not allocate temporary path for '${path}'`);
}
/** Where extraction writes: confined beneath one root, never following links. */
interface ExtractTarget extends Disposable {
  ensureDirectory(relative: string): Promise<void> | void;
  writeFile(relative: string, data: Uint8Array): Promise<void>;
}

function openExtractTarget(fs: FileSystem, root: string): ExtractTarget {
  if (fs instanceof DiskFileSystem) {
    const confined = ConfinedDirectory.open(root);
    return {
      ensureDirectory: (relative) => confined.ensureDirectory(relative),
      writeFile: (relative, data) => confined.writeFile(relative, data),
      [Symbol.dispose]: () => confined.close(),
    };
  }
  return new FileSystemExtractTarget(fs, root);
}

/**
 * Confined extraction over any `FileSystem` provider.
 *
 * Each component is checked with `lstat()` before use: an existing symbolic
 * link or non-directory at a directory position is an error, and a symbolic
 * link at the output file position is removed and replaced by a regular file.
 * Unlike the host-disk path this is check-then-act, so it does not defend
 * against a concurrent writer swapping in a link mid-extraction; providers
 * such as memory and simulated filesystems have no such writer.
 */
class FileSystemExtractTarget implements ExtractTarget {
  readonly #fs: FileSystem;
  readonly #root: string;

  constructor(fs: FileSystem, root: string) {
    this.#fs = fs;
    this.#root = root.replace(/\/+$/, '') || '/';
  }

  #join(parts: string[]): string {
    return this.#root === '/' ? `/${parts.join('/')}` : `${this.#root}/${parts.join('/')}`;
  }

  async #lstat(path: string) {
    try {
      return await this.#fs.lstat(path);
    } catch {
      return null;
    }
  }

  async ensureDirectory(relative: string): Promise<void> {
    const parts = normalizedArchivePath(relative).split('/').filter(Boolean);
    for (let i = 1; i <= parts.length; i++) {
      const path = this.#join(parts.slice(0, i));
      const stat = await this.#lstat(path);
      if (stat === null) {
        await this.#fs.mkdir(path);
        continue;
      }
      if (stat.isSymlink() || !stat.isDirectory())
        throw new Error(
          `Confined path '${parts.slice(0, i).join('/')}' under '${this.#root}' is a symbolic link or not a directory`,
        );
    }
  }

  async writeFile(relative: string, data: Uint8Array): Promise<void> {
    const parts = normalizedArchivePath(relative).split('/').filter(Boolean);
    const leaf = parts.pop();
    if (leaf === undefined) throw new Error(`Confined path '${relative}' names no file`);
    await this.ensureDirectory(parts.join('/'));
    const path = this.#join([...parts, leaf]);
    const stat = await this.#lstat(path);
    if (stat?.isSymlink()) await this.#fs.unlink(path);
    else if (stat && !stat.isFile())
      throw new Error(`Confined path '${relative}' under '${this.#root}' is not a regular file`);
    await this.#fs.writeFile(path, data);
  }

  [Symbol.dispose](): void {}
}
function getDateParts(date: Date | number | null | undefined): DosDateParts {
  const value = date instanceof Date ? date : new Date(date ?? Date.now());
  return {
    year: value.getFullYear(),
    month: value.getMonth() + 1,
    day: value.getDate(),
    hour: value.getHours(),
    minute: value.getMinutes(),
    second: value.getSeconds(),
  };
}
function dateToDos(date: Date | number | null | undefined): DosTimestamp {
  const { year, month, day, hour, minute, second } = getDateParts(date);
  const clampedYear = Math.max(1980, Math.min(2107, year));
  const dosTime = ((hour & 31) << 11) | ((minute & 63) << 5) | (Math.floor(second / 2) & 31);
  const dosDate = (((clampedYear - 1980) & 127) << 9) | ((month & 15) << 5) | (day & 31);
  return {
    dosTime,
    dosDate,
  };
}
function dosToDate(dosDate: number, dosTime: number): Date {
  const year = ((dosDate >> 9) & 127) + 1980;
  const month = ((dosDate >> 5) & 15) - 1;
  const day = dosDate & 31;
  const hour = (dosTime >> 11) & 31;
  const minute = (dosTime >> 5) & 63;
  const second = (dosTime & 31) * 2;
  return new Date(year, Math.max(0, month), Math.max(1, day), hour, minute, second);
}
function writeAscii(view: Uint8Array, offset: number, width: number, value: string | number): void {
  const text = String(value);
  for (let i = 0; i < width; i++) view[offset + i] = i < text.length ? text.charCodeAt(i) : 0;
}
/**
 * Write a NUL-terminated octal field using every digit the field allows
 * (11 digits in a 12-byte field, so mtimes after 2004 and sizes up to 8 GiB
 * fit). Values that do not fit throw rather than being truncated.
 */
function writeOctal(view: Uint8Array, offset: number, width: number, value: number): void {
  const octal = Math.max(0, Number(value || 0)).toString(8);
  if (octal.length > width - 1) {
    throw new RangeError(`Value ${value} does not fit a ${width}-byte tar header field`);
  }
  const padded = octal.padStart(width - 1, '0');
  for (let i = 0; i < width - 1; i++) view[offset + i] = padded.charCodeAt(i);
  view[offset + width - 1] = 0;
}
function parseTarOctal(
  bytes: Uint8Array,
  offset: number,
  length: number,
  field = 'numeric field',
): number {
  let value = '';
  let sawTerminator = false;
  for (let i = offset; i < offset + length; i++) {
    const byte = bytes[i]!;
    if (byte === 0 || byte === 32) {
      sawTerminator = true;
      continue;
    }
    if (sawTerminator) {
      throw new Error(`Invalid tar archive: ${field} contains data after terminator`);
    }
    if (byte < 48 || byte > 55) {
      throw new Error(`Invalid tar archive: ${field} contains non-octal data`);
    }
    value += String.fromCharCode(byte);
  }
  if (value === '') return 0;
  const parsed = parseInt(value, 8);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`Invalid tar archive: ${field} contains an invalid octal value`);
  }
  return parsed;
}
function isZeroBlock(bytes: Uint8Array, offset: number): boolean {
  for (let i = offset; i < offset + 512; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}
/**
 * Handle for reading or mutating one archive entry.
 *
 * Handles are returned by `Archive.entry()`. Metadata getters read the current
 * archive entry state and throw if the archive is closed or the entry has been
 * removed.
 *
 * ```ts no_run
 * import { Archive } from 'fino:archive';
 *
 * const archive = await Archive.create('bundle.zip');
 * await archive.write('README.md', 'hello');
 * const entry = await archive.entry('README.md');
 * console.log(entry?.name);
 * await archive.close();
 * ```
 */
export class ArchiveEntryHandle {
  #archive: Archive;
  #name: string;
  /**
   * Create an entry handle bound to an archive and normalized entry name.
   *
   * Application code normally obtains handles through `Archive.entry()`.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('file.txt', 'ok');
   * const handle = await archive.entry('file.txt');
   * console.log(handle?.name);
   * await archive.close();
   * ```
   */
  constructor(archive: Archive, name: string) {
    this.#archive = archive;
    this.#name = name;
  }
  /**
   * Normalized archive entry name.
   *
   * Names use forward slashes and have no leading slash.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('docs/readme.txt', 'ok');
   * console.log((await archive.entry('docs/readme.txt'))?.name);
   * await archive.close();
   * ```
   */
  get name(): string {
    return this.#name;
  }
  /**
   * Current entry kind.
   *
   * Returns `'file'` or `'directory'`. Throws if the backing archive is closed
   * or the entry no longer exists.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('docs/', new Uint8Array(), { kind: 'directory' });
   * console.log((await archive.entry('docs'))?.kind);
   * await archive.close();
   * ```
   */
  get kind(): ArchiveKind {
    return this.#archive._entryInfo(this.#name).kind;
  }
  /**
   * Current uncompressed entry size in bytes.
   *
   * Directories report `0`. Throws if the archive is closed or the entry has
   * been removed.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('file.txt', 'hello');
   * console.log((await archive.entry('file.txt'))?.size);
   * await archive.close();
   * ```
   */
  get size(): number {
    return this.#archive._entryInfo(this.#name).size;
  }
  /**
   * Current compressed size in bytes.
   *
   * For tar entries this matches `size`; for ZIP entries it reflects the
   * compressed payload size when known.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('file.txt', 'hello');
   * console.log((await archive.entry('file.txt'))?.compressedSize);
   * await archive.close();
   * ```
   */
  get compressedSize(): number {
    return this.#archive._entryInfo(this.#name).compressedSize;
  }
  /**
   * Current entry modification time, when available.
   *
   * Returns `null` when the archive entry has no timestamp metadata.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('file.txt', 'hello', { mtime: new Date() });
   * console.log((await archive.entry('file.txt'))?.mtime);
   * await archive.close();
   * ```
   */
  get mtime(): Date | null {
    return this.#archive._entryInfo(this.#name).mtime;
  }
  /**
   * Current entry mode, when available.
   *
   * Returns POSIX mode metadata or `null`. Extraction does not guarantee every
   * archived mode bit is applied on disk.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('file.txt', 'hello', { mode: 0o600 });
   * console.log((await archive.entry('file.txt'))?.mode);
   * await archive.close();
   * ```
   */
  get mode(): number | null {
    return this.#archive._entryInfo(this.#name).mode;
  }
  /**
   * Read this entry as bytes.
   *
   * Directory entries return an empty byte array. Missing entries or closed
   * archives throw.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('file.txt', new Uint8Array([1, 2]));
   * console.log((await archive.entry('file.txt')) && await (await archive.entry('file.txt'))!.bytes());
   * await archive.close();
   * ```
   */
  async bytes(): Promise<Uint8Array> {
    return this.#archive.read(this.#name);
  }
  /**
   * Read this entry as UTF-8 text.
   *
   * Directory entries decode as an empty string. Invalid UTF-8 is handled by
   * `TextDecoder` replacement behavior.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('README.md', 'hello');
   * console.log(await (await archive.entry('README.md'))!.text());
   * await archive.close();
   * ```
   */
  async text(): Promise<string> {
    return this.#archive.readText(this.#name);
  }
  /**
   * Replace this entry's data and metadata.
   *
   * This delegates to `Archive.write()` using the handle's current name.
   * Read-only or closed archives throw.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('file.txt', 'old');
   * await (await archive.entry('file.txt'))!.write('new');
   * await archive.close();
   * ```
   */
  async write(data: ArchiveInput, options?: ArchiveWriteOptions): Promise<void> {
    return this.#archive.write(this.#name, data, options);
  }
  /**
   * Remove this entry from the archive.
   *
   * Removing a missing entry is a no-op when called through `Archive.remove()`,
   * but this handle can throw if the archive has been closed. Changes are
   * persisted on `save()` or writable `close()`.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('file.txt', 'hello');
   * await (await archive.entry('file.txt'))!.remove();
   * await archive.close();
   * ```
   */
  async remove(): Promise<void> {
    return this.#archive.remove(this.#name);
  }
}
/**
 * Mutable archive reader/writer for zip, tar, and tar.gz files.
 *
 * Archives created with `Archive.create()` are written when `save()` or
 * `close()` is called. Archives opened read-only reject mutating operations.
 * Reading methods throw when an entry is missing; `entry()` is the nullable
 * lookup helper.
 *
 * ```ts no_run
 * import { Archive } from 'fino:archive';
 *
 * const archive = await Archive.create('bundle.zip');
 * await archive.write('README.md', '# Project\n');
 * await archive.close();
 * ```
 */
export class Archive {
  /**
   * Destination path on disk for this archive, as given to the constructor and exposed via the `path` getter.
   *
   * @internal
   */
  #path: string;
  /**
   * Resolved archive format that drives parse and serialize behavior.
   *
   * @internal
   */
  #format: ArchiveFormat;
  /**
   * Whether mutating methods are rejected for this handle.
   *
   * @internal
   */
  #readOnly: boolean;
  /**
   * Set once `close()` runs; open-handle assertions check this flag.
   *
   * @internal
   */
  #closed: boolean;
  /**
   * Tracks unsaved in-memory changes so a writable `close()` knows to save.
   *
   * @internal
   */
  #dirty: boolean;
  /**
   * In-memory entry table keyed by normalized archive path.
   *
   * @internal
   */
  #entries: Map<string, LoadedArchiveEntry>;
  /** Filesystem holding the archive, addFile() sources, and extraction output. */
  #fs: FileSystem;
  /**
   * Create an archive handle with an explicit format.
   *
   * This constructor does not read or write the archive file. Prefer
   * `Archive.create()` or `Archive.open()` for extension-based format
   * detection and parsing.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = new Archive('bundle.zip', 'zip');
   * await archive.close();
   * ```
   */
  constructor(path: string, format: ArchiveFormat, options: ArchiveOpenOptions = {}) {
    this.#fs = options.fs ?? diskFs;
    this.#path = String(path);
    this.#format = format;
    this.#readOnly = !!options.readOnly;
    this.#closed = false;
    this.#dirty = false;
    this.#entries = new Map();
  }
  /**
   * Filesystem path backing this archive.
   *
   * Writable `save()` and `close()` serialize to this path. The value is the
   * string provided to the constructor or factory.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * console.log(archive.path);
   * await archive.close();
   * ```
   */
  get path(): string {
    return this.#path;
  }
  /**
   * Archive format in use after extension or option detection.
   *
   * The value is `'zip'`, `'tar'`, or `'tar.gz'`.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.tar.gz');
   * console.log(archive.format);
   * await archive.close();
   * ```
   */
  get format(): ArchiveFormat {
    return this.#format;
  }
  /**
   * Whether the archive handle has been closed.
   *
   * Closed archives reject all operations that require an open handle. Calling
   * `close()` more than once is allowed.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.close();
   * console.log(archive.closed);
   * ```
   */
  get closed(): boolean {
    return this.#closed;
  }
  /**
   * Create a new empty archive handle without reading an existing file.
   *
   * The archive is written when `save()` is called or when a dirty writable
   * handle is closed. Existing files at `path` are replaced on save.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('README.md', 'hello');
   * await archive.close();
   * ```
   */
  static async create(path: string, options: ArchiveOpenOptions = {}): Promise<Archive> {
    const archive = new Archive(path, inferFormat(path, options), {
      readOnly: false,
      ...(options.fs ? { fs: options.fs } : {}),
    });
    return archive;
  }
  /**
   * Open and parse an existing archive from disk.
   *
   * ZIP file payloads may be loaded lazily; tar payloads are parsed from the
   * archive bytes. Throws when the file cannot be read, the format cannot be
   * inferred, or the archive structure is invalid.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.open('bundle.zip', { readOnly: true });
   * console.log(await archive.entries());
   * await archive.close();
   * ```
   */
  static async open(path: string, options: ArchiveOpenOptions = {}): Promise<Archive> {
    const format = inferFormat(path, options);
    const archive = new Archive(path, format, options);
    const bytes = await readFileBytes(archive.#fs, path);
    archive.#load(bytes);
    return archive;
  }
  /**
   * Throws if the handle has already been closed.
   *
   * @internal
   */
  #assertOpen(): void {
    if (this.#closed) throw new Error('Archive is closed');
  }
  /**
   * Throws if the handle is closed or was opened read-only.
   *
   * @internal
   */
  #assertWritable(): void {
    this.#assertOpen();
    if (this.#readOnly) throw new Error('Archive is read-only');
  }
  /**
   * Flags the in-memory entry table as diverged from the file on disk.
   *
   * @internal
   */
  #markDirty(): void {
    this.#dirty = true;
  }
  /**
   * Return metadata for one normalized archive entry.
   *
   * This helper supports entry handles and is not intended as the primary
   * application-facing lookup API; use `entry()` when a missing entry should
   * return `null`. Throws if the archive is closed or the entry is missing.
   *
   * @internal
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('README.md', 'hello');
   * console.log(archive._entryInfo('README.md').size);
   * await archive.close();
   * ```
   */
  _entryInfo(name: string): ArchiveEntryInfo {
    this.#assertOpen();
    const key = normalizedArchivePath(name);
    const entry = this.#entries.get(key);
    if (!entry) throw new Error(`Archive entry '${name}' not found`);
    return this.#toInfo(entry);
  }
  /**
   * Returns entry names sorted so listing and serialization are deterministic.
   *
   * @internal
   */
  #entryNames(): string[] {
    return Array.from(this.#entries.keys()).sort();
  }
  /**
   * Converts an internal entry record into public `ArchiveEntryInfo` metadata.
   *
   * @internal
   */
  #toInfo(entry: LoadedArchiveEntry): ArchiveEntryInfo {
    return {
      name: entry.name,
      kind: entry.kind,
      size: entry.size ?? 0,
      compressedSize: entry.compressedSize ?? entry.size ?? 0,
      mtime: entry.mtime ?? null,
      mode: entry.mode ?? null,
    };
  }
  /**
   * Inserts or replaces an entry in the table under its normalized name.
   *
   * @internal
   */
  #setEntry(entry: LoadedArchiveEntry): void {
    this.#entries.set(entry.name, entry);
  }
  /**
   * Parses raw archive bytes into the entry table, gunzipping `tar.gz` input first.
   *
   * @internal
   */
  #load(bytes: Uint8Array): void {
    if (this.#format === 'zip') {
      for (const entry of parseZip(bytes)) this.#setEntry(entry);
      return;
    }
    let tarBytes = bytes;
    if (this.#format === 'tar.gz') {
      tarBytes = decompress(bytes, {
        format: 'gzip',
        maxOutputBytes: MAX_DECOMPRESSED_BYTES,
      });
    }
    for (const entry of parseTar(tarBytes)) this.#setEntry(entry);
  }
  /**
   * List archive entries in normalized path order.
   *
   * Returns metadata only; file payloads are not decoded unless already loaded.
   * Throws if the archive is closed.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('README.md', 'hello');
   * console.log((await archive.entries())[0].name);
   * await archive.close();
   * ```
   */
  async entries(): Promise<ArchiveEntryInfo[]> {
    this.#assertOpen();
    return this.#entryNames().map((name: string) => this.#toInfo(this.#entries.get(name)!));
  }
  /**
   * Return a handle for an entry, or `null` if no entry exists at that path.
   *
   * The lookup name is normalized before matching, so `docs/./README.md` and
   * `docs/README.md` refer to the same archive entry. Throws if the archive is
   * closed.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('README.md', 'hello');
   * const entry = await archive.entry('./README.md');
   * console.log(entry?.size);
   * await archive.close();
   * ```
   */
  async entry(name: string): Promise<ArchiveEntryHandle | null> {
    this.#assertOpen();
    const key = normalizedArchivePath(name);
    if (!this.#entries.has(key)) return null;
    return new ArchiveEntryHandle(this, key);
  }
  /**
   * Read one file entry as bytes.
   *
   * Directory entries return an empty byte array. ZIP entries compressed with
   * unsupported methods throw when read. Missing entries and closed archives
   * throw.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('data.bin', new Uint8Array([1, 2, 3]));
   * console.log((await archive.read('data.bin')).byteLength);
   * await archive.close();
   * ```
   */
  async read(name: string): Promise<Uint8Array> {
    this.#assertOpen();
    const key = normalizedArchivePath(name);
    const entry = this.#entries.get(key);
    if (!entry) throw new Error(`Archive entry '${name}' not found`);
    if (entry.kind === 'directory') return new Uint8Array(0);
    if (entry.data) return new Uint8Array(entry.data);
    if (entry.loader) {
      const loaded = await entry.loader();
      entry.data = loaded;
      entry.size = loaded.byteLength;
      return new Uint8Array(loaded);
    }
    return new Uint8Array(0);
  }
  /**
   * Read one file entry as UTF-8 text.
   *
   * This decodes `read(name)` with `TextDecoder`. Directory entries decode as
   * an empty string. Invalid UTF-8 uses replacement behavior.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('README.md', 'hello');
   * console.log(await archive.readText('README.md'));
   * await archive.close();
   * ```
   */
  async readText(name: string): Promise<string> {
    return decodeUtf8(await this.read(name));
  }
  /**
   * Create or replace one archive entry.
   *
   * Entry names are normalized to archive paths; empty names throw. Data may be
   * a `Uint8Array`, an `ArrayBuffer`, or a string encoded as UTF-8. Writable
   * archives are marked dirty and are persisted by `save()` or `close()`.
   * Read-only and closed archives throw.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('README.md', '# Project\n', { mode: 0o644 });
   * await archive.close();
   * ```
   */
  async write(name: string, data: ArchiveInput, options: ArchiveWriteOptions = {}): Promise<void> {
    this.#assertWritable();
    const key = writableEntryName(name);
    if (!key) throw new Error('Archive entry name cannot be empty');
    const bytes = toU8(data);
    const kind: ArchiveKind =
      options.kind === 'directory' || key.endsWith('/') ? 'directory' : 'file';
    const entry: LoadedArchiveEntry = {
      name: key,
      kind,
      data: bytes,
      size: bytes.byteLength,
      compressedSize: bytes.byteLength,
      mtime:
        options.mtime instanceof Date
          ? options.mtime
          : new Date(typeof options.mtime === 'number' ? options.mtime : Date.now()),
      mode: options.mode ?? (kind === 'directory' ? DEFAULT_DIR_MODE : DEFAULT_MODE),
      method: options.compression === 'store' ? ZIP_METHOD_STORE : ZIP_METHOD_DEFLATE,
    };
    this.#setEntry(entry);
    this.#markDirty();
  }
  /**
   * Add a host filesystem file to the archive.
   *
   * Reads the entire source file into memory and stores it under `archivePath`
   * or the source basename when `archivePath` is `null`. Source mtime and mode
   * are copied unless overridden. Throws on source read/stat errors, read-only
   * archives, or closed archives.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.addFile('dist/app.js', 'app.js');
   * await archive.close();
   * ```
   */
  async addFile(
    srcPath: string,
    archivePath: string | null = null,
    options: ArchiveWriteOptions = {},
  ): Promise<void> {
    this.#assertWritable();
    const data = await readFileBytes(this.#fs, srcPath);
    const stat = await this.#fs.lstat(srcPath);
    const target = archivePath ?? basename(srcPath);
    await this.write(target, data, {
      ...options,
      mtime: options.mtime ?? new Date(stat.mtimeMs),
      mode: options.mode ?? stat.mode,
    });
  }
  /**
   * Recursively add the contents of a host directory to the archive.
   *
   * Directory contents are walked through the Fino filesystem APIs. Regular
   * files are added; directories are traversed. Symlinks and special files are
   * skipped by the current implementation. Added entries are stored under the
   * `archivePath` prefix when one is provided, otherwise relative to `srcPath`.
   * Throws on directory read failures or when the archive is not writable.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.tar.gz');
   * await archive.addDirectory('dist', 'package');
   * await archive.close();
   * ```
   */
  async addDirectory(srcPath: string, archivePath: string = ''): Promise<void> {
    this.#assertWritable();
    const dir = (await this.#fs.dir(srcPath)) as Awaited<ReturnType<DiskFileSystem['dir']>>;
    for (const child of await dir.entries()) {
      const target = archivePath
        ? `${normalizedArchivePath(archivePath)}/${child.name}`
        : child.name;
      if (child.isDirectory()) {
        await this.addDirectory(child.path.toString(), target);
      } else if (child.isFile()) {
        await this.addFile(child.path.toString(), target);
      }
    }
  }
  /**
   * Remove an entry if it exists.
   *
   * Missing entries are ignored. Removing an existing entry marks the archive
   * dirty. Read-only and closed archives throw.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('old.txt', 'old');
   * await archive.remove('old.txt');
   * await archive.close();
   * ```
   */
  async remove(name: string): Promise<void> {
    this.#assertWritable();
    const key = normalizedArchivePath(name);
    const existed = this.#entries.delete(key);
    if (existed) this.#markDirty();
  }
  /**
   * Rename an existing entry, failing if the target name already exists.
   *
   * Both names are normalized before lookup. Throws if the source is missing,
   * the target exists, the archive is read-only, or the archive is closed.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('draft.txt', 'hello');
   * await archive.rename('draft.txt', 'README.txt');
   * await archive.close();
   * ```
   */
  async rename(oldName: string, newName: string): Promise<void> {
    this.#assertWritable();
    const sourceKey = normalizedArchivePath(oldName);
    const targetKey = writableEntryName(newName);
    const entry = this.#entries.get(sourceKey);
    if (!entry) throw new Error(`Archive entry '${oldName}' not found`);
    if (this.#entries.has(targetKey)) throw new Error(`Archive entry '${newName}' already exists`);
    this.#entries.delete(sourceKey);
    entry.name = targetKey;
    this.#entries.set(targetKey, entry);
    this.#markDirty();
  }
  /**
   * Extract all entries to `destination`.
   *
   * Extraction rejects absolute archive paths and parent-directory escapes,
   * never follows symbolic links beneath `destination` (a link where a
   * directory is needed throws; a link at an output file is replaced), creates
   * directories as needed, and counts only file entries in the result. Existing regular files
   * are overwritten. `ArchiveExtractOptions.maxEntries` and `maxTotalBytes` add
   * opt-in policy limits; exceeding either throws mid-extraction. Whenever
   * extraction throws, previously written files remain on disk.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.open('bundle.zip', { readOnly: true });
   * const result = await archive.extract('unpacked', { maxEntries: 10_000 });
   * console.log(result.entries);
   * await archive.close();
   * ```
   */
  async extract(destination: string, options: ArchiveExtractOptions = {}): Promise<ExtractResult> {
    this.#assertOpen();
    const targetFs = options.fs ?? this.#fs;
    await ensureHostDir(targetFs, destination);
    // Every path below the destination is resolved without following symbolic
    // links, so a link already inside the destination cannot redirect a write
    // outside it. On the host disk this uses descriptor-relative openat(2), which
    // also defeats links swapped in mid-extraction.
    using root = openExtractTarget(targetFs, destination);
    let extracted = 0;
    let totalBytes = 0;
    for (const name of this.#entryNames()) {
      const entry = this.#entries.get(name)!;
      if (isUnsafeExtractPath(entry.name)) {
        throw new Error(`Unsafe archive path '${entry.name}'`);
      }
      if (entry.kind === 'directory') {
        await root.ensureDirectory(entry.name);
        continue;
      }
      if (options.maxEntries !== undefined && extracted + 1 > options.maxEntries) {
        throw new Error(
          `Archive extraction entry limit exceeded: maxEntries=${options.maxEntries}`,
        );
      }
      const data = await this.read(entry.name);
      if (
        options.maxTotalBytes !== undefined &&
        totalBytes + data.byteLength > options.maxTotalBytes
      ) {
        throw new Error(
          `Archive extraction byte limit exceeded: maxTotalBytes=${options.maxTotalBytes}`,
        );
      }
      await root.writeFile(entry.name, data);
      extracted++;
      totalBytes += data.byteLength;
    }
    return { entries: extracted };
  }
  /**
   * Serialize the archive to disk atomically through a temporary file.
   *
   * The parent directory is created when needed. The archive is written to a
   * unique temporary path, then renamed into place. Read-only and closed
   * archives throw. Successful saves clear the dirty flag.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('README.md', 'hello');
   * await archive.save();
   * await archive.close();
   * ```
   */
  async save(): Promise<void> {
    this.#assertWritable();
    const bytes = await this.#serialize();
    await ensureHostDir(this.#fs, hostDirname(this.#path));
    const tempPath = await uniqueTempPath(this.#fs, this.#path);
    await this.#fs.writeFile(tempPath, bytes);
    await this.#fs.rename(tempPath, this.#path);
    this.#dirty = false;
  }
  /**
   * Save pending changes when writable, then mark the handle closed.
   *
   * Calling `close()` more than once is allowed. Dirty writable archives are
   * saved automatically; read-only archives are simply closed.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * const archive = await Archive.create('bundle.zip');
   * await archive.write('README.md', 'hello');
   * await archive.close();
   * ```
   */
  async close(): Promise<void> {
    if (this.#closed) return;
    if (!this.#readOnly && this.#dirty) await this.save();
    this.#closed = true;
  }
  /**
   * Close the archive when disposed with `await using`.
   *
   * Delegates to `close()`, so dirty writable archives are saved before the
   * handle is marked closed.
   *
   * ```ts no_run
   * import { Archive } from 'fino:archive';
   *
   * {
   *   await using archive = await Archive.create('bundle.zip');
   *   await archive.write('README.md', 'hello');
   * }
   * ```
   */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
  /**
   * Serializes the entry table to archive bytes in sorted name order.
   *
   * @internal
   */
  async #serialize(): Promise<Uint8Array> {
    const orderedEntries = this.#entryNames().map((name: string) => this.#entries.get(name)!);
    if (this.#format === 'zip') return serializeZip(orderedEntries);
    const tar = await serializeTar(orderedEntries);
    if (this.#format === 'tar.gz') return compress(tar, { format: 'gzip' });
    return tar;
  }
}
function parseZip(bytes: Uint8Array): LoadedArchiveEntry[] {
  const entries: LoadedArchiveEntry[] = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  function ensureRange(offset: number, length: number, label: string): void {
    if (offset < 0 || length < 0 || offset + length > bytes.byteLength) {
      throw new Error(`Invalid zip archive: truncated ${label}`);
    }
  }
  const maxComment = Math.max(0, bytes.byteLength - 22 - 65535);
  let eocdOffset = -1;
  for (let offset = bytes.byteLength - 22; offset >= maxComment; offset--) {
    if (view.getUint32(offset, true) === ZIP_END_OF_CENTRAL_DIR) {
      eocdOffset = offset;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('Invalid zip archive: EOCD not found');
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);
  ensureRange(centralOffset, 0, 'central directory');
  let offset = centralOffset;
  for (let i = 0; i < entryCount; i++) {
    ensureRange(offset, 46, 'central directory entry');
    if (view.getUint32(offset, true) !== ZIP_CENTRAL_FILE_HEADER) {
      throw new Error('Invalid zip archive: central directory entry missing');
    }
    const flags = view.getUint16(offset + 8, true);
    const method = view.getUint16(offset + 10, true);
    const dosTime = view.getUint16(offset + 12, true);
    const dosDate = view.getUint16(offset + 14, true);
    const crc = view.getUint32(offset + 16, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const size = view.getUint32(offset + 24, true);
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const externalAttrs = view.getUint32(offset + 38, true);
    const localOffset = view.getUint32(offset + 42, true);
    if (compressedSize === 4294967295 || size === 4294967295 || localOffset === 4294967295) {
      throw new Error('Unsupported zip archive: ZIP64 entries are not supported');
    }
    ensureRange(
      offset + 46,
      nameLength + extraLength + commentLength,
      'central directory metadata',
    );
    const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLength);
    const name = decodeUtf8(nameBytes);
    if ((flags & ZIP_FLAG_ENCRYPTED) !== 0) {
      throw new Error(`Unsupported zip archive: encrypted entry '${name}'`);
    }
    ensureRange(localOffset, 30, 'local file header');
    if (view.getUint32(localOffset, true) !== ZIP_LOCAL_FILE_HEADER) {
      throw new Error('Invalid zip archive: local file header missing');
    }
    const localFlags = view.getUint16(localOffset + 6, true);
    const localMethod = view.getUint16(localOffset + 8, true);
    const localCrc = view.getUint32(localOffset + 14, true);
    const localCompressedSize = view.getUint32(localOffset + 18, true);
    const localSize = view.getUint32(localOffset + 22, true);
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    ensureRange(localOffset + 30, localNameLength + localExtraLength, 'local file metadata');
    const localNameBytes = bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength);
    const matchesName =
      localNameBytes.byteLength === nameBytes.byteLength &&
      localNameBytes.every((byte, index) => byte === nameBytes[index]);
    // With a data descriptor the local CRC and sizes are zero; the central
    // directory holds the real values.
    const described = (flags & ZIP_FLAG_DESCRIPTOR) !== 0;
    if (
      localFlags !== flags ||
      localMethod !== method ||
      (!described &&
        (localCrc !== crc || localCompressedSize !== compressedSize || localSize !== size)) ||
      !matchesName
    ) {
      throw new Error(`Invalid zip archive: local header mismatch for '${name}'`);
    }
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    ensureRange(dataOffset, compressedSize, `local file data for '${name}'`);
    const compressed = bytes.slice(dataOffset, dataOffset + compressedSize);
    const kind: ArchiveKind =
      name.endsWith('/') || ((externalAttrs >>> 16) & 61440) === 16384 ? 'directory' : 'file';
    entries.push({
      name: normalizedArchivePath(name),
      kind,
      size,
      compressedSize,
      mtime: dosToDate(dosDate, dosTime),
      mode:
        (externalAttrs >>> 16) & 65535 || (kind === 'directory' ? DEFAULT_DIR_MODE : DEFAULT_MODE),
      method,
      crc32: crc,
      loader: async () => {
        if (kind === 'directory') return new Uint8Array(0);
        if (method === ZIP_METHOD_STORE) {
          if (size > MAX_DECOMPRESSED_BYTES) {
            throw new Error(
              `Archive entry '${name}' is ${size} bytes, ` +
                `exceeding the ${MAX_DECOMPRESSED_BYTES}-byte limit`,
            );
          }
          if (compressedSize !== size) {
            throw new Error(`Invalid zip archive: size mismatch for '${name}'`);
          }
          if (crc32(compressed) !== crc) {
            throw new Error(`Invalid zip archive: CRC mismatch for '${name}'`);
          }
          return compressed;
        }
        if (method === ZIP_METHOD_DEFLATE) {
          if (size > MAX_DECOMPRESSED_BYTES) {
            throw new Error(
              `Archive entry '${name}' is ${size} bytes, ` +
                `exceeding the ${MAX_DECOMPRESSED_BYTES}-byte limit`,
            );
          }
          let decompressed: Uint8Array;
          try {
            decompressed = decompress(compressed, {
              format: 'deflate-raw',
              maxOutputBytes: MAX_DECOMPRESSED_BYTES,
              expectedOutputBytes: size,
            });
          } catch (error) {
            if (!(error instanceof RangeError)) throw error;
            throw new Error(`Invalid zip archive: size mismatch for '${name}'`);
          }
          if (crc32(decompressed) !== crc) {
            throw new Error(`Invalid zip archive: CRC mismatch for '${name}'`);
          }
          return decompressed;
        }
        throw new Error(`Unsupported zip compression method ${method}`);
      },
    });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}
/** Fields shared by a zip local header and its central-directory record. */
interface ZipRecord {
  nameBytes: Uint8Array;
  method: number;
  dosTime: number;
  dosDate: number;
  crc: number;
  compressedSize: number;
  size: number;
}

function zipNameFlags(nameBytes: Uint8Array): number {
  for (const byte of nameBytes) if (byte > 127) return ZIP_FLAG_UTF8;
  return 0;
}

function zipLocalHeader(record: ZipRecord): Uint8Array {
  const local = new Uint8Array(30 + record.nameBytes.byteLength);
  const view = new DataView(local.buffer);
  view.setUint32(0, ZIP_LOCAL_FILE_HEADER, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, zipNameFlags(record.nameBytes), true);
  view.setUint16(8, record.method, true);
  view.setUint16(10, record.dosTime, true);
  view.setUint16(12, record.dosDate, true);
  view.setUint32(14, record.crc, true);
  view.setUint32(18, record.compressedSize, true);
  view.setUint32(22, record.size, true);
  view.setUint16(26, record.nameBytes.byteLength, true);
  view.setUint16(28, 0, true);
  local.set(record.nameBytes, 30);
  return local;
}

function zipCentralHeader(record: ZipRecord, mode: number, localOffset: number): Uint8Array {
  const central = new Uint8Array(46 + record.nameBytes.byteLength);
  const view = new DataView(central.buffer);
  view.setUint32(0, ZIP_CENTRAL_FILE_HEADER, true);
  view.setUint16(4, ZIP_MADE_BY_UNIX, true);
  view.setUint16(6, 20, true);
  view.setUint16(8, zipNameFlags(record.nameBytes), true);
  view.setUint16(10, record.method, true);
  view.setUint16(12, record.dosTime, true);
  view.setUint16(14, record.dosDate, true);
  view.setUint32(16, record.crc, true);
  view.setUint32(20, record.compressedSize, true);
  view.setUint32(24, record.size, true);
  view.setUint16(28, record.nameBytes.byteLength, true);
  view.setUint32(38, ((mode & 65535) << 16) >>> 0, true);
  view.setUint32(42, localOffset, true);
  central.set(record.nameBytes, 46);
  return central;
}

function zipEndRecord(count: number, centralSize: number, centralOffset: number): Uint8Array {
  const eocd = new Uint8Array(22);
  const view = new DataView(eocd.buffer);
  view.setUint32(0, ZIP_END_OF_CENTRAL_DIR, true);
  view.setUint16(8, count, true);
  view.setUint16(10, count, true);
  view.setUint32(12, centralSize, true);
  view.setUint32(16, centralOffset, true);
  return eocd;
}

function zipEntryName(name: string, kind: ArchiveKind): Uint8Array {
  return textEncoder.encode(kind === 'directory' && !name.endsWith('/') ? `${name}/` : name);
}

async function serializeZip(entries: LoadedArchiveEntry[]): Promise<Uint8Array> {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let localOffset = 0;
  for (const entry of entries) {
    const bytes =
      entry.kind === 'directory'
        ? new Uint8Array(0)
        : entry.data
          ? entry.data
          : await entry.loader!();
    const method =
      entry.kind === 'directory' ? ZIP_METHOD_STORE : (entry.method ?? ZIP_METHOD_DEFLATE);
    const compressed =
      method === ZIP_METHOD_STORE ? bytes : compress(bytes, { format: 'deflate-raw' });
    const record: ZipRecord = {
      nameBytes: zipEntryName(entry.name, entry.kind),
      method,
      ...dateToDos(entry.mtime),
      crc: crc32(bytes),
      compressedSize: compressed.byteLength,
      size: bytes.byteLength,
    };
    const mode =
      entry.kind === 'directory' ? (entry.mode ?? DEFAULT_DIR_MODE) : (entry.mode ?? DEFAULT_MODE);
    const local = zipLocalHeader(record);
    localParts.push(local, compressed);
    centralParts.push(zipCentralHeader(record, mode, localOffset));
    localOffset += local.byteLength + compressed.byteLength;
  }
  const centralDirectory = concatBytes(centralParts);
  const eocd = zipEndRecord(entries.length, centralDirectory.byteLength, localOffset);
  return concatBytes([...localParts, centralDirectory, eocd]);
}
/**
 * One decoded tar entry header; `skip` marks link and device entries that are
 * never extracted. `rawName` is the path as stored, before normalization.
 */
interface TarHeader {
  name: string;
  rawName: string;
  kind: ArchiveKind | 'skip';
  size: number;
  mode: number;
  mtime: Date | null;
}

/** A header whose data extends the next entry (GNU long names, PAX records). */
interface TarExtensionHeader {
  extension: number;
  size: number;
}

/** Values carried from extension headers to the entry they precede. */
interface TarPending {
  path?: string;
  size?: number;
  mtime?: Date;
  sparse?: boolean;
}

// Typeflags: '0'/NUL file, '1' hardlink, '2' symlink, '3'/'4' devices, '5'
// directory, '6' FIFO, '7' contiguous file, 'K'/'L' GNU long link/name, 'S'
// GNU sparse, 'g'/'x' PAX global/per-file headers.
const TAR_LINK_OR_DEVICE = new Set([49, 50, 51, 52, 54]);
const TAR_EXTENSIONS = new Set([75, 76, 103, 120]);

/**
 * Decodes tar headers in order, folding GNU long-name and PAX extended
 * headers into the entry that follows them. Both the buffered and streaming
 * readers drive one decoder, so they accept exactly the same archives.
 */
class TarHeaderDecoder {
  #pending: TarPending = {};

  /**
   * Validate and decode the 512-byte header at `offset`. Extension headers
   * return their typeflag and data size; pass that data to `extend()`.
   */
  header(bytes: Uint8Array, offset: number, maxEntryBytes: number): TarHeader | TarExtensionHeader {
    const storedChecksum = parseTarOctal(bytes, offset + 148, 8, 'checksum');
    let checksum = 0;
    for (let i = 0; i < 512; i++) {
      checksum += i >= 148 && i < 156 ? 32 : bytes[offset + i]!;
    }
    if (storedChecksum !== checksum) {
      throw new Error('Invalid tar archive: header checksum mismatch');
    }
    const headerSize = parseTarOctal(bytes, offset + 124, 12, 'size');
    const typeFlag = bytes[offset + 156]!;
    if (TAR_EXTENSIONS.has(typeFlag)) {
      if (headerSize > MAX_TAR_EXTENSION_BYTES) {
        throw new Error(
          `Invalid tar archive: extended header of ${headerSize} bytes exceeds ${MAX_TAR_EXTENSION_BYTES}`,
        );
      }
      return { extension: typeFlag, size: headerSize };
    }
    const pending = this.#pending;
    this.#pending = {};
    const name = decodeUtf8(bytes.subarray(offset, offset + 100)).replace(/\0.*$/s, '');
    const prefix = decodeUtf8(bytes.subarray(offset + 345, offset + 500)).replace(/\0.*$/s, '');
    const rawName = pending.path ?? (prefix ? `${prefix}/${name}` : name);
    const fullName = normalizedArchivePath(rawName);
    if (typeFlag === 83 || pending.sparse) {
      throw new Error(`Unsupported tar archive: sparse entry '${fullName}'`);
    }
    const mode = parseTarOctal(bytes, offset + 100, 8, 'mode') || DEFAULT_MODE;
    const size = pending.size ?? headerSize;
    const mtimeValue = parseTarOctal(bytes, offset + 136, 12, 'mtime');
    const mtime = pending.mtime ?? (mtimeValue > 0 ? new Date(mtimeValue * 1e3) : null);
    // Links can escape the extraction root and devices cannot be recreated
    // safely, so both are skipped and the rest of the archive still extracts.
    if (TAR_LINK_OR_DEVICE.has(typeFlag))
      return { name: fullName, rawName, kind: 'skip', size, mode, mtime };
    const kind: ArchiveKind = typeFlag === 53 || rawName.endsWith('/') ? 'directory' : 'file';
    if (kind === 'file' && size > maxEntryBytes) {
      throw new Error(
        `Tar entry '${fullName}' is ${size} bytes, exceeding the ${maxEntryBytes}-byte limit`,
      );
    }
    return {
      name: kind === 'directory' ? fullName.replace(/\/$/, '') : fullName,
      rawName,
      kind,
      size,
      mode,
      mtime,
    };
  }

  /** Apply the data of an extension header to the next entry. */
  extend(typeFlag: number, data: Uint8Array): void {
    if (typeFlag === 76) {
      this.#pending.path = decodeUtf8(data).replace(/\0.*$/s, '');
      return;
    }
    // Global PAX headers and long link names change nothing that is read.
    if (typeFlag !== 120) return;
    for (const [key, value] of parsePaxRecords(data)) {
      if (key === 'path') this.#pending.path = value;
      else if (key === 'size') this.#pending.size = paxNumber(value, 'size', true);
      else if (key === 'mtime')
        this.#pending.mtime = new Date(Math.round(paxNumber(value, 'mtime', false) * 1e3));
      else if (key.startsWith('GNU.sparse.')) this.#pending.sparse = true;
    }
  }
}

function paxNumber(value: string, key: string, integer: boolean): number {
  const pattern = integer ? /^\d+$/ : /^-?\d+(?:\.\d+)?$/;
  const parsed = Number(value);
  if (
    !pattern.test(value) ||
    !Number.isFinite(parsed) ||
    (integer && !Number.isSafeInteger(parsed))
  )
    throw new Error(`Invalid tar archive: PAX ${key} '${value}' is not a valid number`);
  return parsed;
}

/** Parse PAX extended header records: "<length> <key>=<value>\n". */
function parsePaxRecords(data: Uint8Array): Array<[string, string]> {
  const records: Array<[string, string]> = [];
  let offset = 0;
  while (offset < data.byteLength) {
    if (data[offset] === 0) break;
    let space = offset;
    while (space < data.byteLength && data[space] !== 32) space++;
    const length = Number(decodeUtf8(data.subarray(offset, space)));
    const end = offset + length;
    if (
      !Number.isSafeInteger(length) ||
      length <= 0 ||
      end > data.byteLength ||
      data[end - 1] !== 10
    )
      throw new Error('Invalid tar archive: malformed PAX record');
    const record = decodeUtf8(data.subarray(space + 1, end - 1));
    const equals = record.indexOf('=');
    if (equals <= 0) throw new Error('Invalid tar archive: malformed PAX record');
    records.push([record.slice(0, equals), record.slice(equals + 1)]);
    offset = end;
  }
  return records;
}

function tarPadding(size: number): number {
  return (512 - (size % 512)) % 512;
}

function parseTar(bytes: Uint8Array): LoadedArchiveEntry[] {
  const entries: LoadedArchiveEntry[] = [];
  const decoder = new TarHeaderDecoder();
  let offset = 0;
  while (offset + 512 <= bytes.byteLength) {
    if (isZeroBlock(bytes, offset)) break;
    const header = decoder.header(bytes, offset, MAX_DECOMPRESSED_BYTES);
    const dataStart = offset + 512;
    const dataEnd = dataStart + header.size;
    offset = dataEnd + tarPadding(header.size);
    if ('extension' in header) {
      if (dataEnd > bytes.byteLength)
        throw new Error('Invalid tar archive: truncated extended header');
      decoder.extend(header.extension, bytes.subarray(dataStart, dataEnd));
      continue;
    }
    if (header.kind === 'skip') continue;
    if (dataEnd > bytes.byteLength) {
      throw new Error(`Invalid tar archive: truncated data for '${header.name}'`);
    }
    const payload = bytes.slice(dataStart, dataEnd);
    entries.push({
      name: header.name,
      kind: header.kind,
      size: payload.byteLength,
      compressedSize: payload.byteLength,
      mtime: header.mtime,
      mode: header.mode,
      method: ZIP_METHOD_STORE,
      data: payload,
    });
  }
  return entries;
}
/** One PAX record, whose decimal length prefix counts itself. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const bytes = textEncoder.encode(body).byteLength;
  let length = bytes + 1;
  while (String(length).length + bytes !== length) length = String(length).length + bytes;
  return `${length}${body}`;
}

/** Split a long name into a ustar prefix (≤ 155 bytes) and name (≤ 100 bytes). */
function ustarSplit(nameBytes: Uint8Array): [Uint8Array, Uint8Array] | null {
  for (let i = nameBytes.byteLength - 1; i > 0; i--) {
    if (nameBytes[i] !== 47) continue;
    if (nameBytes.byteLength - i - 1 > 100) break;
    if (i <= 155 && i < nameBytes.byteLength - 1)
      return [nameBytes.subarray(0, i), nameBytes.subarray(i + 1)];
  }
  return null;
}

function ustarHeader(
  nameBytes: Uint8Array,
  prefixBytes: Uint8Array | null,
  typeFlag: number,
  size: number,
  mode: number,
  mtime: Date | number | null | undefined,
): Uint8Array {
  const header = new Uint8Array(512);
  header.set(nameBytes.subarray(0, 100), 0);
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(
    header,
    136,
    12,
    mtime ? Math.floor(new Date(mtime).getTime() / 1e3) : Math.floor(Date.now() / 1e3),
  );
  for (let i = 148; i < 156; i++) header[i] = 32;
  header[156] = typeFlag;
  writeAscii(header, 257, 6, 'ustar');
  writeAscii(header, 263, 2, '00');
  if (prefixBytes) header.set(prefixBytes, 345);
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i]!;
  writeOctal(header, 148, 8, checksum);
  return header;
}

/**
 * Encode the header blocks for one tar entry. Names up to 100 bytes fit the
 * ustar name field; longer names use the ustar prefix field when they split at
 * a slash, and otherwise a preceding PAX `path` record.
 */
function tarHeaders(
  entryName: string,
  kind: ArchiveKind,
  size: number,
  mode: number | null | undefined,
  mtime: Date | number | null | undefined,
): Uint8Array[] {
  const name = normalizedArchivePath(entryName);
  const nameBytes = textEncoder.encode(name);
  const typeFlag = kind === 'directory' ? 53 : 48;
  const entryMode = kind === 'directory' ? (mode ?? DEFAULT_DIR_MODE) : (mode ?? DEFAULT_MODE);
  if (nameBytes.byteLength <= 100)
    return [ustarHeader(nameBytes, null, typeFlag, size, entryMode, mtime)];
  const split = ustarSplit(nameBytes);
  if (split) return [ustarHeader(split[1], split[0], typeFlag, size, entryMode, mtime)];
  const pax = textEncoder.encode(paxRecord('path', name));
  const out = [
    ustarHeader(textEncoder.encode('././@PaxHeader'), null, 120, pax.byteLength, 420, mtime),
    pax,
  ];
  const padding = tarPadding(pax.byteLength);
  if (padding > 0) out.push(new Uint8Array(padding));
  out.push(ustarHeader(nameBytes, null, typeFlag, size, entryMode, mtime));
  return out;
}

async function serializeTar(entries: LoadedArchiveEntry[]): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  for (const entry of entries) {
    const bytes =
      entry.kind === 'directory'
        ? new Uint8Array(0)
        : entry.data
          ? entry.data
          : await entry.loader!();
    parts.push(...tarHeaders(entry.name, entry.kind, bytes.byteLength, entry.mode, entry.mtime));
    if (bytes.byteLength > 0) {
      parts.push(bytes);
      const remainder = bytes.byteLength % 512;
      if (remainder !== 0) parts.push(new Uint8Array(512 - remainder));
    }
  }
  parts.push(new Uint8Array(1024));
  return concatBytes(parts);
}
/**
 * Bytes accepted by `readArchiveStream()`: a whole buffer or a sequence of
 * chunks, such as a file or network body.
 *
 * ```ts no_run
 * import { readArchiveStream, type ArchiveStreamSource } from 'fino:archive';
 *
 * const source: ArchiveStreamSource = [new Uint8Array(1024)];
 * for await (const entry of readArchiveStream(source, { format: 'tar' })) console.log(entry.name);
 * ```
 */
export type ArchiveStreamSource =
  | Uint8Array
  | ArrayBuffer
  | Iterable<Uint8Array>
  | AsyncIterable<Uint8Array>;

/**
 * Options for `readArchiveStream()`.
 *
 * ```ts no_run
 * import { readArchiveStream } from 'fino:archive';
 *
 * const source = [new Uint8Array(1024)];
 * readArchiveStream(source, { format: 'tar', maxEntrySize: 1024 * 1024 });
 * ```
 */
export interface ArchiveStreamReadOptions {
  /**
   * Archive container format. Streams carry no file name, so the format is
   * always explicit.
   *
   * ```ts no_run
   * import { readArchiveStream } from 'fino:archive';
   *
   * readArchiveStream(new Uint8Array(1024), { format: 'tar' });
   * ```
   */
  format: ArchiveFormat;
  /**
   * Largest uncompressed file entry accepted, in bytes. Larger entries throw
   * before any of their content is read. Defaults to 512 MiB.
   *
   * ```ts no_run
   * import { readArchiveStream } from 'fino:archive';
   *
   * readArchiveStream(new Uint8Array(22), { format: 'zip', maxEntrySize: 4096 });
   * ```
   */
  maxEntrySize?: number;
  /**
   * Yield entries whose stored path is absolute or climbs out of the archive
   * root with `..`. By default such an entry throws before it is yielded,
   * because a consumer that joins `entry.name` onto a directory would write
   * outside it. Defaults to `false`.
   *
   * ```ts no_run
   * import { readArchiveStream } from 'fino:archive';
   *
   * readArchiveStream(new Uint8Array(1024), { format: 'tar', allowUnsafePaths: true });
   * ```
   */
  allowUnsafePaths?: boolean;
}

/**
 * One entry yielded by `readArchiveStream()`.
 *
 * The body can be read once, and only until the reader advances to the next
 * entry; unread content is skipped when iteration continues. Body chunks may
 * be views into the source chunks, so copy them before retaining them past the
 * next read if the source reuses its buffers.
 *
 * ```ts no_run
 * import { readArchiveStream } from 'fino:archive';
 *
 * import { DiskFileSystem } from 'fino:file';
 *
 * await using file = await new DiskFileSystem().open('bundle.tar');
 * const source = file.reader();
 * for await (const entry of readArchiveStream(source, { format: 'tar' })) {
 *   if (entry.name.endsWith('.json')) console.log(JSON.parse(await entry.text()));
 * }
 * ```
 */
export interface ArchiveStreamEntry {
  /**
   * Normalized slash-separated entry path. Unless `allowUnsafePaths` is set,
   * absolute paths and paths that climb out of the root with `..` are
   * rejected before the entry is yielded.
   *
   * ```ts no_run
   * import { readArchiveStream } from 'fino:archive';
   *
   * for await (const entry of readArchiveStream(new Uint8Array(1024), { format: 'tar' })) {
   *   console.log(entry.name);
   * }
   * ```
   */
  readonly name: string;
  /**
   * Whether the entry is a file or directory.
   *
   * ```ts no_run
   * import { readArchiveStream } from 'fino:archive';
   *
   * for await (const entry of readArchiveStream(new Uint8Array(1024), { format: 'tar' })) {
   *   if (entry.kind === 'directory') continue;
   * }
   * ```
   */
  readonly kind: ArchiveKind;
  /**
   * Uncompressed size in bytes declared by the entry header.
   *
   * ```ts no_run
   * import { readArchiveStream } from 'fino:archive';
   *
   * for await (const entry of readArchiveStream(new Uint8Array(1024), { format: 'tar' })) {
   *   console.log(entry.size);
   * }
   * ```
   */
  readonly size: number;
  /**
   * Modification time from the header, or `null` when absent.
   *
   * ```ts no_run
   * import { readArchiveStream } from 'fino:archive';
   *
   * for await (const entry of readArchiveStream(new Uint8Array(1024), { format: 'tar' })) {
   *   console.log(entry.mtime?.toISOString());
   * }
   * ```
   */
  readonly mtime: Date | null;
  /**
   * POSIX mode bits. Zip local headers do not carry them, so streamed zip
   * entries report `null`.
   *
   * ```ts no_run
   * import { readArchiveStream } from 'fino:archive';
   *
   * for await (const entry of readArchiveStream(new Uint8Array(1024), { format: 'tar' })) {
   *   console.log(entry.mode?.toString(8));
   * }
   * ```
   */
  readonly mode: number | null;
  /**
   * Stream the uncompressed content. Zip CRC-32 and size are verified when the
   * last chunk has been read.
   *
   * ```ts no_run
   * import { readArchiveStream } from 'fino:archive';
   *
   * for await (const entry of readArchiveStream(new Uint8Array(1024), { format: 'tar' })) {
   *   for await (const chunk of entry.body()) console.log(chunk.byteLength);
   * }
   * ```
   */
  body(): AsyncIterable<Uint8Array>;
  /**
   * Read the whole uncompressed content.
   *
   * ```ts no_run
   * import { readArchiveStream } from 'fino:archive';
   *
   * for await (const entry of readArchiveStream(new Uint8Array(1024), { format: 'tar' })) {
   *   console.log((await entry.bytes()).byteLength);
   * }
   * ```
   */
  bytes(): Promise<Uint8Array>;
  /**
   * Read the whole content and decode it as UTF-8.
   *
   * ```ts no_run
   * import { readArchiveStream } from 'fino:archive';
   *
   * for await (const entry of readArchiveStream(new Uint8Array(1024), { format: 'tar' })) {
   *   console.log(await entry.text());
   * }
   * ```
   */
  text(): Promise<string>;
}

/**
 * One entry passed to `writeArchiveStream()`.
 *
 * Content may be a string, bytes, or a chunk sequence. For tar, chunked
 * content with a declared `size` is streamed straight through; without a size
 * that entry is buffered so its header can be written first. Zip entries are
 * buffered one at a time because local headers carry the CRC and sizes.
 *
 * ```ts no_run
 * import { writeArchiveStream, type ArchiveStreamEntryInput } from 'fino:archive';
 *
 * const entry: ArchiveStreamEntryInput = { name: 'hello.txt', data: 'hi' };
 * for await (const chunk of writeArchiveStream([entry], { format: 'tar' })) console.log(chunk);
 * ```
 */
export interface ArchiveStreamEntryInput {
  /**
   * Slash-separated entry path.
   *
   * ```ts no_run
   * import { writeArchiveStream } from 'fino:archive';
   *
   * writeArchiveStream([{ name: 'docs/readme.md', data: '# hi' }], { format: 'zip' });
   * ```
   */
  name: string;
  /**
   * Entry kind. Defaults to `directory` for names ending in `/`, else `file`.
   *
   * ```ts no_run
   * import { writeArchiveStream } from 'fino:archive';
   *
   * writeArchiveStream([{ name: 'assets', kind: 'directory' }], { format: 'tar' });
   * ```
   */
  kind?: ArchiveKind;
  /**
   * File content. Ignored for directories.
   *
   * ```ts no_run
   * import { writeArchiveStream } from 'fino:archive';
   *
   * writeArchiveStream([{ name: 'a.bin', data: new Uint8Array([1, 2]) }], { format: 'tar' });
   * ```
   */
  data?: string | Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
  /**
   * Declared content size for chunked tar content; a mismatch throws.
   *
   * ```ts no_run
   * import { writeArchiveStream } from 'fino:archive';
   *
   * const chunks = [new Uint8Array(3), new Uint8Array(2)];
   * writeArchiveStream([{ name: 'a.bin', data: chunks, size: 5 }], { format: 'tar' });
   * ```
   */
  size?: number;
  /**
   * Modification time. Defaults to the current time.
   *
   * ```ts no_run
   * import { writeArchiveStream } from 'fino:archive';
   *
   * writeArchiveStream([{ name: 'a.txt', data: 'a', mtime: new Date(0) }], { format: 'tar' });
   * ```
   */
  mtime?: Date | number;
  /**
   * POSIX mode bits. Defaults to `0o644` for files and `0o755` for directories.
   *
   * ```ts no_run
   * import { writeArchiveStream } from 'fino:archive';
   *
   * writeArchiveStream([{ name: 'run.sh', data: '#!/bin/sh', mode: 0o755 }], { format: 'tar' });
   * ```
   */
  mode?: number;
}

/**
 * Options for `writeArchiveStream()`.
 *
 * ```ts no_run
 * import { writeArchiveStream } from 'fino:archive';
 *
 * writeArchiveStream([], { format: 'zip', compression: 'store' });
 * ```
 */
export interface ArchiveStreamWriteOptions {
  /**
   * Archive container format.
   *
   * ```ts no_run
   * import { writeArchiveStream } from 'fino:archive';
   *
   * writeArchiveStream([], { format: 'tar.gz' });
   * ```
   */
  format: ArchiveFormat;
  /**
   * Zip file-entry compression. Defaults to `deflate`; tar ignores it.
   *
   * ```ts no_run
   * import { writeArchiveStream } from 'fino:archive';
   *
   * writeArchiveStream([], { format: 'zip', compression: 'store' });
   * ```
   */
  compression?: ZipCompression;
}

const EMPTY_BYTES = new Uint8Array(0);

/** Pull-based reader that serves exact byte counts from a chunk iterator. */
class ChunkStream {
  #iterator: Iterator<Uint8Array> | AsyncIterator<Uint8Array>;
  #chunk: Uint8Array = EMPTY_BYTES;
  #done = false;
  constructor(source: ArchiveStreamSource) {
    if (source instanceof ArrayBuffer) source = new Uint8Array(source);
    if (source instanceof Uint8Array) source = [source];
    this.#iterator =
      Symbol.asyncIterator in source
        ? (source as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
        : (source as Iterable<Uint8Array>)[Symbol.iterator]();
  }
  /** Ensure buffered bytes are available; false at end of input. */
  async #fill(): Promise<boolean> {
    while (this.#chunk.byteLength === 0) {
      if (this.#done) return false;
      const result = await this.#iterator.next();
      if (result.done) {
        this.#done = true;
        return false;
      }
      if (!(result.value instanceof Uint8Array)) {
        throw new TypeError('Archive stream chunks must be Uint8Array values');
      }
      this.#chunk = result.value;
    }
    return true;
  }
  /** Next chunk of at most `max` bytes, or null at end of input. */
  async readSome(max: number): Promise<Uint8Array | null> {
    if (!(await this.#fill())) return null;
    const take = Math.min(max, this.#chunk.byteLength);
    const out = this.#chunk.subarray(0, take);
    this.#chunk = this.#chunk.subarray(take);
    return out;
  }
  /** Exactly `length` bytes; null only when input ended before the first byte. */
  async readExact(length: number, label: string): Promise<Uint8Array | null> {
    const first = await this.readSome(length);
    if (first === null) return length === 0 ? EMPTY_BYTES : null;
    if (first.byteLength === length) return first;
    const out = new Uint8Array(length);
    out.set(first);
    let filled = first.byteLength;
    while (filled < length) {
      const next = await this.readSome(length - filled);
      if (next === null) throw new Error(`Invalid archive stream: truncated ${label}`);
      out.set(next, filled);
      filled += next.byteLength;
    }
    return out;
  }
  async skip(length: number, label: string): Promise<void> {
    let remaining = length;
    while (remaining > 0) {
      const next = await this.readSome(remaining);
      if (next === null) throw new Error(`Invalid archive stream: truncated ${label}`);
      remaining -= next.byteLength;
    }
  }
  async close(): Promise<void> {
    if (!this.#done) {
      this.#done = true;
      await this.#iterator.return?.();
    }
  }
}

/**
 * Tracks one entry body: single use, invalid once the reader advances, and
 * reports how many source bytes are still unread so they can be skipped.
 */
class StreamEntryBody {
  #produce: () => AsyncGenerator<Uint8Array>;
  #used = false;
  #stale = false;
  #active: AsyncGenerator<Uint8Array> | null = null;
  constructor(produce: () => AsyncGenerator<Uint8Array>) {
    this.#produce = produce;
  }
  open(name: string): AsyncIterable<Uint8Array> {
    if (this.#stale) {
      throw new Error(`Archive stream entry '${name}' is no longer readable; the reader moved on`);
    }
    if (this.#used) throw new Error(`Archive stream entry '${name}' body was already read`);
    this.#used = true;
    const source = this.#produce();
    this.#active = source;
    const body = this;
    return {
      async *[Symbol.asyncIterator]() {
        try {
          for (;;) {
            if (body.#stale) {
              throw new Error(
                `Archive stream entry '${name}' is no longer readable; the reader moved on`,
              );
            }
            const result = await source.next();
            if (result.done) return;
            yield result.value;
          }
        } finally {
          await source.return(undefined);
        }
      },
    };
  }
  async retire(): Promise<void> {
    this.#stale = true;
    await this.#active?.return(undefined);
  }
}

function streamEntry(
  header: {
    name: string;
    kind: ArchiveKind;
    size: number;
    mtime: Date | null;
    mode: number | null;
  },
  body: StreamEntryBody,
): ArchiveStreamEntry {
  const entry: ArchiveStreamEntry = {
    name: header.name,
    kind: header.kind,
    size: header.size,
    mtime: header.mtime,
    mode: header.mode,
    body: () => body.open(header.name),
    async bytes() {
      const parts: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of entry.body()) {
        parts.push(chunk.slice());
        total += chunk.byteLength;
      }
      return concatBytes(parts, total);
    },
    async text() {
      return decodeUtf8(await entry.bytes());
    },
  };
  return entry;
}

function checkEntrySize(name: string, size: number, limit: number): void {
  if (size > limit) {
    throw new Error(`Archive entry '${name}' is ${size} bytes, exceeding the ${limit}-byte limit`);
  }
}

/**
 * Read archive entries one at a time from a byte stream without buffering the
 * whole archive.
 *
 * Tar and tar.gz entries are read in order from their headers, including GNU
 * long names and PAX `path`, `size`, and `mtime` records; link and device
 * entries are skipped and sparse entries rejected, exactly as in
 * `Archive.open()`. Zip is read forward through local file headers, stopping
 * at the central directory, so entries written with data descriptors (whose
 * sizes come only after the data) are rejected here; `Archive.open()` reads
 * them from the central directory. ZIP64 and encrypted entries are rejected by
 * both. Entry paths that are absolute or escape with `..` throw unless
 * `allowUnsafePaths` is set. Each body is single use and must be consumed
 * before iteration continues; unread bodies are skipped. Breaking out of the
 * loop closes the source iterator.
 *
 * ```ts no_run
 * import { readArchiveStream } from 'fino:archive';
 * import { DiskFileSystem } from 'fino:file';
 *
 * await using file = await new DiskFileSystem().open('logs.tar.gz');
 * for await (const entry of readArchiveStream(file.reader(), { format: 'tar.gz' })) {
 *   if (entry.kind === 'file') console.log(entry.name, (await entry.bytes()).byteLength);
 * }
 * ```
 */
export async function* readArchiveStream(
  source: ArchiveStreamSource,
  options: ArchiveStreamReadOptions,
): AsyncGenerator<ArchiveStreamEntry, void, undefined> {
  const format = options?.format;
  if (format !== 'zip' && format !== 'tar' && format !== 'tar.gz') {
    throw new TypeError(`Unsupported archive format: ${String(format)}`);
  }
  const limit = options.maxEntrySize ?? MAX_DECOMPRESSED_BYTES;
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new RangeError('maxEntrySize must be a non-negative safe integer');
  }
  const input =
    format === 'tar.gz' ? gunzipChunks(new ChunkStream(source)) : new ChunkStream(source);
  const stream = input instanceof ChunkStream ? input : new ChunkStream(input);
  const allowUnsafe = options.allowUnsafePaths === true;
  try {
    if (format === 'zip') yield* readZipStream(stream, limit, allowUnsafe);
    else yield* readTarStream(stream, limit, allowUnsafe);
  } finally {
    await stream.close();
  }
}

async function* gunzipChunks(stream: ChunkStream): AsyncGenerator<Uint8Array> {
  using decompressor = new Decompressor({ format: 'gzip' });
  try {
    for (;;) {
      const chunk = await stream.readSome(64 * 1024);
      if (chunk === null) break;
      yield* decompressor.write(chunk);
    }
    yield* decompressor.finish();
  } finally {
    await stream.close();
  }
}

function checkStreamPath(rawName: string, allowUnsafe: boolean): void {
  if (!allowUnsafe && isUnsafeExtractPath(rawName)) {
    throw new Error(`Unsafe archive entry path '${rawName}'`);
  }
}

async function* readTarStream(
  stream: ChunkStream,
  limit: number,
  allowUnsafe: boolean,
): AsyncGenerator<ArchiveStreamEntry> {
  const decoder = new TarHeaderDecoder();
  for (;;) {
    const block = await stream.readExact(512, 'tar header');
    if (block === null || isZeroBlock(block, 0)) return;
    const header = decoder.header(block, 0, limit);
    const padding = tarPadding(header.size);
    if ('extension' in header) {
      const data = await stream.readExact(header.size, 'tar extended header');
      await stream.skip(padding, 'tar extended header');
      decoder.extend(header.extension, data ?? EMPTY_BYTES);
      continue;
    }
    if (header.kind !== 'skip') checkStreamPath(header.rawName, allowUnsafe);
    if (header.kind === 'skip' || header.kind === 'directory') {
      await stream.skip(header.size + padding, `tar data for '${header.name}'`);
      if (header.kind === 'skip') continue;
      yield streamEntry(
        { ...header, kind: 'directory', size: 0 },
        new StreamEntryBody(async function* () {}),
      );
      continue;
    }
    let remaining = header.size;
    const label = `tar data for '${header.name}'`;
    const body = new StreamEntryBody(async function* () {
      while (remaining > 0) {
        const chunk = await stream.readSome(remaining);
        if (chunk === null) throw new Error(`Invalid archive stream: truncated ${label}`);
        remaining -= chunk.byteLength;
        yield chunk;
      }
    });
    yield streamEntry({ ...header, kind: 'file' }, body);
    await body.retire();
    await stream.skip(remaining + padding, label);
  }
}

async function* readZipStream(
  stream: ChunkStream,
  limit: number,
  allowUnsafe: boolean,
): AsyncGenerator<ArchiveStreamEntry> {
  for (;;) {
    const fixed = await stream.readExact(30, 'zip local header');
    if (fixed === null) throw new Error('Invalid zip archive: central directory not found');
    const view = new DataView(fixed.buffer, fixed.byteOffset, fixed.byteLength);
    const signature = view.getUint32(0, true);
    if (signature === ZIP_CENTRAL_FILE_HEADER || signature === ZIP_END_OF_CENTRAL_DIR) return;
    if (signature !== ZIP_LOCAL_FILE_HEADER) {
      throw new Error('Invalid zip archive: local file header missing');
    }
    const flags = view.getUint16(6, true);
    const method = view.getUint16(8, true);
    const dosTime = view.getUint16(10, true);
    const dosDate = view.getUint16(12, true);
    const crc = view.getUint32(14, true);
    const compressedSize = view.getUint32(18, true);
    const size = view.getUint32(22, true);
    const nameLength = view.getUint16(26, true);
    const extraLength = view.getUint16(28, true);
    if ((flags & 8) !== 0) {
      throw new Error('Unsupported zip archive: data descriptor entries are not supported');
    }
    if (compressedSize === 4294967295 || size === 4294967295) {
      throw new Error('Unsupported zip archive: ZIP64 entries are not supported');
    }
    const rawName = decodeUtf8(
      (await stream.readExact(nameLength, 'zip entry name')) ?? EMPTY_BYTES,
    );
    await stream.skip(extraLength, 'zip extra field');
    if ((flags & ZIP_FLAG_ENCRYPTED) !== 0) {
      throw new Error(`Unsupported zip archive: encrypted entry '${rawName}'`);
    }
    checkStreamPath(rawName, allowUnsafe);
    const kind: ArchiveKind = rawName.endsWith('/') ? 'directory' : 'file';
    const name = normalizedArchivePath(rawName);
    if (kind === 'file') checkEntrySize(name, size, limit);
    if (method !== ZIP_METHOD_STORE && method !== ZIP_METHOD_DEFLATE) {
      throw new Error(`Unsupported zip compression method ${method}`);
    }
    if (method === ZIP_METHOD_STORE && compressedSize !== size) {
      throw new Error(`Invalid zip archive: size mismatch for '${name}'`);
    }
    let remaining = compressedSize;
    const label = `zip data for '${name}'`;
    const body = new StreamEntryBody(async function* () {
      using inflater =
        method === ZIP_METHOD_DEFLATE
          ? new Decompressor({
              format: 'deflate-raw',
              maxOutputBytes: size,
              expectedOutputBytes: size,
            })
          : null;
      let checksum = 0;
      try {
        while (remaining > 0) {
          const chunk = await stream.readSome(remaining);
          if (chunk === null) throw new Error(`Invalid archive stream: truncated ${label}`);
          remaining -= chunk.byteLength;
          const output = inflater ? inflater.write(chunk) : [chunk];
          for (const part of output) {
            checksum = crc32(part, checksum);
            yield part;
          }
        }
        if (inflater) {
          for (const part of inflater.finish()) {
            checksum = crc32(part, checksum);
            yield part;
          }
        }
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        throw new Error(`Invalid zip archive: size mismatch for '${name}'`);
      }
      if (checksum !== crc) throw new Error(`Invalid zip archive: CRC mismatch for '${name}'`);
    });
    yield streamEntry(
      {
        name,
        kind,
        size: kind === 'directory' ? 0 : size,
        mtime: dosToDate(dosDate, dosTime),
        mode: null,
      },
      body,
    );
    await body.retire();
    await stream.skip(remaining, label);
  }
}

/** Normalized metadata and content source for one entry being written. */
interface StreamWriteEntry {
  name: string;
  kind: ArchiveKind;
  mode: number;
  mtime: Date | number | null;
  size: number | null;
  data: Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>;
}

function normalizeWriteEntry(input: ArchiveStreamEntryInput): StreamWriteEntry {
  if (!input || typeof input.name !== 'string') {
    throw new TypeError('Archive stream entries need a string name');
  }
  const kind: ArchiveKind = input.kind ?? (input.name.endsWith('/') ? 'directory' : 'file');
  const name = writableEntryName(input.name);
  if (name === '') throw new TypeError(`Invalid archive entry name: '${input.name}'`);
  const raw = kind === 'directory' ? EMPTY_BYTES : (input.data ?? EMPTY_BYTES);
  const data = typeof raw === 'string' ? textEncoder.encode(raw) : raw;
  const size = data instanceof Uint8Array ? data.byteLength : (input.size ?? null);
  if (size !== null && (!Number.isSafeInteger(size) || size < 0)) {
    throw new RangeError(`Archive entry '${name}' size must be a non-negative safe integer`);
  }
  return {
    name,
    kind,
    mode: input.mode ?? (kind === 'directory' ? DEFAULT_DIR_MODE : DEFAULT_MODE),
    mtime: input.mtime ?? null,
    size,
    data,
  };
}

async function* entryChunks(
  data: Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  if (data instanceof Uint8Array) {
    if (data.byteLength > 0) yield data;
    return;
  }
  for await (const chunk of data) {
    if (!(chunk instanceof Uint8Array)) {
      throw new TypeError('Archive entry chunks must be Uint8Array values');
    }
    if (chunk.byteLength > 0) yield chunk;
  }
}

async function collectChunks(data: StreamWriteEntry['data']): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of entryChunks(data)) {
    parts.push(chunk);
    total += chunk.byteLength;
  }
  return concatBytes(parts, total);
}

/**
 * Write an archive as a stream of byte chunks.
 *
 * Entries are consumed in order and may come from an async source. Tar streams
 * chunked content with a declared `size` without buffering it, and tar.gz
 * compresses as it goes. Zip buffers one compressed entry at a time (its local
 * header needs the CRC and sizes), then emits the central directory last.
 * Zip output is limited to 65535 entries and 4 GiB, since ZIP64 is not
 * written. The output reads back with `readArchiveStream()` and
 * `Archive.open()`.
 *
 * ```ts no_run
 * import { writeArchiveStream } from 'fino:archive';
 * import { DiskFileSystem } from 'fino:file';
 *
 * const chunks = writeArchiveStream(
 *   [
 *     { name: 'README.md', data: '# Release\n' },
 *     { name: 'dist', kind: 'directory' },
 *   ],
 *   { format: 'tar.gz' },
 * );
 * await using file = await new DiskFileSystem().open('release.tar.gz', 'w');
 * const writer = file.writer();
 * for await (const chunk of chunks) await writer.write(chunk);
 * await writer.flush();
 * ```
 */
export async function* writeArchiveStream(
  entries: Iterable<ArchiveStreamEntryInput> | AsyncIterable<ArchiveStreamEntryInput>,
  options: ArchiveStreamWriteOptions,
): AsyncGenerator<Uint8Array, void, undefined> {
  const format = options?.format;
  if (format === 'zip') {
    yield* writeZipStream(
      entries,
      options.compression === 'store' ? ZIP_METHOD_STORE : ZIP_METHOD_DEFLATE,
    );
    return;
  }
  if (format === 'tar') {
    yield* writeTarStream(entries);
    return;
  }
  if (format !== 'tar.gz') throw new TypeError(`Unsupported archive format: ${String(format)}`);
  using compressor = new Compressor({ format: 'gzip' });
  for await (const chunk of writeTarStream(entries)) yield* compressor.write(chunk);
  yield* compressor.finish();
}

async function* writeTarStream(
  entries: Iterable<ArchiveStreamEntryInput> | AsyncIterable<ArchiveStreamEntryInput>,
): AsyncGenerator<Uint8Array> {
  for await (const input of entries) {
    const entry = normalizeWriteEntry(input);
    let data = entry.data;
    let size = entry.size;
    if (size === null) {
      const bytes = await collectChunks(data);
      data = bytes;
      size = bytes.byteLength;
    }
    yield* tarHeaders(entry.name, entry.kind, size, entry.mode, entry.mtime);
    let written = 0;
    for await (const chunk of entryChunks(data)) {
      written += chunk.byteLength;
      if (written > size) break;
      yield chunk;
    }
    if (written !== size) {
      throw new Error(
        `Archive entry '${entry.name}' declared ${size} bytes but its content ${written > size ? 'exceeded that' : `had ${written}`}`,
      );
    }
    const padding = tarPadding(size);
    if (padding > 0) yield new Uint8Array(padding);
  }
  yield new Uint8Array(1024);
}

async function* writeZipStream(
  entries: Iterable<ArchiveStreamEntryInput> | AsyncIterable<ArchiveStreamEntryInput>,
  fileMethod: number,
): AsyncGenerator<Uint8Array> {
  const central: Uint8Array[] = [];
  let offset = 0;
  let count = 0;
  for await (const input of entries) {
    const entry = normalizeWriteEntry(input);
    if (++count > 65535)
      throw new Error('Zip archive exceeds 65535 entries; ZIP64 is not supported');
    const method = entry.kind === 'directory' ? ZIP_METHOD_STORE : fileMethod;
    const compressed: Uint8Array[] = [];
    let checksum = 0;
    let size = 0;
    let compressedSize = 0;
    {
      using deflater =
        method === ZIP_METHOD_DEFLATE ? new Compressor({ format: 'deflate-raw' }) : null;
      const keep = (parts: Uint8Array[]): void => {
        for (const part of parts) {
          compressed.push(part);
          compressedSize += part.byteLength;
        }
      };
      for await (const chunk of entryChunks(entry.data)) {
        checksum = crc32(chunk, checksum);
        size += chunk.byteLength;
        keep(deflater ? deflater.write(chunk) : [chunk.slice()]);
      }
      if (deflater) keep(deflater.finish());
    }
    if (entry.size !== null && entry.size !== size) {
      throw new Error(`Archive entry '${entry.name}' declared ${entry.size} bytes but had ${size}`);
    }
    const record: ZipRecord = {
      nameBytes: zipEntryName(entry.name, entry.kind),
      method,
      ...dateToDos(entry.mtime),
      crc: checksum,
      compressedSize,
      size,
    };
    if (size > 4294967294 || compressedSize > 4294967294 || offset > 4294967294) {
      throw new Error('Zip archive exceeds 4 GiB; ZIP64 is not supported');
    }
    const local = zipLocalHeader(record);
    central.push(zipCentralHeader(record, entry.mode, offset));
    yield local;
    yield* compressed;
    offset += local.byteLength + compressedSize;
  }
  const directory = concatBytes(central);
  if (offset + directory.byteLength > 4294967294) {
    throw new Error('Zip archive exceeds 4 GiB; ZIP64 is not supported');
  }
  yield directory;
  yield zipEndRecord(count, directory.byteLength, offset);
}

/**
 * Open an existing archive from disk.
 *
 * Convenience wrapper for `Archive.open()`. Pass `{ readOnly: true }` to reject
 * writes. Throws on read, format, or parse failures.
 *
 * ```ts no_run
 * import { openArchive } from 'fino:archive';
 *
 * const archive = await openArchive('bundle.zip', { readOnly: true });
 * console.log(await archive.entries());
 * await archive.close();
 * ```
 */
export async function openArchive(
  path: string,
  options: ArchiveOpenOptions = {},
): Promise<Archive> {
  return Archive.open(path, options);
}
/**
 * Create a new archive handle for `path`.
 *
 * Convenience wrapper for `Archive.create()`. The archive is not written until
 * `save()` or writable `close()`.
 *
 * ```ts no_run
 * import { createArchive } from 'fino:archive';
 *
 * const archive = await createArchive('bundle.tar');
 * await archive.write('README.md', 'hello');
 * await archive.close();
 * ```
 */
export async function createArchive(
  path: string,
  options: ArchiveOpenOptions = {},
): Promise<Archive> {
  return Archive.create(path, options);
}
/**
 * Open an archive, return its entry list, and close it.
 *
 * The archive is opened read-only regardless of `options.readOnly`. Throws on
 * read, parse, or listing failures.
 *
 * ```ts no_run
 * import { listArchive } from 'fino:archive';
 *
 * const entries = await listArchive('bundle.zip');
 * console.log(entries.map((entry) => entry.name));
 * ```
 */
export async function listArchive(
  path: string,
  options: ArchiveOpenOptions = {},
): Promise<ArchiveEntryInfo[]> {
  const archive = await openArchive(path, {
    ...options,
    readOnly: true,
  });
  try {
    return await archive.entries();
  } finally {
    await archive.close();
  }
}
/**
 * Open an archive, extract it to a destination directory, and close it.
 *
 * The archive is opened read-only regardless of `options.readOnly`. Extraction
 * uses the same safety checks as `Archive#extract()`: absolute paths and parent
 * escapes are rejected, and pre-existing symlinks at output paths are removed.
 * `ArchiveExtractOptions.maxEntries` and `maxTotalBytes` are forwarded as
 * extraction limits; exceeding either throws.
 *
 * ```ts no_run
 * import { extractArchive } from 'fino:archive';
 *
 * const result = await extractArchive('bundle.zip', 'unpacked');
 * console.log(result.entries);
 * ```
 */
export async function extractArchive(
  path: string,
  destination: string,
  options: ArchiveExtractOptions = {},
): Promise<ExtractResult> {
  const archive = await openArchive(path, {
    ...options,
    readOnly: true,
  });
  try {
    return await archive.extract(destination, options);
  } finally {
    await archive.close();
  }
}
