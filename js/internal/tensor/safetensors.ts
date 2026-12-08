/**
 * internal:tensor/safetensors — the safetensors container, validated as hostile input.
 *
 * A safetensors file is an 8-byte little-endian header length `N`, `N` bytes
 * of UTF-8 JSON naming every tensor's dtype, shape, and byte range, and then
 * the data section those ranges index. This module works on bytes and
 * descriptions only; it creates no tensors and touches no device or file, so
 * `fino:tensor/io` composes it with both.
 *
 * Reading checks everything a hostile file could get wrong before anything
 * is allocated from what it claims:
 *
 * - the header length is at least the 2 bytes of `{}`, at most
 *   {@link DEFAULT_MAX_HEADER_BYTES} (or the caller's limit), and inside the
 *   file;
 * - the header text passes a scan against the format's shape before
 *   `JSON.parse` sees it (see `HEADER_LIMITS`), so no header can build more
 *   than a bounded number of objects;
 * - the header is UTF-8, begins with `{`, is JSON, names no member twice at
 *   any depth, and holds only tensor entries and an optional `__metadata__`
 *   object of strings, with no unpaired surrogate in any name or string;
 * - each entry has exactly `dtype`, `shape`, and `data_offsets`; its dtype
 *   is one fino:tensor has; its shape is at most rank 8 of safe non-negative
 *   integers whose byte size is a safe integer; and its offsets are safe
 *   integers spanning exactly that size;
 * - sorted by offset, the ranges start at 0, follow one another with no gap
 *   or overlap, and end exactly where the file does. Every byte belongs to
 *   one tensor, so a small file cannot describe many large tensors over the
 *   same bytes, and nothing can hide after the data.
 *
 * An offset need not be a multiple of its element size; readers copy each
 * tensor's bytes rather than viewing them in place, so a misaligned file
 * loads correctly. Writing produces aligned files: the header is padded with
 * spaces so the data starts at a multiple of 8, and tensors are laid out
 * from the widest element size to the narrowest, by name within a size, so
 * every offset is a multiple of its element size and the same tensors always
 * produce the same bytes.
 *
 * @internal
 */
import { DTYPES, dtypeInfo, type DType } from 'internal:tensor/dtype';
import { MAX_RANK } from 'internal:tensor/shape';
import { StrictJsonError, parseStrictJson, type JsonLimits } from 'internal:value/json';

/** The header length prefix, in bytes. */
export const PREFIX_BYTES = 8;

/**
 * The largest header read unless the caller allows more: the limit the
 * reference implementation uses, far above any real model's header and far
 * below a denial of service.
 */
export const DEFAULT_MAX_HEADER_BYTES = 100 * 1024 * 1024;

/**
 * The most tensors a header may describe: about the most a 100 MiB header
 * of the shortest entries can hold, and orders of magnitude beyond any real
 * model.
 */
export const MAX_TENSORS = 1 << 21;

/**
 * The shape every header has, enforced on its text before it is parsed: a
 * root object of entries and `__metadata__`, each an object of flat arrays
 * or strings, so nothing nests deeper than 3 or puts a container in an
 * array, an array holds at most a shape's or offsets' few integers, and
 * the containers number at most three per tensor and the members of any
 * object at most one per tensor plus `__metadata__`. `JSON.parse` never sees a
 * document that could build more than that.
 */
const HEADER_LIMITS: JsonLimits = Object.freeze({
  maxDepth: 3,
  scalarArrays: true,
  maxArrayLength: 64,
  maxMembers: MAX_TENSORS + 1,
  maxContainers: 3 * MAX_TENSORS + 2,
  integerNumbers: true,
});

/** The header key that holds free-form string metadata rather than a tensor. */
export const METADATA_KEY = '__metadata__';

