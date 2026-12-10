/**
 * fino:format/safetensors — pure binary codec for the safetensors tensor container format.
 *
 * A safetensors file is an 8-byte little-endian unsigned header length `N`,
 * `N` bytes of UTF-8 JSON describing every tensor's dtype, shape, and byte
 * range (plus an optional `__metadata__` string map), followed immediately by
 * the contiguous raw tensor bytes.
 *
 * Use this module to inspect, validate, decode, or write safetensors files in
 * a dtype-agnostic, device-independent way — including formats that
 * `fino:tensor` does not execute directly (such as `F8_E4M3`, `F8_E5M2`,
 * `I8`, `U16`, `U32`, `U64`, `C64`, and packed 4-/6-bit floats). Reach for
 * `fino:tensor/io` when loading directly into `Tensor` objects on a compute
 * device.
 *
 * ## Security and validation model
 *
 * Every input is treated as hostile. Nothing is allocated from header-claimed
 * sizes until bounds are verified against the actual file length:
 *
 * - `checkFileSize` enforces `maxBytes` (unlimited by default) and requires at
 *   least the 8-byte length prefix.
 * - `headerLength` validates the 8-byte prefix against `maxHeaderBytes`
 *   (100 MiB by default), requires at least 2 bytes (`{}`), and checks that
 *   the header fits in the file.
 * - `parseHeader` pre-scans the UTF-8 header JSON against strict structural
 *   limits before calling `JSON.parse` (nesting depth at most 3, flat scalar
 *   arrays of at most 64 integers, at most `MAX_TENSORS` entries, integer
 *   literals only, and no duplicate keys at any depth), rejecting unpaired
 *   UTF-16 surrogates.
 * - Every entry must contain exactly `dtype`, `shape`, and `data_offsets`.
 *   `dtype` must be a known safetensors dtype name, `shape` dimensions must be
 *   non-negative safe integers whose byte size is an exact safe integer, and
 *   `data_offsets` must match that exact size.
 * - Sorted by offset, entries must tile `[0, dataLength)` with no gaps, no
 *   overlaps, and no trailing bytes.
 *
 * ## Alignment and determinism
 *
 * Reading accepts any valid byte order or alignment. Writing (`layout` and
 * `writeSafetensors`) produces deterministic, aligned files: the header is
 * space-padded (`0x20`) so the data section begins on an 8-byte boundary, and
 * entries are sorted from widest element width to narrowest, then by name, so
 * every entry begins at a multiple of its element width and identical inputs
 * always yield identical bytes.
 *
 * Authoritative specification:
 *
 * - [Safetensors format specification](https://github.com/huggingface/safetensors)
 *
 * ## Example
 *
 * ```ts no_run
 * import { parseSafetensors, writeSafetensors } from 'fino:format/safetensors';
 *
 * const bytes = writeSafetensors(
 *   [
 *     { name: 'scale', dtype: 'F32', shape: [2], data: new Uint8Array(new Float32Array([1, 2]).buffer) },
 *     { name: 'quant', dtype: 'F8_E4M3', shape: [4], data: new Uint8Array([0x38, 0x3c, 0x40, 0x44]) },
 *   ],
 *   { format: 'pt' },
 * );
 *
 * const parsed = parseSafetensors(bytes);
 * console.log(parsed.metadata.format); // 'pt'
 * console.log(parsed.tensors.get('quant')!.dtype); // 'F8_E4M3'
 * ```
 */
import { StrictJsonError, parseStrictJson, type JsonLimits } from 'internal:value/json';

/** The header length prefix, in bytes. */
export const PREFIX_BYTES = 8;

/**
 * The largest header read unless the caller allows more: 100 MiB, matching the
 * reference safetensors implementation.
 */
export const DEFAULT_MAX_HEADER_BYTES = 100 * 1024 * 1024;

/**
 * The maximum number of tensors a single safetensors header may describe
 * (`2,097,152`).
 */
export const MAX_TENSORS = 1 << 21;

