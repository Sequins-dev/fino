/**
 * fino:format/gguf — read and write GGUF model files, and decode ggml's quantized blocks.
 *
 * GGUF is the single-file model format of ggml and llama.cpp. A file is a
 * typed key/value metadata store (architecture, hyperparameters, tokenizer
 * vocabulary, chat template) followed by a directory of tensors, each stored
 * in one of ggml's types: plain `F32`, `F16`, or `BF16`, or a block-quantized
 * type such as `Q8_0` or `Q4_K`, where each run of 32 or 256 values is packed
 * as small integers plus scales.
 *
 * Use this module to inspect a model, to read its weights into memory you
 * own, or to build small GGUF files, for example as test fixtures. It does
 * not run models. `fino:ai/model/local` does that.
 *
 * ## Design
 *
 * `openGguf` reads only the header, a few positioned reads from the start of
 * the file, growing until the whole header is in hand. Tensor bytes are read
 * on demand by `readTensor`, straight into a buffer the caller can supply.
 * A multi-gigabyte model is never loaded whole, and the same bytes can be
 * placed directly in device memory. Reads go through a `fino:file`
 * `FileSystem`, so an in-memory or simulated file system works the same as
 * the disk.
 *
 * The file is hostile input. Every count and length is checked against the
 * bytes the file actually has before anything is allocated from it. Duplicate
 * keys and tensor names, unknown types, malformed dimensions, misplaced
 * offsets, and ranges past the end of the file are refused with a
 * `GgufError` naming the problem and its byte offset. The checks follow
 * ggml's own reader, including its requirement that tensors be laid out in
 * directory order, each aligned, with no gap or overlap. A header larger than
 * `maxHeaderBytes` (256 MiB by default, far above a real model's
 * vocabulary-heavy header) is refused.
 *
 * `dequantize` decodes blocks to `f32` exactly as ggml's scalar
 * `dequantize_row_*` functions do, bit for bit (the tests check this against
 * vectors produced by libggml). It supports `F32`, `F16`, `BF16`, the integer
 * types, `Q4_0`, `Q4_1`, `Q5_0`, `Q5_1`, `Q8_0`, `Q2_K` through `Q6_K`,
 * `Q8_K`, `IQ4_NL`, and `IQ4_XS`. The files may also use types it cannot
 * decode (the grid-based `IQ1`–`IQ3` types, `TQ1_0`, `TQ2_0`, `MXFP4`). Those
 * are read and described, and refused only when decoded.
 *
 * ## Values
 *
 * Metadata values keep their GGUF type in `entries`. In `metadata` they are
 * JavaScript values: integers and floats up to 32 bits are `number`; `u64`
 * and `i64` are `bigint`; numeric arrays are typed arrays; and string and bool
 * arrays are plain arrays. String values are decoded as UTF-8 with
 * replacement, since some vocabularies hold byte sequences that are not valid
 * UTF-8 on their own. Keys and tensor names must be valid UTF-8.
 *
 * Tensor dimensions are given both ways: `dims` in ggml's order, fastest
 * first, as the file stores them; and `shape` in row-major order, slowest
 * first, as `fino:tensor` uses. A `[4096, 32000]` ggml matrix is a
 * `[32000, 4096]` tensor: 32000 rows of 4096 values.
 *
 * Big-endian GGUF files and GGUF version 1 are refused.
 *
 * Useful references:
 *
 * - [GGUF specification](https://github.com/ggml-org/ggml/blob/master/docs/gguf.md)
 * - [ggml block layouts (`ggml-common.h`)](https://github.com/ggml-org/ggml/blob/master/src/ggml-common.h)
 * - [ggml reference dequantization (`ggml-quants.c`)](https://github.com/ggml-org/ggml/blob/master/src/ggml-quants.c)
 *
 * ## Example
 *
 * ```ts no_run
 * import { openGguf } from 'fino:format/gguf';
 *
 * await using file = await openGguf('./models/tinyllama.Q4_K_M.gguf');
 * console.log(file.metadata.get('general.architecture'));
 * const embeddings = file.tensor('token_embd.weight')!;
 * console.log(embeddings.type.name, embeddings.shape);
 * const firstRows = await file.readTensorF32('output_norm.weight');
 * console.log(firstRows.slice(0, 4));
 * ```
 */
