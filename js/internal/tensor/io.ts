/**
 * internal:tensor/io — tensors to safetensors bytes and files, and back.
 *
 * Composes the container codec in `internal:tensor/safetensors` with tensor
 * creation, readback, and a `FileSystem`. Reading validates the whole header
 * against the file's size before allocating anything it describes, then
 * streams the data section once, in order, so a file is read sequentially
 * through the file system's asynchronous reader and each tensor costs its
 * own bytes and no more. Writing goes to a uniquely named partial file that
 * is renamed over the target only once it is complete and synced, so a
 * failed or interrupted save leaves any earlier file at that path intact.
 *
 * @internal
 */
import { DiskFileSystem, type FileSystem } from 'fino:file';
import type { StateDict } from 'internal:tensor/nn/module';
import type { DeviceSpec } from 'internal:tensor/registry';
import { Tensor, realize } from 'internal:tensor/tensor';
import { fromBytes } from 'internal:tensor/create';
import {
  PREFIX_BYTES,
  SafetensorsError,
  checkFileSize,
  checkValues,
  headerLength,
  layout,
  parseHeader,
  type SafetensorsEntry,
  type SafetensorsHeader,
  type SafetensorsLimits,
} from 'internal:tensor/safetensors';
import { BytesReader } from 'internal:stream';

/** Options for reading safetensors bytes or files. */
export interface ReadSafetensorsOptions extends SafetensorsLimits {
  /** The device to create the tensors on, as for creation functions. Defaults to `'auto'`. */
  device?: DeviceSpec | undefined;
}

/** Options for {@link loadSafetensors}. */
export interface LoadSafetensorsOptions extends ReadSafetensorsOptions {
  /** The file system to read from. Defaults to a `DiskFileSystem`. */
  fs?: FileSystem | undefined;
}

/** Options for {@link encodeSafetensors}. */
export interface EncodeSafetensorsOptions {
  /** Free-form strings stored in the header's `__metadata__`. */
  metadata?: Readonly<Record<string, string>> | undefined;
}

/** Options for {@link saveSafetensors}. */
export interface SaveSafetensorsOptions extends EncodeSafetensorsOptions {
  /** The file system to write to. Defaults to a `DiskFileSystem`. */
  fs?: FileSystem | undefined;
}

/**
 * The tensors and metadata read from a safetensors file or buffer. It owns
 * the tensors: dispose it, or use `using`, once they are loaded into a
 * module or no longer needed.
 */
export class SafetensorsContents {
  /** Every tensor by name, in the order their bytes appear in the file. */
  readonly tensors: ReadonlyMap<string, Tensor>;
  /** The header's `__metadata__` strings; empty when it has none. */
  readonly metadata: Readonly<Record<string, string>>;

  /** @internal */
  constructor(tensors: Map<string, Tensor>, metadata: Readonly<Record<string, string>>) {
    this.tensors = tensors;
    this.metadata = metadata;
  }

  /** Dispose every tensor. Disposing again does nothing. */
  dispose(): void {
    for (const tensor of this.tensors.values()) tensor.dispose();
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}

/**
 * Collects the tensors a header describes as their bytes arrive, so a
 * failure part way disposes the ones already made.
 */
class Collector {
  #tensors = new Map<string, Tensor>();
  #header: SafetensorsHeader;
  #device: DeviceSpec | undefined;

  constructor(header: SafetensorsHeader, device: DeviceSpec | undefined) {
    this.#header = header;
    this.#device = device;
  }