/**
 * Structural JSON limits enforced on the raw header text before `JSON.parse`
 * sees it: depth at most 3, flat scalar arrays of at most 64 integers, at most
 * `MAX_TENSORS + 1` members per object, and integer-only numbers.
 */
const HEADER_LIMITS: JsonLimits = Object.freeze({
  maxDepth: 3,
  scalarArrays: true,
  maxArrayLength: 64,
  maxMembers: MAX_TENSORS + 1,
  maxContainers: 3 * MAX_TENSORS + 2,
  integerNumbers: true,
});

/** The reserved header key holding free-form string metadata rather than a tensor. */
export const METADATA_KEY = '__metadata__';

/**
 * Every element dtype defined by the safetensors format specification.
 */
export type SafetensorsDType =
  | 'BOOL'
  | 'F4'
  | 'F6_E2M3'
  | 'F6_E3M2'
  | 'U8'
  | 'I8'
  | 'F8_E5M2'
  | 'F8_E4M3'
  | 'F8_E8M0'
  | 'I16'
  | 'U16'
  | 'F16'
  | 'BF16'
  | 'I32'
  | 'U32'
  | 'F32'
  | 'I64'
  | 'U64'
  | 'F64'
  | 'C64';

/**
 * Element bit width for every standard safetensors dtype.
 */
export const SAFETENSORS_DTYPE_BITS: Readonly<Record<SafetensorsDType, number>> = Object.freeze({
  BOOL: 8,
  F4: 4,
  F6_E2M3: 6,
  F6_E3M2: 6,
  U8: 8,
  I8: 8,
  F8_E5M2: 8,
  F8_E4M3: 8,
  F8_E8M0: 8,
  I16: 16,
  U16: 16,
  F16: 16,
  BF16: 16,
  I32: 32,
  U32: 32,
  F32: 32,
  I64: 64,
  U64: 64,
  F64: 64,
  C64: 64,
});

const ENTRY_KEYS = ['dtype', 'shape', 'data_offsets'] as const;

/** Categorized reason a {@link SafetensorsError} was raised. */
export type SafetensorsErrorCode =
  /** The file or header exceeds a configured or format limit. */
  | 'limit'
  /** The file ends before what its prefix or header claims. */
  | 'truncated'
  /** The header is not valid UTF-8, does not begin with `{`, has unpaired surrogates, or is not JSON. */
  | 'syntax'
  /** An object in the header repeats a key. */
  | 'duplicate'
  /** The header's structure is invalid (entries, fields, or metadata). */
  | 'structure'
  /** A dtype is unknown or unsupported by the caller. */
  | 'dtype'
  /** A shape is malformed, exceeds rank limits, or overflows addressable size. */
  | 'shape'
  /** Byte ranges disagree with shapes, overlap, leave gaps, or fall outside the file. */
  | 'offsets'
  /** Raw tensor bytes violate a dtype's value invariants (such as non-0/1 bools). */
  | 'value'
  /** Input passed to a writer cannot be serialized. */
  | 'invalid';

/**
 * Error thrown when safetensors bytes or writer inputs violate the format rules.
 */
export class SafetensorsError extends Error {
  /** Machine-readable category naming which rule failed. */
  readonly code: SafetensorsErrorCode;

  constructor(code: SafetensorsErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SafetensorsError';
    this.code = code;
  }
}

/** Safety limits enforced while reading safetensors input. */
export interface SafetensorsLimits {
  /** Maximum accepted header length in bytes. Defaults to {@link DEFAULT_MAX_HEADER_BYTES}. */
  maxHeaderBytes?: number | undefined;
  /** Maximum accepted file length in bytes. Unlimited by default. */
  maxBytes?: number | undefined;
}

/** Options for {@link parseHeader}. */
export interface ParseHeaderOptions {
  /** Maximum accepted tensor rank (shape length). Defaults to `64`. */
  maxRank?: number | undefined;
}

