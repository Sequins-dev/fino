/**
 * internal:tensor/checkpoint — random-access reads of safetensors files and
 * sharded checkpoints.
 *
 * `loadSafetensors` reads a whole file into tensors in one pass. A model too
 * large to hold twice, or one whose tensors go to different places (some
 * quantized, some kept, some unused), instead needs each tensor read on its
 * own, straight into its destination. This module opens a file, validates its
 * header exactly as `internal:tensor/safetensors` does, and then reads any
 * tensor's bytes with positioned reads.
 *
 * A checkpoint is one file or several shards joined by a Hugging Face
 * `model.safetensors.index.json`. The index is hostile input too:
 *
 * - its `weight_map` must name each tensor once, in a shard that is a plain
 *   file name beside the index (no directories, no `..`, no hidden files);
 * - every shard's header must describe exactly the tensors the index maps to
 *   it, so a tensor can neither be missing nor appear in a shard the index
 *   did not send it to; and
 * - no tensor name may appear in two shards.
 *
 * Every shard's header is read and checked when the checkpoint opens, before
 * any tensor is read, so a broken checkpoint fails at open rather than part
 * way through a load.
 *
 * @internal
 */
import { DiskFileSystem, type FileSystem } from 'fino:file';
import type { FileHandle } from 'internal:file/provider';
import { basename, dirname, join } from 'fino:file/path';
import { fromBytes } from 'internal:tensor/create';
import type { DeviceSpec } from 'internal:tensor/registry';
import type { DType } from 'internal:tensor/dtype';
import type { Tensor } from 'internal:tensor/tensor';
import {
  PREFIX_BYTES,
  SafetensorsError,
  checkFileSize,
  checkValues,
  headerLength,
  parseHeader,
  type SafetensorsEntry,
  type SafetensorsLimits,
} from 'internal:tensor/safetensors';
import { StrictJsonError, parseStrictJson, type JsonLimits } from 'internal:value/json';

/** The file name of a sharded checkpoint's index, as Hugging Face writes it. */
export const INDEX_FILE = 'model.safetensors.index.json';

/** The file name of an unsharded checkpoint, as Hugging Face writes it. */
export const SINGLE_FILE = 'model.safetensors';

/** The largest index file read: far above any published model's. */
export const MAX_INDEX_BYTES = 64 * 1024 * 1024;

/** The most shards an index may name. */
export const MAX_SHARDS = 4096;

/** Reads larger than this are split, so no single read allocates more. */
const READ_CHUNK = 64 * 1024 * 1024;

const INDEX_LIMITS: JsonLimits = Object.freeze({
  maxDepth: 3,
  maxContainers: 1 << 20,
  maxArrayLength: 1 << 16,
  maxMembers: 1 << 21,
});

/** The part of a file handle this module uses, which every file system's handle has. */
type ReadHandle = Pick<FileHandle, 'stat' | 'pread' | 'close'>;

/** Options for {@link openSafetensors} and {@link openSafetensorsCheckpoint}. */
export interface OpenSafetensorsOptions extends SafetensorsLimits {
  /** The file system to read from. Defaults to a `DiskFileSystem`. */
  fs?: FileSystem | DiskFileSystem | undefined;
  /**
   * Where a sharded checkpoint's shard lives, given the name the index uses
   * for it. Defaults to the file of that name beside the index. A model
   * cache that stores files by digest, rather than in one directory per
   * repository, resolves (and may fetch) shards here.
   */
  locateShard?: ((shard: string) => string | Promise<string>) | undefined;
  /**
   * What `path` is: a single `'file'`, an `'index'` of shards, or
   * `'auto'` (the default) to decide from the path, a directory being
   * looked inside and a name ending in `.index.json` being an index. A
   * caller that stores files under names without their extension, such as
   * a content-addressed cache, says which it has.
   */
  kind?: 'file' | 'index' | 'auto' | undefined;
}

/** Options for reading one tensor into a tensor object. */
export interface LoadTensorOptions {
  /** The device to create the tensor on, as for creation functions. Defaults to `'auto'`. */
  device?: DeviceSpec | undefined;
}

