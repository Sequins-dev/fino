/**
 * internal:model/files — a model's files, from a local directory or a hub
 * repository, fetched only when needed.
 *
 * A {@link ModelFiles} lists a model's repository-relative file names up
 * front and turns any one of them into a local path on demand. For a
 * directory that is a join; for a hub repository it is a download into the
 * content-addressed `fino:model/hub` cache, verified against its digest
 * before the path is returned. The repository's revision is resolved to a
 * commit once, when the files are opened, and every download names that
 * commit, so all of a model's files come from the same commit even if the
 * branch moves while it loads. Code that decides which files a model needs
 * works against this interface and never fetches what it does not read.
 *
 * @internal
 */
import { DiskFileSystem, type DirEntry, type FileSystem } from 'fino:file';
import { join } from 'fino:file/path';
import type { HubClient, RepoRef, FetchOptions } from 'fino:model/hub';
import { StrictJsonError, parseStrictJson, type JsonLimits } from 'internal:value/json';
import { SharedFlights } from 'internal:shared-flight';
import { ModelFileError } from 'internal:llm/errors';

/** The most files a model may have; far beyond any published repository. */
export const MAX_FILES = 100_000;

/** The largest JSON metadata file read. */
export const MAX_JSON_BYTES = 32 * 1024 * 1024;

/** How deep a local directory is listed: the root and one level of subdirectories. */
const LIST_DEPTH = 2;

const JSON_LIMITS: JsonLimits = Object.freeze({
  maxDepth: 64,
  maxContainers: 1 << 20,
  maxMembers: 1 << 20,
  maxArrayLength: 1 << 20,
});

/** Options for fetching a file. */
export interface ModelFileOptions {
  signal?: AbortSignal | undefined;
}

/** A model's files, listed up front and made local on demand. */
export interface ModelFiles {
  /** A path or `repo@commit`, for messages. */
  readonly label: string;
  /** Every file's repository-relative name, `/`-separated, sorted. */
  readonly names: readonly string[];
  /** The file system the paths from {@link ModelFiles.path} are on. */
  readonly fs: FileSystem | DiskFileSystem;
  /** Whether the model has a file called `name`. */
  has(name: string): boolean;
  /** A local path holding `name`'s bytes, fetching them first if needed. */
  path(name: string, options?: ModelFileOptions): Promise<string>;
  /** Read `name` as UTF-8 text, refusing files over `maxBytes`. */
  readText(name: string, options?: ModelFileOptions & { maxBytes?: number }): Promise<string>;
  /** Read `name` as JSON, refusing duplicate members and documents past the size limits. */
  readJson(name: string, options?: ModelFileOptions): Promise<unknown>;
  /** Read `name` as a JSON object, as {@link ModelFiles.readJson} does. */
  readJsonObject(
    name: string,
    options?: ModelFileOptions,
  ): Promise<Readonly<Record<string, unknown>>>;
}

function sortedNames(names: Iterable<string>, label: string): readonly string[] {
  const sorted = [...new Set(names)].sort();
  if (sorted.length > MAX_FILES) {
    throw new ModelFileError('limit', '', `${label} has more than ${MAX_FILES} files`);
  }
  return Object.freeze(sorted);
}

function missing(label: string, name: string): ModelFileError {
  return new ModelFileError('missing', name, `${label} has no ${name}`);
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function createModelFiles(
  label: string,
  names: readonly string[],
  fs: FileSystem | DiskFileSystem,
  resolvePath: (name: string, options?: ModelFileOptions) => Promise<string>,
): ModelFiles {
  const present = new Set(names);
  const files: ModelFiles = {
    label,
    names,
    fs,
    has: (name) => present.has(name),
    path: (name, options) => {
      if (!present.has(name)) return Promise.reject(missing(label, name));
      return resolvePath(name, options);
    },
    async readText(name, options = {}) {
      const maxBytes = options.maxBytes ?? MAX_JSON_BYTES;
      const filePath = await files.path(name, options);
      const handle = await fs.open(filePath, 'r');
      try {
        const size = (await handle.stat()).size;
        if (size > maxBytes) {
          throw new ModelFileError(
            'limit',
            name,
            `${label}: ${name} is ${size} bytes, more than the ${maxBytes} allowed`,
          );
        }
        const bytes = await handle.pread(0, size);
        try {
          return utf8.decode(bytes);
        } catch (cause) {
          throw new ModelFileError('syntax', name, `${label}: ${name} is not valid UTF-8`, {
            cause,
          });
        }
      } finally {
        await handle.close();
      }
    },
    async readJson(name, options = {}) {
      const text = await files.readText(name, options);
      try {
        return parseStrictJson(text, JSON_LIMITS);
      } catch (cause) {
        const { reason, message } = cause as StrictJsonError;
        const code = reason === 'syntax' || reason === 'duplicate' ? 'syntax' : 'limit';
        throw new ModelFileError(code, name, `${label}: ${name} is not valid JSON: ${message}`, {
          cause,
        });
      }
    },
    async readJsonObject(name, options = {}) {
      const parsed = await files.readJson(name, options);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new ModelFileError('structure', name, `${label}: ${name} is not a JSON object`);
      }
      return parsed as Record<string, unknown>;
    },
  };
  return files;
}