/** One validated tensor entry from a safetensors header. */
export interface SafetensorsEntry {
  readonly name: string;
  readonly dtype: SafetensorsDType;
  readonly shape: readonly number[];
  /** Start byte offset relative to the beginning of the data section. */
  readonly begin: number;
  /** Exclusive end byte offset relative to the beginning of the data section. */
  readonly end: number;
}

/** A validated safetensors header and its data-section start offset. */
export interface SafetensorsHeader {
  /** Every tensor entry, ordered by byte range. */
  readonly entries: readonly SafetensorsEntry[];
  /** Validated `__metadata__` string map, or an empty frozen object. */
  readonly metadata: Readonly<Record<string, string>>;
  /** Byte offset in the file where the data section begins (`PREFIX_BYTES + headerLength`). */
  readonly dataStart: number;
}

/** Tensor descriptor passed to {@link layout} (without payload bytes). */
export interface SafetensorsDescription {
  readonly name: string;
  readonly dtype: SafetensorsDType;
  readonly shape: readonly number[];
}

/** A serialized, aligned header along with the byte placement of each described tensor. */
export interface SafetensorsLayout {
  /** The 8-byte prefix plus space-padded header JSON (`dataStart` bytes total). */
  readonly header: Uint8Array<ArrayBuffer>;
  /** Tensor entries in the exact order their bytes must follow `header`. */
  readonly entries: readonly SafetensorsEntry[];
  /** Byte offset where tensor data begins (`header.byteLength`). */
  readonly dataStart: number;
  /** Total byte length of the resulting safetensors file. */
  readonly byteLength: number;
}

/** A tensor entry paired with its raw byte view, returned by {@link parseSafetensors}. */
export interface SafetensorsTensor extends SafetensorsEntry {
  /** Subarray view into the source buffer holding this tensor's raw bytes. */
  readonly data: Uint8Array;
}

/** A parsed in-memory safetensors file returned by {@link parseSafetensors}. */
export interface ParsedSafetensors extends SafetensorsHeader {
  /** Map from tensor name to its entry and raw byte view, in data order. */
  readonly tensors: ReadonlyMap<string, SafetensorsTensor>;
}

/** A tensor specification with payload bytes for {@link writeSafetensors}. */
export interface SafetensorsTensorSpec extends SafetensorsDescription {
  /** Exact raw little-endian bytes for this tensor. */
  readonly data: Uint8Array;
}

/** Return whether `value` is a recognized {@link SafetensorsDType} name. */
export function isSafetensorsDType(value: unknown): value is SafetensorsDType {
  return typeof value === 'string' && Object.hasOwn(SAFETENSORS_DTYPE_BITS, value);
}

/** Return the element bit width for a standard safetensors `dtype`. */
export function safetensorsDTypeBits(dtype: SafetensorsDType): number {
  if (!isSafetensorsDType(dtype)) {
    throw new SafetensorsError('dtype', `unknown safetensors dtype ${JSON.stringify(dtype)}`);
  }
  return SAFETENSORS_DTYPE_BITS[dtype];
}

/**
 * Compute the exact byte length required for a tensor of `dtype` and `shape`.
 *
 * Refuses negative, non-integer, or unsafe dimensions, shapes whose byte size
 * overflows `Number.MAX_SAFE_INTEGER` (even when another dimension is `0`),
 * and sub-byte dtypes (`F4`, `F6_E2M3`, `F6_E3M2`) whose total bit count is
 * not a whole number of bytes.
 */