/** One tensor a safetensors file or checkpoint holds. */
export interface SafetensorsTensorInfo {
  readonly name: string;
  readonly dtype: DType;
  readonly shape: readonly number[];
  /** The tensor's size in bytes. */
  readonly byteLength: number;
  /** The file holding it: its base name within a checkpoint, else its path. */
  readonly file: string;
}

/**
 * An open safetensors file: its validated header, and positioned reads of its
 * tensors. Close it with `close()` or `await using`.
 */
export class SafetensorsFile implements AsyncDisposable {
  /** The path it was opened from. */
  readonly path: string;
  /** The header's `__metadata__` strings; empty when it has none. */
  readonly metadata: Readonly<Record<string, string>>;
  /** Every tensor, in the order their bytes appear. */
  readonly tensors: readonly SafetensorsTensorInfo[];
  /** The file's size in bytes. */
  readonly size: number;
  readonly #handle: ReadHandle;
  readonly #dataStart: number;
  readonly #entries: ReadonlyMap<string, SafetensorsEntry>;
  readonly #infos: ReadonlyMap<string, SafetensorsTensorInfo>;
  #closed = false;

  /** @internal Use {@link openSafetensors}. */
  constructor(
    path: string,
    handle: ReadHandle,
    size: number,
    dataStart: number,
    entries: readonly SafetensorsEntry[],
    metadata: Readonly<Record<string, string>>,
    fileLabel: string,
  ) {
    this.path = path;
    this.size = size;
    this.metadata = metadata;
    this.#handle = handle;
    this.#dataStart = dataStart;
    this.#entries = new Map(entries.map((entry) => [entry.name, entry]));
    this.tensors = Object.freeze(
      entries.map((entry) =>
        Object.freeze({
          name: entry.name,
          dtype: entry.dtype,
          shape: entry.shape,
          byteLength: entry.end - entry.begin,
          file: fileLabel,
        }),
      ),
    );
    this.#infos = new Map(this.tensors.map((info) => [info.name, info]));
  }

  /** Whether `close()` has been called. */
  get closed(): boolean {
    return this.#closed;
  }

  /** The tensor called `name`, or `undefined`. */
  tensor(name: string): SafetensorsTensorInfo | undefined {
    return this.#infos.get(name);
  }

  #entry(name: string): SafetensorsEntry {
    const entry = this.#entries.get(name);
    if (entry === undefined) {
      throw new RangeError(`no tensor ${JSON.stringify(name)} in ${this.path}`);
    }
    return entry;
  }

  /**
   * Read the bytes of the tensor called `name`, little-endian and row-major as
   * stored. When `into` is given the bytes are written to its start and it is
   * returned; it must be at least the tensor's `byteLength`. A `bool` tensor's
   * bytes are checked to be 0 or 1. Throws a `RangeError` for an unknown name
   * or a short buffer, and a `SafetensorsError` if the file has shrunk since
   * it was opened.
   */
  async readTensor(name: string, into?: Uint8Array): Promise<Uint8Array> {
    this.#assertOpen();
    const entry = this.#entry(name);
    const byteLength = entry.end - entry.begin;
    const out = into ?? new Uint8Array(byteLength);
    if (out.byteLength < byteLength) {
      throw new RangeError(
        `tensor ${JSON.stringify(name)} needs ${byteLength} bytes; the buffer has ${out.byteLength}`,
      );
    }
    const start = this.#dataStart + entry.begin;
    for (let done = 0; done < byteLength; ) {
      const length = Math.min(READ_CHUNK, byteLength - done);
      const chunk = await this.#handle.pread(start + done, length);
      this.#assertOpen();
      if (chunk.byteLength !== length) {
        throw new SafetensorsError(
          'truncated',
          `${this.path} ended while reading tensor ${JSON.stringify(name)}`,
        );
      }
      out.set(chunk, done);
      done += length;
    }
    checkValues(entry, out.subarray(0, byteLength));
    return out;
  }

  /** Read the tensor called `name` into a new tensor of its stored dtype and shape. */
  async loadTensor(name: string, options: LoadTensorOptions = {}): Promise<Tensor> {
    const entry = this.#entry(name);
    const bytes = await this.readTensor(name);
    return fromBytes(bytes, entry.shape, entry.dtype, { device: options.device });
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error(`${this.path} is closed`);
  }

  /** Close the file. Idempotent. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#handle.close();
  }

  /** Same as {@link SafetensorsFile.close}, for `await using`. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

/** Exactly `length` bytes at `position`, or a refusal naming `what`. */
async function readExact(
  handle: ReadHandle,
  position: number,
  length: number,
  path: string,
  what: string,
): Promise<Uint8Array> {
  const bytes = await handle.pread(position, length);
  if (bytes.byteLength !== length) {
    throw new SafetensorsError('truncated', `${path} ended while reading ${what}`);
  }
  return bytes;
}