import { DiskFileSystem, type FileSystem } from 'fino:file';
import {
  GgufError,
  GgufShortRead,
  parseGgufHeader,
  writeGguf as writeContainer,
  type GgufEntry,
  type GgufEntryInput,
  type GgufHeader,
  type GgufTensorInfo,
  type GgufValue,
} from 'internal:format/gguf/container';
import {
  dequantize as dequantizeBlocks,
  dequantizeInto as dequantizeBlocksInto,
  ggmlByteLength,
  ggmlType,
  ggmlTypeByName,
  GGML_TYPES,
  type GgmlTypeInfo,
} from 'internal:format/gguf/quants';

export type { GgmlTypeInfo, GgufEntry, GgufEntryInput, GgufTensorInfo, GgufValue };
export type { GgufArrayValue, GgufScalarType, GgufValueType } from 'internal:format/gguf/container';
export {
  GGUF_DEFAULT_ALIGNMENT,
  GGUF_MAX_DIMS,
  GGUF_VERSION,
  GgufError,
} from 'internal:format/gguf/container';
export { GGML_TYPES, ggmlByteLength, ggmlType, ggmlTypeByName };

/** The largest header `openGguf` reads unless told otherwise: 256 MiB. */
export const DEFAULT_MAX_HEADER_BYTES = 256 * 1024 * 1024;

const FIRST_READ = 1024 * 1024;
const READ_CHUNK = 64 * 1024 * 1024;

/**
 * Options for {@link openGguf}.
 *
 * ```ts no_run
 * import { openGguf } from 'fino:format/gguf';
 * import { MemoryFileSystem } from 'fino:file/memory';
 *
 * const fs = new MemoryFileSystem();
 * const file = await openGguf('/model.gguf', { fs, maxHeaderBytes: 16 << 20 });
 * ```
 */
export interface OpenGgufOptions {
  /** The file system to read from. Defaults to the disk. */
  fs?: FileSystem;
  /** Refuse a header longer than this many bytes. Defaults to {@link DEFAULT_MAX_HEADER_BYTES}. */
  maxHeaderBytes?: number;
}

/** Where a {@link GgufFile} reads its bytes from. */
interface ByteSource {
  readonly size: number;
  read(position: number, length: number): Promise<Uint8Array>;
  close(): Promise<void>;
}

/**
 * An open GGUF file: its header, and positioned reads of its tensors.
 *
 * Obtain one from {@link openGguf} (a file) or {@link parseGguf} (bytes in
 * memory). Close it with `close()` or `await using`. Reading after closing
 * throws.
 *
 * ```ts no_run
 * import { openGguf } from 'fino:format/gguf';
 *
 * await using file = await openGguf('./model.gguf');
 * for (const tensor of file.tensors) {
 *   console.log(tensor.name, tensor.type.name, tensor.shape.join('x'));
 * }
 * ```
 */
export class GgufFile implements AsyncDisposable {
  /** The GGUF version: 2 or 3. */
  readonly version: number;
  /** The data section's alignment: `general.alignment`, or 32. */
  readonly alignment: number;
  /** Every metadata entry with its declared type, in file order. */
  readonly entries: readonly GgufEntry[];
  /** Metadata values by key. */
  readonly metadata: ReadonlyMap<string, GgufValue>;
  /** The tensor directory, in file order. */
  readonly tensors: readonly GgufTensorInfo[];
  /** The byte offset where the data section starts. */
  readonly dataStart: number;
  /** The file's size in bytes. */
  readonly size: number;
  readonly #source: ByteSource;
  readonly #byName: ReadonlyMap<string, GgufTensorInfo>;
  #closed = false;