  add(entry: SafetensorsEntry, bytes: Uint8Array): void {
    try {
      checkValues(entry, bytes);
      this.#tensors.set(
        entry.name,
        fromBytes(bytes, entry.shape, entry.dtype, { device: this.#device }),
      );
    } catch (error) {
      this.abandon();
      throw error;
    }
  }

  abandon(): void {
    for (const tensor of this.#tensors.values()) tensor.dispose();
    this.#tensors.clear();
  }

  finish(): SafetensorsContents {
    return new SafetensorsContents(this.#tensors, this.#header.metadata);
  }
}

/**
 * Decode safetensors `bytes` into tensors on `options.device`. The whole
 * header is validated before any tensor is created, and the bytes are
 * copied, so the caller may reuse them.
 */
export function decodeSafetensors(
  bytes: Uint8Array,
  options: ReadSafetensorsOptions = {},
): SafetensorsContents {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('decodeSafetensors takes a Uint8Array');
  }
  checkFileSize(bytes.byteLength, options);
  const length = headerLength(bytes.subarray(0, PREFIX_BYTES), bytes.byteLength, options);
  const header = parseHeader(bytes.subarray(PREFIX_BYTES, PREFIX_BYTES + length), bytes.byteLength);
  const collector = new Collector(header, options.device);
  for (const entry of header.entries) {
    collector.add(
      entry,
      bytes.subarray(header.dataStart + entry.begin, header.dataStart + entry.end),
    );
  }
  return collector.finish();
}

/** The entries of `state`, each checked to be a live tensor. */
function entriesOf(state: StateDict): [string, Tensor][] {
  if (state === null || typeof state !== 'object') {
    throw new TypeError('expected a Map or an object of tensors by name');
  }
  const entries: [string, unknown][] =
    state instanceof Map ? [...state] : Object.entries(state as object);
  return entries.map(([name, value]) => {
    if (!(value instanceof Tensor)) {
      throw new SafetensorsError('invalid', `${JSON.stringify(name)} is not a tensor`);
    }
    Tensor.check(value);
    return [name, value];
  });
}

/** Check and lay out `state`, then realize every tensor in it as one graph. */
async function prepare(state: StateDict, options: EncodeSafetensorsOptions) {
  const named = new Map(entriesOf(state));
  const plan = layout(
    [...named].map(([name, tensor]) => ({ name, dtype: tensor.dtype, shape: tensor.shape })),
    options.metadata,
  );
  await realize(...named.values());
  return { named, plan };
}

/**
 * The safetensors bytes for `state`, tensors by name as a `Map` or an
 * object, such as `module.stateDict()`. The tensors are realized as one
 * graph and read back; names, tensors, and metadata are checked first.
 */
export async function encodeSafetensors(
  state: StateDict,
  options: EncodeSafetensorsOptions = {},
): Promise<Uint8Array<ArrayBuffer>> {
  const { named, plan } = await prepare(state, options);
  const out = new Uint8Array(plan.byteLength);
  out.set(plan.header, 0);
  for (const entry of plan.entries) {
    out.set(await named.get(entry.name)!.bytes(), plan.dataStart + entry.begin);
  }
  return out;
}

/**
 * Write `state` to the safetensors file `path`. The file appears complete or
 * not at all: it is written beside the target, synced, and then renamed over
 * it, and a failure removes the partial file.
 */
export async function saveSafetensors(
  path: string,
  state: StateDict,
  options: SaveSafetensorsOptions = {},
): Promise<void> {
  const { named, plan } = await prepare(state, options);
  const fs = options.fs ?? new DiskFileSystem();
  const partial = `${path}.${crypto.randomUUID()}.partial`;
  const file = await fs.open(partial, 'w');
  try {
    try {
      await writeAll(file, 0, plan.header);
      for (const entry of plan.entries) {
        await writeAll(file, plan.dataStart + entry.begin, await named.get(entry.name)!.bytes());
      }
      await file.sync();
    } finally {
      await file.close();
    }
    await fs.rename(partial, path);
  } catch (error) {
    await fs.unlink(partial).catch(() => {});
    throw error;
  }
}

async function writeAll(
  file: { pwrite(position: number, data: Uint8Array): Promise<number> },
  position: number,
  data: Uint8Array,
): Promise<void> {
  let written = 0;
  while (written < data.byteLength) {
    const n = await file.pwrite(position + written, data.subarray(written));
    if (!(n > 0)) throw new Error(`a write at byte ${position + written} made no progress`);
    written += n;
  }
}

/** A byte reader over a file's chunk stream, for exact-length reads. */
class ChunkReader extends BytesReader {
  #chunks: AsyncIterator<Uint8Array>;
  #pending: Uint8Array = new Uint8Array(0);

  constructor(chunks: AsyncIterable<Uint8Array>) {
    super();
    this.#chunks = chunks[Symbol.asyncIterator]();
  }

  protected override async doReadInto(
    buffer: Uint8Array,
  ): Promise<{ done: false; value: number } | { done: true; value: undefined }> {
    while (this.#pending.byteLength === 0) {
      const next = await this.#chunks.next();
      if (next.done) return { done: true, value: undefined };
      this.#pending = next.value;
    }
    const n = Math.min(buffer.byteLength, this.#pending.byteLength);
    buffer.set(this.#pending.subarray(0, n));
    this.#pending = this.#pending.subarray(n);
    return { done: false, value: n };
  }
}

/** Exactly `n` bytes from `reader`, or a refusal saying the file ended or changed first. */
async function readExactly(reader: ChunkReader, n: number, what: string): Promise<Uint8Array> {
  const bytes = await reader.readExactly(n);
  if (bytes === null) {
    throw new SafetensorsError('truncated', `the file ended while reading ${what}`);
  }
  return bytes;
}

/**
 * Read the safetensors file `path` into tensors on `options.device`.
 *
 * The file's size is checked against `maxBytes`, and the whole header
 * against the file, before anything else is read or any tensor created; the
 * data is then read once, in order, and the file must end exactly where the
 * header says. If anything fails, the tensors made so far are disposed.
 */
export async function loadSafetensors(
  path: string,
  options: LoadSafetensorsOptions = {},
): Promise<SafetensorsContents> {
  const fs = options.fs ?? new DiskFileSystem();
  const file = await fs.open(path, 'r');
  try {
    const size = await file.size();
    if (size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new SafetensorsError('limit', `the file is ${size} bytes, too large to address`);
    }
    const byteLength = Number(size);
    checkFileSize(byteLength, options);
    const reader = new ChunkReader(file.reader());
    try {
      const prefix = await readExactly(reader, PREFIX_BYTES, 'the header length');
      const length = headerLength(prefix, byteLength, options);
      const header = parseHeader(await readExactly(reader, length, 'the header'), byteLength);
      const collector = new Collector(header, options.device);
      try {
        for (const entry of header.entries) {
          const what = `tensor ${JSON.stringify(entry.name)}`;
          collector.add(entry, await readExactly(reader, entry.end - entry.begin, what));
        }
        if ((await reader.readExactly(1)) !== null) {
          throw new SafetensorsError('truncated', 'the file grew while it was read');
        }
      } catch (error) {
        collector.abandon();
        throw error;
      }
      return collector.finish();
    } finally {
      await reader.close();
    }
  } finally {
    await file.close();
  }
}