async function openFile(
  path: string,
  fs: FileSystem | DiskFileSystem,
  limits: SafetensorsLimits,
  fileLabel: string,
): Promise<SafetensorsFile> {
  const handle: ReadHandle = await fs.open(path, 'r');
  try {
    const rawSize = (await handle.stat()).size;
    if (!Number.isSafeInteger(rawSize)) {
      throw new SafetensorsError('limit', `${path} is ${rawSize} bytes, too large to address`);
    }
    const size = Number(rawSize);
    checkFileSize(size, limits);
    const prefix = await readExact(handle, 0, PREFIX_BYTES, path, 'the header length');
    const length = headerLength(prefix, size, limits);
    const header = parseHeader(
      await readExact(handle, PREFIX_BYTES, length, path, 'the header'),
      size,
    );
    return new SafetensorsFile(
      path,
      handle,
      size,
      header.dataStart,
      header.entries,
      header.metadata,
      fileLabel,
    );
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/**
 * Open the safetensors file at `path` and validate its header. Only the
 * header is read; tensors are read later through the returned file. Rejects
 * with a `SafetensorsError` for a file the reader refuses, closing it first.
 */
export function openSafetensors(
  path: string,
  options: OpenSafetensorsOptions = {},
): Promise<SafetensorsFile> {
  return openFile(path, options.fs ?? new DiskFileSystem(), options, path);
}

/**
 * A model's weights as one file or several shards, read tensor by tensor.
 * Close it with `close()` or `await using`; that closes every shard.
 */
export class SafetensorsCheckpoint implements AsyncDisposable {
  /** The index file, or `null` for an unsharded checkpoint. */
  readonly index: string | null;
  /** The index's `metadata` object (for example `total_size`), or the single file's `__metadata__`. */
  readonly metadata: Readonly<Record<string, unknown>>;
  /** The open shards, in the order the index first names them. */
  readonly shards: readonly SafetensorsFile[];
  /** Every tensor, sorted by name. */
  readonly tensors: readonly SafetensorsTensorInfo[];
  readonly #owner: ReadonlyMap<string, SafetensorsFile>;
  #closed = false;

  /** @internal Use {@link openSafetensorsCheckpoint}. */
  constructor(
    index: string | null,
    metadata: Readonly<Record<string, unknown>>,
    shards: readonly SafetensorsFile[],
  ) {
    this.index = index;
    this.metadata = metadata;
    this.shards = Object.freeze([...shards]);
    const owner = new Map<string, SafetensorsFile>();
    for (const shard of shards) {
      for (const info of shard.tensors) owner.set(info.name, shard);
    }
    this.#owner = owner;
    this.tensors = Object.freeze(
      shards
        .flatMap((shard) => shard.tensors)
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    );
  }

  /** Whether `close()` has been called. */
  get closed(): boolean {
    return this.#closed;
  }

  /** The tensor called `name`, or `undefined`. */
  tensor(name: string): SafetensorsTensorInfo | undefined {
    return this.#owner.get(name)?.tensor(name);
  }

  #shard(name: string): SafetensorsFile {
    if (this.#closed) throw new Error('the checkpoint is closed');
    const shard = this.#owner.get(name);
    if (shard === undefined) {
      throw new RangeError(`no tensor ${JSON.stringify(name)} in this checkpoint`);
    }
    return shard;
  }

  /** Read a tensor's bytes, as {@link SafetensorsFile.readTensor} does. */
  readTensor(name: string, into?: Uint8Array): Promise<Uint8Array> {
    return this.#shard(name).readTensor(name, into);
  }

  /** Read a tensor into a new tensor, as {@link SafetensorsFile.loadTensor} does. */
  loadTensor(name: string, options?: LoadTensorOptions): Promise<Tensor> {
    return this.#shard(name).loadTensor(name, options);
  }

  /** Close every shard. Idempotent. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await closeAll(this.shards);
  }

  /** Same as {@link SafetensorsCheckpoint.close}, for `await using`. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

async function closeAll(files: readonly SafetensorsFile[]): Promise<void> {
  const results = await Promise.allSettled(files.map((file) => file.close()));
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw (failed as PromiseRejectedResult).reason;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'ENOENT';
}

/** A shard name is a plain `.safetensors` file name beside the index. */
function checkShardName(name: string, index: string): void {
  const plain =
    name.length > 0 &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0') &&
    !name.startsWith('.') &&
    name.endsWith('.safetensors');
  if (!plain) {
    throw new SafetensorsError(
      'structure',
      `${index} names shard ${JSON.stringify(name)}; a shard must be a .safetensors file beside the index`,
    );
  }
}

interface ParsedIndex {
  metadata: Readonly<Record<string, unknown>>;
  /** Shard name to the tensors the index maps to it, in first-mention order. */
  shards: Map<string, Set<string>>;
}

/** Validate the text of an index file. */
export function parseIndex(text: string, index = INDEX_FILE): ParsedIndex {
  let parsed: unknown;
  try {
    parsed = parseStrictJson(text, INDEX_LIMITS);
  } catch (cause) {
    const error = cause as StrictJsonError;
    const code = error.reason === 'duplicate' ? 'duplicate' : 'syntax';
    throw new SafetensorsError(code, `${index} is not a valid index: ${error.message}`, { cause });
  }
  if (!isRecord(parsed)) throw new SafetensorsError('structure', `${index} is not a JSON object`);
  const weightMap = parsed.weight_map;
  if (!isRecord(weightMap)) {
    throw new SafetensorsError('structure', `${index} has no weight_map object`);
  }
  const metadata = parsed.metadata ?? {};
  if (!isRecord(metadata)) {
    throw new SafetensorsError('structure', `${index} has a metadata member that is not an object`);
  }
  const shards = new Map<string, Set<string>>();
  for (const name of Object.keys(weightMap)) {
    const shard = weightMap[name];
    if (typeof shard !== 'string') {
      throw new SafetensorsError(
        'structure',
        `${index} maps tensor ${JSON.stringify(name)} to a value that is not a file name`,
      );
    }
    checkShardName(shard, index);
    let names = shards.get(shard);
    if (names === undefined) {
      if (shards.size === MAX_SHARDS) {
        throw new SafetensorsError('limit', `${index} names more than ${MAX_SHARDS} shards`);
      }
      names = new Set();
      shards.set(shard, names);
    }
    names.add(name);
  }
  if (shards.size === 0) throw new SafetensorsError('structure', `${index} maps no tensors`);
  return { metadata: Object.freeze({ ...metadata }), shards };
}

/** Check that `file` holds exactly the tensors the index maps to it. */
function checkShard(file: SafetensorsFile, expected: Set<string>, shard: string, index: string) {
  for (const info of file.tensors) {
    if (!expected.has(info.name)) {
      throw new SafetensorsError(
        'structure',
        `shard ${shard} holds tensor ${JSON.stringify(info.name)}, which ${index} does not map to it`,
      );
    }
  }
  if (file.tensors.length !== expected.size) {
    for (const name of expected) {
      if (file.tensor(name) === undefined) {
        throw new SafetensorsError(
          'structure',
          `${index} maps tensor ${JSON.stringify(name)} to shard ${shard}, which does not hold it`,
        );
      }
    }
  }
}

async function readIndex(path: string, fs: FileSystem | DiskFileSystem): Promise<string> {
  const handle: ReadHandle = await fs.open(path, 'r');
  try {
    const size = (await handle.stat()).size;
    if (size > MAX_INDEX_BYTES) {
      throw new SafetensorsError(
        'limit',
        `${path} is ${size} bytes, more than the ${MAX_INDEX_BYTES} an index may be`,
      );
    }
    const bytes = await readExact(handle, 0, size, path, 'the index');
    try {
      return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch (cause) {
      throw new SafetensorsError('syntax', `${path} is not valid UTF-8`, { cause });
    }
  } finally {
    await handle.close();
  }
}

async function openSharded(
  indexPath: string,
  fs: FileSystem | DiskFileSystem,
  options: OpenSafetensorsOptions,
): Promise<SafetensorsCheckpoint> {
  const { locateShard } = options;
  const label = basename(indexPath);
  const { metadata, shards } = parseIndex(await readIndex(indexPath, fs), label);
  const dir = dirname(indexPath);
  const opened: SafetensorsFile[] = [];
  try {
    for (const [shard, names] of shards) {
      let file: SafetensorsFile;
      try {
        const location = locateShard ? await locateShard(shard) : String(join(dir, shard));
        file = await openFile(location, fs, options, shard);
      } catch (error) {
        if (!isMissing(error)) throw error;
        throw new SafetensorsError('structure', `${label} names shard ${shard}, which is missing`, {
          cause: error,
        });
      }
      opened.push(file);
      checkShard(file, names, shard, label);
    }
    return new SafetensorsCheckpoint(indexPath, metadata, opened);
  } catch (error) {
    await closeAll(opened).catch(() => {});
    throw error;
  }
}

async function isDirectory(path: string, fs: FileSystem | DiskFileSystem): Promise<boolean> {
  return (await fs.stat(path)).isDirectory();
}

async function exists(path: string, fs: FileSystem | DiskFileSystem): Promise<boolean> {
  try {
    await fs.stat(path);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/**
 * Open a model checkpoint and validate every header in it.
 *
 * `path` is one of:
 *
 * - a `.safetensors` file, which is an unsharded checkpoint;
 * - a `*.safetensors.index.json` file, whose shards sit beside it; or
 * - a directory, in which `model.safetensors` is used if present and
 *   `model.safetensors.index.json` otherwise, as transformers does.
 *
 * `options.kind` overrides that choice for a path whose name does not say.
 *
 * Rejects with a `SafetensorsError` for a checkpoint the reader refuses, and
 * with the file system's error for a missing path. Anything opened is closed
 * before rejecting.
 */
export async function openSafetensorsCheckpoint(
  path: string,
  options: OpenSafetensorsOptions = {},
): Promise<SafetensorsCheckpoint> {
  const fs = options.fs ?? new DiskFileSystem();
  const kind = options.kind ?? 'auto';
  if (kind === 'index') return openSharded(path, fs, options);
  if (kind === 'file') return openSingle(path, fs, options);
  let target = path;
  if (await isDirectory(path, fs)) {
    const single = String(join(path, SINGLE_FILE));
    const index = String(join(path, INDEX_FILE));
    if (await exists(single, fs)) target = single;
    else if (await exists(index, fs)) target = index;
    else {
      throw new SafetensorsError(
        'structure',
        `${path} holds neither ${SINGLE_FILE} nor ${INDEX_FILE}`,
      );
    }
  }
  if (target.endsWith('.index.json')) return openSharded(target, fs, options);
  return openSingle(target, fs, options);
}

async function openSingle(
  path: string,
  fs: FileSystem | DiskFileSystem,
  limits: SafetensorsLimits,
): Promise<SafetensorsCheckpoint> {
  const file = await openFile(path, fs, limits, basename(path));
  return new SafetensorsCheckpoint(null, file.metadata, [file]);
}