/** Options for {@link localModelFiles}. */
export interface LocalModelFilesOptions {
  /** The file system to read from. Defaults to a `DiskFileSystem`. */
  fs?: FileSystem | DiskFileSystem | undefined;
}

async function listLocal(
  fs: FileSystem | DiskFileSystem,
  dir: string,
  prefix: string,
  depth: number,
  out: string[],
): Promise<void> {
  const entry = (await fs.dir(dir)) as DirEntry;
  for (const child of await entry.entries()) {
    if (child.name.startsWith('.')) continue;
    const name = prefix + child.name;
    if (child.isDirectory()) {
      if (depth > 1) await listLocal(fs, String(join(dir, child.name)), `${name}/`, depth - 1, out);
    } else {
      out.push(name);
      if (out.length > MAX_FILES) return;
    }
  }
}

/**
 * The files of the model in directory `dir`: its regular files and those one
 * subdirectory down (where sentence-transformers keeps its pooling
 * configuration). Hidden files and directories are skipped.
 */
export async function localModelFiles(
  dir: string,
  options: LocalModelFilesOptions = {},
): Promise<ModelFiles> {
  const fs = options.fs ?? new DiskFileSystem();
  const listed: string[] = [];
  await listLocal(fs, dir, '', LIST_DEPTH, listed);
  const names = sortedNames(listed, dir);
  return createModelFiles(dir, names, fs, async (name) => String(join(dir, name)));
}

/** The part of a `HubClient` that {@link hubModelFiles} uses. */
export type ModelHub = Pick<HubClient, 'resolveRevision' | 'listFiles' | 'download'>;

/** Options for {@link hubModelFiles}. */
export interface HubModelFilesOptions extends Omit<FetchOptions, 'signal'> {
  signal?: AbortSignal | undefined;
  /** The file system the hub's cache is on. Defaults to the disk, where `HubClient` keeps it. */
  fs?: FileSystem | DiskFileSystem | undefined;
}

/**
 * The files of a hub repository revision. The revision is resolved to a
 * commit now; nothing is downloaded until a path is asked for, and each file
 * is downloaded at most once by this object.
 *
 * Concurrent requests for one file share its download. Each request's signal
 * (or `options.signal`) ends only that request's wait; the download is
 * aborted once every request still waiting has aborted. A failed or aborted
 * download is forgotten, so a later request starts it again.
 */
export async function hubModelFiles(
  hub: ModelHub,
  ref: RepoRef,
  options: HubModelFilesOptions = {},
): Promise<ModelFiles> {
  const fetchOptions = (signal: AbortSignal | undefined): FetchOptions => {
    const out: FetchOptions = {};
    if (options.update !== undefined) out.update = options.update;
    if (options.onProgress !== undefined) out.onProgress = options.onProgress;
    if (signal !== undefined) out.signal = signal;
    return out;
  };
  const commit = await hub.resolveRevision(ref, fetchOptions(options.signal));
  const pinned: RepoRef = { repo: ref.repo, revision: commit };
  if (ref.type !== undefined) pinned.type = ref.type;
  const label = `${ref.repo}@${commit}`;
  const listing = await hub.listFiles(pinned, fetchOptions(options.signal));
  const names = sortedNames(
    listing.map((info) => info.name),
    label,
  );
  const downloads = new SharedFlights<string>({ cache: true });
  return createModelFiles(label, names, options.fs ?? new DiskFileSystem(), (name, call = {}) =>
    downloads.run(
      name,
      async (signal) => {
        const file = await hub.download(pinned, name, fetchOptions(signal));
        return file.path;
      },
      call.signal ?? options.signal,
    ),
  );
}

/** Read `name` as UTF-8 text, refusing files over `maxBytes`. */
export function readText(
  files: ModelFiles,
  name: string,
  options: ModelFileOptions & { maxBytes?: number } = {},
): Promise<string> {
  return files.readText(name, options);
}

/** Read `name` as JSON, refusing duplicate members and documents past the size limits. */
export function readJson(
  files: ModelFiles,
  name: string,
  options: ModelFileOptions = {},
): Promise<unknown> {
  return files.readJson(name, options);
}

/** Read `name` as a JSON object, as {@link readJson} does. */
export function readJsonObject(
  files: ModelFiles,
  name: string,
  options: ModelFileOptions = {},
): Promise<Readonly<Record<string, unknown>>> {
  return files.readJsonObject(name, options);
}