export function safetensorsByteSize(
  dtype: SafetensorsDType,
  shape: readonly number[],
  label = 'tensor',
): number {
  const bits = safetensorsDTypeBits(dtype);
  if (bits % 8 === 0) {
    let size = bits / 8;
    for (const dim of shape) {
      if (!isOffset(dim)) {
        throw new SafetensorsError(
          'shape',
          `${label} shape has ${describe(dim)}; every size must be a non-negative safe integer`,
        );
      }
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
  let totalBits = bits;
  for (const dim of shape) {
    if (!isOffset(dim)) {
      throw new SafetensorsError(
        'shape',
        `${label} shape has ${describe(dim)}; every size must be a non-negative safe integer`,
      );
    }
    if (dim === 0) continue;
    totalBits *= dim;
    if (!Number.isSafeInteger(totalBits)) {
      throw new SafetensorsError(
        'shape',
        `${label} shape [${shape.join(', ')}] of ${dtype} is too large to address`,
      );
    }
  }
  if (shape.includes(0)) return 0;
  if (totalBits % 8 !== 0) {
    throw new SafetensorsError(
      'shape',
      `${label} shape [${shape.join(', ')}] of ${dtype} is ${totalBits} bits, not a whole number of bytes`,
    );
  }
  return totalBits / 8;
}

function limit(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!(Number.isSafeInteger(value) && value >= 0)) {
    throw new RangeError(`${name} must be a non-negative safe integer, not ${String(value)}`);
  }
  return value;
}

/**
 * Validate a file's `byteLength` against `limits.maxBytes` and the minimum
 * 8-byte prefix length before reading any bytes.
 */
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
 * Decode and validate the 8-byte little-endian header length `prefix` against
 * `limits.maxHeaderBytes` and a file of `byteLength` bytes.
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
 * Validate the raw `header` JSON bytes of a file of `byteLength` bytes and
 * return its parsed tensor entries and metadata.
 *
 * The header length should already have been checked with {@link headerLength}.
 * Accepts all standard safetensors dtypes (see {@link SAFETENSORS_DTYPE_BITS}).
 */
export function parseHeader(
  header: Uint8Array,
  byteLength: number,
  options: ParseHeaderOptions = {},
): SafetensorsHeader {
  const maxRank = limit(options.maxRank, HEADER_LIMITS.maxArrayLength!, 'maxRank');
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
    entries.push(checkEntry(name, value, maxRank));
  }
  checkCoverage(entries, byteLength - dataStart);
  return Object.freeze({ entries: Object.freeze(entries), metadata, dataStart });
}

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
      return new SafetensorsError(
        'structure',
        `the header is not shaped like a safetensors header: ${error.message}`,
        options,
      );
  }
}

/**
 * Return whether `text` is well-formed Unicode with no unpaired surrogates.
 */