/** Each fino:tensor dtype's safetensors name. */
export const SAFETENSORS_DTYPE_NAMES: Readonly<Record<DType, string>> = Object.freeze({
  f64: 'F64',
  f32: 'F32',
  f16: 'F16',
  bf16: 'BF16',
  i64: 'I64',
  i32: 'I32',
  u8: 'U8',
  bool: 'BOOL',
});

const DTYPE_BY_NAME = new Map<string, DType>(
  DTYPES.map((dtype) => [SAFETENSORS_DTYPE_NAMES[dtype], dtype]),
);

/** safetensors dtypes fino:tensor cannot hold, named so a refusal says why. */
const UNSUPPORTED_DTYPES = new Set([
  'I8',
  'I16',
  'U16',
  'U32',
  'U64',
  'F8_E5M2',
  'F8_E4M3',
  'F8_E8M0',
  'F6_E2M3',
  'F6_E3M2',
  'F4',
  'C64',
]);

const ENTRY_KEYS = ['dtype', 'shape', 'data_offsets'] as const;

/** What a {@link SafetensorsError} found wrong. */
export type SafetensorsErrorCode =
  /** The file or header exceeds a limit the caller set or the format allows. */
  | 'limit'
  /** The file ends before what its header or prefix promises. */
  | 'truncated'
  /** The header is not UTF-8, does not begin with `{`, or is not JSON. */
  | 'syntax'
  /** An object in the header names a member twice. */
  | 'duplicate'
  /** The header's structure is wrong: an entry, a field, or the metadata. */
  | 'structure'
  /** A dtype is unknown or one fino:tensor cannot hold. */
  | 'dtype'
  /** A shape is malformed or too large. */
  | 'shape'
  /** Byte ranges do not match their shapes, overlap, leave gaps, or leave the file. */
  | 'offsets'
  /** A value in the data section is not one its dtype allows. */
  | 'value'
  /** Something given to write cannot be written. */
  | 'invalid';

/** A safetensors file or value that cannot be read or written, with what is wrong. */
export class SafetensorsError extends Error {
  /** Which rule the input broke. */
  readonly code: SafetensorsErrorCode;

  constructor(code: SafetensorsErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SafetensorsError';
    this.code = code;
  }
}

/** Limits a reader applies before trusting anything a file says. */
export interface SafetensorsLimits {
  /** The largest header accepted, in bytes. Defaults to {@link DEFAULT_MAX_HEADER_BYTES}. */
  maxHeaderBytes?: number | undefined;
  /** The largest file accepted, in bytes, checked before anything else is read. Unlimited by default. */
  maxBytes?: number | undefined;
}

/** One tensor the header describes. */
export interface SafetensorsEntry {
  readonly name: string;
  readonly dtype: DType;
  readonly shape: readonly number[];
  /** The first byte, relative to the start of the data section. */
  readonly begin: number;
  /** One past the last byte, relative to the start of the data section. */
  readonly end: number;
}

/** A validated header. */
export interface SafetensorsHeader {
  /** Every tensor, in the order their bytes appear. */
  readonly entries: readonly SafetensorsEntry[];
  /** The `__metadata__` strings, or an empty object. */
  readonly metadata: Readonly<Record<string, string>>;
  /** Where the data section starts in the file: the prefix plus the header. */
  readonly dataStart: number;
}

/** A tensor to be written: its name, dtype, and shape. Its bytes come separately. */
export interface SafetensorsDescription {
  readonly name: string;
  readonly dtype: DType;
  readonly shape: readonly number[];
}

/** A header ready to write, with where each described tensor's bytes go. */
export interface SafetensorsLayout {
  /** The prefix and padded header: the file's first {@link SafetensorsLayout.dataStart} bytes. */
  readonly header: Uint8Array<ArrayBuffer>;
  /** The descriptions in the order their bytes must follow the header, with offsets. */
  readonly entries: readonly SafetensorsEntry[];
  /** The byte length of the header, which is where the data starts. */
  readonly dataStart: number;
  /** The whole file's byte length. */
  readonly byteLength: number;
}