  /** @internal Use {@link openGguf} or {@link parseGguf}. */
  constructor(header: GgufHeader, source: ByteSource) {
    this.version = header.version;
    this.alignment = header.alignment;
    this.entries = header.entries;
    this.metadata = new Map(header.entries.map((entry) => [entry.key, entry.value]));
    this.tensors = header.tensors;
    this.dataStart = header.dataStart;
    this.size = source.size;
    this.#source = source;
    this.#byName = new Map(header.tensors.map((tensor) => [tensor.name, tensor]));
  }

  /** Whether `close()` has been called. */
  get closed(): boolean {
    return this.#closed;
  }

  /** The tensor called `name`, or `undefined`. */
  tensor(name: string): GgufTensorInfo | undefined {
    return this.#byName.get(name);
  }

  #resolve(tensor: GgufTensorInfo | string): GgufTensorInfo {
    const info = typeof tensor === 'string' ? this.#byName.get(tensor) : tensor;
    if (!info || this.#byName.get(info.name) !== info) {
      throw new RangeError(
        `no tensor ${JSON.stringify(typeof tensor === 'string' ? tensor : tensor.name)} in this file`,
      );
    }
    return info;
  }

  /**
   * Read a tensor's bytes, exactly as stored (block bytes for a quantized
   * type).
   *
   * `tensor` is a directory entry from this file or a tensor name. When
   * `into` is given, the bytes are written there and it is returned. It must
   * be at least `byteLength` long, and only that prefix is written. Large
   * tensors are read in chunks of at most 64 MiB. Throws a `RangeError` for a
   * tensor not in this file or a short `into`, and a `GgufError` if the file
   * is shorter than its header claimed (for example, truncated since it was
   * opened).
   */
  async readTensor(tensor: GgufTensorInfo | string, into?: Uint8Array): Promise<Uint8Array> {
    this.#assertOpen();
    const info = this.#resolve(tensor);
    const out = into ?? new Uint8Array(info.byteLength);
    if (out.byteLength < info.byteLength) {
      throw new RangeError(
        `tensor '${info.name}' needs ${info.byteLength} bytes; the buffer has ${out.byteLength}`,
      );
    }
    const start = this.dataStart + info.dataOffset;
    for (let done = 0; done < info.byteLength; ) {
      const length = Math.min(READ_CHUNK, info.byteLength - done);
      const chunk = await this.#source.read(start + done, length);
      this.#assertOpen();
      if (chunk.byteLength !== length) {
        throw new GgufError(
          `tensor '${info.name}' is truncated: read ${chunk.byteLength} of ${length} bytes`,
          start + done,
        );
      }
      out.set(chunk, done);
      done += length;
    }
    return out;
  }

  /**
   * Read a tensor and decode it to `f32`, as {@link dequantize} does. Throws a
   * `TypeError` for a type that cannot be decoded.
   */
  async readTensorF32(tensor: GgufTensorInfo | string): Promise<Float32Array> {
    const info = this.#resolve(tensor);
    if (!info.type.dequantizable)
      throw new TypeError(`dequantizing ${info.type.name} is not supported`);
    return dequantizeBlocks(info.type, await this.readTensor(info), info.elements);
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('GGUF file is closed');
  }

  /** Close the underlying file. Idempotent. */
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#source.close();
  }

  /** Same as {@link GgufFile.close}, for `await using`. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

async function readHeader(source: ByteSource, maxHeaderBytes: number): Promise<GgufHeader> {
  let bytes = await source.read(0, Math.min(source.size, FIRST_READ, maxHeaderBytes));
  for (;;) {
    try {
      return parseGgufHeader(bytes, source.size);
    } catch (error) {
      if (!(error instanceof GgufShortRead)) throw error;
      if (bytes.byteLength >= maxHeaderBytes) {
        throw new GgufError(`GGUF header is longer than the ${maxHeaderBytes}-byte limit`);
      }
      const want = Math.min(
        source.size,
        maxHeaderBytes,
        Math.max(error.needed, bytes.byteLength * 2),
      );
      const more = await source.read(bytes.byteLength, want - bytes.byteLength);
      const grown = new Uint8Array(bytes.byteLength + more.byteLength);
      grown.set(bytes);
      grown.set(more, bytes.byteLength);
      if (more.byteLength === 0) throw new GgufError('GGUF file shrank while its header was read');
      bytes = grown;
    }
  }
}

function checkLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_HEADER_BYTES;
  if (!Number.isSafeInteger(value) || value < 24) {
    throw new RangeError(`maxHeaderBytes must be an integer of at least 24; got ${value}`);
  }
  return value;
}

/**
 * Open the GGUF file at `path` and read its header.
 *
 * Only the header is read here. Tensors are read later through the returned
 * file's `readTensor`. Options are described in {@link OpenGgufOptions}.
 * Rejects with a `GgufError` for a file the reader refuses, and closes the
 * file before rejecting.
 */