export function isWellFormed(text: string): boolean {
  return text.isWellFormed();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate `__metadata__` as a string-to-string record with well-formed Unicode
 * keys and values, returning a frozen copy.
 */
export function checkMetadata(value: unknown, where = 'the metadata'): Record<string, string> {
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

function isOffset(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function checkEntry(name: string, value: unknown, maxRank: number): SafetensorsEntry {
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
  const shape = checkShapeValue(label, value.shape, maxRank);
  const size = safetensorsByteSize(dtype, shape, label);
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

function checkDTypeName(label: string, value: unknown): SafetensorsDType {
  if (typeof value !== 'string') {
    throw new SafetensorsError('dtype', `${label} dtype is ${describe(value)}, not a string`);
  }
  if (isSafetensorsDType(value)) return value;
  throw new SafetensorsError('dtype', `${label} has unknown dtype ${JSON.stringify(value)}`);
}

function checkShapeValue(label: string, value: unknown, maxRank: number): readonly number[] {
  if (!Array.isArray(value)) {
    throw new SafetensorsError('shape', `${label} shape is ${describe(value)}, not an array`);
  }
  if (value.length > maxRank) {
    throw new SafetensorsError(
      'shape',
      `${label} has rank ${value.length}; at most ${maxRank} allowed`,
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

const encoder = new TextEncoder();

/**
 * Compute an aligned safetensors header layout for `descriptions` and optional
 * `metadata`.
 *
 * Tensors are ordered from widest element bit width to narrowest, then
 * lexicographically by name, and the header is space-padded (`0x20`) so
 * `dataStart` is a multiple of 8 bytes.
 */
export function layout(
  descriptions: readonly SafetensorsDescription[],
  metadata?: Readonly<Record<string, string>>,
): SafetensorsLayout {
  const names = new Set<string>();
  for (const { name, dtype } of descriptions) {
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
    if (names.has(name)) {
      throw new SafetensorsError('invalid', `${JSON.stringify(name)} is named twice`);
    }
    if (!isSafetensorsDType(dtype)) {
      throw new SafetensorsError(
        'dtype',
        `tensor ${JSON.stringify(name)} has unknown dtype ${JSON.stringify(dtype)}`,
      );
    }
    names.add(name);
  }
  const ordered = [...descriptions].sort(
    (a, b) =>
      SAFETENSORS_DTYPE_BITS[b.dtype] - SAFETENSORS_DTYPE_BITS[a.dtype] ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );
  let offset = 0;
  const entries = ordered.map(({ name, dtype, shape }) => {
    const begin = offset;
    offset += safetensorsByteSize(dtype, shape, `tensor ${JSON.stringify(name)}`);
    if (!Number.isSafeInteger(offset)) {
      throw new SafetensorsError('invalid', 'the tensors are too large to address together');
    }
    return Object.freeze({ name, dtype, shape: Object.freeze([...shape]), begin, end: offset });
  });

  // Written by hand rather than through an object so key order matches layout
  // order and names such as `__proto__` stay ordinary JSON properties.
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
      `${JSON.stringify(entry.name)}:{"dtype":"${entry.dtype}",` +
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

/**
 * Parse a complete in-memory safetensors buffer and return its validated
 * header, metadata, and per-tensor byte views.
 *
 * Returned tensor `data` buffers are subarray views aliasing `bytes`; copy
 * with `.slice()` if the caller needs independent ownership.
 */
export function parseSafetensors(
  bytes: Uint8Array,
  limits: SafetensorsLimits & ParseHeaderOptions = {},
): ParsedSafetensors {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('parseSafetensors takes a Uint8Array');
  }
  checkFileSize(bytes.byteLength, limits);
  const len = headerLength(bytes.subarray(0, PREFIX_BYTES), bytes.byteLength, limits);
  const header = parseHeader(
    bytes.subarray(PREFIX_BYTES, PREFIX_BYTES + len),
    bytes.byteLength,
    limits,
  );
  const tensors = new Map<string, SafetensorsTensor>();
  for (const entry of header.entries) {
    tensors.set(
      entry.name,
      Object.freeze({
        ...entry,
        data: bytes.subarray(header.dataStart + entry.begin, header.dataStart + entry.end),
      }),
    );
  }
  return Object.freeze({
    entries: header.entries,
    metadata: header.metadata,
    dataStart: header.dataStart,
    tensors,
  });
}

/**
 * Encode `tensors` and optional `metadata` into a single aligned safetensors
 * byte buffer.
 *
 * Each tensor's `data` must be a `Uint8Array` whose `byteLength` matches the
 * byte size implied by its `dtype` and `shape`.
 */
export function writeSafetensors(
  tensors: readonly SafetensorsTensorSpec[],
  metadata?: Readonly<Record<string, string>>,
): Uint8Array<ArrayBuffer> {
  const plan = layout(tensors, metadata);
  const byName = new Map<string, SafetensorsTensorSpec>();
  for (const spec of tensors) {
    if (!(spec.data instanceof Uint8Array)) {
      throw new SafetensorsError(
        'invalid',
        `tensor ${JSON.stringify(spec.name)} data must be a Uint8Array`,
      );
    }
    byName.set(spec.name, spec);
  }
  const out = new Uint8Array(plan.byteLength);
  out.set(plan.header, 0);
  for (const entry of plan.entries) {
    const spec = byName.get(entry.name)!;
    const expected = entry.end - entry.begin;
    if (spec.data.byteLength !== expected) {
      throw new SafetensorsError(
        'invalid',
        `tensor ${JSON.stringify(entry.name)} data has ${spec.data.byteLength} bytes, expected ${expected}`,
      );
    }
    out.set(spec.data, plan.dataStart + entry.begin);
  }
  return out;
}