/** Check a limit option, defaulting it. */
function limit(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!(Number.isSafeInteger(value) && value >= 0)) {
    throw new RangeError(`${name} must be a non-negative safe integer, not ${String(value)}`);
  }
  return value;
}

/** Refuse a file of `byteLength` bytes before reading it, if it exceeds `limits.maxBytes`. */
export function checkFileSize(byteLength: number, limits: SafetensorsLimits = {}): void {
  const maxBytes = limit(limits.maxBytes, Number.MAX_SAFE_INTEGER, 'maxBytes');
  if (byteLength > maxBytes) {
    throw new SafetensorsError(
      'limit',
      `the file is ${byteLength} bytes, more than the ${maxBytes} allowed`,
    );
  }
  if (byteLength < PREFIX_BYTES) {
    throw new SafetensorsError(
      'truncated',
      `the file is ${byteLength} bytes, shorter than the ${PREFIX_BYTES}-byte header length`,
    );
  }
}

/**
 * The header length the 8-byte `prefix` gives, checked against the header
 * limit and against a file of `byteLength` bytes, so it is safe to read.
 */
export function headerLength(
  prefix: Uint8Array,
  byteLength: number,
  limits: SafetensorsLimits = {},
): number {
  const maxHeaderBytes = limit(limits.maxHeaderBytes, DEFAULT_MAX_HEADER_BYTES, 'maxHeaderBytes');
  if (prefix.byteLength !== PREFIX_BYTES) {
    throw new RangeError(
      `the header length prefix is ${PREFIX_BYTES} bytes, not ${prefix.byteLength}`,
    );
  }
  const length = new DataView(prefix.buffer, prefix.byteOffset, PREFIX_BYTES).getBigUint64(0, true);
  if (length > BigInt(maxHeaderBytes)) {
    throw new SafetensorsError(
      'limit',
      `the header claims ${length} bytes, more than the ${maxHeaderBytes} allowed`,
    );
  }
  const n = Number(length);
  if (n < 2) {
    throw new SafetensorsError('syntax', `the header claims ${n} bytes; even {} takes 2`);
  }
  if (n > byteLength - PREFIX_BYTES) {
    throw new SafetensorsError(
      'truncated',
      `the header claims ${n} bytes, but the file holds only ${byteLength - PREFIX_BYTES} after its prefix`,
    );
  }
  return n;
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Validate the `header` bytes of a file of `byteLength` bytes (their length
 * already checked by {@link headerLength}) and describe its tensors.
 */
export function parseHeader(header: Uint8Array, byteLength: number): SafetensorsHeader {
  const dataStart = PREFIX_BYTES + header.byteLength;
  if (dataStart > byteLength) {
    throw new SafetensorsError(
      'truncated',
      `a ${header.byteLength}-byte header does not fit in a ${byteLength}-byte file`,
    );
  }
  if (header[0] !== 0x7b) {
    throw new SafetensorsError('syntax', 'the header does not begin with {');
  }
  let text: string;
  try {
    text = utf8.decode(header);
  } catch (cause) {
    throw new SafetensorsError('syntax', 'the header is not valid UTF-8', { cause });
  }
  let parsed: unknown;
  try {
    parsed = parseStrictJson(text, HEADER_LIMITS);
  } catch (cause) {
    throw headerRefusal(cause as StrictJsonError);
  }
  if (!isRecord(parsed)) {
    throw new SafetensorsError('structure', 'the header is not a JSON object');
  }

  let metadata: Record<string, string> = Object.freeze({}) as Record<string, string>;
  const entries: SafetensorsEntry[] = [];
  for (const name of Object.keys(parsed)) {
    const value = parsed[name];
    if (name === METADATA_KEY) {
      metadata = checkMetadata(value, 'the header');
      continue;
    }
    entries.push(checkEntry(name, value));
  }
  checkCoverage(entries, byteLength - dataStart);
  return Object.freeze({ entries: Object.freeze(entries), metadata, dataStart });
}

/** The SafetensorsError for a header the JSON scan or parse refused. */
function headerRefusal(error: StrictJsonError): SafetensorsError {
  const options = { cause: error };
  switch (error.reason) {
    case 'duplicate':
      return new SafetensorsError(
        'duplicate',
        `the header names ${JSON.stringify(error.duplicate)} twice in one object`,
        options,
      );
    case 'containers':
    case 'members':
      return new SafetensorsError(
        'limit',
        `the header describes more than ${MAX_TENSORS} tensors: ${error.message}`,
        options,
      );
    case 'syntax':
      return new SafetensorsError('syntax', `the header is not JSON: ${error.message}`, options);
    default:
      // Depth, containers in arrays, long arrays, and non-integer numbers
      // cannot occur in a header of the documented shape.
      return new SafetensorsError(
        'structure',
        `the header is not shaped like a safetensors header: ${error.message}`,
        options,
      );
  }
}

/**
 * Whether `text` is well-formed Unicode: no unpaired surrogate, which UTF-8
 * cannot encode, so a reader of the file could not decode it.
 */
export function isWellFormed(text: string): boolean {
  return text.isWellFormed();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A frozen copy of string metadata, or a refusal naming `where`. */
export function checkMetadata(value: unknown, where: string): Record<string, string> {
  const code = where === 'the header' ? 'structure' : 'invalid';
  if (!isRecord(value)) {
    throw new SafetensorsError(code, `${where}'s ${METADATA_KEY} must be an object of strings`);
  }
  const pairs: [string, string][] = [];
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (typeof item !== 'string') {
      throw new SafetensorsError(
        code,
        `${where}'s ${METADATA_KEY} entry ${JSON.stringify(key)} must be a string, not ${describe(item)}`,
      );
    }
    if (!isWellFormed(key) || !isWellFormed(item)) {
      throw new SafetensorsError(
        code === 'invalid' ? code : 'syntax',
        `${where}'s ${METADATA_KEY} entry ${JSON.stringify(key)} has an unpaired surrogate, which UTF-8 cannot hold`,
      );
    }
    pairs.push([key, item]);
  }
  // fromEntries defines each key as its own property, so `__proto__` stays data.
  return Object.freeze(Object.fromEntries(pairs));
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return typeof value === 'object' ? 'an object' : `${typeof value} ${JSON.stringify(value)}`;
}

function checkEntry(name: string, value: unknown): SafetensorsEntry {
  const label = `tensor ${JSON.stringify(name)}`;
  if (name === '') throw new SafetensorsError('structure', 'a tensor has an empty name');
  if (!isWellFormed(name)) {
    throw new SafetensorsError(
      'syntax',
      `tensor ${JSON.stringify(name)} has a name with an unpaired surrogate, which UTF-8 cannot hold`,
    );
  }
  if (!isRecord(value)) {
    throw new SafetensorsError('structure', `${label} is ${describe(value)}, not an object`);
  }
  for (const key of Object.keys(value)) {
    if (!(ENTRY_KEYS as readonly string[]).includes(key)) {
      throw new SafetensorsError(
        'structure',
        `${label} has an unknown field ${JSON.stringify(key)}`,
      );
    }
  }
  for (const key of ENTRY_KEYS) {
    if (!Object.hasOwn(value, key)) {
      throw new SafetensorsError('structure', `${label} has no ${key}`);
    }
  }
  const dtype = checkDTypeName(label, value.dtype);
  const shape = checkShapeValue(label, value.shape);
  const size = byteSize(label, dtype, shape);
  const offsets = value.data_offsets;
  if (!Array.isArray(offsets) || offsets.length !== 2) {
    throw new SafetensorsError('offsets', `${label} data_offsets must be [begin, end]`);
  }
  const [begin, end] = offsets as unknown[];
  if (!isOffset(begin) || !isOffset(end)) {
    throw new SafetensorsError(
      'offsets',
      `${label} data_offsets [${describe(begin)}, ${describe(end)}] must be non-negative safe integers`,
    );
  }
  if (end < begin) {
    throw new SafetensorsError(
      'offsets',
      `${label} data_offsets end ${end} is before begin ${begin}`,
    );
  }
  if (end - begin !== size) {
    throw new SafetensorsError(
      'offsets',
      `${label} spans ${end - begin} bytes, but [${shape.join(', ')}] ${dtype} takes ${size}`,
    );
  }
  return Object.freeze({ name, dtype, shape, begin, end });
}

function isOffset(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function checkDTypeName(label: string, value: unknown): DType {
  if (typeof value !== 'string') {
    throw new SafetensorsError('dtype', `${label} dtype is ${describe(value)}, not a string`);
  }
  const dtype = DTYPE_BY_NAME.get(value);
  if (dtype !== undefined) return dtype;
  const supported = [...DTYPE_BY_NAME.keys()].join(', ');
  if (UNSUPPORTED_DTYPES.has(value)) {
    throw new SafetensorsError(
      'dtype',
      `${label} has dtype ${value}, which fino:tensor cannot hold; it holds ${supported}`,
    );
  }
  throw new SafetensorsError(
    'dtype',
    `${label} has unknown dtype ${JSON.stringify(value)}; fino:tensor holds ${supported}`,
  );
}

function checkShapeValue(label: string, value: unknown): readonly number[] {
  if (!Array.isArray(value)) {
    throw new SafetensorsError('shape', `${label} shape is ${describe(value)}, not an array`);
  }
  if (value.length > MAX_RANK) {
    throw new SafetensorsError(
      'shape',
      `${label} has rank ${value.length}; fino:tensor allows at most ${MAX_RANK}`,
    );
  }
  for (const dim of value as unknown[]) {
    if (!isOffset(dim)) {
      throw new SafetensorsError(
        'shape',
        `${label} shape has ${describe(dim)}; every size must be a non-negative safe integer`,
      );
    }
  }
  return Object.freeze([...(value as number[])]);
}

/**
 * The bytes a `shape` of `dtype` takes, refusing one whose element count or
 * byte size is not a safe integer. A shape with a zero size takes no bytes,
 * but its other sizes are still bounded, since strides are derived from them.
 */
function byteSize(label: string, dtype: DType, shape: readonly number[]): number {
  let size = dtypeInfo(dtype).bytes;
  for (const dim of shape) {
    if (dim === 0) continue;
    size *= dim;
    if (!Number.isSafeInteger(size)) {
      throw new SafetensorsError(
        'shape',
        `${label} shape [${shape.join(', ')}] of ${dtype} is too large to address`,
      );
    }
  }
  return shape.includes(0) ? 0 : size;
}

/**
 * Sort `entries` by offset and check they tile the `dataLength`-byte data
 * section exactly: starting at 0, each beginning where the last ended, and
 * the last ending at the end of the file.
 */
function checkCoverage(entries: SafetensorsEntry[], dataLength: number): void {
  for (const entry of entries) {
    if (entry.end > dataLength) {
      throw new SafetensorsError(
        'offsets',
        `tensor ${JSON.stringify(entry.name)} claims bytes up to ${entry.end}, but the data section holds ${dataLength}`,
      );
    }
  }
  entries.sort((a, b) => a.begin - b.begin || a.end - b.end);
  let position = 0;
  for (const entry of entries) {
    if (entry.begin < position) {
      throw new SafetensorsError(
        'offsets',
        `tensor ${JSON.stringify(entry.name)} begins at ${entry.begin}, overlapping bytes before ${position}`,
      );
    }
    if (entry.begin > position) {
      throw new SafetensorsError(
        'offsets',
        `bytes ${position} to ${entry.begin} belong to no tensor, before ${JSON.stringify(entry.name)}`,
      );
    }
    position = entry.end;
  }
  if (position !== dataLength) {
    throw new SafetensorsError(
      'offsets',
      `the tensors end at ${position}, but the data section holds ${dataLength} bytes`,
    );
  }
}

/**
 * Refuse `bytes` of a `bool` tensor unless every one is 0 or 1, the only
 * values a `bool` element holds in device storage.
 */
export function checkValues(entry: SafetensorsEntry, bytes: Uint8Array): void {
  if (entry.dtype !== 'bool') return;
  const bad = bytes.findIndex((byte) => byte > 1);
  if (bad >= 0) {
    throw new SafetensorsError(
      'value',
      `bool tensor ${JSON.stringify(entry.name)} holds ${bytes[bad]} at element ${bad}; a bool is 0 or 1`,
    );
  }
}

const encoder = new TextEncoder();

/**
 * Lay out `descriptions` and `metadata` as a safetensors header: the
 * prefix, the JSON, and space padding to a multiple of 8. Tensors are
 * ordered from the widest element to the narrowest and by name within a
 * width, so each offset is a multiple of its element size.
 */
export function layout(
  descriptions: readonly SafetensorsDescription[],
  metadata: Readonly<Record<string, string>> | undefined,
): SafetensorsLayout {
  const names = new Set<string>();
  for (const { name } of descriptions) {
    if (typeof name !== 'string' || name === '') {
      throw new SafetensorsError('invalid', 'a tensor name must be a non-empty string');
    }
    if (!isWellFormed(name)) {
      throw new SafetensorsError(
        'invalid',
        `${JSON.stringify(name)} has an unpaired surrogate, which UTF-8 cannot hold`,
      );
    }
    if (name === METADATA_KEY) {
      throw new SafetensorsError('invalid', `${METADATA_KEY} names the metadata, not a tensor`);
    }
    if (names.has(name))
      throw new SafetensorsError('invalid', `${JSON.stringify(name)} is named twice`);
    names.add(name);
  }
  const ordered = [...descriptions].sort(
    (a, b) =>
      dtypeInfo(b.dtype).bytes - dtypeInfo(a.dtype).bytes ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  let offset = 0;
  const entries = ordered.map(({ name, dtype, shape }) => {
    const begin = offset;
    offset += byteSize(`tensor ${JSON.stringify(name)}`, dtype, shape);
    if (!Number.isSafeInteger(offset)) {
      throw new SafetensorsError('invalid', 'the tensors are too large to address together');
    }
    return Object.freeze({ name, dtype, shape: Object.freeze([...shape]), begin, end: offset });
  });

  // Written by hand rather than through an object, so key order is the
  // layout order and a name such as `__proto__` stays an ordinary key.
  const members: string[] = [];
  if (metadata !== undefined) {
    const checked = checkMetadata(metadata, 'the metadata');
    if (Object.keys(checked).length > 0) {
      const pairs = Object.keys(checked).map(
        (key) => `${JSON.stringify(key)}:${JSON.stringify(checked[key])}`,
      );
      members.push(`${JSON.stringify(METADATA_KEY)}:{${pairs.join(',')}}`);
    }
  }
  for (const entry of entries) {
    members.push(
      `${JSON.stringify(entry.name)}:{"dtype":"${SAFETENSORS_DTYPE_NAMES[entry.dtype]}",` +
        `"shape":[${entry.shape.join(',')}],"data_offsets":[${entry.begin},${entry.end}]}`,
    );
  }
  const json = encoder.encode(`{${members.join(',')}}`);
  const padded = Math.ceil((PREFIX_BYTES + json.byteLength) / 8) * 8 - PREFIX_BYTES;
  const header = new Uint8Array(PREFIX_BYTES + padded).fill(0x20, PREFIX_BYTES + json.byteLength);
  new DataView(header.buffer).setBigUint64(0, BigInt(padded), true);
  header.set(json, PREFIX_BYTES);
  const dataStart = header.byteLength;
  return Object.freeze({
    header,
    entries: Object.freeze(entries),
    dataStart,
    byteLength: dataStart + offset,
  });
}