export async function openGguf(path: string, options: OpenGgufOptions = {}): Promise<GgufFile> {
  const limit = checkLimit(options.maxHeaderBytes);
  const fs = options.fs ?? new DiskFileSystem();
  const handle = await fs.open(path, 'r');
  try {
    const size = Number(await handle.size());
    const source: ByteSource = {
      size,
      read: (position, length) => handle.pread(position, length),
      close: () => handle.close(),
    };
    return new GgufFile(await readHeader(source, limit), source);
  } catch (error) {
    await handle.close();
    throw error;
  }
}

/**
 * Parse a GGUF file held in memory. `bytes` is the whole file; the returned
 * file's reads are views copied out of it. Throws a `GgufError` for a file
 * the reader refuses.
 */
export function parseGguf(bytes: Uint8Array): GgufFile {
  const source: ByteSource = {
    size: bytes.byteLength,
    read: async (position, length) => bytes.slice(position, position + length),
    close: async () => {},
  };
  return new GgufFile(parseGgufHeader(bytes, bytes.byteLength), source);
}

/**
 * A tensor for {@link writeGguf}: a name, ggml dimensions (fastest first), a
 * type (by ggml name, such as `'Q8_0'`, or as a {@link GgmlTypeInfo}), and
 * exactly its stored bytes.
 *
 * ```ts no_run
 * import type { GgufTensorSpec } from 'fino:format/gguf';
 *
 * const norm: GgufTensorSpec = {
 *   name: 'output_norm.weight',
 *   dims: [4],
 *   type: 'F32',
 *   data: new Uint8Array(new Float32Array([1, 1, 1, 1]).buffer),
 * };
 * ```
 */
export interface GgufTensorSpec {
  /** The tensor's name; at most 63 UTF-8 bytes. */
  name: string;
  /** Dimensions in ggml's order: `dims[0]` varies fastest. */
  dims: readonly number[];
  /** The storage type. */
  type: GgmlTypeInfo | string;
  /** Exactly the tensor's stored bytes. */
  data: Uint8Array;
}

/**
 * Write a GGUF version 3 file.
 *
 * `metadata` maps each key to a typed entry (`{ type: 'u32', value: 7 }`,
 * or `{ type: 'array', itemType: 'string', value: [...] }`), in the order
 * given. `tensors` are laid out in the order given, each aligned to
 * `general.alignment` (32 unless set) and zero padded. The same input always
 * produces the same bytes.
 *
 * The writer applies the reader's rules, so every file it returns
 * {@link parseGguf} accepts and reads back as written, except that an `f32`
 * value is rounded to the nearest `f32`. Throws a `TypeError` for a value
 * that does not fit its type (including a finite `f32` beyond the `f32`
 * range, which would round to an infinity), an unknown tensor type, tensor
 * bytes that do not match the dimensions, or anything the reader would
 * refuse: an empty or duplicate key, a duplicate tensor name or one longer
 * than 63 UTF-8 bytes, a string with a lone surrogate, a
 * `general.alignment` that is not a `u32` power of two, or dimensions
 * outside 1 to 4 non-negative integers whose first is a whole number of the
 * type's blocks. Those checks fail with the reader's own message.
 *
 * ```ts no_run
 * import { parseGguf, writeGguf } from 'fino:format/gguf';
 *
 * const bytes = writeGguf(
 *   { 'general.architecture': { type: 'string', value: 'llama' } },
 *   [{ name: 'w', dims: [2], type: 'F32', data: new Uint8Array(8) }],
 * );
 * console.log(parseGguf(bytes).tensors[0]!.name);
 * ```
 */
