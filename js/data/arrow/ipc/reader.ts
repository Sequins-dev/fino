/**
 * Arrow IPC stream and file readers, plus the `tableFromIPC`/`tableToIPC`
 * conveniences. Re-exports the writer surface so the whole IPC API is one
 * import; everything here reaches user code through `fino:data/arrow`.
 *
 * Decoding is eager: the buffer is scanned once, dictionary batches are
 * resolved as they appear, and every record batch is materialized up front.
 * Uncompressed body buffers are aliased as subarrays of the input (zero-copy),
 * so the source bytes must not be mutated while decoded vectors are in use.
 * LZ4- and ZSTD-compressed bodies are inflated into fresh buffers via
 * `fino:compress`.
 *
 * Both wire layouts are handled transparently: the streaming format (a bare
 * message sequence) and the file format (`ARROW1` magic plus a footer).
 * `RecordBatchReader` accepts either; `RecordBatchFileReader` additionally
 * requires the file magic and adds indexed batch access. Legacy pre-0.15
 * streams (missing the `0xFFFFFFFF` continuation marker) and delta dictionary
 * batches are rejected with descriptive errors.
 *
 * ```ts no_run
 * import { tableFromIPC, RecordBatchReader } from 'fino:data/arrow';
 * import { DiskFileSystem } from 'fino:file';
 *
 * const fs = new DiskFileSystem();
 * const file = await fs.open('/data/metrics.arrow');
 * const table = tableFromIPC(await file.bytes());
 * await file.close();
 * ```
 *
 * Arrow IPC format:
 * https://arrow.apache.org/docs/format/Columnar.html#serialization-and-interprocess-communication-ipc
 *
 * @internal
 */