export function writeGguf(
  metadata: Record<string, GgufEntryInput> | Iterable<readonly [string, GgufEntryInput]>,
  tensors: readonly GgufTensorSpec[] = [],
): Uint8Array {
  const entries =
    Symbol.iterator in metadata
      ? [...(metadata as Iterable<readonly [string, GgufEntryInput]>)]
      : Object.entries(metadata as Record<string, GgufEntryInput>);
  return writeContainer(
    entries,
    tensors.map((tensor) => {
      const type = typeof tensor.type === 'string' ? ggmlTypeByName(tensor.type) : tensor.type;
      if (!type || GGML_TYPES.get(type.id) !== type) {
        throw new TypeError(
          `tensor '${tensor.name}': unknown ggml type ${JSON.stringify(typeof tensor.type === 'string' ? tensor.type : tensor.type.name)}`,
        );
      }
      return { name: tensor.name, dims: tensor.dims, type, data: tensor.data };
    }),
  );
}

function typeOf(type: GgmlTypeInfo | string): GgmlTypeInfo {
  const info = typeof type === 'string' ? ggmlTypeByName(type) : type;
  if (!info) throw new TypeError(`unknown ggml type ${JSON.stringify(type)}`);
  return info;
}

/**
 * Decode `elements` values of ggml type `type` (a name such as `'Q4_K'`, or
 * a {@link GgmlTypeInfo}) from `bytes` to a new `Float32Array`, bit for bit
 * as ggml's `dequantize_row_*` does.
 *
 * `bytes` must start at a block boundary and hold at least the blocks for
 * `elements`. `elements` must be a whole number of blocks. Throws a
 * `RangeError` for a short input or partial block, and a `TypeError` for a
 * type that cannot be decoded.
 *
 * ```ts no_run
 * import { dequantize } from 'fino:format/gguf';
 *
 * const block = new Uint8Array(34); // one Q8_0 block: f16 scale + 32 int8
 * block.set([0x00, 0x3c]); // scale 1.0
 * block[2] = 5;
 * console.log(dequantize('Q8_0', block, 32)[0]); // 5
 * ```
 */
export function dequantize(
  type: GgmlTypeInfo | string,
  bytes: Uint8Array,
  elements: number,
): Float32Array {
  return dequantizeBlocks(typeOf(type), bytes, elements);
}

/**
 * {@link dequantize} into an existing array, starting at `outOffset`
 * (default 0). Throws a `RangeError` when `outOffset` or `elements` is not
 * a non-negative integer, or `out` lacks room for `elements` from
 * `outOffset`.
 *
 * ```ts no_run
 * import { dequantizeInto } from 'fino:format/gguf';
 *
 * const out = new Float32Array(8);
 * dequantizeInto('F32', new Uint8Array(new Float32Array([1, 2]).buffer), 2, out, 6);
 * console.log(out[6], out[7]); // 1 2
 * ```
 */
export function dequantizeInto(
  type: GgmlTypeInfo | string,
  bytes: Uint8Array,
  elements: number,
  out: Float32Array,
  outOffset = 0,
): void {
  dequantizeBlocksInto(typeOf(type), bytes, elements, out, outOffset);
}