import { collectBytes } from 'fino:bytes';
import { SharedOperation } from 'internal:abort';
import { decompress as decompressBytes } from 'fino:compress';
import { ArrowError, ArrowParseError, parseError } from '../errors.ts';
import { Field, Schema } from '../schema.ts';
import { Vector, makeVector, type VectorData } from '../vector.ts';
import { RecordBatch } from '../batch.ts';
import { Table } from '../table.ts';
import { bufferLayout, hasVariadicBuffers, type DataType } from '../type.ts';
import {
  bytesSource,
  isRandomAccessSource,
  readRanges,
  type RandomAccessReadOptions,
  type RandomAccessSource,
} from 'fino:bytes/random-access';
import {
  decodeFooter,
  decodeMessage,
  type Block,
  MessageHeader,
  CompressionType,
  type RecordBatchHeader,
  type MessageInfo,
} from './metadata.ts';
export {
  RecordBatchStreamWriter,
  RecordBatchFileWriter,
  IPCWriter,
  tableToIPC,
  type IPCWriteOptions,
} from './writer.ts';
const MAGIC = [65, 82, 82, 79, 87, 49];
function isFileFormat(bytes: Uint8Array): boolean {
  if (bytes.byteLength < MAGIC.length + 8) return false;
  for (let i = 0; i < MAGIC.length; i++) if (bytes[i] !== MAGIC[i]) return false;
  return true;
}
// --- buffer reconstruction --------------------------------------------------
interface RebuildContext {
  nodes: RecordBatchHeader['nodes'];
  nodeIndex: number;
  bodyBuffers: Uint8Array[];
  bufferIndex: number;
  variadicCounts: number[];
  variadicIndex: number;
  dictionaries: Map<number, Vector>;
}
function decompressBuffer(
  region: {
    offset: number;
    length: number;
  },
  body: Uint8Array,
  compression: number | null,
): Uint8Array {
  if (
    !Number.isSafeInteger(region.offset) ||
    !Number.isSafeInteger(region.length) ||
    region.offset < 0 ||
    region.length < 0 ||
    region.offset + region.length > body.byteLength
  ) {
    parseError(body, Math.max(0, region.offset), 'buffer region lies outside the message body');
  }
  const raw = body.subarray(region.offset, region.offset + region.length);
  if (compression === null || region.length === 0) return raw;
  if (compression !== CompressionType.ZSTD && compression !== CompressionType.LZ4_FRAME) {
    parseError(body, region.offset, `unsupported body compression codec ${compression}`);
  }
  if (raw.byteLength < 8) {
    parseError(body, region.offset, 'compressed buffer is missing its 8-byte length prefix');
  }
  const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const uncompressed = dv.getBigInt64(0, true);
  const payload = raw.subarray(8);
  if (uncompressed === -1n) return payload;
  if (uncompressed < 0n || uncompressed > BigInt(Number.MAX_SAFE_INTEGER)) {
    parseError(body, region.offset, `invalid compressed buffer length ${uncompressed}`);
  }
  const format = compression === CompressionType.ZSTD ? 'zstd' : 'lz4';
  try {
    return decompressBytes(payload, {
      format,
      expectedOutputBytes: Number(uncompressed),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    parseError(body, region.offset, `failed to decompress buffer: ${detail}`);
  }
}
function materializeBuffers(header: RecordBatchHeader, body: Uint8Array): Uint8Array[] {
  return header.buffers.map((region) => decompressBuffer(region, body, header.compression));
}
function rebuildVector(field: Field, ctx: RebuildContext): Vector {
  const type = field.type;
  const node = ctx.nodes[ctx.nodeIndex++]!;
  const data: VectorData = {
    type,
    length: node.length,
    nullCount: node.nullCount,
  };
  for (const kind of bufferLayout(type)) {
    const buf = ctx.bodyBuffers[ctx.bufferIndex++]!;
    switch (kind) {
      case 'validity':
        data.validity = node.nullCount === 0 || buf.byteLength === 0 ? null : buf;
        break;
      case 'data':
        data.values = buf;
        break;
      case 'offset32':
      case 'offset64':
        data.valueOffsets = buf;
        break;
      case 'size32':
      case 'size64':
        data.sizes = buf;
        break;
      case 'typeIds':
        data.typeIds = buf;
        break;
      case 'views':
        data.views = buf;
        break;
    }
  }
  if (hasVariadicBuffers(type)) {
    const count = ctx.variadicCounts[ctx.variadicIndex++] ?? 0;
    const buffers: Uint8Array[] = [];
    for (let i = 0; i < count; i++) buffers.push(ctx.bodyBuffers[ctx.bufferIndex++]!);
    data.variadicBuffers = buffers;
  }
  if (type.kind === 'dictionary') {
    const dict = ctx.dictionaries.get(type.id);
    if (dict === undefined)
      throw new ArrowError(`dictionary ${type.id} referenced before its dictionary batch`);
    data.dictionary = dict;
  }
  const children = childFieldList(type);
  if (children.length > 0) {
    data.children = children.map((child) => rebuildVector(child, ctx));
  }
  return makeVector(data);
}
function childFieldList(type: DataType): Field[] {
  switch (type.kind) {
    case 'list':
    case 'largelist':
    case 'listview':
    case 'largelistview':
    case 'fixedsizelist':
    case 'map':
      return [type.child];
    case 'struct':
    case 'union':
      return type.children;
    case 'runendencoded':
      return [type.runEnds, type.values];
    default:
      return [];
  }
}
function rebuildBatch(
  schema: Schema,
  header: RecordBatchHeader,
  body: Uint8Array,
  dictionaries: Map<number, Vector>,
): RecordBatch {
  const ctx: RebuildContext = {
    nodes: header.nodes,
    nodeIndex: 0,
    bodyBuffers: materializeBuffers(header, body),
    bufferIndex: 0,
    variadicCounts: header.variadicBufferCounts,
    variadicIndex: 0,
    dictionaries,
  };
  const columns = schema.fields.map((f) => rebuildVector(f, ctx));
  return new RecordBatch(schema, columns);
}
// Build id → dictionary value Field map by scanning the schema recursively.
function collectDictionaryFields(fields: Field[], out: Map<number, Field>): void {
  for (const field of fields) {
    if (field.type.kind === 'dictionary') {
      out.set(field.type.id, new Field(field.name, field.type.valueType, field.nullable));
    }
    for (const child of childFieldList(field.type)) collectDictionaryFields([child], out);
  }
}
// --- message iteration ------------------------------------------------------
interface ParsedMessage {
  info: MessageInfo;
  body: Uint8Array;
}
function* iterateMessages(bytes: Uint8Array): Generator<ParsedMessage> {
  let pos = 0;
  let end = bytes.byteLength;
  if (isFileFormat(bytes)) {
    pos = 8;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const footerLen = dv.getInt32(bytes.byteLength - MAGIC.length - 4, true);
    end = bytes.byteLength - MAGIC.length - 4 - footerLen;
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (pos + 8 <= end) {
    const continuation = dv.getUint32(pos, true);
    if (continuation !== 4294967295) {
      parseError(
        bytes,
        pos,
        'expected 0xFFFFFFFF continuation marker (legacy pre-0.15 streams are unsupported; re-export with Arrow >= 0.15)',
      );
    }
    const metaLen = dv.getInt32(pos + 4, true);
    if (metaLen === 0) break;
    const metaStart = pos + 8;
    const metadata = bytes.subarray(metaStart, metaStart + metaLen);
    const info = decodeMessage(metadata);
    const bodyStart = metaStart + metaLen;
    const body = bytes.subarray(bodyStart, bodyStart + info.bodyLength);
    yield {
      info,
      body,
    };
    // The body is padded to an 8-byte boundary on the wire.
    const paddedBody = info.bodyLength + ((8 - (info.bodyLength % 8)) % 8);
    pos = bodyStart + paddedBody;
  }
}
function loadDictionary(
  dictionaryBatch: NonNullable<MessageInfo['dictionaryBatch']>,
  body: Uint8Array,
  dictFields: Map<number, Field>,
  dictionaries: Map<number, Vector>,
): void {
  const { id, isDelta, batch } = dictionaryBatch;
  if (isDelta) throw new ArrowError('delta dictionary batches are not supported');
  const valueField = dictFields.get(id);
  if (valueField === undefined) throw new ArrowError(`dictionary batch for unknown id ${id}`);
  const dictCtx: RebuildContext = {
    nodes: batch.nodes,
    nodeIndex: 0,
    bodyBuffers: materializeBuffers(batch, body),
    bufferIndex: 0,
    variadicCounts: batch.variadicBufferCounts,
    variadicIndex: 0,
    dictionaries,
  };
  dictionaries.set(id, rebuildVector(valueField, dictCtx));
}
function parseAll(bytes: Uint8Array): {
  schema: Schema;
  batches: RecordBatch[];
} {
  let schema: Schema | null = null;
  const dictFields = new Map<number, Field>();
  const dictionaries = new Map<number, Vector>();
  const batches: RecordBatch[] = [];
  for (const { info, body } of iterateMessages(bytes)) {
    if (info.headerType === MessageHeader.Schema && info.schema) {
      schema = info.schema;
      collectDictionaryFields(schema.fields, dictFields);
    } else if (info.headerType === MessageHeader.DictionaryBatch && info.dictionaryBatch) {
      if (schema === null) parseError(bytes, 0, 'dictionary batch before schema');
      loadDictionary(info.dictionaryBatch, body, dictFields, dictionaries);
    } else if (info.headerType === MessageHeader.RecordBatch && info.recordBatch) {
      if (schema === null) parseError(bytes, 0, 'record batch before schema');
      batches.push(rebuildBatch(schema, info.recordBatch, body, dictionaries));
    }
  }
  if (schema === null)
    throw new ArrowParseError('Arrow IPC stream contained no schema message', {
      detail: 'no schema',
      format: 'arrow',
      offset: 0,
      source: bytes,
    });
  return {
    schema,
    batches,
  };
}
async function* readerChunks(source: {
  read(): Promise<Uint8Array | null>;
}): AsyncIterable<Uint8Array> {
  for (;;) {
    const chunk = await source.read();
    if (chunk === null) return;
    yield chunk;
  }
}

/**
 * Reads record batches from an Arrow IPC stream or file.
 *
 * Construct via the static factories: `from` for in-memory bytes, `fromAsync`
 * for an async byte source. Both formats are detected automatically — a
 * buffer starting with the `ARROW1` magic is treated as a file, anything else
 * as a stream. All batches are decoded eagerly at construction; the instance
 * is a plain container afterwards, iterable batch by batch or collapsible
 * into a `Table`.
 *
 * Construction throws `ArrowParseError` when the input holds no schema
 * message or uses the legacy pre-0.15 framing, and `ArrowError` when a
 * dictionary-encoded column references a dictionary that never arrived or a
 * delta dictionary batch is encountered.
 *
 * ```ts no_run
 * import { RecordBatchReader } from 'fino:data/arrow';
 *
 * const reader = RecordBatchReader.from(bytes);
 * console.log(reader.schema.fields.map((f) => f.name));
 * for (const batch of reader) {
 *   console.log(batch.numRows);
 * }
 * ```
 */
export class RecordBatchReader {
  /** The schema shared by every batch, from the stream's schema message. */
  readonly schema: Schema;
  /** All decoded batches, in stream order. */
  readonly batches: RecordBatch[];
  private constructor(schema: Schema, batches: RecordBatch[]) {
    this.schema = schema;
    this.batches = batches;
  }
  /**
   * Read all batches from an in-memory Arrow IPC buffer, in either stream or
   * file format.
   *
   * Decoded vectors alias the input where the body is uncompressed, so keep
   * the buffer intact for as long as the batches are used. Throws
   * `ArrowParseError` if the bytes contain no schema message or cannot be
   * parsed.
   */
  static from(bytes: Uint8Array | ArrayBuffer): RecordBatchReader {
    const u8 = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
    const { schema, batches } = parseAll(u8);
    return new RecordBatchReader(schema, batches);
  }
  /**
   * Read all batches from an async byte source.
   *
   * Accepts anything async-iterable over `Uint8Array` chunks, or an object
   * with a `read()` method that resolves chunks until `null`. The entire
   * source is snapshotted into owned memory first, then parsed exactly like `from` —
   * this is a convenience for sockets and file readers, not a bounded-memory
   * streaming decoder.
   *
   * ```ts no_run
   * import { RecordBatchReader } from 'fino:data/arrow';
   * import { DiskFileSystem } from 'fino:file';
   *
   * const fs = new DiskFileSystem();
   * const file = await fs.open('/data/events.arrows');
   * const reader = await RecordBatchReader.fromAsync(file.reader());
   * await file.close();
   * ```
   */
  static async fromAsync(
    source:
      | AsyncIterable<Uint8Array>
      | {
          read(): Promise<Uint8Array | null>;
        },
  ): Promise<RecordBatchReader> {
    return RecordBatchReader.from(
      await collectBytes(Symbol.asyncIterator in source ? source : readerChunks(source)),
    );
  }
  /** Iterate the decoded batches in stream order. */
  *[Symbol.iterator](): Iterator<RecordBatch> {
    yield* this.batches;
  }
  /** Collect all batches into a `Table` sharing this reader's schema. */
  toTable(): Table {
    return new Table(this.schema, this.batches);
  }
}
/**
 * Reader for the Arrow IPC *file* format with indexed batch access.
 *
 * Unlike `RecordBatchReader`, construction insists on the `ARROW1` magic and
 * throws `ArrowParseError` if it is absent — use this class when the input
 * must be a well-formed Arrow file rather than a bare stream. All batches are
 * decoded eagerly (the footer only bounds the message scan), after which
 * `batch(i)` and `numBatches` give positional access.
 *
 * ```ts no_run
 * import { RecordBatchFileReader } from 'fino:data/arrow';
 *
 * const reader = RecordBatchFileReader.from(bytes);
 * const last = reader.batch(reader.numBatches - 1);
 * console.log(last.numRows);
 * ```
 */
export class RecordBatchFileReader {
  /** The schema shared by every batch, from the file's schema message. */
  readonly schema: Schema;
  /** All decoded batches, in file order. */
  readonly batches: RecordBatch[];
  private constructor(schema: Schema, batches: RecordBatch[]) {
    this.schema = schema;
    this.batches = batches;
  }
  /**
   * Read an Arrow IPC file buffer.
   *
   * Throws `ArrowParseError` if the buffer does not start with the `ARROW1`
   * magic, contains no schema message, or cannot be parsed. Uncompressed
   * vector buffers alias the input bytes, so do not mutate them while the
   * decoded batches are in use.
   */
  static from(bytes: Uint8Array | ArrayBuffer): RecordBatchFileReader {
    const u8 = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
    if (!isFileFormat(u8))
      throw new ArrowParseError('not an Arrow IPC file (missing ARROW1 magic)', {
        detail: 'bad magic',
        format: 'arrow',
        offset: 0,
        source: u8,
      });
    const { schema, batches } = parseAll(u8);
    return new RecordBatchFileReader(schema, batches);
  }
  /** Number of record batches in the file. */
  get numBatches(): number {
    return this.batches.length;
  }
  /**
   * The batch at index `i`, in file order.
   *
   * Throws `ArrowError` when `i` is outside `0..numBatches - 1`.
   */
  batch(i: number): RecordBatch {
    const b = this.batches[i];
    if (b === undefined)
      throw new ArrowError(`batch index ${i} out of range 0..${this.batches.length - 1}`);
    return b;
  }
  /** Collect all batches into a `Table` sharing this reader's schema. */
  toTable(): Table {
    return new Table(this.schema, this.batches);
  }
}
/**
 * Decode an Arrow IPC buffer (stream or file format) into a `Table`.
 *
 * The one-call counterpart to `tableToIPC`: format detection, dictionary
 * resolution, and decompression all happen internally. Equivalent to
 * `RecordBatchReader.from(bytes).toTable()`; use the reader classes directly
 * when per-batch access matters. Throws `ArrowParseError` on malformed input
 * or when no schema message is present.
 *
 * ```ts no_run
 * import { tableFromIPC, tableToIPC, RecordBatch } from 'fino:data/arrow';
 *
 * const bytes = tableToIPC(RecordBatch.from({ id: [1, 2, 3] }));
 * const table = tableFromIPC(bytes);
 * console.log(table.numRows); // 3
 * ```
 */
export function tableFromIPC(bytes: Uint8Array | ArrayBuffer): Table {
  return RecordBatchReader.from(bytes).toTable();
}

// --- lazy file reading -------------------------------------------------------

/** Options for `ArrowFile.open()`. */
export interface ArrowFileOpenOptions extends RandomAccessReadOptions {
  /**
   * Close the source when the `ArrowFile` closes. Defaults to `true` when the
   * file was opened from a `RandomAccessSource`.
   */
  closeSource?: boolean;
}

// Trailer: int32 footer length followed by the 6-byte magic.
const TRAILER = 10;
const FOOTER_PROBE = 64 * 1024;

function fileError(message: string): ArrowParseError {
  return new ArrowParseError(message, {
    detail: message,
    format: 'arrow',
    offset: 0,
    source: new Uint8Array(0),
  });
}

/**
 * An Arrow IPC file (Feather v2) read lazily from a random-access source.
 *
 * The file format ends with a footer indexing every record batch, so
 * `ArrowFile.open()` reads the leading magic and the footer only, exposing
 * `schema` and `numBatches`. `readBatch(i)` fetches one batch's message and
 * body; the file's dictionary batches are fetched once, on the first batch
 * read, and shared by later reads. `batches()` streams batches in order with
 * one in flight at a time, and `read()` collects them into a `Table`.
 * Decoding matches `RecordBatchFileReader`. Batches are the unit of laziness:
 * a batch is fetched whole even when only some columns are needed. The IPC
 * stream format has no index and must still be read sequentially with
 * `RecordBatchReader`.
 *
 * The file owns its source by default and closes it on `close()` /
 * `Symbol.asyncDispose`.
 *
 * ```ts no_run
 * import { ArrowFile } from 'fino:data/arrow';
 * import { openFileSource } from 'fino:bytes/random-access';
 * import { DiskFileSystem } from 'fino:file';
 *
 * await using file = await ArrowFile.open(
 *   await openFileSource(new DiskFileSystem(), '/data/frames.arrow'),
 * );
 * const last = await file.readBatch(file.numBatches - 1);
 * ```
 *
 * Reference: https://arrow.apache.org/docs/format/Columnar.html#ipc-file-format
 */
export class ArrowFile implements AsyncDisposable {
  readonly #source: RandomAccessSource;
  readonly #closeSource: boolean;
  readonly #schema: Schema;
  // Blocks must end before the footer starts.
  readonly #dataEnd: number;
  readonly #dictionaryBlocks: Block[];
  readonly #batchBlocks: Block[];
  // Loaded once and shared; one caller's abort does not fail the others.
  readonly #dictionaries = new SharedOperation<Map<number, Vector>>();

  private constructor(
    source: RandomAccessSource,
    closeSource: boolean,
    schema: Schema,
    dataEnd: number,
    dictionaries: Block[],
    batches: Block[],
  ) {
    this.#source = source;
    this.#closeSource = closeSource;
    this.#schema = schema;
    this.#dataEnd = dataEnd;
    this.#dictionaryBlocks = dictionaries;
    this.#batchBlocks = batches;
  }

  /**
   * Open an Arrow IPC file by reading its magic and footer.
   *
   * `input` may be a `RandomAccessSource` or complete file bytes. Throws
   * `ArrowParseError` when either `ARROW1` magic is missing or the footer
   * length is corrupt; an owned source is closed before rejecting.
   */
  static async open(
    input: RandomAccessSource | Uint8Array | ArrayBuffer,
    options: ArrowFileOpenOptions = {},
  ): Promise<ArrowFile> {
    const owned = isRandomAccessSource(input);
    const source = owned ? input : bytesSource(input);
    const closeSource = owned ? (options.closeSource ?? true) : true;
    const readOptions = options.signal ? { signal: options.signal } : {};
    try {
      const size = await source.size(readOptions);
      if (size < MAGIC.length * 2 + 4) throw fileError('not an Arrow IPC file (too short)');
      const probe = Math.min(size, FOOTER_PROBE);
      const [head, tail] = await readRanges(
        source,
        [
          { offset: 0, length: MAGIC.length },
          { offset: size - probe, length: probe },
        ],
        { ...readOptions, maxGap: 0 },
      );
      const trailer = tail!.subarray(probe - TRAILER);
      for (let i = 0; i < MAGIC.length; i++)
        if (head![i] !== MAGIC[i] || trailer[4 + i] !== MAGIC[i])
          throw fileError('not an Arrow IPC file (missing ARROW1 magic)');
      const length = new DataView(trailer.buffer, trailer.byteOffset, 4).getInt32(0, true);
      if (length <= 0 || length > size - TRAILER - 8)
        throw fileError('corrupt Arrow IPC footer length');
      const footerBytes =
        length + TRAILER <= probe
          ? tail!.subarray(probe - TRAILER - length, probe - TRAILER)
          : await source.read(size - TRAILER - length, length, readOptions);
      const footer = decodeFooter(footerBytes);
      return new ArrowFile(
        source,
        closeSource,
        footer.schema,
        size - TRAILER - length,
        footer.dictionaries,
        footer.recordBatches,
      );
    } catch (error) {
      if (closeSource) await source.close();
      throw error;
    }
  }

  /** Schema recorded in the footer. */
  get schema(): Schema {
    return this.#schema;
  }

  /** Number of record batches in the file. */
  get numBatches(): number {
    return this.#batchBlocks.length;
  }

  /**
   * Fetch and decode record batch `index`.
   *
   * Throws `ArrowError` when `index` is out of range.
   */
  async readBatch(index: number, options: RandomAccessReadOptions = {}): Promise<RecordBatch> {
    const block = this.#batchBlocks[index];
    if (block === undefined || !Number.isSafeInteger(index))
      throw new ArrowError(`batch index ${index} out of range 0..${this.#batchBlocks.length - 1}`);
    const dictionaries = await this.#loadDictionaries(options);
    const [bytes] = await readRanges(this.#source, [blockRange(block, this.#dataEnd)], options);
    const { info, body } = parseBlock(bytes!, block);
    if (info.headerType !== MessageHeader.RecordBatch || !info.recordBatch)
      throw fileError(`footer block ${index} does not point at a record batch`);
    return rebuildBatch(this.#schema, info.recordBatch, body, dictionaries);
  }

  /** Decode every record batch in order, fetching each when requested. */
  async *batches(options: RandomAccessReadOptions = {}): AsyncGenerator<RecordBatch> {
    for (let i = 0; i < this.#batchBlocks.length; i++) yield await this.readBatch(i, options);
  }

  /** Decode the whole file into a `Table`. */
  async read(options: RandomAccessReadOptions = {}): Promise<Table> {
    const batches: RecordBatch[] = [];
    for await (const batch of this.batches(options)) batches.push(batch);
    return new Table(this.#schema, batches);
  }

  #loadDictionaries(options: RandomAccessReadOptions): Promise<Map<number, Vector>> {
    return this.#dictionaries.join(options.signal, (signal) => this.#readDictionaries(signal));
  }

  async #readDictionaries(signal: AbortSignal): Promise<Map<number, Vector>> {
    const dictionaries = new Map<number, Vector>();
    if (this.#dictionaryBlocks.length === 0) return dictionaries;
    const dictFields = new Map<number, Field>();
    collectDictionaryFields(this.#schema.fields, dictFields);
    const parts = await readRanges(
      this.#source,
      this.#dictionaryBlocks.map((block) => blockRange(block, this.#dataEnd)),
      { signal },
    );
    this.#dictionaryBlocks.forEach((block, i) => {
      const { info, body } = parseBlock(parts[i]!, block);
      if (info.headerType !== MessageHeader.DictionaryBatch || !info.dictionaryBatch)
        throw fileError(`footer dictionary block ${i} does not point at a dictionary batch`);
      loadDictionary(info.dictionaryBatch, body, dictFields, dictionaries);
    });
    return dictionaries;
  }

  /** Close the underlying source if this file owns it. Idempotent. */
  async close(): Promise<void> {
    if (this.#closeSource) await this.#source.close();
  }

  /** Same as `close()`. */
  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

// Validate a footer block before fetching it, so a corrupt length can never
// request bytes outside the file's data region.
function blockRange(block: Block, dataEnd: number): { offset: number; length: number } {
  const length = block.metaDataLength + block.bodyLength;
  if (
    !Number.isSafeInteger(block.offset) ||
    block.offset < 0 ||
    !Number.isSafeInteger(length) ||
    block.metaDataLength < 8 ||
    block.bodyLength < 0 ||
    block.offset + length > dataEnd
  )
    throw fileError('corrupt Arrow IPC footer block');
  return { offset: block.offset, length };
}

// One encapsulated message: [0xFFFFFFFF][int32 metaLen][metadata][padding][body].
function parseBlock(bytes: Uint8Array, block: Block): ParsedMessage {
  if (bytes.byteLength !== block.metaDataLength + block.bodyLength)
    throw fileError('Arrow IPC block extends past the end of the file');
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== 0xffffffff)
    parseError(bytes, 0, 'expected 0xFFFFFFFF continuation marker');
  const metaLen = dv.getInt32(4, true);
  if (metaLen < 0 || 8 + metaLen > block.metaDataLength)
    parseError(bytes, 4, 'message metadata overruns its footer block');
  const info = decodeMessage(bytes.subarray(8, 8 + metaLen));
  if (info.bodyLength > block.bodyLength)
    throw fileError(
      `Arrow IPC message body overruns its footer block (${info.bodyLength} > ${block.bodyLength} bytes)`,
    );
  return {
    info,
    body: bytes.subarray(block.metaDataLength, block.metaDataLength + info.bodyLength),
  };
}
